import { getAddress, hashMessage, isAddressEqual, recoverAddress, decodeFunctionData, type Address, type Hex } from "viem";
import type { Network, PaymentPayload, PaymentRequirements, SchemeNetworkFacilitator, SettleResponse, VerifyResponse } from "@x402/core/types";
import { accountAbi, accountFactoryAbi, entryPointAbi, erc20Abi, TRANSFER_GATE_REASONS, transferGateAbi } from "../abi.js";
import { MAINNET, MAX_TIMEOUT_SECONDS, NETWORK, SCHEME, ZERO32, type IncentivConfig } from "../constants.js";
import { checkPaysRequirements, checkUsdcPositive, decodePaymentOp, guardLog, isExpired, logMessage, logToStderr, PaymentError, publicMessage, type DecodedPayment } from "../decode.js";
import { settlementStore, type SettledStore } from "../facilitator/store.js";
import {
  bundlerRpc,
  BundlerRpcError,
  centAvailable,
  requiredPrefund,
  computeUserOpHash,
  getOpReceipt,
  makeChain,
  opFromWire,
  opToWire,
  paymentNonceKey,
  refusedOnSubmit,
  sendUserOp,
  SettleDeadlineError,
  withDeadline,
  type Chain,
  type OpReceipt,
  type UserOp,
} from "../userop.js";
import { claimSubmission, holdsClaim, nonceUsedPastGrace, recordNonceUsed, releaseClaim, releaseUnsent, STORE_UNAVAILABLE } from "../facilitator/claim-recovery.js";
import { OperationHistory } from "../facilitator/operation-history.js";
import type { UserOpPaymentPayload } from "./client.js";
import { TRANSFER_MISSING, userOperationOutcome } from "../facilitator/settlement.js";

const MAX_BUNDLE_CANDIDATES = 4;
const MAGIC_VALUE = "0x1626ba7e";
const CLOCK_SKEW_SECONDS = 5;
// Include blocks before the first possible submission to allow for clock differences.
const HISTORY_TIMESTAMP_MARGIN_SECONDS = 300;

export interface FacilitatorOptions {
  config?: IncentivConfig;
  store?: SettledStore;
  /** How long /settle waits for a receipt before answering settle_timeout. */
  settleTimeoutMs?: number;
  pollIntervalMs?: number;
  now?: () => number;
  /**
   * Receives one JSON-ready record per notable event, including the details of unexpected errors. Default, also for
   * `null`: JSON lines on stderr. Any other value that is not a function is refused with a TypeError. A logger's
   * failures are dropped: a throw, or a rejected promise it returns, never ends the facilitator or changes an answer,
   * as long as it is a native promise whose `constructor` is still `Promise`, or its `then` works. Bind a method of a
   * logger object (`logger.info.bind(logger)`): it is never called on that object, so an unbound method that reads
   * `this` can throw, and its lines are lost.
   */
  log?: ((line: Record<string, unknown>) => void) | null;
}

type Parsed = Checked & { validUntil: number; maxTimeoutSeconds: number; settleDeadline?: number };

interface Checked {
  op: UserOp;
  userOpHash: Hex;
  decoded: DecodedPayment;
  payer: Address;
}

/** Facilitator side of `incentiv-userop`: verifies a signed user operation and settles it through the bundler. */
export class IncentivUserOpFacilitatorScheme implements SchemeNetworkFacilitator {
  readonly scheme = SCHEME;
  readonly caipFamily = NETWORK;
  private readonly cfg: IncentivConfig;
  private readonly chain: Chain;
  private readonly store: SettledStore;
  private readonly settleTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly now: () => number;
  private readonly log: (line: Record<string, unknown>) => void;
  private readonly inflight = new Map<string, Promise<SettleResponse>>();
  /** Claims recorded too late to submit that the store could not release (holdsClaim). */
  private readonly unsent = new Set<string>();
  private readonly operationHistory: OperationHistory;

  constructor(options: FacilitatorOptions = {}) {
    this.cfg = options.config ?? MAINNET;
    this.chain = makeChain(this.cfg, { batchReads: true });
    this.store = settlementStore(options.store);
    this.settleTimeoutMs = options.settleTimeoutMs ?? 60_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 1_000;
    this.now = options.now ?? (() => Date.now());
    this.log = guardLog(options.log ?? logToStderr);
    this.operationHistory = new OperationHistory(this.store, this.log);
  }

  getExtra(_network: Network) {
    return undefined;
  }

  getSigners(_network: string): string[] {
    return [];
  }

  // --- verify ---------------------------------------------------------------

  async verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse> {
    try {
      const parsed = this.parse(payload, requirements);
      if (this.store.get(parsed.userOpHash)) throw new PaymentError("already_settled", "this operation was already settled");
      // An operation this facilitator submitted that executed, but whose settle timed out or could not be
      // recorded: the chain no longer matches the payload (its nonce is used), so it is valid as is, and the
      // settle that follows records it and reports it once. That is how a verify-first merchant recovers it.
      const claimed = holdsClaim(this.store, this.unsent, parsed.userOpHash);
      const deadline = this.now() + this.settleTimeoutMs;
      const bundled = claimed ? await this.within(deadline, () => getOpReceipt(this.chain, parsed.userOpHash)) : undefined;
      const chainReceipt = bundled?.transactionHash
        ? await this.within(deadline, () => this.chain.client.getTransactionReceipt({ hash: bundled.transactionHash! })) : undefined;
      const outcome = chainReceipt?.status === "success" && Array.isArray(chainReceipt.logs)
        ? userOperationOutcome(chainReceipt.logs, this.cfg.entryPoint, parsed.userOpHash, parsed.payer, parsed.op.nonce, parsed.decoded)
        : undefined;
      if (outcome === "missing") throw new PaymentError("payment_transfer_missing", TRANSFER_MISSING);
      if (outcome === "success" || (!chainReceipt && bundled?.transactionHash)) {
        return { isValid: true, payer: parsed.payer };
      }
      try {
        this.checkDeadline(parsed);
        const c = await this.checkChain(parsed, { rejectSettled: false });
        return { isValid: true, payer: c.payer };
      } catch (e) {
        // Submitted here before and it may still land (queued past its deadline, or bundled but not yet visible):
        // valid, so a verify-first merchant settles again, and that settle waits for the receipt without
        // submitting it again. If validUntil passed during the checks, recovery goes by that, not by the failed check.
        const inconclusive = outcome === undefined;
        const reason = isExpired(parsed.validUntil, this.now()) ? "payment_expired" : e instanceof PaymentError ? e.reason : undefined;
        if (claimed && inconclusive && reason !== undefined && this.mayStillLand(parsed, reason)) {
          return { isValid: true, payer: parsed.payer };
        }
        throw e;
      }
    } catch (e) {
      return this.invalid(e);
    }
  }

  private invalid(e: unknown, unexpected = "unexpected_verify_error"): VerifyResponse {
    if (e instanceof PaymentError) {
      // The client gets the sanitized message; the original error behind it goes to the log.
      if (e.detail !== undefined) this.log({ event: "payment_error", reason: e.reason, error: logMessage(e.detail) });
      return { isValid: false, invalidReason: e.reason, invalidMessage: e.message };
    }
    // An unexpected error can carry internals (RPC URL, request body); the client gets a generic message.
    this.log({ event: "unexpected_error", error: logMessage(e) });
    return { isValid: false, invalidReason: unexpected, invalidMessage: "internal error" };
  }

  /** The facilitator enforces the deadline; the chain has no validity window. */
  private checkDeadline({ validUntil, maxTimeoutSeconds }: { validUntil: number; maxTimeoutSeconds: number }): void {
    const now = this.now();
    if (isExpired(validUntil, now)) throw new PaymentError("payment_expired", "validUntil has passed");
    const nowSeconds = Math.floor(now / 1000);
    const window = Math.min(maxTimeoutSeconds, MAX_TIMEOUT_SECONDS) + CLOCK_SKEW_SECONDS;
    if (validUntil > nowSeconds + window) throw new PaymentError("invalid_payment_requirements", "validUntil is further away than maxTimeoutSeconds");
  }

  /** Checks that need no chain access: scheme, expiry, hash, calldata and the nonce lane. */
  private parse(payload: PaymentPayload, req: PaymentRequirements): Parsed {
    // 1. Scheme, network and the requirements the client says it accepted.
    if (payload.x402Version !== 2) throw new PaymentError("invalid_x402_version", "x402 version must be 2");
    if (req.scheme !== SCHEME || payload.accepted?.scheme !== SCHEME) throw new PaymentError("invalid_scheme", `scheme must be ${SCHEME}`);
    if (req.network !== NETWORK || payload.accepted?.network !== NETWORK) throw new PaymentError("invalid_network", `network must be ${NETWORK}`);
    for (const k of ["asset", "payTo", "amount"] as const) {
      if (String(payload.accepted[k]).toLowerCase() !== String(req[k]).toLowerCase()) {
        throw new PaymentError("invalid_payment_requirements", `accepted.${k} differs from the requirements`);
      }
    }
    if (typeof req.extra?.entryPoint !== "string" || !isAddressEqual(req.extra.entryPoint as Address, this.cfg.entryPoint)) {
      throw new PaymentError("invalid_payment_requirements", "requirements name an unexpected EntryPoint");
    }
    if (!Number.isInteger(req.maxTimeoutSeconds) || req.maxTimeoutSeconds <= 0) {
      throw new PaymentError("invalid_payment_requirements", "maxTimeoutSeconds must be a positive integer");
    }
    checkUsdcPositive(req, this.cfg);

    // 2. The payload itself.
    const p = payload.payload as Partial<UserOpPaymentPayload>;
    if (typeof p?.paymentId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(p.paymentId)) throw new PaymentError("invalid_payload", "paymentId must be 32 bytes");
    if (!Number.isInteger(p.validUntil)) throw new PaymentError("invalid_payload", "validUntil must be an integer");
    if (typeof p.userOpHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(p.userOpHash)) throw new PaymentError("invalid_payload", "userOpHash must be 32 bytes");
    let op: UserOp;
    try {
      op = opFromWire(p.userOperation);
    } catch (e) {
      throw new PaymentError("invalid_payload", publicMessage(e));
    }
    const paymentId = p.paymentId as Hex;
    const validUntil = p.validUntil as number;

    // 3. Expiry is checked separately (checkDeadline): a settle retry looks for a receipt first.

    // 4. The hash the signature covers.
    const userOpHash = computeUserOpHash(op, this.cfg.entryPoint, this.cfg.chainId);
    if (userOpHash.toLowerCase() !== p.userOpHash.toLowerCase()) throw new PaymentError("invalid_payload", "userOpHash does not match the operation");

    // 5. The operation pays exactly what the 402 asked for, and nothing else.
    const decoded = decodePaymentOp(op, this.cfg);
    checkPaysRequirements(decoded, req);

    // 6. The nonce lane is the one this payment id and deadline derive.
    if (op.nonce >> 64n !== paymentNonceKey(paymentId, validUntil)) {
      throw new PaymentError("invalid_payload", "nonce lane does not match paymentId and validUntil");
    }
    return { op, userOpHash, decoded, payer: getAddress(op.sender), validUntil, maxTimeoutSeconds: req.maxTimeoutSeconds };
  }

  /** Checks against the chain: replay, signature, funds, TransferGate and simulation. */
  private async checkChain({ op, userOpHash, decoded, payer, settleDeadline }: Parsed, opts: { rejectSettled: boolean }): Promise<Checked> {
    if (opts.rejectSettled && this.store.get(userOpHash)) throw new PaymentError("already_settled", "this operation was already settled");
    const current = await this.chain.client.readContract({
      address: this.cfg.entryPoint,
      abi: entryPointAbi,
      functionName: "getNonce",
      args: [op.sender, op.nonce >> 64n],
    });
    if (current <= op.nonce && settleDeadline !== undefined && this.now() < settleDeadline) {
      nonceUsedPastGrace(this.store, userOpHash, this.now, false, this.log);
    }
    if (current !== op.nonce) throw new PaymentError("nonce_used", `account nonce is ${current}, operation uses ${op.nonce}`);

    // 7. Signature: the owner's, checked the way the account will check it.
    await this.checkSignature(op, userOpHash);

    // 8. Funds: payment plus gas fee, in the payment token. Without a paymaster the account's CENT must cover the gas instead.
    if (!op.paymaster) {
      const needed = requiredPrefund(op);
      const have = await centAvailable(this.chain, op.sender);
      if (have < needed) throw new PaymentError("insufficient_funds", `CENT deposit plus balance ${have} is below the ${needed} the operation may need for gas`);
    }
    const balance = await this.chain.client.readContract({ address: decoded.token, abi: erc20Abi, functionName: "balanceOf", args: [op.sender] });
    if (balance < decoded.amount + (decoded.gasFee ?? 0n)) {
      throw new PaymentError("insufficient_funds", `balance ${balance} is below payment ${decoded.amount} plus gas ${decoded.gasFee ?? 0n}`);
    }

    // 9. TransferGate, as the account will run it.
    for (const call of decoded.calls) {
      let reject: number;
      try {
        const r = await this.chain.client.readContract({
          address: this.cfg.transferGate,
          abi: transferGateAbi,
          functionName: "checkApproval",
          args: [call.to, call.value, call.data],
          account: op.sender,
        });
        reject = Number(r.reject);
      } catch (e) {
        throw new PaymentError("transfer_gate_unavailable", `TransferGate check failed: ${publicMessage(e)}`, e);
      }
      if (reject !== 0) {
        const name = TRANSFER_GATE_REASONS[reject] ?? `UNKNOWN(${reject})`;
        throw new PaymentError(name === "PENDING" ? "transfer_gate_pending" : "transfer_gate_blocked", `TransferGate: ${name}`);
      }
    }

    // 10. The bundler can simulate it.
    try {
      await bundlerRpc(this.chain, "eth_estimateUserOperationGas", [opToWire(op), this.cfg.entryPoint]);
    } catch (e) {
      throw new PaymentError("simulation_failed", publicMessage(e, 1_000), e);
    }

    return { op, userOpHash, decoded, payer };
  }

  private async checkSignature(op: UserOp, userOpHash: Hex): Promise<void> {
    const code = await this.chain.client.getCode({ address: op.sender });
    if (code && code !== "0x") {
      let magic: Hex | undefined;
      try {
        magic = await this.chain.client.readContract({ address: op.sender, abi: accountAbi, functionName: "isValidSignature", args: [userOpHash, op.signature] });
      } catch {
        /* a revert is an invalid signature */
      }
      if (magic !== MAGIC_VALUE) throw new PaymentError("invalid_signature", "the account does not accept this signature");
      return;
    }
    // Undeployed: the operation must deploy exactly this account, and its owner must have signed.
    if (!op.factory || !op.factoryData || !isAddressEqual(op.factory, this.cfg.accountFactory)) {
      throw new PaymentError("invalid_signature", "the account is not deployed and the operation does not deploy it through the account factory");
    }
    let owner: Address, publicKey: readonly [Hex, Hex], salt: bigint;
    try {
      const d = decodeFunctionData({ abi: accountFactoryAbi, data: op.factoryData });
      if (d.functionName !== "createAccount") throw new Error("not createAccount");
      [owner, publicKey, salt] = d.args as unknown as [Address, readonly [Hex, Hex], bigint];
    } catch {
      throw new PaymentError("invalid_signature", "factoryData is not a createAccount call");
    }
    if (publicKey[0] !== ZERO32 || publicKey[1] !== ZERO32) throw new PaymentError("invalid_signature", "only EOA-owned accounts are accepted");
    const derived = await this.chain.client.readContract({ address: this.cfg.accountFactory, abi: accountFactoryAbi, functionName: "getAddress", args: [owner, publicKey, salt] });
    if (!isAddressEqual(derived, op.sender)) throw new PaymentError("invalid_signature", "factoryData deploys a different account than the sender");
    let signer: Address | undefined;
    try {
      signer = await recoverAddress({ hash: hashMessage({ raw: userOpHash }), signature: op.signature });
    } catch {
      /* falls through */
    }
    if (!signer || !isAddressEqual(signer, owner)) throw new PaymentError("invalid_signature", "the signature is not the account owner's");
  }

  // --- settle ---------------------------------------------------------------

  async settle(payload: PaymentPayload, requirements: PaymentRequirements): Promise<SettleResponse> {
    const hash = (payload.payload as Partial<UserOpPaymentPayload>)?.userOpHash;
    const key = typeof hash === "string" ? hash.toLowerCase() : undefined;
    if (key) {
      // One settlement, one claimant. A payment that is final, or being settled for another request,
      // is never reported as a success again, or one payment could serve many requests.
      if (this.store.get(key)) return this.fail("already_settled", "this operation was already settled");
      if (this.inflight.has(key)) return this.fail("already_settling", "another request is settling this payment");
    }
    const run = this.settleOnce(payload, requirements).finally(() => key && this.inflight.delete(key));
    if (key) this.inflight.set(key, run);
    return run;
  }

  /** The full revert reason goes to the log; the response carries it cleaned and capped. */
  private revertReason(hash: string, reason: string): string {
    this.log({ event: "userop_reverted", hash, reason: logMessage(reason) });
    return publicMessage(reason, 1_000);
  }

  private fail(reason: string, message: string, payer?: Address, transaction = ""): SettleResponse {
    return { success: false, errorReason: reason, errorMessage: message, payer, transaction, network: NETWORK };
  }

  private async confirmReceipt(c: Checked, located: OpReceipt) {
    if (!located.transactionHash) return undefined;
    // A locator provides the transaction hash. Only the chain receipt establishes execution.
    const receipt = await this.chain.client.getTransactionReceipt({ hash: located.transactionHash });
    if (receipt.status !== "success") return undefined;
    const outcome = userOperationOutcome(receipt.logs, this.cfg.entryPoint, c.userOpHash, c.payer, c.op.nonce, c.decoded);
    if (outcome === undefined) return undefined;
    return { ...located, outcome };
  }

  /** ERC-7769 permits a null lookup result for a queued operation. Only a positive answer is evidence. */
  private async opKnown(hash: Hex): Promise<boolean> {
    try {
      const found = await bundlerRpc(this.chain, "eth_getUserOperationByHash", [hash]);
      return found !== null && typeof found === "object";
    } catch {
      return false;
    }
  }

  /**
   * Whether a claimed payment whose checks failed with `reason` may still land, so the answer must stay retryable:
   * its nonce is used (mined, not yet visible to the receipt lookup), or its deadline passed (the facilitator
   * enforces it, the chain does not). No read ends that before the claim expires: a lagging node can miss a copy.
   */
  private mayStillLand(c: Parsed, reason: string): boolean {
    return this.store.isClaimed(c.userOpHash) && (reason === "nonce_used" || reason === "payment_expired");
  }

  /** Whether the operation's nonce has been used on chain; undefined if the RPC cannot say. */
  private async nonceUsed(op: UserOp): Promise<boolean | undefined> {
    try {
      const current = await this.chain.client.readContract({ address: this.cfg.entryPoint, abi: entryPointAbi, functionName: "getNonce", args: [op.sender, op.nonce >> 64n], blockTag: "latest" });
      return current > op.nonce;
    } catch {
      return undefined;
    }
  }


  /**
   * Runs a chain read within the settle deadline: undefined if it fails or has not answered by then. Every read in
   * a settle goes through this, so a settle never runs past its window.
   */
  private async within<T>(deadline: number, read: () => Promise<T>): Promise<T | undefined> {
    const left = deadline - this.now();
    if (left <= 0) return undefined;
    return withDeadline(read(), left).catch(() => undefined);
  }

  /** Waits one poll interval, or less if the deadline comes first. */
  private pause(deadline: number) {
    return new Promise((r) => setTimeout(r, Math.max(0, Math.min(this.pollIntervalMs, deadline - this.now()))));
  }

  private async settleOnce(payload: PaymentPayload, req: PaymentRequirements): Promise<SettleResponse> {
    // The whole settle, lookups, checks and submission included, fits in one window.
    const deadline = this.now() + this.settleTimeoutMs;
    let c: Parsed;
    try {
      c = { ...this.parse(payload, req), settleDeadline: deadline };
    } catch (e) {
      const v = this.invalid(e, "unexpected_settle_error");
      return this.fail(v.invalidReason ?? "unexpected_settle_error", v.invalidMessage ?? "", undefined);
    }
    // A claim this process recorded too late and could not release stands for no submission: release it first.
    if (!releaseUnsent(this.store, this.unsent, c.userOpHash, this.log)) return this.fail("store_unavailable", STORE_UNAVAILABLE, c.payer);
    // A success is reported only once it is durably recorded, so one payment is never a success twice (SPEC 2.3).
    // If the write fails, the claim stays and resending the same payload records and reports it once storage works.
    const remember = (r: SettleResponse) => {
      try {
        this.store.set(c.userOpHash, r);
      } catch (e) {
        this.log({ event: "store_error", hash: c.userOpHash, error: logMessage(e) });
        if (r.success) return this.fail("settle_unrecorded", "the payment executed but could not be recorded; resend the same payload", c.payer, r.transaction);
      }
      return r;
    };
    const succeeded = (transaction: string | undefined): SettleResponse => ({
      success: true,
      payer: c.payer,
      transaction: transaction ?? "",
      network: NETWORK,
      amount: c.decoded.amount.toString(),
    });

    // The operation may already be on chain from an earlier attempt that timed out. It is reported to this
    // caller only if this facilitator claimed it before submitting; otherwise it was settled elsewhere, or its
    // record was lost, and reporting it again could serve a second request for one payment.
    // A bundler reply blocks submission even when its receipt is incomplete.
    let hasBundlerReceipt = false;
    const bundles = new Map<string, OpReceipt>();
    type Confirmation = Awaited<ReturnType<typeof this.confirmReceipt>>;
    const checks = new Map<string, Promise<{ result: Confirmation }>>();
    let confirmed: Confirmation;
    const pollDeadline = () => Math.min(deadline, this.now() + Math.max(1, this.pollIntervalMs));
    const lookUp = async () => {
      const reported = await getOpReceipt(this.chain, c.userOpHash);
      if (reported) hasBundlerReceipt = true;
      if (reported?.transactionHash) {
        const hash = reported.transactionHash.toLowerCase();
        bundles.delete(hash);
        bundles.set(hash, reported);
        if (bundles.size > MAX_BUNDLE_CANDIDATES) {
          const oldest = bundles.keys().next().value!;
          bundles.delete(oldest);
        }
      }
      return reported;
    };
    // Give each candidate a turn while keeping one receipt read in flight per hash.
    const confirmBundle = async (hash: Hex, located: OpReceipt) => {
      const key = hash.toLowerCase();
      const completed = await this.within(pollDeadline(), () => {
        let check = checks.get(key);
        if (!check) {
          check = this.confirmReceipt(c, located).catch(() => undefined).then((result) => ({ result }));
          checks.set(key, check);
          const pending = check;
          void pending.then(({ result }) => {
            if (result && !confirmed) confirmed = result;
            if (!bundles.has(key) && checks.get(key) === pending) checks.delete(key);
          });
        }
        return check;
      });
      if (completed) checks.delete(key);
      return completed?.result;
    };
    let receipt = await this.within(deadline, lookUp);
    const alreadySettled = (hash: Hex) =>
      this.fail("already_settled", "the bundler located this operation and the facilitator has no submission claim for it", c.payer, hash);
    const initial = receipt;
    if (initial?.transactionHash && !this.store.isClaimed(c.userOpHash)) return alreadySettled(initial.transactionHash);
    if (initial?.transactionHash) confirmed = await confirmBundle(initial.transactionHash, initial);
    if (initial && !confirmed) {
      // The locator still blocks submission. Leave receipt recovery available to search the chain.
      receipt = undefined;
    }
    let recovered: OpReceipt | undefined;
    let refresh: Promise<true> | undefined;
    const refreshLocation = () => refresh ??= lookUp().then(() => true as const, () => true as const);
    const pollBundles = async (): Promise<SettleResponse | undefined> => {
      while (!confirmed && this.now() < deadline) {
        const candidates = [...bundles.values()];
        if (recovered?.transactionHash && !bundles.has(recovered.transactionHash.toLowerCase())) {
          candidates.unshift(recovered);
        }
        for (const located of candidates) {
          if (!located.transactionHash) continue;
          if (!this.store.isClaimed(c.userOpHash)) return alreadySettled(located.transactionHash);
          const result = await confirmBundle(located.transactionHash, located);
          confirmed ??= result;
          if (confirmed) break;
        }
        if (confirmed) break;
        await this.pause(deadline);
        // Refresh the location while also retrying known bundle receipts.
        const refreshDeadline = hasBundlerReceipt || recovered ? pollDeadline() : deadline;
        if (await this.within(refreshDeadline, refreshLocation)) refresh = undefined;
      }
      return undefined;
    };
    // A located but unconfirmed bundle can be re-bundled while history recovery is running.
    let polling = initial?.transactionHash && !confirmed ? pollBundles() : undefined;
    // The answer when no receipt shows up in time. While this facilitator holds the claim, a retry can still find
    // the receipt, so that answer is always settle_timeout.
    const noReceipt = this.fail("settle_timeout", "no receipt within the settle window; resend the same payload", c.payer);
    let confirmedNonceUsed: boolean | undefined;
    if (!receipt && this.store.isSubmitted(c.userOpHash)) {
      confirmedNonceUsed = await this.within(deadline, () => this.nonceUsed(c.op));
      const pastGrace = nonceUsedPastGrace(this.store, c.userOpHash, this.now, confirmedNonceUsed, this.log);
      if (confirmedNonceUsed) {
        const earliest = c.validUntil - MAX_TIMEOUT_SECONDS - CLOCK_SKEW_SECONDS - HISTORY_TIMESTAMP_MARGIN_SECONDS;
        const historical = await this.within(deadline, () => this.operationHistory.find(
          this.chain, c.userOpHash, c.payer, c.op.nonce, earliest, () => this.now() < deadline,
        ));
        if (historical === "nonce_unused") {
          nonceUsedPastGrace(this.store, c.userOpHash, this.now, false, this.log);
        } else if (historical && "absentAt" in historical) {
          if (pastGrace) {
            const stillAbsent = await this.within(deadline, lookUp);
            if (stillAbsent === null) {
              const { absentAt } = historical;
              const canonical = await this.within(deadline, () => this.chain.client.getBlock({ blockNumber: absentAt.number }));
              if (!canonical) return noReceipt;
              if (canonical.hash !== absentAt.hash) {
                nonceUsedPastGrace(this.store, c.userOpHash, this.now, false, this.log);
                return noReceipt;
              }
              const used = this.fail("nonce_used", "the confirmed nonce advanced and the payment receipt did not appear", c.payer);
              return recordNonceUsed(this.store, c.userOpHash, used, noReceipt, this.log);
            }
            receipt = stillAbsent;
          }
        } else if (historical) {
          receipt = historical;
        }
      }
    }
    if (!receipt && !confirmedNonceUsed) {
      let submit = true;
      try {
        submit = !hasBundlerReceipt;
        if (submit) {
          this.checkDeadline(c);
          c = { ...c, ...(await withDeadline(this.checkChain(c, { rejectSettled: false }), deadline - this.now())) };
        }
      } catch (e) {
        if (e instanceof SettleDeadlineError) {
          this.log({ event: "settle_checks_timeout", hash: c.userOpHash });
          return this.fail("settle_timeout", "the checks did not finish within the settle window; nothing was submitted in this attempt; an earlier submission may still land; resend the same payload", c.payer);
        }
        const v = this.invalid(e, "unexpected_settle_error");
        // Submitted here before and it may still land: wait for the receipt instead of failing, and never submit it
        // again (past its deadline, or with its nonce used).
        // If validUntil passed during the checks, recovery goes by that, not by the failed check.
        const reason = isExpired(c.validUntil, this.now()) ? "payment_expired" : v.invalidReason ?? "";
        if (!this.mayStillLand(c, reason)) return this.fail(v.invalidReason ?? "unexpected_settle_error", v.invalidMessage ?? "", c.payer);
        submit = false;
      }
      let submittedAt = this.now();
      let claimedBefore = false;
      if (submit && !hasBundlerReceipt) {
        const next = claimSubmission({
          store: this.store, hash: c.userOpHash, validUntil: c.validUntil, deadline, now: this.now, log: this.log, unsent: this.unsent,
          fail: (reason, message) => this.fail(reason, message, c.payer),
        });
        if ("answer" in next) return next.answer;
        ({ submit, submittedAt, claimedBefore } = next);
      }
      if (submit && !hasBundlerReceipt) {
        try {
          await withDeadline(sendUserOp(this.chain, c.op), deadline - submittedAt);
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          if (/already (known|in)|duplicate|replacement/i.test(message)) {
            // Submitted before: wait for its receipt.
          } else if (refusedOnSubmit(e)) {
            // A refusal is final only if neither the chain nor the bundler shows this operation: a bundler can
            // refuse a resend because the first copy landed, or because it is still queued (getNonce does not see
            // the queue, and not every bundler words a duplicate in a way the check above recognizes).
            receipt = await this.within(deadline, lookUp);
            // A pending operation may be invisible to both the bundler lookup and the confirmed nonce.
            if (!receipt && !claimedBefore &&
                (await this.within(deadline, () => this.opKnown(c.userOpHash))) !== true &&
                (await this.within(deadline, () => this.nonceUsed(c.op))) === false) {
              releaseClaim(this.store, c.userOpHash, this.log);
              this.log({ event: "payment_error", reason: "userop_rejected", error: logMessage(e) });
              return this.fail("userop_rejected", publicMessage(e, 1_000), c.payer);
            }
            // The operation is queued, or its nonce is used (by it, or another from the same account), or the RPC cannot say.
            this.log({ event: "submit_unknown", hash: c.userOpHash, error: logMessage(e) });
          } else {
            // No answer (a lost connection, a timeout, a 5xx status): the bundler may have accepted it. The claim
            // stays and the receipt decides; a settle_timeout is retried with the same payload and reconciles it.
            this.log({ event: "submit_unknown", hash: c.userOpHash, error: logMessage(e) });
          }
        }
      }
    }
    recovered = receipt ?? undefined;
    const pollingResult = await (polling ??= pollBundles());
    if (pollingResult) return pollingResult;
    if (!confirmed) return noReceipt;
    if (confirmed.outcome === "reverted") {
      return remember(this.fail("userop_reverted", confirmed.reason ? this.revertReason(c.userOpHash, confirmed.reason) : "the operation reverted on chain", c.payer, confirmed.transactionHash ?? ""));
    }
    if (confirmed.outcome === "missing") {
      return remember(this.fail("payment_transfer_missing", TRANSFER_MISSING, c.payer, confirmed.transactionHash ?? ""));
    }
    return remember(succeeded(confirmed.transactionHash));
  }
}

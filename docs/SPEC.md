# x402 on Incentiv: protocol specification

This document specifies two x402 v2 payment schemes for Incentiv mainnet, `incentiv-eoa-tx` and `incentiv-userop`, and the facilitator that verifies and settles them. It follows the x402 v2 specification (`x402-foundation/x402`): the `PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE` and `PAYMENT-RESPONSE` headers, `PaymentRequirements`, `PaymentPayload`, and the facilitator's `/verify`, `/settle` and `/supported` endpoints. Only what is specific to Incentiv is described here.

## 1. Network and contracts

| Item | Value |
| --- | --- |
| Network | `eip155:24101` |
| Asset | USDC `0x16e43840d8D79896A389a3De85aB0B0210C05685`, 6 decimals |
| EntryPoint (ERC-4337 v0.7) | `0x3eC61c5633BBD7Afa9144C6610930489736a72d4` |
| Account factory | `0xfED842F3C1d054361A840AE863C0b72db5CB2a32` |
| Unified Token Paymaster | `0x43000f785EB43BcB4961C5c70276eD00e088972c` |
| TransferGate | `0x66F51d740d0Ab781bc525B52d0d35D0585086Aa1` |

## 2. Rules common to both schemes

### 2.1 PaymentRequirements

| Field | Rule |
| --- | --- |
| `scheme` | `incentiv-eoa-tx` or `incentiv-userop` |
| `network` | `eip155:24101` |
| `asset` | The USDC address above. Any other asset is `asset_mismatch`. |
| `amount` | Atomic units, at least 1. The payment must equal it exactly. Anything else is `invalid_payment_requirements`. |
| `payTo` | The recipient address |
| `maxTimeoutSeconds` | A positive integer, capped at 300; 120 is recommended. Anything else is `invalid_payment_requirements`. |
| `extra` | Scheme-specific (sections 3.1 and 4.1) |

### 2.2 Deadline

The payer chooses a deadline `validUntil` (Unix seconds), normally signing time plus `maxTimeoutSeconds`, and binds it into what it signs (sections 3.3 and 4.3). The facilitator refuses a payment when `validUntil ≤ now` (`payment_expired`). It also refuses one when `validUntil > now + min(maxTimeoutSeconds, 300) + 5`, which is `invalid_payment_requirements`; the 5 seconds allow for clock skew.

The chain does not enforce the deadline. A signed payment that is never settled remains valid on chain until its nonce is used. Section 6 describes cancellation.

### 2.3 One settlement, one claimant

A payment is reported as a success to at most one `/settle` call. A later or concurrent `/settle` for the same payment answers `success: false` with `already_settled` or `already_settling`. This stops one payment from serving several requests that carry the same payload.

Just before submitting a payment, the facilitator records a **claim** for the submission attempt in durable storage. It retains the claim for seven days (the result lifetime), including when the submission response is lost. Resubmission keeps the original lifetime. A receipt found on chain is reported as a success only when the facilitator holds the claim. Without a claim the answer is `already_settled`.

After `settle_timeout`, retry the same payload. The facilitator looks for its receipt before checking the deadline, which the facilitator enforces and the chain does not. A submitted payment can still land after its deadline, so a retry without a receipt waits within the settle window and can return `settle_timeout` again. The deadline is read again when the checks fail, since it can pass while they run; past it, a submitted payment stays retryable whatever the checks failed on. When a retry finds the receipt absent and the chain's `latest` nonce advanced, the facilitator records the time of that observation. A later retry returns final `nonce_used` once the two-minute grace period has passed, another receipt lookup confirms absence, and the snapshot establishing the nonce advance is still canonical. A receipt that appears during the grace period is handled normally. Pending nonces and inconclusive RPC reads alone cannot end the claim. For a user operation whose bundler receipt is unavailable, the facilitator also searches EntryPoint logs from before the earliest submission window through a block at which the nonce is advanced. A matching operation can be recovered even when the bundler no longer indexes it. An incomplete search keeps the claim retryable.

The facilitator may release a claim on a definite first-submission refusal when the nonce is unused and neither a receipt nor evidence of a queued copy appears. For EOA payments, the pending nonce is checked for this decision. For user operations, `eth_getUserOperationByHash` can return null for a queued copy. A refused resend therefore keeps any earlier claim. A definite refusal is a JSON-RPC error other than an internal error (`-32603`) sent with a 2xx or 4xx status other than 408, or an HTTP 4xx status other than 408; a 408 or 5xx status is never a refusal, whatever its body says. From the RPC, answers about the node rather than the payment (HTTP 403, 408, 413, 429 and 5xx; JSON-RPC `-1`, `-32005`, `429` and `-32603`) are not refusals. A payment is sent once per settle, but a settle retried after `settle_timeout` sends it again, and that resend can be refused because the first copy landed or is still pending. So for an EOA transfer, a nonce refusal (`nonce too low` and similar wordings), or any refusal of a resend after an earlier settle submitted the payment, keeps the claim without relying on a read: behind a load-balanced RPC, the receipt and nonce reads can reach a node that has not seen the payment yet. If the submission got no answer (a lost connection, a timeout, a 5xx status or an internal error), the payment may have been accepted. The claim is kept, the facilitator waits for the receipt as usual, and a `settle_timeout` is retried with the same payload. If the payment did land, the retry reports it once. A retry can submit the payment again while its original deadline is open and its checks still pass.

A settle has a single 60-second window for checks, submission and polling. If the checks run out of time, the facilitator answers `settle_timeout` without submitting in that attempt. A payment submitted in an earlier attempt may still land; retry the same payload. Recording the claim takes time too, so the facilitator checks the window and `validUntil` again right before the submission. If either has run out, nothing is submitted. A first attempt releases the claim it recorded and answers `payment_expired` if `validUntil` has passed, and `settle_timeout` otherwise; a payment that an earlier settle submitted keeps its claim and waits for its receipt. A submission that has not answered by the end of the window counts as no answer.

**Result persistence.** A confirmed execution without the required USDC log returns `payment_transfer_missing` even if the result cannot be recorded. The claim then keeps its original lifetime.

A success is reported only after it is durably recorded. If storage fails after the payment executed, the answer is `settle_unrecorded`; the submission claim remains available, and the same payload can be reported once storage works. A failure that cannot be recorded (`tx_reverted`, `userop_reverted`) is answered as is and keeps its original claim lifetime. Because the payment's nonce is used by then, `/verify` accepts a payload whose claim this facilitator holds and whose payment executed successfully, skipping the chain checks, and also one whose claim it holds and that may still land by the rules above (no receipt yet, and either its nonce is used or its deadline has passed; no read ends this while the claim lasts); the settle that follows waits for the receipt and never submits it again, so a merchant that verifies before every settle can retry it too (the same applies after `settle_timeout`). If the claim itself cannot be recorded, the answer is `store_unavailable` and nothing is submitted. A resend of a payment that an earlier settle submitted is not sent again then either, but waits for the receipt of the earlier copy. The answer is the same when a claim recorded too late to submit cannot be released, and the payment stays retryable. The facilitator then knows that nothing was submitted: `/verify` does not count that claim, and the next settle of the payment releases it before anything else. After a restart that is no longer known, and the claim stays until it expires.

A custom `SettledStore` must implement the submission recovery methods. `claimForSubmission` durably records the attempt before the network call and keeps the original claim for `RESULT_TTL_MS` across restarts and resends. `isSubmitted` reports whether that claim is active. `nonceUsedPastGrace` starts the grace period on a confirmed advance, clears it on a confirmed unused nonce even if a write fails, and reports when `NONCE_USED_GRACE_MS` has elapsed. After a restart, a fresh confirmed advance starts a new grace period. Persisting a terminal result clears the claim and observation. Update older custom stores to implement these methods before passing them to either facilitator. Custom stores can also implement `getOperationCheckpoint` and `saveOperationCheckpoint` to preserve history progress across restarts. The facilitator can use a bounded in-memory cache when those methods are unavailable.

### 2.4 Order of operations

The facilitator answers `/verify` without changing any state. `/settle` repeats every check before submitting, because balances, nonces and TransferGate state can change between the two calls. A resource server serves the content only after `/settle` reports `success: true`. In the default authorization flow the handler can run before settlement, including during recovery of an expired submission claim. Use `extra.paymentFlow = "upfront"` for routes that need successful settlement before handler execution. A later handler failure does not undo upfront settlement.

## 3. Scheme `incentiv-eoa-tx`

The payer is an externally owned account. It pays with a signed EIP-1559 transaction that transfers USDC, and pays the gas in CENT.

### 3.1 PaymentRequirements

`extra` is `{}` in the default authorization flow. For upfront settlement it contains `paymentFlow: "upfront"` (2.4).

### 3.2 Payload

```json
{ "signedTransaction": "0x02…" }
```

### 3.3 The transaction

1. It is a type-2 (EIP-1559) transaction in canonical encoding, with `chainId` 24101, `to` = `asset` and `value` 0.
2. `data` is `transfer(payTo, amount)` in canonical ABI encoding.
3. `gas` is at most 120,000.
4. `accessList` holds exactly one entry with no storage keys: the deadline marker. Its address is the bytes `78343032` ("x402"), then `validUntil` as a big-endian `uint64`, then 8 zero bytes. Because the access list is signed, so is the deadline.
5. `nonce` is the sender's next confirmed nonce. A payer with a pending transaction waits until it is mined; the reference client refuses to sign until then.

The payer is the address recovered from the signature. The signature's `s` is at most `secp256k1n / 2` (EIP-2), as the chain requires; a higher `s` is refused with `invalid_signature`.

### 3.4 Verification

Checks run in this order and stop at the first failure.

| # | Check | Reason |
| --- | --- | --- |
| 1 | `x402Version` is 2; `scheme` and `network` match; `accepted.asset`, `accepted.payTo` and `accepted.amount` equal the requirements | `invalid_x402_version`, `invalid_scheme`, `invalid_network`, `invalid_payment_requirements` |
| 2 | The transaction has the shape in 3.3; a sender is recovered | `invalid_payload`, `invalid_signature` |
| 3 | The deadline (2.2) | `payment_expired`, `invalid_payment_requirements` |
| 4 | The transfer pays exactly `amount` of `asset` to `payTo` | `asset_mismatch`, `payto_mismatch`, `amount_mismatch` |
| 5 | The transaction hash was not already settled | `already_settled` |
| 6 | No other payment from this sender is being settled | `payer_busy` |
| 7 | `nonce` equals the sender's confirmed transaction count | `nonce_used` |
| 8 | The sender's USDC covers `amount`, and its CENT covers `gas × maxFeePerGas` | `insufficient_funds` |
| 9 | An `eth_call` of the transfer from the sender succeeds | `simulation_failed` |
| 10 | `TransferGate.checkApproval` approves the transfer, called from the sender | `transfer_gate_pending`, `transfer_gate_blocked`, `transfer_gate_unavailable` |

### 3.5 Settlement

1. If the transaction already has a receipt, report its outcome when this facilitator holds the claim (2.3), and `already_settled` otherwise.
2. Otherwise mark the sender busy, check the deadline, repeat checks 7 to 10, record the claim, check the deadline and the settle window again (2.3), and submit it with `eth_sendRawTransaction`.
3. Wait for a receipt until 60 seconds after step 1 started.

| Outcome | Response |
| --- | --- |
| Successful receipt with a USDC `Transfer(payer, payTo, amount)` log | `success: true`, `transaction` = the transaction hash, `payer`, `amount` |
| Successful receipt without the exact USDC transfer log | `success: false`, `payment_transfer_missing` |
| Receipt with status reverted | `success: false`, `tx_reverted` |
| `validUntil` or the settle window runs out between the checks and the submission (2.3) | First attempt: `success: false`, `payment_expired` or `settle_timeout`; the claim is released. After an earlier submission, the claim is kept and the receipt is awaited |
| A check fails after `validUntil` passed while the checks ran, and an earlier settle submitted the payment (2.3) | The claim is kept and the receipt is awaited; without one, `settle_timeout` |
| The RPC refuses the transaction (a JSON-RPC error, or a 4xx status, that is not transient; 2.3) on its first submission, not for its nonce, and the chain shows neither its receipt nor its nonce used, pending included | `success: false`, `tx_rejected`; the claim is released |
| The RPC refuses it, but its receipt exists | The receipt is reported as above |
| The RPC refuses it for its nonce, or refuses a resend after an earlier settle submitted it, or the sender's nonce is used or pending, without a receipt | The claim is kept and the receipt is awaited; without one, `settle_timeout` |
| No answer to the submission (2.3) | The claim is kept and the receipt is awaited as above |
| No receipt within 60 seconds | `success: false`, `settle_timeout` |

## 4. Scheme `incentiv-userop`

The payer is an Incentiv smart account controlled by an owner EOA. It pays with a signed ERC-4337 user operation, which the facilitator submits through the bundler.

### 4.1 PaymentRequirements

`extra.entryPoint` is the EntryPoint address in section 1. For upfront settlement, `extra` also contains `paymentFlow: "upfront"` (2.4).

### 4.2 Payload

```json
{
  "userOperation": { "sender": "0x…", "nonce": "0x…", "callData": "0x…", "…": "unpacked v0.7 fields, hex strings" },
  "userOpHash": "0x…",
  "paymentId": "0x<32 bytes>",
  "validUntil": 1763300000
}
```

`factory` and `factoryData` are present only on an account's first operation. The `paymaster*` fields are present only when gas is paid through the paymaster.

### 4.3 The user operation

1. **Calls.** `callData` is the account's `executeBatch(dest[], value[], func[])` in canonical encoding. It holds exactly one of these two forms:
   - with the paymaster: `asset.transfer(paymaster, fee)`, then `asset.transfer(payTo, amount)`; `paymasterData` is empty;
   - without a paymaster: `asset.transfer(payTo, amount)` only, with gas paid in CENT from the account's EntryPoint deposit and balance.

   Every `value` is 0. Each transfer uses canonical ABI encoding.
2. **Nonce lane.** The nonce key (its upper 192 bits) is the top 192 bits of `keccak256(abi.encode(bytes32 paymentId, uint64 validUntil))`. The sequence is the account's current one on that key. Each payment therefore has its own lane, and the signature, which covers the nonce, also covers the deadline. Two operations with the same `paymentId` and `validUntil` share a nonce, so at most one executes.
3. **Signature.** It is the owner's ECDSA signature over the EIP-191 message hash of `userOpHash`.
4. **First payment.** An account that is not deployed yet is deployed by its first payment. `factoryData` must be `createAccount(owner, [0, 0], salt)` on the factory, the factory's `getAddress` for those arguments must equal `sender`, and the signature must recover `owner`.

### 4.4 Verification

| # | Check | Reason |
| --- | --- | --- |
| 1 | `x402Version` is 2; `scheme` and `network` match; `accepted` matches the requirements; `extra.entryPoint` is the EntryPoint | `invalid_x402_version`, `invalid_scheme`, `invalid_network`, `invalid_payment_requirements` |
| 2 | The payload's fields are well formed | `invalid_payload` |
| 3 | The deadline (2.2) | `payment_expired`, `invalid_payment_requirements` |
| 4 | `userOpHash` equals the EntryPoint v0.7 hash of `userOperation` | `invalid_payload` |
| 5 | The calls have one of the forms in 4.3 and pay exactly `amount` of `asset` to `payTo` | `invalid_payload`, `asset_mismatch`, `payto_mismatch`, `amount_mismatch` |
| 6 | The nonce key is the lane derived from `paymentId` and `validUntil` | `invalid_payload` |
| 7 | The operation was not already settled | `already_settled` |
| 8 | The nonce equals `EntryPoint.getNonce(sender, key)` | `nonce_used` |
| 9 | For a deployed account, `isValidSignature(userOpHash, signature)` returns `0x1626ba7e`; for an undeployed one, the rules in 4.3 item 4 hold | `invalid_signature` |
| 10 | Without a paymaster, the account's EntryPoint deposit plus balance covers all gas limits at `maxFeePerGas` | `insufficient_funds` |
| 11 | The account's USDC covers `amount` plus the paymaster fee | `insufficient_funds` |
| 12 | `TransferGate.checkApproval` approves every call, called from the account | `transfer_gate_pending`, `transfer_gate_blocked`, `transfer_gate_unavailable` |
| 13 | The bundler simulates it (`eth_estimateUserOperationGas`) | `simulation_failed` |

### 4.5 Settlement

1. If the operation already has a receipt, report its outcome when this facilitator holds the claim (2.3), and `already_settled` otherwise.
2. Otherwise check the deadline, repeat checks 8 to 13, record the claim, check the deadline and the settle window again (2.3), and submit it with `eth_sendUserOperation`.
3. Use `eth_getUserOperationReceipt` to locate the bundle, then read the transaction receipt from the chain RPC within 60 seconds after step 1 started. An operation receipt requires a matching EntryPoint `UserOperationEvent` in a successful bundle. The event's `success` determines whether the operation reverted. For success, the exact USDC `Transfer(payer, payTo, amount)` log must appear after the preceding EntryPoint `UserOperationEvent` (or `BeforeExecution` for the first operation) and before the operation's own event.

For a claimed submission with an advanced nonce and no bundler receipt, search EntryPoint history within the same settle window (2.3). Receipt and absence proofs use exact block hashes on the chain of the snapshot where the nonce has advanced. A retry reuses a checkpoint after the parent links from the current snapshot reach the checkpoint's block hash. The file store periodically saves checkpoints for active submission claims so recovery can resume after restart. RPC reads can be batched, and a block bloom that excludes the operation skips its log lookup. On pruned RPCs an old claim may need several settle windows to complete the proof after grace.

| Outcome | Response |
| --- | --- |
| Successful operation with the exact USDC transfer log in its execution | `success: true`, `transaction` = the bundle transaction hash, `payer` = the account, `amount` |
| Successful operation without the exact USDC transfer log | `success: false`, `payment_transfer_missing` |
| Receipt with `success: false` | `success: false`, `userop_reverted` |
| `validUntil` or the settle window runs out between the checks and the submission (2.3) | First attempt: `success: false`, `payment_expired` or `settle_timeout`; the claim is released. After an earlier submission, the claim is kept and the receipt is awaited |
| A check fails after `validUntil` passed while the checks ran, and an earlier settle submitted the payment (2.3) | The claim is kept and the receipt is awaited; without one, `settle_timeout` |
| The bundler definitively refuses a first submission (2.3), and no receipt, queued copy, or advanced nonce is visible | `success: false`, `userop_rejected`; the claim is released |
| The bundler refuses it, but its receipt exists | The receipt is reported as above |
| The bundler refuses a resend, reports a queued copy, or the account's nonce is used, and no receipt is visible | The claim is kept and the receipt is awaited; without one, `settle_timeout` |
| No answer to the submission (2.3) | The claim is kept and the receipt is awaited as above |
| No receipt within 60 seconds | `success: false`, `settle_timeout` |
| Reverted bundle or no matching operation event | The facilitator keeps polling for a matching EntryPoint `UserOperationEvent` and answers `settle_timeout` if the window ends. Only a matching event with `success: false` establishes `userop_reverted` |
| The bundler locates a bundle before the chain RPC confirms the operation | With a prior claim, the facilitator checks recent bundle candidates until one is confirmed or the window ends with `settle_timeout`. Without a claim, it answers `already_settled` |
| The bundler returns an operation receipt without a bundle hash | The facilitator rechecks the lookup without creating a claim or resubmitting |

## 5. Facilitator HTTP API

| Method and path | Body or query | Response |
| --- | --- | --- |
| `GET /supported` | | `{ kinds: [{ x402Version: 2, scheme, network: "eip155:24101" }, …], extensions: ["bazaar", "incentiv-listing"], signers: { "eip155:24101": [] } }` (the facilitator holds no signing key; `extensions` is empty with discovery off) |
| `POST /verify` | `{ x402Version: 2, paymentPayload, paymentRequirements }` | `{ isValid, invalidReason?, invalidMessage?, payer? }` |
| `POST /settle` | The same as `/verify` | `{ success, errorReason?, errorMessage?, payer?, transaction, network, amount? }` |
| `GET /health` | | `200 { status: "ok", rpc, bundler }`, or `503` when the RPC or the bundler is down |
| `GET /discovery/resources` (with discovery on) | `type`, `payTo`, `scheme`, `network`, `limit` (≤ 100), `offset` | `{ x402Version: 2, items, pagination: { limit, offset, total } }` |
| `GET /discovery/search` (with discovery on) | `query`, plus the same filters and `limit` | `{ x402Version: 2, resources, partialResults, pagination: null }` |

- `/verify` and `/settle` answer HTTP 200 for every payment outcome.
  - A request without `paymentPayload` or `paymentRequirements` answers 400 `invalid_request`. A scheme, network or x402 version the facilitator does not serve answers 400 `unsupported_scheme`.
  - The service answers 404 `not_found` for a path it does not serve. `createFacilitatorApp` used as a library leaves unknown paths to the app that uses it.
  - A client over the rate limit answers 429. The defaults are 120 `/verify`, 60 `/settle` and, with discovery on, 120 `/discovery/*` calls per minute per address.
- **Discovery** is optional and off by default; see 5.1.

### 5.1 Discovery

With discovery off, `/discovery/*` answers 404 `not_found`, `/supported` lists neither `bazaar` nor `incentiv-listing`, `/settle` sends no `EXTENSION-RESPONSES` header, and no catalog is kept. The rest of this section assumes discovery is on.

There is no registration. A resource is listed after a payment for it settles and all of these hold:

1. The payload carries an `http` Bazaar declaration for an `https` resource URL (Declaration rules).
2. It carries an `incentiv-listing` proof that the `payTo` signed this listing (Listing signature).
3. The resource's origin lists the `payTo` in `/.well-known/x402-incentiv`, or in `/.well-known/x402` when that path answers `404` (Origin confirmation).
4. The listing fits the catalog's limits (Catalog limits).

A listing that fails any of these is refused, and the payment settles as usual: catalog failures never change the settle result. A refusal under conditions 1 to 3 changes nothing itself, and one for room (4) can leave the listing waiting with what it was paid (Catalog limits). The origin's answer (3), though, applies whenever it comes within its 2-second limit, even after the listing's time budget has run out or when the listing is refused for another reason, so a denial removes the listings it denies (Origin confirmation). A payment for a listing already in the catalog, listed or waiting, still counts when it is answered `rejected` because another version of the listing leads, except a self-payment for a waiting listing, which is not recorded (Versions, Catalog limits). When a payment that declares `bazaar` settles, the `/settle` response carries `EXTENSION-RESPONSES`: base64 JSON of `{ "bazaar": { "status": "success" | "rejected", "rejectedReason"? } }`, where `rejectedReason` is a short fixed string such as `no room for this domain`; details go to the facilitator's log.

Listings are keyed by method, resource, network and `payTo`. Clients pay what the resource's live 402 asks, not the listed price, and must apply their own URL and network checks at request time, since a public hostname can resolve to a private address. A listing marked as dynamically priced (Dynamic pricing) lists the last quote paid with each scheme only as an example.

#### Listing signature

The `incentiv-listing` extension's `info` is `{ expiresAt, signatures }`, plus `pricing: "dynamic"` for a route that opts in to dynamic pricing: `expiresAt` in Unix seconds, and `signatures` an object from EIP-712 digest (`0x` and 64 lowercase hex digits) to signature, one per `eip155:24101` payment option the merchant signs. A route declares the extension as `{}`, or as `{ "info": { "pricing": "dynamic" } }` to opt in (the reference extension also accepts `{ "pricing": "dynamic" }` and sends the `info` form); `expiresAt` and `signatures` are excluded from x402's echo comparison, so a payment may echo either the declaration or the signed proof.

- **Digest.** EIP-712, domain `{ name: "Incentiv Bazaar Listing", version: "1", chainId: 24101 }` with no verifying contract, type `Listing(string resource,string method,address payTo,bytes32 detailsHash,uint64 expiresAt)`.
  - `resource`: the listed resource, which is the resource URL's origin followed by the declared route template (`extensions.bazaar.routeTemplate`, if `@x402/extensions` accepts it) or else by the URL's WHATWG `pathname`; the query and fragment are left out. `method`: the HTTP method, `GET` if none is declared.
  - `detailsHash`: keccak-256 of the UTF-8 bytes of the listing for that payment option alone, as the catalog stores it: the entry without `lastUpdated` and without `extensions.bazaar.info.input.pathParams`, its `accepts` holding only that option's kept fields, `payTo` and `asset` lowercased and every other string as written, serialized by `JSON.stringify` with no whitespace and every object's keys sorted (keys that are array indexes, such as `"1"`, come first in numeric order). For a dynamically priced route the entry also holds `extensions["incentiv-listing"]` = `{ "info": { "pricing": "dynamic" } }`, so the signature covers the opt-in, and the quoted `amount` stays in `accepts`, so it covers each quote too. Without the opt-in, the entry and its digest are unchanged.
  - The reference signer is `createMerchantListingExtension`; its tests pin the digest of a fixed listing. Changing the normalization changes what merchants must sign.
- **Expiry.** `expiresAt` must be later than the facilitator's clock, at most 310 seconds ahead of it, and still unexpired when the checks finish. The reference signer uses 300 seconds.
- **Opt-in.** The facilitator reads `pricing` from the payment's `incentiv-listing` echo and builds the listing to check from it. A payer that adds the marker to a fixed-price route's proof, or removes it from a dynamic route's, changes the digest, finds no signature for it, and the listing is rejected.
- **Verification.** For an EOA `payTo`, the signature must recover `payTo`. For an address with code, ERC-1271 `isValidSignature(digest, signature)` called with 2,000,000 gas must return `0x1626ba7e`; the signature is whole-byte hex of at most 2,048 bytes and may be `0x` for an account that pre-approved the digest. The code lookup and the ERC-1271 call go only to the facilitator's chain RPC, as plain `eth_getCode` and `eth_call` requests with retries off and no CCIP Read (EIP-3668), and are aborted at the deadline.
- **Time budget.** Signature and origin checks share 5 seconds, ending at least 100 ms before the settle window closes. A listing not checked in time is rejected; the payment result is unaffected.
- A signed listing is served with `payTo` and `asset` checksummed.

How the reference extension adds proofs to a 402 (signer timeout, concurrency, the 8 KiB header cap, declaration order) is in the README.

#### Origin confirmation

The resource's origin confirms its recipients with `GET https://<host>/.well-known/x402-incentiv` on port 443, answering `200`, `application/json`:

```json
{ "network": "eip155:24101", "payTo": ["0x…"] }
```

Only when that path answers `404` does the facilitator read `GET https://<host>/.well-known/x402`, in the same format, as before. A merchant whose `/.well-known/x402` already holds a document other directories read can leave it as it is and confirm its Incentiv recipients at the dedicated path. A valid dedicated document is authoritative: a recipient it leaves out is denied, even if `/.well-known/x402` lists it. The two paths are read the same way at listing time and at every recheck. Any other answer at the dedicated path, such as a `403` or an HTML page, fails the check without a fallback (table below), so an origin that publishes only `/.well-known/x402` must answer `404` at the dedicated path.

`payTo` lists at most 128 addresses. Each response is at most 8 KiB, redirects are not followed, and the whole check, the fallback read included, must finish within 2 seconds. The fallback read uses the same validated addresses and tries the address that returned the dedicated path's `404` first. The facilitator connects only if every address the host resolves to is public: IPv4 outside private, reserved and relay ranges (including `192.88.99.0/24`), IPv6 inside `2000::/3` and outside `2001::/23`, `2002::/16` and documentation ranges. It then connects to none but those addresses and verifies the TLS certificate for the hostname. A resource URL with a port other than 443, a hostname ending in a dot, or a non-public IP literal is never confirmed; credentials are not part of a cataloged URL.

| Answer | Effect |
| --- | --- |
| A document listing the `payTo`, at the dedicated path or, after its `404`, at `/.well-known/x402` | Confirmed, cached for up to an hour and refreshed in the background |
| `410` at the dedicated path; after its `404`, `404` or `410` at `/.well-known/x402`; or a well-formed document (a CAIP-2 `network`, with a decimal chain id for `eip155`, and a `payTo` array of at most 128 addresses) at the path that decides, not listing the `payTo` for `eip155:24101` | Denied: the origin's listings and waiting listings for every recipient it does not list are removed |
| Anything else from the path that decides (DNS failure, non-public address, a connection or TLS error, another status or content type, a redirect, an oversized or malformed body, a timeout) | Failed: the last confirmation holds until it expires. After that the listing is hidden and payments for it settle but are not recorded; it keeps its place under the usual replacement rules (Catalog limits) and is dropped after 30 days unpaid. A failure at the dedicated path never falls back to `/.well-known/x402` |

After a restart every listing is hidden until its origin confirms it again. A recipient the origin stops listing is removed at the next refresh that gets an answer, within about an hour; if the origin fails instead, its listings are hidden once the confirmation expires and stay until a later denial, a replacement under the catalog limits, or 30 days unpaid. If a cached confirmation lacks a new listing's recipient, the origin is read again at most once every 30 seconds, so an added recipient is picked up quickly. A dedicated `410` received during that read takes effect immediately. Other answers only add recipients while the previous confirmation is still cached. Once that confirmation expires or leaves the cache, the next answer is applied as a first read. A failing origin is read again at most every 30 seconds while its failure is remembered: failures and denials of origins without a valid confirmation are remembered together for at most 128 origins, so when more fail or deny, one can be read sooner.

#### Declaration rules

- The resource is an `https` URL. IP literals in loopback, private, link-local, unique-local, unspecified or reserved ranges (in any spelling the URL parser accepts), `localhost`, and names under `.localhost`, `.local` or `.internal` are refused.
- `info` must match the Bazaar shape. The extension's JSON `schema`, beside `info`, is never compiled by the facilitator, and is refused if it uses `pattern` or `patternProperties` in a schema position, any reference keyword (`$ref`, `$id`, `$anchor`, or their dynamic and recursive forms), or nests more than 32 levels. Values inside `info` are not checked for these keywords, so consumers should still not compile any served schema with untrusted regular expressions enabled.
- In `description`, each run of line breaks and tabs becomes one space; it is dropped if it holds other control, bidirectional-override or zero-width characters, or exceeds 500 characters. A `mimeType` that is not a plain `type/subtype` with optional parameters, at most 100 characters, is dropped.
- The extension is at most 4,096 characters as JSON; a whole entry, including its payment requirements (standard fields and the `extra` fields below), at most 8,192.
- `extra` keeps only `entryPoint` (an address, for `incentiv-userop`) and, in either scheme, `paymentFlow` when it is `upfront`.
- `extensions` keeps only `bazaar` and, for a dynamically priced route, `incentiv-listing` as `{ "info": { "pricing": "dynamic" } }`.
- `info.input.pathParams` belong to one request and are not stored.

#### Versions

The listing details (description, schema, listed price) are what the merchant signed. Different signed details for the same entry are competing versions; besides the served one, at most 2 are kept.

- **Score.** Each version scores the USDC paid for it, halving every 24 hours. The best score is served; a tie keeps the served one. Self-payments (payer equals `payTo`) score nothing. A version first served without a counted payment starts at one sale at its listed price, which decays like any score.
- **Replacing.** A payment for a non-served version, including the merchant's own new price or description, is answered `rejected` (`another version of this listing has more recent payments`) while that version, with this payment counted, still scores no more than the served one, and the old details stay listed. The payment that lifts it above takes over at once and is answered `success`. A fixed-price route whose price changes therefore has competing versions; a route whose price varies per request should opt in to dynamic pricing.
- **Equality.** Versions compare with object keys in a fixed order (every key counts, `__proto__` included). Only `payTo` and `asset` compare case-insensitively.
- **Schemes.** `scheme`, `extra` and `maxTimeoutSeconds` are not part of a version, so a route offered in both schemes is one listing. Its `accepts` holds one item per scheme paid in the last 7 days, latest sale first, in the order settled payments reach the catalog; a scheme unpaid for 7 days, or one that would push the entry over 8,192 characters, is dropped at the version's next sale.
- **Dynamic pricing.** For a route that signed the opt-in, the quoted `amount` is not part of a version, so every quote is the same version and adds to one score, by the amount actually paid. Each payment is still verified and settled against its exact quote, and its listing signature still covers that quote. The opt-in marker is part of the version, so switching a route between fixed and dynamic pricing is a declaration change like any other. Its `accepts` lists one item per scheme as usual, each with the last quote paid with that scheme, so both schemes stay listed when they settle at different amounts. The rule is recomputed from the stored entry on load, so it holds after a restart.
- **Storage.** The served version is always saved with its details. Competing versions and the versions of waiting listings are saved with their scores, and their details only within an 8 MiB budget shared across domains; a waiting listing's strength is always saved. A version saved without details keeps competing on its score, and the next payment recorded for it restores the details with only that payment's scheme in `accepts`; a self-payment that leaves a waiting listing waiting is not recorded, so it restores nothing.

#### Dynamic pricing

A route whose price depends on the request, such as a transcription billed per second of audio, declares `incentiv-listing` as `{ "info": { "pricing": "dynamic" } }` (the reference SDK's `declareMerchantListing({ pricing: "dynamic" })`). Each 402 quotes the exact amount, and the merchant signs that quote together with the marker. The catalog keeps one listing for the route and serves it with the marker:

```json
{
  "resource": "https://api.speech.example/v1/transcribe",
  "type": "http",
  "x402Version": 2,
  "accepts": [
    { "scheme": "incentiv-userop", "network": "eip155:24101", "asset": "0x16e43840d8D79896A389a3De85aB0B0210C05685", "amount": "15000", "payTo": "0x…", "maxTimeoutSeconds": 120, "extra": { "entryPoint": "0x3eC61c5633BBD7Afa9144C6610930489736a72d4" } },
    { "scheme": "incentiv-eoa-tx", "network": "eip155:24101", "asset": "0x16e43840d8D79896A389a3De85aB0B0210C05685", "amount": "6000", "payTo": "0x…", "maxTimeoutSeconds": 120 }
  ],
  "lastUpdated": "2026-12-10T12:00:00.000Z",
  "description": "Speech to text at $0.006 per minute of audio, billed per second. The 402 quotes the exact amount.",
  "extensions": {
    "bazaar": { "info": { "input": { "type": "http", "method": "POST", "bodyType": "json", "body": { "audioUrl": "https://…" } }, "output": { "type": "json", "example": { "text": "…" } } }, "schema": { "…": "…" } },
    "incentiv-listing": { "info": { "pricing": "dynamic" } }
  }
}
```

Here a 150-second file was last paid with `incentiv-userop` (15,000 atomic USDC) and a 60-second one with `incentiv-eoa-tx` (6,000). A buyer that finds `extensions["incentiv-listing"].info.pricing` equal to `"dynamic"` must request the resource for its own input and pay the amount in that live 402; the listed amounts are only examples. Consumers that ignore the marker see the usual entry shape. Fixed-price listings carry no `incentiv-listing` extension.

#### Catalog limits

| Limit | Listings |
| --- | --- |
| Per `payTo` | 200 |
| Per domain | 200 |
| Whole catalog | 5,000 |
| Waiting listings, in all | 2,000 |

- **Overrides.** An operator can give one registrable domain and one `payTo` together a larger limit (the reference facilitator gives `opendata.best` and its recipient 500). Listings with both that domain and that `payTo` can grow to it under the domain and under the `payTo`. Under either, the other listings keep the usual limit of 200, and all listings together the override's. No catalog slots are reserved. Waiting listings follow the same limits in their own pool.

- **Domain.** The registrable domain of the host under the ICANN section of the Public Suffix List, so every subdomain of `example.com` shares one quota, and so do all sites of a hosting service such as `github.io` or `pages.dev`. A host that is itself a public suffix counts alone, as does an IPv4 address; an IPv6 address counts with its /48.
- **Strength.** A listing's strength is the USDC paid to its `payTo` for it, uncapped; self-payments add nothing. An update paid by another payer keeps the strength and adds to it.
- **At the `payTo` limit**, a new listing can replace any of the recipient's listings unpaid for over 7 days, or its weakest listing if the new one has more strength; the least recently paid of these goes, one on the new listing's domain first when that domain is full.
- **At the domain or catalog limit**, if room is still needed after that, only listings unpaid for over 7 days are replaced, least recently paid first.
- **Waiting listings.** A refused listing keeps its strength, and the score of each version it was paid with (at most 3), for 7 days after its last payment, within the same limits in their own pool (200 per `payTo`, 200 per domain, overrides as above, 2,000 in all). A refusal that adds no strength, such as a self-payment, is not remembered. Over a limit, one waiting listing is forgotten: the least paid (by USDC paid, not decayed score; least recently paid among equals) of those whose removal brings every exceeded limit back. A candidate has the refused listing's `payTo` if that limit is exceeded and its domain if that one is, and beyond 2,000 it is on one of the domains with the most waiting listings or is the refused listing itself. The refused listing is always a candidate, so it is the one forgotten when every other was paid more. A waiting listing counts toward its domain once its origin has confirmed it, and still counts if the origin's checks then fail or the facilitator restarts.
- **Admission.** A waiting listing is admitted only by a payment for its strongest version (no other version scoring higher). That version keeps its score and recent paid schemes from the wait, including the latest quote per scheme when its saved details are available. A payment for a weaker version adds to the listing's strength and that version's score but is answered `rejected`; a self-payment for one is not recorded.
- **Checks in flight.** Payments are settled before their listing is checked, and limits count only checked payments. If a listing, listed or waiting, is trimmed or replaced while payments for it are being checked, its earnings are held until those checks end. The first payment recorded for it in that time, one of them or a later one, restores them if the held listing is still within its lifetime and the origin has not denied its recipient in the meantime.

#### Expiry and storage

- A listing unpaid for 30 days is dropped.
- Saved entries are checked against the current rules on load. A future date is set to the load time, and a waiting listing's version dates are capped at its last payment. An unreadable catalog file is moved to `catalog.json.corrupt-<time>` and the catalog starts empty.
- On the first start after merchant signatures became required, every saved listing and waiting listing is discarded.
- A domain over its quota in a catalog saved before the quota existed is trimmed as its origins are confirmed.

`/discovery/search` takes a query of at most 200 UTF-16 code units and 10 words, counted after surrounding whitespace is trimmed and the query is lowercased; a longer one answers 400 `query_too_long`.

## 6. Cancellation

A payer can make an unsettled payment unusable before its deadline passes:

- `incentiv-eoa-tx`: send a zero-value transaction to yourself with the same nonce and a higher fee.
- `incentiv-userop`: submit any operation on the payment's nonce lane, for example an empty `executeBatch`, so that the lane's nonce moves past the payment.

## 7. Reason codes

| Code | Meaning |
| --- | --- |
| `invalid_x402_version` | Not x402 v2 |
| `invalid_scheme`, `invalid_network` | Wrong scheme or network |
| `invalid_payment_requirements` | `accepted` differs from the requirements, an unexpected EntryPoint, or a deadline beyond the allowed window |
| `invalid_payload` | Malformed or non-canonical payload, or calls other than the allowed forms |
| `invalid_signature` | The signature does not authorize this payment |
| `payment_expired` | `validUntil` has passed. An active submission claim stays retryable even when the nonce is unused and no mempool entry is visible, because the signed payment can still be broadcast |
| `asset_mismatch`, `payto_mismatch`, `amount_mismatch` | The payment is not the one quoted |
| `nonce_used` | The nonce has moved on. For a claimed submission, `/settle` confirms that the receipt is still absent after the grace period in 2.3 |
| `payer_busy` | Another payment from the same EOA is being settled |
| `insufficient_funds` | Not enough USDC for the payment, or not enough CENT or USDC for gas |
| `transfer_gate_pending`, `transfer_gate_blocked`, `transfer_gate_unavailable` | TransferGate would escrow or block the transfer, or could not be read |
| `simulation_failed` | The transfer or the operation fails in simulation |
| `already_settled`, `already_settling` | The payment was already reported to another request (2.3) |
| `settle_timeout` | No receipt within 60 seconds (the payment may have been submitted), or the checks or the claim write did not finish in time (nothing was submitted in this attempt; an earlier submission may still land); retry the same payload |
| `tx_rejected`, `tx_reverted` | The RPC rejected the transaction, or it reverted |
| `userop_rejected`, `userop_reverted` | The bundler rejected the operation, or it reverted |
| `payment_transfer_missing` | The receipt does not prove the exact USDC transfer for this payment |
| `settle_unrecorded` | The payment executed but could not be recorded; retry the same payload (2.3) |
| `store_unavailable` | The facilitator cannot record a claim, or release one it recorded too late to submit; nothing was submitted |
| `unexpected_verify_error`, `unexpected_settle_error` | An internal error |

## 8. Security considerations

- **Verify before signing.** Clients must decode what they are about to sign, because `userOpHash` is opaque. The reference clients refuse anything that is not exactly the quoted payment.
- **No facilitator key.** The facilitator holds no private key. It cannot move funds beyond what payers signed.
- **Compliance.** TransferGate is checked at `/verify` and `/settle`. For `incentiv-userop` it is also enforced on chain, inside the account.
- **Single instance, durable storage.** `payer_busy` and in-flight tracking rely on facilitator memory, and claims (2.3) on its storage. A facilitator must run as one instance with persistent storage.
- **Untrusted text.** The free text in `PAYMENT-REQUIRED` (`description`, `extra`, `error`) is written by the merchant, and agents must treat it as untrusted.

## 9. Why not `exact`

The standard `exact` scheme needs EIP-3009 on the token, or a deployed Permit2 and the x402 Permit2 proxy.

- **EIP-3009:** USDC on Incentiv implements neither EIP-3009 nor EIP-2612.
- **Permit2:** the proxy's published bytecode uses `MCOPY`, which Incentiv's EVM does not support. A Permit2 pull would also move funds outside the smart account's TransferGate check.

The two schemes here keep every payment a direct transfer by the payer.

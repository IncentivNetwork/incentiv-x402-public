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
- **Discovery (optional, off by default).** A facilitator offers discovery only when it is switched on. With it off, `/discovery/*` is not served (the service answers 404 `not_found`), `/supported` lists neither the `bazaar` nor the `incentiv-listing` extension, `/settle` sends no `EXTENSION-RESPONSES` header, and no catalog is kept. The rest of this item describes a facilitator with discovery on. A resource is cataloged when a payment for it settles successfully and its payload carries both a Bazaar declaration and a valid merchant signature. Entries are keyed by method, resource, network and `payTo`, so a payment to another address creates a separate entry. The `incentiv-listing` extension's `info` holds `expiresAt`, in Unix seconds, and `signatures`, an object from EIP-712 digest (`0x` and 64 lowercase hex digits) to signature, one per payment option the merchant signs. The digest is EIP-712 with the domain `{ name: "Incentiv Bazaar Listing", version: "1", chainId: 24101 }` and no verifying contract, over `Listing(string resource,string method,address payTo,bytes32 detailsHash,uint64 expiresAt)`: `resource` is the listed resource (the origin plus the route template, when one was declared), `method` the HTTP method (`GET` when none is declared), and `detailsHash` the keccak-256 of the UTF-8 JSON of the listing as this item stores it for that payment option alone: the entry without `lastUpdated`, its `accepts` holding just that option's kept fields with `payTo` and `asset` lowercased (every other string as written), written by `JSON.stringify` with no whitespace and the keys of every object in sorted order (JavaScript writes keys that are array indexes, such as `"1"`, first and in numeric order). The hash covers the normalized listing for that payment option. Remove `extensions.bazaar.info.input.pathParams` before hashing or storing the listing because these values belong to an individual request. Changes to the normalization rules change what a merchant must sign. The reference signer is `createMerchantListingExtension` in this package, and its tests pin the digest of a fixed listing. The signing extension signs with an expiry 300 seconds past the merchant's clock, and the facilitator accepts one that is later than its own clock by at most 310 seconds, so a merchant's clock may run up to 10 seconds ahead. In HTTP, a route declaration enables the extension and is normalized to an empty object. This marker is also used in the internal response built before a paid retry is checked. The two proof fields are excluded from x402's echo comparison, so the marker matches signed and unsigned challenges. The signer has 2 seconds and receives an abort signal on failure or timeout. Up to 16 signing operations can be in flight per extension instance, including callbacks that ignore cancellation until they finish. There is no queue. A proof includes well-formed signatures of at most 2,048 bytes in payment-option order while the encoded `PAYMENT-REQUIRED` header fits within 8,192 bytes. If no signature fits or signing is unavailable, the 402 keeps the marker. Declare `incentiv-listing` after the route's other extensions: x402 runs their hooks in the order declared, and the size check sees only what the hooks before it have added. An EOA signature must recover `payTo`. For an address with code, the facilitator calls ERC-1271 `isValidSignature(digest, signature)` with 2,000,000 gas and requires the magic value `0x1626ba7e`; the signature is hex of whole bytes, at most 2,048, and may be empty (`0x`) for an account that approved the digest beforehand. The checks use the configured chain RPC with retries disabled and abort outstanding reads at the deadline. Listing checks have at most 5 seconds of monotonic elapsed time including preparation, with 100 milliseconds reserved at the end of the settle window for the response. If time runs out, the listing is rejected and the payment result is returned. A signed listing serves `payTo` and `asset` checksummed. The signing extension takes a configured HTTPS origin with no path and signs only listings on that origin. An unsigned or invalid declaration leaves the catalog unchanged. The payment still settles normally. The first time a facilitator with discovery on opens a catalog saved before merchant signatures were required, it discards every listing and waiting route in it. Each version of those details is scored by the USDC paid for it, halving every 24 hours, and the best-scored version is served (a tie keeps the one served; self-payments score nothing). Versions are compared with object keys in a fixed order (every key counts, `__proto__` included). Only `payTo` and `asset` compare independently of case. All other strings compare as signed, so the catalog combines payment options only when their signed listing details match. How a sale was paid (`scheme`, `extra` and `maxTimeoutSeconds`) is not part of a version, so a route that offers both schemes is one listing, even with a different timeout per scheme. Its `accepts` lists one item per scheme the version was paid with in the last 7 days, each with its own `extra` and timeout and the latest sale's first, so a `scheme` filter finds the route whichever scheme was used last; a scheme not paid for 7 days is dropped at the next sale. `extra` keeps only the fields a scheme defines (`entryPoint` for `incentiv-userop` and `paymentFlow` when it is `upfront`). The listed price is part of a version, so a route whose price changes from request to request has competing versions, and the less paid prices are answered `rejected`. A version first served without a counted payment (a self-payment, or a listing stored before scoring existed) starts at one sale at its listed price, and that floor decays like any score. A payment for another version, including the merchant's own changed price or description, is answered `rejected` (`another version of this listing has more recent payments`) and the old details stay listed until that version outscores the served one, so replacing a merchant's listing costs more than the route recently earned, paid to the merchant, and a merchant's own changed declaration takes over as its customers pay for it. Up to 2 competing versions per entry are kept. Every competing version and waiting route is saved with its score, and its listing details only within an 8 MiB budget shared across domains. A version restored without its details competes with its score. The next payment brings back the details and initially adds only its own scheme to that version’s `accepts`. The resource origin must also confirm the settled `payTo`. The facilitator fetches `GET https://<host>/.well-known/x402` on port 443 and requires a `200` answer of type `application/json` with `network: "eip155:24101"` and a `payTo` array of at most 128 recipient addresses; a resource URL with another port, a hostname ending in a dot or a non-public IP literal is never confirmed, and credentials are not part of a cataloged URL. It limits responses to 8 KiB, uses a two-second deadline and does not follow redirects. It connects only when every address the hostname resolves to is public (for IPv6, global unicast outside the IETF protocol block `2001::/23`), and connects to none but them while checking TLS for the hostname: up to four, IPv4 and IPv6 alternately from IPv4, each tried 250 milliseconds after the one before, or 10 milliseconds after that one fails, while the earlier attempts go on, and the first that accepts the connection gives the outcome. Confirmation is cached for up to one hour of elapsed time and refreshed in the background, proofs near expiry first, with capacity kept for retries; an origin whose refresh fails is retried in turn with the other failing ones, at most every 30 seconds, and keeps its proof until it expires, so failing origins cannot hold the slots of proofs due for their refresh; checks run sixteen at a time and a new listing starts only while fewer than eight run, so the background checks always have eight slots, enough to refresh a full catalog and its waiting routes before their proofs expire even when every origin takes its full two seconds, with one for retries; a new listing can wait up to three seconds for a slot. A cached confirmation that does not list a new listing's recipient is read again, at most once every 30 seconds per origin, so an origin can add a recipient without waiting for the refresh. That read can only add recipients: those its answer lists join the cached confirmation, for every listing waiting on the read, while it holds at most twice the 128 a document can list, the recipients of those listings first, and the rest of the confirmation, and when it is refreshed, stay as they were, so whoever pays for a listing on a host cannot choose when a denial applies to the host's other listings; an answer that comes after the confirmation expired or left the cache is applied as a first read. The origin check spends the same listing budget as the signature check. A listing is hidden until its origin confirms it after startup. The origin denies a recipient by answering `404` or `410`, or with a well-formed document (an object with a CAIP-2 chain id as `network`, a decimal one for `eip155`, and a `payTo` array of at most 128 addresses) that does not list it for `eip155:24101`; a denial removes the origin's listings and waiting routes for every recipient it does not list. Any other outcome fails the check without a denial: a DNS error, an empty or non-public DNS answer, another status or a redirect, another content type, a body over 8 KiB, not UTF-8 JSON or not such a document (one malformed recipient is enough), or no answer in time. The last confirmation then stays valid until its original expiry, after which the listing is hidden until a check succeeds, and a payment for it still settles but is not recorded in the catalog; it keeps its place meanwhile under the replacement rules every listing follows, given below, and is dropped after 30 days without a payment. Clients still pay the quote in the live 402. Only `http` type declarations are cataloged, and the resource must be an `https` URL. The catalog refuses IP literals in loopback, private, link-local, unique-local, unspecified and reserved ranges in any spelling accepted by the URL parser, as well as `localhost` and domain names under `.localhost`, `.local` or `.internal`. Stored entries that do not meet these rules are dropped on load. Consumers must still apply their own URL and network checks at request time, since a public domain name can resolve to a private or internal IP address. The extension's `info` is checked against the Bazaar shape, but its JSON `schema` is never compiled by the facilitator, because the declaration is untrusted input. A schema that uses `pattern` or `patternProperties` in a schema position, uses references (`$ref`, `$id`, `$anchor` or their dynamic and recursive forms; a chain of references can be exponential for a validator), or is nested more than 32 levels deep, is rejected, because the catalog serves it and the Bazaar SDK compiles it by default; consumers should still not compile a served schema with untrusted regular expressions enabled. A `description` loses line breaks and tabs, and is dropped if it holds other control characters, bidirectional overrides or zero-width characters; a `mimeType` must be a plain `type/subtype` with optional parameters. The extension is at most 4,096 characters as JSON, and a whole entry, including the listed payment requirements (only their standard fields are kept), at most 8,192. A `payTo` has at most 50 entries, a domain has at most 50 across all its hosts and recipients, and the catalog has at most 2,000. Within a `payTo`, strength is the USDC paid to that recipient for the entry, with no cap. Self-payments never add strength. At the recipient limit a new listing can replace any of the recipient's entries not paid for more than seven days, or its weakest entry if the new listing was paid more; the least recently paid of these goes, one on the new listing's domain first when that domain is full. A recipient replacement can also free a slot under a domain or catalog limit. If either limit still needs room after the recipient check, only its least recently paid listings may be replaced, as many as it needs, and only when each has gone unpaid for more than seven days; a domain is over its quota only in a catalog saved before the quota existed, until each host's check has trimmed it. The domain quota counts the registrable domain of the resource's host under the ICANN section of the Public Suffix List, so every subdomain of `example.com` shares one quota, and so do all sites of a hosting service such as `github.io` or `pages.dev`, which hands them out for free; a merchant that wants a quota of its own lists on its own domain. Labels are not checked against the list's hostname rules, so a label such as `-1` still counts under its domain. A host that is itself a public suffix counts alone, an IPv4 address counts alone, and an IPv6 address counts with the rest of its /48. Recipient and payer counts do not change it. A refused listing keeps its strength in the catalog for 7 days after its last payment, whichever limit refused it: at most 50 per `payTo`, 50 per domain and 2,000 in all. A refusal that goes over one of these limits forgets one waiting listing: the least paid, the least recently paid among equals, of those whose removal brings every exceeded limit back, that is, the listings of its `payTo` and its domain and, beyond 2,000, of the domains with the most. The refused listing is one of them, so it is not remembered when every other was paid more. A waiting listing counts toward its domain's limit once its host has confirmed it, and still counts if the host then stops answering or the facilitator restarts, so waiting listings saved before the domain limit existed are trimmed to it only as each host's check confirms them, the least paid forgotten first. A payment is settled before its listing is checked, and trims and replacements count only checked payments, so when one forgets a listing, listed or waiting, while payments for it are being checked, what the listing had earned is held until those checks end: the first payment recorded for it in that time, one of them or a later one, adds to it unless it would have been dropped by then, and the limits decide again with that payment counted. A refusal that adds no strength, such as a self-payment, is not remembered. So is the score of each version it was paid with (at most 3). A refused entry is admitted only by a payment for its strongest version, the rule a listed entry follows: a payment for a weaker version adds to the entry's strength but is answered `rejected`, and nothing is pushed out for it. The admitted version starts with what it was paid while it waited, and the other versions keep competing with what they earned. An update by another payer keeps the entry's strength and adds that payment to it. An entry not paid for 30 days is dropped, whether or not the catalog is full. Entries saved by an earlier version are checked against the same rules on load; a date in the future is set to the load time (a waiting entry's, to its last payment), and a catalog file that cannot be read is moved to `catalog.json.corrupt-<time>` and the catalog starts empty. A search query is at most 200 characters and 10 words. A catalog failure never changes the settle result. The `/settle` response then carries the `EXTENSION-RESPONSES` header: base64 JSON of `{ "bazaar": { "status": "success" | "rejected", "rejectedReason"? } }`, where `rejectedReason` is a short fixed string; details go to the facilitator's log.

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

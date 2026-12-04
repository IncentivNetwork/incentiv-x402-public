import type { SettleResponse } from "@x402/core/types";
import { isExpired, logMessage } from "../decode.js";
import type { SettledStore } from "./store.js";

type Log = (line: Record<string, unknown>) => void;

export const STORE_UNAVAILABLE = "the facilitator cannot record payments right now; nothing was submitted";

export function nonceUsedPastGrace(
  store: SettledStore, hash: string, now: () => number, used: boolean | undefined,
  log: (line: Record<string, unknown>) => void,
): boolean {
  if (used === undefined || !store.isSubmitted(hash)) return false;
  try {
    return store.nonceUsedPastGrace(hash, used, now());
  } catch (e) {
    log({ event: "store_error", hash, error: logMessage(e) });
    return false;
  }
}

export function recordNonceUsed(
  store: SettledStore, hash: string, result: SettleResponse, retryable: SettleResponse,
  log: (line: Record<string, unknown>) => void,
): SettleResponse {
  try {
    store.set(hash, result);
    return result;
  } catch (e) {
    log({ event: "store_error", hash, error: logMessage(e) });
    return retryable;
  }
}

/** Whether the claim is gone; false if the store could not release it, and it stays. */
export function releaseClaim(store: SettledStore, hash: string, log: Log): boolean {
  try {
    store.release(hash);
    return true;
  } catch (e) {
    log({ event: "store_error", hash, error: logMessage(e) });
    return false;
  }
}

/**
 * Whether the store holds a claim for this payment that may stand for a submission. A claim in `unsent` does not:
 * this process recorded it too late to submit, never submitted it, and could not release it.
 */
export function holdsClaim(store: SettledStore, unsent: Set<string>, hash: string): boolean {
  return store.isClaimed(hash) && !unsent.has(hash.toLowerCase());
}

/** Releases a claim in `unsent` (see holdsClaim); false while the store still cannot, and the claim stays. */
export function releaseUnsent(store: SettledStore, unsent: Set<string>, hash: string, log: Log): boolean {
  const key = hash.toLowerCase();
  if (!unsent.has(key)) return true;
  if (!releaseClaim(store, hash, log)) return false;
  unsent.delete(key);
  return true;
}

/** How a settle goes on once its checks pass: submit the payment, only wait for its receipt, or answer now. */
export type Submission = { submit: boolean; submittedAt: number; claimedBefore: boolean } | { answer: SettleResponse };

/**
 * Records the submission claim, then checks the settle window and validUntil again, since a slow write can use up
 * either (SPEC 2.3). A first attempt that is too late submits nothing and releases its claim. A payment that an
 * earlier settle submitted keeps its claim and only waits for its receipt.
 */
export function claimSubmission(o: {
  store: SettledStore; hash: string; validUntil: number; deadline: number; now: () => number; log: Log;
  unsent: Set<string>; fail: (reason: string, message: string) => SettleResponse;
}): Submission {
  let submittedAt = o.now();
  // Whether an earlier settle submitted it and lost the answer: a copy of it may then still be pending.
  const claimedBefore = o.store.isClaimed(o.hash);
  const open = submittedAt < o.deadline && !isExpired(o.validUntil, submittedAt);
  if (open) {
    try {
      o.store.claimForSubmission(o.hash);
    } catch (e) {
      o.log({ event: "store_error", hash: o.hash, error: logMessage(e) });
      // Submitted before: never send it again on a claim the store may not hold, but its receipt can still come.
      if (claimedBefore) return { submit: false, submittedAt: o.now(), claimedBefore };
      return { answer: o.fail("store_unavailable", STORE_UNAVAILABLE) };
    }
    submittedAt = o.now();
  }
  const expired = isExpired(o.validUntil, submittedAt);
  if (submittedAt < o.deadline && !expired) return { submit: true, submittedAt, claimedBefore };
  if (claimedBefore) return { submit: false, submittedAt, claimedBefore };
  o.log({ event: "submit_skipped", hash: o.hash });
  if (open && !releaseClaim(o.store, o.hash, o.log)) {
    // The claim stays, and after a restart /verify accepts this payload again, so the answer must not be final.
    // Until then this process knows nothing was submitted, and the next settle of it releases the claim first.
    for (const key of o.unsent) if (!o.store.isClaimed(key)) o.unsent.delete(key);
    o.unsent.add(o.hash.toLowerCase());
    return { answer: o.fail("store_unavailable", STORE_UNAVAILABLE) };
  }
  if (expired) return { answer: o.fail("payment_expired", "validUntil has passed") };
  return { answer: o.fail("settle_timeout", "the settle window closed before the submission; nothing was submitted; resend the same payload") };
}

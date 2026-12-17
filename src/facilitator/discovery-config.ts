/**
 * How much the discovery catalog keeps. Change these values in code review; the facilitator does not read them from
 * the environment. The facilitator checks the overrides at startup, before it reads `catalog.json`, and refuses to
 * start with a rule that is malformed or conflicts with another.
 *
 * Lowering a limit trims the catalog the next time it loads: listings above a recipient's limit at once, the
 * strongest kept, and listings above a domain's limit once its origin next answers, the most recently paid kept.
 * An older release trims to its own, lower limits, so back up `catalog.json` before deploying a change.
 *
 * Raising `maxEntries` or `maxPendingKeys` past 7,000 together also needs more background origin checks and a larger
 * origin cache (`origin-verifier.ts`), and more memory: see docs/DEPLOY.md, "Raising the limits".
 */
export const DISCOVERY_LIMITS = {
  /** Published listings in all. */
  maxEntries: 5_000,
  /** Published listings per payment recipient (payTo), and separately waiting routes per payTo. */
  maxEntriesPerPayTo: 200,
  /** Published listings per registrable domain, and separately waiting routes per domain. */
  maxEntriesPerDomain: 200,
  /** Waiting routes (refused listings whose strength is remembered) in all. */
  maxPendingKeys: 2_000,
};

/**
 * A larger limit for one merchant: the listings whose registrable domain is `domain` **and** whose payTo is `payTo`.
 * They can grow to `limit` under both that domain and that payTo. The other listings of the domain, and the payTo's
 * listings on other domains, keep the usual limit, and every listing under the domain or the payTo counts toward
 * `limit`. No catalog slots are reserved.
 */
export interface QuotaOverride {
  /** A registrable domain, lowercase, such as `example.com`: not a subdomain, a public suffix or an IP address. */
  domain: string;
  /** The payment recipient, an address (checksummed or all one case). */
  payTo: string;
  /** More than the per-domain and per-payTo limits, and at most the catalog's and the waiting routes' totals. */
  limit: number;
}

/**
 * The overrides the facilitator applies (`src/facilitator/main.ts`). A `Catalog` built elsewhere has none by default.
 * To add a partner, add one entry with its registrable domain, its payTo and its limit. Each domain and each payTo may
 * appear in one entry only; every start checks the list before the catalog loads and stops on a bad entry.
 */
export const DISCOVERY_QUOTA_OVERRIDES: readonly QuotaOverride[] = [
  // OpenData serves several hundred routes from one domain and one recipient.
  { domain: "opendata.best", payTo: "0x963dc7b86aB157b18B94FECBC82FD316f67e96ff", limit: 500 },
];

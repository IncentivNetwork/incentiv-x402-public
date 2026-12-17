import { isIP } from "node:net";
import { getDomain } from "tldts";
import { isAddress } from "viem";
import type { QuotaOverride } from "./discovery-config.js";
import { isSafePublicHttpsUrl } from "./public-url.js";

/** A quota override that is malformed or conflicts with another. */
export class QuotaConfigError extends Error {}

/** A checked override: `payTo` lowercased, as the catalog keys recipients. */
export type QuotaRule = Readonly<QuotaOverride>;

export interface QuotaLimits {
  maxEntries: number;
  maxEntriesPerPayTo: number;
  maxEntriesPerDomain: number;
  maxPendingKeys: number;
}

const FIELDS = new Set(["domain", "payTo", "limit"]);

/**
 * The quota overrides a catalog applies, checked when it is built: each rule names a registrable domain and a
 * recipient, and no domain or recipient appears in two rules. See `QuotaOverride`.
 */
export class QuotaPolicy {
  private readonly byDomain = new Map<string, QuotaRule>();
  private readonly byPayTo = new Map<string, QuotaRule>();

  constructor(rules: unknown, limits: QuotaLimits, name = "DISCOVERY_QUOTA_OVERRIDES") {
    if (!Array.isArray(rules)) throw new QuotaConfigError(`${name} must be an array of { domain, payTo, limit }`);
    const floor = Math.max(limits.maxEntriesPerPayTo, limits.maxEntriesPerDomain);
    const ceiling = Math.min(limits.maxEntries, limits.maxPendingKeys);
    rules.forEach((raw: unknown, i) => {
      const at = `${name}[${i}]`;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new QuotaConfigError(`${at} must be an object`);
      const extra = Object.keys(raw).filter((key) => !FIELDS.has(key));
      if (extra.length) throw new QuotaConfigError(`${at} has unknown fields: ${extra.join(", ")}`);
      const { domain, payTo, limit } = raw as Record<string, unknown>;
      if (!isRegistrableDomain(domain)) {
        throw new QuotaConfigError(`${at}.domain must be a lowercase registrable domain such as example.com, got ${JSON.stringify(domain)}`);
      }
      if (typeof payTo !== "string" || !isAddress(payTo, { strict: true })) {
        throw new QuotaConfigError(`${at}.payTo must be an address with a valid checksum or all lowercase, got ${JSON.stringify(payTo)}`);
      }
      if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit <= floor || limit > ceiling) {
        throw new QuotaConfigError(`${at}.limit must be an integer above ${floor} and at most ${ceiling}, got ${JSON.stringify(limit)}`);
      }
      const rule: QuotaRule = { domain, payTo: payTo.toLowerCase(), limit };
      if (this.byDomain.has(rule.domain)) throw new QuotaConfigError(`${at}: ${rule.domain} already has a rule`);
      if (this.byPayTo.has(rule.payTo)) throw new QuotaConfigError(`${at}: ${payTo} already has a rule`);
      this.byDomain.set(rule.domain, rule);
      this.byPayTo.set(rule.payTo, rule);
    });
  }

  forDomain(domain: string): QuotaRule | undefined {
    return this.byDomain.get(domain);
  }

  forPayTo(payTo: string): QuotaRule | undefined {
    return this.byPayTo.get(payTo);
  }

  get rules(): QuotaRule[] {
    return [...this.byDomain.values()];
  }
}

/** A name the catalog counts listings under (`domainOf`): its own registrable domain, written as the URL parser writes it. */
function isRegistrableDomain(domain: unknown): domain is string {
  if (typeof domain !== "string" || domain === "" || isIP(domain) || !isSafePublicHttpsUrl(`https://${domain}/`)) return false;
  return new URL(`https://${domain}/`).hostname === domain && getDomain(domain, { allowPrivateDomains: false, validateHostname: false }) === domain;
}

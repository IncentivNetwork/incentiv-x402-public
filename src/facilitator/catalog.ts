import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { open, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { NETWORK, SCHEME } from "../constants.js";
import { isSafePublicHttpsUrl } from "./public-url.js";
import { CATALOG_COMPETITION_BYTES, competitionExceedsBudget, writeCatalogSnapshot, writeCatalogSnapshotInWorker, type CatalogSnapshot } from "./catalog-snapshot.js";
import { ORIGIN_SWEEP_INTERVAL_MS, OriginVerifier, domainOf, originEndpoint, originOf } from "./origin-verifier.js";
import { QuotaPolicy } from "./catalog-quota.js";
import { DISCOVERY_LIMITS, type QuotaOverride } from "./discovery-config.js";
import { guardLog, logMessage, logToStderr } from "../decode.js";
import { SettleDeadlineError, withDeadline } from "../userop.js";
import { encodePaymentRequiredHeader } from "@x402/core/http";
import type { PaymentPayload, PaymentRequirements, ResourceServerExtension } from "@x402/core/types";
import { getAddress, keccak256, stringToHex, type Address, type Hex, type PublicClient } from "viem";
import { LISTING_CHECK_MS, LISTING_CLOCK_SKEW_SECONDS, LISTING_HEADER_BYTES, LISTING_MAX_PENDING_SIGNATURES, LISTING_PROOF_TTL_SECONDS, LISTING_SIGN_MS, MERCHANT_LISTING_EXTENSION, isListingSignature, listingDigest, listingTypedData, verifyMerchantListing } from "./merchant-listing.js";
import { extractDiscoveryInfo, isValidIconUrl, isValidServiceName, sanitizeTags, validateDiscoveryExtensionSpec } from "@x402/extensions/bazaar";

export { isSafePublicHttpsUrl } from "./public-url.js";

/** One catalog entry in the x402 Bazaar discovery format. */
export interface DiscoveryEntry {
  resource: string;
  type: string;
  x402Version: number;
  accepts: PaymentRequirements[];
  lastUpdated: string;
  description?: string;
  mimeType?: string;
  serviceName?: string;
  tags?: string[];
  iconUrl?: string;
  extensions?: Record<string, unknown>;
}

export interface ListParams {
  type?: string;
  payTo?: string;
  scheme?: string;
  network?: string;
  limit?: number;
  offset?: number;
}

const MAX_LIMIT = 100;

/** A page bound as a whole number within [min, max]; a missing or NaN value is the default. */
const pageBound = (v: number | undefined, fallback: number, min: number, max: number) =>
  v === undefined || Number.isNaN(v) ? fallback : Math.floor(Math.min(Math.max(v, min), max));

/**
 * Limits on what the catalog keeps. Anyone who settles a USDC payment of at least one atomic unit, even to
 * themselves, can add an entry or update one. In a facilitator the details must carry the payTo's signature
 * (`recordVerified`), so a payer chooses only which of the merchant's signed listings to pay for; a standalone
 * catalog (`record`) takes them from whoever pays. Listings stay untrusted; clients pay what the live 402 asks.
 *
 * Self-payments (payer is payTo) never add strength. When a payTo is full, a new entry takes the place of one of
 * its entries not paid for `staleMs`, the least recently paid, or else of its weakest entry if it is stronger; a tie
 * keeps the incumbent. A refused entry's strength is remembered for `staleMs`, saved with the catalog, so a real
 * route keeps gaining strength from each customer until it gets in.
 *
 * With origin control on, as in the facilitator, a domain (`domainOf`) holds at most `maxEntriesPerDomain` entries
 * across its hosts and recipients. A replacement at the payTo limit also frees its slots under the domain and
 * catalog limits. A slot still needed under either goes to a new entry only once the least recently paid entry
 * there has not been paid for `staleMs`, whatever its strength.
 *
 * A quota override (`QuotaOverride`, given to the constructor) raises both limits for one domain and recipient pair.
 * Under that domain, and under that recipient, the routes outside the pair keep the usual limit, and all of them
 * together the override's. Waiting routes follow the same limits in their own pool.
 *
 * The limits that change between deployments (`DISCOVERY_LIMITS` in `discovery-config.ts`) are set there.
 *
 * An entry's details (description, schema, listed price) can differ between payments, as a merchant changes its
 * declaration or a route's price varies, so each version is scored by the USDC recently paid for it (halving
 * every `versionHalfLifeMs`), and the best-scored one is served; a tie keeps the one served. Replacing a merchant's
 * listing costs more than the route recently earned, paid to the merchant, and the merchant's own new declaration
 * takes over as its customers pay for it. How a sale was paid (scheme, extra, timeout) and a dynamic route's
 * pathParams are not part of a version; a listing shows one way to pay per scheme paid in the last `staleMs`. On a
 * route whose merchant signed the dynamic-pricing opt-in (`declareMerchantListing`), the quoted amount is not part
 * of a version either, so its quotes add up to one listing.
 *
 * - Within a payTo, strength is the USDC paid to that payTo for the entry, with no cap. Pushing out a merchant's
 *   routes costs more than they earn, and that money goes to the merchant; a new route gets in once it has earned
 *   more than the weakest listing.
 * - Across a catalog without origin control, strength is the payer count: each payer adds one per payment, up to
 *   `maxPaymentsPerPayer`, for at most `maxPayersTracked` payers (128 at most). Money cannot be used here, because
 *   payments between addresses one party controls cost that party nothing. With origin control the domain quota
 *   takes this ranking's place: a party cannot add domains for free as it can add addresses.
 */
export const CATALOG_LIMITS = {
  /** Entries kept in total. */
  maxEntries: DISCOVERY_LIMITS.maxEntries,
  /** Entries per receiving address. */
  maxEntriesPerPayTo: DISCOVERY_LIMITS.maxEntriesPerPayTo,
  /** Entries per domain (`domainOf`) once origins are verified, shared by all its hosts and recipients. */
  maxEntriesPerDomain: DISCOVERY_LIMITS.maxEntriesPerDomain,
  /** An entry not paid for this long is dropped. */
  maxAgeMs: 30 * 24 * 60 * 60 * 1000,
  /** An entry not paid for this long can be replaced by any new entry when there is no room. */
  staleMs: 7 * 24 * 60 * 60 * 1000,
  /** Distinct payers remembered per entry. */
  maxPayersTracked: 32,
  /** Payments by one payer that add to an entry's strength. */
  maxPaymentsPerPayer: 4,
  /** Refused entries whose strength is remembered in all; `trimPending` says which is forgotten first. */
  maxPendingKeys: DISCOVERY_LIMITS.maxPendingKeys,
  /** Other versions of a listing kept per entry while they compete with the one served. */
  maxAlternatives: 2,
  /** Ways to pay listed per entry: one per scheme a version was paid with, so either scheme's filter finds it. */
  maxAccepts: 2,
  /** A version's score (USDC paid for it) halves this often, so only recent payments decide what is served. */
  versionHalfLifeMs: 24 * 60 * 60 * 1000,
  /** The Bazaar extension as JSON, in characters. */
  maxExtensionChars: 4_096,
  /** A whole entry as JSON, in characters, including the payment requirements it lists. */
  maxEntryChars: 8_192,
  maxUrlChars: 2_048,
  maxDescriptionChars: 500,
  maxMimeTypeChars: 100,
  /** Search queries: total characters and words. */
  maxQueryChars: 200,
  maxQueryWords: 10,
};

/** How long a catalog change waits before it is written, so a burst of settles costs one write. */
const SAVE_DELAY_MS = 2_000;
/** After failed writes the delay doubles, up to this. */
const MAX_SAVE_DELAY_MS = 5 * 60_000;

/** A search query that breaks the limits above. */
export class QueryTooLongError extends Error {}

/** Payments counted per payer address (lowercased), each count at most CATALOG_LIMITS.maxPaymentsPerPayer. */
type Payers = Map<string, number>;
/** How an entry is ranked: by USDC paid (within one payTo) or by payer count (across a catalog without origin control). */
type Measure = "paid" | "payers";
/** A version of an entry's details and its score: USDC paid for it, decayed from `at`. */
interface Version {
  fingerprint: string;
  score: number;
  at: number;
}
/**
 * A version of a waiting route or one competing with the served version. It can retain its paid schemes while
 * waiting or competing. When a snapshot leaves out the details, the next payment brings them back.
 */
interface UnservedVersion extends Version {
  entry?: DiscoveryEntry;
  schemesPaid: SchemesPaid;
}
/**
 * A refused entry's strength. The resource's origin and domain are kept in memory. `confirmed` says its host has
 * confirmed its payTo, and is saved with it, so the entry counts toward its domain's limit across restarts.
 */
type WaitingEntry = { payTo: string; origin: string; domain: string; confirmed: boolean; payers: Payers; paid: bigint; lastPaid: number; versions: UnservedVersion[] };
/** A payment whose listing is being checked. */
type ListingCheck = object;
/**
 * What a route had earned when a trim or a replacement forgot it, as a waiting entry, and when it would expire, held
 * while the payments for it that were being checked then (`awaiting`) are still checked.
 */
type Forgotten = { row: WaitingEntry; expiresAt: number; awaiting: Set<ListingCheck> };
type StoredVersion = Omit<UnservedVersion, "fingerprint" | "schemesPaid"> & { fingerprint?: unknown; schemesPaid?: Record<string, number> };
type Stored = DiscoveryEntry & {
  payers?: unknown; payments?: unknown; paid?: unknown; score?: unknown; scoreAt?: unknown; schemesPaid?: unknown;
  alternatives?: StoredVersion[];
};
const finiteTime = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0;
// This is a sum of payments. Its bound must leave room for totals above one payment's limit.
const storedPaidAmount = (x: unknown) => typeof x === "string" && /^\d{1,80}$/.test(x) ? BigInt(x) : 0n;

/**
 * JSON for comparing declarations, not for display: object keys sorted and addresses lowercased, so the same
 * declaration with its keys in another order, or an address in another casing, compares equal. Array order counts.
 * With `normalizeAddresses` false, addresses are kept as written: the form a merchant's listing signature covers.
 */
function canonical(value: unknown, normalizeAddresses = true): string {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return normalizeAddresses && /^0x[0-9a-fA-F]{40}$/.test(v) ? v.toLowerCase() : v;
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      // No prototype, so a "__proto__" key from JSON is an ordinary key and takes part in the comparison.
      const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const k of Object.keys(v).sort()) out[k] = walk((v as Record<string, unknown>)[k]);
      return out;
    }
    return v;
  };
  return JSON.stringify(walk(value)) ?? "";
}

/**
 * How a sale was paid, which a route offering both schemes can set per scheme: left out of a version, and kept
 * per item in a listing's accepts. On a dynamically priced route the quoted amount is one request's, so it is left
 * out as well.
 */
function withoutPayMethod(a: PaymentRequirements, dynamic = false): PaymentRequirements {
  const out = { ...a, scheme: undefined, extra: undefined, maxTimeoutSeconds: undefined };
  return (dynamic ? { ...out, amount: undefined } : out) as unknown as PaymentRequirements;
}

/** The `incentiv-listing` info of a route whose price is quoted per request. */
export const DYNAMIC_PRICING = { pricing: "dynamic" } as const;

/**
 * Whether an `incentiv-listing` value declares dynamic pricing: `{ info: { pricing: "dynamic" } }`, the form a 402,
 * a payment's echo and a catalog entry carry. A route may declare it as `{ pricing: "dynamic" }` too.
 */
function declaresDynamicPricing(value: unknown, routeShorthand = false): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as { info?: unknown; pricing?: unknown };
  if (routeShorthand && v.pricing === DYNAMIC_PRICING.pricing) return true;
  const info = v.info as { pricing?: unknown } | undefined;
  return !!info && typeof info === "object" && info.pricing === DYNAMIC_PRICING.pricing;
}

/** Whether a catalog entry is dynamically priced: its merchant signed the marker with its details. */
export function isDynamicallyPriced(e: Pick<DiscoveryEntry, "extensions">): boolean {
  return declaresDynamicPricing(e.extensions?.[MERCHANT_LISTING_EXTENSION]);
}

/**
 * The `incentiv-listing` declaration for a route's config. `{ pricing: "dynamic" }` marks a route whose price is
 * quoted per request: the merchant signs the marker with the listing, and the catalog keeps one listing for every
 * quote, marked so buyers fetch the live 402 for the exact amount.
 */
export function declareMerchantListing(options: { pricing?: "fixed" | "dynamic" } = {}) {
  return { [MERCHANT_LISTING_EXTENSION]: options.pricing === "dynamic" ? { info: { ...DYNAMIC_PRICING } } : {} };
}

/**
 * What identifies a version: the listing's details, not how a sale was paid. The payment time differs on every
 * sale, and a route that offers both schemes is paid with either (each with its own `extra` and timeout), so those
 * are left out; the sale's own values are what is served. (`info.input.pathParams` never reach here: normalize
 * drops them.) Merchant-signed entries already have checksummed payTo and asset, and every other string in
 * the signed details must compare as written before quotes can be combined.
 */
function fingerprint(e: DiscoveryEntry, merchantVerified: boolean): string {
  const a = e.accepts[0];
  // Hashed, so a version's score can be saved without its details.
  return createHash("sha256")
    .update(canonical({ ...e, lastUpdated: undefined, accepts: a ? [withoutPayMethod(a, isDynamicallyPriced(e))] : e.accepts }, !merchantVerified))
    .digest("hex");
}
const FINGERPRINT = /^[0-9a-f]{64}$/;

/** A route's resource and payTo, from its key: `<method> <resource> <network> <payTo>`. */
function routeOf(key: string) {
  const [method, resource, network, payTo, ...rest] = key.split(" ");
  if (rest.length || !method || !network || !resource || !isSafePublicHttpsUrl(resource) ||
      resource.length > CATALOG_LIMITS.maxUrlChars || !payTo || !/^0x[0-9a-f]{40}$/.test(payTo)) return undefined;
  return { resource, payTo };
}

/** When each scheme listed for a version was last paid, in ms. */
type SchemesPaid = Map<string, number>;

/**
 * The score a version starts from when it is first served without a counted payment (a self-payment, or an entry
 * stored before versions were scored): one sale at its listed price, so an unpaid-for listing is not free. It
 * then decays like any score, so a high listed price does not hold a listing once it has stopped selling.
 */
function floorOf(e: DiscoveryEntry): number {
  const amount = e.accepts[0]?.amount;
  return typeof amount === "string" && /^\d{1,40}$/.test(amount) ? Number(amount) : 0;
}
export type CatalogLog = (line: Record<string, unknown>) => void;

type RecordStatus = { status: "success" | "rejected"; rejectedReason?: string; detail?: string };
type PreparedListing = { key: string; entry: DiscoveryEntry; method: string };
type ListingDeclaration = Pick<PaymentPayload, "x402Version" | "resource" | "extensions">;

const rejected = (rejectedReason: string, detail?: string): RecordStatus =>
  ({ status: "rejected", rejectedReason, ...(detail ? { detail: detail.slice(0, 500) } : {}) });

function typedData({ entry, method }: PreparedListing, expiresAt: number) {
  const { lastUpdated: _lastUpdated, accepts, ...details } = entry;
  const [quote] = accepts;
  const payTo = getAddress(quote!.payTo.toLowerCase());
  const requirements = { ...quote, payTo: payTo.toLowerCase(), asset: quote!.asset.toLowerCase() };
  return listingTypedData(entry.resource, method, payTo, keccak256(stringToHex(canonical({ ...details, accepts: [requirements] }, false))), expiresAt);
}

/** Signs the normalized Bazaar listing for each Incentiv quote paid to this merchant. */
export function createMerchantListingExtension(
  payTo: Address,
  sign: (data: ReturnType<typeof listingTypedData>, signal: AbortSignal) => Promise<Hex>,
  resourceOrigin: string,
): ResourceServerExtension {
  const merchant = getAddress(payTo);
  const configured = new URL(resourceOrigin);
  const origin = configured.origin;
  if (!isSafePublicHttpsUrl(resourceOrigin) || configured.href !== `${origin}/`) {
    throw new Error("merchant listing signing requires a public HTTPS resource origin");
  }
  let pendingSignatures = 0;
  return {
    key: MERCHANT_LISTING_EXTENSION,
    dynamicInfoFields: ["expiresAt", "signatures"],
    // A route declaration enables the extension. Every unsigned response uses the same object marker, with the
    // dynamic-pricing info when the route declares it (`declareMerchantListing`), so the signature covers it.
    enrichDeclaration: (declaration) => (declaresDynamicPricing(declaration, true) ? { info: { ...DYNAMIC_PRICING } } : {}),
    async enrichPaymentRequiredResponse(_declaration, { error, paymentRequiredResponse }) {
      // The paid request already carries its 402's echo. The empty object matches the marker and signed
      // proofs, since x402 compares the echo against the fields the server advertises here.
      if (error === undefined) return {};
      const dynamic = declaresDynamicPricing(paymentRequiredResponse.extensions?.[MERCHANT_LISTING_EXTENSION]);
      // Even the unsigned dynamic declaration is optional. Drop it when the other extensions
      // have used the header budget, since a signed proof would only be larger.
      if (dynamic && encodePaymentRequiredHeader(paymentRequiredResponse).length > LISTING_HEADER_BYTES) return {};
      // Work that ignores cancellation keeps its slot until it finishes. Sign what fits now without queueing.
      const slots = LISTING_MAX_PENDING_SIGNATURES - pendingSignatures;
      if (slots === 0) return;
      const now = new Date();
      const expiresAt = Math.floor(now.getTime() / 1000) + LISTING_PROOF_TTL_SECONDS;
      const listings = new Map<Hex, ReturnType<typeof listingTypedData>>();
      for (const requirements of paymentRequiredResponse.accepts) {
        if (requirements.network !== NETWORK || requirements.payTo.toLowerCase() !== merchant.toLowerCase()) continue;
        const listing = prepareListing(paymentRequiredResponse, requirements, now, dynamic);
        if ("status" in listing || new URL(listing.entry.resource).origin !== origin) continue;
        const data = typedData(listing, expiresAt);
        listings.set(listingDigest(data), data);
        if (listings.size === slots) break;
      }
      if (!listings.size) return;
      const deadline = performance.now() + LISTING_SIGN_MS;
      const timeLeft = () => deadline - performance.now();
      const controller = new AbortController();
      pendingSignatures += listings.size;
      const signed = new Map<Hex, Hex>();
      let firstFailure: { error: unknown } | undefined;
      const signaturesToWaitFor = Array.from(listings, async ([digest, data]) => {
        try {
          if (timeLeft() <= 0) return;
          const signature = await sign(data, controller.signal);
          // A signer can resolve after the deadline while the timer callback is still waiting to run.
          if (!controller.signal.aborted && timeLeft() > 0) signed.set(digest, signature);
        } catch (error) {
          if (!controller.signal.aborted) firstFailure ??= { error };
        } finally {
          pendingSignatures--;
        }
      });
      await withDeadline(Promise.all(signaturesToWaitFor), Math.ceil(timeLeft())).catch((e: unknown) => {
        controller.abort(e);
        if (!(e instanceof SettleDeadlineError)) throw e;
      });
      // Add signatures in payment-option order, within the encoded header budget left by the other extensions.
      const signatures: Record<string, Hex> = {};
      const proof = { info: { ...(dynamic ? DYNAMIC_PRICING : {}), expiresAt, signatures } };
      const header = () => encodePaymentRequiredHeader({
        ...paymentRequiredResponse, extensions: { ...paymentRequiredResponse.extensions, [MERCHANT_LISTING_EXTENSION]: proof },
      });
      for (const digest of listings.keys()) {
        const signature = signed.get(digest);
        if (!isListingSignature(signature)) continue;
        signatures[digest] = signature;
        if (header().length > LISTING_HEADER_BYTES) delete signatures[digest];
      }
      if (Object.keys(signatures).length > 0) return proof;
      // x402 logs a failed hook. Preserve that report when the signer gave us no proof to send.
      if (!controller.signal.aborted && timeLeft() > 0 && firstFailure) throw firstFailure.error;
    },
  };
}

/** A route's recipient (lowercase), origin and registrable domain: fixed by its key, which holds its resource and payTo. */
type Route = { payTo: string; origin: string; domain: string };

/** One limit on a pool of routes: the keys it counts, in the pool's order, and how many it allows. */
type Limit = { keys: string[]; limit: number };

/** Keys grouped by a value, each group in the order its keys were added. */
class Groups {
  private readonly groups = new Map<string, Set<string>>();

  add(group: string, key: string) {
    let keys = this.groups.get(group);
    if (!keys) this.groups.set(group, (keys = new Set()));
    keys.add(key);
  }

  delete(group: string, key: string) {
    const keys = this.groups.get(group);
    if (!keys) return;
    keys.delete(key);
    if (!keys.size) this.groups.delete(group);
  }

  keys(group: string): string[] {
    const keys = this.groups.get(group);
    return keys ? [...keys] : [];
  }

  size(group: string): number {
    return this.groups.get(group)?.size ?? 0;
  }

  largest(): number {
    let most = 0;
    for (const keys of this.groups.values()) most = Math.max(most, keys.size);
    return most;
  }

  clear() {
    this.groups.clear();
  }
}

/**
 * Routes by key, indexed by recipient, origin and domain. A key's route never changes, and a key is added to its groups
 * when it is added to the map and removed with it, so each group lists its keys in the map's order.
 */
class RouteMap<V> extends Map<string, V> {
  readonly byPayTo = new Groups();
  readonly byDomain = new Groups();
  readonly byOrigin = new Groups();
  private readonly routeByKey = new Map<string, Route>();
  private readonly routeOf: (key: string, value: V) => Route;

  constructor(routeOf: (key: string, value: V) => Route) {
    super();
    this.routeOf = routeOf;
  }

  override set(key: string, value: V): this {
    if (!this.routeByKey.has(key)) {
      const route = this.routeOf(key, value);
      this.routeByKey.set(key, route);
      this.byPayTo.add(route.payTo, key);
      this.byDomain.add(route.domain, key);
      this.byOrigin.add(route.origin, key);
    }
    return super.set(key, value);
  }

  override delete(key: string): boolean {
    const route = this.routeByKey.get(key);
    if (route) {
      this.routeByKey.delete(key);
      this.byPayTo.delete(route.payTo, key);
      this.byDomain.delete(route.domain, key);
      this.byOrigin.delete(route.origin, key);
    }
    return super.delete(key);
  }

  override clear() {
    this.routeByKey.clear();
    this.byPayTo.clear();
    this.byDomain.clear();
    this.byOrigin.clear();
    super.clear();
  }

  route(key: string): Route {
    return this.routeByKey.get(key)!;
  }

  /** Every key's route, in the map's order. */
  routes(): IterableIterator<Route> {
    return this.routeByKey.values();
  }
}

/** What limits read of a pool of routes, listed or waiting. */
type RoutePool = Pick<RouteMap<unknown>, "byPayTo" | "byDomain" | "route" | "has">;

/** The recipient in a route's key, `<method> <resource> <network> <payTo>`, which is lowercase. */
const payToOfKey = (key: string) => key.slice(key.lastIndexOf(" ") + 1);

export interface CatalogOptions {
  /** Larger limits for some domain and recipient pairs, checked before anything is loaded: see `QuotaOverride`. */
  quotaOverrides?: readonly QuotaOverride[];
}

/** A listed entry with what reads need of it, in the order reads serve: most recently paid first. */
type Ordered = { key: string; entry: DiscoveryEntry; origin: string };

/**
 * A facilitator-side catalog of paid resources. An entry is added when a payment for a resource that
 * declared the Bazaar extension settles successfully, so every listing is a resource that was actually paid for;
 * once merchant authorization is required, only with the payTo's signature over the listing.
 */
export class Catalog {
  private merchantVerified = false;
  private originVerifier?: OriginVerifier;
  private refreshRunning = false;
  private nextOriginRefresh = 0;
  private originRefreshAfter?: string;
  /** Origins whose confirmation had expired while still waiting for its refresh, at the last background pass. */
  private overdueOrigins = 0;
  /** Listed entries, with each one's origin and `domainOf` found once, when it is stored. */
  private readonly entries = new RouteMap<DiscoveryEntry>((key, entry) =>
    ({ payTo: payToOfKey(key), origin: originOf(entry.resource), domain: domainOf(entry.resource) }));
  /** Lowercased search text per entry, built once when the entry is stored. */
  private readonly haystacks = new Map<string, string>();
  /** Entries in the order reads serve them, kept up to date as entries are paid and removed: see `reorder`. */
  private order: Ordered[] | undefined;
  /**
   * No entry or waiting route can expire before this time (ms), so `expire` scans nothing until then. It holds for
   * the age limits it was found with.
   */
  private nextExpiry = -Infinity;
  private expiryLimits = { maxAgeMs: 0, staleMs: 0 };
  private readonly policy: QuotaPolicy;
  /** Payers seen per entry: its strength across a catalog without origin control. */
  private readonly payers = new Map<string, Payers>();
  /** USDC (atomic units) paid for each entry by payers other than its payTo: its strength within the payTo. */
  private readonly paid = new Map<string, bigint>();
  /**
   * Refused entries: their strength, and the decaying score of each version they were paid with (at most
   * maxAlternatives + 1), so the version that earns the entry its place starts with what it was paid while waiting.
   */
  private readonly pending = new RouteMap<WaitingEntry>((_key, { payTo, origin, domain }) => ({ payTo, origin, domain }));
  /** The payments whose listing is being checked, by route. */
  private readonly checking = new Map<string, Set<ListingCheck>>();
  /** Routes forgotten while payments for them were being checked, held until those are checked: see `forget`. */
  private readonly forgotten = new Map<string, Forgotten>();
  /** The score of each entry's served version. */
  private readonly served = new Map<string, Version>();
  /** Other versions competing to be served, per entry. */
  private readonly alternatives = new Map<string, UnservedVersion[]>();
  /** When each scheme in a served entry's accepts was last paid, so one no longer used is dropped. */
  private readonly schemesPaid = new Map<string, SchemesPaid>();
  /** Order in which settled quotes arrived, before their listing checks could finish out of order. */
  private readonly quoteOrder = new WeakMap<PaymentRequirements, number>();
  private nextQuoteOrder = 0;
  private saveTimer: NodeJS.Timeout | undefined;
  /** Bumped on every change; `written` is the generation on disk. */
  private generation = 0;
  private written = 0;
  private writing = false;
  private saveDelayMs = SAVE_DELAY_MS;
  private readonly log: CatalogLog;

  /**
   * `clock` is injectable for tests; it decides expiry on load, reads and writes. `log` receives one JSON-ready record
   * per notable event (default, also for `null`: JSON lines on stderr); its failures are dropped, as for the
   * facilitator's `log`. `options.quotaOverrides` are checked first: a malformed or conflicting rule throws a
   * `QuotaConfigError` before the file is read.
   */
  constructor(
    private readonly path?: string,
    private readonly clock: () => number = Date.now,
    log?: CatalogLog | null,
    options: CatalogOptions = {},
  ) {
    this.policy = new QuotaPolicy(options.quotaOverrides ?? [], CATALOG_LIMITS, "quotaOverrides");
    this.log = guardLog(log ?? logToStderr);
    if (!path) return;
    // Temporary files left by a process that exited mid-write.
    try {
      const prefix = `${basename(path)}.`;
      for (const f of readdirSync(dirname(path))) if (f.startsWith(prefix) && f.endsWith(".tmp")) rmSync(join(dirname(path), f), { force: true });
    } catch {
      /* the directory may not exist yet */
    }
    if (!existsSync(path)) return;
    // The catalog is rebuilt by paid requests, so an unreadable file is moved aside and the catalog starts empty,
    // rather than stopping every start.
    let loaded: [string, Stored][];
    let pending: unknown;
    let couldExceedCompetitionBudget: boolean;
    try {
      const contents = readFileSync(path, "utf8");
      couldExceedCompetitionBudget = contents.length * 3 > CATALOG_COMPETITION_BYTES;
      const parsed: unknown = JSON.parse(contents);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("the catalog file is not a JSON object");
      const { pending: waiting, merchantVerified, ...entries } = parsed as Record<string, unknown>;
      this.merchantVerified = merchantVerified === true;
      pending = waiting;
      loaded = Object.entries(entries) as [string, Stored][];
    } catch (e) {
      // Each bad file is kept under its own name, so earlier evidence is not replaced.
      const aside = `${path}.corrupt-${new Date(this.clock()).toISOString().replace(/[:.]/g, "-")}`;
      let moved = true;
      try {
        renameSync(path, aside);
      } catch (moveError) {
        moved = false;
        this.log({ event: "catalog_load_failed", error: logMessage(e), moveError: logMessage(moveError), note: "the next write replaces the file" });
      }
      if (moved) this.log({ event: "catalog_load_failed", movedTo: aside, error: logMessage(e) });
      return;
    }
    const now = this.clock();
    const nowIso = new Date(now).toISOString();
    let rewritten = false;
    for (const [k, raw] of loaded) {
      // Dropped on load: listings saved before the key held network and payTo ("GET <url>"), which cannot be
      // told apart from a hijacked listing. Every other entry goes through the same rules as a new one, so
      // fields an earlier version kept (other extensions, long text, path-only resources) do not survive.
      // The file holds untrusted input an earlier version accepted, so a malformed entry is dropped, never thrown.
      let entry: DiscoveryEntry | undefined;
      let payers: Payers = new Map();
      let paid = 0n;
      try {
        const { payers: storedPayers, payments: _legacyCount, paid: storedPaid, score: storedScore, scoreAt: storedScoreAt, schemesPaid: storedSchemes, alternatives, ...v } = raw;
        const a = v.accepts?.[0];
        if (!a || typeof a.payTo !== "string" || !k.endsWith(` ${a.network} ${a.payTo.toLowerCase()}`)) {
          rewritten = true;
          continue;
        }
        entry = normalize(v);
        // A date in the future would never expire and would sort first.
        if (entry && entry.lastUpdated > nowIso) entry.lastUpdated = nowIso;
        if (entry && JSON.stringify(entry) !== JSON.stringify(v)) rewritten = true;
        payers = loadPayers(storedPayers);
        paid = storedPaidAmount(storedPaid);
        if (entry) {
          const at = finiteTime(storedScoreAt) ? Math.min(storedScoreAt, now) : now;
          // A future time would be clamped again at every start, holding the score back from decaying.
          if (at !== storedScoreAt) rewritten = true;
          const fp = fingerprint(entry, this.merchantVerified);
          // Entries from before versions were scored start from what was paid for them, at least one sale.
          this.served.set(k, { fingerprint: fp, score: finiteTime(storedScore) ? storedScore : Math.max(Number(paid), floorOf(entry)), at });
          const schemes = loadSchemeTimes(entry, storedSchemes);
          if (!sameSchemeTimes(schemes, storedSchemes)) rewritten = true;
          this.schemesPaid.set(k, schemes);
          const { versions, adjusted } = loadVersions(k, alternatives, now, CATALOG_LIMITS.maxAlternatives, this.merchantVerified, fp);
          if (adjusted) rewritten = true;
          this.keepAlternatives(k, versions, now);
        }
        // Written back as loading keeps it: the earlier format (a list of addresses), a payer the limits drop
        // or cap, and a total the rules reject.
        if (!sameStrength(payers, paid, storedPayers, storedPaid)) rewritten = true;
      } catch {
        entry = undefined;
      }
      if (!entry) {
        rewritten = true;
        continue;
      }
      this.put(k, entry, payers, paid);
    }
    // A file from before the limits existed can be far over them.
    this.expire();
    const unexpired = this.entries.size;
    // Each recipient's limits, the routes outside an override's pair first. The domain limit waits for the origin's
    // answer (`removeUnconfirmed`): until then nothing says which of a domain's routes it still confirms.
    for (const payTo of new Set(Array.from(this.entries.routes(), (route) => route.payTo))) {
      const limits = () => this.recipientLimits(this.entries, payTo, undefined);
      for (let i = 0; i < limits().length; i++) {
        const { keys, limit } = limits()[i]!;
        this.keepStrongest(keys, limit, "paid");
      }
    }
    const withinRecipients = this.entries.size;
    if (this.merchantVerified) {
      this.keepRecent([...this.entries.keys()], CATALOG_LIMITS.maxEntries);
    } else {
      this.keepStrongest([...this.entries.keys()], CATALOG_LIMITS.maxEntries, "payers");
    }
    const { adjusted: pendingAdjusted, trimmed: waitingTrimmed } = this.loadPending(pending, now);
    // Limits lower than the ones the file was saved under (an earlier or reconfigured build) drop routes for good once
    // the file is saved: said once, so a rollback or a smaller limit is never silent.
    const trimmed = { perRecipient: unexpired - withinRecipients, catalog: withinRecipients - this.entries.size, waiting: waitingTrimmed };
    if (trimmed.perRecipient || trimmed.catalog || trimmed.waiting) {
      this.log({ event: "catalog_trimmed", listings: this.entries.size, waiting: this.pending.size, removed: trimmed });
    }
    if (rewritten || pendingAdjusted || this.entries.size !== loaded.length) {
      this.generation++;
      try {
        this.flush();
      } catch (e) {
        this.log({ event: "catalog_save_failed", error: logMessage(e) });
        this.scheduleSave();
      }
    } else if (couldExceedCompetitionBudget && competitionExceedsBudget(pending, loaded.map(([, row]) => row))) {
      // An unchanged legacy catalog still needs one bounded save, even if it receives no new payments.
      this.changed();
    }
  }

  /** Clears entries from before the facilitator required merchant signatures. */
  requireMerchantAuthorization() {
    if (this.merchantVerified) return;
    for (const key of this.entries.keys()) this.remove(key);
    this.pending.clear();
    this.merchantVerified = true;
    this.changed();
  }

  /**
   * Lists an entry only while its origin confirms its payTo, and caps entries per domain. Merchant signatures become
   * required as well, so entries saved before them are cleared and `record` refuses unsigned listings.
   */
  requireOriginControl(verifier = new OriginVerifier()) {
    if (this.originVerifier) return;
    this.requireMerchantAuthorization();
    this.originVerifier = verifier;
    verifier.retainOrigins((origin) => this.entries.byOrigin.size(origin) > 0 || this.pending.byOrigin.size(origin) > 0);
    // Each answer an origin gives applies once, when it comes, whoever waited for it: a payment that a cached answer
    // confirms has nothing to remove.
    verifier.onAnswer((origin, confirmed) => this.removeUnconfirmed(origin, confirmed));
  }

  async refreshOriginProofs() {
    const verifier = this.originVerifier;
    if (!verifier || this.refreshRunning || !verifier.refreshSlots) return;
    const elapsed = verifier.elapsedTime;
    if (elapsed < this.nextOriginRefresh) return;
    this.refreshRunning = true;
    this.nextOriginRefresh = elapsed + ORIGIN_SWEEP_INTERVAL_MS;
    try {
      this.expire();
      const origins = new Set<string>();
      for (const route of this.entries.routes()) origins.add(route.origin);
      for (const row of this.pending.values()) origins.add(row.origin);
      const expiring: { origin: string; expiresAt: number }[] = [];
      const retries: string[] = [];
      for (const origin of origins) {
        // An origin that can never be checked is not read. Only an origin's own answer removes listings, so those an
        // earlier release saved there stay hidden and keep their places under the catalog's usual rules.
        if (!verifier.needsRefresh(origin) || !originEndpoint(origin)) continue;
        const expiresAt = verifier.refreshExpiry(origin);
        if (expiresAt === undefined) retries.push(origin);
        else expiring.push({ origin, expiresAt });
      }
      expiring.sort((a, b) => a.expiresAt - b.expiresAt);
      this.overdueOrigins = expiring.filter(({ expiresAt }) => expiresAt <= elapsed).length;
      retries.sort();
      const slots = verifier.refreshSlots;
      const before = this.originRefreshAfter;
      const next = before === undefined ? 0 : Math.max(0, retries.findIndex((origin) => origin > before));
      const urgent = expiring.slice(0, slots - (retries.length && slots > 1 ? 1 : 0));
      const remaining = slots - urgent.length;
      const retryBatch = [...retries.slice(next), ...retries.slice(0, next)].slice(0, remaining);
      this.originRefreshAfter = retryBatch.at(-1) ?? before;
      const batch = [...urgent.map(({ origin }) => origin), ...retryBatch];
      await Promise.all(batch.map((origin) => verifier.check(origin, true)));
    } finally {
      this.refreshRunning = false;
    }
  }

  private removeUnconfirmed(origin: string, confirmed: ReadonlySet<string>) {
    let changed = false;
    const domain = domainOf(origin);
    const eligible: string[] = [];
    // A route held for an in-flight check has the same origin requirements as a listed or waiting route.
    for (const [key, { row }] of this.forgotten) {
      if (row.origin === origin && !confirmed.has(row.payTo)) this.forgotten.delete(key);
    }
    for (const key of this.entries.byDomain.keys(domain)) {
      const { origin: entryOrigin, payTo } = this.entries.route(key);
      if (entryOrigin === origin) {
        if (confirmed.has(payTo)) {
          eligible.push(key);
        } else {
          this.remove(key);
          changed = true;
        }
      } else if (this.originVerifier?.confirms(entryOrigin, payTo)) {
        // The domain's other hosts count toward its quota once their own origin has confirmed them.
        eligible.push(key);
      }
    }
    const listed = this.entries;
    const before = { listings: listed.size, waiting: 0 };
    if (this.trimDomain(domain, eligible, listed, (keys, limit) => this.keepRecent(keys, limit))) changed = true;
    const removedListings = before.listings - listed.size;
    // Waiting routes count toward the domain's limit once their host has confirmed them, as in `trimPending`. Routes
    // saved before the limit carry no confirmation, so they are trimmed only after this check's denials, and never
    // for routes whose host has not answered yet.
    const waiting: string[] = [];
    for (const key of this.pending.byDomain.keys(domain)) {
      const row = this.pending.get(key)!;
      if (row.origin === origin) {
        if (confirmed.has(row.payTo)) {
          // A new confirmation is saved, so the route still counts after a restart.
          if (!row.confirmed) changed = true;
          row.confirmed = true;
          waiting.push(key);
        } else {
          this.pending.delete(key);
          changed = true;
        }
      } else if (row.confirmed) {
        waiting.push(key);
      }
    }
    const forgetDown = (keys: string[], limit: number) => {
      while (keys.length > limit) keys.splice(keys.indexOf(this.forgetLeastPaid(keys)), 1);
    };
    before.waiting = this.pending.size;
    if (this.trimDomain(domain, waiting, this.pending, forgetDown)) changed = true;
    const removedWaiting = before.waiting - this.pending.size;
    // Over the domain's limit once its hosts confirm, as after a limit was lowered: said, as on load.
    if (removedListings || removedWaiting) {
      this.log({ event: "catalog_trimmed", domain, listings: listed.size, waiting: this.pending.size, removed: { perDomain: removedListings, waiting: removedWaiting } });
    }
    if (changed) this.changed();
  }

  /**
   * Bring a domain's counted keys (in the pool's order) within its limits with `trim`: under an override the routes
   * outside its pair first, then all of them. Returns whether anything was over.
   */
  private trimDomain(domain: string, keys: string[], pool: RoutePool, trim: (keys: string[], limit: number) => void): boolean {
    const rule = this.policy.forDomain(domain);
    const usual = CATALOG_LIMITS.maxEntriesPerDomain;
    const steps: [string[], number][] = rule
      ? [[keys.filter((key) => pool.route(key).payTo !== rule.payTo), usual], [keys, rule.limit]]
      : [[keys, usual]];
    let over = false;
    for (const [subset, limit] of steps) {
      const left = subset.filter((key) => pool.has(key));
      if (left.length <= limit) continue;
      trim(left, limit);
      over = true;
    }
    return over;
  }

  /**
   * The limits a route of `payTo` on `domain` counts toward under its recipient, narrowest first. Without an override
   * that is the usual limit. Under one, the override's pair counts toward the override's limit, and any other route
   * toward the usual limit among the routes outside the pair and the override's limit among all. A `domain` of
   * undefined stands for a route outside any pair, which is what a trim of the whole recipient applies.
   */
  private recipientLimits(pool: RoutePool, payTo: string, domain: string | undefined): Limit[] {
    const keys = pool.byPayTo.keys(payTo);
    const rule = this.policy.forPayTo(payTo);
    const usual = CATALOG_LIMITS.maxEntriesPerPayTo;
    if (!rule) return [{ keys, limit: usual }];
    if (rule.domain === domain) return [{ keys, limit: rule.limit }];
    return [{ keys: keys.filter((key) => pool.route(key).domain !== rule.domain), limit: usual }, { keys, limit: rule.limit }];
  }

  /** The same under a domain, counting the keys `counted` keeps: waiting routes count once their host confirmed them. */
  private domainLimits(pool: RoutePool, domain: string, payTo: string, counted?: (key: string) => boolean): Limit[] {
    const all = pool.byDomain.keys(domain);
    const keys = counted ? all.filter(counted) : all;
    const rule = this.policy.forDomain(domain);
    const usual = CATALOG_LIMITS.maxEntriesPerDomain;
    if (!rule) return [{ keys, limit: usual }];
    if (rule.payTo === payTo) return [{ keys, limit: rule.limit }];
    return [{ keys: keys.filter((key) => pool.route(key).payTo !== rule.payTo), limit: usual }, { keys, limit: rule.limit }];
  }

  /**
   * Record a sale in a standalone catalog, one that requires neither merchant authorization nor origin control. The
   * facilitator requires both, so its sales go through recordVerified, which checks them. Without a merchant
   * signature a dynamic-pricing marker is the payer's, so it is ignored here and the route keeps fixed-price versions.
   */
  record(payload: PaymentPayload, requirements: PaymentRequirements, now = new Date(this.clock()), payer?: string): RecordStatus {
    // A listing recorded here would take a place, and could push another out, before its origin confirms it. Origin
    // control requires merchant authorization too, so this reason is checked first.
    if (this.originVerifier) {
      return rejected("the resource origin must confirm the payment recipient", "only recordVerified checks origins");
    }
    if (this.merchantVerified) return rejected("merchant authorization is required");
    const listing = prepareListing(payload, requirements, now);
    return "status" in listing ? listing : this.recordListing(listing, now, payer, ++this.nextQuoteOrder);
  }

  /**
   * Record a sale whose listing the merchant signed, within a duration or the caller's remaining time, which
   * the signature check and the origin check share.
   */
  async recordVerified(
    payload: PaymentPayload, requirements: PaymentRequirements, payer: string | undefined,
    client: Pick<PublicClient, "request">, budget: number | (() => number) = LISTING_CHECK_MS,
  ): Promise<RecordStatus> {
    const order = ++this.nextQuoteOrder;
    const started = performance.now();
    const timeLeft = typeof budget === "number" ? () => budget - (performance.now() - started) : budget;
    // The merchant hears only the fixed reason; the detail is for the facilitator's log.
    const invalid = (detail: string) => rejected("a valid merchant listing signature is required", detail);
    if (timeLeft() <= 0) return invalid("the listing check had no time left");
    const now = new Date(this.clock());
    const declaration = payload.extensions?.[MERCHANT_LISTING_EXTENSION] as {
      info?: { expiresAt?: unknown; signatures?: Record<string, unknown> };
    } | undefined;
    const listing = prepareListing(payload, requirements, now, declaresDynamicPricing(declaration));
    if ("status" in listing) return listing;
    const expiresAt = declaration?.info?.expiresAt;
    const nowSeconds = Math.floor(now.getTime() / 1000);
    if (requirements.network !== NETWORK) return invalid("the payment is not on Incentiv");
    if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)) return invalid("the listing proof has no expiry");
    if (expiresAt <= nowSeconds) return invalid("the listing proof has expired");
    if (expiresAt > nowSeconds + LISTING_PROOF_TTL_SECONDS + LISTING_CLOCK_SKEW_SECONDS) {
      return invalid("the listing proof expires too late; the merchant's clock may be ahead");
    }
    if (!/^0x[0-9a-f]{40}$/i.test(requirements.payTo)) return invalid("payTo is not an address");
    const data = typedData(listing, expiresAt);
    const digest = listingDigest(data);
    const signature = declaration?.info?.signatures?.[digest];
    if (signature === undefined) return invalid("no signature for this listing: other details, or another normalization");
    if (!isListingSignature(signature)) return invalid("the signature is not hex bytes of at most 2,048");
    // The payment is final before these checks begin, so a trim or a replacement that forgets its route while they run
    // holds what the route had earned until they end: see `forget`.
    const check: ListingCheck = {};
    const checks = this.checking.get(listing.key) ?? new Set<ListingCheck>();
    this.checking.set(listing.key, checks.add(check));
    try {
      if (!(await verifyMerchantListing(client, data, digest, signature, timeLeft))) {
        return invalid("the signature is not the payTo's, or could not be checked in time");
      }
      if (this.originVerifier) {
        const origin = originOf(listing.entry.resource);
        if (!originEndpoint(origin)) {
          return rejected("the resource origin must confirm the payment recipient",
            "the origin can never be checked: it has a port, a hostname ending in a dot or a non-public IP literal");
        }
        // The origin's answer applies when it comes. A check still running at the deadline goes on, and a denial
        // it brings later still removes the listings it denies; only this listing is refused now.
        const checked = this.originVerifier.check(origin, false, requirements.payTo);
        // As with the signature, an answer that comes with no time left is late, even if it beat the timer.
        const confirmed = await withDeadline(checked, timeLeft())
          .then((answer) => (timeLeft() > 0 ? answer : null), () => null);
        const payTo = requirements.payTo.toLowerCase();
        if (!confirmed?.has(payTo)) {
          return rejected("the resource origin must confirm the payment recipient", confirmed
            ? "the origin denies payTo: /.well-known/x402-incentiv answers 410 or does not list it, or it answers 404 and "
              + "/.well-known/x402 answers 404 or 410 or does not list it"
            : confirmed === null
              ? "the origin check did not finish in time"
              : "the origin could not be checked: DNS, TLS, an answer other than a 200 JSON document in the expected form, "
                + "or no free check slot");
        }
        // A concurrent origin check may have revoked the cached answer while this payment was awaiting it.
        if (!this.originVerifier.confirms(origin, payTo)) {
          return rejected("the resource origin must confirm the payment recipient",
            "the cached origin confirmation changed or expired during the listing check");
        }
      }
      const recordedAt = new Date(this.clock());
      if (expiresAt <= Math.floor(recordedAt.getTime() / 1000)) return invalid("the listing proof expired during the check");
      this.requireMerchantAuthorization();
      // The signature covers payTo and asset in any casing, so they are served checksummed: what is served is
      // then exactly what the merchant signed.
      const [quote] = listing.entry.accepts;
      listing.entry.accepts = [{ ...quote!, payTo: data.message.payTo, asset: getAddress(quote!.asset.toLowerCase()) }];
      listing.entry.lastUpdated = recordedAt.toISOString();
      return this.recordListing(listing, recordedAt, payer, order);
    } finally {
      checks.delete(check);
      if (!checks.size) this.checking.delete(listing.key);
      const held = this.forgotten.get(listing.key);
      if (held?.awaiting.delete(check) && !held.awaiting.size) this.forgotten.delete(listing.key);
    }
  }

  private recordListing({ key, entry }: PreparedListing, now: Date, payer: string | undefined, order: number): RecordStatus {
    const requirements = entry.accepts[0]!;
    this.quoteOrder.set(requirements, order);
    const payTo = requirements.payTo.toLowerCase();
    // Self-payments add an entry but never strength.
    const who = typeof payer === "string" && /^0x[0-9a-fA-F]{40}$/.test(payer) && payer.toLowerCase() !== payTo ? payer.toLowerCase() : undefined;
    const amount = who && typeof requirements.amount === "string" && /^\d{1,40}$/.test(requirements.amount) ? BigInt(requirements.amount) : 0n;
    // Expired entries go first, so they never take the place of a live one, and an expired entry for this key
    // starts again from nothing.
    this.expire(now.getTime());
    // A route forgotten while payments for it were checked, such as by the trim this payment's own origin answer brings
    // while the domain is over its limit, is held until they are checked (see `forget`), and the limits decide again
    // with this payment counted. A route that would have expired since starts again from nothing. A listed or waiting
    // route holds nothing more: the payment that brought it back took what was held.
    const held = this.forgotten.get(key);
    const earlier = held && held.expiresAt >= now.getTime() ? held.row : undefined;
    const waiting = this.entries.has(key) ? undefined : this.pending.get(key) ?? earlier;
    const before = this.entries.has(key) ? { payers: this.payers.get(key), paid: this.paid.get(key) } : waiting;
    const fp = fingerprint(entry, this.merchantVerified);
    const payers = addPayer(before?.payers ?? new Map(), who);
    const paid = (before?.paid ?? 0n) + amount;
    // A refused entry is admitted by a payment for its strongest version only, the rule a listed entry follows:
    // a weaker version's payment adds to the entry's strength but is answered rejected, and the stronger version
    // gets in with its next payment. Only the paying version's details are known, so only it can be served.
    if (waiting) {
      const t = now.getTime();
      const earnedSoFar = waiting.versions.find((v) => v.fingerprint === fp);
      const mine = (earnedSoFar ? this.decayed(earnedSoFar, t) : 0) + Number(amount);
      if (waiting.versions.some((v) => v.fingerprint !== fp && this.decayed(v, t) > mine)) {
        if (who) this.remember(key, waiting, payTo, payers, paid, t, entry, fp, Number(amount));
        return rejected("another version of this listing has more recent payments");
      }
    }
    if (!this.entries.has(key)) {
      const failure = this.admit(entry, payTo, payers, paid, now.getTime());
      if (failure) {
        // Credit is kept whichever limit refused the entry, so the order of its payments does not change what it
        // earns. A refusal that adds no strength (a self-payment) leaves nothing to remember, so it cannot crowd
        // out what real routes have earned while they wait.
        if (who) this.remember(key, waiting, payTo, payers, paid, now.getTime(), entry, fp, Number(amount));
        return rejected(failure);
      }
    }
    this.pending.delete(key);
    this.forgotten.delete(key);
    // A version paid for while the entry waited for room keeps what it earned.
    const earned = waiting?.versions.find((v) => v.fingerprint === fp);
    const { shown, served } = this.choose(key, entry, Number(amount), now.getTime(), earned);
    // The other versions paid for while it waited keep competing with what they earned.
    const carried = waiting?.versions.filter((v) => v.fingerprint !== fp) ?? [];
    if (carried.length) this.keepAlternatives(key, [...(this.alternatives.get(key) ?? []), ...carried], now.getTime());
    this.put(key, shown, payers, paid);
    this.changed();
    if (!served) return rejected("another version of this listing has more recent payments");
    return { status: "success" };
  }

  private admit(entry: DiscoveryEntry, payTo: string, payers: Payers, paid: bigint, now: number) {
    const cutoff = new Date(now - CATALOG_LIMITS.staleMs).toISOString();
    const victims = new Set<string>();
    const domain = domainOf(entry.resource);
    const full = ({ keys, limit }: Limit) => keys.length >= limit;
    // Narrowest first: every key of a narrower limit is also counted by the wider one.
    const recipientFull = this.recipientLimits(this.entries, payTo, domain).filter(full);
    const domainFull = this.originVerifier ? this.domainLimits(this.entries, domain, payTo).filter(full) : [];

    if (recipientFull.length) {
      // The recipient's stale routes can go at any strength, and its weakest route once this one is paid more. Under
      // an override a route outside the pair replaces only another outside it while those are at their limit. The
      // least recently paid of them goes, one on a full domain first, since that frees the domain's slot too.
      const samePayTo = recipientFull[0]!.keys;
      const weakest = this.weakest(samePayTo, "paid")!;
      const replaceable = samePayTo.filter((key) => this.stale(key, cutoff) || (key === weakest && paid > this.measure(key, "paid")));
      let replacement: string | undefined;
      for (const { keys } of domainFull) {
        const onDomain = new Set(keys);
        replacement = this.oldest(replaceable.filter((key) => onDomain.has(key)));
        if (replacement !== undefined) break;
      }
      replacement ??= this.oldest(replaceable);
      if (replacement === undefined) return "no room for this payTo";
      victims.add(replacement);
    }

    // A catalog saved before the domain quota existed can be over it until its hosts are checked, so each limit
    // frees every slot it still needs after the replacements already chosen, or refuses.
    for (const { keys, limit } of domainFull) {
      if (!this.takeStale(keys, limit, cutoff, victims)) return "no room for this domain";
    }

    if (this.entries.size - victims.size >= CATALOG_LIMITS.maxEntries) {
      const keys = [...this.entries.keys()];
      if (this.originVerifier) {
        if (!this.takeStale(keys, CATALOG_LIMITS.maxEntries, cutoff, victims)) return "no room in the catalog";
      } else {
        const weakest = this.weakest(keys, "payers")!;
        if (BigInt(strengthOf(payers)) <= this.measure(weakest, "payers") && !this.stale(weakest, cutoff)) {
          return "no room in the catalog";
        }
        victims.add(weakest);
      }
    }

    // A refusal at any limit leaves all incumbents in place.
    for (const key of victims) this.forget(key);
    return undefined;
  }

  private decayed(v: Version, now: number): number {
    return v.score * 2 ** (-Math.max(now - v.at, 0) / CATALOG_LIMITS.versionHalfLifeMs);
  }

  /**
   * Score this payment's version of the entry and return the version to serve, dated now: the best-scored one,
   * the one already served on a tie. Fewer than maxAlternatives others are kept, the lowest scored dropped.
   */
  private choose(key: string, entry: DiscoveryEntry, amount: number, now: number, earned?: UnservedVersion): { shown: DiscoveryEntry; served: boolean } {
    const fp = fingerprint(entry, this.merchantVerified);
    const current = this.served.get(key);
    const shownEntry = this.entries.get(key);
    if (!current || !shownEntry) {
      const score = earned ? this.decayed(earned, now) : 0;
      this.served.set(key, { fingerprint: fp, score: Math.max(score + amount, floorOf(entry)), at: now });
      const schemesPaid = earned?.schemesPaid ?? new Map();
      this.schemesPaid.set(key, schemesPaid);
      return { shown: this.withEarlierSchemes(entry, earned?.entry, schemesPaid, now), served: true };
    }
    if (current.fingerprint === fp) {
      this.served.set(key, { fingerprint: fp, score: this.decayed(current, now) + amount, at: now });
      const schemesPaid = this.schemesPaid.get(key) ?? new Map();
      this.schemesPaid.set(key, schemesPaid);
      return { shown: this.withEarlierSchemes(entry, shownEntry, schemesPaid, now), served: true };
    }
    const others = this.alternatives.get(key) ?? [];
    let mine = others.find((o) => o.fingerprint === fp);
    if (!mine) others.push((mine = { fingerprint: fp, score: 0, at: now, entry, schemesPaid: new Map() }));
    mine.score = this.decayed(mine, now) + amount;
    mine.at = now;
    // A version restored without its details takes them from this payment.
    const merged = this.withEarlierSchemes(entry, mine.entry, mine.schemesPaid, now);
    mine.entry = merged;
    const currentScore = this.decayed(current, now);
    if (mine.score > currentScore) {
      // This version takes over; the one it replaces keeps competing.
      others.splice(others.indexOf(mine), 1);
      others.push({ fingerprint: current.fingerprint, score: currentScore, at: now, entry: shownEntry, schemesPaid: this.schemesPaid.get(key) ?? new Map() });
      this.served.set(key, { fingerprint: fp, score: mine.score, at: now });
      this.schemesPaid.set(key, mine.schemesPaid);
      this.keepAlternatives(key, others, now);
      return { shown: merged, served: true };
    }
    this.served.set(key, { ...current, score: currentScore, at: now });
    this.keepAlternatives(key, others, now);
    return { shown: { ...shownEntry, lastUpdated: entry.lastUpdated }, served: false };
  }

  /** Keep the most recent checked quote per scheme in the order its payment reached the catalog. */
  private withEarlierSchemes(entry: DiscoveryEntry, earlier: DiscoveryEntry | undefined, schemesPaid: SchemesPaid, now: number): DiscoveryEntry {
    const quote = entry.accepts[0]!;
    if (!earlier) {
      schemesPaid.set(quote.scheme, now);
      return entry;
    }
    const recent = earlier.accepts.filter((a) => (schemesPaid.get(a.scheme) ?? 0) > now - CATALOG_LIMITS.staleMs);
    // Restored quotes precede live payments and already appear in their saved order.
    const candidates = [quote, ...recent].sort((a, b) => (this.quoteOrder.get(b) ?? 0) - (this.quoteOrder.get(a) ?? 0));
    const accepts = sameListing(candidates, isDynamicallyPriced(entry));
    let merged = { ...entry, accepts };
    if (JSON.stringify(merged).length > CATALOG_LIMITS.maxEntryChars) merged = { ...entry, accepts: accepts.slice(0, 1) };
    if (merged.accepts.includes(quote)) schemesPaid.set(quote.scheme, now);
    for (const scheme of schemesPaid.keys()) if (!merged.accepts.some((a) => a.scheme === scheme)) schemesPaid.delete(scheme);
    return merged;
  }

  private keepAlternatives(key: string, others: UnservedVersion[], now: number) {
    others.sort((a, b) => this.decayed(b, now) - this.decayed(a, now));
    others.length = Math.min(others.length, CATALOG_LIMITS.maxAlternatives);
    if (others.length) this.alternatives.set(key, others);
    else this.alternatives.delete(key);
  }

  /** Keep a refused entry's strength, with the versions it had `waiting`, within the limits `trimPending` keeps. */
  private remember(key: string, waiting: WaitingEntry | undefined, payTo: string, payers: Payers, paid: bigint, now: number, entry: DiscoveryEntry, fp: string, amount: number) {
    const versions = waiting?.versions ?? [];
    let mine = versions.find((v) => v.fingerprint === fp);
    if (!mine) versions.push((mine = { fingerprint: fp, score: 0, at: now, schemesPaid: new Map() }));
    mine.score = this.decayed(mine, now) + amount;
    mine.at = now;
    mine.entry = this.withEarlierSchemes(entry, mine.entry, mine.schemesPaid, now);
    versions.sort((a, b) => this.decayed(b, now) - this.decayed(a, now));
    versions.length = Math.min(versions.length, CATALOG_LIMITS.maxAlternatives + 1);
    this.pending.delete(key);
    this.forgotten.delete(key);
    // With origin control a sale is recorded only once the origin has confirmed its payTo.
    const row = { payTo, origin: originOf(entry.resource), domain: domainOf(entry.resource), confirmed: this.originVerifier !== undefined, payers, paid, lastPaid: now, versions };
    this.pending.set(key, row);
    this.expiresBy(now + CATALOG_LIMITS.staleMs);
    this.trimPending(key);
    this.changed();
  }

  /**
   * Bring the remembered entries back within their limits once `key` has been added: at most maxEntriesPerPayTo per
   * payTo, with origin control at most maxEntriesPerDomain per domain, and maxPendingKeys in all. One entry is
   * forgotten, the least paid (the least recently paid among equals) of those whose removal brings every exceeded
   * limit back: entries of the new one's payTo and domain, and over the total only those of the parties with the
   * most entries (domains with origin control, since addresses cost nothing; payTos without). The new entry is always
   * one of them, so a refusal never pushes out an entry paid more than it, and one limit's choice never costs an
   * entry that another limit then forgets as well.
   *
   * The domain limit counts only entries whose host has confirmed them, as the host checks do, so entries saved
   * before the limit are not trimmed before their host answers. A confirmed entry keeps counting when its host stops
   * answering, and after a restart: a proof lasts an hour and an entry a week, so a domain could otherwise take turns
   * between its hosts.
   */
  private trimPending(key: string) {
    const row = this.pending.get(key)!;
    const over = ({ keys, limit }: Limit) => keys.length > limit;
    // Each exceeded limit's keys, in insertion order: least recently paid first.
    const exceeded = this.recipientLimits(this.pending, row.payTo, row.domain).filter(over).map(({ keys }) => keys);
    if (this.originVerifier) {
      const confirmed = (other: string) => this.pending.get(other)!.confirmed;
      exceeded.push(...this.domainLimits(this.pending, row.domain, row.payTo, confirmed).filter(over).map(({ keys }) => keys));
    }
    if (this.pending.size > CATALOG_LIMITS.maxPendingKeys) {
      // Beyond the total: the routes of the parties with the most waiting, and this route itself.
      const byParty = this.originVerifier ? this.pending.byDomain : this.pending.byPayTo;
      const partyOf = (other: string) => {
        const route = this.pending.route(other);
        return this.originVerifier ? route.domain : route.payTo;
      };
      const most = byParty.largest();
      exceeded.push([...this.pending.keys()].filter((other) => other === key || byParty.size(partyOf(other)) === most));
    }
    if (!exceeded.length) return;
    // The candidates are within every exceeded limit, kept in insertion order.
    const [narrowest, ...wider] = [...exceeded].sort((a, b) => a.length - b.length);
    const others = wider.map((keys) => new Set(keys));
    const keys = narrowest!.filter((other) => others.every((set) => set.has(other)));
    if (keys.length) this.forgetLeastPaid(keys);
  }

  /** Forget the least paid of `keys`, the first of them among equals, and return its key. */
  private forgetLeastPaid(keys: string[]) {
    let victim = keys[0]!;
    for (const key of keys) if (this.pending.get(key)!.paid < this.pending.get(victim)!.paid) victim = key;
    this.forget(victim);
    return victim;
  }

  /**
   * Forget a listed or waiting route for a trim or a replacement. Payments for it whose listings are being checked were
   * made before and not counted, so a copy of what the route had earned is held until they are checked. The first
   * payment recorded for the route while it is held, one of them or a later one, takes it back with whatever it adds,
   * so it counts once. What was earned before merchant signatures were required is cleared when they become required,
   * so it is never held.
   */
  private forget(key: string) {
    const checks = this.merchantVerified ? this.checking.get(key) : undefined;
    const standing = checks && this.standing(key);
    if (standing) this.forgotten.set(key, { ...standing, awaiting: new Set(checks) });
    if (this.entries.has(key)) this.remove(key);
    else this.pending.delete(key);
  }

  /** A copy of a listed or waiting route's strength and versions, as a waiting entry, and when the route expires. */
  private standing(key: string): Omit<Forgotten, "awaiting"> | undefined {
    const row = this.pending.get(key);
    if (row) return { row: { ...row, versions: row.versions.map((v) => ({ ...v })) }, expiresAt: row.lastPaid + CATALOG_LIMITS.staleMs };
    const entry = this.entries.get(key);
    const served = this.served.get(key);
    if (!entry || !served) return undefined;
    const lastPaid = Date.parse(entry.lastUpdated);
    const versions = [{ ...served, entry, schemesPaid: this.schemesPaid.get(key) ?? new Map() }, ...(this.alternatives.get(key) ?? [])];
    const listed = { payTo: entry.accepts[0]!.payTo.toLowerCase(), origin: originOf(entry.resource), domain: domainOf(entry.resource), confirmed: this.originVerifier !== undefined, payers: this.payers.get(key)!, paid: this.paid.get(key)!, lastPaid, versions };
    return { row: listed, expiresAt: lastPaid + CATALOG_LIMITS.maxAgeMs };
  }

  /** Load the saved waiting routes. Returns whether any changed as loaded, and how many the limits dropped. */
  private loadPending(stored: unknown, now: number): { adjusted: boolean; trimmed: number } {
    if (!Array.isArray(stored)) return { adjusted: stored !== undefined, trimmed: 0 };
    let adjusted = false;
    const waiting = new Map<string, WaitingEntry>();
    for (const row of stored) {
      const route = typeof row?.key === "string" ? routeOf(row.key) : undefined;
      if (!route || !finiteTime(row.lastPaid) || this.entries.has(row.key)) continue;
      const lastPaid = Math.min(row.lastPaid, now);
      if (lastPaid < now - CATALOG_LIMITS.staleMs) continue;
      const { versions, adjusted: versionsAdjusted } = loadVersions(row.key, row.versions, lastPaid, CATALOG_LIMITS.maxAlternatives + 1, this.merchantVerified);
      if (!versions.length) continue;
      if (lastPaid !== row.lastPaid || versionsAdjusted) adjusted = true;
      // The route comes from its key, so a route saved without the details of its versions keeps its limits.
      const { resource, payTo } = route;
      const payers = loadPayers(row.payers);
      // A self-payment adds no strength, so it is not remembered here either.
      payers.delete(payTo);
      const paid = storedPaidAmount(row.paid);
      if (!payers.size) continue;
      if (!sameStrength(payers, paid, row.payers, row.paid)) adjusted = true;
      // Only a confirmation is saved, as `true`; any other value reads as none and is rewritten.
      if (row.confirmed !== undefined && row.confirmed !== true) adjusted = true;
      waiting.set(row.key, { payTo, origin: originOf(resource), domain: domainOf(resource), confirmed: row.confirmed === true, payers, paid, lastPaid, versions });
    }
    this.replayPending([...waiting].sort(([, a], [, b]) => a.lastPaid - b.lastPaid));
    return { adjusted: adjusted || this.pending.size !== stored.length, trimmed: waiting.size - this.pending.size };
  }

  /** Remember `rows` again in their order, each within the limits the catalog keeps now. */
  private replayPending(rows: [string, WaitingEntry][]) {
    this.pending.clear();
    for (const [key, row] of rows) {
      this.pending.set(key, row);
      this.expiresBy(row.lastPaid + CATALOG_LIMITS.staleMs);
      this.trimPending(key);
    }
  }

  private put(key: string, entry: DiscoveryEntry, payers: Payers, paid: bigint) {
    this.entries.set(key, entry);
    this.reorder(key, entry);
    this.expiresBy(Date.parse(entry.lastUpdated) + CATALOG_LIMITS.maxAgeMs);
    this.haystacks.set(key, haystack(entry));
    this.payers.set(key, payers);
    this.paid.set(key, paid);
  }

  /**
   * Keep the cached order once `key` is stored as `entry`, or removed. A payment dates its entry now, after every
   * other entry, so it goes first; an entry dated the same as the first is placed by a new sort, which orders equals
   * as stored.
   */
  private reorder(key: string, entry?: DiscoveryEntry) {
    const order = this.order;
    if (!order) return;
    const at = order.findIndex((listed) => listed.key === key);
    if (at >= 0) order.splice(at, 1);
    if (!entry) return;
    if (order.length && entry.lastUpdated <= order[0]!.entry.lastUpdated) this.order = undefined;
    else order.unshift({ key, entry, origin: this.entries.route(key).origin });
  }

  /** Something stored can expire after `at` (ms): see `nextExpiry`. */
  private expiresBy(at: number) {
    if (at < this.nextExpiry) this.nextExpiry = at;
  }

  private remove(key: string) {
    this.entries.delete(key);
    this.reorder(key);
    this.haystacks.delete(key);
    this.payers.delete(key);
    this.paid.delete(key);
    this.served.delete(key);
    this.alternatives.delete(key);
    this.schemesPaid.delete(key);
  }

  /** Payer-count strength, used across a catalog without origin control. */
  private strength(key: string): number {
    return strengthOf(this.payers.get(key));
  }

  private measure(key: string, m: Measure): bigint {
    return m === "paid" ? (this.paid.get(key) ?? 0n) : BigInt(this.strength(key));
  }

  private weakest(keys: string[], measure: Measure) {
    let weakest: string | undefined;
    for (const key of keys) if (weakest === undefined || this.weaker(key, weakest, measure)) weakest = key;
    return weakest;
  }

  private oldest(keys: string[]) {
    let oldest: string | undefined;
    for (const key of keys) if (oldest === undefined || this.stale(key, this.entries.get(oldest)!.lastUpdated)) oldest = key;
    return oldest;
  }

  /**
   * Add to `victims` the least recently paid of `keys` until fewer than `limit` of them are left, so a new entry
   * fits. Returns false, adding none, when one of those entries has been paid within `staleMs`.
   */
  private takeStale(keys: string[], limit: number, cutoff: string, victims: Set<string>): boolean {
    const left = keys.filter((key) => !victims.has(key));
    const needed = left.length - limit + 1;
    if (needed <= 0) return true;
    // One slot, the usual case, needs only the least recently paid: the first among equals, as a stable sort puts it.
    const oldest = needed === 1
      ? [this.oldest(left)!]
      : left.sort((a, b) => this.entries.get(a)!.lastUpdated.localeCompare(this.entries.get(b)!.lastUpdated)).slice(0, needed);
    if (!this.stale(oldest.at(-1)!, cutoff)) return false;
    for (const key of oldest) victims.add(key);
    return true;
  }

  private stale(key: string, cutoff: string) {
    return this.entries.get(key)!.lastUpdated < cutoff;
  }

  private keepRecent(keys: string[], keep: number) {
    if (keys.length <= keep) return;
    keys.sort((a, b) => this.entries.get(b)!.lastUpdated.localeCompare(this.entries.get(a)!.lastUpdated));
    for (const key of keys.slice(keep)) this.forget(key);
  }

  /** Whether entry a ranks below entry b in measure `m`: less strength, then less recently paid. */
  private weaker(a: string, b: string, m: Measure): boolean {
    const x = this.measure(a, m);
    const y = this.measure(b, m);
    if (x !== y) return x < y;
    return (this.entries.get(a)?.lastUpdated ?? "") < (this.entries.get(b)?.lastUpdated ?? "");
  }

  /**
   * Drop entries not paid for within maxAgeMs, and waiting routes within staleMs. Runs on load, on every record and on
   * every read, and scans only once something can have expired (`nextExpiry`).
   */
  private expire(now = this.clock()) {
    const { maxAgeMs, staleMs } = CATALOG_LIMITS;
    if (now <= this.nextExpiry && maxAgeMs === this.expiryLimits.maxAgeMs && staleMs === this.expiryLimits.staleMs) return;
    const cutoff = new Date(now - maxAgeMs).toISOString();
    let removed = false;
    let next = Infinity;
    for (const [k, e] of this.entries) {
      if (e.lastUpdated < cutoff) {
        this.remove(k);
        removed = true;
      } else next = Math.min(next, Date.parse(e.lastUpdated) + maxAgeMs);
    }
    for (const [k, p] of this.pending) {
      if (p.lastPaid >= now - staleMs) {
        next = Math.min(next, p.lastPaid + staleMs);
        continue;
      }
      this.pending.delete(k);
      removed = true;
    }
    this.nextExpiry = next;
    this.expiryLimits = { maxAgeMs, staleMs };
    if (removed) this.changed();
  }

  /** Of `keys`, keep the `keep` strongest in measure `m` (then most recently paid) and drop the rest. */
  private keepStrongest(keys: string[], keep: number, m: Measure) {
    if (keys.length <= keep) return;
    const sorted = keys.sort((a, b) => (this.weaker(a, b, m) ? 1 : this.weaker(b, a, m) ? -1 : 0));
    for (const k of sorted.slice(keep)) this.remove(k);
  }

  /** Whether a listed entry is served for these filters. Its origin's confirmation is checked at every read. */
  private matches({ entry: e, origin }: Ordered, p: Omit<ListParams, "limit" | "offset">, payTo: string | undefined): boolean {
    if (p.type && e.type !== p.type) return false;
    if (this.originVerifier && !this.originVerifier.confirms(origin, e.accepts[0]!.payTo)) return false;
    return e.accepts.some(
      (a) =>
        (!payTo || a.payTo.toLowerCase() === payTo) &&
        (!p.scheme || a.scheme === p.scheme) &&
        (!p.network || a.network === p.network),
    );
  }

  /**
   * Most recently paid first; among equals, in the order entries were stored (a stable sort). Dates are all in one ISO
   * form (`normalize`), so comparing them as strings orders them by time.
   */
  private sorted(): Ordered[] {
    this.order ??= Array.from(this.entries, ([key, entry]) => ({ key, entry, origin: this.entries.route(key).origin }))
      .sort((a, b) => (a.entry.lastUpdated < b.entry.lastUpdated ? 1 : a.entry.lastUpdated > b.entry.lastUpdated ? -1 : 0));
    return this.order;
  }

  list(p: ListParams) {
    this.expire();
    const limit = pageBound(p.limit, 20, 1, MAX_LIMIT);
    const offset = pageBound(p.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const payTo = p.payTo?.toLowerCase();
    const items: DiscoveryEntry[] = [];
    let total = 0;
    for (const listed of this.sorted()) {
      if (!this.matches(listed, p, payTo)) continue;
      if (total >= offset && items.length < limit) items.push(listed.entry);
      total++;
    }
    return { x402Version: 2, items, pagination: { limit, offset, total } };
  }

  /** Throws QueryTooLongError when the query breaks CATALOG_LIMITS. */
  search(p: ListParams & { query: string }) {
    const limit = pageBound(p.limit, 20, 1, MAX_LIMIT);
    const q = p.query.trim().toLowerCase();
    const words = q === "" ? [] : q.split(/\s+/);
    if (q.length > CATALOG_LIMITS.maxQueryChars || words.length > CATALOG_LIMITS.maxQueryWords) {
      throw new QueryTooLongError(`a query is at most ${CATALOG_LIMITS.maxQueryChars} characters and ${CATALOG_LIMITS.maxQueryWords} words`);
    }
    this.expire();
    const payTo = p.payTo?.toLowerCase();
    // In serving order, so the search stops at the first match past the limit.
    const found: DiscoveryEntry[] = [];
    for (const listed of this.sorted()) {
      if (!this.matches(listed, p, payTo)) continue;
      const hay = this.haystacks.get(listed.key) ?? "";
      if (!words.every((w) => hay.includes(w))) continue;
      if (found.length === limit) return { x402Version: 2, resources: found, partialResults: true, pagination: null };
      found.push(listed.entry);
    }
    return { x402Version: 2, resources: found, partialResults: false, pagination: null };
  }

  /**
   * What the catalog holds and, with origin control, how its checks keep up (`OriginVerifier.stats`): logged from time
   * to time, so a facilitator falling behind is seen before listings drop out.
   */
  stats() {
    const origins = new Set<string>();
    for (const route of this.entries.routes()) origins.add(route.origin);
    for (const route of this.pending.routes()) origins.add(route.origin);
    const checks = this.originVerifier && { ...this.originVerifier.stats(), overdueOrigins: this.overdueOrigins };
    return { entries: this.entries.size, waiting: this.pending.size, origins: origins.size, ...checks };
  }

  /** Write pending changes now, synchronously. Call it just before the process exits. */
  flush() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    if (!this.path || this.written === this.generation) return;
    const generation = this.generation;
    const tmp = `${this.path}.sync.tmp`;
    writeCatalogSnapshot(tmp, this.snapshot());
    renameSync(tmp, this.path);
    syncDir(this.path);
    this.written = generation;
  }

  private changed() {
    this.generation++;
    this.scheduleSave();
  }

  private scheduleSave() {
    if (!this.path || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.writeInBackground();
    }, this.saveDelayMs);
    this.saveTimer.unref();
  }

  /** Writes off the event loop; an older write never replaces a newer one. */
  private async writeInBackground() {
    if (!this.path) return;
    if (this.writing) return this.scheduleSave();
    this.writing = true;
    // The snapshot and its generation are taken together, before any await.
    const generation = this.generation;
    const tmp = `${this.path}.${generation}.tmp`;
    try {
      await writeCatalogSnapshotInWorker(tmp, this.snapshot(), {
        // Logged when it fires, because the save fails only once the worker stops, which on a hung volume waits for the disk.
        onTimeout: (e) => this.log({ event: "catalog_save_timeout", error: logMessage(e) }),
      });
      // The check and the rename run in one synchronous step, so a flush() (at shutdown) can never land
      // between them, and an older snapshot can never replace a newer one.
      if (generation > this.written) {
        renameSync(tmp, this.path);
        this.written = generation;
        await syncDirAsync(this.path);
      } else await rm(tmp, { force: true });
      this.saveDelayMs = SAVE_DELAY_MS;
    } catch (e) {
      // The catalog is rebuilt by later paid requests; a failed write must not take the facilitator down.
      // Retries back off, so a read-only or full disk costs a log line every few minutes, not every 2 s.
      this.saveDelayMs = Math.min(this.saveDelayMs * 2, MAX_SAVE_DELAY_MS);
      this.log({ event: "catalog_save_failed", retryInMs: this.saveDelayMs, error: logMessage(e) });
      await rm(tmp, { force: true }).catch(() => {});
    } finally {
      this.writing = false;
      if (this.generation > this.written) this.scheduleSave();
    }
  }

  /** Taken in one synchronous step. Payer maps are shared, not copied: the catalog replaces them (`addPayer`). */
  private snapshot(): CatalogSnapshot {
    const entries: CatalogSnapshot["entries"] = [];
    for (const [k, e] of this.entries) {
      const v = this.served.get(k);
      const alternatives = this.alternatives.get(k)?.map(snapshotVersion);
      entries.push({
        key: k,
        domain: alternatives?.length ? this.entries.route(k).domain : undefined,
        entry: {
          ...e, payers: this.payers.get(k) ?? new Map(), paid: String(this.paid.get(k) ?? 0n),
          score: v?.score ?? 0, scoreAt: v?.at ?? 0, schemesPaid: Object.fromEntries(this.schemesPaid.get(k) ?? []),
        },
        alternatives,
      });
    }
    const pending = Array.from(this.pending, ([key, row]) => ({
      domain: row.domain,
      row: {
        key, payers: row.payers, paid: String(row.paid), lastPaid: row.lastPaid, confirmed: row.confirmed || undefined,
        versions: row.versions.map(snapshotVersion),
      },
    })).reverse();
    return { entries, pending, merchantVerified: this.merchantVerified };
  }
}

function prepareListing(
  payload: ListingDeclaration, requirements: PaymentRequirements, now: Date, dynamicPricing = false,
): PreparedListing | RecordStatus {
  const ext = payload.extensions?.bazaar as { info?: { input?: { type?: unknown } } } | undefined;
  if (!ext || typeof ext !== "object") return rejected("no bazaar discovery info");
  let extJson: string;
  try {
    extJson = JSON.stringify(ext);
  } catch {
    return rejected("bazaar discovery info is not plain JSON");
  }
  if (extJson.length > CATALOG_LIMITS.maxExtensionChars) return rejected(`bazaar discovery info is over ${CATALOG_LIMITS.maxExtensionChars} characters`);
  // Only the fixed shape of the info is checked. The extension's own JSON schema comes from the payer, and
  // compiling it would run the payer's regular expressions on this process (catastrophic backtracking).
  let spec;
  try {
    spec = validateDiscoveryExtensionSpec(ext as never);
  } catch (e) {
    // The validator formats values into its messages and can throw on odd JSON (an object with toString: null).
    return rejected("invalid bazaar discovery info", e instanceof Error ? e.message : String(e));
  }
  if (!spec.valid) return rejected("invalid bazaar discovery info", spec.errors?.join(", "));
  if (ext.info?.input?.type !== "http") return rejected("only http resources are cataloged");

  let found;
  try {
    found = extractDiscoveryInfo({ ...payload, accepted: requirements, payload: {} }, requirements, false);
  } catch (e) {
    return rejected("invalid bazaar discovery info", e instanceof Error ? e.message : String(e));
  }
  if (!found) return rejected("no valid bazaar discovery info");
  // The schema is served to catalog consumers, and the Bazaar SDK compiles it by default: regular expressions
  // in it would run on their side.
  const schemaCheck = checkSchema((ext as { schema?: unknown }).schema);
  if (schemaCheck === "regex") return rejected("the discovery schema may not use regular expressions");
  if (schemaCheck === "too deep") return rejected("the discovery schema is nested too deeply");
  if (schemaCheck === "ref") return rejected("the discovery schema may not use references");
  const d = found as unknown as {
    resourceUrl: string;
    method?: string;
    description?: unknown;
    mimeType?: unknown;
    serviceName?: string;
    tags?: string[];
    iconUrl?: string;
    discoveryInfo?: unknown;
  };
  // resourceUrl is already canonical: the origin plus the route template, when one was declared.
  const url = d.resourceUrl;
  if (!isSafePublicHttpsUrl(url) || url.length > CATALOG_LIMITS.maxUrlChars) return rejected("the resource must be a public https URL of reasonable length");

  const payTo = requirements.payTo.toLowerCase();
  const method = d.method ?? "GET";
  const key = `${method} ${url} ${requirements.network} ${payTo}`;
  let entry: DiscoveryEntry | undefined;
  try {
    entry = normalize({
      resource: url,
      type: "http",
      x402Version: payload.x402Version,
      accepts: [requirements],
      lastUpdated: now.toISOString(),
      description: d.description as string | undefined,
      mimeType: d.mimeType as string | undefined,
      serviceName: d.serviceName,
      tags: d.tags,
      iconUrl: d.iconUrl,
      extensions: {
        bazaar: JSON.parse(extJson) as unknown,
        ...(dynamicPricing ? { [MERCHANT_LISTING_EXTENSION]: { info: { ...DYNAMIC_PRICING } } } : {}),
      },
    });
  } catch (e) {
    return rejected("invalid bazaar discovery info", e instanceof Error ? e.message : String(e));
  }
  if (!entry) return rejected(`the listing is over ${CATALOG_LIMITS.maxEntryChars} characters`);

  return { key, entry, method };
}

function snapshotVersion({ fingerprint, score, at, entry, schemesPaid }: UnservedVersion) {
  return { score, at, fingerprint, entry, schemesPaid: entry ? Object.fromEntries(schemesPaid) : undefined };
}

function loadVersions(key: string, stored: unknown, now: number, limit: number, merchantVerified: boolean, served?: string) {
  const versions: UnservedVersion[] = [];
  if (!Array.isArray(stored)) return { versions, adjusted: stored !== undefined };
  let adjusted = false;
  for (const raw of stored) {
    if (versions.length >= limit) break;
    if (!finiteTime(raw?.score) || !finiteTime(raw.at)) continue;
    if (raw.entry === undefined) {
      // Saved without its details, over the disk budget: its score competes until a payment brings them again.
      const fp = raw.fingerprint;
      if (typeof fp !== "string" || !FINGERPRINT.test(fp) || fp === served || versions.some((v) => v.fingerprint === fp)) continue;
      const at = Math.min(raw.at, now);
      if (at !== raw.at) adjusted = true;
      versions.push({ fingerprint: fp, score: raw.score, at, schemesPaid: new Map() });
      continue;
    }
    try {
      const entry = normalize(raw.entry);
      const accept = entry?.accepts[0];
      const bazaar = entry?.extensions?.bazaar as { info?: { input?: { method?: string } } } | undefined;
      const method = bazaar?.info?.input?.method ?? "GET";
      if (!entry || !accept || !/^0x[0-9a-f]{40}$/i.test(accept.payTo) ||
          key !== `${method} ${entry.resource} ${accept.network} ${accept.payTo.toLowerCase()}`) continue;
      const fp = fingerprint(entry, merchantVerified);
      if (fp === served || versions.some((v) => v.fingerprint === fp)) continue;
      if (Date.parse(entry.lastUpdated) > now) entry.lastUpdated = new Date(now).toISOString();
      const at = Math.min(raw.at, now);
      // Older waiting rows saved only their most recent payment option and its date in the entry.
      const legacyWaiting = served === undefined && raw.schemesPaid === undefined && entry.accepts.length === 1;
      const schemesPaid = loadSchemeTimes(entry, raw.schemesPaid, legacyWaiting);
      if (at !== raw.at || JSON.stringify(entry) !== JSON.stringify(raw.entry) ||
          !sameSchemeTimes(schemesPaid, raw.schemesPaid)) adjusted = true;
      versions.push({ entry, fingerprint: fp, score: raw.score, at, schemesPaid });
    } catch {
      // A malformed version must not prevent valid listings from loading.
    }
  }
  return { versions, adjusted: adjusted || versions.length !== stored.length };
}

/**
 * Whether the saved scheme times are the ones loading kept, so a time it clamped, or a scheme it added or
 * dropped, is written back at once. Compared by value: the restored order follows the entry's accepts, which
 * is not the order the times were saved in.
 */
function sameSchemeTimes(times: SchemesPaid, stored: unknown): boolean {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return false;
  const saved = stored as Record<string, unknown>;
  return Object.keys(saved).length === times.size && [...times].every(([scheme, at]) => saved[scheme] === at);
}

function loadSchemeTimes(entry: DiscoveryEntry, stored: unknown, assumePaid = true): SchemesPaid {
  const times = stored && typeof stored === "object" ? stored as Record<string, unknown> : {};
  const last = Date.parse(entry.lastUpdated);
  const result: SchemesPaid = new Map();
  for (const { scheme } of entry.accepts) {
    const at = Object.hasOwn(times, scheme) ? times[scheme] : undefined;
    if (finiteTime(at)) result.set(scheme, Math.min(at, last));
    else if (assumePaid) result.set(scheme, last);
  }
  return result;
}

function strengthOf(payers: Payers | undefined): number {
  let n = 0;
  for (const c of payers?.values() ?? []) n += c;
  return n;
}

/**
 * `payers` plus one payment by `who`, within the limits; a new map, so a refused record changes nothing stored, and
 * a background save can share stored maps.
 */
function addPayer(payers: Payers, who: string | undefined): Payers {
  const out = new Map(payers);
  if (!who) return out;
  const n = out.get(who);
  if (n !== undefined) out.set(who, Math.min(n + 1, CATALOG_LIMITS.maxPaymentsPerPayer));
  else if (out.size < CATALOG_LIMITS.maxPayersTracked) out.set(who, 1);
  return out;
}

/** Stored payers: `{ address: count }`, or the earlier list of addresses (one payment each). Anything else is dropped. */
/**
 * Whether the saved strength is the one loading kept, so a payer the limits drop or cap, a payer that adds no
 * strength, and a total the rules reject are written back at once. Compared by value: the payers keep the order
 * they were saved in.
 */
function sameStrength(payers: Payers, paid: bigint, storedPayers: unknown, storedPaid: unknown): boolean {
  if (!storedPayers || typeof storedPayers !== "object" || Array.isArray(storedPayers)) return false;
  const saved = storedPayers as Record<string, unknown>;
  return storedPaid === String(paid) && Object.keys(saved).length === payers.size &&
    [...payers].every(([payer, payments]) => saved[payer] === payments);
}

function loadPayers(stored: unknown): Payers {
  const out: Payers = new Map();
  const pairs: [unknown, unknown][] = Array.isArray(stored)
    ? stored.map((a) => [a, 1])
    : stored && typeof stored === "object"
      ? Object.entries(stored)
      : [];
  for (const [a, n] of pairs) {
    if (out.size >= CATALOG_LIMITS.maxPayersTracked) break;
    if (typeof a !== "string" || !/^0x[0-9a-f]{40}$/.test(a) || !Number.isInteger(n) || (n as number) < 1) continue;
    out.set(a, Math.min(n as number, CATALOG_LIMITS.maxPaymentsPerPayer));
  }
  return out;
}

/** Keywords whose value is one subschema, a list of them, or a map of them (JSON Schema draft 4 to 2020-12). */
const ONE_SCHEMA = ["additionalItems", "additionalProperties", "propertyNames", "contains", "not", "if", "then", "else", "unevaluatedItems", "unevaluatedProperties", "contentSchema", "items"];
const SCHEMA_LIST = ["allOf", "anyOf", "oneOf", "prefixItems", "items"];
const SCHEMA_MAP = ["properties", "definitions", "$defs", "dependentSchemas", "dependencies"];
const MAX_SCHEMA_DEPTH = 32;
const REFERENCE_KEYWORDS = ["$ref", "$dynamicRef", "$recursiveRef", "$id", "$anchor", "$dynamicAnchor", "$recursiveAnchor"];


/**
 * Whether a JSON schema uses a regular expression (`pattern` or `patternProperties`) in a schema position. Only
 * schema positions are walked, so a property named "pattern", or a `default` or example value holding one, is fine.
 * References are refused altogether: a `$ref` can point anywhere in the document, including into a `default`
 * value, and a chain of `$defs` that each reference the previous one twice is exponential for a validator. The
 * Bazaar SDK's own declarations use none.
 */
function checkSchema(schema: unknown, depth = 0): "ok" | "regex" | "too deep" | "ref" {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return "ok";
  if (depth > MAX_SCHEMA_DEPTH) return "too deep";
  const s = schema as Record<string, unknown>;
  if (typeof s.pattern === "string" || s.patternProperties !== undefined) return "regex";
  for (const k of REFERENCE_KEYWORDS) if (s[k] !== undefined) return "ref";
  const subschemas: unknown[] = [];
  for (const k of ONE_SCHEMA) if (s[k] && typeof s[k] === "object" && !Array.isArray(s[k])) subschemas.push(s[k]);
  for (const k of SCHEMA_LIST) if (Array.isArray(s[k])) subschemas.push(...(s[k] as unknown[]));
  for (const k of SCHEMA_MAP) if (s[k] && typeof s[k] === "object" && !Array.isArray(s[k])) subschemas.push(...Object.values(s[k] as object));
  for (const sub of subschemas) {
    const r = checkSchema(sub, depth + 1);
    if (r !== "ok") return r;
  }
  return "ok";
}

/**
 * Characters that can change what a reader sees without showing: control characters, bidirectional overrides,
 * zero-width characters and the Unicode line and paragraph separators.
 */
const UNSAFE_TEXT = /[\p{Cc}\u061C\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u;
const MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*(?: *; *[a-z0-9!#$&^_.+-]+=[a-z0-9!#$&^_.+-]+)*$/i;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * Keep the payment requirements needed by a listing. Preserve the checked UserOperation EntryPoint
 * and the optional upfront flow alongside the standard fields.
 */
function pickRequirements(r: PaymentRequirements): PaymentRequirements {
  const { scheme, network, asset, amount, payTo, maxTimeoutSeconds, extra } = r;
  const kept: Record<string, unknown> = {};
  const entryPoint = extra?.entryPoint;
  if (scheme === SCHEME && typeof entryPoint === "string" && /^0x[0-9a-fA-F]{40}$/.test(entryPoint)) {
    kept.entryPoint = entryPoint;
  }
  if (extra?.paymentFlow === "upfront") kept.paymentFlow = "upfront";
  const listed = { scheme, network, asset, amount, payTo, maxTimeoutSeconds };
  return (Object.keys(kept).length ? { ...listed, extra: kept } : listed) as PaymentRequirements;
}

/**
 * The accepts of one listing: the first item, then one per other scheme for the same version, up to maxAccepts.
 * The scheme, extra and timeout may differ across items, and dynamic listings may also have different amounts.
 */
function sameListing(items: PaymentRequirements[], dynamic: boolean): PaymentRequirements[] {
  const listing = (a: PaymentRequirements) => canonical(withoutPayMethod(a, dynamic));
  const out: PaymentRequirements[] = [];
  for (const a of items) {
    if (out.length >= CATALOG_LIMITS.maxAccepts) break;
    if (typeof a.scheme !== "string" || out.some((o) => o.scheme === a.scheme)) continue;
    if (out.length && listing(a) !== listing(out[0]!)) continue;
    out.push(a);
  }
  return out;
}

/**
 * The catalog's rules for one entry, for new and loaded entries alike: an absolute http(s) resource, bounded
 * text, sanitized service metadata, the Bazaar extension and dynamic pricing marker, the listed requirements'
 * known fields, and a whole-entry size budget. Returns undefined for an entry that cannot be kept.
 */
function normalize(e: DiscoveryEntry): DiscoveryEntry | undefined {
  const text = (v: unknown, max: number) => (typeof v === "string" && v.length <= max && !UNSAFE_TEXT.test(v) ? v : undefined);
  const a = e.accepts?.[0];
  if (!a || typeof e.resource !== "string" || typeof e.lastUpdated !== "string") return undefined;
  if (!ISO_DATE.test(e.lastUpdated) || Number.isNaN(Date.parse(e.lastUpdated))) return undefined;
  if (!isSafePublicHttpsUrl(e.resource) || e.resource.length > CATALOG_LIMITS.maxUrlChars) return undefined;
  const bazaar = (e.extensions as { bazaar?: unknown } | undefined)?.bazaar;
  if (bazaar !== undefined) {
    // The same fixed-shape, http-only rules as a new record, so stored declarations from an earlier version
    // (an MCP tool, say) are not kept under type "http".
    if (!bazaar || typeof bazaar !== "object" || JSON.stringify(bazaar).length > CATALOG_LIMITS.maxExtensionChars) return undefined;
    if (!validateDiscoveryExtensionSpec(bazaar as never).valid) return undefined;
    if ((bazaar as { info?: { input?: { type?: unknown } } }).info?.input?.type !== "http") return undefined;
    if (checkSchema((bazaar as { schema?: unknown }).schema) !== "ok") return undefined;
  }
  // A dynamic route's pathParams are one request's values, not the route's: they are not kept.
  const input = (bazaar as { info?: { input?: Record<string, unknown> } } | undefined)?.info?.input;
  const declared = input && "pathParams" in input ? (() => {
    const { pathParams: _request, ...rest } = input;
    const b = bazaar as { info: Record<string, unknown> };
    return { ...b, info: { ...b.info, input: rest } };
  })() : bazaar;
  const mimeType = text(e.mimeType, CATALOG_LIMITS.maxMimeTypeChars);
  // Only the dynamic-pricing marker is kept from the listing extension, in its one form.
  const dynamic = isDynamicallyPriced(e);
  const extensions = {
    ...(declared === undefined ? {} : { bazaar: declared }),
    ...(dynamic ? { [MERCHANT_LISTING_EXTENSION]: { info: { ...DYNAMIC_PRICING } } } : {}),
  };
  const out: DiscoveryEntry = {
    resource: e.resource,
    type: "http",
    x402Version: e.x402Version,
    accepts: sameListing(e.accepts.filter((x) => x && typeof x === "object").map(pickRequirements), dynamic),
    lastUpdated: e.lastUpdated,
    // Line breaks and tabs in a description become spaces; other invisible characters drop the field.
    description: text(typeof e.description === "string" ? e.description.replace(/[\t\n\r\u2028\u2029]+/g, " ") : e.description, CATALOG_LIMITS.maxDescriptionChars),
    mimeType: mimeType && MIME_TYPE.test(mimeType) ? mimeType : undefined,
    serviceName: isValidServiceName(e.serviceName) ? e.serviceName : undefined,
    tags: sanitizeTags(e.tags),
    iconUrl: isValidIconUrl(e.iconUrl) ? e.iconUrl : undefined,
    extensions: Object.keys(extensions).length ? extensions : undefined,
  };
  for (const k of Object.keys(out) as (keyof DiscoveryEntry)[]) if (out[k] === undefined) delete out[k];
  if (!out.accepts.length) return undefined;
  return JSON.stringify(out).length <= CATALOG_LIMITS.maxEntryChars ? out : undefined;
}

function haystack(e: DiscoveryEntry): string {
  return [e.resource, e.description, e.serviceName, ...(e.tags ?? [])].filter((v) => typeof v === "string").join(" ").toLowerCase();
}

/** Makes a rename in the file's directory durable. Not every platform can open a directory, so it is best effort. */
function syncDir(path: string) {
  try {
    const dir = openSync(dirname(path), "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  } catch {
    /* best effort */
  }
}

async function syncDirAsync(path: string) {
  try {
    const dir = await open(dirname(path), "r");
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  } catch {
    /* best effort */
  }
}

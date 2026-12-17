import { mock, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { declareDiscoveryExtension } from "@x402/extensions/bazaar";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { privateKeyToAccount } from "viem/accounts";
import { Catalog, CATALOG_LIMITS, createMerchantListingExtension, type DiscoveryEntry, type ListParams } from "../src/facilitator/catalog.js";
import { QuotaConfigError, QuotaPolicy } from "../src/facilitator/catalog-quota.js";
import { DISCOVERY_LIMITS, DISCOVERY_QUOTA_OVERRIDES, type QuotaOverride } from "../src/facilitator/discovery-config.js";
import { OriginVerifier, originOf } from "../src/facilitator/origin-verifier.js";
import { CATALOG_STATS_INTERVAL_MS, createFacilitatorApp } from "../src/facilitator/app.js";
import { EOA_SCHEME, MAINNET, NETWORK, SCHEME } from "../src/constants.js";
import {
  COMMON_WORD, RARE_WORD, payerAddress, random, recipientAddress, routeKey, syntheticCatalog, writeCatalogFile,
  type SyntheticListing, type SyntheticWaiting,
} from "../scripts/synthetic-catalog.js";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
// Catalogs start from the real time, as listing proofs are dated at their catalog's time (see `signed`).
const NOW = Date.now();
const listingAccount = privateKeyToAccount(`0x${"17".repeat(32)}`);
/** The recipient whose listings the tests can sign. */
const LA = listingAccount.address;
const OPENDATA = DISCOVERY_QUOTA_OVERRIDES.find((rule) => rule.domain === "opendata.best")!;
const client = { request: async () => "0x" } as never;

/** A set that lists every recipient, for origins that confirm whatever is asked. */
class Everyone extends Set<string> {
  constructor() {
    super([LA.toLowerCase()]);
  }
  override has() {
    return true;
  }
}

type Signer = typeof listingAccount;

function quote(scheme = EOA_SCHEME, payTo: string = LA): PaymentRequirements {
  return { scheme, network: NETWORK, asset: MAINNET.usdc, amount: "1000", payTo, maxTimeoutSeconds: 120, extra: {} };
}

/** `r` paid for `url`, its listing signed by `merchant` (LA) at `at` (ms), the time of the catalog that will check it. */
async function signed(url: string, r: PaymentRequirements, at: number, merchant: Signer = listingAccount): Promise<PaymentPayload> {
  const ext = declareDiscoveryExtension({ output: { example: { ok: true } } });
  (ext.bazaar as unknown as { info: { input: Record<string, unknown> } }).info.input.method = "GET";
  const p = { x402Version: 2, resource: { url, description: "Weather" }, accepted: r, payload: {}, extensions: { bazaar: ext.bazaar } } as PaymentPayload;
  const extension = createMerchantListingExtension(merchant.address, (data) => merchant.signTypedData(data), new URL(url).origin);
  // The signer dates its proof with the real time, and the catalog refuses one dated past its own clock, which stays
  // where a test put it however long the suite has run.
  mock.timers.enable({ apis: ["Date"], now: at });
  let proof;
  try {
    proof = await extension.enrichPaymentRequiredResponse!({}, {
      requirements: [r], resourceInfo: p.resource!, error: "Payment required",
      paymentRequiredResponse: { x402Version: 2, resource: p.resource!, accepts: [r], extensions: p.extensions },
    });
  } finally {
    mock.timers.reset();
  }
  return { ...p, extensions: { ...p.extensions, [extension.key]: proof } };
}

/** A paid listing of `merchant`'s (LA) at `url`, signed by it and paid by `payer`, someone else, so it counts as strength. */
async function admit(catalog: Catalog, url: string, scheme = EOA_SCHEME, merchant: Signer = listingAccount, payer = payerAddress(9_000_000)) {
  const r = quote(scheme, merchant.address);
  const at = (catalog as unknown as { clock: () => number }).clock();
  return catalog.recordVerified(await signed(url, r, at, merchant), r, payer, client);
}

const listing = (url: string, payTo: string, at = NOW - HOUR, extra: Partial<SyntheticListing> = {}): SyntheticListing =>
  ({ url, payTo, at, ...extra });

/**
 * A catalog loaded from `listings` and `waiting`, with origin control whose origins confirm every recipient, each
 * origin checked once. The catalog's clock is `now`; the verifier's, `vnow`.
 */
async function controlled(t: TestContext, listings: SyntheticListing[], waiting: SyntheticWaiting[] = [], overrides?: readonly QuotaOverride[]) {
  const dir = mkdtempSync(join(tmpdir(), "x402-scale-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "catalog.json");
  writeCatalogFile(path, listings, waiting);
  const state = { now: NOW, vnow: 0 };
  const denied = new Set<string>();
  const open = () => {
    const catalog = new Catalog(path, () => state.now, null, { quotaOverrides: overrides });
    const verifier = new OriginVerifier(() => state.vnow, async (origin) => (denied.has(origin) ? new Set<string>() : new Everyone()));
    catalog.requireOriginControl(verifier);
    return { catalog, verifier };
  };
  const { catalog, verifier } = open();
  const origins = new Set([...listings, ...waiting].map((l) => originOf(l.url)));
  for (const origin of origins) await verifier.check(origin, true);
  return { catalog, verifier, path, state, denied, open, origins };
}

/** Every page of a listing. */
function listAll(c: Catalog, p: Omit<ListParams, "limit" | "offset"> = {}) {
  const items: DiscoveryEntry[] = [];
  for (let offset = 0; ; offset += 100) {
    const page = c.list({ ...p, limit: 100, offset });
    items.push(...page.items);
    if (offset + 100 >= page.pagination.total) return items;
  }
}

const waitingRows = (c: Catalog) => (c as unknown as { pending: Map<string, unknown> }).pending;

// --- Configuration -------------------------------------------------------------------------------------------------

test("the project's quota overrides are valid and give OpenData 500 listings", () => {
  const policy = new QuotaPolicy(DISCOVERY_QUOTA_OVERRIDES, CATALOG_LIMITS);
  assert.deepEqual(policy.forDomain("opendata.best"), { domain: "opendata.best", payTo: OPENDATA.payTo.toLowerCase(), limit: 500 });
  assert.equal(policy.forPayTo(OPENDATA.payTo.toLowerCase())?.limit, 500);
  assert.deepEqual(
    { maxEntries: CATALOG_LIMITS.maxEntries, maxEntriesPerPayTo: CATALOG_LIMITS.maxEntriesPerPayTo, maxEntriesPerDomain: CATALOG_LIMITS.maxEntriesPerDomain, maxPendingKeys: CATALOG_LIMITS.maxPendingKeys },
    DISCOVERY_LIMITS,
    "the catalog's limits come from discovery-config.ts",
  );
});

test("malformed or conflicting quota overrides are refused", () => {
  const good = { domain: "pair.example", payTo: LA, limit: 500 };
  const refused: [string, unknown][] = [
    ["not an array", { ...good }],
    ["not an object", [null]],
    ["an unknown field", [{ ...good, limt: 400 }]],
    ["a subdomain", [{ ...good, domain: "api.pair.example" }]],
    ["an uppercase domain", [{ ...good, domain: "Pair.example" }]],
    ["a trailing dot", [{ ...good, domain: "pair.example." }]],
    ["a public suffix", [{ ...good, domain: "co.uk" }]],
    ["an IP address", [{ ...good, domain: "8.8.8.8" }]],
    ["a URL", [{ ...good, domain: "https://pair.example" }]],
    ["a bad checksum", [{ ...good, payTo: LA.slice(0, -1) + (LA.endsWith("a") ? "A" : "a") }]],
    ["not an address", [{ ...good, payTo: "0x1234" }]],
    ["the usual limit", [{ ...good, limit: DISCOVERY_LIMITS.maxEntriesPerDomain }]],
    ["a fraction", [{ ...good, limit: 250.5 }]],
    ["more than the waiting pool", [{ ...good, limit: DISCOVERY_LIMITS.maxPendingKeys + 1 }]],
    ["a repeated domain", [good, { ...good, payTo: recipientAddress(1) }]],
    ["a repeated recipient in another casing", [good, { ...good, domain: "other.example", payTo: LA.toLowerCase() }]],
  ];
  for (const [why, rules] of refused) assert.throws(() => new QuotaPolicy(rules, CATALOG_LIMITS), QuotaConfigError, why);
  assert.equal(new QuotaPolicy([{ ...good, payTo: LA.toLowerCase() }], CATALOG_LIMITS).forPayTo(LA.toLowerCase())?.limit, 500);
});

test("a catalog with a bad override throws before it reads its file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-scale-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "catalog.json");
  writeFileSync(path, "not json");
  assert.throws(() => new Catalog(path, Date.now, null, { quotaOverrides: [{ domain: "api.pair.example", payTo: LA, limit: 500 }] }), QuotaConfigError);
  assert.ok(existsSync(path), "the file was not read, so it was not moved aside");
  assert.deepEqual(readdirSync(dir), ["catalog.json"]);
});

// --- Boundaries, with incumbents paid an hour ago -------------------------------------------------------------------

test("a recipient holds 200 listings: the 200th gets in and the 201st does not", async (t) => {
  const { catalog } = await controlled(t, Array.from({ length: 199 }, (_, i) => listing(`https://api.site${i}.example/r`, LA)));
  assert.equal((await admit(catalog, "https://api.new0.example/r")).status, "success");
  assert.equal((await admit(catalog, "https://api.new1.example/r")).rejectedReason, "no room for this payTo");
  assert.equal(listAll(catalog, { payTo: LA }).length, 200);
});

test("a domain holds 200 listings across its hosts and recipients: the 201st is refused", async (t) => {
  const { catalog } = await controlled(t, Array.from({ length: 199 }, (_, i) => listing(`https://h${i % 7}.shop.example/r${i}`, recipientAddress(i))));
  assert.equal((await admit(catalog, "https://shop.example/new0")).status, "success");
  assert.equal((await admit(catalog, "https://deep.h1.shop.example/new1")).rejectedReason, "no room for this domain");
});

test("an override's pair holds 500 listings on its subdomains, in both schemes: the 501st is refused", async (t) => {
  const overrides = [{ domain: "pair.example", payTo: LA.toLowerCase(), limit: 500 }];
  const hosts = ["pair.example", "api.pair.example", "a.b.pair.example"];
  const incumbents = Array.from({ length: 499 }, (_, i) =>
    listing(`https://${hosts[i % 3]}/r${i}`, i % 2 ? LA : LA.toLowerCase(), NOW - HOUR, { scheme: i % 2 ? SCHEME : EOA_SCHEME }));
  const { catalog } = await controlled(t, incumbents, [], overrides);
  assert.equal(listAll(catalog, { payTo: LA }).length, 499, "nothing was trimmed on load");
  assert.equal((await admit(catalog, "https://api.pair.example/new0", SCHEME)).status, "success");
  assert.equal((await admit(catalog, "https://pair.example/new1")).status, "rejected");
  assert.equal(listAll(catalog, { payTo: LA }).length, 500);
  assert.equal(listAll(catalog, { payTo: LA, scheme: SCHEME }).length, 250, "the scheme filter finds the userop listings");
});

test("under an override's domain the other recipients keep 200 slots, below its total", async (t) => {
  const rulePayTo = recipientAddress(7);
  const overrides = [{ domain: "pair.example", payTo: rulePayTo, limit: 500 }];
  const pair = Array.from({ length: 250 }, (_, i) => listing(`https://pair.example/p${i}`, rulePayTo));
  const others = Array.from({ length: 199 }, (_, i) => listing(`https://o${i % 5}.pair.example/o${i}`, recipientAddress(100 + i)));
  const { catalog } = await controlled(t, [...pair, ...others], [], overrides);
  assert.equal((await admit(catalog, "https://pair.example/new0")).status, "success", "the 200th listing outside the pair");
  assert.equal((await admit(catalog, "https://pair.example/new1")).rejectedReason, "no room for this domain", "450 of 500, but 200 outside the pair");
});

test("an override's recipient keeps 200 slots on other domains, and all its listings share the 500", async (t) => {
  const overrides = [{ domain: "pair.example", payTo: LA, limit: 500 }];
  const pair = Array.from({ length: 100 }, (_, i) => listing(`https://pair.example/p${i}`, LA));
  const elsewhere = Array.from({ length: 199 }, (_, i) => listing(`https://api.site${i}.example/r`, LA));
  const { catalog } = await controlled(t, [...pair, ...elsewhere], [], overrides);
  assert.equal((await admit(catalog, "https://api.new0.example/r")).status, "success");
  assert.equal((await admit(catalog, "https://api.new1.example/r")).rejectedReason, "no room for this payTo", "300 of 500, but 200 outside the pair");
  assert.equal((await admit(catalog, "https://pair.example/new2")).status, "success", "the pair still has room");
});

test("an override's pair is refused once the listings outside it fill its total", async (t) => {
  const overrides = [{ domain: "pair.example", payTo: LA, limit: 500 }];
  const pair = Array.from({ length: 300 }, (_, i) => listing(`https://pair.example/p${i}`, LA));
  const elsewhere = Array.from({ length: 200 }, (_, i) => listing(`https://api.site${i}.example/r`, LA));
  const { catalog } = await controlled(t, [...pair, ...elsewhere], [], overrides);
  assert.equal((await admit(catalog, "https://pair.example/new")).rejectedReason, "no room for this payTo");
});

test("several partners' overrides apply together, each to its own pair", async (t) => {
  // Adding a partner is one more entry in DISCOVERY_QUOTA_OVERRIDES: it must pass the same check beside OpenData's.
  const partnerB = { domain: "b.example", payTo: recipientAddress(8), limit: 400 };
  assert.doesNotThrow(() => new QuotaPolicy([...DISCOVERY_QUOTA_OVERRIDES, partnerB], CATALOG_LIMITS));
  const overrides = [{ domain: "a.example", payTo: LA, limit: 300 }, partnerB];
  const a = Array.from({ length: 299 }, (_, i) => listing(`https://a.example/p${i}`, LA));
  const b = Array.from({ length: 400 }, (_, i) => listing(`https://api.b.example/p${i}`, partnerB.payTo));
  const { catalog } = await controlled(t, [...a, ...b], [], overrides);
  assert.equal(listAll(catalog, { payTo: LA }).length, 299, "partner A's pair is past 200");
  assert.equal(listAll(catalog, { payTo: partnerB.payTo }).length, 400, "partner B's pair is at its own 400");
  assert.equal((await admit(catalog, "https://a.example/new0")).status, "success", "A's 300th");
  assert.equal((await admit(catalog, "https://a.example/new1")).status, "rejected", "A's 301st");
  const other = privateKeyToAccount(`0x${"29".repeat(32)}`);
  assert.equal((await admit(catalog, "https://b.example/new2", EOA_SCHEME, other)).rejectedReason, "no room for this domain", "B's 400 counts every recipient on its domain");
  assert.equal((await admit(catalog, "https://api.c.example/new3", EOA_SCHEME, other)).status, "success", "a domain without a rule is unaffected");
  assert.equal(listAll(catalog, { payTo: partnerB.payTo }).length, 400, "B kept all its listings");
});

test("the catalog holds 5,000 listings: the 5,000th gets in and the 5,001st does not", async (t) => {
  const { listings } = syntheticCatalog({ listings: 4_999, seed: 5, now: NOW });
  const { catalog } = await controlled(t, listings);
  assert.equal(catalog.list({}).pagination.total, 4_999);
  assert.equal((await admit(catalog, "https://api.new0.example/r")).status, "success");
  assert.equal((await admit(catalog, "https://api.new1.example/r")).rejectedReason, "no room in the catalog");
  assert.equal(catalog.list({}).pagination.total, 5_000);
});

test("2,000 routes wait: a refusal past that forgets the least paid of the largest party", async (t) => {
  const { listings, waiting } = syntheticCatalog({ listings: 5_000, waiting: 1_999, seed: 6, now: NOW });
  const { catalog } = await controlled(t, listings, waiting);
  assert.equal(waitingRows(catalog).size, 1_999);
  assert.equal((await admit(catalog, "https://api.new0.example/r")).rejectedReason, "no room in the catalog");
  assert.equal(waitingRows(catalog).size, 2_000, "the 2,000th waits");
  assert.equal((await admit(catalog, "https://api.new1.example/r")).rejectedReason, "no room in the catalog");
  assert.equal(waitingRows(catalog).size, 2_000, "the 2,001st pushes out another");
  assert.ok(waitingRows(catalog).has(routeKey("https://api.new0.example/r", LA)) && waitingRows(catalog).has(routeKey("https://api.new1.example/r", LA)));
});

test("waiting routes follow the recipient limits in their own pool: 200, and 500 for an override's pair", async (t) => {
  const { listings } = syntheticCatalog({ listings: 5_000, seed: 7, now: NOW });
  const usual = Array.from({ length: 199 }, (_, i) => ({ ...listing(`https://api.w${i}.example/r`, LA) }));
  const a = await controlled(t, listings, usual);
  await admit(a.catalog, "https://api.wnew0.example/r");
  assert.equal(waitingRows(a.catalog).size, 200);
  await admit(a.catalog, "https://api.wnew1.example/r");
  assert.equal(waitingRows(a.catalog).size, 200, "the 201st waiting route of a recipient pushes out one");

  const overrides = [{ domain: "pair.example", payTo: LA, limit: 500 }];
  const pair = Array.from({ length: 499 }, (_, i) => ({ ...listing(`https://pair.example/w${i}`, LA) }));
  const b = await controlled(t, listings, pair, overrides);
  assert.equal(waitingRows(b.catalog).size, 499, "nothing was trimmed on load");
  await admit(b.catalog, "https://pair.example/wnew0");
  assert.equal(waitingRows(b.catalog).size, 500);
  await admit(b.catalog, "https://pair.example/wnew1");
  assert.equal(waitingRows(b.catalog).size, 500);
});

// --- Replacement, restart, expiry and revocation ---------------------------------------------------------------------

test("under an override a stale listing outside the pair makes way, and a stale one inside it does not", async (t) => {
  const overrides = [{ domain: "pair.example", payTo: LA, limit: 500 }];
  const stale = NOW - 8 * DAY;
  const elsewhere = Array.from({ length: 200 }, (_, i) => listing(`https://api.site${i}.example/r`, LA, i === 0 ? stale : NOW - HOUR));
  const pair = Array.from({ length: 100 }, (_, i) => listing(`https://pair.example/p${i}`, LA));
  const a = await controlled(t, [...elsewhere, ...pair], [], overrides);
  assert.equal((await admit(a.catalog, "https://api.new.example/r")).status, "success");
  const urls = listAll(a.catalog, { payTo: LA }).map((e) => e.resource);
  assert.ok(!urls.includes("https://api.site0.example/r"), "the stale listing outside the pair went");
  assert.equal(urls.length, 300);

  const pairStale = Array.from({ length: 100 }, (_, i) => listing(`https://pair.example/p${i}`, LA, i === 0 ? stale : NOW - HOUR));
  const fresh = elsewhere.map((l) => ({ ...l, at: NOW - HOUR }));
  const b = await controlled(t, [...fresh, ...pairStale], [], overrides);
  assert.equal((await admit(b.catalog, "https://api.new.example/r")).rejectedReason, "no room for this payTo", "a pair slot frees nothing outside it");
  assert.equal(listAll(b.catalog, { payTo: LA }).length, 300);
});

test("a restart trims each recipient to its limits, keeping the strongest, and an override's pair keeps 500", async (t) => {
  const many = Array.from({ length: 260 }, (_, i) => listing(`https://api.site${i}.example/r`, LA, NOW - HOUR, { payers: i < 60 ? 1 : 2 }));
  const a = await controlled(t, many);
  const kept = listAll(a.catalog, { payTo: LA }).map((e) => e.resource);
  assert.equal(kept.length, 200);
  assert.ok(kept.every((url) => Number(/site(\d+)/.exec(url)![1]) >= 60), "the 200 paid most are kept");

  const overrides = [{ domain: "pair.example", payTo: LA, limit: 500 }];
  const pair = Array.from({ length: 150 }, (_, i) => listing(`https://pair.example/p${i}`, LA, NOW - HOUR, { payers: 2 }));
  const b = await controlled(t, [...many, ...pair], [], overrides);
  assert.equal(listAll(b.catalog, { payTo: LA }).length, 350, "200 outside the pair and the pair's 150");
  b.catalog.flush();
  const reopened = b.open();
  for (const origin of b.origins) await reopened.verifier.check(origin, true);
  assert.equal(listAll(reopened.catalog, { payTo: LA }).length, 350, "the trimmed catalog reloads the same");
});

test("a domain over its limit after a restart is trimmed when its origin answers, the pair's total included", async (t) => {
  // 456 listings on one domain, saved under an override. Without it the domain's limit applies once its origin answers.
  const overrides = [{ domain: "pair.example", payTo: recipientAddress(7), limit: 500 }];
  const pair = Array.from({ length: 456 }, (_, i) => listing(`https://pair.example/p${i}`, recipientAddress(7), NOW - HOUR + i));
  const a = await controlled(t, pair, [], overrides);
  assert.equal(a.catalog.list({}).pagination.total, 456);
  a.catalog.flush();
  const b = await controlled(t, pair);
  // The recipient is trimmed at load to the 200 paid most (equal here, so the most recently paid), then the domain.
  assert.equal(b.catalog.list({}).pagination.total, 200);
});

test("a load or an origin answer that trims to lower limits says what it removed, and an unchanged catalog says nothing", async (t) => {
  const saved = { ...CATALOG_LIMITS };
  t.after(() => Object.assign(CATALOG_LIMITS, saved));
  const overrides = [{ domain: "pair.example", payTo: recipientAddress(7), limit: 500 }];
  // 250 of the pair's listings and 150 of others under its domain, and 230 waiting routes of one recipient.
  const listings = [
    ...Array.from({ length: 250 }, (_, i) => listing(`https://pair.example/p${i}`, recipientAddress(7), NOW - HOUR + i)),
    ...Array.from({ length: 150 }, (_, i) => listing(`https://pair.example/o${i}`, recipientAddress(8 + (i % 2)), NOW - HOUR + i)),
  ];
  const waiting = Array.from({ length: 230 }, (_, i) => ({ ...listing(`https://w.example/w${i}`, recipientAddress(10), NOW - HOUR + i) }));
  const dir = mkdtempSync(join(tmpdir(), "x402-scale-trimmed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "catalog.json");
  writeCatalogFile(path, listings, waiting);
  const open = async (quotaOverrides: readonly QuotaOverride[]) => {
    const lines: Record<string, unknown>[] = [];
    const catalog = new Catalog(path, Date.now, (line) => lines.push(line), { quotaOverrides });
    const verifier = new OriginVerifier(() => 0, async () => new Everyone());
    catalog.requireOriginControl(verifier);
    for (const origin of ["https://pair.example", "https://w.example"]) await verifier.check(origin, true);
    catalog.flush();
    return { catalog, trimmed: lines.filter((line) => line.event === "catalog_trimmed").map(({ time: _, ...line }) => line) };
  };

  // Under the override only the waiting list is over: 200 per recipient.
  assert.deepEqual((await open(overrides)).trimmed, [
    { event: "catalog_trimmed", listings: 400, waiting: 200, removed: { perRecipient: 0, catalog: 0, waiting: 30 } },
  ]);
  assert.deepEqual((await open(overrides)).trimmed, [], "the saved catalog is within the limits: nothing to say");

  // Without the override and with a smaller catalog: the pair's recipient at load, the total at load, then the domain
  // when its origin answers.
  CATALOG_LIMITS.maxEntries = 300;
  const { catalog, trimmed } = await open([]);
  assert.deepEqual(trimmed, [
    { event: "catalog_trimmed", listings: 300, waiting: 200, removed: { perRecipient: 50, catalog: 50, waiting: 0 } },
    { event: "catalog_trimmed", domain: "pair.example", listings: 200, waiting: 200, removed: { perDomain: 100, waiting: 0 } },
  ]);
  assert.equal(catalog.list({}).pagination.total, 200);
  assert.deepEqual((await open([])).trimmed, [], "and once trimmed, nothing more");
});

test("expiry still applies on reads and records once its deadline comes, and follows a change of the age limit", async (t) => {
  const listings = [listing("https://api.old.example/r", LA, NOW - 30 * DAY + HOUR), listing("https://api.new.example/r", LA)];
  const { catalog, state } = await controlled(t, listings);
  assert.equal(catalog.list({}).pagination.total, 2);
  state.now += HOUR - 1;
  assert.equal(catalog.list({}).pagination.total, 2, "not yet");
  state.now += 2;
  assert.equal(catalog.list({}).pagination.total, 1, "the read expired it");
  assert.equal(catalog.search({ query: "" }).resources.length, 1);
  const age = CATALOG_LIMITS.maxAgeMs;
  t.after(() => { CATALOG_LIMITS.maxAgeMs = age; });
  CATALOG_LIMITS.maxAgeMs = 30 * 60_000;
  assert.equal(catalog.list({}).pagination.total, 0, "a shorter limit applies at once");
});

test("a revoked origin loses its listings and frees their slots", async (t) => {
  const incumbents = Array.from({ length: 200 }, (_, i) => listing(`https://h${i % 2}.shop.example/r${i}`, recipientAddress(i)));
  const { catalog, verifier, denied, state } = await controlled(t, incumbents);
  assert.equal((await admit(catalog, "https://shop.example/new")).rejectedReason, "no room for this domain");
  denied.add("https://h0.shop.example");
  state.vnow += 31 * 60_000;
  await verifier.check("https://h0.shop.example", true);
  assert.equal(catalog.list({}).pagination.total, 100);
  assert.equal((await admit(catalog, "https://shop.example/new")).status, "success");
});

// --- OpenData --------------------------------------------------------------------------------------------------------

test("456 distinct OpenData routes stay discoverable after a reload and origin reconfirmation", async (t) => {
  const routes = Array.from({ length: 456 }, (_, i) =>
    listing(`https://${i % 3 ? "api." : ""}opendata.best/v1/dataset/${i}`, OPENDATA.payTo, NOW - HOUR + i, { scheme: i % 2 ? SCHEME : EOA_SCHEME }));
  const { listings } = syntheticCatalog({ listings: 600, seed: 8, now: NOW });
  const { catalog, open, origins, state } = await controlled(t, [...routes, ...listings], [], DISCOVERY_QUOTA_OVERRIDES);
  assert.equal(listAll(catalog, { payTo: OPENDATA.payTo }).length, 456);
  catalog.flush();
  const reopened = open();
  assert.equal(reopened.catalog.list({}).pagination.total, 0, "after a restart nothing is served before its origin answers");
  state.vnow += 1;
  for (let pass = 0; reopened.catalog.list({}).pagination.total < 1_056 && pass < 100; pass++) {
    await reopened.catalog.refreshOriginProofs();
    state.vnow += 1_000;
  }
  const served = listAll(reopened.catalog, { payTo: OPENDATA.payTo }).map((e) => e.resource);
  assert.equal(new Set(served).size, 456, "all 456 distinct routes are served");
  assert.equal(reopened.catalog.list({}).pagination.total, 1_056);
  assert.ok(origins.has("https://opendata.best") && origins.has("https://api.opendata.best"));
});

// --- Reads compared with the previous release ------------------------------------------------------------------------

/** The previous release's list and search, over the catalog's own entries in their stored order. */
function previousReads(catalog: Catalog, confirms: (origin: string, payTo: string) => boolean) {
  const entries = (catalog as unknown as { entries: Map<string, DiscoveryEntry> }).entries;
  const matches = (e: DiscoveryEntry, p: Omit<ListParams, "limit" | "offset">) => {
    if (p.type && e.type !== p.type) return false;
    if (!confirms(originOf(e.resource), e.accepts[0]!.payTo)) return false;
    return e.accepts.some((a) => (!p.payTo || a.payTo.toLowerCase() === p.payTo.toLowerCase()) && (!p.scheme || a.scheme === p.scheme) && (!p.network || a.network === p.network));
  };
  const sorted = () => [...entries.values()].sort((a, b) => b.lastUpdated.localeCompare(a.lastUpdated));
  return {
    list(p: ListParams) {
      const limit = Math.min(Math.max(p.limit ?? 20, 1), 100);
      const offset = Math.max(p.offset ?? 0, 0);
      const all = sorted().filter((e) => matches(e, p));
      return { x402Version: 2, items: all.slice(offset, offset + limit), pagination: { limit, offset, total: all.length } };
    },
    search(p: ListParams & { query: string }) {
      const limit = Math.min(Math.max(p.limit ?? 20, 1), 100);
      const q = p.query.trim().toLowerCase();
      const words = q === "" ? [] : q.split(/\s+/);
      const found = [...entries.values()].filter((e) => matches(e, p)).filter((e) => {
        const hay = [e.resource, e.description, e.serviceName, ...(e.tags ?? [])].filter((v) => typeof v === "string").join(" ").toLowerCase();
        return words.every((w) => hay.includes(w));
      });
      found.sort((a, b) => b.lastUpdated.localeCompare(a.lastUpdated));
      return { x402Version: 2, resources: found.slice(0, limit), partialResults: found.length > limit, pagination: null };
    },
  };
}

test("list and search return what the previous release returned, ties, filters, offsets and partial results included", async (t) => {
  for (const seed of [11, 12, 13]) {
    const next = random(seed);
    const { listings } = syntheticCatalog({ listings: 700, seed, now: NOW, perMerchant: 40 });
    // Many exact ties: a third of the listings share one of five times.
    for (const l of listings) if (next() < 0.33) l.at = NOW - Math.floor(next() * 5) * HOUR;
    const { catalog, verifier, denied, state, origins } = await controlled(t, listings);
    // Some origins deny their listings, and some confirmations expire without a refresh.
    const all = [...origins];
    for (const origin of all.filter(() => next() < 0.1)) denied.add(origin);
    state.vnow += 31 * 60_000;
    for (const origin of all) if (next() < 0.8) await verifier.check(origin, true);
    const previous = previousReads(catalog, (origin, payTo) => verifier.confirms(origin, payTo));
    const payTos = [...new Set(listings.map((l) => l.payTo))];
    const pick = <T>(xs: T[]) => xs[Math.floor(next() * xs.length)]!;
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 150; i++) {
        const p: ListParams = {
          type: next() < 0.1 ? pick(["http", "mcp"]) : undefined,
          payTo: next() < 0.3 ? (next() < 0.5 ? pick(payTos).toUpperCase().replace("0X", "0x") : pick(payTos)) : undefined,
          scheme: next() < 0.3 ? pick([EOA_SCHEME, SCHEME, "exact"]) : undefined,
          network: next() < 0.2 ? pick([NETWORK, "eip155:1"]) : undefined,
          limit: pick([undefined, 1, 20, 100, 0, 500]),
          offset: pick([undefined, 0, 7, 99, 650, 5_000]),
        };
        assert.deepEqual(catalog.list(p), previous.list(p), JSON.stringify(p));
        const query = pick(["", COMMON_WORD, RARE_WORD, `${COMMON_WORD} data`, "API.MERCHANT1", "nothing-matches", "  feed   price "]);
        assert.deepEqual(catalog.search({ ...p, query }), previous.search({ ...p, query }), JSON.stringify({ ...p, query }));
      }
      // Payments change the order; the next reads must see it. The second is dated the same as the first.
      assert.equal((await admit(catalog, `https://api.round${seed}-${round}.example/r`)).status, "success");
      catalog.list({});
      assert.equal((await admit(catalog, `https://api.round${seed}-${round}-tie.example/r`)).status, "success");
      // And a payment for a listed route moves it first.
      catalog.list({});
      state.now += 1;
      assert.equal((await admit(catalog, `https://api.round${seed}-${round}.example/r`)).status, "success");
      state.now += 1;
    }
  }
});

// --- Origin refresh at full size --------------------------------------------------------------------------------------

test("7,000 origins confirmed at once are all refreshed before they expire, with slow origins and new listings busy", async (t) => {
  // Each listing and waiting route has its own host, so the catalog names 7,000 origins.
  const own = (l: SyntheticListing, i: number) => ({ ...l, url: l.url.replace("https://api.", `https://h${i}.`) });
  const shape = syntheticCatalog({ listings: CATALOG_LIMITS.maxEntries, waiting: CATALOG_LIMITS.maxPendingKeys, seed: 21, now: NOW });
  const listings = shape.listings.map(own);
  const waiting = shape.waiting.map((w, i) => ({ ...own(w, 100_000 + i), versions: 1 }));
  const dir = mkdtempSync(join(tmpdir(), "x402-scale-refresh-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "catalog.json");
  writeCatalogFile(path, listings, waiting);
  let vnow = 0;
  const catalog = new Catalog(path, () => NOW, null);
  // Every read takes the full two seconds; ten origins fail every refresh, so the retry slot stays in use.
  const reads: (() => void)[] = [];
  const failing = new Set(listings.slice(0, 10).map((l) => originOf(l.url)));
  let first = true;
  const verifier = new OriginVerifier(() => vnow, (origin) => first
    ? Promise.resolve(new Everyone())
    : new Promise((resolve, reject) => reads.push(() => (failing.has(origin) ? reject(new Error("down")) : resolve(new Everyone())))));
  catalog.requireOriginControl(verifier);
  const origins = new Set([...listings, ...waiting].map((l) => originOf(l.url)));
  assert.equal(origins.size, 7_000);
  // The worst case: every proof confirmed in the same moment, so all fall due together.
  for (const origin of origins) await verifier.check(origin, true);
  first = false;
  verifier.stats();
  // Eight new listings hold every admission slot for the whole sweep.
  const admissions = Array.from({ length: OriginVerifier.admissionSlots }, (_, i) => verifier.check(`https://new${i}.example`));
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await settle();
  assert.equal(verifier.stats().admissionChecks, OriginVerifier.admissionSlots);
  vnow = 25 * 60_000;
  let passes = 0;
  while (vnow < 62 * 60_000) {
    const pass = catalog.refreshOriginProofs();
    await settle();
    vnow += 2_000;
    for (const finish of reads.splice(0)) finish();
    await pass;
    assert.equal(catalog.stats().overdueOrigins, 0, `no proof waits for its refresh past its expiry (pass ${passes})`);
    vnow += 1_000;
    passes++;
  }
  const stats = verifier.stats();
  assert.equal(stats.lateRefreshes, 0, "no healthy proof expired before its refresh");
  assert.ok(passes >= 700);
  const healthy = [...origins].filter((origin) => !failing.has(origin));
  assert.ok(healthy.every((origin) => verifier.confirms(origin, LA)), "every healthy origin is still confirmed");
  assert.equal(catalog.list({}).pagination.total, CATALOG_LIMITS.maxEntries - failing.size, "only the failing origins' listings are hidden");
  for (const finish of reads.splice(0)) finish();
  await Promise.all(admissions);
});

test("a listing is hidden the moment its confirmation expires, even while reads are cached", async (t) => {
  const { catalog, state } = await controlled(t, [listing("https://api.a.example/r", LA), listing("https://api.b.example/r", LA)]);
  assert.equal(catalog.list({}).pagination.total, 2);
  assert.equal(catalog.search({ query: "" }).resources.length, 2);
  state.vnow += 60 * 60_000;
  assert.equal(catalog.list({}).pagination.total, 0);
  assert.equal(catalog.search({ query: "" }).resources.length, 0);
});

test("a full origin cache drops an origin no listing names before one a listing names", async () => {
  const listed = new Set(["https://listed0.example", "https://listed1.example"]);
  const verifier = new OriginVerifier(() => 0, async () => new Everyone());
  verifier.retainOrigins((origin) => listed.has(origin));
  for (const origin of listed) await verifier.check(origin);
  for (let i = 0; i < 8_191; i++) await verifier.check(`https://churn${i}.example`);
  assert.ok([...listed].every((origin) => verifier.confirms(origin, LA)), "the listed origins stay");
  assert.equal(verifier.confirms("https://churn0.example", LA), false, "the oldest unlisted origin went");
  assert.equal(verifier.confirms("https://churn1.example", LA), true);
  assert.equal(verifier.stats().cachedOrigins, 8_192);
});

test("stats count late refreshes and refused admissions, and the catalog reports what it holds", async (t) => {
  const { catalog, verifier, state } = await controlled(t, [listing("https://api.a.example/r", LA)], [{ ...listing("https://api.w.example/r", LA) }]);
  assert.deepEqual(
    (({ entries, waiting, origins }) => ({ entries, waiting, origins }))(catalog.stats()),
    { entries: 1, waiting: 1, origins: 2 },
  );
  verifier.stats();
  state.vnow += 61 * 60_000;
  await verifier.check("https://api.a.example", true);
  assert.equal(verifier.stats().lateRefreshes, 1, "the proof expired before its refresh answered");
  assert.equal(verifier.stats().lateRefreshes, 0, "counts restart after each call");
  const gate = new Promise<void>(() => {});
  const slow = new OriginVerifier(() => 0, () => gate.then(() => new Everyone()));
  for (let i = 0; i < 2 * OriginVerifier.admissionSlots; i++) void slow.check(`https://s${i}.example`);
  assert.equal(await slow.check("https://one-too-many.example"), undefined);
  assert.equal(slow.stats().admissionsRefused, 1);
});

test("the app logs catalog_stats every interval, origin_refresh_late only when checks fall behind, and stops on close", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const catalog = new Catalog(undefined, undefined, () => {});
  const lines: Record<string, unknown>[] = [];
  const { close } = createFacilitatorApp({ discovery: true, catalog, log: (line) => lines.push(line) });
  const logged = (event: string) => lines.filter((line) => line.event === event);
  const real = catalog.stats.bind(catalog);
  const counts = [{}, { lateRefreshes: 2 }, { overdueOrigins: 3 }, {}];
  catalog.stats = () => ({ ...real(), ...counts.shift() });

  t.mock.timers.tick(CATALOG_STATS_INTERVAL_MS - 1);
  assert.equal(logged("catalog_stats").length, 0, "not before the interval");
  t.mock.timers.tick(1);
  assert.deepEqual(logged("catalog_stats").map(({ time: _, event: __, ...stats }) => stats), [{
    entries: 0, waiting: 0, origins: 0, cachedOrigins: 0, failedOrigins: 0, admissionChecks: 0, backgroundChecks: 0,
    queuedChecks: 0, lateRefreshes: 0, admissionsRefused: 0, overdueOrigins: 0,
  }], "every field, from the catalog the app checks origins for");
  assert.equal(logged("origin_refresh_late").length, 0, "nothing late, no alert");

  t.mock.timers.tick(CATALOG_STATS_INTERVAL_MS);
  assert.deepEqual(logged("origin_refresh_late").map(({ event, lateRefreshes, overdueOrigins }) => ({ event, lateRefreshes, overdueOrigins })),
    [{ event: "origin_refresh_late", lateRefreshes: 2, overdueOrigins: 0 }]);
  t.mock.timers.tick(CATALOG_STATS_INTERVAL_MS);
  assert.deepEqual(logged("origin_refresh_late").at(-1), { event: "origin_refresh_late", lateRefreshes: 0, overdueOrigins: 3 });
  t.mock.timers.tick(CATALOG_STATS_INTERVAL_MS);
  assert.equal(logged("catalog_stats").length, 4);
  assert.equal(logged("origin_refresh_late").length, 2, "only the intervals that fell behind");

  close();
  t.mock.timers.tick(3 * CATALOG_STATS_INTERVAL_MS);
  assert.equal(logged("catalog_stats").length, 4, "close stops the stats");
});

test("with discovery off the app logs no catalog stats", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const lines: Record<string, unknown>[] = [];
  const { close } = createFacilitatorApp({ log: (line) => lines.push(line) });
  t.mock.timers.tick(3 * CATALOG_STATS_INTERVAL_MS);
  close();
  assert.equal(lines.filter((line) => line.event === "catalog_stats").length, 0);
});

// --- The limits together ----------------------------------------------------------------------------------------------

type Pool = Map<string, { confirmed?: boolean }> & { route(key: string): { payTo: string; origin: string; domain: string } };
type Grouped = { byPayTo: unknown; byDomain: unknown; byOrigin: unknown };

/**
 * The limits as SPEC states them, counted afresh from each key's route: per recipient every row counts; per domain,
 * listings and the waiting routes their host confirmed. A rule's pair may reach its limit, everything else under its
 * domain or recipient stays within the usual one. The indexes must hold exactly the keys of their map.
 */
function assertWithinLimits(catalog: Catalog, rules: readonly QuotaOverride[], when: string) {
  const { entries, pending } = catalog as unknown as { entries: Pool & Grouped; pending: Pool & Grouped };
  const L = CATALOG_LIMITS;
  assert.ok(entries.size <= L.maxEntries, `${when}: ${entries.size} listings`);
  assert.ok(pending.size <= L.maxPendingKeys, `${when}: ${pending.size} waiting`);
  for (const [name, pool, counts] of [
    ["listings", entries, () => true],
    ["waiting", pending, (key: string) => pending.get(key)!.confirmed === true],
  ] as const) {
    const routes = [...pool.keys()].map((key) => ({ key, ...pool.route(key), domain: new URL(pool.route(key).origin).hostname.split(".").slice(-2).join(".") }));
    const check = (group: string, keys: typeof routes, rule: QuotaOverride | undefined, other: (r: (typeof routes)[0]) => boolean, usual: number) => {
      const outside = rule ? keys.filter(other) : keys;
      assert.ok(outside.length <= usual, `${when}: ${name} of ${group}: ${outside.length} outside any rule, limit ${usual}`);
      if (rule) assert.ok(keys.length <= rule.limit, `${when}: ${name} of ${group}: ${keys.length}, rule limit ${rule.limit}`);
    };
    for (const payTo of new Set(routes.map((r) => r.payTo))) {
      const rule = rules.find((r) => r.payTo === payTo);
      check(payTo, routes.filter((r) => r.payTo === payTo), rule, (r) => r.domain !== rule!.domain, L.maxEntriesPerPayTo);
    }
    for (const domain of new Set(routes.map((r) => r.domain))) {
      const rule = rules.find((r) => r.domain === domain);
      check(domain, routes.filter((r) => r.domain === domain && counts(r.key)), rule, (r) => r.payTo !== rule!.payTo, L.maxEntriesPerDomain);
    }
    // The indexes hold every key once, under its own route.
    for (const [index, of] of [["byPayTo", "payTo"], ["byDomain", "domain"], ["byOrigin", "origin"]] as const) {
      const groups = (pool[index] as unknown as { groups: Map<string, Set<string>> }).groups;
      const indexed = [...groups].flatMap(([group, keys]) => [...keys].map((key) => [group, key] as const));
      assert.equal(indexed.length, pool.size, `${when}: ${name} ${index} holds ${indexed.length} of ${pool.size} keys`);
      for (const [group, key] of indexed) assert.equal(pool.route(key)[of], group, `${when}: ${name} ${index}`);
    }
  }
}

test("random payments, expiry, revocation and restarts never break a limit, an index or the read order", async (t) => {
  const saved = { ...CATALOG_LIMITS };
  t.after(() => Object.assign(CATALOG_LIMITS, saved));
  // More recipients than a domain allows, and more domains than the catalog holds, so every limit is reached.
  const merchants = Array.from({ length: 12 }, (_, i) => privateKeyToAccount(`0x${(i + 0x31).toString(16).repeat(32)}`));
  const domains = ["pair.example", ...Array.from({ length: 7 }, (_, i) => `d${i}.example`)];
  const rule = { domain: "pair.example", payTo: merchants[0]!.address.toLowerCase(), limit: 15 };
  // What the runs reached between them: they must reach every limit, or they prove nothing.
  const reached = new Set<string>();
  const most = { pair: 0, waiting: 0, full: 0 };
  // Small limits, so a few hundred payments reach all of them: 6 per recipient and domain, 20 waiting, and a catalog
  // that fills (30) or that leaves room for the rule's cases (60).
  for (const [seed, maxEntries] of [[31, 30], [32, 60], [33, 60], [34, 30]]) {
    Object.assign(CATALOG_LIMITS, { maxEntries, maxEntriesPerPayTo: 6, maxEntriesPerDomain: 6, maxPendingKeys: 20 });
    const next = random(seed!);
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]!;
    const dir = mkdtempSync(join(tmpdir(), "x402-scale-random-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "catalog.json");
    const state = { now: NOW, vnow: 0 };
    const denied = new Set<string>();
    let rules: QuotaOverride[] = [rule];
    const open = () => {
      const catalog = new Catalog(path, () => state.now, null, { quotaOverrides: rules });
      const verifier = new OriginVerifier(() => state.vnow, async (origin) => (denied.has(origin) ? new Set<string>() : new Everyone()));
      catalog.requireOriginControl(verifier);
      return { catalog, verifier };
    };
    let { catalog, verifier } = open();
    const named = () => {
      const { entries, pending } = catalog as unknown as { entries: Pool; pending: Pool };
      return new Set([...entries.keys()].map((k) => entries.route(k).origin).concat([...pending.keys()].map((k) => pending.route(k).origin)));
    };
    // Every origin the catalog names answers afresh, as the background checks do once confirmations expire.
    const recheck = async () => {
      state.vnow += 31 * 60_000;
      for (const origin of named()) await verifier.check(origin, true);
    };
    for (let step = 0; step < 600; step++) {
      const roll = next();
      let did: string;
      if (roll < 0.75) {
        // Routes repeat often, so payments strengthen, re-date and replace each other.
        // The pair's domain is paid often, half by others, and its recipient often elsewhere: the cases the rule splits.
        const domain = next() < 0.35 ? "pair.example" : pick(domains);
        const merchant = next() < 0.45 ? merchants[0]! : pick(merchants);
        const url = `https://${pick(["api", "www", "deep.x"])}.${domain}/r${Math.floor(next() * 12)}`;
        const result = await admit(catalog, url, pick([EOA_SCHEME, SCHEME]), merchant, payerAddress(Math.floor(next() * 8)));
        if (result.status === "rejected") reached.add(result.rejectedReason ?? "");
        did = `pay ${url}`;
      } else if (roll < 0.83) {
        state.now += Math.floor(next() * 4 * DAY);
        did = "time passes";
      } else if (roll < 0.9) {
        const origins = [...named()];
        if (origins.length) (next() < 0.6 ? denied.add(pick(origins)) : denied.delete(pick([...denied, ""])));
        await recheck();
        did = "origins answer, some denying";
      } else if (roll < 0.95) {
        catalog.flush();
        if (next() < 0.4) rules = rules.length ? [] : [rule];
        ({ catalog, verifier } = open());
        await recheck();
        did = `restart with ${rules.length ? "the" : "no"} override`;
      } else {
        await catalog.refreshOriginProofs();
        did = "background refresh";
      }
      const when = `seed ${seed} step ${step} (${did})`;
      assertWithinLimits(catalog, rules, when);
      const { entries, pending } = catalog as unknown as { entries: Pool; pending: Pool };
      most.pair = Math.max(most.pair, [...entries.keys()].filter((k) => entries.route(k).payTo === rule.payTo && entries.route(k).origin.endsWith(".pair.example")).length);
      most.waiting = Math.max(most.waiting, pending.size);
      if (entries.size === CATALOG_LIMITS.maxEntries) most.full++;
      const previous = previousReads(catalog, (origin, payTo) => verifier.confirms(origin, payTo));
      for (const p of [{ limit: 100 }, { limit: 7, offset: 3 }, { payTo: pick(merchants).address, limit: 100 }] as ListParams[]) {
        assert.deepEqual(catalog.list(p), previous.list(p), `${when}: list ${JSON.stringify(p)}`);
      }
      assert.deepEqual(catalog.search({ query: "weather", limit: 5 }), previous.search({ query: "weather", limit: 5 }), `${when}: search`);
    }
  }
  for (const reason of ["no room for this payTo", "no room for this domain", "no room in the catalog"]) {
    assert.ok(reached.has(reason), `no run was refused "${reason}": ${JSON.stringify([...reached])}`);
  }
  assert.ok(most.pair > CATALOG_LIMITS.maxEntriesPerPayTo, `the pair never passed the usual limit: ${JSON.stringify(most)}`);
  assert.equal(most.waiting, CATALOG_LIMITS.maxPendingKeys, `the waiting list never filled: ${JSON.stringify(most)}`);
  assert.ok(most.full > 0, `the catalog never filled: ${JSON.stringify(most)}`);
});

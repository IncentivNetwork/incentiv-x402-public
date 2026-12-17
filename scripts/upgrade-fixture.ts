/**
 * Writes `test/fixtures/catalog-v0.2.1.json` with the catalog code of an earlier release, for `test/upgrade.test.ts`.
 *
 *   mkdir /tmp/v0.2.1 && git archive v0.2.1 | tar -x -C /tmp/v0.2.1 && ln -s "$PWD/node_modules" /tmp/v0.2.1/node_modules
 *   npx tsx scripts/upgrade-fixture.ts --release /tmp/v0.2.1 [--out test/fixtures/catalog-v0.2.1]
 *
 * Every listing gets in the way it does in production: a payment the merchant signed, checked by that release's
 * `recordVerified`, with origin control on. The catalog is filled to that release's limits, so some routes wait,
 * and it is written by that release's own save: `<out>.json` is that `catalog.json` byte for byte. `<out>.served.json`
 * holds the release, the catalog's time, its origins and what that release served at that time, which the test
 * compares with what the current release serves. Run it again whenever the catalog file format changes.
 */
import { mock } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { declareDiscoveryExtension } from "@x402/extensions/bazaar";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { privateKeyToAccount } from "viem/accounts";

const { values: args } = parseArgs({
  options: { release: { type: "string" }, out: { type: "string", default: "test/fixtures/catalog-v0.2.1" } },
});
if (!args.release) throw new Error("--release <checkout of the earlier release> is required");
const release = resolve(args.release);
const pkg = JSON.parse(readFileSync(join(release, "package.json"), "utf8")) as { version: string };

type Catalog = {
  recordVerified(p: PaymentPayload, r: PaymentRequirements, payer: string | undefined, client: unknown): Promise<{ status: string; rejectedReason?: string }>;
  requireOriginControl(verifier: unknown): void;
  list(p: Record<string, unknown>): { items: unknown[]; pagination: { total: number } };
  search(p: Record<string, unknown>): { resources: unknown[]; partialResults: boolean };
  flush(): void;
};
const { Catalog, createMerchantListingExtension } = (await import(join(release, "src/facilitator/catalog.ts"))) as {
  Catalog: new (path: string, clock: () => number, log: null) => Catalog;
  createMerchantListingExtension: (payTo: string, sign: (data: never) => Promise<string>, origin: string) => {
    key: string;
    enrichPaymentRequiredResponse(declaration: unknown, ctx: unknown): Promise<unknown>;
  };
};
const { MERCHANT_LISTING_EXTENSION } = (await import(join(release, "src/facilitator/merchant-listing.ts"))) as { MERCHANT_LISTING_EXTENSION: string };
const { OriginVerifier } = (await import(join(release, "src/facilitator/origin-verifier.ts"))) as {
  OriginVerifier: new (now: () => number, read: (origin: string) => Promise<Set<string>>) => { check(origin: string, refresh?: boolean): Promise<unknown> };
};
const { EOA_SCHEME, MAINNET, NETWORK, SCHEME } = (await import(join(release, "src/constants.ts"))) as Record<string, string> & { MAINNET: { usdc: string } };

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** The catalog's time when the file is written, fixed so the fixture is the same on every run. */
const NOW = Date.UTC(2026, 11, 1, 12);
const client = { request: async () => "0x" };

/** Merchant `i`, its key derived from the index. */
const merchant = (i: number) => privateKeyToAccount(`0x${(0x1000 + i).toString(16).padStart(64, "0")}`);
const payer = (i: number) => `0x${(0xc000_0000 + i).toString(16).padStart(40, "0")}`;

const dir = mkdtempSync(join(tmpdir(), "x402-upgrade-fixture-"));
const path = join(dir, "catalog.json");
const state = { now: NOW - 25 * DAY };
const catalog = new Catalog(path, () => state.now, null);
const origins = new Set<string>();
// Every origin lists every merchant here, as a merchant's /.well-known/x402 lists its own recipients.
const everyone = new Set(Array.from({ length: 40 }, (_, i) => merchant(i).address.toLowerCase()));
const verifier = new OriginVerifier(() => 0, async () => everyone);
catalog.requireOriginControl(verifier);

interface Sale {
  url: string;
  merchant: number;
  payer?: string;
  scheme?: string;
  amount?: string;
  description?: string;
  serviceName?: string;
  tags?: string[];
  example?: unknown;
  dynamic?: boolean;
  /** When it is paid, before NOW. */
  ago?: number;
}

const outcomes = new Map<string, number>();

/** One payment as the facilitator records it after a settle: the merchant's 402 signed its listing at the catalog's time. */
async function pay(s: Sale) {
  const account = merchant(s.merchant);
  const r: PaymentRequirements = {
    scheme: s.scheme ?? EOA_SCHEME, network: NETWORK, asset: MAINNET.usdc, amount: s.amount ?? "1000", payTo: account.address,
    maxTimeoutSeconds: 120, extra: {},
  } as PaymentRequirements;
  const ext = declareDiscoveryExtension({ output: { example: s.example ?? { ok: true } } });
  (ext.bazaar as unknown as { info: { input: Record<string, unknown> } }).info.input.method = "GET";
  const resource = { url: s.url, description: s.description ?? "Weather data", mimeType: "application/json", serviceName: s.serviceName, tags: s.tags };
  const extensions: Record<string, unknown> = { bazaar: ext.bazaar, ...(s.dynamic ? { [MERCHANT_LISTING_EXTENSION]: { info: { pricing: "dynamic" } } } : {}) };
  const origin = new URL(s.url).origin;
  if (!origins.has(origin)) {
    origins.add(origin);
    await verifier.check(origin, true);
  }
  state.now = NOW - (s.ago ?? 0);
  const signer = createMerchantListingExtension(account.address, (data) => account.signTypedData(data), origin);
  mock.timers.enable({ apis: ["Date"], now: state.now });
  let proof;
  try {
    proof = await signer.enrichPaymentRequiredResponse({}, {
      requirements: [r], resourceInfo: resource, error: "Payment required",
      paymentRequiredResponse: { x402Version: 2, resource, accepts: [r], extensions },
    });
  } finally {
    mock.timers.reset();
  }
  const p = { x402Version: 2, resource, accepted: r, payload: {}, extensions: { ...extensions, [signer.key]: proof } } as unknown as PaymentPayload;
  const result = await catalog.recordVerified(p, r, s.payer ?? payer(0), client);
  const outcome = result.status === "success" ? "success" : result.rejectedReason!;
  outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
  return outcome;
}

const expect = async (s: Sale, outcome: string) => {
  const got = await pay(s);
  if (got !== outcome) throw new Error(`${s.url}: expected ${outcome}, got ${got}`);
};

const WORDS = ["weather", "market", "price", "news", "geo", "image", "search", "model", "token", "chart"];
/** Payment times within the last six days, so nothing is stale (seven days) and a full limit refuses newcomers. */
const ago = (i: number) => [6 * DAY, 4 * DAY, 2 * DAY, 2 * HOUR, 0][i % 5]!;

// Merchant 1 fills that release's limit of 50 per recipient and per domain, across two hosts and both schemes, with
// one to four payers per route and one payer who pays a route six times (four count). Each sale is 0.01 USDC, more
// than any of its waiting routes earns, so none of them takes a listing's place.
for (let i = 0; i < 50; i++) {
  const url = `https://${i % 2 ? "api." : ""}full-merchant.example/v1/${WORDS[i % WORDS.length]}/${i}`;
  for (let n = 0; n < 1 + (i % 4); n++) {
    await expect({ url, merchant: 1, amount: "10000", payer: payer(100 + n), scheme: i % 3 ? EOA_SCHEME : SCHEME, ago: ago(i) + n * 1_000, description: `${WORDS[i % WORDS.length]} feed ${i}` }, "success");
  }
}
for (let n = 0; n < 6; n++) await pay({ url: "https://full-merchant.example/v1/weather/0", merchant: 1, amount: "10000", payer: payer(200), ago: 60_000 - n });
// Its further routes wait: refused, with what they earned kept. One waits with two versions of its details.
for (let i = 0; i < 6; i++) {
  const url = `https://api.full-merchant.example/v2/waiting/${i}`;
  for (let n = 0; n <= i % 3; n++) await expect({ url, merchant: 1, payer: payer(300 + n), ago: HOUR - n * 1_000, description: `waiting route ${i}` }, "no room for this payTo");
}
await expect({ url: "https://api.full-merchant.example/v2/waiting/0", merchant: 1, payer: payer(310), ago: HOUR - 10_000, amount: "5000", description: "waiting route 0, new details" }, "no room for this payTo");

// Merchant 2: a route paid with both schemes, a route with three versions of its details (one served, two
// competing), a dynamically priced route quoted at several amounts, a self-payment, a stale and an old listing,
// with service names, tags, MIME types and a larger example.
await expect({ url: "https://both.example/quote", merchant: 2, scheme: EOA_SCHEME, ago: 2 * HOUR }, "success");
await expect({ url: "https://both.example/quote", merchant: 2, scheme: SCHEME, payer: payer(1), ago: HOUR }, "success");
await expect({ url: "https://both.example/versions", merchant: 2, description: "first details", amount: "3000", ago: 3 * HOUR }, "success");
await pay({ url: "https://both.example/versions", merchant: 2, description: "second details", amount: "2000", payer: payer(2), ago: 2 * HOUR });
await pay({ url: "https://both.example/versions", merchant: 2, description: "third details", amount: "1000", payer: payer(3), ago: HOUR });
for (const [n, amount] of ["1200", "3400", "560"].entries()) {
  await expect({ url: "https://both.example/dynamic", merchant: 2, amount, dynamic: true, payer: payer(10 + n), ago: 3 * HOUR - n * HOUR }, "success");
}
await expect({ url: "https://both.example/self-paid", merchant: 2, payer: merchant(2).address, ago: HOUR }, "success");
await expect({ url: "https://both.example/stale", merchant: 2, ago: 8 * DAY }, "success");
await expect({ url: "https://both.example/old", merchant: 2, ago: 25 * DAY }, "success");
await expect({
  url: "https://both.example/described", merchant: 2, serviceName: "Both Example", tags: ["weather", "forecast"],
  example: { forecast: Array.from({ length: 40 }, (_, i) => ({ hour: i, temperature: 20 + (i % 7), sky: "clear" })) }, ago: 30 * 60_000,
}, "success");

// One domain shared by three recipients, one of which also lists on another domain; a second domain filled to its
// limit of 50 by two recipients, so the next route waits for room on the domain.
for (const m of [3, 4, 5]) for (let i = 0; i < 4; i++) await expect({ url: `https://shared.example/m${m}/r${i}`, merchant: m, ago: ago(m + i) }, "success");
for (let i = 0; i < 3; i++) await expect({ url: `https://elsewhere.example/r${i}`, merchant: 3, ago: ago(i) }, "success");
for (let i = 0; i < 50; i++) await expect({ url: `https://full-domain.example/${i < 30 ? "f" : "g"}/${i}`, merchant: i < 30 ? 6 : 7, ago: ago(i) }, "success");
await expect({ url: "https://full-domain.example/g/next", merchant: 7, payer: payer(4), ago: HOUR }, "no room for this domain");

// Small merchants of one to three routes each.
for (let m = 10; m < 40; m++) {
  for (let i = 0; i <= m % 3; i++) {
    await expect({ url: `https://api.small${m}.example/${WORDS[(m + i) % WORDS.length]}/${i}`, merchant: m, scheme: (m + i) % 2 ? EOA_SCHEME : SCHEME, ago: ago(m * 3 + i), description: `${WORDS[(m + i) % WORDS.length]} data by merchant ${m}` }, "success");
  }
}

state.now = NOW;
const listAll = (p: Record<string, unknown> = {}) => {
  const items: unknown[] = [];
  for (let offset = 0; ; offset += 100) {
    const page = catalog.list({ ...p, limit: 100, offset });
    items.push(...page.items);
    if (offset + 100 >= page.pagination.total) return items;
  }
};
const searches = ["weather", "market price", "waiting", "details", "Both Example", "forecast", "merchant 12", "nothing-matches"];
/** A listing by its key's parts, for the reads whose entries `list` already holds in full. */
const keyOf = (e: unknown) => {
  const { resource, accepts } = e as { resource: string; accepts: { payTo: string }[] };
  return `${resource} ${accepts[0]!.payTo}`;
};
const served = {
  list: listAll(),
  byPayTo: Object.fromEntries([1, 2, 3, 7].map((m) => [merchant(m).address, listAll({ payTo: merchant(m).address }).map(keyOf)])),
  byScheme: Object.fromEntries([EOA_SCHEME, SCHEME].map((scheme) => [scheme, listAll({ scheme }).map(keyOf)])),
  search: Object.fromEntries(searches.map((query) => {
    const { resources, ...rest } = catalog.search({ query, limit: 100 });
    return [query, { ...rest, resources: resources.map(keyOf) }];
  })),
};
catalog.flush();
const written = readFileSync(path, "utf8");
const file = JSON.parse(written) as Record<string, unknown>;
// That release reopens its own file at that time without rewriting it, so whatever the current release changes is its own.
new Catalog(path, () => NOW, null).flush();
if (readFileSync(path, "utf8") !== written) throw new Error(`${pkg.version} rewrites the file it wrote when it reopens it`);
rmSync(dir, { recursive: true, force: true });
writeFileSync(`${args.out}.json`, written);
writeFileSync(`${args.out}.served.json`, `${JSON.stringify({ release: pkg.version, now: NOW, origins: [...origins].sort(), served })}\n`);
console.log(JSON.stringify({
  out: args.out, release: pkg.version, listings: served.list.length, waiting: (file.pending as unknown[]).length,
  origins: origins.size, outcomes: Object.fromEntries(outcomes),
}));

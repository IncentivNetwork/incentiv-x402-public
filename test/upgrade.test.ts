/**
 * Upgrading from v0.2.1 loses nothing. `test/fixtures/catalog-v0.2.1.json` is a `catalog.json` that release's own code
 * wrote after real signed payments filled it to its limits, and `catalog-v0.2.1.served.json` what it served then
 * (both from `scripts/upgrade-fixture.ts`). This release must load that file without trimming or rewriting it, serve
 * the same once origins answer, save it back the same, and let what waited there in at the next payment.
 */
import { mock, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { declareDiscoveryExtension } from "@x402/extensions/bazaar";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { privateKeyToAccount } from "viem/accounts";
import { Catalog, createMerchantListingExtension, type DiscoveryEntry, type ListParams } from "../src/facilitator/catalog.js";
import { DISCOVERY_QUOTA_OVERRIDES } from "../src/facilitator/discovery-config.js";
import { OriginVerifier } from "../src/facilitator/origin-verifier.js";
import { EOA_SCHEME, MAINNET, NETWORK } from "../src/constants.js";

const FIXTURE = new URL("./fixtures/catalog-v0.2.1.json", import.meta.url);
const served = JSON.parse(readFileSync(new URL("./fixtures/catalog-v0.2.1.served.json", import.meta.url), "utf8")) as {
  release: string;
  now: number;
  origins: string[];
  served: {
    list: DiscoveryEntry[];
    byPayTo: Record<string, string[]>;
    byScheme: Record<string, string[]>;
    search: Record<string, { resources: string[]; partialResults: boolean; x402Version: number; pagination: null }>;
  };
};
const saved = JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, unknown> & {
  pending: { key: string; payers: Record<string, number>; paid: string; versions: { entry: DiscoveryEntry }[] }[];
};
const LISTINGS = Object.keys(saved).filter((k) => k !== "pending" && k !== "merchantVerified").length;
const HOUR = 60 * 60_000;
/** The merchants of the fixture, their keys derived as `scripts/upgrade-fixture.ts` derives them. */
const merchant = (i: number) => privateKeyToAccount(`0x${(0x1000 + i).toString(16).padStart(64, "0")}`);
const merchants = new Set(Array.from({ length: 40 }, (_, i) => merchant(i).address.toLowerCase()));
const client = { request: async () => "0x" } as never;
const keyOf = (e: DiscoveryEntry) => `${e.resource} ${e.accepts[0]!.payTo}`;
/**
 * A catalog file with its waiting routes by key. Both releases order them by their last payment when they load, and
 * write them newest first, so their order in the file holds nothing.
 */
const byKey = (file: { pending: { key: string }[] }) => ({ ...file, pending: Object.fromEntries(file.pending.map((row) => [row.key, row])) });

/** The fixture as this release's `catalog.json`, opened at the time it was written, with origins that list its merchants. */
function upgraded(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "x402-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "catalog.json");
  copyFileSync(FIXTURE, path);
  const state = { now: served.now };
  const lines: Record<string, unknown>[] = [];
  const open = () => {
    const catalog = new Catalog(path, () => state.now, (line) => lines.push(line), { quotaOverrides: DISCOVERY_QUOTA_OVERRIDES });
    const verifier = new OriginVerifier(() => 0, async () => new Set(merchants));
    catalog.requireOriginControl(verifier);
    const confirm = async () => {
      for (const origin of served.origins) await verifier.check(origin, true);
    };
    return { catalog, confirm };
  };
  return { path, dir, state, lines, open };
}

function listAll(c: Catalog, p: Omit<ListParams, "limit" | "offset"> = {}) {
  const items: DiscoveryEntry[] = [];
  for (let offset = 0; ; offset += 100) {
    const page = c.list({ ...p, limit: 100, offset });
    items.push(...page.items);
    if (offset + 100 >= page.pagination.total) return items;
  }
}

/** Every read the fixture recorded, as this release answers it. */
function reads(c: Catalog) {
  return {
    list: listAll(c),
    byPayTo: Object.fromEntries(Object.keys(served.served.byPayTo).map((payTo) => [payTo, listAll(c, { payTo }).map(keyOf)])),
    byScheme: Object.fromEntries(Object.keys(served.served.byScheme).map((scheme) => [scheme, listAll(c, { scheme }).map(keyOf)])),
    search: Object.fromEntries(Object.keys(served.served.search).map((query) => {
      const { resources, ...rest } = c.search({ query, limit: 100 });
      return [query, { ...rest, resources: resources.map(keyOf) }];
    })),
  };
}

/** A payment for `url` to merchant `m`, its listing signed at the catalog's time, as the facilitator records it after a settle. */
async function pay(catalog: Catalog, at: number, url: string, m: number, payer: string, description: string) {
  const account = merchant(m);
  const r: PaymentRequirements = { scheme: EOA_SCHEME, network: NETWORK, asset: MAINNET.usdc, amount: "1000", payTo: account.address, maxTimeoutSeconds: 120, extra: {} };
  const ext = declareDiscoveryExtension({ output: { example: { ok: true } } });
  (ext.bazaar as unknown as { info: { input: Record<string, unknown> } }).info.input.method = "GET";
  const resource = { url, description, mimeType: "application/json" };
  const signer = createMerchantListingExtension(account.address, (data) => account.signTypedData(data), new URL(url).origin);
  mock.timers.enable({ apis: ["Date"], now: at });
  let proof;
  try {
    proof = await signer.enrichPaymentRequiredResponse!({}, {
      requirements: [r], resourceInfo: resource, error: "Payment required",
      paymentRequiredResponse: { x402Version: 2, resource, accepts: [r], extensions: { bazaar: ext.bazaar } },
    });
  } finally {
    mock.timers.reset();
  }
  const p = { x402Version: 2, resource, accepted: r, payload: {}, extensions: { bazaar: ext.bazaar, [signer.key]: proof } } as PaymentPayload;
  return catalog.recordVerified(p, r, payer, client);
}

test("the v0.2.1 fixture is that release's catalog at its limits", () => {
  assert.equal(served.release, "0.2.1");
  assert.equal(saved.merchantVerified, true);
  assert.equal(LISTINGS, served.served.list.length, "v0.2.1 served every listing it saved");
  const perPayTo = new Map<string, number>();
  for (const e of served.served.list) perPayTo.set(e.accepts[0]!.payTo, (perPayTo.get(e.accepts[0]!.payTo) ?? 0) + 1);
  assert.equal(Math.max(...perPayTo.values()), 50, "a recipient at the earlier limit of 50");
  assert.ok(saved.pending.length >= 5, "routes that release kept waiting");
  assert.ok(served.served.list.some((e) => e.accepts.length === 2), "a route paid with both schemes");
  assert.ok(served.served.list.some((e) => e.extensions?.["incentiv-listing"]), "a dynamically priced route");
  assert.ok(Object.values(saved).some((row) => (row as { alternatives?: unknown[] }).alternatives?.length === 2), "a route with competing versions");
});

test("0.3.0 loads a v0.2.1 catalog whole: nothing trimmed, rewritten, moved aside or logged", async (t) => {
  const { path, dir, lines, open } = upgraded(t);
  const before = readFileSync(path);
  const { catalog, confirm } = open();
  const stats = catalog.stats();
  assert.equal(stats.entries, LISTINGS);
  assert.equal(stats.waiting, saved.pending.length);
  assert.equal(catalog.list({}).pagination.total, 0, "nothing is served before its origin answers");
  await confirm();
  catalog.flush();
  assert.deepEqual(readFileSync(path), before, "the file is not rewritten");
  assert.deepEqual(lines, [], "no trim, load failure or save is logged");
  assert.deepEqual(readdirSync(dir), ["catalog.json"]);
});

test("once origins answer, 0.3.0 serves what v0.2.1 served: every listing, field and order, filters and searches", async (t) => {
  const { open } = upgraded(t);
  const { catalog, confirm } = open();
  await confirm();
  assert.deepEqual(reads(catalog), served.served);
});

test("0.3.0's first save of a v0.2.1 catalog writes the same catalog, and a restart on it serves the same", async (t) => {
  const { path, open, lines } = upgraded(t);
  const first = open();
  await first.confirm();
  // A save as any change brings, here with nothing changed.
  (first.catalog as unknown as { generation: number }).generation++;
  first.catalog.flush();
  assert.deepEqual(byKey(JSON.parse(readFileSync(path, "utf8"))), byKey(JSON.parse(readFileSync(FIXTURE, "utf8"))), "every listing, payer, score, version and waiting route is written back");
  const second = open();
  await second.confirm();
  assert.deepEqual(reads(second.catalog), served.served);
  assert.equal(second.catalog.stats().waiting, saved.pending.length);
  assert.deepEqual(lines, []);
});

test("routes v0.2.1 kept waiting get in at their next payment under the raised limits, with what they earned", async (t) => {
  const { path, state, open } = upgraded(t);
  const { catalog, confirm } = open();
  await confirm();
  state.now = served.now + HOUR;
  const full = merchant(1).address;
  const listed = (payTo: string) => listAll(catalog, { payTo }).length;
  assert.equal(listed(full), 50);
  // Refused there for the recipient's limit of 50 and the domain's.
  const waiting = [
    { url: "https://api.full-merchant.example/v2/waiting/2", m: 1, reason: "payTo" },
    { url: "https://full-domain.example/g/next", m: 7, reason: "domain" },
  ];
  for (const w of waiting) {
    const row = saved.pending.find((p) => p.key.includes(` ${w.url} `))!;
    assert.ok(row, `${w.url} waited (${w.reason})`);
    const payer = `0x${"d".repeat(40)}`;
    // The same details it waited with, so the payment adds to that version.
    const result = await pay(catalog, state.now, w.url, w.m, payer, row.versions[0]!.entry.description!);
    assert.deepEqual(result, { status: "success" }, w.url);
    catalog.flush();
    const stored = (JSON.parse(readFileSync(path, "utf8")) as Record<string, { payers: Record<string, number>; paid: string }>)[row.key]!;
    assert.deepEqual(stored.payers, { ...row.payers, [payer]: 1 }, "its earlier payers count");
    assert.equal(stored.paid, String(BigInt(row.paid) + 1000n), "and what it was paid");
  }
  assert.equal(listed(full), 51);
  assert.equal(catalog.stats().waiting, saved.pending.length - waiting.length);
  // The other listings are all still there.
  assert.equal(catalog.stats().entries, LISTINGS + waiting.length);
  const now = new Set(listAll(catalog).map(keyOf));
  for (const e of served.served.list) assert.ok(now.has(keyOf(e)), keyOf(e));
});

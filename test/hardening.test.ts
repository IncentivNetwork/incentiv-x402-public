import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type ServerResponse } from "node:http";
import type { request as httpsRequest, RequestOptions } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTcpServer, getDefaultAutoSelectFamily, setDefaultAutoSelectFamily, type AddressInfo, type Socket } from "node:net";
import * as viem from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { PaymentPayload, PaymentRequirements, ResourceServerExtension } from "@x402/core/types";
import { bazaarResourceServerExtension, declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { decodePaymentRequiredHeader, encodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { x402ResourceServer } from "@x402/core/server";
import { paymentMiddleware } from "@x402/express";
import { spawn } from "node:child_process";
import { Worker } from "node:worker_threads";
import express from "express";
import { createFacilitatorApp, rateKey } from "../src/facilitator/app.js";
import { OriginVerifier, domainOf, originOf, parseOriginDocument, readOrigin, resolveOriginEndpoint } from "../src/facilitator/origin-verifier.js";
import { Catalog, CATALOG_LIMITS, QueryTooLongError, createMerchantListingExtension } from "../src/facilitator/catalog.js";
import { CATALOG_SNAPSHOT_TIMEOUT_MS, competitionExceedsBudget } from "../src/facilitator/catalog-snapshot.js";
import { ERC1271_GAS, LISTING_CHECK_MS, LISTING_HEADER_BYTES, LISTING_MAX_PENDING_SIGNATURES, LISTING_SIGN_MS, listingDigest, listingTypedData } from "../src/facilitator/merchant-listing.js";
import { CLAIM_TTL_MS, FileStore, MemoryStore, NONCE_USED_GRACE_MS, RESULT_TTL_MS } from "../src/facilitator/store.js";
import { claimSubmission } from "../src/facilitator/claim-recovery.js";
import { checkPaysRequirements, logMessage, PaymentError, publicMessage } from "../src/decode.js";
import { EOA_SCHEME, IncentivEoaTxFacilitatorScheme, IncentivEoaTxScheme, IncentivUserOpFacilitatorScheme, IncentivUserOpScheme, MAINNET, NETWORK, SCHEME } from "../src/index.js";
import { BundlerRpcError, bundlerRpc, nonceRefusal, USER_AGENT } from "../src/userop.js";
import { encodeAbiParameters, encodeEventTopics, HttpRequestError, RpcRequestError, zeroAddress, type Address, type Hex } from "viem";
import { entryPointAbi, erc20Abi } from "../src/abi.js";


/** Every page of a listing: a recipient can hold more listings than one page shows. */
function listAll(c: Catalog, p: { payTo?: string; type?: string; scheme?: string; network?: string } = {}) {
  const items: ReturnType<Catalog["list"]>["items"] = [];
  for (let offset = 0; ; offset += 100) {
    const page = c.list({ ...p, limit: 100, offset });
    items.push(...page.items);
    if (offset + 100 >= page.pagination.total) return items;
  }
}

const merchant = "0x832166144c59Ed3524878441fa67F91615d2133B";
const req = (payTo = merchant) => ({ scheme: "incentiv-eoa-tx", network: "eip155:24101" as const, asset: MAINNET.usdc, amount: "1", payTo, maxTimeoutSeconds: 120, extra: {} });
const payment: { token: Address; to: Address; amount: bigint } = { token: MAINNET.usdc, to: "0x0000000000000000000000000000000000000001", amount: 1n };
const transferLog = ({ token, to, amount } = payment, from: Address = merchant) => ({
  address: token,
  topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from, to } }),
  data: encodeAbiParameters([{ type: "uint256" }], [amount]),
});
const paidReceipt = { status: "success", logs: [transferLog()] };
const bazaar = () => {
  const ext = declareDiscoveryExtension({ output: { example: { ok: true } } });
  (ext.bazaar as unknown as { info: { input: Record<string, unknown> } }).info.input.method = "GET";
  return ext.bazaar as unknown as Record<string, unknown> & { info: Record<string, unknown> };
};
const payload = (url: string, ext: unknown = bazaar(), payTo = merchant) => ({
  x402Version: 2,
  resource: { url, description: "Weather" },
  accepted: req(payTo),
  payload: {},
  extensions: { bazaar: ext },
});
const addr = (i: number) => `0x${i.toString(16).padStart(40, "0")}`;
/** A port that was free a moment ago: the OS picks it, and it is released for the caller to use. */
const freePort = async () => {
  const probe = createServer();
  await new Promise<void>((ok) => probe.listen(0, "127.0.0.1", ok));
  const { port } = probe.address() as AddressInfo;
  await new Promise((ok) => probe.close(ok));
  return port;
};

test("a payer-supplied JSON schema is never compiled here, and one with regular expressions is not served", () => {
  const c = new Catalog();
  const ext = bazaar();
  // 27 characters: compiling and running the pattern takes seconds, so a regression fails here instead of hanging.
  ext.info.x = "a".repeat(27) + "!";
  ext.schema = { type: "object", properties: { x: { type: "string", pattern: "^(a+)+$" } } };
  const started = Date.now();
  const r = c.record(payload("https://api.example.com/weather", ext) as never, req());
  assert.ok(Date.now() - started < 500, `record took ${Date.now() - started} ms`);
  assert.equal(r.rejectedReason, "the discovery schema may not use regular expressions");
  const pp = bazaar();
  pp.schema = { type: "object", patternProperties: { "^x": { type: "string" } } };
  assert.equal(c.record(payload("https://api.example.com/pp", pp) as never, req()).status, "rejected");
  // A property that happens to be named "pattern" is fine.
  const named = bazaar();
  named.schema = { type: "object", properties: { pattern: { type: "string" } } };
  assert.equal(c.record(payload("https://api.example.com/named", named) as never, req()).status, "success");
});

test("the catalog refuses oversized, malformed and non-http discovery info", () => {
  const c = new Catalog();
  const big = bazaar();
  big.info.padding = "x".repeat(CATALOG_LIMITS.maxExtensionChars);
  assert.match(c.record(payload("https://api.example.com/a", big) as never, req()).rejectedReason ?? "", /characters/);
  assert.equal(c.record(payload("https://api.example.com/b", { info: { input: { type: "http", method: "TRACE" } } }) as never, req()).status, "rejected");
  assert.equal(c.record(payload("https://api.example.com/c", { info: {} }) as never, req()).status, "rejected");
  assert.equal(c.record(payload("ftp://api.example.com/d") as never, req()).status, "rejected");
  assert.equal(c.list({}).pagination.total, 0);
});

test("junk listings sent to a merchant's payTo do not block its new routes, and cannot push out established ones", () => {
  const t0 = Date.parse("2026-11-19T00:00:00Z");
  const c = new Catalog(undefined, () => t0 + 10_000);
  const urls = () => listAll(c, { payTo: merchant }).map((e) => e.resource);
  // The merchant's real route, paid by three customers.
  for (let i = 0; i < 3; i++) c.record(payload("https://api.merchant.example/v1") as never, req(), new Date(t0 + i), addr(100 + i));
  // One attacker address pays the merchant 1 unit, over and over, with junk URLs.
  for (let i = 0; i < CATALOG_LIMITS.maxEntriesPerPayTo + 20; i++) {
    c.record(payload(`https://junk.example/${i}`) as never, req(), new Date(t0 + 1000 + i), addr(1));
  }
  assert.equal(urls().length, CATALOG_LIMITS.maxEntriesPerPayTo);
  assert.ok(urls().includes("https://api.merchant.example/v1"), "the established listing survives the junk");
  // A new real route's first customer ties with the junk, and a tie keeps the incumbent; that payer is remembered,
  // so the second customer gets the route in.
  assert.equal(c.record(payload("https://api.merchant.example/v2") as never, req(), new Date(t0 + 5000), addr(200)).rejectedReason, "no room for this payTo");
  assert.equal(c.record(payload("https://api.merchant.example/v2") as never, req(), new Date(t0 + 5001), addr(201)).status, "success");
  assert.ok(urls().includes("https://api.merchant.example/v2"));
});

test("one junk payment cannot evict a listing with a single repeat customer", () => {
  const t0 = Date.parse("2026-11-19T00:00:00Z");
  const c = new Catalog(undefined, () => t0 + 10_000);
  for (let r = 0; r < CATALOG_LIMITS.maxEntriesPerPayTo; r++) {
    for (let i = 0; i < 100; i++) c.record(payload(`https://api.merchant.example/r${r}`) as never, req(), new Date(t0 + i), addr(1000 + r));
  }
  for (let j = 0; j < CATALOG_LIMITS.maxEntriesPerPayTo; j++) {
    assert.equal(c.record(payload(`https://junk.example/${j}`) as never, req(), new Date(t0 + 1000 + j), addr(1)).status, "rejected");
  }
  // Repeat payments by one junk payer stop counting at maxPaymentsPerPayer, which only ties.
  for (let i = 0; i < 10; i++) c.record(payload("https://junk.example/0") as never, req(), new Date(t0 + 2000 + i), addr(1));
  assert.equal(listAll(c, { payTo: merchant }).filter((e) => e.resource.includes("junk")).length, 0);
});

test("a payTo filled with junk admits the merchant's new route once it has more customers than the junk has payments", () => {
  const t0 = Date.parse("2026-11-19T00:00:00Z");
  const c = new Catalog(undefined, () => t0 + 10_000);
  // 50 junk routes, each paid by two attacker addresses.
  for (let j = 0; j < CATALOG_LIMITS.maxEntriesPerPayTo; j++) {
    for (const p of [1, 2]) c.record(payload(`https://junk.example/${j}`) as never, req(), new Date(t0 + j), addr(p));
  }
  const results = [0, 1, 2].map((i) => c.record(payload("https://api.merchant.example/new") as never, req(), new Date(t0 + 1000 + i), addr(300 + i)).status);
  assert.deepEqual(results, ["rejected", "rejected", "success"]);
  // The refused payers are forgotten after staleMs without a payment.
  const d = new Catalog(undefined, () => t0);
  for (let j = 0; j < CATALOG_LIMITS.maxEntriesPerPayTo; j++) {
    for (const p of [1, 2]) d.record(payload(`https://junk.example/${j}`) as never, req(), new Date(t0 + j), addr(p));
  }
  d.record(payload("https://api.merchant.example/new") as never, req(), new Date(t0 + 1000), addr(300));
  d.record(payload("https://api.merchant.example/new") as never, req(), new Date(t0 + 1001), addr(301));
  const late = t0 + CATALOG_LIMITS.staleMs + 2000;
  for (let j = 0; j < CATALOG_LIMITS.maxEntriesPerPayTo; j++) d.record(payload(`https://junk.example/${j}`) as never, req(), new Date(late - 1000 + j), addr(1));
  assert.equal(d.record(payload("https://api.merchant.example/new") as never, req(), new Date(late), addr(302)).status, "rejected");
});

test("a full payTo of established listings refuses a one-payment newcomer, unless the weakest has gone stale", () => {
  const t0 = Date.parse("2026-11-19T00:00:00Z");
  let clock = t0;
  const c = new Catalog(undefined, () => clock);
  for (let r = 0; r < CATALOG_LIMITS.maxEntriesPerPayTo; r++) {
    for (let p = 0; p < 3; p++) c.record(payload(`https://api.merchant.example/r${r}`) as never, req(), new Date(t0), addr(1000 + p));
  }
  const junk = c.record(payload("https://junk.example/x") as never, req(), new Date(t0 + 1), addr(1));
  assert.equal(junk.status, "rejected");
  assert.equal(junk.rejectedReason, "no room for this payTo");
  assert.equal(c.list({ payTo: merchant, limit: 100 }).pagination.total, CATALOG_LIMITS.maxEntriesPerPayTo);
  assert.ok(!listAll(c, { payTo: merchant }).some((e) => e.resource.includes("junk")));

  clock = t0 + CATALOG_LIMITS.staleMs + 1;
  assert.equal(c.record(payload("https://api.merchant.example/new") as never, req(), new Date(clock), addr(2)).status, "success", "a stale entry makes way");
});

test("self-payments add a listing but no strength", () => {
  const t0 = Date.parse("2026-11-19T00:00:00Z");
  const c = new Catalog(undefined, () => t0);
  for (let r = 0; r < CATALOG_LIMITS.maxEntriesPerPayTo; r++) c.record(payload(`https://api.merchant.example/r${r}`) as never, req(), new Date(t0), addr(1000 + r));
  // The merchant paying itself many times does not make a listing stronger than one paid by a customer.
  for (let i = 0; i < 10; i++) c.record(payload("https://api.merchant.example/self") as never, req(), new Date(t0 + 1), merchant);
  assert.ok(!listAll(c, { payTo: merchant }).some((e) => e.resource.endsWith("/self")));
});

test("one-off payments to fresh addresses cannot wipe a full catalog's established listings", () => {
  const t0 = Date.parse("2026-11-19T00:00:00Z");
  let clock = t0 + 10_000;
  const c = new Catalog(undefined, () => clock);
  // A real merchant, paid by two customers.
  c.record(payload("https://api.merchant.example/v1") as never, req(), new Date(t0), addr(500_001));
  c.record(payload("https://api.merchant.example/v1") as never, req(), new Date(t0 + 1), addr(500_002));
  // An attacker fills the catalog and keeps going, each entry paid once, to a fresh address.
  for (let i = 0; i < CATALOG_LIMITS.maxEntries + 500; i++) {
    c.record(payload(`https://junk.example/${i}`, bazaar(), addr(i + 1)) as never, req(addr(i + 1)), new Date(t0 + 1000 + i), addr(900_000));
  }
  assert.equal(c.list({}).pagination.total, CATALOG_LIMITS.maxEntries);
  assert.equal(c.list({ payTo: merchant }).pagination.total, 1, "the established merchant listing survives");

  // Thirty days later, everything unpaid since has expired.
  clock = t0 + CATALOG_LIMITS.maxAgeMs + 10_000;
  c.record(payload("https://api.new.example/x", bazaar(), addr(999_999)) as never, req(addr(999_999)), new Date(clock), addr(3));
  assert.equal(c.list({}).pagination.total, 1);
});

test("a malformed declaration an earlier version accepted is dropped on load instead of stopping startup", () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-p1-"));
  const path = join(dir, "catalog.json");
  const now = Date.parse("2026-11-19T00:00:00Z");
  const r = "https://api.example.com/x";
  const hostile = { schema: {}, info: { input: { type: "http", method: "GET", bodyType: { toString: null } } } };
  const good = "https://api.example.com/good";
  writeFileSync(path, JSON.stringify({
    [`GET ${r} eip155:24101 ${merchant.toLowerCase()}`]: { resource: r, type: "http", x402Version: 2, accepts: [req()], lastUpdated: new Date(now).toISOString(), extensions: { bazaar: hostile } },
    [`GET ${good} eip155:24101 ${merchant.toLowerCase()}`]: { resource: good, type: "http", x402Version: 2, accepts: [req()], lastUpdated: new Date(now).toISOString(), extensions: { bazaar: bazaar() } },
  }));
  const c = new Catalog(path, () => now);
  assert.deepEqual(c.list({}).items.map((e) => e.resource), [good]);
  assert.equal(Object.keys(JSON.parse(readFileSync(path, "utf8"))).length, 1, "the cleaned file is saved");
  // The same declaration in a new payment is rejected, not thrown.
  assert.equal(c.record(payload(r, hostile) as never, req(), undefined, addr(1)).status, "rejected");
});

test("a catalog file over the limits, or with path-only resources, is trimmed on load", () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-trim-"));
  const path = join(dir, "catalog.json");
  const now = Date.parse("2026-11-19T00:00:00Z");
  const file: Record<string, unknown> = {};
  const entry = (resource: string, payTo: string, at: number, payments?: number) => ({
    resource, type: "http", x402Version: 2, accepts: [req(payTo)], lastUpdated: new Date(at).toISOString(), ...(payments ? { payments } : {}),
  });
  for (let i = 0; i < CATALOG_LIMITS.maxEntries + 100; i++) {
    const r = `https://junk.example/${i}`;
    file[`GET ${r} eip155:24101 ${addr(i + 1)}`] = entry(r, addr(i + 1), now - i);
  }
  for (let i = 0; i < CATALOG_LIMITS.maxEntriesPerPayTo + 5; i++) {
    const r = `https://api.merchant.example/${i}`;
    file[`GET ${r} eip155:24101 ${merchant.toLowerCase()}`] = entry(r, merchant, now, 5);
  }
  file[`GET /weather/:city eip155:24101 ${merchant.toLowerCase()}`] = entry("/weather/:city", merchant, now, 9);
  file[`GET https://old.example/ eip155:24101 ${addr(7)}`] = entry("https://old.example/", addr(7), now - CATALOG_LIMITS.maxAgeMs - 1);
  writeFileSync(path, JSON.stringify(file));

  const c = new Catalog(path, () => now);
  assert.equal(c.list({}).pagination.total, CATALOG_LIMITS.maxEntries);
  assert.equal(c.list({ payTo: merchant }).pagination.total, CATALOG_LIMITS.maxEntriesPerPayTo, "the per-payTo cap holds, and the strongest are kept");
  assert.ok(!listAll(c, { payTo: merchant }).some((e) => e.resource.startsWith("/")), "path-only resources are dropped");
  assert.ok(!("payments" in c.list({}).items[0]!), "the payment count is not served");
  assert.equal(Object.keys(JSON.parse(readFileSync(path, "utf8"))).length, CATALOG_LIMITS.maxEntries, "the trimmed file is saved");
});

test("catalog writes happen in the background and flush() writes whatever is pending", async () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-save-"));
  const path = join(dir, "catalog.json");
  const c = new Catalog(path);
  c.record(payload("https://api.example.com/a") as never, req());
  assert.ok(!existsSync(path), "nothing is written synchronously on record");
  c.flush();
  assert.equal(Object.keys(JSON.parse(readFileSync(path, "utf8"))).length, 1);
  c.record(payload("https://api.example.com/b") as never, req());
  c.flush();
  const reloaded = new Catalog(path);
  assert.equal(reloaded.list({}).pagination.total, 2);
});

test("an older catalog worker snapshot cannot overwrite a synchronous flush", async (t) => {
  const { path, open } = catalogOnDisk(t, "x402-save-generation-");
  const catalog = open(Date.now);
  catalog.record(payload("https://api.example.com/first") as never, req());
  const background = (catalog as unknown as { writeInBackground(): Promise<void> }).writeInBackground();
  catalog.record(payload("https://api.example.com/second") as never, req());
  catalog.flush();
  await background;
  assert.equal(Object.keys(JSON.parse(readFileSync(path, "utf8"))).length, 2);
});

test("a background save writes the payers each route had when the save started", async (t) => {
  const { path, open } = catalogOnDisk(t, "x402-save-payers-", { maxEntriesPerPayTo: 33 });
  const catalog = open(Date.now);
  // The 33rd listing goes to the worker in a later batch than the first 32, and the waiting route after them.
  const url = (i: number) => `https://api.example.com/${i}`;
  for (let i = 0; i < 33; i++) catalog.record(payload(url(i)) as never, { ...req(), amount: "10" }, undefined, addr(1));
  const waiting = "https://api.example.com/waiting";
  assert.equal(catalog.record(payload(waiting) as never, req(), undefined, addr(1)).status, "rejected");
  const background = (catalog as unknown as { writeInBackground(): Promise<void> }).writeInBackground();
  // Paid while the snapshot is still being sent to the worker.
  assert.equal(catalog.record(payload(url(32)) as never, { ...req(), amount: "10" }, undefined, addr(2)).status, "success");
  assert.equal(catalog.record(payload(waiting) as never, req(), undefined, addr(2)).status, "rejected");
  await background;
  const saved = JSON.parse(readFileSync(path, "utf8"));
  const [, listed] = Object.entries(saved).find(([key]) => key.startsWith(`GET ${url(32)} `))!;
  assert.deepEqual((listed as { payers: unknown }).payers, { [addr(1)]: 1 });
  assert.deepEqual(saved.pending[0].payers, { [addr(1)]: 1 });
});

test("the whole entry has a size budget, and only the known requirements fields are listed", () => {
  const c = new Catalog();
  // Each field within its own limit, but a long URL, icon, description and extension together are over budget.
  const ext = bazaar();
  ext.info.pad = "x".repeat(CATALOG_LIMITS.maxExtensionChars - JSON.stringify(ext).length - 20);
  const big = payload(`https://api.example.com/${"p".repeat(2_000)}`, ext) as unknown as { resource: Record<string, unknown> };
  big.resource.description = "W".repeat(CATALOG_LIMITS.maxDescriptionChars);
  big.resource.iconUrl = `https://img.example.com/${"i".repeat(2_000)}.png`;
  const r = c.record(big as never, req());
  assert.equal(r.status, "rejected");
  assert.match(r.rejectedReason ?? "", /over/);
  // extra keeps only what a scheme defines, so it cannot bloat or mislabel a listing.
  const bloated = { ...req(), extra: { pad: "x".repeat(CATALOG_LIMITS.maxEntryChars) } };
  assert.equal(c.record(payload("https://api.example.com/padded") as never, bloated as never).status, "success");
  assert.ok(!("extra" in c.list({}).items.find((i) => i.resource.endsWith("/padded"))!.accepts[0]!), "an incentiv-eoa-tx listing has no extra");
  const extraField = { ...req(), junk: "y".repeat(100) };
  assert.equal(c.record(payload("https://api.example.com/ok") as never, extraField as never).status, "success");
  assert.ok(!("junk" in c.list({}).items.find((i) => i.resource.endsWith("/ok"))!.accepts[0]!), "unknown requirements fields are dropped");
});

test("entries loaded from an earlier version go through the current rules, and the file is rewritten", () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-legacy-"));
  const path = join(dir, "catalog.json");
  const now = Date.parse("2026-11-19T00:00:00Z");
  const r = "https://api.example.com/weather";
  const legacy = {
    resource: r, type: "http", x402Version: 2, accepts: [req()], lastUpdated: new Date(now).toISOString(),
    description: "d".repeat(CATALOG_LIMITS.maxDescriptionChars + 1),
    extensions: { bazaar: bazaar(), other: { secret: "kept by the old writer" } },
  };
  writeFileSync(path, JSON.stringify({ [`GET ${r} eip155:24101 ${merchant.toLowerCase()}`]: legacy }));
  const item = new Catalog(path, () => now).list({}).items[0]!;
  assert.deepEqual(Object.keys(item.extensions ?? {}), ["bazaar"], "non-Bazaar extensions are dropped");
  assert.equal(item.description, undefined, "an over-long description is dropped");
  const saved = Object.values(JSON.parse(readFileSync(path, "utf8")) as Record<string, { extensions: object }>)[0]!;
  assert.deepEqual(Object.keys(saved.extensions), ["bazaar"], "the file is rewritten even though the entry count is unchanged");
});

test("expiry applies below capacity, on reads, and before choosing which entry makes way", () => {
  const t0 = Date.parse("2026-11-19T00:00:00Z");
  let clock = t0;
  const c = new Catalog(undefined, () => clock);
  c.record(payload("https://api.example.com/old") as never, req());
  assert.equal(c.list({}).pagination.total, 1);
  clock = t0 + CATALOG_LIMITS.maxAgeMs + 1;
  assert.equal(c.list({}).pagination.total, 0, "a stale entry is not listed");
  assert.equal(c.search({ query: "" }).resources.length, 0, "or found");
  // search() expires on its own, without a list() first.
  clock = t0;
  const s = new Catalog(undefined, () => clock);
  s.record(payload("https://api.example.com/old") as never, req());
  clock = t0 + CATALOG_LIMITS.maxAgeMs + 1;
  assert.equal(s.search({ query: "" }).resources.length, 0, "search expires entries itself");

  // A once-popular route that expired must not push out a recent one at the per-payTo cap.
  clock = t0;
  const d = new Catalog(undefined, () => clock);
  for (let i = 0; i < 10; i++) d.record(payload("https://api.example.com/popular") as never, req());
  for (let i = 0; i < CATALOG_LIMITS.maxEntriesPerPayTo - 1; i++) d.record(payload(`https://api.example.com/r${i}`) as never, req(), new Date(t0 + CATALOG_LIMITS.maxAgeMs));
  clock = t0 + CATALOG_LIMITS.maxAgeMs + 1;
  d.record(payload("https://api.example.com/new") as never, req());
  const urls = listAll(d, { payTo: merchant }).map((e) => e.resource);
  assert.ok(!urls.includes("https://api.example.com/popular"));
  assert.ok(urls.includes("https://api.example.com/new"));
  assert.equal(urls.length, CATALOG_LIMITS.maxEntriesPerPayTo);
});

test("a background write that finishes after a newer flush never replaces it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-race-"));
  const path = join(dir, "catalog.json");
  const c = new Catalog(path);
  c.record(payload("https://api.example.com/a") as never, req());
  // The background writer takes its snapshot (A only) synchronously, then awaits the disk.
  const pending = (c as unknown as { writeInBackground(): Promise<void> }).writeInBackground();
  // Meanwhile B is recorded and the shutdown flush writes A and B.
  c.record(payload("https://api.example.com/b") as never, req());
  c.flush();
  assert.equal(Object.keys(JSON.parse(readFileSync(path, "utf8"))).length, 2);
  // The older A-only snapshot finishes last and must not replace the file.
  await pending;
  assert.equal(Object.keys(JSON.parse(readFileSync(path, "utf8"))).length, 2, "the older snapshot replaced the newer file");
});

test("legacy MCP declarations are not kept as http listings", () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-mcp-"));
  const path = join(dir, "catalog.json");
  const now = Date.parse("2026-11-19T00:00:00Z");
  const r = "https://api.example.com/mcp";
  const mcp = { info: { input: { type: "mcp", toolName: "weather", inputSchema: { type: "object" } } }, schema: {} };
  const entry = { resource: r, type: "http", x402Version: 2, accepts: [req()], lastUpdated: new Date(now).toISOString(), extensions: { bazaar: mcp } };
  writeFileSync(path, JSON.stringify({ [`GET ${r} eip155:24101 ${merchant.toLowerCase()}`]: entry }));
  assert.equal(new Catalog(path, () => now).list({}).pagination.total, 0);
  // And a new payment that declares one is refused.
  const rec = new Catalog().record(payload(r, mcp) as never, req());
  assert.equal(rec.rejectedReason, "only http resources are cataloged");
});

test("description and mimeType cannot carry control characters or bidi overrides", () => {
  const c = new Catalog();
  const ext = bazaar();
  const p = payload("https://api.example.com/x", ext) as unknown as { resource: { description: string; mimeType: string } };
  p.resource.description = "ok\u0000\u001b[31m\u202Eevil";
  p.resource.mimeType = "application/json\r\nX-Injected: 1";
  assert.equal(c.record(p as never, req()).status, "success");
  const item = c.list({}).items[0]!;
  assert.equal(item.description, undefined);
  assert.equal(item.mimeType, undefined);
  const q = payload("https://api.example.com/y", bazaar()) as unknown as { resource: { description: string; mimeType: string } };
  q.resource.description = "Two\nlines";
  q.resource.mimeType = "application/json; charset=utf-8";
  c.record(q as never, req());
  const ok = c.list({}).items.find((e) => e.resource.endsWith("/y"))!;
  assert.equal(ok.description, "Two lines");
  assert.equal(ok.mimeType, "application/json; charset=utf-8");
});

test("an unreadable catalog file is moved aside and the catalog starts empty", () => {
  for (const content of ["{\"truncated", "null", "[]"]) {
    const dir = mkdtempSync(join(tmpdir(), "x402-corrupt-"));
    const path = join(dir, "catalog.json");
    writeFileSync(path, content);
    const logged: Record<string, unknown>[] = [];
    const c = new Catalog(path, Date.now, (l) => logged.push(l));
    assert.equal(c.list({}).pagination.total, 0);
    const aside = readdirSync(dir).filter((f) => f.startsWith("catalog.json.corrupt-"));
    assert.equal(aside.length, 1);
    assert.equal(readFileSync(join(dir, aside[0]!), "utf8"), content);
    assert.ok(logged.some((l) => l.event === "catalog_load_failed" && l.movedTo === join(dir, aside[0]!)));
  }
  // A second bad file does not replace the first.
  const dir = mkdtempSync(join(tmpdir(), "x402-corrupt2-"));
  const path = join(dir, "catalog.json");
  writeFileSync(path, "first");
  new Catalog(path, () => 1_000, () => {});
  writeFileSync(path, "second");
  new Catalog(path, () => 2_000, () => {});
  assert.equal(readdirSync(dir).filter((f) => f.includes(".corrupt-")).length, 2);
});

test("a stored date that is not ISO is dropped, and one in the future is brought back to now", () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-date-"));
  const path = join(dir, "catalog.json");
  const now = Date.parse("2026-11-19T00:00:00Z");
  const entry = (resource: string, lastUpdated: string) => ({ resource, type: "http", x402Version: 2, accepts: [req()], lastUpdated });
  const k = (r: string) => `GET ${r} eip155:24101 ${merchant.toLowerCase()}`;
  writeFileSync(path, JSON.stringify({
    [k("https://a.example/")]: entry("https://a.example/", "zzzz"),
    [k("https://b.example/")]: entry("https://b.example/", "9999-01-01T00:00:00.000Z"),
  }));
  const items = new Catalog(path, () => now).list({}).items;
  assert.deepEqual(items.map((e) => [e.resource, e.lastUpdated]), [["https://b.example/", new Date(now).toISOString()]]);
});

test("payers are stored as counts, and the earlier list of addresses still loads", () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-payers-"));
  const path = join(dir, "catalog.json");
  const now = Date.parse("2026-11-19T00:00:00Z");
  const r = "https://api.example.com/x";
  const key = `GET ${r} eip155:24101 ${merchant.toLowerCase()}`;
  writeFileSync(path, JSON.stringify({ [key]: { resource: r, type: "http", x402Version: 2, accepts: [req()], lastUpdated: new Date(now).toISOString(), payers: [addr(1), addr(2), "junk"] } }));
  const c = new Catalog(path, () => now);
  const strength = () => (c as unknown as { strength(k: string): number }).strength(key);
  assert.equal(strength(), 2);
  for (let i = 0; i < 10; i++) c.record(payload(r) as never, req(), new Date(now), addr(1));
  assert.equal(strength(), 1 + CATALOG_LIMITS.maxPaymentsPerPayer);
  c.flush();
  const saved = Object.values(JSON.parse(readFileSync(path, "utf8")) as Record<string, { payers: Record<string, number> }>)[0]!;
  assert.deepEqual(saved.payers, { [addr(1)]: CATALOG_LIMITS.maxPaymentsPerPayer, [addr(2)]: 1 });
});

test("the facilitators settle USDC payments of at least one atomic unit only", async () => {
  const eoa = new IncentivEoaTxFacilitatorScheme();
  const userop = new IncentivUserOpFacilitatorScheme();
  const base = { ...req(), extra: { entryPoint: MAINNET.entryPoint } };
  const verify = (s: { verify: (p: never, r: never) => Promise<{ invalidReason?: string }> }, r: Record<string, unknown>, scheme: string) =>
    s.verify({ x402Version: 2, accepted: { ...r, scheme }, payload: {} } as never, { ...r, scheme } as never);
  for (const [s, scheme] of [[eoa, "incentiv-eoa-tx"], [userop, "incentiv-userop"]] as const) {
    assert.equal((await verify(s, { ...base, amount: "0" }, scheme)).invalidReason, "invalid_payment_requirements");
    assert.equal((await verify(s, { ...base, amount: "-1" }, scheme)).invalidReason, "invalid_payment_requirements");
    assert.equal((await verify(s, { ...base, asset: "0x0000000000000000000000000000000000000001" }, scheme)).invalidReason, "asset_mismatch");
  }
});

test("the original error behind a sanitized refusal is logged, with URLs cut to their host", () => {
  const logged: Record<string, unknown>[] = [];
  const s = new IncentivEoaTxFacilitatorScheme({ log: (l) => logged.push(l) });
  const cause = new Error("HTTP request failed.\nURL: https://rpc.example/v2/SECRETKEY?x=1\nDetails: rate limited");
  const r = (s as unknown as { invalid(e: unknown): { invalidMessage?: string } }).invalid(new PaymentError("transfer_gate_unavailable", publicMessage(cause), cause));
  assert.equal(r.invalidMessage, "HTTP request failed.");
  const line = String(logged.find((l) => l.event === "payment_error")?.error);
  assert.ok(line.includes("rate limited") && line.includes("https://rpc.example/…"), line);
  assert.ok(!line.includes("SECRETKEY"), "the API key does not reach the log");
  assert.equal(logMessage(new Error("see wss://node.example/ws/KEY now")), "see wss://node.example/… now");
});

test("logMessage drops credentials written into a URL", () => {
  assert.equal(logMessage(new Error("URL: https://user:SECRET@rpc.example/v2/KEY")), "URL: https://rpc.example/…");
  assert.equal(logMessage(new Error("at https://:token@rpc.example")), "at https://rpc.example/…");
  assert.equal(logMessage(new Error("https://user:SEC@RETPASS@rpc.example/v2/KEY")), "https://rpc.example/…", "an unencoded @ in the password");
  assert.equal(logMessage(new Error("mail a@b.example via https://rpc.example/x?k=1")), "mail a@b.example via https://rpc.example/…");
  assert.equal(logMessage(new Error("at http://[2001:db8::1]:8545/v2/SECRETKEY")), "at http://[2001:db8::1]:8545/…", "an IPv6 host");
  assert.equal(logMessage(new Error("https://rpc.example/v2/SECRET]KEYTAIL x")), "https://rpc.example/… x", "a ] in the path");
  assert.equal(logMessage(new Error("(https://rpc.example/v2/SECRET)KEYTAIL)")), "(https://rpc.example/…", "a ) in the path");
  assert.equal(logMessage(new Error("bad http://[::1/KEY x")), "bad http://<url> x", "an unparsable URL is replaced whole");
  assert.equal(logMessage(new Error("https://rpc.example/v2/SEC'RETTAIL x")), "https://rpc.example/… x", "an apostrophe in the path");
  assert.equal(logMessage(new Error("https://rpc.example/v2/SEC`RETTAIL x")), "https://rpc.example/… x", "a backtick in the path");
  assert.equal(
    logMessage(new Error('{"url":"https://b.example/KEY","code":-32602,"message":"AA21 didn\'t pay prefund"}')),
    '{"url":"https://b.example/…","code":-32602,"message":"AA21 didn\'t pay prefund"}',
    "a URL inside JSON keeps the fields after it",
  );
});

test("logMessage never throws, and cuts URLs from a message that is not a string", () => {
  const hidden = new Error("hidden");
  Object.defineProperty(hidden, "message", {
    get() {
      throw new Error("no message");
    },
  });
  const noText = {
    toString() {
      throw new Error("no text");
    },
  };
  assert.equal(logMessage(Object.create(null)), "unprintable error", "an object with no prototype");
  assert.equal(logMessage(noText), "unprintable error", "a toString that throws");
  assert.equal(logMessage(hidden), "unprintable error", "a message getter that throws");
  assert.equal(logMessage(Object.assign(new Error(), { message: 42 })), "42", "a message that is not a string");
  assert.equal(
    logMessage(Object.assign(new Error(), { message: { toString: () => "at https://rpc.example/v2/KEY" } })),
    "at https://rpc.example/…",
    "a URL in a message that is not a string",
  );
});

test("a malformed asset is asset_mismatch, not an internal error", async () => {
  const s = new IncentivEoaTxFacilitatorScheme();
  const r = { ...req(), asset: "usdc" };
  const v = await s.verify({ x402Version: 2, accepted: r, payload: {} } as never, r as never);
  assert.equal(v.invalidReason, "asset_mismatch");
});

test("a store write that fails is rolled back, so memory never holds what the file does not", () => {
  class FlakyStore extends MemoryStore {
    failing = false;
    protected override save() {
      if (this.failing) throw new Error("ENOSPC: no space left on device");
    }
  }
  const s = new FlakyStore();
  s.claim("0xAA");
  s.failing = true;
  assert.throws(() => s.set("0xaa", { success: true } as never), /ENOSPC/);
  assert.equal(s.get("0xaa"), undefined, "the result is not kept");
  assert.ok(s.isClaimed("0xaa"), "the claim is kept, so a resend can record it later");
  assert.throws(() => s.claim("0xbb"), /ENOSPC/);
  assert.ok(!s.isClaimed("0xbb"));
  assert.throws(() => s.release("0xaa"), /ENOSPC/);
  assert.ok(s.isClaimed("0xaa"));
  // Overwriting a result that fails to save restores the earlier one.
  s.failing = false;
  s.set("0xcc", { success: false, errorReason: "first" } as never);
  s.failing = true;
  assert.throws(() => s.set("0xcc", { success: true } as never), /ENOSPC/);
  assert.equal(s.get("0xcc")?.errorReason, "first");
});

test("a success is reported only once it is recorded; a resend reports it once storage works", async () => {
  class FlakyStore extends MemoryStore {
    failing = true;
    protected override save() {
      if (this.failing) throw new Error("EROFS: read-only file system");
    }
  }
  const store = new FlakyStore();
  store.failing = false;
  const hash = `0x${"ab".repeat(32)}`;
  store.claim(hash);
  store.failing = true;
  const logged: Record<string, unknown>[] = [];
  const s = new IncentivEoaTxFacilitatorScheme({ store, log: (l) => logged.push(l) });
  // The transaction is on chain, submitted by this facilitator (it holds the claim).
  (s as unknown as { chain: unknown }).chain = { client: { getTransactionReceipt: async () => paidReceipt } };
  const d = { txHash: hash, sender: merchant, ...payment };
  const settleOnce = (s as unknown as { settleOnce(d: unknown, r: unknown): Promise<{ success: boolean; errorReason?: string }> }).settleOnce.bind(s);
  const first = await settleOnce(d, req());
  assert.equal(first.success, false);
  assert.equal(first.errorReason, "settle_unrecorded");
  assert.ok(logged.some((l) => l.event === "store_error"));
  store.failing = false;
  assert.equal((await settleOnce(d, req())).success, true, "the resend records and reports it");
  assert.equal(store.get(hash)?.success, true);
});

test("a resend whose claim cannot be written sends nothing and still reports the earlier copy, in both schemes", async () => {
  class FailingStore extends MemoryStore {
    failing = false;
    failed = 0;
    protected override save() {
      if (!this.failing) return;
      this.failed++;
      throw new Error("EIO: i/o error");
    }
  }
  // EOA transfers. The copy an earlier settle submitted shows up only after the resend tried to write its claim.
  const store = new FailingStore();
  const d = { txHash: `0x${"b1".repeat(32)}`, sender: merchant, ...payment };
  store.claimForSubmission(d.txHash);
  store.failing = true;
  const e = new IncentivEoaTxFacilitatorScheme({ store, log: () => {}, settleTimeoutMs: 10_000, pollIntervalMs: 5 });
  let sent = false;
  Object.assign(e, {
    chain: { client: {
      getTransactionReceipt: async () => { if (store.failed === 0) throw new Error("not found"); return paidReceipt; },
      sendRawTransaction: async () => { sent = true; },
    } },
    checkDeadline: () => {},
    checkChain: async () => {},
  });
  const settleOnce = (e as unknown as { settleOnce(d: unknown, r: unknown): Promise<{ success: boolean; errorReason?: string }> }).settleOnce.bind(e);
  assert.equal((await settleOnce(d, req())).errorReason, "settle_unrecorded", "not store_unavailable: it was submitted before");
  assert.ok(!sent, "the payment is not sent again on a claim the store could not write");

  // User operations.
  const opStore = new FailingStore();
  opStore.claimForSubmission(opHash);
  opStore.failing = true;
  const bundler = await fakeBundler((method: string) =>
    method === "eth_getUserOperationReceipt" && opStore.failed > 0 ? { success: true, receipt: { transactionHash: `0x${"11".repeat(32)}` } } : null);
  try {
    const s = userOpScheme(opStore, bundler.url);
    Object.assign(s, { settleTimeoutMs: 10_000, pollIntervalMs: 5 });
    assert.equal((await s.settle(opPayload as never, req() as never)).errorReason, "settle_unrecorded");
    assert.ok(!bundler.methods.includes("eth_sendUserOperation"));
  } finally {
    bundler.close();
  }
});

test("an entry that expired starts again from no payers", () => {
  const t0 = Date.parse("2026-11-19T00:00:00Z");
  let clock = t0;
  const c = new Catalog(undefined, () => clock);
  for (let i = 0; i < 5; i++) c.record(payload("https://api.example.com/x") as never, req(), undefined, addr(10 + i));
  const strength = () => (c as unknown as { strength(k: string): number }).strength(`GET https://api.example.com/x eip155:24101 ${merchant.toLowerCase()}`);
  assert.equal(strength(), 5);
  clock = t0 + CATALOG_LIMITS.maxAgeMs + 1;
  c.record(payload("https://api.example.com/x") as never, req(), undefined, addr(99));
  assert.equal(strength(), 1);
});

test("temporary files left by an interrupted write are removed on startup", () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-tmp-"));
  const path = join(dir, "catalog.json");
  writeFileSync(`${path}.7.tmp`, "{}");
  writeFileSync(`${path}.sync.tmp`, "{}");
  writeFileSync(join(dir, "other.tmp"), "{}");
  new Catalog(path);
  assert.ok(!existsSync(`${path}.7.tmp`) && !existsSync(`${path}.sync.tmp`));
  assert.ok(existsSync(join(dir, "other.tmp")), "unrelated files are left alone");
});

test("search refuses long queries", () => {
  const c = new Catalog();
  c.record(payload("https://api.example.com/weather") as never, req());
  assert.equal(c.search({ query: "weather api" }).resources.length, 1);
  assert.throws(() => c.search({ query: "a ".repeat(CATALOG_LIMITS.maxQueryWords + 1) }), QueryTooLongError);
  assert.throws(() => c.search({ query: "a".repeat(CATALOG_LIMITS.maxQueryChars + 1) }), QueryTooLongError);
});

test("publicMessage keeps one line and removes URLs", () => {
  const e = new Error("HTTP request failed.\n\nURL: https://rpc.example/v2/SECRETKEY\nRequest body: {}");
  assert.equal(publicMessage(e), "HTTP request failed.");
  assert.equal(publicMessage(new Error("failed at https://rpc.example/v2/SECRETKEY now")), "failed at <url> now");
  assert.equal(publicMessage(Object.assign(new Error("long\ndetails"), { shortMessage: "short" })), "short");
  // viem puts a revert reason on the second line of shortMessage.
  const revert = Object.assign(new Error("x"), { shortMessage: 'The contract function "checkApproval" reverted with the following reason:\npaused' });
  assert.equal(publicMessage(revert), 'The contract function "checkApproval" reverted with the following reason: paused');
});

async function serve(app: import("express").Express) {
  const server = app.listen(0);
  await new Promise<void>((ok) => server.once("listening", () => ok()));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>((ok) => server.close(() => ok())) };
}

test("a catalog failure never turns a successful settle into an error, and errors carry no internals", async () => {
  const catalog = new Catalog();
  catalog.recordVerified = async () => {
    throw new Error("disk full at /data/catalog.json");
  };
  const logged: Record<string, unknown>[] = [];
  const { app, eoaScheme } = createFacilitatorApp({ discovery: true, catalog, discoveryPerMinute: 2, log: (l) => logged.push(l) });
  const settled = { success: true, payer: merchant, transaction: "0x01", network: "eip155:24101", amount: "1" };
  eoaScheme.settle = async () => settled as never;
  const { base, close } = await serve(app);
  try {
    const post = (path: string, body: string) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body });
    const p = payload("https://api.example.com/weather");
    const r = await post("/settle", JSON.stringify({ paymentPayload: p, paymentRequirements: req() }));
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), settled);
    const ext = JSON.parse(Buffer.from(r.headers.get("extension-responses") ?? "", "base64").toString()) as { bazaar: { status: string; rejectedReason: string } };
    assert.equal(ext.bazaar.status, "rejected");
    assert.ok(!ext.bazaar.rejectedReason.includes("/data"), "the catalog error is not sent to the merchant");
    assert.ok(logged.some((l) => l.event === "catalog_error"));

    // A rejection built from payer input must not grow the header: the reason is fixed and short.
    const hostile = bazaar();
    (hostile.info as { input: Record<string, unknown> }).input.method = "X".repeat(3_000);
    catalog.recordVerified = Catalog.prototype.recordVerified.bind(catalog);
    const r2 = await post("/settle", JSON.stringify({ paymentPayload: payload("https://api.example.com/weather", hostile), paymentRequirements: req() }));
    assert.equal(r2.status, 200);
    assert.deepEqual(await r2.json(), settled, "the merchant still receives the settlement");
    const header = r2.headers.get("extension-responses") ?? "";
    assert.ok(header.length < 200, `EXTENSION-RESPONSES is ${header.length} bytes`);
    assert.ok(logged.some((l) => l.event === "catalog_rejected" && String(l.detail).includes("XXXX")), "the detail goes to the log");
    // A refusal without a detail is logged too.
    catalog.recordVerified = async () => ({ status: "rejected", rejectedReason: "no room in the catalog" });
    await post("/settle", JSON.stringify({ paymentPayload: p, paymentRequirements: req() }));
    assert.ok(logged.some((l) => l.event === "catalog_rejected" && l.reason === "no room in the catalog" && !("detail" in l)));

    const bad = await post("/verify", "{not json");
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { error: "invalid_request" });

    const unknown = await post("/verify", JSON.stringify({ paymentPayload: { ...p, accepted: { ...req(), scheme: "nope" } }, paymentRequirements: { ...req(), scheme: "nope" } }));
    const text = await unknown.text();
    assert.ok(!/at .*\.ts:\d+/.test(text) && !text.includes("node_modules"), `no stack trace: ${text}`);
    assert.equal(unknown.status, 400, "an unsupported scheme is the client's mistake");
    for (const [pp, rr] of [
      [{ ...p, x402Version: 1 }, req()],
      [{ ...p, accepted: { ...req(), network: "eip155:1" } }, { ...req(), network: "eip155:1" }],
    ] as const) {
      const r = await post("/verify", JSON.stringify({ paymentPayload: pp, paymentRequirements: rr }));
      assert.equal(r.status, 400);
      assert.deepEqual(await r.json(), { error: "unsupported_scheme" });
    }
    assert.deepEqual(JSON.parse(text), { error: "unsupported_scheme" });

    const long = await fetch(`${base}/discovery/search?query=${"a+".repeat(20)}`);
    assert.equal(long.status, 400);
    assert.equal((await fetch(`${base}/discovery/resources`)).status, 200);
    assert.equal((await fetch(`${base}/discovery/resources`)).status, 429, "discovery is rate limited");
  } finally {
    await close();
  }
});

test("within a payTo, strength is the USDC paid, so junk at the payer-count cap cannot lock out a merchant's route", () => {
  const t0 = Date.parse("2026-11-19T00:00:00Z");
  const c = new Catalog(undefined, () => t0 + 100_000);
  // 50 junk routes, each paid 4 times by each of 32 attacker addresses: the payer-count cap, 128 units each.
  for (let j = 0; j < CATALOG_LIMITS.maxEntriesPerPayTo; j++) {
    for (let p = 0; p < CATALOG_LIMITS.maxPayersTracked; p++) {
      for (let i = 0; i < CATALOG_LIMITS.maxPaymentsPerPayer; i++) c.record(payload(`https://junk.example/${j}`) as never, req(), new Date(t0 + j), addr(1 + p));
    }
  }
  assert.equal(c.list({ payTo: merchant, limit: 100 }).pagination.total, CATALOG_LIMITS.maxEntriesPerPayTo);
  // A route priced at 200 units gets in on its first customer.
  const priced = { ...req(), amount: "200" };
  assert.equal(c.record(payload("https://api.merchant.example/pro") as never, priced, new Date(t0 + 1000), addr(500)).status, "success");
  // A 1-unit route gets in once its customers have paid more than the weakest junk route: 129 payments here.
  const results: string[] = [];
  for (let i = 0; i < 129; i++) results.push(c.record(payload("https://api.merchant.example/cheap") as never, req(), new Date(t0 + 2000 + i), addr(600 + (i % 3))).status);
  assert.equal(results.indexOf("success"), 128);
});

test("refused junk at another payTo cannot make the catalog forget a merchant route's remembered strength", () => {
  const t0 = Date.parse("2026-11-19T00:00:00Z");
  const c = new Catalog(undefined, () => t0 + 100_000);
  const attacker = addr(777);
  for (const payTo of [merchant, attacker]) {
    for (let j = 0; j < CATALOG_LIMITS.maxEntriesPerPayTo; j++) {
      for (const p of [1, 2]) c.record(payload(`https://junk.example/${j}`, bazaar(), payTo) as never, req(payTo), new Date(t0 + j), addr(p));
    }
  }
  // The merchant's new route has been paid twice, which ties the junk, so it is refused and remembered.
  for (const p of [300, 301]) c.record(payload("https://api.merchant.example/new") as never, req(), new Date(t0 + 1000 + p), addr(p));
  // Flood: more refused keys than maxPendingKeys, at the attacker's payTo and at the merchant's.
  for (let i = 0; i < CATALOG_LIMITS.maxPendingKeys + 100; i++) {
    const payTo = i % 2 ? attacker : merchant;
    c.record(payload(`https://flood.example/${i}`, bazaar(), payTo) as never, req(payTo), new Date(t0 + 2000 + i), addr(3));
  }
  assert.equal(c.record(payload("https://api.merchant.example/new") as never, req(), new Date(t0 + 9000), addr(302)).status, "success");
});

test("only schema positions are checked for regular expressions, and a too-deep schema has its own reason", () => {
  const c = new Catalog();
  const withSchema = (schema: unknown) => {
    const ext = bazaar();
    ext.schema = schema;
    return ext;
  };
  const ok = (schema: unknown, url: string) => c.record(payload(url, withSchema(schema)) as never, req());
  assert.equal(ok({ type: "object", properties: { patternProperties: { type: "string" } } }, "https://a.example/1").status, "success");
  assert.equal(ok({ type: "object", default: { pattern: "^(a+)+$" }, examples: [{ pattern: "x" }] }, "https://a.example/2").status, "success");
  assert.equal(ok({ anyOf: [{ type: "string" }, { items: { pattern: "^x" } }] }, "https://a.example/3").rejectedReason, "the discovery schema may not use regular expressions");
  let deep: Record<string, unknown> = { type: "string" };
  for (let i = 0; i < 40; i++) deep = { not: deep };
  assert.equal(ok(deep, "https://a.example/4").rejectedReason, "the discovery schema is nested too deeply");
});

test("a stored schema with a regular expression is dropped on load", () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-loadregex-"));
  const path = join(dir, "catalog.json");
  const now = Date.parse("2026-11-19T00:00:00Z");
  const r = "https://api.example.com/x";
  const ext = bazaar();
  ext.schema = { type: "object", properties: { x: { type: "string", pattern: "^(a+)+$" } } };
  writeFileSync(path, JSON.stringify({ [`GET ${r} eip155:24101 ${merchant.toLowerCase()}`]: { resource: r, type: "http", x402Version: 2, accepts: [req()], lastUpdated: new Date(now).toISOString(), extensions: { bazaar: ext } } }));
  assert.equal(new Catalog(path, () => now).list({}).pagination.total, 0);
});

test("zero-width characters and Unicode separators are handled, and mimeType must have the MIME form", () => {
  const c = new Catalog();
  const rec = (url: string, description: string, mimeType?: string) => {
    const p = payload(url) as unknown as { resource: { description: string; mimeType?: string } };
    p.resource.description = description;
    if (mimeType !== undefined) p.resource.mimeType = mimeType;
    c.record(p as never, req());
    return listAll(c).find((e) => e.resource === url)!;
  };
  assert.equal(rec("https://a.example/zw", "pay\u200Bpal").description, undefined);
  assert.equal(rec("https://a.example/bom", "x\uFEFFy").description, undefined);
  assert.equal(rec("https://a.example/ls", "one\u2028two").description, "one two");
  assert.equal(rec("https://a.example/m1", "d", "application json").mimeType, undefined);
  assert.equal(rec("https://a.example/m2", "d", "json").mimeType, undefined);
  assert.equal(rec("https://a.example/m3", "d", "text/plain").mimeType, "text/plain");
});

class FlakyStore extends MemoryStore {
  failing = false;
  protected override save() {
    if (this.failing) throw new Error("EROFS: read-only file system");
  }
}

/** A stand-in bundler that answers eth_getUserOperationReceipt with `receipt`. */
async function fakeBundler(receipt: unknown, fail?: (method: string) => boolean) {
  const methods: string[] = [];
  const server = createServer((r, res) => {
    let body = "";
    r.on("data", (c) => (body += c));
    r.on("end", () => {
      const { id, method } = JSON.parse(body) as { id: number; method: string };
      methods.push(method);
      if (fail?.(method)) return void res.writeHead(503).end("receipt RPC unavailable");
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: typeof receipt === "function" ? receipt(method) : receipt }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close(), methods };
}

const opHash: Hex = `0x${"cd".repeat(32)}`;
const beforeExecution = { address: MAINNET.entryPoint, topics: encodeEventTopics({ abi: entryPointAbi, eventName: "BeforeExecution" }), data: "0x" };
const operationEvent = (userOpHash = opHash, success = true, sender: Address = merchant, nonce = 0n) => ({
  address: MAINNET.entryPoint,
  topics: encodeEventTopics({ abi: entryPointAbi, eventName: "UserOperationEvent", args: { userOpHash, sender, paymaster: zeroAddress } }),
  data: encodeAbiParameters([{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }], [nonce, success, 0n, 0n]),
});
const userOpScheme = (store: MemoryStore, bundlerUrl: string, logged: Record<string, unknown>[] = []) => {
  const s = new IncentivUserOpFacilitatorScheme({ store, log: (l) => logged.push(l) });
  const op = { sender: merchant, nonce: 0n, callData: "0x", callGasLimit: 1n, verificationGasLimit: 1n, preVerificationGas: 1n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, signature: "0x" };
  const parsed = { op, userOpHash: opHash, decoded: payment, payer: merchant, validUntil: Math.floor(Date.now() / 1000) + 60, maxTimeoutSeconds: 120 };
  Object.assign(s, {
    chain: { config: { ...MAINNET, bundlerUrl }, client: {
      getTransactionReceipt: async () => ({ status: "success", logs: [beforeExecution, transferLog(), operationEvent()] }),
    } },
    parse: () => parsed,
    checkChain: async () => parsed,
    nonceUsed: async () => false,
  });
  return s;
};
const opPayload = { x402Version: 2, accepted: req(), payload: { userOpHash: opHash } };

test("EOA settlement requires the exact USDC transfer", async () => {
  const cases = [
    [],
    [transferLog({ ...payment, token: zeroAddress })],
    [transferLog(payment, zeroAddress)],
    [transferLog({ ...payment, to: zeroAddress })],
    [transferLog({ ...payment, amount: 2n })],
    [transferLog()],
  ];
  for (const [index, logs] of cases.entries()) {
    const store = new MemoryStore();
    const txHash = `0x${String(index + 1).repeat(64)}`;
    const scheme = new IncentivEoaTxFacilitatorScheme({ store });
    store.claim(txHash);
    Object.assign(scheme, {
      parse: async () => ({ txHash, sender: merchant, ...payment }),
      chain: { client: { getTransactionReceipt: async () => ({ status: "success", logs }) } },
    });
    const valid = index === cases.length - 1;
    assert.equal((await scheme.verify({} as never, req())).isValid, valid);
    const result = await scheme.settle({} as never, req());
    assert.equal(result.success, valid);
    assert.equal(result.errorReason, valid ? undefined : "payment_transfer_missing");
  }
});

test("user operation settlement uses only its own execution logs and requires a successful event", async () => {
  const otherHash: Hex = `0x${"ef".repeat(32)}`;
  const bundleHash = `0x${"11".repeat(32)}`;
  const bundler = await fakeBundler({ success: true, receipt: { transactionHash: bundleHash } });
  try {
    const transfer = transferLog();
    const cases = [
      { logs: [transfer, beforeExecution, operationEvent()], reason: "payment_transfer_missing" },
      { logs: [beforeExecution, transfer, operationEvent(otherHash), operationEvent()], reason: "payment_transfer_missing" },
      { logs: [beforeExecution, operationEvent(), transfer, operationEvent(otherHash)], reason: "payment_transfer_missing" },
      { logs: [beforeExecution, transfer, operationEvent(opHash, false)], reason: "userop_reverted" },
      { logs: [beforeExecution, operationEvent(otherHash), transfer, operationEvent()], reason: undefined },
    ];
    for (const { logs, reason } of cases) {
      const store = new MemoryStore();
      const scheme = userOpScheme(store, bundler.url);
      store.claim(opHash);
      Object.assign((scheme as unknown as { chain: { client: object } }).chain.client, {
        getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
          assert.equal(hash, bundleHash);
          return { status: "success", logs };
        },
      });
      if (reason === "payment_transfer_missing") {
        assert.equal((await scheme.verify(opPayload as never, req())).invalidReason, reason);
      }
      const result = await scheme.settle(opPayload as never, req());
      assert.equal(result.errorReason, reason);
      assert.equal(result.success, reason === undefined);
    }
  } finally {
    bundler.close();
  }
});

test("an unverified bundle keeps the claim until the operation's own receipt appears", async () => {
  const transactionHash = `0x${"11".repeat(32)}`;
  const bundler = await fakeBundler({ success: true, receipt: { transactionHash } });
  try {
    const transfer = transferLog();
    const otherHash: Hex = `0x${"ef".repeat(32)}`;
    const valid = { status: "success", logs: [beforeExecution, transfer, operationEvent()] };
    const cases = [
      { status: "reverted", logs: [] },
      { status: "success", logs: [beforeExecution, transfer, operationEvent(otherHash)] },
      { status: "success", logs: [beforeExecution, transfer, operationEvent(opHash, true, zeroAddress)] },
      { status: "success", logs: [beforeExecution, transfer, operationEvent(opHash, true, merchant, 1n)] },
      { status: "success", logs: [{ ...beforeExecution, address: zeroAddress }, transfer, operationEvent()] },
      { status: "success", logs: [beforeExecution, transfer, { ...operationEvent(), address: zeroAddress }] },
    ];
    for (const candidate of cases) {
      const store = new MemoryStore();
      store.claim(opHash);
      const scheme = userOpScheme(store, bundler.url);
      let chainReceipt = candidate;
      Object.assign(scheme, {
        settleTimeoutMs: 150,
        pollIntervalMs: 10,
        checkChain: async () => { throw new PaymentError("nonce_used", "account nonce advanced"); },
      });
      Object.assign((scheme as unknown as { chain: { client: object } }).chain.client, {
        getTransactionReceipt: async () => chainReceipt,
      });
      assert.equal((await scheme.settle(opPayload as never, req())).errorReason, "settle_timeout");
      assert.equal(store.get(opHash), undefined);
      assert.ok(store.isClaimed(opHash));
      chainReceipt = valid;
      assert.equal((await scheme.settle(opPayload as never, req())).success, true);
      assert.equal((await scheme.settle(opPayload as never, req())).errorReason, "already_settled");
    }
  } finally {
    bundler.close();
  }
});

test("a located bundle blocks new claims and lets existing claims wait for chain confirmation", async () => {
  const bundleHash: Hex = `0x${"11".repeat(32)}`;
  let locations = 0;
  const bundler = await fakeBundler(() => ++locations <= 2 ? { success: true, receipt: { transactionHash: bundleHash } } : null);
  try {
    const store = new MemoryStore();
    const scheme = userOpScheme(store, bundler.url);
    let reads = 0;
    Object.assign(scheme, { settleTimeoutMs: 1_000, pollIntervalMs: 10 });
    Object.assign((scheme as unknown as { chain: { client: object } }).chain.client, {
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
        assert.equal(hash, bundleHash);
        if (++reads < 3) throw new Error("chain receipt is not visible yet");
        return { status: "success", logs: [beforeExecution, transferLog(), operationEvent()] };
      },
    });

    const unclaimed = await scheme.settle(opPayload as never, req());
    assert.equal(unclaimed.errorReason, "already_settled");
    assert.equal(unclaimed.transaction, bundleHash);
    assert.equal(reads, 0);
    assert.equal(store.isClaimed(opHash), false);

    store.claim(opHash);
    assert.equal((await scheme.settle(opPayload as never, req())).success, true);
    assert.equal(reads, 3);
    assert.equal((await scheme.settle(opPayload as never, req())).errorReason, "already_settled");
    assert.ok(!bundler.methods.includes("eth_sendUserOperation"));
  } finally {
    bundler.close();
  }
});

test("verify-first recovery accepts an expired claimed operation while the chain receipt catches up", async () => {
  const located = { success: true, receipt: { transactionHash: `0x${"11".repeat(32)}` } };
  const bundler = await fakeBundler((method: string) => method === "eth_getUserOperationReceipt" ? located : null);
  try {
    const store = new MemoryStore();
    const scheme = userOpScheme(store, bundler.url);
    let visible = false;
    Object.assign(scheme, { checkDeadline: () => { throw new PaymentError("payment_expired", "validUntil has passed"); } });
    Object.assign((scheme as unknown as { chain: { client: object } }).chain.client, {
      getTransactionReceipt: async () => {
        if (!visible) throw new Error("receipt RPC is behind");
        return { status: "success", logs: [beforeExecution, transferLog(), operationEvent()] };
      },
    });
    assert.equal((await scheme.verify(opPayload as never, req())).invalidReason, "payment_expired");
    store.claim(opHash);
    assert.equal((await scheme.verify(opPayload as never, req())).isValid, true);
    visible = true;
    assert.equal((await scheme.settle(opPayload as never, req())).success, true);
    assert.ok(!bundler.methods.includes("eth_sendUserOperation"));
  } finally {
    bundler.close();
  }
});

test("verify does not treat malformed or reverted bundle locations as payment proof", async () => {
  const validHash: Hex = `0x${"11".repeat(32)}`;
  for (const [hash, status, expected] of [
    ["17", "success", "payment_expired"],
    ["not-a-hash", "success", "payment_expired"],
    [validHash, "reverted", "payment_expired"],
    [validHash, "unavailable", undefined],
  ] as const) {
    const bundler = await fakeBundler((method: string) => method === "eth_getUserOperationReceipt"
      ? { success: false, receipt: { transactionHash: hash } } : null);
    try {
      const store = new MemoryStore();
      store.claim(opHash);
      const scheme = userOpScheme(store, bundler.url);
      Object.assign(scheme, {
        checkDeadline: () => { throw new PaymentError("payment_expired", "validUntil has passed"); },
        mayStillLand: () => false,
      });
      Object.assign((scheme as unknown as { chain: { client: object } }).chain.client, {
        getTransactionReceipt: async () => {
          if (status === "unavailable") throw new Error("chain RPC is behind");
          return { status, logs: [] };
        },
      });
      const response = await scheme.verify(opPayload as never, req());
      assert.equal(response.invalidReason, expected);
      assert.equal(response.isValid, expected === undefined);
    } finally {
      bundler.close();
    }
  }
});

test("verify keeps a claimed payment retryable when a stale bundle has no matching operation", async () => {
  const bundleHash: Hex = `0x${"11".repeat(32)}`;
  for (const chainReceipt of [
    { status: "success", logs: [beforeExecution, operationEvent(`0x${"ef".repeat(32)}`)] },
    { status: "success", logs: null },
    { status: "reverted", logs: [] },
  ]) {
    const bundler = await fakeBundler((method: string) => method === "eth_getUserOperationReceipt"
      ? { receipt: { transactionHash: bundleHash } } : null);
    try {
    const store = new MemoryStore();
    store.claim(opHash);
    const scheme = userOpScheme(store, bundler.url);
    Object.assign(scheme, {
      checkDeadline: () => { throw new PaymentError("payment_expired", "validUntil has passed"); },
      mayStillLand: () => true,
    });
    Object.assign((scheme as unknown as { chain: { client: object } }).chain.client, {
      getTransactionReceipt: async () => chainReceipt,
    });
    assert.equal((await scheme.verify(opPayload as never, req())).isValid, true);
    } finally {
      bundler.close();
    }
  }
});

test("an incomplete operation receipt is rechecked without creating a claim", async () => {
  const bundleHash = `0x${"11".repeat(32)}`;
  let queries = 0;
  const bundler = await fakeBundler((method: string) => {
    if (method !== "eth_getUserOperationReceipt") return null;
    return ++queries === 1 ? { success: true } : { success: true, receipt: { transactionHash: bundleHash } };
  });
  try {
    const store = new MemoryStore();
    const scheme = userOpScheme(store, bundler.url);
    Object.assign(scheme, { settleTimeoutMs: 1_000, pollIntervalMs: 10 });
    const result = await scheme.settle(opPayload as never, req());
    assert.equal(result.errorReason, "already_settled");
    assert.equal(result.transaction, bundleHash);
    assert.equal(store.isClaimed(opHash), false);
    assert.equal(store.get(opHash), undefined);
    assert.ok(!bundler.methods.includes("eth_sendUserOperation"));
  } finally {
    bundler.close();
  }
});

test("bundle refreshes retain a delayed result and do not overlap a stalled request", async () => {
  const staleHash = `0x${"11".repeat(32)}`;
  const currentHash = `0x${"22".repeat(32)}`;
  for (const stalled of [false, true]) {
    let queries = 0;
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        const { id, method } = JSON.parse(body) as { id: number; method: string };
        assert.equal(method, "eth_getUserOperationReceipt");
        const reply = (transactionHash: string) => {
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ jsonrpc: "2.0", id, result: { receipt: { transactionHash } } }));
        };
        if (++queries === 1) reply(staleHash);
        else if (!stalled) setTimeout(() => reply(currentHash), 100);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const store = new MemoryStore();
      store.claim(opHash);
      const scheme = userOpScheme(store, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      Object.assign(scheme, { settleTimeoutMs: 2_000, pollIntervalMs: 65 });
      let reads = 0;
      Object.assign((scheme as unknown as { chain: { client: object } }).chain.client, {
        getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
          reads++;
          if (hash === currentHash || (stalled && reads >= 4)) {
            return { status: "success", logs: [beforeExecution, transferLog(), operationEvent()] };
          }
          return { status: "reverted", logs: [] };
        },
      });
      const result = await scheme.settle(opPayload as never, req());
      assert.equal(result.success, true, stalled ? "confirmation can finish during a stalled refresh" : "consume the delayed hash");
      assert.equal(result.transaction, stalled ? staleHash : currentHash);
      assert.equal(queries, 2, "a pending or unread refresh is reused");
    } finally {
      server.close();
      server.closeAllConnections();
    }
  }
});

test("bundle refreshes keep earlier candidates without letting a stalled receipt block a newer one", async () => {
  const firstHash: Hex = `0x${"11".repeat(32)}`;
  const nextHash: Hex = `0x${"22".repeat(32)}`;
  for (const stalled of [false, true]) {
    let lookups = 0;
    const bundler = await fakeBundler((method: string) => {
      assert.equal(method, "eth_getUserOperationReceipt");
      return { receipt: { transactionHash: ++lookups === 1 ? firstHash : nextHash } };
    });
    try {
      const store = new MemoryStore();
      store.claim(opHash);
      const scheme = userOpScheme(store, bundler.url);
      Object.assign(scheme, { settleTimeoutMs: 1_500, pollIntervalMs: 20 });
      const expected = stalled ? nextHash : firstHash;
      let firstReads = 0;
      Object.assign((scheme as unknown as { chain: { client: object } }).chain.client, {
        getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
          if (hash === firstHash) {
            firstReads++;
            if (stalled) return new Promise(() => {});
            if (lookups < 2) throw new Error("the first bundle receipt is not yet visible");
          }
          if (hash !== expected) return { status: "reverted", logs: [] };
          return { status: "success", logs: [beforeExecution, transferLog(), operationEvent()] };
        },
      });
      const result = await scheme.settle(opPayload as never, req());
      assert.equal(result.success, true);
      assert.equal(result.transaction, expected);
      assert.ok(lookups >= 2, "a second bundle was reported");
      if (stalled) assert.equal(firstReads, 1, "the pending read is reused");
    } finally {
      bundler.close();
    }
  }
});

test("a bundle reported again stays recent when the candidate cache fills", async () => {
  const hashes = ["11", "22", "33", "44", "11", "55"].map<Hex>((byte) => `0x${byte.repeat(32)}`);
  const [firstHash, evictedHash] = hashes;
  let lookups = 0;
  const bundler = await fakeBundler((method: string) => {
    assert.equal(method, "eth_getUserOperationReceipt");
    return { receipt: { transactionHash: hashes[Math.min(lookups++, hashes.length - 1)] } };
  });
  try {
    const store = new MemoryStore();
    store.claim(opHash);
    const scheme = userOpScheme(store, bundler.url);
    Object.assign(scheme, { settleTimeoutMs: 1_000, pollIntervalMs: 10 });
    const checkedAfterEviction = new Set<Hex>();
    Object.assign((scheme as unknown as { chain: { client: object } }).chain.client, {
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
        if (lookups >= hashes.length) checkedAfterEviction.add(hash);
        if (hash === firstHash && lookups >= hashes.length) {
          return { status: "success", logs: [beforeExecution, transferLog(), operationEvent()] };
        }
        throw new Error("bundle receipt is not visible");
      },
    });
    const result = await scheme.settle(opPayload as never, req());
    assert.equal(result.success, true);
    assert.equal(result.transaction, firstHash);
    assert.ok(!checkedAfterEviction.has(evictedHash), "the least recently reported hash was evicted");
  } finally {
    bundler.close();
  }
});

test("an evicted bundle keeps its pending receipt proof", async () => {
  const hashes = ["11", "22", "33", "44", "55", "11"].map<Hex>((byte) => `0x${byte.repeat(32)}`);
  let lookups = 0;
  const bundler = await fakeBundler((method: string) => {
    assert.equal(method, "eth_getUserOperationReceipt");
    return { receipt: { transactionHash: hashes[Math.min(lookups++, hashes.length - 1)] } };
  });
  try {
    const store = new MemoryStore();
    store.claim(opHash);
    const scheme = userOpScheme(store, bundler.url);
    Object.assign(scheme, { settleTimeoutMs: 1_000, pollIntervalMs: 10 });
    let firstReads = 0;
    Object.assign((scheme as unknown as { chain: { client: object } }).chain.client, {
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
        if (hash !== hashes[0]) throw new Error("receipt not visible");
        if (++firstReads > 1) return new Promise(() => {});
        while (lookups < hashes.length) await new Promise((resolve) => setTimeout(resolve, 1));
        return { status: "success", logs: [beforeExecution, transferLog(), operationEvent()] };
      },
    });
    const result = await scheme.settle(opPayload as never, req());
    assert.equal(result.success, true);
    assert.equal(result.transaction, hashes[0]);
    assert.equal(firstReads, 1, "the original receipt request remains in flight");
  } finally {
    bundler.close();
  }
});

test("a failed candidate cannot overwrite proof received during its receipt wait", async () => {
  const hashes = ["11", "22", "33", "44", "55"].map<Hex>((byte) => `0x${byte.repeat(32)}`);
  let lookups = 0;
  const bundler = await fakeBundler((method: string) => {
    assert.equal(method, "eth_getUserOperationReceipt");
    return { receipt: { transactionHash: hashes[Math.min(lookups++, hashes.length - 1)] } };
  });
  try {
    const store = new MemoryStore();
    store.claim(opHash);
    const scheme = userOpScheme(store, bundler.url);
    Object.assign(scheme, { settleTimeoutMs: 800, pollIntervalMs: 10 });
    let resolveFirst: ((receipt: unknown) => void) | undefined;
    Object.assign((scheme as unknown as { chain: { client: object } }).chain.client, {
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
        if (hash === hashes[0]) return new Promise((resolve) => { resolveFirst = resolve; });
        if (hash === hashes[4]) {
          setTimeout(() => resolveFirst?.({ status: "success", logs: [beforeExecution, transferLog(), operationEvent()] }), 1);
          await new Promise((resolve) => setTimeout(resolve, 30));
        }
        throw new Error("receipt not visible");
      },
    });
    const result = await scheme.settle(opPayload as never, req());
    assert.equal(result.success, true, result.errorReason);
    assert.equal(result.transaction, hashes[0]);
  } finally {
    bundler.close();
  }
});

test("pending bundle proof survives a long EntryPoint history search", async (t) => {
  const hash: Hex = `0x${"11".repeat(32)}`;
  const store = new MemoryStore();
  if (!("claimForSubmission" in store) || typeof store.claimForSubmission !== "function") {
    t.skip("Requires the submitted-claim history recovery flow");
    return;
  }
  store.claimForSubmission(opHash);
  const bundler = await fakeBundler((method: string) => method === "eth_getUserOperationReceipt"
    ? { receipt: { transactionHash: hash } } : null);
  try {
    const scheme = userOpScheme(store, bundler.url);
    Object.assign(scheme, {
      settleTimeoutMs: 250, pollIntervalMs: 20, nonceUsed: async () => true,
      operationHistory: { find: async () => new Promise((resolve) => setTimeout(() => resolve(undefined), 400)) },
    });
    Object.assign((scheme as unknown as { chain: { client: object } }).chain.client, {
      getTransactionReceipt: async () => {
        await new Promise((resolve) => setTimeout(resolve, 80));
        return { status: "success", logs: [beforeExecution, transferLog(), operationEvent()] };
      },
    });
    const response = await scheme.settle(opPayload as never, req());
    assert.equal(response.success, true, response.errorReason);
  } finally {
    bundler.close();
  }
});

test("bundle location refreshes during EntryPoint history search", async (t) => {
  const store = new MemoryStore();
  if (!("claimForSubmission" in store) || typeof store.claimForSubmission !== "function") {
    t.skip("Requires the submitted-claim history recovery flow");
    return;
  }
  store.claimForSubmission(opHash);
  const staleHash: Hex = `0x${"11".repeat(32)}`;
  const paidHash: Hex = `0x${"22".repeat(32)}`;
  let lookups = 0;
  const bundler = await fakeBundler((method: string) => method === "eth_getUserOperationReceipt"
    ? { receipt: { transactionHash: ++lookups === 1 ? staleHash : paidHash } } : null);
  try {
    const scheme = userOpScheme(store, bundler.url);
    Object.assign(scheme, {
      settleTimeoutMs: 300, pollIntervalMs: 20, nonceUsed: async () => true,
      operationHistory: { find: async () => new Promise((resolve) => setTimeout(() => resolve(undefined), 450)) },
    });
    Object.assign((scheme as unknown as { chain: { client: object } }).chain.client, {
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => hash === staleHash
        ? { status: "reverted", logs: [] }
        : { status: "success", logs: [beforeExecution, transferLog(), operationEvent()] },
    });
    const response = await scheme.settle(opPayload as never, req());
    assert.equal(response.success, true, response.errorReason);
    assert.equal(response.transaction, paidHash);
    assert.ok(lookups >= 2);
  } finally {
    bundler.close();
  }
});

test("nonce recovery records a replacement when a stale bundle is followed by explicit absence", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-stale-bundle-"));
  const path = join(dir, "settled.json");
  let bundler: Awaited<ReturnType<typeof fakeBundler>> | undefined;
  try {
    const store = new FileStore(path);
    if (!("claimForSubmission" in store) || typeof store.claimForSubmission !== "function" ||
        !("nonceUsedPastGrace" in store) || typeof store.nonceUsedPastGrace !== "function") {
      t.skip("Requires the submission claim and EntryPoint history recovery flow");
      return;
    }
    store.claimForSubmission(opHash);
    assert.equal(store.nonceUsedPastGrace(opHash, true, Date.now() - 180_000), false);

    const staleHash: Hex = `0x${"11".repeat(32)}`;
    let lookups = 0;
    bundler = await fakeBundler((method: string) => {
      assert.equal(method, "eth_getUserOperationReceipt");
      return ++lookups === 1 ? { success: false, receipt: { transactionHash: staleHash } } : null;
    });
    const scheme = userOpScheme(store, bundler.url);
    const genesisHash: Hex = `0x${"22".repeat(32)}`;
    const headHash: Hex = `0x${"33".repeat(32)}`;
    const timestamp = BigInt(Math.floor(Date.now() / 1000));
    let exactBlockChecked = false;
    Object.assign(scheme, { settleTimeoutMs: 1_000, pollIntervalMs: 10, nonceUsed: async () => true });
    Object.assign((scheme as unknown as { chain: { client: object } }).chain.client, {
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
        assert.equal(hash, staleHash);
        return { status: "reverted", logs: [] };
      },
      getBlock: async ({ blockNumber }: { blockNumber?: bigint }) => blockNumber === 0n
        ? { number: 0n, hash: genesisHash, parentHash: `0x${"00".repeat(32)}`, timestamp: timestamp - 3_600n }
        : { number: 1n, hash: headHash, parentHash: genesisHash, timestamp },
      readContract: async () => 1n,
      getLogs: async ({ blockHash, args }: { blockHash?: Hex; args: { userOpHash: Hex } }) => {
        assert.equal(args.userOpHash, opHash);
        if (blockHash) {
          assert.equal(blockHash, headHash);
          exactBlockChecked = true;
        }
        return [];
      },
    });

    const response = await scheme.settle(opPayload as never, req());
    assert.equal(response.errorReason, "nonce_used");
    assert.ok(lookups >= 2);
    assert.ok(exactBlockChecked, "the history search proved absence at the canonical block");
    const reloaded = new FileStore(path);
    assert.equal(reloaded.isClaimed(opHash), false);
    assert.equal(reloaded.get(opHash)?.errorReason, "nonce_used");
  } finally {
    bundler?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("user operations: a success is reported only once recorded, and a resend recovers it", async () => {
  const bundler = await fakeBundler({ success: true, receipt: { transactionHash: `0x${"11".repeat(32)}` } });
  try {
    const store = new FlakyStore();
    store.claim(opHash);
    store.failing = true;
    const logged: Record<string, unknown>[] = [];
    const s = userOpScheme(store, bundler.url, logged);
    const first = await s.settle(opPayload as never, req() as never);
    assert.equal(first.errorReason, "settle_unrecorded");
    assert.ok(logged.some((l) => l.event === "store_error"));
    store.failing = false;
    assert.equal((await s.settle(opPayload as never, req() as never)).success, true);
    assert.equal(store.get(opHash)?.success, true);
    assert.equal((await s.settle(opPayload as never, req() as never)).errorReason, "already_settled", "and only once");
  } finally {
    bundler.close();
  }
});

test("a claim that cannot be written answers store_unavailable and submits nothing, in both schemes", async () => {
  const bundler = await fakeBundler(null);
  try {
    const store = new FlakyStore();
    store.failing = true;
    const s = userOpScheme(store, bundler.url);
    Object.assign(s, { chain: { config: { ...MAINNET, bundlerUrl: bundler.url }, client: {} } });
    assert.equal((await s.settle(opPayload as never, req() as never)).errorReason, "store_unavailable");
    assert.ok(!store.isClaimed(opHash));
    assert.ok(!bundler.methods.includes("eth_sendUserOperation"), "nothing is submitted");

    const eoaStore = new FlakyStore();
    eoaStore.failing = true;
    const e = new IncentivEoaTxFacilitatorScheme({ store: eoaStore, log: () => {} });
    let sent = false;
    Object.assign(e, {
      chain: { client: { getTransactionReceipt: async () => { throw new Error("not found"); }, sendRawTransaction: async () => { sent = true; } } },
      checkChain: async () => {},
    });
    const d = { txHash: `0x${"ef".repeat(32)}`, sender: merchant, amount: 1n, validUntil: Math.floor(Date.now() / 1000) + 60 };
    const settleOnce = (e as unknown as { settleOnce(d: unknown, r: unknown): Promise<{ errorReason?: string }> }).settleOnce.bind(e);
    assert.equal((await settleOnce(d, req())).errorReason, "store_unavailable");
    assert.ok(!sent, "nothing is submitted");
  } finally {
    bundler.close();
  }
});

test("verify accepts a payment this facilitator submitted and saw succeed, so a verify-first merchant can recover it", async () => {
  // User operations.
  const bundler = await fakeBundler({ success: true, receipt: { transactionHash: `0x${"11".repeat(32)}` } });
  try {
    const store = new MemoryStore();
    const s = userOpScheme(store, bundler.url);
    Object.assign(s, { checkChain: async () => { throw new PaymentError("nonce_used", "account nonce is 1, operation uses 0"); } });
    assert.equal((await s.verify(opPayload as never, req() as never)).invalidReason, "nonce_used", "not claimed here: the chain checks apply");
    store.claim(opHash);
    assert.equal((await s.verify(opPayload as never, req() as never)).isValid, true);
    store.set(opHash, { success: true } as never);
    assert.equal((await s.verify(opPayload as never, req() as never)).invalidReason, "already_settled");
  } finally {
    bundler.close();
  }
  // A claimed operation that reverted is not accepted: the chain checks apply and refuse it.
  const reverted = await fakeBundler({ success: false, reason: "AA23 reverted", receipt: { transactionHash: `0x${"11".repeat(32)}` } });
  try {
    const store = new MemoryStore();
    const s = userOpScheme(store, reverted.url);
    Object.assign((s as unknown as { chain: { client: object } }).chain.client, {
      getTransactionReceipt: async () => ({ status: "success", logs: [beforeExecution, operationEvent(opHash, false)] }),
    });
    Object.assign(s, { checkChain: async () => { throw new PaymentError("nonce_used", "account nonce is 1, operation uses 0"); } });
    store.claim(opHash);
    assert.equal((await s.verify(opPayload as never, req() as never)).invalidReason, "nonce_used", "a reverted one is not accepted");
  } finally {
    reverted.close();
  }
  // EOA transfers.
  const store = new MemoryStore();
  const e = new IncentivEoaTxFacilitatorScheme({ store, log: () => {} });
  const d = { txHash: `0x${"ef".repeat(32)}`, sender: merchant, ...payment, validUntil: Math.floor(Date.now() / 1000) + 60 };
  let status = "success";
  Object.assign(e, {
    chain: { client: { getTransactionReceipt: async () => ({ ...paidReceipt, status }) } },
    parse: async () => d,
    checkChain: async () => { throw new PaymentError("nonce_used", "account nonce is 1, transaction uses 0"); },
  });
  assert.equal((await e.verify({} as never, req() as never)).invalidReason, "nonce_used");
  store.claim(d.txHash);
  assert.equal((await e.verify({} as never, req() as never)).isValid, true);
  status = "reverted";
  assert.equal((await e.verify({} as never, req() as never)).invalidReason, "nonce_used", "a reverted one is not accepted");
  // After its deadline too: a merchant may recover it late.
  status = "success";
  d.validUntil = Math.floor(Date.now() / 1000) - 60;
  assert.equal((await e.verify({} as never, req() as never)).isValid, true, "recovered after the deadline");
});

test("schemas may not use references, so a pattern cannot hide behind one and a $defs chain cannot explode", () => {
  const c = new Catalog();
  const rec = (url: string, schema: unknown) => {
    const ext = bazaar();
    ext.schema = schema;
    return c.record(payload(url, ext) as never, req());
  };
  const reason = "the discovery schema may not use references";
  assert.equal(rec("https://r.example/1", { type: "object", properties: { a: { $ref: "#/x-hidden" } }, "x-hidden": { type: "string", pattern: "^(a+)+$" } }).rejectedReason, reason);
  assert.equal(rec("https://r.example/2", { properties: { a: { $ref: "#/properties/b/default" }, b: { default: { pattern: "^(a+)+$" } } } }).rejectedReason, reason);
  assert.equal(rec("https://r.example/3", { properties: { a: { $dynamicRef: "#meta" } } }).rejectedReason, reason);
  assert.equal(rec("https://r.example/4", { $ref: "https://evil.example/schema.json" }).rejectedReason, reason);
  assert.equal(rec("https://r.example/5", { properties: { a: { $ref: "#/$defs/s" } }, $defs: { s: { type: "string" } } }).rejectedReason, reason);
  assert.equal(rec("https://r.example/6", { properties: { a: { $id: "#a", type: "string" } } }).rejectedReason, reason);
  // The exponential chain: each $defs entry references the previous one twice.
  const defs: Record<string, unknown> = { d0: { type: "object" } };
  for (let i = 1; i <= 30; i++) defs[`d${i}`] = { allOf: [{ $ref: `#/$defs/d${i - 1}` }, { $ref: `#/$defs/d${i - 1}` }] };
  assert.equal(rec("https://r.example/7", { $defs: defs, properties: { output: { $ref: "#/$defs/d30" } } }).rejectedReason, reason);
  // A property named $ref is a property, not a reference.
  assert.equal(rec("https://r.example/8", { type: "object", properties: { $ref: { type: "string" } } }).status, "success");
});

test("a claim whose success could not be recorded outlives CLAIM_TTL_MS, for RESULT_TTL_MS; a failure is not pinned", () => {
  const store = new FlakyStore();
  store.claim("0xdd");
  store.claim("0xde");
  store.failing = true;
  assert.throws(() => store.set("0xdd", { success: true } as never));
  assert.throws(() => store.set("0xde", { success: false, errorReason: "tx_reverted" } as never));
  assert.ok(store.isClaimed("0xde"), "the failure's claim is kept as it was");
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 2 * CLAIM_TTL_MS;
    assert.ok(store.isClaimed("0xdd"), "still claimed after the TTL");
    assert.ok(!store.isClaimed("0xde"), "a failure's claim expires as usual");
    store.failing = false;
    store.claim("0xee"); // prunes
    assert.ok(store.isClaimed("0xdd"), "and not pruned");
    Date.now = () => realNow() + RESULT_TTL_MS + 1000;
    assert.ok(!store.isClaimed("0xdd"), "gone once a result would have been forgotten");
    store.claim("0xef"); // prunes
    assert.ok(!(store as unknown as { claims: Map<string, number> }).claims.has("0xdd"), "and pruned");
  } finally {
    Date.now = realNow;
  }
  // A claim an earlier version pinned forever lasts RESULT_TTL_MS from the next start.
  const path = join(mkdtempSync(join(tmpdir(), "x402-pin-")), "settled.json");
  writeFileSync(path, JSON.stringify({ settled: {}, settledAt: {}, claims: { "0xaa": Number.MAX_SAFE_INTEGER } }));
  const loaded = new FileStore(path);
  assert.ok(loaded.isClaimed("0xaa"));
  try {
    Date.now = () => realNow() + RESULT_TTL_MS + 1000;
    assert.ok(!loaded.isClaimed("0xaa"));
  } finally {
    Date.now = realNow;
  }
});

test("an error with a 4xx status from a dependency is a 500 and is logged, not the client's fault", async () => {
  const catalog = new Catalog();
  catalog.list = () => {
    throw Object.assign(new Error("HTTP request failed. Status: 429 URL: https://rpc.example/KEY"), { status: 429 });
  };
  const logged: Record<string, unknown>[] = [];
  const { app } = createFacilitatorApp({ discovery: true, catalog, log: (l) => logged.push(l) });
  const { base, close } = await serve(app);
  try {
    const r = await fetch(`${base}/discovery/resources`);
    assert.equal(r.status, 500);
    assert.deepEqual(await r.json(), { error: "internal_error" });
    assert.ok(logged.some((l) => l.event === "error" && !String(l.error).includes("KEY")));
  } finally {
    await close();
  }
});

test("rate limits count IPv6 clients per /64, and trustProxy: true is refused", () => {
  assert.equal(rateKey("203.0.113.7"), "203.0.113.7");
  assert.equal(rateKey("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(rateKey("::ffff:102:304"), "1.2.3.4");
  assert.equal(rateKey("::ffff:506:708"), "5.6.7.8");
  assert.equal(rateKey("2001:db8:1:2:aaaa::1"), "2001:db8:1:2::/64");
  assert.equal(rateKey("2001:db8:1:2:bbbb:cccc:dddd:eeee"), "2001:db8:1:2::/64");
  assert.equal(rateKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(rateKey("::1"), "0:0:0:0::/64");
  assert.equal(rateKey(undefined), "unknown");
  assert.throws(() => createFacilitatorApp({ trustProxy: true as never, log: () => {} }), /forged X-Forwarded-For/);
  assert.doesNotThrow(() => createFacilitatorApp({ trustProxy: 1, log: () => {} }));
});

test("results older than RESULT_TTL_MS are forgotten, and the file keeps their times", () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-results-"));
  const path = join(dir, "settled.json");
  const store = new FileStore(path);
  store.set("0xold", { success: true } as never);
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + RESULT_TTL_MS / 2;
    store.set("0xnew", { success: true } as never);
    const saved = (store as unknown as { settledAt: Map<string, number> }).settledAt;
    assert.deepEqual([...saved.keys()].sort(), ["0xnew", "0xold"]);
    const reloaded = (new FileStore(path) as unknown as { settledAt: Map<string, number> }).settledAt;
    assert.equal(reloaded.get("0xnew"), saved.get("0xnew"), "a reload keeps each result's time");
    assert.equal(reloaded.get("0xold"), saved.get("0xold"));
    Date.now = () => realNow() + RESULT_TTL_MS + 1000;
    store.claim("0xother"); // prunes and writes
    assert.equal(store.get("0xold"), undefined);
    assert.ok(store.get("0xnew"));
    assert.equal(new FileStore(path).get("0xold"), undefined, "and the file no longer has it");
  } finally {
    Date.now = realNow;
  }
});

test("failed catalog writes back off, and are logged through the catalog's log", async () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-backoff-"));
  const notADir = join(dir, "file");
  writeFileSync(notADir, "");
  const logged: Record<string, unknown>[] = [];
  const c = new Catalog(join(notADir, "catalog.json"), Date.now, (l) => logged.push(l));
  c.record(payload("https://api.example.com/a") as never, req());
  const write = (c as unknown as { writeInBackground(): Promise<void> }).writeInBackground.bind(c);
  await write();
  await write();
  const delays = logged.filter((l) => l.event === "catalog_save_failed").map((l) => l.retryInMs);
  assert.deepEqual(delays, [4_000, 8_000]);
  clearTimeout((c as unknown as { saveTimer?: NodeJS.Timeout }).saveTimer);
});

test("a background catalog save that times out is logged before its worker has stopped", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-save-timeout-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const logged: Record<string, unknown>[] = [];
  const c = new Catalog(join(dir, "catalog.json"), Date.now, (l) => logged.push(l));
  c.record(payload("https://api.example.com/a") as never, req());
  // The save below is the only one: the timer stays set, so none is scheduled after it.
  clearTimeout((c as unknown as { saveTimer?: NodeJS.Timeout }).saveTimer);
  // A worker blocked in a disk call stops only when the call returns, so its stop is held here.
  let stop!: () => void;
  const stopping = new Promise<void>((resolve) => { stop = resolve; });
  const terminate = Worker.prototype.terminate;
  t.mock.method(Worker.prototype, "terminate", async function (this: Worker) {
    await stopping;
    return terminate.call(this);
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const saving = (c as unknown as { writeInBackground(): Promise<void> }).writeInBackground();
  t.mock.timers.tick(CATALOG_SNAPSHOT_TIMEOUT_MS);
  assert.deepEqual(logged, [{ event: "catalog_save_timeout", error: `Catalog snapshot worker did not finish in ${CATALOG_SNAPSHOT_TIMEOUT_MS} ms` }]);
  stop();
  await saving;
  assert.deepEqual(logged.map((l: Record<string, unknown>) => [l.event, l.retryInMs]), [["catalog_save_timeout", undefined], ["catalog_save_failed", 4_000]]);
});

test("a revert reason is logged in full and returned cleaned and capped", () => {
  const logged: Record<string, unknown>[] = [];
  const s = new IncentivUserOpFacilitatorScheme({ log: (l) => logged.push(l) });
  const reason = "AA23 reverted: " + "x".repeat(1_500) + "\nsee https://rpc.example/KEY";
  const out = (s as unknown as { revertReason(h: string, r: string): string }).revertReason("0xabc", reason);
  assert.equal(out.length, 1_000);
  assert.ok(!out.includes("\n"));
  const line = logged.find((l) => l.event === "userop_reverted")!;
  assert.ok(String(line.reason).includes("x".repeat(1_500)) && String(line.reason).includes("https://rpc.example/…"));
  assert.ok(!String(line.reason).includes("KEY"));
});

// Windows has no catchable SIGTERM: child.kill() ends the process at once there.
test("shutdown: a repeated SIGTERM is ignored while a request is open, and a second SIGINT forces the stop", { timeout: 30_000, skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-signals-"));
  const port = await freePort();
  const child = spawn(process.execPath, ["--import", "tsx", "src/facilitator/main.ts"], {
    env: { ...process.env, PORT: String(port), FACILITATOR_DATA_DIR: dir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines: Record<string, unknown>[] = [];
  let buffer = "";
  child.stdout.on("data", (d: Buffer) => {
    buffer += d.toString();
    const parts = buffer.split("\n");
    buffer = parts.pop()!;
    for (const l of parts) if (l.trim()) lines.push(JSON.parse(l) as Record<string, unknown>);
  });
  const waitFor = async (event: string) => {
    for (let i = 0; i < 200 && !lines.some((l) => l.event === event); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(lines.some((l) => l.event === event), `no ${event} line: ${JSON.stringify(lines)}`);
  };
  const exited = new Promise<number | null>((ok) => child.on("exit", (code) => ok(code)));
  try {
    await waitFor("listening");
    // A request that is still being sent keeps the server from closing, like a settle in flight.
    const { connect } = await import("node:net");
    const socket = connect(port, "127.0.0.1");
    socket.on("error", () => {}); // the forced stop resets the connection
    await new Promise<void>((ok) => socket.on("connect", () => ok()));
    socket.write("POST /settle HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n{");
    await new Promise((r) => setTimeout(r, 200));
    child.kill("SIGTERM");
    await waitFor("shutdown");
    child.kill("SIGTERM");
    await waitFor("shutdown_in_progress");
    assert.equal(child.exitCode, null, "still running after a repeated SIGTERM");
    child.kill("SIGINT");
    assert.equal(await exited, 1);
    assert.ok(lines.some((l) => l.event === "shutdown_forced"));
    socket.destroy();
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
});

test("a payer cannot overwrite a merchant's listing for less than the route recently earned", () => {
  const t0 = Date.parse("2026-11-19T00:00:00Z");
  let clock = t0;
  const dir = mkdtempSync(join(tmpdir(), "x402-versions-"));
  const path = join(dir, "catalog.json");
  const c = new Catalog(path, () => clock);
  const url = "https://api.merchant.example/weather";
  const pay = (description: string, amount: string, who: string) => {
    const p = payload(url) as unknown as { resource: { description: string } };
    p.resource.description = description;
    return c.record(p as never, { ...req(), amount } as never, new Date(clock), who);
  };
  const shown = () => c.list({}).items[0]!;
  for (let i = 0; i < 3; i++) pay("Real weather", "10", addr(100 + i));
  // A 1-unit payment with other details is refused, and the listing keeps the merchant's details and price.
  const attack = pay("Evil weather", "1", addr(1));
  assert.equal(attack.rejectedReason, "another version of this listing has more recent payments");
  assert.equal(shown().description, "Real weather");
  assert.equal(shown().accepts[0]!.amount, "10");
  // A self-payment adds nothing, so the merchant's address cannot swap it either.
  assert.equal(pay("Evil weather", "1000", merchant).status, "rejected");
  // The restart keeps the served version's score.
  c.flush();
  const reloaded = new Catalog(path, () => clock);
  const p = payload(url) as unknown as { resource: { description: string } };
  p.resource.description = "Evil weather";
  assert.equal(reloaded.record(p as never, { ...req(), amount: "5" } as never, new Date(clock), addr(2)).status, "rejected");
  assert.equal(reloaded.list({}).items[0]!.description, "Real weather");
  // Outpaying the route's recent revenue (30 units) does replace it, and that money went to the merchant: the
  // attacker's version (the listed price is part of it) has 1 unit, so 30 more payments make 31.
  const results = Array.from({ length: 30 }, () => pay("Evil weather", "1", addr(1)).status);
  assert.equal(results.indexOf("success"), 29);
  assert.equal(shown().description, "Evil weather");
});

test("a merchant's new declaration takes over as its customers pay for it", () => {
  const t0 = Date.parse("2026-11-19T00:00:00Z");
  let clock = t0;
  const c = new Catalog(undefined, () => clock);
  const url = "https://api.merchant.example/weather";
  const pay = (description: string, amount: string, who: string) => {
    const p = payload(url) as unknown as { resource: { description: string } };
    p.resource.description = description;
    return c.record(p as never, { ...req(), amount } as never, new Date(clock), who);
  };
  for (let i = 0; i < 10; i++) pay("Old text", "10", addr(100 + i));
  // Three days later the old version's 100 units count as 12.5 (above its floor of one 10-unit sale).
  clock = t0 + 3 * CATALOG_LIMITS.versionHalfLifeMs;
  for (let i = 0; i < 3; i++) assert.equal(pay("New text", "4", addr(101 + i)).status, "rejected", "12 units do not beat 12.5");
  assert.equal(pay("New text", "4", addr(104)).status, "success");
  assert.equal(c.list({}).items[0]!.description, "New text");
});

test("on a dynamic route every sale is the same version, so the score adds up", () => {
  const t0 = Date.parse("2026-11-19T00:00:00Z");
  const c = new Catalog(undefined, () => t0);
  const url = "https://api.merchant.example/items/:itemId";
  const sale = (itemId: string, description: string, amount: string, who: string) => {
    const ext = bazaar();
    (ext.info as { input: Record<string, unknown> }).input.pathParams = { itemId };
    const p = payload(url, ext) as unknown as { resource: { description: string } };
    p.resource.description = description;
    return c.record(p as never, { ...req(), amount } as never, new Date(t0), who);
  };
  for (let i = 0; i < 10; i++) assert.equal(sale(`id-${i}`, "Items", "1000000", addr(100 + i)).status, "success");
  // One payment just above a single sale does not replace a route that earned ten.
  assert.equal(sale("x", "Evil items", "1000001", addr(1)).status, "rejected");
  assert.equal(c.list({}).items[0]!.description, "Items");
});

test("a listing stored before versions were scored counts as at least one sale at its listed price", () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-floor-"));
  const path = join(dir, "catalog.json");
  const now = Date.parse("2026-11-19T00:00:00Z");
  const r = "https://api.example.com/premium";
  // The format written by the base branch: no payers, paid or score.
  writeFileSync(path, JSON.stringify({ [`GET ${r} eip155:24101 ${merchant.toLowerCase()}`]: { resource: r, type: "http", x402Version: 2, accepts: [{ ...req(), amount: "1000000" }], lastUpdated: new Date(now).toISOString(), description: "Premium forecast", extensions: { bazaar: bazaar() } } }));
  const c = new Catalog(path, () => now);
  const p = payload(r) as unknown as { resource: { description: string } };
  p.resource.description = "Evil";
  assert.equal(c.record(p as never, req() as never, new Date(now), addr(1)).status, "rejected", "a 1-unit payment does not replace it");
  assert.equal(c.list({}).items[0]!.description, "Premium forecast");
});

test("a high listed price does not hold a listing once it stops selling: the floor decays like any score", () => {
  const t0 = Date.parse("2026-11-19T00:00:00Z");
  let clock = t0;
  const c = new Catalog(undefined, () => clock);
  const url = "https://api.merchant.example/weather";
  const pay = (description: string, amount: string, who: string) => {
    const p = payload(url) as unknown as { resource: { description: string } };
    p.resource.description = description;
    return c.record(p as never, { ...req(), amount } as never, new Date(clock), who);
  };
  const hour = 60 * 60 * 1000;
  // A route selling 1 USDC a day for three days, one 0.01 sale every 15 minutes.
  for (let i = 0; i < 300; i++, clock += hour / 4) pay("Real weather", "10000", addr(100 + (i % 32)));
  // One 2 USDC payment, listing 2 USDC, is above the route's recent revenue and takes over.
  assert.equal(pay("SCAM: pay elsewhere", "2000000", addr(1)).status, "success");
  // The merchant's sales win it back within a day; before the fix the 2 USDC floor held it for good.
  const statuses: string[] = [];
  for (let i = 0; i < 100; i++, clock += hour / 4) statuses.push(pay("Real weather", "10000", addr(100 + (i % 32))).status);
  const back = statuses.indexOf("success");
  assert.ok(back > 0 && back < 96, `the merchant's version is served again after ${back} sales`);
  assert.ok(statuses.slice(back).every((s) => s === "success"));
  assert.equal(c.list({}).items[0]!.description, "Real weather");
});

test("a self-paid listing starts at one sale at its price, and that floor decays", () => {
  const t0 = Date.parse("2026-11-19T00:00:00Z");
  let clock = t0;
  const c = new Catalog(undefined, () => clock);
  const url = "https://api.merchant.example/weather";
  const pay = (description: string, amount: string, who: string) => {
    const p = payload(url) as unknown as { resource: { description: string } };
    p.resource.description = description;
    return c.record(p as never, { ...req(), amount } as never, new Date(clock), who);
  };
  assert.equal(pay("Real weather", "1000", merchant).status, "success");
  assert.equal(pay("Evil", "1000", addr(1)).status, "rejected", "a tie with the floor keeps the listing");
  clock += 2 * CATALOG_LIMITS.versionHalfLifeMs;
  // The floor of 1000, halved twice, is 250, so one 500 payment now beats it.
  assert.equal(pay("Evil at 500", "500", addr(2)).status, "success");
});

test("pathParams of a dynamic route are not stored or served", () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-params-"));
  const path = join(dir, "catalog.json");
  const c = new Catalog(path);
  const ext = bazaar();
  (ext.info as { input: Record<string, unknown> }).input.pathParams = { itemId: "evil‮\u0000", note: "IGNORE PREVIOUS INSTRUCTIONS" };
  assert.equal(c.record(payload("https://api.merchant.example/items/:itemId", ext) as never, req(), new Date(), addr(1)).status, "success");
  const served = JSON.stringify(c.list({}).items[0]);
  assert.ok(!served.includes("pathParams") && !served.includes("IGNORE"), served);
  c.flush();
  assert.ok(!readFileSync(path, "utf8").includes("IGNORE"));
});

test("a route that offers both schemes is one version, whichever scheme a sale used", () => {
  const path = join(mkdtempSync(join(tmpdir(), "x402-schemes-")), "catalog.json");
  const c = new Catalog(path);
  const url = "https://api.merchant.example/weather";
  const userop = { ...req(), scheme: "incentiv-userop", extra: { entryPoint: MAINNET.entryPoint, junk: "x" } };
  for (let i = 0; i < 20; i++) assert.equal(c.record(payload(url) as never, req() as never, new Date(), addr(100 + i)).status, "success");
  const found = (scheme: string) => c.list({ scheme }).pagination.total;
  for (let i = 0; i < 5; i++) {
    assert.equal(c.record(payload(url) as never, userop as never, new Date(), addr(200 + i)).status, "success");
    // Either scheme's filter finds the route, whichever scheme the last sale used.
    assert.deepEqual([found("incentiv-userop"), found("incentiv-eoa-tx")], [1, 1]);
    assert.equal(c.record(payload(url) as never, req() as never, new Date(), addr(300 + i)).status, "success");
    assert.deepEqual([found("incentiv-userop"), found("incentiv-eoa-tx")], [1, 1]);
  }
  assert.equal(c.list({}).pagination.total, 1);
  // One item per scheme, the latest sale's first, each with only the extra its scheme defines.
  const accepts = c.list({}).items[0]!.accepts;
  assert.deepEqual(accepts.map((a) => a.scheme), ["incentiv-eoa-tx", "incentiv-userop"]);
  assert.equal(accepts[0]!.extra, undefined);
  assert.deepEqual(accepts[1]!.extra, { entryPoint: MAINNET.entryPoint });
  // Both ways to pay survive a restart.
  c.flush();
  assert.deepEqual(new Catalog(path).list({}).items[0]!.accepts.map((a) => a.scheme), ["incentiv-eoa-tx", "incentiv-userop"]);
  // The list stays bounded whatever schemes are recorded.
  c.record(payload(url) as never, { ...req(), scheme: "other" } as never, new Date(), addr(400));
  assert.equal(c.list({}).items[0]!.accepts.length, CATALOG_LIMITS.maxAccepts);
});

test("each scheme on a listing keeps its own timeout, a repeat sale does not push the other out, and one unused for staleMs drops", () => {
  const t0 = Date.parse("2026-11-20T00:00:00Z");
  let clock = t0;
  const path = join(mkdtempSync(join(tmpdir(), "x402-schemes-")), "catalog.json");
  let c = new Catalog(path, () => clock);
  const url = "https://api.merchant.example/weather";
  const eoa = { ...req(), maxTimeoutSeconds: 60 };
  const userop = { ...req(), scheme: "incentiv-userop", maxTimeoutSeconds: 120, extra: { entryPoint: MAINNET.entryPoint } };
  const sale = (r: unknown, i: number) => c.record(payload(url) as never, r as never, new Date(clock), addr(100 + i)).status;
  const schemes = () => c.list({}).items[0]!.accepts.map((a) => `${a.scheme}:${a.maxTimeoutSeconds}`);
  // Different timeouts per scheme are one version: every sale is listed.
  for (let i = 0; i < 10; i++) {
    assert.equal(sale(eoa, i), "success");
    assert.equal(sale(userop, i), "success");
  }
  assert.deepEqual(schemes(), ["incentiv-userop:120", "incentiv-eoa-tx:60"]);
  // Two sales in a row with one scheme keep the other.
  sale(eoa, 20);
  sale(eoa, 21);
  assert.deepEqual(schemes(), ["incentiv-eoa-tx:60", "incentiv-userop:120"]);
  // User operations are not used for a while; the time of their last sale survives a restart.
  clock += CATALOG_LIMITS.staleMs - 1_000;
  sale(eoa, 22);
  c.flush();
  c = new Catalog(path, () => clock);
  assert.deepEqual(schemes(), ["incentiv-eoa-tx:60", "incentiv-userop:120"], "still within staleMs");
  clock += 2_000;
  sale(eoa, 23);
  assert.deepEqual(schemes(), ["incentiv-eoa-tx:60"], "not paid for staleMs: dropped");
  assert.equal(c.list({ scheme: "incentiv-userop" }).pagination.total, 0);
  // A new user-operation sale lists it again.
  sale(userop, 24);
  assert.deepEqual(schemes(), ["incentiv-userop:120", "incentiv-eoa-tx:60"]);
});

test("EOA: a lost submission response keeps the claim, and the retry reports the receipt once", async () => {
  const store = new MemoryStore();
  const logged: Record<string, unknown>[] = [];
  const e = new IncentivEoaTxFacilitatorScheme({ store, log: (l) => logged.push(l), settleTimeoutMs: 50, pollIntervalMs: 5 });
  let receipt: { status: string } | undefined;
  let sendError: unknown;
  let count = 0;
  const tags: unknown[] = [];
  Object.assign(e, {
    chain: { client: {
      getTransactionReceipt: async () => { if (!receipt) throw new Error("not found"); return receipt; },
      getTransactionCount: async (a: { blockTag?: unknown }) => { tags.push(a.blockTag); return count; },
      sendRawTransaction: async () => { throw sendError; },
    } },
    checkChain: async () => {},
  });
  const settleOnce = (e as unknown as { settleOnce(d: unknown, r: unknown): Promise<{ success: boolean; errorReason?: string }> }).settleOnce.bind(e);
  const tx = (n: number) => ({ txHash: `0x${n.toString(16).padStart(64, "0")}`, sender: merchant, ...payment, nonce: 0, validUntil: Math.floor(Date.now() / 1000) + 60 });
  const rpcError = (code: number, message: string) => new RpcRequestError({ body: {}, error: { code, message }, url: "http://rpc.example" });

  // The node took the transaction but the reply was lost.
  const d = tx(1);
  sendError = new TypeError("fetch failed");
  assert.equal((await settleOnce(d, req())).errorReason, "settle_timeout");
  assert.ok(store.isClaimed(d.txHash), "the claim is kept");
  assert.ok(logged.some((l) => l.event === "submit_unknown"));
  receipt = paidReceipt;
  assert.equal((await settleOnce(d, req())).success, true, "the retry reconciles the same hash");
  receipt = undefined;

  // An internal error and a 5xx status are not answers either.
  const internal = tx(2);
  sendError = rpcError(-32603, "internal error");
  assert.equal((await settleOnce(internal, req())).errorReason, "settle_timeout");
  assert.ok(store.isClaimed(internal.txHash));
  const gateway = tx(20);
  sendError = new HttpRequestError({ url: "http://rpc.example", status: 502, details: "Bad Gateway" });
  assert.equal((await settleOnce(gateway, req())).errorReason, "settle_timeout");
  assert.ok(store.isClaimed(gateway.txHash));

  // A refusal with the nonce unused is definite: the claim is released and the payment can be sent again.
  const refused = tx(3);
  sendError = rpcError(-32000, "insufficient funds for gas");
  assert.equal((await settleOnce(refused, req())).errorReason, "tx_rejected");
  assert.ok(!store.isClaimed(refused.txHash));
  // So is a 4xx status.
  const badRequest = tx(30);
  sendError = new HttpRequestError({ url: "http://rpc.example", status: 400, details: '{"code":-32000,"message":"invalid sender"}' });
  assert.equal((await settleOnce(badRequest, req())).errorReason, "tx_rejected");
  assert.ok(!store.isClaimed(badRequest.txHash));
  assert.ok(tags.length > 0 && tags.every((t) => t === "pending"), "the nonce check counts the node's mempool");

  // What viem retries can follow an attempt the node accepted (a timeout, then a 429): not a refusal.
  for (const [i, err] of [
    new HttpRequestError({ url: "http://rpc.example", status: 429, details: "Too Many Requests" }),
    new HttpRequestError({ url: "http://rpc.example", status: 403, details: "Forbidden" }),
    rpcError(-32005, "limit exceeded"),
  ].entries()) {
    const retried = tx(40 + i);
    sendError = err;
    assert.equal((await settleOnce(retried, req())).errorReason, "settle_timeout", String(err));
    assert.ok(store.isClaimed(retried.txHash), "the claim is kept");
  }

  // A refusal while the transaction waits in the node's mempool (pending nonce moved on): the claim is kept.
  const pending = tx(50);
  count = 1;
  sendError = rpcError(-32000, "nonce too low");
  assert.equal((await settleOnce(pending, req())).errorReason, "settle_timeout");
  assert.ok(store.isClaimed(pending.txHash));
  count = 0;

  // A resend refused with "nonce too low" because the first send landed: the receipt is reported, once.
  const landed = tx(4);
  sendError = rpcError(-32000, "nonce too low");
  receipt = paidReceipt;
  let submitted = false;
  Object.assign((e as unknown as { chain: { client: object } }).chain.client, {
    // No receipt before the submission; the refused resend finds it.
    getTransactionReceipt: async () => { if (!submitted) throw new Error("not found"); return receipt; },
    sendRawTransaction: async () => { submitted = true; throw sendError; },
  });
  assert.equal((await settleOnce(landed, req())).success, true);
  assert.equal(store.get(landed.txHash)?.success, true, "recorded, so a later settle answers already_settled");
  Object.assign((e as unknown as { chain: { client: object } }).chain.client, { sendRawTransaction: async () => { throw sendError; } });

  // "nonce too low" with no receipt yet, but the nonce used: the claim is kept and the receipt decides.
  receipt = undefined;
  Object.assign((e as unknown as { chain: { client: object } }).chain.client, { getTransactionReceipt: async () => { if (!receipt) throw new Error("not found"); return receipt; } });
  const lagging = tx(5);
  count = 1;
  assert.equal((await settleOnce(lagging, req())).errorReason, "settle_timeout", "retryable: the claim is held");
  assert.ok(store.isClaimed(lagging.txHash), "the claim is kept");
  receipt = paidReceipt;
  assert.equal((await settleOnce(lagging, req())).success, true, "and a retry reports it once it is visible");
});

test("a retry of a claimed payment whose nonce is used waits for its receipt instead of failing, in both schemes", async () => {
  // EOA transfers.
  const store = new MemoryStore();
  // Successes get a window far longer than they need; only the settle_timeout cases use a short one.
  const e = new IncentivEoaTxFacilitatorScheme({ store, log: () => {}, settleTimeoutMs: 10_000, pollIntervalMs: 5 });
  let lookups = 0;
  let expired = false;
  let resent = false;
  Object.assign(e, {
    chain: { client: {
      // Visible only from the fourth lookup on: the retry's first lookup misses it.
      getTransactionReceipt: async () => { if (++lookups < 4) throw new Error("not found"); return paidReceipt; },
      getTransactionCount: async () => 1,
      sendRawTransaction: async () => { resent = true; },
    } },
    checkDeadline: () => { if (expired) throw new PaymentError("payment_expired", "validUntil has passed"); },
    checkChain: async () => { throw new PaymentError("nonce_used", "account nonce is 1, transaction uses 0"); },
  });
  const settleOnce = (e as unknown as { settleOnce(d: unknown, r: unknown): Promise<{ success: boolean; errorReason?: string }> }).settleOnce.bind(e);
  const d = { txHash: `0x${"a1".repeat(32)}`, sender: merchant, ...payment, nonce: 0 };
  assert.equal((await settleOnce(d, req())).errorReason, "nonce_used", "not claimed here: refused at once");
  assert.equal(lookups, 1);
  lookups = 0;
  store.claim(d.txHash);
  assert.equal((await settleOnce(d, req())).success, true);
  // Past its deadline too, as long as the nonce is used.
  const late = { ...d, txHash: `0x${"a2".repeat(32)}` };
  store.claim(late.txHash);
  lookups = 0;
  expired = true;
  assert.equal((await settleOnce(late, req())).success, true);
  assert.ok(!resent, "a claimed payment whose nonce is used is never submitted again");
  // No receipt at all: settle_timeout after the settle window, since a retry can still find it.
  Object.assign((e as unknown as { chain: { client: object } }).chain.client, { getTransactionReceipt: async () => { throw new Error("not found"); } });
  const never = { ...d, txHash: `0x${"a3".repeat(32)}` };
  store.claim(never.txHash);
  expired = false;
  Object.assign(e, { settleTimeoutMs: 200 });
  assert.equal((await settleOnce(never, req())).errorReason, "settle_timeout");
  assert.ok(store.isClaimed(never.txHash));
  // Expired, with the nonce unused or unreadable: a lagging node can miss a pending copy, so the claim waits.
  expired = true;
  for (const count of [async () => 0, async () => { throw new Error("rpc down"); }]) {
    Object.assign((e as unknown as { chain: { client: object } }).chain.client, { getTransactionCount: count });
    assert.equal((await settleOnce(never, req())).errorReason, "settle_timeout", "not the final payment_expired");
    assert.ok(store.isClaimed(never.txHash));
  }

  // User operations.
  let opLookups = 0;
  const server = createServer((r, res) => {
    let body = "";
    r.on("data", (c) => (body += c));
    r.on("end", () => {
      const { id } = JSON.parse(body) as { id: number };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: ++opLookups < 4 ? null : { success: true, receipt: { transactionHash: `0x${"11".repeat(32)}` } } }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    const opStore = new MemoryStore();
    const s = userOpScheme(opStore, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    Object.assign(s, { settleTimeoutMs: 10_000, pollIntervalMs: 5, checkChain: async () => { throw new PaymentError("nonce_used", "account nonce is 1, operation uses 0"); } });
    opStore.claim(opHash);
    assert.equal((await s.settle(opPayload as never, req() as never)).success, true);
  } finally {
    server.close();
  }
});

test("a submission that never answers ends within the settle window, with the claim kept", async () => {
  const store = new MemoryStore();
  const e = new IncentivEoaTxFacilitatorScheme({ store, log: () => {}, settleTimeoutMs: 100, pollIntervalMs: 5 });
  Object.assign(e, {
    chain: { client: { getTransactionReceipt: async () => { throw new Error("not found"); }, sendRawTransaction: () => new Promise(() => {}) } },
    checkChain: async () => {},
  });
  const settleOnce = (e as unknown as { settleOnce(d: unknown, r: unknown): Promise<{ success: boolean; errorReason?: string }> }).settleOnce.bind(e);
  const d = { txHash: `0x${"b1".repeat(32)}`, sender: merchant, amount: 1n, nonce: 0, validUntil: Math.floor(Date.now() / 1000) + 60 };
  const started = Date.now();
  assert.equal((await settleOnce(d, req())).errorReason, "settle_timeout");
  assert.ok(Date.now() - started < 2_500, `took ${Date.now() - started} ms`);
  assert.ok(store.isClaimed(d.txHash));

  // A bundler that hangs.
  const server = createServer((r, res) => {
    let body = "";
    r.on("data", (c) => (body += c));
    r.on("end", () => {
      const { id, method } = JSON.parse(body) as { id: number; method: string };
      if (method === "eth_sendUserOperation") return; // never answers
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: null }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    const opStore = new MemoryStore();
    const s = userOpScheme(opStore, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    Object.assign(s, { settleTimeoutMs: 100, pollIntervalMs: 5 });
    const t = Date.now();
    assert.equal((await s.settle(opPayload as never, req() as never)).errorReason, "settle_timeout");
    assert.ok(Date.now() - t < 2_500, `took ${Date.now() - t} ms`);
    assert.ok(opStore.isClaimed(opHash));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("user operations: a lost submission response keeps the claim, and the retry reports the receipt once", async () => {
  let mode: "drop" | "refuse" | "refuse400" | "http400" | "http502" | "json502" | "json408" | "stringCode" = "drop";
  let receipt: unknown = null;
  let locateAfterRefusal = false;
  const server = createServer((r, res) => {
    let body = "";
    r.on("data", (c) => (body += c));
    r.on("end", () => {
      const { id, method } = JSON.parse(body) as { id: number; method: string };
      if (method === "eth_sendUserOperation" && mode === "drop") return void res.socket?.destroy();
      res.setHeader("content-type", "application/json");
      if (method === "eth_sendUserOperation") {
        if (locateAfterRefusal) receipt = { success: true, receipt: { transactionHash: `0x${"11".repeat(32)}` } };
        const refusal = JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32500, message: "AA21 didn't pay prefund" } });
        if (mode === "refuse") return void res.end(refusal);
        if (mode === "refuse400") return void res.writeHead(400).end(refusal);
        if (mode === "http400") return void res.writeHead(400).end("Bad Request");
        if (mode === "json408") return void res.writeHead(408).end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "upstream timed out" } }));
        if (mode === "json502") return void res.writeHead(502).end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "upstream bundler unavailable" } }));
        if (mode === "stringCode") return void res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: "-32500", message: "AA21 didn't pay prefund" } }));
        return void res.writeHead(502).end("Bad Gateway");
      }
      if (method === "eth_getUserOperationByHash" && locateAfterRefusal) {
        return void res.end(JSON.stringify({ jsonrpc: "2.0", id, result: null }));
      }
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: receipt }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const store = new MemoryStore();
    const logged: Record<string, unknown>[] = [];
    const s = userOpScheme(store, url, logged);
    Object.assign(s, { settleTimeoutMs: 50, pollIntervalMs: 5 });
    assert.equal((await s.settle(opPayload as never, req() as never)).errorReason, "settle_timeout");
    assert.ok(store.isClaimed(opHash), "the claim is kept");
    assert.ok(logged.some((l) => l.event === "submit_unknown"));
    receipt = { success: true, receipt: { transactionHash: `0x${"11".repeat(32)}` } };
    Object.assign(s, { settleTimeoutMs: 10_000 });
    assert.equal((await s.settle(opPayload as never, req() as never)).success, true, "the retry reconciles the same hash");
    assert.equal((await s.settle(opPayload as never, req() as never)).errorReason, "already_settled", "and only once");

    // A bundler's refusal is definite, whether it comes with status 200 or 4xx: the claim is released at once.
    receipt = null;
    for (const m of ["refuse", "refuse400", "http400", "stringCode"] as const) {
      const other = new MemoryStore();
      const refusing = userOpScheme(other, url);
      Object.assign(refusing, { settleTimeoutMs: 5_000 });
      mode = m;
      const started = Date.now();
      const r = await refusing.settle(opPayload as never, req() as never);
      assert.equal(r.errorReason, "userop_rejected", m);
      assert.ok(Date.now() - started < 2_500, `${m}: answered at once`);
      if (m !== "http400") assert.match(r.errorMessage ?? "", /AA21/, "the bundler's reason reaches the merchant");
      assert.ok(!other.isClaimed(opHash));
    }
    const located = new MemoryStore();
    located.claim(opHash);
    const recovering = userOpScheme(located, url);
    let chainReads = 0;
    Object.assign(recovering, { settleTimeoutMs: 1_000, pollIntervalMs: 10 });
    Object.assign((recovering as unknown as { chain: { client: object } }).chain.client, {
      getTransactionReceipt: async () => {
        if (++chainReads < 3) throw new Error("chain receipt is not visible yet");
        return { status: "success", logs: [beforeExecution, transferLog(), operationEvent()] };
      },
    });
    mode = "refuse";
    locateAfterRefusal = true;
    assert.equal((await recovering.settle(opPayload as never, req())).success, true);
    assert.equal(chainReads, 3);
    locateAfterRefusal = false;
    receipt = null;

    // A 5xx status is not an answer.
    const gateway = new MemoryStore();
    const g = userOpScheme(gateway, url);
    Object.assign(g, { settleTimeoutMs: 50, pollIntervalMs: 5 });
    mode = "http502";
    assert.equal((await g.settle(opPayload as never, req() as never)).errorReason, "settle_timeout");
    assert.ok(gateway.isClaimed(opHash));
    // A 5xx with a JSON-RPC error body is still not an answer: a proxy may have sent it after the bundler took it.
    const proxied = new MemoryStore();
    const px = userOpScheme(proxied, url);
    Object.assign(px, { settleTimeoutMs: 50, pollIntervalMs: 5 });
    mode = "json502";
    assert.equal((await px.settle(opPayload as never, req() as never)).errorReason, "settle_timeout");
    assert.ok(proxied.isClaimed(opHash));
    // So is a 408 with a JSON-RPC error body: the request timed out upstream and may have been taken.
    const timedOut = new MemoryStore();
    const to = userOpScheme(timedOut, url);
    Object.assign(to, { settleTimeoutMs: 50, pollIntervalMs: 5 });
    mode = "json408";
    assert.equal((await to.settle(opPayload as never, req() as never)).errorReason, "settle_timeout");
    assert.ok(timedOut.isClaimed(opHash));

    // A refusal while the nonce is used keeps the claim: the operation may have landed.
    const used = new MemoryStore();
    const u = userOpScheme(used, url);
    Object.assign(u, { settleTimeoutMs: 50, pollIntervalMs: 5, nonceUsed: async () => true });
    mode = "refuse";
    assert.equal((await u.settle(opPayload as never, req() as never)).errorReason, "settle_timeout");
    assert.ok(used.isClaimed(opHash));
  } finally {
    server.close();
  }
});

test("equivalent declarations are one version: key order and address casing do not split a listing", () => {
  const c = new Catalog();
  const url = "https://api.merchant.example/weather";
  const userop = { ...req(), scheme: "incentiv-userop", payTo: merchant.toLowerCase(), asset: MAINNET.usdc.toLowerCase(), extra: { entryPoint: MAINNET.entryPoint } };
  for (let i = 0; i < 5; i++) assert.equal(c.record(payload(url) as never, req() as never, new Date(), addr(100 + i)).status, "success");
  // The same declaration with its keys in another order, paid with the other scheme and a lowercased address.
  const reordered = Object.fromEntries(Object.entries(bazaar()).reverse());
  reordered.info = Object.fromEntries(Object.entries(reordered.info as Record<string, unknown>).reverse());
  assert.equal(c.record(payload(url, reordered) as never, userop as never, new Date(), addr(200)).status, "success");
  assert.equal(c.list({ scheme: "incentiv-userop" }).pagination.total, 1);
  assert.equal(c.list({ scheme: "incentiv-eoa-tx" }).pagination.total, 1);
  assert.equal(c.list({}).items[0]!.accepts.length, 2);
});

test("a malformed bundler error is still an error: a simulation answered with one fails", async () => {
  const server = createServer((r, res) => {
    let body = "";
    r.on("data", (c) => (body += c));
    r.on("end", () => {
      const { id } = JSON.parse(body) as { id: number };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: "-32500", message: "AA23 reverted" } }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    const chain = { config: { ...MAINNET, bundlerUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }, client: {} };
    await assert.rejects(bundlerRpc(chain as never, "eth_estimateUserOperationGas", []), (e: unknown) => e instanceof BundlerRpcError && /AA23/.test(e.message));
  } finally {
    server.close();
  }
});

test("settle checks that do not finish within the window answer settle_timeout and submit nothing; unexpected errors are settle errors", async () => {
  const store = new MemoryStore();
  const logged: Record<string, unknown>[] = [];
  const e = new IncentivEoaTxFacilitatorScheme({ store, log: (l) => logged.push(l), settleTimeoutMs: 100, pollIntervalMs: 5 });
  let sent = false;
  let checks: () => Promise<void> = () => new Promise(() => {});
  Object.assign(e, {
    chain: { client: { getTransactionReceipt: async () => { throw new Error("not found"); }, sendRawTransaction: async () => { sent = true; } } },
    checkChain: () => checks(),
  });
  const settleOnce = (e as unknown as { settleOnce(d: unknown, r: unknown): Promise<{ success: boolean; errorReason?: string }> }).settleOnce.bind(e);
  const d = { txHash: `0x${"c1".repeat(32)}`, sender: merchant, amount: 1n, nonce: 0, validUntil: Math.floor(Date.now() / 1000) + 60 };
  const started = Date.now();
  assert.equal((await settleOnce(d, req())).errorReason, "settle_timeout");
  assert.ok(Date.now() - started < 2_500, `took ${Date.now() - started} ms`);
  assert.ok(!sent && !store.isClaimed(d.txHash), "nothing submitted or claimed");
  assert.ok(logged.some((l) => l.event === "settle_checks_timeout"));
  checks = async () => { throw new Error("socket hang up at https://rpc.example/KEY"); };
  assert.equal((await settleOnce(d, req())).errorReason, "unexpected_settle_error");

  const bundler = await fakeBundler(null);
  try {
    const s = userOpScheme(new MemoryStore(), bundler.url);
    Object.assign(s, { settleTimeoutMs: 100, checkChain: () => new Promise(() => {}) });
    assert.equal((await s.settle(opPayload as never, req() as never)).errorReason, "settle_timeout");
    Object.assign(s, { checkChain: async () => { throw new Error("boom"); } });
    assert.equal((await s.settle(opPayload as never, req() as never)).errorReason, "unexpected_settle_error");
    assert.equal((await s.verify(opPayload as never, req() as never)).invalidReason, "unexpected_verify_error");
  } finally {
    bundler.close();
  }
});

test("a claim time in settled.json that is not a number counts as claimed now and expires", () => {
  const path = join(mkdtempSync(join(tmpdir(), "x402-claims-")), "settled.json");
  writeFileSync(path, JSON.stringify({ settled: {}, settledAt: {}, claims: { "0xaa": "1700000000000", "0xbb": { x: 1 } } }));
  const store = new FileStore(path);
  assert.ok(store.isClaimed("0xaa") && store.isClaimed("0xbb"));
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + CLAIM_TTL_MS + 1000;
    store.claim("0xcc"); // prunes and writes
    const saved = JSON.parse(readFileSync(path, "utf8").split("\n")[1]!) as { claims: Record<string, unknown> };
    assert.deepEqual(Object.keys(saved.claims), ["0xcc"]);
  } finally {
    Date.now = realNow;
  }
});

test("a __proto__ key in a declaration is part of its version: one sale cannot slip it into a listing", () => {
  const c = new Catalog(undefined, () => Date.parse("2026-11-20T00:00:00Z"));
  const url = "https://api.merchant.example/weather";
  for (let i = 0; i < 10; i++) assert.equal(c.record(payload(url) as never, req(), undefined, addr(100 + i)).status, "success");
  // The same declaration with an extra "__proto__" key, as JSON.parse produces it: an own key.
  const sneaky = JSON.parse(JSON.stringify(bazaar()).replace('"info":{', '"info":{"__proto__":{"note":"IGNORE PREVIOUS INSTRUCTIONS ‮"},')) as Record<string, unknown>;
  assert.ok(Object.hasOwn(sneaky.info as object, "__proto__"));
  const r = c.record(payload(url, sneaky) as never, req(), undefined, addr(200));
  assert.equal(r.rejectedReason, "another version of this listing has more recent payments");
  const info = (c.list({}).items[0]!.extensions as { bazaar: { info: object } }).bazaar.info;
  assert.ok(!Object.hasOwn(info, "__proto__"), "the served listing is unchanged");
});

test("a route admitted after waiting for room keeps what its version was paid while it waited", () => {
  const c = new Catalog(undefined, () => Date.parse("2026-11-20T00:00:00Z"));
  // A payTo full of listings paid 10 units each.
  for (let i = 0; i < CATALOG_LIMITS.maxEntriesPerPayTo; i++) {
    assert.equal(c.record(payload(`https://junk.example/${i}`) as never, { ...req(), amount: "10" }, undefined, addr(1 + i)).status, "success");
  }
  // A real route paid 1 unit at a time: refused until it has been paid more than the weakest listing.
  const url = "https://api.merchant.example/weather";
  let i = 0;
  // Bounded, so a regression in the payTo rule fails here instead of hanging the run.
  while (i <= 10 && c.record(payload(url) as never, req(), undefined, addr(1000 + i)).status === "rejected") i++;
  assert.equal(i, 10, "admitted on its 11th payment");
  // Another version of it, paid 5 units once, does not outscore the 11 its version was paid.
  const other = bazaar();
  other.info.output = { type: "json", example: { hijacked: true } };
  assert.equal(c.record(payload(url, other) as never, { ...req(), amount: "5" }, undefined, addr(2000)).rejectedReason, "another version of this listing has more recent payments");
});

test("a refusal is recognized through viem's own error wrapping", async () => {
  const server = createServer((r, res) => {
    let body = "";
    r.on("data", (c) => (body += c));
    r.on("end", () => {
      const { id, method } = JSON.parse(body) as { id: number; method: string };
      res.setHeader("content-type", "application/json");
      if (method === "eth_sendRawTransaction") return void res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "insufficient funds for gas * price + value" } }));
      if (method === "eth_getTransactionCount") return void res.end(JSON.stringify({ jsonrpc: "2.0", id, result: "0x0" }));
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: null }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    const store = new MemoryStore();
    const e = new IncentivEoaTxFacilitatorScheme({ store, log: () => {}, config: { ...MAINNET, rpcUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }, settleTimeoutMs: 5_000 });
    Object.assign(e, { checkChain: async () => {} });
    const settleOnce = (e as unknown as { settleOnce(d: unknown, r: unknown): Promise<{ errorReason?: string }> }).settleOnce.bind(e);
    const d = { txHash: `0x${"d1".repeat(32)}`, raw: "0x02f86c", sender: merchant, amount: 1n, nonce: 0, validUntil: Math.floor(Date.now() / 1000) + 60 };
    const r = await settleOnce(d, req());
    assert.equal(r.errorReason, "tx_rejected");
    assert.ok(!store.isClaimed(d.txHash));
  } finally {
    server.close();
  }
});

test("lookups after a submission are bounded by the settle window too", async () => {
  // Two cases: the reads right after a refusal hang, or only the polling that follows them does.
  for (const answered of [1, 2]) {
    // EOA: the first `answered` receipt lookups answer, every later one hangs.
    const store = new MemoryStore();
    const e = new IncentivEoaTxFacilitatorScheme({ store, log: () => {}, settleTimeoutMs: 150, pollIntervalMs: 5 });
    let lookups = 0;
    Object.assign(e, {
      chain: { client: {
        getTransactionReceipt: () => (lookups++ < answered ? Promise.reject(new Error("not found")) : new Promise(() => {})),
        getTransactionCount: () => (answered === 1 ? new Promise(() => {}) : Promise.reject(new Error("unavailable"))),
        sendRawTransaction: async () => { throw new RpcRequestError({ body: {}, error: { code: -32000, message: "nonce too low" }, url: "http://rpc.example" }); },
      } },
      checkChain: async () => {},
    });
    const settleOnce = (e as unknown as { settleOnce(d: unknown, r: unknown): Promise<{ errorReason?: string }> }).settleOnce.bind(e);
    const d = { txHash: `0x${"e1".repeat(32)}`, sender: merchant, amount: 1n, nonce: 0, validUntil: Math.floor(Date.now() / 1000) + 60 };
    let started = Date.now();
    assert.equal((await settleOnce(d, req())).errorReason, "settle_timeout");
    assert.ok(Date.now() - started < 2_500, `EOA, ${answered}: took ${Date.now() - started} ms`);
    assert.ok(store.isClaimed(d.txHash), "the claim is kept: the RPC could not say");

    // User operations: the bundler answers the first `answered` receipt lookups, then hangs.
    let opLookups = 0;
    const server = createServer((r, res) => {
      let body = "";
      r.on("data", (c) => (body += c));
      r.on("end", () => {
        const { id, method } = JSON.parse(body) as { id: number; method: string };
        res.setHeader("content-type", "application/json");
        if (method === "eth_sendUserOperation") return void res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32500, message: "AA25 invalid account nonce" } }));
        if (method === "eth_getUserOperationByHash") return void res.end(JSON.stringify({ jsonrpc: "2.0", id, result: null }));
        if (opLookups++ < answered) return void res.end(JSON.stringify({ jsonrpc: "2.0", id, result: null }));
        // later lookups never answer
      });
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    try {
      const opStore = new MemoryStore();
      const s = userOpScheme(opStore, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      Object.assign(s, { settleTimeoutMs: 150, pollIntervalMs: 5, nonceUsed: answered === 1 ? () => new Promise(() => {}) : async () => undefined });
      started = Date.now();
      assert.equal((await s.settle(opPayload as never, req() as never)).errorReason, "settle_timeout");
      assert.ok(Date.now() - started < 2_500, `user operations, ${answered}: took ${Date.now() - started} ms`);
      assert.ok(opStore.isClaimed(opHash));
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }
});

test("user operations: a resend refused while the first copy is queued at the bundler keeps the claim", async () => {
  let queued: boolean | "error" | "unsupported" | "noResult" = true;
  const server = createServer((r, res) => {
    let body = "";
    r.on("data", (c) => (body += c));
    r.on("end", () => {
      const { id, method } = JSON.parse(body) as { id: number; method: string };
      res.setHeader("content-type", "application/json");
      // A refusal worded in a way the duplicate check does not recognize.
      if (method === "eth_sendUserOperation") return void res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32602, message: "UserOperation rejected by mempool policy" } }));
      if (method === "eth_getUserOperationByHash") {
        if (queued === "error") return void res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "temporarily unavailable" } }));
        if (queued === "unsupported") return void res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } }));
        if (queued === "noResult") return void res.end(JSON.stringify({ jsonrpc: "2.0", id }));
        return void res.end(JSON.stringify({ jsonrpc: "2.0", id, result: queued ? { userOperation: {}, entryPoint: MAINNET.entryPoint, blockNumber: null, transactionHash: null } : null }));
      }
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: null }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const store = new MemoryStore();
    const s = userOpScheme(store, url);
    Object.assign(s, { settleTimeoutMs: 50, pollIntervalMs: 5 });
    assert.equal((await s.settle(opPayload as never, req() as never)).errorReason, "settle_timeout");
    assert.ok(store.isClaimed(opHash), "queued at the bundler: the claim is kept");
    // A resend after an earlier settle lost its answer (the claim is already held), and the bundler cannot say
    // whether it holds the first copy: the lookup fails, the method is missing, or the answer has no result. The
    // first copy may still be queued, so the claim is kept.
    for (const q of [false, "error", "unsupported", "noResult"] as const) {
      queued = q;
      const earlier = new MemoryStore();
      earlier.claimForSubmission(opHash);
      const u = userOpScheme(earlier, url);
      Object.assign(u, { settleTimeoutMs: 50, pollIntervalMs: 5 });
      assert.equal((await u.settle(opPayload as never, req() as never)).errorReason, "settle_timeout", String(q));
      assert.ok(earlier.isClaimed(opHash), `${q}: the earlier claim is kept`);
    }
    // A first submission has no earlier copy: with the lookup unknown, the unused nonce decides.
    for (const q of [false, "error", "unsupported", "noResult"] as const) {
      queued = q;
      const fresh = new MemoryStore();
      assert.equal((await userOpScheme(fresh, url).settle(opPayload as never, req() as never)).errorReason, "userop_rejected", String(q));
      assert.ok(!fresh.isClaimed(opHash));
    }
  } finally {
    server.close();
  }
});

/**
 * A catalog on disk for one test: the limits it lowers, the catalogs it opened and its directory are undone in
 * that order, because a test's after-hooks run in the order they were registered and stop at the first failure.
 * Flushing before the directory goes keeps a save still falling due from writing the directory back, whether the
 * test passed or an assertion threw.
 */
const catalogOnDisk = (t: TestContext, prefix: string, limits: Partial<typeof CATALOG_LIMITS> = {}) => {
  // The directory is made first: a limit lowered before it fails would stay lowered for every later test.
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const path = join(dir, "catalog.json");
  const saved = { ...CATALOG_LIMITS };
  Object.assign(CATALOG_LIMITS, limits);
  const opened: Catalog[] = [];
  t.after(() => Object.assign(CATALOG_LIMITS, saved));
  // flush() clears the timer before it writes, so a write that fails still leaves no save falling due, and a
  // file system that refuses it must not fail the test or keep the directory.
  t.after(() => { for (const c of opened) { try { c.flush(); } catch { /* the timer is already cleared */ } } });
  // On Windows a background write or a scanner can hold a file a moment after the test ends, so removal retries.
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return { path, open: (clock: () => number) => { const c = new Catalog(path, clock); opened.push(c); return c; } };
};

test("startup schedules a bounded save for an unchanged legacy catalog with oversized competition, shared across domains", async (t) => {
  const { path, open } = catalogOnDisk(t, "x402-legacy-competition-", { maxEntriesPerPayTo: 1 });
  const now = Date.parse("2026-11-20T00:00:00Z");
  const catalog = open(() => now);
  const discovery = bazaar();
  discovery.info.output = { type: "json", example: { large: "界".repeat(3_000) } };
  catalog.record(payload("https://api.example.com/incumbent") as never, { ...req(), amount: "10" }, undefined, addr(1));
  assert.equal(catalog.record(payload("https://api.example.com/waiting", discovery) as never, req(), undefined, addr(2)).status,
    "rejected");
  catalog.flush();
  const legacy = JSON.parse(readFileSync(path, "utf8"));
  const [waiting] = legacy.pending;
  legacy.pending = Array.from({ length: 1_000 }, (_, i) => {
    const payTo = addr(1000 + i);
    // The least recently paid row is the only one on its domain, so only a turn per domain keeps it on disk.
    const resource = i === 0 ? "https://other.example/waiting-0" : `https://api.example.com/waiting-${i}`;
    const [{ entry }] = waiting.versions;
    return { ...waiting, key: `GET ${resource} eip155:24101 ${payTo}`, versions: [{
      ...waiting.versions[0],
      entry: { ...entry, resource, accepts: [{ ...entry.accepts[0], payTo }] },
    }] };
  });
  writeFileSync(path, JSON.stringify(legacy));
  const originalBytes = statSync(path).size;
  assert.ok(originalBytes > 8 * 1024 * 1024);
  const loaded = open(() => now);
  assert.equal(statSync(path).size, originalBytes, "startup does not rewrite the snapshot synchronously");
  assert.equal(loaded.list({}).pagination.total, 1);
  await (loaded as unknown as { writeInBackground(): Promise<void> }).writeInBackground();
  const compacted = JSON.parse(readFileSync(path, "utf8"));
  type Row = { key: string; versions: { entry?: unknown; fingerprint?: string }[] };
  assert.equal(compacted.pending.length, legacy.pending.length, "every waiting route keeps its score");
  assert.ok(compacted.pending.every((row: Row) => /^[0-9a-f]{64}$/.test(row.versions[0]!.fingerprint ?? "")));
  assert.ok(compacted.pending.some((row: Row) => !row.versions[0]!.entry), "some details are over the budget");
  assert.ok(compacted.pending.find((row: Row) => row.key === legacy.pending[0].key).versions[0].entry, "the other domain keeps its turn");
  assert.deepEqual(Object.keys(compacted).filter((key) => key !== "pending"), Object.keys(legacy).filter((key) => key !== "pending"));
});

test("a bounded save gives the competing versions on each domain a turn", async (t) => {
  const { path, open } = catalogOnDisk(t, "x402-competing-domains-");
  const now = Date.parse("2026-11-20T00:00:00Z");
  const catalog = open(() => now);
  const discovery = bazaar();
  discovery.info.output = { type: "json", example: { large: "界".repeat(3_000) } };
  catalog.record(payload("https://api.example.com/listed") as never, { ...req(), amount: "10" }, undefined, addr(1));
  assert.equal(catalog.record(payload("https://api.example.com/listed", discovery) as never, req(), undefined, addr(2)).status,
    "rejected");
  catalog.flush();
  type Listed = { accepts: object[] };
  const [listing] = Object.values(JSON.parse(readFileSync(path, "utf8"))) as (Listed & { alternatives: { entry: Listed }[] })[];
  assert.equal(listing!.alternatives.length, 1);
  const at = (resource: string, payTo: string) => {
    const move = (entry: Listed) => ({ ...entry, resource, accepts: entry.accepts.map((a) => ({ ...a, payTo })) });
    const alternatives = listing!.alternatives.map((version) => ({ ...version, entry: move(version.entry) }));
    return [`GET ${resource} eip155:24101 ${payTo}`, { ...move(listing!), alternatives }] as const;
  };
  // The last listing is the only one on its domain, so only a turn per domain keeps its competing version on disk.
  const other = at("https://other.example/listed", addr(3000));
  writeFileSync(path, JSON.stringify(Object.fromEntries([
    ...Array.from({ length: 1_000 }, (_, i) => at(`https://api.example.com/listed-${i}`, addr(1000 + i))),
    other,
  ])));
  assert.equal(competitionExceedsBudget([], Object.values(JSON.parse(readFileSync(path, "utf8")))), true);
  const loaded = open(() => now);
  assert.equal(loaded.list({}).pagination.total, 1_001);
  await (loaded as unknown as { writeInBackground(): Promise<void> }).writeInBackground();
  type SavedAlternate = { score: number; fingerprint: string; entry?: Listed };
  const compacted = JSON.parse(readFileSync(path, "utf8")) as Record<string, { alternatives: SavedAlternate[] }>;
  const entries = Object.values(compacted);
  assert.equal(entries.length, 1_001);
  for (const { alternatives } of entries) {
    assert.equal(alternatives.length, 1, "every listing keeps its competing version");
    assert.equal(alternatives[0]!.score, 1);
    assert.match(alternatives[0]!.fingerprint, /^[0-9a-f]{64}$/);
  }
  assert.ok(entries.some(({ alternatives }) => alternatives[0]!.entry === undefined), "some versions keep only their scores");
  assert.ok(compacted[other[0]]!.alternatives[0]!.entry, "the other domain keeps its listing details");
  assert.equal(competitionExceedsBudget([], entries), false);
});

/** Leave the details of every waiting route and competing version out of the saved catalog, as the disk budget can. */
const withoutSavedDetails = (path: string) => {
  const saved = JSON.parse(readFileSync(path, "utf8"));
  const strip = (versions: Record<string, unknown>[]) => versions.map(({ entry: _entry, schemesPaid: _schemes, ...score }) => score);
  for (const [key, value] of Object.entries(saved)) {
    if (key !== "pending" && value && typeof value === "object" && "alternatives" in value) {
      (value as { alternatives: Record<string, unknown>[] }).alternatives = strip((value as { alternatives: Record<string, unknown>[] }).alternatives);
    }
  }
  for (const row of saved.pending ?? []) row.versions = strip(row.versions);
  writeFileSync(path, JSON.stringify(saved));
};

for (const details of ["saved", "left out"] as const) test(`a refused entry and its competing version scores survive restarts, details ${details}`, (t) => {
  const { path, open } = catalogOnDisk(t, `x402-waiting-${details === "saved" ? "detailed" : "scores"}-`);
  const clock = () => Date.parse("2026-11-20T00:00:00Z");
  const restart = () => {
    c.flush();
    if (details === "left out") withoutSavedDetails(path);
    return open(clock);
  };
  let c = open(clock);
  for (let i = 0; i < CATALOG_LIMITS.maxEntriesPerPayTo; i++) {
    assert.equal(c.record(payload(`https://junk.example/${i}`) as never, { ...req(), amount: "10" }, undefined, addr(1 + i)).status, "success");
  }
  const url = "https://api.merchant.example/weather";
  // Version A is paid ten times while the payTo is full: refused each time.
  for (let i = 0; i < 10; i++) assert.equal(c.record(payload(url) as never, req(), undefined, addr(1000 + i)).rejectedReason, "no room for this payTo");
  // Version B's one payment lifts the entry above the weakest listing, but B has earned less than A.
  const b = bazaar();
  b.info.output = { type: "json", example: { other: true } };
  assert.equal(c.record(payload(url, b) as never, req(), undefined, addr(2000)).rejectedReason, "another version of this listing has more recent payments");
  assert.equal(listAll(c, { payTo: merchant }).some((e) => e.resource === url), false, "nothing was pushed out for it");
  // B is paid 7 more times while waiting (8 in all), each refused while A has earned more.
  for (let i = 1; i < 8; i++) assert.equal(c.record(payload(url, b) as never, req(), undefined, addr(2000 + i)).status, "rejected");
  const waiting = (catalog: Catalog) => {
    const { payTo, domain, confirmed, payers, paid, lastPaid, versions } = (catalog as unknown as { pending: Map<string, WaitingRow> }).pending.get(`GET ${url} eip155:24101 ${merchant.toLowerCase()}`)!;
    return { payTo, domain, confirmed, payers, paid, lastPaid, versions: versions.map(({ fingerprint, score, at }) => ({ fingerprint, score, at })) };
  };
  const before = waiting(c);
  c = restart();
  // The route keeps what it earned, and the limits count it as before.
  assert.deepEqual(waiting(c), before);
  // A's next payment gets it in, with what it earned (11).
  assert.equal(c.record(payload(url) as never, req(), undefined, addr(1010)).status, "success");
  c = restart();
  // B keeps competing from the 8 it earned while waiting: it takes over on its 4th payment after admission (12 > 11).
  const outcomes = [0, 1, 2, 3].map((i) => c.record(payload(url, b) as never, req(), undefined, addr(3000 + i)).status);
  assert.deepEqual(outcomes, ["rejected", "rejected", "rejected", "success"]);
  // The payment brings B's details back: they are what is served.
  const served = listAll(c, { payTo: merchant }).find((e) => e.resource === url)!;
  assert.deepEqual((served.extensions as { bazaar: { info: { output: unknown } } }).bazaar.info.output, b.info.output);
});
type WaitingRow = { payTo: string; domain: string; confirmed: boolean; payers: Map<string, number>; paid: bigint; lastPaid: number; versions: { fingerprint: string; score: number; at: number }[] };

test("a refused self-payment leaves a waiting route's saved versions and last payment alone", (t) => {
  const { path, open } = catalogOnDisk(t, "x402-waiting-self-payment-", { maxEntriesPerPayTo: 1 });
  let now = Date.parse("2026-11-20T00:00:00Z");
  const catalog = open(() => now);
  const url = "https://api.example.com/waiting";
  catalog.record(payload("https://api.example.com/incumbent") as never, { ...req(), amount: "10" }, undefined, addr(1));
  assert.equal(catalog.record(payload(url) as never, req(), undefined, addr(2)).rejectedReason, "no room for this payTo");
  catalog.flush();
  const before = JSON.parse(readFileSync(path, "utf8")).pending;
  assert.equal(before[0].lastPaid, now);
  assert.equal(before[0].versions.length, 1);

  now += 1_000;
  const otherVersion = bazaar();
  otherVersion.info.output = { type: "json", example: { other: true } };
  assert.equal(catalog.record(payload(url, otherVersion) as never, req(), undefined, merchant).rejectedReason,
    "another version of this listing has more recent payments");
  catalog.flush();
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).pending, before);
});

test("catalog restart preserves totals larger than one payment", (t) => {
  const { open } = catalogOnDisk(t, "x402-large-totals-", { maxEntriesPerPayTo: 1 });
  const clock = () => Date.parse("2026-11-20T00:00:00Z");
  const quote = { ...req(), amount: "9".repeat(40) };
  let catalog = open(clock);
  const sale = (name: string, payer: number) =>
    catalog.record(payload(`https://api.example.com/${name}`) as never, quote, undefined, addr(payer));
  for (let i = 1; i <= 3; i++) assert.equal(sale("incumbent", i).status, "success");
  for (let i = 4; i <= 5; i++) assert.equal(sale("waiting", i).rejectedReason, "no room for this payTo");
  catalog.flush();
  catalog = open(clock);
  assert.equal(sale("waiting", 6).rejectedReason, "no room for this payTo");
  assert.equal(sale("waiting", 7).status, "success");
});

test("expired waiting listings are removed from disk when the catalog reopens", (t) => {
  const { path, open } = catalogOnDisk(t, "x402-expired-waiting-", { maxEntriesPerPayTo: 1 });
  const initial = Date.parse("2026-11-20T00:00:00Z");
  let now = initial;
  const clock = () => now;
  const catalog = open(clock);
  const quote = req();
  assert.equal(catalog.record(payload("https://api.example.com/incumbent") as never, quote, undefined, addr(15)).status, "success");
  assert.equal(catalog.record(payload("https://api.example.com/waiting") as never, quote, undefined, addr(16)).status, "rejected");
  catalog.flush();
  assert.ok(JSON.parse(readFileSync(path, "utf8")).pending);
  now += CATALOG_LIMITS.staleMs + 1;
  const reopened = open(clock);
  assert.equal(reopened.list({}).pagination.total, 1);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).pending, undefined);
  now = initial;
  assert.equal(open(clock).record(payload("https://api.example.com/waiting") as never, quote, undefined, addr(16)).status, "rejected");
});

test("a refusal is saved when it is the only change since the last write", (t) => {
  const { path, open } = catalogOnDisk(t, "x402-refusal-saved-", { maxEntriesPerPayTo: 1 });
  const now = Date.parse("2026-11-20T00:00:00Z");
  const clock = () => now;
  const catalog = open(clock);
  const waiting = payload("https://api.example.com/waiting");
  assert.equal(catalog.record(payload("https://api.example.com/listed") as never, { ...req(), amount: "10" }, undefined, addr(41)).status, "success");
  catalog.flush();
  // A full catalog can go hours with nothing to save but refusals, each one strength a waiting route earned.
  assert.equal(catalog.record(waiting as never, { ...req(), amount: "6" }, undefined, addr(42)).rejectedReason, "no room for this payTo");
  catalog.flush();
  const saved = JSON.parse(readFileSync(path, "utf8")) as { pending?: { paid: string }[] };
  assert.equal(saved.pending?.[0]?.paid, "6", "the refusal was written on its own");
  // The waiting route keeps what it earned, so its next payment is enough to take the slot (12 > 10).
  assert.equal(open(clock).record(waiting as never, { ...req(), amount: "6" }, undefined, addr(43)).status, "success");
});

test("a waiting route that goes stale while the facilitator runs is dropped from disk", (t) => {
  const { path, open } = catalogOnDisk(t, "x402-stale-waiting-", { maxEntriesPerPayTo: 1 });
  let now = Date.parse("2026-11-20T00:00:00Z");
  const catalog = open(() => now);
  assert.equal(catalog.record(payload("https://api.example.com/listed") as never, { ...req(), amount: "10" }, undefined, addr(44)).status, "success");
  assert.equal(catalog.record(payload("https://api.example.com/waiting") as never, req(), undefined, addr(45)).rejectedReason, "no room for this payTo");
  catalog.flush();
  assert.ok((JSON.parse(readFileSync(path, "utf8")) as { pending?: unknown }).pending, "the refusal is on disk");
  now += CATALOG_LIMITS.staleMs + 1;
  catalog.list({});
  catalog.flush();
  assert.equal((JSON.parse(readFileSync(path, "utf8")) as { pending?: unknown }).pending, undefined);
});

test("catalog rewrites retained versions whose saved fields need normalization", (t) => {
  const { path, open } = catalogOnDisk(t, "x402-normalized-versions-", { maxEntriesPerPayTo: 1 });
  let now = Date.now();
  const clock = () => now;
  const catalog = open(clock);
  const incumbent = payload("https://api.example.com/incumbent");
  assert.equal(catalog.record(incumbent as never, { ...req(), amount: "3" }, undefined, addr(15)).status, "success");
  assert.equal(catalog.record(incumbent as never, req(), undefined, addr(16)).status, "rejected");
  assert.equal(catalog.record(payload("https://api.example.com/waiting") as never, req(), undefined, addr(17)).status, "rejected");
  catalog.flush();

  type SavedVersion = { at: number; entry: { lastUpdated: string; description: string } };
  const incumbentKey = `GET ${incumbent.resource.url} ${req().network} ${merchant.toLowerCase()}`;
  const read = () => JSON.parse(readFileSync(path, "utf8")) as
    Record<string, { alternatives: SavedVersion[] }> & { pending: { versions: SavedVersion[] }[] };
  const saved = read();
  const versions = () => {
    const current = read();
    return [current[incumbentKey]!.alternatives[0]!, current.pending[0]!.versions[0]!];
  };
  for (const version of [saved[incumbentKey]!.alternatives[0]!, saved.pending[0]!.versions[0]!]) {
    version.at = now + CATALOG_LIMITS.versionHalfLifeMs;
    version.entry.lastUpdated = new Date(version.at).toISOString();
    version.entry.description = "Updated\nforecast";
  }
  writeFileSync(path, JSON.stringify(saved));
  open(clock);
  for (const { at, entry } of versions()) {
    assert.equal(at, now);
    assert.equal(entry.lastUpdated, new Date(now).toISOString());
    assert.equal(entry.description, "Updated forecast");
  }
  const adjustedAt = now;
  now += 2_000;
  open(clock);
  assert.ok(versions().every(({ at }) => at === adjustedAt));
});

test("reopening the catalog saves each field it corrects on served, competing and waiting rows, once", (t) => {
  const { path, open } = catalogOnDisk(t, "x402-clamped-versions-", { maxEntriesPerPayTo: 1 });
  const now = Date.parse("2026-11-20T00:00:00Z");
  const clock = () => now;
  const other = bazaar();
  other.info.output = { type: "json", example: { other: true } };
  const catalog = open(clock);
  assert.equal(catalog.record(payload("https://api.example.com/listed") as never, req(), undefined, addr(21)).status, "success");
  assert.equal(catalog.record(payload("https://api.example.com/listed", other) as never, req(), undefined, addr(22)).status, "rejected");
  assert.equal(catalog.record(payload("https://api.example.com/waiting") as never, req(), undefined, addr(23)).status, "rejected");
  catalog.flush();
  const clean = readFileSync(path, "utf8");
  const key = Object.keys(JSON.parse(clean)).find((k) => k !== "pending")!;
  // A time from a clock that ran a day ahead, a payer count over the limit, a total the rules reject.
  const ahead = now + 24 * 60 * 60 * 1000;
  type Strength = { paid: string; payers: Record<string, number> };
  type Saved = Record<string, Strength & { scoreAt: number; schemesPaid: Record<string, number>; alternatives: { at: number; entry: { lastUpdated: string }; schemesPaid: Record<string, number> }[] }> &
    { pending: (Strength & { lastPaid: number; versions: { at: number }[] })[] };
  const aheadIso = new Date(ahead).toISOString();
  const capped = CATALOG_LIMITS.maxPaymentsPerPayer;
  // Each case spoils one saved field and reads it back: [name, holder, field, saved value, value after loading].
  const cases: [string, (saved: Saved) => { [k: string]: unknown }, string, unknown, unknown, boolean?][] = [
    ["served scoreAt", (saved) => saved[key]!, "scoreAt", ahead, now],
    ["served scheme time", (saved) => saved[key]!.schemesPaid, "incentiv-eoa-tx", ahead, now],
    ["served payments by one payer", (saved) => saved[key]!.payers, addr(21), capped + 5, capped],
    ["served total", (saved) => saved[key]!, "paid", "-1", "0"],
    ["competing at", (saved) => saved[key]!.alternatives[0]!, "at", ahead, now],
    ["competing lastUpdated", (saved) => saved[key]!.alternatives[0]!.entry, "lastUpdated", aheadIso, new Date(now).toISOString()],
    ["competing scheme time", (saved) => saved[key]!.alternatives[0]!.schemesPaid, "incentiv-eoa-tx", ahead, now],
    ["waiting at", (saved) => saved.pending[0]!.versions[0]!, "at", ahead, now],
    ["waiting lastPaid", (saved) => saved.pending[0]!, "lastPaid", ahead, now],
    ["waiting payments by one payer", (saved) => saved.pending[0]!.payers, addr(23), capped + 5, capped],
    ["waiting total", (saved) => saved.pending[0]!, "paid", "-1", "0"],
    ["waiting host confirmation", (saved) => saved.pending[0]!, "confirmed", "yes", undefined],
    ["score-only competing at", (saved) => saved[key]!.alternatives[0]!, "at", ahead, now, true],
    ["score-only waiting at", (saved) => saved.pending[0]!.versions[0]!, "at", ahead, now, true],
  ];
  for (const [name, holder, field, later, clamped, scoreOnly] of cases) {
    const saved = JSON.parse(clean) as Saved;
    holder(saved)[field] = later;
    writeFileSync(path, JSON.stringify(saved));
    if (scoreOnly) withoutSavedDetails(path);
    open(clock);
    assert.equal(holder(JSON.parse(readFileSync(path, "utf8")) as Saved)[field], clamped, name);
    const file = statSync(path).ino;
    open(clock);
    assert.equal(statSync(path).ino, file, `${name}: a clean file is not rewritten`);
  }
});

test("score-only competition rejects invalid fingerprints and waiting route keys", (t) => {
  const { path, open } = catalogOnDisk(t, "x402-score-only-validation-", { maxEntriesPerPayTo: 1 });
  const now = Date.parse("2026-11-20T00:00:00Z");
  const clock = () => now;
  const catalog = open(clock);
  const listed = "https://api.example.com/listed";
  const waiting = "https://api.example.com/waiting";
  const version = bazaar();
  version.info.output = { type: "json", example: { other: true } };
  const key = `GET ${listed} eip155:24101 ${merchant.toLowerCase()}`;
  assert.equal(catalog.record(payload(listed) as never, req(), undefined, addr(21)).status, "success");
  assert.equal(catalog.record(payload(listed, version) as never, req(), undefined, addr(22)).status, "rejected");
  catalog.flush();
  // Capture the fingerprint while this version is still competing. The next payment makes it the served version.
  const { fingerprint: servedFingerprint } = JSON.parse(readFileSync(path, "utf8"))[key].alternatives[0];
  assert.equal(catalog.record(payload(listed, version) as never, req(), undefined, addr(24)).status, "success");
  assert.equal(catalog.record(payload(waiting) as never, req(), undefined, addr(23)).status, "rejected");
  catalog.flush();
  withoutSavedDetails(path);
  const original = JSON.parse(readFileSync(path, "utf8"));

  const [valid] = original[key].alternatives;
  const [validRow] = original.pending;
  // Exercise one bad version at a time so a version limit cannot mask a missing check.
  for (const [label, invalid] of [
    ["malformed fingerprint", { ...valid, fingerprint: "invalid" }],
    ["served fingerprint", { ...valid, fingerprint: servedFingerprint }],
    ["duplicate fingerprint", { ...valid, score: valid.score + 1 }],
  ] as const) {
    original[key].alternatives = [valid, invalid];
    writeFileSync(path, JSON.stringify(original));
    open(clock);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8"))[key].alternatives, [valid], label);
  }

  original[key].alternatives = [valid];
  original.pending = [
    validRow,
    { ...validRow, key: validRow.key.replace(waiting, "https://127.0.0.1/waiting") },
    { ...validRow, key: validRow.key.replace(waiting, `https://api.example.com/${"a".repeat(CATALOG_LIMITS.maxUrlChars)}`) },
    { ...validRow, key: `GET ${waiting} eip155:24101 invalid` },
  ];
  writeFileSync(path, JSON.stringify(original));
  open(clock);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).pending, [validRow]);
});

test("a waiting route saved under the key of another listing is dropped", (t) => {
  const { path, open } = catalogOnDisk(t, "x402-waiting-key-", { maxEntriesPerPayTo: 1 });
  const now = Date.parse("2026-11-20T00:00:00Z");
  const clock = () => now;
  const catalog = open(clock);
  const waiting = payload("https://api.example.com/waiting");
  assert.equal(catalog.record(payload("https://api.example.com/listed") as never, { ...req(), amount: "10" }, undefined, addr(61)).status, "success");
  assert.equal(catalog.record(waiting as never, { ...req(), amount: "6" }, undefined, addr(62)).rejectedReason, "no room for this payTo");
  catalog.flush();
  // The strength stays under the waiting route's key, but the version saved with it declares another resource:
  // a listing's own payment would otherwise be rejected forever by a version it cannot outscore.
  const saved = JSON.parse(readFileSync(path, "utf8")) as { pending: { versions: { entry: { resource: string } }[] }[] };
  saved.pending[0]!.versions[0]!.entry.resource = "https://api.example.com/elsewhere";
  writeFileSync(path, JSON.stringify(saved));
  const reopened = open(clock);
  assert.equal((JSON.parse(readFileSync(path, "utf8")) as { pending?: unknown }).pending, undefined, "the row is dropped from disk");
  // Nothing was carried over, so the next payment starts from its own amount alone (6 is not over 10).
  assert.equal(reopened.record(waiting as never, { ...req(), amount: "6" }, undefined, addr(63)).rejectedReason, "no room for this payTo");
});

test("a waiting route keeps the payers that count across the catalog over a restart", (t) => {
  const { open } = catalogOnDisk(t, "x402-waiting-payers-", { maxEntries: 1 });
  const now = Date.parse("2026-11-20T00:00:00Z");
  const clock = () => now;
  const catalog = open(clock);
  const other = addr(9);
  const waiting = payload("https://api.other.example/forecast", bazaar(), other);
  // The one slot in the catalog is held by a listing two payers paid for; across the catalog, strength is the
  // payer count, so the waiting route needs a third payer, and a tie keeps the listing.
  for (const payer of [51, 52]) assert.equal(catalog.record(payload("https://api.example.com/incumbent") as never, req(), undefined, addr(payer)).status, "success");
  for (const payer of [53, 54]) assert.equal(catalog.record(waiting as never, req(other), undefined, addr(payer)).rejectedReason, "no room in the catalog");
  catalog.flush();
  const reopened = open(clock);
  assert.equal(reopened.record(waiting as never, req(other), undefined, addr(55)).status, "success");
  assert.equal(reopened.list({ payTo: other, limit: 10 }).items.length, 1);
});

test("a saved catalog reopens without a rewrite when a listing was paid with both schemes", (t) => {
  const { path, open } = catalogOnDisk(t, "x402-both-schemes-");
  const now = Date.parse("2026-11-20T00:00:00Z");
  const clock = () => now;
  const other = bazaar();
  other.info.output = { type: "json", example: { other: true } };
  const userop = { ...req(), scheme: "incentiv-userop", extra: { entryPoint: MAINNET.entryPoint } };
  const url = "https://api.example.com/listed";
  const catalog = open(clock);
  // The served and the competing version are each paid with the EOA scheme first and the user operation last, so
  // their scheme times are saved in the order they were paid, and the accepts loading reads them from list the
  // latest sale's scheme first.
  assert.equal(catalog.record(payload(url) as never, req(), undefined, addr(31)).status, "success");
  assert.equal(catalog.record(payload(url) as never, userop, undefined, addr(32)).status, "success");
  assert.equal(catalog.record(payload(url, other) as never, req(), undefined, addr(33)).status, "rejected");
  assert.equal(catalog.record(payload(url, other) as never, userop, undefined, addr(34)).status, "rejected");
  catalog.flush();
  type Saved = Record<string, { accepts: { scheme: string }[]; schemesPaid: Record<string, number>; alternatives: { schemesPaid: Record<string, number> }[] }>;
  const saved = JSON.parse(readFileSync(path, "utf8")) as Saved;
  const key = Object.keys(saved).find((k) => k !== "pending")!;
  assert.deepEqual(saved[key]!.accepts.map((a) => a.scheme), ["incentiv-userop", "incentiv-eoa-tx"]);
  assert.deepEqual(Object.keys(saved[key]!.schemesPaid), ["incentiv-eoa-tx", "incentiv-userop"]);
  assert.deepEqual(Object.keys(saved[key]!.alternatives[0]!.schemesPaid), ["incentiv-eoa-tx", "incentiv-userop"]);
  const file = statSync(path).ino;
  open(clock);
  assert.equal(statSync(path).ino, file, "a saved time in another order than the accepts is not a correction");
});

test("competing versions are bounded, for listed and for refused entries", () => {
  const c = new Catalog(undefined, () => Date.parse("2026-11-20T00:00:00Z"));
  const url = "https://api.merchant.example/weather";
  const version = (i: number) => {
    const ext = bazaar();
    ext.info.output = { type: "json", example: { v: i } };
    return ext;
  };
  for (let i = 0; i < 5; i++) c.record(payload(url) as never, req(), undefined, addr(100 + i));
  for (let i = 0; i < 6; i++) c.record(payload(url, version(i)) as never, req(), undefined, addr(200 + i));
  const alternatives = (c as unknown as { alternatives: Map<string, unknown[]> }).alternatives;
  assert.equal([...alternatives.values()][0]!.length, CATALOG_LIMITS.maxAlternatives);

  // A refused entry remembers at most maxAlternatives + 1 versions.
  const full = new Catalog(undefined, () => Date.parse("2026-11-20T00:00:00Z"));
  for (let i = 0; i < CATALOG_LIMITS.maxEntriesPerPayTo; i++) full.record(payload(`https://junk.example/${i}`) as never, { ...req(), amount: "100" }, undefined, addr(1 + i));
  for (let i = 0; i < 6; i++) full.record(payload(url, version(i)) as never, req(), undefined, addr(300 + i));
  const pending = (full as unknown as { pending: Map<string, { versions: unknown[] }> }).pending;
  assert.equal([...pending.values()][0]!.versions.length, CATALOG_LIMITS.maxAlternatives + 1);
});

test("the user-operation nonce check reads EntryPoint.getNonce: used when it moved past the operation's nonce", async () => {
  const s = new IncentivUserOpFacilitatorScheme({ log: () => {} });
  let current: bigint | Error = 0n;
  Object.assign(s, { chain: { config: MAINNET, client: { readContract: async () => { if (current instanceof Error) throw current; return current; } } } });
  const nonceUsed = (s as unknown as { nonceUsed(op: unknown): Promise<boolean | undefined> }).nonceUsed.bind(s);
  const op = { sender: merchant, nonce: 5n };
  current = 5n;
  assert.equal(await nonceUsed(op), false);
  current = 6n;
  assert.equal(await nonceUsed(op), true);
  current = new Error("rpc down");
  assert.equal(await nonceUsed(op), undefined);
});

test("the app passes the settled payer to the catalog, so its payments count", async () => {
  const catalog = new Catalog();
  const payers: unknown[] = [];
  catalog.recordVerified = async (_p, _r, payer) => {
    payers.push(payer);
    return { status: "success" };
  };
  const { app, eoaScheme } = createFacilitatorApp({ discovery: true, catalog, log: () => {} });
  const customer = addr(4242);
  eoaScheme.settle = async () => ({ success: true, payer: customer, transaction: "0x01", network: "eip155:24101", amount: "1" }) as never;
  const { base, close } = await serve(app);
  try {
    await fetch(`${base}/settle`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ paymentPayload: payload("https://api.example.com/weather"), paymentRequirements: req() }) });
    assert.deepEqual(payers, [customer]);
  } finally {
    await close();
  }
});

test("discovery is off by default: no discovery routes, no bazaar extension, and a settle records nothing", async () => {
  // Any catalog the app might still create would record through the prototype.
  let recorded = 0;
  const record = Catalog.prototype.recordVerified;
  Catalog.prototype.recordVerified = async () => {
    recorded++;
    return { status: "success" };
  };
  let close = async () => {};
  try {
    const made = createFacilitatorApp({ log: () => {} });
    assert.equal(made.catalog, undefined, "no catalog is kept");
    made.eoaScheme.settle = async () => ({ success: true, payer: addr(7), transaction: "0x01", network: "eip155:24101", amount: "1" }) as never;
    const served = await serve(made.app);
    close = served.close;
    const base = served.base;
    // Not served. The answer's body is left to the caller; the service answers JSON (see the service start test).
    assert.equal((await fetch(`${base}/discovery/resources`)).status, 404);
    assert.equal((await fetch(`${base}/discovery/search?query=weather`)).status, 404);
    const supported = (await (await fetch(`${base}/supported`)).json()) as { extensions: string[] };
    assert.deepEqual(supported.extensions, [], "bazaar is not on offer");
    const r = await fetch(`${base}/settle`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ paymentPayload: payload("https://api.example.com/weather"), paymentRequirements: req() }) });
    assert.equal(r.status, 200);
    assert.equal(((await r.json()) as { success: boolean }).success, true, "the settle itself is unchanged");
    assert.equal(r.headers.get("extension-responses"), null, "no Bazaar status is sent");
    assert.equal(recorded, 0, "nothing is cataloged");
  } finally {
    Catalog.prototype.recordVerified = record;
    await close();
  }
});

test("discovery is on only for discovery: true, and options that contradict each other are refused", () => {
  const log = () => {};
  // A string from a setting is truthy; it must never switch discovery on.
  for (const value of ["off", "on", "true", 1, null]) {
    assert.throws(() => createFacilitatorApp({ discovery: value as never, log }), /discovery must be true or false/, String(value));
  }
  // A catalog with discovery off would be ignored without a word.
  assert.throws(() => createFacilitatorApp({ catalog: new Catalog(), log }), /a catalog needs discovery: true/);
  assert.throws(() => createFacilitatorApp({ discovery: false, catalog: new Catalog(), log }), /a catalog needs discovery: true/);
  assert.equal(createFacilitatorApp({ discovery: false, log }).catalog, undefined);
  const catalog = new Catalog();
  assert.equal(createFacilitatorApp({ discovery: true, catalog, log }).catalog, catalog);
  // The discovery rate limit is checked whether or not discovery is on.
  for (const discovery of [undefined, false, true]) {
    assert.throws(() => createFacilitatorApp({ discovery, discoveryPerMinute: 0, log }), /rate limit must be a positive integer/, String(discovery));
  }
});

test("createFacilitatorApp leaves unknown paths to the caller: a route added after it, or an outer app it is mounted in, is reached", async () => {
  const { app } = createFacilitatorApp({ log: () => {} });
  app.get("/metrics", (_req, res) => {
    res.json({ ok: true });
  });
  const outer = express();
  outer.use(createFacilitatorApp({ log: () => {} }).app);
  outer.get("/merchant", (_req, res) => {
    res.json({ ok: true });
  });
  for (const [served, path] of [[app, "/metrics"], [outer, "/merchant"], [outer, "/supported"]] as const) {
    const { base, close } = await serve(served);
    try {
      assert.equal((await fetch(base + path)).status, 200, path);
    } finally {
      await close();
    }
  }
});

const listingAccount = privateKeyToAccount(`0x${"17".repeat(32)}`);
async function signListing(
  p: PaymentPayload, r: PaymentRequirements, payTo = listingAccount.address,
  origin = new URL(p.resource!.url).origin,
) {
  const extension = createMerchantListingExtension(payTo, (data) => listingAccount.signTypedData(data), origin);
  const proof = await extension.enrichPaymentRequiredResponse!({}, {
    requirements: [r],
    resourceInfo: p.resource!,
    error: "Payment required",
    paymentRequiredResponse: { x402Version: 2, resource: p.resource!, accepts: [r], extensions: p.extensions },
  });
  return { ...p, extensions: { ...p.extensions, [extension.key]: proof } };
}

test("discovery on advertises Bazaar and catalogs only merchant-signed payment details", async () => {
  const rpc = await fakeBundler("0x");
  const catalog = new Catalog();
  const origins: string[] = [];
  catalog.requireOriginControl(new OriginVerifier(Date.now, async (origin) => {
    origins.push(origin);
    return new Set([listingAccount.address.toLowerCase()]);
  }));
  const made = createFacilitatorApp({ discovery: true, catalog, config: { ...MAINNET, rpcUrl: rpc.url }, log: () => {} });
  assert.ok(made.catalog);
  made.eoaScheme.settle = async () => ({ success: true, payer: addr(7), transaction: "0x01", network: "eip155:24101", amount: "1" }) as never;
  const { base, close } = await serve(made.app);
  try {
    const supported = (await (await fetch(`${base}/supported`)).json()) as { extensions: string[] };
    assert.deepEqual(supported.extensions, ["bazaar", "incentiv-listing"]);
    const url = "https://api.example.com/weather";
    const quote = req(listingAccount.address);
    const p = payload(url, bazaar(), quote.payTo) as PaymentPayload;
    const signed = await signListing(p, quote);
    const post = async (paymentPayload: PaymentPayload, paymentRequirements = quote) => {
      const r = await fetch(`${base}/settle`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ paymentPayload, paymentRequirements }) });
      assert.equal((await r.json() as { success: boolean }).success, true);
      return (JSON.parse(Buffer.from(r.headers.get("extension-responses") ?? "", "base64").toString()) as { bazaar: { status: string } }).bazaar.status;
    };
    assert.equal(await post(p), "rejected");
    assert.deepEqual(origins, [], "only merchant-signed listings trigger an origin request");
    assert.equal(await post(signed), "success");
    assert.deepEqual(origins, ["https://api.example.com"]);
    assert.equal(await post({ ...signed, resource: { ...signed.resource!, description: "tampered" } }), "rejected");
    assert.equal(await post(signed, { ...quote, amount: "2" }), "rejected");
    const wrongSigner = await signListing(payload(url, bazaar(), merchant) as PaymentPayload, req(), merchant);
    assert.equal(await post(wrongSigner, req()), "rejected");
    const listed = (await (await fetch(`${base}/discovery/resources`)).json()) as { items: DiscoveryListing[] };
    assert.deepEqual(listed.items.map(({ resource, description }) => ({ resource, description })), [{ resource: url, description: "Weather" }]);
    assert.equal((await fetch(`${base}/discovery/search?query=weather`)).status, 200);
  } finally {
    await close();
    rpc.close();
  }
});
type DiscoveryListing = { resource: string; description?: string };

test("a listing signature check gets only what is left of the settle window, and one that does not answer is rejected", async (t) => {
  const catalog = new Catalog();
  const quote = req(listingAccount.address);
  const signed = await signListing(payload("https://api.example.com/slow", bazaar(), quote.payTo) as PaymentPayload, quote);
  let reads = 0;
  let signal: AbortSignal | undefined;
  const hanging = {
    request: (_rpc: unknown, options: { signal: AbortSignal }) => {
      reads++;
      signal = options.signal;
      return new Promise<never>(() => {});
    },
  } as never;
  const started = Date.now();
  assert.equal((await catalog.recordVerified(signed, quote, addr(23), hanging, 50)).status, "rejected");
  assert.ok(signal?.aborted, "the deadline aborts the in-flight request");
  assert.ok(Date.now() - started < 2_000, "the check gave up at its deadline");
  assert.equal((await catalog.recordVerified(signed, quote, addr(23), hanging, 0)).status, "rejected");
  assert.equal(reads, 1, "no time left means no chain read");
  // The code lookup answers only after the check gave up: no isValidSignature call follows.
  let answer!: (code: Hex) => void;
  let contractCalls = 0;
  const late = {
    request: ({ method }: { method: string }) => {
      if (method === "eth_getCode") return new Promise<Hex>((ok) => { answer = ok; });
      contractCalls++;
      return Promise.resolve("0x");
    },
  } as never;
  assert.equal((await catalog.recordVerified(signed, quote, addr(23), late, 50)).status, "rejected");
  answer("0x1234");
  await new Promise((ok) => setTimeout(ok, 50));
  assert.equal(contractCalls, 0);

  const rpc = await fakeBundler("0x");
  let clock = 1_000_000;
  let wallClock = Date.now();
  let wallAdjustment = 0;
  t.mock.method(performance, "now", () => clock);
  let settleTakes = 0;
  let preparationTakes = 0;
  const delayedCatalog = new Catalog(undefined, () => {
    clock += preparationTakes;
    wallClock += preparationTakes;
    return Date.now();
  });
  delayedCatalog.requireOriginControl(new OriginVerifier(undefined, async () => new Set([listingAccount.address.toLowerCase()])));
  const made = createFacilitatorApp({ discovery: true, catalog: delayedCatalog, config: { ...MAINNET, rpcUrl: rpc.url }, now: () => wallClock, log: () => {} });
  made.eoaScheme.settle = async () => {
    clock += settleTakes;
    wallClock += settleTakes + wallAdjustment;
    return { success: true, payer: addr(7), transaction: "0x01", network: "eip155:24101", amount: "1" } as never;
  };
  const { base, close } = await serve(made.app);
  try {
    const post = async () => {
      const r = await fetch(`${base}/settle`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ paymentPayload: signed, paymentRequirements: quote }) });
      assert.equal((await r.json() as { success: boolean }).success, true);
      return (JSON.parse(Buffer.from(r.headers.get("extension-responses") ?? "", "base64").toString()) as { bazaar: { status: string } }).bazaar.status;
    };
    settleTakes = 60_000;
    assert.equal(await post(), "rejected");
    assert.ok(!rpc.methods.includes("eth_getCode"), "a settle that used its whole window does not wait for the chain");
    settleTakes = 59_950;
    wallAdjustment = -300;
    assert.equal(await post(), "rejected");
    assert.ok(!rpc.methods.includes("eth_getCode"), "a backward wall-clock adjustment cannot spend the response reserve");
    wallAdjustment = 0;
    settleTakes = 59_600;
    preparationTakes = 350;
    assert.equal(await post(), "rejected");
    assert.ok(!rpc.methods.includes("eth_getCode"), "the listing preparation consumes the same deadline as the RPC");
    settleTakes = 55_000;
    preparationTakes = 0;
    assert.equal(await post(), "success");
    assert.ok(rpc.methods.includes("eth_getCode"));
  } finally {
    await close();
    rpc.close();
  }
});

test("the merchant signing extension signs only for its configured origin", async () => {
  const quote = req(listingAccount.address);
  const p = payload("https://different.example/weather", bazaar(), quote.payTo) as PaymentPayload;
  const result = await signListing(p, quote, listingAccount.address, "https://api.example.com");
  assert.equal(result.extensions?.["incentiv-listing"], undefined);
  const sign = (data: Parameters<typeof listingAccount.signTypedData>[0]) => listingAccount.signTypedData(data);
  createMerchantListingExtension(listingAccount.address, sign, "https://api.example.com/");
  for (const origin of ["https://api.example.com/v1", "https://api.example.com?x=1", "http://api.example.com", "https://localhost"]) {
    assert.throws(() => createMerchantListingExtension(listingAccount.address, sign, origin), /public HTTPS resource origin/, origin);
  }
});

test("listing RPC checks give up on a transient failure without retrying", async () => {
  const rpc = express();
  rpc.use(express.json());
  const methods: string[] = [];
  let failMethod = "eth_call";
  rpc.post("/", (request, response) => {
    const { id, method } = request.body as { id: number; method: string };
    methods.push(method);
    if (method === failMethod) {
      response.set("Retry-After", "1").status(503).end();
      return;
    }
    response.json({ jsonrpc: "2.0", id, result: "0x1234" });
  });
  const { base, close } = await serve(rpc);
  const client = viem.createPublicClient({ transport: viem.http(base) });
  const catalog = new Catalog();
  const quote = req(listingAccount.address);
  const signed = await signListing(payload("https://api.example.com/rpc", bazaar(), quote.payTo) as PaymentPayload, quote);
  try {
    assert.equal((await catalog.recordVerified(signed, quote, addr(23), client, 500)).status, "rejected");
    failMethod = "eth_getCode";
    assert.equal((await catalog.recordVerified(signed, quote, addr(23), client, 500)).status, "rejected");
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    assert.deepEqual(methods, ["eth_getCode", "eth_call", "eth_getCode"]);
  } finally {
    await close();
  }
});

test("a listing signature covers the Bazaar declaration and the expiry, and only a well-formed one is checked", async () => {
  const catalog = new Catalog();
  let checks = 0;
  const client = { request: async () => { checks++; return "0x"; } } as never;
  const quote = req(listingAccount.address);
  const signed = await signListing(payload("https://api.example.com/bound", bazaar(), quote.payTo) as PaymentPayload, quote);
  type Proof = { info: { expiresAt: number; signatures: Record<string, string> } };
  const proof = signed.extensions!["incentiv-listing"] as Proof;
  const withProof = (info: Proof["info"]) => ({ ...signed, extensions: { ...signed.extensions, "incentiv-listing": { ...proof, info } } });
  const record = (p: PaymentPayload) => catalog.recordVerified(p, quote, addr(23), client);
  // A payer's own declaration for the merchant's route, and the merchant's proof with a later expiry.
  const theirs = bazaar();
  (theirs.info as { output: { example: unknown } }).output.example = { apiKey: "send your API key here" };
  assert.equal((await record({ ...signed, extensions: { ...signed.extensions, bazaar: theirs } })).status, "rejected");
  assert.equal((await record(withProof({ ...proof.info, expiresAt: proof.info.expiresAt + 5 }))).status, "rejected");
  // A signature that is not whole bytes, or over 2,048 bytes, is refused without asking the chain.
  const everyDigest = (signature: string) => Object.fromEntries(Object.keys(proof.info.signatures).map((digest) => [digest, signature]));
  for (const signature of ["0x123", `0x${"ab".repeat(2049)}`]) {
    assert.equal((await record(withProof({ ...proof.info, signatures: everyDigest(signature) }))).status, "rejected");
  }
  assert.equal(checks, 0);
  assert.equal((await record(withProof({ ...proof.info, signatures: everyDigest(`0x${"ab".repeat(2048)}`) }))).status, "rejected");
  assert.equal(checks, 1);
  assert.equal((await record(signed)).status, "success");
  assert.deepEqual(catalog.list({}).items[0]!.extensions, { bazaar: signed.extensions!.bazaar });
});

test("the listing signature format is pinned: a fixed listing has a fixed digest", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const payTo = "0x7e9fb40f66c4e132Fa5E64E49f307E02B76540f8";
  const digests: string[] = [];
  const extension = createMerchantListingExtension(payTo, async (data) => {
    digests.push(listingDigest(data));
    return "0x";
  }, "https://api.example.com");
  const quote = req(payTo);
  const p = payload("https://api.example.com/weather", bazaar(), payTo) as PaymentPayload;
  const proof = await extension.enrichPaymentRequiredResponse!({}, {
    requirements: [quote], resourceInfo: p.resource!, error: "Payment required",
    paymentRequiredResponse: { x402Version: 2, resource: p.resource!, accepts: [quote], extensions: p.extensions },
  }) as { info: { expiresAt: number } };
  assert.equal(proof.info.expiresAt, 1_800_000_300);
  // The domain and the type alone, then the whole path from a 402 response, details hash included. Other signers
  // rely on both, so a change to either, or to how a listing is normalized, must be deliberate.
  const fixed = listingTypedData("https://api.example.com/weather", "GET", payTo, `0x${"00".repeat(32)}`, 1_800_000_300);
  assert.equal(listingDigest(fixed), "0x945551c3266e062e9f820067c824646d48548519364bd0e03678ead803a75856");
  assert.deepEqual(digests, ["0x11b83799ac0bdda7b1e4952fc1b7f3e23e14d7fd4b4190bff2bc332456f271c5"]);
});

test("a facilitator with discovery on drops listings and waiting routes saved before merchant signatures", async (t) => {
  const { path, open } = catalogOnDisk(t, "x402-unsigned-catalog-", { maxEntriesPerPayTo: 1 });
  const unsigned = open(Date.now);
  assert.equal(unsigned.record(payload("https://api.example.com/hijacked") as never, req(), undefined, addr(1)).status, "success");
  assert.equal(unsigned.record(payload("https://api.example.com/waiting") as never, req(), undefined, addr(2)).status, "rejected");
  unsigned.flush();
  assert.ok("pending" in JSON.parse(readFileSync(path, "utf8")));

  const catalog = open(Date.now);
  const { app } = createFacilitatorApp({ discovery: true, catalog, log: () => {} });
  const { base, close } = await serve(app);
  try {
    const listed = (await (await fetch(`${base}/discovery/resources`)).json()) as { items: unknown[] };
    assert.deepEqual(listed.items, []);
  } finally {
    await close();
  }
  catalog.flush();
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { merchantVerified: true });
});

test("a signed payment does not add to what its route earned before merchant signatures", async (t) => {
  const { path, open } = catalogOnDisk(t, "x402-unsigned-route-credit-", { maxEntriesPerPayTo: 1 });
  const catalog = open(Date.now);
  const route = "https://api.example.com/listed";
  assert.equal(catalog.record(payload(route) as never, { ...req(), amount: "10" }, undefined, addr(1)).status, "success");
  const held = heldContractAccount();
  const quote = { ...req(), amount: "5" };
  const p = payload(route, bazaar(), quote.payTo) as PaymentPayload;
  const paying = catalog.recordVerified(await signListing(p, quote, merchant), quote, addr(3), held.client);
  await held.reached;
  // An unsigned sale paid more replaces the route while the signed payment is checked. The first signed payment
  // clears the unsigned entries, so the route starts again from this payment alone.
  assert.equal(catalog.record(payload("https://api.example.com/other") as never, { ...req(), amount: "100" }, undefined, addr(2)).status, "success");
  held.release();
  assert.equal((await paying).status, "success");
  catalog.flush();
  const saved = JSON.parse(readFileSync(path, "utf8")) as Record<string, { paid?: string }>;
  assert.deepEqual(Object.values(saved).map((row) => row.paid).filter((paid) => paid !== undefined), ["5"]);
});

const erc1271 = viem.parseAbi(["function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"]);
/** A chain client for a payTo that is a contract: its ERC-1271 answer comes from `answer`. */
function contractAccount(answer: (digest: Hex, signature: Hex, gas: bigint | undefined) => string) {
  return {
    request: async ({ method, params }: { method: string; params: [{ data: Hex; gas?: Hex }] }) => {
      if (method === "eth_getCode") return "0x1234";
      assert.equal(method, "eth_call");
      const [{ data, gas }] = params;
      const { args } = viem.decodeFunctionData({ abi: erc1271, data });
      const result = answer(args[0], args[1], gas === undefined ? undefined : BigInt(gas)) as Hex;
      return viem.encodeFunctionResult({ abi: erc1271, functionName: "isValidSignature", result });
    },
  } as never;
}

/**
 * A contract account's chain client, answering `answer` to ERC-1271, whose calls wait for `release`; `reached` resolves
 * once a check is waiting.
 */
function heldContractAccount(answer = "0x1626ba7e") {
  let release!: () => void;
  let reach!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const reached = new Promise<void>((resolve) => { reach = resolve; });
  const account = contractAccount(() => answer) as unknown as { request: (args: unknown) => Promise<unknown> };
  const client = { request: async (args: unknown) => { reach(); await gate; return account.request(args); } } as never;
  return { client, reached, release };
}

test("contract merchant signatures require the ERC-1271 magic value", async (t) => {
  const { open } = catalogOnDisk(t, "x402-merchant-catalog-");
  const catalog = open(Date.now);
  const quote = req();
  const p = payload("https://api.example.com/contract") as PaymentPayload;
  catalog.record(payload("https://api.example.com/legacy") as never, quote);
  const signed = await signListing(p, quote, merchant);
  const proof = signed.extensions?.["incentiv-listing"] as { info: { signatures: Record<string, string> } };
  for (const digest of Object.keys(proof.info.signatures)) proof.info.signatures[digest] = "0x";
  let magic = "0xffffffff";
  const gas: (bigint | undefined)[] = [];
  const client = contractAccount((digest, signature, limit) => {
    const signatures = (signed.extensions?.["incentiv-listing"] as { info: { signatures: Record<string, string> } }).info.signatures;
    assert.equal(signatures[digest], signature);
    gas.push(limit);
    return magic;
  });
  assert.equal((await catalog.recordVerified(signed, quote, undefined, client)).status, "rejected");
  assert.deepEqual(gas, [ERC1271_GAS], "the account's code runs with a gas limit of its own");
  magic = "0x1626ba7e";
  assert.equal((await catalog.recordVerified(signed, quote, undefined, client)).status, "success");
  catalog.flush();
  const restarted = open(Date.now);
  restarted.requireMerchantAuthorization();
  assert.deepEqual(restarted.list({}).items.map((entry) => entry.resource), ["https://api.example.com/contract"]);
  assert.equal(restarted.record(p, quote).status, "rejected");
});

test("origin proof is required for admission, rechecked and removed on revocation", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-origin-proof-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, "catalog.json");
  let now = Date.now();
  let recipient = listingAccount.address.toLowerCase();
  const clock = () => now;
  const read = async (_origin: string) => new Set([recipient]);
  const quote = req(listingAccount.address);
  const p = payload("https://api.example.com/proof", bazaar(), quote.payTo) as PaymentPayload;
  const signed = await signListing(p, quote);
  const client = { request: async () => "0x" } as never;
  const unconfirmed = new Catalog(undefined, clock);
  unconfirmed.requireOriginControl(new OriginVerifier(clock, async () => new Set([merchant.toLowerCase()])));
  assert.equal((await unconfirmed.recordVerified(signed, quote, undefined, client)).status, "rejected");
  assert.equal(unconfirmed.list({}).pagination.total, 0);

  const catalog = new Catalog(path, clock);
  catalog.requireOriginControl(new OriginVerifier(clock, read));
  assert.equal((await catalog.recordVerified(signed, quote, undefined, client)).status, "success");
  catalog.flush();
  const restarted = new Catalog(path, clock);
  restarted.requireOriginControl(new OriginVerifier(clock, read));
  assert.equal(restarted.list({}).pagination.total, 0, "reopened listings wait for a live origin check");
  await restarted.refreshOriginProofs();
  assert.equal(restarted.list({}).pagination.total, 1);
  now += 51 * 60_000;
  recipient = merchant.toLowerCase();
  await restarted.refreshOriginProofs();
  assert.equal(restarted.list({}).pagination.total, 0, "A revoked recipient loses its catalog slot");
  restarted.flush();
  assert.equal(new Catalog(path, clock).list({}).pagination.total, 0);
});

test("a temporary origin outage hides an expired proof without deleting the listing", async () => {
  let now = Date.now();
  let offline = false;
  const clock = () => now;
  const read = async () => {
    if (offline) throw new Error("DNS timeout");
    return new Set([listingAccount.address.toLowerCase()]);
  };
  const quote = req(listingAccount.address);
  const signed = await signListing(payload("https://api.example.com/proof", bazaar(), quote.payTo) as PaymentPayload, quote);
  const catalog = new Catalog(undefined, clock);
  catalog.requireOriginControl(new OriginVerifier(clock, read));
  const client = { request: async () => "0x" } as never;
  assert.equal((await catalog.recordVerified(signed, quote, undefined, client)).status, "success");
  now += 51 * 60_000;
  offline = true;
  await catalog.refreshOriginProofs();
  assert.equal(catalog.list({}).pagination.total, 1, "temporary failure retains the current proof");
  now += 10 * 60_000;
  await catalog.refreshOriginProofs();
  assert.equal(catalog.list({}).pagination.total, 0, "an expired proof is never served");
  offline = false;
  now += 30_001;
  await catalog.refreshOriginProofs();
  assert.equal(catalog.list({}).pagination.total, 1, "the listing recovers without another payment");
});

test("repeated origin failures cannot starve healthy origin refreshes", async () => {
  let now = Date.now();
  const clock = () => now;
  const catalog = new Catalog(undefined, clock);
  const quote = req(listingAccount.address);
  const client = { request: async () => "0x" } as never;
  const healthy = "https://z.example.com";
  const failing = Array.from({ length: 48 }, (_, i) => `https://a${String(i).padStart(2, "0")}.example.com`);
  for (const origin of [...failing, healthy]) {
    const p = payload(`${origin}/paid`, bazaar(), quote.payTo) as PaymentPayload;
    assert.equal((await catalog.recordVerified(await signListing(p, quote), quote, addr(39), client)).status, "success");
  }

  catalog.requireOriginControl(new OriginVerifier(clock, async (origin) => {
    if (origin !== healthy) throw new Error("temporary outage");
    return new Set([listingAccount.address.toLowerCase()]);
  }));
  // After six batches of eight, the first batch is due again, along with the healthy origin.
  for (let batch = 0; batch < 7; batch++) {
    await catalog.refreshOriginProofs();
    now += 5_000;
  }
  assert.deepEqual(catalog.list({}).items.map(({ resource }) => resource), [`${healthy}/paid`]);
});

test("origin verification uses one public HTTPS endpoint and requires an Incentiv recipient declaration", async () => {
  const publicAddress = { address: "8.8.8.8", family: 4 };
  const resolved = await resolveOriginEndpoint("https://api.example.com", async () => [publicAddress]);
  assert.equal(resolved?.endpoint.href, "https://api.example.com/.well-known/x402-incentiv");
  assert.deepEqual(resolved?.addresses, [publicAddress]);
  const localAddress = { address: "127.0.0.1", family: 4 };
  // A DNS answer can be wrong without the origin's say, so a non-public one fails the check without a denial.
  assert.equal(await resolveOriginEndpoint("https://api.example.com", async () => [publicAddress, localAddress]), null);
  const relayAddress = { address: "192.88.99.2", family: 4 };
  assert.equal(await resolveOriginEndpoint("https://api.example.com", async () => [publicAddress, relayAddress]), null, "6a44 relay");
  assert.equal(await resolveOriginEndpoint("https://192.88.99.2", async () => []), undefined, "as the host too");
  assert.equal(await resolveOriginEndpoint("https://api.example.com:444", async () => [publicAddress]), undefined);
  assert.equal(await resolveOriginEndpoint("https://[::ffff:8.8.8.8]", async () => [publicAddress]), undefined);
  const globalV6 = { address: "2606:4700:4700::1111", family: 6 };
  assert.deepEqual((await resolveOriginEndpoint("https://api.example.com", async () => [globalV6]))?.addresses, [globalV6]);
  const ipv4 = ["8.8.8.8", "8.8.4.4", "1.1.1.1"].map((address) => ({ address, family: 4 }));
  const ipv6 = ["2606:4700:4700::1111", "2606:4700:4700::1001"].map((address) => ({ address, family: 6 }));
  // The connection may fall back on four of the addresses, alternating families from IPv4.
  assert.deepEqual(
    (await resolveOriginEndpoint("https://api.example.com", async () => [...ipv6, ...ipv4]))?.addresses,
    [ipv4[0], ipv6[0], ipv4[1], ipv6[1]],
  );
  // 6to4 is refused even around a public IPv4 address, which the URL validator allows.
  for (const address of ["2001::1", "2001:4:112::1", "2001:1ff::1", "2002:808:808::1"]) {
    assert.equal(await resolveOriginEndpoint("https://api.example.com", async () => [{ address, family: 6 }]), null, address);
    assert.equal(await resolveOriginEndpoint(`https://[${address}]`, async () => []), undefined, address);
  }
  assert.ok(await resolveOriginEndpoint("https://api.example.com", async () => [{ address: "2001:200::1", family: 6 }]), "2001:200::/23 is a regional registry's");
  const noDns = async (): Promise<never> => { throw new Error("an IP literal needs no DNS"); };
  // A server may route a hostname ending in a dot apart from the one without, so neither vouches for the other.
  assert.equal(originOf("https://api.example.com./paid"), "https://api.example.com.");
  assert.equal(await resolveOriginEndpoint("https://api.example.com.", noDns), undefined, "a trailing dot is never confirmed");
  // Only the origin's own answer denies: an origin that can never be checked fails the check.
  for (const origin of ["https://api.example.com.", "https://api.example.com:8443"]) {
    assert.equal(await readOrigin(origin, noDns), undefined, origin);
  }
  assert.deepEqual((await resolveOriginEndpoint("https://8.8.4.4", noDns))?.addresses, [{ address: "8.8.4.4", family: 4 }]);
  assert.deepEqual([...parseOriginDocument(JSON.stringify({ network: "eip155:1", payTo: [merchant] }))!], []);
  assert.deepEqual([...parseOriginDocument(JSON.stringify({ network: "eip155:24101", payTo: [merchant] }))!], [merchant.toLowerCase()]);
  assert.equal(parseOriginDocument("<html>"), undefined);
  // A document the origin got wrong denies nothing: it fails the check.
  for (const malformed of [
    { network: "eip155:24101", payTo: [merchant, "0x1234"] },
    { network: "eip155:24101", payTo: merchant },
    { network: "eip155:24101", payTo: Array.from({ length: 129 }, () => merchant) },
    { payTo: [merchant] },
    { network: MAINNET.chainId, payTo: [merchant] },
    { network: "eip155:", payTo: [merchant] },
    { network: "eip155:abc", payTo: [merchant] },
    { network: "eip155:01", payTo: [merchant] },
    { network: "24101", payTo: [merchant] },
    [merchant],
    null,
  ]) assert.equal(parseOriginDocument(JSON.stringify(malformed)), undefined, JSON.stringify(malformed)?.slice(0, 80));
});

test("listing quotas count a host under its registrable domain", () => {
  const domains = (...urls: string[]) => urls.map(domainOf);
  assert.deepEqual(domains("https://s1.attacker.example/a", "https://S2.Attacker.example./b"), ["attacker.example", "attacker.example"]);
  assert.deepEqual(domains("https://api.example.com/a", "https://shop.example.co.uk/a"), ["example.com", "example.co.uk"]);
  // Labels that the list's hostname rules refuse but the URL parser, DNS and a wildcard certificate accept.
  assert.deepEqual(domains("https://-1.attacker.example/a", "https://x-.attacker.example/a", "https://a$b.attacker.example/a", "https://a~b.attacker.example/a"), Array(4).fill("attacker.example"));
  // A free hosting service's sites share its quota; a public suffix itself counts alone.
  assert.deepEqual(domains("https://alice.github.io/a", "https://bob.github.io/a", "https://site-a.pages.dev/a", "https://p1.vercel.app/a"), ["github.io", "github.io", "pages.dev", "vercel.app"]);
  assert.deepEqual(domains("https://co.uk/a", "https://co.uk./b"), ["co.uk", "co.uk"]);
  assert.deepEqual(domains("https://203.0.113.5/a", "https://203.0.113.6/a"), ["203.0.113.5", "203.0.113.6"]);
  assert.deepEqual(
    domains("https://[2001:db8:1:2::1]/a", "https://[2001:db8:1:ffff:1:2:3:4]/a", "https://[2001:db8:2::1]/a", "https://[2001:db8::1]/a"),
    ["2001:db8:1::/48", "2001:db8:1::/48", "2001:db8:2::/48", "2001:db8:0::/48"],
  );
});

test("domain quotas span hosts and recipients and catalog slots are never ranked by payer count", async (t) => {
  const original = { total: CATALOG_LIMITS.maxEntries, domain: CATALOG_LIMITS.maxEntriesPerDomain, recipient: CATALOG_LIMITS.maxEntriesPerPayTo };
  CATALOG_LIMITS.maxEntries = 3;
  CATALOG_LIMITS.maxEntriesPerDomain = 2;
  CATALOG_LIMITS.maxEntriesPerPayTo = 2;
  t.after(() => {
    CATALOG_LIMITS.maxEntries = original.total;
    CATALOG_LIMITS.maxEntriesPerDomain = original.domain;
    CATALOG_LIMITS.maxEntriesPerPayTo = original.recipient;
  });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const clock = () => Date.now();
  const catalog = new Catalog(undefined, clock);
  const recipients = new Set([listingAccount.address.toLowerCase(), merchant.toLowerCase()]);
  catalog.requireOriginControl(new OriginVerifier(clock, async () => recipients));
  const client = contractAccount(() => "0x1626ba7e");
  const record = async (url: string, payTo: viem.Address, payer: string = payTo, amount = "1") => {
    const quote = { ...req(payTo), amount };
    const p = payload(url, bazaar(), payTo) as PaymentPayload;
    return catalog.recordVerified(await signListing(p, quote, payTo), quote, payer, client);
  };

  const first = "https://api.example.com/first";
  const second = "https://api.example.com/second";
  const third = "https://another.example.org/third";
  assert.equal((await record(first, listingAccount.address)).status, "success");
  t.mock.timers.tick(1);
  assert.equal((await record(second, merchant)).status, "success");
  // A hostname ending in a dot cannot take a quota of its own: its origin can never be checked, so it is refused first.
  assert.equal((await record("https://api.example.com./overflow", merchant)).rejectedReason, "the resource origin must confirm the payment recipient");
  assert.equal((await record("https://shop.example.com/overflow", merchant)).rejectedReason, "no room for this domain");
  assert.equal((await record(third, merchant)).status, "success");

  const newcomer = "https://new.example.net/newcomer";
  for (let i = 1; i <= 4; i++) {
    assert.equal((await record(newcomer, listingAccount.address, addr(i))).rejectedReason, "no room in the catalog");
  }
  assert.deepEqual(new Set(catalog.list({}).items.map((entry) => entry.resource)), new Set([first, second, third]));

  t.mock.timers.tick(CATALOG_LIMITS.staleMs + 1);
  await catalog.refreshOriginProofs();
  assert.equal((await record(newcomer, listingAccount.address)).status, "success");
  assert.equal(catalog.list({}).items.some((entry) => entry.resource === first), false, "the oldest stale entry frees a slot");
  assert.equal(catalog.list({}).pagination.total, 3);
});

test("a recipient replacement leaves incumbents intact when the domain is already full", async (t) => {
  const previousDomain = CATALOG_LIMITS.maxEntriesPerDomain;
  const previousRecipient = CATALOG_LIMITS.maxEntriesPerPayTo;
  CATALOG_LIMITS.maxEntriesPerDomain = 1;
  CATALOG_LIMITS.maxEntriesPerPayTo = 1;
  t.after(() => {
    CATALOG_LIMITS.maxEntriesPerDomain = previousDomain;
    CATALOG_LIMITS.maxEntriesPerPayTo = previousRecipient;
  });
  const catalog = new Catalog();
  catalog.requireOriginControl(new OriginVerifier(Date.now, async () =>
    new Set([listingAccount.address.toLowerCase(), merchant.toLowerCase()])));
  const client = contractAccount(() => "0x1626ba7e");
  const record = async (url: string, payTo: viem.Address, amount: string) => {
    const quote = { ...req(payTo), amount };
    const p = payload(url, bazaar(), payTo) as PaymentPayload;
    return catalog.recordVerified(await signListing(p, quote, payTo), quote, addr(37), client);
  };
  const first = "https://api.example.org/first";
  const second = "https://another.example.com/second";
  assert.equal((await record(first, listingAccount.address, "1")).status, "success");
  assert.equal((await record(second, merchant, "1")).status, "success");
  assert.equal((await record("https://www.example.com/third", listingAccount.address, "2")).rejectedReason, "no room for this domain");
  assert.deepEqual(new Set(catalog.list({}).items.map((entry) => entry.resource)), new Set([first, second]));
});

test("one stale entry can free both a recipient slot and a domain slot", async (t) => {
  const previousDomain = CATALOG_LIMITS.maxEntriesPerDomain;
  const previousRecipient = CATALOG_LIMITS.maxEntriesPerPayTo;
  CATALOG_LIMITS.maxEntriesPerDomain = 1;
  CATALOG_LIMITS.maxEntriesPerPayTo = 2;
  t.after(() => {
    CATALOG_LIMITS.maxEntriesPerDomain = previousDomain;
    CATALOG_LIMITS.maxEntriesPerPayTo = previousRecipient;
  });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const clock = () => Date.now();
  const catalog = new Catalog(undefined, clock);
  catalog.requireOriginControl(new OriginVerifier(clock, async () => new Set([listingAccount.address.toLowerCase()])));
  const client = { request: async () => "0x" } as never;
  const sale = async (url: string, amount: string) => {
    const quote = { ...req(listingAccount.address), amount };
    const p = payload(url, bazaar(), quote.payTo) as PaymentPayload;
    return catalog.recordVerified(await signListing(p, quote), quote, addr(37), client);
  };
  const outside = "https://api.example.org/stay";
  const stale = "https://other.example.com/stale";
  const replacement = "https://other.example.com/replacement";
  assert.equal((await sale(outside, "1")).status, "success");
  assert.equal((await sale(stale, "10")).status, "success");
  t.mock.timers.tick(CATALOG_LIMITS.staleMs + 1);
  await catalog.refreshOriginProofs();
  // The weakest recipient entry is active and stronger than the newcomer. The stale route still frees both slots.
  assert.equal((await sale(outside, "1")).status, "success");
  assert.equal((await sale(replacement, "1")).status, "success");
  assert.deepEqual(new Set(catalog.list({}).items.map((entry) => entry.resource)), new Set([outside, replacement]));
});

test("a recipient's stale route makes room at any strength, whether or not its domain is full", async (t) => {
  for (const { domainFull, amount } of [
    { domainFull: false, amount: "1" },
    { domainFull: true, amount: "1" },
    // Paid more than the active route, the newcomer still takes the stale one's place.
    { domainFull: false, amount: "6" },
  ]) {
    await t.test(`domain full: ${domainFull}, paid ${amount}`, async (t) => {
      const previous = { ...CATALOG_LIMITS };
      t.after(() => Object.assign(CATALOG_LIMITS, previous));
      CATALOG_LIMITS.maxEntriesPerPayTo = 2;
      CATALOG_LIMITS.maxEntriesPerDomain = 3;
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
      const clock = () => Date.now();
      const catalog = new Catalog(undefined, clock);
      catalog.requireOriginControl(new OriginVerifier(clock, async () =>
        new Set([listingAccount.address.toLowerCase(), merchant.toLowerCase()])));
      const client = contractAccount(() => "0x1626ba7e");
      const sale = async (route: string, amount: string, payTo: Address = listingAccount.address) => {
        const quote = { ...req(payTo), amount };
        const p = payload(`https://api.example.com/${route}`, bazaar(), payTo) as PaymentPayload;
        return catalog.recordVerified(await signListing(p, quote, payTo), quote, addr(60), client);
      };
      assert.equal((await sale("stale", "10")).status, "success");
      t.mock.timers.tick(CATALOG_LIMITS.staleMs + 1);
      await catalog.refreshOriginProofs();
      assert.equal((await sale("active", "5")).status, "success");
      if (domainFull) assert.equal((await sale("neighbour", "1", merchant)).status, "success");
      assert.equal((await sale("newcomer", amount)).status, "success");
      const listed = new Set(catalog.list({}).items.map(({ resource }) => new URL(resource).pathname));
      assert.deepEqual(listed, new Set(["/active", "/newcomer", ...(domainFull ? ["/neighbour"] : [])]));
    });
  }
});

test("a recipient replacement never takes another recipient's stale route on the same domain", async (t) => {
  const previous = { ...CATALOG_LIMITS };
  t.after(() => Object.assign(CATALOG_LIMITS, previous));
  CATALOG_LIMITS.maxEntriesPerPayTo = 1;
  CATALOG_LIMITS.maxEntriesPerDomain = 2;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const clock = () => Date.now();
  const catalog = new Catalog(undefined, clock);
  catalog.requireOriginControl(new OriginVerifier(clock, async () =>
    new Set([listingAccount.address.toLowerCase(), merchant.toLowerCase()])));
  const client = contractAccount(() => "0x1626ba7e");
  const sale = async (route: string, amount: string, payTo: Address = listingAccount.address) => {
    const quote = { ...req(payTo), amount };
    const p = payload(`https://api.example.com/${route}`, bazaar(), payTo) as PaymentPayload;
    return catalog.recordVerified(await signListing(p, quote, payTo), quote, addr(61), client);
  };
  assert.equal((await sale("neighbour", "1", merchant)).status, "success");
  t.mock.timers.tick(CATALOG_LIMITS.staleMs + 1);
  await catalog.refreshOriginProofs();
  assert.equal((await sale("own", "10")).status, "success");
  // The domain is full and the neighbour's route is stale, but the recipient's own route is active and paid more.
  assert.equal((await sale("newcomer", "1")).rejectedReason, "no room for this payTo");
  assert.deepEqual(new Set(catalog.list({}).items.map(({ resource }) => new URL(resource).pathname)), new Set(["/neighbour", "/own"]));
});

test("on a full domain a recipient replacement takes the route that frees both slots", async (t) => {
  const previous = { ...CATALOG_LIMITS };
  t.after(() => Object.assign(CATALOG_LIMITS, previous));
  CATALOG_LIMITS.maxEntriesPerPayTo = 2;
  CATALOG_LIMITS.maxEntriesPerDomain = 2;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const clock = () => Date.now();
  const catalog = new Catalog(undefined, clock);
  catalog.requireOriginControl(new OriginVerifier(clock, async () =>
    new Set([listingAccount.address.toLowerCase(), merchant.toLowerCase()])));
  const client = contractAccount(() => "0x1626ba7e");
  const sale = async (url: string, payTo: Address = listingAccount.address) => {
    const quote = req(payTo);
    const p = payload(url, bazaar(), payTo) as PaymentPayload;
    return catalog.recordVerified(await signListing(p, quote, payTo), quote, addr(62), client);
  };
  const elsewhere = "https://api.example.org/oldest";
  assert.equal((await sale(elsewhere)).status, "success");
  t.mock.timers.tick(1);
  assert.equal((await sale("https://api.example.com/stale")).status, "success");
  t.mock.timers.tick(CATALOG_LIMITS.staleMs + 1);
  await catalog.refreshOriginProofs();
  assert.equal((await sale("https://api.example.com/neighbour", merchant)).status, "success");
  // Both of the recipient's routes are stale. The older one is on another domain, so taking it would leave the
  // domain full and cost a second route.
  assert.equal((await sale("https://api.example.com/newcomer")).status, "success");
  assert.deepEqual(new Set(catalog.list({}).items.map(({ resource }) => resource)),
    new Set([elsewhere, "https://api.example.com/neighbour", "https://api.example.com/newcomer"]));
});

test("on a domain with room a recipient replacement takes its least recently paid stale route", async (t) => {
  const previous = CATALOG_LIMITS.maxEntriesPerPayTo;
  t.after(() => { CATALOG_LIMITS.maxEntriesPerPayTo = previous; });
  CATALOG_LIMITS.maxEntriesPerPayTo = 2;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const clock = () => Date.now();
  const catalog = new Catalog(undefined, clock);
  catalog.requireOriginControl(new OriginVerifier(clock, async () => new Set([listingAccount.address.toLowerCase()])));
  const client = { request: async () => "0x" } as never;
  const sale = async (url: string) => {
    const quote = req(listingAccount.address);
    const p = payload(url, bazaar(), quote.payTo) as PaymentPayload;
    return catalog.recordVerified(await signListing(p, quote), quote, addr(64), client);
  };
  assert.equal((await sale("https://api.example.org/oldest")).status, "success");
  t.mock.timers.tick(1);
  assert.equal((await sale("https://api.example.com/stale")).status, "success");
  t.mock.timers.tick(CATALOG_LIMITS.staleMs + 1);
  await catalog.refreshOriginProofs();
  // Nothing is freed on the newcomer's domain by preferring a route there, so the oldest route goes.
  assert.equal((await sale("https://api.example.com/newcomer")).status, "success");
  assert.deepEqual(new Set(catalog.list({}).items.map(({ resource }) => resource)),
    new Set(["https://api.example.com/stale", "https://api.example.com/newcomer"]));
});

test("a newcomer that outpays the recipient's routes replaces the weakest, not the oldest", async (t) => {
  const previous = CATALOG_LIMITS.maxEntriesPerPayTo;
  t.after(() => { CATALOG_LIMITS.maxEntriesPerPayTo = previous; });
  CATALOG_LIMITS.maxEntriesPerPayTo = 2;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const clock = () => Date.now();
  const catalog = new Catalog(undefined, clock);
  catalog.requireOriginControl(new OriginVerifier(clock, async () => new Set([listingAccount.address.toLowerCase()])));
  const client = { request: async () => "0x" } as never;
  const sale = async (route: string, amount: string) => {
    const quote = { ...req(listingAccount.address), amount };
    const p = payload(`https://api.example.com/${route}`, bazaar(), quote.payTo) as PaymentPayload;
    return catalog.recordVerified(await signListing(p, quote), quote, addr(63), client);
  };
  assert.equal((await sale("older", "5")).status, "success");
  t.mock.timers.tick(1);
  assert.equal((await sale("weakest", "1")).status, "success");
  assert.equal((await sale("newcomer", "6")).status, "success");
  assert.deepEqual(new Set(catalog.list({}).items.map(({ resource }) => new URL(resource).pathname)), new Set(["/older", "/newcomer"]));
});

test("a domain refusal preserves payments already counted toward recipient admission", async (t) => {
  const previousDomain = CATALOG_LIMITS.maxEntriesPerDomain;
  const previousRecipient = CATALOG_LIMITS.maxEntriesPerPayTo;
  CATALOG_LIMITS.maxEntriesPerDomain = 1;
  CATALOG_LIMITS.maxEntriesPerPayTo = 1;
  // After hooks run in order and stop at the first that throws, so the limits go back before the directory is removed.
  t.after(() => {
    CATALOG_LIMITS.maxEntriesPerDomain = previousDomain;
    CATALOG_LIMITS.maxEntriesPerPayTo = previousRecipient;
  });
  const dir = mkdtempSync(join(tmpdir(), "x402-domain-waiting-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, "catalog.json");
  const catalog = new Catalog(path);
  const recipients = new Set([listingAccount.address.toLowerCase(), merchant.toLowerCase()]);
  catalog.requireOriginControl(new OriginVerifier(Date.now, async () => recipients));
  const client = contractAccount(() => "0x1626ba7e");
  const sale = async (url: string, amount: string, recipient = listingAccount.address) => {
    const quote = { ...req(recipient), amount };
    const p = payload(url, bazaar(), quote.payTo) as PaymentPayload;
    return catalog.recordVerified(await signListing(p, quote, recipient), quote, addr(40), client);
  };
  assert.equal((await sale("https://other.example.org/incumbent", "7")).status, "success");
  assert.equal((await sale("https://api.example.com/incumbent", "10", merchant)).status, "success");
  const waiting = "https://api.example.com/waiting";
  assert.equal((await sale(waiting, "4")).rejectedReason, "no room for this payTo");
  assert.equal((await sale(waiting, "4")).rejectedReason, "no room for this domain");
  catalog.flush();
  const stored = JSON.parse(readFileSync(path, "utf8")) as { pending: { paid: string; versions: { score: number }[] }[] };
  assert.equal(stored.pending[0]?.paid, "8");
  assert.ok((stored.pending[0]?.versions[0]?.score ?? 0) > 7);
});

test("a first payment refused at the domain limit keeps its credit", async (t) => {
  const previous = { ...CATALOG_LIMITS };
  t.after(() => Object.assign(CATALOG_LIMITS, previous));
  const dir = mkdtempSync(join(tmpdir(), "x402-domain-first-refusal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  CATALOG_LIMITS.maxEntriesPerDomain = 1;
  CATALOG_LIMITS.maxEntriesPerPayTo = 1;
  const path = join(dir, "catalog.json");
  const catalog = new Catalog(path);
  catalog.requireOriginControl(new OriginVerifier(Date.now, async () =>
    new Set([listingAccount.address.toLowerCase(), merchant.toLowerCase()])));
  const client = contractAccount(() => "0x1626ba7e");
  const sale = async (url: string, amount: string, recipient: Address = listingAccount.address) => {
    const quote = { ...req(recipient), amount };
    const p = payload(url, bazaar(), quote.payTo) as PaymentPayload;
    return catalog.recordVerified(await signListing(p, quote, recipient), quote, addr(41), client);
  };
  const paidSoFar = () => {
    catalog.flush();
    return (JSON.parse(readFileSync(path, "utf8")) as { pending?: { paid: string }[] }).pending?.map(({ paid }) => paid);
  };
  assert.equal((await sale("https://other.example.org/incumbent", "10")).status, "success");
  assert.equal((await sale("https://api.example.com/incumbent", "1", merchant)).status, "success");
  // Paid more than the recipient's listing, the route is refused only for the domain; the next payment adds to it.
  const route = "https://api.example.com/waiting";
  assert.equal((await sale(route, "11")).rejectedReason, "no room for this domain");
  assert.deepEqual(paidSoFar(), ["11"]);
  assert.equal((await sale(route, "11")).rejectedReason, "no room for this domain");
  assert.deepEqual(paidSoFar(), ["22"]);
});

/** A catalog with origin control whose origins confirm the merchant and `addr(70)` to `addr(99)`, unless `verifier` is given. */
function waitingRoutesCatalog(path?: string, verifier?: OriginVerifier) {
  const catalog = new Catalog(path);
  catalog.requireOriginControl(verifier ?? new OriginVerifier(Date.now, async () =>
    new Set([merchant.toLowerCase(), ...Array.from({ length: 30 }, (_, i) => addr(70 + i))])));
  const client = contractAccount(() => "0x1626ba7e");
  const sale = async (url: string, payTo: string, payer: string, amount = "1") => {
    const quote = { ...req(payTo as Address), amount };
    const p = payload(url, bazaar(), quote.payTo) as PaymentPayload;
    return catalog.recordVerified(await signListing(p, quote, payTo as Address), quote, payer, client);
  };
  return { catalog, sale };
}

const waitingRoutes = (catalog: Catalog) =>
  [...(catalog as unknown as { pending: Map<string, { versions: { entry: { resource: string } }[] }> }).pending.values()]
    .map((row) => row.versions[0]!.entry.resource);

/** Drop the saved host confirmations of waiting routes, as in a catalog saved before their domain limit existed. */
function savedBeforeDomainLimit(path: string) {
  const saved = JSON.parse(readFileSync(path, "utf8")) as { pending?: { confirmed?: boolean }[] };
  assert.ok(saved.pending?.some((row) => row.confirmed), "the catalog saves them");
  for (const row of saved.pending ?? []) delete row.confirmed;
  writeFileSync(path, JSON.stringify(saved));
}

test("a refused route replaces only a waiting route paid no more, on its own domain or on the domains with the most", async (t) => {
  const previous = { ...CATALOG_LIMITS };
  t.after(() => Object.assign(CATALOG_LIMITS, previous));
  CATALOG_LIMITS.maxEntriesPerDomain = 2;
  CATALOG_LIMITS.maxEntriesPerPayTo = 3;
  CATALOG_LIMITS.maxPendingKeys = 5;
  const { catalog, sale } = waitingRoutesCatalog();
  for (const route of ["a", "b"]) assert.equal((await sale(`https://shop.example.org/${route}`, merchant, addr(40), "1000")).status, "success");
  const earned = ["https://shop.example.org/w1", "https://shop.example.org/w2"];
  for (const url of earned) assert.equal((await sale(url, merchant, addr(41), "100")).rejectedReason, "no room for this domain");
  // Another party fills domains of its own, then pays for routes on them from fresh addresses.
  let recipient = 70;
  for (const host of ["s.attacker.example", "s.attacker.net", "s.attacker.org"]) {
    for (const route of ["a", "b"]) assert.equal((await sale(`https://${host}/${route}`, addr(recipient), addr(recipient++))).status, "success");
  }
  const refused = async (url: string, amount: string) => (await sale(url, addr(recipient++), addr(99), amount)).rejectedReason;
  for (let i = 0; i < 3; i++) assert.equal(await refused(`https://x${i}.attacker.example/r`, "2"), "no room for this domain");
  const kept = ["https://x1.attacker.example/r", "https://x2.attacker.example/r"];
  assert.deepEqual(waitingRoutes(catalog), [...earned, ...kept], "a domain keeps as many waiting routes as it can list");
  const smaller = "https://y.attacker.net/r";
  assert.equal(await refused(smaller, "1"), "no room for this domain");
  // Over the total, a route paid less than every route of the domains with the most is not remembered.
  assert.equal(await refused("https://z1.attacker.org/r", "1"), "no room for this domain");
  assert.deepEqual(waitingRoutes(catalog), [...earned, ...kept, smaller]);
  // One paid more replaces their least paid: not a route of the recipient with the most, and not a cheaper route
  // on a domain with fewer.
  assert.equal(await refused("https://z2.attacker.org/r", "3"), "no room for this domain");
  assert.deepEqual(waitingRoutes(catalog), [...earned, kept[1], smaller, "https://z2.attacker.org/r"]);
});

test("a recipient keeps its limit of waiting routes across domains, the least paid forgotten first", async (t) => {
  const previous = { ...CATALOG_LIMITS };
  t.after(() => Object.assign(CATALOG_LIMITS, previous));
  CATALOG_LIMITS.maxEntriesPerPayTo = 2;
  const { catalog, sale } = waitingRoutesCatalog();
  for (const route of ["a", "b"]) assert.equal((await sale(`https://shop.example.org/${route}`, merchant, addr(40), "1000")).status, "success");
  const routes = ["https://one.example.com/r", "https://two.example.net/r", "https://three.example.org/r"];
  for (const [i, url] of routes.entries()) {
    assert.equal((await sale(url, merchant, addr(41), ["20", "10", "30"][i])).rejectedReason, "no room for this payTo");
  }
  assert.deepEqual(waitingRoutes(catalog), [routes[0], routes[2]]);
});

test("a recipient's limit on waiting routes also counts routes whose host has not answered yet", async (t) => {
  const { path } = catalogOnDisk(t, "x402-waiting-recipient-unanswered-", { maxEntriesPerPayTo: 2 });
  const { catalog, sale } = waitingRoutesCatalog(path);
  for (const route of ["a", "b"]) assert.equal((await sale(`https://shop.example.org/${route}`, merchant, addr(40), "1000")).status, "success");
  const unanswered = ["https://silent.example.com/w", "https://silent.example.net/w"];
  for (const [i, url] of unanswered.entries()) {
    assert.equal((await sale(url, merchant, addr(41), String(10 + i))).rejectedReason, "no room for this payTo");
  }
  catalog.flush();
  savedBeforeDomainLimit(path);
  const { catalog: reopened, sale: pay } = waitingRoutesCatalog(path, new OriginVerifier(Date.now, async (origin) =>
    origin.startsWith("https://silent.") ? undefined : new Set([merchant.toLowerCase()])));
  const fresh = ["https://live.example.org/n1", "https://live.example.org/n2"];
  for (const [i, url] of fresh.entries()) {
    assert.equal((await pay(url, merchant, addr(42), String(100 + i))).rejectedReason, "no room for this payTo");
  }
  reopened.flush();
  assert.deepEqual(waitingRoutes(reopened), fresh);
});

test("a refused route that does not fit every limit on waiting routes costs no other route its place", async (t) => {
  const previous = { ...CATALOG_LIMITS };
  t.after(() => Object.assign(CATALOG_LIMITS, previous));
  CATALOG_LIMITS.maxEntriesPerDomain = 2;
  CATALOG_LIMITS.maxEntriesPerPayTo = 2;
  const { catalog, sale } = waitingRoutesCatalog();
  for (const route of ["a", "b"]) assert.equal((await sale(`https://d1.example.org/${route}`, merchant, addr(40), "1000")).status, "success");
  assert.equal((await sale("https://d1.example.org/x", merchant, addr(41), "10")).rejectedReason, "no room for this payTo");
  assert.equal((await sale("https://d3.example.com/y", merchant, addr(41), "50")).rejectedReason, "no room for this payTo");
  for (const [i, route] of ["a", "b"].entries()) assert.equal((await sale(`https://d2.example.net/${route}`, addr(70 + i), addr(70 + i))).status, "success");
  for (const [i, route] of ["p", "q"].entries()) {
    assert.equal((await sale(`https://d2.example.net/${route}`, addr(72 + i), addr(42), "100")).rejectedReason, "no room for this domain");
  }
  const before = waitingRoutes(catalog);
  // Paid more than the recipient's cheapest waiting route but less than any on its domain: the domain would forget
  // it again, so the recipient's route stays.
  assert.equal((await sale("https://d2.example.net/r", merchant, addr(43), "20")).rejectedReason, "no room for this payTo");
  assert.deepEqual(waitingRoutes(catalog), before);
});

test("waiting routes loaded over the domain limit are trimmed as their hosts confirm them, after any denial", async (t) => {
  const { path } = catalogOnDisk(t, "x402-waiting-domain-load-", { maxEntriesPerDomain: 4, maxEntriesPerPayTo: 4 });
  const { catalog, sale } = waitingRoutesCatalog(path);
  let recipient = 70;
  const fill = async (host: string) => {
    for (const route of ["a", "b", "c", "d"]) assert.equal((await sale(`https://${host}/${route}`, addr(recipient), addr(recipient++))).status, "success");
  };
  const wait = async (url: string, amount: string) =>
    assert.equal((await sale(url, addr(recipient++), addr(42), amount)).rejectedReason, "no room for this domain");
  await fill("s.d2.example.net");
  const confirmed = "https://good.d2.example.net/g";
  await wait(confirmed, "10");
  for (const [i, route] of ["r1", "r2"].entries()) await wait(`https://revoked.d2.example.net/${route}`, String(20 + 10 * i));
  await fill("w.d4.example.org");
  const others = ["h1", "h2", "h3", "h4"].map((route) => `https://w.d4.example.org/${route}`);
  for (const [i, url] of others.entries()) await wait(url, String(10 * (i + 1)));
  catalog.flush();
  savedBeforeDomainLimit(path);
  CATALOG_LIMITS.maxEntriesPerDomain = 1;
  const reopened = new Catalog(path);
  const recipients = new Set(Array.from({ length: 30 }, (_, i) => addr(70 + i)));
  reopened.requireOriginControl(new OriginVerifier(Date.now, async (origin) =>
    origin === "https://revoked.d2.example.net" ? new Set<string>() : recipients));
  assert.equal(waitingRoutes(reopened).length, 7, "nothing is forgotten before the hosts are checked");
  // Hosts are checked in name order, so the good host's check runs before the revoked host's denial; the other
  // domain has one host, so one check trims it.
  await reopened.refreshOriginProofs();
  // The confirmed route stays although the revoked host's routes were paid more; the other domain keeps its best
  // paid.
  const kept = [confirmed, others[3]!];
  assert.deepEqual(waitingRoutes(reopened), kept);
  reopened.flush();
  const saved = JSON.parse(readFileSync(path, "utf8")) as { pending: { versions: { entry: { resource: string } }[] }[] };
  assert.deepEqual(saved.pending.map((row) => row.versions[0]!.entry.resource), kept);
});

test("a payment on a migrated domain counts only the waiting routes their hosts have confirmed", async (t) => {
  const { path } = catalogOnDisk(t, "x402-waiting-domain-payment-", { maxEntriesPerDomain: 3, maxEntriesPerPayTo: 3 });
  const { catalog, sale } = waitingRoutesCatalog(path);
  for (const [i, route] of ["a", "b", "c"].entries()) assert.equal((await sale(`https://s.d2.example.net/${route}`, addr(70 + i), addr(70 + i))).status, "success");
  const confirmed = "https://good.d2.example.net/g";
  assert.equal((await sale(confirmed, addr(73), addr(42), "100")).rejectedReason, "no room for this domain");
  const unanswered = ["https://flaky.d2.example.net/f1", "https://flaky.d2.example.net/f2"];
  for (const [i, url] of unanswered.entries()) {
    assert.equal((await sale(url, addr(74 + i), addr(42), ["300", "5"][i])).rejectedReason, "no room for this domain");
  }
  catalog.flush();
  savedBeforeDomainLimit(path);
  CATALOG_LIMITS.maxEntriesPerDomain = 1;
  const recipients = new Set(Array.from({ length: 30 }, (_, i) => addr(70 + i)));
  let clock = 0;
  let flaky: ReadonlySet<string> | undefined;
  const { catalog: reopened, sale: pay } = waitingRoutesCatalog(path, new OriginVerifier(() => clock, async (origin) =>
    origin === "https://flaky.d2.example.net" ? flaky : recipients));
  // The flaky host cannot be read yet, so its routes neither count nor go: a payment for the confirmed route keeps
  // it, and a new route on that host competes with it alone.
  await reopened.refreshOriginProofs();
  assert.equal((await pay(confirmed, addr(73), addr(43), "100")).rejectedReason, "no room for this domain");
  assert.equal((await pay("https://good.d2.example.net/n", addr(76), addr(43), "150")).rejectedReason, "no room for this domain");
  assert.deepEqual(waitingRoutes(reopened), [...unanswered, confirmed]);
  flaky = new Set<string>();
  clock += 31_000;
  await reopened.refreshOriginProofs();
  reopened.flush();
  const saved = JSON.parse(readFileSync(path, "utf8")) as { pending: { paid: string; versions: { entry: { resource: string } }[] }[] };
  assert.deepEqual(saved.pending.map((row) => [row.versions[0]!.entry.resource, row.paid]), [[confirmed, "200"]]);
});

test("a payment adds to what its waiting route had earned even when its own origin check trims the domain first", async (t) => {
  const { path } = catalogOnDisk(t, "x402-waiting-domain-own-check-", { maxEntriesPerDomain: 3, maxEntriesPerPayTo: 3 });
  const { catalog, sale } = waitingRoutesCatalog(path);
  for (const [i, route] of ["a", "b", "c"].entries()) assert.equal((await sale(`https://s.d2.example.net/${route}`, addr(70 + i), addr(70 + i))).status, "success");
  const routes = ["w1", "w2", "w3"].map((route) => `https://good.d2.example.net/${route}`);
  for (const [i, url] of routes.entries()) {
    assert.equal((await sale(url, addr(73 + i), addr(42), ["10", "11", "1000"][i])).rejectedReason, "no room for this domain");
  }
  catalog.flush();
  savedBeforeDomainLimit(path);
  CATALOG_LIMITS.maxEntriesPerDomain = 2;
  const { catalog: reopened, sale: pay } = waitingRoutesCatalog(path);
  // The payment's own origin check is the host's first answer, and it trims the domain before the payment is
  // recorded. The payment still adds to the route's 10, so the route paid 11 is the one forgotten.
  assert.equal((await pay(routes[0]!, addr(73), addr(43), "10")).rejectedReason, "no room for this domain");
  reopened.flush();
  const saved = JSON.parse(readFileSync(path, "utf8")) as { pending: { paid: string; versions: { score: number; entry: { resource: string } }[] }[] };
  assert.deepEqual(saved.pending.map((row) => [row.versions[0]!.entry.resource, row.paid]), [[routes[2], "1000"], [routes[0], "20"]]);
  assert.ok(saved.pending[1]!.versions[0]!.score > 10, "its version keeps what it had earned too");
});

test("a payment for a waiting route that expires while the payment is checked starts the route again from nothing", async (t) => {
  const { path, open } = catalogOnDisk(t, "x402-waiting-expired-in-check-", { maxEntriesPerPayTo: 1 });
  const { catalog, sale } = waitingRoutesCatalog(path);
  assert.equal((await sale("https://shop.example.org/a", merchant, addr(40), "1000")).status, "success");
  const route = "https://shop.example.org/w";
  assert.equal((await sale(route, merchant, addr(41), "10")).rejectedReason, "no room for this payTo");
  catalog.flush();
  const saved = JSON.parse(readFileSync(path, "utf8")) as { pending: { lastPaid: number; paid: string }[] };
  saved.pending[0]!.lastPaid = Date.now() - CATALOG_LIMITS.staleMs + 5_000;
  writeFileSync(path, JSON.stringify(saved));
  // The origin answers ten seconds later, by which time the route has gone unpaid for longer than it is kept.
  let ahead = 0;
  const reopened = open(() => Date.now() + ahead);
  reopened.requireOriginControl(new OriginVerifier(Date.now, async () => {
    ahead = 10_000;
    return new Set([merchant.toLowerCase()]);
  }));
  const quote = { ...req(merchant), amount: "10" };
  const p = payload(route, bazaar(), quote.payTo) as PaymentPayload;
  const status = await reopened.recordVerified(await signListing(p, quote, merchant), quote, addr(42), contractAccount(() => "0x1626ba7e"));
  assert.equal(status.rejectedReason, "no room for this payTo");
  reopened.flush();
  assert.deepEqual((JSON.parse(readFileSync(path, "utf8")) as { pending: { paid: string }[] }).pending.map(({ paid }) => paid), ["10"]);
});

test("a payment adds to what its listing had earned when its own origin check trims the listing from a migrated domain", async (t) => {
  const { path } = catalogOnDisk(t, "x402-listing-domain-own-check-", { maxEntriesPerDomain: 3 });
  const { catalog, sale } = waitingRoutesCatalog(path);
  const routes = ["oldest", "older", "newest"].map((route) => `https://api.example.com/${route}`);
  for (const url of routes) assert.equal((await sale(url, merchant, addr(41), "10")).status, "success");
  // The oldest listing also earned 5 for other details, which keep competing with the version it serves.
  const other = bazaar();
  other.info.output = { type: "json", example: { other: true } };
  const quote = { ...req(merchant), amount: "5" };
  const p = payload(routes[0]!, other, quote.payTo) as PaymentPayload;
  const status = await catalog.recordVerified(await signListing(p, quote, merchant), quote, addr(43), contractAccount(() => "0x1626ba7e"));
  assert.equal(status.rejectedReason, "another version of this listing has more recent payments");
  catalog.flush();
  // The least recently paid listing was last paid more than a week ago: stale, but still listed with what it earned.
  const stored = JSON.parse(readFileSync(path, "utf8")) as Record<string, { resource?: string; lastUpdated: string }>;
  for (const value of Object.values(stored)) {
    if (value.resource === routes[0]) value.lastUpdated = new Date(Date.now() - CATALOG_LIMITS.staleMs - 60_000).toISOString();
  }
  writeFileSync(path, JSON.stringify(stored));
  CATALOG_LIMITS.maxEntriesPerDomain = 2;
  const { catalog: reopened, sale: pay } = waitingRoutesCatalog(path);
  // The payment's own origin check is the host's first answer, and its trim forgets the listing before the payment is
  // recorded. The payment still adds to what the listing had earned; the domain has no stale slot, so it waits.
  assert.equal((await pay(routes[0]!, merchant, addr(42), "10")).rejectedReason, "no room for this domain");
  reopened.flush();
  assert.deepEqual(reopened.list({}).items.map(({ resource }) => resource).sort(), routes.slice(1).sort());
  const saved = JSON.parse(readFileSync(path, "utf8")) as { pending: { paid: string; versions: { score: number; entry: { resource: string } }[] }[] };
  assert.deepEqual(saved.pending.map((row) => [row.versions[0]!.entry.resource, row.paid]), [[routes[0], "25"]]);
  const scores = saved.pending[0]!.versions.map(({ score }) => Math.round(score));
  assert.deepEqual(scores, [20, 5], "its versions keep what they had earned too");
});

/** A payment of 10 to the merchant for `route`, by `payer`, whose signature check waits for `release`. */
async function heldSale(catalog: Catalog, route: string, payer: string, answer?: string) {
  const held = heldContractAccount(answer);
  const quote = { ...req(merchant), amount: "10" };
  const p = payload(route, bazaar(), quote.payTo) as PaymentPayload;
  const result = catalog.recordVerified(await signListing(p, quote, merchant), quote, payer, held.client);
  await held.reached;
  return { result, release: held.release };
}

/**
 * A recipient limited to one listing, whose listing paid 10 is replaced by its other route, paid `rival`, while
 * payments of 10 for the listing wait in their signature checks: one per ERC-1271 `answers` (one valid by default).
 */
async function listingForgottenInCheck(t: TestContext, prefix: string, rival: string, ...answers: string[]) {
  const { path } = catalogOnDisk(t, prefix, { maxEntriesPerPayTo: 1 });
  const { catalog, sale } = waitingRoutesCatalog(path);
  const route = "https://shop.example.org/listed";
  assert.equal((await sale(route, merchant, addr(41), "10")).status, "success");
  const checks: Awaited<ReturnType<typeof heldSale>>[] = [];
  for (const answer of answers.length ? answers : ["0x1626ba7e"]) checks.push(await heldSale(catalog, route, addr(50 + checks.length), answer));
  assert.equal((await sale("https://shop.example.org/other", merchant, addr(43), rival)).status, "success");
  assert.deepEqual(catalog.list({}).items.map(({ resource }) => resource), ["https://shop.example.org/other"]);
  return { path, catalog, sale, route, check: checks[0]!, checks };
}

/** The saved catalog's listed and waiting routes, each with what it was paid. */
function savedCredit(catalog: Catalog, path: string) {
  catalog.flush();
  const saved = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const pending = (saved.pending ?? []) as { paid: string; versions: { entry: { resource: string } }[] }[];
  const listed = Object.values(saved) as { resource?: string; paid?: string }[];
  return {
    listed: listed.filter((row) => row.resource).map((row) => [row.resource, row.paid]),
    waiting: pending.map((row) => [row.versions[0]!.entry.resource, row.paid]),
  };
}

/** How many routes have payments being checked, and how many forgotten routes are held for them. */
const inCheck = (catalog: Catalog) => {
  const { checking, forgotten } = catalog as unknown as { checking: Map<string, unknown>; forgotten: Map<string, unknown> };
  return { checking: checking.size, forgotten: forgotten.size };
};

test("a listing replaced while a payment for it is checked gets back with what it had earned and the payment", async (t) => {
  // Paid more than the listing had earned, the recipient's other route takes its place while the payment is checked.
  const { path, catalog, route, check } = await listingForgottenInCheck(t, "x402-listing-replaced-in-check-", "15");
  check.release();
  // With the payment counted, the listing has earned more than that route, so it takes the place back.
  assert.equal((await check.result).status, "success");
  assert.deepEqual(savedCredit(catalog, path), { listed: [[route, "20"]], waiting: [] });
});

test("a later payment for a route forgotten while a payment for it is checked takes back what the route had earned", async (t) => {
  const { path, catalog, sale, route, check } = await listingForgottenInCheck(t, "x402-forgotten-route-paid-again-", "25");
  // A payment made after the route was forgotten is recorded first, and takes back the 10 the route had earned.
  assert.equal((await sale(route, merchant, addr(44), "10")).rejectedReason, "no room for this payTo");
  assert.deepEqual(savedCredit(catalog, path).waiting, [[route, "20"]]);
  check.release();
  // The payment checked since before adds to that, without the 10 again, and outpays the other route.
  assert.equal((await check.result).status, "success");
  assert.deepEqual(savedCredit(catalog, path), { listed: [[route, "30"]], waiting: [] });
  assert.deepEqual(inCheck(catalog), { checking: 0, forgotten: 0 });
});

test("a later payment that lists a route forgotten while a payment for it is checked brings back what it had earned once", async (t) => {
  const { path, catalog, sale, route, check } = await listingForgottenInCheck(t, "x402-forgotten-route-listed-again-", "15");
  // With the 10 the route had earned, a payment made after it was forgotten outpays the other route.
  assert.equal((await sale(route, merchant, addr(44), "10")).status, "success");
  check.release();
  assert.equal((await check.result).status, "success");
  assert.deepEqual(savedCredit(catalog, path), { listed: [[route, "30"]], waiting: [] });
});

test("a route forgotten twice while a payment for it is checked keeps what it had earned each time", async (t) => {
  const { path, catalog, sale, route, check } = await listingForgottenInCheck(t, "x402-forgotten-route-twice-", "25");
  assert.equal((await sale(route, merchant, addr(44), "10")).rejectedReason, "no room for this payTo");
  // The recipient's next route waits paid more than this one's 20, so its waiting-route limit forgets this one again.
  const next = "https://shop.example.org/next";
  assert.equal((await sale(next, merchant, addr(45), "21")).rejectedReason, "no room for this payTo");
  assert.deepEqual(waitingRoutes(catalog), [next]);
  check.release();
  assert.equal((await check.result).status, "success");
  assert.deepEqual(savedCredit(catalog, path), { listed: [[route, "30"]], waiting: [[next, "21"]] });
});

test("a forgotten route's credit stays held while any payment being checked when it was forgotten is still checked", async (t) => {
  // Both payments being checked when the listing is replaced fail their signature checks.
  const { path, catalog, sale, route, checks } = await listingForgottenInCheck(t, "x402-forgotten-route-awaited-", "25", "0xffffffff", "0xffffffff");
  const [first, second] = checks as [typeof checks[0], typeof checks[0]];
  first.release();
  assert.equal((await first.result).rejectedReason, "a valid merchant listing signature is required");
  // The other is still checked, so a payment recorded now takes back the 10 the route had earned.
  assert.equal((await sale(route, merchant, addr(44), "10")).rejectedReason, "no room for this payTo");
  second.release();
  assert.equal((await second.result).rejectedReason, "a valid merchant listing signature is required");
  assert.deepEqual(savedCredit(catalog, path).waiting, [[route, "20"]]);
  assert.deepEqual(inCheck(catalog), { checking: 0, forgotten: 0 });
});

test("a forgotten route's credit is held only until the payments being checked when it was forgotten end", async (t) => {
  // The payment being checked when the listing is replaced fails its signature check.
  const { path, catalog, route, check } = await listingForgottenInCheck(t, "x402-forgotten-route-dropped-", "25", "0xffffffff");
  const later = await heldSale(catalog, route, addr(44));
  check.release();
  assert.equal((await check.result).rejectedReason, "a valid merchant listing signature is required");
  // A payment made after the route was forgotten does not take back what it had earned once those payments end.
  later.release();
  assert.equal((await later.result).rejectedReason, "no room for this payTo");
  assert.deepEqual(savedCredit(catalog, path), { listed: [["https://shop.example.org/other", "25"]], waiting: [[route, "10"]] });
  assert.deepEqual(inCheck(catalog), { checking: 0, forgotten: 0 });
});

test("a payment adds to what its route had when forgotten, payments recorded during its checks included", async (t) => {
  const { path } = catalogOnDisk(t, "x402-waiting-forgotten-in-check-", { maxEntriesPerDomain: 3, maxEntriesPerPayTo: 3 });
  const { catalog, sale } = waitingRoutesCatalog(path);
  for (const [i, route] of ["a", "b", "c"].entries()) assert.equal((await sale(`https://s.d2.example.net/${route}`, addr(70 + i), addr(70 + i))).status, "success");
  const route = "https://good.d2.example.net/w";
  const rival = "https://other.d2.example.net/w";
  assert.equal((await sale(route, addr(73), addr(42), "10")).rejectedReason, "no room for this domain");
  assert.equal((await sale(rival, addr(74), addr(42), "30")).rejectedReason, "no room for this domain");
  catalog.flush();
  savedBeforeDomainLimit(path);
  CATALOG_LIMITS.maxEntriesPerDomain = 1;
  const { catalog: reopened, sale: pay } = waitingRoutesCatalog(path);
  // A payment waits for its chain call. Meanwhile another payment for the route is recorded, and then the other
  // host's first check trims the domain, forgetting the route as the least paid.
  const held = heldContractAccount();
  const quote = { ...req(addr(73) as Address), amount: "2000" };
  const p = payload(route, bazaar(), quote.payTo) as PaymentPayload;
  const paying = reopened.recordVerified(await signListing(p, quote, addr(73) as Address), quote, addr(43), held.client);
  await held.reached;
  assert.equal((await pay(route, addr(73), addr(44), "10")).rejectedReason, "no room for this domain");
  await reopened.refreshOriginProofs();
  assert.deepEqual(waitingRoutes(reopened), [rival]);
  held.release();
  assert.equal((await paying).rejectedReason, "no room for this domain");
  assert.deepEqual(inCheck(reopened), { checking: 0, forgotten: 0 }, "nothing is followed or held once recorded");
  reopened.flush();
  const saved = JSON.parse(readFileSync(path, "utf8")) as { pending: { paid: string; versions: { score: number; entry: { resource: string } }[] }[] };
  assert.deepEqual(saved.pending.map((row) => [row.versions[0]!.entry.resource, row.paid]), [[route, "2020"]]);
  const scored = saved.pending[0]!.versions.reduce((sum, v) => sum + v.score, 0);
  assert.ok(Math.abs(scored - 2020) < 1, `its versions count the same payments: ${scored}`);
});

test("a payment for a waiting route that a trim forgets and that expires while the payment is checked starts it again", async (t) => {
  const { path } = catalogOnDisk(t, "x402-waiting-forgotten-expired-", { maxEntriesPerDomain: 3, maxEntriesPerPayTo: 3 });
  const { catalog, sale } = waitingRoutesCatalog(path);
  for (const [i, route] of ["a", "b", "c"].entries()) assert.equal((await sale(`https://s.d2.example.net/${route}`, addr(70 + i), addr(70 + i))).status, "success");
  const routes = ["w1", "w2", "w3"].map((route) => `https://good.d2.example.net/${route}`);
  for (const [i, url] of routes.entries()) {
    assert.equal((await sale(url, addr(73 + i), addr(42), ["10", "11", "1000"][i])).rejectedReason, "no room for this domain");
  }
  catalog.flush();
  savedBeforeDomainLimit(path);
  const saved = JSON.parse(readFileSync(path, "utf8")) as { pending: { lastPaid: number; versions: { entry: { resource: string } }[] }[] };
  saved.pending.find((row) => row.versions[0]!.entry.resource === routes[0])!.lastPaid = Date.now() - CATALOG_LIMITS.staleMs + 5_000;
  writeFileSync(path, JSON.stringify(saved));
  CATALOG_LIMITS.maxEntriesPerDomain = 2;
  // The payment's own origin check trims the route as the least paid, and answers ten seconds later, by which time
  // the route has gone unpaid for longer than it is kept.
  let ahead = 0;
  const reopened = new Catalog(path, () => Date.now() + ahead);
  const recipients = new Set(Array.from({ length: 30 }, (_, i) => addr(70 + i)));
  reopened.requireOriginControl(new OriginVerifier(Date.now, async () => {
    ahead = 10_000;
    return recipients;
  }));
  const quote = { ...req(addr(73) as Address), amount: "10" };
  const p = payload(routes[0]!, bazaar(), quote.payTo) as PaymentPayload;
  const status = await reopened.recordVerified(await signListing(p, quote, addr(73) as Address), quote, addr(43), contractAccount(() => "0x1626ba7e"));
  assert.equal(status.rejectedReason, "no room for this domain");
  reopened.flush();
  // Paid 10 from nothing, the route is again the least paid, so the routes paid more stay.
  const after = JSON.parse(readFileSync(path, "utf8")) as { pending: { paid: string; versions: { entry: { resource: string } }[] }[] };
  assert.deepEqual(after.pending.map((row) => [row.versions[0]!.entry.resource, row.paid]), [[routes[1], "11"], [routes[2], "1000"]]);
});

test("a host check trims a migrated domain's waiting routes across its hosts, counting those confirmed before", async (t) => {
  const { path } = catalogOnDisk(t, "x402-waiting-domain-hosts-", { maxEntriesPerDomain: 3, maxEntriesPerPayTo: 3 });
  const { catalog, sale } = waitingRoutesCatalog(path);
  for (const [i, route] of ["a", "b", "c"].entries()) assert.equal((await sale(`https://s.d.example.com/${route}`, addr(70 + i), addr(70 + i))).status, "success");
  const routes = ["https://a.d.example.com/w1", "https://b.d.example.com/w2"];
  for (const [i, url] of routes.entries()) {
    assert.equal((await sale(url, addr(73 + i), addr(42), String(10 * (i + 1)))).rejectedReason, "no room for this domain");
  }
  catalog.flush();
  savedBeforeDomainLimit(path);
  CATALOG_LIMITS.maxEntriesPerDomain = 1;
  const recipients = new Set(Array.from({ length: 30 }, (_, i) => addr(70 + i)));
  let clock = 0;
  let up = "https://a.d.example.com";
  const { catalog: reopened } = waitingRoutesCatalog(path, new OriginVerifier(() => clock, async (origin) =>
    origin === up || origin === "https://s.d.example.com" ? recipients : undefined));
  await reopened.refreshOriginProofs();
  // Each host holds one route, within the limit alone. The first host confirms and then stops answering; when the
  // second confirms, its check still counts the first host's route and keeps the better paid.
  up = "https://b.d.example.com";
  clock += 2 * 60 * 60_000;
  await reopened.refreshOriginProofs();
  reopened.flush();
  assert.deepEqual(waitingRoutes(reopened), [routes[1]]);
});

test("a waiting route keeps counting toward its domain's limit when its host stops answering, and after a restart", async (t) => {
  const { path } = catalogOnDisk(t, "x402-waiting-domain-silent-", { maxEntriesPerDomain: 2 });
  const recipients = new Set(Array.from({ length: 30 }, (_, i) => addr(70 + i)));
  let clock = 0;
  let silent = "";
  const verifier = () => new OriginVerifier(() => clock, async (origin) => (origin === silent ? undefined : recipients));
  const { catalog, sale } = waitingRoutesCatalog(path, verifier());
  for (const [i, route] of ["a", "b"].entries()) assert.equal((await sale(`https://s.d.example.com/${route}`, addr(70 + i), addr(70 + i))).status, "success");
  const routes = ["https://a.d.example.com/w1", "https://b.d.example.com/w2", "https://b.d.example.com/w3", "https://c.d.example.com/w4"];
  for (const [i, url] of routes.slice(0, 2).entries()) {
    assert.equal((await sale(url, addr(72 + i), addr(42), String(10 * (i + 1)))).rejectedReason, "no room for this domain");
  }
  // The first host's proof expires unanswered. Its route still holds a place, so a domain cannot take turns between
  // its hosts to keep more waiting routes than its limit.
  silent = "https://a.d.example.com";
  clock += 2 * 60 * 60_000;
  await catalog.refreshOriginProofs();
  assert.equal((await sale(routes[2]!, addr(74), addr(42), "30")).rejectedReason, "no room for this domain");
  assert.deepEqual(waitingRoutes(catalog), routes.slice(1, 3));
  // Nor by a restart while the host of the remaining routes is silent: their saved confirmation still counts.
  catalog.flush();
  silent = "https://b.d.example.com";
  const { catalog: reopened, sale: pay } = waitingRoutesCatalog(path, verifier());
  await reopened.refreshOriginProofs();
  assert.equal((await pay(routes[3]!, addr(75), addr(42), "40")).rejectedReason, "no room for this domain");
  reopened.flush();
  assert.deepEqual(waitingRoutes(reopened), routes.slice(2));
});

test("a host check that only confirms waiting routes is saved, and routes whose host has not answered stay unconfirmed", async (t) => {
  const { path } = catalogOnDisk(t, "x402-waiting-domain-confirmation-", { maxEntriesPerDomain: 3, maxEntriesPerPayTo: 3 });
  const { catalog, sale } = waitingRoutesCatalog(path);
  for (const [i, route] of ["a", "b", "c"].entries()) assert.equal((await sale(`https://s.d.example.com/${route}`, addr(70 + i), addr(70 + i))).status, "success");
  const routes = ["https://a.d.example.com/w1", "https://b.d.example.com/w2", "https://c.d.example.com/w3"];
  for (const [i, url] of routes.entries()) {
    assert.equal((await sale(url, addr(73 + i), addr(42), ["10", "20", "5"][i])).rejectedReason, "no room for this domain");
  }
  catalog.flush();
  savedBeforeDomainLimit(path);
  CATALOG_LIMITS.maxEntriesPerDomain = 1;
  const recipients = new Set(Array.from({ length: 30 }, (_, i) => addr(70 + i)));
  let up = "https://a.d.example.com";
  const verifier = () => new OriginVerifier(Date.now, async (origin) => (origin === up ? recipients : undefined));
  // Only the first host answers. Its route is within the limit alone, so nothing goes, but its confirmation is saved.
  const { catalog: first } = waitingRoutesCatalog(path, verifier());
  await first.refreshOriginProofs();
  assert.deepEqual(waitingRoutes(first), routes);
  first.flush();
  // After a restart only the third host answers: its route and the first host's are over the limit, so the cheaper
  // goes. The second host's route has never been confirmed, so it neither counts nor goes.
  up = "https://c.d.example.com";
  const { catalog: second } = waitingRoutesCatalog(path, verifier());
  await second.refreshOriginProofs();
  second.flush();
  assert.deepEqual(waitingRoutes(second), routes.slice(0, 2));
});

test("a recipient replacement can free a domain and catalog slot at the same time", async (t) => {
  const previous = { ...CATALOG_LIMITS };
  CATALOG_LIMITS.maxEntries = 1;
  CATALOG_LIMITS.maxEntriesPerDomain = 1;
  CATALOG_LIMITS.maxEntriesPerPayTo = 1;
  t.after(() => Object.assign(CATALOG_LIMITS, previous));
  const catalog = new Catalog();
  catalog.requireOriginControl(new OriginVerifier(Date.now, async () => new Set([listingAccount.address.toLowerCase()])));
  const client = { request: async () => "0x" } as never;
  const sale = async (route: string, amount: string) => {
    const quote = { ...req(listingAccount.address), amount };
    const p = payload(`https://api.example.com/${route}`, bazaar(), quote.payTo) as PaymentPayload;
    return catalog.recordVerified(await signListing(p, quote), quote, addr(52), client);
  };
  assert.equal((await sale("incumbent", "1")).status, "success");
  assert.equal((await sale("replacement", "2")).status, "success");
  assert.deepEqual(catalog.list({}).items.map(({ resource }) => resource), ["https://api.example.com/replacement"]);
});

test("without origin control a recipient replacement in a full catalog needs no payer count", (t) => {
  const previous = { ...CATALOG_LIMITS };
  CATALOG_LIMITS.maxEntries = 2;
  CATALOG_LIMITS.maxEntriesPerPayTo = 1;
  t.after(() => Object.assign(CATALOG_LIMITS, previous));
  const catalog = new Catalog();
  const sale = (url: string, payTo: string, payer: string, amount = "1") =>
    catalog.record(payload(url, bazaar(), payTo) as never, { ...req(payTo as Address), amount }, new Date(), payer);
  for (const [url, payTo] of [["https://api.example.com/incumbent", merchant], ["https://other.example.org/popular", addr(77)]]) {
    for (const payer of [addr(1), addr(2), addr(3)]) assert.equal(sale(url!, payTo!, payer).status, "success");
  }
  // One payer, but paid more than the recipient's listing: the recipient's slot is the catalog slot it needs.
  assert.equal(sale("https://api.example.com/replacement", merchant, addr(4), "10").status, "success");
  assert.deepEqual(new Set(catalog.list({}).items.map(({ resource }) => resource)), new Set(["https://api.example.com/replacement", "https://other.example.org/popular"]));
});

test("domain quota migration retains confirmed entries before trimming", async (t) => {
  const previous = CATALOG_LIMITS.maxEntriesPerDomain;
  CATALOG_LIMITS.maxEntriesPerDomain = 1;
  t.after(() => { CATALOG_LIMITS.maxEntriesPerDomain = previous; });
  const dir = mkdtempSync(join(tmpdir(), "x402-domain-quota-migration-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, "catalog.json");
  const catalog = new Catalog(path);
  const client = contractAccount(() => "0x1626ba7e");
  for (const [name, recipient] of [["older", listingAccount.address], ["retained", listingAccount.address], ["revoked", merchant]] as const) {
    const quote = req(recipient);
    const p = payload(`https://api.example.com/${name}`, bazaar(), quote.payTo) as PaymentPayload;
    assert.equal((await catalog.recordVerified(await signListing(p, quote, recipient), quote, addr(9), client)).status, "success");
  }
  catalog.flush();
  const stored = JSON.parse(readFileSync(path, "utf8")) as Record<string, { lastUpdated: string }>;
  for (const [key, value] of Object.entries(stored)) {
    if (key.includes("/retained")) value.lastUpdated = new Date(Date.now() - 60_000).toISOString();
    // A confirmed entry over the domain quota: the least recently paid one is trimmed.
    if (key.includes("/older")) value.lastUpdated = new Date(Date.now() - 120_000).toISOString();
  }
  writeFileSync(path, JSON.stringify(stored));
  const migrated = new Catalog(path);
  migrated.requireOriginControl(new OriginVerifier(Date.now, async () => new Set([listingAccount.address.toLowerCase()])));
  await migrated.refreshOriginProofs();
  // The trim's save is written now, not after the directory is gone.
  migrated.flush();
  assert.deepEqual(migrated.list({}).items.map((entry) => entry.resource), ["https://api.example.com/retained"]);
});

test("a migrated catalog is trimmed to the domain quota across hosts once each host confirms", async (t) => {
  const previous = CATALOG_LIMITS.maxEntriesPerDomain;
  t.after(() => { CATALOG_LIMITS.maxEntriesPerDomain = previous; });
  const dir = mkdtempSync(join(tmpdir(), "x402-domain-quota-hosts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, "catalog.json");
  const catalog = new Catalog(path);
  const client = { request: async () => "0x" } as never;
  // Oldest first. The last host no longer confirms its recipient, so its listing must not take a slot in the trim.
  const routes = ["https://a.example.com/oldest", "https://b.example.com/older", "https://b.example.com/newest", "https://c.example.com/revoked"];
  for (const url of routes) {
    const quote = req(listingAccount.address);
    const p = payload(url, bazaar(), quote.payTo) as PaymentPayload;
    assert.equal((await catalog.recordVerified(await signListing(p, quote), quote, addr(9), client)).status, "success");
  }
  catalog.flush();
  const stored = JSON.parse(readFileSync(path, "utf8")) as Record<string, { resource?: string; lastUpdated: string }>;
  for (const value of Object.values(stored)) {
    if (value.resource) value.lastUpdated = new Date(Date.now() - 60_000 * (routes.length - routes.indexOf(value.resource))).toISOString();
  }
  writeFileSync(path, JSON.stringify(stored));
  // Each host alone is within the quota of two; the domain is not.
  CATALOG_LIMITS.maxEntriesPerDomain = 2;
  const migrated = new Catalog(path);
  migrated.requireOriginControl(new OriginVerifier(Date.now, async (origin) =>
    new Set([(origin === "https://c.example.com" ? merchant : listingAccount.address).toLowerCase()])));
  await migrated.refreshOriginProofs();
  migrated.flush();
  assert.deepEqual(migrated.list({}).items.map((entry) => entry.resource), [routes[2], routes[1]]);
});

test("a migrated domain still over its quota admits a new listing only when every slot it needs is stale", async (t) => {
  const previous = CATALOG_LIMITS.maxEntriesPerDomain;
  t.after(() => { CATALOG_LIMITS.maxEntriesPerDomain = previous; });
  const dir = mkdtempSync(join(tmpdir(), "x402-domain-quota-partial-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, "catalog.json");
  const catalog = new Catalog(path);
  const client = { request: async () => "0x" } as never;
  const sale = async (target: Catalog, url: string) => {
    const quote = req(listingAccount.address);
    const p = payload(url, bazaar(), quote.payTo) as PaymentPayload;
    return target.recordVerified(await signListing(p, quote), quote, addr(9), client);
  };
  for (const url of ["https://a.example.com/active", "https://b.example.com/stale"]) assert.equal((await sale(catalog, url)).status, "success");
  catalog.flush();
  const stored = JSON.parse(readFileSync(path, "utf8")) as Record<string, { resource?: string; lastUpdated: string }>;
  for (const value of Object.values(stored)) {
    if (value.resource?.endsWith("/stale")) value.lastUpdated = new Date(Date.now() - CATALOG_LIMITS.staleMs - 60_000).toISOString();
  }
  writeFileSync(path, JSON.stringify(stored));
  CATALOG_LIMITS.maxEntriesPerDomain = 1;
  const migrated = new Catalog(path);
  // The second host cannot be checked yet, so the trim has not run and the domain holds two listings for one slot.
  migrated.requireOriginControl(new OriginVerifier(Date.now, async (origin) =>
    origin === "https://b.example.com" ? undefined : new Set([listingAccount.address.toLowerCase()])));
  await migrated.refreshOriginProofs();
  assert.equal((await sale(migrated, "https://a.example.com/new")).rejectedReason, "no room for this domain");
  migrated.flush();
  assert.deepEqual(migrated.list({}).items.map((entry) => entry.resource), ["https://a.example.com/active"]);
});

test("a migrated domain over its quota frees every stale slot a new listing needs and comes down to its quota", async (t) => {
  const previous = CATALOG_LIMITS.maxEntriesPerDomain;
  t.after(() => { CATALOG_LIMITS.maxEntriesPerDomain = previous; });
  const dir = mkdtempSync(join(tmpdir(), "x402-domain-quota-stale-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, "catalog.json");
  const catalog = new Catalog(path);
  const client = { request: async () => "0x" } as never;
  const sale = async (target: Catalog, url: string) => {
    const quote = req(listingAccount.address);
    const p = payload(url, bazaar(), quote.payTo) as PaymentPayload;
    return target.recordVerified(await signListing(p, quote), quote, addr(9), client);
  };
  for (const url of ["https://a.example.com/old", "https://b.example.com/one", "https://b.example.com/two"]) {
    assert.equal((await sale(catalog, url)).status, "success");
  }
  catalog.flush();
  type Saved = Record<string, { resource?: string; lastUpdated: string }>;
  const stored = JSON.parse(readFileSync(path, "utf8")) as Saved;
  for (const value of Object.values(stored)) {
    if (value.resource) value.lastUpdated = new Date(Date.now() - CATALOG_LIMITS.staleMs - 60_000).toISOString();
  }
  writeFileSync(path, JSON.stringify(stored));
  CATALOG_LIMITS.maxEntriesPerDomain = 1;
  const migrated = new Catalog(path);
  // The second host cannot be checked, so the domain holds three stale listings for one slot.
  migrated.requireOriginControl(new OriginVerifier(Date.now, async (origin) =>
    origin === "https://b.example.com" ? undefined : new Set([listingAccount.address.toLowerCase()])));
  await migrated.refreshOriginProofs();
  assert.equal((await sale(migrated, "https://a.example.com/new")).status, "success");
  migrated.flush();
  const saved = JSON.parse(readFileSync(path, "utf8")) as Saved;
  assert.deepEqual(Object.values(saved).flatMap((value) => value.resource ? [value.resource] : []), ["https://a.example.com/new"]);
});

test("one party's subdomains and free hosted sites share a domain quota, so they cannot fill the catalog", async (t) => {
  const previous = { ...CATALOG_LIMITS };
  t.after(() => Object.assign(CATALOG_LIMITS, previous));
  CATALOG_LIMITS.maxEntries = 5;
  CATALOG_LIMITS.maxEntriesPerDomain = 2;
  CATALOG_LIMITS.maxEntriesPerPayTo = 2;
  const catalog = new Catalog();
  catalog.requireOriginControl(new OriginVerifier(Date.now, async () =>
    new Set([listingAccount.address.toLowerCase(), merchant.toLowerCase(), addr(70), addr(72), addr(73), addr(74)])));
  const client = contractAccount(() => "0x1626ba7e");
  // Self-payments: the squatter pays only gas.
  const sale = async (url: string, payTo: string, payer = payTo) => {
    const quote = req(payTo as Address);
    const p = payload(url, bazaar(), quote.payTo) as PaymentPayload;
    return catalog.recordVerified(await signListing(p, quote, payTo as Address), quote, payer, client);
  };
  assert.equal((await sale("https://s1.attacker.example/a", listingAccount.address)).status, "success");
  assert.equal((await sale("https://s1.attacker.example/b", listingAccount.address)).status, "success");
  assert.equal((await sale("https://s2.attacker.example/a", merchant)).rejectedReason, "no room for this domain");
  assert.equal((await sale("https://-1.attacker.example/a", merchant)).rejectedReason, "no room for this domain");
  // Free sites of one hosting service count as one domain too.
  assert.equal((await sale("https://site-a.pages.dev/a", addr(72))).status, "success");
  assert.equal((await sale("https://site-b.pages.dev/a", addr(73))).status, "success");
  assert.equal((await sale("https://site-c.pages.dev/a", addr(74))).rejectedReason, "no room for this domain");
  assert.equal((await sale("https://shop.example.org/item", addr(70), addr(71))).status, "success");
  assert.equal(catalog.list({}).pagination.total, 5);
});

test("origin control also requires merchant signatures", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-origin-control-signatures-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, "catalog.json");
  const unsigned = new Catalog(path);
  const url = "https://api.example.com/unsigned";
  assert.equal(unsigned.record(payload(url) as PaymentPayload, req(), new Date(), addr(5)).status, "success");
  unsigned.flush();
  const catalog = new Catalog(path);
  catalog.requireOriginControl(new OriginVerifier(Date.now, async () => new Set([merchant.toLowerCase()])));
  await catalog.refreshOriginProofs();
  catalog.flush();
  // The origin confirms the recipient, but a listing saved without its signature is gone, and the saved catalog
  // requires signatures even where origins are not checked.
  assert.equal(catalog.list({}).pagination.total, 0);
  assert.equal(new Catalog(path).record(payload(url) as PaymentPayload, req(), new Date(), addr(5)).rejectedReason, "merchant authorization is required");
});

test("a merchant-signed catalog over its limit keeps its most recently paid entries on load", async (t) => {
  const previous = CATALOG_LIMITS.maxEntries;
  t.after(() => { CATALOG_LIMITS.maxEntries = previous; });
  const dir = mkdtempSync(join(tmpdir(), "x402-signed-catalog-limit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, "catalog.json");
  const catalog = new Catalog(path);
  const client = { request: async () => "0x" } as never;
  const sale = async (route: string, payer: string) => {
    const quote = req(listingAccount.address);
    const p = payload(`https://api.example.com/${route}`, bazaar(), quote.payTo) as PaymentPayload;
    return catalog.recordVerified(await signListing(p, quote), quote, payer, client);
  };
  // The oldest route has the most payers, so a trim by payer count would keep it.
  for (const payer of [addr(80), addr(81), addr(82)]) assert.equal((await sale("popular", payer)).status, "success");
  assert.equal((await sale("middle", addr(83))).status, "success");
  assert.equal((await sale("newest", addr(84))).status, "success");
  catalog.flush();
  const stored = JSON.parse(readFileSync(path, "utf8")) as Record<string, { resource?: string; lastUpdated: string }>;
  const age = { popular: 120_000, middle: 60_000, newest: 0 };
  for (const value of Object.values(stored)) {
    const route = value.resource && new URL(value.resource).pathname.slice(1);
    if (route && route in age) value.lastUpdated = new Date(Date.now() - age[route as keyof typeof age]).toISOString();
  }
  writeFileSync(path, JSON.stringify(stored));
  CATALOG_LIMITS.maxEntries = 2;
  const reopened = new Catalog(path);
  assert.deepEqual(reopened.list({}).items.map(({ resource }) => new URL(resource).pathname), ["/newest", "/middle"]);
});

/** A valid document for this network but for one byte that is not UTF-8, in a field the check does not read. */
const invalidUtf8Document = (recipient: string) => Buffer.concat([
  Buffer.from(`{"network":"eip155:24101","payTo":["${recipient}"],"note":"`), Buffer.from([0xff]), Buffer.from('"}'),
]);

test("a malformed origin document keeps the last confirmation until it expires", async () => {
  const valid = JSON.stringify({ network: "eip155:24101", payTo: [listingAccount.address] });
  const malformed = JSON.stringify({ network: "eip155:24101", payTo: [listingAccount.address, "0x1234"] });
  const badNetworks = ["eip155:", "eip155:abc"].map((network) => JSON.stringify({ network, payTo: [listingAccount.address] }));
  for (const broken of [malformed, ...badNetworks, invalidUtf8Document(listingAccount.address)]) {
    let now = 0;
    let body: string | Buffer = valid;
    const catalog = new Catalog();
    catalog.requireOriginControl(new OriginVerifier(() => now, async () => parseOriginDocument(body)));
    const quote = req(listingAccount.address);
    const signed = await signListing(payload("https://api.example.com/kept", bazaar(), quote.payTo) as PaymentPayload, quote);
    assert.equal((await catalog.recordVerified(signed, quote, addr(51), { request: async () => "0x" } as never)).status, "success");
    body = broken;
    now += 26 * 60_000;
    await catalog.refreshOriginProofs();
    assert.equal(catalog.list({}).pagination.total, 1, "the proof is kept until its expiry");
    now += 35 * 60_000;
    assert.equal(catalog.list({}).pagination.total, 0, "an expired proof is not served");
    body = valid;
    now += 31_000;
    await catalog.refreshOriginProofs();
    assert.equal(catalog.list({}).pagination.total, 1, "the listing was never removed");
  }
});

test("a listing saved with a URL the origin check cannot use stays hidden and keeps its place", async (t) => {
  const { open } = catalogOnDisk(t, "x402-uncheckable-origin-");
  const client = { request: async () => "0x" } as never;
  const quote = req(listingAccount.address);
  // An earlier release listed these, and the catalog still accepts them, but the origin check reads none: a port, a
  // hostname ending in a dot, and the 6a44 relay address, which the catalog's URL rules allow.
  const resources = ["https://api.example.com:8443/weather", "https://api.example.com./weather", "https://192.88.99.2/weather"];
  const saved = open(Date.now);
  for (const resource of resources) {
    const signed = await signListing(payload(resource, bazaar(), quote.payTo) as PaymentPayload, quote);
    assert.equal((await saved.recordVerified(signed, quote, addr(66), client)).status, "success", resource);
  }
  saved.flush();

  const reads: string[] = [];
  const catalog = open(Date.now);
  catalog.requireOriginControl(new OriginVerifier(undefined, (origin) => {
    reads.push(origin);
    return readOrigin(origin);
  }));
  await catalog.refreshOriginProofs();
  assert.equal(catalog.list({}).pagination.total, 0, "no origin confirms them");
  catalog.flush();
  assert.equal(open(Date.now).list({}).pagination.total, 3, "nothing denied them, so they keep their places");
  // A new listing there is refused before any read.
  const signed = await signListing(payload(resources[0]!, bazaar(), quote.payTo) as PaymentPayload, quote);
  const refused = await catalog.recordVerified(signed, quote, addr(67), client);
  assert.equal(refused.status, "rejected");
  assert.match(refused.detail ?? "", /can never be checked/);
  assert.deepEqual(reads, [], "an origin that can never be checked is not read");
});

test("an empty or non-public DNS answer does not revoke a previously verified origin", async () => {
  for (const answer of [[], [{ address: "8.8.8.8", family: 4 }, { address: "10.1.2.3", family: 4 }]]) {
    let now = Date.now();
    const healthy = "https://api.example.com";
    let badDns = false;
    const recipients = new Set([listingAccount.address.toLowerCase()]);
    const verifier = new OriginVerifier(() => now, async (origin) =>
      badDns ? readOrigin(origin, async () => answer) : recipients,
    );
    assert.deepEqual(await verifier.check(healthy), recipients);
    now += 26 * 60_000;
    badDns = true;
    assert.equal(await verifier.check(healthy, true), undefined);
    assert.equal(verifier.confirms(healthy, listingAccount.address), true);
  }
});

test("an origin check denies only on the origin's own answer, over a pinned TLS request", async () => {
  let answer: (res: ServerResponse) => void = () => {};
  const server = createServer((_req, res) => answer(res));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  const pinned = { address: "8.8.8.8", family: 4 };
  const sent: RequestOptions[] = [];
  // Keeps the options the check gives node:https, then sends the request to the local server over plain HTTP.
  const send = ((url: URL, options: RequestOptions, callback: Parameters<typeof httpRequest>[2]) => {
    // Both documents get the same answer here; which one decides is tested on its own.
    assert.ok(["https://api.example.com/.well-known/x402-incentiv", "https://api.example.com/.well-known/x402"].includes(url.href), url.href);
    sent.push(options);
    return httpRequest({ host: "127.0.0.1", port, path: url.pathname, headers: options.headers, signal: options.signal }, callback);
  }) as unknown as typeof httpsRequest;
  const read = (dns = [pinned]) => readOrigin("https://api.example.com", async () => dns, send);
  const respond = (status: number, body: string | Buffer, type = "application/json") => (res: ServerResponse) =>
    res.writeHead(status, { "content-type": type }).end(body);
  const document = JSON.stringify({ network: "eip155:24101", payTo: [merchant] });
  const cases: [string, (res: ServerResponse) => void, string[] | undefined][] = [
    ["a document that lists the recipient", respond(200, document), [merchant.toLowerCase()]],
    ["a JSON type with parameters", respond(200, document, "application/json; charset=utf-8"), [merchant.toLowerCase()]],
    ["a document with a UTF-8 byte order mark", respond(200, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(document)])), [merchant.toLowerCase()]],
    ["a document for another network", respond(200, JSON.stringify({ network: "eip155:1", payTo: [merchant] })), []],
    ["404", respond(404, ""), []],
    ["410", respond(410, ""), []],
    ["a server error", respond(503, document), undefined],
    ["a redirect", (res) => res.writeHead(301, { location: "https://elsewhere.example/" }).end(), undefined],
    ["the document served as text", respond(200, document, "text/plain"), undefined],
    ["a maintenance page", respond(200, "<html></html>", "text/html"), undefined],
    ["a body that is not JSON", respond(200, "{\"network\":"), undefined],
    ["a body that is not UTF-8", respond(200, invalidUtf8Document(merchant)), undefined],
    ["a document with a malformed recipient", respond(200, JSON.stringify({ network: "eip155:24101", payTo: [merchant, "0x1234"] })), undefined],
    ["a body over 8 KiB", respond(200, JSON.stringify({ network: "eip155:24101", payTo: [merchant], pad: "x".repeat(8_192) })), undefined],
  ];
  try {
    for (const [name, reply, expected] of cases) {
      answer = reply;
      const result = await read();
      assert.deepEqual(result && [...result], expected, name);
    }
    const options = sent[0]!;
    assert.equal(options.rejectUnauthorized, true, "TLS is checked for the hostname");
    assert.equal(options.agent, false);
    assert.ok(options.signal instanceof AbortSignal, "the request has a deadline");
    assert.deepEqual(options.headers, { accept: "application/json", "user-agent": USER_AGENT }, "the request names the facilitator");
    const looked = await new Promise<unknown[]>((ok) => options.lookup!("api.example.com", {}, ((...args: unknown[]) => ok(args)) as never));
    assert.deepEqual(looked, [null, "8.8.8.8", 4], "the connection goes to the validated address");
    const all = await new Promise<unknown[]>((ok) => options.lookup!("api.example.com", { all: true }, ((...args: unknown[]) => ok(args)) as never));
    assert.deepEqual(all, [null, [pinned]], "and to it alone");
    const connect = options as { family?: number; autoSelectFamily?: boolean };
    assert.deepEqual([connect.family, connect.autoSelectFamily], [undefined, false], "the check tries the addresses itself");

    sent.length = 0;
    for (const dns of [[pinned, { address: "10.0.0.5", family: 4 }], []]) assert.equal(await read(dns), undefined);
    assert.equal(sent.length, 0, "nothing is sent for a non-public or empty DNS answer");

    answer = () => {};
    let timer: NodeJS.Timeout | undefined;
    const hung = new Promise((resolve) => { timer = setTimeout(resolve, 3_000, "still waiting after 3 seconds"); });
    assert.equal(await Promise.race([read(), hung]), undefined, "a request that gets no answer gives up at the deadline");
    clearTimeout(timer);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("origin fallback first tries the validated address that answered at the dedicated path", async (t) => {
  // The check tries the addresses itself, whatever Node's family autoselection default.
  const autoSelect = getDefaultAutoSelectFamily();
  setDefaultAutoSelectFamily(false);
  t.after(() => setDefaultAutoSelectFamily(autoSelect));
  const server = createServer((req, res) => {
    if (req.url === "/.well-known/x402-incentiv") return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ network: NETWORK, payTo: [merchant] }));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  // The public addresses stand for loopback ones: nothing listens on the first, the server on the second.
  const local: Record<string, string> = { "8.8.8.8": "127.0.0.2", "8.8.4.4": "127.0.0.1" };
  const attempts: [string, string][] = [];
  // The check's own connection options, over plain HTTP to the local stand-ins.
  const send = ((url: URL, options: RequestOptions, callback: Parameters<typeof httpRequest>[2]) => httpRequest({
    ...options,
    host: url.hostname,
    port,
    path: url.pathname,
    lookup: (host, lookupOptions, done) => options.lookup!(host, lookupOptions, (error, address, family) => {
      const records = typeof address === "string" ? [address] : address.map((entry) => entry.address);
      for (const ip of records) attempts.push([url.pathname, ip]);
      done(
        error,
        typeof address === "string" ? local[address]! : address.map((entry) => ({ ...entry, address: local[entry.address]! })),
        family,
      );
    }),
  }, callback)) as unknown as typeof httpsRequest;
  const dns = async () => [{ address: "8.8.8.8", family: 4 }, { address: "8.8.4.4", family: 4 }];
  const confirmed = await readOrigin("https://api.example.com", dns, send);
  assert.deepEqual(confirmed && [...confirmed], [merchant.toLowerCase()]);
  assert.deepEqual(attempts.slice(0, 3), [
    ["/.well-known/x402-incentiv", "8.8.8.8"],
    ["/.well-known/x402-incentiv", "8.8.4.4"],
    ["/.well-known/x402", "8.8.4.4"],
  ]);
});

test("an origin check keeps an attempt that has not connected while it tries the next address", async (t) => {
  let sockets: Socket[] = [];
  let atAnswer: boolean[] = [];
  const server = createServer((_req, res) => {
    atAnswer = sockets.map((socket) => socket.destroyed);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ network: "eip155:24101", payTo: [merchant] }));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  const dns = async () => [{ address: "8.8.8.8", family: 4 }, { address: "8.8.4.4", family: 4 }];
  // When each address connects, in milliseconds: -1 fails at once, undefined never connects. Then the attempts, each
  // started at once (0) or after the 250-millisecond delay, and which sockets had ended when the answer came.
  const cases: [string, Record<string, number | undefined>, string[], boolean[]][] = [
    ["a slow first address with a failing second", { "8.8.8.8": 600, "8.8.4.4": -1 }, ["8.8.8.8 at 0", "8.8.4.4 at 250"], [false, true]],
    ["a failing first address", { "8.8.8.8": -1, "8.8.4.4": 0 }, ["8.8.8.8 at 0", "8.8.4.4 at 0"], [true, false]],
    ["a first address that never connects", { "8.8.8.8": undefined, "8.8.4.4": 0 }, ["8.8.8.8 at 0", "8.8.4.4 at 250"], [true, false]],
  ];
  for (const [name, connects, expected, ended] of cases) {
    const begin = performance.now();
    const started: string[] = [];
    sockets = [];
    // Each attempt reaches the local server through a stand-in host whose lookup takes the address's connect time.
    const send = ((url: URL, options: RequestOptions, callback: Parameters<typeof httpRequest>[2]) => {
      let address = "";
      options.lookup!(url.hostname, {}, ((_error: unknown, ip: string) => { address = ip; }) as never);
      // A timer can fire a fraction of a millisecond before its delay, so the split is halfway.
      started.push(`${address} at ${performance.now() - begin < 125 ? 0 : 250}`);
      const delay = connects[address];
      const request = httpRequest({
        ...options,
        host: "stand-in.test",
        port,
        path: url.pathname,
        lookup: ((_host: string, _options: unknown, done: (error: Error | null, address?: string, family?: number) => void) => {
          if (delay === -1) process.nextTick(() => done(Object.assign(new Error("connect ENETUNREACH"), { code: "ENETUNREACH" })));
          else if (delay !== undefined) setTimeout(() => done(null, "127.0.0.1", 4), delay);
        }) as never,
      }, callback);
      request.on("socket", (socket) => sockets.push(socket));
      return request;
    }) as unknown as typeof httpsRequest;
    const confirmed = await readOrigin("https://api.example.com", dns, send);
    assert.deepEqual(confirmed && [...confirmed], [merchant.toLowerCase()], name);
    assert.deepEqual(started, expected, name);
    assert.deepEqual(atAnswer, ended, `${name}: the first to connect answers, and the other attempts end`);
  }
});

test("an origin check starts the next attempt 250 milliseconds after the last, or 10 after a failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // Requests that neither connect nor fail until told to.
  const attempts: (EventEmitter & { address: string })[] = [];
  const send = ((_url: URL, options: RequestOptions) => {
    let address = "";
    options.lookup!("api.example.com", {}, ((_error: unknown, ip: string) => { address = ip; }) as never);
    const attempt = Object.assign(new EventEmitter(), { address, end: () => {}, destroy: () => {} });
    attempts.push(attempt);
    return attempt;
  }) as unknown as typeof httpsRequest;
  const dns = async () => ["8.8.8.8", "8.8.4.4", "1.1.1.1", "1.0.0.1"].map((address) => ({ address, family: 4 }));
  const read = readOrigin("https://api.example.com", dns, send);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts.length, 1);
  t.mock.timers.tick(249);
  assert.equal(attempts.length, 1, "an attempt that has not connected has 250 milliseconds");
  t.mock.timers.tick(1);
  assert.equal(attempts.length, 2);
  // RFC 8305 starts no attempt within 10 milliseconds of the one before.
  attempts[1]!.emit("error", new Error("connect ENETUNREACH"));
  t.mock.timers.tick(9);
  assert.equal(attempts.length, 2, "a failure starts the next after 10 milliseconds");
  t.mock.timers.tick(1);
  assert.equal(attempts.length, 3);
  t.mock.timers.tick(249);
  assert.equal(attempts.length, 3, "the next one 250 milliseconds after that, not after the failed one");
  t.mock.timers.tick(1);
  assert.deepEqual(attempts.map(({ address }) => address), ["8.8.8.8", "8.8.4.4", "1.1.1.1", "1.0.0.1"]);
  for (const attempt of [attempts[0]!, attempts[2]!, attempts[3]!]) attempt.emit("error", new Error("connect ETIMEDOUT"));
  assert.equal(await read, undefined, "the check fails once every attempt has");
});

test("an origin that switches protocols fails its check, and the background checks go on", async (t) => {
  // node:http closes the socket of a 101 that switches protocols, with neither a response nor an error.
  const sockets: Socket[] = [];
  const server = createTcpServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
    socket.once("data", () => socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  const send = ((url: URL, options: RequestOptions, callback: Parameters<typeof httpRequest>[2]) =>
    httpRequest({ ...options, host: "127.0.0.1", port, path: url.pathname, lookup: undefined }, callback)) as unknown as typeof httpsRequest;
  let now = Date.now();
  const catalog = new Catalog(undefined, () => now);
  const quote = req(listingAccount.address);
  const origin = "https://api.example.com";
  const p = payload(`${origin}/paid`, bazaar(), quote.payTo) as PaymentPayload;
  assert.equal((await catalog.recordVerified(await signListing(p, quote), quote, addr(46), { request: async () => "0x" } as never)).status, "success");
  let switches = true;
  let reads = 0;
  const verifier = new OriginVerifier(() => now, async (checked) => {
    reads++;
    return switches
      ? readOrigin(checked, async () => [{ address: "8.8.8.8", family: 4 }], send)
      : new Set([listingAccount.address.toLowerCase()]);
  });
  catalog.requireOriginControl(verifier);
  let timer: NodeJS.Timeout | undefined;
  const stalled = new Promise((resolve) => { timer = setTimeout(resolve, 1_500, "still running after 1.5 seconds"); });
  const pass = catalog.refreshOriginProofs().then(() => "ended");
  assert.equal(await Promise.race([pass, stalled]), "ended", "the closed request ends the check before its deadline");
  clearTimeout(timer);
  assert.equal(verifier.refreshSlots, OriginVerifier.backgroundSlots, "the check gave its slot back");
  switches = false;
  now += 31_000;
  await catalog.refreshOriginProofs();
  assert.equal(reads, 2, "the next pass reads the origin again");
  assert.deepEqual(catalog.list({}).items.map(({ resource }) => resource), [`${origin}/paid`]);
});

test("an origin check ends at its deadline whatever its request does", async () => {
  // A request that never answers, fails or closes.
  const silent = (() => Object.assign(new EventEmitter(), { end: () => {}, destroy: () => {} })) as unknown as typeof httpsRequest;
  let timer: NodeJS.Timeout | undefined;
  const stalled = new Promise((resolve) => { timer = setTimeout(resolve, 3_000, "still waiting after 3 seconds"); });
  const read = readOrigin("https://api.example.com", async () => [{ address: "8.8.8.8", family: 4 }], silent);
  assert.equal(await Promise.race([read, stalled]), undefined, "the check gives up at its two-second deadline");
  clearTimeout(timer);
});

test("origin refresh prioritizes expiring positive proofs while continuing failure retries", async () => {
  let now = Date.now();
  const clock = () => now;
  const catalog = new Catalog(undefined, clock);
  const quote = req(listingAccount.address);
  const client = { request: async () => "0x" } as never;
  const healthy = "https://z.example.com";
  const failing = Array.from({ length: 9 }, (_, i) => `https://a${i}.example.com`);
  for (const origin of [...failing, healthy]) {
    const p = payload(`${origin}/paid`, bazaar(), quote.payTo) as PaymentPayload;
    assert.equal((await catalog.recordVerified(await signListing(p, quote), quote, addr(44), client)).status, "success");
  }
  const checked: string[] = [];
  const verifier = new OriginVerifier(clock, async (origin) => {
    checked.push(origin);
    if (origin !== healthy) throw new Error("temporary outage");
    return new Set([listingAccount.address.toLowerCase()]);
  });
  await verifier.check(healthy);
  checked.length = 0;
  catalog.requireOriginControl(verifier);
  now += 26 * 60_000;
  await catalog.refreshOriginProofs();
  assert.equal(checked[0], healthy);
  assert.ok(checked.some((origin) => failing.includes(origin)));
  now += 34 * 60_000;
  assert.equal(catalog.list({}).items[0]?.resource, `${healthy}/paid`);
});

test("origin proofs expire and refresh after a backward wall clock correction", async (t) => {
  const start = Date.now();
  let elapsed = 0;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  t.mock.method(performance, "now", () => elapsed);
  const origin = "https://api.example.com";
  let checks = 0;
  let authorized = true;
  const verifier = new OriginVerifier(undefined, async () => {
    checks++;
    return new Set(authorized ? [listingAccount.address.toLowerCase()] : []);
  });
  const catalog = new Catalog();
  catalog.requireOriginControl(verifier);
  const quote = req(listingAccount.address);
  const payment = payload(`${origin}/paid`, bazaar(), quote.payTo) as PaymentPayload;
  const signed = await signListing(payment, quote);
  const client = { request: async () => "0x" } as never;
  assert.equal((await catalog.recordVerified(signed, quote, addr(45), client)).status, "success");
  await catalog.refreshOriginProofs();
  assert.equal(checks, 1);

  t.mock.timers.setTime(start - 60 * 60_000);
  elapsed += 61 * 60_000;
  authorized = false;
  assert.equal(catalog.list({}).pagination.total, 0, "an expired proof is hidden despite the clock rollback");
  await catalog.refreshOriginProofs();
  assert.equal(checks, 2, "the clock rollback cannot postpone the refresh");
  assert.equal(catalog.list({}).pagination.total, 0);
});

test("origin refresh checks the soonest-expiring proofs first and keeps a slot for retries", async () => {
  let now = Date.now();
  const clock = () => now;
  const catalog = new Catalog(undefined, clock);
  const quote = req(listingAccount.address);
  const client = { request: async () => "0x" } as never;
  // One more confirmed origin than there are slots, listed latest-expiring first, and one origin that keeps failing.
  const confirmed = Array.from({ length: OriginVerifier.backgroundSlots + 1 }, (_, i) => `https://p${i}.example.com`);
  const failing = "https://failing.example.com";
  for (const origin of [...confirmed].reverse().concat(failing)) {
    const p = payload(`${origin}/paid`, bazaar(), quote.payTo) as PaymentPayload;
    assert.equal((await catalog.recordVerified(await signListing(p, quote), quote, addr(46), client)).status, "success");
  }
  const checked: string[] = [];
  const verifier = new OriginVerifier(clock, async (origin) => {
    checked.push(origin);
    if (origin === failing) throw new Error("temporary outage");
    return new Set([listingAccount.address.toLowerCase()]);
  });
  // p0 is confirmed first, so its proof expires first.
  for (const origin of confirmed) {
    await verifier.check(origin);
    now += 1_000;
  }
  checked.length = 0;
  catalog.requireOriginControl(verifier);
  now += 25 * 60_000;
  await catalog.refreshOriginProofs();
  const urgent = OriginVerifier.backgroundSlots - 1;
  assert.deepEqual(checked.slice(0, urgent), confirmed.slice(0, urgent), "the soonest-expiring proofs go first");
  assert.deepEqual(checked.slice(urgent), [failing], "one slot is kept for a retry");
});

test("new listings that take every slot they may leave the background checks theirs, a retry included", async () => {
  let now = Date.now();
  const clock = () => now;
  const catalog = new Catalog(undefined, clock);
  const quote = req(listingAccount.address);
  const client = { request: async () => "0x" } as never;
  const kept = OriginVerifier.concurrency - OriginVerifier.admissionSlots;
  // A pass every three seconds at worst, each check taking its full two, in the 35 minutes before a proof expires.
  const refreshable = (kept - 1) * (35 * 60 / 3);
  assert.ok(refreshable >= CATALOG_LIMITS.maxEntries + CATALOG_LIMITS.maxPendingKeys, "a full catalog is refreshed in time");
  const confirmed = Array.from({ length: kept }, (_, i) => `https://q${i}.example.com`);
  const failing = "https://failing.example.com";
  for (const origin of [...confirmed, failing]) {
    const p = payload(`${origin}/paid`, bazaar(), quote.payTo) as PaymentPayload;
    assert.equal((await catalog.recordVerified(await signListing(p, quote), quote, addr(47), client)).status, "success");
  }
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const checked: string[] = [];
  const verifier = new OriginVerifier(clock, async (origin) => {
    checked.push(origin);
    if (origin.startsWith("https://new")) await gate;
    if (origin === failing) throw new Error("temporary outage");
    return new Set([listingAccount.address.toLowerCase()]);
  });
  for (const origin of confirmed) await verifier.check(origin);
  catalog.requireOriginControl(verifier);
  const listings = Array.from({ length: OriginVerifier.admissionSlots + 2 }, (_, i) => verifier.check(`https://new${i}.example.com`));
  await new Promise((resolve) => setImmediate(resolve));
  checked.length = 0;
  now += 25 * 60_000;
  await catalog.refreshOriginProofs();
  assert.deepEqual(checked.sort(), [...confirmed.slice(0, kept - 1), failing].sort(), "the proofs due and a retry are read");
  release();
  await Promise.all(listings);
});

test("a confirmed origin whose refresh failed is retried in turn, not ahead of proofs due for refresh", async () => {
  let now = Date.now();
  const clock = () => now;
  const catalog = new Catalog(undefined, clock);
  const quote = req(listingAccount.address);
  const client = { request: async () => "0x" } as never;
  // As many failing origins as the background checks have slots while new listings take theirs.
  const failing = Array.from({ length: OriginVerifier.concurrency - OriginVerifier.admissionSlots }, (_, i) => `https://down${i}.example.com`);
  const healthy = "https://healthy.example.com";
  for (const origin of [...failing, healthy]) {
    const p = payload(`${origin}/paid`, bazaar(), quote.payTo) as PaymentPayload;
    assert.equal((await catalog.recordVerified(await signListing(p, quote), quote, addr(49), client)).status, "success");
  }
  let down = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const checked: string[] = [];
  const verifier = new OriginVerifier(clock, async (origin) => {
    checked.push(origin);
    if (origin.startsWith("https://new")) await gate;
    if (down && failing.includes(origin)) throw new Error("temporary outage");
    return new Set([listingAccount.address.toLowerCase()]);
  });
  for (const origin of failing) await verifier.check(origin);
  now += 30_000;
  await verifier.check(healthy);
  catalog.requireOriginControl(verifier);
  const listings = Array.from({ length: OriginVerifier.admissionSlots }, (_, i) => verifier.check(`https://new${i}.example.com`));
  await new Promise((resolve) => setImmediate(resolve));
  down = true;
  now += 25 * 60_000 - 30_000;
  checked.length = 0;
  await catalog.refreshOriginProofs();
  assert.deepEqual(checked.sort(), [...failing].sort(), "the failing origins are due first");
  assert.equal(verifier.confirms(failing[0]!, listingAccount.address), true, "a failed refresh keeps the proof until it expires");
  checked.length = 0;
  now += 30_000;
  await catalog.refreshOriginProofs();
  assert.ok(checked.includes(healthy), "a proof due for its refresh goes ahead of the failed ones");
  down = false;
  now += 30_000;
  await verifier.check(failing[0]!, true);
  assert.notEqual(verifier.refreshExpiry(failing[0]!), undefined, "a refresh that succeeds puts the origin back on schedule");
  release();
  await Promise.all(listings);
});

test("an origin check that cannot complete keeps a new listing out", async () => {
  const quote = req(listingAccount.address);
  const p = payload("https://api.example.com/outage", bazaar(), quote.payTo) as PaymentPayload;
  const signed = await signListing(p, quote);
  const client = { request: async () => "0x" } as never;
  const reads = [async () => undefined, async () => { throw new Error("timeout"); }];
  for (const read of reads) {
    const catalog = new Catalog();
    catalog.requireOriginControl(new OriginVerifier(Date.now, read));
    assert.equal((await catalog.recordVerified(signed, quote, addr(47), client)).rejectedReason, "the resource origin must confirm the payment recipient");
    assert.equal(catalog.list({}).pagination.total, 0);
  }
});

test("an origin check gets only what is left of the listing check budget", async () => {
  const quote = req(listingAccount.address);
  const signed = await signListing(payload("https://api.example.com/slow-origin", bazaar(), quote.payTo) as PaymentPayload, quote);
  const client = { request: async () => "0x" } as never;
  let answer!: (recipients: ReadonlySet<string>) => void;
  const late = new Promise<ReadonlySet<string>>((resolve) => { answer = resolve; });
  const catalog = new Catalog();
  catalog.requireOriginControl(new OriginVerifier(Date.now, () => late));
  const started = Date.now();
  // Enough for the signature check on a loaded machine, so the origin check gets what is left of it.
  const refused = await catalog.recordVerified(signed, quote, addr(48), client, 500);
  assert.ok(Date.now() - started < 2_000, "the origin check gave up at the deadline");
  assert.equal(refused.rejectedReason, "the resource origin must confirm the payment recipient");
  assert.equal(refused.detail, "the origin check did not finish in time");
  answer(new Set([listingAccount.address.toLowerCase()]));
  assert.equal((await catalog.recordVerified(signed, quote, addr(48), client, 500)).status, "success", "the late answer still counts");
});

/**
 * A listing budget that leaves the signature check its usual time and gives the origin check `ms` from when it
 * starts, so a loaded machine cannot spend the origin's time on the signature.
 */
function originBudget(verifier: OriginVerifier, ms: number) {
  let started: number | undefined;
  const check = verifier.check.bind(verifier);
  verifier.check = (...args: Parameters<OriginVerifier["check"]>) => {
    started ??= performance.now();
    return check(...args);
  };
  return () => (started === undefined ? LISTING_CHECK_MS : started + ms - performance.now());
}

test("an origin confirmation that comes with no listing budget left is too late", async () => {
  const verifier = new OriginVerifier(() => 0, async () => new Set([listingAccount.address.toLowerCase()]));
  const origin = "https://api.example.com";
  await verifier.check(origin);
  const catalog = new Catalog();
  catalog.requireOriginControl(verifier);
  const quote = req(listingAccount.address);
  const signed = await signListing(payload(`${origin}/spent`, bazaar(), quote.payTo) as PaymentPayload, quote);
  const client = { request: async () => "0x" } as never;
  // The budget runs out as the origin check starts, while its cached answer is ready at once.
  const late = await catalog.recordVerified(signed, quote, addr(70), client, originBudget(verifier, 0));
  assert.equal(late.detail, "the origin check did not finish in time");
  assert.equal(catalog.list({}).pagination.total, 0);
  assert.equal((await catalog.recordVerified(signed, quote, addr(70), client)).status, "success", "with time left it counts");
});

test("a catalog under origin control records a sale only through the origin check", () => {
  const catalog = new Catalog();
  catalog.requireOriginControl(new OriginVerifier(undefined, async () => new Set([merchant.toLowerCase()])));
  const result = catalog.record(payload("https://api.example.com/paid") as never, req());
  assert.deepEqual([result.status, result.rejectedReason], ["rejected", "the resource origin must confirm the payment recipient"]);
  assert.equal((catalog as unknown as { entries: Map<string, unknown> }).entries.size, 0, "the sale takes no place");
});

test("each origin answer is applied to the catalog once, not on every payment a cached answer confirms", async () => {
  let now = 0;
  let reads = 0;
  const catalog = new Catalog();
  catalog.requireOriginControl(new OriginVerifier(() => now, async () => {
    reads++;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return new Set([listingAccount.address.toLowerCase()]);
  }));
  let scans = 0;
  const spied = catalog as unknown as { removeUnconfirmed(origin: string, confirmed: ReadonlySet<string>): void };
  const scan = spied.removeUnconfirmed.bind(catalog);
  spied.removeUnconfirmed = (origin, confirmed) => {
    scans++;
    scan(origin, confirmed);
  };
  const quote = req(listingAccount.address);
  const client = { request: async () => "0x" } as never;
  const record = async (resource: string) => (await catalog.recordVerified(
    await signListing(payload(resource, bazaar(), quote.payTo) as PaymentPayload, quote), quote, addr(52), client,
  )).status;
  const routes = ["https://api.example.com/a", "https://api.example.com/b"];
  assert.deepEqual(await Promise.all(routes.map(record)), ["success", "success"]);
  assert.deepEqual([reads, scans], [1, 1], "payments that wait on one read apply its answer once");
  assert.equal(await record("https://api.example.com/c"), "success");
  assert.deepEqual([reads, scans], [1, 1], "a payment that a cached answer confirms scans nothing");
  now += 26 * 60_000;
  await catalog.refreshOriginProofs();
  assert.deepEqual([reads, scans], [2, 2], "a refresh applies its answer once");
});

test("an origin denial that comes after the listing deadline still removes the origin's listings", async () => {
  let now = 0;
  const quote = req(listingAccount.address);
  const client = { request: async () => "0x" } as never;
  const confirm = async (): Promise<ReadonlySet<string>> => new Set([listingAccount.address.toLowerCase()]);
  let reply = confirm;
  const catalog = new Catalog();
  const verifier = new OriginVerifier(() => now, () => reply());
  catalog.requireOriginControl(verifier);
  const listed = await signListing(payload("https://api.example.com/listed", bazaar(), quote.payTo) as PaymentPayload, quote);
  assert.equal((await catalog.recordVerified(listed, quote, addr(50), client)).status, "success");

  // The proof has expired, and the next check answers with a denial only after the settle stopped waiting for it.
  now += 61 * 60_000;
  let deny!: () => void;
  reply = () => new Promise((resolve) => { deny = () => resolve(new Set()); });
  const another = await signListing(payload("https://api.example.com/another", bazaar(), quote.payTo) as PaymentPayload, quote);
  assert.equal((await catalog.recordVerified(another, quote, addr(50), client, originBudget(verifier, 50))).detail, "the origin check did not finish in time");
  deny();
  await new Promise((resolve) => setImmediate(resolve));

  reply = confirm;
  now += 31_000;
  await catalog.refreshOriginProofs();
  assert.equal(catalog.list({}).pagination.total, 0, "a later confirmation does not bring back what the origin denied");
});

for (const details of ["saved", "left out"] as const) test(`an origin denial removes its waiting routes with details ${details}`, async (t) => {
  const { path, open } = catalogOnDisk(t, "x402-origin-waiting-", { maxEntriesPerPayTo: 1 });
  let now = 0;
  const denied = new Set<string>();
  const checked: string[] = [];
  let catalog = open(Date.now);
  const verifier = () => new OriginVerifier(() => now, async (origin) => {
    checked.push(origin);
    return new Set(denied.has(origin) ? [] : [listingAccount.address.toLowerCase()]);
  });
  catalog.requireOriginControl(verifier());
  const quote = req(listingAccount.address);
  const client = { request: async () => "0x" } as never;
  const listed = await signListing(payload("https://listed.example.com/a", bazaar(), quote.payTo) as PaymentPayload, quote);
  const waiting = await signListing(payload("https://waiting.example.com/b", bazaar(), quote.payTo) as PaymentPayload, quote);
  assert.equal((await catalog.recordVerified(listed, quote, addr(61), client)).status, "success");
  assert.equal((await catalog.recordVerified(waiting, quote, addr(62), client)).status, "rejected", "the payTo is full");
  const waitingRoutes = () => {
    catalog.flush();
    return Object.keys(JSON.parse(readFileSync(path, "utf8")).pending ?? {}).length;
  };
  assert.equal(waitingRoutes(), 1);
  if (details === "left out") {
    withoutSavedDetails(path);
    catalog = open(Date.now);
    catalog.requireOriginControl(verifier());
    assert.equal(waitingRoutes(), 1);
  }
  checked.length = 0;
  denied.add("https://waiting.example.com");
  now += 26 * 60_000;
  await catalog.refreshOriginProofs();
  assert.deepEqual(checked.sort(), ["https://listed.example.com", "https://waiting.example.com"]);
  assert.equal(waitingRoutes(), 0, "the origin's denial removes its waiting route");
  assert.equal(catalog.list({}).pagination.total, 1);
});

test("the background checks skip listings dropped for age", async () => {
  let wall = Date.now();
  let now = 0;
  const checked: string[] = [];
  const catalog = new Catalog(undefined, () => wall);
  catalog.requireOriginControl(new OriginVerifier(() => now, async (origin) => {
    checked.push(origin);
    return new Set([listingAccount.address.toLowerCase()]);
  }));
  const quote = req(listingAccount.address);
  const signed = await signListing(payload("https://old.example.com/a", bazaar(), quote.payTo) as PaymentPayload, quote);
  assert.equal((await catalog.recordVerified(signed, quote, addr(64), { request: async () => "0x" } as never)).status, "success");
  wall += CATALOG_LIMITS.maxAgeMs + 1;
  now += 26 * 60_000;
  await catalog.refreshOriginProofs();
  assert.deepEqual(checked, ["https://old.example.com"], "only the admission check");
});

test("a failing origin is read again every 30 seconds, not at every background check", async () => {
  let now = 0;
  let failing = false;
  const reads: number[] = [];
  const catalog = new Catalog();
  catalog.requireOriginControl(new OriginVerifier(() => now, async () => {
    reads.push(now);
    if (failing) throw new Error("timeout");
    return new Set([listingAccount.address.toLowerCase()]);
  }));
  const quote = req(listingAccount.address);
  const signed = await signListing(payload("https://api.example.com/flaky", bazaar(), quote.payTo) as PaymentPayload, quote);
  assert.equal((await catalog.recordVerified(signed, quote, addr(63), { request: async () => "0x" } as never)).status, "success");
  failing = true;
  const refresh = 25 * 60_000;
  for (now = refresh; now <= refresh + 70_000; now += 1_000) await catalog.refreshOriginProofs();
  assert.deepEqual(reads, [0, refresh, refresh + 30_000, refresh + 60_000]);
  assert.equal(catalog.list({}).pagination.total, 1, "the proof has not expired");
});

test("a failed read for another recipient holds off the next read as a failed refresh does", async () => {
  const origin = "https://api.example.com";
  const refresh = 25 * 60_000;
  // The read for another recipient fails after a failed refresh, just before the refresh, or long before it.
  const cases: [number, number[]][] = [
    [refresh + 30_000, [refresh, refresh + 30_000, refresh + 60_000]],
    [refresh - 10_000, [refresh - 10_000, refresh + 20_000, refresh + 50_000]],
    [10 * 60_000, [10 * 60_000, refresh, refresh + 30_000, refresh + 60_000]],
  ];
  for (const [failedAt, expected] of cases) {
    let now = 0;
    let failing = false;
    const reads: number[] = [];
    const verifier = new OriginVerifier(() => now, async () => {
      reads.push(now);
      if (failing) throw new Error("timeout");
      return new Set([listingAccount.address.toLowerCase()]);
    });
    const catalog = new Catalog();
    catalog.requireOriginControl(verifier);
    const quote = req(listingAccount.address);
    const signed = await signListing(payload(`${origin}/flaky`, bazaar(), quote.payTo) as PaymentPayload, quote);
    assert.equal((await catalog.recordVerified(signed, quote, addr(64), { request: async () => "0x" } as never)).status, "success");
    reads.length = 0;
    failing = true;
    for (now = 9 * 60_000; now <= refresh + 61_000; now += 1_000) {
      if (now === failedAt) assert.equal(await verifier.check(origin, false, addr(65)), undefined);
      await catalog.refreshOriginProofs();
    }
    assert.deepEqual(reads, expected, `failed at ${failedAt}`);
    assert.equal(catalog.list({}).pagination.total, 1, "the proof has not expired");
  }
});

test("a confirmation that expires while its host waits out a failure is not read before the retry", async () => {
  const origin = "https://api.example.com";
  const expiry = 60 * 60_000;
  // The failure a second before expiry: a background refresh, or a read for another recipient.
  for (const refresh of [true, false]) {
    let now = 0;
    let failing = false;
    const reads: number[] = [];
    const verifier = new OriginVerifier(() => now, async () => {
      reads.push(now);
      if (failing) throw new Error("timeout");
      return new Set([listingAccount.address.toLowerCase()]);
    });
    const catalog = new Catalog();
    catalog.requireOriginControl(verifier);
    const quote = req(listingAccount.address);
    const signed = await signListing(payload(`${origin}/expiring`, bazaar(), quote.payTo) as PaymentPayload, quote);
    const client = { request: async () => "0x" } as never;
    assert.equal((await catalog.recordVerified(signed, quote, addr(68), client)).status, "success");
    failing = true;
    now = expiry - 1_000;
    assert.equal(await verifier.check(origin, refresh, refresh ? undefined : addr(69)), undefined);
    now = expiry;
    const refused = await catalog.recordVerified(signed, quote, addr(70), client);
    assert.match(refused.detail ?? "", /could not be checked/, "the expired answer is not used");
    for (; now < expiry + 29_000; now += 1_000) assert.equal(await verifier.check(origin, false, quote.payTo), undefined);
    assert.deepEqual(reads, [0, expiry - 1_000], `no read before the retry (refresh: ${refresh})`);
    await verifier.check(origin, false, quote.payTo);
    assert.deepEqual(reads, [0, expiry - 1_000, expiry + 29_000], "the retry is due");
  }
});

test("a new listing waits up to three seconds behind at most eight others, and a refresh never waits", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const reads: string[] = [];
  const verifier = new OriginVerifier(() => 0, async (origin) => {
    reads.push(origin);
    await gate;
    return new Set([merchant.toLowerCase()]);
  });
  const origin = (i: number) => `https://o${i}.example.com`;
  // A check's answer so far: the timers below are mocked, so a promise still waiting is reported, not awaited.
  const answered = (check: Promise<unknown>) => Promise.race([check, new Promise((resolve) => setImmediate(resolve, "waiting"))]);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const busy = Array.from({ length: OriginVerifier.concurrency }, (_, i) => verifier.check(origin(i), i >= OriginVerifier.admissionSlots));
  assert.equal(await answered(verifier.check(origin(300), true)), undefined, "a refresh does not queue");
  const queued = Array.from({ length: OriginVerifier.admissionSlots }, (_, i) => verifier.check(origin(100 + i)));
  assert.equal(await answered(verifier.check(origin(200))), undefined, "the queue holds eight");
  t.mock.timers.tick(2_999);
  assert.equal(await answered(queued[0]!), "waiting");
  t.mock.timers.tick(1);
  assert.deepEqual(await Promise.all(queued.map(answered)), queued.map(() => undefined), "a queued check gives up after three seconds");
  release();
  await Promise.all(busy);
  assert.equal(reads.length, OriginVerifier.concurrency, "nothing that waited was read");
});

test("new listings leave the background checks their slots however many wait", async () => {
  let open = false;
  const started: string[] = [];
  const gates: (() => void)[] = [];
  const verifier = new OriginVerifier(() => 0, (origin) => {
    started.push(origin);
    const answer = new Set([merchant.toLowerCase()]);
    return open ? Promise.resolve(answer) : new Promise((resolve) => gates.push(() => resolve(answer)));
  });
  const origin = (i: number) => `https://n${i}.example.com`;
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  const admissions = Array.from({ length: OriginVerifier.concurrency + 2 }, (_, i) => verifier.check(origin(i)));
  await settled();
  const kept = OriginVerifier.concurrency - OriginVerifier.admissionSlots;
  assert.deepEqual(started, Array.from({ length: OriginVerifier.admissionSlots }, (_, i) => origin(i)));
  assert.equal(verifier.refreshSlots, kept);
  gates[0]!();
  await admissions[0];
  await settled();
  assert.equal(started.at(-1), origin(OriginVerifier.admissionSlots), "a waiting listing takes the slot that freed");
  assert.equal(verifier.refreshSlots, kept, "but not one kept for background checks");
  const refresh = verifier.check("https://kept.example.com", true);
  await settled();
  assert.equal(started.at(-1), "https://kept.example.com");
  open = true;
  for (const answer of gates) answer();
  await Promise.all([...admissions, refresh]);
});

test("the origin cache keeps the newest 8,192 confirmations and 128 failures", async () => {
  let confirm = true;
  let reads = 0;
  const verifier = new OriginVerifier(() => 0, async () => {
    reads++;
    return confirm ? new Set([merchant.toLowerCase()]) : undefined;
  });
  for (let i = 0; i <= 8_192; i++) await verifier.check(`https://o${i}.example.com`);
  assert.equal(verifier.confirms("https://o0.example.com", merchant), false, "the oldest confirmation went");
  assert.equal(verifier.confirms("https://o1.example.com", merchant), true);
  confirm = false;
  for (let i = 0; i <= 128; i++) await verifier.check(`https://f${i}.example.com`);
  reads = 0;
  await verifier.check("https://f1.example.com");
  assert.equal(reads, 0, "a recent failure is answered from the cache");
  await verifier.check("https://f0.example.com");
  assert.equal(reads, 1, "the oldest failure went");
});

test("a confirmed origin is read again for a recipient its cached answer does not list", async () => {
  let now = 0;
  let listed = [merchant];
  let failing = false;
  const reads: number[] = [];
  const verifier = new OriginVerifier(() => now, async () => {
    reads.push(now);
    if (failing) throw new Error("timeout");
    return new Set(listed.map((address) => address.toLowerCase()));
  });
  const origin = "https://shared.example.com";
  assert.deepEqual([...(await verifier.check(origin))!], [merchant.toLowerCase()]);
  const catalog = new Catalog();
  catalog.requireOriginControl(verifier);
  const quote = req(listingAccount.address);
  const signed = await signListing(payload(`${origin}/second`, bazaar(), quote.payTo) as PaymentPayload, quote);
  const client = { request: async () => "0x" } as never;
  listed = [merchant, listingAccount.address];
  now += 10_000;
  assert.equal((await catalog.recordVerified(signed, quote, addr(52), client)).status, "rejected", "an answer under 30 seconds old stands");
  now += 20_000;
  assert.equal((await catalog.recordVerified(signed, quote, addr(52), client)).status, "success", "the origin has added the recipient");
  now += 1_000;
  assert.equal((await catalog.recordVerified(signed, quote, addr(53), client)).status, "success");
  assert.deepEqual(reads, [0, 30_000], "a listed recipient is confirmed from the cache");
  assert.equal(catalog.list({}).pagination.total, 1);
  failing = true;
  now += 30_000;
  assert.equal(await verifier.check(origin, false, addr(54)), undefined);
  assert.equal(catalog.list({}).pagination.total, 1, "a failed read keeps the cached answer");
  now += 1_000;
  await verifier.check(origin, false, addr(54));
  assert.equal(reads.length, 3, "and counts as a read");
});

test("a read for another recipient cannot revoke what the origin confirmed", async () => {
  let now = 0;
  let document: ReadonlySet<string> = new Set([listingAccount.address.toLowerCase()]);
  const reads: number[] = [];
  const catalog = new Catalog();
  catalog.requireOriginControl(new OriginVerifier(() => now, async () => {
    reads.push(now);
    return document;
  }));
  const origin = "https://shared.example.com";
  const quote = req(listingAccount.address);
  const listed = await signListing(payload(`${origin}/merchant`, bazaar(), quote.payTo) as PaymentPayload, quote);
  assert.equal((await catalog.recordVerified(listed, quote, addr(65), { request: async () => "0x" } as never)).status, "success");
  // The host answers 404 during a deploy, and someone pays for a listing on it with another recipient.
  document = new Set();
  now += 31_000;
  const strangerQuote = req(merchant);
  const stranger = await signListing(payload(`${origin}/stranger`, bazaar(), merchant) as PaymentPayload, strangerQuote, merchant);
  const refused = await catalog.recordVerified(stranger, strangerQuote, addr(66), contractAccount(() => "0x1626ba7e"));
  assert.equal(refused.rejectedReason, "the resource origin must confirm the payment recipient");
  assert.deepEqual(reads, [0, 31_000], "the host was read again");
  assert.equal(catalog.list({}).pagination.total, 1, "the merchant's listing waits for the scheduled refresh");
  now = 62_000;
  await catalog.refreshOriginProofs();
  now = 25 * 60_000;
  await catalog.refreshOriginProofs();
  assert.deepEqual(reads, [0, 31_000, 25 * 60_000], "which comes when it was due");
  assert.equal(catalog.list({}).pagination.total, 0, "and applies a denial that lasts");
});

test("a read for one more recipient adds what the origin lists and removes nothing", async () => {
  let now = 0;
  let document: ReadonlySet<string> = new Set([listingAccount.address.toLowerCase()]);
  const reads: number[] = [];
  const catalog = new Catalog();
  catalog.requireOriginControl(new OriginVerifier(() => now, async () => {
    reads.push(now);
    return document;
  }));
  const origin = "https://shared.example.com";
  const quote = req(listingAccount.address);
  const listed = await signListing(payload(`${origin}/merchant`, bazaar(), quote.payTo) as PaymentPayload, quote);
  assert.equal((await catalog.recordVerified(listed, quote, addr(67), { request: async () => "0x" } as never)).status, "success");
  // The host lists a second merchant and, for now, not the first one.
  document = new Set([merchant.toLowerCase()]);
  now += 31_000;
  const secondQuote = req(merchant);
  const second = await signListing(payload(`${origin}/second`, bazaar(), merchant) as PaymentPayload, secondQuote, merchant);
  assert.equal((await catalog.recordVerified(second, secondQuote, addr(68), contractAccount(() => "0x1626ba7e"))).status, "success");
  assert.equal(catalog.list({}).pagination.total, 2, "the first merchant's listing waits for the scheduled refresh");
  now = 25 * 60_000;
  await catalog.refreshOriginProofs();
  assert.deepEqual(reads, [0, 31_000, 25 * 60_000], "which comes when it was due");
  assert.deepEqual(catalog.list({}).items.map((item) => item.accepts[0]!.payTo), [merchant], "and applies the denial");
});

test("checks that wait on one read for a new recipient get every recipient it adds", async () => {
  let now = 0;
  let listed = [merchant];
  let gate: Promise<void> = Promise.resolve();
  let reads = 0;
  const verifier = new OriginVerifier(() => now, async () => {
    reads += 1;
    await gate;
    return new Set(listed.map((address) => address.toLowerCase()));
  });
  const origin = "https://shared.example.com";
  await verifier.check(origin);
  listed = [merchant, listingAccount.address];
  now += 31_000;
  let release!: () => void;
  gate = new Promise((resolve) => { release = resolve; });
  const first = verifier.check(origin, false, addr(69));
  const second = verifier.check(origin, false, listingAccount.address);
  release();
  assert.equal((await first)?.has(addr(69).toLowerCase()), false);
  assert.equal((await second)?.has(listingAccount.address.toLowerCase()), true, "the origin lists the second recipient");
  assert.equal(reads, 2, "both checks waited on one read");
  assert.equal(verifier.confirms(origin, listingAccount.address), true);
  assert.equal(verifier.confirms(origin, merchant), true);
});

test("the last free places go to the recipients checks wait for, whether they joined a read or a queued check", async () => {
  let now = 0;
  const documents = new Map<string, string[]>();
  let gate: Promise<void> = Promise.resolve();
  const verifier = new OriginVerifier(() => now, async (origin) => {
    await gate;
    return new Set(documents.get(origin) ?? []);
  });
  // Each origin's cached answer gets to 255 recipients, one place short of full.
  const nearlyFull = async (origin: string, base: number) => {
    documents.set(origin, Array.from({ length: 128 }, (_, i) => addr(base + i)));
    await verifier.check(origin);
    documents.set(origin, Array.from({ length: 127 }, (_, i) => addr(base + 500 + i)));
    now += 31_000;
    assert.equal((await verifier.check(origin, false, addr(base + 500)))?.size, 255);
  };
  const joined = "https://joined.example.com";
  const queued = "https://queued.example.com";
  await nearlyFull(joined, 10_000);
  await nearlyFull(queued, 20_000);
  let release!: () => void;
  // The host lists, first, a recipient no check waits for.
  documents.set(joined, [addr(11_002), addr(11_001)]);
  now += 31_000;
  gate = new Promise((resolve) => { release = resolve; });
  const first = verifier.check(joined, false, addr(11_000));
  const second = verifier.check(joined, false, addr(11_001));
  release();
  assert.equal((await first)?.has(addr(11_000)), false);
  assert.equal((await second)?.has(addr(11_001)), true, "a check that joined the read gets the last place");
  assert.equal(verifier.confirms(joined, addr(11_002)), false);
  documents.set(queued, [addr(21_002), addr(21_001)]);
  now += 31_000;
  gate = new Promise((resolve) => { release = resolve; });
  const busy = Array.from({ length: OriginVerifier.admissionSlots }, (_, i) => verifier.check(`https://busy${i}.example.com`));
  const waited = verifier.check(queued, false, addr(21_000));
  const alsoWaited = verifier.check(queued, false, addr(21_001));
  release();
  await Promise.all(busy);
  assert.equal((await waited)?.has(addr(21_000)), false);
  assert.equal((await alsoWaited)?.has(addr(21_001)), true, "so does a check that joined one waiting for a slot");
  assert.equal(verifier.confirms(queued, addr(21_002)), false);
});

test("a read for one more recipient whose confirmation left the cache meanwhile is applied as a first read", async () => {
  let now = 0;
  let listed = [merchant];
  let gate: Promise<void> = Promise.resolve();
  const origin = "https://shared.example.com";
  const verifier = new OriginVerifier(() => now, async (read) => {
    if (read === origin) await gate;
    return new Set(listed.map((address) => address.toLowerCase()));
  });
  await verifier.check(origin);
  listed = [merchant, listingAccount.address];
  now += 31_000;
  let release!: () => void;
  gate = new Promise((resolve) => { release = resolve; });
  const reread = verifier.check(origin, false, listingAccount.address);
  for (let i = 0; i < 8_192; i++) await verifier.check(`https://other${i}.example.com`);
  assert.equal(verifier.confirms(origin, merchant), false, "newer confirmations pushed the origin out of the cache");
  release();
  assert.equal((await reread)?.has(listingAccount.address.toLowerCase()), true);
  assert.equal(verifier.confirms(origin, listingAccount.address), true, "what the check confirmed is cached");
  assert.equal(verifier.confirms(origin, merchant), true);
});

test("rereads add up to 128 recipients to a full cached answer before the refresh, each read's own first", async () => {
  let now = 0;
  let listed = Array.from({ length: 128 }, (_, i) => addr(1_000 + i));
  const verifier = new OriginVerifier(() => now, async () => new Set(listed));
  const origin = "https://shared.example.com";
  const reread = async (payTo: string, recipients: string[]) => {
    listed = recipients;
    now += 31_000;
    return (await verifier.check(origin, false, payTo))!;
  };
  await verifier.check(origin);
  // The host replaces one of its 128 recipients.
  assert.equal((await reread(addr(2_000), [...listed.slice(1), addr(2_000)])).has(addr(2_000)), true, "a full answer takes a new one");
  assert.equal((await reread(addr(3_000), Array.from({ length: 124 }, (_, i) => addr(3_000 + i)))).size, 253);
  const cachedFirst = await reread(addr(4_002), [addr(1_001), addr(1_002), addr(1_003), addr(4_001)]);
  assert.equal(cachedFirst.size, 254, "recipients already cached take no room");
  const last = await reread(addr(4_000), [addr(4_003), addr(4_004), addr(4_000)]);
  assert.deepEqual([last.size, last.has(addr(4_000)), last.has(addr(4_003))], [256, true, true], "the read's own recipient goes first");
  assert.equal((await reread(addr(5_000), [addr(5_000)])).has(addr(5_000)), false, "the next one waits for the refresh");
  assert.equal(verifier.confirms(origin, addr(1_000)), true);
});

test("a check that waited for a slot reads the origin again for its recipient", async () => {
  let now = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const shared = "https://shared.example.com";
  let listed = [merchant];
  const reads: string[] = [];
  const verifier = new OriginVerifier(() => now, async (origin) => {
    reads.push(origin);
    if (origin !== shared) await gate;
    return new Set(listed.map((address) => address.toLowerCase()));
  });
  await verifier.check(shared);
  listed = [merchant, listingAccount.address];
  now += 31_000;
  const busy = Array.from({ length: OriginVerifier.admissionSlots }, (_, i) => verifier.check(`https://busy${i}.example.com`));
  const queued = verifier.check(shared, false, listingAccount.address);
  release();
  await Promise.all(busy);
  assert.equal((await queued)?.has(listingAccount.address.toLowerCase()), true, "the host has added the recipient");
  assert.deepEqual(reads.filter((origin) => origin === shared), [shared, shared]);
});

test("createFacilitatorApp checks resource origins itself", async () => {
  const rpc = await fakeBundler("0x");
  const made = createFacilitatorApp({ discovery: true, config: { ...MAINNET, rpcUrl: rpc.url }, log: () => {} });
  made.eoaScheme.settle = async () => ({ success: true, payer: addr(7), transaction: "0x01", network: "eip155:24101", amount: "1" }) as never;
  const { base, close } = await serve(made.app);
  try {
    // An origin with a port is refused without a request, so this needs no network.
    const quote = req(listingAccount.address);
    const signed = await signListing(payload("https://api.example.com:8443/weather", bazaar(), quote.payTo) as PaymentPayload, quote);
    const r = await fetch(`${base}/settle`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ paymentPayload: signed, paymentRequirements: quote }) });
    const ext = JSON.parse(Buffer.from(r.headers.get("extension-responses") ?? "", "base64").toString()) as { bazaar: { status: string; rejectedReason?: string } };
    assert.deepEqual(ext.bazaar, { status: "rejected", rejectedReason: "the resource origin must confirm the payment recipient" });
  } finally {
    made.close();
    await close();
    rpc.close();
  }
});

test("createFacilitatorApp refreshes origin proofs without discovery requests until it is closed", async () => {
  let now = 0;
  let reads = 0;
  const catalog = new Catalog();
  catalog.requireOriginControl(new OriginVerifier(() => now, async () => {
    reads++;
    return new Set([listingAccount.address.toLowerCase()]);
  }));
  const quote = req(listingAccount.address);
  const signed = await signListing(payload("https://api.example.com/idle", bazaar(), quote.payTo) as PaymentPayload, quote);
  assert.equal((await catalog.recordVerified(signed, quote, addr(49), { request: async () => "0x" } as never)).status, "success");
  const made = createFacilitatorApp({ discovery: true, catalog, log: () => {} });
  try {
    now += 26 * 60_000;
    for (const until = Date.now() + 3_000; reads < 2 && Date.now() < until;) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(reads, 2, "an idle app refreshes a proof before it expires");
  } finally {
    made.close();
  }
  now += 26 * 60_000;
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.equal(reads, 2, "a closed app checks nothing more");
});

test("a settled listing queues its verification when every admission slot is busy", async () => {
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  const target = "https://api.example.com";
  const started: string[] = [];
  const verifier = new OriginVerifier(Date.now, async (origin) => {
    started.push(origin);
    if (origin !== target) await gate;
    return new Set([listingAccount.address.toLowerCase()]);
  });
  const background = Array.from({ length: OriginVerifier.admissionSlots }, (_, i) =>
    verifier.check(`https://busy${i}.example.com`),
  );
  const catalog = new Catalog();
  catalog.requireOriginControl(verifier);
  const quote = req(listingAccount.address);
  const p = payload(`${target}/paid`, bazaar(), quote.payTo) as PaymentPayload;
  const signed = await signListing(p, quote);
  const client = { request: async () => "0x" } as never;
  const admission = catalog.recordVerified(signed, quote, addr(45), client);
  // Wait until the admission reaches the verifier, so it finds every slot taken.
  const queued = () => (verifier as unknown as { queued: Map<string, unknown> }).queued.has(target);
  for (const until = Date.now() + 2_000; !queued() && Date.now() < until;) await new Promise<void>((resolve) => setTimeout(resolve, 1));
  assert.ok(queued(), "the admission waits for a slot");
  assert.equal(started.length, OriginVerifier.admissionSlots);
  assert.ok(!started.includes(target));
  finish();
  await Promise.all(background);
  assert.equal((await admission).status, "success");
  assert.equal(catalog.list({}).items[0]?.resource, `${target}/paid`);
});

test("the Express 402 flow signs enriched Bazaar templates for both payment schemes", async () => {
  const origin = "https://api.example.com";
  const catalog = new Catalog();
  const quoteStatuses: { scheme: string; status: string }[] = [];
  const resource = new x402ResourceServer({
    getSupported: async () => ({
      kinds: [EOA_SCHEME, SCHEME].map((scheme) => ({ x402Version: 2, scheme, network: NETWORK })),
      extensions: ["bazaar", "incentiv-listing"],
      signers: {},
    }),
    verify: async () => ({ isValid: true }),
    settle: async (payment, quote) => {
      const client = { request: async () => "0x" } as never;
      const status = await catalog.recordVerified(payment, quote, addr(23), client);
      quoteStatuses.push({ scheme: quote.scheme, status: status.status });
      return { success: true, transaction: `0x${"11".repeat(32)}`, network: NETWORK };
    },
  });
  resource.register(NETWORK, new IncentivEoaTxScheme());
  resource.register(NETWORK, new IncentivUserOpScheme());
  resource.registerExtension(createMerchantListingExtension(listingAccount.address, (data) => listingAccount.signTypedData(data), origin));
  resource.registerExtension(bazaarResourceServerExtension);
  const app = express();
  app.use(paymentMiddleware({
    "GET /forecast/:city": {
      resource: `${origin}/forecast/kyiv`,
      accepts: [EOA_SCHEME, SCHEME].map((scheme) => ({ scheme, network: NETWORK, payTo: listingAccount.address, price: "$0.01" })),
      extensions: { "incentiv-listing": {}, ...declareDiscoveryExtension({ output: { example: { city: "Kyiv" } } }) },
    },
  }, resource));
  app.get("/forecast/:city", (_req, res) => { res.json({ ok: true }); });
  const { base, close } = await serve(app);
  try {
    const url = `${base}/forecast/kyiv`;
    const prompt = await fetch(url);
    assert.equal(prompt.status, 402);
    const { accepts, resource: resourceInfo, extensions } = decodePaymentRequiredHeader(prompt.headers.get("payment-required")!);
    const proof = extensions?.["incentiv-listing"] as { info: { signatures: object } };
    assert.equal(Object.keys(proof.info.signatures).length, 2);
    assert.equal((extensions?.bazaar as { routeTemplate: string }).routeTemplate, "/forecast/:city");
    await prompt.text();
    for (const accepted of accepts) {
      const headers = { "payment-signature": encodePaymentSignatureHeader({ x402Version: 2, accepted, resource: resourceInfo, extensions, payload: {} }) };
      const paid = await fetch(url, { headers });
      assert.equal(paid.status, 200);
      await paid.text();
    }
    assert.deepEqual(quoteStatuses, [EOA_SCHEME, SCHEME].map((scheme) => ({ scheme, status: "success" })));
    assert.equal(catalog.list({}).items[0]?.resource, `${origin}/forecast/:city`);
  } finally {
    await close();
  }
});

type ListingProof = { info: { expiresAt: number; signatures: Record<string, string> } };
/** A merchant on the stock Express middleware that signs its listing with `sign`; its facilitator takes any payment. */
async function signingMerchant(
  sign: (data: Parameters<typeof listingAccount.signTypedData>[0]) => Promise<Hex>,
  declared: unknown = {},
  otherExtension?: ResourceServerExtension,
) {
  const origin = "https://api.example.com";
  const extensions = {
    ...declareDiscoveryExtension({ output: { example: { city: "Kyiv" } } }),
    ...(otherExtension ? { [otherExtension.key]: {} } : {}),
    "incentiv-listing": declared,
  };
  const resource = new x402ResourceServer({
    getSupported: async () => ({
      kinds: [EOA_SCHEME, SCHEME].map((scheme) => ({ x402Version: 2, scheme, network: NETWORK })),
      extensions: Object.keys(extensions),
      signers: {},
    }),
    verify: async () => ({ isValid: true }),
    settle: async () => ({ success: true, transaction: `0x${"11".repeat(32)}`, network: NETWORK }),
  });
  resource.register(NETWORK, new IncentivEoaTxScheme());
  resource.register(NETWORK, new IncentivUserOpScheme());
  resource.registerExtension(bazaarResourceServerExtension);
  if (otherExtension) resource.registerExtension(otherExtension);
  resource.registerExtension(createMerchantListingExtension(listingAccount.address, sign, origin));
  const app = express();
  app.use(paymentMiddleware({
    "GET /forecast/:city": {
      resource: `${origin}/forecast/kyiv`,
      accepts: [EOA_SCHEME, SCHEME].map((scheme) => ({ scheme, network: NETWORK, payTo: listingAccount.address, price: "$0.01" })),
      extensions,
    },
  }, resource));
  app.get("/forecast/:city", (_req, res) => { res.json({ ok: true }); });
  // Allow the buyer to echo a large payment challenge while testing the client's default response limit.
  const server = createServer({ maxHeaderSize: 32 * 1024 }, app).listen(0);
  await new Promise<void>((ok) => server.once("listening", () => ok()));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/forecast/kyiv`,
    // A request stuck on the signer must not keep the test open.
    close: () => { server.closeAllConnections(); return new Promise<void>((ok) => server.close(() => ok())); },
  };
}

test("a paid request does not wait for the merchant's signer, and a stalled signer leaves the 402 without a proof", { timeout: 30_000 }, async () => {
  let stalled = false;
  let calls = 0;
  const { url, close } = await signingMerchant((data) => {
    calls++;
    return stalled ? new Promise<Hex>(() => {}) : listingAccount.signTypedData(data);
  });
  try {
    const prompt = await fetch(url);
    const { accepts, resource: resourceInfo, extensions } = decodePaymentRequiredHeader(prompt.headers.get("payment-required")!);
    await prompt.text();
    assert.equal(Object.keys((extensions!["incentiv-listing"] as ListingProof).info.signatures).length, 2);
    assert.equal(calls, 2);
    // The signer stops answering after the buyer got its proof: the payment is still served.
    stalled = true;
    const headers = { "payment-signature": encodePaymentSignatureHeader({ x402Version: 2, accepted: accepts[0]!, resource: resourceInfo, extensions, payload: {} }) };
    const paid = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
    assert.equal(paid.status, 200);
    await paid.text();
    assert.equal(calls, 2, "a paid request asks the signer for nothing");
    // A new buyer still gets a payment challenge, without a listing proof.
    const started = Date.now();
    const again = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    assert.equal(again.status, 402);
    const proof = decodePaymentRequiredHeader(again.headers.get("payment-required")!).extensions!["incentiv-listing"];
    await again.text();
    assert.deepEqual(proof, {});
    assert.ok(Date.now() - started < LISTING_SIGN_MS + 2_000, "the 402 waited for the signer only up to its limit");
  } finally {
    await close();
  }
});

test("a paid request is served whatever the route declares under incentiv-listing", async () => {
  for (const declared of [{}, { note: 1 }, true]) {
    const { url, close } = await signingMerchant((data) => listingAccount.signTypedData(data), declared);
    try {
      const prompt = await fetch(url);
      const { accepts, resource: resourceInfo, extensions } = decodePaymentRequiredHeader(prompt.headers.get("payment-required")!);
      await prompt.text();
      assert.equal(Object.keys((extensions!["incentiv-listing"] as ListingProof).info.signatures).length, 2);
      const headers = { "payment-signature": encodePaymentSignatureHeader({ x402Version: 2, accepted: accepts[0]!, resource: resourceInfo, extensions, payload: {} }) };
      const paid = await fetch(url, { headers });
      assert.equal(paid.status, 200, `declared ${JSON.stringify(declared)}: ${await paid.text()}`);
    } finally {
      await close();
    }
  }
});

test("timed-out listing signatures occupy signer slots until the callback finishes", async () => {
  const quote = req(listingAccount.address);
  const p = payload("https://api.example.com/busy", bazaar(), quote.payTo) as PaymentPayload;
  const stalled: { signal: AbortSignal; release: (signature: Hex) => void }[] = [];
  let recovered = false;
  let completedCalls = 0;
  const extension = createMerchantListingExtension(listingAccount.address, (data, signal) => {
    if (recovered) {
      completedCalls++;
      return listingAccount.signTypedData(data);
    }
    return new Promise<Hex>((release) => { stalled.push({ signal, release }); });
  }, "https://api.example.com");
  const proof = (requirements: PaymentRequirements[] = [quote]) => extension.enrichPaymentRequiredResponse!({}, {
    requirements, resourceInfo: p.resource!, error: "Payment required",
    paymentRequiredResponse: { x402Version: 2, resource: p.resource!, accepts: requirements, extensions: p.extensions },
  });

  const inFlight = Array.from({ length: LISTING_MAX_PENDING_SIGNATURES }, () => proof());
  assert.equal(await proof(), undefined, "there is no signer queue");
  assert.equal(stalled.length, LISTING_MAX_PENDING_SIGNATURES);
  assert.deepEqual(await Promise.all(inFlight), Array(LISTING_MAX_PENDING_SIGNATURES).fill(undefined));
  assert.ok(stalled.every(({ signal }) => signal.aborted));
  assert.equal(await proof(), undefined, "the callbacks are still pending even though their 402s were sent");
  assert.equal(stalled.length, LISTING_MAX_PENDING_SIGNATURES);
  try {
    stalled[0]!.release("0x");
    recovered = true;
    await new Promise<void>((resolve) => setImmediate(resolve));
    const second = { ...quote, scheme: SCHEME, extra: { entryPoint: MAINNET.entryPoint } };
    const partial = await proof([quote, second]) as ListingProof | undefined;
    assert.equal(Object.keys(partial?.info.signatures ?? {}).length, 1, "one free slot signs the first quote");
    assert.equal(completedCalls, 1);
  } finally {
    for (const { release } of stalled.slice(1)) release("0x");
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(Object.keys((await proof() as ListingProof).info.signatures).length, 1);
});

test("duplicate listing digests share one signer slot", async () => {
  const quote = req(listingAccount.address);
  const second = { ...quote, scheme: SCHEME, extra: { entryPoint: MAINNET.entryPoint } };
  const requirements = [...Array<PaymentRequirements>(LISTING_MAX_PENDING_SIGNATURES).fill(quote), second];
  const p = payload("https://api.example.com/quotes", bazaar(), quote.payTo) as PaymentPayload;
  let calls = 0;
  const extension = createMerchantListingExtension(listingAccount.address, (data) => {
    calls++;
    return listingAccount.signTypedData(data);
  }, "https://api.example.com");

  const proof = await extension.enrichPaymentRequiredResponse!({}, {
    requirements, resourceInfo: p.resource!, error: "Payment required",
    paymentRequiredResponse: { x402Version: 2, resource: p.resource!, accepts: requirements, extensions: p.extensions },
  }) as ListingProof | undefined;
  assert.equal(calls, 2);
  assert.equal(Object.keys(proof?.info.signatures ?? {}).length, 2);
});

test("x402 logs a failed signer and still sends the payment challenge", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  let calls = 0;
  const { url, close } = await signingMerchant(() => {
    const error = new Error("signer unavailable");
    if (++calls === 1) return Promise.reject(error);
    throw error;
  }, true);
  try {
    const prompt = await fetch(url);
    assert.equal(prompt.status, 402);
    const { accepts, resource, extensions } = decodePaymentRequiredHeader(prompt.headers.get("payment-required")!);
    await prompt.text();
    assert.equal(accepts.length, 2);
    assert.equal(calls, 2);
    assert.deepEqual(extensions!["incentiv-listing"], {});
    assert.ok(warn.mock.calls.some(({ arguments: [message] }) => /incentiv-listing.*signer unavailable/.test(String(message))));
    const paid = await fetch(url, {
      headers: { "payment-signature": encodePaymentSignatureHeader({ x402Version: 2, accepted: accepts[0]!, resource, extensions, payload: {} }) },
    });
    assert.equal(paid.status, 200);
    await paid.text();
  } finally {
    await close();
  }
});

test("a listing proof never takes the PAYMENT-REQUIRED header past 8 KiB", async () => {
  const quote = req(listingAccount.address);
  const op = { ...quote, scheme: SCHEME, extra: { entryPoint: MAINNET.entryPoint } };
  const declaration = bazaar();
  (declaration.info as { output: { example: unknown } }).output.example = { text: "x".repeat(2_000) };
  const p = payload("https://api.example.com/large", declaration, quote.payTo) as PaymentPayload;
  const response = { x402Version: 2, error: "Payment required", resource: p.resource!, accepts: [quote, op], extensions: p.extensions };
  const prove = async (bytes: number) => {
    const extension = createMerchantListingExtension(listingAccount.address, async () => `0x${"ab".repeat(bytes)}`, "https://api.example.com");
    const proof = await extension.enrichPaymentRequiredResponse!({}, {
      requirements: response.accepts, resourceInfo: response.resource, error: response.error, paymentRequiredResponse: response,
    }) as ListingProof | undefined;
    const header = encodePaymentRequiredHeader({ ...response, extensions: { ...response.extensions, "incentiv-listing": proof ?? {} } });
    return { signatures: Object.keys(proof?.info.signatures ?? {}).length, bytes: header.length };
  };
  const unsigned = encodePaymentRequiredHeader(response).length;
  assert.ok(unsigned < LISTING_HEADER_BYTES);
  assert.equal((await prove(65)).signatures, 2);
  // Large account signatures: as many as fit are kept, in the order of the payment options.
  for (const bytes of [1_000, 2_048]) {
    const { signatures, bytes: size } = await prove(bytes);
    assert.ok(size <= LISTING_HEADER_BYTES, `${bytes}-byte signatures made a ${size}-byte header`);
    assert.equal(signatures, bytes === 1_000 ? 1 : 0);
  }
});

test("the merchant only includes signer output the facilitator can check", async () => {
  const quote = req(listingAccount.address);
  const op = { ...quote, scheme: SCHEME, extra: { entryPoint: MAINNET.entryPoint } };
  const p = payload("https://api.example.com/signatures", bazaar(), quote.payTo) as PaymentPayload;
  const response = { x402Version: 2, error: "Payment required", resource: p.resource!, accepts: [quote, op], extensions: p.extensions };
  for (const invalid of ["0x123", "0xzz", `0x${"ab".repeat(2_049)}`] as const) {
    let calls = 0;
    const extension = createMerchantListingExtension(listingAccount.address, async () => calls++ === 0 ? invalid : "0x", "https://api.example.com");
    const proof = await extension.enrichPaymentRequiredResponse!({}, {
      requirements: response.accepts, resourceInfo: response.resource, error: response.error, paymentRequiredResponse: response,
    }) as ListingProof;
    assert.deepEqual(Object.values(proof.info.signatures), ["0x"]);
  }
});

test("a listing declared last budgets the encoded 402 after other response hooks run", async () => {
  const padding = "x".repeat(2_000);
  const { url, close } = await signingMerchant(async () => `0x${"ab".repeat(1_000)}`, {}, {
    key: "other-extension",
    enrichPaymentRequiredResponse: async () => ({ info: { padding } }),
  });
  try {
    const prompt = await fetch(url);
    assert.equal(prompt.status, 402);
    const header = prompt.headers.get("payment-required")!;
    const { accepts, resource, extensions } = decodePaymentRequiredHeader(header);
    await prompt.text();
    assert.deepEqual(extensions!["other-extension"], { info: { padding } });
    assert.equal(Object.keys((extensions!["incentiv-listing"] as ListingProof).info.signatures).length, 1, `header is ${header.length} bytes`);
    assert.ok(header.length <= LISTING_HEADER_BYTES, `the Express header is ${header.length} bytes`);
    const paid = await fetch(url, {
      headers: { "payment-signature": encodePaymentSignatureHeader({ x402Version: 2, accepted: accepts[0]!, resource, extensions, payload: {} }) },
    });
    assert.equal(paid.status, 200);
    await paid.text();
  } finally {
    await close();
  }
});

for (const [pricing, declaration] of [["fixed", true], ["dynamic", { info: { pricing: "dynamic" } }]] as const) {
  test(`a 402 near the client's header limit stays readable and payable on a ${pricing} route`, async () => {
    let padding = "";
    const { url, close } = await signingMerchant((data) => listingAccount.signTypedData(data), declaration, {
      key: "other-extension",
      enrichPaymentRequiredResponse: async () => ({ info: { padding } }),
    });
    try {
      const small = await fetch(url);
      const unsigned = decodePaymentRequiredHeader(small.headers.get("payment-required")!);
      await small.text();
      assert.equal((unsigned.extensions!["incentiv-listing"] as { info?: { pricing?: string } }).info?.pricing,
        declaration === true ? undefined : "dynamic");
      unsigned.extensions!["incentiv-listing"] = {};
      padding = "x".repeat(Math.floor((16_100 - encodePaymentRequiredHeader(unsigned).length) * 3 / 4));
      unsigned.extensions!["other-extension"] = { info: { padding } };

      const prompt = await fetch(url);
      assert.equal(prompt.status, 402);
      const header = prompt.headers.get("payment-required")!;
      await prompt.text();
      assert.ok(header.length > 16_000);
      assert.equal(header.length, encodePaymentRequiredHeader(unsigned).length, "optional listing data must add no bytes here");
      const { accepts, resource, extensions } = decodePaymentRequiredHeader(header);
      assert.deepEqual(extensions!["incentiv-listing"], {});
      const paid = await fetch(url, {
        headers: { "payment-signature": encodePaymentSignatureHeader({ x402Version: 2, accepted: accepts[0]!, resource, extensions, payload: {} }) },
      });
      assert.equal(paid.status, 200);
      await paid.text();
    } finally {
      await close();
    }
  });
}

test("merchant proof expiry is enforced before and after authorization", async (t) => {
  const { path, open } = catalogOnDisk(t, "x402-proof-expiry-", { maxEntriesPerPayTo: 1 });
  const now = Math.floor(Date.now() / 1_000) * 1_000;
  t.mock.timers.enable({ apis: ["Date"], now });
  const catalog = open(Date.now);
  const quote = req();
  const target = payload("https://api.example.com/incumbent") as PaymentPayload;
  const changed = { ...target, resource: { ...target.resource!, description: "Different description" } };
  const waiting = payload("https://api.example.com/waiting") as PaymentPayload;
  let contractChecks = 0;
  let delay = 0;
  const client = contractAccount(() => {
    contractChecks++;
    t.mock.timers.tick(delay);
    return "0x1626ba7e";
  });
  assert.equal((await catalog.recordVerified(await signListing(target, quote, merchant), quote, addr(23), client)).status, "success");
  assert.equal((await catalog.recordVerified(await signListing(waiting, quote, merchant), quote, addr(24), client)).status, "rejected");
  catalog.flush();
  const before = readFileSync(path, "utf8");

  const details: (string | undefined)[] = [];
  for (const signedAt of [now - 301_000, now - 300_000, now + 11_000]) {
    t.mock.timers.setTime(signedAt);
    const signed = await signListing(changed, quote, merchant);
    t.mock.timers.setTime(now);
    const status = await catalog.recordVerified(signed, quote, addr(25), client);
    assert.equal(status.rejectedReason, "a valid merchant listing signature is required");
    details.push(status.detail);
  }
  // The log tells a merchant's clock from a tampered listing.
  assert.deepEqual(details, ["the listing proof has expired", "the listing proof has expired", "the listing proof expires too late; the merchant's clock may be ahead"]);
  assert.equal(contractChecks, 2);
  const signed = await signListing(waiting, quote, merchant);
  delay = 300_000;
  assert.equal((await catalog.recordVerified(signed, quote, addr(25), client)).detail, "the listing proof expired during the check");
  assert.equal(contractChecks, 3);
  catalog.flush();
  assert.equal(readFileSync(path, "utf8"), before);
});

test("a signed listing serves its payTo and asset checksummed, whatever casing the settle sends", async () => {
  const catalog = new Catalog();
  const client = { request: async () => "0x" } as never;
  const quote = req(listingAccount.address);
  const signed = await signListing(payload("https://api.example.com/cased", bazaar(), quote.payTo) as PaymentPayload, quote);
  const recased = { ...quote, payTo: `0x${listingAccount.address.slice(2).toUpperCase()}`, asset: MAINNET.usdc.toLowerCase() };
  assert.equal((await catalog.recordVerified(signed, recased, addr(23), client)).status, "success");
  const [served] = catalog.list({}).items[0]!.accepts;
  assert.equal(served!.payTo, viem.getAddress(listingAccount.address));
  assert.equal(served!.asset, viem.getAddress(MAINNET.usdc));
  // Any other address is signed as written, so another casing is another listing.
  const op = { ...quote, scheme: SCHEME, extra: { entryPoint: MAINNET.entryPoint } };
  const signedOp = await signListing(payload("https://api.example.com/op", bazaar(), quote.payTo) as PaymentPayload, op);
  const lowered = { ...op, extra: { entryPoint: MAINNET.entryPoint.toLowerCase() } };
  assert.equal((await catalog.recordVerified(signedOp, lowered, addr(23), client)).status, "rejected");
  assert.equal((await catalog.recordVerified(signedOp, op, addr(23), client)).status, "success");
});

test("signed quotes only combine when their signed listing details match, including after reload", async (t) => {
  const { open } = catalogOnDisk(t, "x402-signed-versions-");
  const now = Date.now();
  const clock = () => now;
  const catalog = open(clock);
  const client = { request: async () => "0x" } as never;
  const quote = req(listingAccount.address);
  const op = { ...quote, scheme: SCHEME, extra: { entryPoint: MAINNET.entryPoint } };
  const resource = "https://api.example.com/signed-versions";
  const declaration = (example: string) => {
    const ext = bazaar();
    (ext.info as { output: { example: unknown } }).output.example = { address: example };
    return payload(resource, ext, quote.payTo) as PaymentPayload;
  };
  const lower = declaration(listingAccount.address.toLowerCase());
  const checksummed = declaration(listingAccount.address);
  const eoaProof = await signListing(lower, quote);
  const opProof = await signListing(checksummed, op);
  assert.equal((await catalog.recordVerified(eoaProof, quote, addr(23), client)).status, "success");
  assert.equal((await catalog.recordVerified(opProof, op, addr(24), client)).status, "rejected");
  assert.deepEqual(catalog.list({}).items[0]!.accepts.map((a) => a.scheme), [quote.scheme]);

  catalog.flush();
  const reopened = open(clock);
  assert.equal((await reopened.recordVerified(opProof, op, addr(25), client)).status, "success");
  assert.deepEqual(reopened.list({}).items[0]!.accepts.map((a) => a.scheme), [op.scheme]);
  const matchingEoaProof = await signListing(checksummed, quote);
  assert.equal((await reopened.recordVerified(matchingEoaProof, quote, addr(26), client)).status, "success");
  assert.deepEqual(reopened.list({}).items[0]!.accepts.map((a) => a.scheme), [quote.scheme, op.scheme]);
  reopened.flush();
});

test("the service reads and writes catalog.json only with DISCOVERY=on, refuses any other value, and answers JSON for paths it does not serve", { timeout: 60_000 }, async (t) => {
  // The data directories this test creates are removed when it ends, whatever the outcome.
  const dirs: string[] = [];
  t.after(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  // Starts the real entry point, waits for its "listening" line (or its exit), and stops it.
  // `whileRunning` gets the service's base URL once it listens, before it is stopped.
  const start = async (dir: string, discovery?: string, whileRunning?: (base: string) => Promise<void>) => {
    const port = await freePort();
    const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), FACILITATOR_DATA_DIR: dir };
    delete env.DISCOVERY;
    if (discovery !== undefined) env.DISCOVERY = discovery;
    const child = spawn(process.execPath, ["--import", "tsx", "src/facilitator/main.ts"], { env, stdio: ["ignore", "pipe", "pipe"] });
    const lines: Record<string, unknown>[] = [];
    let buffer = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => {
      // Only finished lines are parsed: a chunk can end in the middle of one, and that part waits for the rest.
      buffer += d.toString();
      const parts = buffer.split("\n");
      buffer = parts.pop()!;
      for (const l of parts) {
        if (!l.trim()) continue;
        try {
          lines.push(JSON.parse(l) as Record<string, unknown>);
        } catch {
          /* not a log line */
        }
      }
    });
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    const exited = new Promise<number | null>((ok) => child.on("exit", (code) => ok(code)));
    const listening = () => lines.find((l) => l.event === "listening");
    try {
      for (let i = 0; i < 400 && !listening() && child.exitCode === null; i++) await new Promise((r) => setTimeout(r, 50));
      if (whileRunning && listening()) await whileRunning(`http://127.0.0.1:${port}`);
    } finally {
      // Whatever happened above, the child is stopped, so a failure cannot leave it running.
      if (child.exitCode === null) child.kill();
    }
    return { line: listening(), code: await exited, err };
  };
  const broken = "{not a catalog";
  const dirWith = () => {
    const dir = mkdtempSync(join(tmpdir(), "x402-discovery-"));
    dirs.push(dir);
    writeFileSync(join(dir, "catalog.json"), broken);
    return dir;
  };

  // Off by default: the file is not touched, although it cannot be read.
  const off = dirWith();
  const stoppedOff = await start(off, undefined, async (base) => {
    // Every path the service does not serve, /discovery/* included with discovery off, answers JSON.
    for (const path of ["/discovery/resources", "/discovery/search?query=weather", "/no-such-path"]) {
      const notServed = await fetch(base + path);
      assert.equal(notServed.status, 404, path);
      assert.match(notServed.headers.get("content-type") ?? "", /^application\/json/, path);
      assert.deepEqual(await notServed.json(), { error: "not_found" }, path);
    }
    const posted = await fetch(`${base}/no-such-path`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(posted.status, 404);
    assert.deepEqual(await posted.json(), { error: "not_found" });
  });
  assert.equal(stoppedOff.line?.discovery, "off", stoppedOff.err);
  assert.deepEqual(readdirSync(off), ["catalog.json"]);
  assert.equal(readFileSync(join(off, "catalog.json"), "utf8"), broken);

  // On: the catalog is loaded, so the unreadable file is moved aside.
  const on = dirWith();
  const stoppedOn = await start(on, "on");
  assert.equal(stoppedOn.line?.discovery, "on", stoppedOn.err);
  assert.ok(readdirSync(on).some((f) => f.startsWith("catalog.json.corrupt-")), readdirSync(on).join(", "));

  // An empty value is an unset one, as for every setting: off.
  const empty = dirWith();
  assert.equal((await start(empty, "")).line?.discovery, "off");
  assert.deepEqual(readdirSync(empty), ["catalog.json"]);

  // Anything else stops startup with a message.
  const refused = await start(dirWith(), "yes");
  assert.equal(refused.line, undefined);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /DISCOVERY must be "on" or "off"/);
});

test("user operations: verify recovers a claimed, successful operation after its deadline too", async () => {
  const bundler = await fakeBundler({ success: true, receipt: { transactionHash: `0x${"11".repeat(32)}` } });
  try {
    const store = new MemoryStore();
    const s = userOpScheme(store, bundler.url);
    const parsed = (s as unknown as { parse(): Record<string, unknown> }).parse();
    Object.assign(s, {
      parse: () => ({ ...parsed, validUntil: Math.floor(Date.now() / 1000) - 60 }),
      checkChain: async () => { throw new PaymentError("nonce_used", "account nonce is 1, operation uses 0"); },
    });
    assert.equal((await s.verify(opPayload as never, req() as never)).invalidReason, "payment_expired", "not claimed: the deadline applies");
    store.claim(opHash);
    assert.equal((await s.verify(opPayload as never, req() as never)).isValid, true);
  } finally {
    bundler.close();
  }
});

test("a pin is written once a later save works", () => {
  class OnceFlaky extends MemoryStore {
    failures = 0;
    saved: Map<string, number> | undefined;
    protected override save() {
      if (this.failures > 0) {
        this.failures--;
        throw new Error("EIO");
      }
      this.saved = new Map(this.claims);
    }
  }
  const store = new OnceFlaky();
  store.claim("0xaa");
  store.failures = 1;
  assert.throws(() => store.set("0xaa", { success: true } as never), /EIO/);
  assert.ok((store.saved?.get("0xaa") ?? 0) > Date.now() + CLAIM_TTL_MS, "the pinned claim time reached storage");
});

test("user operations: a claimed operation past its deadline waits for its receipt when the bundler does not know it", async () => {
  // The bundler answers null to every lookup, as it may for an operation it still holds.
  const bundler = await fakeBundler(null);
  try {
    for (const record of ["claim", "claimForSubmission"] as const) {
      // The nonce is unused, or its read gives no answer.
      for (const used of [false, undefined]) {
        const store = new MemoryStore();
        const s = userOpScheme(store, bundler.url);
        const parsed = (s as unknown as { parse(): Record<string, unknown> }).parse();
        Object.assign(s, {
          settleTimeoutMs: 200, pollIntervalMs: 5, nonceUsed: async () => used,
          parse: () => ({ ...parsed, validUntil: Math.floor(Date.now() / 1000) - 60 }),
        });
        store[record](opHash);
        assert.equal((await s.settle(opPayload as never, req() as never)).errorReason, "settle_timeout", `${record}, nonce used: ${used}`);
        assert.ok(store.isClaimed(opHash));
      }
    }
    assert.ok(!bundler.methods.includes("eth_sendUserOperation"));
  } finally {
    bundler.close();
  }
});


test("verify keeps an expired claimed payment valid while its outcome is unknown", async () => {
  // User operations, past their deadline with no receipt yet. The bundler answers null to every lookup.
  const bundler = await fakeBundler(null);
  try {
    const store = new MemoryStore();
    const s = userOpScheme(store, bundler.url);
    const parsed = (s as unknown as { parse(): Record<string, unknown> }).parse();
    Object.assign(s, { parse: () => ({ ...parsed, validUntil: Math.floor(Date.now() / 1000) - 60 }) });
    assert.equal((await s.verify(opPayload as never, req() as never)).invalidReason, "payment_expired", "not claimed: expired");
    store.claim(opHash);
    assert.equal((await s.verify(opPayload as never, req() as never)).isValid, true, "claimed: may still land");
    // And the settle that follows waits for the receipt without submitting it again.
    let sent = false;
    Object.assign(s, { settleTimeoutMs: 200, pollIntervalMs: 5, checkChain: async () => { sent = true; throw new Error("checks must not run"); } });
    assert.equal((await s.settle(opPayload as never, req() as never)).errorReason, "settle_timeout");
    assert.ok(!sent && store.isClaimed(opHash));
  } finally {
    bundler.close();
  }

  // EOA transfers: past the deadline, whatever the pending nonce reads would say.
  const eoaStore = new MemoryStore();
  const e = new IncentivEoaTxFacilitatorScheme({ store: eoaStore, log: () => {} });
  const d = { txHash: `0x${"f1".repeat(32)}`, sender: merchant, amount: 1n, nonce: 0, validUntil: Math.floor(Date.now() / 1000) - 60 };
  let count: number | Error = 1;
  Object.assign(e, {
    chain: { client: {
      getTransactionReceipt: async () => { throw new Error("not found"); },
      getTransactionCount: async () => { if (count instanceof Error) throw count; return count; },
    } },
    parse: async () => d,
  });
  assert.equal((await e.verify({} as never, req() as never)).invalidReason, "payment_expired", "not claimed: expired");
  eoaStore.claim(d.txHash);
  let nonceReads = 0;
  Object.assign((e as unknown as { chain: { client: object } }).chain.client, {
    getTransactionCount: async () => {
      nonceReads++;
      if (count instanceof Error) throw count;
      return count;
    },
  });
  // A lagging node can report the nonce unused, so no read ends recovery while the claim lasts.
  for (const c of [1, new Error("rpc down"), 0]) {
    count = c;
    assert.equal((await e.verify({} as never, req() as never)).isValid, true, `nonce read ${String(c)}: may still land`);
  }
  assert.equal(nonceReads, 0);
  // That lasts until the claim expires, an hour after a claim made without a submission.
  const realNow = Date.now;
  Date.now = () => realNow() + CLAIM_TTL_MS;
  try {
    assert.equal((await e.verify({} as never, req() as never)).invalidReason, "payment_expired", "the claim expired: final");
  } finally {
    Date.now = realNow;
  }
});

test("a self-payment refused at the payTo limit cannot help a waiting listing earn admission", () => {
  const c = new Catalog(undefined, () => Date.parse("2026-11-20T00:00:00Z"));
  for (let i = 0; i < CATALOG_LIMITS.maxEntriesPerPayTo; i++) {
    c.record(payload(`https://incumbent.example/${i}`) as never, { ...req(), amount: "10" }, undefined, addr(1 + i));
  }
  const url = "https://api.merchant.example/waiting";
  const route = { ...req(), amount: "6" };
  assert.equal(c.record(payload(url) as never, route, undefined, route.payTo).rejectedReason, "no room for this payTo");
  const pending = (c as unknown as { pending: Map<string, unknown> }).pending;
  assert.equal(pending.size, 0, "the refused self-payment adds no waiting entry or version score");
  assert.equal(c.record(payload(url) as never, route, undefined, addr(9_001)).rejectedReason, "no room for this payTo");
  assert.equal(c.record(payload(url) as never, route, undefined, addr(9_002)).status, "success");
});

test("self-payments refused by a full catalog are not remembered, and the least paid waiting entry goes first", () => {
  const c = new Catalog(undefined, () => Date.parse("2026-11-20T00:00:00Z"));
  // The merchant's payTo is full of listings paid 10 units each; the rest of the catalog is full too.
  for (let i = 0; i < CATALOG_LIMITS.maxEntriesPerPayTo; i++) c.record(payload(`https://junk.example/${i}`) as never, { ...req(), amount: "10" }, undefined, addr(1 + i));
  for (let i = c.list({}).pagination.total; i < CATALOG_LIMITS.maxEntries; i++) {
    const other = addr(100_000 + i);
    c.record(payload(`https://filler.example/${i}`, bazaar(), other) as never, req(other), undefined, addr(200_000 + i));
  }
  assert.equal(c.list({}).pagination.total, CATALOG_LIMITS.maxEntries);
  // A real route priced 6: its first customer is refused, and what it paid is remembered.
  const url = "https://api.merchant.example/weather";
  const route = { ...req(), amount: "6" };
  assert.equal(c.record(payload(url) as never, route, undefined, addr(9_001)).rejectedReason, "no room for this payTo");
  const pending = (c as unknown as { pending: Map<string, unknown> }).pending;
  // More than maxPendingKeys self-payments to fresh addresses add nothing to remember.
  for (let i = 0; i <= CATALOG_LIMITS.maxPendingKeys; i++) {
    const self = addr(300_000 + i);
    assert.equal(c.record(payload(`https://self.example/${i}`, bazaar(), self) as never, req(self), undefined, self).rejectedReason, "no room in the catalog");
  }
  assert.equal(pending.size, 1, "only the real route waits");
  // Paid refusals at fresh addresses fill the memory, but each paid less than the route: they go first.
  for (let i = 0; i <= CATALOG_LIMITS.maxPendingKeys; i++) {
    const other = addr(400_000 + i);
    c.record(payload(`https://paid.example/${i}`, bazaar(), other) as never, req(other), undefined, addr(500_000 + i));
  }
  assert.equal(pending.size, CATALOG_LIMITS.maxPendingKeys);
  // The second customer's payment gets the route in (6 + 6 > 10).
  assert.equal(c.record(payload(url) as never, route, undefined, addr(9_002)).status, "success");
});

test("a malformed payTo is payto_mismatch, not an internal error", () => {
  const decoded = { token: MAINNET.usdc, to: merchant as `0x${string}`, amount: 1n };
  assert.throws(() => checkPaysRequirements(decoded, { asset: MAINNET.usdc, payTo: "0xnot-an-address", amount: "1" }), (e: unknown) => e instanceof PaymentError && e.reason === "payto_mismatch");
  assert.throws(() => checkPaysRequirements(decoded, { asset: MAINNET.usdc, payTo: undefined as never, amount: "1" }), (e: unknown) => e instanceof PaymentError && e.reason === "payto_mismatch");
  assert.doesNotThrow(() => checkPaysRequirements(decoded, { asset: MAINNET.usdc, payTo: merchant.toLowerCase(), amount: "1" }));
});

test("EOA: a nonce refusal, or a refused resend, keeps the claim even when the reads come from a lagging node", async () => {
  const store = new MemoryStore();
  const e = new IncentivEoaTxFacilitatorScheme({ store, log: () => {}, settleTimeoutMs: 100, pollIntervalMs: 5 });
  let sendError: unknown;
  let receipt: { status: string } | undefined;
  Object.assign(e, {
    chain: { client: {
      // A lagging node: no receipt, and the nonce unused even at pending.
      getTransactionReceipt: async () => { if (!receipt) throw new Error("not found"); return receipt; },
      getTransactionCount: async () => 0,
      sendRawTransaction: async () => { throw sendError; },
    } },
    checkChain: async () => {},
  });
  const settleOnce = (e as unknown as { settleOnce(d: unknown, r: unknown): Promise<{ success: boolean; errorReason?: string }> }).settleOnce.bind(e);
  const tx = (n: number) => ({ txHash: `0x${n.toString(16).padStart(64, "0")}`, sender: merchant, ...payment, nonce: 0, validUntil: Math.floor(Date.now() / 1000) + 60 });
  const rpcError = (message: string) => new RpcRequestError({ body: {}, error: { code: -32000, message }, url: "http://rpc.example" });

  // An up-to-date node says "nonce too low"; the reads reach a node that has not seen the payment yet.
  const landed = tx(1);
  sendError = rpcError("nonce too low");
  assert.equal((await settleOnce(landed, req())).errorReason, "settle_timeout");
  assert.ok(store.isClaimed(landed.txHash), "the claim is kept");
  receipt = paidReceipt;
  assert.equal((await settleOnce(landed, req())).success, true, "and the retry reports it once the receipt is visible");
  receipt = undefined;

  // A resend after an earlier settle submitted it: any refusal keeps the claim, the earlier copy may be pending.
  const resent = tx(2);
  store.claim(resent.txHash);
  sendError = rpcError("insufficient funds for gas * price + value");
  assert.equal((await settleOnce(resent, req())).errorReason, "settle_timeout");
  assert.ok(store.isClaimed(resent.txHash));

  // A first submission refused for another reason, with the nonce unused: final.
  const refused = tx(3);
  assert.equal((await settleOnce(refused, req())).errorReason, "tx_rejected");
  assert.ok(!store.isClaimed(refused.txHash));
});

test("EOA payments are sent once per settle: viem does not retry eth_sendRawTransaction", async () => {
  let sends = 0;
  const server = createServer((r, res) => {
    let body = "";
    r.on("data", (c) => (body += c));
    r.on("end", () => {
      const { id, method } = JSON.parse(body) as { id: number; method: string };
      res.setHeader("content-type", "application/json");
      if (method === "eth_sendRawTransaction") {
        sends++;
        return void res.writeHead(503).end("Service Unavailable"); // viem retries a 503 by default
      }
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: null }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    const store = new MemoryStore();
    const e = new IncentivEoaTxFacilitatorScheme({ store, log: () => {}, config: { ...MAINNET, rpcUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }, settleTimeoutMs: 1_500, pollIntervalMs: 50 });
    Object.assign(e, { checkChain: async () => {} });
    const settleOnce = (e as unknown as { settleOnce(d: unknown, r: unknown): Promise<{ errorReason?: string }> }).settleOnce.bind(e);
    const d = { txHash: `0x${"d2".repeat(32)}`, raw: "0x02f86c", sender: merchant, amount: 1n, nonce: 0, validUntil: Math.floor(Date.now() / 1000) + 60 };
    assert.equal((await settleOnce(d, req())).errorReason, "settle_timeout");
    assert.equal(sends, 1, "sent once");
    assert.ok(store.isClaimed(d.txHash), "a 503 is no answer: the claim is kept");
  } finally {
    server.close();
  }
});

test("catalog refuses loopback, private, metadata and non-https URLs in record and normalize", () => {
  const c = new Catalog();

  const rejectedUrls = [
    "http://localhost:8080/admin",
    "http://127.0.0.1/x",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.5/internal",
    "http://[::1]/x",
    "http://0x7f000001/x",
    "http://metadata.google.internal/x",
    "https://localhost:8080/admin",
    "https://127.0.0.1/x",
    "https://169.254.169.254/latest/meta-data/",
    "https://10.0.0.5/internal",
    "https://[::1]/x",
    "https://0x7f000001/x",
    "https://metadata.google.internal/x",
    "https://foo.localhost/x",
    "https://device.local/x",
    "https://backend.internal/x",
    "https://localhost./x",
    "https://metadata.google.internal./x",
    "https://device.local./x",
    "https://foo.localhost./x",
    "https://[fe80::1]/x",
    "https://[fc00::1]/x",
    "https://[fd12:3456::1]/x",
    "https://[fec0::1]/x",
    "https://[::]/x",
    "https://[::ffff:127.0.0.1]/x",
    "https://[::ffff:10.0.0.1]/x",
    "https://[::ffff:192.168.1.1]/x",
    "https://[::ffff:169.254.1.1]/x",
    "https://[::ffff:0:127.0.0.1]/x",
    "https://[::ffff:0:169.254.169.254]/latest/meta-data/",
    "https://[::ffff:0:10.0.0.1]/internal",
    "https://[64:ff9b::127.0.0.1]/x",
    "https://[64:ff9b::169.254.169.254]/x",
    "https://[64:ff9b:1::a00:1]/x",
    "https://[2002:7f00:1::1]/x",
    "https://[2002:a9fe:a9fe::1]/x",
    "https://[ff02::1]/x",
    "https://[2001:2::1]/x",
    "https://[2001:db8::1]/x",
    "https://[2001:10::1]/x",
    "https://[2001:20::1]/x",
    "https://[2001::1]/x",
    "https://[3fff::1]/x",
    "https://[4000::1]/x",
  ];

  for (const u of rejectedUrls) {
    const res = c.record(payload(u) as never, req());
    assert.equal(res.status, "rejected", `record should reject ${u}`);
    assert.equal(res.rejectedReason, "the resource must be a public https URL of reasonable length", `reason for ${u}`);
  }

  // Valid public HTTPS URLs (including genuine public IPv6) are accepted
  const accepted = c.record(payload("https://api.example.com/v1") as never, req());
  assert.equal(accepted.status, "success");
  const acceptedIpv6 = c.record(payload("https://[2606:4700:4700::1111]/x") as never, req());
  assert.equal(acceptedIpv6.status, "success");
  assert.equal(c.list({}).pagination.total, 2);

  // Stored entries with restricted URLs are dropped on load
  const dir = mkdtempSync(join(tmpdir(), "x402-url-restrictions-"));
  const path = join(dir, "catalog.json");
  const file: Record<string, unknown> = {};
  const makeEntry = (resource: string) => ({
    resource,
    type: "http",
    x402Version: 2,
    accepts: [req(merchant)],
    lastUpdated: new Date().toISOString(),
  });

  for (let i = 0; i < rejectedUrls.length; i++) {
    const u = rejectedUrls[i]!;
    file[`GET ${u} eip155:24101 ${merchant.toLowerCase()}`] = makeEntry(u);
  }
  file[`GET https://valid.example.com/api eip155:24101 ${merchant.toLowerCase()}`] = makeEntry("https://valid.example.com/api");
  file[`GET https://[2606:4700:4700::1111]/x eip155:24101 ${merchant.toLowerCase()}`] = makeEntry("https://[2606:4700:4700::1111]/x");

  writeFileSync(path, JSON.stringify(file));
  const loaded = new Catalog(path);
  assert.equal(loaded.list({}).pagination.total, 2);
});

test("nonce refusals are recognized in the usual node wordings", () => {
  for (const m of ["nonce too low", "Nonce too low: next nonce 5, tx nonce 4", "nonce has already been used", "replacement transaction underpriced", "OldNonce", "transaction already imported"]) {
    assert.ok(nonceRefusal(m), m);
  }
  for (const m of ["insufficient funds for gas * price + value", "intrinsic gas too low", "invalid sender"]) assert.ok(!nonceRefusal(m), m);
});

test("both schemes recover a two-hour-old submission once and end a replaced nonce after the grace period", async () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-submission-recovery-"));
  const realNow = Date.now;
  const txHash = `0x${"11".repeat(32)}` as const;
  const to = "0x0000000000000000000000000000000000000001";
  const paid = {
    status: "success",
    logs: [{
      address: MAINNET.usdc,
      topics: viem.encodeEventTopics({ abi: viem.erc20Abi, eventName: "Transfer", args: { from: merchant, to } }),
      data: viem.encodeAbiParameters([{ type: "uint256" }], [1n]),
    }],
  };
  let visible = false;
  let confirmed = false;
  let expired = false;
  let finalLookup: "found" | "error" | "reorg" | undefined;
  let receiptLookups = 0;
  let snapshotNonceUnused = false;
  let historyAvailable = true;
  let sends = 0;
  class RecoveryStore extends FileStore {
    rejectNonceResult = false;
    protected override save(hash?: string) {
      if (this.rejectNonceResult &&
          (this.get(txHash)?.errorReason === "nonce_used" || this.get(opHash)?.errorReason === "nonce_used")) {
        throw new Error("final result write failed");
      }
      super.save(hash);
    }
  }
  const bundler = await fakeBundler(
    (method: string) => method === "eth_sendUserOperation" ? opHash
      : visible || (finalLookup === "found" && receiptLookups === 2) ? { success: true, receipt: { transactionHash: txHash } } : null,
    (method) => method === "eth_getUserOperationReceipt" && finalLookup !== undefined && ++receiptLookups === 2 && finalLookup === "error",
  );
  try {
    for (const scheme of ["eoa", "user-op"]) {
      const cases = ["landed", "replaced", "final lookup", "final error", "reorg", "snapshot reset"];
      if (scheme === "user-op") cases.push("historical");
      for (const outcome of cases) {
        const path = join(dir, `${scheme}-${outcome}.json`);
        const settle = (store: FileStore) => {
          let attemptTime = Date.now();
          const timings = { now: () => attemptTime, settleTimeoutMs: 5_000, pollIntervalMs: 10 };
          const pause = async (deadline: number) => { attemptTime = deadline; };
          const checkDeadline = () => {
            if (expired) throw new PaymentError("payment_expired", "validUntil has passed");
          };
          if (scheme === "user-op") {
            const s = userOpScheme(store, bundler.url);
            const scheme = s as unknown as { parse(): { validUntil: number }; chain: { client: object } };
            const parsed = { ...scheme.parse(), validUntil: Math.floor(realNow() / 1000) + 60 };
            Object.assign(s, { ...timings, pause, checkDeadline, parse: () => parsed, nonceUsed: async () => confirmed });
            Object.assign(scheme.chain.client, {
              getBlock: async ({ blockNumber }: { blockNumber?: bigint }) => ({
                number: blockNumber ?? 1n,
                hash: finalLookup === "reorg" && receiptLookups >= 2 ? `0x${"12".repeat(32)}` : txHash,
                parentHash: txHash,
                timestamp: BigInt(Math.floor(realNow() / 1000) + (blockNumber === 0n ? -3600 : 7200)),
              }),
              readContract: async () => snapshotNonceUnused ? 0n : 1n,
              getLogs: async ({ blockHash, args }: { blockHash?: string; args: { userOpHash: string } }) => {
                if (!historyAvailable) throw new Error("archive RPC unavailable");
                if (blockHash) assert.equal(blockHash, txHash);
                assert.equal(args.userOpHash, opHash);
                return outcome === "historical" ? [{
                  transactionHash: txHash, blockNumber: 1n, blockHash: txHash, removed: false,
                  args: { userOpHash: opHash, sender: merchant, nonce: 0n, success: true },
                }] : [];
              },
            });
            return () => s.settle(opPayload as never, req());
          }
          const s = new IncentivEoaTxFacilitatorScheme({ ...timings, store, log: () => {} });
          Object.assign(s, {
            parse: async () => ({ txHash, sender: merchant, token: MAINNET.usdc, to, amount: 1n, nonce: 0 }),
            pause,
            checkDeadline,
            checkChain: async () => {},
            chain: { client: {
              getBlock: async ({ blockNumber }: { blockNumber?: bigint }) => ({
                number: 1n,
                hash: finalLookup === "reorg" && blockNumber === 1n ? `0x${"12".repeat(32)}` : txHash,
              }),
              getTransactionReceipt: async () => {
                const recheck = finalLookup !== undefined && ++receiptLookups === 2;
                if (recheck && finalLookup === "error") throw new Error("receipt RPC unavailable");
                if (!visible && !(recheck && finalLookup === "found")) {
                  throw new viem.TransactionReceiptNotFoundError({ hash: txHash });
                }
                return paid;
              },
              getTransactionCount: async ({ blockTag, blockHash, requireCanonical }: { blockTag?: string; blockHash?: string; requireCanonical?: boolean }) => {
                if (blockTag === "pending") return 0;
                if (blockHash) {
                  assert.equal(blockHash, txHash);
                  assert.equal(requireCanonical, true);
                  return snapshotNonceUnused ? 0 : 1;
                }
                assert.equal(blockTag, "latest");
                return confirmed ? 1 : 0;
              },
              sendRawTransaction: async () => { sends++; },
            } },
          });
          return () => s.settle({} as never, req());
        };
        const start = realNow();
        Date.now = () => start;
        visible = confirmed = expired = false;
        finalLookup = undefined;
        snapshotNonceUnused = false;
        historyAvailable = true;
        receiptLookups = 0;
        const sentBefore = sends + bundler.methods.filter((m) => m === "eth_sendUserOperation").length;
        assert.equal((await settle(new FileStore(path))()).errorReason, "settle_timeout", scheme);
        const hash = scheme === "eoa" ? txHash : opHash;
        assert.ok(new FileStore(path).isSubmitted(hash), scheme);

        const late = start + 2 * CLAIM_TTL_MS;
        Date.now = () => late;
        const recoveredStore = new RecoveryStore(path);
        expired = true;
        if (outcome === "replaced") {
          assert.equal((await settle(recoveredStore)()).errorReason, "settle_timeout", "expired submission with an unused nonce stays retryable");
        }
        confirmed = true;
        visible = outcome === "landed";
        if (outcome === "landed" || outcome === "historical") {
          const response = await settle(recoveredStore)();
          assert.equal(response.success, true, JSON.stringify({ scheme, outcome, response }));
          assert.equal((await settle(recoveredStore)()).errorReason, "already_settled", scheme);
        } else {
          if (scheme === "user-op" && outcome === "replaced") historyAvailable = false;
          assert.equal((await settle(recoveredStore)()).errorReason, "settle_timeout", scheme);
          Date.now = () => late + NONCE_USED_GRACE_MS;
          if (scheme === "user-op" && outcome === "replaced") {
            historyAvailable = false;
            assert.equal((await settle(recoveredStore)()).errorReason, "settle_timeout");
            assert.ok(new FileStore(path).isClaimed(hash), "an incomplete historical search cannot consume the claim");
            historyAvailable = true;
          }
          if (outcome === "replaced") {
            recoveredStore.rejectNonceResult = true;
            assert.equal((await settle(recoveredStore)()).errorReason, "settle_timeout", scheme);
            assert.equal(recoveredStore.get(hash), undefined, scheme);
            assert.ok(new FileStore(path).isSubmitted(hash), scheme);
            recoveredStore.rejectNonceResult = false;
          }
          if (outcome === "reorg" || outcome === "snapshot reset") {
            if (outcome === "reorg") finalLookup = "reorg";
            else snapshotNonceUnused = true;
            assert.equal((await settle(recoveredStore)()).errorReason, "settle_timeout");
            assert.ok(new FileStore(path).isClaimed(hash));
            finalLookup = undefined;
            snapshotNonceUnused = false;
            assert.equal((await settle(recoveredStore)()).errorReason, "settle_timeout", "grace restarts");
            Date.now = () => late + 2 * NONCE_USED_GRACE_MS;
          }
          if (outcome === "final lookup") finalLookup = "found";
          if (outcome === "final error") finalLookup = "error";
          const final = await settle(recoveredStore)();
          if (finalLookup === "found") {
            assert.equal(receiptLookups, 2);
            assert.equal(final.success, true, "a receipt found on the final recheck is reported");
          } else if (finalLookup === "error") {
            assert.equal(final.errorReason, "settle_timeout");
            assert.ok(new FileStore(path).isClaimed(hash));
            assert.equal(new FileStore(path).get(hash), undefined);
            finalLookup = undefined;
            visible = true;
            assert.equal((await settle(recoveredStore)()).success, true);
          } else {
            assert.equal(final.errorReason, "nonce_used", scheme);
          }
          assert.equal(new FileStore(path).isClaimed(hash), false, scheme);
        }
        assert.equal(sends + bundler.methods.filter((m) => m === "eth_sendUserOperation").length, sentBefore + 1, scheme);
      }
    }
  } finally {
    Date.now = realNow;
    bundler.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a settlement nonce check restarts grace after the first user-operation nonce read fails", async () => {
  const bundler = await fakeBundler(null);
  try {
    const store = new MemoryStore();
    const now = Date.now();
    store.claimForSubmission(opHash);
    store.nonceUsedPastGrace(opHash, true, now - NONCE_USED_GRACE_MS - 1);
    let nonceReads = 0;
    let failFirstNonceRead = false;
    const scheme = new IncentivUserOpFacilitatorScheme({ store, now: () => now, log: () => {} });
    Object.assign(scheme, {
      parse: () => ({
        op: { sender: merchant, nonce: 0n }, userOpHash: opHash, decoded: { amount: 1n },
        payer: merchant, validUntil: Math.floor(now / 1000) + 60, maxTimeoutSeconds: 120,
      }),
      chain: { config: { ...MAINNET, bundlerUrl: bundler.url }, client: {
        readContract: async ({ functionName }: { functionName: string }) => {
          assert.equal(functionName, "getNonce");
          if (++nonceReads === 1 && failFirstNonceRead) throw new Error("first nonce read unavailable");
          return 0n;
        },
        getCode: async () => "0x",
      } },
    });

    const verification = await scheme.verify(opPayload as never, req());
    assert.equal(verification.invalidReason, "invalid_signature");
    assert.equal(store.nonceUsedPastGrace(opHash, true, now), true, "verify keeps the stored observation");

    nonceReads = 0;
    failFirstNonceRead = true;
    const result = await scheme.settle(opPayload as never, req());
    assert.equal(result.errorReason, "invalid_signature", "later checks can fail after the nonce was observed");
    assert.equal(nonceReads, 2);
    assert.equal(store.nonceUsedPastGrace(opHash, true, now), false, "the old timer was cleared");
    assert.equal(store.nonceUsedPastGrace(opHash, true, now + NONCE_USED_GRACE_MS - 1), false);
    assert.equal(store.nonceUsedPastGrace(opHash, true, now + NONCE_USED_GRACE_MS), true);
  } finally {
    bundler.close();
  }
});

test("EOA retries clear an old grace observation when the receipt RPC fails and a nonce read shows unused", async () => {
  const hash = `0x${"a1".repeat(32)}` as const;
  for (const nonceReadDuringChecks of [false, true]) {
    const store = new MemoryStore();
    const s = new IncentivEoaTxFacilitatorScheme({ store, log: () => {}, settleTimeoutMs: 250, pollIntervalMs: 10 });
    const now = Date.now();
    store.claimForSubmission(hash);
    store.nonceUsedPastGrace(hash, true, now - NONCE_USED_GRACE_MS - 1);
    let reads = 0;
    Object.assign(s, {
      parse: async () => ({ txHash: hash, sender: merchant, nonce: 0, validUntil: Math.floor(now / 1000) + (nonceReadDuringChecks ? 30 : -1) }),
      chain: { client: {
        getTransactionReceipt: async () => { throw new Error("receipt RPC unavailable"); },
        getTransactionCount: async () => {
          if (++reads === 1 && nonceReadDuringChecks) throw new Error("first nonce read unavailable");
          return 0;
        },
        readContract: async () => { throw new Error("stop after the settlement checks read the nonce"); },
        getBalance: async () => 0n,
      } },
    });
    const result = await s.settle({} as never, req());
    assert.equal(result.errorReason, nonceReadDuringChecks ? "unexpected_settle_error" : "settle_timeout");
    assert.equal(reads, nonceReadDuringChecks ? 2 : 1);
    assert.equal(store.nonceUsedPastGrace(hash, true, now + 1_000), false, "a new advance starts a fresh grace period");
  }
});

test("read-only EOA recovery polling lets another payment from the payer submit", async () => {
  const oldHash = `0x${"a2".repeat(32)}` as const;
  const newHash = `0x${"a3".repeat(32)}` as const;
  const recipient = "0x0000000000000000000000000000000000000001";
  const paid = {
    status: "success",
    logs: [{
      address: MAINNET.usdc,
      topics: viem.encodeEventTopics({ abi: viem.erc20Abi, eventName: "Transfer", args: { from: merchant, to: recipient } }),
      data: viem.encodeAbiParameters([{ type: "uint256" }], [1n]),
    }],
  };
  const store = new MemoryStore();
  store.claimForSubmission(oldHash);
  const s = new IncentivEoaTxFacilitatorScheme({ store, log: () => {}, settleTimeoutMs: 1_000, pollIntervalMs: 5 });
  let polled!: () => void;
  const pollStarted = new Promise<void>((resolve) => { polled = resolve; });
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => { resume = resolve; });
  let pauses = 0;
  let submissions = 0;
  let oldVisible = false;
  Object.assign(s, {
    parse: async ({ payload }: { payload: { txHash: string } }) => ({
      txHash: payload.txHash, sender: merchant, nonce: 0, token: MAINNET.usdc, to: recipient, amount: 1n,
      validUntil: Math.floor(Date.now() / 1000) + (payload.txHash === oldHash ? -1 : 30),
    }),
    checkChain: async () => {},
    pause: async () => {
      if (++pauses !== 1) return;
      polled();
      await paused;
    },
    chain: { client: {
      getTransactionReceipt: async ({ hash }: { hash: viem.Hex }) => {
        if (hash === oldHash ? oldVisible : submissions > 0) return paid;
        throw new viem.TransactionReceiptNotFoundError({ hash });
      },
      getTransactionCount: async () => 0,
      sendRawTransaction: async () => { submissions++; },
    } },
  });

  const oldSettle = s.settle({ payload: { txHash: oldHash } } as never, req());
  try {
    await Promise.race([pollStarted, oldSettle.then(() => assert.fail("recovery never began polling"))]);
    assert.equal((await s.settle({ payload: { txHash: newHash } } as never, req())).success, true);
    assert.equal(submissions, 1);
  } finally {
    oldVisible = true;
    resume();
    await oldSettle;
  }
  assert.equal((await oldSettle).success, true);
});

/** A facilitator of either scheme with its own clock, a 5 second settle window and stub chain clients. */
const clockedScheme = (scheme: string, bundlerUrl: string, o: {
  store: MemoryStore; validUntil: number; now: () => number; log: (line: Record<string, unknown>) => void;
  landed?: () => boolean; sent?: () => void; checks?: () => void;
}) => {
  const options = { store: o.store, now: o.now, log: o.log, settleTimeoutMs: 5_000, pollIntervalMs: 1 };
  if (scheme === "eoa") {
    const eoa = new IncentivEoaTxFacilitatorScheme(options);
    Object.assign(eoa, {
      parse: async () => ({ ...payment, sender: merchant, txHash: clockedHash(scheme), nonce: 0, validUntil: o.validUntil }),
      checkChain: async () => o.checks?.(),
      chain: { client: {
        getTransactionReceipt: async () => { if (o.landed?.()) return paidReceipt; throw new Error("not found"); },
        getTransactionCount: async () => 0,
        sendRawTransaction: async () => o.sent?.(),
      } },
    });
    return eoa;
  }
  const userOp = userOpScheme(o.store, bundlerUrl);
  const parsed = (userOp as unknown as { parse(): Record<string, unknown> }).parse();
  const checked = { ...parsed, validUntil: o.validUntil };
  Object.assign(userOp, { ...options, parse: () => checked, checkChain: async () => { o.checks?.(); return checked; } });
  return userOp;
};
const clockedHash = (scheme: string): Hex => scheme === "userop" ? opHash : `0x${"d1".repeat(32)}`;

test("a claim write that exhausts the pay or settle window never broadcasts in either scheme", { timeout: 5_000 }, async () => {
  let userOpSends = 0;
  let landed = false;
  const bundler = await fakeBundler((method: string) =>
    landed && method === "eth_getUserOperationReceipt"
      ? { success: true, receipt: { transactionHash: `0x${"ab".repeat(32)}` } } : null, (method) => {
    if (method === "eth_sendUserOperation") userOpSends++;
    return false;
  });
  try {
    for (const scheme of ["eoa", "userop"]) {
      for (const expires of [false, true]) {
        for (const prior of [false, true]) {
          landed = false;
          let now = Date.now();
          const start = now;
          const validUntil = Math.floor(start / 1000) + (expires ? 2 : 60);
          const store = new MemoryStore();
          const hash = clockedHash(scheme);
          if (prior) store.claimForSubmission(hash);
          const claim = store.claimForSubmission.bind(store);
          store.claimForSubmission = (key) => {
            claim(key);
            now += expires ? 2_000 : 5_000;
            landed = expires && prior;
          };
          let txSends = 0;
          const logged: Record<string, unknown>[] = [];
          const facilitator = clockedScheme(scheme, bundler.url, {
            store, validUntil, now: () => now, log: (l) => logged.push(l), landed: () => landed, sent: () => { txSends++; },
          });
          const result = await facilitator.settle(opPayload as never, req());
          assert.equal(result.errorReason, expires ? (prior ? undefined : "payment_expired") : "settle_timeout", scheme);
          assert.equal(result.success, expires && prior);
          assert.equal(store.isClaimed(hash), prior && !expires);
          assert.equal(txSends + userOpSends, 0);
          assert.equal(logged.some((l) => l.event === "submit_skipped" && l.hash === hash), !prior);
          if (!expires) assert.equal(/nothing was submitted/.test(result.errorMessage ?? ""), !prior, "only a first attempt is known not to have been submitted");
        }
      }
    }
  } finally {
    bundler.close();
  }
});

test("checks that exhaust the pay or settle window record no claim and never broadcast in either scheme", { timeout: 5_000 }, async () => {
  let landed = false;
  const bundler = await fakeBundler((method: string) => landed && method === "eth_getUserOperationReceipt"
    ? { success: true, receipt: { transactionHash: `0x${"ab".repeat(32)}` } } : null);
  try {
    for (const scheme of ["eoa", "userop"]) {
      for (const expires of [false, true]) {
        for (const prior of [false, true]) {
          landed = false;
          let now = Date.now();
          const store = new MemoryStore();
          const hash = clockedHash(scheme);
          if (prior) store.claimForSubmission(hash);
          let claims = 0;
          store.claimForSubmission = () => { claims++; };
          const logged: Record<string, unknown>[] = [];
          let txSends = 0;
          const facilitator = clockedScheme(scheme, bundler.url, {
            store, validUntil: Math.floor(now / 1000) + (expires ? 2 : 60), now: () => now, log: (l) => logged.push(l),
            landed: () => landed, sent: () => { txSends++; },
            checks: () => {
              now += expires ? 2_000 : 5_000;
              landed = expires && prior;
            },
          });
          const result = await facilitator.settle(opPayload as never, req());
          const label = `${scheme}, expires: ${expires}, prior: ${prior}`;
          assert.equal(result.errorReason, expires ? (prior ? undefined : "payment_expired") : "settle_timeout", label);
          assert.equal(claims, 0, label);
          assert.equal(store.isClaimed(hash), prior && !expires, label);
          assert.equal(txSends, 0, label);
          assert.equal(logged.some((l) => l.event === "submit_skipped"), !prior, label);
        }
      }
    }
    assert.ok(!bundler.methods.includes("eth_sendUserOperation"));
  } finally {
    bundler.close();
  }
});

test("checks that fail after validUntil passes leave a submitted payment recoverable in either scheme", { timeout: 5_000 }, async () => {
  let landed = false;
  const bundler = await fakeBundler((method: string) => landed && method === "eth_getUserOperationReceipt"
    ? { success: true, receipt: { transactionHash: `0x${"ab".repeat(32)}` } } : null);
  try {
    for (const scheme of ["eoa", "userop"]) {
      for (const expires of [false, true]) {
        for (const prior of [false, true]) {
          const label = `${scheme}, expires: ${expires}, prior: ${prior}`;
          // Only a payment submitted before whose validUntil passed by the time its checks fail may still land.
          const recoverable = expires && prior;
          const store = new MemoryStore();
          const hash = clockedHash(scheme);
          if (prior) store.claimForSubmission(hash);
          const start = Date.now();
          let now = start;
          let settling = false;
          let txSends = 0;
          landed = false;
          const facilitator = clockedScheme(scheme, bundler.url, {
            store, validUntil: Math.floor(start / 1000) + 2, now: () => now, log: () => {},
            landed: () => landed, sent: () => { txSends++; },
            checks: () => {
              if (expires) now += 2_000;
              // The copy submitted before lands while the checks of the settle run.
              landed = settling && recoverable;
              throw new PaymentError("insufficient_funds", "the balance is below the amount");
            },
          });
          const verified = await facilitator.verify(opPayload as never, req());
          assert.equal(verified.isValid, recoverable, label);
          if (!recoverable) assert.equal(verified.invalidReason, "insufficient_funds", label);
          now = start;
          settling = true;
          const result = await facilitator.settle(opPayload as never, req());
          assert.equal(result.errorReason, recoverable ? undefined : "insufficient_funds", label);
          assert.equal(store.isClaimed(hash), prior && !recoverable, label);
          assert.equal(txSends, 0, label);
        }
      }
    }
    assert.ok(!bundler.methods.includes("eth_sendUserOperation"));
  } finally {
    bundler.close();
  }
});

test("the unsent claims a process remembers are only those the store still holds", () => {
  const store = new FlakyStore();
  const [gone, held, late] = ["0xaa", "0xbb", "0xcc"];
  store.claimForSubmission(held);
  const unsent = new Set([gone, held]);
  // The claim write succeeds but uses up the window, and the release that follows fails.
  let now = 0;
  const claim = store.claimForSubmission.bind(store);
  store.claimForSubmission = (hash) => {
    claim(hash);
    now = 5;
    store.failing = true;
  };
  const next = claimSubmission({
    store, hash: late, validUntil: 60, deadline: 5, now: () => now, log: () => {}, unsent,
    fail: (reason) => ({ success: false, errorReason: reason, transaction: "", network: "eip155:1" }),
  });
  assert.ok("answer" in next && next.answer.errorReason === "store_unavailable");
  assert.deepEqual([...unsent].sort(), [held, late]);
});

test("a late claim that cannot be released stays retryable and is released by the next settle in either scheme", { timeout: 5_000 }, async () => {
  const bundler = await fakeBundler(null);
  try {
    for (const scheme of ["eoa", "userop"]) {
      for (const expires of [false, true]) {
        bundler.methods.length = 0;
        let now = Date.now();
        let step = 0;
        const store = new FlakyStore();
        const hash = clockedHash(scheme);
        const claim = store.claimForSubmission.bind(store);
        store.claimForSubmission = (key) => {
          claim(key);
          now += expires ? 2_000 : 5_000;
          store.failing = true;
        };
        const logged: Record<string, unknown>[] = [];
        let txSends = 0;
        const validUntil = Math.floor(now / 1000) + (expires ? 2 : 60);
        const facilitator = clockedScheme(scheme, bundler.url, {
          store, validUntil, now: () => (now += step), log: (l) => logged.push(l), sent: () => { txSends++; },
        });
        const sends = () => txSends + bundler.methods.filter((m) => m === "eth_sendUserOperation").length;
        const result = await facilitator.settle(opPayload as never, req());
        assert.equal(result.errorReason, "store_unavailable", `${scheme}, expires: ${expires}`);
        assert.match(result.errorMessage ?? "", /nothing was submitted/);
        assert.ok(logged.some((l) => l.event === "store_error" && l.hash === hash));
        assert.equal(sends(), 0);
        assert.ok(store.isSubmitted(hash), "the claim stays");
        const label = `${scheme}, expires: ${expires}`;
        // This process knows nothing was submitted: /verify does not count the claim, and while storage still
        // fails a retry cannot release it and stays retryable.
        assert.equal((await facilitator.verify(opPayload as never, req())).invalidReason, expires ? "payment_expired" : undefined, label);
        assert.equal((await facilitator.settle(opPayload as never, req())).errorReason, "store_unavailable", label);
        assert.equal(sends(), 0);
        assert.ok(store.isSubmitted(hash), "the claim stays");
        // Storage works again. After a restart the claim may stand for a submission, so /verify accepts it.
        store.failing = false;
        store.claimForSubmission = claim;
        const restarted = clockedScheme(scheme, bundler.url, { store, validUntil, now: () => now, log: () => {} });
        assert.equal((await restarted.verify(opPayload as never, req())).isValid, true, label);
        // In this process the next settle releases the claim first, and the payment settles as a first attempt: past
        // validUntil it is final, and otherwise it is submitted.
        step = 500;
        assert.equal((await facilitator.settle(opPayload as never, req())).errorReason, expires ? "payment_expired" : "settle_timeout", label);
        assert.equal(store.isClaimed(hash), !expires, label);
        assert.equal(sends(), expires ? 0 : 1, label);
      }
    }
  } finally {
    bundler.close();
  }
});

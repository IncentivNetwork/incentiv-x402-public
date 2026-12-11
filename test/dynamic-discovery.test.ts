import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type ServerResponse } from "node:http";
import type { request as httpsRequest, RequestOptions } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { privateKeyToAccount } from "viem/accounts";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { x402ResourceServer } from "@x402/core/server";
import { paymentMiddleware } from "@x402/express";
import { bazaarResourceServerExtension, declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { createFacilitatorApp } from "../src/facilitator/app.js";
import { Catalog, CATALOG_LIMITS, createMerchantListingExtension, declareMerchantListing, isDynamicallyPriced } from "../src/facilitator/catalog.js";
import { OriginVerifier, readOrigin } from "../src/facilitator/origin-verifier.js";
import { EOA_SCHEME, IncentivEoaTxScheme, IncentivUserOpScheme, MAINNET, NETWORK, SCHEME } from "../src/index.js";

const merchant = privateKeyToAccount(`0x${"17".repeat(32)}`);
const other = "0x832166144c59Ed3524878441fa67F91615d2133B";
const origin = "https://api.speech.example";
const resource = `${origin}/v1/transcribe`;
const addr = (i: number) => `0x${i.toString(16).padStart(40, "0")}`;
const client = { request: async () => "0x" } as never;

const quote = (amount: string, scheme = EOA_SCHEME): PaymentRequirements => ({
  scheme, network: NETWORK, asset: MAINNET.usdc, amount, payTo: merchant.address, maxTimeoutSeconds: 120,
  extra: scheme === SCHEME ? { entryPoint: MAINNET.entryPoint } : {},
});
const bazaar = () => declareDiscoveryExtension({
  bodyType: "json",
  input: { audioUrl: "https://media.example/talk.mp3" },
  output: { example: { text: "Hello" } },
}).bazaar as unknown as Record<string, unknown> & { info: { input: Record<string, unknown> } };
/** The 402 a route sends for one quote, with the listing declaration it makes. */
const challenge = (r: PaymentRequirements, listing: unknown, url = resource): PaymentPayload => {
  const declared = bazaar();
  declared.info.input.method = "POST";
  return {
    x402Version: 2,
    resource: { url, description: "Speech to text, priced per second of audio" },
    accepted: r,
    payload: {},
    extensions: { bazaar: declared, "incentiv-listing": listing },
  } as PaymentPayload;
};
type Proof = { info: { pricing?: string; expiresAt: number; signatures: Record<string, string> } };
/** What the merchant's extension adds to that 402, and the payment that echoes it. */
async function signed(r: PaymentRequirements, dynamic = true, url = resource) {
  const extension = createMerchantListingExtension(merchant.address, (data) => merchant.signTypedData(data), origin);
  const route = declareMerchantListing(dynamic ? { pricing: "dynamic" } : {})["incentiv-listing"];
  const p = challenge(r, extension.enrichDeclaration!(route, undefined as never), url);
  const proof = await extension.enrichPaymentRequiredResponse!(p.extensions!["incentiv-listing"], {
    requirements: [r], resourceInfo: p.resource!, error: "Payment required",
    paymentRequiredResponse: { x402Version: 2, resource: p.resource!, accepts: [r], extensions: p.extensions },
  }) as Proof;
  return { ...p, extensions: { ...p.extensions, "incentiv-listing": proof } } as PaymentPayload;
}
const proofOf = (p: PaymentPayload) => p.extensions!["incentiv-listing"] as Proof;

/**
 * A stand-in origin, reached over plain HTTP: each path answers as `routes` says at the time, and `paths` records
 * the documents the checks asked for.
 */
async function originServer(t: TestContext) {
  const routes: Record<string, (res: ServerResponse) => void> = {};
  const paths: string[] = [];
  const signals: RequestOptions["signal"][] = [];
  const server = createServer((req, res) => {
    paths.push(req.url!);
    (routes[req.url!] ?? ((r: ServerResponse) => r.writeHead(404).end()))(res);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  const send = ((url: URL, options: RequestOptions, callback: Parameters<typeof httpRequest>[2]) => {
    assert.equal(url.origin, origin);
    signals.push(options.signal);
    return httpRequest({ host: "127.0.0.1", port, path: url.pathname, headers: options.headers, signal: options.signal }, callback);
  }) as unknown as typeof httpsRequest;
  const read = (checked: string) => readOrigin(checked, async () => [{ address: "8.8.8.8", family: 4 }], send);
  return { routes, paths, signals, read };
}
const json = (body: unknown, status = 200) => (res: ServerResponse) =>
  res.writeHead(status, { "content-type": "application/json" }).end(typeof body === "string" ? body : JSON.stringify(body));
const status = (code: number) => (res: ServerResponse) => res.writeHead(code).end();
const lists = (...payTo: string[]) => json({ network: NETWORK, payTo });
const DEDICATED = "/.well-known/x402-incentiv";
const SHARED = "/.well-known/x402";
// A resource document in the shape other x402 directories read, without the Incentiv recipient declaration.
const resourceDocument = json({ version: 1, resources: [`${origin}/v1/transcribe`], ownershipProofs: ["0xabc"] });

test("the Incentiv origin document decides, and /.well-known/x402 is read only when it answers 404", async (t) => {
  const { routes, paths, read } = await originServer(t);
  const me = merchant.address.toLowerCase();
  const cases: [string, (res: ServerResponse) => void, ((res: ServerResponse) => void) | undefined, string[] | undefined, string[]][] = [
    ["the dedicated document lists the recipient beside another directory's resource document", lists(merchant.address), resourceDocument, [me], [DEDICATED]],
    ["the dedicated document is authoritative when it leaves the recipient out", lists(other), lists(merchant.address), [other.toLowerCase()], [DEDICATED]],
    ["an empty dedicated document denies every recipient", lists(), lists(merchant.address), [], [DEDICATED]],
    ["410 at the dedicated path revokes, whatever the shared document says", status(410), lists(merchant.address), [], [DEDICATED]],
    ["404 there falls back to the shared document", status(404), lists(merchant.address), [me], [DEDICATED, SHARED]],
    ["404 at both denies", status(404), status(404), [], [DEDICATED, SHARED]],
    ["404 then 410 denies", status(404), status(410), [], [DEDICATED, SHARED]],
    ["404 then a resource document without recipients fails without denying", status(404), resourceDocument, undefined, [DEDICATED, SHARED]],
    ["404 then a server error fails without denying", status(404), status(503), undefined, [DEDICATED, SHARED]],
    ["a dedicated server error fails without reading the shared document", status(503), lists(merchant.address), undefined, [DEDICATED]],
    // Hosts that hide missing files behind 403, or serve an app's HTML for every path, do not fall back (see DEPLOY.md).
    ["a 403 for a missing dedicated document does not fall back", status(403), lists(merchant.address), undefined, [DEDICATED]],
    ["a catch-all HTML page at the dedicated path does not fall back", (res) => res.writeHead(200, { "content-type": "text/html" }).end("<html></html>"), lists(merchant.address), undefined, [DEDICATED]],
    ["a malformed dedicated document fails without reading the shared one", json({ network: NETWORK, payTo: ["0x1234"] }), lists(merchant.address), undefined, [DEDICATED]],
    ["a dedicated document that is not JSON fails", json("<html>"), lists(merchant.address), undefined, [DEDICATED]],
    ["a redirect at the dedicated path is not followed and does not fall back", (res) => res.writeHead(302, { location: SHARED }).end(), lists(merchant.address), undefined, [DEDICATED]],
    ["an oversized dedicated document fails", json({ network: NETWORK, payTo: [merchant.address], pad: "x".repeat(8_192) }), lists(merchant.address), undefined, [DEDICATED]],
  ];
  for (const [name, dedicated, shared, expected, asked] of cases) {
    routes[DEDICATED] = dedicated;
    if (shared) routes[SHARED] = shared;
    else delete routes[SHARED];
    paths.length = 0;
    const result = await read(origin);
    assert.deepEqual(result && [...result], expected, name);
    assert.deepEqual(paths, asked, `${name}: documents read`);
  }
});

test("the fallback read shares the check's two-second deadline", async (t) => {
  const { routes, paths, signals, read } = await originServer(t);
  routes[DEDICATED] = status(404);
  routes[SHARED] = () => {};
  const started = Date.now();
  assert.equal(await read(origin), undefined);
  assert.ok(Date.now() - started < 2_900, `the check took ${Date.now() - started} ms`);
  assert.deepEqual(paths, [DEDICATED, SHARED]);
  assert.ok(signals[0]?.aborted);
  assert.equal(signals[0], signals[1], "both requests use the same deadline signal");
});

test("listing and rechecks follow the dedicated document, and the shared path still works on its own", async (t) => {
  const { routes, read } = await originServer(t);
  let now = Date.now();
  const clock = () => now;
  const catalog = new Catalog(undefined, clock);
  catalog.requireOriginControl(new OriginVerifier(clock, read));
  // An existing merchant with the original document only.
  routes[SHARED] = lists(merchant.address);
  assert.equal((await catalog.recordVerified(await signed(quote("6000")), quote("6000"), addr(1), client)).status, "success");
  assert.equal(catalog.list({}).pagination.total, 1);
  // The merchant moves its Incentiv recipient to the dedicated document and gives the shared one back to its
  // resource directory: the next refresh keeps the listing.
  routes[DEDICATED] = lists(merchant.address);
  routes[SHARED] = resourceDocument;
  now += 26 * 60_000;
  await catalog.refreshOriginProofs();
  now += 35 * 60_000;
  assert.equal(catalog.list({}).pagination.total, 1, "the refreshed proof came from the dedicated document");
  // 410 there revokes the recipient, even if the shared document were to list it again.
  routes[DEDICATED] = status(410);
  routes[SHARED] = lists(merchant.address);
  now += 26 * 60_000;
  await catalog.refreshOriginProofs();
  assert.equal(catalog.list({}).pagination.total, 0, "the listing is removed, not just hidden");
  routes[DEDICATED] = lists(merchant.address);
  now += 31_000;
  await catalog.refreshOriginProofs();
  assert.equal(catalog.list({}).pagination.total, 0, "a revoked listing needs a new payment");

  // A dedicated document that leaves the recipient out refuses a new listing, whatever the shared one lists.
  const fresh = new Catalog();
  fresh.requireOriginControl(new OriginVerifier(undefined, read));
  routes[DEDICATED] = lists(other);
  const refused = await fresh.recordVerified(await signed(quote("6000")), quote("6000"), addr(1), client);
  assert.equal(refused.status, "rejected");
  assert.match(refused.detail ?? "", /x402-incentiv/);
});

test("a dedicated 410 revokes cached listings when a read for a new recipient sees it", async (t) => {
  const { routes, paths, read } = await originServer(t);
  let now = Date.now();
  const clock = () => now;
  const verifier = new OriginVerifier(clock, read);
  const catalog = new Catalog(undefined, clock);
  catalog.requireOriginControl(verifier);
  routes[SHARED] = lists(merchant.address);
  const r = quote("6000");
  const payment = await signed(r);
  assert.equal((await catalog.recordVerified(payment, r, addr(1), client)).status, "success");

  // The legacy fallback's denial remains subject to the scheduled refresh.
  now += 31_000;
  routes[SHARED] = status(410);
  await verifier.check(origin, false, other);
  assert.equal(catalog.list({}).pagination.total, 1);

  now += 31_000;
  routes[DEDICATED] = status(410);
  routes[SHARED] = lists(merchant.address);
  paths.length = 0;
  const revoked = await verifier.check(origin, false, other);
  assert.deepEqual(revoked && [...revoked], []);
  assert.deepEqual(paths, [DEDICATED]);
  assert.equal(catalog.list({}).pagination.total, 0);

  // A fresh proof alone cannot republish a removed listing.
  now += 31_000;
  routes[DEDICATED] = lists(merchant.address);
  assert.ok((await verifier.check(origin, false, merchant.address))?.has(merchant.address.toLowerCase()));
  assert.equal(catalog.list({}).pagination.total, 0);
});

test("a cached confirmation revoked during admission cannot record the listing", async (t) => {
  const { routes, read } = await originServer(t);
  let now = Date.now();
  const clock = () => now;
  let respond = read;
  const verifier = new OriginVerifier(clock, (url) => respond(url));
  const catalog = new Catalog(undefined, clock);
  catalog.requireOriginControl(verifier);

  routes[DEDICATED] = lists(merchant.address);
  const r = quote("6000");
  const payment = await signed(r);
  const nextQuote = quote("900");
  const nextPayment = await signed(nextQuote);
  assert.equal((await catalog.recordVerified(payment, r, addr(1), client)).status, "success");

  // Hold a read for another recipient at the point where its dedicated 410 becomes available.
  routes[DEDICATED] = status(410);
  const revoked = await read(origin);
  let release!: (answer: Awaited<ReturnType<typeof read>>) => void;
  const pending = new Promise<Awaited<ReturnType<typeof read>>>((resolve) => { release = resolve; });
  let started!: () => void;
  const reading = new Promise<void>((resolve) => { started = resolve; });
  respond = () => {
    started();
    return pending;
  };
  now += 31_000;
  const reread = verifier.check(origin, false, other);
  await reading;

  const check = verifier.check.bind(verifier);
  const hook = t.mock.method(verifier, "check", (...args: Parameters<OriginVerifier["check"]>) => {
    const cached = check(...args);
    release(revoked);
    return cached;
  });
  const result = await catalog.recordVerified(nextPayment, nextQuote, addr(2), client);
  await reread;
  hook.mock.restore();
  assert.equal(result.rejectedReason, "the resource origin must confirm the payment recipient");

  // A later confirmation alone must not bring back the payment that raced with revocation.
  now += 31_000;
  respond = read;
  routes[DEDICATED] = lists(merchant.address);
  await verifier.check(origin);
  assert.equal(catalog.list({}).pagination.total, 0);
});

test("origin revocation clears a replaced listing's held quotes before it is listed again", async (t) => {
  const { routes, read } = await originServer(t);
  let now = 0;
  const verifier = new OriginVerifier(() => now, read);
  const catalog = new Catalog();
  catalog.requireOriginControl(verifier);
  const originalLimit = CATALOG_LIMITS.maxEntriesPerPayTo;
  CATALOG_LIMITS.maxEntriesPerPayTo = 1;
  t.after(() => { CATALOG_LIMITS.maxEntriesPerPayTo = originalLimit; });

  routes[DEDICATED] = lists(merchant.address);
  const initial = quote("6000", SCHEME);
  const fresh = quote("900");
  const replacement = quote("7000");
  const replacementUrl = `${origin}/v1/other`;
  const [first, next, otherRoute] = await Promise.all([
    signed(initial), signed(fresh), signed(replacement, false, replacementUrl),
  ]);
  assert.equal((await catalog.recordVerified(first, initial, addr(1), client)).status, "success");

  let resume!: (code: string) => void;
  const lookup = new Promise<string>((resolve) => { resume = resolve; });
  const checking = catalog.recordVerified(next, fresh, addr(2), { request: () => lookup } as never);
  try {
    assert.equal((await catalog.recordVerified(otherRoute, replacement, addr(3), client)).status, "success");
    assert.deepEqual(catalog.list({}).items.map((entry) => entry.resource), [replacementUrl]);

    now += 31_000;
    routes[DEDICATED] = status(410);
    assert.equal((await verifier.check(origin, false, other))?.size, 0);
    assert.equal(catalog.list({}).items.length, 0);

    now += 31_000;
    routes[DEDICATED] = lists(merchant.address);
    await verifier.check(origin);
  } finally {
    resume("0x");
  }
  assert.equal((await checking).status, "success");
  const [entry] = catalog.list({}).items;
  assert.equal(entry?.resource, resource);
  assert.deepEqual(entry?.accepts.map(({ scheme, amount }) => [scheme, amount]), [[EOA_SCHEME, "900"]]);
});

test("dynamic pricing is the merchant's signed opt-in, and a payer can neither add nor strip it", async () => {
  // The route declaration and what it becomes in the 402.
  assert.deepEqual(declareMerchantListing(), { "incentiv-listing": {} });
  assert.deepEqual(declareMerchantListing({ pricing: "dynamic" }), { "incentiv-listing": { info: { pricing: "dynamic" } } });
  const extension = createMerchantListingExtension(merchant.address, (data) => merchant.signTypedData(data), origin);
  for (const declared of [{ info: { pricing: "dynamic" } }, { pricing: "dynamic" }]) {
    assert.deepEqual(extension.enrichDeclaration!(declared, undefined as never), { info: { pricing: "dynamic" } });
  }
  for (const declared of [{}, true, { pricing: "fixed" }, { info: { pricing: "DYNAMIC" } }]) {
    assert.deepEqual(extension.enrichDeclaration!(declared, undefined as never), {}, JSON.stringify(declared));
  }

  const r = quote("6000");
  const dynamic = await signed(r);
  const fixed = await signed(r, false);
  assert.equal(proofOf(dynamic).info.pricing, "dynamic");
  assert.equal(proofOf(fixed).info.pricing, undefined);
  assert.notDeepEqual(Object.keys(proofOf(dynamic).info.signatures), Object.keys(proofOf(fixed).info.signatures), "the marker is signed");

  const record = (p: PaymentPayload) => new Catalog().recordVerified(p, r, addr(1), client);
  const { pricing: _stripped, ...withoutMarker } = proofOf(dynamic).info;
  assert.equal((await record({ ...dynamic, extensions: { ...dynamic.extensions, "incentiv-listing": { info: withoutMarker } } })).status, "rejected");
  assert.equal((await record({ ...fixed, extensions: { ...fixed.extensions, "incentiv-listing": { info: { ...proofOf(fixed).info, pricing: "dynamic" } } } })).status, "rejected");
  const otherQuote = quote("900");
  const wrongQuote = await new Catalog().recordVerified({ ...dynamic, accepted: otherQuote }, otherQuote, addr(1), client);
  assert.equal(wrongQuote.status, "rejected", "the signature is valid only for the quoted amount");
  assert.equal((await record(fixed)).status, "success");

  const catalog = new Catalog();
  assert.equal((await catalog.recordVerified(dynamic, r, addr(1), client)).status, "success");
  const [entry] = catalog.list({}).items;
  assert.ok(isDynamicallyPriced(entry!));
  assert.deepEqual(entry!.extensions!["incentiv-listing"], { info: { pricing: "dynamic" } });
  assert.equal(entry!.accepts[0]!.amount, "6000", "the listing still shows a quote, the last one paid");
});

for (const failure of ["rejection", "timeout"] as const) {
  test(`one signer ${failure} preserves the other payment option's proof`, async () => {
    const unavailable = quote("6000");
    const available = quote("15000", SCHEME);
    let calls = 0;
    let stalledSignal: AbortSignal | undefined;
    const extension = createMerchantListingExtension(merchant.address, async (data, signal) => {
      if (calls++ > 0) return merchant.signTypedData(data);
      if (failure === "rejection") throw new Error("could not sign this option");
      stalledSignal = signal;
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }, origin);
    const declaration = declareMerchantListing({ pricing: "dynamic" })["incentiv-listing"];
    const p = challenge(available, extension.enrichDeclaration!(declaration, undefined as never));
    const requirements = [unavailable, available];
    const proof = await extension.enrichPaymentRequiredResponse!(declaration, {
      requirements, resourceInfo: p.resource!, error: "Payment required",
      paymentRequiredResponse: { x402Version: 2, resource: p.resource!, accepts: requirements, extensions: p.extensions },
    }) as Proof;
    assert.equal(proof?.info.pricing, "dynamic");
    assert.equal(Object.keys(proof.info.signatures).length, 1);
    if (failure === "timeout") assert.ok(stalledSignal?.aborted);

    const payment = { ...p, extensions: { ...p.extensions, "incentiv-listing": proof } };
    const catalog = new Catalog();
    assert.equal((await catalog.recordVerified(payment, available, addr(1), client)).status, "success");
    assert.equal((await catalog.recordVerified({ ...payment, accepted: unavailable }, unavailable, addr(2), client)).status, "rejected");
  });
}

test("a signature received past the signing deadline is left out even if the timeout has not fired", async (t) => {
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const extension = createMerchantListingExtension(merchant.address, async (data) => {
    const signature = await merchant.signTypedData(data);
    elapsed = 2_001;
    return signature;
  }, origin);
  const requirements = [quote("6000")];
  const declaration = declareMerchantListing({ pricing: "dynamic" })["incentiv-listing"];
  const p = challenge(requirements[0]!, extension.enrichDeclaration!(declaration, undefined as never));
  const proof = await extension.enrichPaymentRequiredResponse!(declaration, {
    requirements, resourceInfo: p.resource!, error: "Payment required",
    paymentRequiredResponse: { x402Version: 2, resource: p.resource!, accepts: requirements, extensions: p.extensions },
  });
  assert.equal(proof, undefined);
});

test("unsigned records keep fixed-price versioning even when the payer supplies a dynamic marker", () => {
  const catalog = new Catalog(undefined, () => Date.UTC(2026, 11, 10));
  const expensive = quote("6000");
  const cheaper = quote("900");
  const marker = { info: { pricing: "dynamic" } };

  assert.equal(catalog.record(challenge(expensive, marker), expensive, undefined, addr(1)).status, "success");
  const second = catalog.record(challenge(cheaper, marker), cheaper, undefined, addr(2));
  assert.equal(second.rejectedReason, "another version of this listing has more recent payments");
  const [entry] = catalog.list({}).items;
  assert.equal(isDynamicallyPriced(entry!), false);
  assert.equal(entry!.accepts[0]!.amount, expensive.amount);
});

test("two differently priced payments on a dynamic route settle and update one listing, also after a reload", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-dynamic-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, "catalog.json");
  const confirmed = async () => new Set([merchant.address.toLowerCase()]);
  const open = () => {
    const catalog = new Catalog(path);
    catalog.requireOriginControl(new OriginVerifier(undefined, confirmed));
    return catalog;
  };
  const settleThrough = async (catalog: Catalog) => {
    const made = createFacilitatorApp({ discovery: true, catalog, config: { ...MAINNET, rpcUrl: "http://127.0.0.1:9" }, log: () => {} });
    const settled = (r: PaymentRequirements) => ({ success: true, payer: addr(7), transaction: "0x01", network: NETWORK, amount: r.amount });
    made.eoaScheme.settle = async (_p, r) => settled(r) as never;
    made.scheme.settle = async (_p, r) => settled(r) as never;
    // The listing check reads the merchant's code through the facilitator's client.
    made.catalog!.recordVerified = ((original) => (p, r, payer) => original.call(made.catalog, p, r, payer, client))(made.catalog!.recordVerified);
    const server = made.app.listen(0);
    await new Promise<void>((ok) => server.once("listening", () => ok()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const settle = async (r: PaymentRequirements, dynamic = true) => {
      const response = await fetch(`${base}/settle`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ paymentPayload: await signed(r, dynamic), paymentRequirements: r }),
      });
      const body = await response.json() as { success: boolean; amount?: string };
      const bazaarStatus = (JSON.parse(Buffer.from(response.headers.get("extension-responses") ?? "", "base64").toString()) as { bazaar: { status: string; rejectedReason?: string } }).bazaar;
      return { ...body, bazaar: bazaarStatus };
    };
    return { settle, close: () => { made.close(); return new Promise<void>((ok) => server.close(() => ok())); } };
  };
  const listed = (catalog: Catalog) => catalog.list({}).items;

  const first = open();
  let facilitator = await settleThrough(first);
  try {
    // One minute of audio, then two and a half, paid with each scheme: each settles at its own quote.
    const oneMinute = await facilitator.settle(quote("6000"));
    const longer = await facilitator.settle(quote("15000", SCHEME));
    assert.deepEqual([oneMinute.success, oneMinute.amount, oneMinute.bazaar.status], [true, "6000", "success"]);
    assert.deepEqual([longer.success, longer.amount, longer.bazaar.status], [true, "15000", "success"]);
    const items = listed(first);
    assert.equal(items.length, 1, "one listing for the route");
    assert.ok(isDynamicallyPriced(items[0]!));
    // Both schemes stay discoverable, each with the quote it last settled at.
    assert.deepEqual(items[0]!.accepts.map(({ scheme, amount }) => [scheme, amount]), [[SCHEME, "15000"], [EOA_SCHEME, "6000"]]);
    assert.equal(first.list({ scheme: EOA_SCHEME }).items.length, 1);
    assert.equal(first.list({ scheme: SCHEME }).items.length, 1);
  } finally {
    await facilitator.close();
  }
  first.flush();

  const reloaded = open();
  await reloaded.refreshOriginProofs();
  assert.equal(listed(reloaded).length, 1);
  facilitator = await settleThrough(reloaded);
  try {
    const shorter = await facilitator.settle(quote("900"));
    assert.deepEqual([shorter.success, shorter.amount, shorter.bazaar.status], [true, "900", "success"], "the amount alone does not start a new version");
    const items = listed(reloaded);
    assert.equal(items.length, 1);
    assert.deepEqual(items[0]!.accepts.map(({ scheme, amount }) => [scheme, amount]), [[EOA_SCHEME, "900"], [SCHEME, "15000"]]);
  } finally {
    await facilitator.close();
  }
});

test("a slower listing check cannot replace a newer settled quote", async () => {
  const catalog = new Catalog();
  const older = quote("6000");
  const newer = quote("15000");
  const [first, second] = await Promise.all([signed(older), signed(newer)]);
  let releaseLookup!: (code: string) => void;
  const lookup = new Promise<string>((resolve) => { releaseLookup = resolve; });

  const slow = catalog.recordVerified(first, older, addr(1), { request: () => lookup } as never);
  try {
    assert.equal((await catalog.recordVerified(second, newer, addr(2), client)).status, "success");
  } finally {
    releaseLookup("0x");
  }
  assert.equal((await slow).status, "success");
  assert.equal(catalog.list({}).items[0]!.accepts[0]!.amount, newer.amount);
});

test("admission restores the last quotes paid while a dynamic listing waited, including across a restart", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-dynamic-waiting-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, "catalog.json");
  const catalog = new Catalog(path);
  catalog.requireMerchantAuthorization();
  const incumbent = quote("10000");
  for (let i = 0; i < CATALOG_LIMITS.maxEntriesPerPayTo; i++) {
    const listing = await signed(incumbent, false, `${origin}/routes/${i}`);
    assert.equal((await catalog.recordVerified(listing, incumbent, addr(i + 1), client)).status, "success");
  }

  for (const requirements of [quote("1500"), quote("2500", SCHEME)]) {
    const result = await catalog.recordVerified(await signed(requirements), requirements, addr(999), client);
    assert.equal(result.rejectedReason, "no room for this payTo");
  }
  catalog.flush();

  const reopened = new Catalog(path);
  const finalQuote = quote("7000");
  assert.equal((await reopened.recordVerified(await signed(finalQuote), finalQuote, addr(999), client)).status, "success");
  const admitted = reopened.list({ scheme: SCHEME }).items.find((entry) => entry.resource === resource);
  assert.ok(admitted, "the scheme paid while waiting is discoverable as soon as the listing is admitted");
  assert.deepEqual(admitted.accepts.map(({ scheme, amount }) => [scheme, amount]), [[EOA_SCHEME, "7000"], [SCHEME, "2500"]]);

  reopened.flush();
  const saved = new Catalog(path).list({ scheme: SCHEME }).items.find((entry) => entry.resource === resource);
  assert.deepEqual(saved, admitted);
});

test("a fixed-price route still treats another amount as a competing version", async () => {
  const catalog = new Catalog();
  for (let i = 0; i < 3; i++) assert.equal((await catalog.recordVerified(await signed(quote("6000"), false), quote("6000"), addr(10 + i), client)).status, "success");
  const cheaper = await catalog.recordVerified(await signed(quote("900"), false), quote("900"), addr(20), client);
  assert.equal(cheaper.rejectedReason, "another version of this listing has more recent payments");
  assert.equal(catalog.list({}).items[0]!.accepts[0]!.amount, "6000");
});

test("a duration-priced route through x402 middleware: each 402 quotes its own amount and the paid echo is accepted", async (t) => {
  const resourceServer = new x402ResourceServer({
    getSupported: async () => ({
      kinds: [EOA_SCHEME, SCHEME].map((scheme) => ({ x402Version: 2, scheme, network: NETWORK })),
      extensions: ["bazaar", "incentiv-listing"],
      signers: {},
    }),
    verify: async () => ({ isValid: true }),
    settle: async () => ({ success: true, transaction: `0x${"11".repeat(32)}`, network: NETWORK }),
  });
  resourceServer.register(NETWORK, new IncentivEoaTxScheme());
  resourceServer.register(NETWORK, new IncentivUserOpScheme());
  resourceServer.registerExtension(bazaarResourceServerExtension);
  resourceServer.registerExtension(createMerchantListingExtension(merchant.address, (data) => merchant.signTypedData(data), origin));
  const app = express();
  app.use(express.json());
  // $0.0001 per second of audio; a real route measures the audio before it quotes.
  const seconds = (context: { adapter: { getBody?(): unknown } }) => Number((context.adapter.getBody?.() as { seconds?: number })?.seconds ?? 0);
  app.use(paymentMiddleware({
    "POST /v1/transcribe": {
      resource,
      accepts: [EOA_SCHEME, SCHEME].map((scheme) => ({
        scheme, network: NETWORK, payTo: merchant.address, maxTimeoutSeconds: 120,
        price: (context) => `$${(seconds(context) * 0.0001).toFixed(4)}`,
      })),
      description: "Speech to text at $0.006 per minute of audio, billed per second",
      extensions: {
        ...declareDiscoveryExtension({ bodyType: "json", input: { seconds: 60 }, output: { example: { text: "Hello" } } }),
        ...declareMerchantListing({ pricing: "dynamic" }),
      },
    },
  }, resourceServer));
  app.post("/v1/transcribe", (_req, res) => { res.json({ text: "Hello" }); });
  const server = app.listen(0);
  await new Promise<void>((ok) => server.once("listening", () => ok()));
  t.after(() => new Promise<void>((ok) => server.close(() => ok())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/transcribe`;

  const catalog = new Catalog();
  for (const [duration, amount, buyer] of [["60", "6000", addr(1)], ["150", "15000", addr(2)]] as const) {
    const body = JSON.stringify({ seconds: Number(duration) });
    const headers = { "content-type": "application/json" };
    const prompt = await fetch(base, { method: "POST", headers, body });
    assert.equal(prompt.status, 402);
    const required = decodePaymentRequiredHeader(prompt.headers.get("payment-required")!);
    await prompt.text();
    assert.deepEqual(required.accepts.map((a) => a.amount), [amount, amount]);
    const proof = required.extensions!["incentiv-listing"] as Proof;
    assert.equal(proof.info.pricing, "dynamic");
    assert.equal(Object.keys(proof.info.signatures).length, 2);
    const payment = { x402Version: 2, accepted: required.accepts[0]!, resource: required.resource, extensions: required.extensions, payload: {} };
    const paid = await fetch(base, {
      method: "POST", body, headers: { ...headers, "payment-signature": encodePaymentSignatureHeader(payment) },
    });
    assert.equal(paid.status, 200, await paid.text());
    assert.equal((await catalog.recordVerified(payment as PaymentPayload, required.accepts[0]!, buyer, client)).status, "success", `${duration} s`);
  }
  const items = catalog.list({}).items;
  assert.equal(items.length, 1);
  assert.equal(items[0]!.resource, resource);
  assert.equal(items[0]!.accepts[0]!.amount, "15000");
  assert.ok(isDynamicallyPriced(items[0]!));
});

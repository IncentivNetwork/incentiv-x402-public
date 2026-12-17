import assert from "node:assert/strict";
import test from "node:test";
import { bazaarResourceServerExtension, declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { Catalog } from "../src/facilitator/catalog.js";
import { MAINNET, SCHEME } from "../src/constants.js";

const req = { scheme: "incentiv-eoa-tx", network: "eip155:24101" as const, asset: "0x16e43840d8D79896A389a3De85aB0B0210C05685", amount: "10000", payTo: "0x832166144c59Ed3524878441fa67F91615d2133B", maxTimeoutSeconds: 120, extra: {} };
// The resource server's Bazaar extension adds the HTTP method when it enriches the declaration; do the same here.
const ext = declareDiscoveryExtension({ output: { example: { ok: true } } });
(ext.bazaar as unknown as { info: { input: Record<string, unknown> } }).info.input.method = "GET";
const payload = (over: Record<string, unknown> = {}) => ({
  x402Version: 2,
  resource: { url: "https://api.example.com/weather", description: "Weather", mimeType: "application/json", serviceName: "Weather", tags: ["weather"] },
  accepted: req,
  payload: {},
  extensions: ext,
  ...over,
});

test("a settled payment that declared discovery info is cataloged and listed", () => {
  const c = new Catalog();
  assert.equal(c.record(payload() as never, req).status, "success");
  const list = c.list({});
  assert.equal(list.pagination.total, 1);
  assert.equal(list.items[0]!.resource, "https://api.example.com/weather");
  assert.equal(list.items[0]!.accepts[0]!.payTo, req.payTo);
  assert.equal(list.items[0]!.serviceName, "Weather");
});

test("a listing preserves the upfront flow for both schemes", () => {
  const catalog = new Catalog();
  const eoa = { ...req, extra: { paymentFlow: "upfront", unrelated: true } };
  const userOp = { ...eoa, scheme: SCHEME, extra: { ...eoa.extra, entryPoint: MAINNET.entryPoint } };
  for (const requirements of [eoa, userOp]) {
    assert.equal(catalog.record(payload({ accepted: requirements }) as never, requirements).status, "success");
  }
  const listing = catalog.list({}).items[0]!;
  assert.equal(catalog.list({}).pagination.total, 1);
  assert.deepEqual(
    Object.fromEntries(listing.accepts.map(({ scheme, extra }) => [scheme, extra])),
    {
      [eoa.scheme]: { paymentFlow: "upfront" },
      [userOp.scheme]: { paymentFlow: "upfront", entryPoint: MAINNET.entryPoint },
    },
  );
});

test("without discovery info nothing is cataloged", () => {
  const c = new Catalog();
  const r = c.record(payload({ extensions: undefined }) as never, req);
  assert.equal(r.status, "rejected");
  assert.equal(c.list({}).pagination.total, 0);
});

test("filters by payTo, scheme and network, and pages", () => {
  const c = new Catalog();
  c.record(payload() as never, req);
  c.record(payload({ resource: { url: "https://api.example.com/other" } }) as never, { ...req, payTo: "0x000000000000000000000000000000000000dEaD" });
  assert.equal(c.list({ payTo: req.payTo }).items.length, 1);
  assert.equal(c.list({ scheme: "nope" }).items.length, 0);
  assert.equal(c.list({ network: "eip155:24101" }).items.length, 2);
  const page = c.list({ limit: 1, offset: 1 });
  assert.equal(page.items.length, 1);
  assert.equal(page.pagination.total, 2);
});

test("pages are whole numbers: fractional, NaN and infinite bounds are normalized, and at most 100 come back", () => {
  const c = new Catalog();
  for (let i = 0; i < 150; i++) {
    const payTo = `0x${(0xb000 + i).toString(16).padStart(40, "0")}`;
    const r = c.record(payload({ resource: { url: `https://api.d${i}.example/weather`, description: "Weather" } }) as never, { ...req, payTo });
    assert.equal(r.status, "success");
  }
  const search = (limit: number | undefined) => c.search({ query: "", limit });
  const list = (limit: number | undefined, offset?: number) => c.list({ limit, offset });

  assert.deepEqual([search(1.5).resources.length, search(1.5).partialResults], [1, true]);
  assert.deepEqual([search(NaN).resources.length, search(NaN).partialResults], [20, true]);
  assert.deepEqual([search(Infinity).resources.length, search(Infinity).partialResults], [100, true]);
  assert.deepEqual([search(1_000).resources.length, search(1_000).partialResults], [100, true]);
  assert.deepEqual([search(-Infinity).resources.length, search(-Infinity).partialResults], [1, true]);

  assert.deepEqual([list(1.5).items.length, list(1.5).pagination.limit], [1, 1]);
  assert.deepEqual([list(NaN).items.length, list(NaN).pagination.limit], [20, 20]);
  assert.deepEqual([list(1_000).items.length, list(1_000).pagination.limit], [100, 100]);
  assert.deepEqual([list(Infinity).items.length, list(Infinity).pagination.limit], [100, 100]);
  assert.deepEqual(list(10, 2.7).pagination, { limit: 10, offset: 2, total: 150 });
  assert.deepEqual(list(10, 2.7).items, list(10, 2).items);
  assert.deepEqual(list(10, NaN).items, list(10, 0).items);
  const beyond = list(10, Infinity);
  assert.deepEqual([beyond.items.length, beyond.pagination.offset], [0, Number.MAX_SAFE_INTEGER]);
  assert.equal(JSON.parse(JSON.stringify(beyond)).pagination.offset, Number.MAX_SAFE_INTEGER);
});

test("search matches words across url, description, name and tags", () => {
  const c = new Catalog();
  c.record(payload() as never, req);
  assert.equal(c.search({ query: "weather" }).resources.length, 1);
  assert.equal(c.search({ query: "WEATHER api" }).resources.length, 1);
  assert.equal(c.search({ query: "weather nothing" }).resources.length, 0);
  assert.equal(c.search({ query: "" }).resources.length, 1);
});

test("the Bazaar server extension is the one from the stock package", () => {
  assert.equal(typeof bazaarResourceServerExtension, "object");
});

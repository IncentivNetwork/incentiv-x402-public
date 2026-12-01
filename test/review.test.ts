import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse, sep } from "node:path";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { x402ResourceServer } from "@x402/core/server";
import { paymentMiddleware } from "@x402/express";
import { declareDiscoveryExtension } from "@x402/extensions/bazaar";
import express from "express";
import type { AddressInfo } from "node:net";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { RateLimit } from "../src/facilitator/app.js";
import { Catalog } from "../src/facilitator/catalog.js";
import { CLAIM_TTL_MS, FileStore, MemoryStore, NONCE_USED_GRACE_MS, RESULT_TTL_MS, type SettledStore } from "../src/facilitator/store.js";
import { EOA_SCHEME, IncentivEoaTxFacilitatorScheme, IncentivEoaTxScheme, IncentivUserOpFacilitatorScheme, IncentivUserOpScheme, MAINNET, NETWORK, SCHEME } from "../src/index.js";
import { deadlineMarker } from "../src/eoa.js";
import { opFromWire, transferCall } from "../src/userop.js";
import { stripSettlementClaims } from "../scripts/strip-settlement-claims.js";

const usdc = MAINNET.usdc;
const merchant = "0x832166144c59Ed3524878441fa67F91615d2133B";

test("upfront settlement keeps pending payments out of Express handlers", async () => {
  const handled: string[] = [];
  let settled = false;
  const resource = new x402ResourceServer({
    getSupported: async () => ({
      kinds: [EOA_SCHEME, SCHEME].map((scheme) => ({ x402Version: 2, scheme, network: NETWORK })),
      extensions: [],
      signers: {},
    }),
    verify: async () => ({ isValid: true }),
    settle: async () => settled
      ? { success: true, transaction: `0x${"11".repeat(32)}`, network: NETWORK }
      : { success: false, errorReason: "settle_timeout", transaction: "", network: NETWORK },
  });
  resource.register(NETWORK, new IncentivEoaTxScheme());
  resource.register(NETWORK, new IncentivUserOpScheme());

  const app = express();
  const accepts = (scheme: string) => ({
    scheme, network: NETWORK, payTo: merchant, price: "$0.01", extra: { paymentFlow: "upfront" },
  });
  app.use(paymentMiddleware({
    "GET /eoa": { accepts: accepts(EOA_SCHEME) },
    "GET /userop": { accepts: accepts(SCHEME) },
  }, resource));
  app.get(["/eoa", "/userop"], (req, res) => {
    handled.push(req.path);
    res.json({ paid: true });
  });
  const listener = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>((resolve, reject) => {
      listener.once("listening", resolve);
      listener.once("error", reject);
    });
    const base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
    for (const route of ["/eoa", "/userop"]) {
      const url = base + route;
      const prompt = await fetch(url);
      assert.equal(prompt.status, 402);
      const { accepts: [accepted] } = decodePaymentRequiredHeader(prompt.headers.get("payment-required")!);
      assert.ok(accepted);
      assert.equal(accepted.extra.paymentFlow, "upfront");
      await prompt.text();
      const headers = { "payment-signature": encodePaymentSignatureHeader({ x402Version: 2, accepted, payload: {} }) };
      settled = false;
      const pending = await fetch(url, { headers });
      assert.equal(pending.status, 402);
      await pending.text();
      assert.ok(!handled.includes(route));
      settled = true;
      const paid = await fetch(url, { headers });
      assert.equal(paid.status, 200);
      assert.deepEqual(await paid.json(), { paid: true });
      assert.equal(handled.filter((path) => path === route).length, 1);
    }
  } finally {
    listener.close();
  }
});

test("opFromWire rejects odd-length hex and quantities that do not fit the EntryPoint's packing", () => {
  const good = {
    sender: merchant, nonce: "0x1", callData: "0x1234", callGasLimit: "0x100", verificationGasLimit: "0x100",
    preVerificationGas: "0x100", maxFeePerGas: "0x100", maxPriorityFeePerGas: "0x1", signature: "0x",
  };
  opFromWire(good);
  assert.throws(() => opFromWire({ ...good, callData: "0x123" }), /even-length/);
  assert.throws(() => opFromWire({ ...good, signature: "0xabc" }), /even-length/);
  assert.throws(() => opFromWire({ ...good, callGasLimit: `0x${"f".repeat(40)}` }), /128 bits/);
  assert.throws(() => opFromWire({ ...good, maxFeePerGas: `0x1${"0".repeat(32)}` }), /128 bits/);
  opFromWire({ ...good, nonce: `0x${"f".repeat(64)}`, preVerificationGas: `0x${"f".repeat(64)}` });
  assert.throws(() => opFromWire({ ...good, nonce: `0x1${"0".repeat(64)}` }), /quantity|256 bits/);
});

test("the rate limiter drops expired windows and refuses a non-numeric limit", () => {
  const rl = new RateLimit(2, 1_000);
  assert.ok(rl.allow("a", 0) && rl.allow("a", 0));
  assert.equal(rl.allow("a", 0), false);
  for (let i = 0; i < 100; i++) rl.allow(`ip${i}`, 10);
  assert.equal(rl.size, 101);
  rl.allow("late", 5_000);
  assert.equal(rl.size, 1);
  assert.throws(() => new RateLimit(Number("abc")), /positive integer/);
});

test("a payment to another address cannot replace a merchant's discovery listing", () => {
  const c = new Catalog();
  const ext = declareDiscoveryExtension({ output: { example: { ok: true } } });
  (ext.bazaar as unknown as { info: { input: Record<string, unknown> } }).info.input.method = "GET";
  const req = (payTo: string) => ({ scheme: "incentiv-eoa-tx", network: "eip155:24101" as const, asset: usdc, amount: "1", payTo, maxTimeoutSeconds: 120, extra: {} });
  const payload = (payTo: string) => ({ x402Version: 2, resource: { url: "https://victim.example/weather" }, accepted: req(payTo), payload: {}, extensions: ext });
  c.record(payload(merchant) as never, req(merchant));
  const attacker = "0x000000000000000000000000000000000000dEaD";
  c.record(payload(attacker) as never, req(attacker));
  const listed = c.list({}).items;
  assert.equal(listed.length, 2);
  assert.ok(listed.some((e) => e.accepts[0]!.payTo === merchant), "the merchant's entry was replaced");
  c.record(payload(merchant) as never, req(merchant));
  assert.equal(c.list({}).items.length, 2, "the same merchant updates its own entry");
});

test("claims: a result clears the claim, release drops it, and the file store keeps both across restarts", () => {
  const m = new MemoryStore();
  m.claim("0xAB");
  assert.ok(m.isClaimed("0xab"));
  m.release("0xab");
  assert.equal(m.isClaimed("0xab"), false);
  m.claim("0xcd");
  m.set("0xcd", { success: true, transaction: "0x1", network: "eip155:24101" });
  assert.equal(m.isClaimed("0xcd"), false);
  assert.equal(m.get("0xCD")?.success, true);

  const dir = mkdtempSync(join(tmpdir(), "x402-store-"));
  const f = new FileStore(join(dir, "s.json"));
  f.claim("0x01");
  f.set("0x02", { success: true, transaction: "0x2", network: "eip155:24101" });
  const again = new FileStore(join(dir, "s.json"));
  assert.ok(again.isClaimed("0x01"));
  assert.equal(again.get("0x02")?.transaction, "0x2");
  // The earlier on-disk format, a bare map of results, still loads.
  writeFileSync(join(dir, "old.json"), JSON.stringify({ "0x03": { success: true, transaction: "0x3", network: "eip155:24101" } }));
  assert.equal(new FileStore(join(dir, "old.json")).get("0x03")?.transaction, "0x3");
  assert.ok(readFileSync(join(dir, "s.json"), "utf8").includes("claims"));
});

test("requirements without a numeric maxTimeoutSeconds are refused before any deadline arithmetic", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const raw = await owner.signTransaction({
    type: "eip1559", chainId: MAINNET.chainId, to: usdc, value: 0n, data: transferCall(usdc, merchant, 10_000n).data, nonce: 0, gas: 60_000n,
    maxFeePerGas: 48_000_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n,
    accessList: [{ address: deadlineMarker(Math.floor(Date.now() / 1000) + 10 * 365 * 86_400), storageKeys: [] }],
  });
  for (const maxTimeoutSeconds of [undefined, "120", 0, 1.5]) {
    const eoaReq = { scheme: "incentiv-eoa-tx", network: "eip155:24101", asset: usdc, amount: "10000", payTo: merchant, maxTimeoutSeconds, extra: {} };
    const v = await new IncentivEoaTxFacilitatorScheme().verify({ x402Version: 2, accepted: eoaReq, payload: { signedTransaction: raw } } as never, eoaReq as never);
    assert.equal(v.invalidReason, "invalid_payment_requirements", `eoa, maxTimeoutSeconds=${maxTimeoutSeconds}`);
    const opReq = { ...eoaReq, scheme: "incentiv-userop", extra: { entryPoint: MAINNET.entryPoint } };
    const u = await new IncentivUserOpFacilitatorScheme().verify({ x402Version: 2, accepted: opReq, payload: {} } as never, opReq as never);
    assert.equal(u.invalidReason, "invalid_payment_requirements", `userop, maxTimeoutSeconds=${maxTimeoutSeconds}`);
  }
});

test("legacy claims migrate to the submission lifetime, and the earlier list format still loads", () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-claims-"));
  const path = join(dir, "s.json");
  writeFileSync(path, JSON.stringify({ settled: {}, claims: {
    "0xold": Date.now() - RESULT_TTL_MS - 60_000,
    "0xlate": Date.now() - 2 * 3_600_000,
    "0xnew": Date.now() - 60_000,
  } }));
  const s = new FileStore(path);
  assert.equal(s.isClaimed("0xold"), false, "a stale claim is dropped on load");
  assert.ok(s.isSubmitted("0xlate"), "the legacy claim can recover a late receipt");
  assert.ok(s.isClaimed("0xnew"));
  writeFileSync(path, JSON.stringify({ settled: {}, claims: ["0xlisted"] }));
  assert.ok(new FileStore(path).isClaimed("0xlisted"), "a claim from the list format counts as claimed now");
});

test("a resubmission keeps the original claim lifetime", () => {
  const store = new MemoryStore();
  const now = Date.now;
  const submittedAt = now();
  try {
    Date.now = () => submittedAt;
    store.claimForSubmission("0xaa");
    Date.now = () => submittedAt + RESULT_TTL_MS - 1;
    store.claimForSubmission("0xaa");
    assert.ok(store.isClaimed("0xaa"));
    Date.now = () => submittedAt + RESULT_TTL_MS;
    assert.equal(store.isClaimed("0xaa"), false);
  } finally {
    Date.now = now;
  }
});

test("a failed nonce reset starts fresh grace after reopening the file store", () => {
  class FailingFileStore extends FileStore {
    fail = false;
    protected override save(hash?: string) {
      if (this.fail) throw new Error("write failed");
      super.save(hash);
    }
  }
  const dir = mkdtempSync(join(tmpdir(), "x402-observed-nonce-"));
  try {
    const path = join(dir, "s.json");
    const hash = "0xaa";
    const now = Date.now();
    const store = new FailingFileStore(path);
    store.claimForSubmission(hash);
    store.nonceUsedPastGrace(hash, true, now - NONCE_USED_GRACE_MS);
    store.fail = true;
    assert.throws(() => store.nonceUsedPastGrace(hash, false, now), /write failed/);
    assert.ok(readFileSync(path, "utf8").includes(`"submitted":${now - NONCE_USED_GRACE_MS}`));

    const reopened = new FileStore(path);
    const nextObservation = now + 1;
    assert.ok(reopened.isSubmitted(hash));
    assert.equal(reopened.nonceUsedPastGrace(hash, true, nextObservation), false);
    assert.equal(reopened.nonceUsedPastGrace(hash, true, nextObservation + NONCE_USED_GRACE_MS - 1), false);
    assert.equal(reopened.nonceUsedPastGrace(hash, true, nextObservation + NONCE_USED_GRACE_MS), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed nonce reset cannot restore an expired grace observation", () => {
  class FailingStore extends MemoryStore {
    fail = false;
    protected override save() {
      if (this.fail) throw new Error("write failed");
    }
  }
  const store = new FailingStore();
  const hash = "0xaa";
  const now = Date.now();
  store.claimForSubmission(hash);
  store.nonceUsedPastGrace(hash, true, now - NONCE_USED_GRACE_MS);
  store.fail = true;
  assert.throws(() => store.nonceUsedPastGrace(hash, false, now), /write failed/);
  assert.throws(() => store.nonceUsedPastGrace(hash, true, now + 1), /write failed/);
  store.fail = false;
  assert.equal(store.nonceUsedPastGrace(hash, true, now + 1), false);
  assert.equal(store.nonceUsedPastGrace(hash, true, now + NONCE_USED_GRACE_MS), false);
  assert.equal(store.nonceUsedPastGrace(hash, true, now + 1 + NONCE_USED_GRACE_MS), true);
});

test("custom stores declare their submission recovery capabilities", () => {
  const store = new MemoryStore();
  const legacy = {
    get: store.get.bind(store), set: store.set.bind(store), claim: store.claim.bind(store),
    isClaimed: store.isClaimed.bind(store), release: store.release.bind(store),
  };
  assert.throws(() => new IncentivEoaTxFacilitatorScheme({ store: legacy as SettledStore }), /submission claims/);
  assert.throws(() => new IncentivUserOpFacilitatorScheme({ store: legacy as SettledStore }), /submission claims/);
  const custom: SettledStore = {
    ...legacy,
    claimForSubmission: store.claimForSubmission.bind(store),
    isSubmitted: store.isSubmitted.bind(store),
    nonceUsedPastGrace: store.nonceUsedPastGrace.bind(store),
  };
  assert.doesNotThrow(() => new IncentivEoaTxFacilitatorScheme({ store: custom }));
  assert.doesNotThrow(() => new IncentivUserOpFacilitatorScheme({ store: custom }));
});

test("a catalog file saved before the key held network and payTo loses those entries and keeps the rest", () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-catalog-"));
  const path = join(dir, "catalog.json");
  const accepts = [{ scheme: "incentiv-eoa-tx", network: "eip155:24101", asset: usdc, amount: "10000", payTo: merchant, maxTimeoutSeconds: 120, extra: {} }];
  const entry = { resource: "https://api.example.com/weather", type: "http", x402Version: 2, accepts, lastUpdated: "2026-11-19T00:00:00.000Z" };
  writeFileSync(path, JSON.stringify({
    "GET https://api.example.com/weather": entry,
    [`GET https://api.example.com/other eip155:24101 ${merchant.toLowerCase()}`]: { ...entry, resource: "https://api.example.com/other" },
  }));
  const c = new Catalog(path, () => Date.parse("2026-11-19T01:00:00Z"));
  assert.deepEqual(c.list({}).items.map((e) => e.resource), ["https://api.example.com/other"]);
  assert.equal(Object.keys(JSON.parse(readFileSync(path, "utf8"))).length, 1, "the cleaned file is saved");
});

/** Writes a snapshot on every save, so each write replaces the file and syncs its directory as a first write does. */
class SnapshotStore extends FileStore {
  protected override save() {
    super.save();
  }
}

test("FileStore reports unexpected directory fsync errors and tolerates unsupported fsync", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-directory-sync-"));
  const sync = fs.fsyncSync;
  let code = "EINVAL";
  fs.fsyncSync = (fd) => {
    if (fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error(code), { code });
    sync(fd);
  };
  syncBuiltinESMExports();
  try {
    const store = new SnapshotStore(join(dir, "settled.json"));
    // The directories above are synced on the first write, so the failures below come after the file is replaced.
    store.claimForSubmission("0x00");
    code = "EIO";
    assert.throws(() => store.claimForSubmission("0xaa"), { code: "EIO", message: `cannot sync directory ${dir}: EIO` });
    assert.equal(store.isClaimed("0xaa"), false);
    code = "EINVAL";
    // The failed write replaced the file before its directory sync, so a restart reads whatever is left there.
    assert.equal(new FileStore(join(dir, "settled.json")).isClaimed("0xaa"), false, "a restart finds the failed claim");
    store.claimForSubmission("0xaa");
    assert.equal(store.isClaimed("0xaa"), true);
    for (const unsupported of ["ENOTSUP", "EOPNOTSUPP", "ENOSYS"]) {
      code = unsupported;
      const hash = `0x${unsupported.toLowerCase()}`;
      store.claimForSubmission(hash);
      assert.equal(store.isClaimed(hash), true, unsupported);
    }
    store.claimForSubmission("0xbb");
    store.claimForSubmission("0xcc");
    code = "EIO";
    assert.throws(() => store.set("0xaa", { success: true } as never), { code: "EIO" });
    assert.equal(store.get("0xaa"), undefined);
    assert.equal(store.isClaimed("0xaa"), true);
    assert.throws(() => store.set("0xbb", { success: false } as never), { code: "EIO" });
    code = "EINVAL";
    assert.equal(new FileStore(join(dir, "settled.json")).get("0xbb"), undefined, "a restart finds the failed result");
    code = "EIO";
    assert.throws(() => store.release("0xcc"), { code: "EIO" });
    code = "EINVAL";
    assert.equal(new FileStore(join(dir, "settled.json")).isClaimed("0xcc"), true, "a restart misses the claim");
  } finally {
    fs.fsyncSync = sync;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FileStore recovers complete journal updates, discards a torn tail and compacts", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-journal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  const result = { success: true, transaction: "0x1", network: "eip155:24101" } as const;
  writeFileSync(path, JSON.stringify({ "0xlegacy": result }));
  let store = new FileStore(path);
  store.claimForSubmission("0xactive");
  store.set("0xreported", result);
  const journal = readFileSync(path, "utf8");
  assert.ok(journal.includes('{"hash":"0xreported","result":'));
  writeFileSync(path, journal + '{"hash":"0xtorn","claimedAt":');
  store = new FileStore(path);
  assert.equal(store.isSubmitted("0xactive"), true);
  assert.deepEqual(store.get("0xreported"), result);
  assert.equal(store.isClaimed("0xtorn"), false);
  store.release("0xactive");
  assert.ok(!readFileSync(path, "utf8").includes("0xtorn"));

  const file = readFileSync(path, "utf8");
  writeFileSync(path, file + '{"hash":"0xunused"}\n'.repeat(1_024));
  store = new FileStore(path);
  store.claim("0xnew");
  assert.equal(readFileSync(path, "utf8").trimEnd().split("\n").length, 2);
  const compacted = readFileSync(path, "utf8");
  store.claim("0xafter");
  const appended = readFileSync(path, "utf8");
  assert.ok(appended.startsWith(compacted), "the next update appends to the compacted snapshot");
  assert.equal(appended.trimEnd().split("\n").length, 3);
  const reopened = new FileStore(path);
  assert.deepEqual(reopened.get("0xlegacy"), result);
  assert.deepEqual(reopened.get("0xreported"), result);
  assert.equal(reopened.isClaimed("0xactive"), false);
  assert.equal(reopened.isClaimed("0xnew"), true);
  assert.equal(reopened.isClaimed("0xafter"), true);
});

test("reopening a journal after a clock correction bounds the submission claim lifetime", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-journal-clock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: now + 60_000 });
  const store = new FileStore(path);
  store.claim("0xbase");
  store.claimForSubmission("0xlater");
  t.mock.timers.setTime(now);
  const reopened = new FileStore(path);
  assert.equal(reopened.isSubmitted("0xlater"), true);
  t.mock.timers.tick(RESULT_TTL_MS);
  assert.equal(reopened.isClaimed("0xlater"), false);
});

test("an expired claim dropped by a later append stays gone after the clock moves back", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-journal-pruned-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const store = new FileStore(path);
  store.claim("0xbase");
  store.claimForSubmission("0xexpired");
  const earlier = readFileSync(path, "utf8");
  t.mock.timers.setTime(now + RESULT_TTL_MS);
  assert.equal(store.isClaimed("0xexpired"), false);
  store.claimForSubmission("0xlater");
  const appended = readFileSync(path, "utf8");
  assert.ok(appended.startsWith(earlier), "pruning appends an update in place");
  assert.deepEqual(JSON.parse(appended.slice(earlier.length)).prunedClaims, ["0xbase", "0xexpired"]);
  t.mock.timers.setTime(now + RESULT_TTL_MS - 60_000);
  const reopened = new FileStore(path);
  assert.equal(reopened.isClaimed("0xexpired"), false);
  assert.equal(reopened.isSubmitted("0xlater"), true);
});

test("a claim lifetime capped after a clock correction stays capped across another restart", (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  for (const appended of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), "x402-journal-persisted-clock-cap-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "settled.json");
    t.mock.timers.setTime(now + 60_000);
    const initial = new FileStore(path);
    if (appended) initial.claim("0xbase");
    initial.claimForSubmission("0xactive");
    t.mock.timers.setTime(now);
    const corrected = new FileStore(path);
    assert.equal(corrected.isSubmitted("0xactive"), true);
    corrected.claim("0xother");
    const snapshot = JSON.parse(readFileSync(path, "utf8").split("\n")[1]);
    assert.equal(snapshot.claims["0xactive"], now + RESULT_TTL_MS - CLAIM_TTL_MS);
    t.mock.timers.setTime(now + RESULT_TTL_MS + 1);
    assert.equal(corrected.isClaimed("0xactive"), false);
    assert.equal(new FileStore(path).isClaimed("0xactive"), false, "the original longer lifetime cannot return");
  }
});

test("a new claim for a hash whose expired claim was journaled as removed survives a restart", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-journal-reclaimed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const store = new FileStore(path);
  store.claim("0xbase");
  store.claimForSubmission("0xreclaimed");
  t.mock.timers.setTime(now + RESULT_TTL_MS);
  store.claimForSubmission("0xother");
  store.claimForSubmission("0xreclaimed");
  store.claimForSubmission("0xlater");
  assert.equal(new FileStore(path).isSubmitted("0xreclaimed"), true);
});

test("expired results stay removed after a clock correction without rewriting the journal", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-journal-pruned-results-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const store = new FileStore(path);
  const result = { success: true, transaction: "0x1", network: "eip155:24101" } as const;
  store.set("0xexpired", result);
  store.set("0xrenewed", result);
  const before = readFileSync(path, "utf8");
  t.mock.timers.setTime(now + RESULT_TTL_MS);
  store.set("0xrenewed", result);
  const after = readFileSync(path, "utf8");
  assert.ok(after.startsWith(before), "pruning results still uses one append");
  assert.deepEqual(JSON.parse(after.slice(before.length)).prunedResults, ["0xexpired", "0xrenewed"]);
  store.claim("0xnext");
  t.mock.timers.setTime(now);
  const reopened = new FileStore(path);
  assert.equal(reopened.get("0xexpired"), undefined);
  assert.deepEqual(reopened.get("0xrenewed"), result, "the row upsert takes precedence over its tombstone");
});

test("a resent claim appends one journal record", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-journal-resend-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  const store = new FileStore(path);
  store.claimForSubmission("0xaa");
  const before = readFileSync(path, "utf8");
  store.claimForSubmission("0xaa");
  const after = readFileSync(path, "utf8");
  assert.ok(after.startsWith(before), "the journal is appended to, not rewritten");
  assert.equal(after.split("\n").length, before.split("\n").length + 1);
});

test("settlement stores reject empty hashes before mutation or persistence", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-empty-store-key-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const result = { success: true, transaction: "0x1", network: "eip155:24101" } as const;
  const checkpoint = { head: { number: 10n, hash: `0x${"11".repeat(32)}` as `0x${string}` }, next: null, earliest: 0n };
  for (const store of [new MemoryStore(), new FileStore(path)]) {
    t.mock.timers.setTime(now);
    store.claimForSubmission("0xactive");
    store.set("0xreported", result);
    const before = fs.existsSync(path) ? readFileSync(path) : undefined;
    t.mock.timers.setTime(now + RESULT_TTL_MS + 1);
    for (const operation of [
      () => store.claim(""), () => store.claimForSubmission(""), () => store.set("", result),
      () => store.release(""), () => store.saveOperationCheckpoint("", checkpoint),
      () => store.nonceUsedPastGrace("", true, Date.now()), () => store.get(""),
      () => store.isClaimed(""), () => store.isSubmitted(""), () => store.getOperationCheckpoint(""),
    ]) assert.throws(operation, /hash must not be empty/);
    t.mock.timers.setTime(now);
    assert.equal(store.isSubmitted("0xactive"), true, "invalid input must not prune valid state");
    assert.deepEqual(store.get("0xreported"), result);
    if (before) {
      assert.deepEqual(readFileSync(path), before);
      assert.equal(new FileStore(path).isSubmitted("0xactive"), true);
    }
  }
});

test("FileStore restores a missing journal or directory from its live state", (t) => {
  for (const directory of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), "x402-journal-missing-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "data", "settled.json");
    const logged: Record<string, unknown>[] = [];
    const store = new FileStore(path, (line) => logged.push(line));
    const result = { success: true, transaction: "0x1", network: "eip155:24101" } as const;
    store.set("0xreported", result);
    store.claimForSubmission("0xactive");
    assert.deepEqual(logged, [], "normal initialization and appends do not report a missing journal");
    rmSync(directory ? dirname(path) : path, { recursive: directory });
    store.claimForSubmission("0xactive");
    store.claim("0xnext");
    assert.deepEqual(logged, [{ event: "store_missing", path }], "report the disappearance once before recovery");
    const reopened = new FileStore(path);
    assert.deepEqual(reopened.get("0xreported"), result);
    assert.equal(reopened.isSubmitted("0xactive"), true);
    assert.equal(reopened.isClaimed("0xnext"), true);
  }
});

test("a failing logger cannot prevent recovery of a missing journal", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-journal-missing-log-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  const store = new FileStore(path, () => { throw new Error("logger unavailable"); });
  store.claimForSubmission("0xactive");
  rmSync(path);
  store.claim("0xnext");
  const reopened = new FileStore(path);
  assert.equal(reopened.isSubmitted("0xactive"), true);
  assert.equal(reopened.isClaimed("0xnext"), true);
});

test("missing initialized stores are reported once during compaction, migration and forced snapshots", (t) => {
  for (const mode of ["compaction", "legacy", "snapshot"]) {
    const dir = mkdtempSync(join(tmpdir(), "x402-snapshot-missing-log-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "settled.json");
    const logged: Record<string, unknown>[] = [];
    const log = (line: Record<string, unknown>) => logged.push(line);
    let store: FileStore = new FileStore(path, log);
    const result = { success: true, transaction: "0x1", network: "eip155:24101" } as const;
    store.claimForSubmission("0xactive");
    store.set("0xreported", result);
    assert.deepEqual(logged, [], "first-time creation stays quiet");
    if (mode === "compaction") {
      writeFileSync(path, readFileSync(path, "utf8") + '{"hash":"0xunused"}\n'.repeat(1_024));
      store = new FileStore(path, log);
    } else if (mode === "legacy") {
      writeFileSync(path, JSON.stringify({ settled: { "0xreported": result }, claims: { "0xactive": Date.now() }, submitted: { "0xactive": null } }));
      store = new FileStore(path, log);
    } else {
      store = new SnapshotStore(path, log);
    }
    rmSync(path);
    store.claim("0xnext");
    assert.deepEqual(logged, [{ event: "store_missing", path }], mode);
    rmSync(path);
    store.claim("0xlast");
    assert.deepEqual(logged, [{ event: "store_missing", path }, { event: "store_missing", path }], "a later disappearance is reported again");
    const reopened = new FileStore(path);
    assert.equal(reopened.isSubmitted("0xactive"), true);
    assert.deepEqual(reopened.get("0xreported"), result);
    assert.equal(reopened.isClaimed("0xnext"), true);
    assert.equal(reopened.isClaimed("0xlast"), true);
  }
});

test("a journal sync error rolls back the append before accepting another update", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-journal-sync-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  const store = new FileStore(path);
  store.claim("0xbase");
  const base = readFileSync(path, "utf8");
  const sync = fs.fsyncSync;
  let failed = false;
  fs.fsyncSync = (fd) => {
    if (!failed) {
      failed = true;
      throw Object.assign(new Error("journal sync failed"), { code: "EIO" });
    }
    sync(fd);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => store.claimForSubmission("0xfailed"), { code: "EIO" });
    assert.equal(store.isClaimed("0xfailed"), false);
    assert.equal(readFileSync(path, "utf8"), base);
    store.claimForSubmission("0xnext");
    assert.equal(new FileStore(path).isSubmitted("0xnext"), true);
  } finally {
    fs.fsyncSync = sync;
    syncBuiltinESMExports();
  }
});

test("short journal writes preserve byte offsets and complete UTF-8 records", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-journal-short-write-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  const store = new FileStore(path);
  store.claim("0xbase");
  const before = readFileSync(path, "utf8");
  const write = fs.writeSync;
  let calls = 0;
  fs.writeSync = ((fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
    calls++;
    return write(fd, buffer, offset, Math.min(length, 7), position);
  }) as typeof fs.writeSync;
  syncBuiltinESMExports();
  const result = { success: false, errorReason: "tx_reverted", errorMessage: "Ошибка 🧾", transaction: "0x1", network: "eip155:24101" } as const;
  try {
    store.set("0xreported", result);
    store.claimForSubmission("0xnext");
  } finally {
    fs.writeSync = write;
    syncBuiltinESMExports();
  }
  assert.ok(calls > 2, "each append needs several short writes");
  const after = readFileSync(path, "utf8");
  assert.ok(after.startsWith(before));
  assert.equal(after.trimEnd().split("\n").length, 4);
  const reopened = new FileStore(path);
  assert.deepEqual(reopened.get("0xreported"), result);
  assert.equal(reopened.isSubmitted("0xnext"), true);
});

test("a journal write that makes no progress fails and permits a later retry", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-journal-no-progress-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  const store = new FileStore(path);
  store.claim("0xbase");
  const before = readFileSync(path);
  const write = fs.writeSync;
  fs.writeSync = (() => 0) as typeof fs.writeSync;
  syncBuiltinESMExports();
  try {
    assert.throws(() => store.claimForSubmission("0xfailed"), /write made no progress/);
  } finally {
    fs.writeSync = write;
    syncBuiltinESMExports();
  }
  assert.equal(store.isClaimed("0xfailed"), false);
  assert.deepEqual(readFileSync(path), before);
  store.claimForSubmission("0xnext");
  assert.equal(new FileStore(path).isSubmitted("0xnext"), true);
});

test("a failed journal rollback is repaired by a snapshot before later appends", (t) => {
  for (const failing of ["truncate", "sync"] as const) {
    for (const deferred of [false, true]) {
      const dir = mkdtempSync(join(tmpdir(), `x402-journal-${failing}-`));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const path = join(dir, "settled.json");
      const store = new FileStore(path);
      store.claim("0xbase");
      const journal = fs.statSync(path).ino;
      const sync = fs.fsyncSync;
      const truncate = fs.ftruncateSync;
      const open = fs.openSync;
      let recovering = false;
      let syncs = 0;
      fs.fsyncSync = (fd) => {
        if (fs.fstatSync(fd).ino === journal && (++syncs === 1 || failing === "sync")) {
          throw Object.assign(new Error(`journal sync ${syncs} failed`), { code: "EIO" });
        }
        sync(fd);
      };
      fs.ftruncateSync = (fd, length) => {
        if (failing === "truncate") throw Object.assign(new Error("journal truncation failed"), { code: "EIO" });
        truncate(fd, length);
      };
      fs.openSync = ((name: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
        if (deferred && !recovering && flags === "w") throw Object.assign(new Error("snapshot unavailable"), { code: "EIO" });
        return open(name, flags, mode);
      }) as typeof fs.openSync;
      syncBuiltinESMExports();
      try {
        assert.throws(() => store.claimForSubmission("0xfailed"), /journal sync 1 failed/, failing);
        assert.equal(store.isClaimed("0xfailed"), false, failing);
        recovering = true;
        store.claimForSubmission("0xnext");
        store.set("0xbase", { success: true, transaction: "0x1", network: "eip155:24101" });
        const reopened = new FileStore(path);
        assert.equal(reopened.isClaimed("0xfailed"), false, failing);
        assert.equal(reopened.isSubmitted("0xnext"), true, failing);
        assert.equal(reopened.get("0xbase")?.success, true, failing);
      } finally {
        fs.fsyncSync = sync;
        fs.ftruncateSync = truncate;
        fs.openSync = open;
        syncBuiltinESMExports();
      }
    }
  }
});

test("an uncertain grace update is replaced before the next append", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-journal-grace-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  const store = new FileStore(path);
  store.claimForSubmission("0xbase");
  const sync = fs.fsyncSync;
  const truncate = fs.ftruncateSync;
  let failing = true;
  fs.fsyncSync = (fd) => {
    if (failing) throw Object.assign(new Error("sync failed"), { code: "EIO" });
    sync(fd);
  };
  fs.ftruncateSync = (fd, length) => {
    if (failing) throw Object.assign(new Error("truncate failed"), { code: "EIO" });
    truncate(fd, length);
  };
  syncBuiltinESMExports();
  try {
    // Grace updates roll back in memory without calling saveRestored().
    assert.throws(() => store.nonceUsedPastGrace("0xbase", true, Date.now()), { code: "EIO" });
    failing = false;
    store.claimForSubmission("0xnext");
    assert.equal(readFileSync(path, "utf8").trimEnd().split("\n").length, 2, "recovery replaces the uncertain journal");
    assert.equal(new FileStore(path).isSubmitted("0xnext"), true);
  } finally {
    fs.fsyncSync = sync;
    fs.ftruncateSync = truncate;
    syncBuiltinESMExports();
  }
});

test("a recovery snapshot whose directory sync fails cannot be followed by an append at the old offset", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-journal-recovery-directory-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  const store = new FileStore(path);
  store.claimForSubmission("0xbase");
  store.claim("0xreleased");
  store.release("0xreleased");
  const journal = fs.statSync(path).ino;
  const sync = fs.fsyncSync;
  let failedAppend = false;
  let failedDirectory = false;
  fs.fsyncSync = (fd) => {
    if (!failedAppend && fs.fstatSync(fd).ino === journal) {
      failedAppend = true;
      throw Object.assign(new Error("append sync failed"), { code: "EIO" });
    }
    if (!failedDirectory && fs.fstatSync(fd).isDirectory()) {
      failedDirectory = true;
      throw Object.assign(new Error("snapshot directory sync failed"), { code: "EIO" });
    }
    sync(fd);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => store.claimForSubmission("0xfailed"), /append sync failed/);
    assert.equal(failedDirectory, true, "the recovery snapshot reached rename and failed its directory sync");
    store.claimForSubmission("0xnext");
    store.claim("0xlast");
    const reopened = new FileStore(path);
    assert.equal(reopened.isSubmitted("0xbase"), true);
    assert.equal(reopened.isClaimed("0xfailed"), false);
    assert.equal(reopened.isSubmitted("0xnext"), true);
    assert.equal(reopened.isClaimed("0xlast"), true);
  } finally {
    fs.fsyncSync = sync;
    syncBuiltinESMExports();
  }
});

test("FileStore syncs newly created directories through their existing parent and retries failures", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-directory-chain-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inode = fs.statSync(dir).ino;
  const sync = fs.fsyncSync;
  let attempts = 0;
  fs.fsyncSync = (fd) => {
    if (fs.fstatSync(fd).ino === inode && ++attempts === 1) {
      throw Object.assign(new Error("parent directory sync failed"), { code: "EIO" });
    }
    sync(fd);
  };
  syncBuiltinESMExports();
  try {
    const path = join(dir, "new", "nested", "settled.json");
    const store = new FileStore(path);
    assert.throws(() => store.claimForSubmission("0xaa"), { code: "EIO" });
    assert.equal(store.isClaimed("0xaa"), false);
    store.claimForSubmission("0xbb");
    assert.equal(attempts, 2);
    assert.equal(new FileStore(path).isSubmitted("0xbb"), true);
  } finally {
    fs.fsyncSync = sync;
    syncBuiltinESMExports();
  }
});

test("a malformed complete update cannot erase a recorded settlement on replay", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-journal-invalid-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  const store = new FileStore(path);
  store.set("0xreported", { success: true, transaction: "0x1", network: "eip155:24101" });
  const valid = readFileSync(path);
  const malformed = Buffer.from('{"hash":"0xreported","result":null,"settledAt":0}\n');
  writeFileSync(path, Buffer.concat([valid, malformed]));
  assert.throws(() => new FileStore(path), /invalid update/);
  writeFileSync(path, Buffer.concat([valid, Buffer.from([0xff, 0x0a])]));
  assert.throws(() => new FileStore(path), /encoded data/);
});

test("journal snapshots require object maps and canonical hashes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-journal-snapshot-validation-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  new FileStore(path).claim("0xbase");
  const [header, snapshot] = readFileSync(path, "utf8").split("\n");
  const valid = JSON.parse(snapshot!);
  for (const key of ["settled", "settledAt", "claims", "submitted", "operationCheckpoints"]) {
    for (const value of [undefined, null, [], 1]) {
      writeFileSync(path, `${header}\n${JSON.stringify({ ...valid, [key]: value })}\n`);
      assert.throws(() => new FileStore(path), /invalid snapshot/, `${key}: ${value}`);
    }
    for (const hash of ["0xAB", ""]) {
      const data = { ...valid, [key]: { [hash]: Date.now() } };
      for (const file of [`${header}\n${JSON.stringify(data)}\n`, JSON.stringify(data)]) {
        writeFileSync(path, file);
        assert.throws(() => new FileStore(path), /invalid snapshot hash/, `${key}: ${hash}`);
      }
    }
  }
});

test("journal snapshots reject malformed results and timestamps even when a claim survives", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-journal-snapshot-results-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  const result = { success: true, transaction: "0x1", network: "eip155:24101" } as const;
  new FileStore(path).set("0xreported", result);
  const [header, line] = readFileSync(path, "utf8").split("\n");
  const snapshot = JSON.parse(line);
  snapshot.claims["0xreported"] = Date.now();
  snapshot.submitted["0xreported"] = null;
  const invalid = (data: unknown) => {
    writeFileSync(path, `${header}\n${JSON.stringify(data).replace('"nonfinite"', "1e400")}\n`);
    assert.throws(() => new FileStore(path), /line 2 .*invalid snapshot result/);
  };
  for (const value of [null, 42, [], {}, { success: "yes" }]) {
    invalid({ ...snapshot, settled: { "0xreported": value } });
  }
  for (const at of [undefined, null, "123", "nonfinite"]) {
    invalid({ ...snapshot, settledAt: { "0xreported": at } });
  }
  writeFileSync(path, `${header}\n${JSON.stringify(snapshot)}\n`);
  const reopened = new FileStore(path);
  assert.deepEqual(reopened.get("0xreported"), result);
  assert.equal(reopened.isSubmitted("0xreported"), true, "valid result/claim coexistence is retained");
});

test("journal snapshots reject malformed claim and submission metadata", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-journal-claim-metadata-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  new FileStore(path).claimForSubmission("0xactive");
  const [header, line] = readFileSync(path, "utf8").split("\n");
  const snapshot = JSON.parse(line);
  const invalid = (data: unknown) => {
    writeFileSync(path, `${header}\n${JSON.stringify(data).replace('"nonfinite"', "1e400")}\n`);
    assert.throws(() => new FileStore(path), /line 2 .*invalid snapshot claim metadata/);
  };
  for (const at of [null, "123", "nonfinite", false, {}]) {
    invalid({ ...snapshot, claims: { "0xactive": at } });
  }
  for (const at of [false, "123", "nonfinite", {}]) {
    invalid({ ...snapshot, submitted: { "0xactive": at } });
  }
  invalid({ ...snapshot, submitted: { "0xorphan": null } });
  invalid({ ...snapshot, submitted: {}, operationCheckpoints: { "0xactive": {} } });
  for (const at of [null, Date.now()]) {
    writeFileSync(path, `${header}\n${JSON.stringify({ ...snapshot, submitted: { "0xactive": at } })}\n`);
    assert.equal(new FileStore(path).isSubmitted("0xactive"), true);
  }
});

test("journal snapshot timestamps cannot outlive their recorded results", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-journal-orphan-timestamp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  const result = { success: true, transaction: "0x1", network: "eip155:24101" } as const;
  new FileStore(path).set("0xreported", result);
  const [header, line] = readFileSync(path, "utf8").split("\n");
  const snapshot = JSON.parse(line);
  snapshot.claims["0xreported"] = Date.now();
  snapshot.submitted["0xreported"] = null;
  delete snapshot.settled["0xreported"];
  for (const claimed of [false, true]) {
    const data = { ...snapshot, claims: claimed ? snapshot.claims : {}, submitted: claimed ? snapshot.submitted : {} };
    const original = `${header}\n${JSON.stringify(data)}\n`;
    writeFileSync(path, original);
    assert.throws(() => new FileStore(path), /line 2 .*invalid snapshot result timestamp/);
    assert.equal(readFileSync(path, "utf8"), original);
  }
  // Legacy timestamps can be partial or obsolete. Only the loaded results are timestamped during migration.
  writeFileSync(path, JSON.stringify({ ...snapshot, settled: { "0xother": result } }));
  const legacy = new FileStore(path);
  assert.deepEqual(legacy.get("0xother"), result);
  legacy.claim("0xnext");
  assert.deepEqual(new FileStore(path).get("0xother"), result);
});

test("malformed legacy results are rejected before migration can replace the source", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-legacy-result-validation-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  for (const result of [null, 42, "oops", [], {}, { success: "yes" }]) {
    for (const data of [{ "0xreported": result }, { settled: { "0xreported": result }, claims: {} }]) {
      const original = JSON.stringify(data);
      writeFileSync(path, original);
      assert.throws(() => new FileStore(path), /invalid snapshot result/);
      assert.equal(readFileSync(path, "utf8"), original);
    }
  }
});

test("legacy result timestamps retain their migration defaults", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-legacy-result-times-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  const result = { success: true, transaction: "0x1", network: "eip155:24101" } as const;
  for (const settledAt of [undefined, {}, { "0xreported": null }, { "0xreported": "123" }]) {
    writeFileSync(path, JSON.stringify({ settled: { "0xreported": result }, settledAt, claims: {} }));
    const store = new FileStore(path);
    assert.deepEqual(store.get("0xreported"), result);
    store.claim("0xnext");
    assert.deepEqual(new FileStore(path).get("0xreported"), result);
  }
});

test("malformed legacy snapshot containers cannot be migrated or published as recovered stores", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-legacy-container-validation-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "backup.json");
  const destination = join(dir, "recovered.json");
  const result = { success: true, transaction: "0x1", network: "eip155:24101" } as const;
  for (const key of ["settled", "settledAt", "claims", "submitted", "operationCheckpoints"]) {
    const invalid = [null, 42, "", false, ...(key === "claims" ? [] : [[], [result]])];
    for (const value of invalid) {
      const original = JSON.stringify({ settled: { "0xreported": result }, claims: {}, [key]: value });
      writeFileSync(source, original);
      assert.throws(() => new FileStore(source), /invalid snapshot map/);
      assert.throws(() => stripSettlementClaims(source, destination), /invalid snapshot map/);
      assert.equal(readFileSync(source, "utf8"), original);
      assert.equal(fs.existsSync(destination), false);
      assert.deepEqual(fs.readdirSync(dir), ["backup.json"]);
    }
  }
  for (const snapshot of [
    { "0xreported": result },
    { settled: { "0xreported": result } },
    { settled: { "0xreported": result }, claims: ["0xactive"] },
    { settled: { "0xreported": result }, settledAt: { "0xreported": "old" }, claims: {} },
  ]) {
    writeFileSync(source, JSON.stringify(snapshot));
    const store = new FileStore(source);
    store.claim("0xnext");
    assert.deepEqual(new FileStore(source).get("0xreported"), result);
  }
});

test("journal corruption errors name the file and distinguish the last complete line", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-journal-errors-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  new FileStore(path).claim("0xbase");
  const valid = readFileSync(path, "utf8");
  for (const tail of ["", '{"hash":"0xnext"}\n', '{"hash":"0xtorn"']) {
    writeFileSync(path, valid + "\0\0\n" + tail);
    assert.throws(() => new FileStore(path), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes(path));
      assert.ok(error.message.includes("line 3"));
      assert.equal(error.message.includes("(last complete line)"), !tail.endsWith("\n"));
      assert.ok(error.cause instanceof Error);
      return true;
    });
  }
});

test("backup preparation strips claims from both formats while preserving results and the original", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-backup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = { success: true, transaction: "0x1", network: "eip155:24101" } as const;
  for (const journal of [false, true]) {
    const source = join(dir, `backup-${journal}.json`);
    const destination = join(dir, `restored-${journal}.json`);
    writeFileSync(source, JSON.stringify({ settled: { "0xreported": result }, claims: { "0xactive": Date.now() }, submitted: { "0xactive": null } }));
    if (journal) {
      const store = new FileStore(source);
      store.claimForSubmission("0xactive");
      store.saveOperationCheckpoint("0xactive", { head: { number: 10n, hash: `0x${"11".repeat(32)}` }, next: null, earliest: 0n });
      store.claimForSubmission("0xnext");
      store.set("0xother", result);
    }
    const original = readFileSync(source);
    stripSettlementClaims(source, destination);
    assert.deepEqual(readFileSync(source), original);
    const restored = new FileStore(destination);
    assert.deepEqual(restored.get("0xreported"), result);
    if (journal) assert.deepEqual(restored.get("0xother"), result);
    assert.equal(restored.isClaimed("0xactive"), false);
    assert.equal(restored.isSubmitted("0xnext"), false);
    assert.equal(restored.getOperationCheckpoint("0xactive"), undefined);
    const ready = readFileSync(destination);
    assert.throws(() => stripSettlementClaims(source, destination), { code: "EEXIST" });
    assert.deepEqual(readFileSync(destination), ready);
    writeFileSync(source, original + "invalid\n");
    const invalidDestination = join(dir, `invalid-${journal}.json`);
    writeFileSync(`${invalidDestination}.tmp`, "reserved");
    assert.throws(() => stripSettlementClaims(source, invalidDestination));
    assert.equal(readFileSync(`${invalidDestination}.tmp`, "utf8"), "reserved");
    assert.equal(fs.existsSync(invalidDestination), false);
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes(".prepare-")), []);
    if (!journal) {
      writeFileSync(source, JSON.stringify({ settled: { "0xreported": null }, claims: { "0xactive": Date.now() } }));
      assert.throws(() => stripSettlementClaims(source, invalidDestination), /invalid snapshot result/);
      assert.equal(fs.existsSync(invalidDestination), false, "validate the prepared snapshot before publication");
    }
  }
});

test("backup preparation rejects directory syntax before creating any output or staging files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-backup-output-path-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "backup.json");
  const output = join(dir, "recovered");
  new FileStore(source).set("0xreported", { success: true, transaction: "0x1", network: "eip155:24101" });
  const original = readFileSync(source);
  for (const destination of ["", `${output}/`, `${output}${sep}`, `${output}/missing/`, `${dir}/.`, `${dir}/..`]) {
    assert.throws(() => stripSettlementClaims(source, destination), /destination must name a file/);
    assert.deepEqual(fs.readdirSync(dir), ["backup.json"]);
    assert.deepEqual(readFileSync(source), original);
  }
  if (sep === "/") {
    // A backslash is a valid filename character on POSIX, not a directory separator.
    const literal = `${output}\\`;
    stripSettlementClaims(source, literal);
    assert.equal(new FileStore(literal).get("0xreported")?.success, true);
  }
});

test("backup preparation rejects Windows share roots and empty filenames before filesystem access", { skip: process.platform !== "win32" }, (t) => {
  t.mock.method(fs.realpathSync, "native", () => assert.fail("invalid destinations must be rejected before filesystem access"));
  for (const destination of ["\\\\server\\share", "//server/share", "\\\\server/share", "C:", "\\\\?\\C:"]) {
    assert.throws(() => stripSettlementClaims("unused-backup.json", destination), {
      name: "TypeError",
      message: /destination must name a file/,
    });
  }
});

test("interrupted backup preparation never publishes the raw backup and can be retried", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-backup-interrupted-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "backup.json");
  const destination = join(dir, "recovered.json");
  const store = new FileStore(source);
  store.claimForSubmission("0xactive");
  store.set("0xreported", { success: true, transaction: "0x1", network: "eip155:24101" });
  const original = readFileSync(source);
  const script = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { stripSettlementClaims } from ${JSON.stringify(new URL("../scripts/strip-settlement-claims.ts", import.meta.url).href)};
    fs.renameSync = () => process.exit(137);
    syncBuiltinESMExports();
    stripSettlementClaims(${JSON.stringify(source)}, ${JSON.stringify(destination)});
  `;
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { encoding: "utf8", timeout: 15_000 });
  assert.equal(child.status, 137, child.stdout + child.stderr);
  assert.equal(fs.existsSync(destination), false);
  assert.deepEqual(readFileSync(source), original);
  assert.equal(fs.readdirSync(dir).filter((name) => name.includes(".prepare-")).length, 1);
  stripSettlementClaims(source, destination);
  const recovered = new FileStore(destination);
  assert.equal(recovered.isSubmitted("0xactive"), false);
  assert.equal(recovered.get("0xreported")?.success, true);
});

test("read-only settlement backups produce private writable recovery files", { skip: process.platform === "win32" || process.getuid?.() === 0 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-backup-readonly-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "backup.json");
  const destination = join(dir, "recovered.json");
  const store = new FileStore(source);
  store.claimForSubmission("0xactive");
  store.set("0xreported", { success: true, transaction: "0x1", network: "eip155:24101" });
  const original = readFileSync(source);
  chmodSync(source, 0o444);
  stripSettlementClaims(source, destination);
  assert.equal(fs.statSync(source).mode & 0o777, 0o444);
  assert.deepEqual(readFileSync(source), original);
  assert.equal(fs.statSync(destination).mode & 0o777, 0o600);
  const recovered = new FileStore(destination);
  assert.equal(recovered.isClaimed("0xactive"), false);
  assert.equal(recovered.get("0xreported")?.success, true);
});

test("backup publication cannot overwrite a destination created during preparation", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-backup-publish-race-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "backup.json");
  const destination = join(dir, "recovered.json");
  new FileStore(source).claimForSubmission("0xactive");
  const link = fs.linkSync;
  fs.linkSync = ((from, to) => {
    writeFileSync(to, "existing destination");
    link(from, to);
  }) as typeof fs.linkSync;
  syncBuiltinESMExports();
  try {
    assert.throws(() => stripSettlementClaims(source, destination), { code: "EEXIST" });
  } finally {
    fs.linkSync = link;
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(destination, "utf8"), "existing destination");
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes(".prepare-")), []);
});

test("backup staging follows a symlink before a parent path segment", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-backup-staging-path-"));
  const anchor = join(dir, "anchor");
  const volume = join(dir, "volume");
  t.after(() => {
    chmodSync(anchor, 0o755);
    rmSync(dir, { recursive: true, force: true });
  });
  fs.mkdirSync(anchor);
  fs.mkdirSync(join(volume, "nested"), { recursive: true });
  fs.symlinkSync(join(volume, "nested"), join(anchor, "mount"));
  chmodSync(anchor, 0o555);
  const source = join(dir, "backup.json");
  const destination = `${anchor}/mount/../recovered.json`;
  new FileStore(source).set("0xreported", { success: true, transaction: "0x1", network: "eip155:24101" });
  const link = fs.linkSync;
  fs.linkSync = ((from, to) => {
    assert.equal(fs.realpathSync(dirname(dirname(String(from)))), fs.realpathSync(volume));
    link(from, to);
  }) as typeof fs.linkSync;
  syncBuiltinESMExports();
  try {
    stripSettlementClaims(source, destination);
  } finally {
    fs.linkSync = link;
    syncBuiltinESMExports();
  }
  assert.equal(new FileStore(join(volume, "recovered.json")).get("0xreported")?.success, true);
  assert.equal(fs.existsSync(join(anchor, "recovered.json")), false);
});

test("staging cleanup failures preserve both backup success and the original preparation error", (t) => {
  for (const failing of ["unlink", "rmdir"]) {
    const dir = mkdtempSync(join(tmpdir(), "x402-backup-cleanup-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const source = join(dir, "backup.json");
    const destination = join(dir, "recovered.json");
    const store = new FileStore(source);
    store.set("0xreported", { success: true, transaction: "0x1", network: "eip155:24101" });
    store.claimForSubmission("0xactive");
    const invalidSource = join(dir, "invalid.json");
    const lines = readFileSync(source, "utf8").split("\n");
    const snapshot = JSON.parse(lines[1]);
    snapshot.settled["0xreported"] = null;
    lines[1] = JSON.stringify(snapshot);
    writeFileSync(invalidSource, lines.join("\n"));
    const remove = fs.rmSync;
    const rmdir = fs.rmdirSync;
    fs.rmSync = ((path: fs.PathLike, options?: fs.RmOptions) => {
      if (failing === "unlink" && String(path).includes(".prepare-") && fs.existsSync(path)) {
        throw Object.assign(new Error("cleanup denied"), { code: "EACCES" });
      }
      remove(path, options);
    }) as typeof fs.rmSync;
    fs.rmdirSync = ((path: fs.PathLike, ...args: unknown[]) => {
      if (failing === "rmdir" && String(path).includes(".prepare-")) {
        throw Object.assign(new Error("cleanup directory busy"), { code: "ENOTEMPTY" });
      }
      Reflect.apply(rmdir, fs, [path, ...args]);
    }) as typeof fs.rmdirSync;
    syncBuiltinESMExports();
    try {
      assert.doesNotThrow(() => stripSettlementClaims(source, destination));
      const recovered = new FileStore(destination);
      assert.equal(recovered.isClaimed("0xactive"), false);
      assert.equal(recovered.get("0xreported")?.success, true);
      const invalidDestination = join(dir, "invalid-recovery.json");
      assert.throws(() => stripSettlementClaims(invalidSource, invalidDestination), /invalid snapshot result/);
      assert.equal(fs.existsSync(invalidDestination), false);
    } finally {
      fs.rmSync = remove;
      fs.rmdirSync = rmdir;
      syncBuiltinESMExports();
    }
    assert.ok(fs.readdirSync(dir).some((name) => name.includes(".prepare-")));
  }
});

test("journal updates reject nonfinite claim times and malformed removal lists", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-journal-update-validation-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  new FileStore(path).claim("0xbase");
  const valid = readFileSync(path, "utf8");
  for (const claimedAt of ["1e400", "null", '"1"']) {
    writeFileSync(path, `${valid}{"hash":"0xnext","claimedAt":${claimedAt}}\n`);
    assert.throws(() => new FileStore(path), /invalid update/);
  }
  for (const key of ["prunedClaims", "prunedResults"]) {
    for (const value of [null, {}, ["0xAB"], [""], [1]]) {
      writeFileSync(path, valid + JSON.stringify({ hash: "0xnext", [key]: value }) + "\n");
      assert.throws(() => new FileStore(path), /invalid update/, key);
    }
  }
});

test("compaction clears pending removals before renewed entries are followed by an append", (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const result = { success: true, transaction: "0x1", network: "eip155:24101" } as const;
  for (const renewed of ["claim", "result"]) {
    t.mock.timers.setTime(now);
    const dir = mkdtempSync(join(tmpdir(), "x402-journal-compact-removals-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "settled.json");
    const initial = new FileStore(path);
    initial.claimForSubmission("0xclaim");
    initial.set("0xresult", result);
    writeFileSync(path, readFileSync(path, "utf8") + '{"hash":"0xunused"}\n'.repeat(1_024));
    const store = new FileStore(path);
    t.mock.timers.setTime(now + RESULT_TTL_MS);
    if (renewed === "claim") store.claimForSubmission("0xclaim");
    else store.set("0xresult", result);
    assert.equal(readFileSync(path, "utf8").trimEnd().split("\n").length, 2);
    store.claim("0xnext");
    const reopened = new FileStore(path);
    if (renewed === "claim") assert.equal(reopened.isSubmitted("0xclaim"), true);
    else assert.deepEqual(reopened.get("0xresult"), result);
  }
});

test("FileStore writes a resent claim before the payment can be submitted again", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-directory-resend-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  const store = new SnapshotStore(path);
  store.claimForSubmission("0xaa");
  const sync = fs.fsyncSync;
  const open = fs.openSync;
  let failing = true;
  let writes = 0;
  fs.fsyncSync = (fd) => {
    if (failing && fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error("directory sync failed"), { code: "EIO" });
    sync(fd);
  };
  fs.openSync = ((name: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
    // The release replaces the file; every later write fails before it can.
    if (failing && flags === "w" && ++writes > 1) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    return Reflect.apply(open, fs, [name, flags, mode]);
  }) as typeof fs.openSync;
  syncBuiltinESMExports();
  try {
    // The file lost the claim, and the undo that would write it back failed.
    assert.throws(() => store.release("0xaa"), { code: "EIO" });
    assert.equal(store.isSubmitted("0xaa"), true);
    assert.throws(() => store.claimForSubmission("0xaa"), { code: "ENOSPC" });
    failing = false;
    store.claimForSubmission("0xaa");
  } finally {
    fs.fsyncSync = sync;
    fs.openSync = open;
    syncBuiltinESMExports();
  }
  assert.equal(new FileStore(path).isSubmitted("0xaa"), true);
});

test("FileStore publishes nothing while a directory above the store cannot be synced", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-directory-above-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "new", "settled.json");
  const inode = fs.statSync(dir).ino;
  const sync = fs.fsyncSync;
  fs.fsyncSync = (fd) => {
    if (fs.fstatSync(fd).ino === inode) throw Object.assign(new Error("parent directory sync failed"), { code: "EIO" });
    sync(fd);
  };
  syncBuiltinESMExports();
  try {
    // The directories above are synced before the file is replaced, so neither the write nor its undo replaces it.
    assert.throws(() => new FileStore(path).claimForSubmission("0xaa"), { code: "EIO" });
  } finally {
    fs.fsyncSync = sync;
    syncBuiltinESMExports();
  }
  assert.equal(fs.existsSync(path), false);
});

test("FileStore skips the parent of a new store directory it may not open, as a restart does", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-directory-parent-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "new", "nested", "settled.json");
  const inode = fs.statSync(dir).ino;
  const open = fs.openSync;
  fs.openSync = ((name: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
    if (flags === "r" && fs.statSync(name, { throwIfNoEntry: false })?.ino === inode) {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    }
    return Reflect.apply(open, fs, [name, flags, mode]);
  }) as typeof fs.openSync;
  syncBuiltinESMExports();
  try {
    // No process with these permissions can sync the parent, so the first write and a restart both go on without it.
    new FileStore(path).claimForSubmission("0xaa");
    assert.equal(new FileStore(path).isSubmitted("0xaa"), true);
  } finally {
    fs.openSync = open;
    syncBuiltinESMExports();
  }
});

test("FileStore syncs the directories above a store directory it creates again", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-directory-recreate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "data", "settled.json");
  const store = new SnapshotStore(path);
  store.claimForSubmission("0xaa");
  rmSync(join(dir, "data"), { recursive: true });
  const inode = fs.statSync(dir).ino;
  const sync = fs.fsyncSync;
  let failing = true;
  fs.fsyncSync = (fd) => {
    if (failing && fs.fstatSync(fd).ino === inode) throw Object.assign(new Error("parent directory sync failed"), { code: "EIO" });
    sync(fd);
  };
  syncBuiltinESMExports();
  try {
    // The first write synced the parent, but not the entry of the directory created now.
    assert.throws(() => store.claimForSubmission("0xbb"), { code: "EIO" });
    failing = false;
    store.claimForSubmission("0xbb");
  } finally {
    fs.fsyncSync = sync;
    syncBuiltinESMExports();
  }
  assert.equal(new FileStore(path).isSubmitted("0xbb"), true);
});

test("FileStore tolerates directory open refusals only on Windows and reports I/O errors everywhere", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-directory-open-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const open = fs.openSync;
  let code: string | undefined;
  fs.openSync = ((name: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode | null) => {
    if (code && flags === "r" && fs.statSync(name, { throwIfNoEntry: false })?.isDirectory()) {
      throw Object.assign(new Error(code), { code });
    }
    return Reflect.apply(open, fs, [name, flags, mode]);
  }) as typeof fs.openSync;
  syncBuiltinESMExports();
  try {
    const store = new FileStore(join(dir, "settled.json"));
    code = "EIO";
    assert.throws(() => store.claimForSubmission("0xaa"), { code: "EIO" });
    assert.equal(store.isClaimed("0xaa"), false);
    for (const refusal of ["EISDIR", "EPERM", "EACCES"]) {
      code = refusal;
      const hash = `0x${refusal.toLowerCase()}`;
      if (process.platform === "win32") store.claimForSubmission(hash);
      else assert.throws(() => store.claimForSubmission(hash), { code: refusal });
      assert.equal(store.isClaimed(hash), process.platform === "win32", refusal);
    }
  } finally {
    fs.openSync = open;
    syncBuiltinESMExports();
  }
});

test("FileStore syncs a reopened store's directories before its claims are used", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-directory-reopen-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "new", "settled.json");
  const sync = fs.fsyncSync;
  let failing = true;
  let failingAncestor: number | undefined;
  const synced = new Set<number>();
  fs.fsyncSync = (fd) => {
    const stat = fs.fstatSync(fd);
    if (stat.isDirectory()) {
      if (failing || stat.ino === failingAncestor) throw Object.assign(new Error("directory sync failed"), { code: "EIO" });
      synced.add(stat.ino);
    }
    sync(fd);
  };
  syncBuiltinESMExports();
  try {
    // An earlier process created the directory and published the file, then stopped before syncing either.
    fs.mkdirSync(dirname(path));
    writeFileSync(path, JSON.stringify({ claims: { "0xaa": Date.now() }, submitted: { "0xaa": null } }));
    assert.throws(() => new FileStore(path), { code: "EIO" }, "a store whose entries cannot be synced is not used");
    failing = false;
    failingAncestor = fs.statSync(dir).ino;
    assert.throws(() => new FileStore(path), { code: "EIO" }, "an I/O error on an ancestor is not a refusal to open it");
    failingAncestor = undefined;
    const store = new FileStore(path);
    for (let d = dirname(path); ; d = dirname(d)) {
      assert.ok(synced.has(fs.statSync(d).ino), `${d} is synced before the loaded claim is used`);
      if (dirname(d) === d) break;
    }
    assert.equal(store.isSubmitted("0xaa"), true);
  } finally {
    fs.fsyncSync = sync;
    syncBuiltinESMExports();
  }
});

// The directory walk is synchronous, so a regression hangs the run (and the CI job) instead of failing this test.
test("FileStore creates a missing nested store directory", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-directory-create-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "new", "nested", "settled.json");
  new FileStore(path).claimForSubmission("0xaa");
  assert.equal(new FileStore(path).isSubmitted("0xaa"), true);
});

test("FileStore follows a symlink before a parent reference in its path", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-directory-link-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(join(dir, "real", "deep"), { recursive: true });
  fs.symlinkSync(join(dir, "real", "deep"), join(dir, "link"));
  // The filesystem reads link/.. as real, where join() would drop both.
  const path = `${dir}/link/../data/settled.json`;
  const sync = fs.fsyncSync;
  const synced = new Set<number>();
  fs.fsyncSync = (fd) => {
    const stat = fs.fstatSync(fd);
    if (stat.isDirectory()) synced.add(stat.ino);
    sync(fd);
  };
  syncBuiltinESMExports();
  try {
    new FileStore(path).claimForSubmission("0xaa");
  } finally {
    fs.fsyncSync = sync;
    syncBuiltinESMExports();
  }
  assert.ok(synced.has(fs.statSync(join(dir, "real")).ino), "the parent that holds the new directory is synced");
  assert.equal(new FileStore(join(dir, "real", "data", "settled.json")).isSubmitted("0xaa"), true);
});

test("FileStore stops its directory walk at the share of a namespaced UNC path", { skip: process.platform !== "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-directory-unc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { root } = parse(dir);
  const share = "\\\\?\\UNC\\localhost\\" + root[0] + "$\\" + dir.slice(root.length);
  if (!fs.existsSync(share)) {
    t.skip("the administrative share of the temp drive is not reachable");
    return;
  }
  const path = share + "\\settled.json";
  new FileStore(path).claimForSubmission("0xaa");
  assert.equal(new FileStore(path).isSubmitted("0xaa"), true);
});

test("FileStore opens a store below an ancestor it may enter but not list", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-directory-private-"));
  t.after(() => {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  });
  const path = join(dir, "data", "settled.json");
  new FileStore(path).claimForSubmission("0xaa");
  chmodSync(dir, 0o311);
  const store = new FileStore(path);
  assert.equal(store.isSubmitted("0xaa"), true);
  store.claimForSubmission("0xbb");
  assert.equal(new FileStore(path).isSubmitted("0xbb"), true);
});

test("FileStore never initializes over a store it cannot read", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-store-read-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  const result = { success: true, transaction: "0x1", network: "eip155:24101" } as const;
  new FileStore(path).set("0xreported", result);
  const readFile = fs.readFileSync;
  const exists = fs.existsSync;
  // existsSync reports false for a file it cannot stat, so a store that checked it first would start empty here.
  fs.existsSync = (name) => name === path ? false : exists(name);
  fs.readFileSync = ((name: Parameters<typeof readFile>[0], options?: Parameters<typeof readFile>[1]) => {
    if (name === path) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    return Reflect.apply(readFile, fs, [name, options]);
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
  try {
    assert.throws(() => new FileStore(path), { code: "EACCES" });
  } finally {
    fs.existsSync = exists;
    fs.readFileSync = readFile;
    syncBuiltinESMExports();
  }
  assert.deepEqual(new FileStore(path).get("0xreported"), result);
});

test("reopening a journal syncs its complete records before their claims are used", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-journal-replay-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  const store = new FileStore(path);
  store.claim("0xbase");
  // A process that stopped after this append and before its sync leaves a complete record that may not be durable.
  store.claimForSubmission("0xreplayed");
  const journal = fs.statSync(path).ino;
  const sync = fs.fsyncSync;
  let failing = true;
  let synced = false;
  fs.fsyncSync = (fd) => {
    if (fs.fstatSync(fd).ino === journal) {
      if (failing) throw Object.assign(new Error("journal sync failed"), { code: "EIO" });
      synced = true;
    }
    sync(fd);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => new FileStore(path), { code: "EIO" });
    failing = false;
    const reopened = new FileStore(path);
    assert.equal(synced, true);
    assert.equal(reopened.isSubmitted("0xreplayed"), true);
  } finally {
    fs.fsyncSync = sync;
    syncBuiltinESMExports();
  }
});

test("Linux migrates a read-only legacy snapshot without modifying it on startup", { skip: process.platform !== "linux" || process.getuid?.() === 0 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-readonly-legacy-migration-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  const result = { success: true, transaction: "0x1", network: "eip155:24101" } as const;
  const original = JSON.stringify({ settled: { "0xreported": result }, claims: { "0xactive": Date.now() }, submitted: { "0xactive": null } });
  writeFileSync(path, original);
  chmodSync(path, 0o444);
  const inode = fs.statSync(path).ino;
  const store = new FileStore(path);
  assert.deepEqual(store.get("0xreported"), result);
  assert.equal(store.isSubmitted("0xactive"), true);
  assert.equal(readFileSync(path, "utf8"), original);
  assert.equal(fs.statSync(path).mode & 0o777, 0o444);
  assert.equal(fs.statSync(path).ino, inode);
  store.claimForSubmission("0xnext");
  assert.notEqual(fs.statSync(path).ino, inode, "migration atomically replaces the read-only inode");
  assert.ok(readFileSync(path, "utf8").startsWith("incentiv-x402-settled-v1\n"));
  assert.ok(fs.statSync(path).mode & 0o200, "the converted journal is owner-writable");
  const reopened = new FileStore(path);
  assert.deepEqual(reopened.get("0xreported"), result);
  assert.equal(reopened.isSubmitted("0xactive"), true);
  assert.equal(reopened.isSubmitted("0xnext"), true);
  reopened.claim("0xlater");
  assert.equal(new FileStore(path).isClaimed("0xlater"), true);
  chmodSync(path, 0o444);
  assert.throws(() => new FileStore(path), { code: "EACCES" }, "journals still require write access for append");
});

test("legacy startup sync failures stop claims from being exposed", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-legacy-startup-sync-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  const original = JSON.stringify({ settled: {}, claims: { "0xactive": Date.now() }, submitted: { "0xactive": null } });
  writeFileSync(path, original);
  const inode = fs.statSync(path).ino;
  const sync = fs.fsyncSync;
  let failing = true;
  let synced = false;
  fs.fsyncSync = (fd) => {
    if (fs.fstatSync(fd).ino === inode) {
      if (failing) throw Object.assign(new Error("legacy sync failed"), { code: "EIO" });
      synced = true;
    }
    sync(fd);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => new FileStore(path), { code: "EIO" });
    failing = false;
    assert.equal(new FileStore(path).isSubmitted("0xactive"), true);
    assert.equal(synced, true);
    assert.equal(readFileSync(path, "utf8"), original);
  } finally {
    fs.fsyncSync = sync;
    syncBuiltinESMExports();
  }
});

test("reopening a journal syncs its directory before the next append", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-journal-directory-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  new FileStore(path).claimForSubmission("0xearlier");
  const before = readFileSync(path);
  const sync = fs.fsyncSync;
  let failDirectorySync = true;
  fs.fsyncSync = (fd) => {
    if (failDirectorySync && fs.fstatSync(fd).isDirectory()) {
      throw Object.assign(new Error("directory sync failed"), { code: "EIO" });
    }
    sync(fd);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => new FileStore(path), { code: "EIO" });
    assert.deepEqual(readFileSync(path), before);
    failDirectorySync = false;
    const store = new FileStore(path);
    store.claimForSubmission("0xlater");
    assert.equal(new FileStore(path).isSubmitted("0xlater"), true);
  } finally {
    fs.fsyncSync = sync;
    syncBuiltinESMExports();
  }
});

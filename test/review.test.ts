import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { x402ResourceServer } from "@x402/core/server";
import { paymentMiddleware } from "@x402/express";
import { declareDiscoveryExtension } from "@x402/extensions/bazaar";
import express from "express";
import type { AddressInfo } from "node:net";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { RateLimit } from "../src/facilitator/app.js";
import { Catalog } from "../src/facilitator/catalog.js";
import { FileStore, MemoryStore, NONCE_USED_GRACE_MS, RESULT_TTL_MS, type SettledStore } from "../src/facilitator/store.js";
import { EOA_SCHEME, IncentivEoaTxFacilitatorScheme, IncentivEoaTxScheme, IncentivUserOpFacilitatorScheme, IncentivUserOpScheme, MAINNET, NETWORK, SCHEME } from "../src/index.js";
import { deadlineMarker } from "../src/eoa.js";
import { opFromWire, transferCall } from "../src/userop.js";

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
    protected override save() {
      if (this.fail) throw new Error("write failed");
      super.save();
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
    const stored = JSON.parse(readFileSync(path, "utf8")) as { submitted: Record<string, number> };
    assert.equal(stored.submitted[hash], now - NONCE_USED_GRACE_MS);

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
    const store = new FileStore(join(dir, "settled.json"));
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

test("FileStore writes a resent claim before the payment can be submitted again", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-directory-resend-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "settled.json");
  const store = new FileStore(path);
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
  const store = new FileStore(path);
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

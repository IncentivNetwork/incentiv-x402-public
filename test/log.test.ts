import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";
import { declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { encodeFunctionData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { erc20Abi } from "../src/abi.js";
import { guardLog } from "../src/decode.js";
import { deadlineMarker } from "../src/eoa.js";
import { createFacilitatorApp } from "../src/facilitator/app.js";
import { Catalog } from "../src/facilitator/catalog.js";
import { FileStore } from "../src/facilitator/store.js";
import { EOA_SCHEME, IncentivEoaTxFacilitatorScheme, IncentivUserOpFacilitatorScheme, MAINNET, NETWORK } from "../src/index.js";

type Line = Record<string, unknown>;

const KINDS = ["throws", "rejects"] as const;

/** A logger that fails on every line after noting its event: by throwing, or by returning a rejected promise. */
function failingLog(kind: (typeof KINDS)[number], events: unknown[]): (line: Line) => void {
  return kind === "throws"
    ? (line) => {
        events.push(line.event);
        throw new Error("the log is down");
      }
    : async (line) => {
        events.push(line.event);
        throw new Error("the log is down");
      };
}

/** What reaches the process unhandled while `run` goes and for a few turns after it. */
async function unhandledDuring(run: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = [];
  const note = (e: unknown) => void seen.push(e);
  process.on("unhandledRejection", note);
  process.on("uncaughtException", note);
  try {
    await run();
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
  } finally {
    process.off("unhandledRejection", note);
    process.off("uncaughtException", note);
  }
  return seen;
}

const merchant = "0x832166144c59Ed3524878441fa67F91615d2133B";
const requirements = { scheme: EOA_SCHEME, network: NETWORK, asset: MAINNET.usdc, amount: "10000", payTo: merchant, maxTimeoutSeconds: 120, extra: {} };
const payer = privateKeyToAccount(generatePrivateKey());
const now = Date.parse("2026-11-20T00:00:00Z");
const signedTransaction = await payer.signTransaction({
  type: "eip1559",
  chainId: MAINNET.chainId,
  to: MAINNET.usdc,
  value: 0n,
  data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [merchant, 10_000n] }),
  nonce: 0,
  gas: 60_000n,
  maxFeePerGas: 48_000_000_000_000n,
  maxPriorityFeePerGas: 1_000_000_000n,
  accessList: [{ address: deadlineMarker(Math.floor(now / 1000) + 60), storageKeys: [] }],
});
const payment = { x402Version: 2, resource: { url: "https://api.example.com/weather" }, accepted: requirements, payload: { signedTransaction } };
const bazaar = () => {
  const ext = declareDiscoveryExtension({ output: { example: { ok: true } } });
  (ext.bazaar as unknown as { info: { input: Record<string, unknown> } }).info.input.method = "GET";
  return ext.bazaar;
};
const listed = { ...payment, extensions: { bazaar: bazaar() } };
const settled = { success: true, payer: payer.address, transaction: `0x${"01".repeat(32)}`, network: NETWORK, amount: "10000" };

/** The app's answers to a verify the scheme logs, a settle the app logs with a catalog that throws, and an error the app logs. */
async function appAnswers(log: (line: Line) => void) {
  const catalog = new Catalog(undefined, undefined, log);
  catalog.recordVerified = async () => {
    throw Object.create(null);
  };
  const { app, eoaScheme, close } = createFacilitatorApp({ discovery: true, catalog, log, now: () => now });
  Object.assign((eoaScheme as unknown as { chain: { client: object } }).chain.client, {
    getTransactionCount: async () => {
      throw new Error("the RPC is down");
    },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, paymentPayload: unknown) => {
    const r = await fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paymentPayload, paymentRequirements: requirements }),
    });
    return { status: r.status, body: await r.text(), extension: r.headers.get("extension-responses") };
  };
  try {
    const verified = await post("/verify", payment);
    eoaScheme.settle = async () => settled as never;
    const settledAnswer = await post("/settle", listed);
    eoaScheme.verify = async () => {
      throw new Error("the scheme is broken");
    };
    const failed = await post("/verify", payment);
    return [verified, settledAnswer, failed];
  } finally {
    close();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("a failing logger neither ends the facilitator app nor changes its answers", async () => {
  const logged: Line[] = [];
  const expected = await appAnswers((line) => void logged.push(line));
  const events = logged.map((l) => l.event);
  assert.deepEqual(events, ["unexpected_error", "settle", "catalog_error", "catalog_rejected", "error"]);
  assert.equal(JSON.parse(expected[0]!.body).invalidReason, "unexpected_verify_error");
  assert.equal(expected[1]!.status, 200);
  assert.deepEqual(JSON.parse(expected[1]!.body), settled);
  assert.equal(logged.find((line) => line.event === "catalog_error")?.error, "unprintable error");
  assert.deepEqual([expected[2]!.status, expected[2]!.body], [500, JSON.stringify({ error: "internal_error" })]);
  for (const kind of KINDS) {
    const seen: unknown[] = [];
    let answers: Awaited<ReturnType<typeof appAnswers>> | undefined;
    const unhandled = await unhandledDuring(async () => {
      answers = await appAnswers(failingLog(kind, seen));
    });
    assert.deepEqual(unhandled, [], `${kind}: nothing reaches the process unhandled`);
    assert.deepEqual(answers, expected, `${kind}: the answers are those with a working logger`);
    assert.deepEqual(seen, events, `${kind}: every line still reaches the logger`);
  }
});

test("a failing logger changes no answer of a facilitator scheme built on its own", async () => {
  const broken = {
    get x402Version(): number {
      throw new Error("the payload is broken");
    },
  };
  for (const Scheme of [IncentivEoaTxFacilitatorScheme, IncentivUserOpFacilitatorScheme]) {
    for (const kind of KINDS) {
      const seen: unknown[] = [];
      let answer: unknown;
      const unhandled = await unhandledDuring(async () => {
        answer = await new Scheme({ log: failingLog(kind, seen) }).verify(broken as never, requirements as never);
      });
      assert.deepEqual(unhandled, [], `${Scheme.name} ${kind}: nothing reaches the process unhandled`);
      assert.deepEqual(answer, { isValid: false, invalidReason: "unexpected_verify_error", invalidMessage: "internal error" }, `${Scheme.name} ${kind}`);
      assert.deepEqual(seen, ["unexpected_error"], `${Scheme.name} ${kind}`);
    }
  }
});

test("a failing logger neither stops a catalog from loading nor ends a failed background save", async (t) => {
  for (const kind of KINDS) {
    const dir = mkdtempSync(join(tmpdir(), "x402-log-catalog-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const seen: unknown[] = [];
    const unhandled = await unhandledDuring(async () => {
      const path = join(dir, "catalog.json");
      writeFileSync(path, "{\"truncated");
      const loaded = new Catalog(path, Date.now, failingLog(kind, seen));
      assert.equal(loaded.list({}).pagination.total, 0, `${kind}: the catalog starts empty`);
      assert.equal(readdirSync(dir).filter((f) => f.startsWith("catalog.json.corrupt-")).length, 1, `${kind}: the bad file is moved aside`);

      const notADir = join(dir, "file");
      writeFileSync(notADir, "");
      const unwritable = new Catalog(join(notADir, "catalog.json"), Date.now, failingLog(kind, seen));
      unwritable.record(listed as never, requirements);
      const timer = () => clearTimeout((unwritable as unknown as { saveTimer?: NodeJS.Timeout }).saveTimer);
      timer();
      await (unwritable as unknown as { writeInBackground(): Promise<void> }).writeInBackground();
      timer();
      assert.equal(unwritable.list({}).pagination.total, 1, `${kind}: the catalog keeps the entry it could not save`);
    });
    assert.deepEqual(unhandled, [], `${kind}: nothing reaches the process unhandled`);
    assert.deepEqual(seen, ["catalog_load_failed", "catalog_save_failed"], kind);
  }
});

test("a failing logger does not stop a file store from restoring its missing journal", async (t) => {
  for (const kind of KINDS) {
    const dir = mkdtempSync(join(tmpdir(), "x402-log-store-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "settled.json");
    const seen: unknown[] = [];
    const unhandled = await unhandledDuring(async () => {
      const store = new FileStore(path, failingLog(kind, seen));
      store.set("0xreported", settled as never);
      store.claimForSubmission("0xactive");
      rmSync(path);
      store.claimForSubmission("0xactive");
      store.claim("0xnext");
      const reopened = new FileStore(path);
      assert.equal(reopened.isSubmitted("0xactive"), true, kind);
      assert.equal(reopened.isClaimed("0xnext"), true, kind);
    });
    assert.deepEqual(unhandled, [], `${kind}: nothing reaches the process unhandled`);
    assert.deepEqual(seen, ["store_missing"], kind);
  }
});

test("a log option that is not a function is refused at construction, and null means none was given", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-log-type-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const log of [console, "stderr", 0] as never[]) {
    const label = log === console ? "console" : JSON.stringify(log);
    assert.throws(() => createFacilitatorApp({ log }), TypeError, `createFacilitatorApp: ${label}`);
    assert.throws(() => new IncentivEoaTxFacilitatorScheme({ log }), TypeError, `EOA scheme: ${label}`);
    assert.throws(() => new IncentivUserOpFacilitatorScheme({ log }), TypeError, `user operation scheme: ${label}`);
    assert.throws(() => new Catalog(undefined, undefined, log), TypeError, `Catalog: ${label}`);
    assert.throws(() => new FileStore(join(dir, "settled.json"), log), TypeError, `FileStore: ${label}`);
  }
  assert.doesNotThrow(() => createFacilitatorApp({ log: null }), "createFacilitatorApp: null");
  assert.doesNotThrow(() => new IncentivEoaTxFacilitatorScheme({ log: null }), "EOA scheme: null");
  assert.doesNotThrow(() => new IncentivUserOpFacilitatorScheme({ log: null }), "user operation scheme: null");
  assert.doesNotThrow(() => new Catalog(undefined, undefined, null), "Catalog: null");
  assert.doesNotThrow(() => new FileStore(join(dir, "settled.json"), null), "FileStore: null");
});

test("the guard calls the logger itself, with the caller's receiver", () => {
  let receiver: unknown;
  const component = { log: guardLog(function (this: unknown) { receiver = this; }) };
  component.log({ event: "x" });
  assert.equal(receiver, component);
  // A function's own `call` property is not the logger.
  let called = false;
  guardLog(Object.assign(() => { called = true; }, { call: () => {} }))({ event: "x" });
  assert.equal(called, true);
});

test("the guard handles each rejection that await reaches", async () => {
  class SubPromise<T> extends Promise<T> {}
  const returns: Record<string, () => unknown> = {
    "a rejected promise with its own catch": () => {
      const p = Promise.reject(new Error("the log is down"));
      Object.defineProperty(p, "catch", { value: () => p });
      return p;
    },
    "a rejected promise whose then is read as missing first": () => {
      const p = Promise.reject(new Error("the log is down"));
      let reads = 0;
      Object.defineProperty(p, "then", { get: () => (reads++ === 0 ? undefined : Promise.prototype.then) });
      return p;
    },
    "a rejected promise of a subclass": () => SubPromise.reject(new Error("the log is down")),
    "a rejected promise of another realm": () => vm.runInNewContext('Promise.reject(new Error("the log is down"))'),
    "a thenable that rejects": () => ({ then: (_: unknown, reject: (e: unknown) => void) => reject(new Error("the log is down")) }),
    "a thenable whose then throws": () => ({
      get then(): never {
        throw new Error("the log is down");
      },
    }),
  };
  for (const [name, result] of Object.entries(returns)) {
    const unhandled = await unhandledDuring(async () => {
      guardLog(() => result() as void)({ event: "x" });
    });
    assert.deepEqual(unhandled, [], `${name}: nothing reaches the process unhandled`);
  }
});

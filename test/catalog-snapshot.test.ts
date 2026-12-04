import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import {
  CATALOG_COMPETITION_BYTES,
  competitionExceedsBudget,
  writeCatalogSnapshot,
  writeCatalogSnapshotInWorker,
  type CatalogSnapshot,
} from "../src/facilitator/catalog-snapshot.js";

/** The UTF-8 bytes `entry` and `schemesPaid` add to a saved file: what the disk budget counts. */
const detailBytes = (saved: { pending?: { versions: object[] }[]; [key: string]: unknown }) => {
  const all = JSON.stringify(saved);
  const bare = JSON.stringify(saved, (field, value) => (field === "entry" || field === "schemesPaid" ? undefined : value));
  return Buffer.byteLength(all) - Buffer.byteLength(bare);
};

test("synchronous and background snapshots keep every score and cap UTF-8 details", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-catalog-snapshot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, "catalog.json");
  const syncPath = join(dir, "sync.json");
  const entry = { description: "界".repeat(4_000) };
  const waiting = Array.from({ length: 800 }, (_, key) => ({ key, versions: [{ score: key, fingerprint: `${key}`, entry }] }));
  const snapshot: CatalogSnapshot = {
    entries: [{ key: "GET https://example.com/", entry: { resource: "https://example.com/" }, alternatives: [{ score: 1, entry }] }],
    pending: waiting.toReversed().map((row) => ({ domain: "example.com", row })),
    merchantVerified: true,
  };
  await writeCatalogSnapshotInWorker(path, snapshot);
  writeCatalogSnapshot(syncPath, snapshot);
  assert.deepEqual(readFileSync(path), readFileSync(syncPath));

  const saved = JSON.parse(readFileSync(path, "utf8"));
  const { pending, ...served } = saved;
  const key = snapshot.entries[0]!.key;
  assert.equal(served[key].resource, "https://example.com/");
  assert.equal(served.merchantVerified, true);
  assert.deepEqual(pending.map(({ key, versions: [{ score, fingerprint }] }: typeof waiting[number]) => ({ key, score, fingerprint })),
    waiting.map(({ key, versions: [{ score, fingerprint }] }) => ({ key, score, fingerprint })), "every waiting row keeps its score, in order");
  const detailed = pending.filter((row: typeof waiting[number]) => row.versions[0]!.entry);
  assert.ok(detailed.length < waiting.length, "some details exceeded the disk budget");
  assert.deepEqual(detailed, waiting.slice(-detailed.length), "the newest waiting rows keep their details");
  assert.ok(detailBytes(saved) <= CATALOG_COMPETITION_BYTES);
});

test("recent waiting routes cannot crowd out the details of other domains or alternate versions", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-catalog-fairness-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, "catalog.json");
  const version = { score: 1, entry: { description: "界".repeat(4_000) } };
  const versions = [1, 2, 3].map((score) => ({ ...version, score }));
  const pending: CatalogSnapshot["pending"] = Array.from({ length: 250 }, (_, key) => ({
    domain: `busy-${Math.floor(key / 50)}.example`,
    row: { key, versions },
  }));
  const quiet = { key: "quiet", versions: [version] };
  pending.push({ domain: "quiet.example", row: quiet });
  await writeCatalogSnapshotInWorker(path, {
    entries: [{ key: "served", domain: "quiet.example", entry: { resource: "https://quiet.example" }, alternatives: [version] }],
    pending,
    merchantVerified: true,
  });
  const saved = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(saved.pending.length, pending.length);
  assert.ok(saved.pending.some((row: { versions: { entry?: unknown }[] }) => !row.versions[0]!.entry));
  assert.deepEqual(saved.pending[0], quiet);
  assert.deepEqual(saved.served.alternatives, [version]);
  assert.ok(detailBytes(saved) <= CATALOG_COMPETITION_BYTES);
});

test("an alternate version takes its turn before later waiting routes fill the disk budget", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-catalog-turns-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, "catalog.json");
  const row = (key: string, bytes: number) => {
    const overhead = Buffer.byteLength(',"entry":{"description":""}');
    return { key, versions: [{ score: 1, fingerprint: key, entry: { description: "a".repeat(bytes - overhead) } }] };
  };
  const first = row("first", 4 * 1024 * 1024);
  // If the second waiting route took its turn before the alternate, only one detail byte would remain.
  const second = row("second", CATALOG_COMPETITION_BYTES - 4 * 1024 * 1024 - 1);
  const alternatives = [{ score: 1, entry: { description: "alternate" } }];
  writeCatalogSnapshot(path, {
    entries: [{ key: "serving", entry: {}, alternatives }],
    pending: [{ domain: "waiting.example", row: first }, { domain: "waiting.example", row: second }],
    merchantVerified: false,
  });
  const saved = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(saved.serving.alternatives, alternatives);
  assert.deepEqual(saved.pending, [{ key: second.key, versions: [{ score: 1, fingerprint: second.key }] }, first]);
  assert.ok(detailBytes(saved) <= CATALOG_COMPETITION_BYTES);
});

test("snapshots retain alternate versions when the competition fits", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-catalog-alternative-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, "catalog.json");
  const entry = { resource: "https://example.com/" };
  const alternatives = [{ entry, score: 1 }];
  writeCatalogSnapshot(path, { entries: [{ key: "listing", entry, alternatives }], pending: [], merchantVerified: false });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { listing: { ...entry, alternatives } });
});

test("a snapshot keeps the strongest alternate's details when the budget cannot fit both versions", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-catalog-partial-alternatives-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, "catalog.json");
  const strongest = { score: 20, fingerprint: "s", entry: { description: "s".repeat(100) } };
  const weaker = { score: 10, fingerprint: "w", entry: { description: "w".repeat(100) } };
  // The waiting row's details leave room for one alternate version's.
  const waiting = { key: "waiting", versions: [{ score: 1, entry: { listing: "a".repeat(CATALOG_COMPETITION_BYTES - 220) } }] };
  writeCatalogSnapshot(path, {
    entries: [{ key: "serving", entry: {}, alternatives: [strongest, weaker] }],
    pending: [{ domain: "waiting.example", row: waiting }],
    merchantVerified: false,
  });
  const saved = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(saved.pending, [waiting]);
  assert.deepEqual(saved.serving.alternatives, [strongest, { score: 10, fingerprint: "w" }]);
  assert.ok(detailBytes(saved) <= CATALOG_COMPETITION_BYTES);
});

test("a smaller alternate keeps its details when the stronger version cannot fit", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-catalog-smaller-alternate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, "catalog.json");
  const strongest = { score: 20, fingerprint: "strongest", entry: { description: "s".repeat(400) } };
  const smaller = { score: 10, fingerprint: "smaller", entry: { description: "small" } };
  const waiting = { key: "waiting", versions: [{ score: 30, entry: { description: "a".repeat(CATALOG_COMPETITION_BYTES - 220) } }] };
  writeCatalogSnapshot(path, {
    entries: [{ key: "serving", entry: {}, alternatives: [strongest, smaller] }],
    pending: [{ domain: "waiting.example", row: waiting }],
    merchantVerified: false,
  });
  const saved = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(saved.serving.alternatives, [{ score: 20, fingerprint: "strongest" }, smaller]);
  assert.equal(competitionExceedsBudget(saved.pending, [saved.serving]), false);
});

test("a snapshot stays valid JSON when an empty entry keeps alternate versions", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-catalog-empty-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, "catalog.json");
  const alternatives = [{ score: 1 }];
  writeCatalogSnapshot(path, { entries: [{ key: "listing", entry: {}, alternatives }], pending: [], merchantVerified: false });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { listing: { alternatives } });
});

test("a catalog worker that does not finish in time is reported at once, and the save fails once it has stopped", { timeout: 30_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-catalog-timeout-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  // A worker blocked in a disk call stops only when the call returns, so its stop is held here.
  let stop!: () => void;
  const stopping = new Promise<void>((resolve) => { stop = resolve; });
  const terminate = Worker.prototype.terminate;
  t.mock.method(Worker.prototype, "terminate", async function (this: Worker) {
    await stopping;
    return terminate.call(this);
  });
  let report!: (error: Error) => void;
  const reported = new Promise<Error>((resolve) => { report = resolve; });
  let failed = false;
  const saving = writeCatalogSnapshotInWorker(join(dir, "catalog.json"), { entries: [], pending: [], merchantVerified: false }, {
    timeoutMs: 1,
    onTimeout: report,
  });
  void saving.catch(() => { failed = true; });
  const error = await reported;
  assert.match(error.message, /did not finish in 1 ms/);
  await setImmediate();
  assert.equal(failed, false, "the save keeps its slot until the worker has stopped");
  stop();
  await assert.rejects(saving, (e) => e === error);
});

test("a catalog worker that does not finish in time fails the save even when reporting it throws", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-catalog-timeout-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  await assert.rejects(
    writeCatalogSnapshotInWorker(join(dir, "catalog.json"), { entries: [], pending: [], merchantVerified: false }, {
      timeoutMs: 1,
      onTimeout: () => { throw new Error("the log is down"); },
    }),
    /did not finish in 1 ms/,
  );
});

test("a catalog worker saves when started from an inline Node module or with process-wide Node options", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "x402-catalog-inline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, "catalog.json");
  const module = new URL("../src/facilitator/catalog-snapshot.ts", import.meta.url).href;
  const script = `import { writeCatalogSnapshotInWorker } from ${JSON.stringify(module)};
    await writeCatalogSnapshotInWorker(${JSON.stringify(path)}, { entries: [], pending: [], merchantVerified: false });`;
  const file = join(dir, "save.mts");
  writeFileSync(file, script);
  // A worker given an explicit list refuses process-wide options such as --max-old-space-size.
  const runs = [
    { args: ["--input-type=module"] },
    { args: ["--input-type", "module"] },
    { args: ["--max-old-space-size=256", "--input-type=module"] },
    { args: ["--max-old-space-size=256", file], input: "" },
    { args: [], nodeOptions: "--input-type=module --max-old-space-size=256" },
  ];
  for (const { args, input = script, nodeOptions } of runs) {
    rmSync(path, { force: true });
    const env = nodeOptions ? { ...process.env, NODE_OPTIONS: nodeOptions } : process.env;
    // A cold start with tsx takes seconds while other test files run; the limit only stops a hung child.
    execFileSync(process.execPath, ["--import", "tsx", ...args], { input, env, timeout: 60_000 });
    assert.equal(readFileSync(path, "utf8"), "{}");
  }
});

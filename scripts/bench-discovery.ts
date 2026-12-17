/**
 * Discovery catalog benchmark on synthetic catalogs (scripts/synthetic-catalog.ts).
 *
 *   node --import tsx scripts/bench-discovery.ts [--root <checkout>] [--sizes 653,2000,5000] [--load] [--out results.json]
 *
 * `--root` runs the catalog of another checkout (such as a v0.2.1 worktree) on the same data, for comparison. Reads
 * are timed with their JSON serialization, as the facilitator sends them: median and p95 over many runs, from a
 * warm catalog ("repeat") and, for this release, right after a write ("after write"). `--load` adds a run at the
 * largest size with near-limit listings, competing versions and a full waiting pool: reload time, background and
 * shutdown save times while reads and paid writes go on, the longest event-loop pause and the peak resident memory.
 * Catalogs a release cannot hold whole (over 50 per recipient or 2,000 in all for v0.2.1) are measured only where they fit.
 *
 * Half the paid writes update listings already published (the load catalog holds UPDATE_ROUTES of the signing
 * merchant), the other half are new routes, which a full catalog puts in the waiting pool or refuses. Each outcome is
 * counted, and the run fails if no update succeeded. A background save counts only once its snapshot is published;
 * failed and timed-out saves (`catalog_save_failed`, `catalog_save_timeout`) are reported apart from the timings.
 *
 * For capacity planning, `--max-entries` and `--max-waiting` raise the catalog's limits (the load run's waiting pool
 * follows `--waiting`), and `--prebuilt <dir>` keeps generated catalog files there, so a file can be generated once
 * outside a memory-limited container (`--generate-only`) and the run inside measures only the catalog. Synthetic
 * payments are dated up to six days before the file was made, and the catalog loads it at the current time, so a
 * kept file is used for 12 hours only (`MAX_KEPT_AGE_MS`): after that a waiting route would pass the seven days that
 * keep it and listings would become replaceable. `--generate-only` makes an older file again; a measuring run refuses
 * one. Each run reports what the catalog actually loaded and stops if it is not the shape it asked for.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { monitorEventLoopDelay, PerformanceObserver } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { declareDiscoveryExtension } from "@x402/extensions/bazaar";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { privateKeyToAccount } from "viem/accounts";
import { EOA_SCHEME, MAINNET, NETWORK } from "../src/constants.js";
import { COMMON_WORD, RARE_WORD, payerAddress, syntheticCatalog, writeCatalogFile, type CatalogShape } from "./synthetic-catalog.js";

const { values: args } = parseArgs({
  options: {
    root: { type: "string" },
    sizes: { type: "string", default: "653,2000,5000" },
    load: { type: "boolean", default: false },
    "load-size": { type: "string" },
    utf8: { type: "boolean", default: false },
    runs: { type: "string", default: "300" },
    out: { type: "string" },
    "max-per-merchant": { type: "string", default: "50" },
    "read-rate": { type: "string", default: "20" },
    "write-rate": { type: "string", default: "5" },
    "max-entries": { type: "string" },
    "max-waiting": { type: "string" },
    waiting: { type: "string", default: "2000" },
    prebuilt: { type: "string" },
    "generate-only": { type: "boolean", default: false },
  },
});
const root = resolve(args.root ?? join(import.meta.dirname, ".."));
const { Catalog, createMerchantListingExtension } = await import(join(root, "src/facilitator/catalog.ts")) as typeof import("../src/facilitator/catalog.js");
const { OriginVerifier, originOf } = await import(join(root, "src/facilitator/origin-verifier.ts")) as typeof import("../src/facilitator/origin-verifier.js");
const { CATALOG_LIMITS } = await import(join(root, "src/facilitator/catalog.ts")) as typeof import("../src/facilitator/catalog.js");
if (args["max-entries"]) CATALOG_LIMITS.maxEntries = Number(args["max-entries"]);
if (args["max-waiting"]) CATALOG_LIMITS.maxPendingKeys = Number(args["max-waiting"]);
type CatalogT = InstanceType<typeof Catalog>;

if (args["generate-only"] && !args.prebuilt) throw new Error("--generate-only needs --prebuilt, where the files are kept");
const runs = Number(args.runs);
const listingAccount = privateKeyToAccount(`0x${"17".repeat(32)}`);
const LA = listingAccount.address;
const client = { request: async () => "0x" } as never;

class Everyone extends Set<string> {
  constructor() {
    super([LA.toLowerCase()]);
  }
  override has() {
    return true;
  }
}

const ms = (x: number) => Math.round(x * 1000) / 1000;
function summary(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
  return { median: ms(at(0.5)), p95: ms(at(0.95)) };
}

/** A catalog loaded from a synthetic file, with every origin confirmed by a stub that confirms everything. */
async function loaded(dir: string, shape: CatalogShape) {
  // Every parameter of the shape is in the name (a hash of all of them), so a kept file is reused only for the same shape.
  const params = createHash("sha256").update(JSON.stringify(shape)).digest("hex").slice(0, 12);
  const name = `catalog-${shape.listings}-${shape.waiting ?? 0}-${shape.utf8 ? "utf8" : "ascii"}-${shape.full ? "full" : "small"}-${params}.json`;
  const path = join(dir, name);
  const kept = args.prebuilt && join(args.prebuilt, name);
  // When the kept file was made, beside it: a copy's modification time can be newer than its contents.
  const madeAt = kept && `${kept}.made`;
  const age = madeAt && existsSync(kept) && existsSync(madeAt) ? Date.now() - Number(readFileSync(madeAt, "utf8")) : undefined;
  const fresh = age !== undefined && age >= 0 && age <= MAX_KEPT_AGE_MS;
  if (kept && existsSync(kept) && !fresh && !args["generate-only"]) {
    throw new Error(`${kept} was made ${age === undefined ? "at an unknown time" : `${(age / HOUR).toFixed(1)} h ago`}, over ${MAX_KEPT_AGE_MS / HOUR} h: make it again with --generate-only`);
  }
  const reused = fresh;
  if (reused) {
    copyFileSync(kept!, path);
  } else {
    const now = Date.now();
    const { listings, waiting } = syntheticCatalog({ ...shape, now });
    writeCatalogFile(path, listings, waiting);
    if (kept) {
      copyFileSync(path, kept);
      writeFileSync(madeAt!, String(now));
    }
  }
  if (args["generate-only"]) {
    if (!kept || !existsSync(kept)) throw new Error(`${name} was not written to --prebuilt`);
    console.log(`${reused ? "reused" : "generated"} ${kept} (${(statSync(kept).size / 2 ** 20).toFixed(1)} MiB)`);
    return undefined;
  }
  const started = performance.now();
  const catalog = new Catalog(path, Date.now, (line) => events.push(line as { event?: string }));
  const reloadMs = performance.now() - started;
  const verifier = new OriginVerifier(() => performance.now(), async () => new Everyone());
  catalog.requireOriginControl(verifier);
  // Every origin the loaded catalog names: a key is "<method> <url> <network> <payTo>".
  const { entries, pending } = catalog as unknown as { entries: Map<string, unknown>; pending: Map<string, unknown> };
  const origins = new Set([...entries.keys(), ...pending.keys()].map((key) => originOf(key.split(" ")[1]!)));
  for (const origin of origins) await verifier.check(origin, true);
  // What the release loaded, against what the shape asked for within its limits.
  const listed = catalog.list({}).pagination.total;
  const waiting = pending.size;
  const intended = { listings: Math.min(shape.listings, CATALOG_LIMITS.maxEntries), waiting: Math.min(shape.waiting ?? 0, CATALOG_LIMITS.maxPendingKeys) };
  return { catalog, path, reloadMs, loaded: { listings: listed, waiting }, intended };
}

/** Ends a --generate-only run once its files are written. */
class Exit extends Error {}

/** What the catalogs log: save failures and timeouts are counted from here. */
const events: { event?: string }[] = [];
const UPDATE_ROUTES = 40;
const HOUR = 60 * 60_000;
/** How long a kept file holds its shape: its payments are at most six days old when made, and seven make them stale. */
const MAX_KEPT_AGE_MS = 12 * HOUR;

/** Forget the cached order, as a write does, where the release has one. */
const invalidate = (catalog: CatalogT) => {
  const c = catalog as unknown as { order?: unknown };
  if ("order" in c) c.order = undefined;
};

const WORST_QUERY = "a e i o r s t n u qqqqqqqqqqqqqqqqqqqq";
const reads: Record<string, (c: CatalogT, total: number) => string> = {
  "list 20": (c) => JSON.stringify(c.list({ limit: 20 })),
  "list 100": (c) => JSON.stringify(c.list({ limit: 100 })),
  "list 100, deep offset": (c, total) => JSON.stringify(c.list({ limit: 100, offset: Math.max(0, total - 150) })),
  "list 20, one recipient": (c) => JSON.stringify(c.list({ limit: 20, payTo: "0x00000000000000000000000000000000b0000003" })),
  "search common, 20": (c) => JSON.stringify(c.search({ query: COMMON_WORD, limit: 20 })),
  "search common, 100": (c) => JSON.stringify(c.search({ query: COMMON_WORD, limit: 100 })),
  "search rare": (c) => JSON.stringify(c.search({ query: RARE_WORD, limit: 20 })),
  "search worst case (10 words)": (c) => JSON.stringify(c.search({ query: WORST_QUERY, limit: 20 })),
};

function timeReads(catalog: CatalogT, total: number, cold: boolean) {
  const out: Record<string, { median: number; p95: number }> = {};
  for (const [name, read] of Object.entries(reads)) {
    for (let i = 0; i < 20; i++) read(catalog, total);
    const samples: number[] = [];
    for (let i = 0; i < runs; i++) {
      if (cold) invalidate(catalog);
      const started = performance.now();
      read(catalog, total);
      samples.push(performance.now() - started);
    }
    out[name] = summary(samples);
  }
  return out;
}

async function signed(url: string): Promise<{ payload: PaymentPayload; requirements: PaymentRequirements }> {
  const requirements = { scheme: EOA_SCHEME, network: NETWORK, asset: MAINNET.usdc, amount: "1000", payTo: LA, maxTimeoutSeconds: 120, extra: {} } as PaymentRequirements;
  const ext = declareDiscoveryExtension({ output: { example: { ok: true } } });
  (ext.bazaar as unknown as { info: { input: Record<string, unknown> } }).info.input.method = "GET";
  const p = { x402Version: 2, resource: { url, description: "Weather" }, accepted: requirements, payload: {}, extensions: { bazaar: ext.bazaar } } as PaymentPayload;
  const extension = createMerchantListingExtension(LA, (data) => listingAccount.signTypedData(data), new URL(url).origin);
  const proof = await extension.enrichPaymentRequiredResponse!({}, {
    requirements: [requirements], resourceInfo: p.resource!, error: "Payment required",
    paymentRequiredResponse: { x402Version: 2, resource: p.resource!, accepts: [requirements], extensions: p.extensions },
  });
  return { payload: { ...p, extensions: { ...p.extensions, [extension.key]: proof } }, requirements };
}

const dir = mkdtempSync(join(tmpdir(), "x402-bench-"));
const results: Record<string, unknown> = { root, node: process.version, runs, at: new Date().toISOString() };
try {
  const readResults: Record<string, unknown> = {};
  for (const size of args.sizes.split(",").filter(Boolean).map(Number)) {
    const made = await loaded(dir, { listings: size, seed: size, perMerchant: Number(args["max-per-merchant"]) });
    if (!made) continue;
    const { catalog, reloadMs } = made;
    const total = catalog.list({}).pagination.total;
    if (total !== size) {
      readResults[size] = { skipped: `this release keeps ${total} of ${size} listings` };
      console.log(`${size}: skipped, this release keeps ${total}`);
      continue;
    }
    const repeat = timeReads(catalog, total, false);
    const afterWrite = "order" in (catalog as object) ? timeReads(catalog, total, true) : undefined;
    readResults[size] = { reloadMs: ms(reloadMs), repeat, afterWrite };
    console.log(`\n${size} listings (reload ${ms(reloadMs)} ms), ms per read with JSON: median / p95`);
    for (const name of Object.keys(reads)) {
      const r = repeat[name]!;
      const w = afterWrite?.[name];
      console.log(`  ${name.padEnd(30)} repeat ${String(r.median).padStart(8)} / ${String(r.p95).padStart(8)}${w ? `   after write ${String(w.median).padStart(8)} / ${String(w.p95).padStart(8)}` : ""}`);
    }
  }
  results.reads = readResults;

  if (args.load) {
    const size = Number(args["load-size"] ?? args.sizes.split(",").filter(Boolean).map(Number).at(-1) ?? 5_000);
    const gc = (globalThis as { gc?: () => void }).gc;
    gc?.();
    const baseRss = process.memoryUsage().rss;
    const shape: CatalogShape = {
      listings: size, waiting: Number(args.waiting), seed: 99, full: true, utf8: args.utf8, alternatives: 2, payers: 32,
      perMerchant: Number(args["max-per-merchant"]),
      // Published routes of the merchant that signs the writes, so half the writes update a listing.
      bigMerchant: { domain: "updates.example", payTo: LA, routes: UPDATE_ROUTES },
    };
    const made = await loaded(dir, shape);
    if (!made) throw new Exit();
    let catalog: CatalogT | undefined = made.catalog;
    const { path, reloadMs } = made;
    if (made.loaded.listings !== made.intended.listings || made.loaded.waiting !== made.intended.waiting) {
      throw new Error(`the catalog loaded ${JSON.stringify(made.loaded)}, not the intended ${JSON.stringify(made.intended)}`);
    }
    gc?.();
    const heapAfterLoad = process.memoryUsage().heapUsed;
    const rssAfterLoad = process.memoryUsage().rss;
    const fileBytes = statSync(path).size;
    const live = catalog!;
    const total = live.list({}).pagination.total;
    const fullReads = { repeat: timeReads(live, total, false), afterWrite: "order" in (live as object) ? timeReads(live, total, true) : undefined };
    const internals = live as unknown as { writeInBackground(): Promise<void>; changed(): void };
    // Merchants sign their listings, not the facilitator, so the writes are signed before the clock starts. Each write
    // is a paid listing the facilitator checks: the signature, the origin and the catalog's limits.
    const { entries } = live as unknown as { entries: Map<string, unknown> };
    const updateUrls = [...entries.keys()].filter((key) => key.endsWith(` ${LA.toLowerCase()}`)).map((key) => key.split(" ")[1]!);
    const expected = Math.min(UPDATE_ROUTES, size);
    if (updateUrls.length !== expected) throw new Error(`the catalog lists ${updateUrls.length} of the ${expected} routes to update`);
    const updateWrites = await Promise.all(updateUrls.map((url) => signed(url)));
    const newWrites = await Promise.all(Array.from({ length: 200 }, (_, i) => signed(`https://api.load${i}.example/r`)));
    const outcomes = { updates: {} as Record<string, number>, newRoutes: {} as Record<string, number> };
    const readRate = Number(args["read-rate"]);
    const writeRate = Number(args["write-rate"]);
    const delay = monitorEventLoopDelay({ resolution: 1 });
    delay.enable();
    const gcPauses: number[] = [];
    const gcObserver = new PerformanceObserver((list) => { for (const e of list.getEntries()) gcPauses.push(e.duration); });
    gcObserver.observe({ entryTypes: ["gc"] });
    let stop = false;
    let readCount = 0;
    let writeCount = 0;
    const started = performance.now();
    // Reads and paid writes at fixed rates (each read a list of 100 and a search), started on schedule whether or not
    // the event loop keeps up, as requests arriving from outside would be.
    const paced = (rate: number, work: (n: number) => Promise<void> | void) => (async () => {
      const inFlight: Promise<void>[] = [];
      for (let n = 0; !stop; n++) {
        const due = started + (n * 1_000) / rate;
        const wait = due - performance.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        if (stop) break;
        inFlight.push(Promise.resolve(work(n)));
      }
      await Promise.all(inFlight);
    })();
    const reader = paced(readRate, (n) => {
      JSON.stringify(live.list({ limit: 100, offset: (n * 100) % 1_000 }));
      JSON.stringify(live.search({ query: COMMON_WORD, limit: 20 }));
      readCount++;
    });
    const writer = paced(writeRate, async (n) => {
      const update = n % 2 === 0;
      const pool = update ? updateWrites : newWrites;
      const { payload, requirements } = pool[Math.floor(n / 2) % pool.length]!;
      const r = await live.recordVerified(payload, requirements, payerAddress(5_000_000 + n), client);
      const counts = update ? outcomes.updates : outcomes.newRoutes;
      const outcome = r.status === "success" ? "success" : r.rejectedReason ?? "rejected";
      counts[outcome] = (counts[outcome] ?? 0) + 1;
      writeCount++;
    });
    const saves: number[] = [];
    const failedSaves: { ms: number; events: string[] }[] = [];
    const state = live as unknown as { writing: boolean; generation: number; written: number; saveTimer?: NodeJS.Timeout };
    for (let i = 0; i < 5; i++) {
      // A save the writes scheduled may be running: this one would return at once, so wait for it.
      while (state.writing) await new Promise((r) => setTimeout(r, 10));
      internals.changed();
      // The save is timed here, not when its timer fires.
      clearTimeout(state.saveTimer);
      state.saveTimer = undefined;
      const generation = state.generation;
      const seen = events.length;
      const started = performance.now();
      await internals.writeInBackground();
      const took = performance.now() - started;
      const problems = events.slice(seen).map((e) => e.event ?? "").filter((e) => e === "catalog_save_failed" || e === "catalog_save_timeout");
      if (state.written >= generation && problems.length === 0) saves.push(took);
      else failedSaves.push({ ms: ms(took), events: problems });
    }
    stop = true;
    const elapsed = (performance.now() - started) / 1_000;
    await Promise.all([reader, writer]);
    delay.disable();
    gcObserver.disconnect();
    internals.changed();
    const flushStarted = performance.now();
    live.flush();
    const flushMs = performance.now() - flushStarted;
    const peakDuringSaves = process.resourceUsage().maxRSS * 1024;
    catalog = undefined;
    gc?.();
    const reloadStarted = performance.now();
    const reopened = new Catalog(path, Date.now, () => {});
    const reloadAfterMs = performance.now() - reloadStarted;
    const usage = process.resourceUsage();
    results.load = {
      shape: { ...shape, listed: total }, loaded: made.loaded, fileMiB: ms(fileBytes / 2 ** 20), reloadMs: ms(reloadMs), reloadAfterSavesMs: ms(reloadAfterMs),
      backgroundSaveMs: saves.length ? summary(saves) : null, publishedSaves: saves.length, failedSaves,
      flushMs: ms(flushMs), readsDuringSaves: readCount, writesDuringSaves: writeCount, writeOutcomes: outcomes,
      targetRates: { readsPerSecond: readRate, writesPerSecond: writeRate },
      achievedRates: { reads: ms(readCount / elapsed), writes: ms(writeCount / elapsed) },
      gcPausesMs: { count: gcPauses.length, total: ms(gcPauses.reduce((a, b) => a + b, 0)), max: ms(Math.max(0, ...gcPauses)) },
      eventLoopDelayMs: { p50: ms(delay.percentile(50) / 1e6), p99: ms(delay.percentile(99) / 1e6), max: ms(delay.max / 1e6) },
      rssBeforeLoadMiB: Math.round(baseRss / 2 ** 20), rssAfterLoadMiB: Math.round(rssAfterLoad / 2 ** 20),
      heapAfterLoadMiB: Math.round(heapAfterLoad / 2 ** 20), peakRssDuringSavesMiB: Math.round(peakDuringSaves / 2 ** 20),
      peakRssMiB: Math.round(usage.maxRSS / 1024),
      reloadedListings: reopened.list({}).pagination.total,
      reads: fullReads,
    };
    console.log("\nload", JSON.stringify(results.load, null, 2));
  }
  if (args.out) await writeFile(args.out, JSON.stringify(results, null, 2));
  const load = results.load as { writeOutcomes: { updates: Record<string, number> } } | undefined;
  if (load && !load.writeOutcomes.updates.success) throw new Error("no write updated a published listing: the update workload did not run");
} catch (e) {
  if (!(e instanceof Exit)) throw e;
} finally {
  rmSync(dir, { recursive: true, force: true });
}

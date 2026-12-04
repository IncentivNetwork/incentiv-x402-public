import { closeSync, fsyncSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Worker } from "node:worker_threads";

export const CATALOG_COMPETITION_BYTES = 8 * 1024 * 1024;
const BATCH_SIZE = 32;
/** A full catalog saves in about two seconds (docs/DEPLOY.md), so a worker still running after this has stalled. */
export const CATALOG_SNAPSHOT_TIMEOUT_MS = 60_000;

/** A saved version: its score and fingerprint always, its details (`entry`, `schemesPaid`) only within the budget. */
type SavedVersion = { entry?: unknown; schemesPaid?: unknown; [field: string]: unknown };

export interface CatalogSnapshot {
  /** An entry's or a waiting row's `payers` can be the catalog's own Map, written as an object. */
  entries: { key: string; domain?: string; entry: object; alternatives?: SavedVersion[] }[];
  /** Newest payment first, in the order waiting rows are considered for the disk budget. */
  pending: { domain: string; row: { versions: SavedVersion[] } }[];
  merchantVerified: boolean;
}

const withoutDetails = ({ entry: _entry, schemesPaid: _schemes, ...score }: SavedVersion) => score;

/** The UTF-8 bytes a version's details add to its JSON: what the disk budget counts. */
function detailBytes(version: SavedVersion) {
  return Buffer.byteLength(JSON.stringify(version)) - Buffer.byteLength(JSON.stringify(withoutDetails(version)));
}

/** Count saved details until they cross the disk budget, without serializing the rest of the catalog. */
export function competitionExceedsBudget(pending: unknown, entries: Iterable<{ alternatives?: unknown }>) {
  try {
    let bytes = 0;
    const rows: unknown[] = Array.isArray(pending) ? pending : [];
    for (const versions of [...rows.map((row) => (row as { versions?: unknown } | null)?.versions), ...[...entries].map((row) => row?.alternatives)]) {
      if (!Array.isArray(versions)) continue;
      for (const version of versions) if (version && typeof version === "object") bytes += detailBytes(version as SavedVersion);
      if (bytes > CATALOG_COMPETITION_BYTES) return true;
    }
    return false;
  } catch {
    // Rewrite malformed legacy metadata the loader discarded.
    return true;
  }
}

/** Give each domain a turn before keeping another row from the same domain. */
function* byDomain<T extends { domain?: string }>(items: Iterable<T>) {
  const groups = new Map<string | undefined, T[]>();
  for (const item of items) {
    const group = groups.get(item.domain);
    if (group) group.push(item);
    else groups.set(item.domain, [item]);
  }

  let active = [...groups.values()];
  for (let index = 0; active.length; index++) {
    const next: T[][] = [];
    for (const group of active) {
      yield group[index]!;
      if (index + 1 < group.length) next.push(group);
    }
    active = next;
  }
}

function serialize({ entries, pending, merchantVerified }: CatalogSnapshot): string {
  // Every waiting route and competing version is saved with its score. Their details share the budget, counted in
  // UTF-8 bytes; those left out come back with the version's next payment.
  let remaining = CATALOG_COMPETITION_BYTES;
  // Versions come strongest first. Skip details that cannot fit so smaller versions can still keep theirs.
  const detailed = new Map<object, Set<number>>();
  const keep = (row: object, versions: SavedVersion[]) => {
    const kept = new Set<number>();
    for (const [i, version] of versions.entries()) {
      const bytes = detailBytes(version);
      if (bytes > remaining) continue;
      remaining -= bytes;
      kept.add(i);
    }
    if (kept.size) detailed.set(row, kept);
  };
  const waiting = byDomain(pending);
  const competing = byDomain(entries.filter(({ alternatives }) => alternatives?.length));

  // Give each kind of competition a turn so a full waiting queue cannot crowd out every alternate version.
  let row = waiting.next();
  let alternate = competing.next();
  while (!row.done || !alternate.done) {
    if (!row.done) {
      keep(row.value, row.value.row.versions);
      row = waiting.next();
    }
    if (!alternate.done) {
      keep(alternate.value, alternate.value.alternatives!);
      alternate = competing.next();
    }
  }
  const saved = (row: object, versions: SavedVersion[]) => {
    const kept = detailed.get(row);
    return versions.map((version, i) => kept?.has(i) ? version : withoutDetails(version));
  };

  const fields = entries.map((row) => {
    const { key, entry, alternatives } = row;
    let json = JSON.stringify(entry);
    if (alternatives?.length) {
      const field = `,"alternatives":${JSON.stringify(saved(row, alternatives))}`;
      json = `${json.slice(0, -1)}${json === "{}" ? field.slice(1) : field}}`;
    }
    return `${JSON.stringify(key)}:${json}`;
  });
  if (pending.length) {
    const rows = pending.toReversed().map((item) => JSON.stringify({ ...item.row, versions: saved(item, item.row.versions) }));
    fields.push(`"pending":[${rows.join(",")}]`);
  }
  if (merchantVerified) fields.push('"merchantVerified":true');
  return `{${fields.join(",")}}`;
}

/** The catalog shares its payer maps with a snapshot, because copying them took most of the save on the event loop. */
function withPayerObject<T extends object>(row: T): T {
  const { payers } = row as { payers?: unknown };
  return payers instanceof Map ? { ...row, payers: Object.fromEntries(payers) } : row;
}

/** The caller publishes the temporary file only after checking its generation. */
export function writeCatalogSnapshot(path: string, snapshot: CatalogSnapshot) {
  const json = serialize({
    entries: snapshot.entries.map((item) => ({ ...item, entry: withPayerObject(item.entry) })),
    pending: snapshot.pending.map((item) => ({ ...item, row: withPayerObject(item.row) })),
    merchantVerified: snapshot.merchantVerified,
  });
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "w");
  try {
    writeFileSync(fd, json);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export type CatalogSnapshotBatch = { entries: CatalogSnapshot["entries"] } | { pending: CatalogSnapshot["pending"] };

export interface CatalogSnapshotWorkerOptions {
  timeoutMs?: number;
  /** Called when the timeout fires: a worker blocked in a disk call stops, and the save fails, only once the call returns. */
  onTimeout?: (error: Error) => void;
}

export async function writeCatalogSnapshotInWorker(
  path: string,
  snapshot: CatalogSnapshot,
  { timeoutMs = CATALOG_SNAPSHOT_TIMEOUT_MS, onTimeout }: CatalogSnapshotWorkerOptions = {},
) {
  const options = { workerData: { path, merchantVerified: snapshot.merchantVerified } };
  const source = import.meta.url.endsWith(".ts");
  let worker: Worker;
  if (process.execArgv.some((arg) => /^--input[-_]type(?:=|$)/.test(arg)) ||
      /--input[-_]type/.test(process.env.NODE_OPTIONS ?? "")) {
    // --input-type also reaches workers through NODE_OPTIONS. A data URL can load the file without
    // dropping the parent's loaders, conditions or other Node options.
    const entry = new URL(source ? "./catalog-snapshot-worker.ts" : "./catalog-snapshot-worker.js", import.meta.url);
    const bootstrap = `import ${JSON.stringify(entry.href)};`;
    worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(bootstrap)}`), options);
  } else {
    worker = source
      ? new Worker(new URL("./catalog-snapshot-worker.ts", import.meta.url), options)
      : new Worker(new URL("./catalog-snapshot-worker.js", import.meta.url), options);
  }
  let timer: NodeJS.Timeout | undefined;
  const complete = new Promise<void>((resolve, reject) => {
    // A stalled worker would hold the catalog's only save slot, so it is stopped and the save retried later.
    timer = setTimeout(() => {
      const error = new Error(`Catalog snapshot worker did not finish in ${timeoutMs} ms`);
      reject(error);
      try {
        onTimeout?.(error);
      } catch {
        /* A failed report must not end the process: the save still fails, and frees its slot, once the worker stops. */
      }
    }, timeoutMs);
    timer.unref();
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Catalog snapshot worker exited with status ${code}`));
    });
  });
  const send = async () => {
    // postMessage copies its argument synchronously. Yield between bounded batches so the main thread never
    // copies a full catalog in a single turn.
    for (let i = 0; i < snapshot.entries.length; i += BATCH_SIZE) {
      worker.postMessage({ entries: snapshot.entries.slice(i, i + BATCH_SIZE) } satisfies CatalogSnapshotBatch);
      await setImmediate();
    }
    for (let i = 0; i < snapshot.pending.length; i += BATCH_SIZE) {
      worker.postMessage({ pending: snapshot.pending.slice(i, i + BATCH_SIZE) } satisfies CatalogSnapshotBatch);
      await setImmediate();
    }
    worker.postMessage(null);
  };
  try {
    await Promise.all([send(), complete]);
  } catch (error) {
    await worker.terminate();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

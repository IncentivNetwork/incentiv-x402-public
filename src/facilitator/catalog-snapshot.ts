import { closeSync, fsyncSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Worker } from "node:worker_threads";

export const CATALOG_COMPETITION_BYTES = 8 * 1024 * 1024;
const BATCH_SIZE = 32;
/** A full catalog saves in about two seconds (docs/DEPLOY.md), so a worker still running after this has stalled. */
export const CATALOG_SNAPSHOT_TIMEOUT_MS = 60_000;
const PENDING_FIELD_BYTES = ',"pending":[]'.length;
const ALTERNATIVES_FIELD_BYTES = ',"alternatives":'.length;

export interface CatalogSnapshot {
  /** An entry's or a waiting row's `payers` can be the catalog's own Map, written as an object. */
  entries: { key: string; domain?: string; entry: object; alternatives?: object[] }[];
  /** Newest payment first, in the order waiting rows are considered for the disk budget. */
  pending: { domain: string; row: object }[];
  merchantVerified: boolean;
}

/** Count legacy competition until it crosses the disk budget, without serializing the rest of the catalog. */
export function competitionExceedsBudget(pending: unknown, entries: Iterable<{ alternatives?: unknown }>) {
  try {
    let bytes = 0;
    if (Array.isArray(pending) && pending.length) {
      bytes = PENDING_FIELD_BYTES - 1;
      for (const row of pending) {
        bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
        if (bytes > CATALOG_COMPETITION_BYTES) return true;
      }
    }
    for (const row of entries) {
      const alternatives = row?.alternatives;
      if (!Array.isArray(alternatives) || !alternatives.length) continue;
      bytes += ALTERNATIVES_FIELD_BYTES + Buffer.byteLength(JSON.stringify(alternatives));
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
  // Count UTF-8 bytes, including the optional fields and their delimiters.
  let remaining = CATALOG_COMPETITION_BYTES - PENDING_FIELD_BYTES;
  const keptPending = new Map<CatalogSnapshot["pending"][number], string>();
  const keptAlternatives = new Map<string, string>();
  const waiting = byDomain(pending);
  const competing = byDomain(entries.filter(({ alternatives }) => alternatives?.length));

  // Give each kind of competition a turn so a full waiting queue cannot crowd out every alternate version.
  let row = waiting.next();
  let alternate = competing.next();
  while (!row.done || !alternate.done) {
    if (!row.done) {
      const json = JSON.stringify(row.value.row);
      const bytes = Buffer.byteLength(json) + 1;
      if (bytes <= remaining) {
        remaining -= bytes;
        keptPending.set(row.value, json);
      }
      row = waiting.next();
    }
    if (!alternate.done) {
      const { key, alternatives } = alternate.value;
      // Consider stronger versions first, counting the field, array and comma delimiters.
      let bytes = ALTERNATIVES_FIELD_BYTES + 2;
      const kept: string[] = [];
      for (const version of alternatives ?? []) {
        const json = JSON.stringify(version);
        const size = Buffer.byteLength(json) + (kept.length ? 1 : 0);
        if (bytes + size > remaining) continue;
        bytes += size;
        kept.push(json);
      }
      if (kept.length) {
        remaining -= bytes;
        keptAlternatives.set(key, `,"alternatives":[${kept.join(",")}]`);
      }
      alternate = competing.next();
    }
  }

  const fields = entries.map(({ key, entry }) => {
    let json = JSON.stringify(entry);
    const alternatives = keptAlternatives.get(key);
    if (alternatives) {
      json = `${json.slice(0, -1)}${json === "{}" ? alternatives.slice(1) : alternatives}}`;
    }
    return `${JSON.stringify(key)}:${json}`;
  });
  if (keptPending.size) {
    const rows = pending.toReversed().flatMap((row) => keptPending.get(row) ?? []);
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

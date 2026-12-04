import { parentPort, workerData } from "node:worker_threads";
import type { CatalogSnapshot, CatalogSnapshotBatch } from "./catalog-snapshot.js";

// A TypeScript worker is loaded directly by Node and needs the source extension in that case.
const { writeCatalogSnapshot }: typeof import("./catalog-snapshot.js") = import.meta.url.endsWith(".ts")
  ? await import(new URL("./catalog-snapshot.ts", import.meta.url).href)
  : await import("./catalog-snapshot.js");

if (!parentPort) throw new Error("Catalog snapshot worker must run in its own thread");
const port = parentPort;
const snapshot: CatalogSnapshot = { entries: [], pending: [], merchantVerified: workerData.merchantVerified };
port.on("message", (batch: CatalogSnapshotBatch | null) => {
  if (batch === null) {
    writeCatalogSnapshot(workerData.path, snapshot);
    port.close();
  } else if ("entries" in batch) {
    snapshot.entries.push(...batch.entries);
  } else {
    snapshot.pending.push(...batch.pending);
  }
});

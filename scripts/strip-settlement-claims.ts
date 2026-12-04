import { chmodSync, closeSync, constants, copyFileSync, linkSync, mkdtempSync, openSync, realpathSync, rmdirSync, rmSync } from "node:fs";
import { basename, dirname, join, parse, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { FileStore } from "../src/facilitator/store.js";

class BackupStore extends FileStore {
  stripClaims() {
    this.claims.clear();
    this.submitted.clear();
    this.operationCheckpoints.clear();
    this.save();
  }
}

/** Prepare a stopped facilitator's backup without modifying it or overwriting an existing destination. */
export function stripSettlementClaims(source: string, destination: string) {
  // basename() would otherwise discard directory syntax and publish a different path than the caller requested.
  const name = basename(destination);
  if (!name || parse(destination).root === destination || destination.endsWith(sep) || destination.endsWith("/") || name === "." || name === "..") {
    throw new TypeError("Recovery destination must name a file without a trailing separator");
  }
  // Resolve through the filesystem before join() can collapse a symlink followed by "..".
  const directory = realpathSync.native(dirname(destination));
  const output = join(directory, name);
  const staging = mkdtempSync(join(directory, `.${name}.prepare-`));
  const staged = join(staging, "settled.json");
  try {
    copyFileSync(source, staged, constants.COPYFILE_EXCL);
    // copyFileSync retains the backup's mode. Change only the private copy, including its replacement snapshot.
    chmodSync(staged, 0o600);
    closeSync(openSync(`${staged}.tmp`, "wx", 0o600));
    new BackupStore(staged).stripClaims();
    new FileStore(staged);
    // A hard link publishes the fully synced file atomically and refuses an existing destination, unlike rename.
    linkSync(staged, output);
    // Sync the published entry and its ancestors using the same durability rules as normal store startup.
    new FileStore(output);
  } finally {
    for (const remove of [
      () => rmSync(`${staged}.tmp`, { force: true }),
      () => rmSync(staged, { force: true }),
      () => rmdirSync(staging),
    ]) {
      try {
        remove();
      } catch {
        /* Leftover staging files are documented; cleanup must not change the preparation outcome. */
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [source, destination, ...extra] = process.argv.slice(2);
  if (!source || !destination || extra.length) {
    throw new Error("Usage: node --import tsx scripts/strip-settlement-claims.ts BACKUP NEW_FILE");
  }
  stripSettlementClaims(source, destination);
  console.log(`Prepared ${destination} without submission claims; the backup is unchanged`);
}

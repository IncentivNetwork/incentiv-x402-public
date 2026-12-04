import { closeSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { SettleResponse } from "@x402/core/types";
import type { Hex } from "viem";
import { guardLog } from "../decode.js";
import type { OperationCheckpoint } from "./operation-history.js";

/**
 * What the facilitator remembers about payments, by transaction or user operation hash.
 *
 * - A **claim** is written just before the facilitator submits a payment. A receipt found later is reported
 *   as a success only if this facilitator holds the claim, so a payment that was submitted elsewhere, or
 *   whose record was lost, is never reported as a success for a new request.
 * - A **result** is the final answer once the payment executed or reverted. A result exists only once.
 *
 * Without persistence a restart forgets claims, so a settle that timed out before the restart is then
 * refused rather than reported twice. Production facilitators must use a persistent store.
 */
/**
 * A claim made without marking a submission attempt expires after an hour.
 */
export const CLAIM_TTL_MS = 60 * 60 * 1000;
/**
 * A result older than this is forgotten. Results are only checked for existence, and a forgotten one is still
 * never a success again: its payment is on chain without a claim (`already_settled`), or, if the receipt can no
 * longer be found, long past its deadline (`payment_expired`).
 */
export const RESULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Allow the receipt lookup to catch up after the first observation of a confirmed nonce advance. */
export const NONCE_USED_GRACE_MS = 2 * 60 * 1000;
/**
 * The claim time recorded for a payment that succeeded but whose result could not be recorded: dated in the
 * future, so the claim lasts RESULT_TTL_MS instead of CLAIM_TTL_MS, and the payment can still be reported once
 * when storage works again. After that its result would have been forgotten anyway.
 */
const pinnedAt = (now: number) => now + RESULT_TTL_MS - CLAIM_TTL_MS;

/** Hashes are case insensitive and must be nonempty. */
export interface SettledStore {
  get(hash: string): SettleResponse | undefined;
  set(hash: string, result: SettleResponse): void;
  claim(hash: string): void;
  /** Durably retain a submission attempt for RESULT_TTL_MS without refreshing its lifetime on a resend. */
  claimForSubmission(hash: string): void;
  isClaimed(hash: string): boolean;
  isSubmitted(hash: string): boolean;
  /** Start grace on a confirmed advance. An unused reading or a store restart invalidates the old observation. */
  nonceUsedPastGrace(hash: string, used: boolean, now: number): boolean;
  getOperationCheckpoint?(hash: string): OperationCheckpoint | undefined;
  saveOperationCheckpoint?(hash: string, checkpoint: OperationCheckpoint): void;
  release(hash: string): void;
}

export function settlementStore(store: SettledStore = new MemoryStore()): SettledStore {
  if (typeof store.claimForSubmission !== "function" ||
      typeof store.isSubmitted !== "function" ||
      typeof store.nonceUsedPastGrace !== "function") {
    throw new TypeError("SettledStore must support durable submission claims and nonce recovery");
  }
  return store;
}

function storeKey(hash: string): string {
  const key = hash.toLowerCase();
  if (!key) throw new TypeError("Settlement hash must not be empty");
  return key;
}

/**
 * Results and claims count after a successful save. A failed grace reset still invalidates the old
 * observation in memory so a later retry must persist a new observation before it can finalize.
 */
export class MemoryStore implements SettledStore {
  protected readonly results = new Map<string, SettleResponse>();
  protected readonly claims = new Map<string, number>(); // hash -> time claimed (ms)
  protected readonly submitted = new Map<string, number | null>(); // hash -> first confirmed nonce use, if observed
  protected readonly settledAt = new Map<string, number>(); // hash -> time the result was recorded (ms)
  protected readonly operationCheckpoints = new Map<string, OperationCheckpoint>();
  get(hash: string) {
    return this.results.get(storeKey(hash));
  }
  set(hash: string, result: SettleResponse) {
    const k = storeKey(hash);
    const claimedAt = this.claims.get(k);
    const previous = this.results.get(k);
    const previousAt = this.settledAt.get(k);
    this.prune();
    const nonceUsedAt = this.submitted.get(k);
    const checkpoint = this.operationCheckpoints.get(k);
    this.results.set(k, result);
    this.settledAt.set(k, Date.now());
    this.claims.delete(k);
    this.submitted.delete(k);
    this.operationCheckpoints.delete(k);
    try {
      this.save(k);
    } catch (e) {
      if (previous === undefined) this.results.delete(k);
      else this.results.set(k, previous);
      if (previousAt === undefined) this.settledAt.delete(k);
      else this.settledAt.set(k, previousAt);
      if (claimedAt !== undefined) {
        if (nonceUsedAt !== undefined) this.submitted.set(k, nonceUsedAt);
        if (checkpoint !== undefined) this.operationCheckpoints.set(k, checkpoint);
        // Keep the claim as long as a result would be after observing success. A failure is never reported as a
        // success, so it needs no pin; the claim is restored as it was.
        this.claims.set(k, result.success ? pinnedAt(Date.now()) : claimedAt);
      }
      // If this write fails too, the pin is kept in memory.
      this.saveRestored();
      throw e;
    }
  }
  claim(hash: string) {
    this.saveClaim(hash, false);
  }
  claimForSubmission(hash: string) {
    this.saveClaim(hash, true);
  }
  private saveClaim(hash: string, submitted: boolean) {
    const k = storeKey(hash);
    this.prune();
    if (this.submitted.has(k)) {
      // A resend keeps the claim's lifetime but still writes it: a failed release whose undo failed too may have left a
      // file without the claim, and the payment must not be submitted again on a claim the file does not hold.
      this.save(k);
      return;
    }
    const before = this.claims.get(k);
    const now = Date.now();
    this.claims.set(k, submitted ? pinnedAt(now) : now);
    if (submitted) this.submitted.set(k, null);
    try {
      this.save(k);
    } catch (e) {
      this.submitted.delete(k);
      if (before === undefined) this.claims.delete(k);
      else this.claims.set(k, before);
      // Nothing is submitted, so a restart must not find a submission.
      this.saveRestored();
      throw e;
    }
  }
  isClaimed(hash: string) {
    const at = this.claims.get(storeKey(hash));
    return at !== undefined && Date.now() - at < CLAIM_TTL_MS;
  }
  isSubmitted(hash: string) {
    return this.isClaimed(hash) && this.submitted.has(storeKey(hash));
  }
  nonceUsedPastGrace(hash: string, used: boolean, now: number) {
    const k = storeKey(hash);
    const at = this.submitted.get(k);
    if (at === undefined || !this.isClaimed(k)) return false;
    const next = used ? (at ?? now) : null;
    if (next !== at) {
      this.submitted.set(k, next);
      try {
        this.save(k);
      } catch (e) {
        if (used) this.submitted.set(k, at);
        throw e;
      }
    }
    return next !== null && now - next >= NONCE_USED_GRACE_MS;
  }
  getOperationCheckpoint(hash: string) {
    return this.isSubmitted(hash) ? this.operationCheckpoints.get(storeKey(hash)) : undefined;
  }
  saveOperationCheckpoint(hash: string, checkpoint: OperationCheckpoint) {
    const key = storeKey(hash);
    this.prune();
    if (!this.isSubmitted(key)) return;
    const before = this.operationCheckpoints.get(key);
    this.operationCheckpoints.set(key, checkpoint);
    try {
      this.save(key);
    } catch (e) {
      if (before) this.operationCheckpoints.set(key, before);
      else this.operationCheckpoints.delete(key);
      throw e;
    }
  }
  /** Drops expired claims and old results from memory; the next write drops them from the file. */
  protected prune(onClaimRemoved?: (hash: string) => void, onResultRemoved?: (hash: string) => void) {
    const now = Date.now();
    for (const [k, at] of this.claims) {
      if (at > now - CLAIM_TTL_MS) continue;
      this.claims.delete(k);
      this.submitted.delete(k);
      this.operationCheckpoints.delete(k);
      onClaimRemoved?.(k);
    }
    for (const [k, at] of this.settledAt) {
      if (at <= now - RESULT_TTL_MS) {
        this.settledAt.delete(k);
        this.results.delete(k);
        onResultRemoved?.(k);
      }
    }
  }
  release(hash: string) {
    const k = storeKey(hash);
    const at = this.claims.get(k);
    if (at === undefined) return;
    const nonceUsedAt = this.submitted.get(k);
    const checkpoint = this.operationCheckpoints.get(k);
    this.claims.delete(k);
    this.submitted.delete(k);
    this.operationCheckpoints.delete(k);
    try {
      this.save(k);
    } catch (e) {
      this.claims.set(k, at);
      if (nonceUsedAt !== undefined) this.submitted.set(k, nonceUsedAt);
      if (checkpoint !== undefined) this.operationCheckpoints.set(k, checkpoint);
      this.saveRestored();
      throw e;
    }
  }
  /**
   * Persist the named entry and any expired entries removed by prune(); without a hash, persist the whole state.
   * FileStore appends a named update unless a snapshot is needed. Overrides must forward the hash to
   * super.save(hash); calling super.save() intentionally writes a snapshot, including during failure recovery.
   */
  protected save(_hash?: string) {}
  /**
   * Writes the restored results and claims again after a failed save: a file store replaces its file before it syncs
   * the directory, so the file may hold the update the caller is told failed. Grace observations restart on load, and
   * a checkpoint stays valid, so their rollbacks need no write. If this write fails too, the file keeps the update until
   * a later write, and a restart before then loads it as if the process had stopped right after writing it.
   */
  private saveRestored() {
    try {
      this.save();
    } catch {
      /* still failing; the first error is reported */
    }
  }
}

type StoredBlock = { number: string; hash: Hex };
type StoredCheckpoint = { head: StoredBlock; next: StoredBlock | null; earliest: string };

function decodeCheckpoint(stored: StoredCheckpoint | undefined): OperationCheckpoint | undefined {
  const decodeBlock = (block: StoredBlock | null | undefined) =>
    block && typeof block.number === "string" && /^\d{1,78}$/.test(block.number) &&
      typeof block.hash === "string" && /^0x[0-9a-f]{64}$/i.test(block.hash)
      ? { number: BigInt(block.number), hash: block.hash }
      : undefined;
  if (!stored || typeof stored.earliest !== "string" || !/^-?\d{1,78}$/.test(stored.earliest)) return undefined;
  const head = decodeBlock(stored.head);
  const next = stored.next === null ? null : decodeBlock(stored.next);
  if (!head || next === undefined || (next && next.number > head.number)) return undefined;
  return { head, next, earliest: BigInt(stored.earliest) };
}

function encodeCheckpoint(checkpoint: OperationCheckpoint): StoredCheckpoint {
  const block = ({ number, hash }: OperationCheckpoint["head"]): StoredBlock => ({ number: String(number), hash });
  return { head: block(checkpoint.head), next: checkpoint.next && block(checkpoint.next), earliest: String(checkpoint.earliest) };
}

type Snapshot = {
  settled?: Record<string, SettleResponse>;
  settledAt?: Record<string, number>;
  claims?: string[] | Record<string, number>;
  submitted?: Record<string, number | null>;
  operationCheckpoints?: Record<string, StoredCheckpoint>;
} & Record<string, unknown>;

type JournalUpdate = {
  hash: string;
  prunedClaims?: string[];
  prunedResults?: string[];
  result?: SettleResponse;
  settledAt?: number;
  claimedAt?: number;
  submitted?: number | null;
  checkpoint?: StoredCheckpoint;
};

const JOURNAL_HEADER = Buffer.from("incentiv-x402-settled-v1\n");
const decodeUtf8 = new TextDecoder("utf-8", { fatal: true });
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isHash = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value === value.toLowerCase();
const isHashList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isHash);
const isResult = (result: unknown) => isRecord(result) && typeof result.success === "boolean";
const isStoredResult = (result: unknown, at: unknown) => isResult(result) && Number.isFinite(at);
const MIN_COMPACTION_UPDATES = 1_024;

function readStoreFile(path: string): Buffer | undefined {
  try {
    return readFileSync(path);
  } catch (error) {
    // A missing store is safe to initialize. An inaccessible one may hold reported settlements.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

/** A synced snapshot followed by one append per update. Requires one writer with exclusive access to the path. */
export class FileStore extends MemoryStore {
  private readonly prunedClaims = new Set<string>();
  private readonly prunedResults = new Set<string>();
  private journalBytes = 0;
  private updates = 0;
  private tornTail = false;
  private needsSnapshot = true;
  private ancestorsSynced = false;
  private initialized = false;
  private missingReported = false;
  private readonly log: ((line: Record<string, unknown>) => void) | undefined;

  /**
   * `log`, unless `undefined` or `null`, hears when the file goes missing; its failures are dropped, as for the
   * facilitator's `log`.
   */
  constructor(private readonly path: string, log?: ((line: Record<string, unknown>) => void) | null) {
    super();
    this.log = log === undefined || log === null ? undefined : guardLog(log);
    const file = readStoreFile(path);
    if (file === undefined) return;
    this.initialized = true;
    const journal = file.subarray(0, JOURNAL_HEADER.length).equals(JOURNAL_HEADER);
    // A loaded claim lets a payment be submitted without another write. A previous process may have stopped after an
    // append and before its sync, or after publishing a snapshot and before syncing its rename.
    syncStoreFile(path, journal);
    this.syncStorePath();
    const loadedAt = Date.now();
    if (journal) {
      const snapshotEnd = file.indexOf(0x0a, JOURNAL_HEADER.length);
      if (snapshotEnd < 0) throw new Error("Settlement journal has an incomplete snapshot");
      this.needsSnapshot = false;
      const lastCompleteEnd = file.lastIndexOf(0x0a);
      const readLine = (start: number, end: number, line: number, load: (text: string) => void) => {
        try {
          load(decodeUtf8.decode(file.subarray(start, end)));
        } catch (cause) {
          const last = end === lastCompleteEnd ? " (last complete line)" : "";
          const message = cause instanceof Error ? cause.message : String(cause);
          throw new Error(`Cannot read settlement journal ${path} at line ${line}${last}: ${message}`, { cause });
        }
      };
      readLine(JOURNAL_HEADER.length, snapshotEnd, 2, (text) => {
        const snapshot: unknown = JSON.parse(text);
        if (!isRecord(snapshot) || !["settled", "settledAt", "claims", "submitted", "operationCheckpoints"].every((key) => isRecord(snapshot[key]))) {
          throw new Error("Settlement journal contains an invalid snapshot");
        }
        this.loadSnapshot(snapshot as Snapshot, loadedAt, true);
      });
      // Ignore an incomplete trailing append. Validate and decode complete records by byte offset.
      let start = snapshotEnd + 1;
      let line = 3;
      for (let end = file.indexOf(0x0a, start); end !== -1; end = file.indexOf(0x0a, start)) {
        readLine(start, end, line++, (text) => this.loadUpdate(text, loadedAt));
        start = end + 1;
      }
      this.journalBytes = start;
      this.tornTail = start < file.length;
    } else {
      const snapshot: unknown = JSON.parse(decodeUtf8.decode(file));
      if (!isRecord(snapshot)) throw new Error("Settlement store contains an invalid snapshot");
      this.loadSnapshot(snapshot as Snapshot, loadedAt);
    }
    this.prune();
  }

  private loadSnapshot(data: Snapshot, loadedAt: number, journal = false) {
    for (const key of ["settled", "settledAt", "submitted", "operationCheckpoints"]) {
      if (Object.hasOwn(data, key) && !isRecord(data[key])) {
        throw new Error(`Settlement store contains an invalid snapshot map: ${key}`);
      }
    }
    if (Object.hasOwn(data, "claims") && !isRecord(data.claims) && !Array.isArray(data.claims)) {
      throw new Error("Settlement store contains an invalid snapshot map: claims");
    }
    // Earlier versions stored the results map at the top level.
    const settled = (data.settled ?? (data.claims ? {} : data)) as Record<string, SettleResponse>;
    const claims = Array.isArray(data.claims) ? data.claims.map((k) => [k, loadedAt] as const) : Object.entries(data.claims ?? {});
    if (![settled, data.settledAt, data.submitted, data.operationCheckpoints].every((map) =>
      Object.keys(map ?? {}).every(isHash)) || !claims.every(([hash]) => isHash(hash))) {
      throw new Error("Settlement store contains an invalid snapshot hash");
    }
    if (journal && Object.keys(data.settledAt ?? {}).some((hash) => !Object.hasOwn(settled, hash))) {
      throw new Error("Settlement journal contains an invalid snapshot result timestamp");
    }
    if (journal && (claims.some(([, at]) => !Number.isFinite(at)) ||
        Object.entries(data.submitted ?? {}).some(([hash, at]) =>
          !Object.hasOwn(data.claims ?? {}, hash) || (at !== null && !Number.isFinite(at))) ||
        Object.keys(data.operationCheckpoints ?? {}).some((hash) => !Object.hasOwn(data.submitted ?? {}, hash)))) {
      throw new Error("Settlement journal contains invalid snapshot claim metadata");
    }
    // Results from before timestamps were kept count as recorded now, so they are kept for a full RESULT_TTL_MS.
    for (const [k, v] of Object.entries(settled)) {
      const at = data.settledAt?.[k];
      if (!isResult(v) || (journal && !Number.isFinite(at))) throw new Error("Settlement store contains an invalid snapshot result");
      this.results.set(k, v);
      this.settledAt.set(k, typeof at === "number" && Number.isFinite(at) ? at : loadedAt);
    }
    for (const [k, at] of claims) {
      if (typeof at !== "number" || !Number.isFinite(at)) {
        this.claims.set(k, loadedAt);
        continue;
      }
      if (data.submitted === undefined) {
        // Old stores recorded only claims made just before submission. Extend those that may still land.
        this.claims.set(k, at <= loadedAt ? pinnedAt(at) : Math.min(at, pinnedAt(loadedAt)));
        this.submitted.set(k, null);
        continue;
      }
      this.loadClaim(k, at, loadedAt);
      if (Object.hasOwn(data.submitted, k)) {
        // A failed reset may have left a stale timestamp on disk. Keep the submission, start grace afresh.
        this.submitted.set(k, null);
        const checkpoint = decodeCheckpoint(data.operationCheckpoints?.[k]);
        if (checkpoint) this.operationCheckpoints.set(k, checkpoint);
      }
    }
  }

  private loadUpdate(line: string, loadedAt: number) {
    const data: unknown = JSON.parse(line);
    if (!isRecord(data)) throw new Error("Settlement journal contains an invalid update");
    const row = data as JournalUpdate;
    if (!isHash(row.hash) ||
        (row.result === undefined ? row.settledAt !== undefined :
          !isStoredResult(row.result, row.settledAt)) ||
        (row.claimedAt !== undefined && !Number.isFinite(row.claimedAt)) ||
        (row.submitted !== undefined && (row.claimedAt === undefined || (row.submitted !== null && !Number.isFinite(row.submitted)))) ||
        (row.checkpoint !== undefined && row.submitted === undefined) ||
        (row.prunedClaims !== undefined && !isHashList(row.prunedClaims)) ||
        (row.prunedResults !== undefined && !isHashList(row.prunedResults))) {
      throw new Error("Settlement journal contains an invalid update");
    }
    for (const hash of row.prunedClaims ?? []) {
      this.claims.delete(hash);
      this.submitted.delete(hash);
      this.operationCheckpoints.delete(hash);
    }
    for (const hash of row.prunedResults ?? []) {
      this.results.delete(hash);
      this.settledAt.delete(hash);
    }
    const { hash, result, settledAt, claimedAt, submitted } = row;
    this.results.delete(hash);
    this.settledAt.delete(hash);
    this.claims.delete(hash);
    this.submitted.delete(hash);
    this.operationCheckpoints.delete(hash);
    if (result && settledAt !== undefined) {
      this.results.set(hash, result);
      this.settledAt.set(hash, settledAt);
    }
    if (claimedAt !== undefined) {
      this.loadClaim(hash, claimedAt, loadedAt);
      if (submitted !== undefined) {
        this.submitted.set(hash, null);
        const checkpoint = decodeCheckpoint(row.checkpoint);
        if (checkpoint) this.operationCheckpoints.set(hash, checkpoint);
      }
    }
    this.updates++;
  }

  private loadClaim(hash: string, at: number, loadedAt: number) {
    const bounded = Math.min(at, pinnedAt(loadedAt));
    this.claims.set(hash, bounded);
    // A later append for another hash would otherwise leave the original lifetime on disk.
    if (bounded !== at) this.needsSnapshot = true;
  }

  protected override prune() {
    super.prune((hash) => this.prunedClaims.add(hash), (hash) => this.prunedResults.add(hash));
  }

  /**
   * Append the named entry and pending removals, or write a full snapshot when needed or no hash is supplied.
   * Overrides must call super.save(hash); super.save() without a hash forces a snapshot on every update.
   */
  protected override save(hash?: string) {
    // Compact once the journal is large enough to amortize rewriting the live state.
    if (hash === undefined || this.needsSnapshot ||
        this.updates >= Math.max(MIN_COMPACTION_UPDATES, this.results.size + this.claims.size)) {
      this.writeSnapshot();
      return;
    }
    const checkpoint = this.operationCheckpoints.get(hash);
    const row: JournalUpdate = {
      hash,
      // Record removals in the same synced record as the triggering update. A clock correction cannot revive them.
      prunedClaims: this.prunedClaims.size ? [...this.prunedClaims] : undefined,
      prunedResults: this.prunedResults.size ? [...this.prunedResults] : undefined,
      result: this.results.get(hash),
      settledAt: this.settledAt.get(hash),
      claimedAt: this.claims.get(hash),
      submitted: this.submitted.get(hash),
      checkpoint: checkpoint && encodeCheckpoint(checkpoint),
    };
    const bytes = Buffer.from(JSON.stringify(row) + "\n");
    let fd: number;
    try {
      fd = openSync(this.path, "r+");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      // The live process still holds all claims and results. Recreate the whole store before resuming appends.
      this.reportMissingStore();
      this.writeSnapshot();
      return;
    }
    const before = this.journalBytes;
    try {
      let offset = 0;
      while (offset < bytes.length) {
        const written = writeSync(fd, bytes, offset, bytes.length - offset, before + offset);
        if (written <= 0) throw new Error("Settlement journal write made no progress");
        offset += written;
      }
      const end = before + bytes.length;
      // An earlier process may have left a torn record beyond the last valid offset.
      if (this.tornTail) ftruncateSync(fd, end);
      fsyncSync(fd);
      this.tornTail = false;
      this.journalBytes = end;
      this.prunedClaims.clear();
      this.prunedResults.clear();
      this.updates++;
    } catch (e) {
      try {
        ftruncateSync(fd, before);
        fsyncSync(fd);
        this.tornTail = false;
      } catch {
        // The file contents are uncertain. Replace them with the restored state before appending again.
        this.needsSnapshot = true;
      }
      throw e;
    } finally {
      closeSync(fd);
    }
  }

  private writeSnapshot() {
    this.needsSnapshot = true;
    if (this.initialized && !this.missingReported) {
      try {
        statSync(this.path);
      } catch (error) {
        // This is only an observation for logging; the snapshot's writes and syncs decide whether it succeeds.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") this.reportMissingStore();
      }
    }
    this.ensureStoreDirectory();
    const tmp = `${this.path}.tmp`;
    const snapshot = JSON.stringify({
      settled: Object.fromEntries(this.results),
      settledAt: Object.fromEntries(this.settledAt),
      claims: Object.fromEntries(this.claims),
      submitted: Object.fromEntries(this.submitted),
      operationCheckpoints: Object.fromEntries(
        Array.from(this.operationCheckpoints, ([hash, checkpoint]) => [hash, encodeCheckpoint(checkpoint)]),
      ),
    });
    const body = JOURNAL_HEADER + snapshot + "\n";
    const fd = openSync(tmp, "w");
    try {
      writeFileSync(fd, body);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.path);
    this.initialized = true;
    this.syncStorePath();
    this.missingReported = false;
    this.journalBytes = Buffer.byteLength(body);
    this.prunedClaims.clear();
    this.prunedResults.clear();
    this.needsSnapshot = false;
    this.updates = 0;
    this.tornTail = false;
  }

  private reportMissingStore() {
    if (!this.initialized || this.missingReported) return;
    this.missingReported = true;
    // The logger is guarded, so a failing one cannot prevent persistence recovery.
    this.log?.({ event: "store_missing", path: this.path });
  }

  private ensureStoreDirectory() {
    // The entry of a directory created here is not synced yet, so the directories above are synced again. The path goes
    // to the filesystem as given: it follows a symlink before a "..", which resolve() would drop.
    if (mkdirSync(dirname(this.path), { recursive: true }) !== undefined) this.ancestorsSynced = false;
    // Before the file is replaced: a write that fails here leaves the file as it was.
    this.syncAncestors();
  }

  private syncStorePath() {
    syncStoreDirectory(dirname(this.path));
    this.syncAncestors();
  }

  private syncAncestors() {
    if (this.ancestorsSynced) return;
    // An earlier process may have created these directories, or published the file, and stopped before syncing them.
    // One this process may not open is skipped, also when this process created a directory in it: no process with
    // these permissions can sync it, so a restart could not tell it from any other ancestor. The walk starts from the
    // real path, which also turns \\?\UNC\server\share into \\server\share, so it stops at the share.
    for (let child = realpathSync.native(dirname(this.path)); dirname(child) !== child; child = dirname(child)) {
      syncStoreDirectory(dirname(child), true);
    }
    this.ancestorsSynced = true;
  }
}

/** Sync a store file that an earlier process may have written without syncing. */
function syncStoreFile(path: string, journal: boolean) {
  // Linux can sync a read-only legacy snapshot, which the first save replaces atomically.
  // Journals need write access for appends. Other platforms retain writable descriptors; Windows needs one to flush.
  const fd = openSync(path, process.platform === "linux" && !journal ? "r" : "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Sync the entries of a directory that holds the store file or one of its directories. */
function syncStoreDirectory(path: string, refusalAllowed = false) {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (refusalAllowed && (code === "EACCES" || code === "EPERM")) return;
    // Windows can refuse a read-only directory descriptor even when file writes work.
    if (process.platform === "win32" && (code === "EISDIR" || code === "EPERM" || code === "EACCES")) return;
    throw syncError(path, e);
  }
  try {
    fsyncSync(fd);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // Windows may also open the directory and then refuse to flush the descriptor.
    const unsupported = code === "EINVAL" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "ENOSYS";
    if (!unsupported && !(process.platform === "win32" && code === "EPERM")) throw syncError(path, e);
  } finally {
    closeSync(fd);
  }
}

/** Names the directory, since an error from a descriptor carries no path. The code stays for callers that check it. */
function syncError(path: string, error: unknown) {
  const { code, message } = error as NodeJS.ErrnoException;
  return Object.assign(new Error(`cannot sync directory ${path}: ${message}`, { cause: error }), { code, path });
}

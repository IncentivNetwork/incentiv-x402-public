import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Run with the verified image's own reader and writer, against disposable data only.
const { FileStore } = await import(pathToFileURL(resolve(process.argv[2] ?? "dist/facilitator/store.js")).href);
const dir = mkdtempSync(join(tmpdir(), "x402-format-check-"));
try {
  const now = Date.now();
  const hash = (byte) => `0x${byte.repeat(32)}`;
  const [reported, active, removed, expired, next] = ["11", "22", "33", "44", "55"].map(hash);
  const result = { success: true, transaction: reported, network: "eip155:24101" };
  const checkpoint = { head: { number: "10", hash: reported }, next: null, earliest: "0" };
  const snapshot = {
    settled: { [reported]: result, [expired]: result },
    settledAt: { [reported]: now, [expired]: now },
    claims: { [active]: now, [removed]: now },
    submitted: { [active]: null, [removed]: null },
    operationCheckpoints: { [active]: checkpoint },
  };
  const update = { hash: next, claimedAt: now, submitted: null, prunedClaims: [removed], prunedResults: [expired] };
  const check = (store) => {
    assert.deepEqual(store.get(reported), result);
    assert.equal(store.get(expired), undefined);
    assert.equal(store.isClaimed(removed), false);
    assert.equal(store.isSubmitted(active), true);
    assert.equal(store.isSubmitted(next), true);
    assert.equal(store.getOperationCheckpoint(active)?.head.number, 10n);
  };
  for (const compact of [false, true]) {
    const path = join(dir, `settled-${compact}.json`);
    // The small fixture exercises append; the large fixture first compacts, then resumes appending.
    const fixture = `incentiv-x402-settled-v1\n${JSON.stringify(snapshot)}\n${JSON.stringify(update)}\n` +
      `${JSON.stringify({ hash: hash("66") })}\n`.repeat(compact ? 1_024 : 0);
    writeFileSync(path, fixture);
    let store = new FileStore(path);
    check(store);
    const fresh = hash("77");
    const recorded = hash("88");
    assert.equal(store.isClaimed(fresh), false);
    assert.equal(store.get(recorded), undefined);
    store.claimForSubmission(fresh);
    const written = readFileSync(path, "utf8");
    if (compact) {
      assert.equal(written.trimEnd().split("\n").length, 2, "the large fixture must exercise a snapshot rewrite");
      assert.ok(written.startsWith("incentiv-x402-settled-v1\n"));
    } else {
      assert.ok(written.startsWith(fixture), "the small fixture must exercise an append");
      assert.equal(written.trimEnd().split("\n").length, fixture.trimEnd().split("\n").length + 1);
    }
    store = new FileStore(path);
    assert.equal(store.isSubmitted(fresh), true, "a new submission claim must survive reopening");
    const newCheckpoint = { head: { number: 20n, hash: fresh }, next: null, earliest: 0n };
    store.saveOperationCheckpoint(fresh, newCheckpoint);
    store = new FileStore(path);
    assert.deepEqual(store.getOperationCheckpoint(fresh), newCheckpoint);
    const newResult = { ...result, transaction: recorded };
    store.set(recorded, newResult);
    store = new FileStore(path);
    assert.deepEqual(store.get(recorded), newResult, "a new result must survive reopening");
    store.release(fresh);
    store = new FileStore(path);
    assert.equal(store.isClaimed(fresh), false);
    assert.equal(store.getOperationCheckpoint(fresh), undefined);
    assert.deepEqual(store.get(recorded), newResult);
    check(store);
  }
  console.log("Settlement journal replay, append and compaction are compatible");
} finally {
  rmSync(dir, { recursive: true, force: true });
}

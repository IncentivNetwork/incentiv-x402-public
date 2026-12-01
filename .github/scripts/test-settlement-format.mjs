import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const storeModule = pathToFileURL(resolve("dist/facilitator/store.js")).href;
for (const [name, override] of [
  ["a no-op claim writer", "claimForSubmission() {}"],
  ["a no-op result writer", "set() {}"],
  ["a no-op checkpoint writer", "saveOperationCheckpoint() {}"],
  ["a broken append offset", "save(hash) { if (hash !== undefined) this.journalBytes = 0; super.save(hash); }"],
  ["a no-op compaction writer", "save(hash) { if (hash !== undefined && this.updates >= 1_024) return; super.save(hash); }"],
  ["a writer that defers compaction beyond the fixture", "save(hash) { const before = this.updates; if (hash !== undefined && before < 2_048) { this.updates = 0; super.save(hash); this.updates = before + 1; return; } throw new Error('unexercised compaction'); }"],
]) {
  test(`the format gate rejects ${name}`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "x402-format-writer-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const module = join(dir, "store.mjs");
    writeFileSync(module, `import { FileStore as Base } from ${JSON.stringify(storeModule)}; export class FileStore extends Base { ${override} }`);
    const result = spawnSync(process.execPath, [".github/scripts/check-settlement-format.mjs", module], { encoding: "utf8", timeout: 15_000 });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /AssertionError|Cannot read settlement journal|SyntaxError/);
  });
}

// Zero-dependency test entry: imports every node:test file in one process so
// tests run identically in restricted environments where the test runner's
// worker subprocesses cannot spawn.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "./compact.test.mjs";
import "./antigravity-wake.test.mjs";
import "./doubao.test.mjs";
import "./doubao-scripts.test.mjs";
import "./dsh-bridge.test.mjs";
import "./deepseek.test.mjs";
import "./server.test.mjs";
import "./pipeline-snapshot.test.mjs";
import "./gemini-scripts.test.mjs";
import "./ensure-gemini-model.test.mjs";
import "./gemini-bridge-auth.test.mjs";
import "./commander-config.test.mjs";
import "./api-worker.test.mjs";
import "./commander-jobs.test.mjs";
import "./commander-leases.test.mjs";
import "./settings-sidecar.test.mjs";
import "./commander-trace.test.mjs";
import "./gemini-accounts.test.mjs";
import "./opencode.test.mjs";
import "./commander-board.test.mjs";
import "./inbox-hook.test.mjs";
import "./gemini-dedicated-chrome.test.mjs";
import "./gemini-steer.test.mjs";

// Guard: every *.test.mjs on disk must be statically imported above. The
// check reads this file through import.meta.url (independent of cwd) and only
// matches line-start `import` statements, so import examples inside comments
// do not count. Throwing here exits non-zero under both `node test/run.mjs`
// and `node --test test/run.mjs`.
const selfFile = fileURLToPath(import.meta.url);
const testDir = path.dirname(selfFile);
const selfSource = fs.readFileSync(selfFile, "utf8");
const importedTests = new Set();
for (const match of selfSource.matchAll(
  /^[ \t]*import\s+(?:[^"'\n]*?\sfrom\s+)?["'](\.\/[^"']+\.test\.mjs)["']/gm,
)) {
  importedTests.add(match[1]);
}
const diskTests = fs
  .readdirSync(testDir)
  .filter((name) => name.endsWith(".test.mjs"))
  .sort();
const missingImports = diskTests.filter((name) => !importedTests.has(`./${name}`));
if (missingImports.length > 0) {
  console.error(
    `test/run.mjs is missing static imports for: ${missingImports.join(", ")}`,
  );
  throw new Error(
    `test/run.mjs does not import every *.test.mjs file in ${testDir}: ${missingImports.join(", ")}`,
  );
}

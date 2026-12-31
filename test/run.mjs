// Zero-dependency test entry: imports every node:test file in one process so
// tests run identically in restricted environments where the test runner's
// worker subprocesses cannot spawn.
import "./compact.test.mjs";
import "./antigravity-wake.test.mjs";
import "./doubao.test.mjs";
import "./doubao-scripts.test.mjs";
import "./dsh-bridge.test.mjs";
import "./deepseek.test.mjs";
import "./server.test.mjs";
import "./pipeline-snapshot.test.mjs";
import "./gemini-scripts.test.mjs";
import "./gemini-bridge-auth.test.mjs";
import "./commander-config.test.mjs";
import "./api-worker.test.mjs";
import "./commander-jobs.test.mjs";
import "./commander-leases.test.mjs";
import "./settings-sidecar.test.mjs";
import "./commander-trace.test.mjs";

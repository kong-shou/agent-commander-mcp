#!/usr/bin/env node
/**
 * Syncs the shared adapter modules into plugin/lib/ and installs the whole
 * Antigravity plugin (including sidecars) to
 * ~/.gemini/config/plugins/agent-commander.
 *
 * Set AGENT_COMMANDER_PLUGIN_DEST to install the plugin tree somewhere else
 * (used by tests/sandboxed installs); the default location is unchanged.
 *
 * Copies are per-file with a few bounded retries. Every failure is collected
 * and reported together; if anything failed (including the generated
 * mcp_config.json), the process exits non-zero and never reports success.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcPlugin = path.join(root, "plugin");
const libDir = path.join(srcPlugin, "lib");
const sourceMcpConfig = path.join(srcPlugin, "mcp_config.json");
const sharedModules = [
  "gemini-chrome.mjs",
  "commander-inbox.mjs",
  "commander-config.mjs",
  "commander-jobs.mjs",
  "commander-leases.mjs",
  "commander-trace.mjs",
  "commander-board.mjs",
  "git-guard.mjs",
  "api-worker.mjs",
];

// 4 attempts per file; 40 + 80 + 120 = 240ms of synchronous backoff stays
// under the 400ms budget while letting Windows release a transient handle.
const COPY_ATTEMPTS = 4;
const RETRY_DELAYS_MS = [40, 80, 120];
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  Atomics.wait(sleepBuffer, 0, 0, ms);
}

/** @type {{ target: string, code: string, message: string }[]} */
const failures = [];
function errorCode(err) {
  return (err && (err.code || err.message)) || String(err);
}
function recordFailure(target, err) {
  failures.push({
    target,
    code: errorCode(err),
    message: err && err.message ? err.message : String(err),
  });
}

function copyFileWithRetry(from, to) {
  let lastErr = null;
  for (let attempt = 0; attempt < COPY_ATTEMPTS; attempt += 1) {
    try {
      fs.copyFileSync(from, to);
      return null;
    } catch (err) {
      lastErr = err;
      if (attempt < COPY_ATTEMPTS - 1) sleepSync(RETRY_DELAYS_MS[attempt]);
    }
  }
  return lastErr;
}

function writeFileAtomicWithRetry(target, content) {
  const dir = path.dirname(target);
  const base = path.basename(target);
  let lastErr = null;
  for (let attempt = 0; attempt < COPY_ATTEMPTS; attempt += 1) {
    const tmp = path.join(dir, `.${base}.${process.pid}.${Date.now()}.${attempt}.tmp`);
    try {
      fs.writeFileSync(tmp, content, "utf8");
      fs.renameSync(tmp, target);
      return null;
    } catch (err) {
      lastErr = err;
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // Best-effort cleanup of our own temp file; the original error is kept.
      }
      if (attempt < COPY_ATTEMPTS - 1) sleepSync(RETRY_DELAYS_MS[attempt]);
    }
  }
  return lastErr;
}

// 1) Sync shared adapter modules into the source plugin's lib/. Failures are
//    recorded (not thrown) so the final summary lists every target at once.
try {
  fs.mkdirSync(libDir, { recursive: true });
  for (const name of sharedModules) {
    const target = path.join(libDir, name);
    const err = copyFileWithRetry(path.join(root, "adapters", name), target);
    if (err) recordFailure(target, err);
  }
} catch (err) {
  recordFailure(libDir, err);
}

// 2) Install the plugin tree. AGENT_COMMANDER_PLUGIN_DEST overrides the full
//    destination directory; otherwise keep the historical default.
const overrideDest = (process.env.AGENT_COMMANDER_PLUGIN_DEST || "").trim();
const dest = overrideDest
  ? path.resolve(overrideDest)
  : path.join(os.homedir(), ".gemini", "config", "plugins", "agent-commander");
const destMcpConfig = path.join(dest, "mcp_config.json");

// Copy file-by-file (each with bounded retries) instead of a bulk copy: a single
// locked file must never be downgraded to a warning. We copy in place and do
// NOT delete the install directory, because a running Antigravity app may
// hold handles inside the installed plugin folder.
function copyTree(from, to) {
  let entries;
  try {
    entries = fs.readdirSync(from, { withFileTypes: true });
  } catch (err) {
    recordFailure(to, err);
    return;
  }
  for (const entry of entries) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) {
      try {
        fs.mkdirSync(dst, { recursive: true });
      } catch (err) {
        recordFailure(dst, err);
        continue;
      }
      copyTree(src, dst);
      continue;
    }
    // mcp_config.json is generated for THIS installation below; the source
    // copy (which may carry an author-machine path) is intentionally skipped.
    if (src === sourceMcpConfig) continue;
    const err = copyFileWithRetry(src, dst);
    if (err) recordFailure(dst, err);
  }
}

let destReady = true;
try {
  fs.mkdirSync(dest, { recursive: true });
} catch (err) {
  destReady = false;
  recordFailure(dest, err);
}

if (destReady) {
  copyTree(srcPlugin, dest);

  // Generate mcp_config.json pointing at this checkout's server.mjs (root is
  // resolved from this script's location, never an author-machine path).
  // plugin/mcp_config.json in the source tree is never modified. The write is
  // atomic (temp file + rename) and retried; a locked target is a failure.
  const mcpConfigText =
    JSON.stringify(
      {
        mcpServers: {
          commander: {
            command: "node",
            args: [path.join(root, "server.mjs")],
          },
        },
      },
      null,
      2,
    ) + "\n";
  const mcpErr = writeFileAtomicWithRetry(destMcpConfig, mcpConfigText);
  if (mcpErr) recordFailure(destMcpConfig, mcpErr);
}

// 3) One summary before exiting. Any failure means no success message and a
//    non-zero exit code.
if (failures.length > 0) {
  console.error(`plugin installation failed: ${failures.length} item(s) could not be updated:`);
  for (const failure of failures) {
    const detail =
      failure.message && failure.message !== failure.code ? `: ${failure.message}` : "";
    console.error(`  - ${failure.target} (${failure.code})${detail}`);
  }
  console.error("Installation is incomplete; fix the failures above and re-run this script.");
  process.exitCode = 1;
} else {
  console.log(`plugin installed: ${dest}`);
  console.log(`mcp config: ${destMcpConfig}`);
  console.log(`synced: ${sharedModules.map((name) => path.join(libDir, name)).join(", ")}`);
}

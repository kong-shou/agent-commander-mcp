#!/usr/bin/env node
/**
 * Syncs the shared adapter modules into plugin/lib/ and installs the whole
 * Antigravity plugin (including sidecars) to
 * ~/.gemini/config/plugins/agent-commander.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcPlugin = path.join(root, "plugin");
const libDir = path.join(srcPlugin, "lib");
fs.mkdirSync(libDir, { recursive: true });
const sharedModules = [
  "commander-inbox.mjs",
  "commander-config.mjs",
  "commander-jobs.mjs",
  "commander-leases.mjs",
  "commander-trace.mjs",
  "api-worker.mjs",
];
for (const name of sharedModules) {
  fs.copyFileSync(path.join(root, "adapters", name), path.join(libDir, name));
}

const destParent = path.join(os.homedir(), ".gemini", "config", "plugins");
fs.mkdirSync(destParent, { recursive: true });
const dest = path.join(destParent, "agent-commander");
fs.mkdirSync(dest, { recursive: true });
// Copy in place (overwrite) instead of removing the directory: the running
// Antigravity app may hold handles inside the installed plugin folder.
try {
  fs.cpSync(srcPlugin, dest, { recursive: true, force: true });
} catch (err) {
  // Fall back to per-file copy so one locked file does not abort the whole sync.
  const walk = (from, to) => {
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const s = path.join(from, entry.name);
      const d = path.join(to, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(d, { recursive: true });
        walk(s, d);
      } else {
        try {
          fs.copyFileSync(s, d);
        } catch (copyErr) {
          console.warn(`skipped locked file: ${d} (${copyErr.code || copyErr.message})`);
        }
      }
    }
  };
  walk(srcPlugin, dest);
}
console.log(`plugin installed: ${dest}`);
console.log(`synced: ${sharedModules.map((name) => path.join(libDir, name)).join(", ")}`);

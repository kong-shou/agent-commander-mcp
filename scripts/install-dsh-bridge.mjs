#!/usr/bin/env node
/**
 * Installs the dsh-commander-bridge plugin into the user's local DSH plugin
 * folder and registers it in the DeepSeek Harness desktop profile
 * ($DSH_HOME/profiles/desktop): package.json dependency + dsh.profile.bundles
 * + node_modules junction. Takes effect the next time the DSH desktop app
 * starts (it does not restart the running app).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = path.join(root, "dsh-bridge");
const dshHome = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
const pluginsDir = process.env.DSH_PLUGIN_DIR || path.join(path.dirname(dshHome), "dsh-plugins");
const dest = path.join(pluginsDir, "dsh-commander-bridge");
fs.mkdirSync(pluginsDir, { recursive: true });
fs.rmSync(dest, { recursive: true, force: true });
fs.cpSync(src, dest, { recursive: true });
// The installed bridge loads the shared board module from ./commander-board.mjs
// (copied next to lib/index.js); the repo-relative mirrors are not available there.
const boardModuleSrc = path.join(root, "plugin", "lib", "commander-board.mjs");
const boardModuleDest = path.join(dest, "lib", "commander-board.mjs");
fs.mkdirSync(path.dirname(boardModuleDest), { recursive: true });
fs.copyFileSync(boardModuleSrc, boardModuleDest);

const profileDir = path.join(dshHome, "profiles", "desktop");
const pkgPath = path.join(profileDir, "package.json");
if (!fs.existsSync(pkgPath)) {
  console.error(`desktop profile not found: ${pkgPath}`);
  process.exit(1);
}
const backup = `${pkgPath}.bak-commander-bridge`;
if (!fs.existsSync(backup)) fs.copyFileSync(pkgPath, backup);
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
pkg.dependencies = pkg.dependencies || {};
pkg.dependencies["dsh-commander-bridge"] = `link:${dest.replace(/\\/g, "/")}`;
pkg.dsh = pkg.dsh || {};
pkg.dsh.profile = pkg.dsh.profile || {};
pkg.dsh.profile.bundles = pkg.dsh.profile.bundles || [];
if (!pkg.dsh.profile.bundles.includes("dsh-commander-bridge")) pkg.dsh.profile.bundles.push("dsh-commander-bridge");
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");

const nodeModules = path.join(profileDir, "node_modules");
fs.mkdirSync(nodeModules, { recursive: true });
const linkPath = path.join(nodeModules, "dsh-commander-bridge");
try {
  const st = fs.lstatSync(linkPath);
  if (st.isSymbolicLink()) fs.unlinkSync(linkPath);
  else if (st.isDirectory()) fs.rmSync(linkPath, { recursive: true, force: true });
  else fs.unlinkSync(linkPath);
} catch {}
fs.symlinkSync(dest, linkPath, "junction");

console.log(`plugin source copied: ${dest}`);
console.log(`profile package updated: ${pkgPath} (backup: ${backup})`);
console.log(`node_modules junction: ${linkPath}`);
console.log("Restart the DeepSeek Harness desktop app once to load dsh-commander-bridge.");

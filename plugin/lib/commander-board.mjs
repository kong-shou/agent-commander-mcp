/**
 * commander-board.mjs — Multi-agent shared battle board + anti-revert guard.
 *
 * Per git repository:
 *   <repo>/.commander/board.json     structured shared state
 *   <repo>/.commander/board.md       compact readable snapshot (20-40 lines)
 *   <repo>/.commander/backups/<id>/  snapshots of other workers' dirty files
 *
 * The board is added to <gitdir>/info/exclude so it never shows up in
 * `git status` or gets committed. Zero external dependencies.
 *
 * Lifecycle:
 *   1. registerDispatchTask()  — before worker_send: record the task + claims,
 *      then snapshot every dirty file OUTSIDE the claims into .commander/backups.
 *   2. buildBlackboardSection() — inject a compact [Commander Blackboard]
 *      paragraph into the prompt (single-line mode for gemini-web).
 *   3. completeWorkerTask()/checkReverts() — on status/wait/wake: compare each
 *      protected file's sha256; mismatches become revertAlerts + [REVERT_DETECTED].
 *   4. restoreProtectedFile()/restoreAllReverted() — lossless restore from backup.
 *   5. pruneBoard() — drop old finished tasks, stale alerts and old backups.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

export const BOARD_DIRNAME = ".commander";
export const BOARD_JSON = "board.json";
export const BOARD_MD = "board.md";
export const BACKUPS_DIRNAME = "backups";
export const BOARD_VERSION = 1;
export const DEFAULT_BACKUP_MAX_AGE_DAYS = 7;
export const DEFAULT_BACKUP_MAX_COUNT = 20;
export const DEFAULT_KEEP_DONE = 10;
export const REVERT_BANNER_PREFIX = "[REVERT_DETECTED]";
export const MESSAGE_KINDS = ["contract", "handoff", "warning", "note"];
export const DEFAULT_MESSAGE_KIND = "note";
export const DEFAULT_MESSAGE_TO = "*";
export const MAX_MESSAGE_CHARS = 2000;
export const MAX_MESSAGES = 200;
export const MAX_MESSAGE_READERS = 50;
export const MAX_DELTA_MESSAGES_PER_REPO = 20;
export const BOARD_DELTA_OPEN = "<commander_board_delta>";
export const BOARD_DELTA_CLOSE = "</commander_board_delta>";

const IS_WIN = process.platform === "win32";
const MAX_HANDOFF_CHARS = 2000;
const MAX_TITLE_CHARS = 160;
/** Bounded per-path audit trail of retired baselines (keeps board.json small). */
const MAX_PROTECTED_HISTORY = 5;
const MAX_PROTECTED_HISTORY_REASON = 80;
/** Superseded baselines parked on disk per protected path (newest last). */
const MAX_DISPLACED_SLOTS = 2;
const DISPLACED_DIRNAME = "__displaced";

function str(value) {
  return typeof value === "string" ? value.trim() : "";
}

function nowIso(now) {
  const value = typeof now === "function" ? now() : now;
  if (value === undefined || value === null) return new Date().toISOString();
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function shortHash(text, len = 12) {
  return sha256Hex(Buffer.from(String(text), "utf8")).slice(0, len);
}

function safeName(text) {
  const cleaned = String(text || "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._]+/, "")
    .slice(0, 60);
  return cleaned || `task_${Date.now().toString(36)}`;
}

function posixRel(value) {
  return String(value).replace(/\\/g, "/");
}

function normKey(value) {
  const s = String(value || "").replace(/\\/g, "/");
  return IS_WIN ? s.toLowerCase() : s;
}

function samePath(a, b) {
  return normKey(a) === normKey(b);
}

/** Normalize a repo-relative path; returns "" for absolute/escaping paths. */
export function normalizeBoardPath(input) {
  let p = posixRel(str(input));
  if (!p) return "";
  while (p.startsWith("./")) p = p.slice(2);
  p = p.replace(/\/+/g, "/").replace(/\/$/, "");
  if (!p || p === ".") return "";
  if (p.startsWith("/") || /^[A-Za-z]:\//.test(p)) return "";
  const parts = [];
  for (const part of p.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return "";
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.join("/");
}

/** Walk up from a file/dir looking for a git worktree root. */
export function findRepoRoot(start) {
  let cur;
  try {
    cur = path.resolve(str(start) || process.cwd());
    const stat = fs.statSync(cur);
    if (stat.isFile()) cur = path.dirname(cur);
  } catch {
    cur = path.resolve(str(start) || process.cwd());
  }
  for (;;) {
    try {
      if (fs.existsSync(path.join(cur, ".git"))) return cur;
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/** Resolve the actual git dir (handles worktrees / `.git` files). */
export function resolveGitDir(repoRoot) {
  const dotGit = path.join(repoRoot, ".git");
  try {
    const stat = fs.statSync(dotGit);
    if (stat.isDirectory()) return dotGit;
    if (stat.isFile()) {
      const text = fs.readFileSync(dotGit, "utf8");
      const m = text.match(/^gitdir:\s*(.+?)\s*$/m);
      if (m) return path.resolve(repoRoot, m[1]);
    }
  } catch {}
  return null;
}

/** The shared git dir (main repo `.git`) — worktrees redirect exclude here. */
export function resolveCommonGitDir(repoRoot) {
  const gitDir = resolveGitDir(repoRoot);
  if (!gitDir) return null;
  try {
    const commonFile = path.join(gitDir, "commondir");
    if (fs.existsSync(commonFile)) {
      const rel = fs.readFileSync(commonFile, "utf8").trim();
      if (rel) return path.resolve(gitDir, rel);
    }
  } catch {}
  return gitDir;
}

export function boardDir(repoRoot) {
  return path.join(repoRoot, BOARD_DIRNAME);
}

export function boardJsonPath(repoRoot) {
  return path.join(repoRoot, BOARD_DIRNAME, BOARD_JSON);
}

export function boardMdPath(repoRoot) {
  return path.join(repoRoot, BOARD_DIRNAME, BOARD_MD);
}

export function backupsDir(repoRoot) {
  return path.join(repoRoot, BOARD_DIRNAME, BACKUPS_DIRNAME);
}

/** Idempotently append `.commander/` to <gitdir>/info/exclude. */
export function ensureGitExclude(repoRoot) {
  const root = findRepoRoot(repoRoot) || repoRoot;
  // Linked worktrees only read `<commondir>/info/exclude`; `<worktree-gitdir>/
  // info/exclude` is ignored by git and would leave `.commander/` untracked.
  const gitDir = resolveCommonGitDir(root);
  if (!gitDir) return { ok: false, reason: "git_dir_not_found", path: null, added: false };
  const infoDir = path.join(gitDir, "info");
  const excludePath = path.join(infoDir, "exclude");
  let existing = "";
  try {
    existing = fs.readFileSync(excludePath, "utf8");
  } catch {
    existing = "";
  }
  const already = existing
    .split(/\r?\n/)
    .some((line) => line.trim() === ".commander/" || line.trim() === ".commander");
  if (already) return { ok: true, path: excludePath, added: false };
  try {
    fs.mkdirSync(infoDir, { recursive: true });
    const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
    fs.writeFileSync(excludePath, `${existing}${prefix}.commander/\n`, "utf8");
    return { ok: true, path: excludePath, added: true };
  } catch (err) {
    return { ok: false, reason: err?.message || "exclude_write_failed", path: excludePath, added: false };
  }
}

function writeFileAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
  } catch (err) {
    let fallbackErr = null;
    try {
      fs.writeFileSync(file, data);
    } catch (e) {
      fallbackErr = e;
    }
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    if (fallbackErr) throw fallbackErr;
    if (err && !fs.existsSync(file)) throw err;
  }
}

/* -------------------------------------------------------------------------- */
/* Registry of tracked repositories                                           */
/* -------------------------------------------------------------------------- */

export function resolveRegistryPath(options = {}) {
  const opt = str(options.registryPath);
  if (opt) return path.resolve(opt);
  const env = options.env || process.env;
  const envPath = str(env && env.COMMANDER_BOARD_REGISTRY);
  if (envPath) return path.resolve(envPath);
  return path.join(os.homedir(), ".gemini", "antigravity-commander", "board-repos.json");
}

function readRegistry(options = {}) {
  const file = resolveRegistryPath(options);
  try {
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const repos = Array.isArray(parsed?.repos) ? parsed.repos : [];
    return repos
      .map((entry) => ({
        repoRoot: str(entry?.repoRoot),
        lastSeenAt: str(entry?.lastSeenAt) || new Date(0).toISOString(),
      }))
      .filter((entry) => entry.repoRoot);
  } catch {
    return [];
  }
}

function registerRepo(repoRoot, options = {}) {
  try {
    const file = resolveRegistryPath(options);
    const repos = readRegistry(options);
    let found = false;
    for (const entry of repos) {
      if (samePath(entry.repoRoot, repoRoot)) {
        entry.lastSeenAt = nowIso(options.now);
        found = true;
      }
    }
    if (!found) repos.push({ repoRoot, lastSeenAt: nowIso(options.now) });
    repos.sort((a, b) => (a.lastSeenAt < b.lastSeenAt ? 1 : -1));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeFileAtomic(file, `${JSON.stringify({ version: BOARD_VERSION, repos }, null, 2)}\n`);
  } catch {
    // Registry is best-effort; the board itself is the source of truth.
  }
}

/** Tracked repo roots (newest first). With requireBoard, only repos with a board.json. */
export function listTrackedRepos(options = {}) {
  const requireBoard = options.requireBoard !== false;
  const seen = new Set();
  const out = [];
  for (const entry of readRegistry(options)) {
    let root = entry.repoRoot;
    try {
      if (!fs.existsSync(root)) continue;
      root = findRepoRoot(root) || root;
      if (seen.has(normKey(root))) continue;
      if (requireBoard && !fs.existsSync(boardJsonPath(root))) continue;
    } catch {
      continue;
    }
    seen.add(normKey(root));
    out.push(root);
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Board read / write / render                                                */
/* -------------------------------------------------------------------------- */

function emptyBoard(repoRoot) {
  return {
    version: BOARD_VERSION,
    repoRoot,
    updatedAt: null,
    tasks: [],
    protectedFiles: [],
    revertAlerts: [],
    messages: [],
  };
}

function normalizeTask(task) {
  const t = task && typeof task === "object" ? task : {};
  const status = ["running", "done", "failed"].includes(t.status) ? t.status : "running";
  return {
    taskId: str(t.taskId) || `task_${shortHash(`${t.worker || ""}:${t.jobId || ""}:${t.startedAt || ""}`, 10)}`,
    worker: str(t.worker) || "unknown",
    jobId: t.jobId === null || t.jobId === undefined ? null : String(t.jobId),
    adapterJobId: t.adapterJobId === null || t.adapterJobId === undefined ? null : String(t.adapterJobId),
    key: t.key === null || t.key === undefined ? null : String(t.key),
    sessionId: t.sessionId === null || t.sessionId === undefined ? null : String(t.sessionId),
    title: str(t.title).slice(0, MAX_TITLE_CHARS),
    status,
    startedAt: t.startedAt || null,
    finishedAt: t.finishedAt || null,
    claims: Array.isArray(t.claims)
      ? Array.from(new Set(t.claims.map((c) => normalizeBoardPath(c)).filter(Boolean)))
      : [],
    handoff: typeof t.handoff === "string" ? t.handoff.slice(0, MAX_HANDOFF_CHARS) : "",
    backupDir: str(t.backupDir) || null,
  };
}

function normalizeProtected(pf, root = "") {
  const p = pf && typeof pf === "object" ? pf : {};
  return {
    path: normalizeBoardPath(p.path),
    sha256: str(p.sha256),
    backupPath: posixRel(str(p.backupPath)),
    ownerWorker: str(p.ownerWorker) || "unknown",
    taskId: str(p.taskId) || null,
    jobId: p.jobId === null || p.jobId === undefined ? null : String(p.jobId),
    size: Number.isFinite(Number(p.size)) ? Number(p.size) : 0,
    capturedAt: p.capturedAt || null,
    // Additive (optional on old boards): retired baselines, oldest first.
    history: normalizeProtectedHistory(p.history),
    // Additive (optional on old boards): superseded baseline bytes still on disk.
    displaced: normalizeProtectedDisplaced(root, p.displaced),
  };
}

function normalizeAlert(alert) {
  const a = alert && typeof alert === "object" ? alert : {};
  return {
    id: str(a.id) || shortHash(`${a.path}:${a.actualSha256}:${a.expectedSha256}`, 16),
    path: normalizeBoardPath(a.path),
    expectedSha256: str(a.expectedSha256),
    actualSha256: a.actualSha256 ? str(a.actualSha256) : null,
    kind: str(a.kind) || "modified",
    detectedAt: a.detectedAt || null,
    taskId: str(a.taskId) || null,
    worker: str(a.worker) || "unknown",
    jobId: a.jobId === null || a.jobId === undefined ? null : String(a.jobId),
    backupPath: posixRel(str(a.backupPath)),
    restored: a.restored === true,
    restoredAt: a.restoredAt || null,
    // Additive (optional) free-form note; preserved so newer boards round-trip.
    note: str(a.note).slice(0, 200),
  };
}

/** Coerce a protected entry's `history` into bounded, hash-only audit entries. */
function normalizeProtectedHistory(value) {
  const list = Array.isArray(value) ? value : [];
  const out = [];
  for (const item of list) {
    const h = item && typeof item === "object" ? item : {};
    const hash = str(h.sha256);
    if (!hash) continue;
    out.push({
      sha256: hash,
      capturedAt: str(h.capturedAt) || null,
      reason: str(h.reason).slice(0, MAX_PROTECTED_HISTORY_REASON) || "rebaselined",
    });
  }
  return out.slice(-MAX_PROTECTED_HISTORY);
}

/** Record the baseline adopted over (bounded: keeps the latest MAX_PROTECTED_HISTORY). */
function pushProtectedHistory(pf, entry) {
  const history = normalizeProtectedHistory(pf.history);
  const hash = str(entry && entry.sha256);
  if (!hash) {
    pf.history = history;
    return pf.history;
  }
  history.push({
    sha256: hash,
    capturedAt: str(entry.capturedAt) || null,
    reason: str(entry.reason).slice(0, MAX_PROTECTED_HISTORY_REASON) || "rebaselined",
  });
  pf.history = history.slice(-MAX_PROTECTED_HISTORY);
  return pf.history;
}

/**
 * Adopt `buffer` as the new baseline of one protected entry: rewrite the
 * backup with the current bytes (so `restore` keeps working), refresh
 * sha256/size/capturedAt and append the retired baseline to the bounded
 * history. Callers own `board.revertAlerts` — this never touches alerts.
 */
function adoptBaseline(root, pf, buffer, options = {}) {
  const now = nowIso(options.now);
  const hash = sha256Hex(buffer);
  const insideRepo = (abs) => {
    if (!abs) return false;
    const rel = path.relative(root, abs);
    return !rel.startsWith("..") && !path.isAbsolute(rel);
  };
  let backupRel = posixRel(str(options.backupPath) || pf.backupPath);
  let backupAbs = backupRel ? path.resolve(root, backupRel) : "";
  if (!insideRepo(backupAbs)) {
    // Fall back to a fresh snapshot dir, same layout as a first capture.
    const backupId = safeName(options.backupId || pf.jobId || pf.taskId || "rebaseline");
    backupRel = `${BOARD_DIRNAME}/${BACKUPS_DIRNAME}/${backupId}/${pf.path}`;
    backupAbs = path.resolve(root, backupRel);
  }
  const reason = str(options.reason) || "rebaselined";
  // Park the bytes that WERE the accepted baseline before overwriting the slot:
  // an overwrite without this would make the previous content unreachable after
  // a destructive non-HEAD clobber, which is exactly what must not happen.
  if (options.displaced !== false) {
    displaceExistingBackup(root, pf, str(options.displaceFrom) || backupRel, backupRel, hash, now, reason);
  }
  try {
    fs.mkdirSync(path.dirname(backupAbs), { recursive: true });
    fs.writeFileSync(backupAbs, buffer);
  } catch (err) {
    return { ok: false, reason: err?.message || "backup_write_failed", sha256: hash };
  }
  const previousSha256 = str(pf.sha256);
  if (previousSha256 && previousSha256 !== hash) {
    pushProtectedHistory(pf, {
      sha256: previousSha256,
      capturedAt: pf.capturedAt || now,
      reason,
    });
  }
  pf.sha256 = hash;
  pf.size = buffer.length;
  pf.capturedAt = now;
  pf.backupPath = backupRel;
  return { ok: true, sha256: hash, previousSha256, bytes: buffer.length, backupPath: backupRel };
}

/** `.commander/backups/<backupId>` of a recorded backup path, or "" when absent. */
function backupRootRel(backupPath) {
  const parts = posixRel(backupPath).split("/");
  if (parts.length < 4) return "";
  if (parts[0] !== BOARD_DIRNAME || parts[1] !== BACKUPS_DIRNAME) return "";
  const id = parts[2];
  if (!id || id === "." || id === ".." || id === DISPLACED_DIRNAME) return "";
  return `${parts[0]}/${parts[1]}/${id}`;
}

/**
 * Absolute path of a board-recorded backup path. Returns "" unless the path sits
 * inside `.commander/backups/` — the single safety gate for every backup read,
 * write and delete (a tampered entry with `..` can never escape the backup root).
 */
function backupAbsFor(root, backupPath) {
  if (!root) return "";
  const rel = posixRel(backupPath);
  if (!rel || !backupRootRel(rel)) return "";
  const abs = path.resolve(root, rel);
  const relToBackups = path.relative(backupsDir(root), abs);
  if (!relToBackups || relToBackups.startsWith("..") || path.isAbsolute(relToBackups)) return "";
  return abs;
}

/** Slot number of an `__displaced/<n>/...` path, or -1. */
function displacedSlotOf(relPath) {
  const parts = posixRel(relPath).split("/");
  const i = parts.indexOf(DISPLACED_DIRNAME);
  if (i < 0 || i + 1 >= parts.length) return -1;
  const n = Number(parts[i + 1]);
  return Number.isInteger(n) && n > 0 ? n : -1;
}

/** Coerce a protected entry's `displaced` into bounded, on-disk-confirmed slots. */
function normalizeProtectedDisplaced(root, value) {
  const list = Array.isArray(value) ? value : [];
  const out = [];
  for (const item of list) {
    const d = item && typeof item === "object" ? item : {};
    const rel = posixRel(str(d.backupPath));
    const hash = str(d.sha256);
    if (!rel || !hash) continue;
    if (displacedSlotOf(rel) < 0) continue;
    if (root) {
      const abs = backupAbsFor(root, rel);
      if (!abs) continue;
      // Drop entries whose bytes are gone: they are unrecoverable by definition.
      try {
        if (!fs.statSync(abs).isFile()) continue;
      } catch {
        continue;
      }
    }
    out.push({
      backupPath: rel,
      sha256: hash,
      size: Number.isFinite(Number(d.size)) ? Number(d.size) : 0,
      capturedAt: str(d.capturedAt) || null,
      reason: str(d.reason).slice(0, MAX_PROTECTED_HISTORY_REASON) || "progress",
    });
  }
  // Slot number decides age, never the clock.
  out.sort((a, b) => displacedSlotOf(a.backupPath) - displacedSlotOf(b.backupPath));
  return out.slice(-MAX_DISPLACED_SLOTS);
}

/** Next free slot number for a `__displaced` dir (monotonic, clock-free). */
function nextDisplacedSlot(root, displacedRootRel) {
  const dir = path.resolve(root, displacedRootRel);
  let max = 0;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const n = Number(entry.name);
      if (Number.isInteger(n) && n > max) max = n;
    }
  } catch {}
  return max + 1;
}

/** Remove empty directories from `startDir` upwards, stopping at `stopDir`. */
function pruneEmptyDirs(startDir, stopDir) {
  let dir = startDir;
  const stop = path.resolve(stopDir);
  for (;;) {
    const rel = path.relative(stop, dir);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return;
    try {
      if (fs.readdirSync(dir).length > 0) return;
      fs.rmdirSync(dir);
    } catch {
      return;
    }
    dir = path.dirname(dir);
  }
}

/** Delete recorded backup files (path-safety gated). Returns removed count. */
function removeBackupFiles(root, relPaths) {
  let removed = 0;
  for (const rel of new Set((relPaths || []).map((p) => posixRel(p)).filter(Boolean))) {
    const abs = backupAbsFor(root, rel);
    if (!abs) continue;
    try {
      if (fs.statSync(abs).isFile()) {
        fs.rmSync(abs, { force: true });
        removed += 1;
      }
    } catch {}
    pruneEmptyDirs(path.dirname(abs), backupsDir(root));
  }
  return removed;
}

/**
 * Copy the bytes currently occupying `sourceRel` into a new displaced slot under
 * `targetRel`'s backup dir and record it on `pf.displaced` (cap MAX_DISPLACED_SLOTS,
 * evicting by slot number). Best-effort: never blocks the baseline update.
 */
function displaceExistingBackup(root, pf, sourceRel, targetRel, newHash, now, reason) {
  const sourceAbs = backupAbsFor(root, sourceRel);
  const targetRootRel = backupRootRel(targetRel);
  if (!sourceAbs || !targetRootRel) return null;
  let buffer;
  try {
    const stat = fs.statSync(sourceAbs);
    if (!stat.isFile() || stat.size === 0) return null;
    buffer = fs.readFileSync(sourceAbs);
  } catch {
    return null;
  }
  const hash = sha256Hex(buffer);
  if (hash === newHash) return null; // identical bytes: nothing would be lost
  const displacedRootRel = `${targetRootRel}/${DISPLACED_DIRNAME}`;
  const slot = nextDisplacedSlot(root, displacedRootRel);
  const targetRelPath = `${displacedRootRel}/${slot}/${pf.path}`;
  const targetAbs = path.resolve(root, targetRelPath);
  try {
    fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
    fs.writeFileSync(targetAbs, buffer);
  } catch {
    return null;
  }
  const entry = {
    backupPath: targetRelPath,
    sha256: hash,
    size: buffer.length,
    capturedAt: pf.capturedAt || now,
    reason,
  };
  const all = [...(pf.displaced || []), entry];
  pf.displaced = normalizeProtectedDisplaced(root, all);
  const kept = new Set(pf.displaced.map((d) => posixRel(d.backupPath)));
  const dropped = all.map((d) => posixRel(d.backupPath)).filter((r) => r && !kept.has(r));
  if (dropped.length > 0) removeBackupFiles(root, dropped);
  return pf.displaced.find((d) => d.backupPath === targetRelPath) || null;
}

function normalizeMessageKind(value) {
  const kind = str(value).toLowerCase();
  return MESSAGE_KINDS.includes(kind) ? kind : DEFAULT_MESSAGE_KIND;
}

function normalizeMessage(message) {
  const m = message && typeof message === "object" ? message : {};
  const text = typeof m.text === "string" ? m.text.trim().slice(0, MAX_MESSAGE_CHARS) : "";
  const readBy = Array.isArray(m.readBy)
    ? Array.from(new Set(m.readBy.map((r) => str(r)).filter(Boolean))).slice(0, MAX_MESSAGE_READERS)
    : [];
  return {
    id:
      str(m.id) ||
      `msg_${shortHash(`${m.from || ""}:${m.to || ""}:${m.kind || ""}:${text}:${m.createdAt || ""}`, 16)}`,
    from: str(m.from).slice(0, 80) || "unknown",
    to: str(m.to).slice(0, 160) || DEFAULT_MESSAGE_TO,
    kind: normalizeMessageKind(m.kind),
    text,
    createdAt: str(m.createdAt) || null,
    readBy,
  };
}

/** True when `worker` is addressed by the message (broadcast `*` or explicit name/list). */
export function isMessageFor(message, worker) {
  const target = str(worker);
  if (!target) return false;
  const to = str(message && message.to) || DEFAULT_MESSAGE_TO;
  if (to === "*" || to === "all" || to === "broadcast") return true;
  return to
    .split(/[,\s]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .includes(target);
}

function readerList(value, fallback = []) {
  const raw = Array.isArray(value)
    ? value
    : typeof value === "string"
    ? value.split(/[,\s]+/)
    : [];
  const list = raw.map((v) => str(v)).filter(Boolean);
  const out = [];
  for (const reader of list.length ? list : fallback) {
    if (reader && !out.includes(reader)) out.push(reader);
  }
  return out;
}

function resolveBoardRoot(options = {}) {
  const explicit = str(options.repoRoot);
  if (explicit) {
    const root = findRepoRoot(explicit);
    if (root) return root;
    const resolved = path.resolve(explicit);
    return fs.existsSync(resolved) ? resolved : null;
  }
  const cwd = str(options.cwd);
  if (!cwd) return null;
  return findRepoRoot(cwd);
}

/** Read a board; never throws. Returns an empty board when absent/corrupt. */
export function readBoard(repoRoot, options = {}) {
  let root = str(repoRoot) || (options.cwd ? str(options.cwd) : "");
  if (root) {
    try {
      root = findRepoRoot(root) || path.resolve(root);
    } catch {
      root = path.resolve(root);
    }
  }
  const file = root ? boardJsonPath(root) : "";
  if (!root || !file || !fs.existsSync(file)) return emptyBoard(root);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      version: BOARD_VERSION,
      repoRoot: root,
      updatedAt: parsed.updatedAt || null,
      tasks: Array.isArray(parsed.tasks) ? parsed.tasks.map(normalizeTask) : [],
      protectedFiles: Array.isArray(parsed.protectedFiles)
        ? parsed.protectedFiles.map((pf) => normalizeProtected(pf, root)).filter((p) => p.path)
        : [],
      revertAlerts: Array.isArray(parsed.revertAlerts)
        ? parsed.revertAlerts.map(normalizeAlert).filter((a) => a.path)
        : [],
      messages: Array.isArray(parsed.messages)
        ? parsed.messages.map(normalizeMessage).filter((m) => m.text)
        : [],
    };
  } catch {
    return emptyBoard(root);
  }
}

/** Render the compact 20-40 line markdown board. */
export function renderBoardMarkdown(board) {
  const b = board && typeof board === "object" ? board : emptyBoard("");
  const tasks = Array.isArray(b.tasks) ? b.tasks : [];
  const protectedFiles = Array.isArray(b.protectedFiles) ? b.protectedFiles : [];
  const alerts = Array.isArray(b.revertAlerts) ? b.revertAlerts : [];
  const messages = Array.isArray(b.messages) ? b.messages : [];
  const running = tasks.filter((t) => t.status === "running");
  const finished = tasks.filter((t) => t.status !== "running");
  const lines = [];
  lines.push("# Commander Blackboard");
  lines.push(`repo: ${b.repoRoot || "(unknown)"}`);
  lines.push(`updated: ${b.updatedAt || "-"}`);
  lines.push(
    `tasks: ${running.length} running / ${finished.filter((t) => t.status === "done").length} done / ${
      finished.filter((t) => t.status === "failed").length
    } failed${finished.length > 12 ? ` (showing latest 12 of ${finished.length})` : ""} | protected: ${
      protectedFiles.length
    } | revertAlerts: ${alerts.length} | messages: ${messages.length}`
  );
  lines.push("");
  lines.push("## Tasks (running first)");
  const ordered = [...running, ...finished.slice(-12).reverse()];
  if (ordered.length === 0) {
    lines.push("- (none)");
  } else {
    for (const task of ordered.slice(0, 6)) {
      const title = task.title ? ` — ${task.title.replace(/\s+/g, " ").slice(0, 70)}` : "";
      const handoff = task.handoff ? ` | handoff: ${task.handoff.replace(/\s+/g, " ").slice(0, 100)}` : "";
      lines.push(
        `- [${task.status}] ${task.worker} ${task.jobId || task.sessionId || task.taskId}${title}${handoff}`
      );
      lines.push(`  claims: ${task.claims && task.claims.length ? task.claims.join(", ") : "(none declared)"}`);
    }
    if (ordered.length > 6) lines.push(`- ... +${ordered.length - 6} more tasks in board.json`);
  }
  lines.push("");
  lines.push("## Protected dirty files (teammates' WIP — do NOT revert)");
  if (protectedFiles.length === 0) {
    lines.push("- (none)");
  } else {
    for (const pf of protectedFiles.slice(0, 5)) {
      lines.push(
        `- ${pf.path} | sha256:${String(pf.sha256).slice(0, 12)} | owner:${pf.ownerWorker} | backup:${pf.backupPath}`
      );
    }
    if (protectedFiles.length > 5) lines.push(`- ... +${protectedFiles.length - 5} more in board.json`);
  }
  lines.push("");
  lines.push("## Revert alerts ([REVERT_DETECTED])");
  if (alerts.length === 0) {
    lines.push("- (none)");
  } else {
    for (const alert of alerts.slice(0, 4)) {
      lines.push(
        `- ${alert.path} | ${alert.kind} | actual:${String(alert.actualSha256 || "missing").slice(0, 10)} expected:${String(
          alert.expectedSha256
        ).slice(0, 10)} | backup:${alert.backupPath}`
      );
    }
    if (alerts.length > 4) lines.push(`- ... +${alerts.length - 4} more in board.json`);
  }
  lines.push("");
  lines.push("## Messages (recent)");
  if (messages.length === 0) {
    lines.push("- (none)");
  } else {
    for (const message of messages.slice(-8)) {
      lines.push(
        `- [${message.kind}] ${message.from} → ${message.to}: ${String(message.text || "")
          .replace(/\s+/g, " ")
          .slice(0, 160)} (#${message.id})`
      );
    }
    if (messages.length > 8) lines.push(`- ... +${messages.length - 8} older in board.json`);
  }
  lines.push("");
  lines.push("## Rules");
  lines.push(
    "- 只改本任务 claims 内路径；同仓队友的脏文件属正常，严禁 `git checkout --` / `git restore` / `git reset --hard` / `git clean`。"
  );
  lines.push(
    '- 开子代理前先读取或传递 `.commander/board.md`；误回滚用 commander_board(action="restore", all=true) 或 POST /api/board/restore 恢复。'
  );
  return `${lines.join("\n")}\n`;
}

/** Write board.json + render board.md + register repo. Creates .commander and exclude entry. */
export function writeBoard(repoRoot, board, options = {}) {
  const root = findRepoRoot(repoRoot) || path.resolve(repoRoot);
  const next = {
    version: BOARD_VERSION,
    repoRoot: root,
    updatedAt: nowIso(options.now),
    tasks: Array.isArray(board?.tasks) ? board.tasks.map(normalizeTask) : [],
    protectedFiles: Array.isArray(board?.protectedFiles)
      ? board.protectedFiles.map((pf) => normalizeProtected(pf, root)).filter((p) => p.path)
      : [],
    revertAlerts: Array.isArray(board?.revertAlerts)
      ? board.revertAlerts.map(normalizeAlert).filter((a) => a.path)
      : [],
    messages: Array.isArray(board?.messages)
      ? board.messages.map(normalizeMessage).filter((m) => m.text).slice(-MAX_MESSAGES)
      : [],
  };
  fs.mkdirSync(boardDir(root), { recursive: true });
  ensureGitExclude(root);
  writeFileAtomic(boardJsonPath(root), `${JSON.stringify(next, null, 2)}\n`);
  writeFileAtomic(boardMdPath(root), renderBoardMarkdown(next));
  registerRepo(root, options);
  return next;
}

/* -------------------------------------------------------------------------- */
/* Inter-agent message channel                                               */
/* -------------------------------------------------------------------------- */

/** Append a message to one repo's board. `text` is required and length-capped. */
export function postMessage(options = {}) {
  const root = resolveBoardRoot(options);
  if (!root) return { ok: false, reason: "not_git_repo", repoRoot: null };
  const text = str(options.text);
  if (!text) return { ok: false, reason: "text_required", repoRoot: root };
  const board = readBoard(root, options);
  const now = nowIso(options.now);
  const message = normalizeMessage({
    id: str(options.id) || `msg_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`,
    from: str(options.from) || "commander",
    to: str(options.to) || DEFAULT_MESSAGE_TO,
    kind: options.kind,
    text,
    createdAt: now,
    readBy: Array.isArray(options.readBy) ? options.readBy : [],
  });
  if (!message.text) return { ok: false, reason: "text_required", repoRoot: root };
  board.messages = [...(board.messages || []), message].slice(-MAX_MESSAGES);
  const saved = writeBoard(root, board, options);
  const last = saved.messages[saved.messages.length - 1] || message;
  return { ok: true, repoRoot: root, message: last, board: saved };
}

/**
 * List messages addressed to one endpoint across a single repo or all tracked
 * repos. `unreadOnly` defaults to true; `markReadFor` (name, list or true)
 * marks the returned messages as read by those endpoints.
 */
export function listMessages(options = {}) {
  const reader =
    str(options.reader) ||
    str(options.for) ||
    str(options.worker) ||
    str(options.to) ||
    (typeof options.markReadFor === "string" ? str(options.markReadFor) : "") ||
    "commander";
  const markReaders =
    options.markReadFor === true
      ? [reader]
      : readerList(options.markReadFor, options.markRead === true ? [reader] : []);
  const unreadOnly = options.unreadOnly !== false && options.all !== true;
  const target = str(options.repoRoot) || str(options.cwd);
  let roots;
  if (target) {
    const root = resolveBoardRoot(options);
    if (!root) {
      return { ok: false, reason: "not_git_repo", repoRoot: null, reader, messages: [], count: 0, unreadCount: 0 };
    }
    roots = [root];
  } else {
    roots = listTrackedRepos({ ...options, requireBoard: true });
  }
  const kindFilter = str(options.kind);
  const collected = [];
  for (const root of roots) {
    const board = readBoard(root, options);
    for (const message of board.messages || []) {
      if (!isMessageFor(message, reader)) continue;
      if (kindFilter && message.kind !== kindFilter) continue;
      const unread = !message.readBy.includes(reader);
      if (unreadOnly && !unread) continue;
      collected.push({ root, board, message, unread });
    }
  }
  const unreadCount = collected.filter((c) => c.unread).length;
  const limit = Number.isFinite(Number(options.limit)) && Number(options.limit) > 0 ? Math.floor(Number(options.limit)) : 0;
  const picked = limit > 0 ? collected.slice(-limit) : collected;
  const dirty = new Map();
  if (markReaders.length > 0) {
    for (const item of picked) {
      for (const who of markReaders) {
        if (item.message.readBy.includes(who)) continue;
        item.message.readBy.push(who);
        dirty.set(item.root, item.board);
      }
    }
    for (const [root, board] of dirty) writeBoard(root, board, options);
  }
  const messages = picked.map((item) => ({ ...item.message, repoRoot: item.root }));
  return {
    ok: true,
    ...(target ? { repoRoot: roots[0] } : { repos: roots }),
    reader,
    unreadOnly,
    markedFor: markReaders,
    count: messages.length,
    unreadCount,
    messages,
  };
}

/** Mark messages read for `reader` (specific ids, or every message addressed to it). */
export function markMessagesRead(options = {}) {
  const reader =
    str(options.reader) ||
    str(options.for) ||
    str(options.worker) ||
    str(options.markReadFor) ||
    "commander";
  const target = str(options.repoRoot) || str(options.cwd);
  const ids = Array.isArray(options.ids) ? new Set(options.ids.map((id) => String(id))) : null;
  let roots;
  if (target) {
    const root = resolveBoardRoot(options);
    if (!root) return { ok: false, reason: "not_git_repo", reader, marked: 0, repoRoots: [] };
    roots = [root];
  } else {
    roots = listTrackedRepos({ ...options, requireBoard: true });
  }
  let marked = 0;
  const repoRoots = [];
  for (const root of roots) {
    const board = readBoard(root, options);
    let changed = false;
    for (const message of board.messages || []) {
      if (ids && !ids.has(message.id)) continue;
      if (!ids && !isMessageFor(message, reader)) continue;
      if (message.readBy.includes(reader)) continue;
      message.readBy.push(reader);
      if (message.readBy.length > MAX_MESSAGE_READERS) {
        message.readBy = message.readBy.slice(-MAX_MESSAGE_READERS);
      }
      changed = true;
      marked += 1;
    }
    if (changed) {
      writeBoard(root, board, options);
      repoRoots.push(root);
    }
  }
  return { ok: true, reader, marked, repoRoots };
}

/* -------------------------------------------------------------------------- */
/* Native-hook board deltas (unread messages + claim/alert changes)           */
/* -------------------------------------------------------------------------- */

/** Where hook delivery state (seen claims/alerts) is persisted. */
export function resolveHookStatePath(options = {}) {
  const explicit = str(options.statePath);
  if (explicit) return path.resolve(explicit);
  const env = options.env || process.env;
  const fromEnv = str(env && env.COMMANDER_BOARD_HOOK_STATE);
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(path.dirname(resolveRegistryPath(options)), "board-hook-state.json");
}

function readHookState(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const repos = parsed && typeof parsed.repos === "object" && parsed.repos ? parsed.repos : {};
    return { version: 1, repos };
  } catch {
    return { version: 1, repos: {} };
  }
}

function claimSignature(task) {
  return shortHash(
    JSON.stringify({
      worker: task.worker,
      title: task.title,
      claims: task.claims,
      handoff: task.handoff,
    }),
    16
  );
}

function renderDeltaBlock(entry) {
  const lines = [BOARD_DELTA_OPEN, `repo: ${entry.repoRoot}`];
  if (entry.unreadMessages.length > 0) {
    const shown = entry.unreadMessages.slice(-MAX_DELTA_MESSAGES_PER_REPO);
    lines.push(`unread messages (${entry.unreadMessages.length}):`);
    for (const message of shown) {
      lines.push(
        `- [${message.kind}] ${message.from} -> ${message.to}: ${oneLine(message.text, 400)} (id:${message.id})`
      );
    }
    if (entry.unreadMessages.length > shown.length) {
      lines.push(`- ... +${entry.unreadMessages.length - shown.length} more unread in board.json`);
    }
  }
  const claimLines = [];
  for (const claim of entry.newClaims.slice(0, 12)) {
    claimLines.push(
      `- ${claim.change}: ${claim.worker} [${oneLine(claim.title, 60) || claim.taskId}] claims=[${claim.claims.join(
        ", "
      )}]${claim.handoff ? ` handoff: ${oneLine(claim.handoff, 160)}` : ""}`
    );
  }
  for (const claim of entry.releasedClaims.slice(0, 12)) {
    claimLines.push(
      `- released: ${claim.worker} [${oneLine(claim.title, 60) || claim.taskId}] claims=[${claim.claims.join(", ")}]`
    );
  }
  if (entry.newClaims.length > 12 || entry.releasedClaims.length > 12) {
    claimLines.push("- ... more claim changes in board.json");
  }
  if (claimLines.length > 0) lines.push("claims:", ...claimLines);
  if (entry.newAlerts.length > 0) {
    lines.push(`revert alerts (${entry.newAlerts.length}):`);
    for (const alert of entry.newAlerts.slice(0, 8)) {
      lines.push(
        `- [REVERT_DETECTED] ${alert.path} (${alert.kind}) actual:${String(alert.actualSha256 || "missing").slice(
          0,
          10
        )} expected:${String(alert.expectedSha256 || "").slice(0, 10)} backup:${alert.backupPath}`
      );
    }
    if (entry.newAlerts.length > 8) lines.push(`- ... +${entry.newAlerts.length - 8} more alerts in board.json`);
  }
  lines.push(BOARD_DELTA_CLOSE);
  return lines.join("\n");
}

/**
 * Collect incremental board deltas for one worker: unread messages addressed to
 * it, newly added/changed/released active claims, and newly detected revert
 * alerts. With `commit: false` nothing is written; pass the result to
 * commitBoardDeltas() after the text was actually delivered. With no delta the
 * call is side-effect free and returns `text: ""` and `changed: false`.
 */
export function collectBoardDeltas(options = {}) {
  const worker = str(options.worker) || "commander";
  const target = str(options.repoRoot) || str(options.cwd);
  let roots;
  if (target) {
    const root = resolveBoardRoot(options);
    if (!root) {
      return {
        ok: false,
        reason: "not_git_repo",
        worker,
        changed: false,
        text: "",
        unreadCount: 0,
        newClaimCount: 0,
        newAlertCount: 0,
        releasedCount: 0,
        repos: [],
      };
    }
    roots = [root];
  } else {
    roots = listTrackedRepos({ ...options, requireBoard: true });
  }
  const statePath = resolveHookStatePath(options);
  const state = readHookState(statePath);
  const entries = [];
  let unreadCount = 0;
  let newClaimCount = 0;
  let newAlertCount = 0;
  let releasedCount = 0;
  for (const root of roots) {
    const board = readBoard(root, options);
    const key = normKey(root);
    const prev = state.repos[key] && typeof state.repos[key] === "object" ? state.repos[key] : {};
    const prevClaims = prev.claims && typeof prev.claims === "object" ? prev.claims : {};
    const prevAlerts = Array.isArray(prev.alerts) ? prev.alerts : [];
    const unreadMessages = (board.messages || []).filter(
      (message) => isMessageFor(message, worker) && !message.readBy.includes(worker)
    );
    const activeTasks = (board.tasks || []).filter(
      (task) => task.status === "running" && Array.isArray(task.claims) && task.claims.length > 0
    );
    const nextClaims = {};
    const newClaims = [];
    for (const task of activeTasks) {
      const sig = claimSignature(task);
      nextClaims[task.taskId] = {
        sig,
        worker: task.worker,
        title: task.title,
        claims: task.claims,
      };
      const old = prevClaims[task.taskId];
      if (!old || old.sig !== sig) {
        newClaims.push({
          taskId: task.taskId,
          worker: task.worker,
          title: task.title,
          claims: task.claims,
          handoff: task.handoff || "",
          change: old ? "changed" : "new",
        });
      }
    }
    const releasedClaims = [];
    for (const [taskId, old] of Object.entries(prevClaims)) {
      if (nextClaims[taskId]) continue;
      releasedClaims.push({
        taskId,
        worker: (old && old.worker) || "unknown",
        title: (old && old.title) || "",
        claims: old && Array.isArray(old.claims) ? old.claims : [],
        change: "released",
      });
    }
    const prevAlertSet = new Set(prevAlerts);
    const newAlerts = (board.revertAlerts || []).filter((alert) => !prevAlertSet.has(alert.id));
    const nextAlerts = (board.revertAlerts || []).map((alert) => alert.id);
    if (
      unreadMessages.length === 0 &&
      newClaims.length === 0 &&
      releasedClaims.length === 0 &&
      newAlerts.length === 0
    ) {
      continue;
    }
    const entry = {
      repoRoot: root,
      unreadMessages,
      newClaims,
      releasedClaims,
      newAlerts,
      nextClaims,
      nextAlerts,
    };
    entry.text = renderDeltaBlock(entry);
    entries.push(entry);
    unreadCount += unreadMessages.length;
    newClaimCount += newClaims.length;
    newAlertCount += newAlerts.length;
    releasedCount += releasedClaims.length;
  }
  const result = {
    ok: true,
    worker,
    changed: entries.length > 0,
    text: entries.map((entry) => entry.text).join("\n"),
    unreadCount,
    newClaimCount,
    newAlertCount,
    releasedCount,
    repos: entries.map((entry) => ({
      repoRoot: entry.repoRoot,
      text: entry.text,
      unreadMessages: entry.unreadMessages,
      newClaims: entry.newClaims,
      releasedClaims: entry.releasedClaims,
      newAlerts: entry.newAlerts,
    })),
    pending: {
      committed: false,
      worker,
      statePath,
      entries: entries.map((entry) => ({
        repoRoot: entry.repoRoot,
        messageIds: entry.unreadMessages.map((message) => message.id),
        nextClaims: entry.nextClaims,
        nextAlerts: entry.nextAlerts,
      })),
    },
  };
  if (result.changed && options.commit !== false) {
    result.commit = commitBoardDeltas(result, options);
  }
  return result;
}

/** Commit a collectBoardDeltas(..., {commit:false}) result after delivery. */
export function commitBoardDeltas(result, options = {}) {
  if (!result || result.changed !== true || !result.pending || result.pending.committed) {
    return { ok: true, committed: false, marked: 0, repos: [] };
  }
  const pending = result.pending;
  const worker = pending.worker;
  let marked = 0;
  const markedRepos = [];
  for (const entry of pending.entries || []) {
    if (!entry.messageIds || entry.messageIds.length === 0) continue;
    const board = readBoard(entry.repoRoot, options);
    const ids = new Set(entry.messageIds);
    let changed = false;
    for (const message of board.messages || []) {
      if (!ids.has(message.id)) continue;
      if (message.readBy.includes(worker)) continue;
      message.readBy.push(worker);
      changed = true;
      marked += 1;
    }
    if (changed) {
      writeBoard(entry.repoRoot, board, options);
      markedRepos.push(entry.repoRoot);
    }
  }
  const state = readHookState(pending.statePath);
  for (const entry of pending.entries || []) {
    state.repos[normKey(entry.repoRoot)] = {
      claims: entry.nextClaims || {},
      alerts: entry.nextAlerts || [],
    };
  }
  try {
    fs.mkdirSync(path.dirname(pending.statePath), { recursive: true });
    writeFileAtomic(pending.statePath, `${JSON.stringify(state, null, 2)}\n`);
  } catch {
    // Hook state is best-effort; delivery must never fail because of it.
  }
  pending.committed = true;
  return { ok: true, committed: true, marked, repos: markedRepos };
}

/* -------------------------------------------------------------------------- */
/* Git helpers                                                                */
/* -------------------------------------------------------------------------- */

function runGit(root, args) {
  try {
    return execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    });
  } catch {
    return null;
  }
}

/** Parse `git status --porcelain -z` into repo-relative paths. */
export function parsePorcelainZ(output) {
  const text = typeof output === "string" ? output : Buffer.isBuffer(output) ? output.toString("utf8") : "";
  if (!text) return [];
  const tokens = text.split("\0");
  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    if (token.length < 4) continue;
    const xy = token.slice(0, 2);
    const file = token.slice(3);
    if (xy === "!!") continue;
    if (/[RC]/.test(xy)) {
      // Rename/copy: next NUL token is the original path.
      i += 1;
    }
    const rel = normalizeBoardPath(file);
    if (rel) out.push({ path: rel, xy });
  }
  return out;
}

/** List dirty files (modified/added/deleted/untracked) in a repo. */
export function listDirtyFiles(repoRoot) {
  const root = findRepoRoot(repoRoot) || repoRoot;
  // -uall expands untracked directories into individual files so new files in
  // a brand-new directory are snapshotted/protected too.
  const out = runGit(root, ["status", "--porcelain", "-z", "-uall"]);
  if (out === null) return [];
  return parsePorcelainZ(out).filter((entry) => !entry.path.startsWith(`${BOARD_DIRNAME}/`));
}

function isClaimed(relPath, claims) {
  const rel = normKey(relPath);
  for (const claim of claims || []) {
    const c = normalizeBoardPath(claim);
    if (!c) continue;
    const cc = normKey(c);
    if (rel === cc || rel.startsWith(`${cc}/`)) return true;
  }
  return false;
}

function protectedPathMap(board) {
  const map = new Map();
  for (const pf of board.protectedFiles || []) map.set(normKey(pf.path), pf);
  return map;
}

/* -------------------------------------------------------------------------- */
/* Backup retention                                                           */
/* -------------------------------------------------------------------------- */

function backupDirRefs(board) {
  const refs = new Set();
  for (const pf of board.protectedFiles || []) {
    const parts = posixRel(pf.backupPath).split("/");
    if (parts[0] === BOARD_DIRNAME && parts[1] === BACKUPS_DIRNAME && parts[2]) refs.add(parts[2]);
  }
  for (const alert of board.revertAlerts || []) {
    const parts = posixRel(alert.backupPath || "").split("/");
    if (parts[0] === BOARD_DIRNAME && parts[1] === BACKUPS_DIRNAME && parts[2]) refs.add(parts[2]);
  }
  return refs;
}

/** Remove unreferenced backup directories past retention. Returns removed count. */
export function pruneBackups(repoRoot, board, options = {}) {
  const root = findRepoRoot(repoRoot) || repoRoot;
  const dir = backupsDir(root);
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return 0;
  }
  const maxAgeDays =
    Number.isFinite(Number(options.maxAgeDays)) && Number(options.maxAgeDays) >= 0
      ? Number(options.maxAgeDays)
      : DEFAULT_BACKUP_MAX_AGE_DAYS;
  const maxCount =
    Number.isFinite(Number(options.maxBackups)) && Number(options.maxBackups) >= 0
      ? Math.floor(Number(options.maxBackups))
      : DEFAULT_BACKUP_MAX_COUNT;
  const nowMs = Date.now();
  const refs = backupDirRefs(board);
  const unref = [];
  let removed = 0;
  for (const entry of entries) {
    let stat = null;
    try {
      stat = fs.statSync(path.join(dir, entry.name));
    } catch {}
    const mtime = stat ? stat.mtimeMs : 0;
    if (refs.has(entry.name)) continue;
    if (maxAgeDays === 0 || nowMs - mtime > maxAgeDays * 24 * 60 * 60 * 1000) {
      try {
        fs.rmSync(path.join(dir, entry.name), { recursive: true, force: true });
        removed += 1;
      } catch {}
      continue;
    }
    unref.push({ name: entry.name, mtime });
  }
  unref.sort((a, b) => b.mtime - a.mtime);
  for (const item of unref.slice(Math.max(0, maxCount))) {
    try {
      fs.rmSync(path.join(dir, item.name), { recursive: true, force: true });
      removed += 1;
    } catch {}
  }
  return removed;
}

/* -------------------------------------------------------------------------- */
/* Task lookup                                                                */
/* -------------------------------------------------------------------------- */

function findTask(board, match = {}) {
  const tasks = board.tasks || [];
  if (match.taskId) {
    const byId = tasks.find((t) => t.taskId === match.taskId);
    if (byId) return byId;
  }
  const key = match.key ? String(match.key) : "";
  const ids = [match.jobId, match.adapterJobId]
    .filter((v) => v !== undefined && v !== null && String(v).trim())
    .map((v) => String(v));
  const worker = str(match.worker);
  const sessionId = str(match.sessionId);
  return (
    tasks.find((t) => {
      if (key && t.key === key) return true;
      if (sessionId && t.sessionId && String(t.sessionId) === sessionId) {
        return !worker || t.worker === worker;
      }
      if (ids.length === 0) return false;
      const hit = ids.some((id) => id === t.jobId || id === t.adapterJobId);
      if (!hit) return false;
      if (!worker) return true;
      return t.worker === worker;
    }) || null
  );
}

/* -------------------------------------------------------------------------- */
/* Dispatch snapshot                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Register (or update) a dispatch task and snapshot all dirty files outside its
 * claims into .commander/backups/<backupId>/.
 */
export function registerDispatchTask(options = {}) {
  const input = str(options.cwd) || str(options.repoRoot) || process.cwd();
  const root = options.repoRoot
    ? findRepoRoot(options.repoRoot) || path.resolve(options.repoRoot)
    : findRepoRoot(input);
  if (!root) return { ok: false, reason: "not_git_repo", repoRoot: null };
  const board = readBoard(root, options);
  const worker = str(options.worker) || "unknown";
  const claims = Array.isArray(options.claims)
    ? options.claims.map((c) => normalizeBoardPath(c)).filter(Boolean)
    : [];
  const now = nowIso(options.now);

  let task = findTask(board, {
    taskId: options.taskId,
    worker,
    jobId: options.jobId,
    adapterJobId: options.adapterJobId,
    key: options.key,
  });
  const isNew = !task;
  if (!task) {
    task = normalizeTask({
      taskId:
        str(options.taskId) ||
        `task_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`,
      worker,
      startedAt: now,
      status: "running",
    });
    board.tasks.push(task);
  }
  task.worker = worker;
  if (options.jobId !== undefined && options.jobId !== null) task.jobId = String(options.jobId);
  if (options.adapterJobId !== undefined && options.adapterJobId !== null) {
    task.adapterJobId = String(options.adapterJobId);
  }
  if (options.key !== undefined && options.key !== null) task.key = String(options.key);
  if (options.sessionId !== undefined && options.sessionId !== null) {
    task.sessionId = String(options.sessionId);
  }
  if (options.title !== undefined) task.title = str(options.title).slice(0, MAX_TITLE_CHARS);
  if (options.claims !== undefined) task.claims = claims;
  if (options.handoff !== undefined) {
    task.handoff = String(options.handoff || "").slice(0, MAX_HANDOFF_CHARS);
  }
  task.startedAt = task.startedAt || now;
  task.finishedAt = null;
  task.status = "running";

  const backupId = safeName(options.backupId || task.jobId || task.key || task.taskId);
  task.backupDir = `${BOARD_DIRNAME}/${BACKUPS_DIRNAME}/${backupId}`;

  // Sanitize all claims again before snapshotting.
  const effectiveClaims = task.claims.map((c) => normalizeBoardPath(c)).filter(Boolean);
  task.claims = effectiveClaims;
  const existingProtected = protectedPathMap(board);
  const newProtected = [];
  const rebaselined = [];
  const dirty = listDirtyFiles(root);
  const runningTaskIds = new Set(
    board.tasks.filter((t) => t.status === "running" && t.taskId !== task.taskId).map((t) => t.taskId)
  );

  for (const entry of dirty) {
    const rel = entry.path;
    if (!rel) continue;
    if (rel.startsWith(`${BOARD_DIRNAME}/`)) continue;
    const key = normKey(rel);
    const prev = existingProtected.get(key);
    if (isClaimed(rel, effectiveClaims)) {
      // A claim asserts "I am the owner editing this file now". A baseline
      // inherited from a task that is no longer working on this path (finished
      // task, or any other task/worker name) is therefore re-adopted to the
      // CURRENT bytes: a stale baseline would fire [REVERT_DETECTED] for every
      // legitimate edit made by the new owner. Overlapping claims are different:
      // while another task is still RUNNING on this path its protection stays
      // visible instead of silently dropping a teammate's WIP.
      if (prev && prev.taskId !== task.taskId && !runningTaskIds.has(prev.taskId)) {
        board.revertAlerts = board.revertAlerts.filter((a) => !samePath(a.path, rel));
        const claimAbs = path.resolve(root, rel);
        const claimCheck = path.relative(root, claimAbs);
        let claimBuffer = null;
        if (!claimCheck.startsWith("..") && !path.isAbsolute(claimCheck)) {
          try {
            const stat = fs.statSync(claimAbs);
            if (stat.isFile()) claimBuffer = fs.readFileSync(claimAbs);
          } catch {}
        }
        const adopted = claimBuffer
          ? adoptBaseline(root, prev, claimBuffer, {
              now,
              reason: "claim",
              backupPath: `${BOARD_DIRNAME}/${BACKUPS_DIRNAME}/${backupId}/${rel}`,
              // Park the previous owner's accepted bytes before the slot is overwritten.
              displaceFrom: prev.backupPath,
            })
          : { ok: false, reason: "source_missing" };
        if (adopted.ok) {
          prev.ownerWorker = worker;
          prev.taskId = task.taskId;
          prev.jobId = task.adapterJobId || task.jobId || null;
          const idx = board.protectedFiles.findIndex((p) => samePath(p.path, rel));
          if (idx >= 0) board.protectedFiles[idx] = prev;
          existingProtected.set(key, prev);
          rebaselined.push({
            path: rel,
            sha256: adopted.sha256,
            previousSha256: adopted.previousSha256,
            bytes: adopted.bytes,
          });
        } else {
          // Path vanished/became unreadable: release a baseline that can never
          // be satisfied instead of keeping a permanent phantom protection.
          board.protectedFiles = board.protectedFiles.filter((p) => !samePath(p.path, rel));
          existingProtected.delete(key);
        }
      }
      continue;
    }
    const abs = path.resolve(root, rel);
    const relCheck = path.relative(root, abs);
    if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) continue;
    let buffer;
    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile()) continue;
      buffer = fs.readFileSync(abs);
    } catch {
      continue; // deleted / unreadable: nothing to back up
    }
    const hash = sha256Hex(buffer);
    // An UNCLAIMED already-protected path keeps its baseline: a later dispatch
    // must never adopt tampered/reverted content as the baseline or clear the
    // pending [REVERT_DETECTED] alert. A baseline only moves for an explicit
    // claim by the new owner (see above), for owner progress observed by
    // checkReverts(), or through rebaselineProtectedFile().
    if (prev) continue;

    const backupRel = `${BOARD_DIRNAME}/${BACKUPS_DIRNAME}/${backupId}/${rel}`;
    const backupAbs = path.resolve(root, backupRel);
    try {
      fs.mkdirSync(path.dirname(backupAbs), { recursive: true });
      fs.writeFileSync(backupAbs, buffer);
    } catch {
      continue;
    }
    const pf = normalizeProtected({
      path: rel,
      sha256: hash,
      backupPath: backupRel,
      ownerWorker: worker,
      taskId: task.taskId,
      jobId: task.adapterJobId || task.jobId || null,
      size: buffer.length,
      capturedAt: now,
    });
    const idx = board.protectedFiles.findIndex((p) => samePath(p.path, rel));
    if (idx >= 0) board.protectedFiles[idx] = pf;
    else board.protectedFiles.push(pf);
    existingProtected.set(key, pf);
    newProtected.push(pf);
    // First baseline for this path: clear any stale alert left behind.
    board.revertAlerts = board.revertAlerts.filter((a) => !samePath(a.path, rel));
  }

  const saved = writeBoard(root, board, options);
  try {
    pruneBackups(root, saved, {
      maxAgeDays: options.backupMaxAgeDays ?? options.maxAgeDays,
      maxBackups: options.backupMaxCount ?? options.maxBackups,
    });
  } catch {}
  return {
    ok: true,
    repoRoot: root,
    task: saved.tasks.find((t) => t.taskId === task.taskId) || task,
    board: saved,
    newProtected,
    rebaselined,
    isNew,
  };
}

function moveDirMerge(src, dst) {
  if (!fs.existsSync(src)) return false;
  if (!fs.existsSync(dst)) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    try {
      fs.renameSync(src, dst);
      return true;
    } catch {}
  }
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) moveDirMerge(from, to);
    else if (!fs.existsSync(to)) {
      try {
        fs.copyFileSync(from, to);
      } catch {}
    }
  }
  try {
    fs.rmSync(src, { recursive: true, force: true });
  } catch {}
  return true;
}

/** Update an existing task's identity fields after the worker accepted the job. */
export function finalizeDispatchTask(options = {}) {
  const root = options.repoRoot
    ? findRepoRoot(options.repoRoot) || path.resolve(options.repoRoot)
    : findRepoRoot(str(options.cwd) || process.cwd());
  if (!root) return { ok: false, reason: "not_git_repo", repoRoot: null };
  const board = readBoard(root, options);
  const task = findTask(board, {
    taskId: options.taskId,
    worker: options.worker,
    jobId: options.jobId,
    adapterJobId: options.adapterJobId,
    key: options.key,
  });
  if (!task) return { ok: false, reason: "task_not_found", repoRoot: root };
  if (options.jobId !== undefined && options.jobId !== null) task.jobId = String(options.jobId);
  if (options.adapterJobId !== undefined && options.adapterJobId !== null) {
    task.adapterJobId = String(options.adapterJobId);
  }
  if (options.key !== undefined && options.key !== null) task.key = String(options.key);
  if (options.sessionId !== undefined && options.sessionId !== null) {
    task.sessionId = String(options.sessionId);
  }
  if (options.claims !== undefined) {
    task.claims = (Array.isArray(options.claims) ? options.claims : [])
      .map((c) => normalizeBoardPath(c))
      .filter(Boolean);
  }
  if (options.handoff !== undefined) {
    task.handoff = String(options.handoff || "").slice(0, MAX_HANDOFF_CHARS);
  }
  // The provisional backup dir is keyed by taskId (jobId is unknown before
  // spawn). Once the worker accepted the job, migrate it to <jobId> so the
  // documented `.commander/backups/<jobId>/` layout holds.
  const newBackupId = safeName(options.backupId || task.jobId || task.adapterJobId || task.key || task.taskId);
  const oldBackupId = (task.backupDir || "").split("/").pop();
  if (oldBackupId && newBackupId && oldBackupId !== newBackupId) {
    const src = path.join(backupsDir(root), oldBackupId);
    const dst = path.join(backupsDir(root), newBackupId);
    const moved = moveDirMerge(src, dst);
    if (moved) {
      const oldPrefix = `${BOARD_DIRNAME}/${BACKUPS_DIRNAME}/${oldBackupId}/`;
      const newPrefix = `${BOARD_DIRNAME}/${BACKUPS_DIRNAME}/${newBackupId}/`;
      for (const pf of board.protectedFiles || []) {
        if (pf.taskId === task.taskId && pf.backupPath.startsWith(oldPrefix)) {
          pf.backupPath = newPrefix + pf.backupPath.slice(oldPrefix.length);
        }
        // The whole dir moved, so parked slots move with it: remap their paths
        // instead of leaving entries that normalize would drop as missing.
        for (const d of pf.displaced || []) {
          if (d.backupPath.startsWith(oldPrefix)) {
            d.backupPath = newPrefix + d.backupPath.slice(oldPrefix.length);
          }
        }
      }
      for (const alert of board.revertAlerts || []) {
        if (alert.taskId === task.taskId && alert.backupPath.startsWith(oldPrefix)) {
          alert.backupPath = newPrefix + alert.backupPath.slice(oldPrefix.length);
        }
      }
      task.backupDir = `${BOARD_DIRNAME}/${BACKUPS_DIRNAME}/${newBackupId}`;
    }
  }
  const saved = writeBoard(root, board, options);
  return { ok: true, repoRoot: root, task: saved.tasks.find((t) => t.taskId === task.taskId), board: saved };
}

/** Drop a provisional task (dispatch failed before any worker started). */
export function removeTask(options = {}) {
  const root = options.repoRoot
    ? findRepoRoot(options.repoRoot) || path.resolve(options.repoRoot)
    : findRepoRoot(str(options.cwd) || process.cwd());
  if (!root) return { ok: false, reason: "not_git_repo" };
  const board = readBoard(root, options);
  const task = findTask(board, options);
  if (!task) return { ok: false, reason: "task_not_found", repoRoot: root };
  board.tasks = board.tasks.filter((t) => t.taskId !== task.taskId);
  const saved = writeBoard(root, board, options);
  return { ok: true, repoRoot: root, removedTaskId: task.taskId, board: saved };
}

/* -------------------------------------------------------------------------- */
/* Revert detection                                                           */
/* -------------------------------------------------------------------------- */

function headBlobHash(root, rel) {
  try {
    const buf = execFileSync("git", ["show", `HEAD:${rel}`], {
      cwd: root,
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    });
    // Normalize CRLF so a checkout that only re-applied EOL conversion still
    // counts as "reverted to HEAD" on Windows (core.autocrlf).
    const normalized = Buffer.from(buf.toString("latin1").replace(/\r\n/g, "\n"), "latin1");
    return sha256Hex(normalized);
  } catch {
    return null;
  }
}

export function buildRevertBanner(alerts, repoRoot) {
  if (!Array.isArray(alerts) || alerts.length === 0) return "";
  const parts = alerts.slice(0, 6).map((a) => `${a.path}(${a.kind})`);
  const more = alerts.length > 6 ? ` 等共 ${alerts.length} 个文件` : "";
  return `${REVERT_BANNER_PREFIX} 检测到受保护脏文件被误还原/篡改: ${parts.join(", ")}${more}。请立即用 commander_board(action="restore", cwd="${repoRoot}", all=true) 或 POST /api/board/restore 从 ${BOARD_DIRNAME}/backups/ 无损恢复，严禁继续 git checkout/restore/reset/clean。`;
}

/**
 * Scan every protected file's current sha256 against the recorded baseline.
 * Mismatches become (deduped) revertAlerts and persist to the board, EXCEPT a
 * plain `modified` divergence that is not a restore-to-HEAD: that one is
 * ambiguous (the owner simply kept working) and self-heals — the current bytes
 * become the new baseline and no alert is minted. `missing` and
 * `reverted_to_head` are unambiguous destruction and always alert.
 */
export function checkReverts(repoRootInput, options = {}) {
  const root = options.repoRoot
    ? findRepoRoot(options.repoRoot) || path.resolve(options.repoRoot)
    : findRepoRoot(str(repoRootInput) || str(options.cwd) || process.cwd());
  if (!root) return { ok: false, reason: "not_git_repo", repoRoot: null, alerts: [], newAlerts: [], banner: "" };
  const board = readBoard(root, options);
  const previous = new Map((board.revertAlerts || []).map((a) => [normKey(a.path), a]));
  const nextAlerts = [];
  const newAlerts = [];
  const rebaselined = [];
  const now = nowIso(options.now);
  const protectedKeys = new Set();
  const selfHeal = options.selfHeal !== false && options.noRebaseline !== true;

  for (const pf of board.protectedFiles || []) {
    const key = normKey(pf.path);
    protectedKeys.add(key);
    const abs = path.resolve(root, pf.path);
    const relCheck = path.relative(root, abs);
    if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) continue;
    let currentHash = null;
    let currentNormHash = null;
    let currentBuffer = null;
    let exists = false;
    try {
      const stat = fs.statSync(abs);
      if (stat.isFile()) {
        exists = true;
        currentBuffer = fs.readFileSync(abs);
        currentHash = sha256Hex(currentBuffer);
        currentNormHash = sha256Hex(
          Buffer.from(currentBuffer.toString("latin1").replace(/\r\n/g, "\n"), "latin1")
        );
      }
    } catch {}
    if (exists && currentHash === pf.sha256) {
      // Healthy again (restored or still intact): any alert is resolved.
      continue;
    }
    let kind = "modified";
    if (!exists) kind = "missing";
    else {
      const headHash = headBlobHash(root, pf.path);
      if (headHash && headHash === currentNormHash) kind = "reverted_to_head";
    }
    // Progress vs. revert: a plain `modified` divergence is not provably an
    // external rollback, so treat it as owner progress — re-baseline to the
    // current content (fresh backup, so `restore` still works) and drop the
    // alert for this path instead of minting a fresh one per legitimate edit.
    if (selfHeal && kind === "modified" && currentBuffer) {
      const healed = adoptBaseline(root, pf, currentBuffer, { now, reason: "progress" });
      if (healed.ok) {
        rebaselined.push({
          path: pf.path,
          sha256: healed.sha256,
          previousSha256: healed.previousSha256,
          bytes: healed.bytes,
        });
        board.revertAlerts = (board.revertAlerts || []).filter((a) => !samePath(a.path, pf.path));
        continue;
      }
      // Could not refresh the baseline (backup write failed): alert as before.
    }
    const id = shortHash(`${pf.path}:${pf.sha256}:${currentHash || "missing"}`, 16);
    const prev = previous.get(key);
    if (prev && prev.actualSha256 === (currentHash || null) && prev.expectedSha256 === pf.sha256) {
      nextAlerts.push({ ...prev, kind });
      continue;
    }
    const alert = normalizeAlert({
      id,
      path: pf.path,
      expectedSha256: pf.sha256,
      actualSha256: currentHash || null,
      kind,
      detectedAt: now,
      taskId: pf.taskId || null,
      worker: pf.ownerWorker,
      jobId: pf.jobId || null,
      backupPath: pf.backupPath,
      restored: false,
    });
    nextAlerts.push(alert);
    newAlerts.push(alert);
  }
  // Alerts for files that are no longer protected are dropped.
  const filtered = nextAlerts.filter((a) => protectedKeys.has(normKey(a.path)));
  const changed =
    rebaselined.length > 0 ||
    filtered.length !== board.revertAlerts.length ||
    filtered.some((a, i) => board.revertAlerts[i]?.id !== a.id || board.revertAlerts[i]?.kind !== a.kind);
  let saved = board;
  if (changed) {
    board.revertAlerts = filtered;
    saved = writeBoard(root, board, options);
  }
  return {
    ok: true,
    repoRoot: root,
    alerts: saved.revertAlerts || [],
    newAlerts,
    rebaselined,
    rebaselinedCount: rebaselined.length,
    reverted: (saved.revertAlerts || []).length > 0,
    banner: buildRevertBanner(saved.revertAlerts || [], root),
  };
}

function taskStatusFromSnapshot(snapshot) {
  if (!snapshot) return null;
  const state = String(snapshot.state || "").trim().toLowerCase();
  if (["error", "failed", "timeout", "aborted", "cancelled", "canceled"].includes(state)) return "failed";
  if (state === "running") return null;
  if (typeof snapshot.exitCode === "number" && snapshot.exitCode !== 0) return "failed";
  if (["idle", "done", "complete", "completed", "ok", "success"].includes(state)) return "done";
  if (snapshot.done === true && typeof snapshot.exitCode !== "number") return "done";
  return null;
}

/**
 * Mark matching running task(s) finished, then check all protected files.
 * Called from worker_status / worker_wait / wake completion.
 */
export function completeWorkerTask(options = {}) {
  const ids = [options.jobId, options.adapterJobId]
    .filter((v) => v !== undefined && v !== null && String(v).trim())
    .map(String);
  const worker = str(options.worker);
  const key = str(options.key);
  // Explicit completion calls without a snapshot default to "done"; when a
  // snapshot is supplied, only a terminal state may complete the task.
  const statusFromSnapshot =
    options.status || taskStatusFromSnapshot(options.snapshot) || (options.snapshot ? null : "done");
  const canComplete = statusFromSnapshot === "done" || statusFromSnapshot === "failed";
  const roots = [];
  const pushRoot = (value) => {
    const input = str(value);
    if (!input) return;
    const root = findRepoRoot(input);
    if (root && !roots.some((r) => samePath(r, root))) roots.push(root);
  };
  if (options.repoRoot) pushRoot(options.repoRoot);
  if (options.cwd) pushRoot(options.cwd);
  if (roots.length === 0) {
    const need = ids.length > 0 || key || options.sessionId;
    if (need) {
      for (const root of listTrackedRepos({ ...options, requireBoard: true })) roots.push(root);
    }
  }
  let matched = 0;
  const allAlerts = [];
  const bannerParts = [];
  for (const root of roots) {
    const board = readBoard(root, options);
    let changed = false;
    let rootMatched = 0;
    for (const task of canComplete ? board.tasks || [] : []) {
      if (task.status !== "running") continue;
      const hitIds = ids.some((id) => id === task.jobId || id === task.adapterJobId);
      // sessionId is only a fallback when this call carries no specific job
      // identity; otherwise concurrent tasks sharing one session would all be
      // marked done by the first completion.
      const hasSpecific = ids.length > 0 || Boolean(key) || Boolean(options.taskId);
      const hitSession =
        !hasSpecific &&
        options.sessionId &&
        task.sessionId &&
        String(options.sessionId) === String(task.sessionId);
      const hitKey = !hitIds && !hitSession && key && task.key === key;
      const hitTaskId = options.taskId && task.taskId === options.taskId;
      if (!(hitIds || hitSession || hitKey || hitTaskId)) continue;
      if (worker && hitIds && task.worker !== worker) continue;
      task.status = statusFromSnapshot === "failed" ? "failed" : "done";
      task.finishedAt = nowIso(options.now);
      matched += 1;
      rootMatched += 1;
      changed = true;
    }
    if (changed) writeBoard(root, board, options);
    let result = { ok: true, repoRoot: root, alerts: [], banner: "" };
    if (changed || board.protectedFiles.length > 0) {
      result = checkReverts(root, options);
    }
    for (const alert of result.alerts || []) allAlerts.push({ ...alert, repoRoot: root });
    if (result.banner) bannerParts.push(result.banner);
    void rootMatched;
  }
  const dedup = [];
  const seen = new Set();
  for (const alert of allAlerts) {
    const k = `${alert.repoRoot}|${alert.path}|${alert.actualSha256}`;
    if (seen.has(k)) continue;
    seen.add(k);
    dedup.push(alert);
  }
  return {
    ok: roots.length > 0,
    matched,
    repoRoots: roots,
    alerts: dedup,
    reverted: dedup.length > 0,
    banner: dedup.length > 0 ? bannerParts.join("\n") || buildRevertBanner(dedup, roots[0]) : "",
  };
}

/* -------------------------------------------------------------------------- */
/* Restore                                                                    */
/* -------------------------------------------------------------------------- */

function restoreOne(root, board, pf, options = {}) {
  const fromDisplaced = str(options.from) === "displaced";
  let sourceRel = pf.backupPath;
  let expectedSha = pf.sha256;
  let slotIndex = null;
  if (fromDisplaced) {
    const list = Array.isArray(pf.displaced) ? pf.displaced : [];
    if (list.length === 0) return { ok: false, path: pf.path, reason: "no_displaced_backup" };
    let index = Number.isInteger(Number(options.displacedIndex))
      ? Math.trunc(Number(options.displacedIndex))
      : -1;
    if (index < 0) index += list.length;
    const entry = list[index];
    if (!entry) return { ok: false, path: pf.path, reason: "displaced_index_out_of_range" };
    sourceRel = entry.backupPath;
    expectedSha = entry.sha256;
    slotIndex = index;
  }
  const backupAbs = backupAbsFor(root, sourceRel);
  if (!backupAbs) return { ok: false, path: pf.path, reason: "backup_outside_repo" };
  let buffer;
  try {
    buffer = fs.readFileSync(backupAbs);
  } catch {
    return { ok: false, path: pf.path, reason: fromDisplaced ? "displaced_missing" : "backup_missing" };
  }
  if (sha256Hex(buffer) !== expectedSha) {
    return { ok: false, path: pf.path, reason: "backup_integrity_failed" };
  }
  const target = path.resolve(root, pf.path);
  try {
    writeFileAtomic(target, buffer);
  } catch (err) {
    return { ok: false, path: pf.path, reason: err?.message || "restore_write_failed" };
  }
  board.revertAlerts = (board.revertAlerts || []).filter((a) => !samePath(a.path, pf.path));
  return {
    ok: true,
    path: pf.path,
    restored: true,
    sha256: expectedSha,
    bytes: buffer.length,
    from: fromDisplaced ? "displaced" : "current",
    ...(fromDisplaced ? { displacedIndex: slotIndex, backupPath: sourceRel } : {}),
  };
}

/**
 * Restore one protected file from its backup (verifies backup sha256 first).
 * `options.from: "displaced"` writes back a parked superseded baseline instead
 * of the current one; `options.displacedIndex` selects the slot (default -1).
 */
export function restoreProtectedFile(options = {}) {
  const input = options.repoRoot
    ? findRepoRoot(options.repoRoot) || path.resolve(options.repoRoot)
    : findRepoRoot(str(options.cwd) || process.cwd());
  const relPath = normalizeBoardPath(options.path);
  if (!input) return { ok: false, restored: false, reason: "not_git_repo" };
  if (!relPath) return { ok: false, restored: false, reason: "path_required" };
  const board = readBoard(input, options);
  const pf = (board.protectedFiles || []).find((p) => samePath(p.path, relPath));
  if (!pf) return { ok: false, restored: false, reason: "not_protected", path: relPath };
  const res = restoreOne(input, board, pf, options);
  if (!res.ok) return { ...res, restored: false };
  writeBoard(input, board, options);
  return { ...res, repoRoot: input };
}

/**
 * Explicit escape hatch: accept the CURRENT content of a protected path as the
 * new baseline on purpose (human/commander decision). Re-snapshots the bytes,
 * refreshes sha256/size/capturedAt, appends a bounded history entry and clears
 * the pending [REVERT_DETECTED] alert for that path. The previously accepted
 * bytes are parked in a displaced slot unless `{ displaced: false }`. Touches
 * nothing else.
 */
export function rebaselineProtectedFile(repoRootInput, relPath, options = {}) {
  const input = str(repoRootInput) || str(options.repoRoot) || str(options.cwd);
  if (!input) return { ok: false, reason: "not_git_repo" };
  const root = findRepoRoot(input) || (fs.existsSync(path.resolve(input)) ? path.resolve(input) : null);
  if (!root) return { ok: false, reason: "not_git_repo" };
  const rawPath = str(relPath);
  const rel = normalizeBoardPath(rawPath);
  if (!rel) return { ok: false, reason: rawPath ? "path_outside_repo" : "path_required", repoRoot: root };
  const abs = path.resolve(root, rel);
  const relCheck = path.relative(root, abs);
  if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
    return { ok: false, reason: "path_outside_repo", path: rel, repoRoot: root };
  }
  const board = readBoard(root, options);
  const pf = (board.protectedFiles || []).find((p) => samePath(p.path, rel));
  if (!pf) return { ok: false, reason: "not_protected", path: rel, repoRoot: root };
  let buffer;
  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile()) return { ok: false, reason: "not_a_file", path: rel, repoRoot: root };
    buffer = fs.readFileSync(abs);
  } catch {
    return { ok: false, reason: "file_missing", path: rel, repoRoot: root };
  }
  const adopted = adoptBaseline(root, pf, buffer, {
    now: options.now,
    reason: str(options.reason) || "manual",
    backupId: str(options.backupId) || null,
    displaced: options.displaced !== false,
  });
  if (!adopted.ok) {
    return { ok: false, reason: adopted.reason || "backup_write_failed", path: rel, repoRoot: root };
  }
  board.revertAlerts = (board.revertAlerts || []).filter((a) => !samePath(a.path, rel));
  writeBoard(root, board, options);
  return {
    ok: true,
    repoRoot: root,
    path: rel,
    sha256: adopted.sha256,
    previousSha256: adopted.previousSha256,
    bytes: adopted.bytes,
    backupPath: adopted.backupPath,
  };
}

/** Restore every currently reverted/tampered protected file. */
export function restoreAllReverted(options = {}) {
  const input = options.repoRoot
    ? findRepoRoot(options.repoRoot) || path.resolve(options.repoRoot)
    : findRepoRoot(str(options.cwd) || process.cwd());
  if (!input) return { ok: false, repoRoot: null, restored: [], failed: [], reason: "not_git_repo" };
  const check = checkReverts(input, options);
  const board = readBoard(input, options);
  const targets = new Set((check.alerts || []).map((a) => normKey(a.path)));
  // `all` restores every file that currently mismatches its baseline. Intact
  // protected files are never rewritten (a teammate may have continued
  // legitimate edits after the backup was taken).
  const restored = [];
  const failed = [];
  for (const pf of board.protectedFiles) {
    if (!targets.has(normKey(pf.path))) continue;
    const res = restoreOne(input, board, pf);
    if (res.ok) restored.push(pf.path);
    else failed.push({ path: pf.path, reason: res.reason || "restore_failed" });
  }
  writeBoard(input, board, options);
  const after = checkReverts(input, options);
  return {
    ok: failed.length === 0,
    repoRoot: input,
    restored,
    failed,
    remainingAlerts: after.alerts || [],
  };
}

/* -------------------------------------------------------------------------- */
/* Prune                                                                      */
/* -------------------------------------------------------------------------- */

function parseTime(value) {
  const t = Date.parse(String(value || ""));
  return Number.isFinite(t) ? t : 0;
}

/** Drop old finished tasks, stale alerts and unreferenced backups. */
export function pruneBoard(repoRootInput, options = {}) {
  const root = options.repoRoot
    ? findRepoRoot(options.repoRoot) || path.resolve(options.repoRoot)
    : findRepoRoot(str(repoRootInput) || str(options.cwd) || process.cwd());
  if (!root) {
    return {
      ok: false,
      reason: "not_git_repo",
      prunedTasks: 0,
      prunedAlerts: 0,
      removedBackups: 0,
      removedDisplaced: 0,
    };
  }
  const board = readBoard(root, options);
  const keepDone =
    Number.isFinite(Number(options.keepDone)) && Number(options.keepDone) >= 0
      ? Math.floor(Number(options.keepDone))
      : DEFAULT_KEEP_DONE;
  const maxAgeDays =
    Number.isFinite(Number(options.maxAgeDays)) && Number(options.maxAgeDays) >= 0
      ? Number(options.maxAgeDays)
      : DEFAULT_BACKUP_MAX_AGE_DAYS;
  const staleRunningDays =
    Number.isFinite(Number(options.staleRunningDays)) && Number(options.staleRunningDays) >= 0
      ? Number(options.staleRunningDays)
      : 7;
  const nowMs = Date.now();
  let staleMarked = 0;
  if (staleRunningDays > 0) {
    const staleMs = staleRunningDays * 24 * 60 * 60 * 1000;
    for (const task of board.tasks || []) {
      if (task.status !== "running") continue;
      if (nowMs - parseTime(task.startedAt) > staleMs) {
        task.status = "failed";
        task.finishedAt = nowIso(options.now);
        staleMarked += 1;
      }
    }
  }
  const running = [];
  const finished = [];
  for (const task of board.tasks || []) {
    if (task.status === "running") running.push(task);
    else finished.push(task);
  }
  finished.sort((a, b) => parseTime(b.finishedAt || b.startedAt) - parseTime(a.finishedAt || a.startedAt));
  const keptFinished = [];
  let prunedTasks = 0;
  finished.forEach((task, index) => {
    const ageMs = nowMs - parseTime(task.finishedAt || task.startedAt);
    const tooOld = maxAgeDays > 0 && ageMs > maxAgeDays * 24 * 60 * 60 * 1000;
    const tooMany = index >= keepDone;
    if (tooOld || tooMany) prunedTasks += 1;
    else keptFinished.push(task);
  });
  board.tasks = [...running, ...keptFinished];
  const keptTaskIds = new Set(board.tasks.map((t) => t.taskId));
  const alertPaths = new Set((board.revertAlerts || []).map((a) => normKey(a.path)));
  const protectedBefore = board.protectedFiles.length;
  const protectedBeforeList = board.protectedFiles.slice();
  board.protectedFiles = board.protectedFiles.filter(
    (pf) => keptTaskIds.has(pf.taskId) || alertPaths.has(normKey(pf.path))
  );
  // Displaced slots of dropped protections have no owner left: remove their bytes
  // instead of leaking them into an unreferenced backup dir.
  const keptProtectedPaths = new Set(board.protectedFiles.map((pf) => normKey(pf.path)));
  const orphanDisplaced = [];
  for (const pf of protectedBeforeList) {
    if (keptProtectedPaths.has(normKey(pf.path))) continue;
    for (const d of pf.displaced || []) orphanDisplaced.push(d.backupPath);
  }
  const removedDisplaced = removeBackupFiles(root, orphanDisplaced);
  const stillProtected = new Set(board.protectedFiles.map((pf) => normKey(pf.path)));
  const alertsBefore = board.revertAlerts.length;
  board.revertAlerts = board.revertAlerts.filter((a) => stillProtected.has(normKey(a.path)));
  const removedBackups = pruneBackups(root, board, { maxAgeDays, maxBackups: options.maxBackups });
  const saved = writeBoard(root, board, options);
  return {
    ok: true,
    repoRoot: root,
    staleMarked,
    prunedTasks,
    prunedProtected: protectedBefore - saved.protectedFiles.length,
    prunedAlerts: alertsBefore - saved.revertAlerts.length,
    removedBackups,
    removedDisplaced,
    board: saved,
  };
}

/* -------------------------------------------------------------------------- */
/* Task claims / handoff updates                                              */
/* -------------------------------------------------------------------------- */

/** Update claims and/or handoff for a task in one repo. */
export function updateTask(options = {}) {
  const input = str(options.repoRoot) || str(options.cwd) || "";
  const root = findRepoRoot(input || process.cwd());
  if (!root) return { ok: false, reason: "not_git_repo", repoRoot: null };
  const board = readBoard(root, options);
  const task = findTask(board, {
    taskId: options.taskId,
    worker: options.worker,
    jobId: options.jobId,
    adapterJobId: options.adapterJobId,
    key: options.key,
    sessionId: options.sessionId,
  });
  if (!task) return { ok: false, reason: "task_not_found", repoRoot: root };
  if (options.claims !== undefined) {
    task.claims = (Array.isArray(options.claims) ? options.claims : [])
      .map((c) => normalizeBoardPath(c))
      .filter(Boolean)
      .filter((c, i, arr) => arr.indexOf(c) === i);
  }
  if (options.handoff !== undefined) {
    task.handoff = String(options.handoff || "").slice(0, MAX_HANDOFF_CHARS);
  }
  const saved = writeBoard(root, board, options);
  return { ok: true, repoRoot: root, task: saved.tasks.find((t) => t.taskId === task.taskId), board: saved };
}

/** Create a running task when commander_board(claim/handoff) is used standalone. */
export function upsertTask(options = {}) {
  const root = findRepoRoot(str(options.repoRoot) || str(options.cwd) || process.cwd());
  if (!root) return { ok: false, reason: "not_git_repo", repoRoot: null };
  const board = readBoard(root, options);
  const worker = str(options.worker) || "commander";
  let task = findTask(board, {
    taskId: options.taskId,
    worker,
    jobId: options.jobId,
    adapterJobId: options.adapterJobId,
    key: options.key,
    sessionId: options.sessionId,
  });
  if (!task) {
    task = normalizeTask({
      taskId: str(options.taskId) || `task_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`,
      worker,
      jobId: options.jobId || null,
      adapterJobId: options.adapterJobId || null,
      sessionId: options.sessionId || null,
      key: options.key || null,
      title: str(options.title) || "",
      status: "running",
      startedAt: nowIso(options.now),
    });
    board.tasks.push(task);
  }
  if (options.claims !== undefined) {
    task.claims = (Array.isArray(options.claims) ? options.claims : [])
      .map((c) => normalizeBoardPath(c))
      .filter((c, i, arr) => c && arr.indexOf(c) === i);
  }
  if (options.handoff !== undefined) {
    task.handoff = String(options.handoff || "").slice(0, MAX_HANDOFF_CHARS);
  }
  if (options.title !== undefined && str(options.title)) {
    task.title = str(options.title).slice(0, MAX_TITLE_CHARS);
  }
  const saved = writeBoard(root, board, options);
  return { ok: true, repoRoot: root, task: saved.tasks.find((t) => t.taskId === task.taskId), board: saved };
}

/* -------------------------------------------------------------------------- */
/* Blackboard prompt section                                                  */
/* -------------------------------------------------------------------------- */

function oneLine(text, max = 120) {
  return String(text || "").replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * Build the compact [Commander Blackboard] prompt section.
 * Returns "" when there is nothing to share (no teammates, no recent done,
 * no protected files) so single-agent dispatches stay untouched.
 */
export function buildBlackboardSection(options = {}) {
  const root = options.repoRoot
    ? findRepoRoot(options.repoRoot) || path.resolve(options.repoRoot)
    : findRepoRoot(str(options.cwd) || process.cwd());
  if (!root) return "";
  const board = readBoard(root, options);
  const selfTaskId = str(options.selfTaskId);
  const others = (board.tasks || []).filter((t) => t.taskId !== selfTaskId);
  const running = others.filter((t) => t.status === "running").slice(0, 4);
  const nowMs = Date.now();
  const recentDone = others
    .filter(
      (t) =>
        t.status !== "running" &&
        (!t.finishedAt || nowMs - parseTime(t.finishedAt) < 2 * 60 * 60 * 1000)
    )
    .sort((a, b) => parseTime(b.finishedAt) - parseTime(a.finishedAt))
    .slice(0, 2);
  const protectedFiles = (board.protectedFiles || []).slice(0, 10);
  const selfTask = (board.tasks || []).find((t) => t.taskId === selfTaskId);
  const singleLine = options.singleLine === true;
  const worker = str(options.worker);
  const unreadMessages =
    worker && options.includeMessages !== false
      ? (board.messages || []).filter((m) => isMessageFor(m, worker) && !m.readBy.includes(worker))
      : [];
  const hasSubstance =
    running.length > 0 || recentDone.length > 0 || protectedFiles.length > 0 || unreadMessages.length > 0;
  // A solo dispatch with a clean repo adds nothing: keep its prompt verbatim.
  // The self task only enriches an already-shared section with "本任务认领".
  if (!hasSubstance) return "";

  const lines = [];
  lines.push(
    "[Commander Blackboard] 仓库共享作战板: .commander/board.md（开子代理前请先读取该文件，或把它与本节规则原样传给子代理）。"
  );
  for (const task of running) {
    const claims = task.claims && task.claims.length ? task.claims.join(", ") : "(未声明)";
    const handoff = task.handoff ? `；交接: ${oneLine(task.handoff, 100)}` : "";
    lines.push(
      `队友进行中: ${task.worker} [${oneLine(task.title, 40) || task.jobId || task.taskId}] claims=[${claims}]${handoff}`
    );
  }
  for (const task of recentDone) {
    const claims = task.claims && task.claims.length ? task.claims.join(", ") : "(未声明)";
    lines.push(
      `队友刚完工(${task.status}): ${task.worker} claims=[${claims}]${
        task.handoff ? `；交接: ${oneLine(task.handoff, 100)}` : ""
      }`
    );
  }
  if (unreadMessages.length > 0) {
    const shown = unreadMessages.slice(-5);
    lines.push(
      `未读队友留言(${unreadMessages.length}): ${shown
        .map((m) => `[${m.kind}] ${m.from}→${m.to}: ${oneLine(m.text, 90)}`)
        .join(" | ")}${unreadMessages.length > shown.length ? ` 等共 ${unreadMessages.length} 条` : ""}`
    );
  }
  if (protectedFiles.length > 0) {
    lines.push(
      `受保护脏文件（队友的未提交改动，git status 看到它们变脏属正常现象，严禁执行 git checkout -- / git restore / git reset --hard / git clean）: ${protectedFiles
        .map((p) => p.path)
        .join(", ")}${
        board.protectedFiles.length > protectedFiles.length
          ? ` 等共 ${board.protectedFiles.length} 个`
          : ""
      }`
    );
  } else {
    lines.push(
      "受保护脏文件: 暂无；仍严禁回滚任何非本任务 claims 内的脏文件（git checkout -- / git restore / git reset --hard / git clean）。"
    );
  }
  if (selfTask && selfTask.claims && selfTask.claims.length) {
    lines.push(`本任务认领: ${selfTask.claims.join(", ")}；只改认领范围内路径，其余脏文件一律视为队友 WIP。`);
  }
  if (board.revertAlerts.length > 0) {
    lines.push(
      `已有回滚告警(${board.revertAlerts.length}): ${board.revertAlerts
        .slice(0, 4)
        .map((a) => a.path)
        .join(", ")}；请勿重复回滚，恢复用 commander_board(action="restore", all=true) 或 POST /api/board/restore。`
    );
  }
  lines.push(
    '共享规则: 只改自己 claims 内路径，严禁回滚他人脏文件（git checkout -- / git restore / git reset --hard / git clean）；受保护文件被误回滚时用 commander_board(action="restore", all=true) 或 POST /api/board/restore 从 .commander/backups/ 无损恢复。'
  );
  const rulesLine = lines.pop();
  const capped = [...lines.slice(0, 7), rulesLine];
  return singleLine ? capped.join("；").replace(/\s*\n\s*/g, " ") : capped.join("\n");
}

/** Append the blackboard section to a prompt (single-line style for gemini-web). */
export function appendBlackboardToPrompt(prompt, section, options = {}) {
  const base = typeof prompt === "string" ? prompt : "";
  const text = typeof section === "string" ? section.trim() : "";
  if (!text) return base;
  if (options.singleLine === true || options.worker === "gemini-web") {
    return `${base}${base ? " ; " : ""}${text.replace(/\s*\n\s*/g, "；")}`;
  }
  return `${base}${base ? "\n\n" : ""}${text}`;
}

/* -------------------------------------------------------------------------- */
/* Aggregated views (MCP read + settings API)                                 */
/* -------------------------------------------------------------------------- */

export function boardView(repoRootInput, options = {}) {
  const root = findRepoRoot(str(repoRootInput) || str(options.cwd) || process.cwd());
  if (!root) {
    return {
      ok: false,
      reason: "not_git_repo",
      repoRoot: null,
      tasks: [],
      protectedFiles: [],
      revertAlerts: [],
      messages: [],
      markdown: "",
    };
  }
  const board = readBoard(root, options);
  let markdown = "";
  if (options.includeMarkdown !== false) {
    try {
      markdown = fs.readFileSync(boardMdPath(root), "utf8");
    } catch {
      markdown = renderBoardMarkdown(board);
    }
  }
  return {
    ok: true,
    repoRoot: root,
    boardPath: boardJsonPath(root),
    markdownPath: boardMdPath(root),
    updatedAt: board.updatedAt,
    tasks: board.tasks,
    protectedFiles: board.protectedFiles,
    revertAlerts: board.revertAlerts,
    messages: board.messages,
    ...(options.includeMarkdown !== false ? { markdown } : {}),
  };
}

/**
 * Aggregate every tracked repo's board for the settings API.
 * Never throws; returns empty arrays when nothing is tracked.
 */
export function aggregateBoards(options = {}) {
  const boards = [];
  const allTasks = [];
  const allClaims = [];
  const allHandoff = [];
  const allProtected = [];
  const allAlerts = [];
  const allMessages = [];
  const repos = listTrackedRepos({ ...options, requireBoard: true });
  for (const root of repos) {
    let board;
    try {
      board = readBoard(root, options);
    } catch {
      continue;
    }
    const tasks = board.tasks.map((t) => ({
      ...t,
      repoRoot: root,
      claims: t.claims || [],
      handoff: t.handoff || "",
    }));
    const protectedFiles = (board.protectedFiles || []).map((p) => ({ ...p, repoRoot: root }));
    const revertAlerts = (board.revertAlerts || []).map((a) => ({ ...a, repoRoot: root }));
    const messages = (board.messages || []).map((m) => ({ ...m, repoRoot: root }));
    const claims = tasks
      .filter((t) => t.claims.length > 0)
      .map((t) => ({
        repoRoot: root,
        taskId: t.taskId,
        worker: t.worker,
        jobId: t.jobId,
        title: t.title,
        status: t.status,
        paths: t.claims,
      }));
    const handoff = tasks
      .filter((t) => t.handoff)
      .map((t) => ({
        repoRoot: root,
        taskId: t.taskId,
        worker: t.worker,
        jobId: t.jobId,
        title: t.title,
        status: t.status,
        note: t.handoff,
        updatedAt: t.finishedAt || t.startedAt,
      }));
    let markdown = "";
    if (options.includeMarkdown === true) {
      try {
        markdown = fs.readFileSync(boardMdPath(root), "utf8");
      } catch {}
    }
    boards.push({
      repoRoot: root,
      boardPath: boardJsonPath(root),
      markdownPath: boardMdPath(root),
      updatedAt: board.updatedAt,
      tasks,
      claims,
      handoff,
      protectedFiles,
      revertAlerts,
      messages,
      counts: {
        running: tasks.filter((t) => t.status === "running").length,
        done: tasks.filter((t) => t.status === "done").length,
        failed: tasks.filter((t) => t.status === "failed").length,
        protected: protectedFiles.length,
        alerts: revertAlerts.length,
        messages: messages.length,
      },
      ...(options.includeMarkdown === true ? { markdown } : {}),
    });
    allTasks.push(...tasks);
    allClaims.push(...claims);
    allHandoff.push(...handoff);
    allProtected.push(...protectedFiles);
    allAlerts.push(...revertAlerts);
    allMessages.push(...messages);
  }
  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    boards,
    tasks: allTasks,
    claims: allClaims,
    handoff: allHandoff,
    protectedFiles: allProtected,
    revertAlerts: allAlerts,
    messages: allMessages,
    counts: {
      repos: boards.length,
      running: allTasks.filter((t) => t.status === "running").length,
      done: allTasks.filter((t) => t.status === "done").length,
      failed: allTasks.filter((t) => t.status === "failed").length,
      protected: allProtected.length,
      revertAlerts: allAlerts.length,
      messages: allMessages.length,
    },
  };
}

export default {
  BOARD_DIRNAME,
  BOARD_JSON,
  BOARD_MD,
  BACKUPS_DIRNAME,
  MESSAGE_KINDS,
  MAX_MESSAGE_CHARS,
  MAX_MESSAGES,
  findRepoRoot,
  resolveGitDir,
  boardDir,
  boardJsonPath,
  boardMdPath,
  backupsDir,
  ensureGitExclude,
  resolveRegistryPath,
  listTrackedRepos,
  readBoard,
  writeBoard,
  isMessageFor,
  postMessage,
  listMessages,
  markMessagesRead,
  resolveHookStatePath,
  collectBoardDeltas,
  commitBoardDeltas,
  renderBoardMarkdown,
  parsePorcelainZ,
  listDirtyFiles,
  pruneBackups,
  registerDispatchTask,
  finalizeDispatchTask,
  removeTask,
  checkReverts,
  buildRevertBanner,
  completeWorkerTask,
  restoreProtectedFile,
  rebaselineProtectedFile,
  restoreAllReverted,
  pruneBoard,
  updateTask,
  upsertTask,
  buildBlackboardSection,
  appendBlackboardToPrompt,
  boardView,
  aggregateBoards,
};

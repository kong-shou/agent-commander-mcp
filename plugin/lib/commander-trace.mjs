import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

/**
 * Real-time workflow trace + flow aggregation for agent-commander (v1.7.0).
 *
 * Trace file: ~/.gemini/antigravity-commander/trace.jsonl
 * Override:    AGENT_COMMANDER_TRACE
 * Archive:     ~/.gemini/antigravity-commander/archive.json
 * Override:    AGENT_COMMANDER_ARCHIVE
 * NOTE: plugin/lib/commander-trace.mjs is a generated copy of this file
 * (see scripts/install-antigravity-plugin.mjs).
 *
 * Trace records are intentionally tiny and secret-free: normalizeTraceEvent
 * strips sensitive keys / bearer tokens / sk-* strings before anything is
 * written or aggregated. Append/prune share the same lock-file + atomic
 * rename discipline as inbox.json / jobs.json / leases.json, and every write
 * helper is fail-open so tracing can never break the main flow.
 */

const MAX_TRACE_EVENTS = 2000;
const TRACE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_FLOW_LIMIT = 60;
const ARCHIVE_VERSION = 1;
const ARCHIVE_SUMMARY_MAX = 500;
const TRACE_KINDS = new Set(["dispatch", "auth", "gate", "complete", "submit", "error"]);
const API_AGENT_ROLES = new Set(["scout", "judge", "reviewer", "ask"]);
const API_AGENT_SUCCESS_STATUSES = new Set(["ok", "pass", "warn", "clean"]);
const GEMINI_TAB_CLOSED_STATES = new Set(["delivered", "done", "observed", "failed"]);
const PENDING_SUBMIT_STATES = new Set([
  "pending",
  "pending_submit",
  "pendingsubmit",
  "waiting_submit",
  "submitting",
  "queued",
  "retrying",
]);
const HISTORICAL_JOB_STATES = new Set(["done", "observed", "expired"]);
const DEFAULT_ZOMBIE_TTL_MS = 2 * 60 * 60 * 1000;
const CONVERSATION_META_CACHE_TTL_MS = 5000;
const CONVERSATION_META_SQLITE_BATCH = 500;
const RENAME_RETRY_CODES = new Set([
  "EPERM",
  "EACCES",
  "EBUSY",
  "EEXIST",
  "ENOTEMPTY",
  "UNKNOWN",
]);
const RENAME_MAX_ATTEMPTS = 5;
const RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100];

let conversationMetaCache = { dbPath: "", expiresAt: 0, entries: new Map() };
let sqliteDatabaseSync = null;
let sqliteLoadAttempted = false;

const SENSITIVE_KEYS = new Set([
  "apikey",
  "xapikey",
  "authorization",
  "proxyauthorization",
  "authtoken",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "token",
  "bearer",
  "secret",
  "clientsecret",
  "password",
  "passwd",
  "passcode",
  "cookie",
  "setcookie",
  "credential",
  "credentials",
]);

let traceSeq = 0;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function trimText(value) {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function newTraceId() {
  traceSeq += 1;
  return `trc_${Date.now().toString(36)}_${traceSeq.toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 6)}`;
}

function sleepSync(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

export function resolveTracePath(env = process.env) {
  const override = env && env.AGENT_COMMANDER_TRACE;
  if (typeof override === "string" && override.trim()) return override.trim();
  return path.join(os.homedir(), ".gemini", "antigravity-commander", "trace.jsonl");
}

function resolveSummariesDbPath(env = process.env) {
  const override = env && env.AGENT_COMMANDER_SUMMARIES_DB;
  if (typeof override === "string" && override.trim()) return override.trim();
  return path.join(os.homedir(), ".gemini", "antigravity", "conversation_summaries.db");
}

function getSqliteDatabaseSync() {
  if (sqliteLoadAttempted) return sqliteDatabaseSync;
  sqliteLoadAttempted = true;
  try {
    const require = createRequire(import.meta.url);
    const sqlite = require("node:sqlite");
    if (sqlite && typeof sqlite.DatabaseSync === "function") {
      sqliteDatabaseSync = sqlite.DatabaseSync;
    }
  } catch {}
  return sqliteDatabaseSync;
}

function normalizeConversationIds(ids) {
  let source = [];
  if (Array.isArray(ids)) {
    source = ids;
  } else if (typeof ids === "string") {
    source = [ids];
  } else if (ids && typeof ids[Symbol.iterator] === "function") {
    try {
      source = Array.from(ids);
    } catch {
      source = [];
    }
  }
  const seen = new Set();
  const out = [];
  for (const raw of source) {
    const id = textOf(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function parseConversationWorkspace(rawUris) {
  let uris = rawUris;
  if (typeof uris === "string") {
    const trimmed = uris.trim();
    if (!trimmed) return { project: "", workspacePath: "" };
    try {
      uris = JSON.parse(trimmed);
    } catch {
      return { project: "", workspacePath: "" };
    }
  }
  if (!Array.isArray(uris) || typeof uris[0] !== "string" || !uris[0].trim()) {
    return { project: "", workspacePath: "" };
  }
  let workspacePath = uris[0].trim();
  try {
    workspacePath = decodeURIComponent(workspacePath);
  } catch {}
  workspacePath = workspacePath.replace(/[\\/]+$/, "");
  const project = workspacePath.split(/[\\/]+/).filter(Boolean).pop() || "";
  return { project, workspacePath };
}

function queryConversationMetaRows(dbPath, ids) {
  const DatabaseSync = getSqliteDatabaseSync();
  if (!DatabaseSync || !ids.length) return new Map();
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rowsById = new Map();
    for (let i = 0; i < ids.length; i += CONVERSATION_META_SQLITE_BATCH) {
      const batch = ids.slice(i, i + CONVERSATION_META_SQLITE_BATCH);
      const placeholders = batch.map(() => "?").join(", ");
      const statement = db.prepare(
        `SELECT conversation_id, title, preview, workspace_uris FROM conversation_summaries WHERE conversation_id IN (${placeholders})`
      );
      const rows = statement.all(...batch);
      for (const row of rows || []) {
        const id = textOf(row?.conversation_id);
        if (!id) continue;
        const rawTitle = row.title || row.preview || "";
        const title = typeof rawTitle === "string" ? rawTitle.trim() : String(rawTitle).trim();
        const workspace = parseConversationWorkspace(row.workspace_uris);
        rowsById.set(id, {
          title,
          project: workspace.project,
          workspacePath: workspace.workspacePath,
        });
      }
    }
    return rowsById;
  } catch {
    return new Map();
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
}

/**
 * Read Antigravity conversation titles/projects from the local read-only
 * summaries database. Any unavailable/locked/old-runtime failure returns {}.
 */
export function lookupConversationMetaMap(ids, opts = {}) {
  try {
    const idList = normalizeConversationIds(ids);
    if (!idList.length) return {};
    const env = isPlainObject(opts) && isPlainObject(opts.env) ? opts.env : process.env;
    const dbPath = resolveSummariesDbPath(env);
    const now = Date.now();
    if (
      !conversationMetaCache ||
      conversationMetaCache.dbPath !== dbPath ||
      now >= conversationMetaCache.expiresAt
    ) {
      conversationMetaCache = {
        dbPath,
        expiresAt: now + CONVERSATION_META_CACHE_TTL_MS,
        entries: new Map(),
      };
    }
    const missingIds = idList.filter((id) => !conversationMetaCache.entries.has(id));
    if (missingIds.length) {
      const rowsById = queryConversationMetaRows(dbPath, missingIds);
      for (const id of missingIds) {
        const meta = rowsById.get(id);
        conversationMetaCache.entries.set(
          id,
          meta
            ? {
                title: meta.title,
                project: meta.project,
                workspacePath: meta.workspacePath,
              }
            : null
        );
      }
    }
    const entries = [];
    for (const id of idList) {
      const meta = conversationMetaCache.entries.get(id);
      if (meta) entries.push([id, { ...meta }]);
    }
    return Object.fromEntries(entries);
  } catch {
    return {};
  }
}

function normalizeSecretKey(key) {
  return String(key || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function redactText(value) {
  let s = String(value);
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer ***");
  s = s.replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, "sk-***");
  return s;
}

function truncate(value, max = 500) {
  const s = String(value);
  return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s;
}

function errorMessage(err, max = 300) {
  let message = "";
  if (err && typeof err === "object" && typeof err.message === "string") {
    message = err.message;
  } else if (err !== undefined && err !== null) {
    message = String(err);
  }
  if (!message) {
    message = err && typeof err === "object" && err.code ? String(err.code) : "unknown_error";
  }
  return truncate(redactText(message), max);
}

function sanitizeValue(value, depth = 0, seen = new WeakSet()) {
  if (value === null) return null;
  const kind = typeof value;
  if (kind === "string") return truncate(redactText(value), 800);
  if (kind === "number") return Number.isFinite(value) ? value : undefined;
  if (kind === "boolean") return value;
  if (kind !== "object") return undefined;
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : undefined;
  }
  if (depth >= 5) return "[truncated]";
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value.slice(0, 50)) {
      const safe = sanitizeValue(item, depth + 1, seen);
      if (safe !== undefined) out.push(safe);
    }
    return out;
  }
  const out = {};
  let count = 0;
  for (const [key, item] of Object.entries(value)) {
    if (count >= 50) break;
    if (SENSITIVE_KEYS.has(normalizeSecretKey(key))) continue;
    const safe = sanitizeValue(item, depth + 1, seen);
    if (safe === undefined) continue;
    out[truncate(key, 80)] = safe;
    count += 1;
  }
  return out;
}

export function compactTraceUsage(rawUsage) {
  if (!isPlainObject(rawUsage)) return undefined;
  const aliases = {
    in: ["in", "input", "prompt_tokens", "promptTokens", "input_tokens", "inputTokens"],
    out: ["out", "output", "completion_tokens", "completionTokens", "output_tokens", "outputTokens"],
    reasoning: ["reasoning", "reasoning_tokens", "reasoningTokens"],
    total: ["total", "total_tokens", "totalTokens"],
  };
  const out = {};
  for (const [key, names] of Object.entries(aliases)) {
    for (const name of names) {
      if (rawUsage[name] === undefined || rawUsage[name] === null) continue;
      const num = Number(rawUsage[name]);
      if (Number.isFinite(num) && num >= 0) {
        out[key] = num;
        break;
      }
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizeDelivery(raw) {
  if (!isPlainObject(raw)) return undefined;
  const out = {};
  const via = trimText(raw.via);
  const state = trimText(raw.state);
  if (via) out.via = truncate(redactText(via), 80);
  if (state) out.state = truncate(redactText(state), 40);
  const error = trimText(raw.error);
  if (error) out.error = truncate(redactText(error), 240);
  return Object.keys(out).length ? out : undefined;
}

export function normalizeTraceEvent(input, opts = {}) {
  const src = isPlainObject(input) ? input : {};
  const nowIso = new Date().toISOString();
  const parsedTs = typeof src.ts === "string" ? Date.parse(src.ts) : NaN;
  const ts = Number.isFinite(parsedTs) ? new Date(parsedTs).toISOString() : nowIso;
  const rawKind = trimText(src.kind).toLowerCase();
  const kind = TRACE_KINDS.has(rawKind) ? rawKind : "error";
  const id =
    typeof src.id === "string" && src.id.trim()
      ? src.id.trim().slice(0, 80)
      : opts.id || newTraceId();

  const event = {
    id,
    ts,
    kind,
    from: truncate(redactText(trimText(src.from) || "commander"), 120),
    to: truncate(redactText(trimText(src.to)), 120),
  };
  for (const key of ["jobKey", "sessionId", "conversationId"]) {
    const value = trimText(src[key]);
    if (value) event[key] = truncate(redactText(value), 160);
  }
  event.status = truncate(redactText(trimText(src.status) || "ok"), 80);
  event.summary = truncate(redactText(trimText(src.summary)), 500);
  const delivery = normalizeDelivery(src.delivery);
  if (delivery) event.delivery = delivery;
  if (src.durationMs !== undefined && src.durationMs !== null) {
    const duration = Number(src.durationMs);
    if (Number.isFinite(duration) && duration >= 0) {
      event.durationMs = Math.round(duration);
    }
  }
  const usage = compactTraceUsage(src.usage);
  if (usage) event.usage = usage;
  if (src.meta !== undefined && src.meta !== null) {
    const meta = sanitizeValue(src.meta, 0, new WeakSet());
    if (meta && typeof meta === "object" && !Array.isArray(meta) && Object.keys(meta).length > 0) {
      event.meta = meta;
    }
  }
  return event;
}

function acquireLock(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  const started = Date.now();
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lock, "wx");
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
      try {
        const stat = fs.statSync(lock);
        if (Date.now() - stat.mtimeMs > 5000) {
          fs.unlinkSync(lock);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() - started > 3000) {
        try {
          fs.unlinkSync(lock);
        } catch {}
        continue;
      }
      sleepSync(25);
    }
  }
  return { lock, fd };
}

function withTraceLock(file, fn) {
  const { lock, fd } = acquireLock(file);
  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      fs.unlinkSync(lock);
    } catch {}
  }
}

function readRawEvents(file) {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const events = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (isPlainObject(parsed)) events.push(parsed);
    } catch {}
  }
  return events;
}

function annotateError(err, context) {
  const original = err instanceof Error ? err : new Error(String(err));
  if (context) {
    try {
      original.message = `${original.message ? `${original.message} ` : ""}(${context})`;
    } catch {}
  }
  return original;
}

function renameAtomicWithRetry(tmp, file) {
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      const code = err && err.code;
      if (!RENAME_RETRY_CODES.has(code) || attempt >= RENAME_MAX_ATTEMPTS) {
        throw annotateError(
          err,
          `atomic rename failed after ${attempt} attempt(s): ${tmp} -> ${file}`
        );
      }
      const delay =
        RENAME_RETRY_DELAYS_MS[Math.min(attempt - 1, RENAME_RETRY_DELAYS_MS.length - 1)];
      sleepSync(delay);
    }
  }
}

function writeAtomicBuffer(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, "wx");
    fs.writeFileSync(fd, buffer);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    renameAtomicWithRetry(tmp, file);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

function writeEventsAtomic(file, events) {
  const text = events.map((event) => JSON.stringify(event)).join("\n") + (events.length ? "\n" : "");
  writeAtomicBuffer(file, text);
}

function pruneEventList(events, nowMs = Date.now()) {
  const cutoff = nowMs - TRACE_TTL_MS;
  const rows = [];
  events.forEach((event, index) => {
    const stamp = Date.parse(String(event?.ts || ""));
    if (!Number.isFinite(stamp) || stamp < cutoff) return;
    rows.push({ event, stamp, index });
  });
  rows.sort((a, b) => a.stamp - b.stamp || a.index - b.index);
  const kept = rows.length > MAX_TRACE_EVENTS ? rows.slice(-MAX_TRACE_EVENTS) : rows;
  return kept.map((row) => row.event);
}

/** Append one trace event (fail-open: returns the normalized event or null). */
export function traceAppend(event, opts = {}) {
  try {
    const normalized = normalizeTraceEvent(event);
    const env = opts && opts.env ? opts.env : process.env;
    const file = resolveTracePath(env);
    withTraceLock(file, () => {
      const existing = readRawEvents(file).map((item) => normalizeTraceEvent(item));
      existing.push(normalized);
      writeEventsAtomic(file, pruneEventList(existing));
    });
    return normalized;
  } catch {
    return null;
  }
}

/**
 * Read recent trace events, newest first.
 * Filters: limit (default 200), kind, worker, conversationId, jobKey, since.
 */
export function traceReadRecent(filters = {}, opts = {}) {
  try {
    const args = isPlainObject(filters) ? filters : {};
    const env = opts && opts.env ? opts.env : process.env;
    const file = resolveTracePath(env);
    const raw = readRawEvents(file);
    const limitRaw = Number(args.limit);
    const limit =
      Number.isFinite(limitRaw) && limitRaw > 0
        ? Math.min(5000, Math.floor(limitRaw))
        : 200;
    const kind = trimText(args.kind);
    const worker = trimText(args.worker);
    const conversationId = trimText(args.conversationId);
    const jobKey = trimText(args.jobKey);
    let sinceMs = null;
    if (args.since !== undefined && args.since !== null && args.since !== "") {
      if (typeof args.since === "number") {
        const n = Number(args.since);
        if (Number.isFinite(n)) sinceMs = n < 1e11 ? n * 1000 : n;
      } else {
        const parsed = Date.parse(String(args.since));
        if (Number.isFinite(parsed)) sinceMs = parsed;
      }
    }
    const rows = [];
    raw.forEach((item, index) => {
      let event;
      try {
        event = normalizeTraceEvent(item);
      } catch {
        return;
      }
      const stamp = Date.parse(event.ts) || 0;
      if (kind && event.kind !== kind) return;
      if (worker) {
        const candidates = [event.meta?.worker, event.meta?.role, event.from, event.to];
        if (!candidates.includes(worker)) return;
      }
      if (conversationId && event.conversationId !== conversationId) return;
      if (jobKey && event.jobKey !== jobKey) return;
      if (sinceMs !== null && stamp < sinceMs) return;
      rows.push({ event, stamp, index });
    });
    rows.sort((a, b) => b.stamp - a.stamp || b.index - a.index);
    return rows.slice(0, limit).map((row) => row.event);
  } catch {
    return [];
  }
}

/** Keep at most 2000 events (newest) and drop records older than 7 days. */
export function tracePrune(opts = {}) {
  let before = 0;
  let after = 0;
  try {
    const env = opts && opts.env ? opts.env : process.env;
    const file = resolveTracePath(env);
    const nowRaw = Number(opts && opts.now);
    const nowMs = Number.isFinite(nowRaw) ? nowRaw : Date.now();
    withTraceLock(file, () => {
      const events = readRawEvents(file).map((item) => normalizeTraceEvent(item));
      before = events.length;
      const kept = pruneEventList(events, nowMs);
      after = kept.length;
      writeEventsAtomic(file, kept);
    });
    return { before, after };
  } catch (err) {
    return { before, after, error: errorMessage(err, 300) };
  }
}

function archiveEnvFromOpts(opts) {
  if (!isPlainObject(opts)) return process.env;
  if (Object.prototype.hasOwnProperty.call(opts, "env")) {
    return isPlainObject(opts.env) ? opts.env : process.env;
  }
  return opts;
}

function archiveArchivedAt(value, existing, nowIso) {
  if (existing && typeof value === "string" && value.trim()) return value.trim();
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : nowIso;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value;
    if (Number.isFinite(new Date(ms).getTime())) return new Date(ms).toISOString();
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed && Number.isFinite(Date.parse(trimmed))) return trimmed;
  }
  return nowIso;
}

function normalizeArchiveEntry(entry, options = {}) {
  const raw =
    typeof entry === "string" ? { key: entry } : isPlainObject(entry) ? entry : null;
  if (!raw) return null;
  const key = textOf(raw.key);
  if (!key) return null;
  const title = textOf(raw.title) || key;
  const nowIso = options.nowIso || new Date().toISOString();
  let summary = textOf(raw.summary);
  if (!summary && Array.isArray(raw.events)) {
    for (let i = raw.events.length - 1; i >= 0; i -= 1) {
      const event = raw.events[i];
      if (!event || typeof event !== "object") continue;
      const text = textOf(event.summary);
      if (text) {
        summary = text;
        break;
      }
    }
  }
  if (!summary) summary = title;
  return {
    key,
    worker: textOf(raw.worker) || "unknown",
    sessionId: textOf(raw.sessionId) || null,
    targetId: textOf(raw.targetId) || null,
    conversationId: textOf(raw.conversationId) || "",
    supervisorTitle: textOf(raw.supervisorTitle),
    project: textOf(raw.project ?? raw.supervisorProject ?? ""),
    title,
    state: textOf(raw.state),
    reason: textOf(raw.reason) || textOf(options.reason) || "manual",
    tabClosed: raw.tabClosed === true,
    archivedAt: archiveArchivedAt(raw.archivedAt, options.existing === true, nowIso),
    summary: truncate(summary, ARCHIVE_SUMMARY_MAX),
  };
}

function normalizeArchiveItems(source, options = {}) {
  const list = Array.isArray(source)
    ? source
    : isPlainObject(source) && Array.isArray(source.items)
    ? source.items
    : [];
  const seen = new Set();
  const items = [];
  for (const entry of list) {
    let item = null;
    try {
      item = normalizeArchiveEntry(entry, options);
    } catch {
      item = null;
    }
    if (!item || seen.has(item.key)) continue;
    seen.add(item.key);
    items.push(item);
  }
  return items;
}

function writeArchiveAtomic(file, items) {
  const text = JSON.stringify({ version: ARCHIVE_VERSION, items }, null, 2) + "\n";
  writeAtomicBuffer(file, text);
}

export function resolveArchivePath(env = process.env) {
  const override = env && env.AGENT_COMMANDER_ARCHIVE;
  if (typeof override === "string" && override.trim()) return override.trim();
  return path.join(os.homedir(), ".gemini", "antigravity-commander", "archive.json");
}

function backupCorruptArchive(file, rawBuffer) {
  const backupPath = `${file}.corrupt.bak`;
  try {
    let existing = null;
    try {
      existing = fs.readFileSync(backupPath);
    } catch {}
    if (Buffer.isBuffer(existing) && Buffer.isBuffer(rawBuffer) && existing.equals(rawBuffer)) {
      return backupPath;
    }
    writeAtomicBuffer(backupPath, rawBuffer);
    return backupPath;
  } catch {
    return "";
  }
}

function corruptArchiveResult(file, rawBuffer) {
  const result = {
    version: ARCHIVE_VERSION,
    items: [],
    ok: false,
    error: "archive_corrupt",
  };
  if (Buffer.isBuffer(rawBuffer)) {
    const backupPath = backupCorruptArchive(file, rawBuffer);
    if (backupPath) result.backupPath = backupPath;
  }
  return result;
}

export function readArchive(opts = process.env) {
  let file;
  try {
    const env = archiveEnvFromOpts(opts);
    file = resolveArchivePath(env);
  } catch {
    return { version: ARCHIVE_VERSION, items: [] };
  }
  let raw;
  try {
    raw = fs.readFileSync(file);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { version: ARCHIVE_VERSION, items: [] };
    }
    return corruptArchiveResult(file, null);
  }
  let data;
  try {
    data = JSON.parse(raw.toString("utf8"));
  } catch {
    return corruptArchiveResult(file, raw);
  }
  if (
    !isPlainObject(data) ||
    data.version !== ARCHIVE_VERSION ||
    !Array.isArray(data.items)
  ) {
    return corruptArchiveResult(file, raw);
  }
  try {
    const items = normalizeArchiveItems(data.items, {
      existing: true,
      nowIso: new Date().toISOString(),
    });
    return { version: ARCHIVE_VERSION, items };
  } catch {
    return corruptArchiveResult(file, raw);
  }
}

export function archiveSessions(entries, options = {}) {
  let env = process.env;
  try {
    const opts = isPlainObject(options) ? options : {};
    env = isPlainObject(opts.env) ? opts.env : process.env;
    const file = resolveArchivePath(env);
    const nowIso = new Date().toISOString();
    const list = Array.isArray(entries)
      ? entries
      : entries === undefined || entries === null
      ? []
      : [entries];
    const incoming = normalizeArchiveItems(list, {
      reason: textOf(opts.reason),
      nowIso,
      existing: false,
    });
    let result = null;
    withTraceLock(file, () => {
      const current = readArchive({ env });
      if (current.ok === false) {
        result = {
          ok: false,
          error: "archive_corrupt",
          version: current.version || ARCHIVE_VERSION,
          items: Array.isArray(current.items) ? current.items : [],
          archivedCount: 0,
        };
        return;
      }
      const items = Array.isArray(current.items) ? current.items.slice() : [];
      const seen = new Set(items.map((item) => item.key));
      let archivedCount = 0;
      let changed = false;
      for (const entry of incoming) {
        if (seen.has(entry.key)) continue;
        seen.add(entry.key);
        items.push(entry);
        archivedCount += 1;
        changed = true;
      }
      if (changed) writeArchiveAtomic(file, items);
      result = { ok: true, version: ARCHIVE_VERSION, items, archivedCount };
    });
    return result;
  } catch (err) {
    let items = [];
    try {
      const current = readArchive({ env });
      if (Array.isArray(current.items)) items = current.items;
    } catch {}
    return {
      ok: false,
      error: errorMessage(err, 300),
      version: ARCHIVE_VERSION,
      items,
      archivedCount: 0,
    };
  }
}

export function unarchiveSession(key, options = {}) {
  try {
    const targetKey = textOf(key);
    if (!targetKey) return false;
    const opts = isPlainObject(options) ? options : {};
    const env = isPlainObject(opts.env) ? opts.env : process.env;
    const file = resolveArchivePath(env);
    let removed = false;
    withTraceLock(file, () => {
      const current = readArchive({ env });
      if (current.ok === false || !Array.isArray(current.items)) return;
      const items = current.items;
      const next = items.filter((item) => item.key !== targetKey);
      if (next.length === items.length) return;
      writeArchiveAtomic(file, next);
      removed = true;
    });
    return removed;
  } catch {
    return false;
  }
}

function compareArchiveSessions(a, b) {
  const aStamp = Date.parse(a.archivedAt);
  const bStamp = Date.parse(b.archivedAt);
  const aValid = Number.isFinite(aStamp);
  const bValid = Number.isFinite(bStamp);
  if (aValid && bValid) {
    if (bStamp !== aStamp) return bStamp - aStamp;
  } else if (aValid !== bValid) {
    return aValid ? -1 : 1;
  } else if (String(a.archivedAt) !== String(b.archivedAt)) {
    return String(b.archivedAt).localeCompare(String(a.archivedAt));
  }
  return String(a.key).localeCompare(String(b.key));
}

export function buildArchiveTree(items) {
  try {
    const list = Array.isArray(items)
      ? items
      : isPlainObject(items) && Array.isArray(items.items)
      ? items.items
      : [];
    const supervisorMap = new Map();
    for (const raw of list) {
      try {
        if (!isPlainObject(raw)) continue;
        const key = textOf(raw.key);
        if (!key) continue;
        const id = textOf(raw.conversationId) || textOf(raw.supervisorId) || "";
        let supervisorTitle = textOf(raw.supervisorTitle);
        if (!id && !supervisorTitle) supervisorTitle = "未归属";
        const workerName = textOf(raw.worker) || "unknown";
        const title = textOf(raw.title) || key;
        const session = {
          key,
          sessionId: textOf(raw.sessionId) || null,
          targetId: textOf(raw.targetId) || null,
          title,
          state: textOf(raw.state),
          reason: textOf(raw.reason) || "manual",
          tabClosed: raw.tabClosed === true,
          archivedAt: textOf(raw.archivedAt),
          summary: truncate(textOf(raw.summary) || title, ARCHIVE_SUMMARY_MAX),
        };
        let supervisor = supervisorMap.get(id);
        if (!supervisor) {
          supervisor = {
            id,
            project: textOf(raw.project ?? raw.supervisorProject ?? ""),
            title: supervisorTitle,
            count: 0,
            workerMap: new Map(),
          };
          supervisorMap.set(id, supervisor);
        }
        let worker = supervisor.workerMap.get(workerName);
        if (!worker) {
          worker = { worker: workerName, count: 0, sessions: [] };
          supervisor.workerMap.set(workerName, worker);
        }
        worker.sessions.push(session);
        worker.count += 1;
        supervisor.count += 1;
      } catch {}
    }

    const supervisors = [];
    for (const supervisor of supervisorMap.values()) {
      const workers = Array.from(supervisor.workerMap.values());
      for (const worker of workers) {
        worker.sessions.sort(compareArchiveSessions);
        worker.count = worker.sessions.length;
      }
      workers.sort(
        (a, b) => b.count - a.count || String(a.worker).localeCompare(String(b.worker))
      );
      supervisors.push({
        id: supervisor.id,
        project: supervisor.project,
        title: supervisor.title,
        count: supervisor.count,
        workers,
      });
    }
    supervisors.sort(
      (a, b) => b.count - a.count || String(a.id).localeCompare(String(b.id))
    );
    return supervisors;
  } catch {
    return [];
  }
}

function resolveStateFile(env, envKey, defaultName) {
  const override = env && env[envKey];
  if (typeof override === "string" && override.trim()) return override.trim();
  return path.join(os.homedir(), ".gemini", "antigravity-commander", defaultName);
}

function readJsonCollection(file, field) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (Array.isArray(data)) return data;
    if (isPlainObject(data) && Array.isArray(data[field])) return data[field];
  } catch {}
  return [];
}

function toList(value, field) {
  if (Array.isArray(value)) return value;
  if (isPlainObject(value) && Array.isArray(value[field])) return value[field];
  return [];
}

function textOf(value) {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function normalizedToken(value) {
  return textOf(value).toLowerCase().replace(/[\s-]+/g, "_");
}

function knownWorker(value) {
  const s = textOf(value);
  if (!s || s.toLowerCase() === "unknown") return "";
  return s;
}

function apiAgentRoleOf(event) {
  const metaRole = normalizedToken(event?.meta?.role);
  if (API_AGENT_ROLES.has(metaRole)) return metaRole;
  const from = normalizedToken(event?.from);
  if (API_AGENT_ROLES.has(from)) return from;
  const to = normalizedToken(event?.to);
  if (API_AGENT_ROLES.has(to)) return to;
  return "";
}

function isApiAgentSuccessTrace(event) {
  if (!event) return false;
  if (event.kind !== "complete" && event.kind !== "gate") return false;
  if (!API_AGENT_SUCCESS_STATUSES.has(normalizedToken(event.status))) return false;
  return Boolean(apiAgentRoleOf(event));
}

function isPendingSubmitState(value) {
  return PENDING_SUBMIT_STATES.has(normalizedToken(value));
}

function parseStamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isoOrNull(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function emptyCounts() {
  return { running: 0, pendingSubmit: 0, delivered: 0, failed: 0 };
}

function parseGeminiConversationUrl(value) {
  const raw = textOf(value);
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.hostname.toLowerCase() !== "gemini.google.com") return null;
  const match = /^\/(?:u\/\d+\/)?app\/([^/]+)\/?$/.exec(url.pathname);
  if (!match) return null;
  let chatId = match[1];
  try {
    chatId = decodeURIComponent(chatId);
  } catch {}
  return chatId ? { chatId } : null;
}

function extractGeminiChatId(value) {
  const text = textOf(value);
  if (!text) return "";
  const match = /\/app\/([^/?#]+)/.exec(text);
  if (match) return match[1];
  return text.includes("/") ? "" : text;
}

/**
 * Merge jobs.json / leases.json / inbox.json / trace.jsonl into per-task flows.
 * Input values (jobs/leases/inbox/traces) may be passed directly for tests or
 * sidecars; when omitted the default files are read using `env`.
 */
export function buildFlowSnapshot(input = {}) {
  try {
    return buildFlowSnapshotUnsafe(isPlainObject(input) ? input : {});
  } catch {
    return {
      flows: [],
      counts: emptyCounts(),
      supervisors: [],
      archive: { count: 0, archivableCount: 0, keys: [] },
    };
  }
}

function buildFlowSnapshotUnsafe(opts) {
  const env = isPlainObject(opts.env) ? opts.env : process.env;
  let archivedItems = [];
  try {
    const archiveSource = opts.archive !== undefined ? opts.archive : readArchive({ env });
    archivedItems = normalizeArchiveItems(archiveSource, {
      existing: true,
      nowIso: new Date().toISOString(),
    });
  } catch {
    archivedItems = [];
  }
  const archivedKeys = archivedItems.map((item) => item.key);
  const archivedKeySet = new Set(archivedKeys);
  const liveGeminiTabs = opts.liveGeminiTabs;
  const liveProbeEnabled = Array.isArray(liveGeminiTabs);
  const nowRaw = Number(opts.now);
  const nowMs = Number.isFinite(nowRaw) ? nowRaw : Date.now();
  const limitRaw = Number(opts.limit);
  const limit =
    Number.isFinite(limitRaw) && limitRaw > 0
      ? Math.min(5000, Math.floor(limitRaw))
      : DEFAULT_FLOW_LIMIT;
  const zombieTtlRaw = Number(opts.zombieTtlMs);
  const zombieTtlMs =
    Number.isFinite(zombieTtlRaw) && zombieTtlRaw >= 0
      ? zombieTtlRaw
      : DEFAULT_ZOMBIE_TTL_MS;

  const jobs = toList(
    opts.jobs !== undefined
      ? opts.jobs
      : readJsonCollection(resolveStateFile(env, "AGENT_COMMANDER_JOBS", "jobs.json"), "jobs"),
    "jobs"
  ).filter(isPlainObject);
  const leases = toList(
    opts.leases !== undefined
      ? opts.leases
      : readJsonCollection(resolveStateFile(env, "AGENT_COMMANDER_LEASES", "leases.json"), "leases"),
    "leases"
  ).filter(isPlainObject);
  const inbox = toList(
    opts.inbox !== undefined
      ? opts.inbox
      : readJsonCollection(resolveStateFile(env, "AGENT_COMMANDER_INBOX", "inbox.json"), "events"),
    "events"
  ).filter(isPlainObject);

  let traceSource = opts.traces;
  if (traceSource === undefined) {
    traceSource = traceReadRecent({ limit: 5000 }, { env });
  }
  const traceArray = Array.isArray(traceSource)
    ? traceSource
    : isPlainObject(traceSource) && Array.isArray(traceSource.events)
    ? traceSource.events
    : [];
  const traces = traceArray.filter(isPlainObject).map((item) => normalizeTraceEvent(item));

  const flowMap = new Map();
  function getFlow(key) {
    const k = String(key || "").trim();
    if (!k) return null;
    let flow = flowMap.get(k);
    if (!flow) {
      flow = {
        key: k,
        worker: "",
        sessionId: null,
        conversationId: "",
        title: "",
        state: "",
        startedAt: null,
        finishedAt: null,
        durationMs: null,
        gate: null,
        submit: { target: "", via: "", state: "none" },
        events: [],
        _job: null,
        _leases: [],
        _inbox: [],
        _traces: [],
        _sortMs: 0,
      };
      flowMap.set(k, flow);
    }
    return flow;
  }

  const jobAliases = new Map();
  jobs.forEach((job, index) => {
    const key =
      textOf(job.key) ||
      textOf(job.jobId) ||
      textOf(job.sessionId) ||
      textOf(job.id) ||
      `job:${index}`;
    const flow = getFlow(key);
    if (!flow) return;
    if (!flow._job) flow._job = job;
    if (job.jobId) {
      jobAliases.set(`${textOf(job.worker)}|${textOf(job.jobId)}`, key);
      if (!jobAliases.has(textOf(job.jobId))) jobAliases.set(textOf(job.jobId), key);
    }
  });

  leases.forEach((lease, index) => {
    const expires = parseStamp(lease.expiresAt);
    if (!Number.isFinite(expires) || expires <= nowMs) return;
    const key =
      textOf(lease.jobKey) ||
      `lease:${textOf(lease.resourceKey) || textOf(lease.key) || index}`;
    const flow = getFlow(key);
    if (flow) flow._leases.push(lease);
  });

  inbox.forEach((event, index) => {
    let key = textOf(event.jobKey);
    if (!key && event.jobId !== undefined && event.jobId !== null) {
      key =
        jobAliases.get(`${textOf(event.worker)}|${textOf(event.jobId)}`) ||
        jobAliases.get(textOf(event.jobId)) ||
        "";
    }
    if (!key) key = `inbox:${textOf(event.id) || index}`;
    const flow = getFlow(key);
    if (flow) flow._inbox.push(event);
  });

  traces.forEach((event, index) => {
    const callId = textOf(event?.meta?.callId);
    const key = callId
      ? `api:${callId}`
      : textOf(event.jobKey) || textOf(event.id) || `trace:${index}`;
    const flow = getFlow(key);
    if (flow) flow._traces.push(event);
  });

  const counts = emptyCounts();
  const built = [];
  const supervisorMap = new Map();

  for (const flow of flowMap.values()) {
    const job = flow._job;
    const traceRows = flow._traces
      .map((event, index) => ({ event, index, stamp: parseStamp(event.ts) ?? 0 }))
      .sort((a, b) => a.stamp - b.stamp || a.index - b.index);
    const inboxRows = flow._inbox
      .map((event, index) => ({ event, index, stamp: parseStamp(event.createdAt) ?? 0 }))
      .sort((a, b) => a.stamp - b.stamp || a.index - b.index);
    // A jobKey can be reused across server restarts. Events from an earlier
    // round of the same jobKey must not settle or fail the current round, so
    // everything from the current round is anchored at the latest dispatch or
    // the current job's creation time (whichever is newer).
    let latestDispatchRow = null;
    for (let i = traceRows.length - 1; i >= 0; i -= 1) {
      if (traceRows[i].event.kind === "dispatch") {
        latestDispatchRow = traceRows[i];
        break;
      }
    }
    const roundAnchors = [parseStamp(job?.createdAt), latestDispatchRow?.stamp ?? null].filter(
      (value) => value !== null && Number.isFinite(value)
    );
    const roundStartMs = roundAnchors.length ? Math.max(...roundAnchors) : null;
    const withinRound = (stamp) =>
      roundStartMs === null || (Number.isFinite(stamp) && stamp >= roundStartMs);
    const scopedTraceRows = traceRows.filter((row) => withinRound(row.stamp));
    const scopedInboxRows = inboxRows.filter((row) => withinRound(row.stamp));
    const latestInbox = scopedInboxRows.length
      ? scopedInboxRows[scopedInboxRows.length - 1].event
      : null;

    let worker =
      knownWorker(job?.worker) ||
      flow._leases.map((lease) => knownWorker(lease.worker)).find(Boolean) ||
      knownWorker(latestInbox?.worker) ||
      "";
    if (!worker) {
      for (let i = traceRows.length - 1; i >= 0; i -= 1) {
        const ev = traceRows[i].event;
        const role = apiAgentRoleOf(ev);
        if (role) {
          worker = role;
          break;
        }
        const to = knownWorker(ev.to);
        if (to && to.toLowerCase() !== "commander") {
          worker = to;
          break;
        }
        const from = knownWorker(ev.from);
        if (from && from.toLowerCase() !== "commander") {
          worker = from;
          break;
        }
      }
    }

    let sessionId =
      textOf(job?.sessionId) ||
      textOf(latestInbox?.sessionId) ||
      traceRows
        .slice()
        .reverse()
        .map((row) => textOf(row.event.sessionId))
        .find(Boolean) ||
      flow._leases.map((lease) => textOf(lease.sessionId)).find(Boolean) ||
      "";
    let conversationId =
      textOf(job?.conversationId) ||
      textOf(latestInbox?.conversationId) ||
      flow._leases.map((lease) => textOf(lease.conversationId)).find(Boolean) ||
      traceRows
        .slice()
        .reverse()
        .map((row) => textOf(row.event.conversationId))
        .find(Boolean) ||
      "";
    let targetId =
      textOf(job?.targetId) ||
      textOf(latestInbox?.targetId) ||
      flow._leases.map((lease) => textOf(lease.targetId)).find(Boolean) ||
      "";

    let title = textOf(job?.title);
    if (!title && latestInbox) {
      title = `${textOf(latestInbox.workerLabel) || textOf(latestInbox.worker) || worker || "worker"}${
        textOf(latestInbox.role) ? `（${textOf(latestInbox.role)}）` : ""
      }`;
    }
    if (!title) {
      const firstDispatch = traceRows.find(
        (row) => row.event.kind === "dispatch" && textOf(row.event.summary)
      );
      const lastSummary = traceRows
        .slice()
        .reverse()
        .map((row) => textOf(row.event.summary))
        .find(Boolean);
      title = firstDispatch
        ? truncate(firstDispatch.event.summary, 120)
        : lastSummary
        ? truncate(lastSummary, 120)
        : worker
        ? `任务 ${worker}`
        : `任务 ${flow.key}`;
    }

    // ---- submit state (inbox delivery + submit trace events) ----
    let submit = { target: conversationId || "", via: "", state: "none" };
    for (const row of scopedInboxRows) {
      const ev = row.event;
      const state = ev.consumedAt ? "consumed" : ev.deliveredAt ? "delivered" : "pending";
      const via =
        textOf(ev.consumedVia) ||
        textOf(ev.deliveredVia) ||
        (state === "pending" ? "inbox" : "inbox");
      submit = {
        target: textOf(ev.conversationId) || submit.target || "",
        via,
        state,
      };
    }
    let submitTraceStatus = "";
    for (const row of scopedTraceRows) {
      const ev = row.event;
      if (ev.kind !== "submit") continue;
      const target = textOf(ev.to) || textOf(ev.conversationId) || submit.target || "";
      const via = textOf(ev.delivery?.via) || textOf(ev.from) || submit.via || "trace";
      const evStatus = normalizedToken(ev.status);
      if (evStatus) submitTraceStatus = evStatus;
      let state = textOf(ev.delivery?.state) || textOf(ev.status) || submit.state || "pending";
      let error = textOf(ev.delivery?.error);
      if (textOf(ev.status).toLowerCase() === "failed") {
        state = "failed";
        error = textOf(ev.meta?.error) || error || textOf(ev.summary) || "submit_failed";
      }
      submit = { target, via, state };
      if (error) submit.error = truncate(error, 240);
    }

    // ---- failure / running / completion detection ----
    const jobState = textOf(job?.state).toLowerCase();
    const jobPending = Boolean(job) && (!jobState || jobState === "pending");
    const jobTerminal = Boolean(job) && !jobPending;
    const jobFailed =
      jobTerminal &&
      ["failed", "error", "timeout", "cancelled", "canceled"].includes(jobState);
    const latestInboxStatus = textOf(latestInbox?.status).toLowerCase();
    const inboxFailed =
      Boolean(latestInbox) &&
      ["error", "failed", "timeout", "expired"].includes(latestInboxStatus);
    const submitStateNorm = normalizedToken(submit.state);
    const explicitPendingSubmit =
      normalizedToken(job?.status) === "pending_submit" ||
      normalizedToken(job?.state) === "pending_submit" ||
      normalizedToken(latestInbox?.status) === "pending_submit" ||
      submitTraceStatus === "pending_submit" ||
      submitTraceStatus === "pendingsubmit";
    const submitPending = isPendingSubmitState(submit.state) || explicitPendingSubmit;
    const submitFailed = submitStateNorm === "failed" || submitStateNorm === "error";

    let latestTerminalTrace = null;
    for (const row of scopedTraceRows) {
      if (
        row.event.kind === "complete" ||
        row.event.kind === "error" ||
        isApiAgentSuccessTrace(row.event)
      ) {
        latestTerminalTrace = row;
      }
    }
    let traceFailed = false;
    if (latestTerminalTrace) {
      const ev = latestTerminalTrace.event;
      const st = textOf(ev.status).toLowerCase();
      traceFailed =
        ev.kind === "error" ||
        ["failed", "error", "timeout", "expired"].includes(st);
    }
    // Historical complete:error/timeout or inbox error/timeout must not keep a
    // task failed once the submit pipeline already settled it as delivered/consumed.
    const submitSettled =
      !jobFailed &&
      !submitFailed &&
      (submitStateNorm === "delivered" || submitStateNorm === "consumed");
    const failed = Boolean(
      jobFailed ||
        submitFailed ||
        (!submitSettled && (inboxFailed || traceFailed))
    );

    const hasCompletion =
      jobTerminal ||
      Boolean(latestInbox) ||
      Boolean(latestTerminalTrace);

    const activeLeaseCount = flow._leases.filter((lease) => {
      const expires = parseStamp(lease.expiresAt);
      return Number.isFinite(expires) && expires > nowMs;
    }).length;
    const hasActiveLease = activeLeaseCount > 0;

    let lastLifecycle = null;
    for (const row of traceRows) {
      if (["dispatch", "complete", "error"].includes(row.event.kind)) lastLifecycle = row;
    }
    const traceRunning = Boolean(
      lastLifecycle &&
        lastLifecycle.event.kind === "dispatch" &&
        (textOf(lastLifecycle.event.status) === "running" ||
          !textOf(lastLifecycle.event.status))
    );
    const lastLifecycleStamp = lastLifecycle ? lastLifecycle.stamp : null;
    const traceOnly = !job;
    const hasTraceJobKey = traceRows.some((row) => Boolean(textOf(row.event.jobKey)));
    const hasTraceCallId = traceRows.some((row) => Boolean(textOf(row.event.meta?.callId)));
    const isApiAgentFlow = traceRows.some((row) => Boolean(apiAgentRoleOf(row.event)));
    // Legacy api_agent dispatch records (no jobKey, no callId, no active lease)
    // never close on their own, so they must not linger as independent running flows.
    const legacyApiOrphan =
      traceOnly &&
      !hasActiveLease &&
      isApiAgentFlow &&
      !hasTraceJobKey &&
      !hasTraceCallId;
    // A trace-only dispatch with no lease and no pending job that is older than
    // the zombie TTL is a dead leftover, not a live running task.
    const zombieDispatch = Boolean(
      traceOnly &&
        !hasActiveLease &&
        traceRunning &&
        !legacyApiOrphan &&
        lastLifecycleStamp !== null &&
        nowMs - lastLifecycleStamp > zombieTtlMs
    );
    const jobCreatedMs = parseStamp(job?.createdAt);
    const jobUpdatedMs = parseStamp(job?.updatedAt);
    const jobActivityMs = jobUpdatedMs !== null ? jobUpdatedMs : jobCreatedMs;
    const jobFresh =
      jobActivityMs === null ? true : nowMs - jobActivityMs <= zombieTtlMs;
    const jobRecentTrace =
      lastLifecycleStamp !== null &&
      jobCreatedMs !== null &&
      lastLifecycleStamp >= jobCreatedMs &&
      nowMs - lastLifecycleStamp <= zombieTtlMs;
    const jobStale =
      Boolean(job) &&
      jobPending &&
      !latestInbox &&
      !latestTerminalTrace &&
      !hasActiveLease &&
      !jobFresh &&
      !jobRecentTrace;
    const staleFlow =
      zombieDispatch ||
      (legacyApiOrphan && !hasCompletion) ||
      jobStale;

    let running = false;
    if (!failed) {
      if (job) {
        running =
          jobPending && !latestInbox && !latestTerminalTrace && !jobStale;
      } else {
        running =
          !hasCompletion && !staleFlow && (traceRunning || hasActiveLease);
      }
    }

    const delivered =
      submitStateNorm === "delivered" ||
      submitStateNorm === "consumed" ||
      submitStateNorm === "ok";

    let state;
    if (failed) state = "failed";
    else if (delivered) state = "delivered";
    else if (submitPending) state = "pendingSubmit";
    else if (running) state = "running";
    else if (staleFlow) state = "stale";
    else if (hasCompletion) state = "delivered";
    else {
      // Standalone trace-only gate/auth event (e.g. api_agent judge/reviewer):
      // it already carries its own result and has no delivery target.
      state = "delivered";
    }

    // ---- timestamps ----
    const startCandidates = [
      parseStamp(job?.createdAt),
      parseStamp(latestInbox?.createdAt),
      ...flow._leases.map((lease) => parseStamp(lease.acquiredAt)),
      ...traceRows.map((row) => parseStamp(row.event.ts)),
    ].filter((value) => value !== null);
    const startedMs = startCandidates.length ? Math.min(...startCandidates) : null;

    const finishCandidates = [];
    if (jobTerminal) {
      const done = parseStamp(job?.finishedAt) ?? parseStamp(job?.updatedAt);
      if (done !== null) finishCandidates.push(done);
    }
    if (latestTerminalTrace) finishCandidates.push(latestTerminalTrace.stamp);
    if (latestInbox) {
      const inboxDone = parseStamp(latestInbox.createdAt);
      if (inboxDone !== null) finishCandidates.push(inboxDone);
    }
    if (!finishCandidates.length && (state === "delivered" || state === "pendingSubmit")) {
      if (traceRows.length) finishCandidates.push(traceRows[traceRows.length - 1].stamp);
    }
    const finishedMs = finishCandidates.length ? Math.max(...finishCandidates) : null;

    let durationMs = null;
    if (startedMs !== null) {
      if (finishedMs !== null) durationMs = Math.max(0, finishedMs - startedMs);
      else if (running) durationMs = Math.max(0, nowMs - startedMs);
    }

    let gate = null;
    for (const row of scopedTraceRows) {
      if (row.event.kind === "gate" && textOf(row.event.status)) {
        gate = textOf(row.event.status);
      }
    }

    const events = traceRows.map((row) => row.event);
    const cleanSubmit = {
      target: submit.target || conversationId || "",
      via: submit.via || "",
      state: submit.state || "none",
    };
    if (submit.error) cleanSubmit.error = submit.error;

    const latestTimes = [
      finishedMs,
      startedMs,
      ...inboxRows.map((row) => row.stamp),
      ...traceRows.map((row) => row.stamp),
      ...flow._leases.map((lease) => parseStamp(lease.acquiredAt) ?? 0),
    ].filter((value) => Number.isFinite(value));
    const sortMs = latestTimes.length ? Math.max(...latestTimes) : 0;
    flow._sortMs = sortMs;

    const historicalNoSubmitRecord =
      Boolean(job) &&
      HISTORICAL_JOB_STATES.has(jobState) &&
      submitStateNorm === "none" &&
      !submitPending;

    const outFlow = {
      sortMs,
      key: flow.key,
      worker: worker || "unknown",
      sessionId: sessionId || null,
      targetId: targetId || null,
      conversationId: conversationId || "",
      title,
      state,
      startedAt: isoOrNull(startedMs),
      finishedAt: isoOrNull(finishedMs),
      durationMs,
      gate,
      submit: cleanSubmit,
      events,
    };
    if (historicalNoSubmitRecord || staleFlow) {
      outFlow.meta = {
        ...(historicalNoSubmitRecord ? { noSubmitRecord: true } : {}),
        ...(staleFlow ? { stale: true } : {}),
      };
    }

    if (liveProbeEnabled && String(outFlow.worker).toLowerCase() === "gemini-web") {
      const flowChatId = extractGeminiChatId(outFlow.sessionId);
      const flowTargetId = outFlow.targetId || "";
      const canJudge = Boolean(flowChatId || flowTargetId);
      let pageOpen = false;
      if (canJudge) {
        for (const tab of liveGeminiTabs) {
          if (!isPlainObject(tab)) continue;
          try {
            const tabConversation = parseGeminiConversationUrl(tab.url);
            if (flowChatId) {
              if (!tabConversation || tabConversation.chatId !== flowChatId) continue;
              const directChatId = textOf(tab.chatId);
              if (directChatId && directChatId !== tabConversation.chatId) continue;
              pageOpen = true;
              break;
            }
            const tabTargetId = textOf(tab.targetId);
            if (!flowTargetId || !tabTargetId || tabTargetId !== flowTargetId) continue;
            if (!tabConversation) continue;
            pageOpen = true;
            break;
          } catch {
            continue;
          }
        }
      }
      if (
        canJudge &&
        !pageOpen &&
        GEMINI_TAB_CLOSED_STATES.has(outFlow.state)
      ) {
        outFlow.tabClosed = true;
        outFlow.archivable = true;
        outFlow.archiveReason = "tab_closed_done";
      } else {
        outFlow.tabClosed = false;
        outFlow.archivable = false;
      }
    }

    if (archivedKeySet.has(outFlow.key) && opts.includeArchived !== true) continue;

    counts[state] = (counts[state] || 0) + 1;

    const supervisorId = conversationId || cleanSubmit.target || "";
    let supervisor = supervisorMap.get(supervisorId);
    if (!supervisor) {
      supervisor = {
        id: supervisorId,
        shortId: supervisorId ? supervisorId.slice(0, 8) : "",
        total: 0,
        running: 0,
        delivered: 0,
        pendingSubmit: 0,
        failed: 0,
        activeLeases: 0,
        workers: new Set(),
        lastTs: 0,
      };
      supervisorMap.set(supervisorId, supervisor);
    }
    supervisor.total += 1;
    supervisor[state] = (supervisor[state] || 0) + 1;
    supervisor.activeLeases += activeLeaseCount;
    supervisor.workers.add(worker || "unknown");
    if (sortMs > supervisor.lastTs) supervisor.lastTs = sortMs;

    built.push(outFlow);
  }

  const supervisorMetaMap = lookupConversationMetaMap(
    Array.from(supervisorMap.keys()).filter(Boolean),
    { env }
  );
  const supervisors = Array.from(supervisorMap.values())
    .map((item) => {
      const isUnassigned = item.id === "";
      const meta = isUnassigned ? null : supervisorMetaMap[item.id];
      const title = isUnassigned ? "未归属" : textOf(meta?.title);
      const project = isUnassigned ? "" : textOf(meta?.project);
      return {
        id: item.id,
        shortId: item.shortId,
        total: item.total,
        running: item.running,
        delivered: item.delivered,
        pendingSubmit: item.pendingSubmit,
        failed: item.failed,
        activeLeases: item.activeLeases,
        workers: Array.from(item.workers).sort((a, b) => a.localeCompare(b)),
        lastTs: item.lastTs,
        title,
        project,
        projectKey: project ? project.toLowerCase() : "_unassigned",
      };
    })
    .sort((a, b) => {
      const aRunning = a.running > 0 ? 1 : 0;
      const bRunning = b.running > 0 ? 1 : 0;
      if (aRunning !== bRunning) return bRunning - aRunning;
      if (b.lastTs !== a.lastTs) return b.lastTs - a.lastTs;
      return String(a.id).localeCompare(String(b.id));
    });

  const supervisorById = new Map(supervisors.map((item) => [item.id, item]));
  for (const flow of built) {
    const supervisorId = flow.conversationId || flow.submit?.target || "";
    const supervisor = supervisorById.get(supervisorId);
    flow.supervisorTitle = supervisor ? supervisor.title : supervisorId ? "" : "未归属";
    flow.supervisorProject = supervisor ? supervisor.project : "";
  }

  built.sort((a, b) => b.sortMs - a.sortMs || String(a.key).localeCompare(String(b.key)));
  const archivableCount = built.filter(
    (flow) => !archivedKeySet.has(flow.key) && flow.archivable === true
  ).length;
  const flows = built.slice(0, limit).map(({ sortMs, ...flow }) => flow);
  return {
    flows,
    counts,
    supervisors,
    archive: {
      count: archivedItems.length,
      archivableCount,
      keys: archivedKeys.slice(),
    },
  };
}

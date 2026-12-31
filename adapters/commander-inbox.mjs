import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { traceAppend } from "./commander-trace.mjs";

/**
 * Shared completion-notification inbox for agent-commander.
 *
 * Two parties touch the same JSON file:
 *   - the MCP server appends an event when a worker finishes;
 *   - the Antigravity plugin hook (plugin/scripts/inbox-hook.mjs) claims and
 *     injects undelivered events for its conversation via injectSteps /
 *     Stop-continue.
 * The idle-wake pump also claims events before agentapi send-message and acks
 * them after the send succeeded.
 *
 * Delivery claim protocol (P1-18): a claim is `deliveryClaimId` +
 * `deliveringAt` / `deliveringVia` / `deliveryClaimExpiresAt`. A claim is only
 * active while `deliveryClaimExpiresAt` is still in the future. Exactly one
 * channel wins a claim; the lucky claimant must ack (delivered) or release
 * (failed send) so the other channel can retry later.
 *
 * Path: ~/.gemini/antigravity-commander/inbox.json (override: AGENT_COMMANDER_INBOX).
 * NOTE: plugin/lib/commander-inbox.mjs is a generated copy of this file
 * (see scripts/install-antigravity-plugin.mjs).
 */

const DEFAULT_CLAIM_TTL_MS = 60 * 1000;
const MAX_EVENTS = 300;
const EVENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LOCK_STALE_MS = 5000;
const LOCK_TIMEOUT_MS = 8000;
const LOCK_POLL_MS = 25;
const RENAME_ATTEMPTS = 5;

export function resolveInboxPath() {
  return process.env.AGENT_COMMANDER_INBOX || path.join(os.homedir(), ".gemini", "antigravity-commander", "inbox.json");
}

function emptyState() {
  return { version: 1, seq: 0, events: [] };
}

function randomToken() {
  return randomBytes(12).toString("hex");
}

function sleepSync(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, ms);
  } catch {
    // Atomics.wait unavailable: busy spin briefly
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function nowMsFrom(opts = {}) {
  const raw = opts ? opts.now : undefined;
  if (typeof raw === "function") {
    const value = Number(raw());
    if (Number.isFinite(value)) return value;
  } else if (raw !== undefined && raw !== null && Number.isFinite(Number(raw))) {
    return Number(raw);
  }
  return Date.now();
}

function claimTtlFrom(opts = {}) {
  const raw = opts ? opts.claimTtlMs : undefined;
  const ttl = Number(raw);
  return Number.isFinite(ttl) && ttl > 0 ? ttl : DEFAULT_CLAIM_TTL_MS;
}

function lockOptsFrom(opts = {}) {
  return {
    staleMs: opts ? opts.lockStaleMs : undefined,
    timeoutMs: opts ? opts.lockTimeoutMs : undefined,
  };
}

function isPidAlive(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return false;
  try {
    process.kill(value, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else.
    return Boolean(err && err.code === "EPERM");
  }
}

/**
 * Inspect a lock file. Returns null when the lock vanished. `parsed` is the
 * JSON payload when it is a plain object, otherwise null (legacy raw lock).
 */
function readLockFile(lock) {
  let stat;
  try {
    stat = fs.statSync(lock);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    return null;
  }
  let parsed = null;
  try {
    const data = JSON.parse(fs.readFileSync(lock, "utf8"));
    if (data && typeof data === "object" && !Array.isArray(data)) parsed = data;
  } catch {
    parsed = null;
  }
  return { stat, parsed };
}

/**
 * A lock may be reclaimed only when it is old AND provably abandoned:
 *   - legacy (non-JSON) lock: mtime older than staleMs;
 *   - JSON token lock: owner pid is dead AND mtime older than staleMs.
 * A live pid is never treated as stale, no matter how old the mtime is.
 */
function isLockStale(lock, staleMs) {
  const info = readLockFile(lock);
  if (!info) return false;
  if (Date.now() - info.stat.mtimeMs <= staleMs) return false;
  if (!info.parsed) return true;
  if (info.parsed.pid === undefined || info.parsed.pid === null) return false;
  return !isPidAlive(info.parsed.pid);
}

function tryAcquireReclaimMutex(reclaimLock, staleMs) {
  const token = randomToken();
  try {
    const fd = fs.openSync(reclaimLock, "wx");
    try {
      const payload = JSON.stringify({
        name: "reclaim",
        token,
        pid: process.pid,
        acquiredAt: new Date().toISOString(),
      });
      fs.writeSync(fd, payload);
      fs.fsyncSync(fd);
    } finally {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    return token;
  } catch (err) {
    if (!err || err.code !== "EEXIST") throw err;
    if (isLockStale(reclaimLock, staleMs)) {
      try {
        fs.unlinkSync(reclaimLock);
      } catch {}
      // One retry after removing an abandoned reclaim mutex.
      try {
        const fd = fs.openSync(reclaimLock, "wx");
        try {
          const payload = JSON.stringify({
            name: "reclaim",
            token,
            pid: process.pid,
            acquiredAt: new Date().toISOString(),
          });
          fs.writeSync(fd, payload);
          fs.fsyncSync(fd);
        } finally {
          try {
            fs.closeSync(fd);
          } catch {}
        }
        return token;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function releaseReclaimMutex(reclaimLock, token) {
  try {
    const info = readLockFile(reclaimLock);
    if (info && info.parsed && info.parsed.token === token) {
      fs.unlinkSync(reclaimLock);
    }
  } catch {}
}

/**
 * Acquire `${file}.lock` with a unique token. Waits (never steals a live
 * holder); a provably stale lock is removed through an independent
 * `${lock}.reclaim` mutex and re-checked before unlink. Timeout throws without
 * deleting the lock.
 */
function acquireLock(lock, name, opts = {}) {
  const staleMs =
    opts && Number.isFinite(Number(opts.staleMs)) && Number(opts.staleMs) > 0
      ? Number(opts.staleMs)
      : LOCK_STALE_MS;
  const timeoutMs =
    opts && Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) >= 0
      ? Number(opts.timeoutMs)
      : LOCK_TIMEOUT_MS;
  const started = Date.now();
  const token = randomToken();
  const payload = JSON.stringify({
    name,
    token,
    pid: process.pid,
    acquiredAt: new Date().toISOString(),
  });
  for (;;) {
    let fd = null;
    try {
      fd = fs.openSync(lock, "wx");
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
      if (isLockStale(lock, staleMs)) {
        const reclaimLock = `${lock}.reclaim`;
        const reclaimToken = tryAcquireReclaimMutex(reclaimLock, staleMs);
        if (reclaimToken) {
          try {
            // Re-confirm under the reclaim mutex before deleting.
            if (isLockStale(lock, staleMs)) {
              try {
                fs.unlinkSync(lock);
              } catch {}
            }
          } finally {
            releaseReclaimMutex(reclaimLock, reclaimToken);
          }
        }
      }
      if (Date.now() - started >= timeoutMs) {
        const timeoutErr = new Error(`${name} lock timeout after ${timeoutMs}ms: ${lock}`);
        timeoutErr.code = "LOCK_TIMEOUT";
        throw timeoutErr;
      }
      sleepSync(LOCK_POLL_MS);
      continue;
    }
    try {
      fs.writeSync(fd, payload);
      fs.fsyncSync(fd);
    } catch (err) {
      try {
        fs.closeSync(fd);
      } catch {}
      try {
        fs.unlinkSync(lock);
      } catch {}
      throw err;
    }
    try {
      fs.closeSync(fd);
    } catch {}
    return { lock, token };
  }
}

function releaseLock(handle) {
  if (!handle || !handle.lock || !handle.token) return;
  try {
    const info = readLockFile(handle.lock);
    // Compare-and-delete: never remove a lock that now belongs to someone else.
    if (info && info.parsed && info.parsed.token === handle.token) {
      fs.unlinkSync(handle.lock);
    }
  } catch {}
}

function withInbox(fn, opts = {}) {
  const file = resolveInboxPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const handle = acquireLock(`${file}.lock`, "inbox", opts);
  try {
    const state = readState(file);
    const result = fn(state);
    writeState(file, state);
    return result;
  } finally {
    releaseLock(handle);
  }
}

function corruptStateError(file, reason, cause) {
  const backup = `${file}.corrupt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.bak`;
  let backupError = null;
  try {
    // Preserve the original bytes so nothing is lost by refusing to proceed.
    fs.copyFileSync(file, backup);
  } catch (err) {
    backupError = err;
  }
  const detail = backupError
    ? `backup failed: ${backupError && backupError.message ? backupError.message : backupError}`
    : `backup: ${backup}`;
  const error = new Error(`corrupt state file ${file} (${reason}); ${detail}`);
  error.code = "STATE_CORRUPT";
  error.file = file;
  if (backupError) error.backupError = String(backupError.message || backupError);
  else error.backup = backup;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function readState(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return emptyState();
    throw err;
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw corruptStateError(file, `JSON parse failed: ${err && err.message ? err.message : err}`, err);
  }
  if (!data || typeof data !== "object" || Array.isArray(data) || !Array.isArray(data.events)) {
    throw corruptStateError(file, "invalid structure: expected an object with an events array");
  }
  return {
    version: 1,
    seq: Number(data.seq) || 0,
    events: data.events.filter((ev) => ev && typeof ev === "object"),
  };
}

/**
 * Atomic write: unique tmp file -> write -> fsync -> rename with bounded
 * retries. There is deliberately NO in-place fallback: a failed rename throws
 * and removes the tmp file, leaving the previous state file untouched.
 */
function writeState(file, state) {
  const text = JSON.stringify(state, null, 2);
  const tmp = `${file}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, "wx");
    const buffer = Buffer.from(text, "utf8");
    let offset = 0;
    while (offset < buffer.length) {
      offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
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
  let lastErr = null;
  for (let attempt = 1; attempt <= RENAME_ATTEMPTS; attempt += 1) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      lastErr = err;
      if (attempt < RENAME_ATTEMPTS) sleepSync(10 * attempt);
    }
  }
  try {
    fs.unlinkSync(tmp);
  } catch {}
  const error = new Error(
    `atomic rename failed for ${file} after ${RENAME_ATTEMPTS} attempts: ${
      lastErr && lastErr.message ? lastErr.message : lastErr
    }`
  );
  error.code = (lastErr && lastErr.code) || "RENAME_FAILED";
  error.cause = lastErr;
  throw error;
}

function hasActiveClaim(ev, nowMs) {
  if (!ev || !ev.deliveryClaimId) return false;
  const expires = Date.parse(String(ev.deliveryClaimExpiresAt || ""));
  return Number.isFinite(expires) && expires > nowMs;
}

function clearClaim(ev) {
  delete ev.deliveryClaimId;
  delete ev.deliveringAt;
  delete ev.deliveringVia;
  delete ev.deliveryClaimExpiresAt;
}

/**
 * Prune policy (P2-8):
 *   - only records that are BOTH delivered and consumed are ever evicted;
 *   - TTL: evict such terminal records whose newest timestamp (created /
 *     delivered / consumed) is older than 7 days;
 *   - cap: when more than 300 records remain, evict the oldest terminal
 *     (delivered + consumed) records only. Pending / delivered-only / claimed
 *     records are never dropped, even above the cap.
 */
function prune(state) {
  const cutoff = Date.now() - EVENT_TTL_MS;
  const terminalTime = (ev) => {
    let latest = -Infinity;
    for (const raw of [ev?.deliveredAt, ev?.consumedAt, ev?.createdAt]) {
      const t = Date.parse(String(raw || ""));
      if (Number.isFinite(t) && t > latest) latest = t;
    }
    return latest;
  };
  const isTerminal = (ev) => Boolean(ev && ev.deliveredAt && ev.consumedAt);
  let events = state.events.filter((ev) => {
    if (!isTerminal(ev)) return true;
    const stamp = terminalTime(ev);
    return !Number.isFinite(stamp) || stamp >= cutoff;
  });
  if (events.length > MAX_EVENTS) {
    const excess = events.length - MAX_EVENTS;
    const terminal = events
      .map((ev, index) => ({ ev, index }))
      .filter(({ ev }) => isTerminal(ev));
    if (terminal.length) {
      terminal.sort((a, b) => {
        const ta = terminalTime(a.ev);
        const tb = terminalTime(b.ev);
        const va = Number.isFinite(ta) ? ta : -Infinity;
        const vb = Number.isFinite(tb) ? tb : -Infinity;
        if (va !== vb) return va - vb;
        return a.index - b.index;
      });
      const drop = new Set(
        terminal.slice(0, Math.min(excess, terminal.length)).map(({ index }) => index)
      );
      events = events.filter((_, index) => !drop.has(index));
    }
  }
  state.events = events;
}

/** Read-only snapshot; never prunes or rewrites the state file. */
export function inboxList() {
  return readState(resolveInboxPath()).events;
}

export function inboxGet(eventId) {
  return inboxList().find((ev) => ev.id === eventId) || null;
}

/** Undelivered, unconsumed, unclaimed (or claim-expired) events for a conversation. */
export function inboxPendingFor(conversationId) {
  const cid = String(conversationId || "").trim();
  if (!cid) return [];
  const now = Date.now();
  return inboxList().filter(
    (ev) =>
      ev &&
      ev.conversationId === cid &&
      !ev.deliveredAt &&
      !ev.consumedAt &&
      !hasActiveClaim(ev, now)
  );
}

export function inboxAppendEvent(input = {}, opts = {}) {
  const event = withInbox((state) => {
    state.seq = (Number(state.seq) || 0) + 1;
    const event = {
      id: `evt_${String(state.seq).padStart(4, "0")}`,
      conversationId: String(input.conversationId || ""),
      worker: String(input.worker || "unknown"),
      workerLabel: String(input.workerLabel || input.worker || "unknown"),
      role: String(input.role || ""),
      jobId: input.jobId ? String(input.jobId) : null,
      ...(input.jobKey ? { jobKey: String(input.jobKey) } : {}),
      ...(input.sessionId ? { sessionId: String(input.sessionId) } : {}),
      status: String(input.status || "ok"),
      exitCode: input.exitCode ?? null,
      preview: String(input.preview || ""),
      createdAt: new Date(nowMsFrom(opts)).toISOString(),
      deliveredAt: null,
      deliveredVia: null,
      consumedAt: null,
      consumedVia: null,
    };
    state.events.push(event);
    prune(state);
    return clone(event);
  }, lockOptsFrom(opts));
  traceInboxEvent(
    event,
    "pending",
    event.deliveredVia || "inbox",
    `完工通知入队：${event.workerLabel || event.worker}（${event.status}）`
  );
  return event;
}

/** Patch an event by id. Pass null values to clear; returns updated event or null. */
export function inboxMark(eventId, patch = {}, opts = {}) {
  if (!eventId) return null;
  const event = withInbox((state) => {
    const event = state.events.find((ev) => ev && ev.id === eventId);
    if (!event) return null;
    for (const [key, value] of Object.entries(patch || {})) {
      if (value !== undefined) event[key] = value;
    }
    // delivered / consumed are terminal: drop any leftover delivery claim.
    if (event.deliveredAt || event.consumedAt) clearClaim(event);
    return clone(event);
  }, lockOptsFrom(opts));
  if (event) {
    const state = event.consumedAt ? "consumed" : event.deliveredAt ? "delivered" : "pending";
    const via =
      event.consumedVia ||
      event.deliveredVia ||
      patch?.consumedVia ||
      patch?.deliveredVia ||
      "inbox";
    traceInboxEvent(
      event,
      state,
      via,
      `通知状态更新：${event.workerLabel || event.worker} → ${state}`
    );
  }
  return event;
}

/** Mark event as consumed because the commander already read the result in-turn. */
export function inboxConsumeEvent(eventId, via = "observe", opts = {}) {
  if (!eventId) return null;
  const event = withInbox((state) => {
    const event = state.events.find((ev) => ev && ev.id === eventId);
    if (!event) return null;
    if (!event.consumedAt) {
      event.consumedAt = new Date(nowMsFrom(opts)).toISOString();
      event.consumedVia = via;
    }
    clearClaim(event);
    return clone(event);
  }, lockOptsFrom(opts));
  if (event) {
    traceInboxEvent(
      event,
      "consumed",
      event.consumedVia || via || "observe",
      `通知已被消费：${event.workerLabel || event.worker}（${event.consumedVia || via || "observe"}）`
    );
  }
  return event;
}

/**
 * Atomically claim one event before a wake send. Returns the claimed event
 * clone, or null when missing / already delivered or consumed / actively
 * claimed by someone else. An expired claim can be taken over.
 */
export function inboxClaimEvent(eventId, via = "agentapi-wake", opts = {}) {
  if (!eventId) return null;
  const now = nowMsFrom(opts);
  const ttl = claimTtlFrom(opts);
  const nowIso = new Date(now).toISOString();
  const expiresIso = new Date(now + ttl).toISOString();
  const deliverVia = String(via || "agentapi-wake");
  return withInbox((state) => {
    const ev = state.events.find((item) => item && item.id === eventId);
    if (!ev) return null;
    if (ev.deliveredAt || ev.consumedAt) return null;
    if (hasActiveClaim(ev, now)) return null;
    ev.deliveryClaimId = `clm_${randomUUID()}`;
    ev.deliveringAt = nowIso;
    ev.deliveringVia = deliverVia;
    ev.deliveryClaimExpiresAt = expiresIso;
    return clone(ev);
  }, lockOptsFrom(opts));
}

/**
 * Atomically claim every pending event of one conversation (hook path).
 * Returns clones of the claimed events (each carrying deliveryClaimId).
 */
export function inboxClaimPending(conversationId, via = "hook", opts = {}) {
  const cid = String(conversationId || "").trim();
  if (!cid) return [];
  const now = nowMsFrom(opts);
  const ttl = claimTtlFrom(opts);
  const nowIso = new Date(now).toISOString();
  const expiresIso = new Date(now + ttl).toISOString();
  const deliverVia = String(via || "hook");
  return withInbox((state) => {
    const claimed = [];
    for (const ev of state.events) {
      if (!ev || ev.conversationId !== cid) continue;
      if (ev.deliveredAt || ev.consumedAt) continue;
      if (hasActiveClaim(ev, now)) continue;
      ev.deliveryClaimId = `clm_${randomUUID()}`;
      ev.deliveringAt = nowIso;
      ev.deliveringVia = deliverVia;
      ev.deliveryClaimExpiresAt = expiresIso;
      claimed.push(clone(ev));
    }
    return claimed;
  }, lockOptsFrom(opts));
}

/**
 * Confirm delivery of a claimed event. The token must match the current
 * claim; on success deliveredAt is stamped, deliveredVia is set and all claim
 * fields are cleared. Returns the updated clone, or null on mismatch /
 * already-terminal / missing event.
 */
export function inboxAckClaim(eventId, claimId, opts = {}) {
  if (!eventId || !claimId) return null;
  const now = nowMsFrom(opts);
  const nowIso = new Date(now).toISOString();
  const updated = withInbox((state) => {
    const ev = state.events.find((item) => item && item.id === eventId);
    if (!ev) return null;
    if (ev.deliveredAt || ev.consumedAt) return null;
    if (!ev.deliveryClaimId || ev.deliveryClaimId !== claimId) return null;
    const via = opts && opts.via ? String(opts.via) : ev.deliveringVia || "claim-ack";
    ev.deliveredAt = nowIso;
    ev.deliveredVia = via;
    clearClaim(ev);
    return clone(ev);
  }, lockOptsFrom(opts));
  if (updated) {
    try {
      traceInboxEvent(
        updated,
        "delivered",
        updated.deliveredVia || "claim-ack",
        `通知已投递：${updated.workerLabel || updated.worker}（${updated.deliveredVia || "claim-ack"}）`
      );
    } catch {}
  }
  return updated;
}

/**
 * Roll back a claim after an explicit send failure. Only the current claim
 * token holder can release; deliveredAt / consumedAt are never modified.
 */
export function inboxReleaseClaim(eventId, claimId) {
  if (!eventId || !claimId) return false;
  return withInbox((state) => {
    const ev = state.events.find((item) => item && item.id === eventId);
    if (!ev) return false;
    if (!ev.deliveryClaimId || ev.deliveryClaimId !== claimId) return false;
    clearClaim(ev);
    return true;
  });
}

/** Atomically mark all pending events for a conversation as delivered by a hook (legacy API). */
export function inboxDrainPending(conversationId, via = "hook") {
  const cid = String(conversationId || "").trim();
  if (!cid) return [];
  const drained = withInbox((state) => {
    const drained = [];
    const nowIso = new Date().toISOString();
    for (const ev of state.events) {
      if (!ev || ev.conversationId !== cid) continue;
      if (ev.deliveredAt || ev.consumedAt) continue;
      ev.deliveredAt = nowIso;
      ev.deliveredVia = via;
      clearClaim(ev);
      drained.push(clone(ev));
    }
    return drained;
  });
  for (const ev of drained) {
    traceInboxEvent(
      ev,
      "delivered",
      ev.deliveredVia || via || "hook",
      `通知已投递：${ev.workerLabel || ev.worker}（${ev.deliveredVia || via || "hook"}）`
    );
  }
  return drained;
}

function traceInboxEvent(event, state, via, summary) {
  if (!event || typeof event !== "object") return;
  try {
    traceAppend({
      kind: "submit",
      from: String(event.worker || "inbox"),
      to: String(event.conversationId || ""),
      ...(event.jobKey ? { jobKey: String(event.jobKey) } : {}),
      ...(event.sessionId ? { sessionId: String(event.sessionId) } : {}),
      ...(event.conversationId ? { conversationId: String(event.conversationId) } : {}),
      status: state,
      summary: String(summary || `通知${state}`),
      delivery: { via: String(via || "inbox"), state },
      meta: {
        eventId: event.id || undefined,
        worker: event.worker || undefined,
        jobId: event.jobId || undefined,
        inboxStatus: event.status || undefined,
      },
    });
  } catch {}
}

export function formatInboxNotice(ev) {
  const lines = [];
  lines.push(`【子助手完工通知】${ev.workerLabel || ev.worker}${ev.role ? `（${ev.role}）` : ""}`);
  const bits = [];
  if (ev.jobId) bits.push(`任务 ${ev.jobId}`);
  if (ev.status === "ok") bits.push("正常结束");
  else if (ev.status === "error") bits.push(`执行失败${ev.exitCode !== null && ev.exitCode !== undefined ? `（exitCode=${ev.exitCode}）` : ""}`);
  else bits.push(`已结束（state=${ev.status}）`);
  if (ev.exitCode === 0) bits.push("exitCode=0");
  lines.push(bits.join(" · "));
  if (ev.preview) {
    lines.push("结果预览：");
    lines.push(ev.preview);
  } else {
    lines.push("（没有可显示的文本输出，请用 worker_status 查看详情）");
  }
  if (ev.jobId) {
    lines.push(`如需完整输出或要验收，请调用 worker_status(worker="${ev.worker}", jobId="${ev.jobId}")；若已在当前回合处理过，请忽略本通知。`);
  } else {
    lines.push(`如需完整输出或要验收，请调用 worker_status(worker="${ev.worker}")；若已在当前回合处理过，请忽略本通知。`);
  }
  return lines.join("\n");
}

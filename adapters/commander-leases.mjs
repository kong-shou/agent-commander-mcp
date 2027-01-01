import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Cross-process runtime leases for agent-commander (v1.6.5).
 *
 * Leases are deliberately TEMPORARY (default TTL 30 minutes): they only
 * protect active dispatches from concurrent Commanders picking the same
 * Gemini tab / chat conversation. They are NEVER a permanent binding — once
 * a job finishes / is observed / expires (or its TTL lapses) the resource can
 * be freely picked by another Commander.
 *
 * Path: ~/.gemini/antigravity-commander/leases.json
 * Override: AGENT_COMMANDER_LEASES
 * NOTE: plugin/lib/commander-leases.mjs is a generated copy of this file
 * (see scripts/install-antigravity-plugin.mjs).
 */

const DEFAULT_TTL_MS = 30 * 60 * 1000;
const STATE_LOCK_TIMEOUT_MS = 3000;
const STATE_LOCK_STALE_MS = 5000;
const STATE_LOCK_POLL_MS = 15;
const STATE_WRITE_RENAME_ATTEMPTS = 5;

export function resolveLeasesPath(env = process.env) {
  const override = env && env.AGENT_COMMANDER_LEASES;
  if (typeof override === "string" && override.trim()) return override.trim();
  return path.join(os.homedir(), ".gemini", "antigravity-commander", "leases.json");
}

function emptyState() {
  return { version: 1, leases: [] };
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

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nowMsFrom(opts = {}) {
  if (opts && typeof opts.now === "function") {
    const value = Number(opts.now());
    if (Number.isFinite(value)) return value;
  }
  if (opts && opts.now !== undefined && Number.isFinite(Number(opts.now))) {
    return Number(opts.now);
  }
  return Date.now();
}

function randomToken() {
  return randomBytes(16).toString("hex");
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but cannot be signalled by us; any other
    // error (typically ESRCH) means it is gone.
    return Boolean(err && err.code === "EPERM");
  }
}

function lockTokenFromRaw(raw) {
  try {
    const parsed = JSON.parse(String(raw));
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof parsed.token === "string"
    ) {
      return parsed.token;
    }
  } catch {}
  return null;
}

function readLockSnapshot(lockFile) {
  let stat;
  try {
    stat = fs.statSync(lockFile);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
  let raw;
  try {
    raw = fs.readFileSync(lockFile, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
  let parsed = null;
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) parsed = value;
  } catch {}
  return {
    raw,
    parsed,
    token: parsed && typeof parsed.token === "string" ? parsed.token : null,
    pid:
      parsed && parsed.pid !== undefined && parsed.pid !== null
        ? Number(parsed.pid)
        : null,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    ino: stat.ino,
  };
}

/**
 * A lock is stale only when it is older than staleMs AND its holder is not a
 * live process. JSON locks whose pid is still alive are never stale (the
 * holder may be busy or paused); legacy non-JSON locks fall back to mtime.
 */
function isLockSnapshotStale(snapshot, staleMs, nowMs) {
  if (!snapshot) return false;
  const age = nowMs - snapshot.mtimeMs;
  if (!Number.isFinite(age) || age <= staleMs) return false;
  if (snapshot.parsed) {
    if (isProcessAlive(snapshot.pid)) return false;
  }
  return true;
}

function sameLockIdentity(observed, current) {
  if (!observed || !current) return false;
  if (observed.token || current.token) {
    return observed.token !== null && observed.token === current.token;
  }
  return (
    observed.raw === current.raw &&
    observed.mtimeMs === current.mtimeMs &&
    observed.size === current.size &&
    observed.ino === current.ino
  );
}

function writeAllSync(fd, text) {
  const buffer = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < buffer.length) {
    offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
  }
}

/**
 * Atomically create a lock file with wx and write its JSON payload in one
 * shot. Returns true when created, false when it already exists (EEXIST).
 */
function createLockFile(lockFile, payload) {
  let fd;
  try {
    fd = fs.openSync(lockFile, "wx");
  } catch (err) {
    if (err && err.code === "EEXIST") return false;
    throw err;
  }
  let ok = false;
  try {
    writeAllSync(fd, JSON.stringify(payload));
    try {
      fs.fsyncSync(fd);
    } catch {}
    ok = true;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
    if (!ok) {
      try {
        fs.unlinkSync(lockFile);
      } catch {}
    }
  }
  return true;
}

/** Delete a lock file only while it still carries our own token. */
function releaseOwnedLock(lockFile, token) {
  if (!token) return false;
  for (let attempt = 0; attempt < 5; attempt++) {
    let raw;
    try {
      raw = fs.readFileSync(lockFile, "utf8");
    } catch {
      return false;
    }
    if (lockTokenFromRaw(raw) !== token) return false;
    try {
      fs.unlinkSync(lockFile);
      return true;
    } catch (err) {
      const retryable =
        err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES");
      if (!retryable) return false;
      if (attempt < 4) sleepSync(5 * (attempt + 1));
    }
  }
  return false;
}

/**
 * Short-lived cross-process mutex guarding stale-lock reclamation. It is only
 * held for synchronous compare-and-delete sections, so it never needs a
 * heartbeat; a crashed holder's mutex is cleared once its pid is dead and it
 * is older than staleMs.
 */
function acquireReclaimMutex(lockFile, staleMs) {
  const mutexFile = `${lockFile}.reclaim`;
  const waitMs = Math.max(50, Math.min(Number.isFinite(staleMs) ? staleMs : 50, 250));
  const deadline = Date.now() + waitMs;
  while (true) {
    const token = randomToken();
    if (
      createLockFile(mutexFile, {
        token,
        name: path.basename(mutexFile),
        pid: process.pid,
        acquiredAt: new Date().toISOString(),
      })
    ) {
      return { file: mutexFile, token };
    }
    let observed = null;
    try {
      observed = readLockSnapshot(mutexFile);
    } catch {}
    if (observed && isLockSnapshotStale(observed, staleMs, Date.now())) {
      let removed = false;
      try {
        const current = readLockSnapshot(mutexFile);
        if (
          current &&
          sameLockIdentity(observed, current) &&
          isLockSnapshotStale(current, staleMs, Date.now())
        ) {
          fs.unlinkSync(mutexFile);
          removed = true;
        }
      } catch {}
      if (removed) continue;
    }
    if (Date.now() >= deadline) return null;
    sleepSync(5);
  }
}

function releaseReclaimMutex(mutex) {
  if (!mutex) return;
  releaseOwnedLock(mutex.file, mutex.token);
}

/**
 * Compare-and-delete a stale lock: inside the reclaim mutex, re-read the lock
 * and confirm it is still the exact token/snapshot we observed AND still
 * stale before unlinking. Returns true when this call removed the lock.
 */
function tryReclaimStaleLock(lockFile, staleMs, observed) {
  let mutex = null;
  try {
    mutex = acquireReclaimMutex(lockFile, staleMs);
  } catch {
    return false;
  }
  if (!mutex) return false;
  try {
    let current = null;
    try {
      current = readLockSnapshot(lockFile);
    } catch {
      return false;
    }
    if (!current) return false;
    if (!sameLockIdentity(observed, current)) return false;
    if (!isLockSnapshotStale(current, staleMs, Date.now())) return false;
    try {
      fs.unlinkSync(lockFile);
      return true;
    } catch {
      return false;
    }
  } finally {
    releaseReclaimMutex(mutex);
  }
}

function backupCorruptState(file) {
  const backup = `${file}.corrupt-${Date.now()}-${randomBytes(4).toString("hex")}.bak`;
  try {
    fs.copyFileSync(file, backup);
    return backup;
  } catch (err) {
    return `${backup} (backup failed: ${err?.code || err?.message || err})`;
  }
}

function corruptStateError(file, reason, cause) {
  const backup = backupCorruptState(file);
  const err = new Error(
    `leases state file is corrupt (${reason}); original preserved at ${backup}`
  );
  err.code = "STATE_CORRUPT";
  if (cause !== undefined) err.cause = cause;
  return err;
}

function readState(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return emptyState();
    throw corruptStateError(file, `unreadable: ${err?.code || err?.message || err}`, err);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw corruptStateError(file, "invalid JSON", err);
  }
  if (data && typeof data === "object" && !Array.isArray(data) && Array.isArray(data.leases)) {
    return {
      version: 1,
      leases: data.leases.filter((lease) => lease && typeof lease === "object"),
    };
  }
  if (Array.isArray(data)) {
    return { version: 1, leases: data.filter((lease) => lease && typeof lease === "object") };
  }
  throw corruptStateError(file, "expected an array or an object with a leases array");
}

function writeState(file, state) {
  const text = `${JSON.stringify(state, null, 2)}\n`;
  const tmp = `${file}.${process.pid}.${Date.now()}.${randomBytes(6).toString("hex")}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, "wx");
    writeAllSync(fd, text);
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
  let lastError = null;
  for (let attempt = 0; attempt < STATE_WRITE_RENAME_ATTEMPTS; attempt++) {
    try {
      fs.renameSync(tmp, file);
      lastError = null;
      break;
    } catch (err) {
      lastError = err;
      if (attempt + 1 < STATE_WRITE_RENAME_ATTEMPTS) sleepSync(10 * (attempt + 1));
    }
  }
  if (lastError) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    const err = new Error(
      `failed to write state file atomically (${file}): ${lastError.message || lastError}`
    );
    err.code = "STATE_WRITE_FAILED";
    err.cause = lastError;
    throw err;
  }
}

function pruneExpired(state, nowMs) {
  const before = state.leases.length;
  state.leases = state.leases.filter((lease) => {
    const expires = Date.parse(String(lease?.expiresAt || ""));
    return Number.isFinite(expires) && expires > nowMs;
  });
  return state.leases.length !== before;
}

function withLeases(fn, opts = {}) {
  const file = resolveLeasesPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  const started = Date.now();
  let token = null;
  while (token === null) {
    const candidate = randomToken();
    if (
      createLockFile(lock, {
        token: candidate,
        name: "leases-state",
        pid: process.pid,
        acquiredAt: new Date().toISOString(),
      })
    ) {
      token = candidate;
      break;
    }
    let snapshot = null;
    try {
      snapshot = readLockSnapshot(lock);
    } catch {}
    if (snapshot && isLockSnapshotStale(snapshot, STATE_LOCK_STALE_MS, Date.now())) {
      if (tryReclaimStaleLock(lock, STATE_LOCK_STALE_MS, snapshot)) continue;
    }
    if (Date.now() - started >= STATE_LOCK_TIMEOUT_MS) {
      const timeoutErr = new Error("leases state lock timeout");
      timeoutErr.code = "OPERATION_LOCK_TIMEOUT";
      throw timeoutErr;
    }
    sleepSync(STATE_LOCK_POLL_MS);
  }
  try {
    const state = readState(file);
    pruneExpired(state, nowMsFrom(opts));
    const result = fn(state);
    writeState(file, state);
    return result;
  } finally {
    releaseOwnedLock(lock, token);
  }
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function isActiveLease(lease, nowMs) {
  if (!lease || typeof lease !== "object") return false;
  const expires = Date.parse(String(lease.expiresAt || ""));
  return Number.isFinite(expires) && expires > nowMs;
}

/**
 * Acquire (or refresh) an exclusive runtime lease.
 *
 * Active leases are protected by owner + jobKey:
 *   - another conversationId never overwrites an active lease;
 *   - the same conversationId may refresh its own active lease when it has
 *     the same jobKey, or when the incoming acquire carries no jobKey
 *     (the existing jobKey marker is preserved);
 *   - a different active jobKey conflicts and returns `null`.
 *
 * Returns the saved lease record on success, or `null` on conflict.
 */
export function acquireLease(input = {}, opts = {}) {
  const resourceKey = String(input.resourceKey || "").trim();
  const worker = String(input.worker || "").trim();
  const conversationId = String(input.conversationId || "").trim();
  if (!resourceKey) throw new Error("acquireLease: resourceKey is required");
  if (!worker) throw new Error("acquireLease: worker is required");
  if (!conversationId) throw new Error("acquireLease: conversationId is required");
  const rawTtl = Number(input.ttlMs !== undefined ? input.ttlMs : opts.ttlMs);
  const ttlMs = Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : DEFAULT_TTL_MS;
  const now = nowMsFrom({ ...opts, now: input.now !== undefined ? input.now : opts.now });
  const targetId = input.targetId !== undefined && input.targetId !== null
    ? String(input.targetId).trim()
    : "";
  const sessionId = input.sessionId !== undefined && input.sessionId !== null
    ? String(input.sessionId).trim()
    : "";
  const jobKey = input.jobKey !== undefined && input.jobKey !== null
    ? String(input.jobKey).trim()
    : "";
  const explicitExpiresAt =
    typeof input.expiresAt === "string" && Number.isFinite(Date.parse(input.expiresAt))
      ? new Date(Date.parse(input.expiresAt)).toISOString()
      : "";
  const expiresAt = explicitExpiresAt || new Date(now + ttlMs).toISOString();
  const acquiredAt = new Date(now).toISOString();

  return withLeases((state) => {
    const matching = state.leases.filter((lease) => lease.resourceKey === resourceKey);
    const activeMatching = matching.filter((lease) => isActiveLease(lease, now));
    const sameOwnerActive = activeMatching.find(
      (lease) => String(lease.conversationId || "").trim() === conversationId
    );
    const conflict = activeMatching.find((lease) => {
      const leaseOwner = String(lease.conversationId || "").trim();
      if (leaseOwner !== conversationId) return true;
      if (!jobKey) return false;
      const leaseJobKey =
        lease.jobKey !== undefined && lease.jobKey !== null
          ? String(lease.jobKey).trim()
          : "";
      if (!leaseJobKey) return false;
      return leaseJobKey !== jobKey;
    });
    if (conflict) return null;
    const existingJobKey =
      sameOwnerActive &&
      sameOwnerActive.jobKey !== undefined &&
      sameOwnerActive.jobKey !== null
        ? String(sameOwnerActive.jobKey).trim()
        : "";
    const effectiveJobKey = jobKey || existingJobKey;
    const record = {
      resourceKey,
      worker,
      ...(targetId ? { targetId } : {}),
      ...(sessionId ? { sessionId } : {}),
      conversationId,
      ...(effectiveJobKey ? { jobKey: effectiveJobKey } : {}),
      acquiredAt,
      expiresAt,
    };
    const idx = state.leases.findIndex((lease) => lease.resourceKey === resourceKey);
    if (idx >= 0) state.leases[idx] = record;
    else state.leases.push(record);
    return clone(record);
  }, { ...opts, now });
}

/**
 * Release lease(s). Accepts either:
 *   releaseLease(resourceKey)
 *   releaseLease(resourceKey, conversationId)
 *   releaseLease(resourceKey, { conversationId?, jobKey? })
 *   releaseLease({ resourceKey?, conversationId?, jobKey? })
 * Returns true when at least one lease was removed.
 */
export function releaseLease(resourceKeyOrInput, opts = {}) {
  let filter = {};
  if (typeof resourceKeyOrInput === "string") {
    filter.resourceKey = resourceKeyOrInput;
  } else if (resourceKeyOrInput && typeof resourceKeyOrInput === "object") {
    filter = { ...resourceKeyOrInput };
  }
  if (typeof opts === "string") filter.conversationId = opts;
  else if (opts && typeof opts === "object") {
    if (opts.resourceKey !== undefined && filter.resourceKey === undefined) {
      filter.resourceKey = opts.resourceKey;
    }
    if (opts.conversationId !== undefined) filter.conversationId = opts.conversationId;
    if (opts.jobKey !== undefined) filter.jobKey = opts.jobKey;
  }
  const resourceKey = filter.resourceKey !== undefined ? String(filter.resourceKey || "").trim() : "";
  const conversationId =
    filter.conversationId !== undefined ? String(filter.conversationId || "").trim() : "";
  const jobKey = filter.jobKey !== undefined ? String(filter.jobKey || "").trim() : "";
  if (!resourceKey && !jobKey) return false;
  return withLeases((state) => {
    const before = state.leases.length;
    state.leases = state.leases.filter((lease) => {
      if (resourceKey && lease.resourceKey !== resourceKey) return true;
      if (conversationId && lease.conversationId !== conversationId) return true;
      if (jobKey && lease.jobKey !== jobKey) return true;
      return false;
    });
    return state.leases.length !== before;
  });
}

/** Release every lease created for a wake/worker job key. */
export function releaseByJobKey(jobKey) {
  const k = String(jobKey || "").trim();
  if (!k) return false;
  return withLeases((state) => {
    const before = state.leases.length;
    state.leases = state.leases.filter((lease) => lease.jobKey !== k);
    return state.leases.length !== before;
  });
}

/**
 * Extend every still-active lease created for a wake/worker job key.
 *
 * Only leases that currently exist and have not expired at `now` are renewed:
 * their expiresAt becomes now + ttlMs (default 30 minutes), and renewedAt /
 * heartbeatAt are recorded as ISO timestamps. Expired leases are never revived.
 * Returns the number of leases that were renewed.
 */
export function renewLeasesByJobKey(jobKey, opts = {}) {
  const key = String(jobKey || "").trim();
  const options = opts && typeof opts === "object" ? opts : {};
  if (!key) return 0;
  const rawTtl = Number(options.ttlMs);
  const ttlMs = Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : DEFAULT_TTL_MS;
  const now = nowMsFrom(options);
  const renewedAt = new Date(now).toISOString();
  const expiresAt = new Date(now + ttlMs).toISOString();
  return withLeases((state) => {
    let renewed = 0;
    for (const lease of state.leases) {
      if (!lease || typeof lease !== "object") continue;
      if (String(lease.jobKey || "").trim() !== key) continue;
      if (!isActiveLease(lease, now)) continue;
      lease.expiresAt = expiresAt;
      lease.renewedAt = renewedAt;
      lease.heartbeatAt = renewedAt;
      renewed += 1;
    }
    return renewed;
  }, { ...options, now });
}

/** Return active leases, automatically pruning expired ones from disk. */
export function listActiveLeases(opts = {}) {
  return withLeases((state) => clone(state.leases), opts);
}

/**
 * True when resourceKey is actively leased by a conversationId other than
 * ownerConversationId. Supports a single key or an array of keys.
 */
export function isLeasedByOther(resourceKey, ownerConversationId, opts = {}) {
  const keys = (Array.isArray(resourceKey) ? resourceKey : [resourceKey])
    .map((key) => String(key || "").trim())
    .filter(Boolean);
  if (!keys.length) return false;
  const owner = String(ownerConversationId || "").trim();
  const now = nowMsFrom(opts);
  const leases =
    opts && Array.isArray(opts.leases)
      ? opts.leases.filter((lease) => isActiveLease(lease, now))
      : listActiveLeases({ ...opts, now });
  return leases.some(
    (lease) =>
      lease &&
      keys.includes(String(lease.resourceKey || "")) &&
      String(lease.conversationId || "") !== owner
  );
}

/**
 * Per-view Doubao lease resource keys, ordered target-first.
 *
 * Multi-view concurrency (several `viewId` chat surfaces inside one Doubao
 * desktop client) is leased per `targetId`, with the live conversation
 * `sessionId` as a secondary pin so "continue that conversation" still routes
 * to a view even when the launcher recycles its target.
 */
export function doubaoViewLeaseKeys(targetId, sessionId) {
  const keys = [];
  const target = String(targetId || "").trim();
  const session = String(sessionId || "").trim();
  if (target) keys.push(`doubao:target:${target}`);
  if (session) keys.push(`doubao:session:${session}`);
  return keys;
}

/**
 * Operation-lock name scoped to one view/target, so dispatch and status
 * probing on View A never serialize behind View B:
 *   `viewOperationLockName("doubao-view", targetId)` -> "doubao-view:<targetId>"
 */
export function viewOperationLockName(namespace, targetId) {
  const ns =
    String(namespace || "")
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, "_") || "view";
  // Keep the id verbatim (`doubao-view:<targetId>`): withOperationLock already
  // sanitizes the lock FILENAME, so the in-memory name stays greppable.
  const id = String(targetId || "").trim() || "default";
  return `${ns}:${id}`;
}

/**
 * First active lease that pins the given Doubao view, matched by resourceKey
 * (`doubao:target:*` / `doubao:session:*`) or by the lease's targetId/sessionId
 * markers. Returns `null` when the view is free.
 */
export function findDoubaoViewLease(view, opts = {}) {
  const now = nowMsFrom(opts);
  const leases =
    opts && Array.isArray(opts.leases)
      ? opts.leases.filter((lease) => isActiveLease(lease, now))
      : listActiveLeases({ ...opts, now });
  const targetId = String((view && view.targetId) || "").trim();
  const sessionId = String((view && view.sessionId) || "").trim();
  if (!targetId && !sessionId) return null;
  const wanted = new Set(doubaoViewLeaseKeys(targetId, sessionId));
  for (const lease of leases) {
    if (!lease || typeof lease !== "object") continue;
    if (wanted.has(String(lease.resourceKey || ""))) return lease;
    const leaseTarget = String(lease.targetId || "").trim();
    const leaseSession = String(lease.sessionId || "").trim();
    if (targetId && leaseTarget === targetId) return lease;
    if (sessionId && leaseSession === sessionId) return lease;
  }
  return null;
}

/**
 * Cross-process short mutual exclusion lock (e.g. Doubao SPA route switching
 * / DOM operations). Runs fn (sync or async) while holding a lock file next to
 * leases.json and releases it in finally.
 *
 * The lock file carries a unique JSON token/owner. While held, a heartbeat
 * refreshes its mtime. A lock whose pid is alive is never considered stale;
 * stale locks (dead pid, or legacy non-JSON locks past staleMs) are only
 * reclaimed via compare-and-delete under a reclaim mutex. Waiting past
 * timeoutMs throws OPERATION_LOCK_TIMEOUT and never deletes a live lock.
 */
export async function withOperationLock(lockName, fn, opts = {}) {
  if (typeof fn !== "function") {
    throw new TypeError("withOperationLock(lockName, fn): fn must be a function");
  }
  const name = String(lockName || "default").trim() || "default";
  const file = resolveLeasesPath();
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const safe = name.replace(/[^a-zA-Z0-9._-]+/g, "_");
  const lockFile = path.join(dir, `.${safe}.op.lock`);
  const timeoutMs =
    opts && Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) >= 0
      ? Number(opts.timeoutMs)
      : 15000;
  const staleMs =
    opts && Number.isFinite(Number(opts.staleMs)) && Number(opts.staleMs) > 0
      ? Number(opts.staleMs)
      : 30000;
  const pollMs =
    opts && Number.isFinite(Number(opts.pollMs)) && Number(opts.pollMs) > 0
      ? Number(opts.pollMs)
      : 25;
  const heartbeatMs = Math.max(10, Math.min(Math.floor(staleMs / 3), 5000));
  const started = Date.now();
  const token = randomToken();
  const payload = {
    token,
    name,
    pid: process.pid,
    acquiredAt: new Date().toISOString(),
  };
  let acquired = false;
  while (!acquired) {
    if (createLockFile(lockFile, payload)) {
      acquired = true;
      break;
    }
    let snapshot = null;
    try {
      snapshot = readLockSnapshot(lockFile);
    } catch {}
    if (snapshot && isLockSnapshotStale(snapshot, staleMs, Date.now())) {
      if (tryReclaimStaleLock(lockFile, staleMs, snapshot)) continue;
    }
    if (Date.now() - started >= timeoutMs) {
      const timeoutErr = new Error(`operation lock timeout: ${name}`);
      timeoutErr.code = "OPERATION_LOCK_TIMEOUT";
      throw timeoutErr;
    }
    await delay(pollMs);
  }
  const heartbeat = setInterval(() => {
    try {
      const snapshot = readLockSnapshot(lockFile);
      if (!snapshot || snapshot.token !== token) {
        clearInterval(heartbeat);
        return;
      }
      const now = new Date();
      fs.utimesSync(lockFile, now, now);
    } catch {
      // Transient read/utimes failure: keep trying; ownership is re-checked
      // on every tick and again when releasing.
    }
  }, heartbeatMs);
  if (heartbeat && typeof heartbeat.unref === "function") heartbeat.unref();
  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    releaseOwnedLock(lockFile, token);
  }
}

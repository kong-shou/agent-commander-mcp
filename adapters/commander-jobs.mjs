import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Persistent wake-monitor jobs for agent-commander (v1.6.3).
 *
 * When worker_send arms a completion wake (wake.armed=true), a compact pending
 * record is stored here so an MCP server restart can re-attach the wake
 * monitor instead of losing the completion notification. Finished/observed/
 * expired records are marked terminal and pruned to prevent unbounded growth.
 *
 * Multi-process restore safety (P1-14): every pending record carries a lease
 * (ownerInstanceId / ownerPid / claimedAt / heartbeatAt / claimExpiresAt).
 * `jobsClaim` is the atomic take-over used by `restorePendingJobs`, and wake
 * ticks refresh the lease through `jobsHeartbeat` / `jobsTouch`. A claim held
 * by a live process is protected until it expires; a claim whose owner pid is
 * gone can be taken over immediately (crash recovery).
 *
 * Path: ~/.gemini/antigravity-commander/jobs.json
 * Override: AGENT_COMMANDER_JOBS
 * NOTE: plugin/lib/commander-jobs.mjs is a generated copy of this file
 * (see scripts/install-antigravity-plugin.mjs).
 */

const MAX_JOBS = 100;
const MAX_FINISHED_KEEP = 30;
const FINISHED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_CLAIM_TTL_MS = 60 * 1000;
const LOCK_STALE_MS = 5000;
const LOCK_TIMEOUT_MS = 8000;
const LOCK_POLL_MS = 25;
const RENAME_ATTEMPTS = 5;

/** Stable per-process instance id stored as the owner of claimed jobs. */
const INSTANCE_ID = `${process.pid}-${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;

export function getJobsInstanceId() {
  return INSTANCE_ID;
}

export function resolveJobsPath(env = process.env) {
  const override = env && env.AGENT_COMMANDER_JOBS;
  if (typeof override === "string" && override.trim()) return override.trim();
  return path.join(os.homedir(), ".gemini", "antigravity-commander", "jobs.json");
}

function emptyState() {
  return { version: 1, jobs: [] };
}

function randomToken() {
  return randomBytes(12).toString("hex");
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

function readLockFile(lock) {
  let stat;
  try {
    stat = fs.statSync(lock);
  } catch {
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
 * Reclaim only when old AND provably abandoned:
 *   - legacy non-JSON lock: mtime older than staleMs;
 *   - JSON token lock: owner pid dead AND mtime older than staleMs.
 */
function isLockStale(lock, staleMs) {
  const info = readLockFile(lock);
  if (!info) return false;
  if (Date.now() - info.stat.mtimeMs <= staleMs) return false;
  if (!info.parsed) return true;
  if (info.parsed.pid === undefined || info.parsed.pid === null) return false;
  return !isPidAlive(info.parsed.pid);
}

function writeLockPayload(fd, name, token) {
  const payload = JSON.stringify({
    name,
    token,
    pid: process.pid,
    acquiredAt: new Date().toISOString(),
  });
  fs.writeSync(fd, payload);
  fs.fsyncSync(fd);
}

function tryAcquireReclaimMutex(reclaimLock, staleMs) {
  const token = randomToken();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(reclaimLock, "wx");
      try {
        writeLockPayload(fd, "reclaim", token);
      } finally {
        try {
          fs.closeSync(fd);
        } catch {}
      }
      return token;
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
      if (attempt === 0 && isLockStale(reclaimLock, staleMs)) {
        try {
          fs.unlinkSync(reclaimLock);
        } catch {}
        continue;
      }
      return null;
    }
  }
  return null;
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
 * Acquire `${file}.lock` with a unique token; stale reclaim goes through the
 * `${lock}.reclaim` mutex and re-checks before unlink. Timeout throws without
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
      fs.writeSync(fd, JSON.stringify({ name, token, pid: process.pid, acquiredAt: new Date().toISOString() }));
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
    if (info && info.parsed && info.parsed.token === handle.token) {
      fs.unlinkSync(handle.lock);
    }
  } catch {}
}

function corruptStateError(file, reason, cause) {
  const backup = `${file}.corrupt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.bak`;
  let backupError = null;
  try {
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
  if (!data || typeof data !== "object" || Array.isArray(data) || !Array.isArray(data.jobs)) {
    throw corruptStateError(file, "invalid structure: expected an object with a jobs array");
  }
  return { version: 1, jobs: data.jobs.filter((j) => j && typeof j === "object") };
}

/**
 * Atomic write: single write to the tmp fd -> fsync -> rename with bounded
 * retries. No in-place fallback; on failure the tmp file is removed and the
 * error propagates, leaving the previous state file untouched.
 */
function writeState(file, state) {
  const text = `${JSON.stringify(state, null, 2)}\n`;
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

function withJobs(fn, opts = {}) {
  const file = resolveJobsPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const handle = acquireLock(`${file}.lock`, "jobs", opts);
  try {
    const state = readState(file);
    const result = fn(state);
    writeState(file, state);
    return result;
  } finally {
    releaseLock(handle);
  }
}

function isTerminal(job) {
  return Boolean(job && job.state && job.state !== "pending");
}

function isPendingJob(job) {
  return Boolean(job) && (!job.state || job.state === "pending");
}

function prune(state) {
  const now = Date.now();
  let jobs = state.jobs.filter((job) => {
    if (!isTerminal(job)) return true;
    const stamp = Date.parse(job.finishedAt || job.updatedAt || job.createdAt || "");
    if (!Number.isFinite(stamp)) return false;
    return now - stamp <= FINISHED_TTL_MS;
  });
  const pending = jobs.filter((job) => !isTerminal(job));
  let finished = jobs
    .filter(isTerminal)
    .sort((a, b) => {
      const ta = Date.parse(a.finishedAt || a.updatedAt || a.createdAt || "") || 0;
      const tb = Date.parse(b.finishedAt || b.updatedAt || b.createdAt || "") || 0;
      return tb - ta;
    })
    .slice(0, MAX_FINISHED_KEEP);
  const keptPending = pending.slice(-MAX_JOBS);
  finished = finished.slice(0, Math.max(0, MAX_JOBS - keptPending.length));
  jobs = [...keptPending, ...finished];
  state.jobs = jobs;
}

/** Clear delivery-lease fields (after terminal mark or explicit release). */
function clearClaim(job) {
  delete job.ownerInstanceId;
  delete job.ownerPid;
  delete job.claimedAt;
  delete job.heartbeatAt;
  delete job.claimExpiresAt;
}

export function jobsList() {
  return clone(readState(resolveJobsPath()).jobs);
}

export function jobsPending() {
  return jobsList().filter((job) => !job.state || job.state === "pending");
}

export function jobsGet(key) {
  const k = String(key || "");
  if (!k) return null;
  return jobsList().find((job) => job.key === k) || null;
}

/** Insert or update a pending wake-monitor record (keyed by `key`). */
export function jobsUpsert(input = {}) {
  const key = String(input.key || "").trim();
  if (!key) return null;
  return withJobs((state) => {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const idx = state.jobs.findIndex((job) => job.key === key);
    const existing = idx >= 0 ? state.jobs[idx] : null;
    const record = {
      ...(existing || {}),
      ...clone(input),
      key,
      createdAt: input.createdAt || existing?.createdAt || nowIso,
      state: "pending",
      updatedAt: nowIso,
      finishedAt: null,
    };
    const continues = Number(record.toolLimitContinues);
    record.toolLimitContinues =
      Number.isFinite(continues) && continues > 0 ? Math.floor(continues) : 0;
    record.lastToolLimitTail =
      typeof record.lastToolLimitTail === "string" ? record.lastToolLimitTail : "";
    delete record.reason;
    delete record.claimTtlMs;
    // Every upsert is produced by this process, so it becomes the fresh owner
    // of the pending record and gets a full claim window.
    const requestedOwner =
      typeof input.ownerInstanceId === "string" ? input.ownerInstanceId.trim() : "";
    record.ownerInstanceId = requestedOwner || INSTANCE_ID;
    record.ownerPid = process.pid;
    record.claimedAt = nowIso;
    record.heartbeatAt = nowIso;
    const ttlRaw = Number(input.claimTtlMs);
    const claimTtl = Number.isFinite(ttlRaw) && ttlRaw > 0 ? ttlRaw : DEFAULT_CLAIM_TTL_MS;
    record.claimExpiresAt = new Date(nowMs + claimTtl).toISOString();
    if (idx >= 0) state.jobs[idx] = record;
    else state.jobs.push(record);
    prune(state);
    const saved = state.jobs.find((job) => job.key === key) || record;
    return clone(saved);
  });
}

/**
 * Atomically claim (or renew) a pending job for `ownerInstanceId`.
 *
 * Returns `{ claimed: true, job }` on success. Failures:
 *   { claimed: false, reason: "not_found" }
 *   { claimed: false, reason: "not_pending", job }
 *   { claimed: false, reason: "claimed_by_other", owner, job }
 *
 * Another owner is only blocked while its claim has not expired AND its
 * ownerPid is still alive. A dead ownerPid is immediately recoverable.
 * The same owner always renews successfully.
 */
export function jobsClaim(key, ownerInstanceId = getJobsInstanceId(), opts = {}) {
  const k = String(key || "");
  if (!k) return { claimed: false, reason: "not_found" };
  const owner = String(ownerInstanceId || "").trim() || INSTANCE_ID;
  const now = nowMsFrom(opts);
  const ttl = claimTtlFrom(opts);
  const nowIso = new Date(now).toISOString();
  const pid = opts.pid ?? process.pid;
  return withJobs((state) => {
    const job = state.jobs.find((item) => item && item.key === k);
    if (!job) return { claimed: false, reason: "not_found" };
    if (job.state && job.state !== "pending") {
      return { claimed: false, reason: "not_pending", job: clone(job) };
    }
    const existingOwner = job.ownerInstanceId ? String(job.ownerInstanceId) : "";
    if (existingOwner && existingOwner !== owner) {
      const expires = Date.parse(String(job.claimExpiresAt || ""));
      const unexpired = Number.isFinite(expires) && expires > now;
      if (unexpired && isPidAlive(job.ownerPid)) {
        return {
          claimed: false,
          reason: "claimed_by_other",
          owner: existingOwner,
          job: clone(job),
        };
      }
    }
    job.ownerInstanceId = owner;
    job.ownerPid = pid;
    job.claimedAt = nowIso;
    job.heartbeatAt = nowIso;
    job.claimExpiresAt = new Date(now + ttl).toISOString();
    return { claimed: true, job: clone(job) };
  }, lockOptsFrom(opts));
}

/** Renew every pending job owned by `ownerInstanceId`. */
export function jobsHeartbeat(ownerInstanceId = getJobsInstanceId(), opts = {}) {
  const owner = String(ownerInstanceId || "").trim() || INSTANCE_ID;
  const now = nowMsFrom(opts);
  const ttl = claimTtlFrom(opts);
  const nowIso = new Date(now).toISOString();
  const expiresIso = new Date(now + ttl).toISOString();
  return withJobs((state) => {
    const keys = [];
    for (const job of state.jobs) {
      if (!job || !isPendingJob(job)) continue;
      if (String(job.ownerInstanceId || "") !== owner) continue;
      job.heartbeatAt = nowIso;
      job.claimExpiresAt = expiresIso;
      keys.push(job.key);
    }
    return { updated: keys.length, keys };
  }, lockOptsFrom(opts));
}

/** Renew one pending job owned by `ownerInstanceId` (wake tick heartbeat). */
export function jobsTouch(key, ownerInstanceId = getJobsInstanceId(), opts = {}) {
  const k = String(key || "");
  if (!k) return null;
  const owner = String(ownerInstanceId || "").trim() || INSTANCE_ID;
  const now = nowMsFrom(opts);
  const ttl = claimTtlFrom(opts);
  const nowIso = new Date(now).toISOString();
  const expiresIso = new Date(now + ttl).toISOString();
  return withJobs((state) => {
    const job = state.jobs.find((item) => item && item.key === k);
    if (!job || !isPendingJob(job)) return null;
    if (String(job.ownerInstanceId || "") !== owner) return null;
    job.heartbeatAt = nowIso;
    job.claimExpiresAt = expiresIso;
    return clone(job);
  }, lockOptsFrom(opts));
}

/** Drop the claim fields when `ownerInstanceId` currently owns the job. */
export function jobsReleaseClaim(key, ownerInstanceId = getJobsInstanceId()) {
  const k = String(key || "");
  if (!k) return false;
  const owner = String(ownerInstanceId || "").trim() || INSTANCE_ID;
  return withJobs((state) => {
    const job = state.jobs.find((item) => item && item.key === k);
    if (!job) return false;
    if (String(job.ownerInstanceId || "") !== owner) return false;
    clearClaim(job);
    return true;
  });
}

/** Patch a job by key; marking it non-pending stamps finishedAt and clears its claim. */
export function jobsMark(key, patch = {}, opts = {}) {
  const k = String(key || "");
  if (!k) return null;
  return withJobs((state) => {
    const job = state.jobs.find((item) => item.key === k);
    if (!job) return null;
    const nowIso = new Date(nowMsFrom(opts)).toISOString();
    for (const [field, value] of Object.entries(patch || {})) {
      if (value !== undefined) job[field] = clone(value);
    }
    if (job.state && job.state !== "pending") {
      if (!job.finishedAt) job.finishedAt = nowIso;
      clearClaim(job);
    } else if (job.state === "pending") {
      job.finishedAt = null;
    }
    job.updatedAt = nowIso;
    prune(state);
    return clone(state.jobs.find((item) => item.key === k) || job);
  }, lockOptsFrom(opts));
}

export function jobsRemove(key) {
  const k = String(key || "");
  if (!k) return false;
  return withJobs((state) => {
    const before = state.jobs.length;
    state.jobs = state.jobs.filter((job) => job.key !== k);
    return state.jobs.length !== before;
  });
}

/** Force-prune finished records (7-day TTL, recent-keep cap, 100 total cap). */
export function jobsPrune() {
  return withJobs((state) => {
    const before = state.jobs.length;
    prune(state);
    return { before, after: state.jobs.length };
  });
}

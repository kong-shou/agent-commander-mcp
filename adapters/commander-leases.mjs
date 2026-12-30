import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

function readState(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (data && Array.isArray(data.leases)) {
      return {
        version: 1,
        leases: data.leases.filter((lease) => lease && typeof lease === "object"),
      };
    }
    if (Array.isArray(data)) {
      return { version: 1, leases: data.filter((lease) => lease && typeof lease === "object") };
    }
  } catch {}
  return emptyState();
}

function writeState(file, state) {
  const text = `${JSON.stringify(state, null, 2)}\n`;
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  try {
    fs.renameSync(tmp, file);
  } catch {
    try {
      fs.writeFileSync(file, text, "utf8");
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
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
  try {
    const state = readState(file);
    pruneExpired(state, nowMsFrom(opts));
    const result = fn(state);
    writeState(file, state);
    return result;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      fs.unlinkSync(lock);
    } catch {}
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
 * Cross-process short mutual exclusion lock (e.g. Doubao SPA route switching
 * / DOM operations). Runs fn (sync or async) while holding a lock file next to
 * leases.json, releases it in finally, and recovers locks older than staleMs.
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
  const started = Date.now();
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockFile, "wx");
      try {
        fs.writeSync(
          fd,
          JSON.stringify({ name, pid: process.pid, acquiredAt: new Date().toISOString() })
        );
      } catch {}
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
      try {
        const stat = fs.statSync(lockFile);
        if (Date.now() - stat.mtimeMs > staleMs) {
          try {
            fs.unlinkSync(lockFile);
          } catch {}
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() - started >= timeoutMs) {
        const timeoutErr = new Error(`operation lock timeout: ${name}`);
        timeoutErr.code = "OPERATION_LOCK_TIMEOUT";
        throw timeoutErr;
      }
      await delay(pollMs);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      fs.unlinkSync(lockFile);
    } catch {}
  }
}

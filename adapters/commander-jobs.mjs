import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Persistent wake-monitor jobs for agent-commander (v1.6.3).
 *
 * When worker_send arms a completion wake (wake.armed=true), a compact pending
 * record is stored here so an MCP server restart can re-attach the wake
 * monitor instead of losing the completion notification. Finished/observed/
 * expired records are marked terminal and pruned to prevent unbounded growth.
 *
 * Path: ~/.gemini/antigravity-commander/jobs.json
 * Override: AGENT_COMMANDER_JOBS
 * NOTE: plugin/lib/commander-jobs.mjs is a generated copy of this file
 * (see scripts/install-antigravity-plugin.mjs).
 */

const MAX_JOBS = 100;
const MAX_FINISHED_KEEP = 30;
const FINISHED_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function resolveJobsPath(env = process.env) {
  const override = env && env.AGENT_COMMANDER_JOBS;
  if (typeof override === "string" && override.trim()) return override.trim();
  return path.join(os.homedir(), ".gemini", "antigravity-commander", "jobs.json");
}

function emptyState() {
  return { version: 1, jobs: [] };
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

function readState(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (data && Array.isArray(data.jobs)) {
      return { version: 1, jobs: data.jobs.filter((j) => j && typeof j === "object") };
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

function withJobs(fn) {
  const file = resolveJobsPath();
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

function isTerminal(job) {
  return Boolean(job && job.state && job.state !== "pending");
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
    const nowIso = new Date().toISOString();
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
    if (idx >= 0) state.jobs[idx] = record;
    else state.jobs.push(record);
    prune(state);
    const saved = state.jobs.find((job) => job.key === key) || record;
    return clone(saved);
  });
}

/** Patch a job by key; marking it non-pending stamps finishedAt. */
export function jobsMark(key, patch = {}) {
  const k = String(key || "");
  if (!k) return null;
  return withJobs((state) => {
    const job = state.jobs.find((item) => item.key === k);
    if (!job) return null;
    const nowIso = new Date().toISOString();
    for (const [field, value] of Object.entries(patch || {})) {
      if (value !== undefined) job[field] = clone(value);
    }
    if (job.state && job.state !== "pending") {
      if (!job.finishedAt) job.finishedAt = nowIso;
    } else if (job.state === "pending") {
      job.finishedAt = null;
    }
    job.updatedAt = nowIso;
    prune(state);
    return clone(state.jobs.find((item) => item.key === k) || job);
  });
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

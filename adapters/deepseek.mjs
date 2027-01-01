import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { loadConfig } from "./commander-config.mjs";

const DEFAULT_DSH_CWD = "D:\\dsh-work\\小鲸鱼2号";
const BRIDGE_GRACE_MS = 8000;
const BRIDGE_CACHE_MS = 2500;
const BRIDGE_FAILURE_BACKOFF_BASE_MS = 250;
const BRIDGE_FAILURE_BACKOFF_MAX_MS = 8000;

function resolveCommand(cmd) {
  try {
    const out = execFileSync(process.platform === "win32" ? "where.exe" : "which", [cmd], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const list = out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (process.platform === "win32") {
      return (
        list.find((p) => /\.exe$/i.test(p)) ||
        list.find((p) => /\.(cmd|bat)$/i.test(p)) ||
        list.find((p) => /\.ps1$/i.test(p)) ||
        list[0] ||
        null
      );
    }
    return list[0] || null;
  } catch {
    return null;
  }
}

function appendTail(prev, chunk, maxLen = 4000) {
  const next = prev + chunk;
  return next.length > maxLen ? next.slice(-maxLen) : next;
}

export function normalizeWorkspaceCompare(value) {
  let s = String(value || "").trim();
  if (!s) return "";
  const windowsLike = /^[A-Za-z]:[\\/]/.test(s) || s.includes("\\");
  s = s.replace(/\\/g, "/").replace(/\/+$/, "");
  if (windowsLike) s = s.toLowerCase();
  return s;
}

function looksLikeLocalWorkspacePath(value) {
  const s = String(value || "").trim();
  if (!s) return false;
  return (
    /^[A-Za-z]:[\\/]/.test(s) ||
    s.startsWith("\\\\") ||
    s.startsWith("/") ||
    s.includes("\\") ||
    (s.includes("/") && !/\s/.test(s))
  );
}

/**
 * Resolves the model spec, allowing the shorthand `provider/model` in `model`
 * when `provider` is omitted (e.g. "opencode-go/deepseek-v4.1-flash").
 */
export function resolveModelSpec(args = {}) {
  let provider = typeof args.provider === "string" ? args.provider.trim() : "";
  let model = typeof args.model === "string" ? args.model.trim() : "";
  if (model && model.includes("/") && !provider) {
    const idx = model.indexOf("/");
    const p = model.slice(0, idx).trim();
    const m = model.slice(idx + 1).trim();
    if (p && m) {
      provider = p;
      model = m;
    }
  }
  return { provider: provider || null, model: model || null };
}

/** Canonicalize DSH permission preset aliases. */
export function normalizePermission(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  const key = raw.toLowerCase();
  switch (key) {
    case "full":
    case "all":
    case "完全权限":
    case "danger-full-access":
      return "danger-full-access";
    case "workspace":
    case "workspace-write":
      return "workspace-write";
    case "readonly":
    case "read-only":
      return "read-only";
    case "auto":
      return "auto";
    case "default":
      return "default";
    default:
      return key;
  }
}

function readDeepSeekConfig() {
  try {
    const cfg = loadConfig();
    const ds = cfg?.workers?.deepseek;
    return ds && typeof ds === "object" ? ds : {};
  } catch {
    return {};
  }
}

function resolveConfiguredDefaultCwd() {
  const ds = readDeepSeekConfig();
  if (typeof ds.defaultCwd === "string" && ds.defaultCwd.trim()) return ds.defaultCwd.trim();
  return "";
}

/**
 * New-session permission precedence:
 *   args.permission -> DSH_DEFAULT_PERMISSION -> cfg.workers.deepseek.defaultPermission -> danger-full-access
 */
export function resolveNewSessionPermission(args = {}) {
  const explicit =
    args.permission !== undefined && args.permission !== null && String(args.permission).trim() !== ""
      ? args.permission
      : null;
  if (explicit !== null) return normalizePermission(explicit);
  const envPermission =
    process.env.DSH_DEFAULT_PERMISSION !== undefined &&
    String(process.env.DSH_DEFAULT_PERMISSION).trim() !== ""
      ? process.env.DSH_DEFAULT_PERMISSION
      : null;
  if (envPermission !== null) return normalizePermission(envPermission);
  const ds = readDeepSeekConfig();
  if (typeof ds.defaultPermission === "string" && ds.defaultPermission.trim()) {
    return normalizePermission(ds.defaultPermission);
  }
  return "danger-full-access";
}

function commandResultText(payload) {
  if (payload === null || payload === undefined) return "";
  if (typeof payload === "string") return payload;
  if (typeof payload !== "object") return String(payload);
  if (typeof payload.text === "string") return payload.text;
  if (typeof payload.message === "string") return payload.message;
  if (typeof payload.output === "string") return payload.output;
  if (typeof payload.content === "string") return payload.content;
  if (Array.isArray(payload.content)) {
    return payload.content.map((c) => (typeof c === "string" ? c : c?.text || "")).join("\n");
  }
  if (payload.result !== undefined) return commandResultText(payload.result);
  if (payload.data !== undefined) return commandResultText(payload.data);
  return "";
}

/** Parse text output of the `/permission` slash command. */
export function parsePermissionText(text) {
  const raw = String(text || "");
  let current = null;
  const patterns = [
    /current\s+preset(?:\s+is)?\s*[:：=]?\s*([A-Za-z0-9_-]+)/i,
    /current\s*[:：=]\s*([A-Za-z0-9_-]+)/i,
    /(?:当前预设|当前权限|预设|权限)[^\n:：=]*[:：=]\s*([A-Za-z0-9_-]+)/i,
    /(?:preset|permission)\s*[:：=]\s*([A-Za-z0-9_-]+)/i,
  ];
  for (const re of patterns) {
    const match = raw.match(re);
    if (match) {
      current = normalizePermission(match[1]);
      break;
    }
  }
  let options = [];
  const available = raw.match(/(?:available|可选|选项)\s*[:：]\s*([^)\]\n]+)/i);
  if (available) {
    options = available[1]
      .split(/[,，|/\s]+/)
      .map((s) => normalizePermission(s.trim()))
      .filter(Boolean);
  }
  if (!options.length) {
    const paren = raw.match(/\(([^)]+)\)/);
    if (paren && /read-only|workspace-write|danger-full-access|auto/i.test(paren[1])) {
      options = paren[1]
        .split(/[,，|/\s]+/)
        .map((s) => normalizePermission(s.trim()))
        .filter(Boolean);
    }
  }
  options = [...new Set(options)];
  let defaultPreset = null;
  const def = raw.match(/default(?:\s+preset)?\s*[:：=]\s*([A-Za-z0-9_-]+)/i);
  if (def) defaultPreset = normalizePermission(def[1]);
  return { current, options, defaultPreset };
}

/** Formats a model object as "provider/model (effort)" / a model id string. */
export function formatModelString(model) {
  if (model === null || model === undefined) return null;
  if (typeof model === "string") return model;
  if (typeof model !== "object") return String(model);
  const provider = model.provider || model.providerId || "";
  const id = model.model || model.modelId || model.id || "";
  let text = provider && id ? `${provider}/${id}` : id || provider || "";
  if (!text) return null;
  if (model.reasoningEffort) text += ` (${model.reasoningEffort})`;
  return text;
}

export function formatModelRef(ref) {
  if (ref === null || ref === undefined) return null;
  if (typeof ref === "string") return ref;
  if (typeof ref !== "object") return String(ref);
  const provider = ref.provider || ref.providerId || "";
  const id = ref.model || ref.modelId || ref.id || "";
  if (provider && id) return `${provider}/${id}`;
  return id || provider || null;
}

/**
 * Parse a model selection from either a string ("provider/model (effort)")
 * or an object ({ provider|providerId, model|modelId, reasoningEffort }).
 */
export function parseModelSelection(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    let s = value.trim();
    if (!s) return null;
    let reasoningEffort = null;
    const pm = s.match(/^(.*?)\s*\(([^()]*)\)\s*$/);
    if (pm && pm[1].trim()) {
      s = pm[1].trim();
      reasoningEffort = pm[2].trim() || null;
    }
    const slash = s.indexOf("/");
    if (slash > 0) {
      const provider = s.slice(0, slash).trim();
      const model = s.slice(slash + 1).trim();
      if (provider && model) {
        return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
      }
    }
    return { provider: null, model: s, ...(reasoningEffort ? { reasoningEffort } : {}) };
  }
  if (typeof value !== "object") return null;
  if (
    value.selected !== undefined &&
    value.provider === undefined &&
    value.providerId === undefined &&
    value.model === undefined &&
    value.modelId === undefined
  ) {
    return parseModelSelection(value.selected);
  }
  const rawProvider = value.provider ?? value.providerId ?? value.providerID ?? null;
  const rawModel = value.model ?? value.modelId ?? value.modelID ?? value.id ?? null;
  if (rawProvider === null && rawModel === null) return null;
  const rawEffort = value.reasoningEffort ?? value.reasoning_effort ?? value.effort ?? null;
  const provider = rawProvider !== null && rawProvider !== undefined ? String(rawProvider).trim() : null;
  const model = rawModel !== null && rawModel !== undefined ? String(rawModel).trim() : null;
  const effort = rawEffort !== null && rawEffort !== undefined ? String(rawEffort).trim() : "";
  return {
    provider: provider || null,
    model: model || null,
    ...(effort ? { reasoningEffort: effort } : {}),
  };
}

function modelSelectionMatches(actual, want) {
  if (!actual || !actual.provider || !actual.model) return false;
  if (actual.provider !== want.provider || actual.model !== want.model) return false;
  if (want.reasoningEffort && String(actual.reasoningEffort || "") !== String(want.reasoningEffort)) {
    return false;
  }
  return true;
}

function formatWantModel(want) {
  return `${want.provider}/${want.model}${want.reasoningEffort ? ` (${want.reasoningEffort})` : ""}`;
}

export function formatModelEntry(entry) {
  if (typeof entry === "string") return entry;
  if (!entry || typeof entry !== "object") return "";
  const id = String(entry.id || entry.model || entry.modelId || "");
  if (!id) return "";
  const efforts = Array.isArray(entry.reasoning?.efforts)
    ? entry.reasoning.efforts.map((e) => (typeof e === "string" ? e : e?.id)).filter(Boolean)
    : Array.isArray(entry.reasoningEfforts)
    ? entry.reasoningEfforts.map((e) => (typeof e === "string" ? e : e?.id)).filter(Boolean)
    : [];
  return efforts.length ? `${id} [${efforts.join("|")}]` : id;
}

function parseLimit(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function compactDeepSeekWorkspaces(data, opts = {}) {
  const list = Array.isArray(data?.workspaces) ? data.workspaces : Array.isArray(data) ? data : [];
  const limit = parseLimit(opts.limit);
  const sliced = limit ? list.slice(0, limit) : list;
  if (opts.verbose === true) {
    return { ...(data && typeof data === "object" ? data : {}), workspaces: sliced };
  }
  return {
    ok: data?.ok !== false,
    ...(data?.ready === false ? { ready: false } : {}),
    ...(data?.error ? { error: String(data.error) } : {}),
    workspaces: sliced.map((w) => {
      const ids = Array.isArray(w.sessionIds)
        ? w.sessionIds
        : Array.isArray(w.sessions)
        ? w.sessions
        : [];
      const count = typeof w.sessions === "number" ? w.sessions : ids.length;
      const recent = Array.isArray(w.recent) ? w.recent.slice(0, 3) : ids.slice(0, 3);
      return {
        id: String(w.id ?? ""),
        title: String(w.title ?? ""),
        path: String(w.path ?? ""),
        sessions: count,
        recent,
      };
    }),
  };
}

export function compactDeepSeekModels(data, opts = {}) {
  const limit = parseLimit(opts.limit);
  if (opts.verbose === true) {
    if (!limit || !data || !Array.isArray(data.groups)) return data;
    return {
      ...data,
      groups: data.groups.map((g) => ({
        ...g,
        models: Array.isArray(g.models) ? g.models.slice(0, limit) : g.models,
      })),
    };
  }
  const groupsRaw = Array.isArray(data?.groups) ? data.groups : [];
  const groups = groupsRaw.map((g) => {
    let models = Array.isArray(g.models) ? g.models : [];
    if (limit) models = models.slice(0, limit);
    return {
      id: String(g.id ?? ""),
      models: models.map(formatModelEntry).filter(Boolean),
    };
  });
  return {
    ok: data?.ok !== false,
    default: formatModelRef(data?.default),
    selected: formatModelRef(data?.selected || data?.default),
    groups,
    ...(Array.isArray(data?.failures) && data.failures.length
      ? {
          failures: data.failures.map((f) => ({
            id: String(f?.id ?? ""),
            message: String(f?.message ?? "").slice(0, 120),
          })),
        }
      : {}),
  };
}

export function compactDeepSeekCommands(data, opts = {}) {
  const limit = parseLimit(opts.limit);
  if (opts.verbose === true) {
    if (!limit) return data;
    return {
      ...data,
      commands: Array.isArray(data?.commands) ? data.commands.slice(0, limit) : data?.commands,
      skills: Array.isArray(data?.skills) ? data.skills.slice(0, limit) : data?.skills,
    };
  }
  let commands = Array.isArray(data?.commands) ? data.commands : [];
  let skills = Array.isArray(data?.skills) ? data.skills : [];
  if (limit) {
    commands = commands.slice(0, limit);
    skills = skills.slice(0, limit);
  }
  const trimDesc = (s) => String(s || "").replace(/\s+/g, " ").trim().slice(0, 60);
  return {
    ok: data?.ok !== false,
    commands: commands.map((c) => {
      if (typeof c === "string") return c.startsWith("/") ? c : `/${c}`;
      const name = String(c?.name || "").replace(/^\//, "");
      const desc = trimDesc(c?.description || c?.desc || "");
      return desc ? `/${name}: ${desc}` : `/${name}`;
    }),
    skills: skills.map((s) => {
      if (typeof s === "string") return s;
      const name = String(s?.name || "");
      const desc = trimDesc(s?.desc || s?.description || "");
      return desc ? `${name}: ${desc}` : name;
    }),
    ...(Array.isArray(data?.warnings) && data.warnings.length ? { warnings: data.warnings } : {}),
  };
}

/** Candidate descriptor files written by the dsh-commander-bridge DSH plugin. */
function bridgeDescriptorPaths() {
  const out = [];
  if (process.env.AGENT_COMMANDER_DSH_BRIDGE_FILE) out.push(process.env.AGENT_COMMANDER_DSH_BRIDGE_FILE);
  if (process.env.DSH_HOME) out.push(path.join(process.env.DSH_HOME, "commander-bridge.json"));
  out.push(path.join(os.homedir(), ".dsh", "commander-bridge.json"));
  out.push("D:\\dsh-work\\dsh-home\\commander-bridge.json");
  return [...new Set(out)];
}

async function probeBridge(url) {
  try {
    const res = await fetch(String(url).replace(/\/+$/, "") + "/health", { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const data = await res.json();
    if (data && data.ok && data.name === "dsh-commander-bridge") return data;
  } catch {}
  return null;
}

async function bridgeCall(base, method, pathname, body, timeoutMs = 15000) {
  const res = await fetch(base.url + pathname, {
    method,
    headers: body !== undefined && body !== null ? { "content-type": "application/json" } : undefined,
    body: body !== undefined && body !== null ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  return { ok: res.ok, status: res.status, data };
}

async function bridgeJson(base, method, pathname, body, timeoutMs = 15000) {
  const r = await bridgeCall(base, method, pathname, body, timeoutMs);
  if (!r.data) throw new Error(`DSH bridge ${method} ${pathname} -> HTTP ${r.status} (invalid response)`);
  if (!r.ok || r.data.ok === false) {
    const err = new Error(r.data.error || r.data.message || `DSH bridge ${method} ${pathname} -> HTTP ${r.status}`);
    err.bridgeData = r.data;
    throw err;
  }
  return r.data;
}

export function createDeepSeekAdapter(deps = {}) {
  const jobs = new Map();
  let lastJobId = null;
  let seq = 1;
  const bridgeCache = { at: 0, url: null, info: null };
  const spawnImpl = typeof deps.spawn === "function" ? deps.spawn : spawn;

  function findBinary() {
    if (typeof deps.findBinary === "function") return deps.findBinary();
    if (process.env.DSH_BIN) return process.env.DSH_BIN;
    return resolveCommand("dsh");
  }

  async function findBridgeDefault(force = false) {
    const now = Date.now();
    if (!force && now - bridgeCache.at < BRIDGE_CACHE_MS) {
      return bridgeCache.url ? { url: bridgeCache.url, info: bridgeCache.info } : null;
    }
    const envUrl = process.env.AGENT_COMMANDER_DSH_BRIDGE_URL;
    if (envUrl) {
      const url = envUrl.replace(/\/+$/, "");
      const info = await probeBridge(url);
      if (info) {
        bridgeCache.at = Date.now();
        bridgeCache.url = url;
        bridgeCache.info = info;
        return { url, info };
      }
    }
    for (const file of bridgeDescriptorPaths()) {
      try {
        const info = JSON.parse(fs.readFileSync(file, "utf8"));
        if (!info?.url) continue;
        const health = await probeBridge(info.url);
        if (health) {
          bridgeCache.at = Date.now();
          bridgeCache.url = String(info.url).replace(/\/+$/, "");
          bridgeCache.info = health;
          return { url: bridgeCache.url, info: health };
        }
      } catch {}
    }
    bridgeCache.at = Date.now();
    bridgeCache.url = null;
    bridgeCache.info = null;
    return null;
  }

  async function findBridge(force = false) {
    if (typeof deps.findBridge === "function") return await deps.findBridge(force);
    return await findBridgeDefault(force);
  }

  function snapshot(job) {
    const modelText = formatModelString(job.model);
    const warnings = [...(job.warnings || [])];
    if (job.bridgeReconnecting && job.bridgeLastError) {
      warnings.push("bridge: " + job.bridgeLastError);
    }
    return {
      worker: "deepseek",
      available: true,
      mode: job.mode,
      jobId: job.id,
      ...(job.mode === "bridge" ? { sessionId: job.sessionId || job.id } : {}),
      state: job.state,
      cwd: job.cwd,
      ...(job.title ? { title: job.title } : {}),
      ...(job.workspaceId ? { workspaceId: job.workspaceId } : {}),
      ...(job.permission ? { permission: job.permission } : {}),
      ...(modelText ? { model: modelText } : {}),
      startedAt: new Date(job.startedAt).toISOString(),
      finishedAt: job.finishedAt ? new Date(job.finishedAt).toISOString() : null,
      exitCode: job.exitCode,
      stdoutTail: job.stdout.slice(-4000),
      stderrTail: job.stderr.slice(-2000),
      ...(warnings.length ? { warnings } : {}),
      ...(job.bridgeReconnecting
        ? { bridgeReconnecting: true, bridgeFailures: job.bridgeFailures || 0 }
        : {}),
    };
  }

  function finish(job, state, exitCode, stdout, stderr) {
    job.state = state;
    job.exitCode = exitCode;
    if (stdout !== undefined && stdout !== null) job.stdout = appendTail(job.stdout || "", String(stdout), 8000);
    if (stderr !== undefined && stderr !== null) job.stderr = appendTail(job.stderr || "", String(stderr), 2000);
    job.finishedAt = Date.now();
  }

  function applyBridgeState(job, st) {
    const now = Date.now();
    const startedAt = Number(job.startedAt) || 0;
    if (st && st.running) {
      job.sawRunning = true;
      job.bridgeFailures = 0;
      job.bridgeReconnecting = false;
      if (job.state !== "error" && job.state !== "cancelled") job.state = "running";
    } else if (job.state === "running") {
      const reasonRaw = String(st?.turnEndReason || "").trim().toLowerCase();
      const isCancelled = ["cancelled", "canceled", "aborted", "interrupted"].includes(reasonRaw);
      const isError = ["error", "failed", "blocked"].includes(reasonRaw);
      const lastReply =
        st?.lastReply && typeof st.lastReply === "object" ? st.lastReply : null;
      const replyAt = Number(lastReply?.at);
      const freshReply =
        Boolean(lastReply && lastReply.text) && Number.isFinite(replyAt) && replyAt >= startedAt;
      const turnEndedFresh =
        Boolean(reasonRaw) ||
        (st?.lastTurnEndAt !== undefined &&
          st?.lastTurnEndAt !== null &&
          Number(st.lastTurnEndAt) >= startedAt);
      if (isCancelled) {
        finish(
          job,
          "cancelled",
          1,
          freshReply ? lastReply.text : "",
          `DSH turn ${st?.turnEndReason || "cancelled"}`
        );
      } else if (isError) {
        finish(
          job,
          "error",
          1,
          freshReply ? lastReply.text : "",
          String(st?.error || `DSH turn ${st?.turnEndReason || "error"}`)
        );
      } else if (st && st.error) {
        finish(job, "error", 1, freshReply ? lastReply.text : "", st.error);
      } else if (job.commandResult !== null && !job.sawRunning) {
        finish(job, "idle", 0, job.commandResult || "(命令已执行)", "");
      } else if (freshReply) {
        finish(job, "idle", 0, lastReply.text, "");
      } else if (job.sawRunning && turnEndedFresh) {
        finish(job, "error", 1, "", "DSH 会话本轮没有返回有效回复（empty_reply）");
      } else if (now - job.startedAt >= BRIDGE_GRACE_MS) {
        finish(job, "error", 1, "", "DSH 会话收到任务后一直空闲（可能被权限确认或命令阻塞或回复为空）");
      }
    }
    if (st?.lastReply && typeof st.lastReply === "object" && st.lastReply.text) {
      job.liveReply = st.lastReply.text;
    }
    if (st?.model) job.model = st.model;
    const out = snapshot(job);
    if (Array.isArray(st?.pendingInput) && st.pendingInput.length) out.pendingInput = st.pendingInput;
    if (st?.error) out.error = st.error;
    return out;
  }

  async function bridgeStatus(job) {
    if (job.state !== "running") return snapshot(job);
    const now = Date.now();
    if (job.bridgeRetryAt && now < job.bridgeRetryAt) {
      return snapshot(job);
    }
    const sessionId = job.sessionId || (job.mode === "bridge" ? job.id : "");
    try {
      const base = await findBridge(Boolean(job.bridgeFailures || job.bridgeReconnecting));
      if (!base) throw new Error("DSH bridge unreachable");
      const st = await bridgeJson(
        base,
        "GET",
        `/state?sessionId=${encodeURIComponent(sessionId)}`,
        null,
        8000
      );
      job.bridgeFailures = 0;
      job.bridgeRetryAt = 0;
      job.bridgeReconnecting = false;
      job.bridgeLastError = null;
      return applyBridgeState(job, st);
    } catch (err) {
      job.bridgeFailures = (job.bridgeFailures || 0) + 1;
      const delay = Math.min(
        BRIDGE_FAILURE_BACKOFF_MAX_MS,
        BRIDGE_FAILURE_BACKOFF_BASE_MS * Math.pow(2, Math.min(job.bridgeFailures - 1, 8))
      );
      job.bridgeRetryAt = Date.now() + delay;
      job.bridgeReconnecting = true;
      job.bridgeLastError = String(err?.message || err);
      bridgeCache.at = 0;
      bridgeCache.url = null;
      bridgeCache.info = null;
      return snapshot(job);
    }
  }

  function directBridgeStatus(sessionId, st) {
    const running = Boolean(st?.running);
    const reasonRaw = String(st?.turnEndReason || "").trim().toLowerCase();
    const cancelled = ["cancelled", "canceled", "aborted", "interrupted"].includes(reasonRaw);
    const failed = ["error", "failed", "blocked"].includes(reasonRaw) || Boolean(st?.error);
    const state = running ? "running" : cancelled ? "cancelled" : failed ? "error" : "idle";
    const lastReplyText =
      typeof st?.lastReply === "string" ? st.lastReply : st?.lastReply?.text || "";
    return {
      worker: "deepseek",
      ok: true,
      available: true,
      mode: "bridge",
      jobId: sessionId,
      sessionId,
      state,
      exitCode: running ? null : state === "idle" ? 0 : 1,
      stdoutTail: lastReplyText,
      stderrTail: failed && st?.error ? String(st.error) : "",
      model: formatModelString(st?.model),
      lastReply: st?.lastReply || null,
      turnEndReason: st?.turnEndReason || null,
      requestId: st?.requestId || null,
      turnRequestId: st?.turnRequestId || null,
      ...(st?.turnId ? { turnId: st.turnId } : {}),
      lastTurnStartAt: st?.lastTurnStartAt ?? null,
      lastTurnEndAt: st?.lastTurnEndAt ?? null,
      ...(Array.isArray(st?.pendingInput) && st.pendingInput.length
        ? { pendingInput: st.pendingInput }
        : {}),
      ...(st?.error ? { error: st.error } : {}),
    };
  }

  function unknownBridgeStatus(sessionId, error, extra = {}) {
    return {
      worker: "deepseek",
      ok: false,
      available: false,
      mode: "bridge",
      jobId: sessionId,
      sessionId,
      state: "unknown",
      exitCode: null,
      stdoutTail: "",
      stderrTail: String(error || ""),
      error: String(error || "DSH bridge /state query failed"),
      ...extra,
    };
  }

  function isBridgeNotFound(result) {
    if (!result) return false;
    if (result.status === 404) return true;
    const message = String(result.data?.error || result.data?.message || "");
    return /not[\s_-]*found/i.test(message);
  }

  async function permissionGet(base, sessionId) {
    const r = await bridgeCall(
      base,
      "GET",
      `/permission?sessionId=${encodeURIComponent(sessionId)}`,
      null,
      15000
    );
    if (r.ok && r.data && r.data.ok !== false) return r.data;
    if (isBridgeNotFound(r)) {
      // Old bridge (v1.1.1/v1.1.2) has no /permission endpoint: run the built-in
      // slash command through /send and parse its text output.
      const sent = await bridgeJson(base, "POST", "/send", { sessionId, text: "/permission" }, 30000);
      const parsed = parsePermissionText(commandResultText(sent));
      return {
        ok: true,
        sessionId,
        current: parsed.current || null,
        ...(parsed.defaultPreset ? { defaultPreset: parsed.defaultPreset } : {}),
        options: parsed.options || [],
      };
    }
    if (r.data) {
      const err = new Error(r.data.error || r.data.message || `DSH bridge GET /permission -> HTTP ${r.status}`);
      err.bridgeData = r.data;
      throw err;
    }
    throw new Error(`DSH bridge GET /permission -> HTTP ${r.status}`);
  }

  async function permissionSet(base, sessionId, permission) {
    const preset = normalizePermission(permission);
    if (!preset) throw new Error("missing permission");
    const r = await bridgeCall(
      base,
      "POST",
      "/permission",
      { sessionId, permission: preset },
      15000
    );
    if (r.ok && r.data && r.data.ok !== false) {
      return {
        ok: true,
        sessionId,
        current: normalizePermission(r.data.current) || preset,
      };
    }
    if (isBridgeNotFound(r)) {
      const sent = await bridgeJson(
        base,
        "POST",
        "/send",
        { sessionId, text: `/permission ${preset}` },
        30000
      );
      const parsed = parsePermissionText(commandResultText(sent));
      return { ok: true, sessionId, current: parsed.current || preset };
    }
    if (r.data) {
      const err = new Error(r.data.error || r.data.message || `DSH bridge POST /permission -> HTTP ${r.status}`);
      err.bridgeData = r.data;
      throw err;
    }
    throw new Error(`DSH bridge POST /permission -> HTTP ${r.status}`);
  }

  return {
    name: "deepseek",
    async describe() {
      const bridge = await findBridge(false);
      const activeJobs = Array.from(jobs.values()).filter((j) => j.state === "running").length;
      if (bridge) {
        return {
          worker: "deepseek",
          kind: "dsh-bridge",
          available: true,
          mode: "desktop-bridge",
          bridgeUrl: bridge.url,
          bridgeVersion: bridge.info?.version || null,
          activeJobs,
          note: "直接调用你平时用的 DeepSeek Harness 桌面端（同一 profile/模型/插件）；每次派活新建可见 DSH 会话，支持模型/工作区/命令/子代理/权限设置（默认新会话 danger-full-access）。",
        };
      }
      const bin = findBinary();
      return {
        worker: "deepseek",
        kind: "cli-headless",
        available: Boolean(bin),
        mode: "headless-fallback",
        binary: bin,
        activeJobs,
        note: bin
          ? "未发现 DSH 桌面桥（dsh-commander-bridge 需要重启 DSH 桌面端加载）；暂时回退 dsh headless。"
          : "未发现 DSH 桌面桥，也没有 dsh CLI；安装/启动 DSH 桌面端并加载 dsh-commander-bridge。",
      };
    },
    async status(args = {}) {
      let job = null;
      if (args.jobId) {
        job = jobs.get(String(args.jobId)) || null;
      }
      if (!job && args.sessionId) {
        const sid = String(args.sessionId);
        for (const candidate of jobs.values()) {
          const owner =
            candidate.sessionId || (candidate.mode === "bridge" ? candidate.id : null);
          if (owner === sid) job = candidate;
        }
      }
      if (!job && !args.jobId && !args.sessionId && lastJobId) {
        job = jobs.get(lastJobId) || null;
      }
      if (job) {
        if (job.mode === "bridge") return await bridgeStatus(job);
        return snapshot(job);
      }
      if (args.sessionId) {
        // Direct status query for an arbitrary DSH session (e.g. a session created via dsh_control).
        const sessionId = String(args.sessionId);
        let base = null;
        try {
          base = await findBridge(false);
        } catch (err) {
          return unknownBridgeStatus(sessionId, String(err?.message || err));
        }
        if (!base) {
          return unknownBridgeStatus(sessionId, "DSH bridge unreachable");
        }
        try {
          const st = await bridgeJson(
            base,
            "GET",
            `/state?sessionId=${encodeURIComponent(sessionId)}`,
            null,
            8000
          );
          return directBridgeStatus(sessionId, st);
        } catch (err) {
          return unknownBridgeStatus(sessionId, String(err?.message || err), {
            available: true,
          });
        }
      }
      // MCP restart can leave bridgeCache empty until the first probe; probe
      // once before reporting mode so a reachable bridge is not misreported
      // as headless-fallback.
      const bridge = await findBridge(false);
      const bin = findBinary();
      return {
        worker: "deepseek",
        available: Boolean(bin) || Boolean(bridge?.url || bridgeCache.url),
        mode: bridge || bridgeCache.url ? "desktop-bridge" : "headless-fallback",
        binary: bin,
        state: "idle",
        jobCount: jobs.size,
        lastJob: null,
      };
    },
    async send(args = {}) {
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      if (!prompt) return { worker: "deepseek", ok: false, reason: "empty_prompt" };

      const bridge = await findBridge(true);
      if (bridge) {
        return await sendViaBridge(bridge, prompt, args);
      }
      const sessionId =
        args.sessionId !== undefined && args.sessionId !== null
          ? String(args.sessionId).trim()
          : "";
      if (sessionId || args.mode === "steer") {
        return {
          worker: "deepseek",
          ok: false,
          mode: "bridge",
          reason: "bridge_unavailable",
          error:
            "DSH 桌面桥不可用：带 sessionId 的续聊或 steer 任务不能回退 headless（未发送任何 prompt）",
          ...(sessionId ? { sessionId } : {}),
        };
      }
      return await sendViaCli(prompt, args);
    },
    async control(args = {}) {
      const action = String(args.action || "").trim();
      const base = await findBridge(true);
      if (!base) {
        return {
          ok: false,
          error: "bridge_unavailable",
          hint: "DSH 桌面桥未运行：确认 DeepSeek Harness 桌面端已启动且已加载 dsh-commander-bridge 插件（装好后需重启一次桌面端）。",
        };
      }
      try {
        switch (action) {
          case "health":
            return { ok: true, bridge: base.info };
          case "models": {
            const qs = args.sessionId ? `?sessionId=${encodeURIComponent(args.sessionId)}` : "";
            const data = await bridgeJson(base, "GET", `/models${qs}`, null, 20000);
            return compactDeepSeekModels(data, { verbose: args.verbose === true, limit: args.limit });
          }
          case "set_model": {
            const spec = resolveModelSpec(args);
            if (!args.sessionId || !spec.provider || !spec.model) {
              return { ok: false, error: "需要 sessionId、provider、model（model 可写 provider/model）" };
            }
            const body = { sessionId: String(args.sessionId), provider: spec.provider, model: spec.model };
            if (args.reasoningEffort) body.reasoningEffort = String(args.reasoningEffort);
            return await bridgeJson(base, "POST", "/model", body, 20000);
          }
          case "workspaces": {
            const data = await bridgeJson(base, "GET", "/workspaces");
            return compactDeepSeekWorkspaces(data, { verbose: args.verbose === true, limit: args.limit });
          }
          case "create_workspace": {
            const dir = args.path || args.cwd;
            if (!dir) return { ok: false, error: "需要 path（文件夹绝对路径）" };
            return await bridgeJson(base, "POST", "/workspace/create", { path: String(dir), ...(args.title ? { title: String(args.title) } : {}) }, 20000);
          }
          case "create_session": {
            const body = {};
            if (args.workspaceId) body.workspaceId = String(args.workspaceId);
            else if (args.cwd) body.cwd = String(args.cwd);
            else {
              const configuredCwd = resolveConfiguredDefaultCwd();
              if (configuredCwd) body.cwd = configuredCwd;
            }
            if (args.agentPreset) body.agentPreset = String(args.agentPreset);
            if (args.title) body.title = String(args.title);
            const explicitPerm =
              args.permission !== undefined && args.permission !== null && String(args.permission).trim() !== ""
                ? normalizePermission(args.permission)
                : "";
            const wantPerm = explicitPerm || resolveNewSessionPermission({});
            if (wantPerm && wantPerm !== "default") {
              body.permission = wantPerm;
            }
            const spec = resolveModelSpec(args);
            if (spec.provider && spec.model) {
              body.provider = spec.provider;
              body.model = spec.model;
              if (args.reasoningEffort) body.reasoningEffort = String(args.reasoningEffort);
            }
            const created = await bridgeJson(base, "POST", "/session/create", body, 25000);
            if (wantPerm && wantPerm !== "default" && created?.sessionId && !created.permission) {
              try {
                const applied = await permissionSet(base, String(created.sessionId), wantPerm);
                created.permission = applied.current || wantPerm;
              } catch (e) {
                created.warnings = [...(created.warnings || []), "permission: " + String(e?.message || e)];
              }
            }
            return created;
          }
          case "commands": {
            const qs = args.sessionId ? `?sessionId=${encodeURIComponent(args.sessionId)}` : "";
            const data = await bridgeJson(base, "GET", `/commands${qs}`);
            return compactDeepSeekCommands(data, { verbose: args.verbose === true, limit: args.limit });
          }
          case "run_command": {
            if (!args.sessionId) return { ok: false, error: "需要 sessionId" };
            const line = String(args.command || args.line || args.prompt || "").trim();
            if (!line.startsWith("/")) return { ok: false, error: "command 需要以 / 开头" };
            return await bridgeJson(base, "POST", "/send", { sessionId: String(args.sessionId), text: line }, 130000);
          }
          case "subagent_get":
            return await bridgeJson(base, "GET", "/subagent");
          case "subagent_set": {
            const body = {};
            if (args.enabled !== undefined) body.enabled = Boolean(args.enabled);
            if (args.maxDepth !== undefined) body.maxDepth = args.maxDepth;
            if (args.maxActiveSubagents !== undefined) body.maxActiveSubagents = args.maxActiveSubagents;
            return await bridgeJson(base, "POST", "/subagent", body, 20000);
          }
          case "abort": {
            if (!args.sessionId) return { ok: false, error: "需要 sessionId" };
            return await bridgeJson(base, "POST", "/abort", { sessionId: String(args.sessionId) });
          }
          case "permission_get": {
            if (!args.sessionId) return { ok: false, error: "需要 sessionId" };
            return await permissionGet(base, String(args.sessionId));
          }
          case "permission_set": {
            const preset = normalizePermission(args.permission);
            if (!args.sessionId || !preset) {
              return { ok: false, error: "需要 sessionId、permission（如 danger-full-access / read-only / workspace-write / auto）" };
            }
            return await permissionSet(base, String(args.sessionId), preset);
          }
          default:
            return {
              ok: false,
              error: "unknown_action",
              actions: ["health", "models", "set_model", "workspaces", "create_workspace", "create_session", "commands", "run_command", "subagent_get", "subagent_set", "abort", "permission_get", "permission_set"],
            };
        }
      } catch (err) {
        if (err?.bridgeData) return err.bridgeData;
        return { ok: false, error: String(err?.message || err) };
      }
    },
    close() {},
  };

  async function resolveBridgeWorkspace(base, args) {
    const workspaceSpec =
      typeof args.workspace === "string" && args.workspace.trim() ? args.workspace.trim() : "";
    const explicitId =
      typeof args.workspaceId === "string" && args.workspaceId.trim() ? args.workspaceId.trim() : "";
    const explicitPath =
      typeof args.workspacePath === "string" && args.workspacePath.trim() ? args.workspacePath.trim() : "";
    const explicitTitle =
      typeof args.workspaceTitle === "string" && args.workspaceTitle.trim()
        ? args.workspaceTitle.trim()
        : "";
    if (!workspaceSpec && explicitId) {
      return {
        workspaceId: explicitId,
        workspaceTitle: explicitTitle || null,
        workspacePath: explicitPath || null,
        workspaceCreated: false,
      };
    }
    if (!workspaceSpec && !explicitPath) {
      return {
        workspaceId: null,
        workspaceTitle: explicitTitle || null,
        workspacePath: null,
        workspaceCreated: false,
      };
    }

    let list = [];
    try {
      const data = await bridgeJson(base, "GET", "/workspaces");
      list = Array.isArray(data.workspaces) ? data.workspaces : [];
    } catch {}

    const key = workspaceSpec || explicitPath;
    const keyLower = key.toLowerCase();
    const keyNorm = normalizeWorkspaceCompare(key);
    const describeCandidates = (items) =>
      items
        .map((w) => `${String(w.id ?? "")}: ${String(w.title ?? "")} @ ${String(w.path ?? "")}`)
        .join("；");
    const makeAmbiguous = (what, items) => {
      const err = new Error(
        `ambiguous_workspace: ${what}匹配到 ${items.length} 个工作区，无法确定（${describeCandidates(items)}），请改用 workspaceId 或完整路径`
      );
      err.code = "ambiguous_workspace";
      err.candidates = items.map((w) => ({
        id: String(w.id ?? ""),
        title: String(w.title ?? ""),
        path: String(w.path ?? ""),
      }));
      return err;
    };
    let matches = [];
    if (workspaceSpec) {
      const byId = list.filter((w) => String(w.id) === workspaceSpec);
      if (byId.length) {
        matches = byId;
      } else {
        const byTitle = list.filter(
          (w) => String(w.title || "").trim().toLowerCase() === keyLower
        );
        if (byTitle.length) {
          matches = byTitle;
        } else {
          matches = list.filter((w) => normalizeWorkspaceCompare(w.path) === keyNorm);
        }
      }
      if (matches.length > 1) {
        throw makeAmbiguous(`workspace "${workspaceSpec}" `, matches);
      }
    } else {
      matches = list.filter((w) => normalizeWorkspaceCompare(w.path) === keyNorm);
      if (!matches.length && explicitTitle) {
        matches = list.filter(
          (w) => String(w.title || "").trim().toLowerCase() === explicitTitle.toLowerCase()
        );
      }
      if (matches.length > 1) {
        throw makeAmbiguous(`workspacePath "${explicitPath}" `, matches);
      }
    }
    const match = matches[0] || null;
    if (match) {
      return {
        workspaceId: String(match.id),
        workspaceTitle: explicitTitle || String(match.title || ""),
        workspacePath: String(match.path || ""),
        workspaceCreated: false,
      };
    }
    const shouldCreate = workspaceSpec ? looksLikeLocalWorkspacePath(key) : Boolean(explicitPath);
    if (shouldCreate) {
      const created = await bridgeJson(base, "POST", "/workspace/create", {
        path: key,
        ...(explicitTitle ? { title: explicitTitle } : {}),
      });
      const ws = created.workspace || {};
      const id = ws.id ? String(ws.id) : "";
      if (!id) throw new Error("workspace create returned no id");
      return {
        workspaceId: id,
        workspaceTitle: explicitTitle || String(ws.title || ""),
        workspacePath: String(ws.path || key),
        workspaceCreated: true,
      };
    }
    if (workspaceSpec) throw new Error(`workspace_not_found: ${workspaceSpec}`);
    return {
      workspaceId: null,
      workspaceTitle: explicitTitle || null,
      workspacePath: explicitPath || null,
      workspaceCreated: false,
    };
  }

  async function sendViaBridge(base, prompt, args) {
    const warnings = [];
    const { provider, model: modelId } = resolveModelSpec(args);
    const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : null;
    let workspaceId = typeof args.workspaceId === "string" && args.workspaceId.trim() ? args.workspaceId.trim() : null;
    let sessionId = typeof args.sessionId === "string" && args.sessionId.trim() ? args.sessionId.trim() : "";
    let jobCwd = cwd;
    let title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : null;
    let workspaceTitle =
      typeof args.workspaceTitle === "string" && args.workspaceTitle.trim()
        ? args.workspaceTitle.trim()
        : null;
    let workspaceCreated = false;
    let model = null;
    let createdModelError = null;
    let createdPermission = null;
    const explicitPermission =
      args.permission !== undefined && args.permission !== null && String(args.permission).trim() !== ""
        ? args.permission
        : null;
    const isNewSession = !sessionId;
    const permissionRequest =
      explicitPermission !== null
        ? explicitPermission
        : isNewSession
        ? resolveNewSessionPermission({})
        : null;
    const desiredPermission =
      permissionRequest !== null ? normalizePermission(permissionRequest) : null;
    let permission = null;

    if (!sessionId) {
      try {
        const ws = await resolveBridgeWorkspace(base, args);
        if (ws.workspaceId) {
          workspaceId = ws.workspaceId;
          workspaceTitle = ws.workspaceTitle || workspaceTitle || null;
          jobCwd = ws.workspacePath || jobCwd;
          workspaceCreated = ws.workspaceCreated === true;
        }
        const want = {};
        if (workspaceId) want.workspaceId = workspaceId;
        else
          want.cwd =
            cwd ||
            process.env.DSH_DEFAULT_CWD ||
            resolveConfiguredDefaultCwd() ||
            (fs.existsSync(DEFAULT_DSH_CWD) ? DEFAULT_DSH_CWD : process.cwd());
        if (!workspaceId) jobCwd = want.cwd;
        if (args.agentPreset) want.agentPreset = String(args.agentPreset);
        if (!title) title = `总指挥派活 · ${prompt.replace(/\s+/g, " ").slice(0, 28)}`;
        want.title = title;
        if (provider && modelId) {
          want.provider = provider;
          want.model = modelId;
          if (args.reasoningEffort) want.reasoningEffort = String(args.reasoningEffort);
        }
        if (desiredPermission && desiredPermission !== "default") {
          want.permission = desiredPermission;
        }
        const createdRes = await bridgeCall(base, "POST", "/session/create", want, 30000);
        const created = createdRes.data;
        if (!created || typeof created !== "object") {
          throw new Error(
            `DSH bridge POST /session/create -> HTTP ${createdRes.status} (invalid response)`
          );
        }
        const createdWarnings = Array.isArray(created.warnings)
          ? created.warnings.map(String)
          : [];
        const createdWarnedModel =
          Boolean(created.modelError) || createdWarnings.some((w) => /^model:/i.test(w));
        if (!created.sessionId) {
          if (createdWarnedModel) {
            return {
              worker: "deepseek",
              ok: false,
              mode: "bridge",
              reason: "bridge_model_failed",
              error: String(
                created.modelError ||
                  created.error ||
                  createdWarnings.find((w) => /^model:/i.test(w)) ||
                  "model selection failed"
              ),
              ...(createdWarnings.length ? { warnings: createdWarnings } : {}),
            };
          }
          throw new Error(
            created.error ||
              created.message ||
              `DSH bridge POST /session/create -> HTTP ${createdRes.status}`
          );
        }
        if (created.ok === false && !createdWarnedModel) {
          throw new Error(
            created.error ||
              created.message ||
              `DSH bridge POST /session/create -> HTTP ${createdRes.status}`
          );
        }
        jobCwd = created.cwd || jobCwd;
        sessionId = String(created.sessionId || "");
        model = created.model || null;
        title = created.title || title;
        if (
          created.permission !== undefined &&
          created.permission !== null &&
          String(created.permission).trim() !== ""
        ) {
          createdPermission = normalizePermission(created.permission);
        }
        createdModelError = created.modelError ? String(created.modelError) : null;
        for (const w of createdWarnings) warnings.push(w);
      } catch (err) {
        if (
          err?.code === "ambiguous_workspace" ||
          /ambiguous_workspace/.test(String(err?.message || ""))
        ) {
          return {
            worker: "deepseek",
            ok: false,
            mode: "bridge",
            reason: "ambiguous_workspace",
            error: String(err?.message || err),
            ...(Array.isArray(err?.candidates) ? { candidates: err.candidates } : {}),
          };
        }
        return { worker: "deepseek", ok: false, mode: "bridge", reason: "bridge_create_failed", error: String(err?.message || err) };
      }
    }

    const enforcePermission = Boolean(desiredPermission && desiredPermission !== "default");
    if (enforcePermission) {
      let current = "";
      if (isNewSession && createdPermission) current = createdPermission;
      if (!current || current !== desiredPermission) {
        try {
          const applied = await permissionSet(base, sessionId, desiredPermission);
          current = normalizePermission(applied?.current) || "";
        } catch (e) {
          return {
            worker: "deepseek",
            ok: false,
            mode: "bridge",
            reason: "bridge_permission_failed",
            error: String(e?.message || e),
            sessionId,
          };
        }
        if (current !== desiredPermission) {
          return {
            worker: "deepseek",
            ok: false,
            mode: "bridge",
            reason: "bridge_permission_failed",
            error: `权限应用失败：请求 ${desiredPermission}，实际 ${current || "(未知)"}`,
            sessionId,
            requestedPermission: desiredPermission,
            permission: current || null,
          };
        }
      }
      permission = current || desiredPermission;
    }

    const wantModel =
      provider && modelId
        ? {
            provider,
            model: modelId,
            ...(args.reasoningEffort ? { reasoningEffort: String(args.reasoningEffort) } : {}),
          }
        : null;
    if (wantModel) {
      const modelWarned = warnings.some((w) => /^model:/i.test(w));
      let needsFix = true;
      if (isNewSession && !createdModelError && !modelWarned) {
        const createdActual = parseModelSelection(model);
        if (modelSelectionMatches(createdActual, wantModel)) needsFix = false;
      }
      if (needsFix) {
        let m;
        try {
          m = await bridgeJson(base, "POST", "/model", { sessionId, ...wantModel }, 20000);
        } catch (e) {
          return {
            worker: "deepseek",
            ok: false,
            mode: "bridge",
            reason: "bridge_model_failed",
            error: `模型选择失败：${String(e?.message || e)}`,
            sessionId,
            requested: wantModel,
            ...(e?.bridgeData && e.bridgeData.selected !== undefined
              ? { selected: e.bridgeData.selected }
              : {}),
          };
        }
        const rawSelected = m && m.selected !== undefined ? m.selected : null;
        const actual = parseModelSelection(rawSelected);
        if (!actual || !modelSelectionMatches(actual, wantModel)) {
          return {
            worker: "deepseek",
            ok: false,
            mode: "bridge",
            reason: "bridge_model_failed",
            error: `模型选择未生效：请求 ${formatWantModel(wantModel)}，实际 ${
              formatModelString(rawSelected) || "(缺失)"
            }`,
            sessionId,
            requested: wantModel,
            selected: rawSelected ?? null,
          };
        }
        model = rawSelected ?? actual;
      }
    }

    try {
      const mode = args.mode === "steer" ? "steer" : "queue";
      const dispatchStartedAt = Date.now();
      const sent = await bridgeJson(base, "POST", "/send", { sessionId, text: prompt, mode }, 130000);
      let jobId = sessionId;
      if (jobs.has(jobId)) {
        do {
          jobId = `${sessionId}#${seq++}`;
        } while (jobs.has(jobId));
      }
      const job = {
        id: jobId,
        sessionId,
        mode: "bridge",
        state: sent.command ? "idle" : "running",
        cwd: jobCwd,
        workspaceId,
        title,
        model,
        permission,
        prompt,
        startedAt: dispatchStartedAt,
        finishedAt: sent.command ? Date.now() : null,
        exitCode: sent.command ? (sent.ok === false ? 1 : 0) : null,
        stdout: sent.command ? String(sent.result?.text || sent.message || "(命令已执行)") : "",
        stderr: sent.command && sent.ok === false ? String(sent.result?.text || "") : "",
        sawRunning: false,
        bridgeFailures: 0,
        commandResult: sent.command ? String(sent.result?.text || "(命令已执行)") : null,
        warnings,
        requestId: sent.requestId || null,
        turnId: sent.turnId || null,
      };
      jobs.set(jobId, job);
      lastJobId = jobId;
      return {
        worker: "deepseek",
        ok: true,
        sent: true,
        mode: "bridge",
        jobId,
        sessionId,
        state: job.state,
        cwd: jobCwd,
        title,
        workspaceId,
        ...(workspaceTitle ? { workspaceTitle } : {}),
        workspaceCreated,
        model: formatModelString(model),
        ...(permission ? { permission } : {}),
        ...(sent.command ? { command: true, result: sent.result || null } : {}),
        ...(sent.requestId ? { requestId: sent.requestId } : {}),
        ...(sent.turnId ? { turnId: sent.turnId } : {}),
        ...(warnings.length ? { warnings } : {}),
      };
    } catch (err) {
      return {
        worker: "deepseek",
        ok: false,
        mode: "bridge",
        reason: "bridge_send_failed",
        error: String(err?.message || err),
        ...(sessionId ? { sessionId } : {}),
      };
    }
  }

  async function sendViaCli(prompt, args) {
    const bin = findBinary();
    if (!bin) {
      return { worker: "deepseek", ok: false, reason: "dsh_not_found" };
    }
    const fallbackCwd =
      resolveConfiguredDefaultCwd() || (fs.existsSync(DEFAULT_DSH_CWD) ? DEFAULT_DSH_CWD : process.cwd());
    const cwd =
      typeof args.cwd === "string" && args.cwd.trim()
        ? args.cwd.trim()
        : process.env.DSH_DEFAULT_CWD || fallbackCwd;
    if (args.dryRun) {
      return {
        worker: "deepseek",
        ok: true,
        dryRun: true,
        mode: "headless-fallback",
        binary: bin,
        cwd,
        command: `dsh headless <prompt:${prompt.length} chars>`,
      };
    }

    const jobId = `dsh_${seq++}`;
    const job = {
      id: jobId,
      mode: "cli",
      state: "running",
      cwd,
      prompt,
      startedAt: Date.now(),
      finishedAt: null,
      exitCode: null,
      stdout: "",
      stderr: "",
      sawRunning: false,
      bridgeFailures: 0,
      commandResult: null,
      warnings: [],
    };
    jobs.set(jobId, job);
    lastJobId = jobId;

    const spawnEnv = args.env && typeof args.env === "object" ? args.env : process.env;
    const isPs1 = process.platform === "win32" && /\.ps1$/i.test(bin);
    const isCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
    const child = isPs1
      ? spawnImpl("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", bin, "headless", prompt], {
          cwd,
          env: spawnEnv,
          stdio: ["ignore", "pipe", "pipe"],
        })
      : isCmd
      ? spawnImpl("cmd.exe", ["/c", bin, "headless", prompt], {
          cwd,
          env: spawnEnv,
          stdio: ["ignore", "pipe", "pipe"],
        })
      : spawnImpl(bin, ["headless", prompt], {
          cwd,
          env: spawnEnv,
          stdio: ["ignore", "pipe", "pipe"],
        });

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    child.stdout.on("data", (buf) => {
      const text = typeof buf === "string" ? buf : stdoutDecoder.write(buf);
      if (text) job.stdout = appendTail(job.stdout, text);
    });
    child.stderr.on("data", (buf) => {
      const text = typeof buf === "string" ? buf : stderrDecoder.write(buf);
      if (text) job.stderr = appendTail(job.stderr, text);
    });
    child.on("error", (err) => {
      job.state = "error";
      job.finishedAt = Date.now();
      job.stderr = appendTail(job.stderr, String(err));
    });
    child.on("close", (code) => {
      const stdoutRest = stdoutDecoder.end();
      if (stdoutRest) job.stdout = appendTail(job.stdout, stdoutRest);
      const stderrRest = stderrDecoder.end();
      if (stderrRest) job.stderr = appendTail(job.stderr, stderrRest);
      job.exitCode = code;
      job.state = code === 0 ? "idle" : "error";
      job.finishedAt = Date.now();
    });

    return {
      worker: "deepseek",
      ok: true,
      sent: true,
      mode: "headless-fallback",
      jobId,
      state: "running",
      cwd,
      sentLength: prompt.length,
      note: "DSH 桌面桥不可用，已回退 dsh headless",
    };
  }
}

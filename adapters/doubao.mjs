import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CdpClient, evalInTarget, readScript } from "./gemini-web.mjs";
import { isProvisionalSessionId } from "./antigravity-wake.mjs";
import { loadConfig, resolveConfigPath } from "./commander-config.mjs";
import {
  withOperationLock,
  listActiveLeases,
  isLeasedByOther,
  acquireLease,
  releaseLease,
  doubaoViewLeaseKeys,
  findDoubaoViewLease,
  viewOperationLockName,
} from "./commander-leases.mjs";

const DEFAULT_DOUBAO_PORT = 9223;
const DEFAULT_DOUBAO_EXE = "D:\\Doubao\\app\\Doubao.exe";

/**
 * Operation-lock namespaces. DOM work is locked PER VIEW
 * (`doubao-view:<targetId>`) so concurrent views dispatch/probe in parallel;
 * only CDP launch/restart keeps a global lock (`doubao-cdp-launch`).
 */
export const DOUBAO_VIEW_LOCK_NAMESPACE = "doubao-view";

export const DOUBAO_ACTIONS = [
  "workspaces",
  "create_workspace",
  "open_workspace",
  "new_chat",
  "conversations",
  "open_conversation",
  "inspect",
  "tabs",
];

export const DOUBAO_ACTION_ALIASES = {
  projects: "workspaces",
  create_project: "create_workspace",
  open_project: "open_workspace",
  views: "tabs",
};

/** Control actions that change the view's route/chat and must respect leases. */
export const DOUBAO_MUTATING_CONTROL_ACTIONS = [
  "new_chat",
  "open_conversation",
  "open_workspace",
  "create_workspace",
];

const DOUBAO_EXCLUDED_URL_PATTERNS = [
  /doubao-background/i,
  /doubao-launcher/i,
  /preheat/i,
  /drive-iframe/i,
  /devtools/i,
  /^about:blank/i,
];

/**
 * A launcher page hosting a real chat surface is NOT a helper page. Live probe
 * (CDP 9223, 2027-01-01) showed the only editable Doubao surface as
 * `doubao://doubao-launcher/chat?viewId=101`, while `doubao-chat/chat` was a
 * canvas-only guidance page whose `[data-testid="chat_input"]` had zero
 * contenteditable descendants (`editorEditable: false`).
 */
const DOUBAO_LAUNCHER_CHAT_PATH_RE = /\/(?:chat|conversation)(?:[/?#]|$)/i;
const DOUBAO_VIEW_ID_RE = /[?&#]viewId=([^&#\s]+)/i;

/** Extract the `viewId` query/fragment parameter of a Doubao view URL. */
export function parseDoubaoViewId(url) {
  const value = String(url || "");
  const match = DOUBAO_VIEW_ID_RE.exec(value);
  if (!match) return "";
  const raw = String(match[1] || "").trim();
  if (!raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function isExcludedDoubaoPage(url) {
  const value = String(url || "");
  const launcherChat =
    /doubao-launcher/i.test(value) &&
    (DOUBAO_LAUNCHER_CHAT_PATH_RE.test(value) || Boolean(parseDoubaoViewId(value)));
  if (launcherChat) return false;
  return DOUBAO_EXCLUDED_URL_PATTERNS.some((re) => re.test(value));
}

/**
 * True when a page target really is a Doubao chat/view surface (and not a
 * background/preheat/iframe/devtools helper page).
 */
export function isDoubaoChatViewUrl(url) {
  const value = String(url || "").trim();
  if (!value) return false;
  if (isExcludedDoubaoPage(value)) return false;
  return (
    /doubao-chat/i.test(value) ||
    /doubao\.com\/(?:chat|workspace|project)(?:[/?#]|$)/i.test(value) ||
    /^(?:doubao|chrome):\/\//i.test(value) ||
    /doubao|豆包/i.test(value)
  );
}

/**
 * Pure target picker for the Doubao desktop CDP target list.
 * Explicit targetId / urlContains always win (and throw when not found).
 * Otherwise non-chat helper pages (background, launcher, preheat, drive
 * iframe, devtools, about:blank) are excluded and real chat/workspace pages
 * (`doubao-chat`, `doubao.com/chat|workspace|project`) are preferred.
 */
export function pickDoubaoTarget(tabs, opts = {}) {
  const list = (Array.isArray(tabs) ? tabs : []).filter((t) => t && typeof t === "object");
  const explicitTargetId = opts && opts.targetId !== undefined && opts.targetId !== null ? String(opts.targetId) : "";
  const urlContains = opts && opts.urlContains !== undefined && opts.urlContains !== null ? String(opts.urlContains) : "";

  if (explicitTargetId) {
    const exact = list.find((t) => t.targetId === explicitTargetId);
    if (!exact) throw new Error(`Doubao targetId=${explicitTargetId} not found.`);
    return exact;
  }
  if (urlContains) {
    const matched = list.find(
      (t) => String(t.url || "").includes(urlContains) || String(t.title || "").includes(urlContains)
    );
    if (!matched) throw new Error(`No Doubao target matching "${urlContains}" found.`);
    return matched;
  }

  const eligible = list.filter((t) => !isExcludedDoubaoPage(t.url));
  const chatScheme = eligible.find((t) => /doubao-chat/i.test(String(t.url || "")));
  const webChat = eligible.find((t) =>
    /doubao\.com\/(?:chat|workspace|project)(?:[/?#]|$)/i.test(String(t.url || ""))
  );
  const doubaoScheme = eligible.find(
    (t) =>
      /^(?:doubao|chrome):\/\//i.test(String(t.url || "")) ||
      /doubao|豆包/i.test(`${t.url || ""} ${t.title || ""}`)
  );
  return chatScheme || webChat || doubaoScheme || eligible[0] || null;
}

function trimId(value) {
  return String(value === undefined || value === null ? "" : value).trim();
}

function idSet(value) {
  if (value === undefined || value === null) return new Set();
  const items = Array.isArray(value) ? value : [value];
  return new Set(items.map(trimId).filter(Boolean));
}

/**
 * Normalize one CDP page target plus an optional health probe into the compact
 * multi-view record used by `doubao_control(action="tabs")` and the dispatch
 * picker.
 *
 * Fields: targetId, viewId, url, title, state, editorEditable, textboxReady,
 * sessionId, workspaceId, leased, healthy/healthReason.
 */
export function normalizeDoubaoView(tab, extra = {}) {
  const source = tab && typeof tab === "object" ? tab : {};
  const health =
    extra.health && typeof extra.health === "object" && extra.health.ok !== false
      ? extra.health
      : null;
  const probeFailed = Boolean(
    extra.health && typeof extra.health === "object" && extra.health.ok === false
  );
  const targetId = trimId(source.targetId || extra.targetId);
  const url = trimId((health && health.url) || source.url);
  const viewId = trimId(source.viewId || extra.viewId || parseDoubaoViewId(url));
  const sessionId = trimId(
    (health && health.sessionId) || source.sessionId || extra.sessionId
  );
  const workspaceId = trimId(
    (health && health.workspaceId) || source.workspaceId || extra.workspaceId
  );
  const state = trimId(
    (health && health.state) || source.state || (probeFailed ? "probe_failed" : "")
  );
  const textboxReady =
    health && health.textboxReady !== undefined
      ? health.textboxReady === true
      : extra.textboxReady !== undefined
      ? extra.textboxReady === true
      : null;
  const editorEditable =
    health && health.editorEditable !== undefined
      ? health.editorEditable === true
      : extra.editorEditable !== undefined
      ? extra.editorEditable === true
      : null;
  const lease =
    extra.lease && typeof extra.lease === "object" ? extra.lease : null;
  const view = {
    targetId,
    viewId,
    url,
    title: trimId(source.title || (health && health.title)),
    state,
    editorEditable,
    textboxReady,
    sessionId,
    workspaceId,
    leased: Boolean(lease) || extra.leased === true,
    healthProbed: Boolean(health) || probeFailed,
  };
  if (lease) {
    const owner = trimId(lease.conversationId);
    const jobKey = trimId(lease.jobKey);
    if (owner) view.leasedBy = owner;
    if (jobKey) view.leaseJobKey = jobKey;
  }
  const healthy = doubaoViewHealth(view);
  view.healthy = healthy.ok;
  if (!healthy.ok) view.healthReason = healthy.reason;
  return view;
}

/**
 * Health verdict for a Doubao view. A probed view must expose a real editable
 * textbox; an unprobed view is assumed healthy unless it was explicitly marked
 * `editorEditable: false` / `textboxReady: false` (the fake-view signature).
 */
export function doubaoViewHealth(view) {
  if (!view || typeof view !== "object") return { ok: false, reason: "invalid_view" };
  if (trimId(view.state) === "foreign") return { ok: false, reason: "foreign_session" };
  if (view.editorEditable === false) return { ok: false, reason: "editor_not_editable" };
  if (view.textboxReady === false) return { ok: false, reason: "textbox_missing" };
  if (view.healthProbed === true) {
    if (view.textboxReady !== true && view.editorEditable !== true) {
      return { ok: false, reason: "editor_not_ready" };
    }
  }
  return { ok: true, reason: null };
}

export function isDoubaoViewHealthy(view) {
  return doubaoViewHealth(view).ok;
}

/** Compact, model-friendly projection of one view (no internal helpers). */
export function summarizeDoubaoView(view) {
  const source = view && typeof view === "object" ? view : {};
  const health = doubaoViewHealth(source);
  return {
    targetId: trimId(source.targetId),
    viewId: trimId(source.viewId) || null,
    url: trimId(source.url),
    title: trimId(source.title),
    state: trimId(source.state) || null,
    editorEditable:
      source.editorEditable === undefined ? null : source.editorEditable === true,
    textboxReady: source.textboxReady === undefined ? null : source.textboxReady === true,
    sessionId: trimId(source.sessionId) || null,
    leased: source.leased === true,
    ...(source.leasedBy ? { leasedBy: trimId(source.leasedBy) } : {}),
    healthy: health.ok,
    ...(health.ok ? {} : { healthReason: health.reason }),
  };
}

export function summarizeDoubaoViews(views) {
  return (Array.isArray(views) ? views : []).map(summarizeDoubaoView);
}

function doubaoPickSuccess(view) {
  return {
    ok: true,
    view,
    targetId: trimId(view?.targetId),
    viewId: trimId(view?.viewId) || null,
    sessionId: trimId(view?.sessionId) || null,
    url: trimId(view?.url),
    title: trimId(view?.title),
    state: trimId(view?.state) || null,
  };
}

function doubaoPickFailure(reason, extra = {}) {
  return { ok: false, reason, code: reason, ...extra };
}

/**
 * Pure multi-view picker for Doubao (mirrors gemini-web's `pickGeminiTarget`).
 *
 * Precedence:
 *   1. `targetId` / `viewId` (explicit route, wins even when it is the caller's
 *      own leased view, but never steals another owner's running view);
 *   2. `sessionId` (continue that conversation on whichever view shows it);
 *   3. automatic: skip helper pages, skip unhealthy views
 *      (`editorEditable: false`), skip leased/busy views INCLUDING the caller's
 *      own active jobs, then prefer idle over running.
 *
 * Returns `{ ok: true, view, targetId, viewId, sessionId, ... }` or
 * `{ ok: false, reason, code, ... }` where reason ∈
 * target_not_found / session_not_open / view_not_editable / no_free_doubao_view.
 */
export function pickDoubaoView(views, opts = {}) {
  const list = (Array.isArray(views) ? views : []).filter(
    (view) => view && typeof view === "object"
  );
  const explicitTargetId = trimId(opts.targetId);
  const urlContains = trimId(opts.urlContains);
  const sessionId = trimId(opts.sessionId);
  const owner = trimId(opts.ownerConversationId || opts.owner);
  const occupiedTargets = idSet(opts.occupiedTargetIds);
  const occupiedSessions = idSet(opts.occupiedSessionIds);
  const nowMs =
    opts.now !== undefined && Number.isFinite(Number(opts.now))
      ? Number(opts.now)
      : Date.now();
  const leases = (
    Array.isArray(opts.leases)
      ? opts.leases
      : Array.isArray(opts.activeLeases)
      ? opts.activeLeases
      : []
  ).filter((lease) => {
    if (!lease || typeof lease !== "object") return false;
    const expires = Date.parse(String(lease.expiresAt || ""));
    return !Number.isFinite(expires) || expires > nowMs;
  });

  const viewIsBlocked = (view, includeOwnActiveJobs) => {
    const targetId = trimId(view.targetId);
    const viewSession = trimId(view.sessionId);
    if (targetId && occupiedTargets.has(targetId)) return true;
    if (viewSession && occupiedSessions.has(viewSession)) return true;
    // Views already annotated as leased (e.g. straight from `listViews`) block
    // too, so a caller can never forget to pass the lease store and then steal
    // a running view. The caller's own lease only blocks in auto mode.
    if (view.leased === true) {
      const annotatedOwner = trimId(view.leasedBy);
      const ownAnnotated = Boolean(owner) && annotatedOwner === owner;
      if (!(ownAnnotated && !includeOwnActiveJobs)) return true;
    }
    for (const lease of leases) {
      const key = trimId(lease.resourceKey);
      const keyTarget = key.startsWith("doubao:target:")
        ? key.slice("doubao:target:".length)
        : "";
      const keySession = key.startsWith("doubao:session:")
        ? key.slice("doubao:session:".length)
        : "";
      const leaseTarget = trimId(lease.targetId) || keyTarget;
      const leaseSession = trimId(lease.sessionId) || keySession;
      const matchTarget = Boolean(targetId) && leaseTarget === targetId;
      const matchSession = Boolean(viewSession) && leaseSession === viewSession;
      if (!matchTarget && !matchSession) continue;
      const leaseOwner = trimId(lease.conversationId);
      // The caller's own running job still occupies the view unless this is an
      // explicitly routed continue.
      if (leaseOwner === owner && owner && !includeOwnActiveJobs) continue;
      return true;
    }
    if (typeof opts.isLeasedByOther === "function") {
      try {
        for (const key of doubaoViewLeaseKeys(targetId, viewSession)) {
          if (opts.isLeasedByOther(key, owner)) return true;
        }
      } catch {
        // A broken lease store must not make every view look busy.
      }
    }
    return false;
  };

  const failureWithViews = (reason, extra) =>
    doubaoPickFailure(reason, {
      total: list.length,
      healthy: list.filter(isDoubaoViewHealthy).length,
      views: summarizeDoubaoViews(list),
      ...extra,
    });

  if (explicitTargetId) {
    const exact = list.find(
      (view) =>
        trimId(view.targetId) === explicitTargetId ||
        trimId(view.viewId) === explicitTargetId
    );
    if (!exact) {
      return doubaoPickFailure("target_not_found", {
        targetId: explicitTargetId,
        views: summarizeDoubaoViews(list),
      });
    }
    if (viewIsBlocked(exact, false)) {
      return failureWithViews("no_free_doubao_view", {
        targetId: trimId(exact.targetId),
        busy: true,
        blockedTargetId: trimId(exact.targetId),
      });
    }
    if (!isDoubaoViewHealthy(exact)) {
      return doubaoPickFailure("view_not_editable", {
        targetId: trimId(exact.targetId),
        healthReason: doubaoViewHealth(exact).reason,
        views: summarizeDoubaoViews(list),
      });
    }
    return doubaoPickSuccess(exact);
  }

  if (urlContains) {
    const matched = list.find(
      (view) =>
        trimId(view.url).includes(urlContains) ||
        trimId(view.title).includes(urlContains)
    );
    if (!matched) {
      return doubaoPickFailure("target_not_found", {
        urlContains,
        views: summarizeDoubaoViews(list),
      });
    }
    if (viewIsBlocked(matched, false) || !isDoubaoViewHealthy(matched)) {
      return failureWithViews("no_free_doubao_view", { busy: true });
    }
    return doubaoPickSuccess(matched);
  }

  if (sessionId) {
    const matches = list.filter((view) => trimId(view.sessionId) === sessionId);
    if (!matches.length) {
      return doubaoPickFailure("session_not_open", {
        sessionId,
        views: summarizeDoubaoViews(list),
      });
    }
    const free = matches.filter(
      (view) => isDoubaoViewHealthy(view) && !viewIsBlocked(view, false)
    );
    if (!free.length) {
      return failureWithViews("no_free_doubao_view", { sessionId, busy: true });
    }
    return doubaoPickSuccess(free[0]);
  }

  const healthyViews = list.filter(isDoubaoViewHealthy);
  const free = healthyViews.filter((view) => !viewIsBlocked(view, true));
  if (!free.length) {
    return failureWithViews("no_free_doubao_view", { busy: list.length > 0 });
  }
  const picked =
    free.find((view) => trimId(view.state) === "idle") ||
    free.find((view) => trimId(view.state) !== "running") ||
    free[0];
  return doubaoPickSuccess(picked);
}

export function normalizeWorkspacePath(value) {
  let s = String(value || "").trim();
  if (!s) return "";
  const windowsLike = /^[A-Za-z]:[\\/]/.test(s) || s.includes("\\");
  s = s.replace(/\\/g, "/").replace(/\/+$/, "");
  if (windowsLike) s = s.toLowerCase();
  return s;
}

export function normalizeDoubaoWorkspaceName(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\.[a-z0-9]{1,8}$/i, "")
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
}

export function doubaoWorkspaceBaseName(value) {
  return String(value || "")
    .replace(/[\\/]+$/g, "")
    .split(/[\\/]/)
    .filter(Boolean)
    .pop() || "";
}

export function resolveDoubaoWorkspaceMapPath(env = process.env) {
  const override = env && env.DOUBAO_WORKSPACE_MAP_PATH;
  if (typeof override === "string" && override.trim()) return override.trim();
  return path.join(path.dirname(resolveConfigPath(env)), "doubao-workspaces.json");
}

function normalizeWorkspaceMapFile(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    const norm = normalizeWorkspacePath(key);
    if (!norm) continue;
    if (
      value &&
      typeof value === "object" &&
      value.workspaceId !== undefined &&
      value.workspaceId !== null &&
      String(value.workspaceId).trim() !== ""
    ) {
      out[norm] = {
        workspaceId: String(value.workspaceId).trim(),
        path: String(value.path || key || ""),
        title: String(value.title || value.name || ""),
      };
    } else if (typeof value === "string" || typeof value === "number") {
      const id = String(value).trim();
      if (id) out[norm] = { workspaceId: id, path: String(key || ""), title: "" };
    }
  }
  return out;
}

function looksLikeLocalPath(value) {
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

export function compactDoubaoWorkspaces(projects, opts = {}) {
  const list = Array.isArray(projects) ? projects : [];
  const rawLimit = Number(opts.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 0;
  const sliced = limit ? list.slice(0, limit) : list;
  if (opts.verbose === true) return sliced;
  return sliced.map((p) => {
    const folders = Array.isArray(p.folders) ? p.folders : [];
    const primary = folders.find((f) => f && f.isPrimary) || folders[0] || null;
    return {
      id: String(p.projectId ?? p.workspaceId ?? p.id ?? ""),
      title: String(p.title ?? p.name ?? ""),
      path: String(
        p.workspacePath ||
          (primary && primary.workspace) ||
          (Array.isArray(p.directories) ? p.directories[0] : "") ||
          ""
      ),
      count: Array.isArray(p.conversationIds)
        ? p.conversationIds.length
        : folders.length,
    };
  });
}

export function compactDoubaoConversations(conversations, opts = {}) {
  const list = Array.isArray(conversations) ? conversations : [];
  const rawLimit = Number(opts.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 8;
  const sliced = list.slice(0, limit);
  if (opts.verbose === true) return sliced;
  return sliced.map((c) => ({
    sessionId: String(c.sessionId || ""),
    title: String(c.title || ""),
  }));
}

function resolveDoubaoActivePortPath(env = process.env) {
  if (env.DOUBAO_DEVTOOLS_ACTIVE_PORT) {
    return env.DOUBAO_DEVTOOLS_ACTIVE_PORT;
  }
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.join(localAppData, "Doubao", "User Data", "DevToolsActivePort");
}

function readDoubaoConfig(env = process.env) {
  try {
    const cfg = loadConfig(env);
    const d = cfg?.workers?.doubao;
    return d && typeof d === "object" ? d : {};
  } catch {
    return {};
  }
}

function parseEnvBool(value) {
  return !/^(0|false|no|off)$/i.test(String(value).trim());
}

function getDoubaoCdpPort(env = process.env, cfg = readDoubaoConfig(env)) {
  const envPort = env.DOUBAO_CDP_PORT;
  if (envPort !== undefined && String(envPort).trim() !== "") {
    const parsed = Number(envPort);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  const cfgPort = Number(cfg.cdpPort);
  if (Number.isFinite(cfgPort) && cfgPort > 0) return Math.floor(cfgPort);
  return DEFAULT_DOUBAO_PORT;
}

function resolveDoubaoAutoLaunch(env = process.env, cfg = readDoubaoConfig(env)) {
  if (env.DOUBAO_AUTO_LAUNCH !== undefined && String(env.DOUBAO_AUTO_LAUNCH).trim() !== "") {
    return parseEnvBool(env.DOUBAO_AUTO_LAUNCH);
  }
  return cfg.autoLaunch !== false;
}

function resolveDoubaoAutoRestart(env = process.env, cfg = readDoubaoConfig(env)) {
  if (env.DOUBAO_AUTO_RESTART !== undefined && String(env.DOUBAO_AUTO_RESTART).trim() !== "") {
    return parseEnvBool(env.DOUBAO_AUTO_RESTART);
  }
  return cfg.autoRestartWithCdp !== false;
}

function resolveDoubaoDefaultNewChat() {
  const raw =
    process.env.DOUBAO_NEW_CHAT !== undefined && String(process.env.DOUBAO_NEW_CHAT).trim() !== ""
      ? process.env.DOUBAO_NEW_CHAT
      : process.env.DOUBAO_DEFAULT_NEW_CHAT;
  if (raw !== undefined && String(raw).trim() !== "") {
    return parseEnvBool(raw);
  }
  return readDoubaoConfig().defaultNewChat !== false;
}

function resolveDoubaoDefaultChatMode() {
  const envMode = String(
    process.env.DOUBAO_CHAT_MODE || process.env.DOUBAO_DEFAULT_CHAT_MODE || ""
  )
    .trim()
    .toLowerCase();
  if (envMode === "task" || envMode === "chat") return envMode;
  return readDoubaoConfig().defaultChatMode === "chat" ? "chat" : "task";
}

function isDoubaoRunning(exec = execFileSync) {
  if (process.platform !== "win32") return false;
  try {
    const out = exec(
      "powershell.exe",
      ["-NoProfile", "-Command", "@(Get-Process -Name 'Doubao' -ErrorAction SilentlyContinue).Count"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
    );
    return Number(out.trim()) > 0;
  } catch {
    return false;
  }
}

async function probeDoubaoHttp(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
    signal: AbortSignal.timeout(1500),
  }).catch(() => null);
  if (res && res.ok) {
    const data = await res.json();
    if (data?.webSocketDebuggerUrl) return data.webSocketDebuggerUrl;
  }
  return null;
}

function launchDoubaoDetached(exePath, port, exec = execFileSync, platform = process.platform) {
  if (platform !== "win32") {
    throw new Error(`Auto-launch is only implemented on Windows. Launch Doubao with --remote-debugging-port=${port}.`);
  }
  const cmdLine = `"${exePath}" --remote-debugging-port=${port}`;
  const psScript = `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${cmdLine.replace(/'/g, "''")}' } | Out-Null`;
  exec("powershell.exe", ["-NoProfile", "-Command", psScript], {
    stdio: ["ignore", "ignore", "ignore"],
  });
}

export async function waitForDoubaoWs(port, timeoutMs = 15000, deps = {}) {
  const d = deps && typeof deps === "object" ? deps : {};
  const probe = typeof d.probeDoubaoHttp === "function" ? d.probeDoubaoHttp : probeDoubaoHttp;
  const sleepFn = typeof d.sleep === "function" ? d.sleep : sleep;
  const now = typeof d.now === "function" ? d.now : Date.now;
  const pollRaw = Number(d.cdpPollMs ?? d.pollMs ?? 400);
  const pollMs = Number.isFinite(pollRaw) && pollRaw > 0 ? Math.max(1, Math.floor(pollRaw)) : 400;
  const deadline = now() + Math.max(0, Number(timeoutMs) || 0);
  const maxAttempts = Math.max(1, Math.ceil(Math.max(1, Number(timeoutMs) || 1) / pollMs) + 5);
  let attempts = 0;
  while (attempts < maxAttempts) {
    attempts += 1;
    const ws = await probe(port);
    if (ws) return ws;
    if (now() >= deadline) break;
    await sleepFn(Math.min(pollMs, Math.max(0, deadline - now())));
  }
  return null;
}

function readMsOption(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Stops a running Doubao desktop app and relaunches it with
 * `--remote-debugging-port=<port>`, then waits for CDP `/json/version`.
 * Injectable for unit tests (`deps.execFileSync`, `launchDoubaoDetached`,
 * `isDoubaoRunning`, `probeDoubaoHttp` / `waitForDoubaoWs`, `sleep`, timeouts).
 */
export async function restartDoubaoWithCdp(exePath, port, deps = {}) {
  const d = deps && typeof deps === "object" ? deps : {};
  const platform = d.platform || process.platform;
  if (platform !== "win32") {
    throw new Error(
      `Auto-restart is only implemented on Windows. Launch Doubao with --remote-debugging-port=${port}.`
    );
  }
  const exec = d.execFileSync || d.exec || execFileSync;
  const sleepFn = typeof d.sleep === "function" ? d.sleep : sleep;
  const now = typeof d.now === "function" ? d.now : Date.now;
  const stopTimeoutMs = readMsOption(d.stopTimeoutMs ?? d.processWaitMs, 5000);
  const cdpTimeoutMs = readMsOption(d.cdpTimeoutMs ?? d.wsTimeoutMs, 18000);
  const processPollMs = Math.max(
    1,
    Math.floor(readMsOption(d.processPollMs ?? d.pollMs, 250))
  );
  const cdpPollMs = Math.max(1, Math.floor(readMsOption(d.cdpPollMs ?? d.pollMs, 400)));
  const isRunningFn =
    typeof d.isDoubaoRunning === "function"
      ? d.isDoubaoRunning
      : () => isDoubaoRunning(exec);
  const launchFn =
    typeof d.launchDoubaoDetached === "function"
      ? d.launchDoubaoDetached
      : (exe, p) => launchDoubaoDetached(exe, p, exec, platform);

  // 1) Stop all existing Doubao processes (PowerShell, with taskkill fallback).
  let stopPrimaryOk = false;
  try {
    await Promise.resolve(
      exec(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          "Get-Process -Name 'Doubao' -ErrorAction SilentlyContinue | Stop-Process -Force",
        ],
        { stdio: ["ignore", "ignore", "ignore"] }
      )
    );
    stopPrimaryOk = true;
  } catch {}
  if (!stopPrimaryOk) {
    try {
      await Promise.resolve(
        exec("taskkill", ["/IM", "Doubao.exe", "/F"], {
          stdio: ["ignore", "ignore", "ignore"],
        })
      );
    } catch {}
  }

  // 2) Wait up to ~5s for every process to exit.
  {
    const deadline = now() + stopTimeoutMs;
    const maxAttempts = Math.max(
      1,
      Math.ceil(Math.max(1, stopTimeoutMs) / processPollMs) + 5
    );
    let running = true;
    try {
      running = Boolean(await isRunningFn());
    } catch {
      running = true;
    }
    let attempts = 0;
    while (running && attempts < maxAttempts && now() < deadline) {
      attempts += 1;
      await sleepFn(Math.min(processPollMs, Math.max(0, deadline - now())));
      try {
        running = Boolean(await isRunningFn());
      } catch {
        running = false;
      }
    }
    if (running && stopPrimaryOk) {
      try {
        await Promise.resolve(
          exec("taskkill", ["/IM", "Doubao.exe", "/F"], {
            stdio: ["ignore", "ignore", "ignore"],
          })
        );
      } catch {}
      try {
        running = Boolean(await isRunningFn());
      } catch {
        running = false;
      }
    }
    if (running) {
      throw new Error(`Doubao process did not exit within ${stopTimeoutMs}ms.`);
    }
  }

  // 3) Relaunch with CDP enabled.
  await Promise.resolve(launchFn(exePath, port));

  // 4) Wait up to ~18s for CDP /json/version to become ready.
  let ws = null;
  if (typeof d.waitForDoubaoWs === "function") {
    ws = await d.waitForDoubaoWs(port, cdpTimeoutMs);
  } else {
    const probe =
      typeof d.probeDoubaoHttp === "function" ? d.probeDoubaoHttp : probeDoubaoHttp;
    ws = await waitForDoubaoWs(port, cdpTimeoutMs, {
      probeDoubaoHttp: probe,
      sleep: sleepFn,
      now,
      cdpPollMs,
    });
  }
  if (!ws) {
    throw new Error(
      `Doubao restarted with --remote-debugging-port=${port} but CDP /json/version did not become ready within ${cdpTimeoutMs}ms.`
    );
  }
  return ws;
}

export async function resolveDoubaoWsUrl(deps = {}) {
  const d = deps && typeof deps === "object" ? deps : {};
  const env = d.env || process.env;
  if (env.DOUBAO_WS_URL) return env.DOUBAO_WS_URL;

  const exists = typeof d.fileExists === "function" ? d.fileExists : (p) => fs.existsSync(p);
  const activePortPath = d.activePortPath || resolveDoubaoActivePortPath(env);
  const cfg =
    typeof d.readDoubaoConfig === "function" ? d.readDoubaoConfig(env) : readDoubaoConfig(env);
  const port =
    Number.isFinite(Number(d.port)) && Number(d.port) > 0
      ? Math.floor(Number(d.port))
      : getDoubaoCdpPort(env, cfg);
  const exePath = d.exePath || env.DOUBAO_EXE || DEFAULT_DOUBAO_EXE;
  const flightKey = `${port}|${exePath}|${activePortPath}`;
  const pending = doubaoWsResolveInFlight.get(flightKey);
  if (pending) return pending;
  const promise = resolveDoubaoWsUrlUncached(d, {
    env,
    exists,
    activePortPath,
    cfg,
    port,
    exePath,
  });
  doubaoWsResolveInFlight.set(flightKey, promise);
  try {
    return await promise;
  } finally {
    if (doubaoWsResolveInFlight.get(flightKey) === promise) {
      doubaoWsResolveInFlight.delete(flightKey);
    }
  }
}

const doubaoWsResolveInFlight = new Map();

async function resolveDoubaoWsUrlUncached(d, ctx) {
  const { env, exists, activePortPath, cfg, port, exePath } = ctx;
  const probe =
    typeof d.probeDoubaoHttp === "function" ? d.probeDoubaoHttp : probeDoubaoHttp;

  // A stale DevToolsActivePort file from a crashed instance must never be
  // returned without proving that its port is actually alive.
  const probeActivePortFile = async () => {
    try {
      if (!exists(activePortPath)) return null;
      const lines = fs
        .readFileSync(activePortPath, "utf8")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (lines.length < 2) return null;
      const filePort = Number(lines[0]);
      if (!Number.isFinite(filePort) || filePort <= 0) return null;
      const live = await probe(Math.floor(filePort));
      return live || null;
    } catch {
      return null;
    }
  };

  const fromPortFile = await probeActivePortFile();
  if (fromPortFile) return fromPortFile;

  const existing = await probe(port);
  if (existing) return existing;

  const autoLaunch =
    d.autoLaunch !== undefined ? Boolean(d.autoLaunch) : resolveDoubaoAutoLaunch(env, cfg);
  const autoRestart =
    d.autoRestartWithCdp !== undefined
      ? Boolean(d.autoRestartWithCdp)
      : resolveDoubaoAutoRestart(env, cfg);
  const exeExists =
    d.exeExists !== undefined ? Boolean(d.exeExists) : Boolean(exists(exePath));
  const endpointError = () =>
    new Error(
      `Doubao CDP endpoint not reachable. Start Doubao with: "${exePath}" --remote-debugging-port=${port} (or set DOUBAO_WS_URL).`
    );
  if (!(autoLaunch && exeExists)) throw endpointError();

  const isRunningFn =
    typeof d.isDoubaoRunning === "function"
      ? d.isDoubaoRunning
      : () => isDoubaoRunning(d.execFileSync || execFileSync);
  const launchFn =
    typeof d.launchDoubaoDetached === "function"
      ? d.launchDoubaoDetached
      : (exe, p) => launchDoubaoDetached(exe, p, d.execFileSync || execFileSync);
  const sleepFn = typeof d.sleep === "function" ? d.sleep : sleep;
  const waitForWs =
    typeof d.waitForDoubaoWs === "function"
      ? d.waitForDoubaoWs
      : (p, timeout) =>
          waitForDoubaoWs(p, timeout, {
            probeDoubaoHttp: probe,
            sleep: sleepFn,
            now: d.now,
            cdpPollMs: d.cdpPollMs ?? d.pollMs,
          });
  const restartDeps = {
    ...(d.restartDeps && typeof d.restartDeps === "object" ? d.restartDeps : {}),
  };
  const assignIf = (key, value) => {
    if (value !== undefined) restartDeps[key] = value;
  };
  assignIf("platform", d.platform);
  assignIf("execFileSync", d.execFileSync);
  assignIf("launchDoubaoDetached", d.launchDoubaoDetached);
  assignIf("probeDoubaoHttp", d.probeDoubaoHttp);
  assignIf("isDoubaoRunning", d.isDoubaoRunning);
  assignIf("waitForDoubaoWs", d.waitForDoubaoWs);
  assignIf("sleep", d.sleep);
  assignIf("now", d.now);
  assignIf("stopTimeoutMs", d.stopTimeoutMs);
  assignIf("cdpTimeoutMs", d.cdpTimeoutMs);
  assignIf("processPollMs", d.processPollMs);
  assignIf("cdpPollMs", d.cdpPollMs);
  const restartFn =
    typeof d.restartDoubaoWithCdp === "function" ? d.restartDoubaoWithCdp : restartDoubaoWithCdp;
  const withLock =
    typeof d.withOperationLock === "function" ? d.withOperationLock : withOperationLock;

  return await withLock("doubao-cdp-launch", async () => {
    // Re-probe under the cross-process lock: another process may have started
    // (or restarted) Doubao between our first probe and acquiring the lock.
    const fromFileInLock = await probeActivePortFile();
    if (fromFileInLock) return fromFileInLock;
    const existingInLock = await probe(port);
    if (existingInLock) return existingInLock;

    if (await isRunningFn()) {
      if (!autoRestart) {
        throw new Error(
          `Doubao is already running without CDP port ${port}. Exit Doubao completely (including system tray) and retry.`
        );
      }
      try {
        const ws = await restartFn(exePath, port, restartDeps);
        if (ws) return ws;
        throw new Error("auto-restart returned no websocket URL");
      } catch (err) {
        throw new Error(
          `Doubao is already running without CDP port ${port}; auto-restart failed: ${String(
            err?.message || err
          )}. Exit Doubao completely (including system tray) and retry.`
        );
      }
    }

    await Promise.resolve(launchFn(exePath, port));
    const launchedWs = await waitForWs(port, 15000);
    if (launchedWs) return launchedWs;
    throw endpointError();
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const DOUBAO_NAV_ACTIONS = new Set(["open_conversation", "new_chat", "open_workspace"]);

function hasNonEmptyId(value) {
  return value !== undefined && value !== null && String(value).trim() !== "";
}

/**
 * Doubao's SPA renders a *provisional* chat id before the backend assigns the
 * real conversation id. A brand-new chat goes through:
 *
 *   ?viewId=101  ->  /chat/local_8f2c1d6e  ->  /chat/38463238109075714
 *
 * A provisional id is a UI artifact of the SAME conversation, never a second
 * session, so it must never be compared strictly against the settled id.
 *
 * Only these well-known prefixes count as provisional. An arbitrary
 * non-numeric string (e.g. a commander `conversationId` UUID) is NOT
 * provisional — that is exactly how `conversationId` used to masquerade as a
 * Doubao `expectedSessionId` and turn every poll into `foreign_session`.
 */
export function isDoubaoProvisionalSessionId(value) {
  // Single source of truth shared with the wake monitor, so the adapter and
  // the monitor can never disagree about which ids are provisional.
  return isProvisionalSessionId(value);
}

/**
 * Decide whether a polled Doubao snapshot belongs to the session the caller
 * expected.
 *
 * Contract: ONLY `sessionId` (or an explicit `expectedSessionId`) may create a
 * session expectation. `conversationId` is the supervisor/lease namespace — a
 * completely different id space — and must never be compared with a Doubao
 * chat id.
 *
 * Returns `{ match, foreign, provisional, reason }`:
 *   - `foreign:true`  -> the view now shows a DIFFERENT concrete conversation
 *   - `provisional:true` -> same conversation, id not settled yet (local_*)
 *   - `match:true, foreign:false` -> safe to read the snapshot
 */
export function doubaoSessionVerdict(expectedSessionId, actualSessionId, extra = {}) {
  const expected = hasNonEmptyId(expectedSessionId)
    ? String(expectedSessionId).trim()
    : "";
  const actual = hasNonEmptyId(actualSessionId) ? String(actualSessionId).trim() : "";
  const opts = extra && typeof extra === "object" ? extra : {};
  const expectedTarget = hasNonEmptyId(opts.targetId) ? String(opts.targetId).trim() : "";
  const boundTarget = hasNonEmptyId(opts.boundTargetId)
    ? String(opts.boundTargetId).trim()
    : "";
  // Unknown on either side is not evidence of a different view.
  const sameView = !expectedTarget || !boundTarget || expectedTarget === boundTarget;

  if (!expected) {
    return {
      match: true,
      foreign: false,
      provisional: !actual,
      reason: actual ? "no_expectation" : "no_expectation_pending",
    };
  }
  if (!actual) {
    // Unreadable for a beat (fresh /chat navigation): unknown is not foreign.
    return { match: true, foreign: false, provisional: true, reason: "session_pending" };
  }
  if (expected === actual) {
    return { match: true, foreign: false, provisional: false, reason: "exact" };
  }
  const expectedProvisional = isDoubaoProvisionalSessionId(expected);
  const actualProvisional = isDoubaoProvisionalSessionId(actual);
  if (expectedProvisional && actualProvisional) {
    // Two UI artifacts: indistinguishable before promotion, so not foreign.
    return {
      match: true,
      foreign: false,
      provisional: true,
      reason: "both_provisional",
    };
  }
  if (expectedProvisional) {
    // local_* -> numeric on the same view: the new chat finally got its id.
    return sameView
      ? { match: true, foreign: false, provisional: false, reason: "promoted_from_local" }
      : { match: false, foreign: true, provisional: false, reason: "promoted_on_other_view" };
  }
  if (actualProvisional) {
    // The settled id is bound and the SPA momentarily shows a new local_*;
    // treat it as pending, never as another conversation.
    return { match: true, foreign: false, provisional: true, reason: "local_settling" };
  }
  return { match: false, foreign: true, provisional: false, reason: "different_conversation" };
}

function extractDoubaoUrlPathname(url) {
  const raw = String(url || "");
  if (!raw) return "";
  try {
    return new URL(raw).pathname || "";
  } catch {
    const m = raw.match(/^[a-zA-Z][\w+.-]*:\/\/[^/]*(\/[^?#]*)?/);
    return m ? m[1] || "/" : "";
  }
}

function parseDoubaoTargetIds(url) {
  const raw = String(url || "");
  const sessionMatch = raw.match(/\/chat\/(\d+)(?:[/?#]|$)/);
  const workspaceMatch = raw.match(/\/chat\/workspace\/([^/?#]+)/);
  return {
    sessionId: sessionMatch ? sessionMatch[1] : null,
    workspaceId: workspaceMatch ? workspaceMatch[1] : null,
  };
}

function targetMatchesDoubaoExpect(result, expect = {}) {
  if (!result || typeof result !== "object") return false;
  const url = typeof result.url === "string" ? result.url : "";
  const parsed = parseDoubaoTargetIds(url);
  const actualSession = url
    ? parsed.sessionId
    : hasNonEmptyId(result.sessionId)
    ? String(result.sessionId).trim()
    : null;
  const actualWorkspace = url
    ? parsed.workspaceId
    : hasNonEmptyId(result.workspaceId)
    ? String(result.workspaceId).trim()
    : null;
  if (
    expect.expectSessionId !== undefined &&
    String(actualSession || "") !== String(expect.expectSessionId)
  ) {
    return false;
  }
  if (
    expect.expectWorkspaceId !== undefined &&
    String(actualWorkspace || "") !== String(expect.expectWorkspaceId)
  ) {
    return false;
  }
  const pathname = extractDoubaoUrlPathname(url);
  const plainChat = pathname === "/chat" || pathname === "/chat/";
  if (expect.rejectSessionId !== undefined) {
    if (
      !plainChat &&
      (!actualSession || String(actualSession) === String(expect.rejectSessionId))
    ) {
      return false;
    }
  }
  if (expect.expectPlainChat && !plainChat) return false;
  return true;
}

function summarizeControl(data) {
  if (!data || typeof data !== "object") return data;
  return {
    ok: data.ok !== false,
    ...(data.error ? { error: data.error } : {}),
    ...(data.existed !== undefined ? { existed: Boolean(data.existed) } : {}),
    ...(data.workspaceId !== undefined ? { workspaceId: data.workspaceId } : {}),
    ...(data.projectId !== undefined ? { projectId: data.projectId } : {}),
    ...(data.sessionId !== undefined ? { sessionId: data.sessionId } : {}),
    ...(data.title !== undefined ? { title: data.title } : {}),
    // Keep the actionable failure diagnostics in the control trail too, so a
    // post-mortem of `res.control` explains *why* a control step failed instead
    // of only echoing a bare error code.
    ...pickDoubaoControlDiagnostics(data),
  };
}

/**
 * Diagnostics that must survive a control failure instead of being collapsed
 * into a bare `reason` string: trigger selector hit counts, sidebar/URL state
 * and the existing-project candidate list are what make
 * `create_trigger_not_found` / `workspace_path_unavailable` actionable.
 */
export function pickDoubaoControlDiagnostics(data) {
  if (!data || typeof data !== "object") return {};
  const picked = {};
  for (const key of [
    "workspace",
    "path",
    "projectCount",
    "candidates",
    "selectorHits",
    "triggerSelectors",
    "sidebarVisible",
    "url",
    "waitedMs",
    "hint",
    "message",
    "editorSelector",
    "editorEditable",
    "warnings",
    "matchedBy",
    "pathBindingUnverified",
    "waitState",
    "clickTarget",
  ]) {
    if (data[key] !== undefined) picked[key] = data[key];
  }
  return picked;
}

/**
 * Page-side preparation for the trusted-input path. Runs inside the Doubao
 * page: resolves the first provably editable composer node, focuses it, places
 * the caret at the end, clears the previous draft through the editing pipeline
 * and measures the resolved send button so the adapter can click it with a real
 * CDP mouse event instead of a synthetic element.click().
 */
function buildDoubaoComposerExpr(clear) {
  return `(() => {
  const CLEAR = ${clear ? "true" : "false"};
  const selectors = [
    '[data-testid="chat_input"] .ProseMirror',
    '[data-testid="chat_input"] [contenteditable="true"]',
    '[data-testid="chat_input"] textarea',
    '.ProseMirror[contenteditable="true"]',
    '.ProseMirror',
    'textarea',
    '[contenteditable="true"]'
  ];
  const editable = (el) => {
    if (!el) return false;
    if (String(el.tagName || '').toUpperCase() === 'TEXTAREA') return true;
    if (el.isContentEditable === true) return true;
    if (typeof el.getAttribute !== 'function') return false;
    return String(el.getAttribute('contenteditable') || '').toLowerCase() === 'true';
  };
  const visible = (el) => {
    try { return typeof el.getClientRects !== 'function' || el.getClientRects().length > 0; } catch (e) { return true; }
  };
  const disabled = (el) => {
    if (!el) return true;
    if (el.disabled === true) return true;
    try { return String(el.getAttribute('aria-disabled') || '').toLowerCase() === 'true'; } catch (e) { return false; }
  };
  const composerEl = (() => { try { return document.querySelector('[data-testid="chat_input"]'); } catch (e) { return null; } })();
  const findSendPoint = () => {
    const scopes = [];
    if (composerEl) scopes.push(composerEl);
    scopes.push(document);
    for (const scope of scopes) {
      let list = [];
      try { list = Array.from(scope.querySelectorAll('button')); } catch (e) { list = []; }
      for (const button of list) {
        const aria = typeof button.getAttribute === 'function' ? (button.getAttribute('aria-label') || '') : '';
        const testid = typeof button.getAttribute === 'function' ? (button.getAttribute('data-testid') || '') : '';
        const label = aria + testid + (button.innerText || button.textContent || '');
        if (!/send|发送/i.test(label)) continue;
        if (/stop|停止/i.test(aria)) continue;
        if (!visible(button) || disabled(button)) continue;
        try {
          const rect = button.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        } catch (e) { continue; }
      }
    }
    return null;
  };
  const sendPoint = findSendPoint();
  const sendButtonFound = sendPoint !== null;
  const composerTextLen = (() => { try { return String((composerEl || document.body || {}).textContent || '').length; } catch (e) { return 0; } })();
  const canvasInComposer = (() => { try { return !!composerEl && composerEl.querySelectorAll('canvas').length > 0; } catch (e) { return false; } })();
  const composerPoint = (() => {
    if (!composerEl) return null;
    try {
      const rect = composerEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      return { x: rect.left + rect.width / 2, y: rect.top + Math.min(rect.height / 2, 120) };
    } catch (e) { return null; }
  })();

  let editor = null;
  let editorSelector = null;
  for (const selector of selectors) {
    let node = null;
    try { node = document.querySelector(selector); } catch (e) { node = null; }
    if (node && editable(node)) { editor = node; editorSelector = selector; break; }
  }

  if (!editor) {
    // The live client can render the composer as a canvas-backed guidance
    // surface with no DOM-editable node at all. Nothing is safe to write into
    // here, so report the exact shape and let the adapter type through CDP
    // after a real click on the composer.
    if (!composerPoint) {
      return { ok: false, reason: 'editor_not_editable', composerFound: !!composerEl, editableCount: 0, sendButtonFound: false };
    }
    return {
      ok: true,
      mode: 'composer_focus',
      editorSelector: null,
      editorPoint: null,
      composerFound: true,
      composerPoint,
      composerTextLen,
      canvasInComposer,
      editableCount: 0,
      sendButtonFound,
      sendPoint
    };
  }

  try { editor.focus(); } catch (e) {}
  if (CLEAR) try {
    const doc = editor.ownerDocument || document;
    const range = doc.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  } catch (e) {}
  if (CLEAR) try {
    document.execCommand('selectAll', false, null);
    document.execCommand('delete', false, null);
  } catch (e) {}
  let editorPoint = null;
  try {
    const rect = editor.getBoundingClientRect();
    editorPoint = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  } catch (e) { editorPoint = null; }
  return {
    ok: true,
    mode: 'dom_editor',
    editorSelector,
    editorPoint,
    composerFound: !!composerEl,
    composerPoint,
    composerTextLen,
    canvasInComposer,
    editableCount: 1,
    sendButtonFound,
    sendPoint
  };
})()`;
}

const DOUBAO_PREPARE_COMPOSER_EXPR = buildDoubaoComposerExpr(true);
const DOUBAO_MEASURE_COMPOSER_EXPR = buildDoubaoComposerExpr(false);

/**
 * Trusted-input transport used when the page-side script cannot type (or when
 * the caller forces CDP input). It attaches once per escalation, focuses the
 * editable composer, types through `Input.insertText`, and — when the composer
 * exposes no clickable send button — presses it with a real
 * `Input.dispatchMouseEvent` pair instead of a blind Enter keydown.
 */
export function createDoubaoInputTransport(cdp) {
  const evaluateInSession = async (sessionId, expression, timeoutMs) => {
    const res = await cdp.send(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true, userGesture: true },
      sessionId,
      timeoutMs
    );
    if (res?.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description || res.exceptionDetails.text || "evaluate failed"
      );
    }
    return res?.result?.value;
  };

  return {
    async escalate({ targetId, text, clickSend = false, clear = true } = {}) {
      const out = {
        ok: false,
        inserted: false,
        clicked: false,
        sendButtonFound: false,
        editorSelector: null,
        mode: null,
        composerFound: false,
        canvasInComposer: false,
        insertVerified: null,
        sendTrigger: null,
        composerTextLenBefore: 0,
        composerTextLenAfter: null,
        stage: "attach",
        error: null,
      };
      let sessionId = null;
      try {
        const attached = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
        sessionId = attached?.sessionId || null;
        if (!sessionId) throw new Error("attachToTarget returned no sessionId");
      } catch (err) {
        out.error = String(err?.message || err);
        return out;
      }
      try {
        out.stage = "prepare";
        const prepared = await evaluateInSession(
          sessionId,
          clear ? DOUBAO_PREPARE_COMPOSER_EXPR : DOUBAO_MEASURE_COMPOSER_EXPR,
          8000
        );
        if (!prepared || prepared.ok !== true) {
          out.error = prepared?.reason || "editor_not_editable";
          return out;
        }
        out.editorSelector = prepared.editorSelector || null;
        out.sendButtonFound = prepared.sendButtonFound === true;
        out.mode = prepared.mode || "dom_editor";
        out.composerFound = prepared.composerFound === true;
        out.canvasInComposer = prepared.canvasInComposer === true;
        out.composerTextLenBefore = Number(prepared.composerTextLen) || 0;
        if (out.mode === "composer_focus" && clear && !prepared.composerPoint) {
          out.error = "composer_not_clickable";
          return out;
        }

        out.stage = "insertText";
        if (clear) {
          if (out.mode === "composer_focus" && prepared.composerPoint) {
            // Canvas-backed composer: focus it with a real click first, then
            // type. Input.insertText goes to the focused editing target, so this
            // is the only route when no DOM-editable node exists.
            const focusPoint = prepared.composerPoint;
            await cdp.send(
              "Input.dispatchMouseEvent",
              { type: "mouseMoved", x: focusPoint.x, y: focusPoint.y, button: "none", clickCount: 0 },
              sessionId,
              6000
            );
            await cdp.send(
              "Input.dispatchMouseEvent",
              { type: "mousePressed", x: focusPoint.x, y: focusPoint.y, button: "left", clickCount: 1 },
              sessionId,
              6000
            );
            await cdp.send(
              "Input.dispatchMouseEvent",
              { type: "mouseReleased", x: focusPoint.x, y: focusPoint.y, button: "left", clickCount: 1 },
              sessionId,
              6000
            );
            out.focusClickDispatched = true;
          }
          await cdp.send("Input.insertText", { text: String(text ?? "") }, sessionId, 10000);
          out.inserted = true;
          // Read back the composer footprint so a silent no-op is visible in the
          // escalation report instead of looking like success.
          try {
            const after = await evaluateInSession(sessionId, DOUBAO_MEASURE_COMPOSER_EXPR, 6000);
            out.composerTextLenAfter = Number(after?.composerTextLen) || 0;
            out.insertVerified = out.composerTextLenAfter > out.composerTextLenBefore;
            out.sendButtonFound = after?.sendButtonFound === true;
            if (after?.sendPoint) prepared.sendPoint = after.sendPoint;
          } catch {
            out.insertVerified = null;
          }
        }

        if (clickSend && prepared.sendButtonFound === true && prepared.sendPoint) {
          out.stage = "click";
          const point = prepared.sendPoint;
          await cdp.send(
            "Input.dispatchMouseEvent",
            { type: "mouseMoved", x: point.x, y: point.y, button: "none", clickCount: 0 },
            sessionId,
            6000
          );
          await cdp.send(
            "Input.dispatchMouseEvent",
            { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 },
            sessionId,
            6000
          );
          await cdp.send(
            "Input.dispatchMouseEvent",
            { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 },
            sessionId,
            6000
          );
          out.clicked = true;
          out.sendTrigger = "mouse";
        } else if (clickSend) {
          // No send button rendered (typical for an empty-composer client where
          // the button only appears once a draft exists): press Enter through
          // CDP, which lands in the real editing pipeline.
          out.stage = "pressEnter";
          const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: "\r" };
          await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...key }, sessionId, 6000);
          await cdp.send("Input.dispatchKeyEvent", { type: "char", ...key }, sessionId, 6000);
          await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...key }, sessionId, 6000);
          out.clicked = true;
          out.sendTrigger = "enter";
        }
        // A requested send that produced neither a mouse click nor an Enter
        // press is a silent no-op: never report success for it.
        if (clickSend && out.clicked !== true) {
          out.error = prepared.sendButtonFound === true ? "send_point_missing" : "send_trigger_missing";
          out.stage = "send";
          out.ok = false;
          return out;
        }
        out.stage = "done";
        out.ok = true;
        return out;
      } catch (err) {
        out.error = String(err?.message || err);
        return out;
      } finally {
        try {
          await cdp.send("Target.detachFromTarget", { sessionId }, undefined, 3000);
        } catch {
          /* ignore */
        }
      }
    },
  };
}

export function createDoubaoAdapter(scriptsDir, deps = {}) {
  const statusScriptPath = path.join(scriptsDir, "check_doubao_status.js");
  const sendScriptPath = path.join(scriptsDir, "send_doubao_prompt.js");
  const controlScriptPath = path.join(scriptsDir, "doubao_control.js");
  const Cdp = deps.CdpClient || CdpClient;
  const injectedWsDeps = {
    ...(deps.resolveDoubaoWsUrlDeps && typeof deps.resolveDoubaoWsUrlDeps === "object"
      ? deps.resolveDoubaoWsUrlDeps
      : {}),
    ...(deps.doubaoWsDeps && typeof deps.doubaoWsDeps === "object" ? deps.doubaoWsDeps : {}),
  };
  for (const key of [
    "env",
    "activePortPath",
    "exePath",
    "port",
    "probeDoubaoHttp",
    "isDoubaoRunning",
    "execFileSync",
    "platform",
    "restartDoubaoWithCdp",
    "launchDoubaoDetached",
    "waitForDoubaoWs",
    "sleep",
    "now",
    "autoLaunch",
    "autoRestartWithCdp",
    "stopTimeoutMs",
    "cdpTimeoutMs",
    "processPollMs",
    "cdpPollMs",
    "fileExists",
    "exeExists",
    "readDoubaoConfig",
    "withOperationLock",
  ]) {
    if (deps[key] !== undefined && injectedWsDeps[key] === undefined) {
      injectedWsDeps[key] = deps[key];
    }
  }
  const resolveWs =
    typeof deps.resolveDoubaoWsUrl === "function"
      ? deps.resolveDoubaoWsUrl
      : () => resolveDoubaoWsUrl(injectedWsDeps);
  const cdp = deps.cdp || new Cdp(resolveWs);
  const evaluate = deps.evalInTarget || evalInTarget;
  const read = deps.readScript || readScript;
  const wait = deps.sleep || sleep;
  const inputTransport =
    deps.doubaoInputTransport && typeof deps.doubaoInputTransport.escalate === "function"
      ? deps.doubaoInputTransport
      : createDoubaoInputTransport(cdp);
  const now = typeof deps.now === "function" ? deps.now : Date.now;
  const runOperationLock =
    typeof deps.withOperationLock === "function" ? deps.withOperationLock : withOperationLock;
  const readActiveLeases =
    typeof deps.listActiveLeases === "function" ? deps.listActiveLeases : listActiveLeases;
  const leasedByOther =
    typeof deps.isLeasedByOther === "function" ? deps.isLeasedByOther : isLeasedByOther;
  const claimLease = typeof deps.acquireLease === "function" ? deps.acquireLease : acquireLease;
  const dropLease = typeof deps.releaseLease === "function" ? deps.releaseLease : releaseLease;
  const envVars =
    deps.env && typeof deps.env === "object" ? deps.env : process.env;
  const workspaceMapPath =
    (typeof deps.workspaceMapPath === "string" && deps.workspaceMapPath.trim()) ||
    resolveDoubaoWorkspaceMapPath(envVars);

  function readWorkspaceMap() {
    if (typeof deps.readWorkspaceMap === "function") {
      try {
        return normalizeWorkspaceMapFile(deps.readWorkspaceMap());
      } catch {
        return {};
      }
    }
    try {
      const text = fs.readFileSync(workspaceMapPath, "utf8");
      return normalizeWorkspaceMapFile(JSON.parse(text));
    } catch {
      return {};
    }
  }

  function writeWorkspaceMap(map) {
    const tmpPath = `${workspaceMapPath}.${process.pid}.${Date.now()}.${Math.random()
      .toString(36)
      .slice(2, 8)}.tmp`;
    try {
      fs.mkdirSync(path.dirname(workspaceMapPath), { recursive: true });
      fs.writeFileSync(tmpPath, `${JSON.stringify(map, null, 2)}\n`, "utf8");
      fs.renameSync(tmpPath, workspaceMapPath);
    } catch {
      try {
        fs.unlinkSync(tmpPath);
      } catch {}
    }
  }

  function persistWorkspaceBinding(binding) {
    if (!binding || typeof binding !== "object") return;
    const norm = normalizeWorkspacePath(
      binding.normPath || binding.path || binding.workspace || binding.workspacePath
    );
    const workspaceId =
      binding.workspaceId !== undefined && binding.workspaceId !== null
        ? String(binding.workspaceId).trim()
        : binding.projectId !== undefined && binding.projectId !== null
        ? String(binding.projectId).trim()
        : "";
    if (!norm || !workspaceId) return;
    const entry = {
      workspaceId,
      path: String(binding.path || binding.workspace || binding.workspacePath || norm),
      title: String(binding.title || binding.name || ""),
    };
    if (typeof deps.saveWorkspaceMap === "function") {
      try {
        deps.saveWorkspaceMap(entry, norm);
      } catch {}
      return;
    }
    const current = readWorkspaceMap();
    current[norm] = entry;
    writeWorkspaceMap(current);
  }

  function persistWorkspaceBindingsFromControl(data) {
    if (!data || typeof data !== "object") return;
    if (data.workspaceBinding && typeof data.workspaceBinding === "object") {
      persistWorkspaceBinding(data.workspaceBinding);
    }
  }

  async function listTabs() {
    const result = await cdp.send("Target.getTargets");
    const infos = Array.isArray(result?.targetInfos) ? result.targetInfos : [];
    return infos
      .filter((t) => t.type === "page")
      .map((t) => ({ targetId: t.targetId, title: t.title || "", url: t.url || "" }));
  }

  async function resolveTarget({ targetId, urlContains } = {}) {
    const tabs = await listTabs();
    if (tabs.length === 0) throw new Error("No open page target found in Doubao desktop client.");
    const picked = pickDoubaoTarget(tabs, { targetId, urlContains });
    if (!picked) {
      throw new Error(
        "No Doubao chat/workspace page target found (only background/launcher/preheat helper pages are open)."
      );
    }
    return picked;
  }

  /** Read-only health probe of one view (never types, never focuses). */
  async function probeViewHealth(target, timeoutMs = 8000) {
    const fnSrc = read(statusScriptPath);
    const data = await evaluate(cdp, target.targetId, `(${fnSrc})()`, timeoutMs);
    if (!data || typeof data !== "object") {
      return { ok: false, error: "status_probe_empty" };
    }
    if (data.ok === false) {
      return { ok: false, error: String(data.error || "status_probe_failed") };
    }
    return { ok: true, ...data };
  }

  function activeLeaseList() {
    try {
      const leases = readActiveLeases();
      return Array.isArray(leases) ? leases : [];
    } catch {
      return [];
    }
  }

  /**
   * Discover every Doubao chat view (multi `viewId` surfaces included) and,
   * optionally, attach the live health verdict + lease occupancy of each.
   * Helper pages (background/preheat/drive iframe/devtools) are dropped; a
   * launcher page that hosts a real chat surface is kept.
   */
  async function listViews(options = {}) {
    const withHealth = options.withHealth !== false;
    const tabs = await listTabs();
    const chatTabs = tabs.filter((tab) => isDoubaoChatViewUrl(tab.url));
    const base = chatTabs.length
      ? chatTabs
      : tabs.filter((tab) => !isExcludedDoubaoPage(tab.url));
    const leases = activeLeaseList();
    return await Promise.all(
      base.map(async (tab) => {
        let health = null;
        if (withHealth) {
          try {
            health = await probeViewHealth(tab, options.healthTimeoutMs);
          } catch (err) {
            health = { ok: false, error: String(err?.message || err) };
          }
        }
        const sessionId = health && health.ok ? trimId(health.sessionId) : "";
        let lease = null;
        try {
          lease = findDoubaoViewLease(
            { targetId: tab.targetId, sessionId },
            { leases, now: now() }
          );
        } catch {
          lease = null;
        }
        return normalizeDoubaoView(tab, { health, lease });
      })
    );
  }

  /**
   * Open an extra Doubao view through CDP `Target.createTarget` (opt-in
   * `autoOpenView:true`). A freshly created target counts only once it probes
   * healthy; otherwise it is closed again and the caller degrades to
   * `no_free_doubao_view`. Never used unless explicitly requested.
   */
  async function openDoubaoView(args = {}) {
    const url = trimId(args.openViewUrl) || "doubao://doubao-launcher/chat";
    let created = null;
    try {
      created = await cdp.send("Target.createTarget", { url });
    } catch (err) {
      return { ok: false, error: `createTarget failed: ${String(err?.message || err)}` };
    }
    const targetId = trimId(created?.targetId);
    if (!targetId) {
      return { ok: false, error: "createTarget returned no targetId" };
    }
    const rawTimeout = Number(args.openViewTimeoutMs);
    const timeoutMs =
      Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(20000, rawTimeout) : 8000;
    const deadline = now() + timeoutMs;
    let lastView = null;
    while (now() < deadline) {
      try {
        const tab = (await listTabs()).find((item) => item.targetId === targetId);
        const health = await probeViewHealth(tab || { targetId }, 6000);
        lastView = normalizeDoubaoView(tab || { targetId, url }, { health });
        if (lastView.healthy) {
          return {
            ok: true,
            openView: true,
            view: lastView,
            targetId: lastView.targetId,
            viewId: lastView.viewId || null,
            url: lastView.url || url,
            sessionId: lastView.sessionId || null,
          };
        }
      } catch {
        // Target may still be loading; keep polling until the deadline.
      }
      await wait(200);
    }
    try {
      await cdp.send("Target.closeTarget", { targetId });
    } catch {}
    return {
      ok: false,
      error: "opened_view_not_editable",
      targetId,
      view: lastView ? summarizeDoubaoView(lastView) : null,
    };
  }

  /**
   * Pick the view that will serve this dispatch.
   *
   * - explicit `targetId` / `viewId` -> that view (precise continue);
   * - `sessionId` -> the view currently showing that conversation;
   * - otherwise the next healthy, unleased view (own running jobs included),
   *   skipping fake views whose editor never mounted (`editorEditable:false`).
   *
   * When every healthy view is taken: `autoOpenView:true` opens a fresh view,
   * else the caller receives a structured `no_free_doubao_view`.
   */
  async function resolveViewForDispatch(args = {}, options = {}) {
    const includeOwnActiveJobs = options.includeOwnActiveJobs !== false;
    const ignoreLeases = options.ignoreLeases === true;
    const views = await listViews({ withHealth: true });
    if (!views.length) {
      if (options.fallbackToLegacy === true) return { ok: false, reason: "no_doubao_view" };
      return {
        ok: false,
        reason: "no_doubao_view",
        code: "no_doubao_view",
        error:
          "No Doubao chat view target found (only background/launcher/preheat helper pages are open).",
        views: [],
      };
    }
    const leases = ignoreLeases ? [] : activeLeaseList();
    const owner = trimId(args.conversationId || args.ownerConversationId);
    const sessionId =
      options.routeByConversation === true
        ? trimId(args.sessionId || args.conversationId)
        : trimId(args.sessionId);
    const picked = pickDoubaoView(views, {
      targetId: args.targetId,
      urlContains: args.urlContains,
      sessionId: sessionId || undefined,
      ownerConversationId: owner,
      includeOwnActiveJobs,
      leases,
      now: now(),
      occupiedTargetIds: args.occupiedTargetIds,
      isLeasedByOther: ignoreLeases
        ? null
        : (resourceKey, ownerId) => leasedByOther(resourceKey, ownerId),
    });
    if (picked.ok) return picked;
    // Hard kill switch: DOUBAO_AUTO_OPEN_VIEW=0 disables view creation even if
    // a caller passes autoOpenView:true (Target.createTarget is opt-in and not
    // exercised against the live client by this integration).
    const autoOpenDisabled =
      String((envVars && envVars.DOUBAO_AUTO_OPEN_VIEW) || "").trim() === "0";
    if (
      args.autoOpenView === true &&
      !autoOpenDisabled &&
      picked.reason === "no_free_doubao_view" &&
      args.dryRun !== true
    ) {
      const opened = await openDoubaoView(args);
      if (opened.ok) return opened;
      return {
        ...picked,
        autoOpenView: {
          attempted: true,
          ok: false,
          error: String(opened.error || "auto_open_view_failed"),
        },
      };
    }
    if (args.autoOpenView === true && autoOpenDisabled && picked.reason === "no_free_doubao_view") {
      return {
        ...picked,
        autoOpenView: {
          attempted: false,
          ok: false,
          error: "auto_open_view_disabled_by_env",
        },
      };
    }
    return picked;
  }

  /** Structured failure payload for a view-selection dead end. */
  function viewFailureResult(resolved, extra = {}) {
    const reason = trimId(resolved?.reason) || "no_free_doubao_view";
    const error =
      reason === "no_free_doubao_view"
        ? "All healthy Doubao views are leased or busy (no_free_doubao_view; includes the caller's own running jobs). Pass autoOpenView:true to open a fresh view."
        : trimId(resolved?.error) || reason;
    return {
      worker: "doubao",
      ok: false,
      reason,
      error,
      ...(resolved && resolved.targetId ? { targetId: resolved.targetId } : {}),
      ...(resolved && resolved.sessionId ? { sessionId: resolved.sessionId } : {}),
      ...(resolved && resolved.busy ? { busy: true } : {}),
      ...(resolved && Array.isArray(resolved.views) ? { views: resolved.views } : {}),
      ...(resolved && resolved.autoOpenView ? { autoOpenView: resolved.autoOpenView } : {}),
      ...extra,
    };
  }

  /**
   * Claim the picked view BEFORE the DOM work, so two concurrent dispatches
   * from the same supervisor can never both choose the same view. Mirrors
   * gemini-web's provisional leases; server-side `acquireWebLeases` later
   * refreshes the same jobKey with targetId+sessionId.
   */
  function claimViewLease(view, owner, jobKey) {
    if (!owner) return null;
    const keys = doubaoViewLeaseKeys(view.targetId, "");
    const claimed = [];
    const rollback = () => {
      for (const key of claimed) {
        try {
          dropLease(key, { conversationId: owner, jobKey });
        } catch {}
      }
    };
    for (const resourceKey of keys) {
      let lease = null;
      try {
        lease = claimLease({
          resourceKey,
          worker: "doubao",
          conversationId: owner,
          targetId: trimId(view.targetId),
          jobKey,
        });
      } catch {
        lease = null;
      }
      if (!lease) {
        rollback();
        return null;
      }
      claimed.push(resourceKey);
    }
    return claimed;
  }

  async function waitForReady(target, expect = {}, timeoutMs = 8000) {
    const deadline = now() + timeoutMs;
    const fnSrc = read(controlScriptPath);
    let last = null;
    while (now() < deadline) {
      try {
        last = await evaluate(
          cdp,
          target.targetId,
          `(${fnSrc})("__ready", ${JSON.stringify({ timeoutMs: 1000, ...expect })})`,
          6000
        );
      } catch {
        last = null;
      }
      if (last && last.ok !== false && last.ready === true) return last;
      await wait(150);
    }
    return last;
  }

  function expectedReadyFor(action, args, data) {
    const expect = {};
    const wsId = data?.workspaceId ?? data?.projectId ?? args?.workspaceId ?? args?.projectId;
    if (
      (action === "open_workspace" || action === "new_chat") &&
      hasNonEmptyId(wsId)
    ) {
      expect.expectWorkspaceId = String(wsId).trim();
    } else if (action === "open_conversation") {
      // `conversationId` is the supervisor identity, NOT a Doubao chat id:
      // accepting it here pinned the readiness probe to a UUID that can never
      // match /chat/<digits> and reported `control_not_ready` forever.
      const sid = args?.sessionId || args?.expectedSessionId || data?.sessionId;
      if (hasNonEmptyId(sid)) expect.expectSessionId = String(sid).trim();
    } else if (action === "new_chat") {
      // A pure new-chat click may stay on /chat/ or immediately redirect to
      // /chat/<newSessionId>. Accept either, but never the old conversation.
      if (hasNonEmptyId(data?.previousSessionId)) {
        expect.rejectSessionId = String(data.previousSessionId).trim();
      }
    }
    return expect;
  }

  function controlNotReady(data, ready) {
    const merged =
      ready && typeof ready === "object"
        ? {
            ...(data && typeof data === "object" ? data : {}),
            url: ready.url ?? data?.url ?? null,
            sessionId:
              ready.sessionId !== undefined ? ready.sessionId : data?.sessionId ?? null,
            workspaceId:
              ready.workspaceId !== undefined ? ready.workspaceId : data?.workspaceId ?? null,
            ready: ready.ready === true,
            editorReady: ready.editorReady === true,
          }
        : {
            ...(data && typeof data === "object" ? data : {}),
            url: data?.url ?? null,
            sessionId: data?.sessionId ?? null,
            workspaceId: data?.workspaceId ?? null,
            ready: data?.ready === true,
            editorReady: data?.editorReady === true,
          };
    return {
      ...merged,
      ok: false,
      error: "control_not_ready",
      url: merged.url ?? null,
      sessionId: merged.sessionId ?? null,
      workspaceId: merged.workspaceId ?? null,
    };
  }

  async function finishControl(action, args, target) {
    const fnSrc = read(controlScriptPath);
    const scriptArgs = args && typeof args === "object" ? { ...args } : {};
    const workspaceScoped =
      action === "create_workspace" ||
      action === "open_workspace" ||
      (action === "new_chat" &&
        (scriptArgs.workspacePath ||
          scriptArgs.path ||
          scriptArgs.workspaceId !== undefined ||
          scriptArgs.projectId !== undefined ||
          scriptArgs.workspaceTitle ||
          scriptArgs.title));
    if (workspaceScoped && scriptArgs.workspaceMap === undefined) {
      const map = readWorkspaceMap();
      if (Object.keys(map).length) scriptArgs.workspaceMap = map;
    }
    let data = null;
    try {
      data = await evaluate(
        cdp,
        target.targetId,
        `(${fnSrc})(${JSON.stringify(action)}, ${JSON.stringify(scriptArgs)})`,
        15000
      );
    } catch (err) {
      const message = String(err?.message || err);
      if (!/context was destroyed|Cannot find context|Inspected target navigated|Execution context/i.test(message)) {
        throw err;
      }
      const expect = expectedReadyFor(action, args, {});
      const ready = await waitForReady(target, expect, 10000);
      data = {
        ok: true,
        navigating: true,
        url: ready?.url,
        sessionId: ready?.sessionId ?? null,
        workspaceId: ready?.workspaceId ?? null,
        ready: ready?.ready === true,
        editorReady: ready?.editorReady === true,
      };
    }
    if (!data || typeof data !== "object") {
      return { ok: false, error: "control_not_ready", url: null, sessionId: null, workspaceId: null };
    }
    persistWorkspaceBindingsFromControl(data);
    if (data.ok === false) return data;
    if (!DOUBAO_NAV_ACTIONS.has(action)) return data;

    let expect = expectedReadyFor(action, args, data);
    const effectivelyReady =
      data.ok !== false &&
      (data.ready === true || data.editorReady === true) &&
      data.ready !== false &&
      data.editorReady !== false;
    const needsReadyWait =
      data.navigating === true ||
      data.editorReady === false ||
      data.ready === false ||
      !effectivelyReady;
    if (needsReadyWait) {
      const ready = await waitForReady(target, expect, 8000);
      const waitReadyOk =
        ready &&
        ready.ok !== false &&
        ready.ready === true &&
        ready.editorReady !== false;
      if (!waitReadyOk) return controlNotReady(data, ready);
      data = {
        ...data,
        navigating: false,
        ready: true,
        editorReady: true,
        url: ready.url || data.url,
        sessionId:
          ready.sessionId !== undefined ? ready.sessionId : data.sessionId ?? null,
        workspaceId:
          ready.workspaceId !== undefined ? ready.workspaceId : data.workspaceId ?? null,
      };
      expect = expectedReadyFor(action, args, data);
    }
    if (!targetMatchesDoubaoExpect(data, expect)) {
      return controlNotReady(data, null);
    }
    return { ...data, ok: true };
  }

  async function controlInternal(args = {}, preTarget = null) {
    const rawAction = String(args.action || "").trim();
    const action = DOUBAO_ACTION_ALIASES[rawAction] || rawAction;
    if (!action) {
      return { worker: "doubao", ok: false, error: "missing_action", actions: DOUBAO_ACTIONS };
    }
    if (!DOUBAO_ACTIONS.includes(action)) {
      return {
        worker: "doubao",
        ok: false,
        error: "unknown_action",
        action: rawAction,
        actions: DOUBAO_ACTIONS,
        aliases: Object.keys(DOUBAO_ACTION_ALIASES),
      };
    }
    if (action === "tabs") {
      let views = await listViews({ withHealth: args.health !== false });
      const rawLimit = Number(args.limit);
      if (Number.isFinite(rawLimit) && rawLimit > 0) {
        views = views.slice(0, Math.floor(rawLimit));
      }
      const summary = summarizeDoubaoViews(views);
      return {
        worker: "doubao",
        ok: true,
        count: summary.length,
        healthyCount: summary.filter((view) => view.healthy).length,
        leasedCount: summary.filter((view) => view.leased).length,
        views: summary,
        // Backwards-compatible alias for callers that still read `tabs`.
        tabs: summary,
      };
    }
    const target =
      preTarget ||
      (await resolveTarget({ targetId: args.targetId, urlContains: args.urlContains }));
    if (action === "inspect") {
      const status = await evaluate(cdp, target.targetId, `(${read(statusScriptPath)})()`, 10000);
      let workspaceCount = 0;
      let recentCount = 0;
      try {
        const wsData = await finishControl("workspaces", {}, target);
        const wsList = wsData?.workspaces || wsData?.projects || [];
        workspaceCount = Array.isArray(wsList) ? wsList.length : 0;
      } catch {}
      try {
        const convData = await finishControl("conversations", {}, target);
        recentCount = Array.isArray(convData?.conversations) ? convData.conversations.length : 0;
      } catch {}
      return {
        url: status?.url || null,
        title: status?.title || null,
        sessionId: status?.sessionId || null,
        workspaceId: status?.workspaceId || null,
        state: status?.state || null,
        textboxReady: Boolean(status?.textboxReady),
        workspaceCount,
        recentCount,
      };
    }
    const payload = { ...args };
    delete payload.action;
    delete payload.targetId;
    delete payload.urlContains;
    delete payload.worker;
    if (action === "new_chat") {
      payload.chatMode =
        payload.chatMode === "chat"
          ? "chat"
          : payload.chatMode === "task"
          ? "task"
          : resolveDoubaoDefaultChatMode();
    }
    const data = await finishControl(action, payload, target);
    if (action === "workspaces") {
      const projects = Array.isArray(data?.workspaces)
        ? data.workspaces
        : Array.isArray(data?.projects)
        ? data.projects
        : [];
      return {
        worker: "doubao",
        targetId: target.targetId,
        ok: data?.ok !== false,
        workspaces: compactDoubaoWorkspaces(projects, {
          verbose: args.verbose === true,
          limit: args.limit,
        }),
      };
    }
    if (action === "conversations") {
      const list = Array.isArray(data?.conversations) ? data.conversations : [];
      return {
        worker: "doubao",
        targetId: target.targetId,
        ok: data?.ok !== false,
        conversations: compactDoubaoConversations(list, {
          verbose: args.verbose === true,
          limit: args.limit,
        }),
      };
    }
    return { worker: "doubao", targetId: target.targetId, ...data };
  }

  async function control(args = {}) {
    const rawAction = String(args.action || "").trim();
    const action = DOUBAO_ACTION_ALIASES[rawAction] || rawAction;
    if (!action || !DOUBAO_ACTIONS.includes(action) || action === "tabs") {
      return await controlInternal(args);
    }
    // Only actions that MUTATE the view must respect another job's lease; a
    // read-only listing (workspaces / conversations / inspect) may still run on
    // a busy view — it just must not serialize behind it.
    const mutating = DOUBAO_MUTATING_CONTROL_ACTIONS.includes(action);
    const resolved = await resolveViewForDispatch(args, {
      includeOwnActiveJobs: false,
      ignoreLeases: !mutating,
      routeByConversation: true,
    });
    if (!resolved.ok) {
      // Never hijack a running view: a route change on a fully leased client is
      // a hard stop with the per-view summary attached.
      if (mutating && resolved.reason === "no_free_doubao_view") {
        return viewFailureResult(resolved);
      }
      // Otherwise keep the legacy route (explicit targetId / URL rank), which
      // also preserves the historical hard error for a missing target.
      return await controlInternal(args);
    }
    // Per-view lock: View A control/re-route never serializes behind View B.
    const target = resolved.view;
    return await runOperationLock(
      viewOperationLockName(DOUBAO_VIEW_LOCK_NAMESPACE, target.targetId),
      () => controlInternal(args, target)
    );
  }

  async function sendInternal(args = {}, preTarget = null) {
    const target = preTarget || (await resolveTarget(args));
    const prompt = typeof args.prompt === "string" ? args.prompt : "";
    const chatMode =
      args.chatMode === "chat"
        ? "chat"
        : args.chatMode === "task"
        ? "task"
        : resolveDoubaoDefaultChatMode();
    const sessionIdArg =
      typeof args.sessionId === "string" && args.sessionId.trim() ? args.sessionId.trim() : "";
    let workspaceIdArg =
      typeof args.workspaceId === "string" && args.workspaceId.trim() ? args.workspaceId.trim() : "";
    let workspacePathArg =
      typeof args.workspacePath === "string" && args.workspacePath.trim() ? args.workspacePath.trim() : "";
    let workspaceTitleArg =
      typeof args.workspaceTitle === "string" && args.workspaceTitle.trim() ? args.workspaceTitle.trim() : "";
    const workspaceArg =
      typeof args.workspace === "string" && args.workspace.trim() ? args.workspace.trim() : "";
    if (workspaceArg && !sessionIdArg) {
      const listRes = await finishControl("workspaces", {}, target);
      if (!listRes || listRes.ok === false) {
        return {
          worker: "doubao",
          targetId: target.targetId,
          ok: false,
          reason: listRes?.error || "workspace_list_failed",
        };
      }
      const projects = Array.isArray(listRes.workspaces)
        ? listRes.workspaces
        : Array.isArray(listRes.projects)
        ? listRes.projects
        : [];
      const key = workspaceArg;
      const keyLower = key.toLowerCase();
      const keyNorm = normalizeWorkspacePath(key);
      const projectIdOf = (p) => String(p.projectId ?? p.workspaceId ?? p.id ?? "");
      const projectNameOf = (p) => String(p.title ?? p.name ?? "");
      let match = projects.find((p) => projectIdOf(p) === key);
      if (!match) {
        match = projects.find((p) => projectNameOf(p).trim().toLowerCase() === keyLower);
      }
      if (!match) {
        match = projects.find((p) => {
          const folders = Array.isArray(p.folders) ? p.folders : [];
          if (folders.some((f) => normalizeWorkspacePath(f?.workspace) === keyNorm)) return true;
          return normalizeWorkspacePath(p.workspacePath) === keyNorm;
        });
      }
      if (!match) {
        const workspaceMap = readWorkspaceMap();
        const cached = workspaceMap[keyNorm];
        if (cached && cached.workspaceId) {
          match = projects.find((p) => projectIdOf(p) === String(cached.workspaceId)) || null;
        }
      }
      if (!match) {
        const baseNorm = normalizeDoubaoWorkspaceName(doubaoWorkspaceBaseName(key));
        if (baseNorm) {
          const nameMatches = projects.filter(
            (p) => normalizeDoubaoWorkspaceName(projectNameOf(p)) === baseNorm
          );
          if (nameMatches.length === 1) {
            match = nameMatches[0];
          } else if (nameMatches.length > 1) {
            return {
              worker: "doubao",
              targetId: target.targetId,
              ok: false,
              reason: "workspace_name_ambiguous",
              error: "workspace_name_ambiguous",
              workspace: key,
              projectCount: projects.length,
              matchedBy: "name",
              candidates: projects.slice(0, 20).map((p) => ({
                workspaceId: projectIdOf(p),
                title: projectNameOf(p),
              })),
              hint:
                "Multiple projects share the normalized name of this path; pass workspaceId or forceCreate:true to create a separate project deliberately.",
            };
          }
        }
      }
      if (match) {
        workspaceIdArg = projectIdOf(match);
        if (!workspaceTitleArg) workspaceTitleArg = projectNameOf(match);
        if (!workspacePathArg) {
          const folders = Array.isArray(match.folders) ? match.folders : [];
          const primary = folders.find((f) => f && f.isPrimary) || folders[0] || null;
          workspacePathArg = String(match.workspacePath || (primary && primary.workspace) || "");
        }
      } else if (looksLikeLocalPath(key)) {
        // The live sidebar never exposes folderPath; a local path that matches
        // no cached/name binding is passed through so create_workspace can make
        // a verified decision instead of deadlocking with an unavailable error.
        workspacePathArg = workspacePathArg || key;
      } else {
        return {
          worker: "doubao",
          targetId: target.targetId,
          ok: false,
          reason: "workspace_not_found",
          workspace: key,
          available: projects
            .slice(0, 20)
            .map((p) => String(p.title ?? p.name ?? p.projectId ?? "")),
        };
      }
    }
    const hasWorkspace = Boolean(workspaceIdArg || workspacePathArg || workspaceTitleArg);
    const wantNewChat =
      args.newChat === undefined
        ? sessionIdArg || hasWorkspace
          ? false
          : resolveDoubaoDefaultNewChat()
        : Boolean(args.newChat);

    let route = "stay";
    let switchedConversation = false;
    let newChat = false;
    let workspaceId = workspaceIdArg || null;
    let workspaceTitle = workspaceTitleArg || null;
    let workspaceCreated = false;
    const controlLog = [];

    if (!args.dryRun) {
      if (sessionIdArg) {
        route = "session";
        const res = await finishControl("open_conversation", { sessionId: sessionIdArg }, target);
        controlLog.push({ action: "open_conversation", ...summarizeControl(res) });
        if (!res || res.ok === false) {
          return {
            worker: "doubao",
            targetId: target.targetId,
            ok: false,
            reason: res?.error || "open_conversation_failed",
            route,
            control: controlLog,
          };
        }
        switchedConversation = true;
        newChat = false;
      } else if (hasWorkspace) {
        route = "workspace";
        if (workspacePathArg && !workspaceIdArg) {
          const created = await finishControl(
            "create_workspace",
            {
              path: workspacePathArg,
              ...(workspaceTitleArg ? { title: workspaceTitleArg } : {}),
              ...(args.forceCreate ? { forceCreate: true } : {}),
            },
            target
          );
          controlLog.push({ action: "create_workspace", ...summarizeControl(created) });
          if (!created || created.ok === false) {
            return {
              worker: "doubao",
              targetId: target.targetId,
              ok: false,
              reason: created?.error || "create_workspace_failed",
              error: created?.error || "create_workspace_failed",
              route,
              control: controlLog,
              ...pickDoubaoControlDiagnostics(created),
            };
          }
          workspaceId = created.workspaceId || created.projectId || workspaceId;
          workspaceCreated = created.existed === false;
          workspaceTitle = workspaceTitleArg || created.title || created.name || workspaceTitle;
          if (!workspaceId) {
            return {
              worker: "doubao",
              targetId: target.targetId,
              ok: false,
              reason: "workspace_id_missing",
              route,
              control: controlLog,
            };
          }
        }
        const opened = await finishControl(
          "open_workspace",
          {
            ...(workspaceId ? { workspaceId } : {}),
            ...(workspaceTitle ? { title: workspaceTitle } : {}),
            ...(workspacePathArg ? { path: workspacePathArg } : {}),
          },
          target
        );
        controlLog.push({ action: "open_workspace", ...summarizeControl(opened) });
        if (!opened || opened.ok === false) {
          return {
            worker: "doubao",
            targetId: target.targetId,
            ok: false,
            reason: opened?.error || "open_workspace_failed",
            error: opened?.error || "open_workspace_failed",
            route,
            control: controlLog,
            ...pickDoubaoControlDiagnostics(opened),
          };
        }
        workspaceId = opened.workspaceId || opened.projectId || workspaceId;
        workspaceTitle = workspaceTitle || opened.title || opened.name || null;
        newChat = true;
      } else if (wantNewChat) {
        route = "new_chat";
        const res = await finishControl("new_chat", { chatMode }, target);
        controlLog.push({ action: "new_chat", ...summarizeControl(res) });
        if (!res || res.ok === false) {
          return {
            worker: "doubao",
            targetId: target.targetId,
            ok: false,
            reason: res?.error || "new_chat_failed",
            route,
            control: controlLog,
          };
        }
        newChat = true;
        workspaceId = res.workspaceId || null;
        workspaceTitle = res.workspaceTitle || workspaceTitle;
      } else {
        route = "stay";
        newChat = false;
      }
    } else if (sessionIdArg) {
      route = "session";
    } else if (hasWorkspace) {
      route = "workspace";
    } else {
      route = wantNewChat ? "new_chat" : "stay";
    }

    if (!args.dryRun) {
      const preExpect = {};
      if (route === "session" && sessionIdArg) {
        preExpect.expectSessionId = sessionIdArg;
      } else if (route === "workspace") {
        if (!hasNonEmptyId(workspaceId)) {
          const failure = {
            worker: "doubao",
            targetId: target.targetId,
            ok: false,
            reason: "target_not_ready",
            error: "control_not_ready",
            route,
            url: null,
            sessionId: null,
            workspaceId: workspaceId ?? null,
          };
          if (controlLog.length) failure.control = controlLog;
          return failure;
        }
        preExpect.expectWorkspaceId = String(workspaceId).trim();
      } else if (route === "new_chat" && hasNonEmptyId(workspaceId)) {
        preExpect.expectWorkspaceId = String(workspaceId).trim();
      }
      const preReady = await waitForReady(target, preExpect, 5000);
      const preReadyOk =
        preReady &&
        preReady.ok !== false &&
        preReady.ready === true &&
        preReady.editorReady !== false;
      if (!preReadyOk || !targetMatchesDoubaoExpect(preReady, preExpect)) {
        const failure = {
          worker: "doubao",
          targetId: target.targetId,
          ok: false,
          reason: "target_not_ready",
          error: "control_not_ready",
          route,
          url: preReady?.url ?? null,
          sessionId: preReady?.sessionId ?? null,
          workspaceId: preReady?.workspaceId ?? null,
        };
        if (preExpect.expectSessionId) failure.expectedSessionId = preExpect.expectSessionId;
        if (preExpect.expectWorkspaceId) failure.expectedWorkspaceId = preExpect.expectWorkspaceId;
        if (controlLog.length) failure.control = controlLog;
        return failure;
      }
    }

    const options = {
      dryRun: Boolean(args.dryRun),
      clearExisting: args.clearExisting !== false,
      waitMs: typeof args.waitMs === "number" ? args.waitMs : 1500,
      workspaceId: workspaceId || undefined,
      workspaceTitle: workspaceTitle || undefined,
      workspaceCreated,
      switchedConversation,
      newChat,
      chatMode,
    };
    const fnSrc = read(sendScriptPath);
    const evaluateSend = async (opts) =>
      await evaluate(
        cdp,
        target.targetId,
        `(${fnSrc})(${JSON.stringify(prompt)}, ${JSON.stringify(opts)})`,
        Math.max(12000, (Number(opts.waitMs) || 0) + 8000)
      );
    const isPlainObject = (value) =>
      Boolean(value) && typeof value === "object" && !Array.isArray(value);
    const snapshotAttempt = (d) => ({
      reason: d?.reason ?? null,
      editorSelector: d?.editorSelector ?? null,
      editorEditable: d?.editorEditable ?? null,
      sendButtonFound: d?.sendButtonFound === true,
      writeTextLength: d?.writeTextLength ?? 0,
      clicked: d?.clicked ?? null,
      signals: d?.signals ?? null,
    });
    const escalateOnce = async (kind, payload) => {
      let res = null;
      try {
        res = await inputTransport.escalate(payload);
      } catch (err) {
        res = { ok: false, error: String(err?.message || err) };
      }
      return {
        kind,
        ok: res?.ok === true,
        inserted: res?.inserted === true,
        clicked: res?.clicked === true,
        sendButtonFound: res?.sendButtonFound === true,
        editorSelector: res?.editorSelector ?? null,
        mode: res?.mode ?? null,
        composerFound: res?.composerFound === true,
        canvasInComposer: res?.canvasInComposer === true,
        insertVerified: res?.insertVerified ?? null,
        sendTrigger: res?.sendTrigger ?? null,
        stage: res?.stage ?? null,
        error: res?.error ?? null,
      };
    };

    let data = null;
    let cdpEscalation = null;
    const cdpFirst = args.cdpInput === true && prompt.trim().length > 0;
    if (cdpFirst) {
      // Opt-in trusted-input path: type through CDP Input.insertText, then let
      // the page script only press send and confirm.
      const typed = await escalateOnce("insert_text_before_send", {
        targetId: target.targetId,
        text: prompt,
        clickSend: false,
      });
      cdpEscalation = { attempted: true, mode: "cdp_first", steps: [typed] };
      data = typed.inserted
        ? await evaluateSend({ ...options, skipWrite: true })
        : await evaluateSend(options);
    }
    if (!cdpFirst) data = await evaluateSend(options);

    // P0-1 escalation: execCommand-based typing can silently no-op against the
    // real tiptap surface. Retype through CDP on the focused editable node and
    // re-run only the send+confirm half of the script.
    const shouldEscalateWrite =
      isPlainObject(data) &&
      data.ok === false &&
      prompt.trim().length > 0 &&
      (data.reason === "write_failed" ||
        (data.reason === "send_not_confirmed" && data.retryWithCdp === true && cdpEscalation === null));
    if (shouldEscalateWrite) {
      const firstAttempt = snapshotAttempt(data);
      const typed = await escalateOnce("insert_text_after_failure", {
        targetId: target.targetId,
        text: prompt,
        clickSend: false,
      });
      cdpEscalation = {
        attempted: true,
        mode: "cdp_after_failure",
        firstAttempt,
        steps: [typed],
      };
      if (typed.inserted) {
        const retryOptions = {
          ...options,
          skipWrite: true,
          waitMs: Math.max(Number(options.waitMs) || 0, 2500),
          confirmWaitMs: Math.max(2500, Number(options.confirmWaitMs) || 0),
        };
        const retry = await evaluateSend(retryOptions);
        if (isPlainObject(retry)) data = { ...retry, firstAttempt };
      }
    }

    // Last resort when the prompt is in the editor but no signal ever confirms:
    // press the measured send button with a real CDP mouse event, then watch the
    // status script for response growth / running state.
    if (isPlainObject(data) && data.ok === false && data.reason === "send_not_confirmed") {
      const pressed = await escalateOnce("dispatch_mouse_click", {
        targetId: target.targetId,
        text: "",
        clickSend: true,
        clear: false,
      });
      cdpEscalation = cdpEscalation || { attempted: true, mode: "cdp_click", steps: [] };
      cdpEscalation.steps = Array.isArray(cdpEscalation.steps) ? cdpEscalation.steps : [];
      cdpEscalation.steps.push(pressed);
      if (pressed.clicked) {
        const baselineCount = Number(data.responseCountBefore);
        const statusSrc = read(statusScriptPath);
        const startedAt = now();
        let confirmed = null;
        while (now() - startedAt < 4000) {
          let st = null;
          try {
            st = await evaluate(cdp, target.targetId, `(${statusSrc})()`, 6000);
          } catch {
            st = null;
          }
          if (isPlainObject(st)) {
            const count = Number(st.responseCount);
            const running = st.state === "running" || st.running === true;
            if ((Number.isFinite(count) && Number.isFinite(baselineCount) && count > baselineCount) || running) {
              confirmed = {
                via: "cdp_mouse_click",
                responseCount: Number.isFinite(count) ? count : null,
                state: st.state ?? null,
              };
              break;
            }
          }
          await wait(200);
        }
        if (confirmed) {
          data = {
            ...data,
            ok: true,
            sent: true,
            confirmedBy: "cdp_mouse_click",
            cdpConfirmed: confirmed,
          };
        }
      }
    }
    const merged = {
      worker: "doubao",
      targetId: target.targetId,
      ...data,
      route,
      chatMode,
      newChat: data?.newChat ?? newChat,
      switchedConversation: data?.switchedConversation ?? switchedConversation,
      workspaceId: data?.workspaceId ?? workspaceId ?? null,
      workspaceTitle: data?.workspaceTitle ?? workspaceTitle ?? null,
      workspaceCreated: data?.workspaceCreated ?? workspaceCreated,
    };
    if (controlLog.length) merged.control = controlLog;
    if (cdpEscalation) merged.cdpEscalation = cdpEscalation;
    return merged;
  }

  async function send(args = {}) {
    const owner = trimId(args.conversationId || args.ownerConversationId);
    const jobKey =
      trimId(args.jobKey || args.leaseJobKey) ||
      `pending:doubao:${owner || "unknown"}:${now()}:${Math.random()
        .toString(36)
        .slice(2, 8)}`;
    const explicitRoute = Boolean(trimId(args.targetId) || trimId(args.urlContains));
    const maxAttempts = explicitRoute ? 1 : 3;
    let resolved = null;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      resolved = await resolveViewForDispatch(args);
      if (!resolved.ok) break;
      const claimed = claimViewLease(resolved.view, owner, jobKey);
      if (claimed || !owner) {
        const target = resolved.view;
        const viewLock = viewOperationLockName(DOUBAO_VIEW_LOCK_NAMESPACE, target.targetId);
        const result = await runOperationLock(viewLock, () => sendInternal(args, target));
        if (result && typeof result === "object" && !Array.isArray(result)) {
          if (result.ok === false) {
            for (const key of claimed || []) {
              try {
                dropLease(key, { conversationId: owner, jobKey });
              } catch {}
            }
          }
          const viewId = trimId(result.viewId) || trimId(target.viewId);
          return {
            ...result,
            ...(viewId ? { viewId } : {}),
            ...(target.targetId && !result.targetId ? { targetId: target.targetId } : {}),
          };
        }
        return result;
      }
      // Another dispatch claimed this view between the probe and the claim;
      // re-resolve and take the next free view.
    }
    if (resolved && !resolved.ok) {
      if (resolved.reason === "target_not_found") {
        // Preserve the legacy hard error for an explicitly named missing view.
        const label = trimId(args.targetId) || trimId(args.urlContains);
        throw new Error(
          trimId(args.targetId)
            ? `Doubao targetId=${label} not found.`
            : `No Doubao target matching "${label}" found.`
        );
      }
      return viewFailureResult(resolved);
    }
    // Exhausted the retry budget (or the explicit route was claimed by an own
    // running job). Report it precisely instead of a bare busy flag.
    const views = summarizeDoubaoViews(await listViews({ withHealth: true }));
    const ownBusy = views.some(
      (view) => owner && view.leasedBy === owner && view.leased
    );
    const failure = viewFailureResult({
      reason: "no_free_doubao_view",
      busy: true,
      views,
      ...(ownBusy ? { blockedByOwnJob: true } : {}),
    });
    if (ownBusy) {
      failure.error =
        "This view is still held by your own running Doubao job (blockedByOwnJob). Wait for it to finish, pass a different sessionId/targetId, or set autoOpenView:true.";
    }
    return failure;
  }

  async function statusInternal(args = {}, preTarget = null) {
    const target = preTarget || (await resolveTarget(args));
    const fnSrc = read(statusScriptPath);
    const data = await evaluate(cdp, target.targetId, `(${fnSrc})()`, 10000);
    // Only `sessionId` may create a session expectation.
    // `conversationId` is the commander/lease namespace: the server injects it
    // into every web poll for lease ownership, and using it here made every
    // `worker_status(worker:"doubao")` compare a UUID against /chat/<digits>
    // and answer { ok:false, state:"foreign", reason:"foreign_session" }.
    // That false "foreign" verdict also froze the completion wake monitor.
    const expectedSessionId = hasNonEmptyId(args.sessionId)
      ? String(args.sessionId).trim()
      : hasNonEmptyId(args.expectedSessionId)
      ? String(args.expectedSessionId).trim()
      : "";
    const expectedWorkspaceId = hasNonEmptyId(args.workspaceId)
      ? String(args.workspaceId).trim()
      : hasNonEmptyId(args.projectId)
      ? String(args.projectId).trim()
      : "";
    const actualSessionId =
      data?.sessionId !== undefined &&
      data?.sessionId !== null &&
      String(data.sessionId).trim() !== ""
        ? String(data.sessionId).trim()
        : null;
    const actualWorkspaceId =
      data?.workspaceId !== undefined &&
      data?.workspaceId !== null &&
      String(data.workspaceId).trim() !== ""
        ? String(data.workspaceId).trim()
        : null;
    const sessionVerdict = doubaoSessionVerdict(expectedSessionId, actualSessionId, {
      targetId: target.targetId,
      boundTargetId: args.targetId,
    });
    if (!sessionVerdict.match) {
      return {
        worker: "doubao",
        targetId: target.targetId,
        ok: false,
        state: "foreign",
        foreign: true,
        reason: "foreign_session",
        expectedSessionId,
        url: data?.url ?? null,
        sessionId: actualSessionId,
        workspaceId: actualWorkspaceId,
        sessionVerdict: sessionVerdict.reason,
      };
    }
    if (expectedWorkspaceId && actualWorkspaceId !== expectedWorkspaceId) {
      return {
        worker: "doubao",
        targetId: target.targetId,
        ok: false,
        state: "foreign",
        foreign: true,
        reason: "foreign_workspace",
        expectedWorkspaceId,
        url: data?.url ?? null,
        sessionId: actualSessionId,
        workspaceId: actualWorkspaceId,
      };
    }
    const snapshot = { worker: "doubao", targetId: target.targetId, ...data };
    // Diagnostics for the caller (additive, never changes `ok`/`state`).
    if (expectedSessionId) snapshot.expectedSessionId = expectedSessionId;
    if (sessionVerdict.reason !== "no_expectation" && sessionVerdict.reason !== "exact") {
      snapshot.sessionVerdict = sessionVerdict.reason;
      if (sessionVerdict.provisional) snapshot.sessionProvisional = true;
    }
    return snapshot;
  }

  return {
    name: "doubao",
    kind: "desktop-cdp",
    describe() {
      const exePath = process.env.DOUBAO_EXE || DEFAULT_DOUBAO_EXE;
      const exeExists = fs.existsSync(exePath);
      const activePortExists = Boolean(process.env.DOUBAO_WS_URL) || fs.existsSync(resolveDoubaoActivePortPath());
      const port = getDoubaoCdpPort();
      const autoRestartWithCdp = resolveDoubaoAutoRestart();
      return {
        worker: "doubao",
        kind: "desktop-cdp",
        available: activePortExists || exeExists,
        executableFound: exeExists,
        cdpPort: port,
        autoLaunch: resolveDoubaoAutoLaunch(),
        autoRestartWithCdp,
        note: activePortExists
          ? "Doubao CDP endpoint detected."
          : exeExists
          ? `Will auto-launch "${exePath}" --remote-debugging-port=${port} when Doubao is closed${
              autoRestartWithCdp ? " (or auto-restart it with CDP when running without the port)" : ""
            }.`
          : `Set DOUBAO_EXE or DOUBAO_WS_URL to enable Doubao CDP control.`,
      };
    },
    listTabs,
    listViews,
    control,
    async status(args = {}) {
      // Probe the SAME view the job was bound to, under that view's lock only.
      // A long dispatch on this view can hold the lock; a wake poll must never
      // block forever behind it, so a lock timeout degrades to a lock-free read
      // instead of throwing (the snapshot still carries url/sessionId markers).
      let target = null;
      const autoRoute =
        !trimId(args.targetId) && !trimId(args.urlContains) && !trimId(args.sessionId);
      if (autoRoute) {
        // No explicit view: read the healthiest one (a canvas-only guidance
        // page reports editorEditable:false and must not win by URL rank).
        try {
          const resolved = await resolveViewForDispatch(args, { ignoreLeases: true });
          if (resolved.ok) target = resolved.view;
        } catch {
          target = null;
        }
      }
      if (!target) {
        try {
          target = await resolveTarget(args);
        } catch {
          target = null;
        }
      }
      if (!target) return await statusInternal(args);
      const viewLock = viewOperationLockName(DOUBAO_VIEW_LOCK_NAMESPACE, target.targetId);
      try {
        return await runOperationLock(viewLock, () => statusInternal(args, target), {
          timeoutMs: 2500,
          pollMs: 25,
        });
      } catch (err) {
        if (err && err.code === "OPERATION_LOCK_TIMEOUT") {
          return await statusInternal(args, target);
        }
        throw err;
      }
    },
    send,
    close() {
      cdp.close();
    },
  };
}

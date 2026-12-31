import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CdpClient, evalInTarget, readScript } from "./gemini-web.mjs";
import { loadConfig } from "./commander-config.mjs";
import { withOperationLock } from "./commander-leases.mjs";

const DEFAULT_DOUBAO_PORT = 9223;
const DEFAULT_DOUBAO_EXE = "D:\\Doubao\\app\\Doubao.exe";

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
};

const DOUBAO_EXCLUDED_URL_PATTERNS = [
  /doubao-background/i,
  /doubao-launcher/i,
  /preheat/i,
  /drive-iframe/i,
  /devtools/i,
  /^about:blank/i,
];

function isExcludedDoubaoPage(url) {
  const value = String(url || "");
  return DOUBAO_EXCLUDED_URL_PATTERNS.some((re) => re.test(value));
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

export function normalizeWorkspacePath(value) {
  let s = String(value || "").trim();
  if (!s) return "";
  const windowsLike = /^[A-Za-z]:[\\/]/.test(s) || s.includes("\\");
  s = s.replace(/\\/g, "/").replace(/\/+$/, "");
  if (windowsLike) s = s.toLowerCase();
  return s;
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
  const now = typeof deps.now === "function" ? deps.now : Date.now;
  const runOperationLock =
    typeof deps.withOperationLock === "function" ? deps.withOperationLock : withOperationLock;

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
      const sid = args?.sessionId || args?.conversationId || data?.sessionId;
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
    let data = null;
    try {
      data = await evaluate(
        cdp,
        target.targetId,
        `(${fnSrc})(${JSON.stringify(action)}, ${JSON.stringify(args)})`,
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

  async function controlInternal(args = {}) {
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
      let tabs = await listTabs();
      const rawLimit = Number(args.limit);
      if (Number.isFinite(rawLimit) && rawLimit > 0) tabs = tabs.slice(0, Math.floor(rawLimit));
      return { worker: "doubao", ok: true, tabs, count: tabs.length };
    }
    const target = await resolveTarget({ targetId: args.targetId, urlContains: args.urlContains });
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
    return await runOperationLock("doubao-ui", () => controlInternal(args));
  }

  async function sendInternal(args = {}) {
    const target = await resolveTarget(args);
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
      let match = projects.find(
        (p) => String(p.projectId ?? p.workspaceId ?? p.id ?? "") === key
      );
      if (!match) {
        match = projects.find(
          (p) => String(p.title ?? p.name ?? "").trim().toLowerCase() === keyLower
        );
      }
      if (!match) {
        match = projects.find((p) => {
          const folders = Array.isArray(p.folders) ? p.folders : [];
          if (folders.some((f) => normalizeWorkspacePath(f?.workspace) === keyNorm)) return true;
          return normalizeWorkspacePath(p.workspacePath) === keyNorm;
        });
      }
      if (match) {
        workspaceIdArg = String(match.projectId ?? match.workspaceId ?? match.id ?? "");
        if (!workspaceTitleArg) workspaceTitleArg = String(match.title ?? match.name ?? "");
        if (!workspacePathArg) {
          const folders = Array.isArray(match.folders) ? match.folders : [];
          const primary = folders.find((f) => f && f.isPrimary) || folders[0] || null;
          workspacePathArg = String(match.workspacePath || (primary && primary.workspace) || "");
        }
      } else if (looksLikeLocalPath(key)) {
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
              route,
              control: controlLog,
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
            route,
            control: controlLog,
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
    const data = await evaluate(
      cdp,
      target.targetId,
      `(${fnSrc})(${JSON.stringify(prompt)}, ${JSON.stringify(options)})`,
      Math.max(12000, options.waitMs + 8000)
    );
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
    return merged;
  }

  async function send(args = {}) {
    return await runOperationLock("doubao-ui", () => sendInternal(args));
  }

  async function statusInternal(args = {}) {
    const target = await resolveTarget(args);
    const fnSrc = read(statusScriptPath);
    const data = await evaluate(cdp, target.targetId, `(${fnSrc})()`, 10000);
    const expectedSessionId = hasNonEmptyId(args.sessionId)
      ? String(args.sessionId).trim()
      : hasNonEmptyId(args.conversationId)
      ? String(args.conversationId).trim()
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
    if (expectedSessionId && actualSessionId !== expectedSessionId) {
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
    return { worker: "doubao", targetId: target.targetId, ...data };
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
    control,
    async status(args = {}) {
      return await runOperationLock("doubao-ui", () => statusInternal(args));
    },
    send,
    close() {
      cdp.close();
    },
  };
}

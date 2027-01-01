#!/usr/bin/env node
/**
 * Agent Commander native settings sidecar (Antigravity plugin, v1.7.1).
 *
 * Routes (aligned with web/index.html):
 *   GET  /                 -> web/index.html (text/html; charset=utf-8)
 *   GET  /index.html       -> web/index.html
 *   GET  /api/config       -> { ok, configPath, config: masked, envStatus: { envName, hasEnvKey } }
 *   POST /api/config       -> { config, clearApiKey? } -> { ok, config: masked, savedAt }
 *   POST /api/test-api     -> { baseUrl?, model?, apiKey?, apiKeyEnv? } -> testConnection result
 *   GET  /api/status       -> { ok, version, bridge, doubao, geminiWeb, opencode, workers:{opencode}, api }
 *   GET  /api/flow/snapshot      -> { ok, version, updatedAt, counts, flows, activeLeases, recentEvents, archive }
 *   GET  /api/flow/stream        -> SSE snapshot stream (standalone node:http only)
 *   POST /api/flow/release-lease -> { jobKey?, resourceKey? } -> { ok, released }
 *   GET  /api/archive            -> { ok, items, tree, count, archivableCount }
 *   POST /api/archive            -> { keys? , sessions?, autoEligible?, reason? } -> { ok, archivedCount, items, tree, count, archivableCount }
 *   POST /api/archive/restore    -> { key } -> { ok, restored, key, items, tree, count, archivableCount }
 *   GET  /api/board              -> { ok, generatedAt, boards, tasks, claims, handoff, protectedFiles, revertAlerts, messages, counts }
 *   POST /api/board/message      -> { repoRoot?, cwd?, from?, to?, kind?, text } -> { ok, message, board }
 *   POST /api/board/restore      -> { repoRoot?, path?, all? } -> { ok, restored, failed, repos, board }
 *   POST /api/board/prune        -> { repoRoot?, keepDone?, maxAgeDays? } -> { ok, prunedTasks, prunedProtected, prunedAlerts, removedBackups, board }
 *
 * Managed mode: when ANTIGRAVITY_SIDECAR_WEB_PORT is set (and not --dev),
 * dynamic import('sidecar_sdk') + new SidecarApp(). Standalone mode:
 * --dev or no sidecar env -> node:http on 127.0.0.1:4789.
 *
 * Both modes are generated from ROUTE_TABLE (below), which is the single
 * source of truth for the HTTP surface. Never hand-register a route in one
 * mode only: add it to ROUTE_TABLE and both modes pick it up.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  loadConfig,
  maskConfig,
  resolveConfigPath,
  saveConfig,
} from "../../lib/commander-config.mjs";
import { createApiWorker } from "../../lib/api-worker.mjs";
import { releaseLease, resolveLeasesPath } from "../../lib/commander-leases.mjs";
import {
  archiveSessions,
  buildArchiveTree,
  buildFlowSnapshot,
  readArchive,
  resolveTracePath,
  traceReadRecent,
  unarchiveSession,
} from "../../lib/commander-trace.mjs";
import {
  aggregateBoards,
  listTrackedRepos,
  postMessage,
  pruneBoard,
  restoreAllReverted,
  restoreProtectedFile,
} from "../../lib/commander-board.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WEB_DIR = path.join(__dirname, "web");
const DEFAULT_PORT = 4789;
const DEFAULT_HOST = "127.0.0.1";
const VERSION = "1.7.1";
const DEFAULT_OPENCODE_MODEL = "opencode-go/deepseek-v4.1-flash";
const DEFAULT_OPENCODE_BIN_WIN = "D:\\Tools\\opencode\\opencode.cmd";
const DEFAULT_OPENCODE_TIMEOUT_MS = 600000;
const MAX_BODY_BYTES = 1024 * 1024;
const FLOW_DEFAULT_LIMIT = 80;
const SSE_DEFAULT_DEBOUNCE_MS = 150;
const SSE_DEFAULT_HEARTBEAT_MS = 15000;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function jsonResult(payload, status = 200) {
  const body = JSON.stringify(payload);
  return {
    status,
    contentType: "application/json; charset=utf-8",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
    body,
    json: payload,
  };
}

function htmlResult(body, status = 200) {
  return {
    status,
    contentType: "text/html; charset=utf-8",
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
    body,
    json: undefined,
  };
}

function errorText(err) {
  return String(err?.message || err || "internal_error").slice(0, 300);
}

function isLoopbackHostname(hostname) {
  const host = String(hostname || "").toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

function normalizeBaseUrlForCompare(value) {
  return String(value || "").trim().replace(/\/+$/, "");
}

function isAllowedStandaloneRequest(req, localPort) {
  const hostHeader = String(req?.headers?.host || "").trim();
  if (!hostHeader) return false;
  let hostUrl;
  try {
    hostUrl = new URL(`http://${hostHeader}`);
  } catch {
    return false;
  }
  if (!isLoopbackHostname(hostUrl.hostname)) return false;
  const hostPort = hostUrl.port ? Number(hostUrl.port) : 80;
  if (Number.isFinite(localPort) && localPort > 0 && hostPort !== localPort) return false;

  const originHeader = req?.headers?.origin;
  if (originHeader !== undefined && originHeader !== null) {
    const origin = String(originHeader).trim();
    if (!origin || origin.toLowerCase() === "null") return false;
    let parsedOrigin;
    try {
      parsedOrigin = new URL(origin);
    } catch {
      return false;
    }
    if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") return false;
    if (!isLoopbackHostname(parsedOrigin.hostname)) return false;
    const originPort = parsedOrigin.port
      ? Number(parsedOrigin.port)
      : parsedOrigin.protocol === "https:"
      ? 443
      : 80;
    if (Number.isFinite(localPort) && localPort > 0 && originPort !== localPort) return false;
  }

  const fetchSite = req?.headers?.["sec-fetch-site"];
  if (fetchSite !== undefined && fetchSite !== null) {
    const normalized = String(fetchSite).trim().toLowerCase();
    if (normalized && normalized !== "same-origin" && normalized !== "none") return false;
  }
  return true;
}

function resolveChromeActivePortPath(env) {
  if (env.CHROME_DEVTOOLS_ACTIVE_PORT) return env.CHROME_DEVTOOLS_ACTIVE_PORT;
  if (process.platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "Google", "Chrome", "User Data", "DevToolsActivePort");
  }
  if (process.platform === "darwin") {
    return path.join(
      os.homedir(),
      "Library",
      "Application Support",
      "Google",
      "Chrome",
      "DevToolsActivePort"
    );
  }
  return path.join(os.homedir(), ".config", "google-chrome", "DevToolsActivePort");
}

function normalizeBodyInput(input) {
  if (input === undefined || input === null) return {};
  if (typeof input === "string") {
    try {
      const parsed = JSON.parse(input);
      return isPlainObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  if (isPlainObject(input)) {
    if (input.body !== undefined) {
      if (typeof input.body === "string") {
        try {
          const parsed = JSON.parse(input.body);
          if (isPlainObject(parsed)) return parsed;
        } catch {
          return {};
        }
      } else if (isPlainObject(input.body)) {
        return input.body;
      }
    }
    return input;
  }
  return {};
}

function toSdkResponse(ResponseCtor, result) {
  const status = Number(result?.status) || 200;
  const headers = { ...(result?.headers || {}) };
  if (!Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
    headers["Content-Type"] = result?.contentType || "application/json; charset=utf-8";
  }
  const body = typeof result?.body === "string" ? result.body : JSON.stringify(result?.json ?? {});
  if (typeof ResponseCtor === "function") {
    try {
      return new ResponseCtor(body, { status, headers });
    } catch {}
  }
  return {
    status,
    headers,
    body,
    contentType: headers["Content-Type"] || result?.contentType,
    json: result?.json,
  };
}

/**
 * SINGLE SOURCE OF TRUTH for the sidecar's HTTP surface.
 *
 * Both serving modes are generated from this table:
 *   - createSettingsController().dispatch(...)  -> standalone node:http server
 *   - startManagedSidecar(...)                  -> Antigravity SidecarApp
 *
 * This table exists because of a real drift bug: the managed registration kept
 * its own hand-written list of app.api() calls, the four /api/board* routes
 * were only ever added to the standalone dispatcher, and every board request on
 * a real install 404'd (real installs run in managed mode). Adding a route here
 * now registers it in BOTH modes; test/settings-sidecar.test.mjs compares the
 * two modes' route sets so this cannot regress silently.
 *
 *   method   "GET" | "POST"
 *   path     exact pathname
 *   kind     "page" (html) | "api" (json) | "stream" (raw req/res SSE)
 *   arg      "none" | "body" (request payload) | "query" (URL query object) | "raw"
 *   handler  method name on the controller returned by createSettingsController
 *   managed  false => cannot be registered on SidecarApp (needs the raw socket)
 */
const ROUTE_TABLE = [
  { method: "GET", path: "/", kind: "page", arg: "none", handler: "handleIndex" },
  { method: "GET", path: "/index.html", kind: "page", arg: "none", handler: "handleIndex" },
  { method: "GET", path: "/api/config", kind: "api", arg: "none", handler: "handleGetConfig" },
  { method: "POST", path: "/api/config", kind: "api", arg: "body", handler: "handlePostConfig" },
  { method: "POST", path: "/api/test-api", kind: "api", arg: "body", handler: "handleTestApi" },
  { method: "GET", path: "/api/status", kind: "api", arg: "none", handler: "handleStatus" },
  {
    method: "GET",
    path: "/api/flow/snapshot",
    kind: "api",
    arg: "query",
    handler: "handleFlowSnapshot",
  },
  {
    method: "GET",
    path: "/api/flow/stream",
    kind: "stream",
    arg: "raw",
    handler: "handleFlowStream",
    managed: false,
  },
  {
    method: "POST",
    path: "/api/flow/release-lease",
    kind: "api",
    arg: "body",
    handler: "handleReleaseLease",
  },
  { method: "GET", path: "/api/archive", kind: "api", arg: "none", handler: "handleGetArchive" },
  { method: "POST", path: "/api/archive", kind: "api", arg: "body", handler: "handlePostArchive" },
  {
    method: "POST",
    path: "/api/archive/restore",
    kind: "api",
    arg: "body",
    handler: "handleRestoreArchive",
  },
  { method: "GET", path: "/api/board", kind: "api", arg: "query", handler: "handleGetBoard" },
  {
    method: "POST",
    path: "/api/board/message",
    kind: "api",
    arg: "body",
    handler: "handleBoardMessage",
  },
  {
    method: "POST",
    path: "/api/board/restore",
    kind: "api",
    arg: "body",
    handler: "handleBoardRestore",
  },
  {
    method: "POST",
    path: "/api/board/prune",
    kind: "api",
    arg: "body",
    handler: "handleBoardPrune",
  },
];

/**
 * Public, side-effect-free view of ROUTE_TABLE (used by the drift-guard test
 * that compares standalone dispatch against managed app.api() registration).
 */
export function listSidecarRoutes() {
  return ROUTE_TABLE.map((route) => ({
    method: route.method,
    path: route.path,
    kind: route.kind,
    arg: route.arg,
    managed: route.managed !== false,
  }));
}

function routeKey(method, pathname) {
  return `${String(method || "GET").toUpperCase()} ${String(pathname || "/")}`;
}

/** Finds the table entry for a method+path, ignoring raw-socket routes. */
function findRoute(method, pathname) {
  const wanted = routeKey(method, pathname);
  for (const route of ROUTE_TABLE) {
    if (route.kind === "stream") continue;
    if (routeKey(route.method, route.path) === wanted) return route;
  }
  return null;
}

/**
 * Calls one table entry on a controller. `handlers` is the controller object
 * (or createSettingsController's internal handler map) — the same lookup in
 * both modes, which is what keeps them from drifting apart.
 */
function invokeRoute(route, handlers, input = {}) {
  if (route?.arg === "raw") {
    // SSE routes write to the raw res and are owned by createStandaloneServer.
    throw new Error(`route_needs_raw_socket:${route?.path}`);
  }
  const fn = handlers?.[route?.handler];
  if (typeof fn !== "function") {
    throw new Error(`unknown_route_handler:${route?.handler}`);
  }
  if (route.arg === "query") {
    return fn(isPlainObject(input.query) ? input.query : queryOf(input.query ?? input.body));
  }
  if (route.arg === "body") return fn(input.body);
  return fn();
}

function searchParamsToObject(params) {
  const out = {};
  if (!params || typeof params.entries !== "function") return out;
  for (const [key, value] of params.entries()) out[key] = value;
  return out;
}

function queryFromUrlString(value) {
  const text = String(value ?? "").trim();
  if (!text) return {};
  try {
    if (text.includes("?")) {
      return searchParamsToObject(new URL(text, "http://127.0.0.1").searchParams);
    }
    // A bare "a=1&b=2" would parse as a *path*, so read it as params directly.
    if (!text.includes("/") && text.includes("=")) {
      return searchParamsToObject(new URLSearchParams(text));
    }
    return searchParamsToObject(new URL(text, "http://127.0.0.1").searchParams);
  } catch {
    return {};
  }
}

function scalarQueryEntries(value) {
  const out = {};
  for (const [key, entry] of Object.entries(value || {})) {
    if (typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean") {
      out[key] = entry;
    }
  }
  return out;
}

/**
 * Normalizes whatever a managed GET handler receives into a plain query object.
 * Observed/possible SDK shapes: nothing, the URL string ("/p?a=1"), a bare
 * "a=1&b=2" string, a URLSearchParams, { query }, a Request-like object with a
 * url property, or a bare object of scalars.
 */
function queryOf(data) {
  if (data === undefined || data === null) return {};
  if (typeof data === "string") return queryFromUrlString(data);
  if (typeof URLSearchParams !== "undefined" && data instanceof URLSearchParams) {
    return searchParamsToObject(data);
  }
  if (isPlainObject(data)) {
    if (data.query !== undefined && data.query !== null) return queryOf(data.query);
    if (typeof data.url === "string") return queryFromUrlString(data.url);
    return scalarQueryEntries(data);
  }
  return {};
}

export function createSettingsController(options = {}) {
  const env = options.env || process.env;
  const loadConfigFn =
    typeof options.loadConfig === "function" ? options.loadConfig : () => loadConfig(env);
  const saveConfigFn =
    typeof options.saveConfig === "function"
      ? options.saveConfig
      : (patch, opts = {}) => saveConfig(patch, { ...(opts || {}), env });
  const maskConfigFn =
    typeof options.maskConfig === "function" ? options.maskConfig : (cfg) => maskConfig(cfg, env);
  const resolveConfigPathFn =
    typeof options.resolveConfigPath === "function"
      ? options.resolveConfigPath
      : () => resolveConfigPath(env);
  const fetchImpl = typeof options.fetchImpl === "function" ? options.fetchImpl : null;
  const probeFetch = fetchImpl || ((...args) => globalThis.fetch(...args));
  const apiWorker =
    options.apiWorker ||
    createApiWorker({
      loadConfig: () => loadConfigFn(),
      fetchImpl: fetchImpl || undefined,
      execFileImpl: options.execFileImpl,
      env,
    });
  const archiveSessionsFn =
    typeof options.archiveSessions === "function" ? options.archiveSessions : archiveSessions;
  const unarchiveSessionFn =
    typeof options.unarchiveSession === "function" ? options.unarchiveSession : unarchiveSession;
  const webDir = options.webDir || DEFAULT_WEB_DIR;
  const webIndexPath = path.join(webDir, "index.html");
  const boardRegistryPath =
    typeof options.boardRegistryPath === "string" && options.boardRegistryPath.trim()
      ? options.boardRegistryPath.trim()
      : "";
  // Every board call receives the controller's env so tests (and deployed
  // sidecars) can redirect COMMANDER_BOARD_REGISTRY without touching $HOME.
  const boardCallOpts = () => ({
    env,
    ...(boardRegistryPath ? { registryPath: boardRegistryPath } : {}),
  });
  const probeTimeoutMs = Math.min(
    1200,
    Math.max(20, Number(options.probeTimeoutMs) || 1000)
  );
  const spawnImpl = typeof options.spawnImpl === "function" ? options.spawnImpl : spawn;
  const bridgeBaseUrl = String(
    options.bridgeUrl || env.AGENT_COMMANDER_DSH_BRIDGE_URL || "http://127.0.0.1:8788"
  ).replace(/\/+$/, "");
  let bridgePort = 8788;
  try {
    bridgePort = Number(new URL(bridgeBaseUrl).port) || 8788;
  } catch {}
  const chromeActivePortPath =
    options.chromeDevToolsActivePortPath || resolveChromeActivePortPath(env);

  function envStatusFor(cfg) {
    const envName =
      String(cfg?.api?.apiKeyEnv || "OPENCODE_GO_API_KEY").trim() || "OPENCODE_GO_API_KEY";
    const hasEnvKey = Boolean(
      String(env[envName] || "").trim() || String(env.OPENCODE_API_KEY || "").trim()
    );
    return { envName, hasEnvKey };
  }

  function handleIndex() {
    try {
      const body = fs.readFileSync(webIndexPath, "utf8");
      return htmlResult(body, 200);
    } catch {
      return htmlResult(
        '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Agent Commander 设置</title></head><body><h1>Agent Commander 设置</h1><p>设置页 UI 尚未就绪。</p></body></html>',
        200
      );
    }
  }

  // Normalizes the settings UI opencode payload: keeps the UI-facing fields
  // (model/agent/format/enabled/role) and the canonical adapter fields
  // (defaultModel/defaultAgent/defaultFormat, policy.workers.opencode.*) in
  // sync before saveConfig performs strict validation.
  function prepareOpencodeConfigPatch(patch) {
    if (!isPlainObject(patch)) return patch;
    const workersIn = isPlainObject(patch.workers) ? patch.workers : null;
    const ocIn = workersIn && isPlainObject(workersIn.opencode) ? workersIn.opencode : null;
    const policyIn = isPlainObject(patch.policy) ? patch.policy : null;
    const policyWorkersIn = policyIn && isPlainObject(policyIn.workers) ? policyIn.workers : null;
    const pOcIn =
      policyWorkersIn && isPlainObject(policyWorkersIn.opencode) ? policyWorkersIn.opencode : null;
    if (!ocIn && !pOcIn) return patch;

    const oc = ocIn ? { ...ocIn } : {};
    const pOc = pOcIn ? { ...pOcIn } : {};

    if (typeof oc.model === "string" && oc.defaultModel === undefined) oc.defaultModel = oc.model;
    if (typeof oc.defaultModel === "string" && oc.model === undefined) oc.model = oc.defaultModel;
    if (typeof oc.agent === "string" && oc.defaultAgent === undefined) oc.defaultAgent = oc.agent;
    if (typeof oc.defaultAgent === "string" && oc.agent === undefined) oc.agent = oc.defaultAgent;
    if (typeof oc.format === "string" && oc.defaultFormat === undefined) oc.defaultFormat = oc.format;
    if (typeof oc.defaultFormat === "string" && oc.format === undefined) oc.format = oc.defaultFormat;

    // workers.opencode.enabled/role <-> policy.workers.opencode.enabled/role.
    if (typeof oc.enabled === "boolean" && typeof pOc.enabled !== "boolean") pOc.enabled = oc.enabled;
    if (typeof oc.role === "string" && typeof pOc.role !== "string") pOc.role = oc.role;
    if (typeof pOc.enabled === "boolean" && typeof oc.enabled !== "boolean") oc.enabled = pOc.enabled;
    if (typeof pOc.role === "string" && typeof oc.role !== "string") oc.role = pOc.role;

    const next = { ...patch };
    if (ocIn || Object.keys(oc).length > 0) {
      next.workers = { ...(workersIn || {}), opencode: oc };
    }
    if (pOcIn || Object.keys(pOc).length > 0) {
      const policy = { ...(policyIn || {}) };
      policy.workers = { ...(policyWorkersIn || {}), opencode: pOc };
      next.policy = policy;
    }
    return next;
  }

  async function handleGetConfig() {
    try {
      const cfg = await Promise.resolve(loadConfigFn());
      const masked = maskConfigFn(cfg);
      return jsonResult({
        ok: true,
        configPath: resolveConfigPathFn(),
        config: masked,
        envStatus: envStatusFor(cfg || {}),
      });
    } catch (err) {
      return jsonResult({ ok: false, error: errorText(err) }, 500);
    }
  }

  async function handlePostConfig(input) {
    const body = normalizeBodyInput(input);
    if (!isPlainObject(body.config)) {
      return jsonResult({ ok: false, error: "missing_config" }, 400);
    }
    const clearApiKey = body.clearApiKey === true;
    const prepared = prepareOpencodeConfigPatch(body.config);
    const patch = { ...prepared, ...(clearApiKey ? { clearApiKey: true } : {}) };
    try {
      const saved = await Promise.resolve(saveConfigFn(patch, { clearApiKey }));
      return jsonResult({
        ok: true,
        config: maskConfigFn(saved),
        savedAt: new Date().toISOString(),
      });
    } catch (err) {
      return jsonResult({ ok: false, error: errorText(err) }, 400);
    }
  }

  async function handleTestApi(input) {
    const body = normalizeBodyInput(input);
    if (typeof body.apiKeyEnv === "string" && body.apiKeyEnv.trim()) {
      let cfg = null;
      try {
        cfg = await Promise.resolve(loadConfigFn());
      } catch {}
      const savedEnvName =
        String(cfg?.api?.apiKeyEnv || "OPENCODE_GO_API_KEY").trim() || "OPENCODE_GO_API_KEY";
      if (body.apiKeyEnv.trim() !== savedEnvName) {
        return jsonResult({ ok: false, error: "api_key_env_override_not_allowed" }, 400);
      }
    }
    if (typeof body.baseUrl === "string" && body.baseUrl.trim()) {
      let cfg = null;
      try {
        cfg = await Promise.resolve(loadConfigFn());
      } catch {}
      const savedBaseUrl = normalizeBaseUrlForCompare(cfg?.api?.baseUrl);
      if (!savedBaseUrl || normalizeBaseUrlForCompare(body.baseUrl) !== savedBaseUrl) {
        return jsonResult({ ok: false, error: "base_url_override_not_allowed" }, 400);
      }
    }
    const override = {};
    for (const key of ["model", "apiKey", "provider"]) {
      if (typeof body[key] === "string" && body[key].trim()) override[key] = body[key].trim();
    }
    if (body.timeoutMs !== undefined && Number.isFinite(Number(body.timeoutMs))) {
      override.timeoutMs = Number(body.timeoutMs);
    }
    try {
      const result = await Promise.resolve(apiWorker.testConnection(override));
      return jsonResult(result);
    } catch (err) {
      let message = errorText(err);
      if (typeof override.apiKey === "string" && override.apiKey.length >= 3) {
        message = message.split(override.apiKey).join("***");
      }
      let provider = override.provider || "";
      let model = override.model || "";
      try {
        const cfg = await Promise.resolve(loadConfigFn());
        provider = provider || cfg?.api?.provider || "";
        model = model || cfg?.api?.defaultModel || "";
      } catch {}
      return jsonResult({ ok: false, latencyMs: 0, provider, model, error: message });
    }
  }

  async function fetchJsonWithTimeout(url) {
    const controller = new AbortController();
    let timer = null;
    try {
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          try {
            controller.abort();
          } catch {}
          reject(new Error("probe_timeout"));
        }, probeTimeoutMs);
      });
      const probePromise = (async () => {
        const res = await probeFetch(url, { method: "GET", signal: controller.signal });
        let ok = false;
        if (res) {
          if (typeof res.ok === "boolean") ok = res.ok;
          else if (typeof res.status === "number") ok = res.status >= 200 && res.status < 300;
        }
        let data = null;
        try {
          if (res && typeof res.json === "function") data = await res.json();
        } catch {}
        return {
          ok,
          status: typeof res?.status === "number" ? res.status : ok ? 200 : 0,
          data,
        };
      })();
      const result = await Promise.race([probePromise, timeoutPromise]);
      return result;
    } catch (err) {
      return {
        ok: false,
        status: 0,
        data: null,
        error: err?.message === "probe_timeout" ? "timeout" : "unreachable",
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function resolveCdpHttpBase() {
    const wsUrl = String(env.CHROME_WS_URL || "").trim();
    if (wsUrl) {
      try {
        const parsed = new URL(wsUrl);
        if (
          (parsed.protocol === "ws:" ||
            parsed.protocol === "wss:" ||
            parsed.protocol === "http:" ||
            parsed.protocol === "https:") &&
          parsed.host
        ) {
          const scheme =
            parsed.protocol === "wss:" || parsed.protocol === "https:" ? "https" : "http";
          return `${scheme}://${parsed.host}`;
        }
      } catch {}
    }
    try {
      const lines = fs
        .readFileSync(chromeActivePortPath, "utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const portRaw = Number(lines[0]);
      if (Number.isFinite(portRaw) && portRaw > 0 && portRaw <= 65535) {
        return `http://127.0.0.1:${Math.floor(portRaw)}`;
      }
    } catch {}
    return null;
  }

  async function probeLiveGeminiTabs() {
    try {
      if (typeof options.liveGeminiTabsProvider === "function") {
        try {
          const provided = await options.liveGeminiTabsProvider();
          return Array.isArray(provided) ? provided : null;
        } catch {
          return null;
        }
      }
      const base = resolveCdpHttpBase();
      if (!base) return null;
      const probe = await fetchJsonWithTimeout(`${base}/json/list`);
      if (!probe || !probe.ok || !Array.isArray(probe.data)) return null;
      const tabs = [];
      for (const item of probe.data) {
        if (!isPlainObject(item)) continue;
        if (item.type !== undefined && item.type !== null && item.type !== "page") continue;
        const targetId = queryText(item.id || item.targetId || item.target_id);
        if (!targetId) continue;
        const url = queryText(item.url);
        tabs.push({ targetId, url });
      }
      return tabs;
    } catch {
      return null;
    }
  }

  async function probeBridge() {
    const [health, workspaces] = await Promise.all([
      fetchJsonWithTimeout(`${bridgeBaseUrl}/health`),
      fetchJsonWithTimeout(`${bridgeBaseUrl}/workspaces`),
    ]);
    const healthData = isPlainObject(health.data) ? health.data : null;
    const wsData = workspaces.data;
    const wsList = Array.isArray(wsData?.workspaces)
      ? wsData.workspaces
      : Array.isArray(wsData)
      ? wsData
      : [];
    const healthOk = Boolean(health.ok && healthData && healthData.ok !== false);
    const workspacesOk = Boolean(
      workspaces.ok && wsData && (Array.isArray(wsData) || wsData.ok !== false)
    );
    return {
      online: healthOk,
      ok: healthOk,
      url: bridgeBaseUrl,
      port: bridgePort,
      version: healthData?.version || null,
      name: healthData?.name || null,
      healthOk,
      workspacesOk,
      workspaces: workspacesOk ? wsList.length : 0,
    };
  }

  async function probeDoubao(cfg) {
    let port = 9223;
    const envPort = Number(env.DOUBAO_CDP_PORT);
    const cfgPort = Number(cfg?.workers?.doubao?.cdpPort);
    if (envPort && Number.isFinite(envPort) && envPort > 0) port = Math.floor(envPort);
    else if (cfgPort && Number.isFinite(cfgPort) && cfgPort > 0) port = Math.floor(cfgPort);
    const probe = await fetchJsonWithTimeout(`http://127.0.0.1:${port}/json/version`);
    const online = Boolean(probe.ok && probe.data);
    const browser =
      probe.data && typeof probe.data.Browser === "string"
        ? probe.data.Browser.slice(0, 120)
        : undefined;
    return {
      online,
      reachable: online,
      ok: online,
      port,
      title: browser || "豆包",
      ...(browser ? { browser } : {}),
    };
  }

  async function probeGeminiWeb() {
    let exists = false;
    let port = null;
    let wsPath = null;
    try {
      const lines = fs
        .readFileSync(chromeActivePortPath, "utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      exists = true;
      if (lines.length >= 2) {
        const parsed = Number(lines[0]);
        if (Number.isFinite(parsed) && parsed > 0) {
          port = Math.floor(parsed);
          wsPath = lines[1];
        }
      }
    } catch {}
    const hasWsUrl = Boolean(String(env.CHROME_WS_URL || "").trim());
    const online = Boolean(hasWsUrl || (exists && port));
    return {
      online,
      ok: online,
      devToolsActivePort: exists,
      ...(port ? { port } : {}),
      ...(wsPath ? { wsPath } : {}),
    };
  }

  function resolveOpencodeBin(cfg) {
    const envBin = typeof env.OPENCODE_BIN === "string" ? env.OPENCODE_BIN.trim() : "";
    if (envBin) return envBin;
    const cfgBin =
      typeof cfg?.workers?.opencode?.bin === "string" ? cfg.workers.opencode.bin.trim() : "";
    if (cfgBin) return cfgBin;
    if (process.platform === "win32") {
      try {
        if (fs.existsSync(DEFAULT_OPENCODE_BIN_WIN)) return DEFAULT_OPENCODE_BIN_WIN;
      } catch {}
    }
    const pathBin = String(env.PATH || env.Path || "")
      .split(path.delimiter)
      .map((dir) => dir.trim())
      .filter(Boolean)
      .map((dir) => path.join(dir, process.platform === "win32" ? "opencode.cmd" : "opencode"))
      .find((candidate) => {
        try {
          return fs.existsSync(candidate);
        } catch {
          return false;
        }
      });
    return pathBin || "opencode";
  }

  function probeOpencodeVersion(bin, timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let stdout = "";
      let stderr = "";
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(result);
      };
      let child = null;
      try {
        const isShim = /\.(cmd|bat)$/i.test(bin);
        if (process.platform === "win32" && (isShim || !/[\\/]/.test(bin))) {
          const comSpec = env.ComSpec || env.COMSPEC || "cmd.exe";
          child = spawnImpl(comSpec, ["/d", "/s", "/c", `""${bin}" --version"`], {
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
            windowsVerbatimArguments: true,
            env,
          });
        } else {
          child = spawnImpl(bin, ["--version"], {
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
            env,
          });
        }
      } catch (err) {
        finish({ ok: false, version: null, error: String(err?.message || err) });
        return;
      }
      if (child && child.stdout && typeof child.stdout.on === "function") {
        child.stdout.on("data", (chunk) => {
          if (stdout.length < 4000) stdout += String(chunk);
        });
      }
      if (child && child.stderr && typeof child.stderr.on === "function") {
        child.stderr.on("data", (chunk) => {
          if (stderr.length < 2000) stderr += String(chunk);
        });
      }
      if (child && typeof child.on === "function") {
        child.on("error", (err) => {
          finish({ ok: false, version: null, error: String(err?.code || err?.message || err) });
        });
        child.on("close", (code) => {
          if (code === 0) {
            const version =
              stdout
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter(Boolean)[0] || null;
            finish({ ok: true, version });
          } else {
            finish({
              ok: false,
              version: null,
              error: stderr.trim().slice(0, 300) || `exit_${code}`,
            });
          }
        });
      } else {
        finish({ ok: false, version: null, error: "spawn_unavailable" });
        return;
      }
      timer = setTimeout(() => {
        try {
          if (child && typeof child.kill === "function") child.kill();
        } catch {}
        finish({ ok: false, version: null, error: "timeout" });
      }, timeoutMs);
      if (timer && typeof timer.unref === "function") timer.unref();
    });
  }

  async function probeOpencode(cfg) {
    const oc = isPlainObject(cfg?.workers?.opencode) ? cfg.workers.opencode : {};
    const policyOc = isPlainObject(cfg?.policy?.workers?.opencode)
      ? cfg.policy.workers.opencode
      : {};
    const model =
      [oc.model, oc.defaultModel].map((v) => (typeof v === "string" ? v.trim() : "")).find(Boolean) ||
      DEFAULT_OPENCODE_MODEL;
    const agent =
      [oc.agent, oc.defaultAgent].map((v) => (typeof v === "string" ? v.trim() : "")).find(Boolean) ||
      "";
    const format =
      [oc.format, oc.defaultFormat].map((v) => (typeof v === "string" ? v.trim() : "")).find(Boolean) ||
      "json";
    const variant =
      [oc.variant, oc.reasoningEffort].map((v) => (typeof v === "string" ? v.trim() : "")).find(Boolean) ||
      "";
    const rawTimeout = Number(oc.timeoutMs);
    const timeoutMs =
      Number.isFinite(rawTimeout) && rawTimeout >= 1000 ? Math.floor(rawTimeout) : DEFAULT_OPENCODE_TIMEOUT_MS;
    const enabled = oc.enabled !== false && policyOc.enabled !== false;
    const role =
      (typeof policyOc.role === "string" && policyOc.role.trim()) ||
      (typeof oc.role === "string" && oc.role.trim()) ||
      "轻量本地全能 Agent：多跳侦察、小改验证、本地代码分析";
    const bin = resolveOpencodeBin(cfg);
    const base = {
      available: false,
      ok: false,
      bin: null,
      version: null,
      model,
      agent,
      format,
      variant,
      reasoningEffort: typeof oc.reasoningEffort === "string" ? oc.reasoningEffort.trim() : "",
      timeoutMs,
      enabled,
      role,
    };
    if (!bin) return { ...base, error: "opencode_not_found" };
    const probe = await probeOpencodeVersion(bin, probeTimeoutMs);
    if (probe.ok) {
      return { ...base, available: true, ok: true, bin, version: probe.version };
    }
    const notFound = /^(ENOENT|not_found)$/i.test(String(probe.error || ""));
    return {
      ...base,
      available: false,
      ok: false,
      bin: notFound ? null : bin,
      version: null,
      error: notFound ? "opencode_not_found" : probe.error,
    };
  }

  async function handleStatus() {
    const cfg = await Promise.resolve()
      .then(() => loadConfigFn())
      .catch(() => ({}));
    const masked = maskConfigFn(cfg || {});
    const envStatus = envStatusFor(cfg || {});
    const [bridge, doubao, geminiWeb, opencode, apiDesc] = await Promise.all([
      probeBridge(),
      probeDoubao(cfg || {}),
      probeGeminiWeb(),
      probeOpencode(cfg || {}),
      Promise.resolve()
        .then(() => apiWorker.describe())
        .catch(() => null),
    ]);
    const apiMasked = isPlainObject(masked?.api) ? masked.api : {};
    const api = {
      enabled: cfg?.api?.enabled !== false,
      configured: Boolean(apiDesc?.configured ?? apiMasked.hasApiKey ?? false),
      hasApiKey: Boolean(apiDesc?.hasApiKey ?? apiMasked.hasApiKey ?? false),
      keySource: apiDesc?.keySource || apiMasked.keySource || "none",
      provider: apiDesc?.provider || apiMasked.provider || cfg?.api?.provider || "opencode-go",
      model: apiDesc?.model || cfg?.api?.defaultModel || "deepseek-v4.1-flash",
      baseUrl: cfg?.api?.baseUrl || "",
      enabledRoles: Array.isArray(apiDesc?.enabledRoles) ? apiDesc.enabledRoles : [],
      envName: envStatus.envName,
      hasEnvKey: envStatus.hasEnvKey,
    };
    return jsonResult({
      ok: true,
      version: VERSION,
      bridge,
      doubao,
      geminiWeb,
      opencode,
      workers: { opencode },
      api,
    });
  }

  function queryText(value) {
    if (typeof value === "string") return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    return "";
  }

  function sanitizeLease(lease) {
    const out = {};
    if (!isPlainObject(lease)) return out;
    for (const key of [
      "resourceKey",
      "worker",
      "targetId",
      "sessionId",
      "conversationId",
      "jobKey",
      "acquiredAt",
      "expiresAt",
    ]) {
      const value = queryText(lease[key]);
      if (value) out[key] = value;
    }
    return out;
  }

  // Read-only lease view: unlike listActiveLeases(), never rewrites leases.json
  // (which would re-trigger the SSE directory watcher in a loop).
  function readActiveLeasesReadOnly() {
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(resolveLeasesPath(env), "utf8"));
    } catch {
      return [];
    }
    const list = Array.isArray(raw)
      ? raw
      : isPlainObject(raw) && Array.isArray(raw.leases)
      ? raw.leases
      : [];
    const nowMs = Date.now();
    return list
      .filter((lease) => {
        if (!isPlainObject(lease)) return false;
        const expires = Date.parse(String(lease.expiresAt || ""));
        return Number.isFinite(expires) && expires > nowMs;
      })
      .map(sanitizeLease);
  }

  async function flowSnapshotResult(query = {}) {
    const q = isPlainObject(query) ? query : {};
    const limitRaw = Number(q.limit);
    const limit =
      Number.isFinite(limitRaw) && limitRaw > 0
        ? Math.min(500, Math.floor(limitRaw))
        : FLOW_DEFAULT_LIMIT;
    const workerFilter = queryText(q.worker);
    const conversationFilter = queryText(q.conversationId);
    const stateFilter = queryText(q.state);
    let liveGeminiTabs = null;
    try {
      liveGeminiTabs = await probeLiveGeminiTabs();
    } catch {
      liveGeminiTabs = null;
    }
    let built;
    try {
      built = buildFlowSnapshot({ env, limit: 1000, liveGeminiTabs });
    } catch {
      built = { flows: [], counts: { running: 0, pendingSubmit: 0, delivered: 0, failed: 0 } };
    }
    let flows = Array.isArray(built.flows) ? built.flows.slice() : [];
    if (workerFilter) flows = flows.filter((flow) => flow.worker === workerFilter);
    if (conversationFilter) {
      flows = flows.filter((flow) => flow.conversationId === conversationFilter);
    }
    if (stateFilter) flows = flows.filter((flow) => flow.state === stateFilter);
    flows = flows.slice(0, limit);

    let activeLeases = readActiveLeasesReadOnly();
    if (workerFilter) {
      activeLeases = activeLeases.filter((lease) => lease.worker === workerFilter);
    }
    if (conversationFilter) {
      activeLeases = activeLeases.filter(
        (lease) => lease.conversationId === conversationFilter
      );
    }

    let recentEvents = [];
    try {
      recentEvents = traceReadRecent(
        {
          limit: Math.min(200, limit),
          ...(queryText(q.kind) ? { kind: queryText(q.kind) } : {}),
          ...(workerFilter ? { worker: workerFilter } : {}),
          ...(conversationFilter ? { conversationId: conversationFilter } : {}),
          ...(queryText(q.jobKey) ? { jobKey: queryText(q.jobKey) } : {}),
          ...(q.since !== undefined && q.since !== null && q.since !== ""
            ? { since: q.since }
            : {}),
        },
        { env }
      );
    } catch {
      recentEvents = [];
    }

    return jsonResult({
      ok: true,
      version: VERSION,
      updatedAt: new Date().toISOString(),
      counts: built.counts || { running: 0, pendingSubmit: 0, delivered: 0, failed: 0 },
      flows,
      activeLeases,
      recentEvents,
      archive: built.archive || { count: 0, archivableCount: 0, keys: [] },
    });
  }

  async function handleFlowSnapshot(query = {}) {
    try {
      return await flowSnapshotResult(query);
    } catch (err) {
      return jsonResult({ ok: false, error: errorText(err) }, 500);
    }
  }

  async function handleReleaseLease(input) {
    const body = normalizeBodyInput(input);
    const jobKey = queryText(body.jobKey);
    const resourceKey = queryText(body.resourceKey);
    if (!jobKey && !resourceKey) {
      return jsonResult({ ok: false, error: "missing_lease_key" }, 400);
    }
    try {
      const released = releaseLease({
        ...(jobKey ? { jobKey } : {}),
        ...(resourceKey ? { resourceKey } : {}),
      });
      return jsonResult({
        ok: true,
        released: Boolean(released),
        ...(jobKey ? { jobKey } : {}),
        ...(resourceKey ? { resourceKey } : {}),
      });
    } catch (err) {
      return jsonResult({ ok: false, error: errorText(err) }, 500);
    }
  }

  function readArchiveItemsSafe() {
    try {
      const archive = readArchive({ env });
      if (archive && Array.isArray(archive.items)) return archive.items;
    } catch {}
    return [];
  }

  function buildArchiveTreeSafe(items) {
    try {
      const tree = buildArchiveTree(items);
      return Array.isArray(tree) ? tree : [];
    } catch {
      return [];
    }
  }

  async function computeArchivableCount() {
    try {
      let liveGeminiTabs = null;
      try {
        liveGeminiTabs = await probeLiveGeminiTabs();
      } catch {
        liveGeminiTabs = null;
      }
      const built = buildFlowSnapshot({ env, limit: 1000, liveGeminiTabs });
      const count = Number(built?.archive?.archivableCount);
      return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
    } catch {
      return 0;
    }
  }

  async function readLiveFlowsForArchive() {
    try {
      let liveGeminiTabs = null;
      try {
        liveGeminiTabs = await probeLiveGeminiTabs();
      } catch {
        liveGeminiTabs = null;
      }
      const built = buildFlowSnapshot({ env, limit: 1000, liveGeminiTabs });
      return Array.isArray(built?.flows) ? built.flows.filter(isPlainObject) : [];
    } catch {
      return [];
    }
  }

  async function handleGetArchive() {
    try {
      const items = readArchiveItemsSafe();
      const tree = buildArchiveTreeSafe(items);
      const archivableCount = await computeArchivableCount();
      return jsonResult({
        ok: true,
        items,
        tree,
        count: items.length,
        archivableCount,
      });
    } catch (err) {
      return jsonResult({ ok: false, error: errorText(err) }, 500);
    }
  }

  async function handlePostArchive(input) {
    try {
      const body = normalizeBodyInput(input);
      const keys = Array.isArray(body.keys) ? body.keys : null;
      const sessions = Array.isArray(body.sessions) ? body.sessions : null;
      const autoEligible = body.autoEligible === true;
      if (!keys && !sessions && !autoEligible) {
        return jsonResult({ ok: false, error: "missing_archive_target" }, 400);
      }
      const explicitReason = typeof body.reason === "string" ? body.reason.trim() : "";
      const bodyReason =
        explicitReason ||
        (autoEligible && !keys && !sessions ? "tab_closed_done" : "manual");
      const liveFlows = await readLiveFlowsForArchive();
      const flowByKey = new Map();
      for (const flow of liveFlows) {
        const flowKey = queryText(flow?.key);
        if (flowKey && !flowByKey.has(flowKey)) flowByKey.set(flowKey, flow);
      }
      const findFlowByKey = (key) => (key ? flowByKey.get(key) || null : null);
      const findFlowBySessionOrTarget = (obj) => {
        const sid = queryText(obj?.sessionId);
        const tid = queryText(obj?.targetId);
        if (!sid && !tid) return null;
        for (const flow of liveFlows) {
          const flowSid = queryText(flow?.sessionId);
          const flowTid = queryText(flow?.targetId);
          if (sid && (flowSid === sid || flowTid === sid)) return flow;
          if (tid && (flowTid === tid || flowSid === tid)) return flow;
        }
        return null;
      };
      const entriesByKey = new Map();
      if (keys) {
        for (const raw of keys) {
          if (typeof raw !== "string") continue;
          const key = raw.trim();
          if (!key || entriesByKey.has(key)) continue;
          const flow = findFlowByKey(key);
          entriesByKey.set(
            key,
            flow ? { ...flow, reason: bodyReason } : { key, reason: bodyReason }
          );
        }
      }
      if (sessions) {
        for (const raw of sessions) {
          if (typeof raw === "string") {
            const key = raw.trim();
            if (!key || entriesByKey.has(key)) continue;
            const flow = findFlowByKey(key);
            entriesByKey.set(
              key,
              flow ? { ...flow, reason: bodyReason } : { key, reason: bodyReason }
            );
            continue;
          }
          if (!isPlainObject(raw)) continue;
          let key = queryText(raw.key);
          let flow = null;
          if (key) {
            flow = findFlowByKey(key);
          } else {
            flow = findFlowBySessionOrTarget(raw);
            if (flow) key = queryText(flow.key);
          }
          if (!key) continue;
          const entry = flow ? { ...flow, ...raw, key } : { ...raw, key };
          if (typeof entry.reason !== "string" || !entry.reason.trim()) {
            entry.reason = bodyReason;
          }
          entriesByKey.set(key, entry);
        }
      }
      if (autoEligible) {
        for (const flow of liveFlows) {
          if (flow?.archivable !== true) continue;
          const key = queryText(flow.key);
          if (!key) continue;
          const reason = flow.archiveReason || "tab_closed_done";
          entriesByKey.set(key, { ...flow, reason });
        }
      }
      const entries = Array.from(entriesByKey.values());
      if (!entries.length) {
        const items = readArchiveItemsSafe();
        const tree = buildArchiveTreeSafe(items);
        const archivableCount = await computeArchivableCount();
        return jsonResult({
          ok: true,
          archivedCount: 0,
          items,
          tree,
          count: items.length,
          archivableCount,
        });
      }
      const itemsBefore = readArchiveItemsSafe();
      const keysBefore = new Set(itemsBefore.map((item) => queryText(item?.key)).filter(Boolean));
      const requestedKeys = entries.map((entry) => queryText(entry?.key)).filter(Boolean);
      const allRequestedAlreadyArchived =
        requestedKeys.length > 0 && requestedKeys.every((key) => keysBefore.has(key));
      let archivedCount = 0;
      let resultItems = null;
      let archiveResult = null;
      try {
        archiveResult = archiveSessionsFn(entries, { reason: bodyReason, env });
        if (isPlainObject(archiveResult)) {
          const count = Number(archiveResult.archivedCount);
          if (Number.isFinite(count) && count >= 0) archivedCount = Math.floor(count);
          if (Array.isArray(archiveResult.items)) resultItems = archiveResult.items;
        }
      } catch (err) {
        return jsonResult(
          {
            ok: false,
            error: `archive_failed: ${errorText(err)}`,
            archivedCount: 0,
            items: itemsBefore,
            tree: buildArchiveTreeSafe(itemsBefore),
            count: itemsBefore.length,
            archivableCount: await computeArchivableCount(),
          },
          500
        );
      }
      if (
        !isPlainObject(archiveResult) ||
        archiveResult.ok === false ||
        archiveResult.error
      ) {
        const message = isPlainObject(archiveResult)
          ? errorText(archiveResult.error || "archive_failed")
          : "archive_failed";
        const items = readArchiveItemsSafe();
        return jsonResult(
          {
            ok: false,
            error: message,
            archivedCount: 0,
            items,
            tree: buildArchiveTreeSafe(items),
            count: items.length,
            archivableCount: await computeArchivableCount(),
          },
          500
        );
      }
      let items = readArchiveItemsSafe();
      if (
        archiveResult.ok === undefined &&
        archivedCount === 0 &&
        !allRequestedAlreadyArchived
      ) {
        const afterKeys = new Set(items.map((item) => queryText(item?.key)).filter(Boolean));
        const persistedAny = requestedKeys.some(
          (key) => afterKeys.has(key) && !keysBefore.has(key)
        );
        if (!persistedAny) {
          return jsonResult(
            {
              ok: false,
              error: "archive_write_failed",
              archivedCount: 0,
              items,
              tree: buildArchiveTreeSafe(items),
              count: items.length,
              archivableCount: await computeArchivableCount(),
            },
            500
          );
        }
      }
      if ((!Array.isArray(items) || items.length === 0) && Array.isArray(resultItems)) {
        items = resultItems;
      }
      const tree = buildArchiveTreeSafe(items);
      const archivableCount = await computeArchivableCount();
      return jsonResult({
        ok: true,
        archivedCount,
        items,
        tree,
        count: items.length,
        archivableCount,
      });
    } catch (err) {
      return jsonResult({ ok: false, error: errorText(err) }, 500);
    }
  }

  async function handleRestoreArchive(input) {
    try {
      const body = normalizeBodyInput(input);
      const key = queryText(body.key);
      if (!key) {
        return jsonResult({ ok: false, error: "missing_key" }, 400);
      }
      let removed = false;
      try {
        removed = Boolean(unarchiveSessionFn(key, { env }));
      } catch (err) {
        return jsonResult(
          { ok: false, error: `archive_restore_failed: ${errorText(err)}`, restored: false, key },
          500
        );
      }
      const items = readArchiveItemsSafe();
      const tree = buildArchiveTreeSafe(items);
      const archivableCount = await computeArchivableCount();
      return jsonResult({
        ok: true,
        restored: Boolean(removed),
        key,
        items,
        tree,
        count: items.length,
        archivableCount,
      });
    } catch (err) {
      return jsonResult({ ok: false, error: errorText(err) }, 500);
    }
  }

  /**
   * GET /api/board — aggregate every tracked repo's shared battle board.
   * Never fails on "no data": empty arrays + zero counts are returned instead.
   */
  async function handleGetBoard(query = {}) {
    try {
      const verbose = query?.verbose === true || query?.verbose === "true" || query?.verbose === "1";
      return jsonResult(aggregateBoards({ ...boardCallOpts(), includeMarkdown: verbose }));
    } catch (err) {
      return jsonResult({
        ok: true,
        generatedAt: new Date().toISOString(),
        boards: [],
        tasks: [],
        claims: [],
        handoff: [],
        protectedFiles: [],
        revertAlerts: [],
        messages: [],
        counts: { repos: 0, running: 0, done: 0, failed: 0, protected: 0, revertAlerts: 0, messages: 0 },
        warning: errorText(err),
      });
    }
  }

  /**
   * POST /api/board/message — append an inter-agent message to one repo board.
   * Body: { repoRoot?, cwd?, from?, to?, kind?, text }.
   * Without a target, the single tracked repo is used; multiple tracked repos
   * require an explicit repoRoot/cwd. text is required.
   */
  async function handleBoardMessage(input) {
    try {
      const body = normalizeBodyInput(input);
      const target = queryText(body.repoRoot || body.cwd || body.repo);
      const text = queryText(body.text);
      if (!text) return jsonResult({ ok: false, error: "text_required" }, 400);
      let repoRoot = target;
      if (!repoRoot) {
        const repos = listTrackedRepos(boardCallOpts());
        if (repos.length === 0) return jsonResult({ ok: false, error: "repo_not_found" }, 400);
        if (repos.length > 1) return jsonResult({ ok: false, error: "repoRoot_required" }, 400);
        repoRoot = repos[0];
      }
      const res = postMessage({
        ...boardCallOpts(),
        repoRoot,
        from: queryText(body.from) || "commander",
        to: queryText(body.to) || "*",
        kind: queryText(body.kind) || "note",
        text,
      });
      if (!res.ok) {
        return jsonResult({ ok: false, error: res.reason || "post_failed" }, 400);
      }
      return jsonResult({
        ok: true,
        message: res.message,
        board: aggregateBoards({ ...boardCallOpts(), includeMarkdown: false }),
      });
    } catch (err) {
      return jsonResult({ ok: false, error: errorText(err) }, 500);
    }
  }

  /**
   * POST /api/board/restore — lossless restore from .commander/backups/.
   * Body: {} (restore every reverted file in every tracked repo),
   *       { path } (that path in every repo that protects it),
   *       { repoRoot|cwd, path }, { repoRoot|cwd, all:true }.
   */
  async function handleBoardRestore(input) {
    try {
      const body = normalizeBodyInput(input);
      const target = queryText(body.repoRoot || body.cwd || body.repo);
      const relPath = queryText(body.path || body.file);
      if (body.all === false && !relPath) {
        return jsonResult({ ok: false, error: "path_required" }, 400);
      }
      const all = body.all === true || (!relPath && body.all !== false);
      const restored = [];
      const failed = [];
      const repos = [];
      const targets = target ? [target] : listTrackedRepos(boardCallOpts());
      for (const root of targets) {
        try {
          if (target || all) {
            if (!all && relPath) {
              const res = restoreProtectedFile({ ...boardCallOpts(), repoRoot: root, path: relPath });
              if (!target && res.reason === "not_protected") continue;
              repos.push({ repoRoot: root, ...res });
              if (res.ok) restored.push({ repoRoot: root, path: res.path });
              else {
                failed.push({
                  repoRoot: root,
                  path: res.path || relPath,
                  reason: res.reason || "restore_failed",
                });
              }
              continue;
            }
            const res = restoreAllReverted({ ...boardCallOpts(), repoRoot: root, all: body.all === true });
            if (res.reason === "not_git_repo") {
              if (target) {
                repos.push({ repoRoot: root, ...res });
                failed.push({ repoRoot: root, path: relPath || null, reason: "not_git_repo" });
              }
              continue;
            }
            repos.push({
              repoRoot: root,
              ok: res.ok,
              restored: res.restored,
              failed: res.failed,
              remainingAlerts: res.remainingAlerts,
            });
            for (const p of res.restored) restored.push({ repoRoot: root, path: p });
            for (const f of res.failed) failed.push({ repoRoot: root, ...f });
            continue;
          }
          // Cross-repo single path: skip repos that do not protect it.
          const res = restoreProtectedFile({ ...boardCallOpts(), repoRoot: root, path: relPath });
          if (res.reason === "not_protected") continue;
          repos.push({ repoRoot: root, ...res });
          if (res.ok) restored.push({ repoRoot: root, path: res.path });
          else {
            failed.push({
              repoRoot: root,
              path: res.path || relPath,
              reason: res.reason || "restore_failed",
            });
          }
        } catch (err) {
          failed.push({ repoRoot: root, path: relPath || null, reason: errorText(err) });
        }
      }
      return jsonResult({
        ok: failed.length === 0,
        restored,
        failed,
        repos,
        board: aggregateBoards({ ...boardCallOpts(), includeMarkdown: false }),
      });
    } catch (err) {
      return jsonResult({ ok: false, error: errorText(err), restored: [], failed: [] }, 500);
    }
  }

  /** POST /api/board/prune — drop old finished tasks/alerts/backups. */
  async function handleBoardPrune(input) {
    try {
      const body = normalizeBodyInput(input);
      const target = queryText(body.repoRoot || body.cwd || body.repo);
      const keepDone =
        Number.isFinite(Number(body.keepDone)) && Number(body.keepDone) >= 0
          ? Math.floor(Number(body.keepDone))
          : undefined;
      const maxAgeDays =
        Number.isFinite(Number(body.maxAgeDays)) && Number(body.maxAgeDays) >= 0
          ? Number(body.maxAgeDays)
          : undefined;
      const pruneOpts = {
        ...boardCallOpts(),
        ...(keepDone !== undefined ? { keepDone } : {}),
        ...(maxAgeDays !== undefined ? { maxAgeDays } : {}),
      };
      const totals = {
        prunedTasks: 0,
        prunedProtected: 0,
        prunedAlerts: 0,
        removedBackups: 0,
      };
      const repos = [];
      const targets = target ? [target] : listTrackedRepos(boardCallOpts());
      for (const root of targets) {
        const res = pruneBoard(root, pruneOpts);
        if (res.ok === false) {
          if (target) return jsonResult({ ok: false, error: res.reason || "prune_failed" }, 400);
          continue;
        }
        totals.prunedTasks += res.prunedTasks || 0;
        totals.prunedProtected += res.prunedProtected || 0;
        totals.prunedAlerts += res.prunedAlerts || 0;
        totals.removedBackups += res.removedBackups || 0;
        repos.push({ repoRoot: root, ...res, board: undefined });
      }
      return jsonResult({
        ok: true,
        ...totals,
        repos,
        board: aggregateBoards({ ...boardCallOpts(), includeMarkdown: false }),
      });
    } catch (err) {
      return jsonResult({ ok: false, error: errorText(err) }, 500);
    }
  }

  function handleFlowStream(req, res, query = {}) {
    const snapshotQuery = isPlainObject(query) ? { ...query } : {};
    const debounceMs =
      Number.isFinite(Number(options.sseDebounceMs)) && Number(options.sseDebounceMs) >= 0
        ? Number(options.sseDebounceMs)
        : SSE_DEFAULT_DEBOUNCE_MS;
    const heartbeatMs =
      Number.isFinite(Number(options.sseHeartbeatMs)) && Number(options.sseHeartbeatMs) > 0
        ? Number(options.sseHeartbeatMs)
        : SSE_DEFAULT_HEARTBEAT_MS;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    if (typeof res.flushHeaders === "function") {
      try {
        res.flushHeaders();
      } catch {}
    }

    let closed = false;
    let debounceTimer = null;
    let heartbeatTimer = null;
    let watcher = null;
    let pushInFlight = false;
    let pushQueued = false;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      debounceTimer = null;
      heartbeatTimer = null;
      if (watcher) {
        try {
          watcher.close();
        } catch {}
        watcher = null;
      }
      try {
        if (!res.writableEnded) res.end();
      } catch {}
    };

    const writeChunk = (chunk) => {
      if (closed || res.writableEnded || res.destroyed) return false;
      try {
        res.write(chunk);
        return true;
      } catch {
        cleanup();
        return false;
      }
    };

    const pushSnapshot = async () => {
      if (closed) return;
      if (pushInFlight) {
        pushQueued = true;
        return;
      }
      pushInFlight = true;
      try {
        const result = await flowSnapshotResult(snapshotQuery);
        if (closed) return;
        const payload = result.json || { ok: true };
        writeChunk(`event: snapshot\ndata: ${JSON.stringify(payload)}\n\n`);
      } catch (err) {
        if (!closed) {
          writeChunk(
            `event: error\ndata: ${JSON.stringify({ ok: false, error: errorText(err) })}\n\n`
          );
        }
      } finally {
        pushInFlight = false;
        if (pushQueued && !closed) {
          pushQueued = false;
          void pushSnapshot();
        }
      }
    };

    const schedulePush = () => {
      if (closed) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void pushSnapshot();
      }, debounceMs);
      if (debounceTimer.unref) debounceTimer.unref();
    };

    req.on("close", cleanup);
    req.on("error", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);

    void pushSnapshot();

    const watchDir = path.dirname(resolveTracePath(env));
    try {
      fs.mkdirSync(watchDir, { recursive: true });
      watcher = fs.watch(watchDir, { persistent: false }, (_event, filename) => {
        if (closed) return;
        const name = filename ? String(filename) : "";
        if (name && (name.endsWith(".tmp") || name.endsWith(".lock"))) return;
        schedulePush();
      });
      if (watcher && typeof watcher.on === "function") {
        watcher.on("error", () => {});
      }
    } catch {
      watcher = null;
    }

    heartbeatTimer = setInterval(() => {
      writeChunk(": ping\n\n");
    }, heartbeatMs);
    if (heartbeatTimer.unref) heartbeatTimer.unref();

    return cleanup;
  }

  // Handler map keyed by the names ROUTE_TABLE uses. It is the standalone
  // mode's half of the shared dispatch (the managed mode passes the controller
  // object instead), so both modes call exactly the same functions.
  const routeHandlers = {
    handleIndex,
    handleGetConfig,
    handlePostConfig,
    handleTestApi,
    handleStatus,
    handleFlowSnapshot,
    handleFlowStream,
    handleReleaseLease,
    handleGetArchive,
    handlePostArchive,
    handleRestoreArchive,
    handleGetBoard,
    handleBoardMessage,
    handleBoardRestore,
    handleBoardPrune,
  };

  async function dispatch(arg1 = {}, arg2, arg3) {
    let method = "GET";
    let pathname = "/";
    let body;
    let query = {};
    if (typeof arg1 === "string") {
      method = arg1;
      pathname = arg2;
      body = arg3;
    } else if (isPlainObject(arg1)) {
      method = arg1.method !== undefined ? arg1.method : "GET";
      pathname = arg1.pathname !== undefined ? arg1.pathname : "/";
      body = arg1.body;
      if (isPlainObject(arg1.query)) query = { ...arg1.query };
    }
    const httpMethod = String(method || "GET").toUpperCase();
    let routePath = String(pathname || "/");
    try {
      const parsed = new URL(routePath, "http://127.0.0.1");
      routePath = parsed.pathname;
      for (const [key, value] of parsed.searchParams.entries()) {
        if (!(key in query)) query[key] = value;
      }
    } catch {
      routePath = routePath.split("?")[0] || "/";
    }
    if (httpMethod === "OPTIONS") {
      return jsonResult({ ok: false, error: "method_not_allowed" }, 405);
    }
    const route = findRoute(httpMethod, routePath);
    if (!route) return jsonResult({ ok: false, error: "not_found" }, 404);
    return await invokeRoute(route, routeHandlers, { body, query });
  }

  return {
    handleIndex,
    handleGetConfig,
    handlePostConfig,
    handleTestApi,
    handleStatus,
    handleFlowSnapshot,
    handleReleaseLease,
    handleFlowStream,
    handleGetArchive,
    handlePostArchive,
    handleRestoreArchive,
    handleGetBoard,
    handleBoardMessage,
    handleBoardRestore,
    handleBoardPrune,
    dispatch,
    get webIndexPath() {
      return webIndexPath;
    },
    get configPath() {
      return resolveConfigPathFn();
    },
  };
}

function readRequestBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on("data", (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        resolve({ tooLarge: true, text: "" });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve({ tooLarge: false, text: Buffer.concat(chunks).toString("utf8") });
    });
    req.on("error", (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

function writeResponse(res, result) {
  if (res.writableEnded) return;
  const status = Number(result?.status) || 200;
  const headers = { ...(result?.headers || {}) };
  if (!Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
    headers["Content-Type"] = result?.contentType || "application/json; charset=utf-8";
  }
  if (!Object.keys(headers).some((key) => key.toLowerCase() === "cache-control")) {
    headers["Cache-Control"] = "no-store";
  }
  const body =
    typeof result?.body === "string" ? result.body : JSON.stringify(result?.json ?? {});
  res.writeHead(status, headers);
  res.end(body);
}

export function createStandaloneServer(options = {}) {
  const controller = options.controller || createSettingsController(options);
  const host = String(options.host || DEFAULT_HOST);
  const initialPort =
    options.port === undefined || options.port === null ? DEFAULT_PORT : Number(options.port);
  const server = http.createServer(async (req, res) => {
    const method = String(req.method || "GET").toUpperCase();
    let pathname = "/";
    let query = {};
    try {
      const parsed = new URL(req.url || "/", "http://127.0.0.1");
      pathname = parsed.pathname;
      query = Object.fromEntries(parsed.searchParams.entries());
    } catch {
      pathname = "/";
      query = {};
    }
    try {
      const bound = server.address();
      const localPort =
        bound && typeof bound === "object" && Number.isFinite(bound.port) ? bound.port : handle.port;
      if (!isAllowedStandaloneRequest(req, localPort)) {
        writeResponse(res, jsonResult({ ok: false, error: "forbidden_origin" }, 403));
        return;
      }
      if (method === "GET" && pathname === "/api/flow/stream") {
        controller.handleFlowStream(req, res, query);
        return;
      }
      let body;
      if (method === "POST") {
        const contentType = req.headers?.["content-type"];
        if (contentType && !/^application\/json(?:\s*;|$)/i.test(String(contentType).trim())) {
          writeResponse(res, jsonResult({ ok: false, error: "unsupported_media_type" }, 415));
          return;
        }
        const raw = await readRequestBody(req);
        if (raw.tooLarge) {
          writeResponse(res, jsonResult({ ok: false, error: "payload_too_large" }, 413));
          return;
        }
        if (raw.text.trim()) {
          try {
            body = JSON.parse(raw.text);
          } catch {
            writeResponse(res, jsonResult({ ok: false, error: "invalid_json" }, 400));
            return;
          }
        } else {
          body = {};
        }
      }
      const result = await controller.dispatch({ method, pathname, body, query });
      writeResponse(res, result);
    } catch (err) {
      writeResponse(
        res,
        jsonResult({ ok: false, error: errorText(err) }, 500)
      );
    }
  });
  server.on("clientError", (_err, socket) => {
    try {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    } catch {}
  });

  const handle = {
    server,
    controller,
    host,
    port: Number.isFinite(initialPort) ? initialPort : DEFAULT_PORT,
    url: "",
    listen(listenPort = initialPort, listenHost = host) {
      return new Promise((resolve, reject) => {
        const port =
          listenPort === undefined || listenPort === null ? DEFAULT_PORT : Number(listenPort);
        const onError = (err) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          const addr = server.address();
          const actualPort = typeof addr === "object" && addr ? addr.port : port;
          handle.port = actualPort;
          handle.host = listenHost;
          const urlHost =
            listenHost === "0.0.0.0" || listenHost === "::" ? "127.0.0.1" : listenHost;
          handle.url = `http://${urlHost}:${actualPort}`;
          resolve(handle);
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, listenHost);
      });
    },
    close() {
      return new Promise((resolve) => {
        try {
          server.closeAllConnections?.();
        } catch {}
        server.close(() => resolve());
      });
    },
    address() {
      return server.address();
    },
  };
  return handle;
}

export async function startManagedSidecar(options = {}) {
  const env = options.env || process.env;
  const loadSdk =
    typeof options.loadSdk === "function" ? options.loadSdk : () => import("sidecar_sdk");
  const controller =
    options.controller || createSettingsController({ ...options, env });
  const sdk = await loadSdk();
  const SidecarApp = sdk?.SidecarApp || sdk?.default?.SidecarApp;
  if (typeof SidecarApp !== "function") {
    throw new Error("sidecar_sdk does not export SidecarApp");
  }
  const ResponseCtor =
    typeof sdk?.Response === "function"
      ? sdk.Response
      : typeof sdk?.default?.Response === "function"
      ? sdk.default.Response
      : globalThis.Response;
  const app = new SidecarApp();
  const send = (result) => toSdkResponse(ResponseCtor, result);
  // One wrapper for every managed route: the SDK passes an opaque payload, so
  // the route's own `arg` decides whether it becomes the query object or the
  // request body (handlePostX/handleBoardX run normalizeBodyInput on it). Any
  // throw is converted into a JSON 5xx instead of escaping into the SDK, so a
  // malformed/empty body can never crash a route or answer with HTML.
  const managedHandler = (route) => async (data) => {
    try {
      const result = await invokeRoute(route, controller, {
        body: data,
        query: queryOf(data),
      });
      return send(result);
    } catch (err) {
      return send(jsonResult({ ok: false, error: errorText(err) }, 500));
    }
  };
  // Both registration loops below walk ROUTE_TABLE, so a route added there is
  // served by the managed sidecar automatically (Bug 3: /api/board* used to be
  // standalone-only because this list was hand-maintained and drifted).
  if (typeof app.page === "function") {
    for (const route of ROUTE_TABLE) {
      if (route.kind !== "page") continue;
      app.page(route.path, managedHandler(route));
    }
  }
  if (typeof app.api === "function") {
    for (const route of ROUTE_TABLE) {
      if (route.kind === "page") continue;
      // SSE needs the raw req/res stream; SidecarApp handlers return Responses.
      if (route.managed === false) continue;
      app.api(route.path, managedHandler(route), route.method);
    }
  }
  const ready = typeof app.run === "function" ? app.run() : undefined;
  if (ready && typeof ready.then === "function") await ready;
  return app;
}

function parseCliArgs(argv = []) {
  const args = { dev: false, port: DEFAULT_PORT, host: DEFAULT_HOST };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dev") args.dev = true;
    else if (arg === "--port" && argv[i + 1] !== undefined) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 65535) args.port = Math.floor(parsed);
    } else if (arg.startsWith("--port=")) {
      const parsed = Number(arg.slice("--port=".length));
      if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 65535) args.port = Math.floor(parsed);
    } else if (arg === "--host" && argv[i + 1] !== undefined) {
      args.host = argv[++i];
    } else if (arg.startsWith("--host=")) {
      args.host = arg.slice("--host=".length);
    }
  }
  return args;
}

function isMainModule() {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    const a = path.resolve(arg);
    const b = fileURLToPath(import.meta.url);
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (!cli.dev && process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) {
    await startManagedSidecar({ env: process.env });
    return;
  }
  const srv = createStandaloneServer({ port: cli.port, host: cli.host });
  const started = await srv.listen();
  console.log(`[agent-commander] 设置页已启动：${started.url}`);
  console.log(`[agent-commander] 配置文件：${resolveConfigPath(process.env)}`);
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.once(sig, () => {
      void srv.close().finally(() => process.exit(0));
    });
  }
}

if (isMainModule()) {
  main().catch((err) => {
    console.error(`[agent-commander] 设置页启动失败：${err?.message || err}`);
    process.exit(1);
  });
}

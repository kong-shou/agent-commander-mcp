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
 *   GET  /api/status       -> { ok, version, bridge, doubao, geminiWeb, api }
 *   GET  /api/flow/snapshot      -> { ok, version, updatedAt, counts, flows, activeLeases, recentEvents, archive }
 *   GET  /api/flow/stream        -> SSE snapshot stream (standalone node:http only)
 *   POST /api/flow/release-lease -> { jobKey?, resourceKey? } -> { ok, released }
 *   GET  /api/archive            -> { ok, items, tree, count, archivableCount }
 *   POST /api/archive            -> { keys? , sessions?, autoEligible?, reason? } -> { ok, archivedCount, items, tree, count, archivableCount }
 *   POST /api/archive/restore    -> { key } -> { ok, restored, key, items, tree, count, archivableCount }
 *
 * Managed mode: when ANTIGRAVITY_SIDECAR_WEB_PORT is set (and not --dev),
 * dynamic import('sidecar_sdk') + new SidecarApp(). Standalone mode:
 * --dev or no sidecar env -> node:http on 127.0.0.1:4789.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WEB_DIR = path.join(__dirname, "web");
const DEFAULT_PORT = 4789;
const DEFAULT_HOST = "127.0.0.1";
const VERSION = "1.7.1";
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
  const probeTimeoutMs = Math.min(
    1200,
    Math.max(20, Number(options.probeTimeoutMs) || 1000)
  );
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
    const patch = { ...body.config, ...(clearApiKey ? { clearApiKey: true } : {}) };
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

  async function handleStatus() {
    const cfg = await Promise.resolve()
      .then(() => loadConfigFn())
      .catch(() => ({}));
    const masked = maskConfigFn(cfg || {});
    const envStatus = envStatusFor(cfg || {});
    const [bridge, doubao, geminiWeb, apiDesc] = await Promise.all([
      probeBridge(),
      probeDoubao(cfg || {}),
      probeGeminiWeb(),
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
    if (httpMethod === "GET" && (routePath === "/" || routePath === "/index.html")) {
      return handleIndex();
    }
    if (httpMethod === "GET" && routePath === "/api/config") {
      return await handleGetConfig();
    }
    if (httpMethod === "POST" && routePath === "/api/config") {
      return await handlePostConfig(body);
    }
    if (httpMethod === "POST" && routePath === "/api/test-api") {
      return await handleTestApi(body);
    }
    if (httpMethod === "GET" && routePath === "/api/status") {
      return await handleStatus();
    }
    if (httpMethod === "GET" && routePath === "/api/flow/snapshot") {
      return await handleFlowSnapshot(query);
    }
    if (httpMethod === "POST" && routePath === "/api/flow/release-lease") {
      return await handleReleaseLease(body);
    }
    if (httpMethod === "GET" && routePath === "/api/archive") {
      return await handleGetArchive();
    }
    if (httpMethod === "POST" && routePath === "/api/archive") {
      return await handlePostArchive(body);
    }
    if (httpMethod === "POST" && routePath === "/api/archive/restore") {
      return await handleRestoreArchive(body);
    }
    return jsonResult({ ok: false, error: "not_found" }, 404);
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
  const queryOf = (data) => {
    if (!data) return {};
    if (isPlainObject(data) && isPlainObject(data.query)) return data.query;
    if (typeof data === "string" && data.includes("?")) {
      try {
        const parsed = new URL(data, "http://127.0.0.1");
        return Object.fromEntries(parsed.searchParams.entries());
      } catch {
        return {};
      }
    }
    if (isPlainObject(data)) {
      const out = {};
      for (const [key, value] of Object.entries(data)) {
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
          out[key] = value;
        }
      }
      return out;
    }
    return {};
  };
  if (typeof app.page === "function") {
    app.page("/", () => send(controller.handleIndex()));
    app.page("/index.html", () => send(controller.handleIndex()));
  }
  if (typeof app.api === "function") {
    app.api(
      "/api/config",
      async () => send(await controller.handleGetConfig()),
      "GET"
    );
    app.api(
      "/api/config",
      async (data) => send(await controller.handlePostConfig(data)),
      "POST"
    );
    app.api(
      "/api/test-api",
      async (data) => send(await controller.handleTestApi(data)),
      "POST"
    );
    app.api(
      "/api/status",
      async () => send(await controller.handleStatus()),
      "GET"
    );
    app.api(
      "/api/flow/snapshot",
      async (data) => send(await controller.handleFlowSnapshot(queryOf(data))),
      "GET"
    );
    app.api(
      "/api/flow/release-lease",
      async (data) => send(await controller.handleReleaseLease(data)),
      "POST"
    );
    app.api(
      "/api/archive",
      async () => send(await controller.handleGetArchive()),
      "GET"
    );
    app.api(
      "/api/archive",
      async (data) => send(await controller.handlePostArchive(data)),
      "POST"
    );
    app.api(
      "/api/archive/restore",
      async (data) => send(await controller.handleRestoreArchive(data)),
      "POST"
    );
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

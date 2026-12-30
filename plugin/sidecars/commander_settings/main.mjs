#!/usr/bin/env node
/**
 * Agent Commander native settings sidecar (Antigravity plugin, v1.6.4).
 *
 * Routes (aligned with web/index.html):
 *   GET  /                 -> web/index.html (text/html; charset=utf-8)
 *   GET  /index.html       -> web/index.html
 *   GET  /api/config       -> { ok, configPath, config: masked, envStatus: { envName, hasEnvKey } }
 *   POST /api/config       -> { config, clearApiKey? } -> { ok, config: masked, savedAt }
 *   POST /api/test-api     -> { baseUrl?, model?, apiKey?, apiKeyEnv? } -> testConnection result
 *   GET  /api/status       -> { ok, version, bridge, doubao, geminiWeb, api }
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WEB_DIR = path.join(__dirname, "web");
const DEFAULT_PORT = 4789;
const DEFAULT_HOST = "127.0.0.1";
const VERSION = "1.6.4";
const MAX_BODY_BYTES = 1024 * 1024;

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
    const override = {};
    for (const key of ["baseUrl", "model", "apiKey", "apiKeyEnv", "provider"]) {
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

  async function dispatch(arg1 = {}, arg2, arg3) {
    let method = "GET";
    let pathname = "/";
    let body;
    if (typeof arg1 === "string") {
      method = arg1;
      pathname = arg2;
      body = arg3;
    } else if (isPlainObject(arg1)) {
      method = arg1.method !== undefined ? arg1.method : "GET";
      pathname = arg1.pathname !== undefined ? arg1.pathname : "/";
      body = arg1.body;
    }
    const httpMethod = String(method || "GET").toUpperCase();
    let routePath = String(pathname || "/");
    try {
      routePath = new URL(routePath, "http://127.0.0.1").pathname;
    } catch {
      routePath = routePath.split("?")[0] || "/";
    }
    if (httpMethod === "OPTIONS") {
      return {
        status: 204,
        contentType: "text/plain; charset=utf-8",
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
        },
        body: "",
        json: undefined,
      };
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
    return jsonResult({ ok: false, error: "not_found" }, 404);
  }

  return {
    handleIndex,
    handleGetConfig,
    handlePostConfig,
    handleTestApi,
    handleStatus,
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
    try {
      pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    } catch {
      pathname = "/";
    }
    try {
      let body;
      if (method === "POST") {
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
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
      const result = await controller.dispatch({ method, pathname, body });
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

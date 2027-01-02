#!/usr/bin/env node
/**
 * Zero-dependency live environment probe for the pipeline showcase page.
 *
 * Exports:
 *   collectSnapshot(deps?)                 -> Promise<snapshot>
 *   injectSnapshotIntoHtml(html, snapshot) -> updated HTML string
 *
 * CLI:
 *   node scripts/generate-pipeline-snapshot.mjs [--test-count <n>] [--inject <htmlPath>]
 *
 * Every network probe is capped at <= 1500ms (default 1200ms) and degrades to
 * an offline-safe value instead of throwing.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const DEFAULT_BRIDGE_URL = "http://127.0.0.1:8788";
const DEFAULT_DOUBAO_URL = "http://127.0.0.1:9223/json/list";
const DEFAULT_TIMEOUT_MS = 1200;
const MAX_TIMEOUT_MS = 1500;
const SNAPSHOT_SCRIPT_ID = "live-snapshot-data";

const DOUBAO_EXCLUDED_URL_PATTERNS = [
  /doubao-background/i,
  /doubao-launcher/i,
  /preheat/i,
  /drive-iframe/i,
  /devtools/i,
  /^about:blank/i,
];

function resolveTimeoutMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.max(1, Math.min(MAX_TIMEOUT_MS, Math.floor(n)));
}

function isoNow(now) {
  try {
    const value = typeof now === "function" ? now() : now;
    const date = value instanceof Date ? value : value === undefined ? new Date() : new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  } catch {}
  return new Date().toISOString();
}

function readPackageVersion(fsImpl, packageJsonPath) {
  try {
    const raw = fsImpl.readFileSync(packageJsonPath, "utf8");
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed.version === "string" ? parsed.version : null;
  } catch {
    return null;
  }
}

function normalizeProvidedTestCount(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Invalid test count: ${value}`);
  }
  return n;
}

function countTestDeclarations(source) {
  const matches = String(source).match(/^\s*test\s*\(/gm);
  return matches ? matches.length : 0;
}

function collectTestStats({ fsImpl, testsDir, testCount }) {
  let names = [];
  try {
    const entries = fsImpl.readdirSync(testsDir);
    names = [];
    for (const entry of entries || []) {
      const name = typeof entry === "string" ? entry : entry && entry.name;
      if (!name || !String(name).endsWith(".test.mjs")) continue;
      if (typeof entry !== "string" && entry && typeof entry.isFile === "function" && !entry.isFile()) {
        continue;
      }
      names.push(String(name));
    }
    names.sort();
  } catch {
    names = [];
  }

  let staticCount = 0;
  for (const name of names) {
    try {
      staticCount += countTestDeclarations(
        fsImpl.readFileSync(path.join(testsDir, name), "utf8")
      );
    } catch {}
  }

  return {
    files: names.length,
    count: testCount === null ? staticCount : testCount,
  };
}

async function fetchJsonWithTimeout(url, fetchImpl, timeoutMs) {
  if (typeof fetchImpl !== "function") {
    return { ok: false, error: "fetch unavailable" };
  }

  const controller = new AbortController();
  let timer = null;
  let timedOut = false;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        controller.abort();
      } catch {}
      reject(new Error(`timeout after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    const response = await Promise.race([
      Promise.resolve().then(() =>
        fetchImpl(url, {
          signal: controller.signal,
          headers: { accept: "application/json" },
        })
      ),
      timeoutPromise,
    ]);

    if (!response || typeof response !== "object") {
      return { ok: false, error: "invalid response" };
    }

    const status = Number(response.status);
    const ok =
      typeof response.ok === "boolean"
        ? response.ok
        : Number.isFinite(status)
          ? status >= 200 && status < 300
          : true;
    if (!ok) {
      return { ok: false, error: `HTTP ${Number.isFinite(status) ? status : "error"}` };
    }

    let data;
    if (typeof response.json === "function") {
      data = await Promise.race([
        Promise.resolve().then(() => response.json()),
        timeoutPromise,
      ]);
    } else if (typeof response.text === "function") {
      const text = await Promise.race([
        Promise.resolve().then(() => response.text()),
        timeoutPromise,
      ]);
      data = JSON.parse(text);
    } else if ("body" in response) {
      data = response.body;
    } else if ("data" in response) {
      data = response.data;
    } else {
      return { ok: false, error: "response body unavailable" };
    }
    return { ok: true, data };
  } catch (err) {
    const message = timedOut
      ? `timeout after ${timeoutMs}ms`
      : err && typeof err.message === "string"
        ? err.message
        : String(err);
    return { ok: false, error: message };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function probeBridge({ bridgeBaseUrl, fetchImpl, timeoutMs }) {
  const base = String(bridgeBaseUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
  let fallbackPort = 8788;
  try {
    const parsed = new URL(base);
    if (parsed.port) fallbackPort = Number(parsed.port);
  } catch {}

  const [healthRes, workspacesRes] = await Promise.all([
    fetchJsonWithTimeout(`${base}/health`, fetchImpl, timeoutMs),
    fetchJsonWithTimeout(`${base}/workspaces`, fetchImpl, timeoutMs),
  ]);

  const health =
    healthRes.ok && healthRes.data && typeof healthRes.data === "object" ? healthRes.data : null;
  const online = Boolean(health && health.ok !== false);
  const version =
    health && (typeof health.version === "string" || typeof health.version === "number")
      ? String(health.version)
      : null;
  const healthPort = health ? Number(health.port) : NaN;
  const port = Number.isFinite(healthPort) && healthPort > 0 ? healthPort : fallbackPort;

  let workspaces = 0;
  if (workspacesRes.ok) {
    const data = workspacesRes.data;
    if (Array.isArray(data)) {
      workspaces = data.length;
    } else if (data && typeof data === "object") {
      if (Array.isArray(data.workspaces)) workspaces = data.workspaces.length;
      else if (Number.isFinite(Number(data.count))) workspaces = Number(data.count);
    }
  }

  return {
    status: online ? "online" : "offline",
    online,
    version,
    port,
    workspaces,
  };
}

function isDoubaoChatPage(tab) {
  if (!tab || typeof tab !== "object") return false;
  if (tab.type && tab.type !== "page") return false;
  const url = String(tab.url || "");
  if (DOUBAO_EXCLUDED_URL_PATTERNS.some((re) => re.test(url))) return false;
  if (/doubao-chat/i.test(url)) return true;
  if (/doubao\.com\/(?:chat|workspace|project)(?:[/?#]|$)/i.test(url)) return true;
  if (/^(?:doubao|chrome):\/\//i.test(url)) return true;
  return /doubao|豆包/i.test(`${url} ${tab.title || ""}`);
}

function pickDoubaoChatPage(pages) {
  return (
    pages.find((t) => /doubao-chat/i.test(String(t.url || ""))) ||
    pages.find((t) =>
      /doubao\.com\/(?:chat|workspace|project)(?:[/?#]|$)/i.test(String(t.url || ""))
    ) ||
    pages.find(
      (t) =>
        /^(?:doubao|chrome):\/\//i.test(String(t.url || "")) ||
        /doubao|豆包/i.test(`${t.url || ""} ${t.title || ""}`)
    ) ||
    pages[0] ||
    null
  );
}

async function probeDoubao({ doubaoListUrl, fetchImpl, timeoutMs }) {
  const res = await fetchJsonWithTimeout(doubaoListUrl || DEFAULT_DOUBAO_URL, fetchImpl, timeoutMs);
  if (!res.ok || !Array.isArray(res.data)) {
    return {
      status: "offline",
      online: false,
      reachable: false,
      chatOpen: false,
      title: null,
      url: null,
      pages: 0,
    };
  }

  const pages = res.data.filter(isDoubaoChatPage);
  const selected = pickDoubaoChatPage(pages);
  return {
    status: selected ? "online" : "no-chat",
    online: Boolean(selected),
    reachable: true,
    chatOpen: Boolean(selected),
    title: selected && selected.title ? String(selected.title) : null,
    url: selected && selected.url ? String(selected.url) : null,
    pages: pages.length,
  };
}

const DEFAULT_GEMINI_DEDICATED_CHROME_PORT = 9333;

function resolveGeminiChromeBaseUrl(env = process.env) {
  const envSrc = env && typeof env === "object" ? env : {};
  for (const key of ["GEMINI_CHROME_CDP_URL", "CHROME_WS_URL"]) {
    const raw = String(envSrc[key] || "").trim();
    if (!raw) continue;
    try {
      const parsed = new URL(raw);
      if (!["ws:", "wss:", "http:", "https:"].includes(parsed.protocol) || !parsed.host) continue;
      const scheme =
        parsed.protocol === "wss:" || parsed.protocol === "https:" ? "https" : "http";
      return `${scheme}://${parsed.host}`;
    } catch {}
  }
  const envPort = Number(envSrc.GEMINI_DEDICATED_CHROME_PORT);
  const port =
    Number.isFinite(envPort) && envPort > 0 && envPort <= 65535
      ? Math.floor(envPort)
      : DEFAULT_GEMINI_DEDICATED_CHROME_PORT;
  return `http://127.0.0.1:${port}`;
}

async function probeGeminiWeb({ fetchImpl, timeoutMs, baseUrl }) {
  let port = null;
  try {
    port = Number(new URL(baseUrl).port) || null;
  } catch {}
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  let timer = null;
  try {
    if (typeof fetchImpl !== "function") throw new Error("fetch_unavailable");
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        try {
          if (controller) controller.abort();
        } catch {}
        reject(new Error("timeout"));
      }, timeoutMs);
    });
    const probePromise = (async () => {
      const res = await fetchImpl(`${baseUrl}/json/version`, {
        method: "GET",
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!res || res.ok === false) throw new Error("probe_failed");
      return true;
    })();
    await Promise.race([probePromise, timeoutPromise]);
    return { status: "online", online: true, port };
  } catch {
    return { status: "offline", online: false, port };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function collectSnapshot(deps = {}) {
  const rootDir = path.resolve(deps.rootDir || REPO_ROOT);
  const packageJsonPath = deps.packageJsonPath
    ? path.resolve(deps.packageJsonPath)
    : path.join(rootDir, "package.json");
  const testsDir = deps.testsDir ? path.resolve(deps.testsDir) : path.join(rootDir, "test");
  const fsImpl = deps.fs || fs;
  const fetchImpl = deps.fetch || deps.fetchImpl || globalThis.fetch;
  const now = deps.now || (() => new Date());
  const timeoutMs = resolveTimeoutMs(deps.timeoutMs);
  const bridgeBaseUrl = deps.bridgeBaseUrl || deps.bridgeUrl || DEFAULT_BRIDGE_URL;
  const doubaoListUrl = deps.doubaoListUrl || deps.doubaoUrl || DEFAULT_DOUBAO_URL;
  const env = deps.env || process.env;
  const geminiBaseUrl =
    deps.geminiCdpUrl ||
    deps.geminiBaseUrl ||
    resolveGeminiChromeBaseUrl(env);
  const testCount = normalizeProvidedTestCount(deps.testCount);

  const [bridge, doubao, geminiWeb] = await Promise.all([
    probeBridge({ bridgeBaseUrl, fetchImpl, timeoutMs }),
    probeDoubao({ doubaoListUrl, fetchImpl, timeoutMs }),
    probeGeminiWeb({ fetchImpl, timeoutMs, baseUrl: geminiBaseUrl }),
  ]);
  const tests = collectTestStats({ fsImpl, testsDir, testCount });

  return {
    version: readPackageVersion(fsImpl, packageJsonPath),
    generatedAt: isoNow(now),
    bridge,
    doubao,
    geminiWeb,
    tests,
  };
}

const SNAPSHOT_SCRIPT_RE =
  /(<script\b(?=[^>]*\sid\s*=\s*(?:"live-snapshot-data"|'live-snapshot-data'))(?=[^>]*\stype\s*=\s*(?:"application\/json"|'application\/json'))[^>]*>)([\s\S]*?)(<\/script\s*>)/gi;

export function injectSnapshotIntoHtml(html, snapshot) {
  if (typeof html !== "string") {
    throw new TypeError("html must be a string");
  }
  const json = JSON.stringify(snapshot);
  if (typeof json !== "string") {
    throw new TypeError("snapshot must be JSON-serializable");
  }
  const safeJson = json
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");

  let replaced = 0;
  const output = html.replace(SNAPSHOT_SCRIPT_RE, (_match, open, _content, close) => {
    replaced += 1;
    return `${open}${safeJson}${close}`;
  });
  if (replaced === 0) {
    throw new Error(
      `HTML is missing required <script id="${SNAPSHOT_SCRIPT_ID}" type="application/json">...</script> tag`
    );
  }
  return output;
}

const USAGE = `Usage: node scripts/generate-pipeline-snapshot.mjs [options]

Options:
  --test-count <n>    Override the unit test count (default: static count of test() declarations)
  --inject <htmlPath> Write snapshot JSON into <script id="${SNAPSHOT_SCRIPT_ID}" type="application/json">
  -h, --help          Show this help
`;

function parseCliArgs(argv) {
  const opts = { injectPath: null, testCount: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--inject") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("--inject requires an HTML path");
      opts.injectPath = value;
      i += 1;
    } else if (arg.startsWith("--inject=")) {
      const value = arg.slice("--inject=".length);
      if (!value) throw new Error("--inject requires an HTML path");
      opts.injectPath = value;
    } else if (arg === "--test-count") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error("--test-count requires a non-negative integer");
      }
      opts.testCount = parseCliTestCount(value);
      i += 1;
    } else if (arg.startsWith("--test-count=")) {
      opts.testCount = parseCliTestCount(arg.slice("--test-count=".length));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function parseCliTestCount(value) {
  const raw = String(value).trim();
  if (!/^\d+$/.test(raw)) {
    throw new Error(`--test-count must be a non-negative integer, got: ${value}`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) {
    throw new Error(`--test-count is too large: ${value}`);
  }
  return n;
}

async function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }
  const snapshot = await collectSnapshot(
    opts.testCount === null ? {} : { testCount: opts.testCount }
  );
  if (opts.injectPath) {
    const targetPath = path.resolve(opts.injectPath);
    const html = fs.readFileSync(targetPath, "utf8");
    const updated = injectSnapshotIntoHtml(html, snapshot);
    fs.writeFileSync(targetPath, updated, "utf8");
  }
  process.stdout.write(`${JSON.stringify(snapshot)}\n`);
}

const currentScriptPath = path.resolve(fileURLToPath(import.meta.url));
const invokedScriptPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const isDirectRun =
  invokedScriptPath &&
  (process.platform === "win32"
    ? invokedScriptPath.toLowerCase() === currentScriptPath.toLowerCase()
    : invokedScriptPath === currentScriptPath);
if (isDirectRun) {
  main().catch((err) => {
    process.stderr.write(`generate-pipeline-snapshot: ${err && err.message ? err.message : err}\n`);
    process.exitCode = 1;
  });
}

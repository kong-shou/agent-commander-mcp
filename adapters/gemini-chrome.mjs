// Shared Gemini dedicated-Chrome (port 9333) discovery used by both the
// gemini-web adapter and the settings sidecar. Keep this module dependency-free:
// scripts/install-antigravity-plugin.mjs syncs it into plugin/lib/.

/**
 * Default bridge CLI on this machine: the Rust single-binary build
 * (`gemini-bridge-rs`). A native `.exe` is exec'd directly — no `cmd.exe` hop — so
 * `--json` payloads stay argv-exact and a cold start cannot end up inside a shell
 * job object (see execBridgeCli). A `.cmd` / `.bat` shim still works as a fallback.
 */
export const GEMINI_BRIDGE_CLI_DEFAULT =
  "D:\\Gemini work\\gemini-bridge-rs\\target\\release\\gemini-bridge.exe";

/** Frozen dedicated-Chrome defaults; config/env may override every field. */
export const GEMINI_DEDICATED_CHROME_DEFAULTS = Object.freeze({
  enabled: true,
  port: 9333,
  profile: "D:\\Tools\\gemini-chrome-profile",
  visible: false,
  autoLaunch: true,
});

const BRIDGE_TRUTHY_WORDS = new Set(["1", "true", "yes", "on"]);
const BRIDGE_FALSY_WORDS = new Set(["0", "false", "no", "off"]);

function readEnvFlag(value) {
  if (typeof value !== "string") return undefined;
  const word = value.trim().toLowerCase();
  if (!word) return undefined;
  if (BRIDGE_TRUTHY_WORDS.has(word)) return true;
  if (BRIDGE_FALSY_WORDS.has(word)) return false;
  return undefined;
}

/** `null` when the value is unusable so callers can fall through to config. */
export function normalizeChromePort(value) {
  if (value === undefined || value === null) return null;
  const text = typeof value === "string" ? value.trim() : value;
  if (text === "") return null;
  const port = Number(text);
  if (!Number.isFinite(port) || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

export function chromePortOrDefault(value) {
  const port = normalizeChromePort(value);
  return port === null ? GEMINI_DEDICATED_CHROME_DEFAULTS.port : port;
}

function readDuration(value, fallback, min, max) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(ms)));
}

/**
 * Resolve the bridge CLI path plus the dedicated-Chrome block.
 * Env overrides: GEMINI_BRIDGE_CLI_BIN, GEMINI_DEDICATED_CHROME_PORT,
 * GEMINI_DEDICATED_CHROME_ENABLED — invalid or empty values are ignored.
 */
export function resolveGeminiBridgeSettings(cfg = {}, env = process.env) {
  const cfgSrc = cfg && typeof cfg === "object" ? cfg : {};
  const workers = cfgSrc.workers && typeof cfgSrc.workers === "object" ? cfgSrc.workers : {};
  const gemini =
    workers.geminiWeb && typeof workers.geminiWeb === "object" ? workers.geminiWeb : {};
  const envSrc = env && typeof env === "object" ? env : {};
  const defaults = GEMINI_DEDICATED_CHROME_DEFAULTS;

  let bridgeCliPath =
    typeof gemini.bridgeCliPath === "string"
      ? gemini.bridgeCliPath.trim()
      : GEMINI_BRIDGE_CLI_DEFAULT;
  if (typeof envSrc.GEMINI_BRIDGE_CLI_BIN === "string" && envSrc.GEMINI_BRIDGE_CLI_BIN.trim()) {
    bridgeCliPath = envSrc.GEMINI_BRIDGE_CLI_BIN.trim();
  }

  const cfgChrome =
    gemini.dedicatedChrome && typeof gemini.dedicatedChrome === "object"
      ? gemini.dedicatedChrome
      : {};

  const envEnabled = readEnvFlag(envSrc.GEMINI_DEDICATED_CHROME_ENABLED);
  const envPort = normalizeChromePort(envSrc.GEMINI_DEDICATED_CHROME_PORT);
  const envAutoLaunch =
    readEnvFlag(envSrc.GEMINI_DEDICATED_CHROME_AUTO_LAUNCH) !== undefined
      ? readEnvFlag(envSrc.GEMINI_DEDICATED_CHROME_AUTO_LAUNCH)
      : readEnvFlag(envSrc.GEMINI_DEDICATED_CHROME_AUTOLAUNCH);
  const cfgPort = normalizeChromePort(cfgChrome.port);

  return {
    bridgeCliPath,
    dedicatedChrome: {
      enabled:
        envEnabled !== undefined
          ? envEnabled
          : typeof cfgChrome.enabled === "boolean"
            ? cfgChrome.enabled
            : defaults.enabled,
      port: envPort !== null ? envPort : cfgPort !== null ? cfgPort : defaults.port,
      profile:
        typeof cfgChrome.profile === "string" ? cfgChrome.profile.trim() : defaults.profile,
      visible:
        typeof cfgChrome.visible === "boolean" ? cfgChrome.visible : defaults.visible,
      autoLaunch:
        envAutoLaunch !== undefined
          ? envAutoLaunch
          : typeof cfgChrome.autoLaunch === "boolean"
            ? cfgChrome.autoLaunch
            : defaults.autoLaunch,
    },
  };
}

/**
 * Explicit Gemini CDP endpoint override, dedicated Chrome only.
 * `GEMINI_CHROME_CDP_URL` (or legacy `CHROME_WS_URL`) may be an `http(s)://`
 * base or a `ws(s)://` debugger URL. The user's main Chrome (DevToolsActivePort
 * / 9222) is NEVER discovered implicitly.
 * => { value, source } | null
 */
export function resolveGeminiCdpEnvUrl(env = process.env) {
  const envSrc = env && typeof env === "object" ? env : {};
  for (const source of ["GEMINI_CHROME_CDP_URL", "CHROME_WS_URL"]) {
    const value = String(envSrc[source] || "").trim();
    if (value) return { value, source };
  }
  return null;
}

/** Exact shell-style command the bridge CLI runs to cold-start the dedicated Chrome. */
export function buildDedicatedChromeLaunchCommand(settings = {}) {
  const src = settings && typeof settings === "object" ? settings : {};
  const chrome =
    src.dedicatedChrome && typeof src.dedicatedChrome === "object" ? src.dedicatedChrome : {};
  const cli =
    typeof src.bridgeCliPath === "string" && src.bridgeCliPath.trim()
      ? src.bridgeCliPath.trim()
      : GEMINI_BRIDGE_CLI_DEFAULT;
  const port = chromePortOrDefault(chrome.port);
  const profile =
    typeof chrome.profile === "string" && chrome.profile.trim()
      ? chrome.profile.trim()
      : GEMINI_DEDICATED_CHROME_DEFAULTS.profile;
  const parts = [`"${cli}"`, "--json", "launch-chrome", "--port", String(port)];
  if (profile) parts.push("--profile", `"${profile}"`);
  if (chrome.visible === true) parts.push("--visible");
  return parts.join(" ");
}

export function describeDedicatedChromeUnavailable(port, error, settings = null) {
  const detail = error ? ` (${error})` : "";
  const command = settings
    ? buildDedicatedChromeLaunchCommand(settings)
    : `"${GEMINI_BRIDGE_CLI_DEFAULT}" --json launch-chrome --port ${chromePortOrDefault(port)} --profile "${GEMINI_DEDICATED_CHROME_DEFAULTS.profile}"`;
  return `Gemini dedicated Chrome is not reachable at http://127.0.0.1:${chromePortOrDefault(port)}${detail}. Start it with: ${command} (or set GEMINI_CHROME_CDP_URL). The user's main Chrome (DevToolsActivePort / 9222) is never used.`;
}

export function getChromeWsUrl(env = process.env) {
  const explicit = resolveGeminiCdpEnvUrl(env);
  if (!explicit) {
    throw new Error(
      "Gemini dedicated Chrome CDP endpoint is not configured. Start dedicated Chrome on 127.0.0.1:9333 or set GEMINI_CHROME_CDP_URL. The user's main Chrome (DevToolsActivePort / 9222) is never used."
    );
  }
  if (/^wss?:\/\//i.test(explicit.value)) return explicit.value;
  throw new Error(
    `${explicit.source} must be a ws:// or wss:// debugger URL for getChromeWsUrl(); use probeGeminiLiveTabs() or the gemini-web adapter for http(s):// endpoints.`
  );
}

/** Cheap per-process memo so `describe()` can report readiness synchronously. */
const chromeProbeMemo = new Map();

function recordChromeProbe(port, result) {
  try {
    chromeProbeMemo.set(port, {
      ok: Boolean(result && result.ok === true),
      at: Date.now(),
      webSocketDebuggerUrl: result && result.webSocketDebuggerUrl,
      error: result && result.error,
    });
  } catch {}
}

export function readChromeProbeMemo(port) {
  try {
    return chromeProbeMemo.get(chromePortOrDefault(port)) || null;
  } catch {
    return null;
  }
}

function resolveFetch(opts) {
  if (typeof opts.fetchImpl === "function") return opts.fetchImpl;
  if (typeof globalThis.fetch === "function") return globalThis.fetch.bind(globalThis);
  return null;
}

function createAbortController() {
  return typeof AbortController === "function" ? new AbortController() : null;
}

/**
 * GET /json/version with a bounded timeout. Never throws.
 * => { ok, port, webSocketDebuggerUrl?, browser?, error? }
 */
export async function probeDedicatedChrome(port, deps = {}) {
  const opts = deps && typeof deps === "object" ? deps : {};
  const targetPort = chromePortOrDefault(port);
  const timeoutMs = readDuration(opts.timeoutMs, 1500, 25, 20000);
  const fetchImpl = resolveFetch(opts);

  const fail = (error) => {
    const result = { ok: false, port: targetPort, error: String(error || "probe_failed") };
    recordChromeProbe(targetPort, result);
    return result;
  };

  if (!fetchImpl) return fail("fetch_unavailable");

  const controller = createAbortController();
  let timer = null;
  try {
    if (controller) {
      timer = setTimeout(() => {
        try {
          controller.abort();
        } catch {}
      }, timeoutMs);
    }
    const response = await fetchImpl(`http://127.0.0.1:${targetPort}/json/version`, {
      method: "GET",
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (response && response.ok === false) {
      return fail(`http_${Number(response.status) || "error"}`);
    }
    const data =
      response && typeof response.json === "function" ? await response.json() : null;
    const wsUrl =
      data && typeof data.webSocketDebuggerUrl === "string"
        ? data.webSocketDebuggerUrl.trim()
        : "";
    if (!wsUrl) return fail("no_webSocketDebuggerUrl");
    const browser = data && (data.Browser || data.browser);
    const result = { ok: true, port: targetPort, webSocketDebuggerUrl: wsUrl };
    if (browser) result.browser = String(browser);
    recordChromeProbe(targetPort, result);
    return result;
  } catch (err) {
    const message =
      err && err.name === "AbortError"
        ? "timeout"
        : String((err && (err.code || err.message)) || err || "probe_failed");
    return fail(message.slice(0, 160));
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * GET /json/list page targets with explicit diagnostics. Never throws.
 * => { ok, port, tabs: [{ targetId, url, title }], error? }
 */
export async function fetchChromePages(port, deps = {}) {
  const opts = deps && typeof deps === "object" ? deps : {};
  const targetPort = chromePortOrDefault(port);
  const timeoutMs = readDuration(opts.timeoutMs, 1500, 25, 20000);
  const fetchImpl = resolveFetch(opts);
  if (!fetchImpl) return { ok: false, port: targetPort, tabs: [], error: "fetch_unavailable" };

  const controller = createAbortController();
  let timer = null;
  try {
    if (controller) {
      timer = setTimeout(() => {
        try {
          controller.abort();
        } catch {}
      }, timeoutMs);
    }
    const response = await fetchImpl(`http://127.0.0.1:${targetPort}/json/list`, {
      method: "GET",
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!response || response.ok === false) {
      return {
        ok: false,
        port: targetPort,
        tabs: [],
        error: `http_${Number(response && response.status) || "error"}`,
      };
    }
    const data = typeof response.json === "function" ? await response.json() : null;
    if (!Array.isArray(data)) {
      return { ok: false, port: targetPort, tabs: [], error: "non_array_payload" };
    }
    const tabs = data
      .filter((target) => target && target.type === "page")
      .map((target) => ({
        targetId: String(target.id || target.targetId || ""),
        url: String(target.url || ""),
        title: String(target.title || ""),
      }));
    return { ok: true, port: targetPort, tabs };
  } catch (err) {
    const message =
      err && err.name === "AbortError"
        ? "timeout"
        : String((err && (err.code || err.message)) || err || "list_failed");
    return { ok: false, port: targetPort, tabs: [], error: message.slice(0, 160) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** GET /json/list, page targets only. `[]` on any failure. */
export async function listDedicatedChromePages(port, deps = {}) {
  const result = await fetchChromePages(port, deps);
  return result.ok ? result.tabs : [];
}

function parseHttpBaseFromWsUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (!["ws:", "wss:", "http:", "https:"].includes(parsed.protocol) || !parsed.host) return "";
    const scheme = parsed.protocol === "wss:" || parsed.protocol === "https:" ? "https" : "http";
    return `${scheme}://${parsed.host}`;
  } catch {
    return "";
  }
}

async function listTabsAtBase(baseUrl, { fetchImpl, timeoutMs }) {
  const controller = createAbortController();
  let timer = null;
  try {
    if (controller) {
      timer = setTimeout(() => {
        try {
          controller.abort();
        } catch {}
      }, timeoutMs);
    }
    const response = await fetchImpl(`${baseUrl}/json/list`, {
      method: "GET",
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!response || response.ok === false) {
      return {
        ok: false,
        tabs: [],
        error: `http_${Number(response && response.status) || "error"}`,
      };
    }
    const data = typeof response.json === "function" ? await response.json() : null;
    if (!Array.isArray(data)) return { ok: false, tabs: [], error: "non_array_payload" };
    const tabs = data
      .filter((item) => item && typeof item === "object")
      .filter((item) => item.type === undefined || item.type === null || item.type === "page")
      .map((item) => {
        const targetId = String(item.id || item.targetId || item.target_id || "").trim();
        if (!targetId) return null;
        return {
          targetId,
          url: String(item.url || ""),
          ...(item.title ? { title: String(item.title) } : {}),
        };
      })
      .filter(Boolean);
    return { ok: true, tabs };
  } catch (err) {
    const message =
      err && err.name === "AbortError"
        ? "timeout"
        : String((err && (err.code || err.message)) || err || "list_failed");
    return { ok: false, tabs: [], error: message.slice(0, 160) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Unified Gemini live-tab probe: explicit env endpoint (GEMINI_CHROME_CDP_URL /
 * CHROME_WS_URL) → dedicated Chrome (9333 by default, honoring config/env).
 * The user's main Chrome (DevToolsActivePort / 9222) is NEVER consulted.
 * => { ok, source, tabs, error, port }
 */
export async function probeGeminiLiveTabs(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const env = opts.env && typeof opts.env === "object" ? opts.env : process.env;
  const timeoutMs = readDuration(opts.timeoutMs, 1200, 25, 20000);
  const fetchImpl =
    typeof opts.fetchImpl === "function"
      ? opts.fetchImpl
      : typeof globalThis.fetch === "function"
        ? globalThis.fetch.bind(globalThis)
        : null;
  const fail = (source, error, port = null) => ({
    ok: false,
    source,
    tabs: [],
    error: String(error || "probe_failed").slice(0, 160),
    port,
  });
  if (!fetchImpl) return fail("none", "fetch_unavailable");

  const explicit = resolveGeminiCdpEnvUrl(env);
  if (explicit) {
    const base = parseHttpBaseFromWsUrl(explicit.value);
    const sourceName = `env:${explicit.source}`;
    if (!base) return fail(sourceName, "invalid_gemini_cdp_url");
    const listed = await listTabsAtBase(base, { fetchImpl, timeoutMs });
    if (!listed.ok) return fail(sourceName, listed.error);
    return {
      ok: true,
      source: sourceName,
      tabs: listed.tabs,
      error: "",
      port: Number(new URL(base).port) || null,
    };
  }

  let cfg = opts.cfg && typeof opts.cfg === "object" ? opts.cfg : {};
  if (typeof opts.loadConfig === "function") {
    try {
      cfg = (await Promise.resolve(opts.loadConfig())) || {};
    } catch {
      cfg = {};
    }
  }
  const settings = resolveGeminiBridgeSettings(cfg, env);
  const chrome = settings.dedicatedChrome;
  if (chrome.enabled !== true) {
    return fail("dedicated_chrome", "dedicated_chrome_disabled", chrome.port);
  }
  const port = chrome.port;
  const probe = await probeDedicatedChrome(port, { fetchImpl, timeoutMs });
  if (probe.ok !== true) {
    return fail(
      `dedicated_chrome:${port}`,
      probe.error || "dedicated_chrome_unreachable",
      port
    );
  }
  const pages = await fetchChromePages(port, { fetchImpl, timeoutMs });
  if (!pages.ok) {
    return fail(`dedicated_chrome:${port}`, pages.error, port);
  }
  return {
    ok: true,
    source: `dedicated_chrome:${port}`,
    tabs: pages.tabs,
    error: "",
    port,
  };
}

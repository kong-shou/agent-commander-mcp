import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  GEMINI_BRIDGE_CLI_DEFAULT,
  GEMINI_DEDICATED_CHROME_DEFAULTS,
  buildDedicatedChromeLaunchCommand,
  createGeminiWebAdapter,
  ensureDedicatedChrome,
  launchDedicatedChrome,
  listDedicatedChromePages,
  probeDedicatedChrome,
  resolveGeminiBridgeSettings,
  waitForDedicatedChrome,
} from "../adapters/gemini-web.mjs";
import { probeGeminiLiveTabs } from "../adapters/gemini-chrome.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptsDir = path.join(root, "scripts");

const DEDICATED_WS = "ws://127.0.0.1:9333/devtools/browser/dedicated-abc";
const FALLBACK_WS = "ws://127.0.0.1:9222/devtools/browser/fallback-xyz";
const PROFILE = "D:\\Tools\\gemini-chrome-profile";

// Every env key that can steer bridge/dedicated-Chrome resolution has to be
// neutralised so the assertions below describe the contract, not this machine.
const BRIDGE_ENV_KEYS = [
  "GEMINI_BRIDGE_CLI_BIN",
  "GEMINI_DEDICATED_CHROME_PORT",
  "GEMINI_DEDICATED_CHROME_ENABLED",
  "GEMINI_DEDICATED_CHROME_AUTO_LAUNCH",
  "GEMINI_DEDICATED_CHROME_AUTOLAUNCH",
  "GEMINI_CHROME_CDP_URL",
  "CHROME_WS_URL",
  "CHROME_DEVTOOLS_ACTIVE_PORT",
];

async function withEnv(overrides, fn) {
  const saved = {};
  for (const key of BRIDGE_ENV_KEYS) saved[key] = process.env[key];
  for (const key of BRIDGE_ENV_KEYS) {
    const value = overrides[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = String(value);
  }
  try {
    return await fn();
  } finally {
    for (const key of BRIDGE_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-dedicated-chrome-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function makeFakeCli(dir, name = "gemini-bridge-cli.cmd") {
  const file = path.join(dir, name);
  fs.writeFileSync(file, "@echo off\r\nexit /b 0\r\n", "utf8");
  return file;
}

function makeDedicatedSettings(overrides = {}) {
  const dedicated = { ...GEMINI_DEDICATED_CHROME_DEFAULTS, ...(overrides.dedicatedChrome || {}) };
  return {
    bridgeCliPath:
      overrides.bridgeCliPath === undefined ? GEMINI_BRIDGE_CLI_DEFAULT : overrides.bridgeCliPath,
    dedicatedChrome: dedicated,
  };
}

function geminiConfig({ bridgeCliPath, dedicatedChrome } = {}) {
  const geminiWeb = {};
  if (bridgeCliPath !== undefined) geminiWeb.bridgeCliPath = bridgeCliPath;
  if (dedicatedChrome !== undefined) geminiWeb.dedicatedChrome = dedicatedChrome;
  return { workers: { geminiWeb } };
}

// /json/version + /json/list bodies as Chrome really serves them.
function makeFetchVersion(body, { status = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options });
    if (status !== 200) {
      return { ok: false, status, json: async () => ({}), text: async () => "{}" };
    }
    return {
      ok: true,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  };
  return { fetchImpl, calls };
}

// ---------------------------------------------------------------------------
// 3.1 exports, defaults and env/config resolution
// ---------------------------------------------------------------------------

test("gemini dedicated Chrome: frozen defaults and bridge CLI default match the contract", () => {
  assert.equal(typeof GEMINI_BRIDGE_CLI_DEFAULT, "string");
  assert.equal(
    GEMINI_BRIDGE_CLI_DEFAULT,
    "D:\\Gemini work\\gemini-bridge-rs\\target\\release\\gemini-bridge.exe",
    "the default is the Rust single-binary build"
  );
  assert.match(GEMINI_BRIDGE_CLI_DEFAULT, /gemini-bridge\.exe$/);

  assert.equal(Object.isFrozen(GEMINI_DEDICATED_CHROME_DEFAULTS), true);
  assert.equal(GEMINI_DEDICATED_CHROME_DEFAULTS.enabled, true);
  assert.equal(GEMINI_DEDICATED_CHROME_DEFAULTS.port, 9333);
  assert.equal(GEMINI_DEDICATED_CHROME_DEFAULTS.visible, false);
  assert.equal(GEMINI_DEDICATED_CHROME_DEFAULTS.autoLaunch, true);
  assert.equal(typeof GEMINI_DEDICATED_CHROME_DEFAULTS.profile, "string");
  assert.ok(GEMINI_DEDICATED_CHROME_DEFAULTS.profile.length > 0);
});

test("resolveGeminiBridgeSettings falls back to the module defaults for an empty config and env", () => {
  const settings = resolveGeminiBridgeSettings({}, {});

  assert.equal(settings.bridgeCliPath, GEMINI_BRIDGE_CLI_DEFAULT);
  assert.equal(settings.dedicatedChrome.enabled, GEMINI_DEDICATED_CHROME_DEFAULTS.enabled);
  assert.equal(settings.dedicatedChrome.port, 9333);
  assert.equal(settings.dedicatedChrome.profile, GEMINI_DEDICATED_CHROME_DEFAULTS.profile);
  assert.equal(settings.dedicatedChrome.visible, false);
  assert.equal(settings.dedicatedChrome.autoLaunch, true);
});

test("resolveGeminiBridgeSettings reads bridgeCliPath and dedicatedChrome from the config", () => {
  const settings = resolveGeminiBridgeSettings(
    geminiConfig({
      bridgeCliPath: "C:\\custom\\gemini-bridge-cli.cmd",
      dedicatedChrome: { enabled: false, port: 9444, profile: "C:\\prof", visible: true, autoLaunch: false },
    }),
    {}
  );

  assert.equal(settings.bridgeCliPath, "C:\\custom\\gemini-bridge-cli.cmd");
  assert.equal(settings.dedicatedChrome.enabled, false);
  assert.equal(settings.dedicatedChrome.port, 9444);
  assert.equal(settings.dedicatedChrome.profile, "C:\\prof");
  assert.equal(settings.dedicatedChrome.visible, true);
  assert.equal(settings.dedicatedChrome.autoLaunch, false);
});

test("resolveGeminiBridgeSettings lets env override the config for CLI bin, port and enabled", () => {
  const cfg = geminiConfig({
    bridgeCliPath: "C:\\config\\gemini-bridge-cli.cmd",
    dedicatedChrome: { enabled: false, port: 9333 },
  });

  const overridden = resolveGeminiBridgeSettings(cfg, {
    GEMINI_BRIDGE_CLI_BIN: "D:\\env\\gemini-bridge-cli.cmd",
    GEMINI_DEDICATED_CHROME_PORT: "9555",
    GEMINI_DEDICATED_CHROME_ENABLED: "true",
  });
  assert.equal(overridden.bridgeCliPath, "D:\\env\\gemini-bridge-cli.cmd");
  assert.equal(overridden.dedicatedChrome.port, 9555);
  assert.equal(typeof overridden.dedicatedChrome.port, "number");
  assert.equal(overridden.dedicatedChrome.enabled, true);

  for (const truthy of ["1", "true", "yes", "on", "TRUE", "Yes"]) {
    const res = resolveGeminiBridgeSettings(cfg, {
      GEMINI_DEDICATED_CHROME_ENABLED: truthy,
    });
    assert.equal(res.dedicatedChrome.enabled, true, `"${truthy}" must enable dedicated Chrome`);
  }

  const disabled = resolveGeminiBridgeSettings(
    geminiConfig({ dedicatedChrome: { enabled: true } }),
    { GEMINI_DEDICATED_CHROME_ENABLED: "false" }
  );
  assert.equal(disabled.dedicatedChrome.enabled, false);
});

test("resolveGeminiBridgeSettings ignores invalid env values and falls back to the config", () => {
  const cfg = geminiConfig({
    bridgeCliPath: "C:\\config\\gemini-bridge-cli.cmd",
    dedicatedChrome: { enabled: true, port: 9123 },
  });

  // Port: non numeric, zero and empty are all out of range (1..65535).
  for (const bad of ["abc", "0", "", "   "]) {
    const res = resolveGeminiBridgeSettings(cfg, { GEMINI_DEDICATED_CHROME_PORT: bad });
    assert.equal(res.dedicatedChrome.port, 9123, `port env "${bad}" must be ignored`);
  }

  // Enabled: unparsable strings fall through to the configured value.
  for (const bad of ["abc", "", "   "]) {
    const res = resolveGeminiBridgeSettings(cfg, { GEMINI_DEDICATED_CHROME_ENABLED: bad });
    assert.equal(res.dedicatedChrome.enabled, true, `enabled env "${bad}" must be ignored`);
  }

  // Empty CLI bin must not wipe the configured path.
  const emptyBin = resolveGeminiBridgeSettings(cfg, { GEMINI_BRIDGE_CLI_BIN: "" });
  assert.equal(emptyBin.bridgeCliPath, "C:\\config\\gemini-bridge-cli.cmd");
});

// ---------------------------------------------------------------------------
// 3.1 probeDedicatedChrome / listDedicatedChromePages (fully offline)
// ---------------------------------------------------------------------------

test("probeDedicatedChrome returns the webSocketDebuggerUrl from /json/version", async () => {
  const { fetchImpl, calls } = makeFetchVersion({
    Browser: "Chrome/131.0.6778.86",
    "Protocol-Version": "1.3",
    webSocketDebuggerUrl: DEDICATED_WS,
  });

  const res = await probeDedicatedChrome(9333, { fetchImpl, timeoutMs: 1500 });

  assert.equal(res.ok, true);
  assert.equal(res.port, 9333);
  assert.equal(res.webSocketDebuggerUrl, DEDICATED_WS);
  assert.equal(res.browser, "Chrome/131.0.6778.86");
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /^http:\/\/127\.0\.0\.1:9333\/json\/version/);
});

test("probeDedicatedChrome never throws on a network error or a non-ok response", async () => {
  const refused = await probeDedicatedChrome(9333, {
    fetchImpl: async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:9333");
    },
    timeoutMs: 1500,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.port, 9333);
  assert.equal(typeof refused.error, "string");
  assert.ok(refused.error.length > 0);

  const badStatus = makeFetchVersion({}, { status: 500 });
  const failed = await probeDedicatedChrome(9334, {
    fetchImpl: badStatus.fetchImpl,
    timeoutMs: 1500,
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.port, 9334);
  assert.equal(typeof failed.error, "string");
});

test("probeDedicatedChrome times out instead of hanging when the port never answers", async () => {
  // Honors the abort signal when the implementation passes one; if it relies on
  // its own timer this still never resolves, so the race below guards the test.
  const fetchImpl = (url, options = {}) =>
    new Promise((resolve, reject) => {
      const signal = options && options.signal;
      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", () => {
          reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
        });
      }
    });

  const guard = new Promise((resolve) => setTimeout(() => resolve("GUARD_TIMEOUT"), 3000));
  const startedAt = Date.now();
  const res = await Promise.race([
    probeDedicatedChrome(9333, { fetchImpl, timeoutMs: 30 }),
    guard,
  ]);
  const elapsed = Date.now() - startedAt;

  assert.notEqual(res, "GUARD_TIMEOUT", "probeDedicatedChrome must honour timeoutMs and settle");
  assert.equal(res.ok, false);
  assert.equal(res.port, 9333);
  assert.ok(elapsed < 2500, `probe took ${elapsed}ms, expected a bounded timeout`);
});

test("listDedicatedChromePages keeps only type=page targets and returns [] on failure", async () => {
  const page1 = {
    id: "p1",
    targetId: "p1",
    type: "page",
    url: "https://gemini.google.com/u/1/app",
    title: "Gemini",
  };
  const page2 = {
    id: "p2",
    targetId: "p2",
    type: "page",
    url: "https://gemini.google.com/app",
    title: "Gemini home",
  };
  const listCalls = [];
  const listBody = [
    page1,
    { id: "sw1", type: "service_worker", url: "https://gemini.google.com/sw.js", title: "" },
    page2,
    { id: "bg1", type: "background_page", url: "devtools://x", title: "" },
  ];
  const fetchImpl = async (url) => {
    listCalls.push(String(url));
    return {
      ok: true,
      status: 200,
      json: async () => listBody,
      text: async () => JSON.stringify(listBody),
    };
  };

  const pages = await listDedicatedChromePages(9333, { fetchImpl, timeoutMs: 1500 });

  assert.equal(listCalls.length, 1);
  assert.match(listCalls[0], /^http:\/\/127\.0\.0\.1:9333\/json\/list/);
  assert.equal(pages.length, 2);
  assert.deepEqual(
    pages.map((page) => page.targetId),
    ["p1", "p2"]
  );
  assert.deepEqual(
    pages.map((page) => page.url),
    ["https://gemini.google.com/u/1/app", "https://gemini.google.com/app"]
  );
  assert.equal(pages[0].title, "Gemini");

  const thrown = await listDedicatedChromePages(9333, {
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  assert.deepEqual(thrown, []);

  const notOk = await listDedicatedChromePages(9333, {
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      json: async () => [],
      text: async () => "[]",
    }),
  });
  assert.deepEqual(notOk, []);
});

// ---------------------------------------------------------------------------
// 3.2 endpoint priority inside createGeminiWebAdapter
// ---------------------------------------------------------------------------

/**
 * Fake CdpClient that records whatever URL the adapter's lazy resolver yields.
 * The resolver is what the dedicated-Chrome priority rules are about.
 */
function makeWsCaptureCdp() {
  const urls = [];
  class CapturingCdpClient {
    constructor(resolver) {
      this.resolver = resolver;
    }
    async ensureConnected() {
      const url = String(await this.resolver());
      if (!urls.includes(url)) urls.push(url);
      return url;
    }
    async send(method) {
      await this.ensureConnected();
      if (method === "Target.getTargets") return { targetInfos: [] };
      throw new Error(`unexpected CDP method ${method}`);
    }
    close() {}
  }
  return { CdpClient: CapturingCdpClient, urls };
}

function writeDecoyMainChromePort(dir) {
  const portFile = path.join(dir, "DevToolsActivePort");
  fs.writeFileSync(portFile, "9222\n/devtools/browser/main-chrome-decoy\n", "utf8");
  return portFile;
}

test("gemini-web ws resolver uses dedicated Chrome 9333 and never touches the main browser DevToolsActivePort/9222", async () => {
  await withTempDir(async (dir) => {
    const portFile = writeDecoyMainChromePort(dir);
    await withEnv(
      {
        GEMINI_BRIDGE_CLI_BIN: undefined,
        GEMINI_DEDICATED_CHROME_ENABLED: undefined,
        GEMINI_CHROME_CDP_URL: undefined,
        CHROME_WS_URL: undefined,
        CHROME_DEVTOOLS_ACTIVE_PORT: portFile,
      },
      async () => {
        const { CdpClient, urls } = makeWsCaptureCdp();
        let probeCalls = 0;
        let getWsCalls = 0;
        const adapter = createGeminiWebAdapter(scriptsDir, {
          CdpClient,
          getWsUrl: () => {
            getWsCalls += 1;
            return FALLBACK_WS;
          },
          probeDedicatedChrome: async (port) => {
            probeCalls += 1;
            return { ok: true, port, webSocketDebuggerUrl: DEDICATED_WS };
          },
          launchDedicatedChrome: async () => {
            throw new Error("a reachable 9333 must never trigger a launch");
          },
          loadConfig: () => geminiConfig({ dedicatedChrome: { enabled: true, port: 9333, autoLaunch: false } }),
          sleep: async () => {},
        });
        try {
          const tabs = await adapter.listTabs();
          assert.deepEqual(tabs, []);
        } finally {
          adapter.close();
        }

        assert.ok(probeCalls >= 1, "the dedicated Chrome probe must run first");
        assert.deepEqual(urls, [DEDICATED_WS]);
        assert.equal(getWsCalls, 0, "main browser / DevToolsActivePort must never be consulted");
        assert.equal(urls.includes(FALLBACK_WS), false);
      }
    );
  });
});

test("gemini-web ws resolver rejects when dedicatedChrome.enabled is false even with a main browser DevToolsActivePort", async () => {
  await withTempDir(async (dir) => {
    const portFile = writeDecoyMainChromePort(dir);
    await withEnv(
      {
        GEMINI_DEDICATED_CHROME_ENABLED: undefined,
        GEMINI_CHROME_CDP_URL: undefined,
        CHROME_WS_URL: undefined,
        CHROME_DEVTOOLS_ACTIVE_PORT: portFile,
      },
      async () => {
        const { CdpClient, urls } = makeWsCaptureCdp();
        let probeCalls = 0;
        let getWsCalls = 0;
        const adapter = createGeminiWebAdapter(scriptsDir, {
          CdpClient,
          getWsUrl: () => {
            getWsCalls += 1;
            return FALLBACK_WS;
          },
          probeDedicatedChrome: async () => {
            probeCalls += 1;
            return { ok: true, port: 9333, webSocketDebuggerUrl: DEDICATED_WS };
          },
          launchDedicatedChrome: async () => {
            throw new Error("disabled dedicated Chrome must never launch");
          },
          loadConfig: () => geminiConfig({ dedicatedChrome: { enabled: false, autoLaunch: false } }),
          sleep: async () => {},
        });
        try {
          await assert.rejects(
            () => adapter.listTabs(),
            /dedicated Chrome is disabled.*DevToolsActivePort fallback has been removed/is
          );
        } finally {
          adapter.close();
        }

        assert.equal(probeCalls, 0, "disabled dedicated Chrome must not be probed");
        assert.equal(getWsCalls, 0, "must not fall back to main browser / 9222");
        assert.deepEqual(urls, []);
      }
    );
  });
});

test("gemini-web ws resolver reports a clear error when 9333 is unreachable and never connects to 9222", async () => {
  await withTempDir(async (dir) => {
    const portFile = writeDecoyMainChromePort(dir);
    await withEnv(
      {
        GEMINI_DEDICATED_CHROME_ENABLED: undefined,
        GEMINI_CHROME_CDP_URL: undefined,
        CHROME_WS_URL: undefined,
        CHROME_DEVTOOLS_ACTIVE_PORT: portFile,
      },
      async () => {
        const { CdpClient, urls } = makeWsCaptureCdp();
        let probeCalls = 0;
        let getWsCalls = 0;
        const adapter = createGeminiWebAdapter(scriptsDir, {
          CdpClient,
          getWsUrl: () => {
            getWsCalls += 1;
            return FALLBACK_WS;
          },
          probeDedicatedChrome: async (port) => {
            probeCalls += 1;
            return { ok: false, port, error: "ECONNREFUSED" };
          },
          launchDedicatedChrome: async () => {
            throw new Error("a failed probe must not fall back to the main browser");
          },
          listDedicatedChromePages: async () => {
            throw new Error("9333 unreachable");
          },
          loadConfig: () => geminiConfig({ dedicatedChrome: { enabled: true, port: 9333, autoLaunch: false } }),
          sleep: async () => {},
        });
        try {
          await assert.rejects(
            () => adapter.listTabs(),
            /Gemini dedicated Chrome is not reachable at http:\/\/127\.0\.0\.1:9333.*main Chrome.*never used/is
          );
        } finally {
          adapter.close();
        }

        assert.ok(probeCalls >= 1);
        assert.equal(getWsCalls, 0, "must not consult any legacy fallback");
        assert.deepEqual(urls, []);
      }
    );
  });
});

test("gemini-web ws resolver without dedicated Chrome still refuses to read a decoy DevToolsActivePort file", async () => {
  await withTempDir(async (dir) => {
    const portFile = writeDecoyMainChromePort(dir);
    await withEnv(
      {
        GEMINI_DEDICATED_CHROME_ENABLED: "false",
        GEMINI_CHROME_CDP_URL: undefined,
        CHROME_DEVTOOLS_ACTIVE_PORT: portFile,
        CHROME_WS_URL: undefined,
      },
      async () => {
        const { CdpClient, urls } = makeWsCaptureCdp();
        const adapter = createGeminiWebAdapter(scriptsDir, {
          CdpClient,
          probeDedicatedChrome: async () => {
            throw new Error("probe must not run when dedicated Chrome is disabled");
          },
          launchDedicatedChrome: async () => {
            throw new Error("disabled dedicated Chrome must never launch");
          },
          loadConfig: () => geminiConfig({ dedicatedChrome: { enabled: false, autoLaunch: false } }),
          sleep: async () => {},
        });
        try {
          await assert.rejects(
            () => adapter.listTabs(),
            /dedicated Chrome is disabled.*main Chrome DevToolsActivePort fallback has been removed/is
          );
        } finally {
          adapter.close();
        }
        assert.deepEqual(urls, []);
        assert.equal(urls.some((url) => url.includes("9222")), false);
      }
    );
  });
});

test("gemini-web ws resolver accepts an explicit GEMINI_CHROME_CDP_URL override and never falls back", async () => {
  await withTempDir(async (dir) => {
    const portFile = writeDecoyMainChromePort(dir);
    await withEnv(
      {
        GEMINI_CHROME_CDP_URL: "http://127.0.0.1:9333",
        CHROME_WS_URL: undefined,
        CHROME_DEVTOOLS_ACTIVE_PORT: portFile,
      },
      async () => {
        const { CdpClient, urls } = makeWsCaptureCdp();
        const adapter = createGeminiWebAdapter(scriptsDir, {
          CdpClient,
          probeDedicatedChrome: async (port) => ({
            ok: true,
            port,
            webSocketDebuggerUrl: DEDICATED_WS,
          }),
          launchDedicatedChrome: async () => {
            throw new Error("explicit reachable endpoint must never launch");
          },
          loadConfig: () => geminiConfig({ dedicatedChrome: { enabled: false } }),
          sleep: async () => {},
        });
        try {
          assert.deepEqual(await adapter.listTabs(), []);
        } finally {
          adapter.close();
        }
        assert.deepEqual(urls, [DEDICATED_WS]);
      }
    );
  });
});

test("gemini-web resolver auto-launches dedicated Chrome 9333 when offline, polls ready and returns its WS", async () => {
  await withTempDir(async (dir) => {
    const portFile = writeDecoyMainChromePort(dir);
    await withEnv(
      {
        GEMINI_DEDICATED_CHROME_ENABLED: undefined,
        GEMINI_CHROME_CDP_URL: undefined,
        CHROME_WS_URL: undefined,
        CHROME_DEVTOOLS_ACTIVE_PORT: portFile,
      },
      async () => {
        const { CdpClient, urls } = makeWsCaptureCdp();
        let probeCalls = 0;
        const launchCalls = [];
        let waitCalls = 0;
        const adapter = createGeminiWebAdapter(scriptsDir, {
          CdpClient,
          probeDedicatedChrome: async (port) => {
            probeCalls += 1;
            return { ok: false, port, error: "ECONNREFUSED" };
          },
          launchDedicatedChrome: async (settings) => {
            launchCalls.push(settings);
            return { ok: true, launched: true, running: true, port: 9333, pid: 777 };
          },
          waitForDedicatedChrome: async (port) => {
            waitCalls += 1;
            return {
              ok: true,
              port,
              webSocketDebuggerUrl: DEDICATED_WS,
              attempts: 3,
              waitedMs: 120,
            };
          },
          loadConfig: () =>
            geminiConfig({
              dedicatedChrome: { enabled: true, port: 9333, autoLaunch: true },
            }),
          sleep: async () => {},
        });
        try {
          assert.deepEqual(await adapter.listTabs(), []);
        } finally {
          adapter.close();
        }

        assert.ok(probeCalls >= 1, "the adapter must probe 9333 before launching");
        assert.equal(launchCalls.length, 1, "offline 9333 must trigger launch-chrome");
        assert.equal(launchCalls[0].dedicatedChrome.port, 9333);
        assert.equal(launchCalls[0].dedicatedChrome.profile, PROFILE);
        assert.equal(launchCalls[0].dedicatedChrome.autoLaunch, true);
        assert.equal(waitCalls, 1, "after launch the adapter must poll CDP until ready");
        assert.deepEqual(urls, [DEDICATED_WS]);
        assert.equal(urls.some((url) => url.includes("9222")), false);
      }
    );
  });
});

test("gemini-web resolver reports the exact launch command and reason when auto-launch fails, never falling back to 9222", async () => {
  await withTempDir(async (dir) => {
    const portFile = writeDecoyMainChromePort(dir);
    await withEnv(
      {
        GEMINI_DEDICATED_CHROME_ENABLED: undefined,
        GEMINI_CHROME_CDP_URL: undefined,
        CHROME_WS_URL: undefined,
        CHROME_DEVTOOLS_ACTIVE_PORT: portFile,
      },
      async () => {
        const { CdpClient, urls } = makeWsCaptureCdp();
        let launchCalls = 0;
        const adapter = createGeminiWebAdapter(scriptsDir, {
          CdpClient,
          probeDedicatedChrome: async (port) => ({ ok: false, port, error: "ECONNREFUSED" }),
          launchDedicatedChrome: async () => {
            launchCalls += 1;
            return {
              ok: false,
              launched: false,
              reason: "bridge_cli_missing",
              error: "Bridge CLI not found at D:\\missing\\gemini-bridge.exe.",
            };
          },
          waitForDedicatedChrome: async () => {
            throw new Error("wait must not run after a failed launch");
          },
          listDedicatedChromePages: async () => {
            throw new Error("9333 offline");
          },
          loadConfig: () =>
            geminiConfig({
              dedicatedChrome: { enabled: true, port: 9333, autoLaunch: true },
            }),
          sleep: async () => {},
        });
        try {
          await assert.rejects(
            () => adapter.listTabs(),
            (err) => {
              const text = String(err && err.message);
              assert.match(text, /Gemini dedicated Chrome is not reachable at http:\/\/127\.0\.0\.1:9333/);
              assert.match(text, /Auto-launch failed \(bridge_cli_missing: Bridge CLI not found/);
              assert.ok(
                text.includes(buildDedicatedChromeLaunchCommand(makeDedicatedSettings())),
                `error must include the exact launch command: ${text}`
              );
              assert.match(text, /launch-chrome --port 9333 --profile "D:\\Tools\\gemini-chrome-profile"/);
              assert.match(text, /main Chrome.*9222.*never used/i);
              return true;
            }
          );
        } finally {
          adapter.close();
        }

        assert.equal(launchCalls, 1);
        assert.deepEqual(urls, [], "a failed launch must never fall back to the main browser");
        assert.equal(urls.some((url) => url.includes("9222")), false);
      }
    );
  });
});

test("GEMINI_DEDICATED_CHROME_AUTO_LAUNCH=false disables auto-launch and resolveGeminiBridgeSettings defaults it on", () => {
  assert.equal(resolveGeminiBridgeSettings({}, {}).dedicatedChrome.autoLaunch, true);
  const disabled = resolveGeminiBridgeSettings(
    geminiConfig({ dedicatedChrome: { autoLaunch: true } }),
    { GEMINI_DEDICATED_CHROME_AUTO_LAUNCH: "false" }
  );
  assert.equal(disabled.dedicatedChrome.autoLaunch, false);
  const legacy = resolveGeminiBridgeSettings(geminiConfig({}), {
    GEMINI_DEDICATED_CHROME_AUTOLAUNCH: "0",
  });
  assert.equal(legacy.dedicatedChrome.autoLaunch, false);
  const command = buildDedicatedChromeLaunchCommand(makeDedicatedSettings());
  assert.equal(
    command,
    '"D:\\Gemini work\\gemini-bridge-rs\\target\\release\\gemini-bridge.exe" --json launch-chrome --port 9333 --profile "D:\\Tools\\gemini-chrome-profile"'
  );
});

test("gemini-web resolver auto-launch failure also refuses to read a decoy 9222 endpoint", async () => {
  await withTempDir(async (dir) => {
    const portFile = writeDecoyMainChromePort(dir);
    await withEnv(
      {
        GEMINI_DEDICATED_CHROME_ENABLED: undefined,
        GEMINI_DEDICATED_CHROME_AUTO_LAUNCH: undefined,
        GEMINI_DEDICATED_CHROME_AUTOLAUNCH: undefined,
        GEMINI_CHROME_CDP_URL: undefined,
        CHROME_WS_URL: undefined,
        CHROME_DEVTOOLS_ACTIVE_PORT: portFile,
      },
      async () => {
        const { CdpClient, urls } = makeWsCaptureCdp();
        const adapter = createGeminiWebAdapter(scriptsDir, {
          CdpClient,
          probeDedicatedChrome: async (port) => ({ ok: false, port, error: "ECONNREFUSED" }),
          launchDedicatedChrome: async () => ({
            ok: false,
            launched: false,
            reason: "launch_failed",
            error: "chrome executable not found",
          }),
          listDedicatedChromePages: async () => {
            throw new Error("9333 offline");
          },
          loadConfig: () =>
            geminiConfig({ dedicatedChrome: { enabled: true, port: 9333 } }),
          sleep: async () => {},
        });
        try {
          await assert.rejects(() => adapter.listTabs(), /Auto-launch failed \(launch_failed/);
        } finally {
          adapter.close();
        }
        assert.deepEqual(urls, []);
        assert.equal(urls.some((url) => url.includes("9222")), false);
      }
    );
  });
});

// ---------------------------------------------------------------------------
// 3.1 ensureDedicatedChrome
// ---------------------------------------------------------------------------

function makeEnsureDeps({ probe, launch, wait, withLock } = {}) {
  const state = {
    lockNames: [],
    launchCalls: 0,
    waitCalls: 0,
    probeCalls: 0,
    launchInsideLock: false,
    inLock: false,
  };
  const deps = {
    probe:
      probe ||
      (async (port) => {
        state.probeCalls += 1;
        return { ok: false, port, error: "down" };
      }),
    launch:
      launch ||
      (async (settings) => {
        state.launchCalls += 1;
        if (state.inLock) state.launchInsideLock = true;
        return { ok: true, launched: true, port: settings.dedicatedChrome.port, profile: PROFILE };
      }),
    wait:
      wait ||
      (async (port) => {
        state.waitCalls += 1;
        return { ok: true, port, webSocketDebuggerUrl: DEDICATED_WS, attempts: 1, waitedMs: 0 };
      }),
    withLock:
      withLock ||
      (async (name, fn) => {
        state.lockNames.push(name);
        state.inLock = true;
        try {
          return await fn();
        } finally {
          state.inLock = false;
        }
      }),
  };
  return { deps, state };
}

test("ensureDedicatedChrome reuses an already running Chrome without launching", async () => {
  const { deps, state } = makeEnsureDeps({
    probe: async (port) => ({ ok: true, port, webSocketDebuggerUrl: DEDICATED_WS }),
  });

  const res = await ensureDedicatedChrome(makeDedicatedSettings(), { autoLaunch: true }, deps);

  assert.equal(res.ok, true);
  assert.equal(res.reused, true);
  assert.equal(res.launched, false);
  assert.equal(res.port, 9333);
  assert.equal(res.webSocketDebuggerUrl, DEDICATED_WS);
  assert.equal(state.launchCalls, 0);
  assert.deepEqual(state.lockNames, [], "a ready Chrome must not take the launch lock");
});

test("ensureDedicatedChrome never launches when autoLaunch is false", async () => {
  const { deps, state } = makeEnsureDeps();

  const res = await ensureDedicatedChrome(makeDedicatedSettings(), { autoLaunch: false }, deps);

  assert.equal(res.ok, false);
  assert.equal(res.launched, false);
  assert.equal(state.launchCalls, 0);
  assert.deepEqual(state.lockNames, []);
});

test("ensureDedicatedChrome launches under the gemini-dedicated-chrome-launch lock", async () => {
  await withTempDir(async (dir) => {
    const cliPath = makeFakeCli(dir);
    let launched = false;
    const { deps, state } = makeEnsureDeps({
      probe: async (port) =>
        launched
          ? { ok: true, port, webSocketDebuggerUrl: DEDICATED_WS }
          : { ok: false, port, error: "down" },
      launch: async (settings) => {
        state.launchCalls += 1;
        if (state.inLock) state.launchInsideLock = true;
        launched = true;
        return { ok: true, launched: true, port: settings.dedicatedChrome.port, profile: PROFILE };
      },
    });

    const res = await ensureDedicatedChrome(
      makeDedicatedSettings({ bridgeCliPath: cliPath, dedicatedChrome: { autoLaunch: true } }),
      {},
      deps
    );

    assert.equal(res.ok, true);
    assert.equal(res.launched, true);
    assert.equal(res.reused, false);
    assert.equal(res.port, 9333);
    assert.equal(state.launchCalls, 1);
    assert.deepEqual(
      state.lockNames,
      ["gemini-dedicated-chrome-launch"],
      "the cross-process lock name is part of the contract"
    );
    assert.equal(state.launchInsideLock, true, "launch must run inside the lock");
  });
});

test("ensureDedicatedChrome skips launching when dedicatedChrome.enabled is false", async () => {
  const { deps, state } = makeEnsureDeps();

  const res = await ensureDedicatedChrome(
    makeDedicatedSettings({ dedicatedChrome: { enabled: false, autoLaunch: true } }),
    { autoLaunch: true },
    deps
  );

  assert.equal(res.ok, false);
  assert.equal(res.launched, false);
  assert.equal(state.launchCalls, 0, "disabled dedicated Chrome must never launch");
});

// ---------------------------------------------------------------------------
// 3.1 launchDedicatedChrome
// ---------------------------------------------------------------------------

function makeExecFileFake({ stdout = "", stderr = "", code = 0, error = null, throwSync = null } = {}) {
  const calls = [];
  const execFile = (file, args, options, cb) => {
    const record = {
      file: String(file),
      args: Array.isArray(args) ? args.map(String) : [],
      options: options && typeof options === "object" ? options : {},
    };
    calls.push(record);
    if (typeof throwSync === "function") throwSync(record);
    const callback =
      typeof options === "function" ? options : typeof cb === "function" ? cb : null;
    const settle = () => {
      if (error) {
        const err = Object.assign(error, { code, stdout, stderr });
        return { ok: false, err };
      }
      if (code !== 0) {
        const err = Object.assign(new Error(`Command failed with exit code ${code}`), {
          code,
          stdout,
          stderr,
        });
        return { ok: false, err };
      }
      return { ok: true, value: { stdout, stderr } };
    };
    const promise = new Promise((resolve, reject) => {
      const out = settle();
      if (out.ok) resolve(out.value);
      else reject(out.err);
    });
    if (callback) {
      promise.then(
        (value) => callback(null, value.stdout, value.stderr),
        (err) => callback(err, err.stdout || "", err.stderr || "")
      );
    }
    return promise;
  };
  return { execFile, calls };
}

test("launchDedicatedChrome reports bridge_cli_missing when the CLI file is absent", async () => {
  await withTempDir(async (dir) => {
    const missing = path.join(dir, "no-such-gemini-bridge-cli.cmd");
    const { execFile, calls } = makeExecFileFake();

    const res = await launchDedicatedChrome(
      makeDedicatedSettings({ bridgeCliPath: missing, dedicatedChrome: { autoLaunch: true } }),
      { execFile, platform: "win32", timeoutMs: 1000 }
    );

    assert.equal(res.ok, false);
    assert.equal(res.launched, false);
    assert.equal(res.reason, "bridge_cli_missing");
    assert.equal(res.port, 9333);
    assert.equal(calls.length, 0, "a missing CLI must not be executed");

    // An injected cliExists probe must win over the filesystem check.
    const notCallable = makeExecFileFake();
    const res2 = await launchDedicatedChrome(makeDedicatedSettings({ bridgeCliPath: missing }), {
      execFile: notCallable.execFile,
      cliExists: () => false,
      platform: "win32",
    });
    assert.equal(res2.ok, false);
    assert.equal(res2.reason, "bridge_cli_missing");
    assert.equal(notCallable.calls.length, 0);
  });
});

test("launchDedicatedChrome shells out through cmd.exe with the launch-chrome flags on win32", async () => {
  await withTempDir(async (dir) => {
    const cliPath = makeFakeCli(dir);
    const { execFile, calls } = makeExecFileFake({ stdout: '{"running":true}', code: 0 });

    const res = await launchDedicatedChrome(
      makeDedicatedSettings({ bridgeCliPath: cliPath, dedicatedChrome: { autoLaunch: true } }),
      { execFile, cliExists: () => true, platform: "win32", timeoutMs: 2000 }
    );

    assert.equal(res.ok, true);
    assert.equal(res.launched, true);
    assert.equal(res.port, 9333);
    assert.equal(res.profile, PROFILE);
    assert.equal(calls.length, 1);

    const call = calls[0];
    const commandLine = [call.file, ...call.args].join(" ");
    assert.match(call.file, /cmd\.exe$/i, "the .cmd shim must be run through cmd.exe");
    assert.match(commandLine, /\/d\s+\/s\s+\/c/, "cmd.exe needs /d /s /c");
    assert.match(commandLine, /--json/, "the CLI must be asked for JSON");
    assert.match(commandLine, /launch-chrome/);
    assert.match(commandLine, /--port\s+9333/);
    assert.match(commandLine, /--profile\s+\S*/, "--profile must carry the profile path");
    assert.ok(
      commandLine.includes(PROFILE),
      `profile path ${PROFILE} missing from: ${commandLine}`
    );
    assert.deepEqual(call.options.stdio, ["ignore", "pipe", "pipe"]);
  });
});

test("launchDedicatedChrome execs the native .exe directly, asks for --json and parses the Rust payload", async () => {
  await withTempDir(async (dir) => {
    const cliPath = makeFakeCli(dir, "gemini-bridge.exe");
    const spacedProfile = "D:\\Tools\\gemini chrome profile";
    const stdout = JSON.stringify(
      {
        cdp: "ws://127.0.0.1:9333/devtools/browser/exe-1",
        extension: { ok: true, loaded: 1, missing: [] },
        launched: true,
        nativeHost: { ok: true, repaired: false },
        ok: true,
        pid: 4242,
        port: 9333,
        profile: spacedProfile,
        running: true,
      },
      null,
      2
    );
    const { execFile, calls } = makeExecFileFake({ stdout, code: 0 });

    const res = await launchDedicatedChrome(
      makeDedicatedSettings({
        bridgeCliPath: cliPath,
        dedicatedChrome: { autoLaunch: true, profile: spacedProfile },
      }),
      { execFile, cliExists: () => true, platform: "win32", timeoutMs: 2000 }
    );

    assert.equal(res.ok, true);
    assert.equal(res.launched, true);
    assert.equal(res.bridgeLaunched, true, "the bridge's own launched flag is kept verbatim");
    assert.equal(res.running, true);
    assert.equal(res.pid, 4242);
    assert.equal(res.port, 9333);
    assert.equal(res.profile, spacedProfile, "the bridge payload's profile wins");
    assert.equal(res.cdp, "ws://127.0.0.1:9333/devtools/browser/exe-1");
    assert.deepEqual(res.extension, { ok: true, loaded: 1, missing: [] });
    assert.deepEqual(res.nativeHost, { ok: true, repaired: false });

    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.equal(call.file, cliPath, "the .exe itself is executed");
    assert.doesNotMatch(call.file, /cmd\.exe$/i, "a native .exe must not go through cmd.exe");
    assert.deepEqual(call.args.slice(0, 2), ["--json", "launch-chrome"]);
    assert.deepEqual(call.args.slice(2, 4), ["--port", "9333"]);
    assert.equal(
      call.args[call.args.indexOf("--profile") + 1],
      spacedProfile,
      "a spaced profile path must arrive as ONE argv entry"
    );
    assert.ok(
      !call.args.some((arg) => arg.includes('"')),
      `native argv must stay unquoted: ${call.args.join(" | ")}`
    );
    assert.deepEqual(
      call.options.stdio,
      ["ignore", "pipe", "pipe"],
      "pipes only — nothing of ours is inherited by the detaching browser"
    );
    assert.notEqual(call.options.windowsVerbatimArguments, true);
  });
});

test("launchDedicatedChrome honours ok:false inside a successful launch-chrome payload", async () => {
  await withTempDir(async (dir) => {
    const cliPath = makeFakeCli(dir, "gemini-bridge.exe");
    const stdout = JSON.stringify({
      ok: false,
      launched: false,
      running: false,
      error: "chrome executable not found; tried: where chrome",
    });
    const { execFile } = makeExecFileFake({ stdout, code: 0 });

    const res = await launchDedicatedChrome(
      makeDedicatedSettings({ bridgeCliPath: cliPath, dedicatedChrome: { autoLaunch: true } }),
      { execFile, cliExists: () => true, platform: "win32", timeoutMs: 2000 }
    );

    assert.equal(res.ok, false, "exit 0 is not enough when the bridge reports ok:false");
    assert.equal(res.launched, false);
    assert.equal(res.running, false);
    assert.equal(res.reason, "launch_failed");
    assert.match(String(res.error), /chrome executable not found/);
  });
});

test("launchDedicatedChrome refuses to launch on an unsupported platform", async () => {
  await withTempDir(async (dir) => {
    const cliPath = makeFakeCli(dir);
    const { execFile, calls } = makeExecFileFake();

    const res = await launchDedicatedChrome(
      makeDedicatedSettings({ bridgeCliPath: cliPath, dedicatedChrome: { autoLaunch: true } }),
      { execFile, cliExists: () => true, platform: "linux" }
    );

    assert.equal(res.ok, false);
    assert.equal(res.launched, false);
    assert.equal(res.reason, "unsupported_platform");
    assert.equal(calls.length, 0);
  });
});

// ---------------------------------------------------------------------------
// 3.1 waitForDedicatedChrome
// ---------------------------------------------------------------------------

test("waitForDedicatedChrome polls until CDP is up", async () => {
  let probeCalls = 0;
  const res = await waitForDedicatedChrome(9333, {
    probe: async (port) => {
      probeCalls += 1;
      if (probeCalls < 3) return { ok: false, port, error: "starting" };
      return { ok: true, port, webSocketDebuggerUrl: DEDICATED_WS };
    },
    sleep: async () => {},
    timeoutMs: 5000,
    pollMs: 1,
  });

  assert.equal(res.ok, true);
  assert.equal(res.port, 9333);
  assert.equal(res.webSocketDebuggerUrl, DEDICATED_WS);
  assert.equal(probeCalls, 3);
  assert.ok(res.attempts >= 3, `expected at least 3 attempts, saw ${res.attempts}`);
  assert.equal(typeof res.waitedMs, "number");
  assert.ok(Number.isFinite(res.waitedMs) && res.waitedMs >= 0);
});

test("waitForDedicatedChrome gives up with ok:false after the timeout", async () => {
  let probeCalls = 0;
  const startedAt = Date.now();
  const res = await waitForDedicatedChrome(9333, {
    probe: async (port) => {
      probeCalls += 1;
      return { ok: false, port, error: "still down" };
    },
    timeoutMs: 60,
    pollMs: 5,
  });
  const elapsed = Date.now() - startedAt;

  assert.equal(res.ok, false);
  assert.equal(res.port, 9333);
  assert.ok(probeCalls >= 2, `expected repeated polling, saw ${probeCalls} attempt(s)`);
  assert.ok(res.attempts >= 1, `expected a positive attempt count, saw ${res.attempts}`);
  assert.equal(typeof res.waitedMs, "number");
  assert.ok(elapsed < 5000, `wait took ${elapsed}ms, expected a bounded timeout`);
});

// ---------------------------------------------------------------------------
// 3.3 back-compat + 7.1 listTabs sessionPath / bridgeTabId
// ---------------------------------------------------------------------------

function makeAdapterFake({ targets = [], statusResult = null } = {}) {
  const calls = { cdp: [], eval: [] };
  const infos = targets.map((target) => ({
    type: target.type || "page",
    targetId: target.targetId,
    url: target.url,
    title: target.title || "Gemini",
  }));
  const cdp = {
    async send(method, params = {}) {
      calls.cdp.push(method);
      if (method === "Target.getTargets") {
        return { targetInfos: infos.map((info) => ({ ...info })) };
      }
      throw new Error(`unexpected CDP method ${method}`);
    },
    close() {},
  };
  const evalInTarget = async (cdpArg, targetId, expression) => {
    const text = String(expression);
    calls.eval.push({ targetId, expression: text });
    if (text.includes("__STATUS__")) {
      const info = infos.find((item) => item.targetId === targetId) || { url: "" };
      return (
        statusResult || {
          state: "idle",
          title: "Gemini",
          url: info.url,
          textboxReady: true,
          hasDraft: false,
          responseCount: 0,
          lastResponseTail: "",
        }
      );
    }
    if (text.includes("String(location.href")) {
      const info = infos.find((item) => item.targetId === targetId) || { url: "" };
      return info.url;
    }
    throw new Error(`unexpected eval expression: ${text.slice(0, 80)}`);
  };
  const readScript = (filePath) => {
    const base = path.basename(filePath);
    if (base === "check_gemini_status.js") return "__STATUS__";
    if (base === "send_gemini_prompt.js") return "__SEND__";
    return fs.readFileSync(filePath, "utf8");
  };
  return { cdp, evalInTarget, readScript, calls };
}

test("gemini-web listTabs stays on the legacy CDP path when dedicatedChrome.enabled is false", async () => {
  await withEnv(
    { GEMINI_DEDICATED_CHROME_ENABLED: undefined, CHROME_WS_URL: undefined },
    async () => {
      const fake = makeAdapterFake({
        targets: [
          { targetId: "t0", url: "https://gemini.google.com/u/0/app/chat0" },
          { targetId: "t1", url: "https://example.com/not-gemini" },
          { type: "service_worker", targetId: "sw", url: "https://gemini.google.com/sw.js" },
          { targetId: "t2", url: "https://gemini.google.com/u/1/app/chat1", title: "Gemini 1" },
        ],
      });
      let probeCalls = 0;
      let launchCalls = 0;
      let cliCalls = 0;
      const adapter = createGeminiWebAdapter(scriptsDir, {
        cdp: fake.cdp,
        evalInTarget: fake.evalInTarget,
        readScript: fake.readScript,
        probeDedicatedChrome: async (port) => {
          probeCalls += 1;
          return { ok: false, port, error: "down" };
        },
        launchDedicatedChrome: async () => {
          launchCalls += 1;
          return { ok: false, launched: false, reason: "launch_failed" };
        },
        execFile: () => {
          cliCalls += 1;
          throw new Error("bridge CLI must not run when dedicated Chrome is disabled");
        },
        loadConfig: () =>
          geminiConfig({
            bridgeCliPath: "C:\\fake\\gemini-bridge-cli.cmd",
            dedicatedChrome: { enabled: false },
          }),
        sleep: async () => {},
      });
      try {
        const tabs = await adapter.listTabs();
        assert.deepEqual(
          tabs.map((tab) => tab.targetId),
          ["t0", "t2"],
          "only gemini page targets are listed"
        );
        assert.equal(tabs[0].url, "https://gemini.google.com/u/0/app/chat0");
        assert.equal(tabs[1].title, "Gemini 1");
        assert.equal(tabs[0].bridgeTabId, null, "disabled dedicated Chrome => no bridge tab id");
      } finally {
        adapter.close();
      }

      assert.equal(probeCalls, 0, "enabled:false must not probe 9333");
      assert.equal(launchCalls, 0, "enabled:false must never launch Chrome");
      assert.equal(cliCalls, 0, "enabled:false must not shell out to the bridge CLI");
    }
  );
});

test("gemini-web status/listTabs do not launch Chrome unless autoLaunchChrome is true", async () => {
  await withEnv(
    { GEMINI_DEDICATED_CHROME_ENABLED: undefined, CHROME_WS_URL: undefined },
    async () => {
      const tabUrl = "https://gemini.google.com/u/1/app/chat_ready";
      const fake = makeAdapterFake({ targets: [{ targetId: "t0", url: tabUrl }] });
      const launchCalls = [];
      const adapter = createGeminiWebAdapter(scriptsDir, {
        cdp: fake.cdp,
        evalInTarget: fake.evalInTarget,
        readScript: fake.readScript,
        probeDedicatedChrome: async (port) => ({ ok: false, port, error: "down" }),
        launchDedicatedChrome: async (settings) => {
          launchCalls.push(settings);
          return { ok: true, launched: true, port: 9333, profile: PROFILE };
        },
        waitForDedicatedChrome: async (port) => ({
          ok: false,
          port,
          attempts: 0,
          waitedMs: 0,
          error: "down",
        }),
        execFile: () => {
          throw new Error("bridge tabs lookup should tolerate a failing CLI");
        },
        loadConfig: () =>
          geminiConfig({
            bridgeCliPath: "C:\\fake\\gemini-bridge-cli.cmd",
            dedicatedChrome: { enabled: true, port: 9333, autoLaunch: true },
          }),
        sleep: async () => {},
      });
      try {
        await adapter.listTabs();
        assert.equal(launchCalls.length, 0, "listTabs() must probe only, never launch");

        await adapter.status({ targetId: "t0" });
        assert.equal(launchCalls.length, 0, "status() must probe only, never launch");

        await adapter.listTabs({ dryRun: true, autoLaunchChrome: true });
        assert.equal(launchCalls.length, 0, "dryRun must never launch");

        await adapter.listTabs({ autoLaunchChrome: true });
        assert.equal(launchCalls.length, 1, "autoLaunchChrome:true must allow the launch");

        await adapter.status({ targetId: "t0", autoLaunchChrome: true });
        assert.ok(launchCalls.length >= 2, "autoLaunchChrome:true on status() must allow a launch");
      } finally {
        adapter.close();
      }
    }
  );
});

test("gemini-web listTabs exposes sessionPath and the bridge tabId from the bridge CLI", async () => {
  await withTempDir(async (dir) => {
    const cliPath = makeFakeCli(dir);
    await withEnv({ GEMINI_DEDICATED_CHROME_ENABLED: undefined }, async () => {
      const fake = makeAdapterFake({
        targets: [
          { targetId: "t0", url: "https://gemini.google.com/u/1/app?pli=1" },
          { targetId: "t1", url: "https://gemini.google.com/app/gen_abc" },
          { targetId: "t2", url: "https://gemini.google.com/u/3/app/chat_xyz" },
        ],
      });
      const cliCalls = [];
      const adapter = createGeminiWebAdapter(scriptsDir, {
        cdp: fake.cdp,
        evalInTarget: fake.evalInTarget,
        readScript: fake.readScript,
        probeDedicatedChrome: async (port) => ({ ok: false, port, error: "down" }),
        launchDedicatedChrome: async () => ({ ok: false, launched: false, reason: "launch_failed" }),
        execFile: (file, args, options, cb) => {
          cliCalls.push({ file, args });
          const stdout = JSON.stringify({
            tabs: [
              { tabId: "1909592618", sessionPath: "/u/1/app", busy: false, connected: true },
              { tabId: "555", sessionPath: "/app/gen_abc", busy: false, connected: true },
            ],
            online: 2,
          });
          const callback =
            typeof options === "function" ? options : typeof cb === "function" ? cb : null;
          const promise = Promise.resolve({ stdout, stderr: "" });
          if (callback) promise.then((value) => callback(null, value.stdout, value.stderr));
          return promise;
        },
        loadConfig: () =>
          geminiConfig({
            bridgeCliPath: cliPath,
            dedicatedChrome: { enabled: true, autoLaunch: false },
          }),
        sleep: async () => {},
      });
      try {
        const tabs = await adapter.listTabs();
        const byId = new Map(tabs.map((tab) => [tab.targetId, tab]));

        assert.equal(byId.get("t0").sessionPath, "/u/1/app", "query/hash must be stripped");
        assert.equal(byId.get("t0").bridgeTabId, "1909592618");
        assert.equal(byId.get("t1").sessionPath, "/app/gen_abc");
        assert.equal(byId.get("t1").bridgeTabId, "555");
        assert.equal(byId.get("t2").sessionPath, "/u/3/app", "chat id is not part of sessionPath");
        assert.equal(
          byId.get("t2").bridgeTabId,
          null,
          "a sessionPath the bridge does not know maps to null"
        );
        for (const tab of tabs) {
          assert.equal(typeof tab.targetId, "string");
          assert.equal(typeof tab.url, "string");
        }
      } finally {
        adapter.close();
      }

      assert.ok(cliCalls.length >= 1, "the bridge tabs CLI must be consulted for bridgeTabId");
    });
  });
});

test("gemini-web listTabs keeps bridgeTabId null when the bridge CLI is missing or offline", async () => {
  await withTempDir(async (dir) => {
    const missing = path.join(dir, "no-such-gemini-bridge-cli.cmd");
    await withEnv({ GEMINI_DEDICATED_CHROME_ENABLED: undefined }, async () => {
      const fake = makeAdapterFake({
        targets: [{ targetId: "t0", url: "https://gemini.google.com/u/1/app" }],
      });
      const adapter = createGeminiWebAdapter(scriptsDir, {
        cdp: fake.cdp,
        evalInTarget: fake.evalInTarget,
        readScript: fake.readScript,
        probeDedicatedChrome: async (port) => ({ ok: false, port, error: "down" }),
        launchDedicatedChrome: async () => ({ ok: false, launched: false, reason: "launch_failed" }),
        execFile: () => {
          // Mirror a dead/absent CLI: the adapter must swallow this.
          throw Object.assign(new Error("spawn cmd.exe ENOENT"), { code: "ENOENT" });
        },
        loadConfig: () =>
          geminiConfig({
            bridgeCliPath: missing,
            dedicatedChrome: { enabled: true, autoLaunch: false },
          }),
        sleep: async () => {},
      });
      try {
        const tabs = await adapter.listTabs();
        assert.equal(tabs.length, 1);
        assert.equal(tabs[0].sessionPath, "/u/1/app");
        assert.equal(tabs[0].bridgeTabId, null);

        const status = await adapter.status({ targetId: "t0" });
        assert.equal(status.state, "idle", "a broken bridge CLI must not break status()");
      } finally {
        adapter.close();
      }
    });
  });
});

test("probeGeminiLiveTabs uses dedicated Chrome 9333 and ignores a decoy main-browser DevToolsActivePort/9222", async () => {
  await withTempDir(async (dir) => {
    const portFile = writeDecoyMainChromePort(dir);
    const calls = [];
    const fetchImpl = async (url) => {
      const target = String(url);
      calls.push(target);
      if (target === "http://127.0.0.1:9333/json/version") {
        return { ok: true, status: 200, json: async () => ({ webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/browser/x" }) };
      }
      if (target === "http://127.0.0.1:9333/json/list") {
        return { ok: true, status: 200, json: async () => [{ id: "tab-9333", type: "page", url: "https://gemini.google.com/app/chat9333" }] };
      }
      throw new Error(`unexpected probe URL ${target}`);
    };
    const result = await probeGeminiLiveTabs({
      cfg: { workers: { geminiWeb: { dedicatedChrome: { enabled: true, port: 9333 } } } },
      env: { CHROME_DEVTOOLS_ACTIVE_PORT: portFile },
      fetchImpl,
      timeoutMs: 200,
    });
    assert.equal(result.ok, true);
    assert.equal(result.source, "dedicated_chrome:9333");
    assert.deepEqual(result.tabs.map((tab) => tab.targetId), ["tab-9333"]);
    assert.equal(calls.includes("http://127.0.0.1:9222/json/list"), false);
    assert.equal(calls.filter((url) => url.includes(":9333/")).length, 2);
  });
});

test("probeGeminiLiveTabs never falls back to DevToolsActivePort/9222 and reports explicit failure", async () => {
  await withTempDir(async (dir) => {
    const portFile = writeDecoyMainChromePort(dir);
    const calls = [];
    const okFetch = async (url) => {
      const target = String(url);
      calls.push(target);
      if (target === "http://127.0.0.1:9222/json/list") {
        return { ok: true, status: 200, json: async () => [{ id: "legacy-1", type: "page", url: "https://gemini.google.com/app/chat1" }] };
      }
      throw new Error("9333 offline");
    };
    const failed = await probeGeminiLiveTabs({
      cfg: { workers: { geminiWeb: { dedicatedChrome: { enabled: true, port: 9333 } } } },
      env: { CHROME_DEVTOOLS_ACTIVE_PORT: portFile },
      fetchImpl: okFetch,
      timeoutMs: 100,
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.source, "dedicated_chrome:9333");
    assert.equal(typeof failed.error, "string");
    assert.deepEqual(failed.tabs, []);
    assert.equal(calls.includes("http://127.0.0.1:9222/json/list"), false, "must never connect to main Chrome 9222");

    const disabled = await probeGeminiLiveTabs({
      cfg: { workers: { geminiWeb: { dedicatedChrome: { enabled: false, port: 9333 } } } },
      env: { CHROME_DEVTOOLS_ACTIVE_PORT: portFile },
      fetchImpl: okFetch,
      timeoutMs: 100,
    });
    assert.equal(disabled.ok, false);
    assert.equal(disabled.source, "dedicated_chrome");
    assert.equal(disabled.error, "dedicated_chrome_disabled");
    assert.deepEqual(disabled.tabs, []);
    assert.equal(calls.some((url) => url.includes(":9222/")), false);
  });
});

test("probeGeminiLiveTabs honors an explicit GEMINI_CHROME_CDP_URL override without touching main Chrome", async () => {
  await withTempDir(async (dir) => {
    const portFile = writeDecoyMainChromePort(dir);
    const calls = [];
    const result = await probeGeminiLiveTabs({
      cfg: { workers: { geminiWeb: { dedicatedChrome: { enabled: false, port: 9333 } } } },
      env: { GEMINI_CHROME_CDP_URL: "http://127.0.0.1:9333", CHROME_DEVTOOLS_ACTIVE_PORT: portFile },
      fetchImpl: async (url) => {
        const target = String(url);
        calls.push(target);
        if (target === "http://127.0.0.1:9333/json/list") {
          return { ok: true, status: 200, json: async () => [{ id: "tab-env", type: "page", url: "https://gemini.google.com/app/chatenv" }] };
        }
        throw new Error(`unexpected probe URL ${target}`);
      },
      timeoutMs: 100,
    });
    assert.equal(result.ok, true);
    assert.equal(result.source, "env:GEMINI_CHROME_CDP_URL");
    assert.deepEqual(result.tabs.map((tab) => tab.targetId), ["tab-env"]);
    assert.deepEqual(calls, ["http://127.0.0.1:9333/json/list"]);
  });
});

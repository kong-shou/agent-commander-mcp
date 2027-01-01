import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createGeminiWebAdapter } from "../adapters/gemini-web.mjs";
import { listActiveLeases } from "../adapters/commander-leases.mjs";
import { handleWorkerSend } from "../server.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptsDir = path.join(root, "scripts");

const PROFILE = "D:\\Tools\\gemini-chrome-profile";
const TAB_ID = "1909592618";

const BRIDGE_ENV_KEYS = [
  "GEMINI_BRIDGE_CLI_BIN",
  "GEMINI_DEDICATED_CHROME_PORT",
  "GEMINI_DEDICATED_CHROME_ENABLED",
  "CHROME_WS_URL",
  "CHROME_DEVTOOLS_ACTIVE_PORT",
];

const LEASE_ENV_KEYS = [
  "AGENT_COMMANDER_LEASES",
  "AGENT_COMMANDER_JOBS",
  "AGENT_COMMANDER_INBOX",
  "AGENT_COMMANDER_TRACE",
  "AGENT_COMMANDER_CONFIG",
  "ANTIGRAVITY_CONVERSATION_ID",
];

async function withEnv(overrides, fn) {
  const saved = {};
  const keys = [...BRIDGE_ENV_KEYS, ...LEASE_ENV_KEYS];
  for (const key of keys) saved[key] = process.env[key];
  for (const key of BRIDGE_ENV_KEYS) {
    const value = overrides[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = String(value);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-steer-"));
  process.env.AGENT_COMMANDER_LEASES = path.join(dir, "leases.json");
  process.env.AGENT_COMMANDER_JOBS = path.join(dir, "jobs.json");
  process.env.AGENT_COMMANDER_INBOX = path.join(dir, "inbox.json");
  process.env.AGENT_COMMANDER_TRACE = path.join(dir, "trace.jsonl");
  process.env.AGENT_COMMANDER_CONFIG = path.join(dir, "no-such-config.json");
  delete process.env.ANTIGRAVITY_CONVERSATION_ID;
  try {
    return await fn({ dir });
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-steer-cli-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function makeFakeCli(dir, name = "gemini-bridge-cli.cmd") {
  const file = path.join(dir, name);
  fs.writeFileSync(file, "@echo off\r\nexit /b 0\r\n", "utf8");
  return file;
}

function geminiConfig({ bridgeCliPath, dedicatedChrome } = {}) {
  const geminiWeb = {};
  if (bridgeCliPath !== undefined) geminiWeb.bridgeCliPath = bridgeCliPath;
  if (dedicatedChrome !== undefined) geminiWeb.dedicatedChrome = dedicatedChrome;
  return { workers: { geminiWeb } };
}

/** Value of `--flag value` inside the joined argv, quote-tolerant. */
function argAfter(commandLine, flag) {
  const pattern = new RegExp(`${flag}\\s+("[^"]*"|'[^']*'|\\S+)`);
  const match = String(commandLine).match(pattern);
  if (!match) return null;
  return match[1].replace(/^["']/, "").replace(/["']$/, "");
}

/**
 * Bridge CLI fake. Routes `steer` vs `tabs` by argv, and supports both the
 * callback and the promise calling conventions.
 */
function makeBridgeCliFake({
  tabs = [],
  steerResult = { ok: true, tabId: TAB_ID, steered: true },
  steerStdout = null,
  steerCode = 0,
  steerStderr = "",
  throwOnCall = null,
} = {}) {
  const calls = [];
  const execFile = (file, args, options, cb) => {
    const record = {
      file: String(file),
      args: Array.isArray(args) ? args.map(String) : [],
      options: options && typeof options === "object" ? options : {},
      commandLine: [String(file), ...(Array.isArray(args) ? args.map(String) : [])].join(" "),
    };
    calls.push(record);
    if (typeof throwOnCall === "function") throwOnCall(record);

    const isSteer = /\bsteer\b/.test(record.commandLine);
    let stdout;
    let stderr = "";
    let code = 0;
    if (isSteer) {
      stdout = steerStdout === null ? JSON.stringify(steerResult) : steerStdout;
      stderr = steerStderr;
      code = steerCode;
    } else {
      stdout = JSON.stringify({ tabs, online: tabs.length });
    }

    const callback =
      typeof options === "function" ? options : typeof cb === "function" ? cb : null;
    const promise = new Promise((resolve, reject) => {
      if (code !== 0) {
        reject(
          Object.assign(new Error(`Command failed with exit code ${code}`), {
            code,
            stdout,
            stderr,
          })
        );
        return;
      }
      resolve({ stdout, stderr });
    });
    if (callback) {
      promise.then(
        (value) => callback(null, value.stdout, value.stderr),
        (err) => callback(err, err.stdout || "", err.stderr || "")
      );
    }
    return promise;
  };
  return { execFile, calls, steerCalls: () => calls.filter((c) => /\bsteer\b/.test(c.commandLine)) };
}

/** CDP fake that only counts: steer must never touch it. */
function makeCountingCdp() {
  const methods = [];
  const cdp = {
    methods,
    async send(method) {
      methods.push(method);
      if (method === "Target.getTargets") return { targetInfos: [] };
      throw new Error(`unexpected CDP method ${method}`);
    },
    close() {},
  };
  return cdp;
}

/** Minimal CDP/EVAL fake for the legacy (queue) send path. */
function makeLegacySendFake({ tabUrl = "https://gemini.google.com/app/gen_1" } = {}) {
  const calls = { cdp: [], eval: [] };
  const cdp = {
    calls,
    async send(method, params = {}) {
      calls.cdp.push(method);
      if (method === "Target.getTargets") {
        return {
          targetInfos: [{ type: "page", targetId: "t0", url: tabUrl, title: "Gemini" }],
        };
      }
      throw new Error(`unexpected CDP method ${method}`);
    },
    close() {},
  };
  const evalInTarget = async (cdpArg, targetId, expression) => {
    const text = String(expression);
    calls.eval.push({ targetId, expression: text });
    if (text.includes("__SEND__")) {
      return {
        ok: true,
        sent: true,
        url: tabUrl,
        responseCountBefore: 0,
        lastResponseTailBefore: "",
        textboxReady: true,
      };
    }
    if (text.includes("String(location.href")) return tabUrl;
    throw new Error(`unexpected eval expression: ${text.slice(0, 80)}`);
  };
  const readScript = (filePath) => {
    const base = path.basename(filePath);
    if (base === "send_gemini_prompt.js") return "__SEND__";
    if (base === "check_gemini_status.js") return "__STATUS__";
    if (base === "authorize_gemini_bridge.js") return "__AUTH__";
    return fs.readFileSync(filePath, "utf8");
  };
  return { cdp, evalInTarget, readScript, calls };
}

function makeSteerAdapter({
  cliPath,
  execFile,
  cdp,
  evalInTarget,
  readScript,
  dedicatedChrome = { enabled: true, autoLaunch: false },
  extraDeps = {},
} = {}) {
  return createGeminiWebAdapter(scriptsDir, {
    cdp: cdp || makeCountingCdp(),
    evalInTarget:
      evalInTarget ||
      (async () => {
        throw new Error("steer must not evaluate inside a Gemini tab");
      }),
    readScript: readScript || ((filePath) => fs.readFileSync(filePath, "utf8")),
    probeDedicatedChrome: async (port) => ({ ok: false, port, error: "offline" }),
    launchDedicatedChrome: async () => ({ ok: false, launched: false, reason: "launch_failed" }),
    waitForDedicatedChrome: async (port) => ({ ok: false, port, attempts: 0, waitedMs: 0 }),
    execFile,
    loadConfig: () => geminiConfig({ bridgeCliPath: cliPath, dedicatedChrome }),
    sleep: async () => {},
    ...extraDeps,
  });
}

function makeFakeWebWorker({ name = "gemini-web", kind = "browser-cdp", withSteer = true } = {}) {
  const calls = { send: [], status: [], steer: [] };
  const worker = {
    name,
    kind,
    calls,
    async status(args) {
      calls.status.push(args);
      return { ok: true, worker: name, state: "idle", targetId: "T1", sessionId: "S1" };
    },
    async send(args) {
      calls.send.push(args);
      return { ok: true, sent: true, worker: name, targetId: "T1", sessionId: "S1" };
    },
  };
  if (withSteer) {
    worker.steer = async (args) => {
      calls.steer.push(args);
      return {
        worker: name,
        ok: true,
        sent: true,
        steered: true,
        mode: "steer",
        sessionId: args.sessionId || null,
        sessionPath: args.sessionPath || null,
        bridgeCliPath: "C:\\fake\\gemini-bridge-cli.cmd",
        exitCode: 0,
        result: { ok: true, steered: true },
      };
    };
  }
  return worker;
}

function makeSpyWakeManager() {
  const arms = [];
  return {
    arms,
    arm(params) {
      arms.push(params);
      return { armed: true, conversationId: params.conversationId || null, reason: null };
    },
    observe() {},
    get() {
      return null;
    },
    getBaseline() {
      return null;
    },
    describe() {
      return [];
    },
    close() {},
  };
}

// ---------------------------------------------------------------------------
// adapter.steer — argv, result shape, failure modes
// ---------------------------------------------------------------------------

test("gemini-web steer returns the bridge --json payload and the resolved session path", async () => {
  await withTempDir(async (dir) => {
    const cliPath = makeFakeCli(dir);
    await withEnv({}, async () => {
      const cli = makeBridgeCliFake();
      const adapter = makeSteerAdapter({ cliPath, execFile: cli.execFile });
      try {
        const res = await adapter.steer({ prompt: "please summarise the run" });

        assert.equal(res.worker, "gemini-web");
        assert.equal(res.ok, true);
        assert.equal(res.sent, true);
        assert.equal(res.steered, true);
        assert.equal(res.mode, "steer");
        assert.equal(res.exitCode, 0);
        assert.equal(res.bridgeCliPath, cliPath);
        assert.equal(res.sessionId, null);
        assert.equal(res.sessionPath, null, "no sessionId => no --session-path flag");
        assert.deepEqual(res.result, { ok: true, tabId: TAB_ID, steered: true });

        const steerCalls = cli.steerCalls();
        assert.equal(steerCalls.length, 1, "exactly one steer CLI call");
        const line = steerCalls[0].commandLine;
        assert.match(line, /--json/);
        assert.ok(line.includes("please summarise the run"), `prompt missing from: ${line}`);
        assert.equal(argAfter(line, "--session-path"), null);
      } finally {
        adapter.close();
      }
    });
  });
});

test("gemini-web steer drives the Rust .exe bridge directly: argv-exact --json, no cmd.exe", async () => {
  await withTempDir(async (dir) => {
    const cliPath = makeFakeCli(dir, "gemini-bridge.exe");
    await withEnv({}, async () => {
      const calls = [];
      const execFile = (file, args, options, cb) => {
        const record = {
          file: String(file),
          args: (Array.isArray(args) ? args : []).map(String),
          options: options && typeof options === "object" ? options : {},
        };
        calls.push(record);
        const isSteer = record.args.includes("steer");
        const stdout = JSON.stringify(
          isSteer
            ? { ok: true, kind: "steer", pending: 0, sessionPath: "/u/1/app" }
            : {
                tabs: [{ busy: false, connected: true, sessionPath: "/u/1/app", tabId: TAB_ID }],
                waitedMs: 0,
              }
        );
        const callback =
          typeof options === "function" ? options : typeof cb === "function" ? cb : null;
        const promise = Promise.resolve({ stderr: "", stdout });
        if (callback) promise.then((value) => callback(null, value.stdout, value.stderr));
        return promise;
      };
      const adapter = makeSteerAdapter({ cliPath, execFile });
      const prompt = 'line one\nline two "quoted" 100% done';
      try {
        const res = await adapter.steer({ prompt, sessionId: TAB_ID });

        assert.equal(res.ok, true);
        assert.equal(res.steered, true);
        assert.equal(res.sessionPath, "/u/1/app");
        assert.deepEqual(res.result, {
          ok: true,
          kind: "steer",
          pending: 0,
          sessionPath: "/u/1/app",
        });

        const steerCall = calls.find((call) => call.args.includes("steer"));
        assert.ok(steerCall, "the steer subcommand must be invoked");
        assert.equal(steerCall.file, cliPath, "the .exe itself is executed");
        assert.doesNotMatch(steerCall.file, /cmd\.exe$/i, "no cmd.exe hop for a native .exe");
        assert.deepEqual(
          steerCall.args,
          ["--json", "steer", prompt, "--session-path", "/u/1/app"],
          "argv must stay byte-exact (multi-line, quotes, %)"
        );
        assert.deepEqual(steerCall.options.stdio, ["ignore", "pipe", "pipe"]);
        assert.notEqual(steerCall.options.windowsVerbatimArguments, true);

        const tabsCall = calls.find((call) => call.args.includes("tabs"));
        assert.ok(tabsCall, "the sessionId must be resolved through --json tabs");
        assert.equal(tabsCall.file, cliPath);
        assert.deepEqual(tabsCall.args, ["--json", "tabs"]);
      } finally {
        adapter.close();
      }
    });
  });
});

test("gemini-web steer retries without fork-only --cid when the Rust bridge rejects it", async () => {
  await withTempDir(async (dir) => {
    const cliPath = makeFakeCli(dir, "gemini-bridge.exe");
    await withEnv({}, async () => {
      const calls = [];
      const execFile = (file, args, options, cb) => {
        const record = {
          file: String(file),
          args: (Array.isArray(args) ? args : []).map(String),
          options: options && typeof options === "object" ? options : {},
        };
        calls.push(record);
        const callback =
          typeof options === "function" ? options : typeof cb === "function" ? cb : null;
        const isSteer = record.args.includes("steer");
        if (isSteer && record.args.includes("--cid")) {
          const err = Object.assign(new Error("Command failed with exit code 2"), { code: 2 });
          const stderr = "error: unexpected argument '--cid' found";
          const promise = Promise.resolve({ stderr, stdout: "" });
          if (callback) Promise.resolve().then(() => callback(err, "", stderr));
          return promise;
        }
        const stdout = JSON.stringify(
          isSteer ? { ok: true, kind: "steer" } : { tabs: [], waitedMs: 0 }
        );
        const promise = Promise.resolve({ stderr: "", stdout });
        if (callback) promise.then((value) => callback(null, value.stdout, value.stderr));
        return promise;
      };
      const adapter = makeSteerAdapter({ cliPath, execFile });
      try {
        const res = await adapter.steer({
          prompt: "retry me",
          sessionPath: "/u/1/app",
          cid: "abc123",
        });

        assert.equal(res.ok, true, "the retry without --cid must succeed");
        assert.equal(res.droppedForkFlags, true);
        const steerCalls = calls.filter((call) => call.args.includes("steer"));
        assert.equal(steerCalls.length, 2, "one rejected attempt, one clean retry");
        assert.ok(steerCalls[0].args.includes("--cid"));
        assert.deepEqual(steerCalls[1].args, [
          "--json",
          "steer",
          "retry me",
          "--session-path",
          "/u/1/app",
        ]);
      } finally {
        adapter.close();
      }
    });
  });
});

test("gemini-web steer resolves sessionPath from the bridge tabs lookup by sessionId", async () => {
  await withTempDir(async (dir) => {
    const cliPath = makeFakeCli(dir);
    await withEnv({}, async () => {
      const cli = makeBridgeCliFake({
        tabs: [{ tabId: TAB_ID, sessionPath: "/u/1/app", busy: false, connected: true }],
      });
      const adapter = makeSteerAdapter({ cliPath, execFile: cli.execFile });
      try {
        const res = await adapter.steer({ prompt: "keep going", sessionId: TAB_ID });

        assert.equal(res.ok, true);
        assert.equal(res.sessionId, TAB_ID);
        assert.equal(res.sessionPath, "/u/1/app");
        const line = cli.steerCalls()[0].commandLine;
        assert.equal(argAfter(line, "--session-path"), "/u/1/app");
        assert.ok(commandLineHasTabsLookup(cli), "the bridge tabs CLI must be consulted");
      } finally {
        adapter.close();
      }
    });
  });
});

test("gemini-web steer falls back to /app/<sessionId> when the tabs lookup has no match", async () => {
  await withTempDir(async (dir) => {
    const cliPath = makeFakeCli(dir);
    await withEnv({}, async () => {
      const cli = makeBridgeCliFake({ tabs: [] });
      const adapter = makeSteerAdapter({ cliPath, execFile: cli.execFile });
      try {
        const res = await adapter.steer({ prompt: "carry on", sessionId: "gen_abc" });

        assert.equal(res.ok, true);
        assert.equal(res.sessionPath, "/app/gen_abc");
        const line = cli.steerCalls()[0].commandLine;
        assert.equal(argAfter(line, "--session-path"), "/app/gen_abc");
      } finally {
        adapter.close();
      }
    });
  });
});

test("gemini-web steer prefers an explicit sessionPath and normalises the leading slash", async () => {
  await withTempDir(async (dir) => {
    const cliPath = makeFakeCli(dir);
    await withEnv({}, async () => {
      const cli = makeBridgeCliFake({
        tabs: [{ tabId: TAB_ID, sessionPath: "/u/1/app" }],
      });
      const adapter = makeSteerAdapter({ cliPath, execFile: cli.execFile });
      try {
        const explicit = await adapter.steer({
          prompt: "explicit path",
          sessionId: TAB_ID,
          sessionPath: "/u/2/app",
        });
        assert.equal(explicit.ok, true);
        assert.equal(explicit.sessionPath, "/u/2/app");
        assert.equal(
          argAfter(cli.steerCalls()[0].commandLine, "--session-path"),
          "/u/2/app",
          "explicit sessionPath must win over the tabs lookup"
        );

        const normalised = await adapter.steer({
          prompt: "no slash",
          sessionPath: "u/2/app",
        });
        assert.equal(normalised.ok, true);
        assert.equal(normalised.sessionPath, "/u/2/app");
        assert.equal(
          argAfter(cli.steerCalls()[1].commandLine, "--session-path"),
          "/u/2/app",
          "sessionPath must be normalised to a leading slash"
        );
      } finally {
        adapter.close();
      }
    });
  });
});

test("gemini-web steer reports steer_cli_failed on a non-zero CLI exit without throwing", async () => {
  await withTempDir(async (dir) => {
    const cliPath = makeFakeCli(dir);
    await withEnv({}, async () => {
      const cli = makeBridgeCliFake({ steerCode: 1, steerStderr: "tab not connected" });
      const adapter = makeSteerAdapter({ cliPath, execFile: cli.execFile });
      try {
        const res = await adapter.steer({ prompt: "x" });

        assert.equal(res.worker, "gemini-web");
        assert.equal(res.ok, false);
        assert.equal(res.sent, false);
        assert.equal(res.steered, false);
        assert.equal(res.mode, "steer");
        assert.equal(res.reason, "steer_cli_failed");
        assert.equal(typeof res.error, "string");
        assert.ok(res.error.length > 0);
        assert.ok(
          res.exitCode === undefined || res.exitCode === 1,
          `exitCode should surface the CLI exit status, saw ${res.exitCode}`
        );
      } finally {
        adapter.close();
      }
    });
  });
});

test("gemini-web steer reports bridge_cli_missing when the CLI file is absent", async () => {
  await withTempDir(async (dir) => {
    const missing = path.join(dir, "no-such-gemini-bridge-cli.cmd");
    await withEnv({}, async () => {
      const cli = makeBridgeCliFake();
      const adapter = makeSteerAdapter({ cliPath: missing, execFile: cli.execFile });
      try {
        const res = await adapter.steer({ prompt: "hello" });

        assert.equal(res.ok, false);
        assert.equal(res.sent, false);
        assert.equal(res.steered, false);
        assert.equal(res.reason, "bridge_cli_missing");
        assert.equal(cli.calls.length, 0, "a missing CLI must not be executed");
      } finally {
        adapter.close();
      }
    });
  });
});

test("gemini-web steer reports empty_prompt without calling the CLI", async () => {
  await withTempDir(async (dir) => {
    const cliPath = makeFakeCli(dir);
    await withEnv({}, async () => {
      const cli = makeBridgeCliFake();
      const adapter = makeSteerAdapter({ cliPath, execFile: cli.execFile });
      try {
        const empty = await adapter.steer({ prompt: "" });
        assert.equal(empty.ok, false);
        assert.equal(empty.reason, "empty_prompt");
        assert.equal(empty.steered, false);

        const blank = await adapter.steer({ prompt: "   " });
        assert.equal(blank.ok, false);
        assert.equal(blank.reason, "empty_prompt");

        const missing = await adapter.steer({});
        assert.equal(missing.ok, false);
        assert.equal(missing.reason, "empty_prompt");

        assert.equal(cli.calls.length, 0, "empty prompts never reach the CLI");
      } finally {
        adapter.close();
      }
    });
  });
});

// ---------------------------------------------------------------------------
// send({mode:"steer"}) short-circuit
// ---------------------------------------------------------------------------

test("gemini-web send({mode:'steer'}) short-circuits to steer without touching CDP or leases", async () => {
  await withTempDir(async (dir) => {
    const cliPath = makeFakeCli(dir);
    await withEnv({}, async () => {
      const cli = makeBridgeCliFake();
      const cdp = makeCountingCdp();
      const adapter = makeSteerAdapter({ cliPath, execFile: cli.execFile, cdp });
      try {
        const res = await adapter.send({ prompt: "interrupt now", mode: "steer" });

        assert.equal(res.ok, true);
        assert.equal(res.steered, true);
        assert.equal(res.mode, "steer");
        assert.deepEqual(
          cdp.methods,
          [],
          `steer must not speak CDP at all, saw: ${cdp.methods.join(",")}`
        );
        assert.deepEqual(listActiveLeases(), [], "steer takes no lease");
        assert.equal(cli.steerCalls().length, 1);

        const upper = await adapter.send({ prompt: "interrupt now", mode: "  STEER  " });
        assert.equal(upper.mode, "steer", "mode matching must be trimmed and case-insensitive");
        assert.deepEqual(cdp.methods, []);
      } finally {
        adapter.close();
      }
    });
  });
});

// ---------------------------------------------------------------------------
// handleWorkerSend({mode:"steer"})
// ---------------------------------------------------------------------------

function steerDispatchOptions(worker, wm, counters) {
  return {
    getWorker: () => worker,
    wakeManager: wm,
    config: {},
    resolveTransport: () => {
      counters.transport += 1;
      return { ok: false, reason: "antigravity_wake_unavailable" };
    },
    detect: async () => {
      counters.detect += 1;
      return { ok: false, conversationId: "", reason: "conversation_not_detected", runningCount: 0 };
    },
  };
}

test("handleWorkerSend steer calls worker.steer and never arms wake nor reads status", async () => {
  await withEnv({}, async () => {
    const counters = { transport: 0, detect: 0 };
    const worker = makeFakeWebWorker();
    const wm = makeSpyWakeManager();

    const result = await handleWorkerSend(
      { worker: "gemini-web", prompt: "steer it", mode: "steer", sessionId: TAB_ID },
      steerDispatchOptions(worker, wm, counters)
    );

    assert.equal(result.ok, true);
    assert.equal(result.steered, true);
    assert.equal(result.mode, "steer");
    assert.equal(result.worker, "gemini-web");
    assert.equal(result.wake.armed, false, "steer must not arm a completion wake");
    assert.equal(result.wake.reason, "steer_does_not_arm_wake");

    assert.equal(worker.calls.steer.length, 1);
    const steerArgs = worker.calls.steer[0];
    assert.equal(steerArgs.prompt, "steer it");
    assert.equal(steerArgs.sessionId, TAB_ID);
    assert.equal(steerArgs.dryRun, false);
    assert.equal(steerArgs.conversationId, "");
    assert.equal(worker.calls.status.length, 0, "steer must not take a status baseline");
    assert.equal(worker.calls.send.length, 0);
    assert.equal(wm.arms.length, 0);
    assert.deepEqual(listActiveLeases(), [], "steer must not register a lease");
  });
});

test("handleWorkerSend steer returns steer_not_supported for an adapter without steer", async () => {
  await withEnv({}, async () => {
    const counters = { transport: 0, detect: 0 };
    const worker = makeFakeWebWorker({ withSteer: false });
    const wm = makeSpyWakeManager();

    const result = await handleWorkerSend(
      { worker: "gemini-web", prompt: "steer it", mode: "steer" },
      steerDispatchOptions(worker, wm, counters)
    );

    assert.equal(result.worker, "gemini-web");
    assert.equal(result.ok, false);
    assert.equal(result.sent, false);
    assert.equal(result.steered, false);
    assert.equal(result.mode, "steer");
    assert.equal(result.reason, "steer_not_supported");
    assert.equal(worker.calls.send.length, 0);
    assert.equal(worker.calls.status.length, 0);
    assert.equal(wm.arms.length, 0);
  });
});

// ---------------------------------------------------------------------------
// compatibility regressions: the queue path is untouched
// ---------------------------------------------------------------------------

test("handleWorkerSend keeps the queue path (no mode) on worker.send", async () => {
  await withEnv({}, async () => {
    const counters = { transport: 0, detect: 0 };
    const worker = makeFakeWebWorker();
    const wm = makeSpyWakeManager();

    const result = await handleWorkerSend(
      { worker: "gemini-web", prompt: "queue it" },
      steerDispatchOptions(worker, wm, counters)
    );

    assert.equal(result.sent, true);
    assert.notEqual(result.mode, "steer");
    assert.equal(worker.calls.send.length, 1);
    assert.equal(worker.calls.steer.length, 0, "queue mode must never reach steer");
    assert.equal(worker.calls.status.length, 1, "queue mode still takes a baseline status");
  });
});

test("gemini-web send without a mode still walks the legacy CDP path", async () => {
  await withTempDir(async (dir) => {
    const cliPath = makeFakeCli(dir);
    await withEnv({}, async () => {
      const cli = makeBridgeCliFake();
      const fake = makeLegacySendFake();
      const adapter = makeSteerAdapter({
        cliPath,
        execFile: cli.execFile,
        cdp: fake.cdp,
        evalInTarget: fake.evalInTarget,
        readScript: fake.readScript,
      });
      try {
        const res = await adapter.send({
          prompt: "legacy dispatch",
          autoAuthorizeBridge: false,
        });

        assert.ok(
          fake.calls.cdp.includes("Target.getTargets"),
          `legacy send must select a tab via CDP, saw: ${fake.calls.cdp.join(",")}`
        );
        assert.notEqual(res.mode, "steer");
        assert.equal(cli.steerCalls().length, 0, "queue send must not call the steer CLI");
      } finally {
        adapter.close();
      }
    });
  });
});

function commandLineHasTabsLookup(cli) {
  return cli.calls.some((call) => /\btabs\b/.test(call.commandLine) && !/\bsteer\b/.test(call.commandLine));
}

/** A checkout shaped like Gemini-Bridge: shim + backend module (+ optional venv python). */
function makeBridgeCheckout(dir, { withVenv = true } = {}) {
  const backend = path.join(dir, "backend");
  fs.mkdirSync(path.join(backend, "gemini_bridge"), { recursive: true });
  fs.writeFileSync(path.join(backend, "gemini_bridge", "ctrl_cli.py"), "# ctrl_cli\n", "utf8");
  let python = null;
  if (withVenv) {
    python = path.join(backend, ".venv", "Scripts", "python.exe");
    fs.mkdirSync(path.dirname(python), { recursive: true });
    fs.writeFileSync(python, "", "utf8");
  }
  return { cliPath: makeFakeCli(dir), backend, python };
}

test("gemini-web steer execs the backend module directly so quotes and % survive verbatim", async () => {
  await withTempDir(async (dir) => {
    const checkout = makeBridgeCheckout(dir);
    await withEnv({}, async () => {
      const cli = makeBridgeCliFake();
      const adapter = makeSteerAdapter({
        cliPath: checkout.cliPath,
        execFile: cli.execFile,
        extraDeps: { platform: "win32" },
      });
      try {
        // Quotes + percent signs are exactly what the cmd.exe shim would mangle.
        const prompt = 'keep going, he said "别停" and 100% done';
        const res = await adapter.steer({ prompt });

        assert.equal(res.ok, true);
        const steerCalls = cli.steerCalls();
        assert.equal(steerCalls.length, 1);
        const call = steerCalls[0];
        assert.equal(
          call.file,
          checkout.python,
          `expected the venv python to be exec'd, saw: ${call.file}`
        );
        assert.notEqual(call.file, "cmd.exe", "no cmd.exe shell hop for free text");
        assert.deepEqual(call.args.slice(0, 2), ["-m", "gemini_bridge.ctrl_cli"]);
        assert.ok(call.args.includes("--json"), `--json missing: ${call.args.join(" ")}`);
        assert.ok(call.args.includes("steer"), `steer missing: ${call.args.join(" ")}`);
        assert.ok(
          call.args.includes(prompt),
          `prompt must arrive as one untouched argv entry: ${JSON.stringify(call.args)}`
        );
        assert.equal(call.options.windowsVerbatimArguments, undefined);
        assert.match(String(call.options.env.PYTHONPATH || ""), /backend/);
      } finally {
        adapter.close();
      }
    });
  });
});

test("gemini-web steer keeps the cmd.exe shim when no python interpreter is resolvable", async () => {
  await withTempDir(async (dir) => {
    const checkout = makeBridgeCheckout(dir, { withVenv: false });
    await withEnv({}, async () => {
      const cli = makeBridgeCliFake();
      const adapter = makeSteerAdapter({
        cliPath: checkout.cliPath,
        execFile: cli.execFile,
        extraDeps: { platform: "win32" },
      });
      try {
        const res = await adapter.steer({ prompt: "fallback path" });

        assert.equal(res.ok, true);
        const call = cli.steerCalls()[0];
        assert.equal(call.file, "cmd.exe");
        assert.deepEqual(call.args.slice(0, 3), ["/d", "/s", "/c"]);
        assert.equal(call.options.windowsVerbatimArguments, true);
        assert.ok(call.args[3].includes("steer"), `steer missing: ${call.args[3]}`);
        assert.ok(call.args[3].includes("fallback path"), `prompt missing: ${call.args[3]}`);
      } finally {
        adapter.close();
      }
    });
  });
});

test("gemini-web steer honours preferShell:true even when a venv python exists", async () => {
  await withTempDir(async (dir) => {
    const checkout = makeBridgeCheckout(dir);
    await withEnv({}, async () => {
      const cli = makeBridgeCliFake();
      const adapter = makeSteerAdapter({
        cliPath: checkout.cliPath,
        execFile: cli.execFile,
        extraDeps: { platform: "win32", preferShell: true },
      });
      try {
        const res = await adapter.steer({ prompt: "shell please" });

        assert.equal(res.ok, true);
        const call = cli.steerCalls()[0];
        assert.equal(call.file, "cmd.exe");
      } finally {
        adapter.close();
      }
    });
  });
});

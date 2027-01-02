// Unit tests for the OpenCode CLI adapter (adapters/opencode.mjs).
// No real OpenCode CLI is invoked here; process behavior is exercised with
// fake child processes and injected runCli/Spawn/timer doubles. One test spawns
// a real `node` child to prove stdin is ignored and stdio is captured.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import {
  DEFAULT_OPENCODE_MODEL,
  DEFAULT_OPENCODE_BIN_WIN,
  DEFAULT_OPENCODE_TIMEOUT_MS,
  OPENCODE_CONTROL_ACTIONS,
  resolveOpencodeBinary,
  resolveOpencodeModel,
  normalizeOpencodeFormat,
  buildOpencodeArgs,
  buildOpencodeSpawnSpec,
  resolveWindowsCmdShim,
  quoteCmdArg,
  parseOpencodeJsonEvents,
  createOpencodeAdapter,
  prepareOpencodeBoardInjection,
} from "../adapters/opencode.mjs";
import {
  postMessage,
  registerDispatchTask,
  boardMdPath,
  readBoard,
} from "../adapters/commander-board.mjs";

// ---------------------------------------------------------------------------
// test doubles
// ---------------------------------------------------------------------------

function makeFakeChild({ pid = 4242 } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killCalls = [];
  child.kill = (signal) => {
    child.killCalls.push(signal);
    return true;
  };
  return child;
}

function makeTimerHarness() {
  const timers = new Map();
  let nextId = 1;
  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    pending() {
      return timers;
    },
    fireAll() {
      for (const [id, t] of [...timers]) {
        timers.delete(id);
        t.fn();
      }
    },
  };
}

function defaultTestConfig(overrides = {}) {
  return {
    workers: {
      opencode: {
        bin: "C:\\fake\\opencode.exe",
        defaultModel: DEFAULT_OPENCODE_MODEL,
        defaultFormat: "json",
        defaultAgent: "",
        timeoutMs: 1800000,
        ...overrides,
      },
    },
  };
}

function makeHarness(opts = {}) {
  const child = opts.child || makeFakeChild();
  const spawnCalls = [];
  const timer = makeTimerHarness();
  let clock = Date.parse("2027-01-01T00:00:00.000Z");
  const config = opts.config || defaultTestConfig();
  const killTreeCalls = [];
  const defaultDeps = {
    platform: "linux",
    env: { PATH: "C:\\fake" },
    spawn: (command, args, options) => {
      spawnCalls.push({ command, args, options });
      return child;
    },
    getConfig: () => config,
    now: () => clock,
    setTimeout: timer.setTimeout,
    clearTimeout: timer.clearTimeout,
    statSync: () => ({ isDirectory: () => true }),
    existsSync: () => true,
    killTree: (pid, c) => {
      killTreeCalls.push({ pid, child: c });
      if (c && typeof c.kill === "function") c.kill("SIGTERM");
    },
  };
  const deps = { ...defaultDeps, ...(opts.deps || {}) };
  for (const key of Object.keys(deps)) {
    if (deps[key] === undefined) delete deps[key];
  }
  const adapter = createOpencodeAdapter(deps);
  return {
    adapter,
    child,
    spawnCalls,
    timer,
    config,
    killTreeCalls,
    advanceClock(ms) {
      clock += ms;
    },
  };
}

function makeCliHarness(responses, deps = {}) {
  const calls = [];
  const queue = Array.isArray(responses) ? responses.slice() : [responses];
  const runCli = async (bin, argv, options) => {
    calls.push({ bin, argv, options });
    const next = queue.length > 1 ? queue.shift() : queue[0];
    return typeof next === "function" ? await next(bin, argv, options) : next;
  };
  const harness = makeHarness({ deps: { runCli, ...deps } });
  return { ...harness, calls };
}

// ---------------------------------------------------------------------------
// 1. binary resolution
// ---------------------------------------------------------------------------

test("resolveOpencodeBinary: OPENCODE_BIN > config bin > resolveCommand > win32 default", () => {
  const envHit = resolveOpencodeBinary({
    env: { OPENCODE_BIN: "E:\\env\\opencode.cmd" },
    platform: "win32",
    config: { workers: { opencode: { bin: "C:\\cfg\\opencode.cmd" } } },
    resolveCommand: () => "C:\\path\\opencode.cmd",
    existsSync: () => true,
  });
  assert.equal(envHit, "E:\\env\\opencode.cmd");

  const cfgHit = resolveOpencodeBinary({
    env: {},
    platform: "win32",
    config: { workers: { opencode: { bin: "C:\\cfg\\opencode.cmd" } } },
    resolveCommand: () => "C:\\path\\opencode.cmd",
    existsSync: () => true,
  });
  assert.equal(cfgHit, "C:\\cfg\\opencode.cmd");

  const pathHit = resolveOpencodeBinary({
    env: {},
    platform: "linux",
    config: {},
    resolveCommand: () => "/usr/local/bin/opencode",
    existsSync: () => true,
  });
  assert.equal(pathHit, "/usr/local/bin/opencode");

  const fallbackCalls = [];
  const winFallback = resolveOpencodeBinary({
    env: { OPENCODE_BIN: "   " },
    platform: "win32",
    config: { workers: { opencode: { bin: "  " } } },
    resolveCommand: () => null,
    existsSync: (p) => {
      fallbackCalls.push(p);
      return true;
    },
  });
  assert.equal(winFallback, DEFAULT_OPENCODE_BIN_WIN);
  assert.deepEqual(fallbackCalls, [DEFAULT_OPENCODE_BIN_WIN]);

  const noDefault = resolveOpencodeBinary({
    env: {},
    platform: "win32",
    config: {},
    resolveCommand: () => null,
    existsSync: () => false,
  });
  assert.equal(noDefault, null);

  // Non-win32 never uses the Windows default even if existsSync would say yes.
  let existsCalled = false;
  const nonWin = resolveOpencodeBinary({
    env: {},
    platform: "linux",
    config: {},
    resolveCommand: () => null,
    existsSync: () => {
      existsCalled = true;
      return true;
    },
  });
  assert.equal(nonWin, null);
  assert.equal(existsCalled, false);

  // A throwing resolveCommand is tolerated.
  const thrown = resolveOpencodeBinary({
    env: {},
    platform: "linux",
    config: {},
    resolveCommand: () => {
      throw new Error("where exploded");
    },
    existsSync: () => true,
  });
  assert.equal(thrown, null);

  // resolveCommand receives the command name and platform.
  const seen = [];
  resolveOpencodeBinary({
    env: {},
    platform: "linux",
    config: {},
    resolveCommand: (cmd, plat) => {
      seen.push(cmd, plat);
      return null;
    },
    existsSync: () => false,
  });
  assert.deepEqual(seen, ["opencode", "linux"]);
});

// ---------------------------------------------------------------------------
// 2. model resolution
// ---------------------------------------------------------------------------

test("resolveOpencodeModel: defaults, shorthand, provider+model, config override", () => {
  assert.equal(resolveOpencodeModel(), DEFAULT_OPENCODE_MODEL);
  assert.equal(resolveOpencodeModel({}, {}), DEFAULT_OPENCODE_MODEL);
  assert.equal(resolveOpencodeModel({ model: "anthropic/claude-sonnet" }), "anthropic/claude-sonnet");
  assert.equal(
    resolveOpencodeModel({ model: "deepseek-v4.1-flash" }),
    "opencode-go/deepseek-v4.1-flash",
  );
  assert.equal(
    resolveOpencodeModel({ model: "deepseek-v4.1-flash", provider: "openrouter" }),
    "openrouter/deepseek-v4.1-flash",
  );
  // A provider inside the shorthand wins over a separate provider argument.
  assert.equal(resolveOpencodeModel({ model: "a/b", provider: "c" }), "a/b");
  // Provider alone replaces the provider of the configured default model.
  assert.equal(
    resolveOpencodeModel({ provider: "acme" }, { workers: { opencode: { defaultModel: "custom/model-x" } } }),
    "acme/model-x",
  );
  const cfg = { workers: { opencode: { defaultModel: "custom/model-x" } } };
  assert.equal(resolveOpencodeModel({}, cfg), "custom/model-x");
  // Bare model id without provider uses the provider of the configured default.
  assert.equal(resolveOpencodeModel({ model: "plain" }, cfg), "custom/plain");
  assert.equal(resolveOpencodeModel({ model: "  " }, cfg), "custom/model-x");
  assert.equal(
    resolveOpencodeModel({}, { workers: { opencode: { defaultModel: "  " } } }),
    DEFAULT_OPENCODE_MODEL,
  );
  // Non-string model/provider inputs are ignored.
  assert.equal(resolveOpencodeModel({ model: 42, provider: 7 }, cfg), "custom/model-x");
});

// ---------------------------------------------------------------------------
// 3. argv construction
// ---------------------------------------------------------------------------

test("normalizeOpencodeFormat: json/raw/default/text/plain/unknown + config defaultFormat", () => {
  assert.equal(normalizeOpencodeFormat(undefined), "json");
  assert.equal(normalizeOpencodeFormat(""), "json");
  assert.equal(normalizeOpencodeFormat("json"), "json");
  assert.equal(normalizeOpencodeFormat("JSON"), "json");
  for (const f of ["raw", "default", "text", "plain", "RAW"]) {
    assert.equal(normalizeOpencodeFormat(f), "raw", `format=${f}`);
  }
  // Unknown values fall back to json in this implementation.
  assert.equal(normalizeOpencodeFormat("anything-else"), "json");
  assert.equal(normalizeOpencodeFormat("yaml"), "json");
  assert.equal(normalizeOpencodeFormat(undefined, { workers: { opencode: { defaultFormat: "raw" } } }), "raw");
  assert.equal(normalizeOpencodeFormat(undefined, { workers: { opencode: { defaultFormat: "default" } } }), "raw");
  assert.equal(normalizeOpencodeFormat("json", { workers: { opencode: { defaultFormat: "raw" } } }), "json");
  assert.equal(normalizeOpencodeFormat("raw", { workers: { opencode: { defaultFormat: "json" } } }), "raw");
  assert.equal(normalizeOpencodeFormat(undefined, { workers: { opencode: { defaultFormat: "bogus" } } }), "json");
});

test("buildOpencodeArgs: default run/format/model/--/prompt (prompt is passed through untrimmed)", () => {
  assert.deepEqual(buildOpencodeArgs({ prompt: "hello" }), [
    "run",
    "--format",
    "json",
    "--model",
    DEFAULT_OPENCODE_MODEL,
    "--",
    "hello",
  ]);
  assert.deepEqual(buildOpencodeArgs({ prompt: "  spaced  " }), [
    "run",
    "--format",
    "json",
    "--model",
    DEFAULT_OPENCODE_MODEL,
    "--",
    "  spaced  ",
  ]);
  assert.deepEqual(buildOpencodeArgs({}), [
    "run",
    "--format",
    "json",
    "--model",
    DEFAULT_OPENCODE_MODEL,
    "--",
    "",
  ]);
  // Non-string prompt becomes "".
  assert.equal(buildOpencodeArgs({ prompt: 42 }).at(-1), "");
});

test("buildOpencodeArgs: format normalization and config defaultFormat", () => {
  for (const format of ["raw", "default", "text", "plain", "RAW"]) {
    const argv = buildOpencodeArgs({ prompt: "hi", format });
    assert.deepEqual(argv.slice(0, 3), ["run", "--format", "default"], `format=${format}`);
    assert.equal(argv[argv.length - 2], "--");
  }
  // Unknown format keeps the json default in this implementation.
  assert.deepEqual(buildOpencodeArgs({ prompt: "hi", format: "unknown" }).slice(0, 3), [
    "run",
    "--format",
    "json",
  ]);
  const rawByCfg = buildOpencodeArgs({ prompt: "hi" }, { workers: { opencode: { defaultFormat: "raw" } } });
  assert.deepEqual(rawByCfg.slice(0, 3), ["run", "--format", "default"]);
  // Explicit json beats a raw config default.
  const jsonExplicit = buildOpencodeArgs(
    { prompt: "hi", format: "json" },
    { workers: { opencode: { defaultFormat: "raw" } } },
  );
  assert.deepEqual(jsonExplicit.slice(0, 3), ["run", "--format", "json"]);
  // No config at all still defaults to json.
  assert.deepEqual(buildOpencodeArgs({ prompt: "hi" }, {}).slice(0, 3), ["run", "--format", "json"]);
});

test("buildOpencodeArgs: variant / reasoningEffort / agent / agentPreset / config defaultAgent", () => {
  const withVariant = buildOpencodeArgs({ prompt: "hi", variant: "high" });
  assert.equal(withVariant[withVariant.indexOf("--variant") + 1], "high");

  const withEffort = buildOpencodeArgs({ prompt: "hi", reasoningEffort: "max" });
  assert.equal(withEffort[withEffort.indexOf("--variant") + 1], "max");

  const both = buildOpencodeArgs({ prompt: "hi", variant: "low", reasoningEffort: "high" });
  assert.equal(both[both.indexOf("--variant") + 1], "low");
  assert.equal(both.filter((a) => a === "--variant").length, 1);

  const withAgent = buildOpencodeArgs({ prompt: "hi", agent: "plan" });
  assert.equal(withAgent[withAgent.indexOf("--agent") + 1], "plan");

  const withPreset = buildOpencodeArgs({ prompt: "hi", agentPreset: "build" });
  assert.equal(withPreset[withPreset.indexOf("--agent") + 1], "build");

  const agentBoth = buildOpencodeArgs({ prompt: "hi", agent: "plan", agentPreset: "build" });
  assert.equal(agentBoth[agentBoth.indexOf("--agent") + 1], "plan");

  const cfgAgent = { workers: { opencode: { defaultAgent: "custom" } } };
  const fromCfg = buildOpencodeArgs({ prompt: "hi" }, cfgAgent);
  assert.equal(fromCfg[fromCfg.indexOf("--agent") + 1], "custom");
  const override = buildOpencodeArgs({ prompt: "hi", agent: "plan" }, cfgAgent);
  assert.equal(override[override.indexOf("--agent") + 1], "plan");

  const none = buildOpencodeArgs({ prompt: "hi", variant: "  ", agent: "  " });
  assert.equal(none.includes("--variant"), false);
  assert.equal(none.includes("--agent"), false);
});

test("buildOpencodeArgs: session / continue / fork (auto --continue) / title / files / thinking", () => {
  const withSession = buildOpencodeArgs({ prompt: "hi", sessionId: "ses_123" });
  assert.equal(withSession[withSession.indexOf("--session") + 1], "ses_123");
  assert.equal(withSession.includes("--continue"), false);
  assert.equal(withSession.includes("--fork"), false);
  assert.equal(buildOpencodeArgs({ prompt: "hi", sessionId: "  " }).includes("--session"), false);

  const cont = buildOpencodeArgs({ prompt: "hi", continueLast: true });
  assert.equal(cont.includes("--continue"), true);
  assert.equal(cont.includes("--session"), false);
  assert.equal(buildOpencodeArgs({ prompt: "hi", continue: true }).includes("--continue"), true);

  const forkAlone = buildOpencodeArgs({ prompt: "hi", fork: true });
  assert.equal(forkAlone.includes("--fork"), true);
  assert.equal(forkAlone.filter((a) => a === "--continue").length, 1);
  // --continue is placed before --fork.
  assert.ok(forkAlone.indexOf("--continue") < forkAlone.indexOf("--fork"));

  const forkWithSession = buildOpencodeArgs({ prompt: "hi", fork: true, sessionId: "ses_1" });
  assert.equal(forkWithSession.includes("--fork"), true);
  assert.equal(forkWithSession.includes("--continue"), false);
  assert.equal(forkWithSession[forkWithSession.indexOf("--session") + 1], "ses_1");

  const forkWithContinue = buildOpencodeArgs({ prompt: "hi", fork: true, continueLast: true });
  assert.equal(forkWithContinue.filter((a) => a === "--continue").length, 1);
  assert.equal(forkWithContinue.includes("--fork"), true);

  const titled = buildOpencodeArgs({ prompt: "hi", title: "  My Title  " });
  assert.equal(titled[titled.indexOf("--title") + 1], "My Title");

  const filesArray = buildOpencodeArgs({ prompt: "hi", files: ["a.txt", "  ", "C:\\dir with space\\b.md", 42] });
  assert.deepEqual(
    filesArray.filter((_, i) => filesArray[i - 1] === "--file"),
    ["a.txt", "C:\\dir with space\\b.md"],
  );
  assert.equal(filesArray.filter((a) => a === "--file").length, 2);

  const filesSingle = buildOpencodeArgs({ prompt: "hi", files: "one file.txt" });
  assert.equal(filesSingle[filesSingle.indexOf("--file") + 1], "one file.txt");
  assert.equal(buildOpencodeArgs({ prompt: "hi", files: "   " }).includes("--file"), false);
  assert.equal(buildOpencodeArgs({ prompt: "hi", files: [1, null, "x.txt"] }).filter((a) => a === "--file").length, 1);

  const thinking = buildOpencodeArgs({ prompt: "hi", thinking: true });
  assert.equal(thinking.includes("--thinking"), true);
  assert.equal(buildOpencodeArgs({ prompt: "hi", thinking: false }).includes("--thinking"), false);
  assert.equal(buildOpencodeArgs({ prompt: "hi", thinking: "yes" }).includes("--thinking"), false);

  // Only real 1.19.6 flags are emitted.
  const all = buildOpencodeArgs({
    prompt: "p",
    format: "json",
    variant: "high",
    agent: "build",
    sessionId: "ses_x",
    continueLast: true,
    fork: true,
    title: "t",
    files: ["f"],
    thinking: true,
  });
  const allowed = new Set([
    "run",
    "--format",
    "json",
    "--model",
    "--variant",
    "--agent",
    "--session",
    "--continue",
    "--fork",
    "--title",
    "--file",
    "--thinking",
    "--",
  ]);
  for (const token of all) {
    assert.ok(
      allowed.has(token) || !token.startsWith("--"),
      `unexpected flag-like token: ${token}`,
    );
  }
  assert.equal(all[0], "run");

  const prompt = 'quote " backslash \\ %PATH% ^ & ! | < > 中文 🙂';
  const argv = buildOpencodeArgs({ prompt, variant: "x", agent: "build", title: "t", files: ["f"], thinking: true });
  assert.equal(argv[0], "run");
  assert.equal(argv[argv.length - 2], "--");
  assert.equal(argv[argv.length - 1], prompt);
});

// ---------------------------------------------------------------------------
// 4. cmd fallback quoting / spawn spec safety
// ---------------------------------------------------------------------------

test("quoteCmdArg wraps, escapes double quotes/backslashes, rejects NUL/CR/LF", () => {
  assert.equal(quoteCmdArg("plain"), '"plain"');
  assert.equal(quoteCmdArg(""), '""');
  assert.equal(quoteCmdArg('a"b'), '"a\\"b"');
  assert.equal(quoteCmdArg("with space & %PATH% ^ !"), '"with space & %PATH% ^ !"');
  // Backslash before a quote and trailing backslashes are doubled per the MSVCRT convention.
  assert.equal(quoteCmdArg('say "hi"'), '"say \\"hi\\""');
  assert.equal(quoteCmdArg("C:\\dir\\"), '"C:\\dir\\\\"');
  for (const bad of ["line1\nline2", "line1\rline2", "nul\0byte"]) {
    assert.throws(
      () => quoteCmdArg(bad),
      (err) => err && err.code === "UNSAFE_CMD_ARGUMENT" && /control characters/.test(err.message),
    );
  }
});

test("buildOpencodeSpawnSpec: direct exe, stdin ignore, default env and explicit env preserved", () => {
  const argv = ["run", "--format", "json", "--model", DEFAULT_OPENCODE_MODEL, "--", "hi"];
  const spec = buildOpencodeSpawnSpec("C:\\bin\\opencode.exe", argv, {
    platform: "win32",
    env: { OPENCODE_DISABLE_MODELS_FETCH: "0", CUSTOM_FLAG: "keep" },
    cwd: "C:\\work",
  });
  assert.equal(spec.command, "C:\\bin\\opencode.exe");
  assert.deepEqual(spec.args, argv);
  assert.equal(spec.resolvedVia, "direct");
  assert.equal(spec.options.cwd, "C:\\work");
  assert.deepEqual(spec.options.stdio, ["ignore", "pipe", "pipe"]);
  assert.equal(spec.options.stdio[0], "ignore");
  assert.equal(spec.options.shell, false);
  assert.equal(spec.options.windowsVerbatimArguments, undefined);
  assert.equal(spec.options.env.OPENCODE_DISABLE_MODELS_FETCH, "0");
  assert.equal(spec.options.env.OPENCODE_DISABLE_AUTOUPDATE, "1");
  assert.equal(spec.options.env.CUSTOM_FLAG, "keep");

  // config.workers.opencode.env fills keys that are not already set; explicit env wins.
  const withCfgEnv = buildOpencodeSpawnSpec("C:\\bin\\opencode.exe", argv, {
    platform: "linux",
    env: { A: "1" },
    cwd: "C:\\work",
    config: { workers: { opencode: { env: { A: "2", EXTRA: "yes", OPENCODE_DISABLE_AUTOUPDATE: "0" } } } },
  });
  assert.equal(withCfgEnv.options.env.A, "1");
  assert.equal(withCfgEnv.options.env.EXTRA, "yes");
  assert.equal(withCfgEnv.options.env.OPENCODE_DISABLE_AUTOUPDATE, "1");

  // No env given -> defaults only (does not throw).
  const defaults = buildOpencodeSpawnSpec("C:\\bin\\opencode.exe", argv, { platform: "linux", cwd: "C:\\work" });
  assert.equal(defaults.options.env.OPENCODE_DISABLE_MODELS_FETCH, "1");
  assert.equal(defaults.options.env.OPENCODE_DISABLE_AUTOUPDATE, "1");

  // cwd falls back to process.cwd().
  const noCwd = buildOpencodeSpawnSpec("C:\\bin\\opencode.exe", argv, { platform: "linux", env: {} });
  assert.equal(noCwd.options.cwd, process.cwd());
});

test("buildOpencodeSpawnSpec: unresolved .cmd falls back to cmd.exe with verbatim args", () => {
  const bin = "C:\\tools with space\\opencode.cmd";
  const argv = ["run", "--title", 'say "hi"', "--", "hello world"];
  const spec = buildOpencodeSpawnSpec(bin, argv, {
    platform: "win32",
    env: { ComSpec: "C:\\Windows\\System32\\cmd.exe", PATH: "C:\\Windows" },
    cwd: "C:\\work",
    readFileSync: () => {
      throw new Error("ENOENT");
    },
    existsSync: () => false,
  });
  assert.equal(spec.command, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(spec.resolvedVia, "cmd-fallback");
  assert.equal(spec.args[0], "/d");
  assert.equal(spec.args[1], "/s");
  assert.equal(spec.args[2], "/c");
  const line = spec.args[3];
  assert.equal(
    line,
    `""${bin}" "run" "--title" "say \\"hi\\"" "--" "hello world""`,
  );
  assert.equal(spec.options.windowsVerbatimArguments, true);
  assert.equal(spec.options.shell, false);
  assert.deepEqual(spec.options.stdio, ["ignore", "pipe", "pipe"]);
  assert.equal(spec.options.cwd, "C:\\work");
  assert.equal(spec.options.env.ComSpec, "C:\\Windows\\System32\\cmd.exe");

  // A cmd that parses to no target also falls back.
  const spec2 = buildOpencodeSpawnSpec("C:\\no\\target.cmd", ["run", "--", "x"], {
    platform: "win32",
    env: {},
    cwd: "C:\\work",
    readFileSync: () => "@echo off\r\necho nothing here\r\n",
    existsSync: () => true,
  });
  assert.equal(spec2.command, "cmd.exe");
  assert.equal(spec2.resolvedVia, "cmd-fallback");
  assert.equal(spec2.options.windowsVerbatimArguments, true);
  assert.equal(spec2.args[3], '""C:\\no\\target.cmd" "run" "--" "x""');
});

test("buildOpencodeSpawnSpec: NUL/CR/LF arguments are rejected on the cmd fallback path", () => {
  for (const bad of ["a\nb", "a\rb", "a\0b"]) {
    assert.throws(
      () =>
        buildOpencodeSpawnSpec("C:\\no\\opencode.cmd", ["run", "--", bad], {
          platform: "win32",
          env: {},
          cwd: "C:\\work",
          readFileSync: () => "@echo off\r\necho nothing\r\n",
          existsSync: () => true,
        }),
      (err) => err && err.code === "UNSAFE_CMD_ARGUMENT",
    );
  }
});

// ---------------------------------------------------------------------------
// 5. shim resolution
// ---------------------------------------------------------------------------

function writeTwoLayerShimFixture(dir) {
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const exe = path.join(binDir, "fake tool.exe");
  fs.writeFileSync(exe, "");
  const inner = path.join(dir, "inner.cmd");
  fs.writeFileSync(
    inner,
    [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      '"%dp0%\\bin\\fake tool.exe"   %*',
      "",
    ].join("\r\n"),
  );
  const outer = path.join(dir, "outer.cmd");
  fs.writeFileSync(
    outer,
    [
      "@echo off",
      "setlocal",
      `set "XDG_CONFIG_HOME=${path.join(dir, "config")}"`,
      'set "OPENCODE_DISABLE_MODELS_FETCH=1"',
      `set "TEMP=${path.join(dir, "oc-tmp")}"`,
      'set "CUSTOM_NOISE=should_not_leak"',
      `call "${inner}" %*`,
      "exit /b %ERRORLEVEL%",
      "",
    ].join("\r\n"),
  );
  return { exe, inner, outer };
}

test("resolveWindowsCmdShim: two-layer fixture resolves exe and collects env", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-shim-"));
  try {
    const { exe, outer } = writeTwoLayerShimFixture(dir);
    const res = resolveWindowsCmdShim(outer, {
      platform: "win32",
      env: { TEMP: "C:\\orig\\tmp" },
      readFileSync: fs.readFileSync,
      existsSync: fs.existsSync,
    });
    assert.equal(res.resolved, true);
    assert.equal(res.command.toLowerCase(), exe.toLowerCase());
    assert.deepEqual(res.prefixArgs, []);
    assert.equal(res.env.XDG_CONFIG_HOME, path.join(dir, "config"));
    assert.equal(res.env.OPENCODE_DISABLE_MODELS_FETCH, "1");
    assert.equal(res.env.TEMP, path.join(dir, "oc-tmp"));
    // Internal batch helper var and non-whitelisted set values are not exported.
    assert.equal("dp0" in res.env, false);
    assert.equal("DP0" in res.env, false);
    assert.equal("CUSTOM_NOISE" in res.env, false);
    assert.equal(res.chain.length, 2);

    // buildOpencodeSpawnSpec uses the resolved exe directly and keeps argv verbatim.
    const argv = [
      "run",
      "--format",
      "json",
      "--model",
      DEFAULT_OPENCODE_MODEL,
      "--",
      'raw "quoted" %PATH% ^ & prompt',
    ];
    const spec = buildOpencodeSpawnSpec(outer, argv, {
      platform: "win32",
      env: { TEMP: "C:\\orig\\tmp", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      cwd: dir,
      readFileSync: fs.readFileSync,
      existsSync: fs.existsSync,
      config: { workers: { opencode: { env: { EXTRA_CFG: "yes" } } } },
    });
    assert.equal(spec.resolvedVia, "shim");
    assert.equal(spec.command.toLowerCase(), exe.toLowerCase());
    assert.deepEqual(spec.args, argv);
    assert.equal(spec.args[spec.args.length - 1], argv[argv.length - 1]);
    assert.equal(spec.options.windowsVerbatimArguments, undefined);
    assert.deepEqual(spec.options.stdio, ["ignore", "pipe", "pipe"]);
    assert.equal(spec.options.stdio[0], "ignore");
    assert.equal(spec.options.shell, false);
    assert.equal(spec.options.env.XDG_CONFIG_HOME, path.join(dir, "config"));
    assert.equal(spec.options.env.TEMP, path.join(dir, "oc-tmp"));
    assert.equal(spec.options.env.OPENCODE_DISABLE_MODELS_FETCH, "1");
    assert.equal(spec.options.env.OPENCODE_DISABLE_AUTOUPDATE, "1");
    assert.equal(spec.options.env.EXTRA_CFG, "yes");

    // A newline in the prompt is fine on the direct-exe path (argv-safe).
    const newlinePrompt = "line1\nline2";
    const specNl = buildOpencodeSpawnSpec(outer, ["run", "--", newlinePrompt], {
      platform: "win32",
      env: { TEMP: "C:\\orig\\tmp" },
      cwd: dir,
      readFileSync: fs.readFileSync,
      existsSync: fs.existsSync,
    });
    assert.equal(specNl.resolvedVia, "shim");
    assert.equal(specNl.command.toLowerCase(), exe.toLowerCase());
    assert.equal(specNl.args[specNl.args.length - 1], newlinePrompt);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveWindowsCmdShim: unresolved cases return resolved:false", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-shim-bad-"));
  try {
    const readOpts = { platform: "win32", env: {}, readFileSync: fs.readFileSync, existsSync: fs.existsSync };

    // Echo only: no invocation target.
    const plain = path.join(dir, "plain.cmd");
    fs.writeFileSync(plain, "@echo off\r\necho hello\r\n");
    const noTarget = resolveWindowsCmdShim(plain, readOpts);
    assert.equal(noTarget.resolved, false);
    assert.equal(noTarget.reason, "no_target");

    // Missing shim file (existsSync says no).
    const missing = resolveWindowsCmdShim(path.join(dir, "missing.cmd"), readOpts);
    assert.equal(missing.resolved, false);
    assert.equal(missing.reason, "not_found");

    // Read failure while existsSync says yes.
    const readFail = resolveWindowsCmdShim(path.join(dir, "unreadable.cmd"), {
      ...readOpts,
      existsSync: () => true,
      readFileSync: () => {
        throw new Error("EACCES");
      },
    });
    assert.equal(readFail.resolved, false);
    assert.equal(readFail.reason, "read_failed");

    // Empty path.
    assert.equal(resolveWindowsCmdShim("", readOpts).reason, "empty_path");

    // Cycle a.cmd <-> b.cmd.
    const a = path.join(dir, "a.cmd");
    const b = path.join(dir, "b.cmd");
    fs.writeFileSync(a, `call "${b}" %*\r\n`);
    fs.writeFileSync(b, `call "${a}" %*\r\n`);
    const cycle = resolveWindowsCmdShim(a, readOpts);
    assert.equal(cycle.resolved, false);
    assert.equal(cycle.reason, "cycle");

    // Depth beyond 5 nested .cmd layers: d0 -> d1 -> ... -> d6 (depth 6).
    const deepExe = path.join(dir, "deep.exe");
    fs.writeFileSync(deepExe, "");
    fs.writeFileSync(path.join(dir, "d6.cmd"), `call "${deepExe}" %*\r\n`);
    for (let i = 5; i >= 0; i--) {
      fs.writeFileSync(path.join(dir, `d${i}.cmd`), `call "${path.join(dir, `d${i + 1}.cmd`)}" %*\r\n`);
    }
    const deep = resolveWindowsCmdShim(path.join(dir, "d0.cmd"), readOpts);
    assert.equal(deep.resolved, false);
    assert.equal(deep.reason, "max_depth");

    // Five nested layers still resolve.
    const d2 = resolveWindowsCmdShim(path.join(dir, "d2.cmd"), readOpts);
    assert.equal(d2.resolved, true);
    assert.equal(d2.command.toLowerCase(), deepExe.toLowerCase());

    // Env filtering: unresolved %VAR% values and non-whitelisted names are skipped;
    // whitelisted literal values are kept.
    const envShim = path.join(dir, "env.cmd");
    fs.writeFileSync(
      envShim,
      [
        "@echo off",
        'set "UNRESOLVED=%NO_SUCH_VAR_XYZ%\\thing"',
        'set "GOOD_NAME=ok"',
        'set "XDG_CACHE_HOME=C:\\cache"',
        `call "${deepExe}" %*`,
        "",
      ].join("\r\n"),
    );
    const envRes = resolveWindowsCmdShim(envShim, readOpts);
    assert.equal(envRes.resolved, true);
    assert.equal(envRes.env.XDG_CACHE_HOME, "C:\\cache");
    assert.equal("UNRESOLVED" in envRes.env, false);
    assert.equal("GOOD_NAME" in envRes.env, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("real OpenCode Windows shim resolves to the bundled exe (when present)", (t) => {
  if (process.platform !== "win32" || !fs.existsSync(DEFAULT_OPENCODE_BIN_WIN)) {
    t.skip("Default OpenCode shim not present on this machine");
    return;
  }
  const res = resolveWindowsCmdShim(DEFAULT_OPENCODE_BIN_WIN, {
    platform: "win32",
    env: {},
    readFileSync: fs.readFileSync,
    existsSync: fs.existsSync,
  });
  assert.equal(res.resolved, true);
  assert.match(res.command, /opencode\.exe$/i);
  assert.equal(res.env.XDG_CONFIG_HOME, "D:\\Tools\\opencode\\config");
  assert.equal(res.env.XDG_DATA_HOME, "D:\\Tools\\opencode\\data");
  assert.equal(res.env.OPENCODE_DISABLE_MODELS_FETCH, "1");
  assert.equal(res.env.OPENCODE_DISABLE_AUTOUPDATE, "1");
  assert.equal(res.env.TEMP, "D:\\Tools\\opencode\\tmp");

  const spec = buildOpencodeSpawnSpec(DEFAULT_OPENCODE_BIN_WIN, ["--version"], {
    platform: "win32",
    env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    cwd: os.tmpdir(),
  });
  assert.equal(spec.resolvedVia, "shim");
  assert.match(spec.command, /opencode\.exe$/i);
  assert.deepEqual(spec.args, ["--version"]);
  assert.equal(spec.options.windowsVerbatimArguments, undefined);
  assert.deepEqual(spec.options.stdio, ["ignore", "pipe", "pipe"]);
});

// ---------------------------------------------------------------------------
// 6. send / status lifecycle with fake child
// ---------------------------------------------------------------------------

test("send: returns running job, parses streamed NDJSON (multi-byte safe), close(0) -> idle", async () => {
  const h = makeHarness();
  const sent = await h.adapter.send({ prompt: "say hi", cwd: "C:\\work" });
  assert.equal(sent.ok, true);
  assert.equal(sent.sent, true);
  assert.equal(sent.jobId, "opencode_1");
  assert.equal(sent.state, "running");
  assert.equal(sent.cwd, "C:\\work");
  assert.equal(sent.model, DEFAULT_OPENCODE_MODEL);
  assert.equal(sent.format, "json");
  assert.equal(sent.sessionId, null);
  assert.equal(sent.timeoutMs, DEFAULT_OPENCODE_TIMEOUT_MS);
  assert.equal(h.spawnCalls.length, 1);

  const call = h.spawnCalls[0];
  assert.equal(call.command, "C:\\fake\\opencode.exe");
  assert.deepEqual(call.args, [
    "run",
    "--format",
    "json",
    "--model",
    DEFAULT_OPENCODE_MODEL,
    "--",
    "say hi",
  ]);
  assert.equal(call.options.cwd, "C:\\work");
  assert.deepEqual(call.options.stdio, ["ignore", "pipe", "pipe"]);
  assert.equal(call.options.stdio[0], "ignore");
  assert.equal(call.options.shell, false);
  assert.equal(call.options.env.OPENCODE_DISABLE_MODELS_FETCH, "1");
  assert.equal(call.options.env.OPENCODE_DISABLE_AUTOUPDATE, "1");

  const events = [
    { type: "step_start", sessionID: "ses_1", part: { type: "step-start" } },
    { type: "text", sessionID: "ses_1", part: { type: "text", messageID: "msg_1", text: "中文🙂结束" } },
    {
      type: "tool_use",
      sessionID: "ses_1",
      part: {
        type: "tool",
        tool: "bash",
        state: { status: "running", input: { command: "ls -la" } },
      },
    },
    {
      type: "tool_use",
      sessionID: "ses_1",
      part: {
        type: "tool",
        tool: "bash",
        state: { status: "completed", title: "List files" },
      },
    },
    {
      type: "step_finish",
      sessionID: "ses_1",
      part: {
        reason: "stop",
        tokens: { total: 12, input: 3, output: 2, reasoning: 1, cache: { write: 2, read: 4 } },
        cost: 0.0012,
      },
    },
  ];
  const full = events.map((e) => JSON.stringify(e)).join("\r\n") + "\r\n";

  // Feed in 7-byte chunks: splits UTF-8 multi-byte sequences across chunks.
  const buf = Buffer.from(full, "utf8");
  for (let i = 0; i < buf.length; i += 7) {
    h.child.stdout.emit("data", buf.subarray(i, Math.min(buf.length, i + 7)));
  }
  // stderr with a multi-byte character split across chunks.
  const warnBytes = Buffer.from("警告🙂\n", "utf8");
  h.child.stderr.emit("data", warnBytes.subarray(0, 2));
  h.child.stderr.emit("data", warnBytes.subarray(2));

  const running = await h.adapter.status();
  assert.equal(running.worker, "opencode");
  assert.equal(running.available, true);
  assert.equal(running.binary, "C:\\fake\\opencode.exe");
  assert.equal(running.defaultModel, DEFAULT_OPENCODE_MODEL);
  assert.equal(running.jobId, "opencode_1");
  assert.equal(running.state, "running");
  assert.equal(running.sessionId, "ses_1");
  assert.equal(running.cwd, "C:\\work");
  assert.equal(running.model, DEFAULT_OPENCODE_MODEL);
  assert.equal(running.format, "json");
  assert.equal(running.agent, "");
  assert.equal(running.startedAt, "2027-01-01T00:00:00.000Z");
  assert.equal(running.finishedAt, null);
  assert.equal(running.exitCode, null);
  assert.equal(running.timedOut, false);
  assert.equal(running.aborted, false);
  assert.equal(running.reply, "中文🙂结束");
  assert.equal(running.lastReply.text, "中文🙂结束");
  assert.equal(running.stdoutTail.includes("\uFFFD"), false);
  assert.equal(running.stdoutTail.includes("中文🙂结束"), true);
  assert.deepEqual(running.usage, {
    input: 3,
    output: 2,
    reasoning: 1,
    cacheRead: 4,
    cacheWrite: 2,
    total: 12,
  });
  assert.equal(running.cost, 0.0012);
  // Tool events are appended in order (no callID dedupe in this implementation).
  assert.deepEqual(running.tools, [
    { name: "bash", status: "running", summary: "ls -la" },
    { name: "bash", status: "completed", summary: "List files" },
  ]);
  assert.equal(running.events, 5);
  assert.equal(running.stderrTail.includes("\uFFFD"), false);
  assert.ok(running.stderrTail.includes("警告🙂"));

  h.advanceClock(1500);
  h.child.emit("close", 0, null);
  const done = await h.adapter.status({ jobId: "opencode_1" });
  assert.equal(done.state, "idle");
  assert.equal(done.exitCode, 0);
  assert.equal(done.finishedAt, "2027-01-01T00:00:01.500Z");
  assert.equal(done.reply, "中文🙂结束");
  assert.equal(done.sessionId, "ses_1");
  assert.equal(done.stderrTail.includes("\uFFFD"), false);
  assert.ok(done.stderrTail.includes("警告🙂"));
  assert.equal(h.timer.pending().size, 0);
});

test("send: nonzero exit code -> error; status by sessionId finds the job; stderr tail kept", async () => {
  const h = makeHarness();
  const sent = await h.adapter.send({ prompt: "do work" });
  const textEvent = {
    type: "text",
    sessionID: "ses_find",
    part: { type: "text", messageID: "m1", text: "partial" },
  };
  h.child.stdout.emit("data", Buffer.from(JSON.stringify(textEvent) + "\n"));
  h.child.stderr.emit("data", Buffer.from("some warning\n"));
  const mid = await h.adapter.status({ sessionId: "ses_find" });
  assert.equal(mid.jobId, sent.jobId);
  assert.equal(mid.state, "running");
  assert.equal(mid.reply, "partial");

  h.child.emit("close", 3, null);
  const done = await h.adapter.status({ sessionId: "ses_find" });
  assert.equal(done.state, "error");
  assert.equal(done.exitCode, 3);
  assert.equal(done.reply, "partial");
  assert.ok(done.stderrTail.includes("some warning"));
  assert.equal(h.timer.pending().size, 0);
});

test("send: child error event -> state error, later close(0) does not overwrite", async () => {
  const h = makeHarness();
  const sent = await h.adapter.send({ prompt: "x" });
  h.child.emit("error", new Error("spawn EACCES"));
  const s1 = await h.adapter.status({ jobId: sent.jobId });
  assert.equal(s1.state, "error");
  assert.ok(s1.stderrTail.includes("spawn EACCES"));
  assert.equal(s1.finishedAt, "2027-01-01T00:00:00.000Z");
  h.child.emit("close", 0, null);
  const s2 = await h.adapter.status({ jobId: sent.jobId });
  assert.equal(s2.state, "error");
  assert.equal(s2.exitCode, 0);
});

test("send: synchronous spawn throw -> spawn_failed and error job", async () => {
  const h = makeHarness({
    deps: {
      spawn: () => {
        throw new Error("boom spawn");
      },
    },
  });
  const res = await h.adapter.send({ prompt: "x" });
  assert.equal(res.worker, "opencode");
  assert.equal(res.ok, false);
  assert.equal(res.reason, "spawn_failed");
  assert.ok(res.error.includes("boom spawn"));
  assert.equal(res.jobId, "opencode_1");
  assert.equal(h.timer.pending().size, 0);
  const snap = await h.adapter.status({ jobId: res.jobId });
  assert.equal(snap.state, "error");
  assert.equal(snap.exitCode, null);
  assert.ok(snap.stderrTail.includes("boom spawn"));
  assert.equal(snap.finishedAt, "2027-01-01T00:00:00.000Z");
});

test("send: NUL/newline prompt on cmd fallback is refused as invalid_argument (no job, no spawn)", async () => {
  const h = makeHarness({
    deps: {
      platform: "win32",
      env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      findBinary: () => "C:\\no\\opencode.cmd",
      readFileSync: () => "@echo off\r\necho nothing\r\n",
      existsSync: () => true,
    },
  });
  const res = await h.adapter.send({ prompt: "line1\nline2", dryRun: true });
  assert.equal(res.worker, "opencode");
  assert.equal(res.ok, false);
  assert.equal(res.reason, "invalid_argument");
  assert.match(res.error, /control characters/);
  assert.equal(h.spawnCalls.length, 0);
  const st = await h.adapter.status();
  assert.equal(st.jobCount, 0);
  assert.equal(st.lastJob, null);

  const nul = await h.adapter.send({ prompt: "a\0b" });
  assert.equal(nul.ok, false);
  assert.equal(nul.reason, "invalid_argument");
  assert.match(nul.error, /control characters/);
  assert.equal(h.spawnCalls.length, 0);
  assert.equal((await h.adapter.status()).jobCount, 0);
});

test("send: raw format plain stdout is kept in stdoutTail; NDJSON reply stays empty", async () => {
  const h = makeHarness();
  const sent = await h.adapter.send({ prompt: "plain please", format: "raw" });
  assert.equal(sent.format, "raw");
  const call = h.spawnCalls[0];
  assert.deepEqual(call.args.slice(0, 3), ["run", "--format", "default"]);
  h.child.stdout.emit("data", Buffer.from("plain answer text\nsecond line\n"));
  h.child.emit("close", 0, null);
  const s = await h.adapter.status({ jobId: sent.jobId });
  assert.equal(s.state, "idle");
  assert.equal(s.format, "raw");
  assert.equal(s.reply, "");
  assert.equal(s.lastReply.text, "");
  assert.ok(s.stdoutTail.includes("plain answer text"));
  assert.equal(s.events, 0);
});

test("status: no jobs / unknown jobId / unknown sessionId -> idle snapshot with lastJob null", async () => {
  const h = makeHarness();
  const empty = await h.adapter.status();
  assert.equal(empty.worker, "opencode");
  assert.equal(empty.available, true);
  assert.equal(empty.binary, "C:\\fake\\opencode.exe");
  assert.equal(empty.defaultModel, DEFAULT_OPENCODE_MODEL);
  assert.equal(empty.state, "idle");
  assert.equal(empty.jobCount, 0);
  assert.equal(empty.lastJob, null);
  assert.equal(empty.jobId, undefined);

  await h.adapter.send({ prompt: "one" });
  const unknownJob = await h.adapter.status({ jobId: "opencode_999" });
  assert.equal(unknownJob.jobId, undefined);
  assert.equal(unknownJob.state, "idle");
  assert.equal(unknownJob.jobCount, 1);
  assert.equal(unknownJob.lastJob, null);

  const unknownSid = await h.adapter.status({ sessionId: "ses_nope" });
  assert.equal(unknownSid.jobId, undefined);
  assert.equal(unknownSid.lastJob, null);

  // No selector -> the latest job.
  const latest = await h.adapter.status();
  assert.equal(latest.jobId, "opencode_1");
  assert.equal(latest.state, "running");
  assert.equal(latest.timeoutMs, 1800000);
  assert.equal(latest.idleTimeoutMs, 300000);
  assert.equal(latest.maxTimeoutMs, 3600000);
  assert.equal(latest.timeoutReason, null);
  assert.equal(latest.timeoutExtensions, 0);
});

// ---------------------------------------------------------------------------
// 7. parseOpencodeJsonEvents
// ---------------------------------------------------------------------------

test("parseOpencodeJsonEvents: empty / whitespace input", () => {
  for (const input of ["", "   \r\n \n\t", undefined, null]) {
    const p = parseOpencodeJsonEvents(input);
    assert.equal(p.sessionId, null);
    assert.equal(p.reply, "");
    assert.deepEqual(p.textParts, []);
    assert.equal(p.events, 0);
    assert.deepEqual(p.errors, []);
    assert.deepEqual(p.nonJson, []);
    assert.deepEqual(p.tools, []);
    assert.equal(p.cost, 0);
    assert.deepEqual(p.usage, { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
  }
});

test("parseOpencodeJsonEvents: last text group wins; no messageID joins all texts; reasoning excluded", () => {
  const events = [
    { type: "step_start", sessionID: "ses_a", part: { type: "step-start" } },
    { type: "text", sessionID: "ses_a", part: { type: "text", messageID: "msg_1", text: "old-1" } },
    { type: "text", sessionID: "ses_a", part: { type: "text", messageID: "msg_1", text: "old-2" } },
    { type: "text", sessionID: "ses_a", part: { type: "text", messageID: "msg_2", text: "new-a" } },
    { type: "text", sessionID: "ses_a", part: { type: "text", messageID: "msg_2", text: "new-b" } },
    { type: "reasoning", sessionID: "ses_a", part: { type: "reasoning", text: "hidden thought" } },
    { type: "text", sessionID: "ses_a", part: { type: "text", messageID: "msg_2", text: "" } },
  ].map((e) => JSON.stringify(e));
  const parsed = parseOpencodeJsonEvents(events.join("\r\n") + "\r\n");
  assert.equal(parsed.sessionId, "ses_a");
  assert.equal(parsed.reply, "new-a\nnew-b");
  assert.deepEqual(parsed.textParts, ["old-1", "old-2", "new-a", "new-b"]);
  assert.equal(parsed.events, 7);

  const noIds = [
    { type: "text", sessionID: "ses_b", part: { type: "text", text: "one" } },
    { type: "text", sessionID: "ses_b", part: { type: "text", text: "two" } },
    { type: "text", sessionID: "ses_b", part: { type: "text", text: "three" } },
  ].map((e) => JSON.stringify(e));
  const joined = parseOpencodeJsonEvents(noIds.join("\n"));
  assert.equal(joined.reply, "one\ntwo\nthree");
  assert.equal(joined.sessionId, "ses_b");

  // Event-level text fallback (no part).
  const flat = parseOpencodeJsonEvents(JSON.stringify({ type: "text", sessionID: "ses_c", text: "flat" }));
  assert.equal(flat.reply, "flat");

  // sessionID is the last non-empty one seen.
  const twoSessions = parseOpencodeJsonEvents(
    [
      JSON.stringify({ type: "step_start", sessionID: "ses_first" }),
      JSON.stringify({ type: "step_start", sessionID: "" }),
    ].join("\n"),
  );
  assert.equal(twoSessions.sessionId, "ses_first");
});

test("parseOpencodeJsonEvents: usage and cost accumulate on step_finish, total falls back to input+output+reasoning", () => {
  const lines = [
    {
      type: "step_finish",
      sessionID: "ses_u",
      part: {
        reason: "tool-calls",
        tokens: { total: 100, input: 10, output: 5, reasoning: 2, cache: { read: 80, write: 3 } },
        cost: 0.001,
      },
    },
    {
      type: "step_finish",
      sessionID: "ses_u",
      part: {
        reason: "stop",
        tokens: { total: 50, input: 4, output: 6, reasoning: 0, cache: { read: 40, write: 0 } },
        cost: 0.0005,
      },
    },
    // Not a step_finish: its tokens/cost are not counted.
    { type: "step_start", sessionID: "ses_u", part: { tokens: { input: 999, output: 999 }, cost: 9 } },
  ].map((e) => JSON.stringify(e));
  const parsed = parseOpencodeJsonEvents(lines.join("\n"));
  assert.deepEqual(parsed.usage, {
    input: 14,
    output: 11,
    reasoning: 2,
    cacheRead: 120,
    cacheWrite: 3,
    total: 150,
  });
  assert.ok(Math.abs(parsed.cost - 0.0015) < 1e-12);

  // Missing total: fallback is input + output + reasoning (cache excluded).
  const noTotal = parseOpencodeJsonEvents(
    JSON.stringify({
      type: "step_finish",
      part: { tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } } },
    }),
  );
  assert.equal(noTotal.usage.total, 6);
  assert.equal(noTotal.usage.cacheRead, 4);
  assert.equal(noTotal.usage.cacheWrite, 5);

  // Top-level tokens/cost on a step_finish event are also accepted.
  const topLevel = parseOpencodeJsonEvents(
    JSON.stringify({ type: "step_finish", tokens: { input: 1, output: 2 }, cost: 0.25 }),
  );
  assert.equal(topLevel.usage.input, 1);
  assert.equal(topLevel.usage.output, 2);
  assert.equal(topLevel.usage.total, 3);
  assert.equal(topLevel.cost, 0.25);

  // part.type "step-finish" counts too.
  const kebab = parseOpencodeJsonEvents(
    JSON.stringify({ type: "event", part: { type: "step-finish", tokens: { input: 5, output: 1, total: 6 } } }),
  );
  assert.equal(kebab.usage.total, 6);
  assert.equal(kebab.usage.input, 5);
});

test("parseOpencodeJsonEvents: noise, truncated lines and non-object JSON go to nonJson; errors collected", () => {
  const out = [
    "noise line",
    "",
    "   ",
    '{"type":"text","part":',
    "123",
    "[1,2,3]",
    '"just a string"',
    '{"type":"error","error":{"data":{"message":"rate limited"}}}',
    '{"type":"error","message":"plain failure"}',
    '{"type":"session.error","error":{"message":"session broke"}}',
    '{"type":"text","sessionID":"ses_err","part":{"type":"text","text":"ok"}}',
  ].join("\r\n");
  const parsed = parseOpencodeJsonEvents(out);
  assert.deepEqual(parsed.nonJson, ['noise line', '{"type":"text","part":', "123", "[1,2,3]", '"just a string"']);
  assert.deepEqual(parsed.errors, ["rate limited", "plain failure", "session broke"]);
  assert.equal(parsed.reply, "ok");
  assert.equal(parsed.sessionId, "ses_err");
  assert.equal(parsed.events, 4);

  // Fallback when the error object has no message/data: err.name, then JSON.
  const unknown = parseOpencodeJsonEvents('{"type":"error","error":{"name":"UnknownError"}}\n');
  assert.deepEqual(unknown.errors, ["UnknownError"]);
  const fallbackJson = parseOpencodeJsonEvents('{"type":"error","error":{"code":42}}\n');
  assert.deepEqual(fallbackJson.errors, ['{"code":42}']);
  const stringErr = parseOpencodeJsonEvents('{"type":"error","error":"plain string error"}\n');
  assert.deepEqual(stringErr.errors, ["plain string error"]);

  // Partial trailing JSON without newline is tolerated.
  const partial = parseOpencodeJsonEvents('{"type":"step_start","sessionID":"ses_p"}\n{"type":"text","part":');
  assert.equal(partial.sessionId, "ses_p");
  assert.equal(partial.events, 1);
  assert.equal(partial.nonJson.length, 1);
});

test("parseOpencodeJsonEvents: tool event variants are normalized into tools[]", () => {
  const lines = [
    JSON.stringify({
      type: "tool",
      sessionID: "ses_t",
      part: { type: "tool", tool: "read", state: { status: "running", title: "Read file" } },
    }),
    JSON.stringify({
      type: "tool_use",
      sessionID: "ses_t",
      part: {
        type: "tool-invocation",
        tool: "bash",
        status: "pending",
        state: { input: { command: ["git", "status"] } },
      },
    }),
    JSON.stringify({
      type: "tool-call",
      sessionID: "ses_t",
      tool: "glob",
      part: { name: "glob", state: { status: "completed", input: { description: "Find files" } } },
    }),
    JSON.stringify({
      type: "text",
      part: { type: "tool-invocation", name: "grep", state: { status: "error", input: { command: "grep -r x" } } },
    }),
    JSON.stringify({ type: "tool", part: { type: "tool", name: "bare" } }),
    JSON.stringify({
      type: "tool_use",
      part: { type: "tool", tool: "edit", state: { status: "completed", input: { filePath: "src/a.js" } } },
    }),
  ];
  const parsed = parseOpencodeJsonEvents(lines.join("\n"));
  assert.deepEqual(parsed.tools, [
    { name: "read", status: "running", summary: "Read file" },
    // Array commands are not joined; no summary is produced here.
    { name: "bash", status: "pending", summary: "" },
    { name: "glob", status: "completed", summary: "Find files" },
    { name: "grep", status: "error", summary: "grep -r x" },
    { name: "bare", status: "", summary: "" },
    { name: "edit", status: "completed", summary: "src/a.js" },
  ]);
  // Tool events never leak into reply/textParts.
  assert.equal(parsed.reply, "");
  assert.deepEqual(parsed.textParts, []);

  // Events with neither name nor summary are not added to tools.
  const nameless = parseOpencodeJsonEvents(JSON.stringify({ type: "tool", part: { type: "tool" } }));
  assert.deepEqual(nameless.tools, []);

  // Long summaries are capped at 200 chars.
  const long = parseOpencodeJsonEvents(
    JSON.stringify({ type: "tool", part: { type: "tool", tool: "x", state: { title: "y".repeat(500) } } }),
  );
  assert.equal(long.tools[0].summary.length, 200);
});

// ---------------------------------------------------------------------------
// 8. timeout
// ---------------------------------------------------------------------------

test("timeout: default/config/arg precedence; fires state=timeout, kills tree, close cannot overwrite", async () => {
  // default timeout (config without timeoutMs)
  const hDefault = makeHarness({ config: { workers: { opencode: { bin: "C:\\fake\\opencode.exe" } } } });
  await hDefault.adapter.send({ prompt: "x" });
  let entries = [...hDefault.timer.pending().values()];
  assert.equal(entries.length, 1);
  assert.equal(entries[0].ms, DEFAULT_OPENCODE_TIMEOUT_MS);
  // default format is json even without config defaultFormat
  assert.equal(hDefault.spawnCalls[0].args[1], "--format");
  assert.equal(hDefault.spawnCalls[0].args[2], "json");

  // config timeoutMs
  const hCfg = makeHarness({ config: defaultTestConfig({ timeoutMs: 777 }) });
  const cfgSent = await hCfg.adapter.send({ prompt: "x" });
  assert.equal(cfgSent.timeoutMs, 777);
  entries = [...hCfg.timer.pending().values()];
  assert.equal(entries[0].ms, 777);

  // args.timeoutMs wins
  const hArg = makeHarness({ config: defaultTestConfig({ timeoutMs: 777 }) });
  const sent = await hArg.adapter.send({ prompt: "x", timeoutMs: 5000 });
  assert.equal(sent.timeoutMs, 5000);
  entries = [...hArg.timer.pending().values()];
  assert.equal(entries[0].ms, 5000);

  // No progress for idleTimeoutMs (default 300000): fire the timer and kill.
  hArg.advanceClock(300000);
  hArg.timer.fireAll();
  assert.equal(hArg.killTreeCalls.length, 1);
  assert.equal(hArg.killTreeCalls[0].child, hArg.child);
  assert.equal(hArg.killTreeCalls[0].pid, 4242);
  const s1 = await hArg.adapter.status();
  assert.equal(s1.state, "timeout");
  assert.equal(s1.timedOut, true);
  assert.equal(s1.aborted, false);
  assert.equal(s1.exitCode, null);
  assert.equal(s1.timeoutReason, "stalled_no_progress");
  assert.equal(s1.finishedAt, "2027-01-01T00:05:00.000Z");
  assert.equal(hArg.timer.pending().size, 0);

  // A later close must not reset the state.
  hArg.child.emit("close", 0, null);
  const s2 = await hArg.adapter.status();
  assert.equal(s2.state, "timeout");
  assert.equal(s2.timedOut, true);
  assert.equal(s2.exitCode, 0);
  assert.equal(s2.finishedAt, "2027-01-01T00:05:00.000Z");

  // Nested timer callbacks fired after abort/timeout are no-ops.
  const firedBefore = hArg.killTreeCalls.length;
  hArg.timer.fireAll();
  assert.equal(hArg.killTreeCalls.length, firedBefore);
});

test("timeout kill without injected killTree falls back to child.kill('SIGTERM')", async () => {
  for (const platform of ["win32", "linux"]) {
    const h = makeHarness({
      deps: {
        platform,
        killTree: undefined,
        findBinary: () => "C:\\fake\\opencode.exe",
      },
    });
    await h.adapter.send({ prompt: "x" });
    h.advanceClock(300000);
    h.timer.fireAll();
    assert.deepEqual(h.child.killCalls, ["SIGTERM"], `platform=${platform}`);
    assert.equal((await h.adapter.status()).state, "timeout");
  }
});

test("timeout: active output past initial timeoutMs extends the deadline and completes without kill", async () => {
  const h = makeHarness({
    config: defaultTestConfig({ timeoutMs: 1000, idleTimeoutMs: 500, maxTimeoutMs: 5000 }),
  });
  const sent = await h.adapter.send({ prompt: "long active task" });
  let entries = [...h.timer.pending().values()];
  assert.equal(entries.length, 1);
  assert.equal(entries[0].ms, 1000);

  // Produce output just before and around the initial deadline; never idle > 500ms.
  h.advanceClock(600);
  h.child.stdout.emit("data", Buffer.from('{"type":"text","part":{"type":"text","text":"working"}}\n'));
  h.advanceClock(500); // t=1100, idle=500? make progress right at deadline
  h.child.stderr.emit("data", Buffer.from("progress\n"));
  h.advanceClock(100); // t=1200, idle=100 < idleTimeoutMs, elapsed 1200 < max 5000
  h.timer.fireAll();

  assert.equal(h.killTreeCalls.length, 0, "active job must not be killed at initial timeout");
  const s1 = await h.adapter.status({ jobId: sent.jobId });
  assert.equal(s1.state, "running");
  assert.equal(s1.timeoutExtensions, 1);
  assert.equal(s1.timedOut, false);
  assert.equal(s1.timeoutReason, null);
  entries = [...h.timer.pending().values()];
  assert.equal(entries.length, 1);
  assert.equal(entries[0].ms, 500);

  // More progress, another deadline -> another extension.
  h.advanceClock(400);
  h.child.stdout.emit("data", Buffer.from('{"type":"tool-call","part":{"type":"tool","tool":"bash","state":{"status":"running"}}}\n'));
  h.advanceClock(200);
  h.timer.fireAll();
  assert.equal(h.killTreeCalls.length, 0);
  const s2 = await h.adapter.status({ jobId: sent.jobId });
  assert.equal(s2.state, "running");
  assert.equal(s2.timeoutExtensions, 2);

  // Eventually finishes on its own.
  h.child.emit("close", 0, null);
  const s3 = await h.adapter.status({ jobId: sent.jobId });
  assert.equal(s3.state, "idle");
  assert.equal(s3.timedOut, false);
  assert.equal(s3.timeoutExtensions, 2);
  assert.equal(h.killTreeCalls.length, 0);
});

test("timeout: stalled child with no output is killed after idleTimeoutMs with timeoutReason=stalled_no_progress", async () => {
  const h = makeHarness({
    config: defaultTestConfig({ timeoutMs: 1000, idleTimeoutMs: 500, maxTimeoutMs: 5000 }),
  });
  const sent = await h.adapter.send({ prompt: "hang silently" });
  h.advanceClock(600); // no progress for 600 >= idle 500, elapsed 600 < max 5000
  h.timer.fireAll();

  assert.equal(h.killTreeCalls.length, 1);
  assert.equal(h.killTreeCalls[0].child, h.child);
  const s = await h.adapter.status({ jobId: sent.jobId });
  assert.equal(s.state, "timeout");
  assert.equal(s.timedOut, true);
  assert.equal(s.timeoutReason, "stalled_no_progress");
  assert.equal(s.timeoutExtensions, 0);
  assert.equal(s.lastProgressAt, "2027-01-01T00:00:00.000Z");
  assert.equal(h.timer.pending().size, 0);
});

test("timeout: continuously active child hitting maxTimeoutMs is killed with timeoutReason=hard_ceiling_reached", async () => {
  const h = makeHarness({
    config: defaultTestConfig({ timeoutMs: 1000, idleTimeoutMs: 500, maxTimeoutMs: 3000 }),
  });
  const sent = await h.adapter.send({ prompt: "busy forever" });

  let extensions = 0;
  for (let i = 0; i < 20; i += 1) {
    const entries = [...h.timer.pending().values()];
    if (entries.length === 0) break;
    const due = entries[0].ms;
    const step = Math.max(0, due - 100);
    h.advanceClock(step);
    h.child.stdout.emit("data", Buffer.from('{"type":"text","part":{"type":"text","text":"tick"}}\n'));
    h.advanceClock(Math.max(0, due - step));
    h.timer.fireAll();
    const st = await h.adapter.status({ jobId: sent.jobId });
    if (st.state !== "running") break;
    extensions += 1;
  }

  assert.ok(extensions >= 1, "should have extended at least once while active");
  assert.equal(h.killTreeCalls.length, 1);
  const s = await h.adapter.status({ jobId: sent.jobId });
  assert.equal(s.state, "timeout");
  assert.equal(s.timedOut, true);
  assert.equal(s.timeoutReason, "hard_ceiling_reached");
  assert.equal(s.timeoutExtensions, extensions);
  assert.equal(s.lastProgressAt, "2027-01-01T00:00:02.900Z");
  assert.equal(h.timer.pending().size, 0);
});

// ---------------------------------------------------------------------------
// 9. abort / close
// ---------------------------------------------------------------------------

test("abort: running job by jobId -> aborted; close does not overwrite; timer cleared", async () => {
  const h = makeHarness();
  const sent = await h.adapter.send({ prompt: "long task" });
  const textEvent = {
    type: "text",
    sessionID: "ses_abortme",
    part: { type: "text", messageID: "m1", text: "working" },
  };
  h.child.stdout.emit("data", Buffer.from(JSON.stringify(textEvent) + "\n"));
  assert.equal(h.timer.pending().size, 1);

  const res = await h.adapter.abort({ jobId: sent.jobId });
  assert.deepEqual(res, {
    worker: "opencode",
    ok: true,
    jobId: sent.jobId,
    sessionId: "ses_abortme",
    state: "aborted",
  });
  assert.equal(h.killTreeCalls.length, 1);
  assert.equal(h.timer.pending().size, 0);

  const s1 = await h.adapter.status({ jobId: sent.jobId });
  assert.equal(s1.state, "aborted");
  assert.equal(s1.aborted, true);
  assert.equal(s1.timedOut, false);
  assert.equal(s1.finishedAt, "2027-01-01T00:00:00.000Z");

  h.child.emit("close", 0, null);
  const s2 = await h.adapter.status({ jobId: sent.jobId });
  assert.equal(s2.state, "aborted");
  assert.equal(s2.aborted, true);
  assert.equal(s2.exitCode, 0);
  assert.equal(s2.finishedAt, "2027-01-01T00:00:00.000Z");

  // A second abort on the same job reports it is no longer running.
  const again = await h.adapter.abort({ jobId: sent.jobId });
  assert.equal(again.ok, false);
  assert.equal(again.reason, "session_not_running");
  assert.equal(again.jobId, sent.jobId);
  assert.equal(again.state, "aborted");
  assert.equal(h.killTreeCalls.length, 1);
});

test("abort: by sessionId while running; unknown jobId -> job_not_found; unknown session/finished job -> session_not_running", async () => {
  const h = makeHarness();
  const sent = await h.adapter.send({ prompt: "task 1" });
  const textEvent = {
    type: "text",
    sessionID: "ses_by_sid",
    part: { type: "text", messageID: "m1", text: "hi" },
  };
  h.child.stdout.emit("data", Buffer.from(JSON.stringify(textEvent) + "\n"));
  const res = await h.adapter.abort({ sessionId: "ses_by_sid" });
  assert.equal(res.ok, true);
  assert.equal(res.state, "aborted");
  assert.equal(res.jobId, sent.jobId);
  assert.equal(res.sessionId, "ses_by_sid");

  // Unknown jobId -> job_not_found; unknown sessionId -> session_not_running.
  const unknownJob = await h.adapter.abort({ jobId: "opencode_999" });
  assert.equal(unknownJob.worker, "opencode");
  assert.equal(unknownJob.ok, false);
  assert.equal(unknownJob.reason, "job_not_found");
  const unknownSid = await h.adapter.abort({ sessionId: "ses_does_not_exist" });
  assert.equal(unknownSid.ok, false);
  assert.equal(unknownSid.reason, "session_not_running");

  // A finished job cannot be aborted.
  const h2 = makeHarness();
  const sent2 = await h2.adapter.send({ prompt: "task 2" });
  h2.child.emit("close", 0, null);
  assert.equal((await h2.adapter.status()).state, "idle");
  const finished = await h2.adapter.abort({ jobId: sent2.jobId });
  assert.equal(finished.ok, false);
  assert.equal(finished.reason, "session_not_running");
  assert.equal(finished.jobId, sent2.jobId);

  // No jobs / no selector at all.
  const h3 = makeHarness();
  const none = await h3.adapter.abort({});
  assert.equal(none.ok, false);
  assert.equal(none.reason, "job_not_found");
});

test("close(): aborts all running jobs without throwing, clears timers, is idempotent", async () => {
  const h = makeHarness();
  const first = await h.adapter.send({ prompt: "one" });
  const second = await h.adapter.send({ prompt: "two" });
  assert.equal(first.jobId, "opencode_1");
  assert.equal(second.jobId, "opencode_2");
  assert.equal(h.adapter.describe().activeJobs, 2);
  assert.equal(h.timer.pending().size, 2);

  assert.doesNotThrow(() => h.adapter.close());
  assert.equal(h.adapter.describe().activeJobs, 0);
  assert.equal(h.killTreeCalls.length, 2);
  assert.equal(h.timer.pending().size, 0);

  const one = await h.adapter.status({ jobId: "opencode_1" });
  assert.equal(one.state, "aborted");
  assert.equal(one.aborted, true);
  h.child.emit("close", 0, null);
  const two = await h.adapter.status({ jobId: "opencode_2" });
  assert.equal(two.state, "aborted");
  assert.equal(two.aborted, true);
  assert.equal(two.exitCode, 0);

  assert.doesNotThrow(() => h.adapter.close());
  assert.equal(h.killTreeCalls.length, 2);
});

// ---------------------------------------------------------------------------
// 10. control
// ---------------------------------------------------------------------------

test("control health: runs --version with 10s timeout, caches version, reports running/lastJobId, handles failures", async () => {
  const h = makeCliHarness({ ok: true, code: 0, stdout: "1.19.6\r\n", stderr: "" });
  const sent = await h.adapter.send({ prompt: "x" });
  const res = await h.adapter.control({ action: "health" });
  assert.equal(res.ok, true);
  assert.equal(res.action, "health");
  assert.equal(res.worker, "opencode");
  assert.equal(res.available, true);
  assert.equal(res.binary, "C:\\fake\\opencode.exe");
  assert.equal(res.version, "1.19.6");
  assert.equal(res.mode, "cli-exec");
  assert.equal(res.defaultModel, DEFAULT_OPENCODE_MODEL);
  assert.equal(res.running, 1);
  assert.equal(res.lastJobId, sent.jobId);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.calls[0].argv, ["--version"]);
  assert.equal(h.calls[0].bin, "C:\\fake\\opencode.exe");
  assert.equal(h.calls[0].options.timeoutMs, 10000);

  // The successful version is cached for the same binary (no extra runCli call).
  const again = await h.adapter.control({ action: "health" });
  assert.equal(again.ok, true);
  assert.equal(again.version, "1.19.6");
  assert.equal(h.calls.length, 1);

  const verbose = await h.adapter.control({ action: "health", verbose: true });
  assert.equal(verbose.ok, true);
  assert.deepEqual(verbose.raw, { stdout: "1.19.6\r\n", stderr: "" });

  const failing = makeCliHarness({ ok: false, code: 1, stdout: "", stderr: "version exploded" });
  const bad = await failing.adapter.control({ action: "health" });
  assert.equal(bad.ok, false);
  assert.equal(bad.action, "health");
  assert.equal(bad.version, null);
  assert.equal(bad.available, true);
  assert.equal(bad.reason, "version_failed");
  assert.match(bad.error, /version exploded/);

  const timedOut = makeCliHarness({ ok: false, timedOut: true, code: null, stdout: "", stderr: "" });
  const to = await timedOut.adapter.control({ action: "health" });
  assert.equal(to.ok, false);
  assert.equal(to.version, null);
  assert.equal(to.reason, "version_timeout");

  // Throwing runCli is converted to a soft failure.
  const throwing = makeCliHarness(() => {
    throw new Error("cli crashed");
  });
  const soft = await throwing.adapter.control({ action: "health" });
  assert.equal(soft.ok, false);
  assert.equal(soft.version, null);
  assert.equal(soft.reason, "version_failed");
  assert.match(soft.error, /cli crashed/);

  // Version is the first non-empty stdout line.
  const multi = makeCliHarness({ ok: true, code: 0, stdout: "\n  1.20.0\nwarning line\n", stderr: "" });
  const first = await multi.adapter.control({ action: "health" });
  assert.equal(first.version, "1.20.0");
});

test("control models: filters whitespace noise, honors limit/provider/verbose", async () => {
  const stdout = [
    "opencode/beam-free",
    "opencode-go/deepseek-v4.1-flash",
    "",
    "Error: something failed here",
    "bad line/model",
    "   ",
    "nonsense-without-slash",
    "foo/bar/baz",
    "weird\tfoo/bar",
  ].join("\r\n") + "\n";
  const h = makeCliHarness({ ok: true, code: 0, stdout, stderr: "" });

  const r = await h.adapter.control({ action: "models" });
  assert.equal(r.ok, true);
  assert.equal(r.action, "models");
  assert.equal(r.worker, "opencode");
  assert.equal(r.available, true);
  assert.equal(r.defaultModel, DEFAULT_OPENCODE_MODEL);
  assert.equal(r.count, 3);
  assert.deepEqual(r.models, ["opencode/beam-free", "opencode-go/deepseek-v4.1-flash", "foo/bar/baz"]);
  assert.equal("all" in r, false);
  assert.equal("raw" in r, false);
  assert.deepEqual(h.calls[0].argv, ["models"]);
  assert.deepEqual(h.calls[0].options, {});

  const limited = await h.adapter.control({ action: "models", limit: 2 });
  assert.equal(limited.count, 3);
  assert.deepEqual(limited.models, ["opencode/beam-free", "opencode-go/deepseek-v4.1-flash"]);

  const byProvider = await h.adapter.control({ action: "models", provider: "openai" });
  assert.equal(byProvider.ok, true);
  assert.deepEqual(h.calls[h.calls.length - 1].argv, ["models", "openai"]);

  const verbose = await h.adapter.control({ action: "models", verbose: true });
  assert.equal(verbose.ok, true);
  assert.equal(verbose.count, 3);
  assert.deepEqual(verbose.all, ["opencode/beam-free", "opencode-go/deepseek-v4.1-flash", "foo/bar/baz"]);
  assert.equal(verbose.raw, stdout);
  assert.equal(verbose.models.length, 3);

  const verboseLimited = await h.adapter.control({ action: "models", verbose: true, limit: 1 });
  assert.equal(verboseLimited.models.length, 1);
  assert.equal(verboseLimited.all.length, 3);
  assert.equal(verboseLimited.count, 3);

  // Invalid limit falls back to the default 50.
  const many = Array.from({ length: 60 }, (_, i) => `prov/m${i}`).join("\n");
  const big = makeCliHarness({ ok: true, code: 0, stdout: many, stderr: "" });
  const capped = await big.adapter.control({ action: "models" });
  assert.equal(capped.count, 60);
  assert.equal(capped.models.length, 50);
  const badLimit = await big.adapter.control({ action: "models", limit: 0 });
  assert.equal(badLimit.models.length, 50);
  const huge = await big.adapter.control({ action: "models", limit: 9999 });
  assert.equal(huge.models.length, 60);

  const failing = makeCliHarness({ ok: false, code: 1, stdout: "", stderr: "models failed" });
  const fail = await failing.adapter.control({ action: "models" });
  assert.equal(fail.ok, false);
  assert.equal(fail.action, "models");
  assert.equal(fail.reason, "models_failed");
  assert.match(fail.error, /models failed/);
});

test("control agents: parses primary/subagent name lines, honors limit/verbose", async () => {
  const stdout = [
    "build (primary)",
    "  [",
    "  {",
    '    "permission": "*",',
    '    "action": "allow"',
    "  }",
    "]",
    "plan (primary)",
    "  [",
    "]",
    "explore (subagent)",
    "  []",
    "general (subagent)",
    "  []",
    "not an agent line",
    "",
  ].join("\r\n");
  const h = makeCliHarness({ ok: true, code: 0, stdout, stderr: "" });

  const r = await h.adapter.control({ action: "agents" });
  assert.equal(r.ok, true);
  assert.equal(r.action, "agents");
  assert.equal(r.worker, "opencode");
  assert.equal(r.count, 4);
  assert.deepEqual(r.agents, [
    { name: "build", mode: "primary" },
    { name: "plan", mode: "primary" },
    { name: "explore", mode: "subagent" },
    { name: "general", mode: "subagent" },
  ]);
  assert.deepEqual(h.calls[0].argv, ["agent", "list"]);

  const limited = await h.adapter.control({ action: "agents", limit: 2 });
  assert.equal(limited.count, 4);
  assert.deepEqual(limited.agents, [
    { name: "build", mode: "primary" },
    { name: "plan", mode: "primary" },
  ]);

  const verbose = await h.adapter.control({ action: "agents", verbose: true });
  assert.equal(verbose.ok, true);
  assert.equal(verbose.all.length, 4);
  assert.equal(verbose.raw, stdout);
  assert.equal(verbose.agents.length, 4);

  const failing = makeCliHarness({ ok: false, code: 1, stdout: "", stderr: "agents failed" });
  const fail = await failing.adapter.control({ action: "agents" });
  assert.equal(fail.ok, false);
  assert.equal(fail.action, "agents");
  assert.equal(fail.reason, "agents_failed");
  assert.match(fail.error, /agents failed/);
});

test("control sessions: -n defaults (10, verbose 50), clamps to 200, maps fields, verbose all/raw", async () => {
  const rawItems = [
    { id: "ses_1", title: "One", updated: 111, created: 101, projectId: "p1", directory: "D:\\a" },
    { id: "ses_2", title: "Two", updated: 222, created: 202, projectId: "p1", directory: "D:\\b" },
    { id: "ses_3", title: "Three", updated: 333, created: 303, projectId: "p2", directory: "D:\\c" },
  ];
  const stdout = JSON.stringify(rawItems, null, 2) + "\n";
  const h = makeCliHarness({ ok: true, code: 0, stdout, stderr: "" });

  const r = await h.adapter.control({ action: "sessions" });
  assert.equal(r.ok, true);
  assert.equal(r.action, "sessions");
  assert.equal(r.worker, "opencode");
  assert.equal(r.count, 3);
  assert.deepEqual(h.calls[0].argv, ["session", "list", "--format", "json", "-n", "10"]);
  assert.deepEqual(r.sessions, [
    { id: "ses_1", title: "One", updated: 111, created: 101, directory: "D:\\a" },
    { id: "ses_2", title: "Two", updated: 222, created: 202, directory: "D:\\b" },
    { id: "ses_3", title: "Three", updated: 333, created: 303, directory: "D:\\c" },
  ]);
  assert.deepEqual(Object.keys(r.sessions[0]), ["id", "title", "updated", "created", "directory"]);
  assert.equal("all" in r, false);

  // limit changes -n (the CLI does the limiting; the adapter maps whatever it gets).
  await h.adapter.control({ action: "sessions", limit: 2 });
  assert.equal(h.calls[h.calls.length - 1].argv[5], "2");

  await h.adapter.control({ action: "sessions", limit: 999 });
  assert.equal(h.calls[h.calls.length - 1].argv[5], "200");

  await h.adapter.control({ action: "sessions", limit: 0 });
  assert.equal(h.calls[h.calls.length - 1].argv[5], "10");

  await h.adapter.control({ action: "sessions", limit: -5 });
  assert.equal(h.calls[h.calls.length - 1].argv[5], "10");

  // verbose default n=50.
  await h.adapter.control({ action: "sessions", verbose: true });
  assert.equal(h.calls[h.calls.length - 1].argv[5], "50");

  const verbose = await h.adapter.control({ action: "sessions", verbose: true, limit: 50 });
  assert.equal(verbose.ok, true);
  assert.deepEqual(h.calls[h.calls.length - 1].argv, ["session", "list", "--format", "json", "-n", "50"]);
  assert.equal(verbose.raw, stdout);
  assert.deepEqual(verbose.all, rawItems);
  assert.equal(verbose.sessions.length, 3);
  assert.equal("projectId" in verbose.sessions[0], false);

  // Missing fields get defaults; time.updated/created are honored.
  const sparse = makeCliHarness({
    ok: true,
    code: 0,
    stdout: JSON.stringify([{ id: "ses_s", time: { updated: 5, created: 6 } }]),
    stderr: "",
  });
  const sparseRes = await sparse.adapter.control({ action: "sessions" });
  assert.deepEqual(sparseRes.sessions, [
    { id: "ses_s", title: "", updated: 5, created: 6, directory: "" },
  ]);

  const noise = "notice line\n" + stdout;
  const withNoise = makeCliHarness({ ok: true, code: 0, stdout: noise, stderr: "" });
  const noisy = await withNoise.adapter.control({ action: "sessions" });
  assert.equal(noisy.ok, true);
  assert.equal(noisy.count, 3);

  const badJson = makeCliHarness({ ok: true, code: 0, stdout: "not json at all", stderr: "" });
  const bad = await badJson.adapter.control({ action: "sessions" });
  assert.equal(bad.ok, false);
  assert.equal(bad.action, "sessions");
  assert.equal(bad.reason, "sessions_parse_failed");

  const failing = makeCliHarness({ ok: false, code: 1, stdout: "", stderr: "sessions failed" });
  const fail = await failing.adapter.control({ action: "sessions" });
  assert.equal(fail.ok, false);
  assert.equal(fail.action, "sessions");
  assert.equal(fail.reason, "sessions_failed");
  assert.match(fail.error, /sessions failed/);
});

test("control session_export / inspect_session: parses noisy stdout, maps summary, lastReply, verbose", async () => {
  const exported = {
    info: {
      id: "ses_x",
      title: "Export title",
      directory: "D:\\work",
      agent: "build",
      model: { id: "deepseek-v4.1-flash", providerID: "opencode-go", variant: "default" },
      cost: 0.5,
      tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 1, write: 0 } },
    },
    messages: [
      { info: { role: "user" }, parts: [{ type: "text", text: "hello" }] },
      {
        info: { role: "assistant" },
        parts: [
          { type: "text", text: "line1" },
          { type: "reasoning", text: "hidden" },
          { type: "text", text: "line2" },
        ],
      },
      { info: { role: "assistant" }, parts: [{ type: "tool", tool: "bash" }] },
      {
        info: { role: "assistant" },
        parts: [{ type: "text", text: "final-a" }, { type: "text", text: "final-b" }],
      },
      { info: { role: "user" }, parts: [{ type: "text", text: "trailing user" }] },
    ],
  };
  const stdout = "Exporting session: ses_x\n" + JSON.stringify(exported, null, 2) + "\n";
  const h = makeCliHarness({ ok: true, code: 0, stdout, stderr: "Exporting session: ses_x\n" });

  const r = await h.adapter.control({ action: "session_export", sessionId: "  ses_x  " });
  assert.equal(r.ok, true);
  assert.equal(r.action, "session_export");
  assert.equal(r.worker, "opencode");
  assert.equal(r.available, true);
  assert.equal(r.sessionId, "ses_x");
  assert.deepEqual(h.calls[0].argv, ["export", "ses_x"]);
  assert.deepEqual(r.session, {
    id: "ses_x",
    title: "Export title",
    directory: "D:\\work",
    agent: "build",
    model: "opencode-go/deepseek-v4.1-flash",
    cost: 0.5,
    tokens: exported.info.tokens,
  });
  assert.equal(r.messageCount, 5);
  assert.equal(r.lastReply, "final-a\nfinal-b");
  assert.equal("export" in r, false);

  // inspect_session alias keeps the requested action name and supports verbose.
  const verbose = await h.adapter.control({ action: "inspect_session", sessionId: "ses_x", verbose: true });
  assert.equal(verbose.ok, true);
  assert.equal(verbose.action, "inspect_session");
  assert.equal(verbose.lastReply, "final-a\nfinal-b");
  assert.deepEqual(verbose.export, exported);

  // Missing sessionId -> session_id_required; runCli is not called.
  const before = h.calls.length;
  const missing = await h.adapter.control({ action: "session_export", sessionId: "   " });
  assert.equal(missing.ok, false);
  assert.equal(missing.action, "session_export");
  assert.equal(missing.reason, "session_id_required");
  assert.equal(h.calls.length, before);

  // Unparseable stdout -> session_export_parse_failed.
  const bad = makeCliHarness({ ok: true, code: 0, stdout: "no json object here", stderr: "" });
  const badRes = await bad.adapter.control({ action: "session_export", sessionId: "ses_bad" });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.action, "session_export");
  assert.equal(badRes.sessionId, "ses_bad");
  assert.equal(badRes.reason, "session_export_parse_failed");

  // CLI failure -> session_export_failed.
  const failing = makeCliHarness({ ok: false, code: 1, stdout: "", stderr: "no such session" });
  const failRes = await failing.adapter.control({ action: "inspect_session", sessionId: "ses_nope" });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.action, "inspect_session");
  assert.equal(failRes.sessionId, "ses_nope");
  assert.equal(failRes.reason, "session_export_failed");
  assert.match(failRes.error, /no such session/);

  // Trailing junk after the JSON object is tolerated (first { .. last }).
  const trailing = makeCliHarness({
    ok: true,
    code: 0,
    stdout: `Exporting session: ses_y\n${JSON.stringify({ info: { id: "ses_y", title: "T" }, messages: [] })}\nDone.\n`,
    stderr: "",
  });
  const trailingRes = await trailing.adapter.control({ action: "session_export", sessionId: "ses_y" });
  assert.equal(trailingRes.ok, true);
  assert.equal(trailingRes.session.title, "T");
  assert.equal(trailingRes.session.cost, 0);
  assert.equal(trailingRes.session.tokens, null);
  assert.equal(trailingRes.messageCount, 0);
  assert.equal(trailingRes.lastReply, "");

  // String model info and missing assistant messages.
  const plainModel = makeCliHarness({
    ok: true,
    code: 0,
    stdout: JSON.stringify({ info: { id: "ses_m", model: "foo/bar" }, messages: [{ info: { role: "user" }, parts: [{ type: "text", text: "only user" }] }] }),
    stderr: "",
  });
  const plainRes = await plainModel.adapter.control({ action: "session_export", sessionId: "ses_m" });
  assert.equal(plainRes.session.model, "foo/bar");
  assert.equal(plainRes.lastReply, "only user");
});

test("control abort delegates to abort; unknown action reports unknown_action with actions list", async () => {
  const h = makeCliHarness({ ok: true, code: 0, stdout: "", stderr: "" });
  const sent = await h.adapter.send({ prompt: "task" });
  const res = await h.adapter.control({ action: "abort", jobId: sent.jobId });
  assert.equal(res.ok, true);
  assert.equal(res.action, "abort");
  assert.equal(res.worker, "opencode");
  assert.equal(res.state, "aborted");
  assert.equal(res.jobId, sent.jobId);
  assert.equal((await h.adapter.status()).state, "aborted");
  assert.equal(h.calls.length, 0);

  const unknownJob = await h.adapter.control({ action: "abort", jobId: "opencode_404" });
  assert.equal(unknownJob.ok, false);
  assert.equal(unknownJob.action, "abort");
  assert.equal(unknownJob.reason, "job_not_found");
  assert.equal(h.calls.length, 0);

  const unknown = await h.adapter.control({ action: "bogus_action" });
  assert.equal(unknown.worker, "opencode");
  assert.equal(unknown.ok, false);
  assert.equal(unknown.reason, "unknown_action");
  assert.equal(unknown.action, "bogus_action");
  assert.deepEqual(unknown.actions, OPENCODE_CONTROL_ACTIONS);
  assert.ok(unknown.actions.includes("inspect_session"));
  assert.ok(unknown.actions.includes("session_export"));
  assert.equal(h.calls.length, 0);

  const noAction = await h.adapter.control({});
  assert.equal(noAction.ok, false);
  assert.equal(noAction.reason, "unknown_action");
  assert.equal(noAction.action, "");
});

test("control without binary: probe actions report opencode_not_installed; abort/unknown still work locally", async () => {
  const calls = [];
  const spawnCalls = [];
  const adapter = createOpencodeAdapter({
    platform: "linux",
    env: {},
    findBinary: () => null,
    getConfig: () => ({}),
    runCli: async (...args) => {
      calls.push(args);
      return { ok: true, code: 0, stdout: "", stderr: "" };
    },
    spawn: (...args) => {
      spawnCalls.push(args);
      return makeFakeChild();
    },
  });

  for (const action of ["health", "models", "agents", "sessions", "session_export", "inspect_session"]) {
    const res = await adapter.control(action === "inspect_session" ? { action, sessionId: "ses_1" } : { action });
    assert.equal(res.worker, "opencode", `action=${action}`);
    assert.equal(res.ok, false, `action=${action}`);
    assert.equal(res.action, action, `action=${action}`);
    assert.equal(res.reason, "opencode_not_installed", `action=${action}`);
    assert.equal(res.available, false, `action=${action}`);
    assert.equal(res.binary, null, `action=${action}`);
    assert.equal(res.defaultModel, DEFAULT_OPENCODE_MODEL, `action=${action}`);
  }

  // abort only uses in-process job state, so it does not need the binary.
  const abortRes = await adapter.control({ action: "abort", jobId: "opencode_1" });
  assert.equal(abortRes.ok, false);
  assert.equal(abortRes.action, "abort");
  assert.equal(abortRes.reason, "job_not_found");

  // Unknown actions are rejected before the binary check.
  const unknown = await adapter.control({ action: "whatever" });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.reason, "unknown_action");
  assert.equal(calls.length, 0);
  assert.equal(spawnCalls.length, 0);

  const sendRes = await adapter.send({ prompt: "hi" });
  assert.deepEqual(sendRes, { worker: "opencode", ok: false, reason: "opencode_not_installed" });
  assert.equal(spawnCalls.length, 0);

  const snap = await adapter.status();
  assert.equal(snap.worker, "opencode");
  assert.equal(snap.available, false);
  assert.equal(snap.binary, null);
  assert.equal(snap.defaultModel, DEFAULT_OPENCODE_MODEL);
  assert.equal(snap.state, "unavailable");
  assert.equal(snap.jobCount, 0);
  assert.equal(snap.lastJob, null);

  const desc = adapter.describe();
  assert.equal(desc.available, false);
  assert.equal(desc.binary, null);
  assert.equal(desc.activeJobs, 0);
  assert.equal(
    desc.note,
    "Not installed in PATH yet. Install OpenCode CLI or set OPENCODE_BIN / workers.opencode.bin to activate.",
  );
});

test("default runCli: spawns with stdin ignore, collects output, cliTimeoutMs and timeout kill", async () => {
  const timer = makeTimerHarness();
  const child = makeFakeChild();
  const spawned = [];
  const adapter = createOpencodeAdapter({
    platform: "linux",
    env: {},
    findBinary: () => "/usr/bin/opencode",
    getConfig: () => ({}),
    spawn: (command, args, options) => {
      spawned.push({ command, args, options });
      return child;
    },
    setTimeout: timer.setTimeout,
    clearTimeout: timer.clearTimeout,
    killTree: (pid, c) => {
      if (c && typeof c.kill === "function") c.kill("SIGTERM");
    },
    cliTimeoutMs: 5000,
  });

  // Success path: fake child writes stdout and closes 0.
  const pending = adapter.control({ action: "models" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].command, "/usr/bin/opencode");
  assert.deepEqual(spawned[0].args, ["models"]);
  assert.deepEqual(spawned[0].options.stdio, ["ignore", "pipe", "pipe"]);
  assert.equal(spawned[0].options.stdio[0], "ignore");
  assert.equal(spawned[0].options.shell, false);
  let timers = [...timer.pending().values()];
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 5000);
  child.stdout.emit("data", Buffer.from("openai/gpt-5\n"));
  child.emit("close", 0, null);
  const r1 = await pending;
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.models, ["openai/gpt-5"]);
  assert.equal(timer.pending().size, 0);

  // Timeout path: timer fires -> kill + timedOut result -> models_timeout.
  const timer2 = makeTimerHarness();
  const child2 = makeFakeChild();
  const killed = [];
  const adapter2 = createOpencodeAdapter({
    platform: "linux",
    env: {},
    findBinary: () => "/usr/bin/opencode",
    getConfig: () => ({}),
    spawn: () => child2,
    setTimeout: timer2.setTimeout,
    clearTimeout: timer2.clearTimeout,
    killTree: (pid, c) => {
      killed.push({ pid, c });
    },
    cliTimeoutMs: 5000,
  });
  const pending2 = adapter2.control({ action: "models" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(killed.length, 0);
  assert.equal(timer2.pending().size, 1);
  timer2.fireAll();
  const r2 = await pending2;
  assert.equal(r2.ok, false);
  assert.equal(r2.action, "models");
  assert.equal(r2.reason, "models_timeout");
  assert.equal(killed.length, 1);
  assert.equal(killed[0].pid, 4242);
  assert.equal(killed[0].c, child2);

  // spawn throw inside defaultRunCli becomes a soft failure.
  const throwing = createOpencodeAdapter({
    platform: "linux",
    env: {},
    findBinary: () => "/usr/bin/opencode",
    getConfig: () => ({}),
    spawn: () => {
      throw new Error("spawn nope");
    },
  });
  const r3 = await throwing.control({ action: "models" });
  assert.equal(r3.ok, false);
  assert.equal(r3.action, "models");
  assert.equal(r3.reason, "models_failed");
  assert.match(r3.error, /spawn nope/);
});

// ---------------------------------------------------------------------------
// 11. send validation / dryRun
// ---------------------------------------------------------------------------

test("send validation: empty_prompt and cwd_not_found (missing or not a directory) never spawn", async () => {
  const h = makeHarness();
  for (const prompt of [undefined, null, "", "   \n\t ", 42]) {
    const res = await h.adapter.send({ prompt });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "empty_prompt");
    assert.equal(res.worker, "opencode");
  }
  assert.equal(h.spawnCalls.length, 0);

  const missing = makeHarness({
    deps: {
      statSync: () => {
        throw new Error("ENOENT");
      },
    },
  });
  const res = await missing.adapter.send({ prompt: "hi", cwd: "C:\\does\\not\\exist" });
  assert.deepEqual(res, {
    worker: "opencode",
    ok: false,
    reason: "cwd_not_found",
    cwd: "C:\\does\\not\\exist",
  });
  assert.equal(missing.spawnCalls.length, 0);
  assert.equal(missing.timer.pending().size, 0);
  const st = await missing.adapter.status();
  assert.equal(st.jobCount, 0);
  assert.equal(st.lastJob, null);

  const notDir = makeHarness({
    deps: { statSync: () => ({ isDirectory: () => false }) },
  });
  const fileRes = await notDir.adapter.send({ prompt: "hi", cwd: "C:\\some\\file.txt" });
  assert.equal(fileRes.ok, false);
  assert.equal(fileRes.reason, "cwd_not_found");
  assert.equal(fileRes.cwd, "C:\\some\\file.txt");
  assert.equal(notDir.spawnCalls.length, 0);
});

test("send: cwd falls back through workspacePath/workspace/process.cwd(); non-strings ignored", async () => {
  const seenCwds = [];
  const h = makeHarness({
    deps: {
      statSync: (p) => {
        seenCwds.push(p);
        return { isDirectory: () => true };
      },
    },
  });
  const r1 = await h.adapter.send({ prompt: "hi", workspacePath: "  C:\\ws-path  ", cwd: 123, dryRun: true });
  assert.equal(r1.ok, true);
  assert.equal(r1.cwd, "C:\\ws-path");

  const r2 = await h.adapter.send({ prompt: "hi", workspace: "C:\\ws-workspace", dryRun: true });
  assert.equal(r2.cwd, "C:\\ws-workspace");

  const r3 = await h.adapter.send({ prompt: "hi", cwd: "C:\\explicit", workspace: "C:\\ws-workspace", dryRun: true });
  assert.equal(r3.cwd, "C:\\explicit");

  const r4 = await h.adapter.send({ prompt: "hi", dryRun: true });
  assert.equal(r4.cwd, process.cwd());
  assert.deepEqual(seenCwds, ["C:\\ws-path", "C:\\ws-workspace", "C:\\explicit", process.cwd()]);
  assert.equal(h.spawnCalls.length, 0);
});

test("send dryRun: returns plan (command/args = CLI argv preview, spawnCommand/spawnArgs = actual spawn) without spawning", async () => {
  const h = makeHarness();
  const expectedArgv = [
    "run",
    "--format",
    "json",
    "--model",
    "openrouter/deepseek-v4.1-flash",
    "--variant",
    "high",
    "--agent",
    "plan",
    "--session",
    "ses_prev",
    "--title",
    "T",
    "--file",
    "a.txt",
    "--file",
    "b.txt",
    "--thinking",
    "--",
    "hello dry",
  ];
  const res = await h.adapter.send({
    prompt: "hello dry",
    cwd: "C:\\work",
    dryRun: true,
    model: "deepseek-v4.1-flash",
    provider: "openrouter",
    variant: "high",
    agent: "plan",
    title: "T",
    files: ["a.txt", "b.txt"],
    thinking: true,
    format: "json",
    sessionId: "ses_prev",
    timeoutMs: 12345,
  });
  assert.equal(res.worker, "opencode");
  assert.equal(res.ok, true);
  assert.equal(res.dryRun, true);
  assert.equal(res.binary, "C:\\fake\\opencode.exe");
  assert.equal(res.cwd, "C:\\work");
  assert.equal(res.model, "openrouter/deepseek-v4.1-flash");
  assert.equal(res.format, "json");
  assert.equal(res.agent, "plan");
  assert.equal(res.timeoutMs, 12345);
  assert.equal(res.command, "C:\\fake\\opencode.exe");
  assert.deepEqual(res.args, expectedArgv);
  assert.equal(res.spawnCommand, "C:\\fake\\opencode.exe");
  assert.deepEqual(res.spawnArgs, expectedArgv);
  assert.equal(res.resolvedVia, "direct");
  assert.equal(h.spawnCalls.length, 0);
  assert.equal(h.timer.pending().size, 0);
  const st = await h.adapter.status();
  assert.equal(st.state, "idle");
  assert.equal(st.jobCount, 0);
  assert.equal(st.lastJob, null);

  // raw/default format reflected in dryRun and argv preview.
  const rawRes = await h.adapter.send({ prompt: "hi", format: "default", dryRun: true });
  assert.equal(rawRes.format, "raw");
  assert.deepEqual(rawRes.args.slice(0, 3), ["run", "--format", "default"]);
  assert.equal(rawRes.timeoutMs, 1800000);

  // Config defaultModel / defaultAgent apply to dryRun too.
  const cfgH = makeHarness({
    config: defaultTestConfig({ defaultModel: "acme/custom-model", defaultAgent: "explore" }),
  });
  const cfgRes = await cfgH.adapter.send({ prompt: "hi", dryRun: true });
  assert.equal(cfgRes.model, "acme/custom-model");
  assert.equal(cfgRes.agent, "explore");
  assert.equal(cfgRes.args[cfgRes.args.indexOf("--model") + 1], "acme/custom-model");
  assert.equal(cfgRes.args[cfgRes.args.indexOf("--agent") + 1], "explore");
  assert.deepEqual(cfgRes.args.slice(1, 3), ["--format", "json"]);

  // Fork without session adds --continue to the preview.
  const forkRes = await h.adapter.send({ prompt: "hi", fork: true, dryRun: true });
  assert.equal(forkRes.args.includes("--fork"), true);
  assert.equal(forkRes.args.includes("--continue"), true);
  assert.equal(forkRes.agent, "");
});

test("send dryRun on win32 .cmd fallback: command/args are the CLI preview; spawnCommand/spawnArgs are cmd.exe", async () => {
  const fallback = makeHarness({
    deps: {
      platform: "win32",
      env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      findBinary: () => "C:\\tools with space\\opencode.cmd",
      readFileSync: () => "@echo off\r\necho nothing\r\n",
      existsSync: () => true,
      statSync: () => ({ isDirectory: () => true }),
    },
  });
  const prompt = 'say "hello world"';
  const res = await fallback.adapter.send({ prompt, dryRun: true });
  assert.equal(res.ok, true);
  assert.equal(res.command, "C:\\tools with space\\opencode.cmd");
  assert.deepEqual(res.args, [
    "run",
    "--format",
    "json",
    "--model",
    DEFAULT_OPENCODE_MODEL,
    "--",
    prompt,
  ]);
  assert.equal(res.spawnCommand, "C:\\Windows\\System32\\cmd.exe");
  assert.deepEqual(res.spawnArgs.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(
    res.spawnArgs[3],
    '""C:\\tools with space\\opencode.cmd" "run" "--format" "json" "--model" "opencode-go/deepseek-v4.1-flash" "--" "say \\"hello world\\"""',
  );
  assert.equal(res.resolvedVia, "cmd-fallback");
  assert.equal(fallback.spawnCalls.length, 0);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-dry-shim-"));
  try {
    const { exe, outer } = writeTwoLayerShimFixture(dir);
    const shimmed = makeHarness({
      deps: {
        platform: "win32",
        env: { TEMP: "C:\\orig\\tmp", ComSpec: "cmd.exe" },
        findBinary: () => outer,
        readFileSync: fs.readFileSync,
        existsSync: fs.existsSync,
        statSync: () => ({ isDirectory: () => true }),
      },
    });
    const dry = await shimmed.adapter.send({ prompt: "hello", cwd: dir, dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.command, outer);
    assert.deepEqual(dry.args, [
      "run",
      "--format",
      "json",
      "--model",
      DEFAULT_OPENCODE_MODEL,
      "--",
      "hello",
    ]);
    assert.equal(dry.spawnCommand.toLowerCase(), exe.toLowerCase());
    assert.deepEqual(dry.spawnArgs, dry.args);
    assert.equal(dry.resolvedVia, "shim");
    assert.equal(shimmed.spawnCalls.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 12. describe
// ---------------------------------------------------------------------------

test("describe: fields, note, activeJobs, config defaultModel", async () => {
  const h = makeHarness();
  const desc = h.adapter.describe();
  assert.deepEqual(desc, {
    worker: "opencode",
    kind: "cli-exec",
    mode: "cli-exec",
    available: true,
    binary: "C:\\fake\\opencode.exe",
    defaultModel: DEFAULT_OPENCODE_MODEL,
    note: "Uses `opencode run --format json` in background jobs.",
    activeJobs: 0,
  });
  assert.equal(h.adapter.name, "opencode");
  assert.equal(h.adapter.kind, "cli-exec");
  assert.equal(h.adapter.mode, "cli-exec");
  assert.equal(typeof h.adapter.send, "function");
  assert.equal(typeof h.adapter.status, "function");
  assert.equal(typeof h.adapter.abort, "function");
  assert.equal(typeof h.adapter.control, "function");
  assert.equal(typeof h.adapter.close, "function");

  await h.adapter.send({ prompt: "one" });
  assert.equal(h.adapter.describe().activeJobs, 1);
  await h.adapter.send({ prompt: "two" });
  assert.equal(h.adapter.describe().activeJobs, 2);
  h.child.emit("close", 0, null);
  assert.equal(h.adapter.describe().activeJobs, 0);

  const cfgH = makeHarness({ config: defaultTestConfig({ defaultModel: "custom/model-z" }) });
  assert.equal(cfgH.adapter.describe().defaultModel, "custom/model-z");
});

// ---------------------------------------------------------------------------
// 13. real child process: stdin isolation + stdio capture
// ---------------------------------------------------------------------------

test("real node child: stdin is ignored (no hang), stdout NDJSON and stderr are captured", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-real-"));
  const adapter = createOpencodeAdapter({
    platform: process.platform,
    env: { ...process.env },
    now: Date.now,
    getConfig: () => ({ workers: { opencode: { bin: process.execPath } } }),
  });
  try {
    const script = [
      "const fs = require('node:fs');",
      "let stdinData = 'BLOCKED';",
      "try { stdinData = fs.readFileSync(0, 'utf8'); } catch (e) { stdinData = 'ERR:' + e.code; }",
      "process.stdout.write(JSON.stringify({ type: 'step_start', sessionID: 'ses_real', part: { type: 'step-start' } }) + '\\n');",
      "process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses_real', part: { type: 'text', messageID: 'msg_real', text: '真实子进程🙂 stdin=' + JSON.stringify(stdinData) } }) + '\\n');",
      "process.stderr.write('real-stderr\\n');",
      "process.exit(0);",
    ].join("\n");
    fs.writeFileSync(path.join(dir, "run.js"), script, "utf8");

    const sent = await adapter.send({ prompt: "ping", cwd: dir, format: "json", timeoutMs: 20000 });
    assert.equal(sent.ok, true);

    let snap = await adapter.status({ jobId: sent.jobId });
    const deadline = Date.now() + 15000;
    while (snap.state === "running" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      snap = await adapter.status({ jobId: sent.jobId });
    }
    assert.notEqual(snap.state, "running", "child did not finish in time (stdin hang?)");
    assert.equal(snap.state, "idle", `unexpected stderr: ${snap.stderrTail}`);
    assert.equal(snap.sessionId, "ses_real");
    assert.equal(snap.exitCode, 0);
    assert.equal(snap.reply, '真实子进程🙂 stdin=""');
    assert.equal(snap.lastReply.text, '真实子进程🙂 stdin=""');
    assert.equal(snap.stdoutTail.includes("\uFFFD"), false);
    assert.ok(snap.stderrTail.includes("real-stderr"));
  } finally {
    adapter.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 14. shared battle board injection (OPENCODE_CONFIG_CONTENT overlay)
// ---------------------------------------------------------------------------

function gitExec(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function makeBoardTestRepo(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `opencode-board-${label}-`));
  const repo = path.join(root, "repo");
  const tmp = path.join(root, "tmp");
  const registry = path.join(root, "board-repos.json");
  const state = path.join(root, "board-hook-state.json");
  fs.mkdirSync(repo, { recursive: true });
  gitExec(repo, ["init", "-q", "."]);
  gitExec(repo, ["config", "user.email", "test@example.com"]);
  gitExec(repo, ["config", "user.name", "Test"]);
  gitExec(repo, ["config", "core.autocrlf", "false"]);
  fs.writeFileSync(path.join(repo, "README.md"), "seed\n", "utf8");
  gitExec(repo, ["add", "README.md"]);
  gitExec(repo, ["commit", "-q", "-m", "init"]);
  const env = {
    PATH: process.env.PATH || "",
    COMMANDER_BOARD_REGISTRY: registry,
    COMMANDER_BOARD_HOOK_STATE: state,
  };
  return {
    root,
    repo,
    tmp,
    registry,
    state,
    env,
    boardOpts: { env, registryPath: registry, statePath: state },
    status: () => gitExec(repo, ["status", "--porcelain"]),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function seedBoard(repo, extra = {}) {
  const posted = postMessage({
    repoRoot: repo,
    from: "lead",
    to: "*",
    kind: "note",
    text: "hello opencode unread msg",
    ...extra,
  });
  assert.equal(posted.ok, true);
  return posted;
}

test("prepareOpencodeBoardInjection: no repo / no board -> no_board, env untouched", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-board-none-"));
  try {
    const notGit = path.join(dir, "plain");
    fs.mkdirSync(notGit);
    const env = { OPENCODE_CONFIG_CONTENT: '{"theme":"keep"}' };
    const r0 = prepareOpencodeBoardInjection({ cwd: notGit, env });
    assert.equal(r0.enabled, false);
    assert.equal(r0.reason, "no_board");
    assert.equal(r0.env, undefined);
    assert.deepEqual(env, { OPENCODE_CONFIG_CONTENT: '{"theme":"keep"}' });

    const t = makeBoardTestRepo("noboard");
    try {
      const r1 = prepareOpencodeBoardInjection({ cwd: t.repo, env: t.env, tmpDir: t.tmp, boardOpts: t.boardOpts });
      assert.equal(r1.enabled, false);
      assert.equal(r1.reason, "no_board");
      assert.equal(r1.env, undefined);
      assert.equal(fs.existsSync(path.join(t.repo, ".commander")), false);
      assert.equal(t.status(), "");
    } finally {
      t.cleanup();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prepareOpencodeBoardInjection: unread message + active claim -> overlay merge, delta outside repo, commit marks read", () => {
  const t = makeBoardTestRepo("full");
  try {
    seedBoard(t.repo, { env: t.env, registryPath: t.registry });
    const task = registerDispatchTask({
      repoRoot: t.repo,
      worker: "lead",
      title: "Lead task",
      claims: ["README.md"],
      env: t.env,
      registryPath: t.registry,
    });
    assert.equal(task.ok, true);

    const existing = { theme: "x", instructions: ["C:\\existing.md"] };
    const env = { PATH: t.env.PATH, OPENCODE_CONFIG_CONTENT: JSON.stringify(existing) };
    const envSnapshot = JSON.stringify(env);
    const processSnapshot = process.env.OPENCODE_CONFIG_CONTENT;

    const res = prepareOpencodeBoardInjection({
      cwd: t.repo,
      worker: "opencode",
      env,
      tmpDir: t.tmp,
      boardOpts: t.boardOpts,
    });

    assert.equal(res.enabled, true);
    assert.equal(res.repoRoot, path.resolve(t.repo));
    assert.equal(res.worker, "opencode");
    const expectedBoard = boardMdPath(path.resolve(t.repo));
    assert.equal(res.boardPath, expectedBoard);
    assert.equal(res.deltaResult.changed, true);
    assert.ok(res.deltaResult.unreadCount >= 1);
    assert.ok(res.deltaResult.newClaimCount >= 1);

    // Overlay merges existing keys/instructions and appends ours, deduped.
    assert.equal(res.overlay.theme, "x");
    assert.deepEqual(res.overlay.instructions.slice(0, 2), ["C:\\existing.md", expectedBoard]);
    assert.equal(res.overlay.instructions.filter((p) => p === expectedBoard).length, 1);
    assert.equal(res.overlay.instructions.length, 3);
    assert.equal(typeof res.deltaPath, "string");
    assert.notEqual(res.deltaPath, expectedBoard);
    assert.equal(res.overlay.instructions[2], res.deltaPath);
    assert.equal(path.relative(t.repo, res.deltaPath).startsWith(".."), true, "delta file must live outside repo");

    // Delta file content.
    assert.equal(fs.existsSync(res.deltaPath), true);
    const deltaContent = fs.readFileSync(res.deltaPath, "utf8");
    assert.equal(deltaContent.startsWith("<commander_board_delta>"), true);
    assert.ok(deltaContent.includes("hello opencode unread msg"));
    assert.equal(deltaContent, res.deltaText);

    // Env: new object, parsed JSON matches overlay, input env + process.env untouched.
    assert.notEqual(res.env, env);
    assert.equal(JSON.stringify(env), envSnapshot);
    assert.equal(process.env.OPENCODE_CONFIG_CONTENT, processSnapshot);
    assert.equal(res.env[ "OPENCODE_CONFIG_CONTENT" ], JSON.stringify(res.overlay));
    assert.deepEqual(JSON.parse(res.env.OPENCODE_CONFIG_CONTENT).instructions, [
      "C:\\existing.md",
      expectedBoard,
      res.deltaPath,
    ]);

    // Nothing written inside the repo: git status stays clean.
    assert.equal(t.status(), "");

    // Commit after successful delivery marks the message read by opencode and is idempotent.
    const committed = res.commit();
    assert.equal(committed.ok, true);
    assert.equal(committed.committed, true);
    assert.ok(committed.marked >= 1);
    const boardAfter = readBoard(t.repo, t.boardOpts);
    assert.ok(boardAfter.messages.some((m) => m.text.includes("hello opencode unread msg") && m.readBy.includes("opencode")));
    const again = res.commit();
    assert.equal(again.committed, false);

    // Next prepare: no new delta -> stale delta file removed, only board.md (plus existing instruction).
    assert.equal(fs.existsSync(res.deltaPath), true);
    const res2 = prepareOpencodeBoardInjection({
      cwd: t.repo,
      worker: "opencode",
      env,
      tmpDir: t.tmp,
      boardOpts: t.boardOpts,
    });
    assert.equal(res2.enabled, true);
    assert.equal(res2.deltaPath, null);
    assert.equal(res2.deltaText, "");
    assert.equal(fs.existsSync(res.deltaPath), false);
    assert.deepEqual(res2.overlay.instructions, ["C:\\existing.md", expectedBoard]);
    assert.equal(t.status(), "");

    // With no pre-existing config, instructions are exactly [board.md].
    const res3 = prepareOpencodeBoardInjection({
      cwd: t.repo,
      worker: "opencode",
      env: { PATH: t.env.PATH },
      tmpDir: t.tmp,
      boardOpts: t.boardOpts,
    });
    assert.equal(res3.enabled, true);
    assert.deepEqual(res3.overlay, { instructions: [expectedBoard] });
    assert.equal(JSON.parse(res3.env.OPENCODE_CONFIG_CONTENT).instructions.length, 1);
  } finally {
    t.cleanup();
  }
});

test("prepareOpencodeBoardInjection: board without unread -> instructions only [board.md], no delta file", () => {
  const t = makeBoardTestRepo("quiet");
  try {
    seedBoard(t.repo, { env: t.env, registryPath: t.registry, readBy: ["opencode"] });
    const env = { PATH: t.env.PATH };
    const res = prepareOpencodeBoardInjection({
      cwd: t.repo,
      worker: "opencode",
      env,
      tmpDir: t.tmp,
      boardOpts: t.boardOpts,
    });
    const expectedBoard = boardMdPath(path.resolve(t.repo));
    assert.equal(res.enabled, true);
    assert.equal(res.deltaResult.changed, false);
    assert.equal(res.deltaPath, null);
    assert.equal(res.deltaText, "");
    assert.deepEqual(res.overlay, { instructions: [expectedBoard] });
    assert.equal(res.env !== env, true);
    assert.equal(fs.existsSync(path.join(t.tmp, "agent-commander-opencode")), false);
    assert.equal(t.status(), "");
    assert.equal(res.commit().committed, false);
  } finally {
    t.cleanup();
  }
});

test("prepareOpencodeBoardInjection: invalid existing OPENCODE_CONFIG_CONTENT -> fallbackText, env untouched", () => {
  const t = makeBoardTestRepo("badcfg");
  try {
    seedBoard(t.repo, { env: t.env, registryPath: t.registry });
    for (const bad of ["{bad", "[1,2]", '"just a string"']) {
      const env = { PATH: t.env.PATH, OPENCODE_CONFIG_CONTENT: bad };
      const res = prepareOpencodeBoardInjection({
        cwd: t.repo,
        worker: "opencode",
        env,
        tmpDir: t.tmp,
        boardOpts: t.boardOpts,
      });
      assert.equal(res.enabled, false, `bad=${bad}`);
      assert.equal(res.reason, "existing_config_invalid", `bad=${bad}`);
      assert.equal(typeof res.fallbackText, "string");
      assert.equal(res.fallbackText.startsWith("<commander_board_delta>"), true);
      assert.ok(res.fallbackText.includes("hello opencode unread msg"));
      assert.equal(res.env, undefined);
      assert.equal(env.OPENCODE_CONFIG_CONTENT, bad);
      assert.equal(fs.existsSync(path.join(t.tmp, "agent-commander-opencode")), false);
    }
    // Empty string / whitespace existing value is treated as absent (valid).
    const wsEnv = { OPENCODE_CONFIG_CONTENT: "   " };
    const wsRes = prepareOpencodeBoardInjection({
      cwd: t.repo,
      worker: "opencode",
      env: wsEnv,
      tmpDir: t.tmp,
      boardOpts: t.boardOpts,
    });
    assert.equal(wsRes.enabled, true);
    assert.deepEqual(wsRes.overlay.instructions, [boardMdPath(path.resolve(t.repo)), wsRes.deltaPath]);
  } finally {
    t.cleanup();
  }
});

test("prepareOpencodeBoardInjection: mode prompt / off and dryRun never write files or env", () => {
  const t = makeBoardTestRepo("modes");
  try {
    seedBoard(t.repo, { env: t.env, registryPath: t.registry });
    const env = { PATH: t.env.PATH };
    const prompt = prepareOpencodeBoardInjection({
      cwd: t.repo,
      worker: "opencode",
      env,
      tmpDir: t.tmp,
      boardOpts: t.boardOpts,
      mode: "prompt",
    });
    assert.equal(prompt.enabled, false);
    assert.equal(prompt.reason, "prompt_mode");
    assert.ok(prompt.fallbackText.includes("<commander_board_delta>"));
    assert.equal(prompt.env, undefined);
    assert.equal(prompt.overlay, undefined);
    assert.equal(fs.existsSync(path.join(t.tmp, "agent-commander-opencode")), false);

    const off = prepareOpencodeBoardInjection({
      cwd: t.repo,
      worker: "opencode",
      env,
      tmpDir: t.tmp,
      boardOpts: t.boardOpts,
      mode: "off",
    });
    assert.equal(off.enabled, false);
    assert.equal(off.reason, "disabled");
    assert.equal(off.deltaResult, null);

    const dry = prepareOpencodeBoardInjection({
      cwd: t.repo,
      worker: "opencode",
      env,
      tmpDir: t.tmp,
      boardOpts: t.boardOpts,
      dryRun: true,
    });
    assert.equal(dry.enabled, false);
    assert.equal(dry.reason, "dry_run");
    assert.equal(fs.existsSync(path.join(t.tmp, "agent-commander-opencode")), false);
  } finally {
    t.cleanup();
  }
});

test("send integration: board delta file + board.md injected via spawn env; exit 0 commits readBy", async () => {
  const t = makeBoardTestRepo("send-ok");
  try {
    seedBoard(t.repo, { env: t.env, registryPath: t.registry });
    const h = makeHarness({ deps: { env: { ...t.env } } });
    const before = process.env.OPENCODE_CONFIG_CONTENT;
    const sent = await h.adapter.send({ prompt: "hi", cwd: t.repo, boardTmpDir: t.tmp });
    assert.equal(sent.ok, true);
    assert.equal(h.spawnCalls.length, 1);

    const spawnEnv = h.spawnCalls[0].options.env;
    const overlay = JSON.parse(spawnEnv.OPENCODE_CONFIG_CONTENT);
    const expectedBoard = boardMdPath(path.resolve(t.repo));
    assert.equal(overlay.instructions[0], expectedBoard);
    assert.equal(overlay.instructions.length, 2);
    const deltaPath = overlay.instructions[1];
    assert.equal(path.relative(t.repo, deltaPath).startsWith(".."), true);
    assert.equal(fs.existsSync(deltaPath), true);
    assert.ok(fs.readFileSync(deltaPath, "utf8").includes("hello opencode unread msg"));
    assert.equal(process.env.OPENCODE_CONFIG_CONTENT, before, "process.env must not be mutated");
    // Default env flags still applied alongside the overlay.
    assert.equal(spawnEnv.OPENCODE_DISABLE_MODELS_FETCH, "1");

    // Before close: still unread.
    const boardBefore = JSON.parse(fs.readFileSync(path.join(t.repo, ".commander", "board.json"), "utf8"));
    assert.deepEqual(boardBefore.messages[0].readBy, []);

    h.child.emit("close", 0, null);
    const boardAfter = JSON.parse(fs.readFileSync(path.join(t.repo, ".commander", "board.json"), "utf8"));
    assert.ok(boardAfter.messages[0].readBy.includes("opencode"));
    assert.equal(t.status(), "");
  } finally {
    t.cleanup();
  }
});

test("send integration: non-zero exit does NOT commit; messages stay unread for retry", async () => {
  const t = makeBoardTestRepo("send-fail");
  try {
    seedBoard(t.repo, { env: t.env, registryPath: t.registry });
    const h = makeHarness({ deps: { env: { ...t.env } } });
    const sent = await h.adapter.send({ prompt: "hi", cwd: t.repo, boardTmpDir: t.tmp });
    assert.equal(sent.ok, true);
    h.child.emit("close", 1, null);
    const snap = await h.adapter.status({ jobId: sent.jobId });
    assert.equal(snap.state, "error");
    assert.equal(snap.exitCode, 1);
    assert.deepEqual(readBoard(t.repo, t.boardOpts).messages[0].readBy, []);

    // A retry re-collects the same unread message (not lost).
    const h2 = makeHarness({ deps: { env: { ...t.env } } });
    const sent2 = await h2.adapter.send({ prompt: "retry", cwd: t.repo, boardTmpDir: t.tmp });
    assert.equal(sent2.ok, true);
    const overlay2 = JSON.parse(h2.spawnCalls[0].options.env.OPENCODE_CONFIG_CONTENT);
    assert.ok(fs.readFileSync(overlay2.instructions[1], "utf8").includes("hello opencode unread msg"));
    h2.child.emit("close", 0, null);
    assert.ok(readBoard(t.repo, t.boardOpts).messages[0].readBy.includes("opencode"));
  } finally {
    t.cleanup();
  }
});

test("send integration: invalid inherited OPENCODE_CONFIG_CONTENT -> delta appended to prompt, env untouched", async () => {
  const t = makeBoardTestRepo("send-fallback");
  try {
    seedBoard(t.repo, { env: t.env, registryPath: t.registry });
    const h = makeHarness({ deps: { env: { ...t.env } } });
    const before = process.env.OPENCODE_CONFIG_CONTENT;
    const argsEnv = { ...t.env, OPENCODE_CONFIG_CONTENT: "{bad" };
    const sent = await h.adapter.send({
      prompt: "hi there",
      cwd: t.repo,
      boardTmpDir: t.tmp,
      env: argsEnv,
    });
    assert.equal(sent.ok, true);
    const call = h.spawnCalls[0];
    const promptArg = call.args[call.args.length - 1];
    assert.equal(promptArg.startsWith("hi there"), true);
    assert.ok(promptArg.includes("<commander_board_delta>"));
    assert.ok(promptArg.includes("hello opencode unread msg"));
    assert.equal(call.options.env.OPENCODE_CONFIG_CONTENT, "{bad");
    assert.equal(process.env.OPENCODE_CONFIG_CONTENT, before);
    assert.equal(argsEnv.OPENCODE_CONFIG_CONTENT, "{bad");
    assert.equal(fs.existsSync(path.join(t.tmp, "agent-commander-opencode")), false);

    // Prompt-delivered delta still commits on successful exit.
    h.child.emit("close", 0, null);
    assert.ok(readBoard(t.repo, t.boardOpts).messages[0].readBy.includes("opencode"));
  } finally {
    t.cleanup();
  }
});

test("send integration: config boardInjection off/prompt and dryRun summaries", async () => {
  const t = makeBoardTestRepo("send-modes");
  try {
    seedBoard(t.repo, { env: t.env, registryPath: t.registry });

    const offH = makeHarness({
      config: defaultTestConfig({ boardInjection: "off" }),
      deps: { env: { ...t.env } },
    });
    await offH.adapter.send({ prompt: "hi", cwd: t.repo, boardTmpDir: t.tmp });
    assert.equal("OPENCODE_CONFIG_CONTENT" in offH.spawnCalls[0].options.env, false);
    assert.equal(offH.spawnCalls[0].args[offH.spawnCalls[0].args.length - 1], "hi");

    const promptH = makeHarness({
      config: defaultTestConfig({ boardInjection: "prompt" }),
      deps: { env: { ...t.env } },
    });
    await promptH.adapter.send({ prompt: "hi", cwd: t.repo, boardTmpDir: t.tmp });
    assert.equal("OPENCODE_CONFIG_CONTENT" in promptH.spawnCalls[0].options.env, false);
    assert.ok(promptH.spawnCalls[0].args[promptH.spawnCalls[0].args.length - 1].includes("<commander_board_delta>"));

    const dryH = makeHarness({ deps: { env: { ...t.env } } });
    const dry = await dryH.adapter.send({ prompt: "hi", cwd: t.repo, boardTmpDir: t.tmp, dryRun: true });
    assert.equal(dry.ok, true);
    assert.deepEqual(dry.boardInjection, { enabled: false, reason: "dry_run", instructions: [] });
    assert.equal(fs.existsSync(path.join(t.tmp, "agent-commander-opencode")), false);
    assert.deepEqual(readBoard(t.repo, t.boardOpts).messages[0].readBy, []);
  } finally {
    t.cleanup();
  }
});

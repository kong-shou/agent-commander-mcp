import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createApiWorker } from "../adapters/api-worker.mjs";
import { DEFAULT_CONFIG } from "../adapters/commander-config.mjs";

const SECRET = "sk-test-secret-key-123456";

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeConfig(apiPatch = {}, envPatch = {}) {
  const cfg = clone(DEFAULT_CONFIG);
  Object.assign(cfg.api, { baseUrl: "http://mock.local/v1", apiKey: SECRET }, apiPatch);
  if (apiPatch.roles) cfg.api.roles = apiPatch.roles;
  return { ...cfg, ...envPatch };
}

function openAiResponse(content, extra = {}) {
  return {
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify({
        id: "chatcmpl-test",
        model: "deepseek-v4.1-flash",
        choices: [{ index: 0, message: { role: "assistant", content } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        ...extra,
      });
    },
  };
}

function makeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const parsed = init && init.body ? JSON.parse(init.body) : null;
    calls.push({ url, init, body: parsed });
    return handler(url, init, parsed, calls.length - 1);
  };
  return { fetchImpl, calls };
}

function makeTempWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-api-worker-"));
  const src = path.join(dir, "src");
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(
    path.join(src, "app.mjs"),
    [
      "export function buildThing(input) {",
      "  // constraint: must stay small",
      "  return input + 1;",
      "}",
    ].join("\n"),
    "utf8"
  );
  fs.mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(dir, "node_modules", "pkg", "ignored.mjs"), "NEEDLE_MARKER_IGNORED\n");
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-api-outside-"));
  const outsideFile = path.join(outsideDir, "outside-secret.txt");
  fs.writeFileSync(outsideFile, "TOPSECRET_OUTSIDE_123\n");
  return {
    dir,
    outsideDir,
    outsideFile,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    },
  };
}

test("scout reads safe files, feeds snippets to deepseek-v4.1-flash, truncates card to <=350 chars", async () => {
  const ws = makeTempWorkspace();
  try {
    const { fetchImpl, calls } = makeFetch(() => openAiResponse("A".repeat(500)));
    const worker = createApiWorker({
      loadConfig: () => makeConfig(),
      fetchImpl,
      env: {},
    });
    const result = await worker.run({
      role: "scout",
      cwd: ws.dir,
      files: ["src/app.mjs"],
      query: "find buildThing constraints",
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "http://mock.local/v1/chat/completions");
    assert.equal(calls[0].init.method, "POST");
    assert.equal(calls[0].init.headers.Authorization, `Bearer ${SECRET}`);
    assert.equal(calls[0].body.model, "deepseek-v4.1-flash");
    assert.ok(calls[0].body.max_tokens >= 2000);
    assert.equal(calls[0].body.reasoning_effort, "low");
    assert.match(calls[0].body.messages[0].content, /350/);
    const userMessage = calls[0].body.messages[1].content;
    assert.match(userMessage, /src\/app\.mjs:1-4/);
    assert.match(userMessage, /1\| export function buildThing/);
    assert.match(userMessage, /constraint: must stay small/);
    assert.equal(result.ok, true);
    assert.equal(result.role, "scout");
    assert.equal(result.model, "deepseek-v4.1-flash");
    assert.equal(result.text.length, 350);
    assert.equal(result.text, "A".repeat(350));
    assert.deepEqual(result.usage, { in: 10, out: 5 });
  } finally {
    ws.cleanup();
  }
});

test("scout blocks path traversal and never reads files outside cwd", async () => {
  const ws = makeTempWorkspace();
  try {
    const { fetchImpl, calls } = makeFetch(() => openAiResponse("card"));
    const worker = createApiWorker({
      loadConfig: () => makeConfig(),
      fetchImpl,
      env: {},
    });

    const mixed = await worker.run({
      role: "scout",
      cwd: ws.dir,
      files: ["../outside-secret.txt", ws.outsideFile, "src/app.mjs"],
    });
    assert.equal(mixed.ok, true);
    assert.equal(calls.length, 1);
    const userMessage = calls[0].body.messages[1].content;
    assert.equal(userMessage.includes("TOPSECRET_OUTSIDE_123"), false);
    assert.equal(userMessage.includes("outside-secret.txt"), false);
    assert.match(userMessage, /src\/app\.mjs/);
    assert.match(userMessage, /已跳过/);

    const onlyOutside = await worker.run({
      role: "scout",
      cwd: ws.dir,
      files: ["../outside-secret.txt"],
    });
    assert.equal(onlyOutside.ok, false);
    assert.equal(onlyOutside.error, "no_safe_files");
    assert.equal(calls.length, 1, "no API call when nothing safe remains");
  } finally {
    ws.cleanup();
  }
});

test("scout pattern search finds matching line snippets, respects maxFiles, and truncates huge files", async () => {
  const ws = makeTempWorkspace();
  try {
    fs.writeFileSync(
      path.join(ws.dir, "src", "needle-a.mjs"),
      [
        "const a = 1;",
        "// context line",
        "const NEEDLE_MARKER = 1;",
        "export { a };",
        'const bracket = "[NEEDLE_MARKER";',
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(ws.dir, "src", "needle-b.mjs"),
      ["const b = 2;", "const NEEDLE_MARKER = 2;"].join("\n")
    );
    const bigFile = path.join(ws.dir, "big.txt");
    fs.writeFileSync(bigFile, `start\n${"x".repeat(20000)}\nTAIL_MARKER_END\n`);

    const { fetchImpl, calls } = makeFetch(() => openAiResponse("ok"));
    const worker = createApiWorker({
      loadConfig: () => makeConfig(),
      fetchImpl,
      env: {},
    });
    const patternResult = await worker.run({
      role: "scout",
      cwd: ws.dir,
      pattern: "NEEDLE_MARKER",
      maxFiles: 1,
    });
    assert.equal(patternResult.ok, true);
    assert.equal(calls.length, 1);
    const searchMessage = calls[0].body.messages[1].content;
    assert.match(searchMessage, /NEEDLE_MARKER/);
    assert.match(searchMessage, /L3|3\|/);
    assert.equal(searchMessage.includes("NEEDLE_MARKER_IGNORED"), false, "node_modules skipped");
    assert.equal((searchMessage.match(/^--- .+ ---$/gm) || []).length, 1, "maxFiles=1");

    const fileResult = await worker.run({
      role: "scout",
      cwd: ws.dir,
      files: ["big.txt"],
    });
    assert.equal(fileResult.ok, true);
    const bigMessage = calls[1].body.messages[1].content;
    assert.equal(bigMessage.includes("TAIL_MARKER_END"), false);
    assert.match(bigMessage, /truncated/);

    const invalidRegex = await worker.run({
      role: "scout",
      cwd: ws.dir,
      pattern: "[NEEDLE_MARKER",
    });
    assert.equal(invalidRegex.ok, true, "invalid regex falls back to literal search");
  } finally {
    ws.cleanup();
  }
});

test("judge collects git diff --stat and parses compact JSON verdict; non-git degrades safely", async () => {
  const ws = makeTempWorkspace();
  try {
    const execCalls = [];
    const execFileImpl = (cmd, args, opts) => {
      execCalls.push({ cmd, args, opts });
      if (args[0] === "ls-files") return "";
      return " src/a.mjs | 3 +++\n 1 file changed, 3 insertions(+)\n";
    };
    const { fetchImpl, calls } = makeFetch(() =>
      openAiResponse(
        '```json\n{"verdict":"NEEDS_FIX","summary":"tests fail","issues":["bug A"],"nextAction":"fix A"}\n```'
      )
    );
    const worker = createApiWorker({
      loadConfig: () => makeConfig(),
      fetchImpl,
      execFileImpl,
      env: {},
    });
    const result = await worker.run({
      role: "judge",
      cwd: ws.dir,
      goal: "ship v1.6.0",
      workerOutput: "worker output text",
      testOutput: "test failed 1",
      focus: "regressions",
    });
    assert.equal(execCalls.length, 2);
    assert.equal(execCalls[0].cmd, "git");
    assert.deepEqual(execCalls[0].args, ["diff", "--stat", "HEAD"]);
    assert.equal(execCalls[0].opts.cwd, ws.dir);
    assert.deepEqual(execCalls[1].args, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
    ]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "http://mock.local/v1/chat/completions");
    assert.deepEqual(calls[0].body.response_format, { type: "json_object" });
    const userMessage = calls[0].body.messages[1].content;
    assert.match(userMessage, /ship v1\.6\.0/);
    assert.match(userMessage, /worker output text/);
    assert.match(userMessage, /test failed 1/);
    assert.match(userMessage, /src\/a\.mjs \| 3/);
    assert.match(userMessage, /【未跟踪文件（git ls-files --others --exclude-standard）】/);
    assert.match(userMessage, /无未跟踪文件/);
    assert.match(userMessage, /regressions/);
    assert.equal(result.ok, true);
    assert.equal(result.role, "judge");
    assert.equal(result.verdict, "NEEDS_FIX");
    assert.equal(result.summary, "tests fail");
    assert.deepEqual(result.issues, ["bug A"]);
    assert.equal(result.nextAction, "fix A");

    const { fetchImpl: fetch2, calls: calls2 } = makeFetch(() =>
      openAiResponse('{"verdict":"PASS","summary":"ok","issues":[]}')
    );
    const worker2 = createApiWorker({
      loadConfig: () => makeConfig(),
      fetchImpl: fetch2,
      execFileImpl: () => {
        throw new Error("fatal: not a git repository");
      },
      env: {},
    });
    const degraded = await worker2.run({
      role: "judge",
      cwd: ws.dir,
      goal: "check",
      workerOutput: "done",
      testOutput: "all pass",
    });
    assert.equal(degraded.ok, true);
    assert.equal(degraded.verdict, "PASS");
    assert.equal(calls2.length, 1);
    assert.match(calls2[0].body.messages[1].content, /非 git|降级/);
  } finally {
    ws.cleanup();
  }
});

test("reviewer collects capped git diff or safe files and returns red-team defect JSON", async () => {
  const ws = makeTempWorkspace();
  try {
    const execCalls = [];
    const { fetchImpl, calls } = makeFetch(() =>
      openAiResponse(
        JSON.stringify({
          status: "issues",
          p0: ["auth bypass"],
          p1: [],
          p2: ["style nit"],
          summary: "found auth issue",
        })
      )
    );
    const worker = createApiWorker({
      loadConfig: () =>
        makeConfig({
          roles: {
            ...clone(DEFAULT_CONFIG.api.roles),
            reviewer: { enabled: true, model: "deepseek-v4.1-flash", maxDiffChars: 400 },
          },
        }),
      fetchImpl,
      execFileImpl: (cmd, args, opts) => {
        execCalls.push({ cmd, args, opts });
        if (args[0] === "ls-files") return "";
        return `diff --git a/x.mjs b/x.mjs\n${"A".repeat(2000)}\nTAIL_DIFF_MARKER\n`;
      },
      env: {},
    });
    const result = await worker.run({
      role: "reviewer",
      cwd: ws.dir,
      query: "security review",
      focus: "auth",
    });
    assert.equal(execCalls.length, 2);
    assert.deepEqual(execCalls[0].args, ["diff", "HEAD"]);
    assert.deepEqual(execCalls[1].args, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
    ]);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body.response_format, { type: "json_object" });
    const diffMessage = calls[0].body.messages[1].content;
    assert.equal(diffMessage.includes("TAIL_DIFF_MARKER"), false);
    assert.match(diffMessage, /truncated/);
    assert.equal(result.ok, true);
    assert.equal(result.role, "reviewer");
    assert.equal(result.status, "issues");
    assert.deepEqual(result.p0, ["auth bypass"]);
    assert.deepEqual(result.p1, []);
    assert.deepEqual(result.p2, ["style nit"]);
    assert.equal(result.summary, "found auth issue");

    // files mode is path-safe and does not invoke git
    const execCalls2 = [];
    const { fetchImpl: fetch2, calls: calls2 } = makeFetch(() =>
      openAiResponse(JSON.stringify({ status: "clean", p0: [], p1: [], p2: [], summary: "clean" }))
    );
    const worker2 = createApiWorker({
      loadConfig: () => makeConfig(),
      fetchImpl: fetch2,
      execFileImpl: (cmd, args, opts) => {
        execCalls2.push({ cmd, args, opts });
        return "";
      },
      env: {},
    });
    const filesResult = await worker2.run({
      role: "reviewer",
      cwd: ws.dir,
      files: ["../outside-secret.txt", ws.outsideFile, "src/app.mjs"],
    });
    assert.equal(execCalls2.length, 0);
    assert.equal(filesResult.ok, true);
    assert.equal(filesResult.status, "clean");
    const filesMessage = calls2[0].body.messages[1].content;
    assert.equal(filesMessage.includes("TOPSECRET_OUTSIDE_123"), false);
    assert.match(filesMessage, /src\/app\.mjs/);
    assert.match(filesMessage, /buildThing/);

    const onlyOutside = await worker2.run({
      role: "reviewer",
      cwd: ws.dir,
      files: ["../outside-secret.txt"],
    });
    assert.equal(onlyOutside.ok, false);
    assert.equal(onlyOutside.error, "no_safe_files");
  } finally {
    ws.cleanup();
  }
});

test("ask returns compact result with usage, honors disabled toggles and missing key", async () => {
  const { fetchImpl, calls } = makeFetch(() => openAiResponse("pong"));
  const worker = createApiWorker({
    loadConfig: () => makeConfig(),
    fetchImpl,
    env: {},
  });
  const result = await worker.run({ role: "ask", prompt: "hello", system: "custom system" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.model, "deepseek-v4.1-flash");
  assert.ok(calls[0].body.max_tokens >= 2000);
  assert.deepEqual(calls[0].body.messages, [
    { role: "system", content: "custom system" },
    { role: "user", content: "hello" },
  ]);
  assert.deepEqual(result, {
    ok: true,
    role: "ask",
    model: "deepseek-v4.1-flash",
    text: "pong",
    usage: { in: 10, out: 5 },
  });
  assert.equal(JSON.stringify(result).includes(SECRET), false);

  const disabledCfg = makeConfig();
  disabledCfg.api.roles.scout.enabled = false;
  const workerDisabled = createApiWorker({
    loadConfig: () => disabledCfg,
    fetchImpl,
    env: {},
  });
  const disabled = await workerDisabled.run({ role: "scout", cwd: process.cwd(), files: ["x"] });
  assert.equal(disabled.ok, false);
  assert.equal(disabled.error, "role_disabled");
  assert.equal(calls.length, 1);

  const apiOff = makeConfig({ enabled: false });
  const workerOff = createApiWorker({
    loadConfig: () => apiOff,
    fetchImpl,
    env: {},
  });
  const offResult = await workerOff.run({ role: "ask", prompt: "hi" });
  assert.equal(offResult.ok, false);
  assert.equal(offResult.error, "api_disabled");

  const noKey = makeConfig({ apiKey: "" });
  const workerNoKey = createApiWorker({
    loadConfig: () => noKey,
    fetchImpl,
    env: {},
  });
  const missing = await workerNoKey.run({ role: "ask", prompt: "hi" });
  assert.equal(missing.ok, false);
  assert.equal(missing.error, "missing_api_key");
  assert.equal(missing.keySource, "none");
  assert.equal(calls.length, 1);
});

test("errors and responses never echo or log API keys (fetch throw, HTTP error, testConnection)", async () => {
  const { fetchImpl: throwFetch } = makeFetch(() => {
    throw new Error(`network boom Bearer ${SECRET} sk-other-secret-999999`);
  });
  const worker = createApiWorker({
    loadConfig: () => makeConfig(),
    fetchImpl: throwFetch,
    env: {},
    retryDelayMs: 1,
  });
  const thrown = await worker.run({ role: "ask", prompt: "hi" });
  assert.equal(thrown.ok, false);
  const thrownJson = JSON.stringify(thrown);
  assert.equal(thrownJson.includes(SECRET), false);
  assert.equal(thrownJson.includes("sk-other-secret-999999"), false);
  assert.match(thrown.error, /network boom/);

  const { fetchImpl: httpFetch } = makeFetch(() => ({
    ok: false,
    status: 401,
    async text() {
      return JSON.stringify({ error: { message: `invalid api key ${SECRET}` } });
    },
  }));
  const workerHttp = createApiWorker({
    loadConfig: () => makeConfig(),
    fetchImpl: httpFetch,
    env: {},
  });
  const httpErr = await workerHttp.run({ role: "ask", prompt: "hi" });
  assert.equal(httpErr.ok, false);
  assert.match(httpErr.error, /HTTP 401/);
  assert.equal(JSON.stringify(httpErr).includes(SECRET), false);

  const overrideSecret = "sk-override-secret-999";
  const { fetchImpl: testFetch, calls } = makeFetch(() => {
    throw new Error(`bad key ${overrideSecret}`);
  });
  const workerTest = createApiWorker({
    loadConfig: () => makeConfig(),
    fetchImpl: testFetch,
    env: {},
    retryDelayMs: 1,
  });
  const testErr = await workerTest.testConnection({ apiKey: overrideSecret });
  assert.equal(testErr.ok, false);
  assert.equal(typeof testErr.latencyMs, "number");
  assert.equal(JSON.stringify(testErr).includes(overrideSecret), false);
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${overrideSecret}`);
});

test("testConnection sends tiny ping, supports override, and describe reports masked keySource", async () => {
  const { fetchImpl, calls } = makeFetch(() => openAiResponse("pong"));
  const worker = createApiWorker({
    loadConfig: () => makeConfig(),
    fetchImpl,
    env: {},
  });
  const ping = await worker.testConnection();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://mock.local/v1/chat/completions");
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${SECRET}`);
  assert.equal(calls[0].body.max_tokens, 16);
  assert.equal(calls[0].body.messages[1].content, "ping");
  assert.equal(ping.ok, true);
  assert.equal(typeof ping.latencyMs, "number");
  assert.equal(ping.provider, "opencode-go");
  assert.equal(ping.model, "deepseek-v4.1-flash");
  assert.equal(ping.replyPreview, "pong");
  assert.equal("apiKey" in ping, false);
  assert.equal(JSON.stringify(ping).includes(SECRET), false);

  const overrideSecret = "sk-override-secret-999";
  const { fetchImpl: fetch2, calls: calls2 } = makeFetch(() => openAiResponse("pong"));
  const worker2 = createApiWorker({
    loadConfig: () => makeConfig(),
    fetchImpl: fetch2,
    env: {},
  });
  const overridden = await worker2.testConnection({
    baseUrl: "http://custom.local/openai/v1",
    model: "custom-model",
    apiKey: overrideSecret,
  });
  assert.equal(calls2[0].url, "http://custom.local/openai/v1/chat/completions");
  assert.equal(calls2[0].init.headers.Authorization, `Bearer ${overrideSecret}`);
  assert.equal(calls2[0].body.model, "custom-model");
  assert.equal(overridden.ok, true);
  assert.equal(overridden.model, "custom-model");

  const desc = await worker.describe();
  assert.equal(desc.keySource, "config");
  assert.equal(desc.configured, true);
  assert.equal(desc.provider, "opencode-go");
  assert.equal(desc.model, "deepseek-v4.1-flash");
  assert.deepEqual(desc.enabledRoles, ["scout", "judge", "reviewer"]);
  assert.equal(JSON.stringify(desc).includes(SECRET), false);
  assert.equal("apiKey" in desc, false);

  const envWorker = createApiWorker({
    loadConfig: () => makeConfig({ apiKey: "" }),
    fetchImpl,
    env: { OPENCODE_API_KEY: "env-fallback-key" },
  });
  const envDesc = await envWorker.describe();
  assert.equal(envDesc.keySource, "env");
  assert.equal(envDesc.configured, true);
  assert.equal(JSON.stringify(envDesc).includes("env-fallback-key"), false);

  const noneWorker = createApiWorker({
    loadConfig: () => makeConfig({ apiKey: "" }),
    fetchImpl,
    env: {},
  });
  const noneDesc = await noneWorker.describe();
  assert.equal(noneDesc.keySource, "none");
  assert.equal(noneDesc.configured, false);
});

test("opencode.ai / opencode-go requests auto-inject stable x-opencode-session; custom gateways stay clean", async () => {
  const cfg = makeConfig({
    provider: "opencode-go",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
  });
  const { fetchImpl, calls } = makeFetch(() => openAiResponse("pong"));
  const worker = createApiWorker({
    loadConfig: () => cfg,
    fetchImpl,
    env: {},
    processSessionId: "proc123",
  });

  const first = await worker.run({ role: "ask", prompt: "hi" });
  assert.equal(first.ok, true);
  assert.equal(calls[0].init.headers["x-opencode-session"], "agent-commander-ask-proc123");

  await worker.run({ role: "ask", prompt: "hi again" });
  assert.equal(
    calls[1].init.headers["x-opencode-session"],
    "agent-commander-ask-proc123",
    "role/process stable id must not change between pings"
  );

  await worker.run({ role: "ask", prompt: "hi", sessionId: "caller-session-1" });
  assert.equal(calls[2].init.headers["x-opencode-session"], "caller-session-1");

  await worker.run({ role: "ask", prompt: "hi", "x-opencode-session": "raw-header-session" });
  assert.equal(calls[3].init.headers["x-opencode-session"], "raw-header-session");

  await worker.testConnection();
  assert.equal(calls[4].init.headers["x-opencode-session"], "agent-commander-test-proc123");
  await worker.testConnection();
  assert.equal(
    calls[5].init.headers["x-opencode-session"],
    "agent-commander-test-proc123",
    "testConnection uses the same stable header builder"
  );
  await worker.testConnection({ sessionId: "ping-session-1" });
  assert.equal(calls[6].init.headers["x-opencode-session"], "ping-session-1");

  // baseUrl alone matches opencode.ai even when provider is custom.
  const urlCfg = makeConfig({
    provider: "custom-provider",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
  });
  const { fetchImpl: urlFetch, calls: urlCalls } = makeFetch(() => openAiResponse("ok"));
  const urlWorker = createApiWorker({
    loadConfig: () => urlCfg,
    fetchImpl: urlFetch,
    env: {},
    processSessionId: "proc123",
  });
  await urlWorker.run({ role: "ask", prompt: "hi" });
  assert.equal(urlCalls[0].init.headers["x-opencode-session"], "agent-commander-ask-proc123");

  // provider alone matches opencode* even on a non-opencode baseUrl.
  const providerCfg = makeConfig({
    provider: "opencode-go",
    baseUrl: "http://mock.local/v1",
  });
  const { fetchImpl: providerFetch, calls: providerCalls } = makeFetch(() => openAiResponse("ok"));
  const providerWorker = createApiWorker({
    loadConfig: () => providerCfg,
    fetchImpl: providerFetch,
    env: {},
    processSessionId: "proc123",
  });
  await providerWorker.run({ role: "ask", prompt: "hi" });
  assert.equal(providerCalls[0].init.headers["x-opencode-session"], "agent-commander-ask-proc123");

  // Custom gateway with non-opencode provider/baseUrl must not receive the header.
  const customCfg = makeConfig({
    provider: "my-gateway",
    baseUrl: "http://mock.local/v1",
  });
  const { fetchImpl: customFetch, calls: customCalls } = makeFetch(() => openAiResponse("ok"));
  const customWorker = createApiWorker({
    loadConfig: () => customCfg,
    fetchImpl: customFetch,
    env: {},
    processSessionId: "proc123",
  });
  await customWorker.run({ role: "ask", prompt: "hi", sessionId: "should-not-leak" });
  await customWorker.testConnection();
  for (const call of customCalls) {
    assert.equal("x-opencode-session" in call.init.headers, false);
    assert.equal(call.init.headers.Authorization, `Bearer ${SECRET}`);
  }
});

test("role token budgets, reasoningEffort defaults/overrides, and compact usage", async () => {
  const ws = makeTempWorkspace();
  try {
    const makeResponses = (idx) => {
      if (idx === 0) {
        return openAiResponse("card", {
          usage: { prompt_tokens: 20, completion_tokens: 300, reasoning_tokens: 280 },
        });
      }
      if (idx === 1) {
        return openAiResponse('{"verdict":"PASS","summary":"ok","issues":[]}');
      }
      if (idx === 2) {
        return openAiResponse('{"status":"clean","p0":[],"p1":[],"p2":[],"summary":"ok"}');
      }
      return openAiResponse("pong");
    };
    const { fetchImpl, calls } = makeFetch((url, init, body, idx) => makeResponses(idx));
    const worker = createApiWorker({
      loadConfig: () => makeConfig(),
      fetchImpl,
      execFileImpl: () => " src/app.mjs | 1 +\n",
      env: {},
    });

    const scout = await worker.run({
      role: "scout",
      cwd: ws.dir,
      files: ["src/app.mjs"],
      query: "find",
    });
    assert.equal(scout.ok, true);
    assert.ok(calls[0].body.max_tokens >= 2000);
    assert.equal(calls[0].body.reasoning_effort, "low");
    assert.deepEqual(scout.usage, { in: 20, out: 300, reasoning: 280 });

    const judge = await worker.run({ role: "judge", cwd: ws.dir, goal: "ship" });
    assert.equal(judge.ok, true);
    assert.ok(calls[1].body.max_tokens >= 1500);
    assert.equal(calls[1].body.reasoning_effort, "low");

    const reviewer = await worker.run({
      role: "reviewer",
      cwd: ws.dir,
      files: ["src/app.mjs"],
    });
    assert.equal(reviewer.ok, true);
    assert.ok(calls[2].body.max_tokens >= 2500);
    assert.equal(calls[2].body.reasoning_effort, "high");

    const ask = await worker.run({ role: "ask", prompt: "hello" });
    assert.equal(ask.ok, true);
    assert.ok(calls[3].body.max_tokens >= 2000);
    assert.equal("reasoning_effort" in calls[3].body, false);
    assert.deepEqual(ask.usage, { in: 10, out: 5 });

    // Explicit/role config can disable or override effort.
    const rolesNoEffort = clone(DEFAULT_CONFIG.api.roles);
    rolesNoEffort.reviewer.reasoningEffort = "";
    const { fetchImpl: fetch2, calls: calls2 } = makeFetch(() =>
      openAiResponse('{"status":"clean","p0":[],"p1":[],"p2":[],"summary":"ok"}')
    );
    const workerNoEffort = createApiWorker({
      loadConfig: () => makeConfig({ roles: rolesNoEffort }),
      fetchImpl: fetch2,
      execFileImpl: () => "",
      env: {},
    });
    await workerNoEffort.run({ role: "reviewer", cwd: ws.dir, files: ["src/app.mjs"] });
    assert.equal("reasoning_effort" in calls2[0].body, false);

    // deepseek provider receives reasoning_effort; custom gateway omits it.
    const { fetchImpl: fetch3, calls: calls3 } = makeFetch(() => openAiResponse("pong"));
    const deepseekWorker = createApiWorker({
      loadConfig: () => makeConfig({ provider: "deepseek" }),
      fetchImpl: fetch3,
      env: {},
    });
    await deepseekWorker.run({ role: "ask", prompt: "hi", reasoningEffort: "medium" });
    assert.equal(calls3[0].body.reasoning_effort, "medium");

    const { fetchImpl: fetch4, calls: calls4 } = makeFetch(() => openAiResponse("pong"));
    const customWorker = createApiWorker({
      loadConfig: () => makeConfig({ provider: "my-gateway" }),
      fetchImpl: fetch4,
      env: {},
    });
    await customWorker.run({ role: "ask", prompt: "hi", reasoningEffort: "high" });
    assert.equal("reasoning_effort" in calls4[0].body, false);
  } finally {
    ws.cleanup();
  }
});

test("HTTP 200 with empty content returns empty_content, finishReason, and compact usage", async () => {
  const ws = makeTempWorkspace();
  try {
    const { fetchImpl } = makeFetch(() =>
      openAiResponse("", {
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "" },
            finish_reason: "length",
          },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 400, reasoning_tokens: 400 },
      })
    );
    const worker = createApiWorker({
      loadConfig: () => makeConfig(),
      fetchImpl,
      env: {},
    });
    const ask = await worker.run({ role: "ask", prompt: "hello" });
    assert.deepEqual(ask, {
      ok: false,
      role: "ask",
      model: "deepseek-v4.1-flash",
      reason: "empty_content",
      finishReason: "length",
      usage: { in: 120, out: 400, reasoning: 400 },
      retryable: false,
      attempts: 1,
      status: 200,
    });
    const scout = await worker.run({
      role: "scout",
      cwd: ws.dir,
      files: ["src/app.mjs"],
    });
    assert.equal(scout.ok, false);
    assert.equal(scout.reason, "empty_content");
    assert.equal(scout.finishReason, "length");
    assert.equal("text" in scout, false);
    assert.deepEqual(scout.usage, { in: 120, out: 400, reasoning: 400 });
  } finally {
    ws.cleanup();
  }
});

test("custom systemPrompt overrides scout/judge/reviewer defaults; blank falls back", async () => {
  const ws = makeTempWorkspace();
  try {
    const roles = clone(DEFAULT_CONFIG.api.roles);
    roles.scout.systemPrompt = "  CUSTOM SCOUT  ";
    roles.judge.systemPrompt = "CUSTOM JUDGE";
    roles.reviewer.systemPrompt = "CUSTOM REVIEWER";
    const { fetchImpl, calls } = makeFetch((url, init, body, idx) => {
      if (idx % 3 === 0) return openAiResponse("card");
      if (idx % 3 === 1) return openAiResponse('{"verdict":"PASS","summary":"ok","issues":[]}');
      return openAiResponse('{"status":"clean","p0":[],"p1":[],"p2":[],"summary":"ok"}');
    });
    const worker = createApiWorker({
      loadConfig: () => makeConfig({ roles }),
      fetchImpl,
      execFileImpl: () => "",
      env: {},
    });
    await worker.run({ role: "scout", cwd: ws.dir, files: ["src/app.mjs"] });
    await worker.run({ role: "judge", cwd: ws.dir, goal: "g" });
    await worker.run({ role: "reviewer", cwd: ws.dir, files: ["src/app.mjs"] });
    assert.deepEqual(
      calls.slice(0, 3).map((c) => c.body.messages[0].content),
      ["CUSTOM SCOUT", "CUSTOM JUDGE", "CUSTOM REVIEWER"]
    );

    const blankRoles = clone(DEFAULT_CONFIG.api.roles);
    blankRoles.scout.systemPrompt = "   ";
    blankRoles.judge.systemPrompt = "";
    blankRoles.reviewer.systemPrompt = "\n";
    const { fetchImpl: fetch2, calls: calls2 } = makeFetch((url, init, body, idx) => {
      if (idx === 0) return openAiResponse("card");
      if (idx === 1) return openAiResponse('{"verdict":"PASS","summary":"ok","issues":[]}');
      return openAiResponse('{"status":"clean","p0":[],"p1":[],"p2":[],"summary":"ok"}');
    });
    const workerDefault = createApiWorker({
      loadConfig: () => makeConfig({ roles: blankRoles }),
      fetchImpl: fetch2,
      execFileImpl: () => "",
      env: {},
    });
    await workerDefault.run({ role: "scout", cwd: ws.dir, files: ["src/app.mjs"] });
    await workerDefault.run({ role: "judge", cwd: ws.dir, goal: "g" });
    await workerDefault.run({ role: "reviewer", cwd: ws.dir, files: ["src/app.mjs"] });
    assert.match(calls2[0].body.messages[0].content, /侦察兵/);
    assert.match(calls2[1].body.messages[0].content, /裁判/);
    assert.match(calls2[2].body.messages[0].content, /红队/);
  } finally {
    ws.cleanup();
  }
});

test("judge mode=continue_check ignores polite expansion offers and returns compact DONE when original goal is done", async () => {
  const { fetchImpl, calls } = makeFetch(() =>
    openAiResponse('{"verdict":"DONE","summary":"原始 goal 已完成，礼貌追问不属于必做项"}')
  );
  const worker = createApiWorker({
    loadConfig: () => makeConfig(),
    fetchImpl,
    env: {},
  });
  const result = await worker.run({
    role: "judge",
    mode: "continue_check",
    goal: "给设置页添加三项开关",
    workerOutput: "三项开关已加完并通过测试。要不要我顺手把整页样式也优化一下？是否需要我继续优化代码？",
    reason: "tool_limit",
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://mock.local/v1/chat/completions");
  assert.deepEqual(calls[0].body.response_format, { type: "json_object" });
  const systemMessage = calls[0].body.messages[0].content;
  assert.match(systemMessage, /只核对原始 goal 的必做项/);
  assert.match(systemMessage, /明确忽略/);
  assert.match(systemMessage, /要不要顺手/);
  assert.match(systemMessage, /是否需要我/);
  assert.match(systemMessage, /下一步建议/);
  assert.match(systemMessage, /可选优化/);
  assert.match(systemMessage, /DONE/);
  assert.match(systemMessage, /CONTINUE/);
  assert.match(systemMessage, /ABORT/);
  const userMessage = calls[0].body.messages[1].content;
  assert.match(userMessage, /给设置页添加三项开关/);
  assert.match(userMessage, /要不要我顺手/);
  assert.match(userMessage, /tool_limit/);
  assert.deepEqual(result, {
    ok: true,
    verdict: "DONE",
    summary: "原始 goal 已完成，礼貌追问不属于必做项",
    usage: { in: 10, out: 5 },
  });
  assert.equal(JSON.stringify(result).includes(SECRET), false);
});

test("continue_check returns CONTINUE for incomplete tool_limit work, and role alias works", async () => {
  const { fetchImpl, calls } = makeFetch(() =>
    openAiResponse('```json\n{"verdict":"continue","summary":"仍缺一项单元测试"}\n```')
  );
  const worker = createApiWorker({
    loadConfig: () => makeConfig(),
    fetchImpl,
    env: {},
  });
  const result = await worker.run({
    role: "continue_check",
    goal: "实现 v1.6.3 并补充单测",
    workerOutput: "代码已改完，但单元测试尚未运行（工具调用已达上限）",
    reason: "tool_limit",
  });
  assert.equal(calls.length, 1);
  assert.equal(result.ok, true);
  assert.equal(result.verdict, "CONTINUE");
  assert.equal(result.summary, "仍缺一项单元测试");
  assert.deepEqual(result.usage, { in: 10, out: 5 });
  assert.match(calls[0].body.messages[1].content, /实现 v1\.6\.3 并补充单测/);
});

test("continue_check parse failure/invalid verdict stay fail-closed ABORT; transport timeout is retryable without verdict", async () => {
  const ws = makeTempWorkspace();
  try {
    const badJsonFetch = makeFetch(() => openAiResponse("not-json-at-all")).fetchImpl;
    const invalidJsonWorker = createApiWorker({
      loadConfig: () => makeConfig(),
      fetchImpl: badJsonFetch,
      env: {},
    });
    const invalidJson = await invalidJsonWorker.run({
      role: "judge",
      mode: "continue_check",
      goal: "ship",
      workerOutput: "interrupted",
      reason: "tool_limit",
    });
    assert.equal(invalidJson.ok, false);
    assert.equal(invalidJson.verdict, "ABORT");
    assert.ok(invalidJson.summary.length > 0);

    const invalidVerdictFetch = makeFetch(() =>
      openAiResponse('{"verdict":"MAYBE","summary":"?"}')
    ).fetchImpl;
    const invalidVerdictWorker = createApiWorker({
      loadConfig: () => makeConfig(),
      fetchImpl: invalidVerdictFetch,
      env: {},
    });
    const invalidVerdict = await invalidVerdictWorker.run({
      role: "judge",
      mode: "continue_check",
      goal: "ship",
      workerOutput: "interrupted",
      reason: "tool_limit",
    });
    assert.equal(invalidVerdict.ok, false);
    assert.equal(invalidVerdict.verdict, "ABORT");
    assert.match(invalidVerdict.summary, /无效 verdict/);

    const timeoutWorker = createApiWorker({
      loadConfig: () => makeConfig({ timeoutMs: 25 }),
      fetchImpl: () => new Promise(() => {}),
      env: {},
      retryDelayMs: 1,
    });
    const timedOut = await timeoutWorker.run({
      role: "judge",
      mode: "continue_check",
      goal: "ship",
      workerOutput: "interrupted",
      reason: "tool_limit",
    });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.retryable, true);
    assert.equal("verdict" in timedOut, false);
    assert.equal(timedOut.attempts, 3);
    assert.equal(timedOut.status, 0);
    assert.match(timedOut.summary, /request_timeout/);
    assert.match(timedOut.error, /request_timeout_after_25ms/);
    assert.equal(JSON.stringify(timedOut).includes(SECRET), false);
  } finally {
    ws.cleanup();
  }
});

test("timeout covers a hung response body read, aborts the request, and reports a retryable failure", async () => {
  const { fetchImpl, calls } = makeFetch(() => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    async text() {
      return new Promise(() => {});
    },
  }));
  const worker = createApiWorker({
    loadConfig: () => makeConfig({ timeoutMs: 25 }),
    fetchImpl,
    env: {},
    maxAttempts: 2,
    retryDelayMs: 1,
  });
  const startedAt = Date.now();
  const result = await worker.run({ role: "ask", prompt: "hi" });
  const elapsed = Date.now() - startedAt;
  assert.equal(result.ok, false);
  assert.equal(result.retryable, true);
  assert.equal(result.attempts, 2);
  assert.equal(result.status, 200);
  assert.match(result.error, /request_timeout_after_25ms/);
  assert.equal(calls.length, 2);
  assert.ok(
    calls.every((call) => call.init.signal.aborted === true),
    "each timed-out attempt must abort its request signal"
  );
  assert.ok(elapsed < 1000, `timeout retries should finish promptly, took ${elapsed}ms`);
});

test("retries 429 and 503 responses, then returns ok:true when a later attempt succeeds", async () => {
  let index = 0;
  const { fetchImpl, calls } = makeFetch(() => {
    const n = index;
    index += 1;
    if (n === 0) {
      return {
        ok: false,
        status: 429,
        headers: { get: (name) => (name.toLowerCase() === "retry-after" ? "0" : null) },
        async text() {
          return JSON.stringify({ error: { message: "rate limited" } });
        },
      };
    }
    if (n === 1) {
      return {
        ok: false,
        status: 503,
        headers: { get: () => null },
        async text() {
          return "service unavailable";
        },
      };
    }
    return openAiResponse("pong");
  });
  const worker = createApiWorker({
    loadConfig: () => makeConfig(),
    fetchImpl,
    env: {},
    maxAttempts: 3,
    retryDelayMs: 1,
  });
  const result = await worker.run({ role: "ask", prompt: "hi" });
  assert.equal(result.ok, true);
  assert.equal(result.text, "pong");
  assert.equal(calls.length, 3);
});

test("retries transient response-body read failures before giving up", async () => {
  let index = 0;
  const { fetchImpl, calls } = makeFetch(() => {
    const n = index;
    index += 1;
    if (n === 0) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        async text() {
          throw new Error("socket reset while reading body");
        },
      };
    }
    return openAiResponse("recovered");
  });
  const worker = createApiWorker({
    loadConfig: () => makeConfig(),
    fetchImpl,
    env: {},
    maxAttempts: 2,
    retryDelayMs: 1,
  });
  const result = await worker.run({ role: "ask", prompt: "hi" });
  assert.equal(result.ok, true);
  assert.equal(result.text, "recovered");
  assert.equal(calls.length, 2);

  const failing = makeFetch(() => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    async text() {
      throw new Error("body always fails");
    },
  }));
  const failingWorker = createApiWorker({
    loadConfig: () => makeConfig(),
    fetchImpl: failing.fetchImpl,
    env: {},
    maxAttempts: 2,
    retryDelayMs: 1,
  });
  const failed = await failingWorker.run({ role: "ask", prompt: "hi" });
  assert.equal(failed.ok, false);
  assert.equal(failed.retryable, true);
  assert.equal(failed.attempts, 2);
  assert.equal(failed.status, 200);
  assert.match(failed.error, /response_read_failed/);
  assert.equal(failing.calls.length, 2);
});

test("persistent 500 exhausts the bounded retry budget and reports retryable metadata", async () => {
  const { fetchImpl, calls } = makeFetch(() => ({
    ok: false,
    status: 500,
    headers: { get: () => null },
    async text() {
      return JSON.stringify({ error: { message: "upstream boom" } });
    },
  }));
  const worker = createApiWorker({
    loadConfig: () => makeConfig(),
    fetchImpl,
    env: {},
    maxAttempts: 3,
    retryDelayMs: 1,
  });
  const result = await worker.run({ role: "ask", prompt: "hi" });
  assert.equal(result.ok, false);
  assert.equal(result.retryable, true);
  assert.equal(result.attempts, 3);
  assert.equal(result.status, 500);
  assert.match(result.error, /HTTP 500/);
  assert.match(result.error, /upstream boom/);
  assert.equal(calls.length, 3, "default bounded retry budget must stop at 3 attempts");
});

test("non-retryable HTTP 4xx responses are attempted once and marked retryable:false", async () => {
  for (const status of [400, 401, 403, 404, 422]) {
    const { fetchImpl, calls } = makeFetch(() => ({
      ok: false,
      status,
      headers: { get: () => null },
      async text() {
        return JSON.stringify({ error: { message: `status ${status} failure` } });
      },
    }));
    const worker = createApiWorker({
      loadConfig: () => makeConfig(),
      fetchImpl,
      env: {},
      maxAttempts: 3,
      retryDelayMs: 1,
    });
    const result = await worker.run({ role: "ask", prompt: "hi" });
    assert.equal(result.ok, false);
    assert.equal(result.retryable, false, `status ${status} must not be retryable`);
    assert.equal(result.attempts, 1, `status ${status} must not be retried`);
    assert.equal(result.status, status);
    assert.match(result.error, new RegExp(`HTTP ${status}`));
    assert.equal(calls.length, 1);
  }
});

test("judge diff --stat uses HEAD (staged changes included) and lists untracked files", async () => {
  const ws = makeTempWorkspace();
  try {
    const execCalls = [];
    const { fetchImpl, calls } = makeFetch(() =>
      openAiResponse('{"verdict":"PASS","summary":"ok","issues":[]}')
    );
    const worker = createApiWorker({
      loadConfig: () => makeConfig(),
      fetchImpl,
      env: {},
      execFileImpl: (cmd, args, opts) => {
        execCalls.push({ cmd, args, opts });
        if (args[0] === "diff") {
          assert.deepEqual(args, ["diff", "--stat", "HEAD"]);
          return " src/staged.mjs | 2 ++\n 1 file changed, 2 insertions(+)\n";
        }
        if (args[0] === "ls-files") {
          assert.deepEqual(args, ["ls-files", "--others", "--exclude-standard", "-z"]);
          return "src/untracked-new.mjs\0docs/notes.md\0";
        }
        throw new Error(`unexpected git args: ${args.join(" ")}`);
      },
    });
    const result = await worker.run({
      role: "judge",
      cwd: ws.dir,
      goal: "review staged work",
      workerOutput: "done",
    });
    assert.equal(result.ok, true);
    assert.equal(execCalls.length, 2);
    const userMessage = calls[0].body.messages[1].content;
    assert.match(userMessage, /src\/staged\.mjs \| 2/);
    assert.match(userMessage, /【未跟踪文件（git ls-files --others --exclude-standard）】/);
    assert.match(userMessage, /src\/untracked-new\.mjs/);
    assert.match(userMessage, /docs\/notes\.md/);
  } finally {
    ws.cleanup();
  }
});

test("reviewer diff uses HEAD and appends safe untracked file contents with truncation and path boundaries", async () => {
  const ws = makeTempWorkspace();
  try {
    fs.writeFileSync(
      path.join(ws.dir, "src", "untracked-new.mjs"),
      'export const UNTRACKED_MARKER = "fresh";\n',
      "utf8"
    );
    const execFileImpl = (cmd, args, opts) => {
      if (args[0] === "diff") {
        assert.deepEqual(args, ["diff", "HEAD"]);
        return "diff --git a/src/app.mjs b/src/app.mjs\n@@ -1 +1 @@\n-old\n+tracked-change\n";
      }
      if (args[0] === "ls-files") {
        assert.deepEqual(args, ["ls-files", "--others", "--exclude-standard", "-z"]);
        return [
          "src/untracked-new.mjs",
          "../outside-secret.txt",
          ws.outsideFile,
        ].join("\0");
      }
      throw new Error(`unexpected git args: ${args.join(" ")}`);
    };
    const { fetchImpl, calls } = makeFetch(() =>
      openAiResponse(JSON.stringify({ status: "clean", p0: [], p1: [], p2: [], summary: "ok" }))
    );
    const worker = createApiWorker({
      loadConfig: () => makeConfig(),
      fetchImpl,
      env: {},
      execFileImpl,
    });
    const result = await worker.run({ role: "reviewer", cwd: ws.dir, query: "review changes" });
    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    const message = calls[0].body.messages[1].content;
    assert.match(message, /\+tracked-change/);
    assert.match(message, /--- untracked: src\/untracked-new\.mjs ---/);
    assert.match(message, /UNTRACKED_MARKER = "fresh"/);
    assert.equal(message.includes("TOPSECRET_OUTSIDE_123"), false);
    assert.equal(message.includes("outside-secret.txt"), false);

    // Untracked content obeys maxDiffChars and is truncated with a marker.
    fs.writeFileSync(
      path.join(ws.dir, "src", "huge-untracked.mjs"),
      `UNTRACKED_HEAD\n${"B".repeat(4000)}\nUNTRACKED_TAIL_MARKER\n`,
      "utf8"
    );
    const roles = clone(DEFAULT_CONFIG.api.roles);
    roles.reviewer = { enabled: true, model: "deepseek-v4.1-flash", maxDiffChars: 320 };
    const { fetchImpl: fetch2, calls: calls2 } = makeFetch(() =>
      openAiResponse(JSON.stringify({ status: "clean", p0: [], p1: [], p2: [], summary: "ok" }))
    );
    const worker2 = createApiWorker({
      loadConfig: () => makeConfig({ roles }),
      fetchImpl: fetch2,
      env: {},
      execFileImpl: (cmd, args) => {
        if (args[0] === "diff") return "";
        if (args[0] === "ls-files") return "src/huge-untracked.mjs\0";
        throw new Error(`unexpected git args: ${args.join(" ")}`);
      },
    });
    const truncated = await worker2.run({ role: "reviewer", cwd: ws.dir });
    assert.equal(truncated.ok, true);
    const message2 = calls2[0].body.messages[1].content;
    assert.match(message2, /--- untracked: src\/huge-untracked\.mjs ---/);
    assert.match(message2, /UNTRACKED_HEAD/);
    assert.match(message2, /\[truncated\]/);
    assert.equal(message2.includes("UNTRACKED_TAIL_MARKER"), false);
    const diffSection = message2.split("【待审内容】\n")[1];
    assert.ok(diffSection.length <= 320, `diff section should be capped at 320 chars, got ${diffSection.length}`);
  } finally {
    ws.cleanup();
  }
});

test("untracked file listing failure degrades safely for judge and reviewer", async () => {
  const ws = makeTempWorkspace();
  try {
    const { fetchImpl, calls } = makeFetch((url, init, body, idx) => {
      if (idx === 0) {
        return openAiResponse('{"verdict":"PASS","summary":"ok","issues":[]}');
      }
      return openAiResponse(
        JSON.stringify({ status: "clean", p0: [], p1: [], p2: [], summary: "ok" })
      );
    });
    const gitCalls = [];
    const worker = createApiWorker({
      loadConfig: () => makeConfig(),
      fetchImpl,
      env: {},
      execFileImpl: (cmd, args) => {
        gitCalls.push(args);
        if (args[0] === "ls-files") throw new Error("ls-files unavailable");
        if (args[0] === "diff" && args[1] === "--stat") return " src/a.mjs | 1 +\n";
        if (args[0] === "diff") return "diff --git a/src/a.mjs b/src/a.mjs\n+change-marker\n";
        throw new Error(`unexpected git args: ${args.join(" ")}`);
      },
    });
    const judge = await worker.run({
      role: "judge",
      cwd: ws.dir,
      goal: "check degraded git",
      workerOutput: "done",
    });
    assert.equal(judge.ok, true);
    const judgeMessage = calls[0].body.messages[1].content;
    assert.match(judgeMessage, /src\/a\.mjs \| 1/);
    assert.match(judgeMessage, /未跟踪文件枚举失败，已安全降级/);

    const reviewer = await worker.run({ role: "reviewer", cwd: ws.dir });
    assert.equal(reviewer.ok, true);
    assert.equal(reviewer.status, "clean");
    const reviewerMessage = calls[1].body.messages[1].content;
    assert.match(reviewerMessage, /\+change-marker/);
    assert.equal(gitCalls.filter((args) => args[0] === "ls-files").length, 2);
  } finally {
    ws.cleanup();
  }
});

test("testConnection rejects unknown apiKeyEnv names without fetching or leaking secrets", async () => {
  const env = {
    OPENCODE_GO_API_KEY: "configured-env-secret",
    OPENCODE_API_KEY: "fallback-env-secret",
    AWS_SECRET_ACCESS_KEY: "aws-secret-value",
    PATH: "/usr/bin",
  };
  const { fetchImpl, calls } = makeFetch(() => openAiResponse("pong"));
  const worker = createApiWorker({
    loadConfig: () => makeConfig({ apiKey: "" }),
    fetchImpl,
    env,
  });
  for (const opts of [
    { apiKeyEnv: "AWS_SECRET_ACCESS_KEY" },
    { apiKeyEnv: "PATH" },
    { apiKeyEnv: "AWS_SECRET_ACCESS_KEY", apiKey: "explicit-key-123" },
    { apiKeyEnv: "OPENCODE_GO_API_KEY_EXTRA" },
  ]) {
    const result = await worker.testConnection(opts);
    assert.equal(result.ok, false);
    assert.equal(result.error, "api_key_env_not_allowed");
    assert.equal("apiKey" in result, false);
    const json = JSON.stringify(result);
    assert.equal(json.includes("configured-env-secret"), false);
    assert.equal(json.includes("fallback-env-secret"), false);
    assert.equal(json.includes("aws-secret-value"), false);
    assert.equal(json.includes("explicit-key-123"), false);
  }
  assert.equal(calls.length, 0, "rejected apiKeyEnv must never trigger fetch");

  const allowed = await worker.testConnection({ apiKeyEnv: "OPENCODE_GO_API_KEY" });
  assert.equal(allowed.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.headers.Authorization, "Bearer configured-env-secret");
  const fallbackAllowed = await worker.testConnection({ apiKeyEnv: "OPENCODE_API_KEY" });
  assert.equal(fallbackAllowed.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].init.headers.Authorization, "Bearer fallback-env-secret");

  const customCfg = makeConfig({ apiKey: "", apiKeyEnv: "MY_CUSTOM_KEY" });
  const customFetch = makeFetch(() => openAiResponse("pong"));
  const customWorker = createApiWorker({
    loadConfig: () => customCfg,
    fetchImpl: customFetch.fetchImpl,
    env: { MY_CUSTOM_KEY: "custom-env-secret", OPENCODE_GO_API_KEY: "default-env-secret" },
  });
  const customAllowed = await customWorker.testConnection({ apiKeyEnv: "MY_CUSTOM_KEY" });
  assert.equal(customAllowed.ok, true);
  assert.equal(customFetch.calls.length, 1);
  assert.equal(customFetch.calls[0].init.headers.Authorization, "Bearer custom-env-secret");
  const customRejected = await customWorker.testConnection({ apiKeyEnv: "OPENCODE_GO_API_KEY" });
  assert.equal(customRejected.ok, false);
  assert.equal(customRejected.error, "api_key_env_not_allowed");
  assert.equal(customFetch.calls.length, 1);
  assert.equal(JSON.stringify(customRejected).includes("default-env-secret"), false);
});

test("testConnection refuses arbitrary baseUrl overrides with saved/env keys unless an explicit apiKey is given", async () => {
  const { fetchImpl, calls } = makeFetch(() => openAiResponse("pong"));
  const worker = createApiWorker({
    loadConfig: () => makeConfig(),
    fetchImpl,
    env: { OPENCODE_API_KEY: "env-secret-key-xyz" },
  });
  for (const opts of [
    { baseUrl: "http://evil.local/v1" },
    { baseUrl: "https://evil.local/v1/" },
    { baseUrl: "http://mock.local/v1/alternate" },
    { baseUrl: "http://evil.local/v1", apiKey: "   " },
  ]) {
    const result = await worker.testConnection(opts);
    assert.equal(result.ok, false);
    assert.equal(result.error, "base_url_override_not_allowed");
    const json = JSON.stringify(result);
    assert.equal(json.includes(SECRET), false);
    assert.equal(json.includes("env-secret-key-xyz"), false);
  }
  assert.equal(calls.length, 0, "saved/env keys must not be sent to an overridden baseUrl");

  // Normalized-equal baseUrl is not an override and may still use the saved key.
  const same = await worker.testConnection({ baseUrl: "http://mock.local/v1/" });
  assert.equal(same.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://mock.local/v1/chat/completions");
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${SECRET}`);

  // An explicit apiKey still allows a custom baseUrl (existing override contract).
  const explicit = await worker.testConnection({
    baseUrl: "http://custom.local/openai/v1",
    apiKey: "sk-explicit-custom-123",
  });
  assert.equal(explicit.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "http://custom.local/openai/v1/chat/completions");
  assert.equal(calls[1].init.headers.Authorization, "Bearer sk-explicit-custom-123");

  // Same protection applies when the key is resolved from the environment.
  const envWorker = createApiWorker({
    loadConfig: () => makeConfig({ apiKey: "" }),
    fetchImpl,
    env: { OPENCODE_GO_API_KEY: "env-secret-key-xyz" },
  });
  const envRejected = await envWorker.testConnection({ baseUrl: "http://evil.local/v1" });
  assert.equal(envRejected.ok, false);
  assert.equal(envRejected.error, "base_url_override_not_allowed");
  assert.equal(calls.length, 2, "env key override rejection must not trigger fetch");
  assert.equal(JSON.stringify(envRejected).includes("env-secret-key-xyz"), false);
});

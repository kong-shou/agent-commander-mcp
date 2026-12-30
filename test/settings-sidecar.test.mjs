import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import {
  createSettingsController,
  createStandaloneServer,
  startManagedSidecar,
} from "../plugin/sidecars/commander_settings/main.mjs";
import { DEFAULT_CONFIG, loadConfig, saveConfig } from "../adapters/commander-config.mjs";

const SIDECAR_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "plugin",
  "sidecars",
  "commander_settings"
);

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeTempConfigDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-settings-sidecar-"));
  const file = path.join(dir, "config.json");
  return {
    dir,
    file,
    env(extra = {}) {
      return { AGENT_COMMANDER_CONFIG: file, ...extra };
    },
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return JSON.stringify(body);
    },
    async json() {
      return body;
    },
  };
}

function openAiReply(content) {
  return jsonResponse({
    choices: [{ index: 0, message: { role: "assistant", content } }],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  });
}

test("sidecar.json manifest matches Antigravity native sidecar spec and web/index.html exists", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(SIDECAR_DIR, "sidecar.json"), "utf8"));
  assert.deepEqual(manifest, {
    command: "node",
    args: ["main.mjs"],
    restart_policy: "always",
    display_name: "Agent Commander 设置",
    has_web_ui: true,
    agent_permissions: { allows_user_interactions: false },
    ui_config: {
      views: [
        {
          path: "/",
          entrypoint: "SIDECAR_UI_ENTRYPOINT_AUX_PANE",
          title: "Commander 设置",
        },
      ],
    },
  });
  const indexPath = path.join(SIDECAR_DIR, "web", "index.html");
  assert.equal(fs.existsSync(indexPath), true);
  const html = fs.readFileSync(indexPath, "utf8");
  assert.ok(html.length > 0);
  assert.match(html, /<html/i);
  assert.doesNotMatch(html, /设置页 UI 尚未就绪/, "Gemini 前端应已写入或占位页存在");
});

test("GET/POST /api/config masks keys, preserves stored key, supports clearApiKey", async () => {
  const temp = makeTempConfigDir();
  try {
    const secret = "sk-sidecar-secret-111222";
    const env = temp.env({
      OPENCODE_GO_API_KEY: "env-key-visible-to-backend",
      OPENCODE_API_KEY: "",
    });
    saveConfig({ api: { apiKey: secret, baseUrl: "http://127.0.0.1:9000/v1" } }, { env });
    const controller = createSettingsController({
      env,
      fetchImpl: async () => {
        throw new Error("config routes should not fetch");
      },
      chromeDevToolsActivePortPath: path.join(temp.dir, "missing-DevToolsActivePort"),
    });

    const got = await controller.handleGetConfig();
    assert.equal(got.status, 200);
    assert.equal(got.json.ok, true);
    assert.equal(got.json.configPath, temp.file);
    assert.equal(got.json.envStatus.envName, "OPENCODE_GO_API_KEY");
    assert.equal(got.json.envStatus.hasEnvKey, true);
    assert.equal("apiKey" in got.json.config.api, false);
    assert.equal(got.json.config.api.hasApiKey, true);
    assert.equal(got.json.config.api.keySource, "config");
    assert.ok(got.json.config.api.apiKeyMasked.length > 0);
    assert.equal(JSON.stringify(got.json).includes(secret), false);

    const saved = await controller.handlePostConfig({
      config: {
        api: {
          baseUrl: "http://127.0.0.1:9001/v1",
          defaultModel: "m-new",
          roles: { scout: { systemPrompt: "SIDE-PROMPT", reasoningEffort: "high" } },
        },
        policy: {
          globalPrefix: "GP",
          workers: { deepseek: { role: "后端主程", promptPrefix: "PRE" } },
        },
        workers: {
          geminiWeb: {
            autoContinueOnToolLimit: true,
            maxToolLimitContinues: 5,
            judgeBeforeContinue: false,
          },
        },
        output: { tailLimit: 222 },
      },
      clearApiKey: false,
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.ok, true);
    assert.equal(saved.json.config.api.baseUrl, "http://127.0.0.1:9001/v1");
    assert.equal(saved.json.config.api.defaultModel, "m-new");
    assert.equal(saved.json.config.api.hasApiKey, true);
    assert.equal(saved.json.config.api.keySource, "config");
    assert.equal(saved.json.config.output.tailLimit, 222);
    assert.equal(saved.json.config.policy.globalPrefix, "GP");
    assert.equal(saved.json.config.policy.workers.deepseek.role, "后端主程");
    assert.equal(saved.json.config.policy.workers.deepseek.promptPrefix, "PRE");
    assert.equal(saved.json.config.policy.workers.codex.enabled, true);
    assert.equal(saved.json.config.api.roles.scout.systemPrompt, "SIDE-PROMPT");
    assert.equal(saved.json.config.api.roles.scout.reasoningEffort, "high");
    assert.equal(saved.json.config.workers.geminiWeb.autoContinueOnToolLimit, true);
    assert.equal(saved.json.config.workers.geminiWeb.maxToolLimitContinues, 5);
    assert.equal(saved.json.config.workers.geminiWeb.judgeBeforeContinue, false);
    assert.equal("apiKey" in saved.json.config.api, false);
    assert.equal(JSON.stringify(saved.json).includes(secret), false);
    assert.equal(typeof saved.json.savedAt, "string");
    assert.ok(Number.isFinite(Date.parse(saved.json.savedAt)));
    const stored = loadConfig(env);
    assert.equal(stored.api.apiKey, secret);
    assert.equal(stored.api.baseUrl, "http://127.0.0.1:9001/v1");
    assert.equal(stored.output.tailLimit, 222);
    assert.equal(stored.policy.globalPrefix, "GP");
    assert.equal(stored.policy.workers.deepseek.role, "后端主程");
    assert.equal(stored.api.roles.scout.systemPrompt, "SIDE-PROMPT");
    assert.equal(stored.api.roles.scout.reasoningEffort, "high");
    assert.equal(stored.workers.geminiWeb.autoContinueOnToolLimit, true);
    assert.equal(stored.workers.geminiWeb.maxToolLimitContinues, 5);
    assert.equal(stored.workers.geminiWeb.judgeBeforeContinue, false);

    // No env key: clearing via clearApiKey leaves keySource "none".
    const envNoKey = temp.env({ OPENCODE_GO_API_KEY: "", OPENCODE_API_KEY: "" });
    const controllerNoKey = createSettingsController({
      env: envNoKey,
      fetchImpl: async () => jsonResponse({}),
      chromeDevToolsActivePortPath: path.join(temp.dir, "missing-DevToolsActivePort"),
    });
    const cleared = await controllerNoKey.handlePostConfig({
      config: { api: { baseUrl: "http://127.0.0.1:9002/v1" } },
      clearApiKey: true,
    });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json.ok, true);
    assert.equal(cleared.json.config.api.hasApiKey, false);
    assert.equal(cleared.json.config.api.keySource, "none");
    assert.equal(loadConfig(envNoKey).api.apiKey, "");

    const bad = await controller.handlePostConfig({});
    assert.equal(bad.status, 400);
    assert.equal(bad.json.ok, false);
    assert.equal(bad.json.error, "missing_config");

    const invalid = await controller.handlePostConfig({
      config: { api: { baseUrl: "ftp://invalid" } },
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.json.ok, false);
    assert.match(invalid.json.error, /api\.baseUrl/);
  } finally {
    temp.cleanup();
  }
});

test("POST /api/test-api forwards override and never echoes the API key", async () => {
  const temp = makeTempConfigDir();
  try {
    const calls = [];
    const fakeFetch = async (url, init = {}) => {
      calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
      if (String(url).startsWith("http://mock-gateway.local")) {
        return openAiReply("pong");
      }
      throw new Error("unexpected URL");
    };
    const env = temp.env({ OPENCODE_GO_API_KEY: "", OPENCODE_API_KEY: "" });
    const controller = createSettingsController({
      env,
      fetchImpl: fakeFetch,
      chromeDevToolsActivePortPath: path.join(temp.dir, "missing-DevToolsActivePort"),
    });
    const typedKey = "sk-ui-typed-key-999";
    const res = await controller.handleTestApi({
      baseUrl: "http://mock-gateway.local/v1",
      model: "m-test",
      apiKey: typedKey,
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.provider, "opencode-go");
    assert.equal(res.json.model, "m-test");
    assert.equal(res.json.replyPreview, "pong");
    assert.equal(typeof res.json.latencyMs, "number");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "http://mock-gateway.local/v1/chat/completions");
    assert.equal(calls[0].init.headers.Authorization, `Bearer ${typedKey}`);
    assert.equal(JSON.stringify(res.json).includes(typedKey), false);

    const missing = await controller.handleTestApi({ baseUrl: "http://mock-gateway.local/v1" });
    assert.equal(missing.status, 200);
    assert.equal(missing.json.ok, false);
    assert.equal(missing.json.error, "missing_api_key");
    assert.equal(calls.length, 1, "no fetch when key is missing");
  } finally {
    temp.cleanup();
  }
});

test("GET /api/status probes bridge, doubao, chrome port, and masked API status concurrently", async () => {
  const temp = makeTempConfigDir();
  try {
    const secret = "sk-status-secret-222333";
    const env = temp.env({ OPENCODE_GO_API_KEY: "", OPENCODE_API_KEY: "" });
    saveConfig({ api: { apiKey: secret } }, { env });
    const portFile = path.join(temp.dir, "DevToolsActivePort");
    fs.writeFileSync(portFile, "9222\n/devtools/browser/fixture\n", "utf8");
    const calls = [];
    const fakeFetch = async (url) => {
      calls.push(String(url));
      if (String(url) === "http://127.0.0.1:8788/health") {
        return jsonResponse({ ok: true, name: "dsh-commander-bridge", version: "1.1.3", port: 8788 });
      }
      if (String(url) === "http://127.0.0.1:8788/workspaces") {
        return jsonResponse({ ok: true, workspaces: [{ id: "w1" }, { id: "w2" }] });
      }
      if (String(url) === "http://127.0.0.1:9223/json/version") {
        return jsonResponse({ Browser: "Chrome/120.0", webSocketDebuggerUrl: "ws://127.0.0.1:9223/x" });
      }
      throw new Error(`unexpected URL ${url}`);
    };
    const controller = createSettingsController({
      env,
      fetchImpl: fakeFetch,
      chromeDevToolsActivePortPath: portFile,
      probeTimeoutMs: 500,
    });
    const res = await controller.handleStatus();
    assert.equal(res.status, 200);
    const data = res.json;
    assert.equal(data.ok, true);
    assert.equal(data.version, "1.6.4");
    assert.deepEqual(
      calls.slice().sort(),
      [
        "http://127.0.0.1:8788/health",
        "http://127.0.0.1:8788/workspaces",
        "http://127.0.0.1:9223/json/version",
      ]
    );
    assert.equal(data.bridge.online, true);
    assert.equal(data.bridge.version, "1.1.3");
    assert.equal(data.bridge.workspaces, 2);
    assert.equal(data.bridge.port, 8788);
    assert.equal(data.doubao.online, true);
    assert.equal(data.doubao.port, 9223);
    assert.equal(data.doubao.browser, "Chrome/120.0");
    assert.equal(data.geminiWeb.online, true);
    assert.equal(data.geminiWeb.devToolsActivePort, true);
    assert.equal(data.geminiWeb.port, 9222);
    assert.equal(data.api.enabled, true);
    assert.equal(data.api.configured, true);
    assert.equal(data.api.hasApiKey, true);
    assert.equal(data.api.keySource, "config");
    assert.equal(data.api.provider, "opencode-go");
    assert.equal(data.api.model, "deepseek-v4.1-flash");
    assert.deepEqual(data.api.enabledRoles, ["scout", "judge", "reviewer"]);
    assert.equal(JSON.stringify(data).includes(secret), false);

    // All probes hanging must finish within the short probe timeout.
    const started = Date.now();
    const hangingController = createSettingsController({
      env,
      fetchImpl: () => new Promise(() => {}),
      chromeDevToolsActivePortPath: path.join(temp.dir, "missing-DevToolsActivePort"),
      probeTimeoutMs: 80,
    });
    const timed = await hangingController.handleStatus();
    const elapsed = Date.now() - started;
    assert.equal(timed.json.ok, true);
    assert.equal(timed.json.bridge.online, false);
    assert.equal(timed.json.bridge.workspaces, 0);
    assert.equal(timed.json.doubao.online, false);
    assert.equal(timed.json.geminiWeb.online, false);
    assert.equal(timed.json.geminiWeb.devToolsActivePort, false);
    assert.ok(elapsed < 800, `status probe should be concurrent/short, took ${elapsed}ms`);
  } finally {
    temp.cleanup();
  }
});

test("standalone HTTP server serves index, config, test-api, and status routes", async () => {
  const temp = makeTempConfigDir();
  let srv = null;
  try {
    const env = temp.env({ OPENCODE_GO_API_KEY: "", OPENCODE_API_KEY: "" });
    saveConfig({ api: { apiKey: "sk-standalone-secret" } }, { env });
    const fakeFetch = async (url) => {
      if (String(url) === "http://mock.local/v1/chat/completions") return openAiReply("pong");
      if (String(url) === "http://127.0.0.1:8788/health") {
        return jsonResponse({ ok: true, name: "dsh-commander-bridge", version: "1.1.3" });
      }
      if (String(url) === "http://127.0.0.1:8788/workspaces") {
        return jsonResponse({ ok: true, workspaces: [] });
      }
      throw new Error("connect ECONNREFUSED");
    };
    const controller = createSettingsController({
      env,
      fetchImpl: fakeFetch,
      chromeDevToolsActivePortPath: path.join(temp.dir, "missing-DevToolsActivePort"),
      probeTimeoutMs: 100,
    });
    srv = createStandaloneServer({ controller, port: 0, host: "127.0.0.1" });
    await srv.listen();
    assert.match(srv.url, /^http:\/\/127\.0\.0\.1:\d+$/);

    const htmlRes = await fetch(`${srv.url}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get("content-type") || "", /text\/html; charset=utf-8/i);
    assert.match(await htmlRes.text(), /<html/i);

    const htmlAlias = await fetch(`${srv.url}/index.html`);
    assert.equal(htmlAlias.status, 200);
    assert.match(htmlAlias.headers.get("content-type") || "", /text\/html; charset=utf-8/i);

    const cfgRes = await fetch(`${srv.url}/api/config`);
    assert.equal(cfgRes.status, 200);
    const cfgData = await cfgRes.json();
    assert.equal(cfgData.ok, true);
    assert.equal("apiKey" in cfgData.config.api, false);
    assert.equal(cfgData.config.api.hasApiKey, true);

    const postRes = await fetch(`${srv.url}/api/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ config: { output: { tailLimit: 333 } }, clearApiKey: false }),
    });
    assert.equal(postRes.status, 200);
    const postData = await postRes.json();
    assert.equal(postData.ok, true);
    assert.equal(postData.config.output.tailLimit, 333);
    assert.equal(postData.config.api.hasApiKey, true);

    const testRes = await fetch(`${srv.url}/api/test-api`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseUrl: "http://mock.local/v1" }),
    });
    assert.equal(testRes.status, 200);
    const testData = await testRes.json();
    assert.equal(testData.ok, true);
    assert.equal(testData.replyPreview, "pong");

    const statusRes = await fetch(`${srv.url}/api/status`);
    assert.equal(statusRes.status, 200);
    const statusData = await statusRes.json();
    assert.equal(statusData.ok, true);
    assert.equal(statusData.version, "1.6.4");
    assert.equal(statusData.bridge.online, true);
    assert.equal(statusData.doubao.online, false);
    assert.equal(statusData.geminiWeb.online, false);
    assert.equal(statusData.api.configured, true);

    const missingRes = await fetch(`${srv.url}/nope`);
    assert.equal(missingRes.status, 404);
    const missingData = await missingRes.json();
    assert.equal(missingData.ok, false);
    assert.equal(missingData.error, "not_found");
  } finally {
    if (srv) await srv.close();
    temp.cleanup();
  }
});

test("startManagedSidecar uses mock sidecar_sdk SidecarApp page/api/run contract", async () => {
  const temp = makeTempConfigDir();
  try {
    const env = temp.env({ OPENCODE_GO_API_KEY: "", OPENCODE_API_KEY: "" });
    saveConfig({ api: { apiKey: "sk-managed-secret" } }, { env });
    class MockResponse {
      constructor(body, init = {}) {
        this.body = body;
        this.status = init.status || 200;
        this.headers = init.headers || {};
      }
      async text() {
        return this.body;
      }
      async json() {
        return JSON.parse(this.body);
      }
    }
    class MockSidecarApp {
      constructor() {
        this.pages = [];
        this.apis = [];
        this.ran = false;
      }
      page(pathname, fn) {
        this.pages.push({ path: pathname, fn });
      }
      api(pathname, fn, method) {
        this.apis.push({ path: pathname, fn, method: method || "GET" });
      }
      run() {
        this.ran = true;
        return Promise.resolve();
      }
    }
    const fakeFetch = async (url) => {
      if (String(url) === "http://mock.local/v1/chat/completions") return openAiReply("pong");
      if (String(url) === "http://127.0.0.1:8788/health") {
        return jsonResponse({ ok: true, name: "dsh-commander-bridge", version: "1.1.3" });
      }
      if (String(url) === "http://127.0.0.1:8788/workspaces") {
        return jsonResponse({ ok: true, workspaces: [] });
      }
      throw new Error("connect ECONNREFUSED");
    };
    const app = await startManagedSidecar({
      loadSdk: async () => ({ SidecarApp: MockSidecarApp, Response: MockResponse }),
      env,
      fetchImpl: fakeFetch,
      chromeDevToolsActivePortPath: path.join(temp.dir, "missing-DevToolsActivePort"),
      probeTimeoutMs: 100,
    });
    assert.ok(app instanceof MockSidecarApp);
    assert.equal(app.ran, true);
    assert.ok(app.pages.some((p) => p.path === "/"));
    assert.ok(app.pages.some((p) => p.path === "/index.html"));
    for (const expected of [
      ["/api/config", "GET"],
      ["/api/config", "POST"],
      ["/api/test-api", "POST"],
      ["/api/status", "GET"],
    ]) {
      assert.ok(
        app.apis.some((a) => a.path === expected[0] && a.method === expected[1]),
        `missing ${expected[0]} ${expected[1]}`
      );
    }

    const pageRes = await app.pages.find((p) => p.path === "/").fn();
    assert.equal(pageRes.status, 200);
    assert.match(pageRes.headers["Content-Type"] || pageRes.headers["content-type"], /text\/html/);
    assert.match(pageRes.body, /<html/i);

    const getCfg = await app.apis.find((a) => a.path === "/api/config" && a.method === "GET").fn();
    assert.equal(getCfg.status, 200);
    const cfgBody = await getCfg.json();
    assert.equal(cfgBody.ok, true);
    assert.equal(cfgBody.config.api.hasApiKey, true);
    assert.equal(JSON.stringify(cfgBody).includes("sk-managed-secret"), false);

    const postCfg = await app.apis
      .find((a) => a.path === "/api/config" && a.method === "POST")
      .fn({ config: { output: { tailLimit: 444 } }, clearApiKey: false });
    assert.equal(postCfg.status, 200);
    const postBody = await postCfg.json();
    assert.equal(postBody.ok, true);
    assert.equal(postBody.config.output.tailLimit, 444);
    assert.equal(typeof postBody.savedAt, "string");

    const testApi = await app.apis
      .find((a) => a.path === "/api/test-api" && a.method === "POST")
      .fn({ baseUrl: "http://mock.local/v1", model: "m-managed", apiKey: "sk-managed-override" });
    const testBody = await testApi.json();
    assert.equal(testBody.ok, true);
    assert.equal(testBody.model, "m-managed");
    assert.equal(JSON.stringify(testBody).includes("sk-managed-override"), false);

    const status = await app.apis.find((a) => a.path === "/api/status" && a.method === "GET").fn();
    const statusBody = await status.json();
    assert.equal(statusBody.ok, true);
    assert.equal(statusBody.version, "1.6.4");
    assert.equal(statusBody.api.configured, true);
    assert.equal(statusBody.bridge.online, true);
  } finally {
    temp.cleanup();
  }
});

test("settings inline JS compiles with vm.Script and DOM IDs align; Gemini tool_limit controls are wired", () => {
  const indexPath = path.join(SIDECAR_DIR, "web", "index.html");
  const html = fs.readFileSync(indexPath, "utf8");
  const scriptMatches = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
  assert.ok(scriptMatches.length >= 1, "index.html should contain an inline script");
  let mainScript = "";
  for (const match of scriptMatches) {
    const code = match[1];
    if (!code.trim()) continue;
    assert.doesNotThrow(
      () => new vm.Script(code, { filename: "plugin/sidecars/commander_settings/web/index.html#script" }),
      "inline JS must be syntactically valid"
    );
    if (code.includes("DEFAULT_CONFIG") && code.includes("collectFormPayload")) mainScript = code;
  }
  assert.ok(mainScript, "main settings script not found");

  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const referencedIds = new Set();
  for (const match of mainScript.matchAll(/\$\(\s*["']#([A-Za-z0-9_-]+)["']\s*\)/g)) {
    referencedIds.add(match[1]);
  }
  for (const match of mainScript.matchAll(/querySelector(?:All)?\(\s*["']#([A-Za-z0-9_-]+)/g)) {
    referencedIds.add(match[1]);
  }
  for (const match of mainScript.matchAll(/getElementById\(\s*["']([A-Za-z0-9_-]+)["']\s*\)/g)) {
    referencedIds.add(match[1]);
  }
  for (const match of mainScript.matchAll(/["']#([A-Za-z][A-Za-z0-9_-]*)["']/g)) {
    referencedIds.add(match[1]);
  }
  assert.ok(referencedIds.size > 50, "expected many DOM ID references");
  const missing = [...referencedIds].filter((id) => !htmlIds.has(id)).sort();
  assert.deepEqual(missing, [], `JS references missing DOM IDs: ${missing.join(", ")}`);
  for (const id of [
    "geminiAutoContinue",
    "geminiMaxContinues",
    "geminiJudgeBeforeContinue",
  ]) {
    assert.ok(htmlIds.has(id), `missing DOM id ${id}`);
    assert.ok(referencedIds.has(id), `DOM id ${id} is not wired in JS`);
  }

  assert.match(html, /工具调用上限自动续跑/);
  assert.match(html, /开启后请避免与 gemini-quota-hud 同时自动续发/);
  assert.match(html, /最大自动续跑次数/);
  assert.match(html, /续跑前对照原目标防扩项裁判/);
  assert.match(mainScript, /autoContinueOnToolLimit:\s*\$?\("#geminiAutoContinue"\)\.checked|autoContinueOnToolLimit:\s*false/);
  assert.match(mainScript, /maxToolLimitContinues:\s*Math\.min\(10,\s*Math\.max\(1,\s*numVal\("#geminiMaxContinues",\s*3,\s*1\)\)\)/);
  assert.match(mainScript, /judgeBeforeContinue:\s*\$?\("#geminiJudgeBeforeContinue"\)\.checked|judgeBeforeContinue:\s*true/);
});

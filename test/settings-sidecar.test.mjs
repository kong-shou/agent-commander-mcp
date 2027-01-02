import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  createSettingsController,
  createStandaloneServer,
  listSidecarRoutes,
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
const INSTALLER_SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "scripts",
  "install-antigravity-plugin.mjs"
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

/**
 * Fake sidecar_sdk used by the managed-mode tests. It records page/api
 * registrations so a test can assert the registered route surface and invoke
 * each handler exactly the way the Antigravity host would.
 */
function makeFakeSidecarSdk() {
  class FakeResponse {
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
  class FakeSidecarApp {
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
    /** Returns the registered handler, failing loudly when the route is absent. */
    handlerOf(pathname, method) {
      const entry = this.apis.find((a) => a.path === pathname && a.method === method);
      assert.ok(entry, `managed sidecar did not register ${method} ${pathname}`);
      return entry.fn;
    }
  }
  return { SidecarApp: FakeSidecarApp, Response: FakeResponse };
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

function rawHttpRequest(urlString, options = {}) {
  const parsed = new URL(urlString);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method || "GET",
        headers: options.headers || {},
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, body: text, json });
        });
      }
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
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
    saveConfig({ api: { baseUrl: "http://mock-gateway.local/v1", apiKey: "sk-stored-secret-888" } }, { env });
    const controller = createSettingsController({
      env,
      fetchImpl: fakeFetch,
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

    const saved = await controller.handleTestApi({ baseUrl: "http://mock-gateway.local/v1" });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].init.headers.Authorization, "Bearer sk-stored-secret-888");

    const mismatchedBase = await controller.handleTestApi({
      baseUrl: "http://attacker.local/v1",
      apiKeyEnv: "PATH",
    });
    assert.equal(mismatchedBase.status, 400);
    assert.equal(mismatchedBase.json.ok, false);
    assert.match(mismatchedBase.json.error, /api_key_env_override_not_allowed/);
    assert.equal(calls.length, 2, "no fetch for forbidden test-api overrides");

    const envRes = await controller.handleTestApi({ apiKeyEnv: "OPENCODE_API_KEY" });
    assert.equal(envRes.status, 400);
    assert.equal(envRes.json.error, "api_key_env_override_not_allowed");
    assert.equal(calls.length, 2);

    const badBase = await controller.handleTestApi({
      baseUrl: "http://attacker.local/v1",
    });
    assert.equal(badBase.status, 400);
    assert.equal(badBase.json.error, "base_url_override_not_allowed");
    assert.equal(calls.length, 2);

    const sameEnvName = await controller.handleTestApi({
      baseUrl: "http://mock-gateway.local/v1/",
      apiKeyEnv: "OPENCODE_GO_API_KEY",
    });
    assert.equal(sameEnvName.status, 200);
    assert.equal(sameEnvName.json.ok, true);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].url, "http://mock-gateway.local/v1/chat/completions");

    const missing = await (async () => {
      const emptyDir = makeTempConfigDir();
      try {
        saveConfig({ api: { baseUrl: "http://mock-gateway.local/v1", apiKey: "" } }, { env: emptyDir.env() });
        const c = createSettingsController({
          env: emptyDir.env(),
          fetchImpl: fakeFetch,
        });
        return await c.handleTestApi({});
      } finally {
        emptyDir.cleanup();
      }
    })();
    assert.equal(missing.status, 200);
    assert.equal(missing.json.ok, false);
    assert.equal(missing.json.error, "missing_api_key");
    assert.equal(calls.length, 3, "no fetch when key is missing");
  } finally {
    temp.cleanup();
  }
});

test("sidecar blocks cross-origin/DNS-rebinding requests and drops wildcard CORS (P1-1)", async () => {
  const temp = makeTempConfigDir();
  let srv = null;
  try {
    const env = temp.env({ OPENCODE_GO_API_KEY: "", OPENCODE_API_KEY: "" });
    saveConfig(
      { api: { apiKey: "sk-sidecar-cors-secret", baseUrl: "http://mock.local/v1" } },
      { env }
    );
    const fetchCalls = [];
    const controller = createSettingsController({
      env,
      fetchImpl: async (url) => {
        fetchCalls.push(String(url));
        if (String(url) === "http://mock.local/v1/chat/completions") return openAiReply("pong");
        throw new Error("unexpected URL");
      },
      probeTimeoutMs: 50,
    });

    const directOptions = await controller.dispatch({ method: "OPTIONS", pathname: "/api/test-api" });
    assert.equal(directOptions.status, 405);
    assert.equal(directOptions.headers["Access-Control-Allow-Origin"], undefined);

    srv = createStandaloneServer({ controller, port: 0, host: "127.0.0.1" });
    await srv.listen();

    const sameGet = await fetch(`${srv.url}/api/config`, { headers: { Origin: srv.url } });
    assert.equal(sameGet.status, 200);
    assert.equal(sameGet.headers.get("access-control-allow-origin"), null);

    const evilGet = await fetch(`${srv.url}/api/config`, {
      headers: { Origin: "http://evil.example" },
    });
    assert.equal(evilGet.status, 403);
    assert.equal(evilGet.headers.get("access-control-allow-origin"), null);
    assert.equal((await evilGet.json()).error, "forbidden_origin");

    const evilPost = await fetch(`${srv.url}/api/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://evil.example" },
      body: JSON.stringify({ config: { api: { baseUrl: "http://attacker.example/v1" } } }),
    });
    assert.equal(evilPost.status, 403);
    assert.equal((await evilPost.json()).ok, false);

    const evilTest = await fetch(`${srv.url}/api/test-api`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://evil.example" },
      body: JSON.stringify({ baseUrl: "http://attacker.example/v1", apiKeyEnv: "PATH" }),
    });
    assert.equal(evilTest.status, 403);
    assert.equal(fetchCalls.length, 0, "cross-origin test-api must not call fetch");

    const evilPreflight = await fetch(`${srv.url}/api/test-api`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://evil.example",
        "Access-Control-Request-Method": "POST",
      },
    });
    assert.equal(evilPreflight.status, 403);
    assert.equal(evilPreflight.headers.get("access-control-allow-origin"), null);

    const sameOptions = await fetch(`${srv.url}/api/test-api`, {
      method: "OPTIONS",
      headers: { Origin: srv.url },
    });
    assert.equal(sameOptions.status, 405);
    assert.equal(sameOptions.headers.get("access-control-allow-origin"), null);

    const textPlain = await fetch(`${srv.url}/api/config`, {
      method: "POST",
      headers: { "Content-Type": "text/plain", Origin: srv.url },
      body: JSON.stringify({ config: { output: { tailLimit: 999 } } }),
    });
    assert.equal(textPlain.status, 415);
    assert.equal((await textPlain.json()).error, "unsupported_media_type");

    const badHost = await rawHttpRequest(`${srv.url}/api/config`, {
      headers: { Host: "attacker.example" },
    });
    assert.equal(badHost.status, 403);
    assert.equal(badHost.json.error, "forbidden_origin");

    const badOriginPort = await fetch(`${srv.url}/api/config`, {
      headers: { Origin: "http://127.0.0.1:1" },
    });
    assert.equal(badOriginPort.status, 403);

    const nullOrigin = await fetch(`${srv.url}/api/config`, {
      headers: { Origin: "null" },
    });
    assert.equal(nullOrigin.status, 403);

    const crossSite = await fetch(`${srv.url}/api/config`, {
      headers: { "Sec-Fetch-Site": "cross-site", Origin: srv.url },
    });
    assert.equal(crossSite.status, 403);

    const localRaw = await rawHttpRequest(`${srv.url}/api/config`, {
      headers: { Host: `127.0.0.1:${srv.port}` },
    });
    assert.equal(localRaw.status, 200);
    assert.equal(localRaw.json.ok, true);
    assert.equal(localRaw.headers["access-control-allow-origin"], undefined);

    const savedAfter = loadConfig(env);
    assert.equal(savedAfter.api.baseUrl, "http://mock.local/v1");
    assert.equal(fetchCalls.length, 0);
  } finally {
    if (srv) await srv.close();
    temp.cleanup();
  }
});

test("POST /api/archive and restore surface persistence failures as 5xx (P2-11)", async () => {
  const temp = makeTempConfigDir();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-archive-fail-"));
  try {
    const makeEnv = (archivePath) => ({
      ...temp.env({ OPENCODE_GO_API_KEY: "", OPENCODE_API_KEY: "" }),
      AGENT_COMMANDER_ARCHIVE: archivePath,
      AGENT_COMMANDER_JOBS: path.join(dir, "jobs.json"),
      AGENT_COMMANDER_LEASES: path.join(dir, "leases.json"),
      AGENT_COMMANDER_INBOX: path.join(dir, "inbox.json"),
      AGENT_COMMANDER_TRACE: path.join(dir, "trace.jsonl"),
      AGENT_COMMANDER_SUMMARIES_DB: path.join(dir, "missing-summaries.db"),
    });
    const blockedArchiveDir = path.join(dir, "archive-is-directory");
    fs.mkdirSync(blockedArchiveDir, { recursive: true });
    const common = {
      fetchImpl: async () => {
        throw new Error("unexpected fetch");
      },
      probeTimeoutMs: 50,
    };

    const dirController = createSettingsController({
      ...common,
      env: makeEnv(blockedArchiveDir),
    });
    const dirRes = await dirController.handlePostArchive({ keys: ["persist-fail"] });
    assert.equal(dirRes.status, 500);
    assert.equal(dirRes.json.ok, false);
    assert.match(dirRes.json.error, /archive/);
    assert.equal(dirRes.json.archivedCount, 0);

    const throwController = createSettingsController({
      ...common,
      env: makeEnv(path.join(dir, "archive-a.json")),
      archiveSessions: () => {
        throw new Error("disk full");
      },
    });
    const throwRes = await throwController.handlePostArchive({ keys: ["persist-fail"] });
    assert.equal(throwRes.status, 500);
    assert.equal(throwRes.json.ok, false);
    assert.match(throwRes.json.error, /disk full/);

    const failShapeController = createSettingsController({
      ...common,
      env: makeEnv(path.join(dir, "archive-b.json")),
      archiveSessions: () => ({ ok: false, error: "rename_failed", archivedCount: 0, items: [] }),
    });
    const failShapeRes = await failShapeController.handlePostArchive({ keys: ["persist-fail"] });
    assert.equal(failShapeRes.status, 500);
    assert.equal(failShapeRes.json.ok, false);
    assert.equal(failShapeRes.json.error, "rename_failed");

    const restoreThrowController = createSettingsController({
      ...common,
      env: makeEnv(path.join(dir, "archive-c.json")),
      unarchiveSession: () => {
        throw new Error("restore io failure");
      },
    });
    const restoreRes = await restoreThrowController.handleRestoreArchive({ key: "some-key" });
    assert.equal(restoreRes.status, 500);
    assert.equal(restoreRes.json.ok, false);
    assert.match(restoreRes.json.error, /restore io failure/);
  } finally {
    temp.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("install plugin generates a portable mcp_config and reports copy failures non-zero (P1-26)", () => {
  const sharedModules = [
    "gemini-chrome.mjs",
    "commander-inbox.mjs",
    "commander-config.mjs",
    "commander-jobs.mjs",
    "commander-leases.mjs",
    "commander-trace.mjs",
    "commander-board.mjs",
    "git-guard.mjs",
    "api-worker.mjs",
  ];
  const makeRoot = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "acm-install-root-"));
    const dest = path.join(os.tmpdir(), `acm-install-dest-${path.basename(root)}`);
    fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
    fs.copyFileSync(
      INSTALLER_SCRIPT,
      path.join(root, "scripts", "install-antigravity-plugin.mjs")
    );
    fs.mkdirSync(path.join(root, "adapters"), { recursive: true });
    for (const name of sharedModules) {
      fs.writeFileSync(path.join(root, "adapters", name), `// shared ${name}\n`, "utf8");
    }
    fs.writeFileSync(path.join(root, "server.mjs"), "// portable server entry\n", "utf8");
    const pluginDir = path.join(root, "plugin");
    fs.mkdirSync(path.join(pluginDir, "lib"), { recursive: true });
    fs.mkdirSync(path.join(pluginDir, "sidecars", "commander_settings", "web"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(pluginDir, "sidecars", "commander_settings", "main.mjs"),
      "// sidecar entry\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(pluginDir, "sidecars", "commander_settings", "web", "index.html"),
      "<html>settings</html>\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(pluginDir, "mcp_config.json"),
      JSON.stringify(
        {
          mcpServers: {
            commander: { command: "node", args: ["D:\\author-machine\\server.mjs"] },
          },
        },
        null,
        2
      ),
      "utf8"
    );
    return { root, dest };
  };
  const cleanupRoot = (root, dest) => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dest, { recursive: true, force: true });
  };

  const okRoot = makeRoot();
  try {
    const script = path.join(okRoot.root, "scripts", "install-antigravity-plugin.mjs");
    const result = spawnSync(process.execPath, [script], {
      env: { ...process.env, AGENT_COMMANDER_PLUGIN_DEST: okRoot.dest },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /plugin installed:/);
    assert.equal(result.stderr.includes("plugin installation failed"), false);
    const generated = JSON.parse(
      fs.readFileSync(path.join(okRoot.dest, "mcp_config.json"), "utf8")
    );
    assert.equal(generated.mcpServers.commander.command, "node");
    assert.equal(
      path.resolve(generated.mcpServers.commander.args[0]),
      path.resolve(okRoot.root, "server.mjs")
    );
    assert.equal(
      generated.mcpServers.commander.args[0].includes("author-machine"),
      false
    );
    assert.equal(
      fs.readFileSync(path.join(okRoot.dest, "sidecars", "commander_settings", "main.mjs"), "utf8"),
      "// sidecar entry\n"
    );
    assert.equal(
      fs.readFileSync(path.join(okRoot.root, "plugin", "lib", "commander-trace.mjs"), "utf8"),
      "// shared commander-trace.mjs\n"
    );
    assert.equal(
      fs.readFileSync(path.join(okRoot.dest, "lib", "commander-trace.mjs"), "utf8"),
      "// shared commander-trace.mjs\n"
    );
  } finally {
    cleanupRoot(okRoot.root, okRoot.dest);
  }

  const failRoot = makeRoot();
  try {
    fs.mkdirSync(path.join(failRoot.dest, "sidecars", "commander_settings", "main.mjs"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(failRoot.dest, "mcp_config.json"), { recursive: true });
    const script = path.join(failRoot.root, "scripts", "install-antigravity-plugin.mjs");
    const result = spawnSync(process.execPath, [script], {
      env: { ...process.env, AGENT_COMMANDER_PLUGIN_DEST: failRoot.dest },
      encoding: "utf8",
    });
    assert.notEqual(result.status, 0, "copy/config failures must exit non-zero");
    assert.equal(result.stdout.includes("plugin installed"), false);
    assert.match(result.stderr, /plugin installation failed/);
    assert.match(result.stderr, /mcp_config\.json/);
    assert.match(result.stderr, /main\.mjs/);
  } finally {
    cleanupRoot(failRoot.root, failRoot.dest);
  }
});

test("GET /api/status probes bridge, doubao, dedicated Gemini Chrome 9333 (never main Chrome/DevToolsActivePort), and masked API status concurrently", async () => {
  const temp = makeTempConfigDir();
  try {
    const secret = "sk-status-secret-222333";
    const env = temp.env({
      OPENCODE_GO_API_KEY: "",
      OPENCODE_API_KEY: "",
    });
    saveConfig({ api: { apiKey: secret } }, { env });
    const portFile = path.join(temp.dir, "DevToolsActivePort");
    fs.writeFileSync(portFile, "9222\n/devtools/browser/fixture\n", "utf8");
    env.CHROME_DEVTOOLS_ACTIVE_PORT = portFile;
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
      if (String(url) === "http://127.0.0.1:9333/json/version") {
        return jsonResponse({ webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/browser/fixture" });
      }
      throw new Error(`unexpected URL ${url}`);
    };
    const controller = createSettingsController({
      env,
      fetchImpl: fakeFetch,
      probeTimeoutMs: 500,
    });
    const res = await controller.handleStatus();
    assert.equal(res.status, 200);
    const data = res.json;
    assert.equal(data.ok, true);
    assert.equal(data.version, "1.7.1");
    assert.deepEqual(
      calls.slice().sort(),
      [
        "http://127.0.0.1:8788/health",
        "http://127.0.0.1:8788/workspaces",
        "http://127.0.0.1:9223/json/version",
        "http://127.0.0.1:9333/json/version",
      ]
    );
    assert.equal(calls.some((url) => url.includes(":9222/")), false, "must never connect to main Chrome 9222");
    assert.equal(data.bridge.online, true);
    assert.equal(data.bridge.version, "1.1.3");
    assert.equal(data.bridge.workspaces, 2);
    assert.equal(data.bridge.port, 8788);
    assert.equal(data.doubao.online, true);
    assert.equal(data.doubao.port, 9223);
    assert.equal(data.doubao.browser, "Chrome/120.0");
    assert.equal(data.geminiWeb.online, true);
    assert.equal(data.geminiWeb.dedicatedChrome, true);
    assert.equal(data.geminiWeb.port, 9333);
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
      probeTimeoutMs: 80,
    });
    const timed = await hangingController.handleStatus();
    const elapsed = Date.now() - started;
    assert.equal(timed.json.ok, true);
    assert.equal(timed.json.bridge.online, false);
    assert.equal(timed.json.bridge.workspaces, 0);
    assert.equal(timed.json.doubao.online, false);
    assert.equal(timed.json.geminiWeb.online, false);
    assert.equal(timed.json.geminiWeb.dedicatedChrome, false);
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
    saveConfig(
      { api: { apiKey: "sk-standalone-secret", baseUrl: "http://mock.local/v1" } },
      { env }
    );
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
    assert.equal(statusData.version, "1.7.1");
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
    const env = temp.env({
      OPENCODE_GO_API_KEY: "",
      OPENCODE_API_KEY: "",
      // Keep board lookups inside the temp dir: the default registry lives in
      // the real home directory and must never be touched by a test.
      COMMANDER_BOARD_REGISTRY: path.join(temp.dir, "board-repos.json"),
    });
    saveConfig(
      { api: { apiKey: "sk-managed-secret", baseUrl: "http://mock.local/v1" } },
      { env }
    );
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
    assert.equal(statusBody.version, "1.7.1");
    assert.equal(statusBody.api.configured, true);
    assert.equal(statusBody.bridge.online, true);

    // Bug 3: the managed sidecar registered NO /api/board* route at all, so the
    // 共享作战板 panel 404'd on a real install (real installs run managed mode).
    for (const expected of [
      ["/api/board", "GET"],
      ["/api/board/message", "POST"],
      ["/api/board/restore", "POST"],
      ["/api/board/prune", "POST"],
    ]) {
      assert.ok(
        app.apis.some((a) => a.path === expected[0] && a.method === expected[1]),
        `managed sidecar must register ${expected[0]} ${expected[1]}`
      );
    }

    const boardGet = await app.apis
      .find((a) => a.path === "/api/board" && a.method === "GET")
      .fn();
    assert.equal(boardGet.status, 200);
    const boardGetBody = await boardGet.json();
    assert.equal(boardGetBody.ok, true);
    assert.deepEqual(boardGetBody.boards, []);
    assert.deepEqual(boardGetBody.messages, []);
    assert.equal(typeof boardGetBody.generatedAt, "string");
    assert.equal(boardGetBody.counts.repos, 0);

    // GET query payloads arrive as a URL string from some SDK builds.
    const verboseGet = await app.apis
      .find((a) => a.path === "/api/board" && a.method === "GET")
      .fn("/api/board?verbose=true");
    assert.equal(verboseGet.status, 200);
    const verboseBody = await verboseGet.json();
    assert.equal(verboseBody.ok, true);
    assert.deepEqual(verboseBody.boards, []);

    // Malformed/empty POST bodies must answer JSON 4xx — never a 404, never HTML.
    const postBoard = (pathname) =>
      app.apis.find((a) => a.path === pathname && a.method === "POST").fn;

    const emptyMessage = await postBoard("/api/board/message")({});
    assert.equal(emptyMessage.status, 400);
    assert.equal((await emptyMessage.json()).error, "text_required");

    const garbageMessage = await postBoard("/api/board/message")("this is not json");
    assert.equal(garbageMessage.status, 400);
    assert.equal((await garbageMessage.json()).error, "text_required");

    const badRestore = await postBoard("/api/board/restore")({ all: false });
    assert.equal(badRestore.status, 400);
    assert.equal((await badRestore.json()).error, "path_required");

    const emptyPrune = await postBoard("/api/board/prune")(undefined);
    assert.equal(emptyPrune.status, 200);
    assert.equal((await emptyPrune.json()).ok, true);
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

test("archive HTTP APIs: auto-eligible by closed Gemini tab, manual keys/sessions, restore, and CDP failure safety", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-settings-archive-"));
  let srv = null;
  let failSrv = null;
  try {
    const now = Date.now();
    const jobsFile = path.join(dir, "jobs.json");
    const archiveFile = path.join(dir, "archive.json");
    const leaseFile = path.join(dir, "leases.json");
    const inboxFile = path.join(dir, "inbox.json");
    const traceFile = path.join(dir, "trace.jsonl");
    const summariesDb = path.join(dir, "missing-summaries.db");
    const configFile = path.join(dir, "config.json");
    const portFile = path.join(dir, "DevToolsActivePort");
    fs.writeFileSync(
      jobsFile,
      JSON.stringify({
        jobs: [
          {
            key: "web-done",
            worker: "gemini-web",
            sessionId: "chat-done",
            conversationId: "conv-super",
            title: "Closed Gemini done flow",
            targetId: "tab-done",
            state: "done",
            createdAt: new Date(now - 60000).toISOString(),
            finishedAt: new Date(now - 30000).toISOString(),
          },
          {
            key: "web-running",
            worker: "gemini-web",
            sessionId: "chat-running",
            conversationId: "conv-super",
            title: "Running Gemini flow",
            targetId: "tab-running",
            state: "pending",
            createdAt: new Date(now - 5000).toISOString(),
          },
          {
            key: "deepseek-done",
            worker: "deepseek",
            sessionId: "chat-deepseek",
            conversationId: "conv-super",
            title: "Non-Gemini done flow",
            state: "done",
            createdAt: new Date(now - 50000).toISOString(),
            finishedAt: new Date(now - 20000).toISOString(),
          },
        ],
      }),
      "utf8"
    );
    fs.writeFileSync(
      leaseFile,
      JSON.stringify({
        leases: [
          {
            jobKey: "web-running",
            worker: "gemini-web",
            sessionId: "chat-running",
            conversationId: "conv-super",
            acquiredAt: new Date(now - 4000).toISOString(),
            expiresAt: new Date(now + 10 * 60 * 1000).toISOString(),
          },
        ],
      }),
      "utf8"
    );
    fs.writeFileSync(portFile, "9222\n/devtools/browser/fixture\n", "utf8");
    const env = {
      OPENCODE_GO_API_KEY: "",
      OPENCODE_API_KEY: "",
      AGENT_COMMANDER_CONFIG: configFile,
      AGENT_COMMANDER_ARCHIVE: archiveFile,
      AGENT_COMMANDER_JOBS: jobsFile,
      AGENT_COMMANDER_LEASES: leaseFile,
      AGENT_COMMANDER_INBOX: inboxFile,
      AGENT_COMMANDER_TRACE: traceFile,
      AGENT_COMMANDER_SUMMARIES_DB: summariesDb,
    };
    const fakeFetch = async (url) => {
      const target = String(url);
      if (target === "http://127.0.0.1:9333/json/version") {
        return jsonResponse({
          webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/browser/fixture",
        });
      }
      if (target === "http://127.0.0.1:9333/json/list") {
        return jsonResponse([
          { id: "tab-other", type: "page", url: "https://gemini.google.com/app/chat-other" },
          { id: "tab-running", type: "page", url: "https://gemini.google.com/app/chat-running" },
        ]);
      }
      throw new Error(`unexpected archive test URL ${target}`);
    };
    const controller = createSettingsController({
      env,
      fetchImpl: fakeFetch,
      probeTimeoutMs: 200,
    });
    assert.equal(typeof controller.handleGetArchive, "function");
    assert.equal(typeof controller.handlePostArchive, "function");
    assert.equal(typeof controller.handleRestoreArchive, "function");
    srv = createStandaloneServer({ controller, port: 0, host: "127.0.0.1" });
    await srv.listen();

    const getJson = async (pathname) => {
      const res = await fetch(`${srv.url}${pathname}`);
      return { status: res.status, body: await res.json() };
    };
    const postJson = async (pathname, body) => {
      const res = await fetch(`${srv.url}${pathname}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    };
    const sessionKeysOfTree = (tree) =>
      (Array.isArray(tree) ? tree : []).flatMap((supervisor) =>
        (Array.isArray(supervisor?.workers) ? supervisor.workers : []).flatMap((worker) =>
          (Array.isArray(worker?.sessions) ? worker.sessions : []).map((session) =>
            typeof session === "string" ? session : session?.key
          )
        )
      );

    // Initial snapshot: only the closed, terminal gemini-web flow is auto-eligible.
    const initial = await getJson("/api/flow/snapshot");
    assert.equal(initial.status, 200);
    assert.equal(initial.body.ok, true);
    const initialDone = initial.body.flows.find((flow) => flow.key === "web-done");
    assert.ok(initialDone, "web-done should be present before archiving");
    assert.equal(initialDone.tabClosed, true);
    assert.equal(initialDone.archivable, true);
    assert.equal(initialDone.archiveReason, "tab_closed_done");
    const initialRunning = initial.body.flows.find((flow) => flow.key === "web-running");
    assert.ok(initialRunning, "web-running should be present");
    assert.notEqual(initialRunning.archivable, true);
    const initialDeepseek = initial.body.flows.find((flow) => flow.key === "deepseek-done");
    assert.ok(initialDeepseek, "deepseek-done should be present");
    assert.notEqual(initialDeepseek.archivable, true);
    assert.ok(Array.isArray(initial.body.archive.keys));
    assert.equal(initial.body.archive.keys.length, 0);
    assert.ok(initial.body.archive.archivableCount >= 1);
    assert.equal(initial.body.probeOk, true);
    assert.equal(initial.body.probeError, null);
    assert.equal(initial.body.probeSource, "dedicated_chrome:9333");
    assert.equal(initial.body.liveTabCount, 2);

    // POST /api/archive { autoEligible: true } archives only web-done.
    const auto = await postJson("/api/archive", { autoEligible: true });
    assert.equal(auto.status, 200);
    assert.equal(auto.body.ok, true);
    assert.equal(auto.body.archivedCount, 1);
    assert.equal(auto.body.count, 1);
    assert.equal(auto.body.items.length, 1);
    assert.equal(auto.body.items[0].key, "web-done");
    assert.equal(auto.body.archivableCount, 0);
    assert.ok(Array.isArray(auto.body.tree));
    assert.ok(sessionKeysOfTree(auto.body.tree).includes("web-done"));
    assert.equal(auto.body.probeOk, true);
    assert.equal(auto.body.probeSource, "dedicated_chrome:9333");
    assert.equal(auto.body.liveTabCount, 2);

    const afterAuto = await getJson("/api/flow/snapshot");
    assert.equal(afterAuto.status, 200);
    assert.equal(afterAuto.body.ok, true);
    assert.equal(afterAuto.body.flows.some((flow) => flow.key === "web-done"), false);
    assert.ok(afterAuto.body.flows.some((flow) => flow.key === "web-running"));
    assert.equal(afterAuto.body.archive.count, 1);
    assert.ok(Array.isArray(afterAuto.body.archive.keys));
    assert.ok(afterAuto.body.archive.keys.includes("web-done"));
    assert.equal(afterAuto.body.archive.archivableCount, 0);

    const list = await getJson("/api/archive");
    assert.equal(list.status, 200);
    assert.equal(list.body.ok, true);
    assert.equal(list.body.count, 1);
    assert.equal(list.body.items.length, 1);
    assert.equal(list.body.items[0].key, "web-done");
    assert.ok(Array.isArray(list.body.tree));
    assert.ok(list.body.tree.length >= 1);
    assert.ok(Array.isArray(list.body.tree[0].workers));
    assert.ok(sessionKeysOfTree(list.body.tree).includes("web-done"));
    assert.equal(typeof list.body.archivableCount, "number");
    assert.equal(list.body.probeOk, true);
    assert.equal(list.body.probeError, null);
    assert.equal(list.body.probeSource, "dedicated_chrome:9333");
    assert.equal(list.body.liveTabCount, 2);

    const restore1 = await postJson("/api/archive/restore", { key: "web-done" });
    assert.equal(restore1.status, 200);
    assert.equal(restore1.body.ok, true);
    assert.equal(restore1.body.restored, true);
    assert.equal(restore1.body.key, "web-done");
    assert.equal(restore1.body.count, 0);
    assert.deepEqual(restore1.body.items, []);
    assert.ok(Array.isArray(restore1.body.tree));

    const afterRestore = await getJson("/api/flow/snapshot");
    assert.equal(afterRestore.status, 200);
    assert.equal(afterRestore.body.ok, true);
    const restoredFlow = afterRestore.body.flows.find((flow) => flow.key === "web-done");
    assert.ok(restoredFlow, "web-done flow should reappear after restore");
    assert.equal(restoredFlow.archivable, true);
    assert.equal(afterRestore.body.archive.count, 0);
    assert.ok(Array.isArray(afterRestore.body.archive.keys));
    assert.equal(afterRestore.body.archive.keys.length, 0);

    // Manual archive via keys:[...].
    const manual = await postJson("/api/archive", { keys: ["web-done"] });
    assert.equal(manual.status, 200);
    assert.equal(manual.body.ok, true);
    assert.equal(manual.body.archivedCount, 1);
    assert.equal(manual.body.count, 1);
    assert.equal(manual.body.items[0].key, "web-done");
    assert.ok(manual.body.items[0].reason, "manual archive item should have a reason");
    assert.notEqual(manual.body.items[0].reason, "tab_closed_done");
    const manualRestore = await postJson("/api/archive/restore", { key: "web-done" });
    assert.equal(manualRestore.status, 200);
    assert.equal(manualRestore.body.ok, true);
    assert.equal(manualRestore.body.restored, true);
    assert.equal(manualRestore.body.count, 0);
    assert.deepEqual(manualRestore.body.items, []);

    // Manual archive via sessions:[...] with an explicit reason.
    const sessionArchive = await postJson("/api/archive", {
      sessions: [{ key: "web-done", sessionId: "chat-done", reason: "manual-session" }],
    });
    assert.equal(sessionArchive.status, 200);
    assert.equal(sessionArchive.body.ok, true);
    assert.equal(sessionArchive.body.archivedCount, 1);
    assert.equal(sessionArchive.body.count, 1);
    assert.equal(sessionArchive.body.items[0].key, "web-done");
    assert.equal(sessionArchive.body.items[0].reason, "manual-session");
    const sessionRestore = await postJson("/api/archive/restore", { key: "web-done" });
    assert.equal(sessionRestore.status, 200);
    assert.equal(sessionRestore.body.ok, true);
    assert.equal(sessionRestore.body.restored, true);
    assert.equal(sessionRestore.body.count, 0);

    // Re-archiving the same key is deduplicated.
    const dedup1 = await postJson("/api/archive", { keys: ["web-done"] });
    assert.equal(dedup1.status, 200);
    assert.equal(dedup1.body.archivedCount, 1);
    const dedup2 = await postJson("/api/archive", { keys: ["web-done"] });
    assert.equal(dedup2.status, 200);
    assert.equal(dedup2.body.ok, true);
    assert.equal(dedup2.body.archivedCount, 0);
    assert.equal(dedup2.body.count, 1);
    const dedupRestore = await postJson("/api/archive/restore", { key: "web-done" });
    assert.equal(dedupRestore.status, 200);
    assert.equal(dedupRestore.body.ok, true);
    assert.equal(dedupRestore.body.restored, true);
    assert.equal(dedupRestore.body.count, 0);

    // Invalid archive/restore shapes return deterministic 400 errors.
    const badArchive = await postJson("/api/archive", {});
    assert.equal(badArchive.status, 400);
    assert.equal(badArchive.body.ok, false);
    assert.equal(badArchive.body.error, "missing_archive_target");
    const badRestore = await postJson("/api/archive/restore", {});
    assert.equal(badRestore.status, 400);
    assert.equal(badRestore.body.ok, false);
    assert.equal(badRestore.body.error, "missing_key");

    // CDP failure safety: a throwing /json/list lookup must not mark flows archivable.
    const failEnv = {
      ...env,
      AGENT_COMMANDER_ARCHIVE: path.join(dir, "archive-cdp-fail.json"),
    };
    const failFetch = async (url) => {
      if (String(url).includes("/json/list")) throw new Error("cdp unavailable");
      throw new Error(`unexpected archive failure-test URL ${url}`);
    };
    const failController = createSettingsController({
      env: failEnv,
      fetchImpl: failFetch,
      probeTimeoutMs: 200,
    });
    failSrv = createStandaloneServer({
      controller: failController,
      port: 0,
      host: "127.0.0.1",
    });
    await failSrv.listen();
    const failSnapRes = await fetch(`${failSrv.url}/api/flow/snapshot`);
    assert.equal(failSnapRes.status, 200);
    const failSnap = await failSnapRes.json();
    assert.equal(failSnap.ok, true);
    const failDone = failSnap.flows.find((flow) => flow.key === "web-done");
    assert.ok(failDone, "web-done should still be in flows when CDP lookup fails");
    assert.notEqual(failDone.archivable, true);
    assert.equal(failSnap.archive.archivableCount, 0);
    assert.equal(failSnap.probeOk, false);
    assert.equal(typeof failSnap.probeError, "string");
    assert.equal(failSnap.liveTabCount, null);
    const failAutoRes = await fetch(`${failSrv.url}/api/archive`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoEligible: true }),
    });
    assert.equal(failAutoRes.status, 200);
    const failAuto = await failAutoRes.json();
    assert.equal(failAuto.ok, true);
    assert.equal(failAuto.archivedCount, 0);
    assert.equal(failAuto.count, 0);
    assert.deepEqual(failAuto.items, []);
    assert.equal(failAuto.probeOk, false);
    assert.equal(typeof failAuto.probeError, "string");
    assert.equal(failAuto.liveTabCount, null);
    await failSrv.close();
    failSrv = null;

    // CDP failure safety: a non-array /json/list payload is also treated as unavailable.
    const nonArrayController = createSettingsController({
      env: {
        ...env,
        AGENT_COMMANDER_ARCHIVE: path.join(dir, "archive-cdp-nonarray.json"),
      },
      fetchImpl: async (url) => {
        if (String(url).endsWith("/json/version")) {
          return jsonResponse({ webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/browser/x" });
        }
        return jsonResponse({ tabs: "not-an-array" });
      },
      probeTimeoutMs: 200,
    });
    const nonArraySnap = await nonArrayController.handleFlowSnapshot({});
    assert.equal(nonArraySnap.status, 200);
    assert.equal(nonArraySnap.json.ok, true);
    const nonArrayDone = nonArraySnap.json.flows.find((flow) => flow.key === "web-done");
    assert.ok(nonArrayDone, "web-done should still be in flows for a non-array CDP payload");
    assert.notEqual(nonArrayDone.archivable, true);
    assert.equal(nonArraySnap.json.archive.archivableCount, 0);
    assert.equal(nonArraySnap.json.probeOk, false);
    assert.equal(nonArraySnap.json.probeError, "non_array_payload");
    assert.equal(nonArraySnap.json.liveTabCount, null);
  } finally {
    if (failSrv) await failSrv.close();
    if (srv) await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("managed sidecar registers archive routes and archive handlers reject invalid bodies", async () => {
  const temp = makeTempConfigDir();
  try {
    const env = temp.env({
      OPENCODE_GO_API_KEY: "",
      OPENCODE_API_KEY: "",
      AGENT_COMMANDER_ARCHIVE: path.join(temp.dir, "archive.json"),
      AGENT_COMMANDER_JOBS: path.join(temp.dir, "jobs.json"),
      AGENT_COMMANDER_LEASES: path.join(temp.dir, "leases.json"),
      AGENT_COMMANDER_INBOX: path.join(temp.dir, "inbox.json"),
      AGENT_COMMANDER_TRACE: path.join(temp.dir, "trace.jsonl"),
      AGENT_COMMANDER_SUMMARIES_DB: path.join(temp.dir, "missing-summaries.db"),
    });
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
    const app = await startManagedSidecar({
      loadSdk: async () => ({ SidecarApp: MockSidecarApp, Response: MockResponse }),
      env,
      fetchImpl: async (url) => {
        throw new Error(`unexpected managed archive test fetch ${url}`);
      },
      probeTimeoutMs: 100,
    });
    assert.ok(app instanceof MockSidecarApp);
    assert.equal(app.ran, true);
    for (const expected of [
      ["/api/archive", "GET"],
      ["/api/archive", "POST"],
      ["/api/archive/restore", "POST"],
    ]) {
      assert.ok(
        app.apis.some((api) => api.path === expected[0] && api.method === expected[1]),
        `missing ${expected[0]} ${expected[1]}`
      );
    }

    const getArchive = await app.apis
      .find((api) => api.path === "/api/archive" && api.method === "GET")
      .fn();
    assert.equal(getArchive.status, 200);
    const getArchiveBody = await getArchive.json();
    assert.equal(getArchiveBody.ok, true);
    assert.equal(getArchiveBody.count, 0);
    assert.deepEqual(getArchiveBody.items, []);
    assert.ok(Array.isArray(getArchiveBody.tree));

    const badArchive = await app.apis
      .find((api) => api.path === "/api/archive" && api.method === "POST")
      .fn({});
    assert.equal(badArchive.status, 400);
    const badArchiveBody = await badArchive.json();
    assert.equal(badArchiveBody.ok, false);
    assert.equal(badArchiveBody.error, "missing_archive_target");

    const badRestore = await app.apis
      .find((api) => api.path === "/api/archive/restore" && api.method === "POST")
      .fn({});
    assert.equal(badRestore.status, 400);
    const badRestoreBody = await badRestore.json();
    assert.equal(badRestoreBody.ok, false);
    assert.equal(badRestoreBody.error, "missing_key");
  } finally {
    temp.cleanup();
  }
});

function makeFakeOpencodeChild({ stdout = "", stderr = "", exitCode = 0, hang = false } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killCalls = [];
  child.kill = () => {
    child.killCalls.push("kill");
    return true;
  };
  if (!hang) {
    setImmediate(() => {
      if (stdout) child.stdout.emit("data", Buffer.from(stdout));
      if (stderr) child.stderr.emit("data", Buffer.from(stderr));
      child.emit("close", exitCode, null);
    });
  }
  return child;
}

test("settings sidecar config API reads/writes/validates workers.opencode with UI aliases", async () => {
  const temp = makeTempConfigDir();
  try {
    const env = temp.env({ OPENCODE_GO_API_KEY: "", OPENCODE_API_KEY: "" });
    const controller = createSettingsController({
      env,
      fetchImpl: async () => {
        throw new Error("config routes should not fetch");
      },
    });

    // Defaults exposed by GET /api/config.
    const initial = await controller.handleGetConfig();
    assert.equal(initial.status, 200);
    const oc0 = initial.json.config.workers.opencode;
    assert.equal(oc0.enabled, true);
    assert.equal(oc0.bin, "");
    assert.equal(oc0.model, "opencode-go/deepseek-v4.1-flash");
    assert.equal(oc0.defaultModel, "opencode-go/deepseek-v4.1-flash");
    assert.equal(oc0.agent, "");
    assert.equal(oc0.variant, "");
    assert.equal(oc0.reasoningEffort, "");
    assert.equal(oc0.format, "json");
    assert.equal(oc0.defaultFormat, "json");
    assert.equal(oc0.timeoutMs, 1800000);
    assert.equal(oc0.idleTimeoutMs, 300000);
    assert.equal(oc0.maxTimeoutMs, 3600000);
    assert.equal(oc0.role, "");
    assert.deepEqual(oc0.extraArgs, []);
    assert.deepEqual(oc0.env, {});
    assert.equal(initial.json.config.policy.workers.opencode.enabled, true);

    // POST full UI-shaped opencode section: read/write + alias mirroring.
    const saved = await controller.handlePostConfig({
      config: {
        workers: {
          opencode: {
            enabled: false,
            bin: "D:\\Tools\\opencode\\opencode.cmd",
            model: "opencode-go/kimi-k3",
            agent: "plan",
            variant: "high",
            reasoningEffort: "max",
            format: "default",
            timeoutMs: 120000,
            role: "本地侦察",
            extraArgs: ["--pure", "  ", "--print-logs"],
            env: { OPENCODE_EXTRA: "1", DEBUG: true },
          },
        },
      },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.ok, true);
    const soc = saved.json.config.workers.opencode;
    assert.equal(soc.enabled, false);
    assert.equal(soc.bin, "D:\\Tools\\opencode\\opencode.cmd");
    assert.equal(soc.model, "opencode-go/kimi-k3");
    assert.equal(soc.defaultModel, "opencode-go/kimi-k3");
    assert.equal(soc.agent, "plan");
    assert.equal(soc.defaultAgent, "plan");
    assert.equal(soc.variant, "high");
    assert.equal(soc.reasoningEffort, "max");
    assert.equal(soc.format, "raw");
    assert.equal(soc.defaultFormat, "raw");
    assert.equal(soc.timeoutMs, 120000);
    assert.equal(soc.role, "本地侦察");
    assert.deepEqual(soc.extraArgs, ["--pure", "--print-logs"]);
    assert.deepEqual(soc.env, { OPENCODE_EXTRA: "1", DEBUG: "true" });
    // enabled / role mirrored into policy.workers.opencode.
    assert.equal(saved.json.config.policy.workers.opencode.enabled, false);
    assert.equal(saved.json.config.policy.workers.opencode.role, "本地侦察");

    const stored = loadConfig(env);
    assert.equal(stored.workers.opencode.enabled, false);
    assert.equal(stored.workers.opencode.model, "opencode-go/kimi-k3");
    assert.equal(stored.workers.opencode.defaultModel, "opencode-go/kimi-k3");
    assert.equal(stored.workers.opencode.agent, "plan");
    assert.equal(stored.workers.opencode.defaultAgent, "plan");
    assert.equal(stored.workers.opencode.format, "raw");
    assert.equal(stored.workers.opencode.defaultFormat, "raw");
    assert.equal(stored.workers.opencode.variant, "high");
    assert.equal(stored.workers.opencode.reasoningEffort, "max");
    assert.equal(stored.workers.opencode.timeoutMs, 120000);
    assert.equal(stored.workers.opencode.extraArgs.length, 2);
    assert.equal(stored.workers.opencode.env.DEBUG, "true");
    assert.equal(stored.policy.workers.opencode.enabled, false);
    assert.equal(stored.policy.workers.opencode.role, "本地侦察");

    // GET returns persisted values after reload.
    const got = await controller.handleGetConfig();
    assert.equal(got.json.config.workers.opencode.model, "opencode-go/kimi-k3");
    assert.equal(got.json.config.workers.opencode.enabled, false);
    assert.equal(got.json.config.policy.workers.opencode.role, "本地侦察");

    // Partial alias update preserves other fields.
    const partial = await controller.handlePostConfig({
      config: { workers: { opencode: { model: "opencode-go/qwen4-max" } } },
    });
    assert.equal(partial.status, 200);
    assert.equal(partial.json.config.workers.opencode.model, "opencode-go/qwen4-max");
    assert.equal(partial.json.config.workers.opencode.defaultModel, "opencode-go/qwen4-max");
    assert.equal(partial.json.config.workers.opencode.agent, "plan");
    assert.equal(partial.json.config.workers.opencode.timeoutMs, 120000);
    assert.equal(partial.json.config.workers.opencode.bin, "D:\\Tools\\opencode\\opencode.cmd");

    // Policy-only update mirrors enabled/role back into workers.opencode.
    const policyOnly = await controller.handlePostConfig({
      config: { policy: { workers: { opencode: { enabled: true, role: "新角色" } } } },
    });
    assert.equal(policyOnly.status, 200);
    assert.equal(policyOnly.json.config.policy.workers.opencode.enabled, true);
    assert.equal(policyOnly.json.config.workers.opencode.enabled, true);
    assert.equal(policyOnly.json.config.policy.workers.opencode.role, "新角色");
    assert.equal(policyOnly.json.config.workers.opencode.role, "新角色");

    // Strict validation errors return 400 and leave the stored config intact.
    const beforeBad = loadConfig(env);
    const badCases = [
      { workers: { opencode: { format: "yaml" } } },
      { workers: { opencode: { timeoutMs: 5 } } },
      { workers: { opencode: { bin: 123 } } },
      { workers: { opencode: { extraArgs: "not-array" } } },
      { workers: { opencode: { env: [] } } },
      { workers: { opencode: { enabled: "yes" } } },
    ];
    for (const badConfig of badCases) {
      const res = await controller.handlePostConfig({ config: badConfig });
      assert.equal(res.status, 400, JSON.stringify(badConfig));
      assert.equal(res.json.ok, false);
      assert.match(String(res.json.error), /Invalid config at workers\.opencode/);
    }
    const afterBad = loadConfig(env);
    assert.equal(afterBad.workers.opencode.format, beforeBad.workers.opencode.format);
    assert.equal(afterBad.workers.opencode.timeoutMs, beforeBad.workers.opencode.timeoutMs);
    assert.equal(afterBad.workers.opencode.enabled, beforeBad.workers.opencode.enabled);
  } finally {
    temp.cleanup();
  }
});

test("settings sidecar status includes opencode availability/version/model (env bin, lightweight probe)", async () => {
  const temp = makeTempConfigDir();
  try {
    const env = temp.env({ OPENCODE_GO_API_KEY: "", OPENCODE_API_KEY: "", OPENCODE_BIN: "C:\\env\\opencode.exe" });
    saveConfig(
      {
        workers: {
          opencode: {
            bin: "C:\\cfg\\opencode.cmd",
            model: "opencode-go/custom-model",
            agent: "plan",
            format: "json",
            timeoutMs: 123000,
            role: "配置角色",
          },
        },
      },
      { env }
    );
    const spawned = [];
    const fakeFetch = async (url) => {
      if (String(url) === "http://127.0.0.1:8788/health") return jsonResponse({ ok: true, name: "dsh-commander-bridge", version: "1.1.3" });
      if (String(url) === "http://127.0.0.1:8788/workspaces") return jsonResponse({ ok: true, workspaces: [{ id: "w1" }] });
      if (String(url) === "http://127.0.0.1:9223/json/version") return jsonResponse({ Browser: "Chrome/120.0" });
      throw new Error(`unexpected URL ${url}`);
    };
    const controller = createSettingsController({
      env,
      fetchImpl: fakeFetch,
      probeTimeoutMs: 400,
      spawnImpl: (command, args, options) => {
        spawned.push({ command, args, options });
        return makeFakeOpencodeChild({ stdout: "1.19.6\r\nwarning line\n" });
      },
    });
    const res = await controller.handleStatus();
    assert.equal(res.status, 200);
    const data = res.json;
    assert.equal(data.ok, true);
    assert.equal(data.bridge.online, true);
    assert.equal(data.doubao.online, true);
    assert.equal(data.geminiWeb.online, false);
    assert.equal(data.api.provider, "opencode-go");
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].command, "C:\\env\\opencode.exe");
    assert.deepEqual(spawned[0].args, ["--version"]);
    assert.deepEqual(spawned[0].options.stdio, ["ignore", "pipe", "pipe"]);
    assert.equal(data.opencode.available, true);
    assert.equal(data.opencode.ok, true);
    assert.equal(data.opencode.bin, "C:\\env\\opencode.exe");
    assert.equal(data.opencode.version, "1.19.6");
    assert.equal(data.opencode.model, "opencode-go/custom-model");
    assert.equal(data.opencode.agent, "plan");
    assert.equal(data.opencode.format, "json");
    assert.equal(data.opencode.timeoutMs, 123000);
    assert.equal(data.opencode.enabled, true);
    assert.equal(data.opencode.role, "配置角色");
    assert.deepEqual(data.workers.opencode, data.opencode);
  } finally {
    temp.cleanup();
  }
});

test("settings sidecar opencode probe timeout/失败 does not block other worker status", async () => {
  const temp = makeTempConfigDir();
  try {
    const env = temp.env({ OPENCODE_GO_API_KEY: "", OPENCODE_API_KEY: "", OPENCODE_BIN: "C:\\cfg\\opencode.cmd" });
    saveConfig({ workers: { opencode: { bin: "C:\\cfg\\opencode.cmd", model: "opencode-go/custom-model" } } }, { env });
    const fakeFetch = async (url) => {
      if (String(url) === "http://127.0.0.1:8788/health") return jsonResponse({ ok: true, name: "dsh-commander-bridge", version: "1.1.3" });
      if (String(url) === "http://127.0.0.1:8788/workspaces") return jsonResponse({ ok: true, workspaces: [] });
      if (String(url) === "http://127.0.0.1:9223/json/version") return jsonResponse({ Browser: "Chrome/120.0" });
      throw new Error(`unexpected URL ${url}`);
    };

    // Hanging opencode probe: handleStatus settles at probeTimeoutMs with opencode unavailable.
    let hangingChild;
    const started = Date.now();
    const hanging = createSettingsController({
      env,
      fetchImpl: fakeFetch,
      probeTimeoutMs: 80,
      spawnImpl: () => {
        hangingChild = makeFakeOpencodeChild({ hang: true });
        return hangingChild;
      },
    });
    const timed = await hanging.handleStatus();
    const elapsed = Date.now() - started;
    assert.equal(timed.json.ok, true);
    assert.ok(elapsed < 900, `status probe took ${elapsed}ms`);
    assert.equal(timed.json.opencode.available, false);
    assert.equal(timed.json.opencode.ok, false);
    assert.equal(timed.json.opencode.version, null);
    assert.equal(timed.json.opencode.error, "timeout");
    assert.equal(timed.json.opencode.bin, "C:\\cfg\\opencode.cmd");
    assert.equal(timed.json.opencode.model, "opencode-go/custom-model");
    assert.equal(hangingChild.killCalls.length, 1);
    // Other workers still report normally.
    assert.equal(timed.json.bridge.online, true);
    assert.equal(timed.json.doubao.online, true);
    assert.equal(timed.json.geminiWeb.online, false);
    assert.equal(timed.json.api.configured, false);

    // Failing version probe keeps the resolved bin and surfaces stderr.
    const failing = createSettingsController({
      env,
      fetchImpl: fakeFetch,
      probeTimeoutMs: 300,
      spawnImpl: () => makeFakeOpencodeChild({ stderr: "version exploded\n", exitCode: 2 }),
    });
    const failed = await failing.handleStatus();
    assert.equal(failed.json.opencode.available, false);
    assert.equal(failed.json.opencode.ok, false);
    assert.equal(failed.json.opencode.bin, "C:\\cfg\\opencode.cmd");
    assert.equal(failed.json.opencode.version, null);
    assert.match(String(failed.json.opencode.error), /version exploded/);
    assert.equal(failed.json.bridge.online, true);
  } finally {
    temp.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* /api/board, /api/board/restore, /api/board/prune                           */
/* -------------------------------------------------------------------------- */

function gitCmd(repo, args) {
  const res = spawnSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(
    res.status,
    0,
    `git ${args.join(" ")} failed: ${res.stderr || res.stdout || res.error}`
  );
  return res.stdout;
}

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-settings-board-repo-"));
  gitCmd(dir, ["init", "-q"]);
  gitCmd(dir, ["config", "user.email", "settings-board@example.invalid"]);
  gitCmd(dir, ["config", "user.name", "Settings Board Test"]);
  fs.writeFileSync(path.join(dir, "legacy.txt"), "original content\n", "utf8");
  gitCmd(dir, ["add", "legacy.txt"]);
  gitCmd(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

function makeTempBoardDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-settings-board-"));
  return {
    dir,
    registry: path.join(dir, "board-repos.json"),
    configFile: path.join(dir, "config.json"),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    },
  };
}

function readNormalizedText(file) {
  return fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
}

function makeBoardEnv(temp) {
  return {
    ...process.env,
    OPENCODE_GO_API_KEY: "",
    OPENCODE_API_KEY: "",
    AGENT_COMMANDER_CONFIG: temp.configFile,
    COMMANDER_BOARD_REGISTRY: temp.registry,
  };
}

function makeBoardController(temp) {
  return createSettingsController({
    env: makeBoardEnv(temp),
    boardRegistryPath: temp.registry,
    fetchImpl: async () => {
      throw new Error("board routes should not fetch");
    },
    probeTimeoutMs: 50,
  });
}

test("GET /api/board returns empty aggregate shape when no board registry exists", async () => {
  const temp = makeTempBoardDir();
  try {
    const controller = makeBoardController(temp);
    const res = await controller.dispatch({ method: "GET", pathname: "/api/board" });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(typeof res.json.generatedAt, "string");
    assert.ok(Number.isFinite(Date.parse(res.json.generatedAt)));
    assert.deepEqual(res.json.boards, []);
    assert.deepEqual(res.json.tasks, []);
    assert.deepEqual(res.json.claims, []);
    assert.deepEqual(res.json.handoff, []);
    assert.deepEqual(res.json.protectedFiles, []);
    assert.deepEqual(res.json.revertAlerts, []);
    assert.deepEqual(res.json.messages, []);
    assert.deepEqual(res.json.counts, {
      repos: 0,
      running: 0,
      done: 0,
      failed: 0,
      protected: 0,
      revertAlerts: 0,
      messages: 0,
    });
    assert.equal("warning" in res.json, false);

    // Verbose on an empty registry must also stay empty and non-throwing.
    const verbose = await controller.dispatch({
      method: "GET",
      pathname: "/api/board?verbose=true",
    });
    assert.equal(verbose.status, 200);
    assert.equal(verbose.json.ok, true);
    assert.deepEqual(verbose.json.boards, []);
    assert.equal(verbose.json.counts.repos, 0);
  } finally {
    temp.cleanup();
  }
});

test("GET /api/board aggregates tasks, claims, handoff, protected files and revert alerts from a git repo", async () => {
  const temp = makeTempBoardDir();
  let repo = null;
  try {
    const board = await import("../adapters/commander-board.mjs");
    repo = makeTempGitRepo();
    const env = makeBoardEnv(temp);
    const registryOpts = { registryPath: temp.registry, env };

    // Dirty teammate WIP outside our claims -> gets backed up + protected.
    fs.writeFileSync(path.join(repo, "legacy.txt"), "dirty teammate work\n", "utf8");
    const reg = board.registerDispatchTask({
      repoRoot: repo,
      worker: "opencode",
      jobId: "job-board-1",
      title: "settings board task",
      claims: ["src"],
      handoff: "legacy.txt has teammate WIP, do not revert",
      ...registryOpts,
    });
    assert.equal(reg.ok, true);
    assert.equal(reg.repoRoot, repo);

    // Simulate a teammate reverting legacy.txt back to HEAD and detect it.
    spawnSync("git", ["checkout", "--", "legacy.txt"], {
      cwd: repo,
      encoding: "utf8",
      windowsHide: true,
    });
    const check = board.checkReverts(repo, registryOpts);
    assert.equal(check.ok, true);
    assert.ok(check.newAlerts.length >= 1);
    assert.equal(check.newAlerts[0].path, "legacy.txt");
    assert.equal(check.newAlerts[0].kind, "reverted_to_head");

    const controller = makeBoardController(temp);
    const res = await controller.dispatch({ method: "GET", pathname: "/api/board" });
    assert.equal(res.status, 200);
    const data = res.json;
    assert.equal(data.ok, true);
    assert.equal(data.boards.length, 1);
    const b = data.boards[0];
    assert.equal(path.resolve(b.repoRoot), path.resolve(repo));
    assert.equal(b.boardPath, path.join(repo, ".commander", "board.json"));
    assert.equal(b.markdownPath, path.join(repo, ".commander", "board.md"));
    assert.equal(typeof b.updatedAt, "string");
    assert.equal("markdown" in b, false, "non-verbose board should omit markdown");

    assert.equal(data.tasks.length, 1);
    const task = data.tasks[0];
    assert.equal(task.worker, "opencode");
    assert.equal(task.title, "settings board task");
    assert.equal(task.status, "running");
    assert.equal(task.jobId, "job-board-1");
    assert.deepEqual(task.claims, ["src"]);
    assert.equal(task.handoff, "legacy.txt has teammate WIP, do not revert");
    assert.equal(path.resolve(task.repoRoot), path.resolve(repo));

    assert.equal(data.claims.length, 1);
    assert.equal(data.claims[0].taskId, task.taskId);
    assert.deepEqual(data.claims[0].paths, ["src"]);
    assert.equal(data.claims[0].worker, "opencode");

    assert.equal(data.handoff.length, 1);
    assert.equal(data.handoff[0].taskId, task.taskId);
    assert.equal(data.handoff[0].note, "legacy.txt has teammate WIP, do not revert");

    assert.equal(data.protectedFiles.length, 1);
    assert.equal(data.protectedFiles[0].path, "legacy.txt");
    assert.equal(data.protectedFiles[0].ownerWorker, "opencode");
    assert.equal(data.protectedFiles[0].taskId, task.taskId);

    assert.equal(data.revertAlerts.length, 1);
    assert.equal(data.revertAlerts[0].path, "legacy.txt");
    assert.equal(data.revertAlerts[0].kind, "reverted_to_head");
    assert.equal(data.revertAlerts[0].expectedSha256, data.protectedFiles[0].sha256);
    assert.equal(data.revertAlerts[0].restored, false);

    assert.deepEqual(b.counts, {
      running: 1,
      done: 0,
      failed: 0,
      protected: 1,
      alerts: 1,
      messages: 0,
    });
    assert.deepEqual(data.counts, {
      repos: 1,
      running: 1,
      done: 0,
      failed: 0,
      protected: 1,
      revertAlerts: 1,
      messages: 0,
    });
    assert.deepEqual(data.messages, []);
    assert.deepEqual(b.messages, []);

    // ?verbose=true adds the rendered markdown snapshot.
    const verbose = await controller.dispatch({
      method: "GET",
      pathname: "/api/board?verbose=true",
    });
    assert.equal(verbose.status, 200);
    assert.equal(verbose.json.ok, true);
    assert.equal(verbose.json.boards.length, 1);
    const md = verbose.json.boards[0].markdown;
    assert.equal(typeof md, "string");
    assert.ok(md.length > 0, "verbose board markdown must be non-empty");
    assert.match(md, /# Commander Blackboard/);
    assert.match(md, /legacy\.txt/);
    assert.match(md, /settings board task/);

    // Query object form (as used by the standalone server) is equivalent.
    const verboseQuery = await controller.dispatch({
      method: "GET",
      pathname: "/api/board",
      query: { verbose: "true" },
    });
    assert.equal(verboseQuery.status, 200);
    assert.ok(verboseQuery.json.boards[0].markdown.length > 0);
  } finally {
    if (repo) fs.rmSync(repo, { recursive: true, force: true, maxRetries: 3 });
    temp.cleanup();
  }
});

/** Env that keeps every AGENT_COMMANDER_* path inside a temp dir. */
function makeManagedBoardEnv(temp) {
  return {
    ...makeBoardEnv(temp),
    AGENT_COMMANDER_ARCHIVE: path.join(temp.dir, "archive.json"),
    AGENT_COMMANDER_JOBS: path.join(temp.dir, "jobs.json"),
    AGENT_COMMANDER_LEASES: path.join(temp.dir, "leases.json"),
    AGENT_COMMANDER_INBOX: path.join(temp.dir, "inbox.json"),
    AGENT_COMMANDER_TRACE: path.join(temp.dir, "trace.jsonl"),
    AGENT_COMMANDER_SUMMARIES_DB: path.join(temp.dir, "missing-summaries.db"),
  };
}

/** Relative import specifiers of one file ("node:/bare" specifiers ignored). */
function relativeImportsOf(file) {
  const text = fs.readFileSync(file, "utf8");
  const specs = [];
  for (const match of text.matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)) {
    specs.push(match[1]);
  }
  return specs;
}

/**
 * Every module in plugin/lib/ the sidecar needs, resolved through its real
 * import graph (main.mjs -> ../../lib/x.mjs -> ./y.mjs -> ...). Fails when a
 * specifier does not resolve on disk, so a renamed/moved dependency cannot
 * silently drop out of an install manifest.
 */
function sidecarLibClosure(mainFile) {
  const libDir = path.resolve(path.dirname(mainFile), "..", "..", "lib");
  const needed = new Set();
  const visited = new Set();
  const queue = [path.resolve(mainFile)];
  while (queue.length > 0) {
    const file = queue.shift();
    if (visited.has(file)) continue;
    visited.add(file);
    for (const spec of relativeImportsOf(file)) {
      const resolved = path.resolve(path.dirname(file), spec);
      assert.equal(
        fs.existsSync(resolved),
        true,
        `${path.basename(file)} imports ${spec}, which does not exist (${resolved})`
      );
      if (path.dirname(resolved) === libDir && path.extname(resolved) === ".mjs") {
        needed.add(path.basename(resolved));
        if (!visited.has(resolved)) queue.push(resolved);
      }
    }
  }
  return needed;
}

/** The sharedModules manifest the installer syncs into plugin/lib/. */
function readInstallerSharedModules() {
  const text = fs.readFileSync(INSTALLER_SCRIPT, "utf8");
  const match = text.match(/const sharedModules = \[([\s\S]*?)\];/);
  assert.ok(match, "install-antigravity-plugin.mjs must declare a sharedModules manifest");
  return [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

test("managed sidecar serves all four /api/board* routes and shares one route table with standalone (Bug 3)", async () => {
  const temp = makeTempBoardDir();
  let repo = null;
  try {
    repo = makeTempGitRepo();
    const managedEnv = makeManagedBoardEnv(temp);
    const sdk = makeFakeSidecarSdk();
    const app = await startManagedSidecar({
      loadSdk: async () => sdk,
      env: managedEnv,
      boardRegistryPath: temp.registry,
      fetchImpl: async (url) => {
        throw new Error(`unexpected managed board test fetch ${url}`);
      },
      probeTimeoutMs: 50,
    });
    assert.ok(app instanceof sdk.SidecarApp);
    assert.equal(app.ran, true);

    // ---------------------------------------------------------------- parity
    // The managed registration must be generated from the same table the
    // standalone dispatcher uses, so the two modes cannot drift apart again.
    const routes = listSidecarRoutes();
    assert.ok(routes.length >= 16, `route table looks truncated: ${routes.length}`);
    const managedRoutes = routes.filter((route) => route.managed);
    const rawSocketRoutes = routes.filter((route) => !route.managed);
    assert.deepEqual(
      rawSocketRoutes.map((route) => `${route.method} ${route.path}`),
      ["GET /api/flow/stream"],
      "only the SSE stream may be standalone-only (it needs the raw req/res)"
    );
    assert.equal(
      app.apis.some((api) => api.path === "/api/flow/stream"),
      false,
      "SSE cannot be registered as an SDK api route"
    );

    for (const route of managedRoutes) {
      if (route.kind === "page") {
        assert.ok(
          app.pages.some((page) => page.path === route.path),
          `managed sidecar must register page ${route.path}`
        );
        continue;
      }
      assert.ok(
        app.apis.some((api) => api.path === route.path && api.method === route.method),
        `managed sidecar must register ${route.method} ${route.path}`
      );
    }
    // ...and nothing beyond the table.
    const tableKeys = new Set(managedRoutes.map((route) => `${route.method} ${route.path}`));
    for (const api of app.apis) {
      assert.ok(
        tableKeys.has(`${api.method} ${api.path}`),
        `managed sidecar registered ${api.method} ${api.path}, which is not in the shared route table`
      );
    }
    const pagePaths = new Set(
      routes.filter((route) => route.kind === "page").map((route) => route.path)
    );
    for (const page of app.pages) {
      assert.ok(pagePaths.has(page.path), `managed page ${page.path} is not in the route table`);
    }
    // The four board routes the real install was missing.
    for (const expected of [
      ["/api/board", "GET"],
      ["/api/board/message", "POST"],
      ["/api/board/restore", "POST"],
      ["/api/board/prune", "POST"],
    ]) {
      assert.ok(
        app.apis.some((api) => api.path === expected[0] && api.method === expected[1]),
        `managed sidecar must register ${expected[0]} ${expected[1]} (was the 404 bug)`
      );
    }

    // ------------------------------------------------- every route is alive
    // Nothing in the table may answer 404 from the managed host, and every
    // answer must be a JSON Response (never HTML, never a thrown error).
    for (const route of managedRoutes) {
      if (route.kind !== "api") continue;
      const res = await app.handlerOf(route.path, route.method)({});
      assert.notEqual(res.status, 404, `${route.method} ${route.path} 404s in managed mode`);
      const body = await res.json();
      assert.equal(typeof body, "object");
      assert.equal(body === null, false);
    }

    // ------------------------------------------------------- board behaviour
    const posted = await app.handlerOf("/api/board/message", "POST")({
      repoRoot: repo,
      from: "opencode",
      to: "commander",
      kind: "contract",
      text: "作战板留言：managed 模式可见",
    });
    assert.equal(posted.status, 200);
    const postedBody = await posted.json();
    assert.equal(postedBody.ok, true);
    assert.equal(postedBody.message.text, "作战板留言：managed 模式可见");
    assert.match(postedBody.message.id, /^msg_/);

    // SDK builds may hand the body over as a JSON string.
    const stringBody = await app.handlerOf("/api/board/message", "POST")(
      JSON.stringify({ repoRoot: repo, from: "commander", text: "字符串 body 也能发" })
    );
    assert.equal(stringBody.status, 200);
    assert.equal((await stringBody.json()).ok, true);

    const boardRes = await app.handlerOf("/api/board", "GET")();
    assert.equal(boardRes.status, 200);
    const board = await boardRes.json();
    assert.equal(board.ok, true);
    assert.ok(Array.isArray(board.boards));
    assert.ok(Array.isArray(board.messages));
    assert.equal(board.counts.messages, 2);
    assert.deepEqual(
      board.messages.map((message) => message.text).sort(),
      ["字符串 body 也能发", "作战板留言：managed 模式可见"].sort()
    );
    const boardRepo = board.boards.find((entry) => path.resolve(entry.repoRoot) === path.resolve(repo));
    assert.ok(boardRepo, "the posted repo must appear on the managed board");
    assert.equal(boardRepo.counts.messages, 2);

    // GET query payload as a URL string (real SDK shape) -> verbose markdown.
    const verboseRes = await app.handlerOf("/api/board", "GET")("/api/board?verbose=true");
    assert.equal(verboseRes.status, 200);
    const verboseBody = await verboseRes.json();
    assert.equal(verboseBody.ok, true);
    assert.equal(typeof verboseBody.boards[0].markdown, "string");
    assert.match(verboseBody.boards[0].markdown, /作战板留言/);

    const pruned = await app.handlerOf("/api/board/prune", "POST")({ repoRoot: repo });
    assert.equal(pruned.status, 200);
    const prunedBody = await pruned.json();
    assert.equal(prunedBody.ok, true);
    assert.ok(Number.isFinite(prunedBody.prunedTasks));

    const restored = await app.handlerOf("/api/board/restore", "POST")({
      repoRoot: repo,
      path: "legacy.txt",
    });
    assert.equal(restored.status, 200);
    const restoredBody = await restored.json();
    // Nothing was reverted in this repo, so the honest answer is a 200 with an
    // explicit not_protected failure — not a 404 and not a thrown error.
    assert.equal(restoredBody.ok, false);
    assert.ok(Array.isArray(restoredBody.restored));
    assert.deepEqual(restoredBody.restored, []);
    assert.equal(restoredBody.failed.length, 1);
    assert.equal(restoredBody.failed[0].reason, "not_protected");
    assert.equal(restoredBody.board.ok, true);

    // --------------------------------------------- standalone mode parity
    const controller = createSettingsController({
      env: managedEnv,
      boardRegistryPath: temp.registry,
      fetchImpl: async (url) => {
        throw new Error(`unexpected standalone board test fetch ${url}`);
      },
      probeTimeoutMs: 50,
    });

    // A genuinely unknown route keeps the historical 404 contract.
    const unknownGet = await controller.dispatch({ method: "GET", pathname: "/api/nope" });
    assert.equal(unknownGet.status, 404);
    assert.deepEqual(unknownGet.json, { ok: false, error: "not_found" });
    const unknownPost = await controller.dispatch({
      method: "POST",
      pathname: "/api/board/nope",
      body: { text: "x" },
    });
    assert.equal(unknownPost.status, 404);
    assert.deepEqual(unknownPost.json, { ok: false, error: "not_found" });

    // Every route the managed host registers is also dispatched by standalone.
    for (const route of managedRoutes) {
      const res = await controller.dispatch({
        method: route.method,
        pathname: route.path,
        body: {},
        query: {},
      });
      assert.notEqual(
        res.status,
        404,
        `${route.method} ${route.path} 404s in standalone mode`
      );
    }

    // Same handler, same payload shape in both modes.
    const standaloneBoard = await controller.dispatch({ method: "GET", pathname: "/api/board" });
    assert.equal(standaloneBoard.status, 200);
    assert.deepEqual(
      Object.keys(standaloneBoard.json).sort(),
      Object.keys(board).sort(),
      "GET /api/board must return the same shape in both modes"
    );
    assert.equal(standaloneBoard.json.counts.messages, board.counts.messages);
  } finally {
    if (repo) fs.rmSync(repo, { recursive: true, force: true, maxRetries: 3 });
    temp.cleanup();
  }
});

test("install manifest ships every file the managed sidecar needs, incl. the board helpers", async () => {
  const sharedModules = readInstallerSharedModules();
  const sidecarMain = path.join(SIDECAR_DIR, "main.mjs");
  const needed = sidecarLibClosure(sidecarMain);

  // The sidecar's real import graph (commander-board.mjs carries the board
  // helpers) must be fully covered by the installer manifest.
  assert.ok(needed.has("commander-board.mjs"), "sidecar must import the board helpers");
  assert.ok(needed.has("commander-config.mjs"));
  assert.ok(needed.has("api-worker.mjs"));
  for (const name of needed) {
    assert.ok(
      sharedModules.includes(name),
      `install manifest must sync plugin/lib/${name} (imported by the sidecar)`
    );
  }
  // The managed host loads these three files directly from the sidecar dir.
  for (const rel of ["main.mjs", "sidecar.json", path.join("web", "index.html")]) {
    assert.equal(fs.existsSync(path.join(SIDECAR_DIR, rel)), true, `sidecar is missing ${rel}`);
  }

  // Hermetic end-to-end install: real sidecar tree + real lib sources, then
  // prove the import path resolves from the INSTALLED location, not the repo.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acm-install-board-"));
  const dest = path.join(os.tmpdir(), `acm-install-board-dest-${path.basename(root)}`);
  const repoRoot = path.resolve(path.dirname(INSTALLER_SCRIPT), "..");
  try {
    fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
    fs.copyFileSync(INSTALLER_SCRIPT, path.join(root, "scripts", "install-antigravity-plugin.mjs"));
    fs.mkdirSync(path.join(root, "adapters"), { recursive: true });
    fs.mkdirSync(path.join(root, "plugin", "lib"), { recursive: true });
    for (const name of sharedModules) {
      fs.copyFileSync(path.join(repoRoot, "adapters", name), path.join(root, "adapters", name));
      fs.copyFileSync(
        path.join(repoRoot, "plugin", "lib", name),
        path.join(root, "plugin", "lib", name)
      );
    }
    fs.writeFileSync(path.join(root, "server.mjs"), "// portable server entry\n", "utf8");
    fs.copyFileSync(
      path.join(repoRoot, "plugin", "mcp_config.json"),
      path.join(root, "plugin", "mcp_config.json")
    );
    fs.cpSync(SIDECAR_DIR, path.join(root, "plugin", "sidecars", "commander_settings"), {
      recursive: true,
    });

    const result = spawnSync(
      process.execPath,
      [path.join(root, "scripts", "install-antigravity-plugin.mjs")],
      { env: { ...process.env, AGENT_COMMANDER_PLUGIN_DEST: dest }, encoding: "utf8" }
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(result.stderr.includes("plugin installation failed"), false);

    const installedDir = path.join(dest, "sidecars", "commander_settings");
    for (const rel of ["main.mjs", "sidecar.json", path.join("web", "index.html")]) {
      assert.equal(
        fs.existsSync(path.join(installedDir, rel)),
        true,
        `install did not copy sidecars/commander_settings/${rel}`
      );
    }
    for (const name of needed) {
      assert.equal(
        fs.existsSync(path.join(dest, "lib", name)),
        true,
        `install did not copy lib/${name}, which the installed sidecar imports`
      );
    }
    // index.html must arrive byte-for-byte (it is the whole frontend).
    assert.ok(
      fs
        .readFileSync(path.join(installedDir, "web", "index.html"))
        .equals(fs.readFileSync(path.join(SIDECAR_DIR, "web", "index.html"))),
      "installed web/index.html differs from the repo copy"
    );

    // The installed copy must link and register the board routes from dest/.
    const installedMain = path.join(installedDir, "main.mjs");
    for (const spec of relativeImportsOf(installedMain)) {
      assert.equal(
        fs.existsSync(path.resolve(path.dirname(installedMain), spec)),
        true,
        `installed sidecar cannot resolve its import ${spec}`
      );
    }
    const installed = await import(pathToFileURL(installedMain).href);
    assert.equal(typeof installed.createSettingsController, "function");
    assert.equal(typeof installed.startManagedSidecar, "function");
    assert.deepEqual(
      installed.listSidecarRoutes().map((route) => `${route.method} ${route.path}`),
      listSidecarRoutes().map((route) => `${route.method} ${route.path}`)
    );

    const installTemp = makeTempBoardDir();
    try {
      const installedSdk = makeFakeSidecarSdk();
      const installedApp = await installed.startManagedSidecar({
        loadSdk: async () => installedSdk,
        env: makeManagedBoardEnv(installTemp),
        boardRegistryPath: installTemp.registry,
        fetchImpl: async (url) => {
          throw new Error(`unexpected installed sidecar fetch ${url}`);
        },
        probeTimeoutMs: 50,
      });
      for (const pathname of [
        "/api/board",
        "/api/board/message",
        "/api/board/restore",
        "/api/board/prune",
      ]) {
        const method = pathname === "/api/board" ? "GET" : "POST";
        assert.ok(
          installedApp.apis.some((api) => api.path === pathname && api.method === method),
          `installed sidecar did not register ${method} ${pathname} (board helpers unresolved?)`
        );
      }
      const installedBoard = await installedApp.handlerOf("/api/board", "GET")();
      assert.equal(installedBoard.status, 200);
      const installedBoardBody = await installedBoard.json();
      assert.equal(installedBoardBody.ok, true);
      assert.deepEqual(installedBoardBody.boards, []);
    } finally {
      installTemp.cleanup();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dest, { recursive: true, force: true });
  }
});

test("POST /api/board/message posts messages; GET /api/board aggregates messages[] with repoRoot and counts", async () => {
  const temp = makeTempBoardDir();
  let repo = null;
  try {
    repo = makeTempGitRepo();
    const controller = makeBoardController(temp);

    // Validation: empty text -> 400 text_required, nothing written.
    const empty = await controller.dispatch({
      method: "POST",
      pathname: "/api/board/message",
      body: { repoRoot: repo, text: "   " },
    });
    assert.equal(empty.status, 400);
    assert.equal(empty.json.ok, false);
    assert.equal(empty.json.error, "text_required");
    assert.equal(fs.existsSync(path.join(repo, ".commander", "board.json")), false);

    // No target and no tracked repos -> 400 repo_not_found.
    const noRepo = await controller.dispatch({
      method: "POST",
      pathname: "/api/board/message",
      body: { text: "hello" },
    });
    assert.equal(noRepo.status, 400);
    assert.equal(noRepo.json.error, "repo_not_found");

    // Explicit cwd target with all fields.
    const posted = await controller.dispatch({
      method: "POST",
      pathname: "/api/board/message",
      body: { cwd: repo, from: "opencode", to: "commander", kind: "contract", text: "消息通道上线" },
    });
    assert.equal(posted.status, 200);
    assert.equal(posted.json.ok, true);
    assert.equal(posted.json.message.from, "opencode");
    assert.equal(posted.json.message.to, "commander");
    assert.equal(posted.json.message.kind, "contract");
    assert.equal(posted.json.message.text, "消息通道上线");
    assert.match(posted.json.message.id, /^msg_/);
    assert.deepEqual(posted.json.message.readBy, []);
    assert.equal(posted.json.board.ok, true);
    assert.equal(posted.json.board.counts.messages, 1);
    const inBoard = posted.json.board.boards.find((b) => path.resolve(b.repoRoot) === path.resolve(repo));
    assert.ok(inBoard, "posted board should include the target repo");
    assert.equal(inBoard.counts.messages, 1);
    assert.equal(inBoard.messages.length, 1);
    assert.equal(inBoard.messages[0].repoRoot, path.resolve(repo));
    assert.equal(inBoard.messages[0].text, "消息通道上线");
    // The board render on disk includes the message section.
    const md = fs.readFileSync(path.join(repo, ".commander", "board.md"), "utf8");
    assert.match(md, /## Messages \(recent\)/);
    assert.match(md, /消息通道上线/);
    // git status stays clean: .commander is excluded.
    const status = spawnSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8", windowsHide: true });
    assert.equal(status.stdout.trim(), "");

    // Without repoRoot/cwd the single tracked repo is used; to defaults to "*".
    const auto = await controller.dispatch({
      method: "POST",
      pathname: "/api/board/message",
      body: { from: "deepseek", kind: "warning", text: "自动选择唯一仓库" },
    });
    assert.equal(auto.status, 200);
    assert.equal(auto.json.ok, true);
    assert.equal(auto.json.message.from, "deepseek");
    assert.equal(auto.json.message.to, "*");
    assert.equal(auto.json.message.kind, "warning");
    assert.equal(auto.json.board.boards[0].repoRoot, path.resolve(repo));
    assert.equal(auto.json.board.counts.messages, 2);

    // Unknown kind falls back to note; from defaults to commander.
    const fallback = await controller.dispatch({
      method: "POST",
      pathname: "/api/board/message",
      body: { repoRoot: repo, kind: "weird", text: "kind 回退" },
    });
    assert.equal(fallback.status, 200);
    assert.equal(fallback.json.message.kind, "note");
    assert.equal(fallback.json.message.from, "commander");
    assert.equal(fallback.json.message.to, "*");

    // GET /api/board aggregates messages[] with repoRoot + counts.messages.
    const got = await controller.dispatch({ method: "GET", pathname: "/api/board" });
    assert.equal(got.status, 200);
    assert.equal(got.json.ok, true);
    assert.equal(got.json.messages.length, 3);
    assert.ok(got.json.messages.every((m) => path.resolve(m.repoRoot) === path.resolve(repo)));
    assert.equal(got.json.counts.messages, 3);
    assert.equal(got.json.boards[0].messages.length, 3);
    assert.equal(got.json.boards[0].counts.messages, 3);
    assert.deepEqual(
      got.json.messages.map((m) => m.text),
      ["消息通道上线", "自动选择唯一仓库", "kind 回退"]
    );
    assert.ok(got.json.messages.every((m) => Array.isArray(m.readBy) && m.readBy.length === 0));
    const verbose = await controller.dispatch({ method: "GET", pathname: "/api/board?verbose=true" });
    assert.equal(verbose.status, 200);
    const verboseMd = verbose.json.boards[0].markdown;
    assert.match(verboseMd, /## Messages \(recent\)/);
    assert.match(verboseMd, /消息通道上线/);
    assert.match(verboseMd, /自动选择唯一仓库/);
  } finally {
    if (repo) fs.rmSync(repo, { recursive: true, force: true, maxRetries: 3 });
    temp.cleanup();
  }
});

test("POST /api/board/restore restores legacy.txt by default and by single path; invalid path is not 500", async () => {
  const temp = makeTempBoardDir();
  let repo = null;
  try {
    const board = await import("../adapters/commander-board.mjs");
    repo = makeTempGitRepo();
    const env = makeBoardEnv(temp);
    const registryOpts = { registryPath: temp.registry, env };
    const legacyPath = path.join(repo, "legacy.txt");
    const dirtyContent = "dirty teammate work\n";

    fs.writeFileSync(legacyPath, dirtyContent, "utf8");
    const reg = board.registerDispatchTask({
      repoRoot: repo,
      worker: "opencode",
      jobId: "job-restore-1",
      title: "restore task",
      claims: ["src"],
      handoff: "restore me",
      ...registryOpts,
    });
    assert.equal(reg.ok, true);
    assert.equal(fs.readFileSync(legacyPath, "utf8"), dirtyContent);

    // Revert + detect -> alert present.
    gitCmd(repo, ["checkout", "--", "legacy.txt"]);
    assert.equal(readNormalizedText(legacyPath), "original content\n");
    const check = board.checkReverts(repo, registryOpts);
    assert.equal(check.alerts.length, 1);

    const controller = makeBoardController(temp);

    // 1) Default full restore: { repoRoot } with no path.
    const full = await controller.dispatch({
      method: "POST",
      pathname: "/api/board/restore",
      body: { repoRoot: repo },
    });
    assert.equal(full.status, 200);
    assert.equal(full.json.ok, true);
    assert.deepEqual(full.json.failed, []);
    assert.ok(
      full.json.restored.some(
        (item) => path.resolve(item.repoRoot) === path.resolve(repo) && item.path === "legacy.txt"
      ),
      "default restore should report legacy.txt restored"
    );
    assert.equal(fs.readFileSync(legacyPath, "utf8"), dirtyContent);
    assert.deepEqual(full.json.board.revertAlerts, []);
    assert.ok(
      full.json.board.protectedFiles.some((pf) => pf.path === "legacy.txt"),
      "protected baseline should remain after restore"
    );

    // 2) Single-file restore after another simulated revert.
    gitCmd(repo, ["checkout", "--", "legacy.txt"]);
    assert.equal(readNormalizedText(legacyPath), "original content\n");
    const single = await controller.dispatch({
      method: "POST",
      pathname: "/api/board/restore",
      body: { repoRoot: repo, path: "legacy.txt" },
    });
    assert.equal(single.status, 200);
    assert.equal(single.json.ok, true);
    assert.deepEqual(single.json.failed, []);
    assert.ok(
      single.json.restored.some(
        (item) => path.resolve(item.repoRoot) === path.resolve(repo) && item.path === "legacy.txt"
      ),
      "single-path restore should report legacy.txt restored"
    );
    assert.equal(fs.readFileSync(legacyPath, "utf8"), dirtyContent);
    assert.deepEqual(single.json.board.revertAlerts, []);

    // 3) Unknown path: deterministic failure shape, never a 500.
    const bad = await controller.dispatch({
      method: "POST",
      pathname: "/api/board/restore",
      body: { repoRoot: repo, path: "no-such-file.txt" },
    });
    assert.notEqual(bad.status, 500);
    assert.equal(bad.status, 200);
    assert.equal(bad.json.ok, false);
    assert.ok(Array.isArray(bad.json.failed));
    assert.equal(bad.json.failed.length, 1);
    assert.equal(bad.json.failed[0].path, "no-such-file.txt");
    assert.equal(bad.json.failed[0].reason, "not_protected");
    assert.ok(Array.isArray(bad.json.restored));
    assert.equal(fs.readFileSync(legacyPath, "utf8"), dirtyContent);
  } finally {
    if (repo) fs.rmSync(repo, { recursive: true, force: true, maxRetries: 3 });
    temp.cleanup();
  }
});

test("POST /api/board/prune drops old done tasks, keeps running tasks, and succeeds on empty registry", async () => {
  const temp = makeTempBoardDir();
  let repo = null;
  try {
    const board = await import("../adapters/commander-board.mjs");
    repo = makeTempGitRepo();
    const env = makeBoardEnv(temp);
    const registryOpts = { registryPath: temp.registry, env };
    const now = Date.now();
    const oldIso = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();

    const runningReg = board.registerDispatchTask({
      repoRoot: repo,
      worker: "opencode",
      key: "running-key",
      title: "running task must stay",
      claims: ["src"],
      handoff: "still running",
      ...registryOpts,
    });
    assert.equal(runningReg.ok, true);

    for (const key of ["done-key-1", "done-key-2"]) {
      const reg = board.registerDispatchTask({
        repoRoot: repo,
        worker: "opencode",
        key,
        title: `${key} recent done`,
        claims: ["src"],
        handoff: "",
        ...registryOpts,
      });
      assert.equal(reg.ok, true);
    }
    const done1 = board.completeWorkerTask({
      repoRoot: repo,
      key: "done-key-1",
      now: new Date(now - 120000).toISOString(),
      ...registryOpts,
    });
    const done2 = board.completeWorkerTask({
      repoRoot: repo,
      key: "done-key-2",
      now: new Date(now - 60000).toISOString(),
      ...registryOpts,
    });
    assert.equal(done1.matched, 1);
    assert.equal(done2.matched, 1);

    // Add an explicitly old finished task (finished 30 days ago).
    const current = board.readBoard(repo, registryOpts);
    current.tasks.push({
      taskId: "task_old_done_fixture",
      worker: "opencode",
      key: "old-done-key",
      title: "old done task should be pruned",
      status: "done",
      startedAt: oldIso,
      finishedAt: oldIso,
      claims: [],
      handoff: "",
    });
    const written = board.writeBoard(repo, current, registryOpts);
    assert.ok(written.tasks.some((t) => t.taskId === "task_old_done_fixture"));

    const controller = makeBoardController(temp);
    const res = await controller.dispatch({
      method: "POST",
      pathname: "/api/board/prune",
      body: { repoRoot: repo, keepDone: 1, maxAgeDays: 7 },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.ok(res.json.prunedTasks >= 1, `expected prunedTasks >= 1, got ${res.json.prunedTasks}`);
    assert.equal(typeof res.json.prunedProtected, "number");
    assert.equal(typeof res.json.prunedAlerts, "number");
    assert.equal(typeof res.json.removedBackups, "number");
    assert.equal(res.json.board.ok, true);
    assert.equal(res.json.board.counts.repos, 1);

    const remaining = res.json.board.boards[0].tasks;
    assert.equal(
      remaining.some((t) => t.title === "old done task should be pruned"),
      false,
      "old done task must disappear from the response board"
    );
    assert.equal(
      remaining.some((t) => t.taskId === "task_old_done_fixture"),
      false
    );
    const runningTask = remaining.find((t) => t.key === "running-key");
    assert.ok(runningTask, "running task must be kept");
    assert.equal(runningTask.status, "running");
    assert.equal(runningTask.title, "running task must stay");
    assert.equal(res.json.board.boards[0].counts.running, 1);
    assert.equal(res.json.board.counts.running, 1);
    // keepDone:1 keeps at most one finished task; the older of the two recent
    // done tasks is pruned as well.
    assert.equal(
      remaining.some((t) => t.key === "done-key-1"),
      false,
      "excess finished task beyond keepDone must be pruned"
    );
    assert.ok(
      remaining.some((t) => t.key === "done-key-2"),
      "most recent finished task stays within keepDone"
    );
    assert.equal(
      board
        .readBoard(repo, registryOpts)
        .tasks.some((t) => t.taskId === "task_old_done_fixture"),
      false,
      "old task must be removed from persisted board.json"
    );

    // Empty registry: prune is a no-op success.
    const emptyTemp = makeTempBoardDir();
    try {
      const emptyController = makeBoardController(emptyTemp);
      const emptyRes = await emptyController.dispatch({
        method: "POST",
        pathname: "/api/board/prune",
        body: {},
      });
      assert.equal(emptyRes.status, 200);
      assert.equal(emptyRes.json.ok, true);
      assert.equal(emptyRes.json.prunedTasks, 0);
      assert.equal(emptyRes.json.prunedProtected, 0);
      assert.equal(emptyRes.json.prunedAlerts, 0);
      assert.equal(emptyRes.json.removedBackups, 0);
      assert.deepEqual(emptyRes.json.repos, []);
      assert.equal(emptyRes.json.board.ok, true);
      assert.deepEqual(emptyRes.json.board.tasks, []);
      assert.deepEqual(emptyRes.json.board.boards, []);
    } finally {
      emptyTemp.cleanup();
    }
  } finally {
    if (repo) fs.rmSync(repo, { recursive: true, force: true, maxRetries: 3 });
    temp.cleanup();
  }
});

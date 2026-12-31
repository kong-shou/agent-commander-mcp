import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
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
    saveConfig({ api: { baseUrl: "http://mock-gateway.local/v1", apiKey: "sk-stored-secret-888" } }, { env });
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
          chromeDevToolsActivePortPath: path.join(temp.dir, "missing-DevToolsActivePort"),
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
      chromeDevToolsActivePortPath: path.join(temp.dir, "missing-DevToolsActivePort"),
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
      chromeDevToolsActivePortPath: path.join(dir, "missing-DevToolsActivePort"),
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
    "commander-inbox.mjs",
    "commander-config.mjs",
    "commander-jobs.mjs",
    "commander-leases.mjs",
    "commander-trace.mjs",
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
    assert.equal(data.version, "1.7.1");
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
    const env = temp.env({ OPENCODE_GO_API_KEY: "", OPENCODE_API_KEY: "" });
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
    assert.equal(statusBody.version, "1.7.1");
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
      if (String(url) === "http://127.0.0.1:9222/json/list") {
        return jsonResponse([
          { id: "tab-other", type: "page", url: "https://gemini.google.com/app/chat-other" },
          { id: "tab-running", type: "page", url: "https://gemini.google.com/app/chat-running" },
        ]);
      }
      throw new Error(`unexpected archive test URL ${url}`);
    };
    const controller = createSettingsController({
      env,
      fetchImpl: fakeFetch,
      chromeDevToolsActivePortPath: portFile,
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
      chromeDevToolsActivePortPath: portFile,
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
    await failSrv.close();
    failSrv = null;

    // CDP failure safety: a non-array /json/list payload is also treated as unavailable.
    const nonArrayController = createSettingsController({
      env: {
        ...env,
        AGENT_COMMANDER_ARCHIVE: path.join(dir, "archive-cdp-nonarray.json"),
      },
      fetchImpl: async () => jsonResponse({ tabs: "not-an-array" }),
      chromeDevToolsActivePortPath: portFile,
      probeTimeoutMs: 200,
    });
    const nonArraySnap = await nonArrayController.handleFlowSnapshot({});
    assert.equal(nonArraySnap.status, 200);
    assert.equal(nonArraySnap.json.ok, true);
    const nonArrayDone = nonArraySnap.json.flows.find((flow) => flow.key === "web-done");
    assert.ok(nonArrayDone, "web-done should still be in flows for a non-array CDP payload");
    assert.notEqual(nonArrayDone.archivable, true);
    assert.equal(nonArraySnap.json.archive.archivableCount, 0);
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
      chromeDevToolsActivePortPath: path.join(temp.dir, "missing-DevToolsActivePort"),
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

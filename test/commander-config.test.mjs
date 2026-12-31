import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  resolveConfigPath,
  DEFAULT_CONFIG,
  loadConfig,
  saveConfig,
  maskConfig,
  resolveApiKey,
  resolveWorkerPolicy,
  applyDispatchPolicy,
} from "../adapters/commander-config.mjs";
import { compactWorkerStatus, truncateTail } from "../adapters/compact.mjs";
import { isTransientWebState, createWakeManager } from "../adapters/antigravity-wake.mjs";
import { formatToolResultText } from "../server.mjs";

function withTempConfig(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-config-test-"));
  const file = path.join(dir, "config.json");
  const previous = process.env.AGENT_COMMANDER_CONFIG;
  process.env.AGENT_COMMANDER_CONFIG = file;
  const cleanup = () => {
    if (previous === undefined) delete process.env.AGENT_COMMANDER_CONFIG;
    else process.env.AGENT_COMMANDER_CONFIG = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  };
  try {
    const result = fn({ dir, file });
    if (result && typeof result.then === "function") {
      return Promise.resolve(result).finally(cleanup);
    }
    cleanup();
    return result;
  } catch (err) {
    cleanup();
    throw err;
  }
}

test("resolveConfigPath honors AGENT_COMMANDER_CONFIG and default location", () => {
  assert.equal(resolveConfigPath({ AGENT_COMMANDER_CONFIG: " C:\\tmp\\custom.json " }), "C:\\tmp\\custom.json");
  assert.match(resolveConfigPath({}), /antigravity-commander[\\/]config\.json$/);
  assert.equal(DEFAULT_CONFIG.api.provider, "opencode-go");
  assert.equal(DEFAULT_CONFIG.api.baseUrl, "https://opencode.ai/inference/go/openai/v1");
  assert.equal(DEFAULT_CONFIG.api.apiKeyEnv, "OPENCODE_GO_API_KEY");
  assert.equal(DEFAULT_CONFIG.api.defaultModel, "deepseek-v4.1-flash");
  assert.deepEqual(DEFAULT_CONFIG.api.roles.scout, {
    enabled: true,
    model: "deepseek-v4.1-flash",
    maxOutputChars: 1200,
    systemPrompt: "",
    reasoningEffort: "low",
  });
  assert.deepEqual(DEFAULT_CONFIG.api.roles.judge, {
    enabled: true,
    model: "deepseek-v4.1-flash",
    autoGate: false,
    maxAutoRetries: 1,
    systemPrompt: "",
    reasoningEffort: "low",
  });
  assert.deepEqual(DEFAULT_CONFIG.api.roles.reviewer, {
    enabled: true,
    model: "deepseek-v4.1-flash",
    maxDiffChars: 60000,
    systemPrompt: "",
    reasoningEffort: "high",
  });
  assert.deepEqual(DEFAULT_CONFIG.policy, {
    globalPrefix: "",
    globalSuffix: "",
    workers: {
      deepseek: { enabled: true, role: "", promptPrefix: "", promptSuffix: "" },
      doubao: { enabled: true, role: "", promptPrefix: "", promptSuffix: "" },
      "gemini-web": { enabled: true, role: "", promptPrefix: "", promptSuffix: "" },
      codex: { enabled: true, role: "", promptPrefix: "", promptSuffix: "" },
    },
  });
  assert.equal(DEFAULT_CONFIG.workers.deepseek.defaultPermission, "danger-full-access");
  assert.equal(DEFAULT_CONFIG.workers.doubao.defaultNewChat, true);
  assert.equal(DEFAULT_CONFIG.workers.geminiWeb.autoContinueOnToolLimit, false);
  assert.equal(DEFAULT_CONFIG.workers.geminiWeb.maxToolLimitContinues, 3);
  assert.equal(DEFAULT_CONFIG.workers.geminiWeb.judgeBeforeContinue, true);
  assert.equal(DEFAULT_CONFIG.output.tailLimit, 1200);
  assert.equal(DEFAULT_CONFIG.output.verboseTailLimit, 4000);
  assert.equal(DEFAULT_CONFIG.wake.forceWakeAfterMs, 90000);
});

test("loadConfig returns defaults when missing; saveConfig atomic write + deep merge + hot reload", () => {
  withTempConfig(({ dir, file }) => {
    assert.deepEqual(loadConfig(), JSON.parse(JSON.stringify(DEFAULT_CONFIG)));
    assert.equal(fs.existsSync(file), false);

    const saved = saveConfig({
      api: { provider: "custom", timeoutMs: 12345 },
      workers: { doubao: { cdpPort: 9333, defaultChatMode: "chat" } },
      output: { tailLimit: 333 },
    });
    assert.equal(saved.api.provider, "custom");
    assert.equal(saved.api.timeoutMs, 12345);
    assert.equal(saved.api.defaultModel, "deepseek-v4.1-flash");
    assert.equal(saved.api.roles.reviewer.maxDiffChars, 60000);
    assert.equal(saved.workers.doubao.cdpPort, 9333);
    assert.equal(saved.workers.doubao.defaultChatMode, "chat");
    assert.equal(saved.output.tailLimit, 333);
    assert.equal(saved.output.verboseTailLimit, 4000);

    assert.equal(fs.existsSync(`${file}.lock`), false);
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")),
      []
    );
    const disk = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(disk.api.provider, "custom");
    assert.equal(disk.workers.doubao.cdpPort, 9333);

    // External edit with a newer mtime must hot-reload through the stat cache.
    disk.output.tailLimit = 456;
    fs.writeFileSync(file, `${JSON.stringify(disk, null, 2)}\n`, "utf8");
    const bumped = new Date(Date.now() + 2000);
    fs.utimesSync(file, bumped, bumped);
    assert.equal(loadConfig().output.tailLimit, 456);

    // Rapid repeated saves never leave torn JSON or temp/lock files behind.
    for (let i = 0; i < 5; i += 1) {
      saveConfig({ output: { tailLimit: 500 + i } });
    }
    assert.equal(loadConfig().output.tailLimit, 504);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).output.tailLimit, 504);
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.endsWith(".tmp") || name.endsWith(".lock")),
      []
    );
  });
});

test("maskConfig never exposes plaintext apiKey; saveConfig preserves/clears/updates keys", () => {
  withTempConfig(({ file }) => {
    const secret = "sk-super-secret-123456789";
    const saved = saveConfig({ api: { apiKey: secret } });
    assert.equal(saved.api.apiKey, secret);

    const masked = maskConfig(saved, {});
    assert.equal("apiKey" in masked.api, false);
    assert.equal(masked.api.hasApiKey, true);
    assert.equal(masked.api.keySource, "config");
    assert.equal(typeof masked.api.apiKeyMasked, "string");
    assert.ok(masked.api.apiKeyMasked.length > 0);
    assert.equal(JSON.stringify(masked).includes(secret), false);
    assert.equal(JSON.stringify(masked).includes("secret-123456789"), false);
    assert.equal(saved.api.apiKey, secret, "maskConfig must not mutate input");

    // Empty apiKey preserves the stored key unless clearApiKey is true.
    const keep1 = saveConfig({ api: { baseUrl: "http://127.0.0.1:9999/v1", apiKey: "" } });
    assert.equal(keep1.api.apiKey, secret);
    const keep2 = saveConfig({ api: { defaultModel: "m2", apiKey: "   " } });
    assert.equal(keep2.api.apiKey, secret);
    const keep3 = saveConfig({ api: { provider: "p3" }, clearApiKey: false });
    assert.equal(keep3.api.apiKey, secret);
    assert.equal(loadConfig().api.apiKey, secret);
    assert.equal(maskConfig(loadConfig(), {}).api.hasApiKey, true);

    // clearApiKey: true clears the stored key.
    const cleared = saveConfig({ api: { apiKey: "" }, clearApiKey: true });
    assert.equal(cleared.api.apiKey, "");
    assert.equal(loadConfig().api.apiKey, "");
    assert.equal(maskConfig(cleared, {}).api.hasApiKey, false);
    assert.equal(maskConfig(cleared, {}).api.keySource, "none");

    // A fresh non-empty key replaces the stored key.
    const updated = saveConfig({ api: { apiKey: "sk-new-secret-987654" } });
    assert.equal(updated.api.apiKey, "sk-new-secret-987654");
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).api.apiKey, "sk-new-secret-987654");
  });
});

test("resolveApiKey and maskConfig keySource handle env fallback and precedence", () => {
  withTempConfig(() => {
    const cfg = loadConfig();
    assert.equal(resolveApiKey(cfg, {}), "");
    assert.equal(maskConfig(cfg, {}).api.keySource, "none");

    assert.equal(
      resolveApiKey(cfg, { OPENCODE_GO_API_KEY: "env-key-111" }),
      "env-key-111"
    );
    const maskedEnv = maskConfig(cfg, { OPENCODE_GO_API_KEY: "env-key-111" });
    assert.equal(maskedEnv.api.keySource, "env");
    assert.equal(maskedEnv.api.hasApiKey, true);
    assert.equal(JSON.stringify(maskedEnv).includes("env-key-111"), false);

    assert.equal(
      resolveApiKey(cfg, { OPENCODE_API_KEY: "fallback-222" }),
      "fallback-222"
    );
    assert.equal(
      maskConfig(cfg, { OPENCODE_API_KEY: "fallback-222" }).api.keySource,
      "env"
    );

    const custom = { ...cfg, api: { ...cfg.api, apiKeyEnv: "MY_CUSTOM_KEY" } };
    assert.equal(
      resolveApiKey(custom, { MY_CUSTOM_KEY: "custom-333" }),
      "custom-333"
    );
    assert.equal(
      resolveApiKey(custom, { OPENCODE_API_KEY: "fallback-444" }),
      "fallback-444"
    );

    saveConfig({ api: { apiKey: "stored-555" } });
    const withStored = loadConfig();
    assert.equal(resolveApiKey(withStored, { OPENCODE_GO_API_KEY: "env-key-111" }), "stored-555");
    const maskedStored = maskConfig(withStored, { OPENCODE_GO_API_KEY: "env-key-111" });
    assert.equal(maskedStored.api.keySource, "config");
    assert.equal(JSON.stringify(maskedStored).includes("stored-555"), false);
    assert.equal(JSON.stringify(maskedStored).includes("env-key-111"), false);
  });
});

test("saveConfig validates values, merges deeply, ignores unknown keys, and never echoes secrets", () => {
  withTempConfig(() => {
    const secret = "sk-validation-secret-000";
    assert.throws(
      () => saveConfig({ api: { apiKey: secret, timeoutMs: "nope" } }),
      /api\.timeoutMs/
    );
    try {
      saveConfig({ api: { apiKey: secret, baseUrl: "ftp://bad.example/v1" } });
      assert.fail("expected baseUrl validation error");
    } catch (err) {
      assert.match(String(err.message), /api\.baseUrl/);
      assert.equal(String(err.message).includes(secret), false);
    }
    assert.throws(
      () => saveConfig({ api: { timeoutMs: 100, roles: { reviewer: { maxDiffChars: 0 } } } }),
      /api\.roles\.reviewer\.maxDiffChars/
    );
    assert.throws(
      () => saveConfig({ workers: { doubao: { defaultChatMode: "invalid" } } }),
      /workers\.doubao\.defaultChatMode/
    );
    assert.throws(
      () => saveConfig({ workers: { geminiWeb: { autoContinueOnToolLimit: "yes" } } }),
      /workers\.geminiWeb\.autoContinueOnToolLimit/
    );
    assert.throws(
      () => saveConfig({ workers: { geminiWeb: { maxToolLimitContinues: 0 } } }),
      /workers\.geminiWeb\.maxToolLimitContinues/
    );
    assert.throws(
      () => saveConfig({ workers: { geminiWeb: { maxToolLimitContinues: 11 } } }),
      /workers\.geminiWeb\.maxToolLimitContinues/
    );
    assert.throws(
      () => saveConfig({ workers: { geminiWeb: { maxToolLimitContinues: 2.5 } } }),
      /workers\.geminiWeb\.maxToolLimitContinues/
    );
    assert.throws(
      () => saveConfig({ workers: { geminiWeb: { judgeBeforeContinue: "nope" } } }),
      /workers\.geminiWeb\.judgeBeforeContinue/
    );
    assert.throws(
      () => saveConfig({ output: { tailLimit: -1 } }),
      /output\.tailLimit/
    );

    const saved = saveConfig({
      unknown: 123,
      api: { unknownField: true, timeoutMs: 500 },
      wake: { wakeDelayMs: 0, forceWakeAfterMs: 5000 },
    });
    assert.equal(saved.api.timeoutMs, 500);
    assert.equal(saved.wake.wakeDelayMs, 0);
    assert.equal(saved.wake.forceWakeAfterMs, 5000);
    assert.equal("unknown" in saved, false);
    assert.equal("unknownField" in saved.api, false);

    const geminiSaved = saveConfig({
      workers: {
        geminiWeb: {
          autoContinueOnToolLimit: true,
          maxToolLimitContinues: 7,
          judgeBeforeContinue: false,
        },
      },
    });
    assert.equal(geminiSaved.workers.geminiWeb.autoContinueOnToolLimit, true);
    assert.equal(geminiSaved.workers.geminiWeb.maxToolLimitContinues, 7);
    assert.equal(geminiSaved.workers.geminiWeb.judgeBeforeContinue, false);
    assert.equal(geminiSaved.workers.geminiWeb.filterPermissionWake, true);
    const geminiReloaded = loadConfig();
    assert.equal(geminiReloaded.workers.geminiWeb.autoContinueOnToolLimit, true);
    assert.equal(geminiReloaded.workers.geminiWeb.maxToolLimitContinues, 7);
    assert.equal(geminiReloaded.workers.geminiWeb.judgeBeforeContinue, false);
  });
});

test("compact output honors hot output.tailLimit / verboseTailLimit / compactDefault", () => {
  withTempConfig(() => {
    saveConfig({ output: { tailLimit: 30, verboseTailLimit: 60 } });
    const snapshot = {
      worker: "gemini-web",
      state: "idle",
      stopBtn: false,
      lastResponseTail: "x".repeat(200),
      stdoutTail: "y".repeat(200),
    };
    const def = compactWorkerStatus("gemini-web", snapshot, false);
    assert.equal(def.lastResponseTail.length, 30);
    assert.equal(def.stdoutTail.length, 30);
    assert.equal(truncateTail("z".repeat(100)).length, 30);
    const verbose = compactWorkerStatus("gemini-web", snapshot, true);
    assert.equal(verbose.lastResponseTail.length, 60);
    assert.equal(verbose.stopBtn, false);

    saveConfig({ output: { compactDefault: false } });
    const raw = compactWorkerStatus("gemini-web", snapshot, false);
    assert.equal(raw.lastResponseTail.length, 200);
    assert.equal(raw.stopBtn, false);
    const full = formatToolResultText({ ok: false, gone: null, empty: "" }, false);
    assert.equal(full.includes("null"), true);
    assert.equal(JSON.parse(full).gone, null);
  });
});

test("wake config linkage: filterPermissionWake and wake delay/enable", async () => {
  await withTempConfig(async () => {
    const permText =
      "Gemini Bridge\n要允许 Gemini 使用“run command”吗？\n不允许\n允许一次\n始终允许";
    saveConfig({
      workers: { geminiWeb: { filterPermissionWake: false } },
      wake: { enabled: false },
    });
    assert.equal(
      isTransientWebState({
        state: "waiting_permission",
        hasPendingPermission: true,
        lastResponseTail: permText,
      }),
      false
    );
    assert.equal(isTransientWebState({ state: "running" }), true);

    saveConfig({
      workers: { geminiWeb: { filterPermissionWake: true } },
      wake: { enabled: false },
    });
    assert.equal(isTransientWebState({ state: "waiting_permission" }), true);

    const timers = [];
    const deps = {
      now: () => 1000,
      setTimeout: (fn, ms) => {
        const timer = { fn, ms, unref() {} };
        timers.push(timer);
        return timer;
      },
      clearTimeout: () => {},
      getConversationState: async () => "RUN_STATE_RUNNING",
      sendMessage: async () => ({ ok: true }),
      resolveTransport: () => ({ ok: true }),
      inboxAppend: () => ({ id: "evt-1" }),
      inboxGet: () => null,
      inboxMark: () => {},
      inboxConsume: () => {},
      inboxFormat: () => "notice",
      workerProfile: () => ({ label: "Codex", short: "Codex", role: "fallback" }),
      jobsUpsert: (record) => record,
      jobsMark: () => null,
      jobsPending: () => [],
      jobsList: () => [],
      traceAppend: () => {},
      log: () => {},
    };
    const mgr = createWakeManager(deps);
    const disabled = mgr.arm({
      key: "k-disabled",
      worker: "codex",
      kind: "cli",
      poll: async () => ({ state: "idle", exitCode: 0 }),
      conversationId: "c1",
      transport: { ok: true },
    });
    assert.equal(disabled.armed, false);
    assert.equal(disabled.reason, "disabled");
    assert.equal(timers.length, 0);
    mgr.close();

    saveConfig({ wake: { enabled: true, wakeDelayMs: 1234, forceWakeAfterMs: 5678 } });
    const timers2 = [];
    const deps2 = {
      ...deps,
      setTimeout: (fn, ms) => {
        const timer = { fn, ms, unref() {} };
        timers2.push(timer);
        return timer;
      },
    };
    const mgr2 = createWakeManager(deps2);
    const armed = mgr2.arm({
      key: "k-enabled",
      worker: "codex",
      kind: "cli",
      poll: async () => ({ state: "idle", exitCode: 0 }),
      conversationId: "c1",
      transport: { ok: true },
      firstDelayMs: 50,
      pollMs: 250,
    });
    assert.equal(armed.armed, true);
    assert.ok(timers2.some((t) => t.ms === 50));
    await timers2[0].fn();
    assert.ok(
      timers2.some((t) => t.ms === 1234),
      `expected wakeDelayMs from config, got ${timers2.map((t) => t.ms).join(",")}`
    );
    mgr2.close();
  });
});

test("policy config deep-merges, hot-loads, validates limits/types, and fills defaults for legacy files", () => {
  withTempConfig(({ file }) => {
    const saved = saveConfig({
      policy: {
        globalPrefix: "GLOBAL-PRE",
        workers: {
          deepseek: { role: "后端主程", promptPrefix: "DS-PRE" },
          codex: { enabled: false },
        },
      },
    });
    assert.equal(saved.policy.globalPrefix, "GLOBAL-PRE");
    assert.equal(saved.policy.globalSuffix, "");
    assert.equal(saved.policy.workers.deepseek.role, "后端主程");
    assert.equal(saved.policy.workers.deepseek.promptPrefix, "DS-PRE");
    assert.equal(saved.policy.workers.deepseek.promptSuffix, "");
    assert.equal(saved.policy.workers.codex.enabled, false);
    assert.equal(saved.policy.workers.doubao.enabled, true);
    assert.deepEqual(saved.policy.workers["gemini-web"], {
      enabled: true,
      role: "",
      promptPrefix: "",
      promptSuffix: "",
    });

    const merged = saveConfig({
      policy: {
        globalSuffix: "GLOBAL-SUF",
        workers: { doubao: { promptSuffix: "DB-SUF" } },
      },
    });
    assert.equal(merged.policy.globalPrefix, "GLOBAL-PRE");
    assert.equal(merged.policy.globalSuffix, "GLOBAL-SUF");
    assert.equal(merged.policy.workers.deepseek.role, "后端主程");
    assert.equal(merged.policy.workers.codex.enabled, false);
    assert.equal(merged.policy.workers.doubao.promptSuffix, "DB-SUF");
    assert.equal(loadConfig().policy.workers.deepseek.promptPrefix, "DS-PRE");

    // Role prompt fields save + validate.
    const rolesSaved = saveConfig({
      api: {
        roles: {
          scout: { systemPrompt: "  ONLY COORDS  ", reasoningEffort: "medium" },
          judge: { reasoningEffort: "" },
        },
      },
    });
    assert.equal(rolesSaved.api.roles.scout.systemPrompt, "ONLY COORDS");
    assert.equal(rolesSaved.api.roles.scout.reasoningEffort, "medium");
    assert.equal(rolesSaved.api.roles.judge.reasoningEffort, "");
    assert.equal(rolesSaved.api.roles.reviewer.reasoningEffort, "high");

    // Legacy config without policy/reasoningEffort/systemPrompt auto-fills defaults.
    fs.writeFileSync(
      file,
      JSON.stringify({ api: { provider: "legacy-provider", roles: { scout: { maxOutputChars: 999 } } } }),
      "utf8"
    );
    const bumped = new Date(Date.now() + 2000);
    fs.utimesSync(file, bumped, bumped);
    const legacy = loadConfig();
    assert.equal(legacy.api.provider, "legacy-provider");
    assert.equal(legacy.api.roles.scout.maxOutputChars, 999);
    assert.equal(legacy.api.roles.scout.systemPrompt, "");
    assert.equal(legacy.api.roles.scout.reasoningEffort, "low");
    assert.deepEqual(legacy.policy, JSON.parse(JSON.stringify(DEFAULT_CONFIG.policy)));
    assert.equal(legacy.workers.geminiWeb.autoContinueOnToolLimit, false);
    assert.equal(legacy.workers.geminiWeb.maxToolLimitContinues, 3);
    assert.equal(legacy.workers.geminiWeb.judgeBeforeContinue, true);

    // Strict validation: types, lengths, effort enum.
    assert.throws(() => saveConfig({ policy: { globalPrefix: 123 } }), /policy\.globalPrefix/);
    assert.throws(
      () => saveConfig({ policy: { globalPrefix: "x".repeat(4001) } }),
      /policy\.globalPrefix/
    );
    assert.throws(
      () => saveConfig({ policy: { workers: { deepseek: { promptPrefix: "x".repeat(4001) } } } }),
      /policy\.workers\.deepseek\.promptPrefix/
    );
    assert.throws(
      () => saveConfig({ policy: { workers: { deepseek: { role: "x".repeat(81) } } } }),
      /policy\.workers\.deepseek\.role/
    );
    assert.throws(
      () => saveConfig({ policy: { workers: { doubao: { enabled: "nope" } } } }),
      /policy\.workers\.doubao\.enabled/
    );
    assert.throws(
      () => saveConfig({ api: { roles: { scout: { systemPrompt: 42 } } } }),
      /api\.roles\.scout\.systemPrompt/
    );
    assert.throws(
      () => saveConfig({ api: { roles: { reviewer: { systemPrompt: "x".repeat(4001) } } } }),
      /api\.roles\.reviewer\.systemPrompt/
    );
    assert.throws(
      () => saveConfig({ api: { roles: { judge: { reasoningEffort: "turbo" } } } }),
      /api\.roles\.judge\.reasoningEffort/
    );
    assert.equal(loadConfig().api.provider, "legacy-provider");
  });
});

test("resolveWorkerPolicy and applyDispatchPolicy order, empty-segment skipping, gemini-web single-line", () => {
  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  cfg.policy.globalPrefix = "GP";
  cfg.policy.globalSuffix = "GS";
  cfg.policy.workers.deepseek = {
    enabled: true,
    role: "  后端主程  ",
    promptPrefix: "DP",
    promptSuffix: "DS",
  };
  cfg.policy.workers["gemini-web"] = {
    enabled: true,
    role: "",
    promptPrefix: "WP",
    promptSuffix: "WS",
  };

  assert.deepEqual(resolveWorkerPolicy(cfg, "deepseek"), {
    enabled: true,
    role: "后端主程",
    promptPrefix: "DP",
    promptSuffix: "DS",
    globalPrefix: "GP",
    globalSuffix: "GS",
  });
  assert.equal(resolveWorkerPolicy(cfg, "dsh").role, "后端主程");
  assert.equal(applyDispatchPolicy("PROMPT", cfg, "deepseek"), "GP\n\nDP\n\nPROMPT\n\nDS\n\nGS");
  assert.equal(applyDispatchPolicy("PROMPT", cfg, "gemini-web"), "GP; WP; PROMPT; WS; GS");
  assert.equal(resolveWorkerPolicy(cfg, "gemini").role, "");

  cfg.workers.geminiWeb.singleLineHint = false;
  assert.equal(
    applyDispatchPolicy("PROMPT", cfg, "gemini-web"),
    "GP\n\nWP\n\nPROMPT\n\nWS\n\nGS"
  );

  cfg.policy.globalPrefix = "   ";
  cfg.policy.workers.deepseek.promptPrefix = "";
  cfg.policy.workers.deepseek.promptSuffix = "   ";
  cfg.policy.workers.deepseek.role = "";
  assert.equal(applyDispatchPolicy("  PROMPT  ", cfg, "deepseek"), "PROMPT\n\nGS");
  cfg.policy.globalSuffix = "";
  assert.equal(applyDispatchPolicy("  KEEP  ", cfg, "codex"), "  KEEP  ");

  const legacy = {
    policy: { workers: { codex: { enabled: false, role: "备用" } } },
  };
  assert.deepEqual(resolveWorkerPolicy(legacy, "codex"), {
    enabled: false,
    role: "备用",
    promptPrefix: "",
    promptSuffix: "",
    globalPrefix: "",
    globalSuffix: "",
  });
  assert.equal(applyDispatchPolicy("plain", {}, "deepseek"), "plain");
  assert.equal(resolveWorkerPolicy({}, "doubao").enabled, true);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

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
      opencode: { enabled: true, role: "", promptPrefix: "", promptSuffix: "" },
    },
  });
  assert.equal(DEFAULT_CONFIG.workers.deepseek.defaultPermission, "danger-full-access");
  assert.equal(DEFAULT_CONFIG.workers.doubao.defaultNewChat, true);
  assert.equal(DEFAULT_CONFIG.workers.geminiWeb.autoContinueOnToolLimit, false);
  assert.equal(DEFAULT_CONFIG.workers.geminiWeb.maxToolLimitContinues, 3);
  assert.equal(DEFAULT_CONFIG.workers.geminiWeb.judgeBeforeContinue, true);
  assert.deepEqual(DEFAULT_CONFIG.workers.opencode, {
    enabled: true,
    bin: "",
    model: "opencode-go/deepseek-v4.1-flash",
    agent: "",
    variant: "",
    reasoningEffort: "",
    format: "json",
    timeoutMs: 1800000,
    idleTimeoutMs: 300000,
    maxTimeoutMs: 3600000,
    role: "",
    extraArgs: [],
    env: {},
    defaultModel: "opencode-go/deepseek-v4.1-flash",
    defaultFormat: "json",
    defaultAgent: "",
  });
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

test("geminiWeb account switching fields: defaults, strict validation, save/load round-trip, lenient fallback", () => {
  withTempConfig(({ file }) => {
    const gw = DEFAULT_CONFIG.workers.geminiWeb;
    assert.deepEqual(gw.accounts, []);
    assert.deepEqual(gw.candidateAccounts, []);
    assert.equal(gw.minQuotaPercent, 5);
    assert.equal(gw.autoSwitchAccount, true);
    assert.equal(Object.isFrozen(gw.accounts), true);
    assert.equal(Object.isFrozen(gw.candidateAccounts), true);
    assert.throws(() => {
      gw.accounts.push(1);
    }, TypeError);

    const initial = loadConfig();
    assert.deepEqual(initial.workers.geminiWeb.accounts, []);
    assert.deepEqual(initial.workers.geminiWeb.candidateAccounts, []);
    assert.equal(initial.workers.geminiWeb.minQuotaPercent, 5);
    assert.equal(initial.workers.geminiWeb.autoSwitchAccount, true);

    const accounts = [
      2,
      "https://gemini.google.com/u/1/app",
      {
        url: "https://gemini.google.com/u/3/app",
        targetId: "TARGET-3",
        tabId: "TAB-3",
        accountIndex: 3,
        index: 4,
        id: "5",
        label: "keep-extra-field",
        meta: { nested: [1, 2, 3] },
      },
      { accountIndex: "6", index: 0 },
      { id: "7", url: "" },
    ];
    const saved = saveConfig({
      workers: {
        geminiWeb: {
          accounts,
          candidateAccounts: [1, 2],
          minQuotaPercent: 15,
          autoSwitchAccount: false,
        },
      },
    });
    assert.deepEqual(saved.workers.geminiWeb.accounts, accounts);
    assert.deepEqual(saved.workers.geminiWeb.candidateAccounts, [1, 2]);
    assert.equal(saved.workers.geminiWeb.minQuotaPercent, 15);
    assert.equal(saved.workers.geminiWeb.autoSwitchAccount, false);
    assert.equal(saved.workers.geminiWeb.judgeBeforeContinue, true);

    const disk = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(disk.workers.geminiWeb.accounts, accounts);
    const reloaded = loadConfig();
    assert.deepEqual(reloaded.workers.geminiWeb.accounts, accounts);
    assert.deepEqual(reloaded.workers.geminiWeb.candidateAccounts, [1, 2]);
    assert.equal(reloaded.workers.geminiWeb.minQuotaPercent, 15);
    assert.equal(reloaded.workers.geminiWeb.autoSwitchAccount, false);

    // Scalar forms are preserved as-is; omitted fields keep the current value.
    const scalar = saveConfig({
      workers: {
        geminiWeb: {
          accounts: 3,
          candidateAccounts: "https://gemini.google.com/u/2/app",
          minQuotaPercent: "22.5",
          autoSwitchAccount: "false",
        },
      },
    });
    assert.equal(scalar.workers.geminiWeb.accounts, 3);
    assert.equal(scalar.workers.geminiWeb.candidateAccounts, "https://gemini.google.com/u/2/app");
    assert.equal(scalar.workers.geminiWeb.minQuotaPercent, 22.5);
    assert.equal(scalar.workers.geminiWeb.autoSwitchAccount, false);

    const objectScalar = saveConfig({
      workers: { geminiWeb: { accounts: { tabId: "T-9", extra: { keep: 1 } } } },
    });
    assert.deepEqual(objectScalar.workers.geminiWeb.accounts, { tabId: "T-9", extra: { keep: 1 } });
    assert.equal(objectScalar.workers.geminiWeb.candidateAccounts, "https://gemini.google.com/u/2/app");

    const kept = saveConfig({ workers: { geminiWeb: { minQuotaPercent: 0 } } });
    assert.deepEqual(kept.workers.geminiWeb.accounts, { tabId: "T-9", extra: { keep: 1 } });
    assert.equal(kept.workers.geminiWeb.minQuotaPercent, 0);
    assert.equal(kept.workers.geminiWeb.autoSwitchAccount, false);

    const beforeInvalid = fs.readFileSync(file, "utf8");
    for (const bad of [-0.1, 100.1, 101, -1, "abc", "", "   ", true, null, {}, []]) {
      assert.throws(
        () => saveConfig({ workers: { geminiWeb: { minQuotaPercent: bad } } }),
        /Invalid config at workers\.geminiWeb\.minQuotaPercent: expected number between 0 and 100/
      );
    }
    for (const bad of ["yes", "TRUE", 1, 0, null, {}, []]) {
      assert.throws(
        () => saveConfig({ workers: { geminiWeb: { autoSwitchAccount: bad } } }),
        /Invalid config at workers\.geminiWeb\.autoSwitchAccount/
      );
    }
    const badAccountValues = [
      true,
      null,
      -1,
      1.5,
      "",
      "   ",
      [1, "ok", null],
      [1, -2],
      [1, 2.5],
      [true],
      [{ url: 123 }],
      [{ targetId: 5 }],
      [{ tabId: {} }],
      [{ id: 7 }],
      [{ accountIndex: -1 }],
      [{ accountIndex: "abc" }],
      [{ index: -0.5 }],
      [{ index: true }],
    ];
    for (const bad of badAccountValues) {
      assert.throws(
        () => saveConfig({ workers: { geminiWeb: { accounts: bad } } }),
        /Invalid config at workers\.geminiWeb\.accounts:/
      );
      assert.throws(
        () => saveConfig({ workers: { geminiWeb: { candidateAccounts: bad } } }),
        /Invalid config at workers\.geminiWeb\.candidateAccounts:/
      );
    }
    assert.equal(fs.readFileSync(file, "utf8"), beforeInvalid, "failed saves must not touch the file");
    assert.equal(loadConfig().workers.geminiWeb.minQuotaPercent, 0);

    // Lenient load: invalid fields fall back to defaults, valid siblings survive.
    fs.writeFileSync(
      file,
      JSON.stringify({
        api: { provider: "lenient-provider" },
        workers: {
          geminiWeb: {
            maxToolLimitContinues: 6,
            accounts: [{ url: 5 }],
            candidateAccounts: true,
            minQuotaPercent: 150,
            autoSwitchAccount: "yes",
          },
        },
      }),
      "utf8"
    );
    const bumped = new Date(Date.now() + 2000);
    fs.utimesSync(file, bumped, bumped);
    const lenient = loadConfig();
    assert.equal(lenient.api.provider, "lenient-provider");
    assert.equal(lenient.workers.geminiWeb.maxToolLimitContinues, 6);
    assert.deepEqual(lenient.workers.geminiWeb.accounts, []);
    assert.deepEqual(lenient.workers.geminiWeb.candidateAccounts, []);
    assert.equal(lenient.workers.geminiWeb.minQuotaPercent, 5);
    assert.equal(lenient.workers.geminiWeb.autoSwitchAccount, true);
  });
});

test("corrupt config JSON: explicit error, last-known-good, saveConfig backup + refusal, repair resumes", () => {
  // No last-known-good: parse errors and non-object roots must throw, never default.
  withTempConfig(({ dir, file }) => {
    const secret = "sk-corrupt-file-secret-123456";
    const broken = Buffer.from(`{"api":{"apiKey":"${secret}","provider":"x"`, "utf8");
    fs.writeFileSync(file, broken);
    assert.throws(
      () => loadConfig(),
      (err) =>
        err.code === "CONFIG_PARSE_ERROR" &&
        err.message.includes(file) &&
        /invalid|parse/i.test(err.message) &&
        !err.message.includes(secret)
    );
    fs.writeFileSync(file, "[1,2,3]");
    assert.throws(
      () => loadConfig(),
      (err) =>
        err.code === "CONFIG_PARSE_ERROR" &&
        err.message.includes(file) &&
        /object/i.test(err.message)
    );
    fs.writeFileSync(file, "null");
    assert.throws(() => loadConfig(), (err) => err.code === "CONFIG_PARSE_ERROR");
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.endsWith(".lock") || name.endsWith(".tmp")),
      []
    );
  });

  // Corrupt after a valid config was loaded: last-known-good, backup on save, repair.
  withTempConfig(({ dir, file }) => {
    const good = saveConfig({
      api: { apiKey: "sk-last-good-888", provider: "good-provider" },
      output: { tailLimit: 444 },
    });
    assert.equal(good.output.tailLimit, 444);
    assert.equal(loadConfig().output.tailLimit, 444);
    const validText = fs.readFileSync(file, "utf8");

    const broken = Buffer.from('{"api":{"apiKey":"sk-broken-999","provider":"broken"', "utf8");
    fs.writeFileSync(file, broken);
    const lkg = loadConfig();
    assert.equal(lkg.api.provider, "good-provider");
    assert.equal(lkg.api.apiKey, "sk-last-good-888");
    assert.equal(lkg.output.tailLimit, 444);

    // A non-object top-level also falls back to last-known-good.
    fs.writeFileSync(file, '["not","an","object"]', "utf8");
    const lkg2 = loadConfig();
    assert.equal(lkg2.api.provider, "good-provider");
    assert.equal(lkg2.output.tailLimit, 444);

    // saveConfig refuses the corrupt file, leaves bytes untouched, backs them up byte-for-byte, and leaves no lock/tmp.
    fs.writeFileSync(file, broken);
    assert.throws(
      () => saveConfig({ output: { tailLimit: 999 } }),
      (err) =>
        err.code === "CONFIG_PARSE_ERROR" &&
        err.message.includes(file) &&
        !err.message.includes("sk-broken-999")
    );
    assert.deepEqual(fs.readFileSync(file), broken);
    const backups = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith("config.json.corrupt-") && name.endsWith(".bak"));
    assert.equal(backups.length, 1);
    assert.deepEqual(fs.readFileSync(path.join(dir, backups[0])), broken);
    assert.deepEqual(
      fs
        .readdirSync(dir)
        .filter(
          (name) => name.endsWith(".lock") || name.endsWith(".tmp") || name.endsWith(".reclaim")
        ),
      []
    );

    // Repairing the file lets saveConfig proceed normally again.
    fs.writeFileSync(file, validText, "utf8");
    const repaired = saveConfig({ output: { tailLimit: 777 } });
    assert.equal(repaired.output.tailLimit, 777);
    assert.equal(loadConfig().output.tailLimit, 777);
    assert.equal(loadConfig().api.provider, "good-provider");

    // Corrupt fresh file with no last-known-good: loadConfig and saveConfig both throw; saveConfig still backs up.
    const freshFile = path.join(dir, "fresh-corrupt.json");
    const freshBroken = Buffer.from("{not-json", "utf8");
    fs.writeFileSync(freshFile, freshBroken);
    const prev = process.env.AGENT_COMMANDER_CONFIG;
    process.env.AGENT_COMMANDER_CONFIG = freshFile;
    try {
      assert.throws(
        () => loadConfig(),
        (err) => err.code === "CONFIG_PARSE_ERROR" && err.message.includes(freshFile)
      );
      assert.throws(
        () => saveConfig({ output: { tailLimit: 123 } }),
        (err) => err.code === "CONFIG_PARSE_ERROR"
      );
      assert.deepEqual(fs.readFileSync(freshFile), freshBroken);
      const freshBackups = fs
        .readdirSync(dir)
        .filter((name) => name.startsWith("fresh-corrupt.json.corrupt-") && name.endsWith(".bak"));
      assert.equal(freshBackups.length, 1);
      assert.deepEqual(fs.readFileSync(path.join(dir, freshBackups[0])), freshBroken);

      // A non-object top-level is also backed up and refused, never overwritten.
      const nonObject = Buffer.from("[1,2,3]", "utf8");
      fs.writeFileSync(freshFile, nonObject);
      assert.throws(
        () => saveConfig({ output: { tailLimit: 123 } }),
        (err) => err.code === "CONFIG_PARSE_ERROR"
      );
      assert.deepEqual(fs.readFileSync(freshFile), nonObject);
      const freshBackups2 = fs
        .readdirSync(dir)
        .filter((name) => name.startsWith("fresh-corrupt.json.corrupt-") && name.endsWith(".bak"));
      assert.equal(freshBackups2.length, 2);
      assert.ok(
        freshBackups2.some((name) => fs.readFileSync(path.join(dir, name)).equals(nonObject))
      );
      assert.deepEqual(
        fs.readdirSync(dir).filter((name) => name.endsWith(".lock") || name.endsWith(".tmp")),
        []
      );
    } finally {
      process.env.AGENT_COMMANDER_CONFIG = prev;
    }
  });
});

test("writeConfigAtomic retries rename, never falls back to in-place write, and recovers after restore", () => {
  withTempConfig(({ dir, file }) => {
    saveConfig({ output: { tailLimit: 321 }, api: { provider: "stable" } });
    const before = fs.readFileSync(file, "utf8");
    const originalRename = fs.renameSync;
    let attempts = 0;
    try {
      fs.renameSync = () => {
        attempts += 1;
        const err = new Error("EPERM: simulated rename failure");
        err.code = "EPERM";
        throw err;
      };
      assert.throws(
        () => saveConfig({ output: { tailLimit: 999 } }),
        (err) => err && err.code === "EPERM"
      );
    } finally {
      fs.renameSync = originalRename;
    }
    assert.equal(attempts, 5);
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.deepEqual(
      fs
        .readdirSync(dir)
        .filter(
          (name) => name.endsWith(".tmp") || name.endsWith(".lock") || name.endsWith(".reclaim")
        ),
      []
    );
    assert.equal(loadConfig().output.tailLimit, 321);
    assert.equal(loadConfig().api.provider, "stable");

    const saved = saveConfig({ output: { tailLimit: 555 } });
    assert.equal(saved.output.tailLimit, 555);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).output.tailLimit, 555);
  });
});

test("strict mode rejects non-object config sections and leaves existing config untouched", () => {
  withTempConfig(({ file }) => {
    saveConfig({ output: { tailLimit: 432 }, api: { provider: "keep" } });
    const beforeBytes = fs.readFileSync(file, "utf8");
    const cases = [
      [{ output: "bad" }, /Invalid config at output: expected an object/],
      [{ api: [] }, /Invalid config at api: expected an object/],
      [{ workers: null }, /Invalid config at workers: expected an object/],
      [{ wake: 123 }, /Invalid config at wake: expected an object/],
      [{ policy: "x" }, /Invalid config at policy: expected an object/],
      [{ api: { roles: [] } }, /Invalid config at api\.roles: expected an object/],
      [{ api: { roles: { scout: [] } } }, /Invalid config at api\.roles\.scout: expected an object/],
      [{ api: { roles: { judge: "x" } } }, /Invalid config at api\.roles\.judge: expected an object/],
      [{ api: { roles: { reviewer: null } } }, /Invalid config at api\.roles\.reviewer: expected an object/],
      [{ workers: { deepseek: "bad" } }, /Invalid config at workers\.deepseek: expected an object/],
      [{ workers: { doubao: [] } }, /Invalid config at workers\.doubao: expected an object/],
      [{ workers: { geminiWeb: "bad" } }, /Invalid config at workers\.geminiWeb: expected an object/],
      [{ policy: { workers: "bad" } }, /Invalid config at policy\.workers: expected an object/],
      [{ policy: { workers: { deepseek: [] } } }, /Invalid config at policy\.workers\.deepseek: expected an object/],
      [{ policy: { workers: { "gemini-web": "bad" } } }, /Invalid config at policy\.workers\.gemini-web: expected an object/],
    ];
    for (const [patch, pattern] of cases) {
      assert.throws(() => saveConfig(patch), pattern);
    }
    assert.equal(fs.readFileSync(file, "utf8"), beforeBytes);
    assert.equal(loadConfig().output.tailLimit, 432);
    assert.equal(loadConfig().api.provider, "keep");

    // undefined fields count as not provided.
    const ok = saveConfig({ output: undefined, api: { roles: undefined, provider: "keep2" } });
    assert.equal(ok.api.provider, "keep2");
    assert.equal(ok.output.tailLimit, 432);
    assert.equal(ok.wake.enabled, true);

    // Lenient load ignores invalid sections while keeping valid siblings.
    fs.writeFileSync(
      file,
      JSON.stringify({
        api: { provider: "lenient-api", roles: [] },
        workers: { geminiWeb: "bad" },
        policy: "bad",
        output: 42,
        wake: null,
      }),
      "utf8"
    );
    const bumped = new Date(Date.now() + 2000);
    fs.utimesSync(file, bumped, bumped);
    const lenient = loadConfig();
    assert.equal(lenient.api.provider, "lenient-api");
    assert.deepEqual(lenient.api.roles, JSON.parse(JSON.stringify(DEFAULT_CONFIG.api.roles)));
    assert.deepEqual(
      lenient.workers.geminiWeb,
      JSON.parse(JSON.stringify(DEFAULT_CONFIG.workers.geminiWeb))
    );
    assert.deepEqual(lenient.policy, JSON.parse(JSON.stringify(DEFAULT_CONFIG.policy)));
    assert.deepEqual(lenient.output, JSON.parse(JSON.stringify(DEFAULT_CONFIG.output)));
    assert.deepEqual(lenient.wake, JSON.parse(JSON.stringify(DEFAULT_CONFIG.wake)));
  });
});

test("config lock: keeps a live foreign lock on timeout and reclaims a stale lock", () => {
  withTempConfig(({ dir, file }) => {
    const lock = `${file}.lock`;
    const foreign = JSON.stringify({ token: "foreign-live-token", pid: 424242, acquiredAt: Date.now() });
    fs.writeFileSync(lock, foreign, "utf8");
    const started = Date.now();
    assert.throws(
      () => saveConfig({ output: { tailLimit: 777 } }),
      (err) => err && err.code === "OPERATION_LOCK_TIMEOUT"
    );
    assert.ok(Date.now() - started >= 2800, "expected lock wait before timing out");
    assert.equal(fs.readFileSync(lock, "utf8"), foreign, "timeout must not delete a live lock");
    assert.equal(fs.existsSync(file), false, "timed-out save must not write the config");

    const old = new Date(Date.now() - 60000);
    fs.utimesSync(lock, old, old);
    const saved = saveConfig({ output: { tailLimit: 777 } });
    assert.equal(saved.output.tailLimit, 777);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).output.tailLimit, 777);
    assert.deepEqual(
      fs
        .readdirSync(dir)
        .filter(
          (name) => name.endsWith(".lock") || name.endsWith(".tmp") || name.endsWith(".reclaim")
        ),
      []
    );
  });
});

test("opencode worker config: defaults, save/load hot reload, validation and legacy fill", () => {
  withTempConfig(({ file }) => {
    const cfg = loadConfig();
    assert.deepEqual(cfg.workers.opencode, {
      enabled: true,
      bin: "",
      model: "opencode-go/deepseek-v4.1-flash",
      agent: "",
      variant: "",
      reasoningEffort: "",
      format: "json",
      timeoutMs: 1800000,
      idleTimeoutMs: 300000,
      maxTimeoutMs: 3600000,
      role: "",
      extraArgs: [],
      env: {},
      defaultModel: "opencode-go/deepseek-v4.1-flash",
      defaultFormat: "json",
      defaultAgent: "",
    });
    assert.equal(cfg.policy.workers.opencode.enabled, true);
    assert.equal(cfg.policy.workers.opencode.role, "");

    const saved = saveConfig({
      workers: {
        opencode: {
          bin: "D:\\Tools\\opencode\\opencode.cmd",
          defaultModel: "opencode-go/kimi-k3",
          defaultFormat: "raw",
          defaultAgent: "plan",
          timeoutMs: 120000,
        },
      },
      policy: { workers: { opencode: { role: "本地侦察", promptPrefix: "OC>", promptSuffix: "<OC", enabled: false } } },
    });
    assert.equal(saved.workers.opencode.bin, "D:\\Tools\\opencode\\opencode.cmd");
    assert.equal(saved.workers.opencode.model, "opencode-go/kimi-k3");
    assert.equal(saved.workers.opencode.defaultModel, "opencode-go/kimi-k3");
    assert.equal(saved.workers.opencode.format, "raw");
    assert.equal(saved.workers.opencode.defaultFormat, "raw");
    assert.equal(saved.workers.opencode.agent, "plan");
    assert.equal(saved.workers.opencode.defaultAgent, "plan");
    assert.equal(saved.workers.opencode.timeoutMs, 120000);
    assert.equal(saved.policy.workers.opencode.role, "本地侦察");
    assert.equal(saved.policy.workers.opencode.promptPrefix, "OC>");
    assert.equal(saved.policy.workers.opencode.promptSuffix, "<OC");
    assert.equal(saved.policy.workers.opencode.enabled, false);
    assert.equal(fs.existsSync(file), true);
    const reloaded = loadConfig();
    assert.equal(reloaded.workers.opencode.defaultModel, "opencode-go/kimi-k3");
    assert.equal(reloaded.workers.opencode.model, "opencode-go/kimi-k3");
    assert.equal(reloaded.policy.workers.opencode.enabled, false);

    // UI-facing aliases (model/agent/format/enabled/role/variant/reasoningEffort/
    // extraArgs/env) round-trip and stay synced with canonical fields.
    const aliasSaved = saveConfig({
      workers: {
        opencode: {
          enabled: false,
          bin: "C:\\tools\\opencode.exe",
          model: "opencode-go/qwen4-max",
          agent: "explore",
          variant: "max",
          reasoningEffort: "high",
          format: "default",
          timeoutMs: 90000,
          role: "本地侦察",
          extraArgs: ["--pure", "  ", "--print-logs"],
          env: { OPENCODE_EXTRA: "1", DEBUG: true },
        },
      },
    });
    const ao = aliasSaved.workers.opencode;
    assert.equal(ao.enabled, false);
    assert.equal(ao.model, "opencode-go/qwen4-max");
    assert.equal(ao.defaultModel, "opencode-go/qwen4-max");
    assert.equal(ao.agent, "explore");
    assert.equal(ao.defaultAgent, "explore");
    assert.equal(ao.variant, "max");
    assert.equal(ao.reasoningEffort, "high");
    assert.equal(ao.format, "raw");
    assert.equal(ao.defaultFormat, "raw");
    assert.equal(ao.timeoutMs, 90000);
    assert.equal(ao.role, "本地侦察");
    assert.deepEqual(ao.extraArgs, ["--pure", "--print-logs"]);
    assert.deepEqual(ao.env, { OPENCODE_EXTRA: "1", DEBUG: "true" });
    const aliasReloaded = loadConfig();
    assert.equal(aliasReloaded.workers.opencode.model, "opencode-go/qwen4-max");
    assert.equal(aliasReloaded.workers.opencode.enabled, false);
    assert.equal(aliasReloaded.workers.opencode.extraArgs.length, 2);
    assert.equal(aliasReloaded.workers.opencode.env.DEBUG, "true");
    // Other workers keep their defaults untouched.
    assert.equal(reloaded.workers.codex, undefined);
    assert.equal(reloaded.policy.workers.codex.enabled, true);
    assert.equal(reloaded.workers.geminiWeb.maxToolLimitContinues, 3);
  });

  // Lenient mode ignores an invalid defaultFormat and keeps the default.
  withTempConfig(({ file }) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({ workers: { opencode: { defaultFormat: "yaml", timeoutMs: 5 } } }),
      "utf8"
    );
    const lenient = loadConfig();
    assert.equal(lenient.workers.opencode.defaultFormat, "json");
    assert.equal(lenient.workers.opencode.timeoutMs, 1800000);
    assert.equal(lenient.workers.opencode.defaultModel, "opencode-go/deepseek-v4.1-flash");
  });

  // Strict save rejects invalid defaultFormat and out-of-range timeoutMs.
  withTempConfig(() => {
    assert.throws(() => saveConfig({ workers: { opencode: { defaultFormat: "yaml" } } }), /defaultFormat/);
    assert.throws(() => saveConfig({ workers: { opencode: { format: "yaml" } } }), /format/);
    assert.throws(() => saveConfig({ workers: { opencode: { timeoutMs: 10 } } }), /timeoutMs/);
    assert.throws(() => saveConfig({ workers: { opencode: { extraArgs: "not-array" } } }), /extraArgs/);
    assert.throws(() => saveConfig({ workers: { opencode: { env: [] } } }), /env/);
    assert.throws(() => saveConfig({ workers: { opencode: { enabled: "yes" } } }), /enabled/);
  });
});

test("geminiWeb bridge CLI + dedicatedChrome: defaults, legacy files, round-trip, validation, mirror parity", () => {
  const DEDICATED_CHROME_DEFAULT = {
    enabled: true,
    port: 9333,
    profile: "D:\\Tools\\gemini-chrome-profile",
    visible: false,
    autoLaunch: true,
  };
  const BRIDGE_CLI_PATH_DEFAULT =
    "D:\\Gemini work\\gemini-bridge-rs\\target\\release\\gemini-bridge.exe";

  // Defaults are present and correct, and do not disturb the pre-existing keys.
  const webDefaults = DEFAULT_CONFIG.workers.geminiWeb;
  assert.equal(webDefaults.bridgeCliPath, BRIDGE_CLI_PATH_DEFAULT);
  assert.deepEqual(webDefaults.dedicatedChrome, DEDICATED_CHROME_DEFAULT);
  assert.equal(webDefaults.autoSwitchAccount, true);
  assert.equal(webDefaults.minQuotaPercent, 5);
  assert.deepEqual(webDefaults.accounts, []);

  // A legacy config file without the new keys still loads and picks up the new defaults.
  withTempConfig(({ dir, file }) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        workers: {
          geminiWeb: {
            filterPermissionWake: false,
            singleLineHint: false,
            maxToolLimitContinues: 7,
            minQuotaPercent: 11,
            accounts: [{ id: "legacy", label: "Legacy" }],
          },
        },
      }),
      "utf8"
    );
    const legacy = loadConfig();
    const gw = legacy.workers.geminiWeb;
    assert.equal(gw.filterPermissionWake, false);
    assert.equal(gw.singleLineHint, false);
    assert.equal(gw.maxToolLimitContinues, 7);
    assert.equal(gw.minQuotaPercent, 11);
    assert.equal(gw.accounts.length, 1);
    assert.equal(gw.bridgeCliPath, BRIDGE_CLI_PATH_DEFAULT);
    assert.deepEqual(gw.dedicatedChrome, DEDICATED_CHROME_DEFAULT);
    // Legacy load is non-destructive: nothing was written to disk.
    const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(onDisk.workers.geminiWeb.bridgeCliPath, undefined);
    assert.equal(onDisk.workers.geminiWeb.dedicatedChrome, undefined);
  });

  // New keys parse, and save/load round-trips them together with the older fields.
  withTempConfig(({ file }) => {
    const saved = saveConfig({
      workers: {
        geminiWeb: {
          maxToolLimitContinues: 5,
          autoSwitchAccount: false,
          bridgeCliPath: " D:\\Tools\\bridge\\gemini-bridge-cli.cmd ",
          dedicatedChrome: {
            enabled: false,
            port: 9444,
            profile: "D:\\Tools\\other-profile",
            visible: true,
            autoLaunch: false,
          },
        },
      },
    });
    const gw = saved.workers.geminiWeb;
    assert.equal(gw.bridgeCliPath, "D:\\Tools\\bridge\\gemini-bridge-cli.cmd");
    assert.deepEqual(gw.dedicatedChrome, {
      enabled: false,
      port: 9444,
      profile: "D:\\Tools\\other-profile",
      visible: true,
      autoLaunch: false,
    });
    assert.equal(gw.maxToolLimitContinues, 5);
    assert.equal(gw.autoSwitchAccount, false);

    const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(onDisk.workers.geminiWeb.bridgeCliPath, "D:\\Tools\\bridge\\gemini-bridge-cli.cmd");
    assert.equal(onDisk.workers.geminiWeb.dedicatedChrome.port, 9444);
    assert.equal(onDisk.workers.geminiWeb.dedicatedChrome.visible, true);

    const reloaded = loadConfig();
    assert.equal(reloaded.workers.geminiWeb.bridgeCliPath, "D:\\Tools\\bridge\\gemini-bridge-cli.cmd");
    assert.deepEqual(reloaded.workers.geminiWeb.dedicatedChrome, {
      enabled: false,
      port: 9444,
      profile: "D:\\Tools\\other-profile",
      visible: true,
      autoLaunch: false,
    });
    assert.equal(reloaded.workers.geminiWeb.maxToolLimitContinues, 5);
    assert.equal(reloaded.workers.opencode.defaultModel, "opencode-go/deepseek-v4.1-flash");
  });

  // A partial dedicatedChrome object keeps the untouched siblings at their defaults.
  withTempConfig(() => {
    const partial = saveConfig({ workers: { geminiWeb: { dedicatedChrome: { port: 9222 } } } });
    assert.deepEqual(partial.workers.geminiWeb.dedicatedChrome, {
      ...DEDICATED_CHROME_DEFAULT,
      port: 9222,
    });
  });

  // An explicitly empty bridgeCliPath / profile is allowed (it means "let the caller resolve it").
  withTempConfig(() => {
    const blank = saveConfig({
      workers: { geminiWeb: { bridgeCliPath: "", dedicatedChrome: { profile: "" } } },
    });
    assert.equal(blank.workers.geminiWeb.bridgeCliPath, "");
    assert.equal(blank.workers.geminiWeb.dedicatedChrome.profile, "");
  });

  // Strict mode rejects invalid port / enabled / boolean / type values with the standard message.
  withTempConfig(() => {
    for (const port of [0, 70000, -1, "abc", 2.5, true, null]) {
      assert.throws(
        () => saveConfig({ workers: { geminiWeb: { dedicatedChrome: { port } } } }),
        /Error: Invalid config at workers\.geminiWeb\.dedicatedChrome\.port: expected integer between 1 and 65535$/,
        `port ${JSON.stringify(port)} should be rejected`
      );
    }
    for (const enabled of ["maybe", 1, null]) {
      assert.throws(
        () => saveConfig({ workers: { geminiWeb: { dedicatedChrome: { enabled } } } }),
        /Error: Invalid config at workers\.geminiWeb\.dedicatedChrome\.enabled: expected boolean$/,
        `enabled ${JSON.stringify(enabled)} should be rejected`
      );
    }
    assert.throws(
      () => saveConfig({ workers: { geminiWeb: { dedicatedChrome: { visible: "no" } } } }),
      /workers\.geminiWeb\.dedicatedChrome\.visible: expected boolean/
    );
    assert.throws(
      () => saveConfig({ workers: { geminiWeb: { dedicatedChrome: { autoLaunch: 0 } } } }),
      /workers\.geminiWeb\.dedicatedChrome\.autoLaunch: expected boolean/
    );
    assert.throws(
      () => saveConfig({ workers: { geminiWeb: { dedicatedChrome: { profile: 42 } } } }),
      /workers\.geminiWeb\.dedicatedChrome\.profile: expected string/
    );
    assert.throws(
      () => saveConfig({ workers: { geminiWeb: { dedicatedChrome: "9333" } } }),
      /workers\.geminiWeb\.dedicatedChrome: expected an object/
    );
    assert.throws(
      () => saveConfig({ workers: { geminiWeb: { bridgeCliPath: 42 } } }),
      /workers\.geminiWeb\.bridgeCliPath: expected string/
    );
    assert.throws(
      () => saveConfig({ workers: { geminiWeb: { bridgeCliPath: ["cmd"] } } }),
      /workers\.geminiWeb\.bridgeCliPath: expected string/
    );
  });

  // Lenient mode falls back to the defaults instead of throwing, and keeps the valid siblings.
  withTempConfig(({ dir, file }) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        workers: {
          geminiWeb: {
            bridgeCliPath: 42,
            dedicatedChrome: {
              enabled: "maybe",
              port: 0,
              profile: "D:\\Tools\\lenient-profile",
              visible: "not-a-bool",
              autoLaunch: false,
            },
          },
        },
      }),
      "utf8"
    );
    const lenient = loadConfig();
    const gw = lenient.workers.geminiWeb;
    assert.equal(gw.bridgeCliPath, BRIDGE_CLI_PATH_DEFAULT);
    assert.equal(gw.dedicatedChrome.enabled, true);
    assert.equal(gw.dedicatedChrome.port, 9333);
    assert.equal(gw.dedicatedChrome.visible, false);
    assert.equal(gw.dedicatedChrome.profile, "D:\\Tools\\lenient-profile");
    assert.equal(gw.dedicatedChrome.autoLaunch, false);
  });

  // A non-object dedicatedChrome in an on-disk file is ignored leniently.
  withTempConfig(({ dir, file }) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({ workers: { geminiWeb: { dedicatedChrome: 9333, bridgeCliPath: "" } } }),
      "utf8"
    );
    const lenient = loadConfig();
    assert.deepEqual(lenient.workers.geminiWeb.dedicatedChrome, DEDICATED_CHROME_DEFAULT);
    assert.equal(lenient.workers.geminiWeb.bridgeCliPath, "");
  });

  // The two config modules must stay byte-identical mirrors.
  const adapterConfig = fs.readFileSync(new URL("../adapters/commander-config.mjs", import.meta.url));
  const pluginConfig = fs.readFileSync(new URL("../plugin/lib/commander-config.mjs", import.meta.url));
  assert.equal(
    crypto.createHash("sha256").update(adapterConfig).digest("hex"),
    crypto.createHash("sha256").update(pluginConfig).digest("hex"),
    "plugin/lib/commander-config.mjs must be a byte-identical mirror of adapters/commander-config.mjs"
  );
  assert.ok(adapterConfig.equals(pluginConfig), "adapter and plugin config buffers must be equal");
});

test("config compatibility: legacy workers.geminiWeb.autoAuthorizeBridge is ignored on load and save", () => {
  assert.equal("autoAuthorizeBridge" in DEFAULT_CONFIG.workers.geminiWeb, false);
  withTempConfig(({ dir, file }) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        workers: {
          geminiWeb: {
            autoAuthorizeBridge: "legacy-value",
            judgeBeforeContinue: false,
          },
        },
      }),
      "utf8"
    );
    const loaded = loadConfig();
    assert.equal(loaded.workers.geminiWeb.judgeBeforeContinue, false);
    assert.equal("autoAuthorizeBridge" in loaded.workers.geminiWeb, false);
    const saved = saveConfig({
      workers: { geminiWeb: { autoAuthorizeBridge: false, filterPermissionWake: false } },
    });
    assert.equal(saved.workers.geminiWeb.filterPermissionWake, false);
    assert.equal("autoAuthorizeBridge" in saved.workers.geminiWeb, false);
  });
});

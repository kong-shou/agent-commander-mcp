import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Unified configuration store for agent-commander (v1.6.3).
 *
 * Default location: ~/.gemini/antigravity-commander/config.json
 * Override: AGENT_COMMANDER_CONFIG
 *
 * Writes are guarded by a lock file and an atomic rename, and loadConfig()
 * caches by file stat (`mtimeMs` / `size` / `ctimeMs` / inode) so edits take
 * effect immediately on the next call without restarting the MCP server.
 *
 * NOTE: plugin/lib/commander-config.mjs is a generated copy of this file
 * (see scripts/install-antigravity-plugin.mjs).
 */

const MAX_POLICY_PROMPT_CHARS = 4000;
const MAX_POLICY_ROLE_CHARS = 80;
const POLICY_WORKER_NAMES = ["deepseek", "doubao", "gemini-web", "codex", "opencode"];
const REASONING_EFFORT_VALUES = new Set(["", "low", "medium", "high"]);

const RAW_DEFAULT_CONFIG = {
  api: {
    enabled: true,
    provider: "opencode-go",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    apiKey: "",
    apiKeyEnv: "OPENCODE_GO_API_KEY",
    defaultModel: "deepseek-v4.1-flash",
    timeoutMs: 60000,
    roles: {
      scout: {
        enabled: true,
        model: "deepseek-v4.1-flash",
        maxOutputChars: 1200,
        systemPrompt: "",
        reasoningEffort: "low",
      },
      judge: {
        enabled: true,
        model: "deepseek-v4.1-flash",
        autoGate: false,
        maxAutoRetries: 1,
        systemPrompt: "",
        reasoningEffort: "low",
      },
      reviewer: {
        enabled: true,
        model: "deepseek-v4.1-flash",
        maxDiffChars: 60000,
        systemPrompt: "",
        reasoningEffort: "high",
      },
    },
  },
  workers: {
    deepseek: {
      defaultPermission: "danger-full-access",
      defaultCwd: "D:\\dsh-work\\小鲸鱼2号",
    },
    doubao: {
      defaultNewChat: true,
      defaultChatMode: "task",
      cdpPort: 9223,
      autoLaunch: true,
      autoRestartWithCdp: true,
    },
    geminiWeb: {
      filterPermissionWake: true,
      singleLineHint: true,
      autoContinueOnToolLimit: false,
      maxToolLimitContinues: 3,
      judgeBeforeContinue: true,
      accounts: [],
      candidateAccounts: [],
      minQuotaPercent: 5,
      autoSwitchAccount: true,
      autoSelectBestModel: true,
      bridgeCliPath: "D:\\Gemini work\\gemini-bridge-rs\\target\\release\\gemini-bridge.exe",
      dedicatedChrome: {
        enabled: true,
        port: 9333,
        profile: "D:\\Tools\\gemini-chrome-profile",
        visible: false,
        autoLaunch: true,
      },
    },
    opencode: {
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
    },
  },
  policy: {
    globalPrefix: "",
    globalSuffix: "",
    workers: {
      deepseek: { enabled: true, role: "", promptPrefix: "", promptSuffix: "" },
      doubao: { enabled: true, role: "", promptPrefix: "", promptSuffix: "" },
      "gemini-web": { enabled: true, role: "", promptPrefix: "", promptSuffix: "" },
      codex: { enabled: true, role: "", promptPrefix: "", promptSuffix: "" },
      opencode: { enabled: true, role: "", promptPrefix: "", promptSuffix: "" },
    },
  },
  output: {
    compactDefault: true,
    tailLimit: 1200,
    verboseTailLimit: 4000,
  },
  board: {
    // null = auto: git guard turns on only when the repo has protected files
    // or other running tasks (see shouldEnableGitGuard in git-guard.mjs).
    gitGuard: null,
    registryPath: "",
    backupRetentionDays: 7,
    maxBackups: 20,
    keepDone: 10,
    staleRunningDays: 7,
  },
  wake: {
    enabled: true,
    wakeDelayMs: 4000,
    forceWakeAfterMs: 90000,
  },
};

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function deepFreeze(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export const DEFAULT_CONFIG = deepFreeze(deepClone(RAW_DEFAULT_CONFIG));

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function resolveConfigPath(env = process.env) {
  const override = env && env.AGENT_COMMANDER_CONFIG;
  if (typeof override === "string" && override.trim()) return override.trim();
  return path.join(os.homedir(), ".gemini", "antigravity-commander", "config.json");
}

function configError(field, reason) {
  return new Error(`Invalid config at ${field}: ${reason}`);
}

function readBool(src, key, fallback, field, strict) {
  if (!(key in src) || src[key] === undefined) return fallback;
  const value = src[key];
  if (typeof value === "boolean") return value;
  if (value === "true" || value === "false") return value === "true";
  if (strict) throw configError(field, "expected boolean");
  return fallback;
}

function readInt(src, key, fallback, field, bounds, strict) {
  if (!(key in src) || src[key] === undefined) return fallback;
  let value = src[key];
  if (typeof value === "string" && value.trim() !== "") value = Number(value);
  const min = bounds && bounds.min !== undefined ? bounds.min : 0;
  const max = bounds && bounds.max !== undefined ? bounds.max : Number.MAX_SAFE_INTEGER;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    if (strict) throw configError(field, `expected integer between ${min} and ${max}`);
    return fallback;
  }
  return value;
}

function readString(src, key, fallback, field, options, strict) {
  const allowEmpty = Boolean(options && options.allowEmpty);
  const maxLength =
    options && Number.isFinite(options.maxLength) ? Math.max(0, Math.floor(options.maxLength)) : null;
  if (!(key in src) || src[key] === undefined) return fallback;
  if (typeof src[key] !== "string") {
    if (strict) throw configError(field, "expected string");
    return fallback;
  }
  const value = src[key].trim();
  if (!allowEmpty && !value) {
    if (strict) throw configError(field, "must be a non-empty string");
    return fallback;
  }
  if (maxLength !== null && value.length > maxLength) {
    if (strict) throw configError(field, `must be at most ${maxLength} characters`);
    return fallback;
  }
  return value;
}

function readUrl(src, key, fallback, field, strict) {
  const raw = readString(src, key, fallback, field, {}, strict);
  if (raw === fallback && (!(key in src) || src[key] === undefined)) return fallback;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    if (strict) throw configError(field, "expected an http(s) URL");
    return fallback;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    if (strict) throw configError(field, "expected an http(s) URL");
    return fallback;
  }
  return raw;
}

/**
 * Reads an optional nested object section. Missing/undefined fields are
 * treated as "not provided". In strict mode a non-object value throws;
 * in lenient mode it is ignored (the base/default value survives).
 */
function readObjectField(src, key, field, strict) {
  if (!(key in src) || src[key] === undefined) return null;
  const value = src[key];
  if (!isPlainObject(value)) {
    if (strict) throw configError(field, "expected an object");
    return null;
  }
  return value;
}

function hasOwnField(src, key) {
  return Object.prototype.hasOwnProperty.call(src, key) && src[key] !== undefined;
}

function isValidGeminiAccountNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0;
  }
  return false;
}

function isValidGeminiAccountEntry(item) {
  if (typeof item === "string") return item.trim() !== "";
  if (typeof item === "number") return Number.isSafeInteger(item) && item >= 0;
  if (!isPlainObject(item)) return false;
  if (hasOwnField(item, "accountIndex") && !isValidGeminiAccountNumber(item.accountIndex)) return false;
  if (hasOwnField(item, "index") && !isValidGeminiAccountNumber(item.index)) return false;
  for (const key of ["url", "targetId", "tabId", "id"]) {
    if (hasOwnField(item, key) && typeof item[key] !== "string") return false;
  }
  return true;
}

function readGeminiAccounts(src, key, fallback, field, strict) {
  if (!(key in src) || src[key] === undefined) return fallback;
  const value = src[key];
  const valid = Array.isArray(value)
    ? value.every((item) => isValidGeminiAccountEntry(item))
    : isValidGeminiAccountEntry(value);
  if (!valid) {
    if (strict) {
      throw configError(
        field,
        "expected a non-empty string, non-negative integer, object, or array of those"
      );
    }
    return fallback;
  }
  return deepClone(value);
}

function readNumberBetween(src, key, fallback, field, min, max, strict) {
  if (!(key in src) || src[key] === undefined) return fallback;
  let value = src[key];
  if (typeof value === "string" && value.trim() !== "") value = Number(value);
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < min ||
    value > max
  ) {
    if (strict) throw configError(field, `expected number between ${min} and ${max}`);
    return fallback;
  }
  return value;
}

/**
 * Deep-merges a patch onto `base` (defaults or current config) and validates
 * every known field. Unknown keys are ignored. In strict mode invalid values
 * throw; in lenient mode (used by loadConfig) they fall back to `base`.
 */
function normalizeConfig(input, base = RAW_DEFAULT_CONFIG, options = {}) {
  const strict = options.strict !== false;
  const out = deepClone(base);
  if (!isPlainObject(input)) {
    if (strict && input !== undefined && input !== null) {
      throw new Error("Invalid config: expected an object");
    }
    return out;
  }

  const api = readObjectField(input, "api", "api", strict);
  if (api) {
    out.api.enabled = readBool(api, "enabled", out.api.enabled, "api.enabled", strict);
    out.api.provider = readString(api, "provider", out.api.provider, "api.provider", {}, strict);
    out.api.baseUrl = readUrl(api, "baseUrl", out.api.baseUrl, "api.baseUrl", strict);
    out.api.apiKey = readString(api, "apiKey", out.api.apiKey, "api.apiKey", { allowEmpty: true }, strict);
    out.api.apiKeyEnv = readString(api, "apiKeyEnv", out.api.apiKeyEnv, "api.apiKeyEnv", {}, strict);
    out.api.defaultModel = readString(api, "defaultModel", out.api.defaultModel, "api.defaultModel", {}, strict);
    out.api.timeoutMs = readInt(api, "timeoutMs", out.api.timeoutMs, "api.timeoutMs", { min: 1, max: 3600000 }, strict);

    const roles = readObjectField(api, "roles", "api.roles", strict);
    if (roles) {
      const scout = readObjectField(roles, "scout", "api.roles.scout", strict);
      if (scout) {
        const src = scout;
        const dst = out.api.roles.scout;
        dst.enabled = readBool(src, "enabled", dst.enabled, "api.roles.scout.enabled", strict);
        dst.model = readString(src, "model", dst.model, "api.roles.scout.model", {}, strict);
        dst.maxOutputChars = readInt(
          src,
          "maxOutputChars",
          dst.maxOutputChars,
          "api.roles.scout.maxOutputChars",
          { min: 1, max: 100000 },
          strict
        );
        dst.systemPrompt = readString(
          src,
          "systemPrompt",
          dst.systemPrompt,
          "api.roles.scout.systemPrompt",
          { allowEmpty: true, maxLength: MAX_POLICY_PROMPT_CHARS },
          strict
        );
        const effort = readString(
          src,
          "reasoningEffort",
          dst.reasoningEffort,
          "api.roles.scout.reasoningEffort",
          { allowEmpty: true },
          strict
        );
        if (!REASONING_EFFORT_VALUES.has(effort)) {
          if (strict) {
            throw configError(
              "api.roles.scout.reasoningEffort",
              'expected "low", "medium", "high", or empty'
            );
          }
        } else {
          dst.reasoningEffort = effort;
        }
      }
      const judge = readObjectField(roles, "judge", "api.roles.judge", strict);
      if (judge) {
        const src = judge;
        const dst = out.api.roles.judge;
        dst.enabled = readBool(src, "enabled", dst.enabled, "api.roles.judge.enabled", strict);
        dst.model = readString(src, "model", dst.model, "api.roles.judge.model", {}, strict);
        dst.autoGate = readBool(src, "autoGate", dst.autoGate, "api.roles.judge.autoGate", strict);
        dst.maxAutoRetries = readInt(
          src,
          "maxAutoRetries",
          dst.maxAutoRetries,
          "api.roles.judge.maxAutoRetries",
          { min: 0, max: 10 },
          strict
        );
        dst.systemPrompt = readString(
          src,
          "systemPrompt",
          dst.systemPrompt,
          "api.roles.judge.systemPrompt",
          { allowEmpty: true, maxLength: MAX_POLICY_PROMPT_CHARS },
          strict
        );
        const effort = readString(
          src,
          "reasoningEffort",
          dst.reasoningEffort,
          "api.roles.judge.reasoningEffort",
          { allowEmpty: true },
          strict
        );
        if (!REASONING_EFFORT_VALUES.has(effort)) {
          if (strict) {
            throw configError(
              "api.roles.judge.reasoningEffort",
              'expected "low", "medium", "high", or empty'
            );
          }
        } else {
          dst.reasoningEffort = effort;
        }
      }
      const reviewer = readObjectField(roles, "reviewer", "api.roles.reviewer", strict);
      if (reviewer) {
        const src = reviewer;
        const dst = out.api.roles.reviewer;
        dst.enabled = readBool(src, "enabled", dst.enabled, "api.roles.reviewer.enabled", strict);
        dst.model = readString(src, "model", dst.model, "api.roles.reviewer.model", {}, strict);
        dst.maxDiffChars = readInt(
          src,
          "maxDiffChars",
          dst.maxDiffChars,
          "api.roles.reviewer.maxDiffChars",
          { min: 1, max: 2000000 },
          strict
        );
        dst.systemPrompt = readString(
          src,
          "systemPrompt",
          dst.systemPrompt,
          "api.roles.reviewer.systemPrompt",
          { allowEmpty: true, maxLength: MAX_POLICY_PROMPT_CHARS },
          strict
        );
        const effort = readString(
          src,
          "reasoningEffort",
          dst.reasoningEffort,
          "api.roles.reviewer.reasoningEffort",
          { allowEmpty: true },
          strict
        );
        if (!REASONING_EFFORT_VALUES.has(effort)) {
          if (strict) {
            throw configError(
              "api.roles.reviewer.reasoningEffort",
              'expected "low", "medium", "high", or empty'
            );
          }
        } else {
          dst.reasoningEffort = effort;
        }
      }
    }
  }

  const workers = readObjectField(input, "workers", "workers", strict);
  if (workers) {
    const deepseek = readObjectField(workers, "deepseek", "workers.deepseek", strict);
    if (deepseek) {
      const src = deepseek;
      const dst = out.workers.deepseek;
      dst.defaultPermission = readString(
        src,
        "defaultPermission",
        dst.defaultPermission,
        "workers.deepseek.defaultPermission",
        {},
        strict
      );
      dst.defaultCwd = readString(
        src,
        "defaultCwd",
        dst.defaultCwd,
        "workers.deepseek.defaultCwd",
        { allowEmpty: true },
        strict
      );
    }
    const doubao = readObjectField(workers, "doubao", "workers.doubao", strict);
    if (doubao) {
      const src = doubao;
      const dst = out.workers.doubao;
      dst.defaultNewChat = readBool(src, "defaultNewChat", dst.defaultNewChat, "workers.doubao.defaultNewChat", strict);
      const mode = readString(src, "defaultChatMode", dst.defaultChatMode, "workers.doubao.defaultChatMode", {}, strict);
      if (mode !== "task" && mode !== "chat") {
        if (strict) throw configError("workers.doubao.defaultChatMode", "expected \"task\" or \"chat\"");
      } else {
        dst.defaultChatMode = mode;
      }
      dst.cdpPort = readInt(src, "cdpPort", dst.cdpPort, "workers.doubao.cdpPort", { min: 1, max: 65535 }, strict);
      dst.autoLaunch = readBool(src, "autoLaunch", dst.autoLaunch, "workers.doubao.autoLaunch", strict);
      dst.autoRestartWithCdp = readBool(
        src,
        "autoRestartWithCdp",
        dst.autoRestartWithCdp,
        "workers.doubao.autoRestartWithCdp",
        strict
      );
    }
    const geminiWeb = readObjectField(workers, "geminiWeb", "workers.geminiWeb", strict);
    if (geminiWeb) {
      const src = geminiWeb;
      const dst = out.workers.geminiWeb;
      dst.filterPermissionWake = readBool(
        src,
        "filterPermissionWake",
        dst.filterPermissionWake,
        "workers.geminiWeb.filterPermissionWake",
        strict
      );
      dst.singleLineHint = readBool(
        src,
        "singleLineHint",
        dst.singleLineHint,
        "workers.geminiWeb.singleLineHint",
        strict
      );
      dst.autoContinueOnToolLimit = readBool(
        src,
        "autoContinueOnToolLimit",
        dst.autoContinueOnToolLimit,
        "workers.geminiWeb.autoContinueOnToolLimit",
        strict
      );
      dst.maxToolLimitContinues = readInt(
        src,
        "maxToolLimitContinues",
        dst.maxToolLimitContinues,
        "workers.geminiWeb.maxToolLimitContinues",
        { min: 1, max: 10 },
        strict
      );
      dst.judgeBeforeContinue = readBool(
        src,
        "judgeBeforeContinue",
        dst.judgeBeforeContinue,
        "workers.geminiWeb.judgeBeforeContinue",
        strict
      );
      dst.accounts = readGeminiAccounts(
        src,
        "accounts",
        dst.accounts,
        "workers.geminiWeb.accounts",
        strict
      );
      dst.candidateAccounts = readGeminiAccounts(
        src,
        "candidateAccounts",
        dst.candidateAccounts,
        "workers.geminiWeb.candidateAccounts",
        strict
      );
      dst.minQuotaPercent = readNumberBetween(
        src,
        "minQuotaPercent",
        dst.minQuotaPercent,
        "workers.geminiWeb.minQuotaPercent",
        0,
        100,
        strict
      );
      dst.autoSwitchAccount = readBool(
        src,
        "autoSwitchAccount",
        dst.autoSwitchAccount,
        "workers.geminiWeb.autoSwitchAccount",
        strict
      );
      dst.autoSelectBestModel = readBool(
        src,
        "autoSelectBestModel",
        dst.autoSelectBestModel,
        "workers.geminiWeb.autoSelectBestModel",
        strict
      );
      dst.bridgeCliPath = readString(
        src,
        "bridgeCliPath",
        dst.bridgeCliPath,
        "workers.geminiWeb.bridgeCliPath",
        { allowEmpty: true },
        strict
      );
      const dedicatedChrome = readObjectField(
        src,
        "dedicatedChrome",
        "workers.geminiWeb.dedicatedChrome",
        strict
      );
      if (dedicatedChrome) {
        const d = dedicatedChrome;
        const dstDc = dst.dedicatedChrome;
        dstDc.enabled = readBool(
          d,
          "enabled",
          dstDc.enabled,
          "workers.geminiWeb.dedicatedChrome.enabled",
          strict
        );
        dstDc.port = readInt(
          d,
          "port",
          dstDc.port,
          "workers.geminiWeb.dedicatedChrome.port",
          { min: 1, max: 65535 },
          strict
        );
        dstDc.profile = readString(
          d,
          "profile",
          dstDc.profile,
          "workers.geminiWeb.dedicatedChrome.profile",
          { allowEmpty: true },
          strict
        );
        dstDc.visible = readBool(
          d,
          "visible",
          dstDc.visible,
          "workers.geminiWeb.dedicatedChrome.visible",
          strict
        );
        dstDc.autoLaunch = readBool(
          d,
          "autoLaunch",
          dstDc.autoLaunch,
          "workers.geminiWeb.dedicatedChrome.autoLaunch",
          strict
        );
      }
    }
    const opencode = readObjectField(workers, "opencode", "workers.opencode", strict);
    if (opencode) {
      const src = opencode;
      const dst = out.workers.opencode;
      dst.enabled = readBool(src, "enabled", dst.enabled, "workers.opencode.enabled", strict);
      dst.bin = readString(
        src,
        "bin",
        dst.bin,
        "workers.opencode.bin",
        { allowEmpty: true },
        strict
      );

      // model / defaultModel are aliases and stay in sync.
      const modelPrimary = readString(
        src,
        "model",
        "",
        "workers.opencode.model",
        { allowEmpty: true },
        strict
      );
      const modelAlias = readString(
        src,
        "defaultModel",
        "",
        "workers.opencode.defaultModel",
        { allowEmpty: true },
        strict
      );
      const chosenModel = modelPrimary || modelAlias || dst.model;
      dst.model = chosenModel;
      dst.defaultModel = chosenModel;

      // agent / defaultAgent are aliases; an explicit non-empty `agent` wins.
      const hasAgent = Object.prototype.hasOwnProperty.call(src, "agent") && src.agent !== undefined;
      const hasDefaultAgent =
        Object.prototype.hasOwnProperty.call(src, "defaultAgent") && src.defaultAgent !== undefined;
      if (hasAgent || hasDefaultAgent) {
        const agentValue = hasAgent
          ? readString(
              src,
              "agent",
              "",
              "workers.opencode.agent",
              { allowEmpty: true, maxLength: 120 },
              strict
            )
          : "";
        const defaultAgentValue = hasDefaultAgent
          ? readString(
              src,
              "defaultAgent",
              "",
              "workers.opencode.defaultAgent",
              { allowEmpty: true, maxLength: 120 },
              strict
            )
          : "";
        let chosenAgent = agentValue || defaultAgentValue;
        if (hasAgent && agentValue === "" && hasDefaultAgent && defaultAgentValue === "") {
          chosenAgent = "";
        }
        if (chosenAgent === "" && hasAgent && !hasDefaultAgent) {
          // explicit clear through the UI-facing alias
          chosenAgent = "";
        }
        dst.agent = chosenAgent;
        dst.defaultAgent = chosenAgent;
      }

      dst.variant = readString(
        src,
        "variant",
        dst.variant,
        "workers.opencode.variant",
        { allowEmpty: true, maxLength: 60 },
        strict
      );
      dst.reasoningEffort = readString(
        src,
        "reasoningEffort",
        dst.reasoningEffort,
        "workers.opencode.reasoningEffort",
        { allowEmpty: true, maxLength: 60 },
        strict
      );

      // format / defaultFormat are aliases normalized to "json" or "raw".
      const hasFormat = Object.prototype.hasOwnProperty.call(src, "format") && src.format !== undefined;
      const hasDefaultFormat =
        Object.prototype.hasOwnProperty.call(src, "defaultFormat") &&
        src.defaultFormat !== undefined;
      if (hasFormat || hasDefaultFormat) {
        const formatField = hasFormat ? "workers.opencode.format" : "workers.opencode.defaultFormat";
        const rawFormat = hasFormat
          ? readString(src, "format", dst.format, formatField, { allowEmpty: true }, strict)
          : readString(src, "defaultFormat", dst.defaultFormat, formatField, { allowEmpty: true }, strict);
        let normalizedFormat = rawFormat.toLowerCase();
        if (!normalizedFormat) normalizedFormat = dst.format || "json";
        if (
          normalizedFormat === "default" ||
          normalizedFormat === "raw" ||
          normalizedFormat === "text" ||
          normalizedFormat === "plain"
        ) {
          normalizedFormat = "raw";
        }
        if (normalizedFormat !== "json" && normalizedFormat !== "raw") {
          if (strict) {
            throw configError(formatField, 'expected "json", "raw", or "default"');
          }
          normalizedFormat = dst.format || "json";
        }
        dst.format = normalizedFormat;
        dst.defaultFormat = normalizedFormat;
      }

      dst.timeoutMs = readInt(
        src,
        "timeoutMs",
        dst.timeoutMs,
        "workers.opencode.timeoutMs",
        { min: 1000, max: 3600000 },
        strict
      );
      dst.idleTimeoutMs = readInt(
        src,
        "idleTimeoutMs",
        dst.idleTimeoutMs,
        "workers.opencode.idleTimeoutMs",
        { min: 1000, max: 3600000 },
        strict
      );
      dst.maxTimeoutMs = readInt(
        src,
        "maxTimeoutMs",
        dst.maxTimeoutMs,
        "workers.opencode.maxTimeoutMs",
        { min: 1000, max: 86400000 },
        strict
      );

      dst.role = readString(
        src,
        "role",
        dst.role,
        "workers.opencode.role",
        { allowEmpty: true, maxLength: 200 },
        strict
      );

      if (Object.prototype.hasOwnProperty.call(src, "extraArgs") && src.extraArgs !== undefined) {
        if (!Array.isArray(src.extraArgs)) {
          if (strict) {
            throw configError("workers.opencode.extraArgs", "expected an array of strings");
          }
        } else {
          const cleaned = [];
          for (const item of src.extraArgs) {
            if (typeof item !== "string") {
              if (strict) {
                throw configError("workers.opencode.extraArgs", "expected an array of strings");
              }
              continue;
            }
            const arg = item.trim();
            if (arg) cleaned.push(arg);
          }
          dst.extraArgs = cleaned;
        }
      }

      if (Object.prototype.hasOwnProperty.call(src, "env") && src.env !== undefined) {
        if (!isPlainObject(src.env)) {
          if (strict) {
            throw configError("workers.opencode.env", "expected an object of string values");
          }
        } else {
          const envOut = {};
          for (const [key, value] of Object.entries(src.env)) {
            if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
              envOut[key] = String(value);
            } else if (strict) {
              throw configError(`workers.opencode.env.${key}`, "expected string value");
            }
          }
          dst.env = envOut;
        }
      }
    }
  }

  if (!isPlainObject(out.policy)) out.policy = deepClone(RAW_DEFAULT_CONFIG.policy);
  if (!isPlainObject(out.policy.workers)) out.policy.workers = deepClone(RAW_DEFAULT_CONFIG.policy.workers);
  const policySrc = readObjectField(input, "policy", "policy", strict);
  if (policySrc) {
    const src = policySrc;
    const dst = out.policy;
    dst.globalPrefix = readString(
      src,
      "globalPrefix",
      dst.globalPrefix,
      "policy.globalPrefix",
      { allowEmpty: true, maxLength: MAX_POLICY_PROMPT_CHARS },
      strict
    );
    dst.globalSuffix = readString(
      src,
      "globalSuffix",
      dst.globalSuffix,
      "policy.globalSuffix",
      { allowEmpty: true, maxLength: MAX_POLICY_PROMPT_CHARS },
      strict
    );
    const policyWorkers = readObjectField(src, "workers", "policy.workers", strict);
    if (policyWorkers) {
      for (const name of POLICY_WORKER_NAMES) {
        const wsrc = readObjectField(policyWorkers, name, `policy.workers.${name}`, strict);
        if (!wsrc) continue;
        const wdst = dst.workers[name];
        wdst.enabled = readBool(wsrc, "enabled", wdst.enabled, `policy.workers.${name}.enabled`, strict);
        wdst.role = readString(
          wsrc,
          "role",
          wdst.role,
          `policy.workers.${name}.role`,
          { allowEmpty: true, maxLength: MAX_POLICY_ROLE_CHARS },
          strict
        );
        wdst.promptPrefix = readString(
          wsrc,
          "promptPrefix",
          wdst.promptPrefix,
          `policy.workers.${name}.promptPrefix`,
          { allowEmpty: true, maxLength: MAX_POLICY_PROMPT_CHARS },
          strict
        );
        wdst.promptSuffix = readString(
          wsrc,
          "promptSuffix",
          wdst.promptSuffix,
          `policy.workers.${name}.promptSuffix`,
          { allowEmpty: true, maxLength: MAX_POLICY_PROMPT_CHARS },
          strict
        );
      }
    }
  }

  const output = readObjectField(input, "output", "output", strict);
  if (output) {
    const src = output;
    const dst = out.output;
    dst.compactDefault = readBool(src, "compactDefault", dst.compactDefault, "output.compactDefault", strict);
    dst.tailLimit = readInt(src, "tailLimit", dst.tailLimit, "output.tailLimit", { min: 1, max: 1000000 }, strict);
    dst.verboseTailLimit = readInt(
      src,
      "verboseTailLimit",
      dst.verboseTailLimit,
      "output.verboseTailLimit",
      { min: 1, max: 4000000 },
      strict
    );
  }

  const wake = readObjectField(input, "wake", "wake", strict);
  if (wake) {
    const src = wake;
    const dst = out.wake;
    dst.enabled = readBool(src, "enabled", dst.enabled, "wake.enabled", strict);
    dst.wakeDelayMs = readInt(src, "wakeDelayMs", dst.wakeDelayMs, "wake.wakeDelayMs", { min: 0, max: 3600000 }, strict);
    dst.forceWakeAfterMs = readInt(
      src,
      "forceWakeAfterMs",
      dst.forceWakeAfterMs,
      "wake.forceWakeAfterMs",
      { min: 0, max: 86400000 },
      strict
    );
  }

  const board = readObjectField(input, "board", "board", strict);
  if (board) {
    const src = board;
    const dst = out.board;
    if (Object.prototype.hasOwnProperty.call(src, "gitGuard")) {
      if (src.gitGuard === null) dst.gitGuard = null;
      else if (typeof src.gitGuard === "boolean") dst.gitGuard = src.gitGuard;
      else if (strict) {
        throw configError("board.gitGuard", "expected boolean or null (null = auto)");
      }
    }
    dst.registryPath = readString(
      src,
      "registryPath",
      dst.registryPath,
      "board.registryPath",
      { allowEmpty: true },
      strict
    );
    dst.backupRetentionDays = readInt(
      src,
      "backupRetentionDays",
      dst.backupRetentionDays,
      "board.backupRetentionDays",
      { min: 0, max: 3650 },
      strict
    );
    dst.maxBackups = readInt(src, "maxBackups", dst.maxBackups, "board.maxBackups", { min: 0, max: 1000 }, strict);
    dst.keepDone = readInt(src, "keepDone", dst.keepDone, "board.keepDone", { min: 0, max: 1000 }, strict);
    dst.staleRunningDays = readInt(
      src,
      "staleRunningDays",
      dst.staleRunningDays,
      "board.staleRunningDays",
      { min: 0, max: 3650 },
      strict
    );
  }

  return out;
}

let cache = { file: null, stamp: null, config: null };

function configParseError(file, detail) {
  const err = new Error(`Invalid config file ${file}: ${detail}`);
  err.code = "CONFIG_PARSE_ERROR";
  return err;
}

function parseConfigJson(text, file) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw configParseError(file, "invalid JSON (parse error)");
  }
  if (!isPlainObject(parsed)) {
    throw configParseError(file, "invalid config: expected top-level JSON object");
  }
  return parsed;
}

function corruptConfigBackupPath(file) {
  return `${file}.corrupt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.bak`;
}

function readCurrentConfig(file) {
  let raw;
  try {
    raw = fs.readFileSync(file);
  } catch (err) {
    if (err && err.code === "ENOENT") return deepClone(RAW_DEFAULT_CONFIG);
    throw err;
  }
  let parsed;
  let problem = null;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
    if (!isPlainObject(parsed)) {
      problem = "invalid config: expected top-level JSON object";
    }
  } catch {
    problem = "invalid JSON (parse error)";
  }
  if (problem) {
    const backup = corruptConfigBackupPath(file);
    try {
      fs.copyFileSync(file, backup);
    } catch (backupErr) {
      const err = configParseError(file, `${problem}; failed to back up corrupt file`);
      err.cause = backupErr;
      throw err;
    }
    const err = configParseError(file, problem);
    err.backupPath = backup;
    throw err;
  }
  return normalizeConfig(parsed, RAW_DEFAULT_CONFIG, { strict: false });
}

function sleepSync(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

const CONFIG_LOCK_STALE_MS = 5000;
const CONFIG_LOCK_TIMEOUT_MS = 3000;
const CONFIG_LOCK_POLL_MS = 25;
const CONFIG_RENAME_ATTEMPTS = 5;
const CONFIG_RENAME_BACKOFF_MS = [10, 20, 40, 80];

function newLockToken() {
  return `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${Math.random().toString(36).slice(2, 10)}`;
}

function writeAllSync(fd, text) {
  const buffer = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < buffer.length) {
    const written = fs.writeSync(fd, buffer, offset, buffer.length - offset);
    if (!written) throw new Error("short write");
    offset += written;
  }
}

function readLockToken(lock) {
  try {
    const parsed = JSON.parse(fs.readFileSync(lock, "utf8"));
    if (isPlainObject(parsed) && typeof parsed.token === "string" && parsed.token) {
      return parsed.token;
    }
  } catch {}
  return null;
}

function unlinkLockIfOwned(lock, token) {
  if (!token) return false;
  try {
    if (readLockToken(lock) !== token) return false;
    fs.unlinkSync(lock);
    return true;
  } catch {
    return false;
  }
}

function tryCreateLock(lock, token, payload) {
  let fd = null;
  let created = false;
  try {
    fd = fs.openSync(lock, "wx");
    created = true;
    writeAllSync(fd, payload);
    try {
      fs.fsyncSync(fd);
    } catch {}
    fs.closeSync(fd);
    fd = null;
    return true;
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    if (created) {
      // We created this lock file ourselves (open "wx"); remove our partial
      // write even if the token was not fully flushed.
      try {
        fs.unlinkSync(lock);
      } catch {}
      throw err;
    }
    if (err && err.code === "EEXIST") return false;
    throw err;
  }
}

function reclaimStaleConfigLock(lock, staleMs) {
  const reclaim = `${lock}.reclaim`;
  const reclaimToken = newLockToken();
  let fd = null;
  try {
    fd = fs.openSync(reclaim, "wx");
  } catch (err) {
    if (err && err.code === "EEXIST") {
      try {
        const stat = fs.statSync(reclaim);
        if (Date.now() - stat.mtimeMs > staleMs) {
          // Reclaim mutex left behind by a crashed reclaimer.
          try {
            fs.unlinkSync(reclaim);
          } catch {}
        }
      } catch {}
      return;
    }
    throw err;
  }
  try {
    writeAllSync(
      fd,
      JSON.stringify({ token: reclaimToken, pid: process.pid, acquiredAt: Date.now() })
    );
    try {
      fs.fsyncSync(fd);
    } catch {}
    fs.closeSync(fd);
    fd = null;
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    // We created the reclaim mutex ourselves (open "wx").
    try {
      fs.unlinkSync(reclaim);
    } catch {}
    throw err;
  }
  try {
    let stat;
    try {
      stat = fs.statSync(lock);
    } catch (err) {
      if (err && err.code === "ENOENT") return;
      throw err;
    }
    if (Date.now() - stat.mtimeMs <= staleMs) return;
    // Holding the reclaim mutex, re-check identity and only remove the exact
    // stale lock we observed (never a fresh lock created after the check).
    let before;
    try {
      before = fs.statSync(lock);
    } catch (err) {
      if (err && err.code === "ENOENT") return;
      throw err;
    }
    if (Date.now() - before.mtimeMs <= staleMs) return;
    if (before.mtimeMs !== stat.mtimeMs || before.ino !== stat.ino) return;
    const staleToken = readLockToken(lock);
    if (readLockToken(lock) !== staleToken) return;
    try {
      fs.unlinkSync(lock);
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
  } finally {
    unlinkLockIfOwned(reclaim, reclaimToken);
  }
}

function withConfigLock(file, fn) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  const token = newLockToken();
  const payload = JSON.stringify({ token, pid: process.pid, acquiredAt: Date.now() });
  const started = Date.now();
  let acquired = false;
  while (!acquired) {
    acquired = tryCreateLock(lock, token, payload);
    if (acquired) break;
    try {
      const stat = fs.statSync(lock);
      if (Date.now() - stat.mtimeMs > CONFIG_LOCK_STALE_MS) {
        try {
          reclaimStaleConfigLock(lock, CONFIG_LOCK_STALE_MS);
        } catch {}
        if (!fs.existsSync(lock)) continue;
      }
    } catch (err) {
      if (err && err.code === "ENOENT") continue;
    }
    if (Date.now() - started >= CONFIG_LOCK_TIMEOUT_MS) {
      const timeoutErr = new Error(`config lock timeout: ${file}`);
      timeoutErr.code = "OPERATION_LOCK_TIMEOUT";
      throw timeoutErr;
    }
    sleepSync(CONFIG_LOCK_POLL_MS);
  }
  try {
    return fn();
  } finally {
    // Only release the lock if it still carries our token.
    unlinkLockIfOwned(lock, token);
  }
}

function writeConfigAtomic(file, config) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = `${JSON.stringify(config, null, 2)}\n`;
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  let fd = null;
  let tmpCreated = false;
  try {
    fd = fs.openSync(tmp, "wx");
    tmpCreated = true;
    writeAllSync(fd, text);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    let lastErr = null;
    for (let attempt = 0; attempt < CONFIG_RENAME_ATTEMPTS; attempt += 1) {
      try {
        fs.renameSync(tmp, file);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (attempt < CONFIG_RENAME_ATTEMPTS - 1) {
          sleepSync(CONFIG_RENAME_BACKOFF_MS[attempt] ?? 40);
        }
      }
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    if (tmpCreated) {
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
    throw err;
  }
  // Seed last-known-good from the write that just succeeded: if the file is
  // corrupted externally before the next loadConfig, that call can still fall
  // back to this valid snapshot while saveConfig refuses to overwrite it.
  try {
    const stat = fs.statSync(file);
    cache = {
      file,
      stamp: `${stat.mtimeMs}:${stat.size}:${stat.ctimeMs}:${stat.ino ?? ""}`,
      config: deepClone(config),
    };
  } catch {
    cache = { file: null, stamp: null, config: null };
  }
}

export function loadConfig(env = process.env) {
  const file = resolveConfigPath(env);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    if (err && err.code === "ENOENT") return deepClone(RAW_DEFAULT_CONFIG);
    throw err;
  }
  const stamp = `${stat.mtimeMs}:${stat.size}:${stat.ctimeMs}:${stat.ino ?? ""}`;
  if (cache.file === file && cache.stamp === stamp && cache.config) {
    return deepClone(cache.config);
  }
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return deepClone(RAW_DEFAULT_CONFIG);
    throw err;
  }
  let parsed;
  try {
    parsed = parseConfigJson(text, file);
  } catch (err) {
    // Last-known-good for this same path beats both defaults and crashing.
    if (cache.file === file && cache.config) return deepClone(cache.config);
    throw err;
  }
  const config = normalizeConfig(parsed, RAW_DEFAULT_CONFIG, { strict: false });
  cache = { file, stamp, config };
  return deepClone(config);
}

export function saveConfig(patch = {}, options = {}) {
  if (!isPlainObject(patch)) {
    throw new Error("Invalid config: expected an object");
  }
  const env = options.env || process.env;
  const file = resolveConfigPath(env);
  const clearApiKey = patch.clearApiKey === true || options.clearApiKey === true;
  const incoming = deepClone(patch);
  delete incoming.clearApiKey;

  let saved = null;
  withConfigLock(file, () => {
    const current = readCurrentConfig(file);
    const nextPatch = deepClone(incoming);
    if (isPlainObject(nextPatch.api)) {
      const incomingKey = nextPatch.api.apiKey;
      if (clearApiKey) {
        nextPatch.api.apiKey = "";
      } else if (
        incomingKey === undefined ||
        incomingKey === null ||
        (typeof incomingKey === "string" && incomingKey.trim() === "")
      ) {
        delete nextPatch.api.apiKey;
      }
    } else if (clearApiKey) {
      nextPatch.api = { apiKey: "" };
    }
    const merged = normalizeConfig(nextPatch, current, { strict: true });
    writeConfigAtomic(file, merged);
    saved = merged;
  });
  return deepClone(saved || readCurrentConfig(file));
}

function maskSecret(secret) {
  const value = String(secret || "");
  if (!value) return "";
  if (value.length <= 4) return "••••";
  return `••••${value.slice(-4)}`;
}

export function resolveApiKey(cfg, env = process.env) {
  const api = (cfg && typeof cfg === "object" && cfg.api) || {};
  const stored = typeof api.apiKey === "string" ? api.apiKey.trim() : "";
  if (stored) return stored;
  const sourceEnv = env && typeof env === "object" ? env : {};
  const envName =
    typeof api.apiKeyEnv === "string" && api.apiKeyEnv.trim()
      ? api.apiKeyEnv.trim()
      : "OPENCODE_GO_API_KEY";
  const primary = sourceEnv[envName];
  const primaryText = typeof primary === "string" ? primary.trim() : "";
  if (primaryText) return primaryText;
  const fallback = sourceEnv.OPENCODE_API_KEY;
  return typeof fallback === "string" ? fallback.trim() : "";
}

function normalizeWorkerName(workerName) {
  const key = String(workerName || "").trim().toLowerCase();
  if (key === "gemini") return "gemini-web";
  if (key === "dsh") return "deepseek";
  if (key === "oc") return "opencode";
  return key;
}

/**
 * Resolves the effective behavior policy for one worker (with defaults filled
 * in for legacy configs that have no `policy` section yet).
 */
export function resolveWorkerPolicy(cfg, workerName) {
  const name = normalizeWorkerName(workerName);
  const policy = isPlainObject(cfg?.policy) ? cfg.policy : {};
  const defaultPolicy = RAW_DEFAULT_CONFIG.policy;
  const workers = isPlainObject(policy.workers) ? policy.workers : {};
  const rawWorker = isPlainObject(workers[name]) ? workers[name] : {};
  const fallbackWorker = isPlainObject(defaultPolicy.workers[name])
    ? defaultPolicy.workers[name]
    : { enabled: true, role: "", promptPrefix: "", promptSuffix: "" };
  const text = (value, fallback) =>
    typeof value === "string" ? value.trim() : typeof fallback === "string" ? fallback : "";
  return {
    enabled:
      typeof rawWorker.enabled === "boolean"
        ? rawWorker.enabled
        : fallbackWorker.enabled !== false,
    role: text(rawWorker.role, fallbackWorker.role),
    promptPrefix: text(rawWorker.promptPrefix, fallbackWorker.promptPrefix),
    promptSuffix: text(rawWorker.promptSuffix, fallbackWorker.promptSuffix),
    globalPrefix: text(policy.globalPrefix, defaultPolicy.globalPrefix),
    globalSuffix: text(policy.globalSuffix, defaultPolicy.globalSuffix),
  };
}

/**
 * Wraps a dispatch prompt with global/worker prefixes and suffixes.
 * Order: globalPrefix → worker.promptPrefix → prompt → worker.promptSuffix → globalSuffix.
 * Empty segments are ignored; gemini-web joins with "; " when singleLineHint is on.
 */
export function applyDispatchPolicy(prompt, cfg, workerName) {
  const base = prompt === undefined || prompt === null ? "" : String(prompt);
  const policy = resolveWorkerPolicy(cfg, workerName);
  const hasWrapper = [
    policy.globalPrefix,
    policy.promptPrefix,
    policy.promptSuffix,
    policy.globalSuffix,
  ].some(Boolean);
  if (!hasWrapper) return base;
  const core = base.trim();
  const parts = [
    policy.globalPrefix,
    policy.promptPrefix,
    core,
    policy.promptSuffix,
    policy.globalSuffix,
  ].filter(Boolean);
  const singleLine =
    normalizeWorkerName(workerName) === "gemini-web" &&
    cfg?.workers?.geminiWeb?.singleLineHint === true;
  return parts.join(singleLine ? "; " : "\n\n");
}

/**
 * Returns a safe copy of the config: plaintext `api.apiKey` is ALWAYS removed
 * and replaced with `apiKeyMasked` / `hasApiKey` / `keySource`.
 */
export function maskConfig(cfg, env = process.env) {
  const base = deepClone(isPlainObject(cfg) ? cfg : RAW_DEFAULT_CONFIG);
  if (!isPlainObject(base.api)) base.api = deepClone(RAW_DEFAULT_CONFIG.api);
  const storedKey = typeof base.api.apiKey === "string" ? base.api.apiKey.trim() : "";
  const effectiveKey = storedKey || resolveApiKey(base, env);
  const keySource = storedKey ? "config" : effectiveKey ? "env" : "none";
  delete base.api.apiKey;
  base.api.apiKeyMasked = maskSecret(effectiveKey);
  base.api.hasApiKey = Boolean(effectiveKey);
  base.api.keySource = keySource;
  return base;
}

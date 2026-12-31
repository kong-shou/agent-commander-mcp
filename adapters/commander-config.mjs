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
const POLICY_WORKER_NAMES = ["deepseek", "doubao", "gemini-web", "codex"];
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
      autoAuthorizeBridge: true,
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
    },
  },
  output: {
    compactDefault: true,
    tailLimit: 1200,
    verboseTailLimit: 4000,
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

  if (isPlainObject(input.api)) {
    const api = input.api;
    out.api.enabled = readBool(api, "enabled", out.api.enabled, "api.enabled", strict);
    out.api.provider = readString(api, "provider", out.api.provider, "api.provider", {}, strict);
    out.api.baseUrl = readUrl(api, "baseUrl", out.api.baseUrl, "api.baseUrl", strict);
    out.api.apiKey = readString(api, "apiKey", out.api.apiKey, "api.apiKey", { allowEmpty: true }, strict);
    out.api.apiKeyEnv = readString(api, "apiKeyEnv", out.api.apiKeyEnv, "api.apiKeyEnv", {}, strict);
    out.api.defaultModel = readString(api, "defaultModel", out.api.defaultModel, "api.defaultModel", {}, strict);
    out.api.timeoutMs = readInt(api, "timeoutMs", out.api.timeoutMs, "api.timeoutMs", { min: 1, max: 3600000 }, strict);

    if (isPlainObject(api.roles)) {
      const roles = api.roles;
      if (isPlainObject(roles.scout)) {
        const src = roles.scout;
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
      if (isPlainObject(roles.judge)) {
        const src = roles.judge;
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
      if (isPlainObject(roles.reviewer)) {
        const src = roles.reviewer;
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

  if (isPlainObject(input.workers)) {
    const workers = input.workers;
    if (isPlainObject(workers.deepseek)) {
      const src = workers.deepseek;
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
    if (isPlainObject(workers.doubao)) {
      const src = workers.doubao;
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
    if (isPlainObject(workers.geminiWeb)) {
      const src = workers.geminiWeb;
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
      dst.autoAuthorizeBridge = readBool(
        src,
        "autoAuthorizeBridge",
        dst.autoAuthorizeBridge,
        "workers.geminiWeb.autoAuthorizeBridge",
        strict
      );
    }
  }

  if (!isPlainObject(out.policy)) out.policy = deepClone(RAW_DEFAULT_CONFIG.policy);
  if (!isPlainObject(out.policy.workers)) out.policy.workers = deepClone(RAW_DEFAULT_CONFIG.policy.workers);
  if (isPlainObject(input.policy)) {
    const src = input.policy;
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
    if (isPlainObject(src.workers)) {
      for (const name of POLICY_WORKER_NAMES) {
        if (!isPlainObject(src.workers[name])) continue;
        const wsrc = src.workers[name];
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

  if (isPlainObject(input.output)) {
    const src = input.output;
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

  if (isPlainObject(input.wake)) {
    const src = input.wake;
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

  return out;
}

let cache = { file: null, stamp: null, config: null };

function readCurrentConfig(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (isPlainObject(parsed)) {
      return normalizeConfig(parsed, RAW_DEFAULT_CONFIG, { strict: false });
    }
  } catch {}
  return deepClone(RAW_DEFAULT_CONFIG);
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

function withConfigLock(file, fn) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  const started = Date.now();
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lock, "wx");
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
      try {
        const stat = fs.statSync(lock);
        if (Date.now() - stat.mtimeMs > 5000) {
          fs.unlinkSync(lock);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() - started > 3000) {
        try {
          fs.unlinkSync(lock);
        } catch {}
        continue;
      }
      sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      fs.unlinkSync(lock);
    } catch {}
  }
}

function writeConfigAtomic(file, config) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = `${JSON.stringify(config, null, 2)}\n`;
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, text, "utf8");
    try {
      fs.renameSync(tmp, file);
    } catch {
      fs.writeFileSync(file, text, "utf8");
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw err;
  }
  cache = { file: null, stamp: null, config: null };
}

export function loadConfig(env = process.env) {
  const file = resolveConfigPath(env);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return deepClone(RAW_DEFAULT_CONFIG);
  }
  const stamp = `${stat.mtimeMs}:${stat.size}:${stat.ctimeMs}:${stat.ino ?? ""}`;
  if (cache.file === file && cache.stamp === stamp && cache.config) {
    return deepClone(cache.config);
  }
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    parsed = null;
  }
  const config = normalizeConfig(isPlainObject(parsed) ? parsed : {}, RAW_DEFAULT_CONFIG, { strict: false });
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

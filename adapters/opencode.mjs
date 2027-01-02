import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { loadConfig } from "./commander-config.mjs";
import {
  findRepoRoot,
  boardMdPath,
  boardJsonPath,
  collectBoardDeltas,
  commitBoardDeltas,
} from "./commander-board.mjs";

/**
 * OpenCode CLI worker (route A): local cli-exec adapter for OpenCode 1.x.
 *
 * Verified against OpenCode 1.19.6:
 *   opencode run [message..] --format default|json --model provider/model
 *     --agent <name> --variant <v> --session <id> --continue --fork
 *     --title <t> --file <path> (repeatable) --thinking --dir <path>
 *   opencode models [provider]
 *   opencode agent list                  (name (primary|subagent) + JSON permissions)
 *   opencode session list [--format json] [-n N]
 *   opencode export <sessionID>
 *
 * There is no `opencode abort` subcommand: abort only kills background jobs
 * owned by this adapter process.
 *
 * Windows .cmd/.bat shims are statically resolved to the real executable and
 * the shim's `set "NAME=VALUE"` environment is replicated, so arbitrary prompt
 * bytes (quotes, %, ^, &, |, newlines) never pass through cmd.exe's parser.
 * cmd.exe is only a fallback when the shim cannot be resolved. stdin is always
 * "ignore" so the CLI can never hang waiting for a closed stdin pipe.
 */

export const DEFAULT_OPENCODE_MODEL = "opencode-go/deepseek-v4.1-flash";
export const DEFAULT_OPENCODE_BIN_WIN = "D:\\Tools\\opencode\\opencode.cmd";
export const DEFAULT_OPENCODE_TIMEOUT_MS = 1800000;
export const DEFAULT_OPENCODE_IDLE_TIMEOUT_MS = 300000;
export const DEFAULT_OPENCODE_MAX_TIMEOUT_MS = 3600000;
export const OPENCODE_CONTROL_ACTIONS = [
  "health",
  "models",
  "agents",
  "sessions",
  "session_export",
  "inspect_session",
  "abort",
];

const DEFAULT_CLI_TIMEOUT_MS = 20000;
const MAX_RAW_STDOUT = 1000000;

function str(value) {
  return typeof value === "string" ? value.trim() : "";
}

function positiveNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function firstNonEmpty(...values) {
  for (const value of values) {
    const s = str(value);
    if (s) return s;
  }
  return "";
}

function appendTail(prev, chunk, maxLen = 4000) {
  const next = prev + chunk;
  return next.length > maxLen ? next.slice(-maxLen) : next;
}

function resolveCommand(cmd, platform = process.platform) {
  try {
    const out = execFileSync(platform === "win32" ? "where.exe" : "which", [cmd], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const list = out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (platform === "win32") {
      return (
        list.find((p) => /\.exe$/i.test(p)) ||
        list.find((p) => /\.(cmd|bat)$/i.test(p)) ||
        list.find((p) => /\.ps1$/i.test(p)) ||
        list[0] ||
        null
      );
    }
    return list[0] || null;
  } catch {
    return null;
  }
}

/** Binary precedence: OPENCODE_BIN → config.workers.opencode.bin → PATH → Windows fallback. */
export function resolveOpencodeBinary(opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const config = opts.config || {};
  const resolveFn = typeof opts.resolveCommand === "function" ? opts.resolveCommand : resolveCommand;
  const exists = typeof opts.existsSync === "function" ? opts.existsSync : fs.existsSync;

  const envBin = str(env.OPENCODE_BIN);
  if (envBin) return envBin;

  const cfgBin = str(config?.workers?.opencode?.bin);
  if (cfgBin) return cfgBin;

  let found = null;
  try {
    found = resolveFn("opencode", platform);
  } catch {
    found = null;
  }
  if (typeof found === "string" && found.trim()) return found.trim();

  if (platform === "win32") {
    try {
      if (exists(DEFAULT_OPENCODE_BIN_WIN)) return DEFAULT_OPENCODE_BIN_WIN;
    } catch {}
  }
  return null;
}

/** "provider/model" shorthand or provider + model → provider/model; default ds flash. */
export function resolveOpencodeModel(args = {}, config = {}) {
  const cfgModel =
    str(config?.workers?.opencode?.defaultModel) ||
    str(config?.workers?.opencode?.model) ||
    DEFAULT_OPENCODE_MODEL;
  const provider = str(args.provider);
  const model = str(args.model);
  if (model) {
    if (model.includes("/")) return model;
    if (provider) return `${provider}/${model}`;
    const slash = cfgModel.indexOf("/");
    const defaultProvider = slash > 0 ? cfgModel.slice(0, slash) : "opencode-go";
    return `${defaultProvider}/${model}`;
  }
  if (provider) {
    const slash = cfgModel.indexOf("/");
    const modelId = slash > 0 ? cfgModel.slice(slash + 1) : cfgModel;
    return `${provider}/${modelId}`;
  }
  return cfgModel;
}

export function normalizeOpencodeFormat(format, config = {}) {
  const raw =
    str(format) ||
    str(config?.workers?.opencode?.defaultFormat) ||
    str(config?.workers?.opencode?.format) ||
    "json";
  const lower = raw.toLowerCase();
  if (lower === "json") return "json";
  if (lower === "raw" || lower === "default" || lower === "text" || lower === "plain") return "raw";
  return "json";
}

function normalizeFiles(files) {
  if (typeof files === "string") {
    const f = files.trim();
    return f ? [f] : [];
  }
  if (!Array.isArray(files)) return [];
  return files.map((f) => (typeof f === "string" ? f.trim() : "")).filter(Boolean);
}

/** Full argv (without command): ["run", ...options, "--", prompt]. Only real 1.19.6 flags. */
export function buildOpencodeArgs(args = {}, config = {}) {
  const argv = ["run"];
  const format = normalizeOpencodeFormat(args.format, config);
  argv.push("--format", format === "json" ? "json" : "default");
  const model = resolveOpencodeModel(args, config);
  if (model) argv.push("--model", model);

  const variant = firstNonEmpty(
    args.variant,
    args.reasoningEffort,
    config?.workers?.opencode?.variant,
    config?.workers?.opencode?.reasoningEffort
  );
  if (variant) argv.push("--variant", variant);

  const agent = firstNonEmpty(
    args.agent,
    args.agentPreset,
    config?.workers?.opencode?.defaultAgent,
    config?.workers?.opencode?.agent
  );
  if (agent) argv.push("--agent", agent);

  const sessionId = str(args.sessionId);
  const continueLast = args.continueLast === true || args.continue === true;
  const fork = args.fork === true;
  if (sessionId) argv.push("--session", sessionId);
  // CLI requires --continue or --session whenever --fork is given.
  if (continueLast || (fork && !sessionId)) argv.push("--continue");
  if (fork) argv.push("--fork");

  const title = str(args.title);
  if (title) argv.push("--title", title);

  for (const file of normalizeFiles(args.files)) argv.push("--file", file);
  if (args.thinking === true) argv.push("--thinking");
  const extraArgs = Array.isArray(config?.workers?.opencode?.extraArgs)
    ? config.workers.opencode.extraArgs
    : [];
  for (const extra of extraArgs) {
    if (typeof extra === "string" && extra.trim()) argv.push(extra.trim());
  }

  const prompt = typeof args.prompt === "string" ? args.prompt : "";
  argv.push("--", prompt);
  return argv;
}

function cmdShimUnsafe(arg) {
  const e = new Error("Unsafe argument: control characters unsupported by cmd.exe fallback");
  e.code = "UNSAFE_CMD_ARGUMENT";
  return e;
}

/** Quote one argument for the cmd.exe fallback path. Direct exe spawn needs none. */
export function quoteCmdArg(arg) {
  const text = String(arg);
  if (/[\0\r\n]/.test(text)) throw cmdShimUnsafe(text);
  let out = text.replace(/(\\*)"/g, (m, bs) => `${bs}${bs}\\"`);
  out = out.replace(/(\\+)$/, "$1$1");
  return `"${out}"`;
}

function expandCmdValue(value, lookup) {
  // Expand %NAME% from the merged (case-insensitive) lookup. Unknown variables
  // keep their %NAME% token so callers can detect and skip them.
  return String(value).replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, name) => {
    const key = name.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(lookup, key)) return lookup[key];
    if (key === "dp0") return lookup.dp0 || "";
    return m;
  });
}

function isResolvablePath(candidate) {
  return (
    typeof candidate === "string" &&
    candidate.length > 0 &&
    !/%[A-Za-z_][A-Za-z0-9_]*%/.test(candidate) &&
    !/%~/.test(candidate)
  );
}

/**
 * Statically resolve a Windows .cmd/.bat shim to the real executable plus the
 * shim's `set "NAME=VALUE"` environment. Returns
 *   { resolved:true, command, prefixArgs, env, chain }
 * or { resolved:false, reason }.
 */
export function resolveWindowsCmdShim(bin, opts = {}) {
  const readFileSync = typeof opts.readFileSync === "function" ? opts.readFileSync : (p, enc) => fs.readFileSync(p, enc || "utf8");
  const existsSync = typeof opts.existsSync === "function" ? opts.existsSync : fs.existsSync;
  const depth = Number.isInteger(opts.depth) ? opts.depth : 0;
  const visited = opts.visited instanceof Set ? opts.visited : new Set();
  const win = path.win32;
  const shimPath = String(bin || "");
  if (!shimPath) return { resolved: false, reason: "empty_path" };
  if (!/\.(cmd|bat)$/i.test(shimPath)) return { resolved: false, reason: "not_cmd_shim" };
  if (depth > 5) return { resolved: false, reason: "max_depth" };
  const loopKey = shimPath.toLowerCase();
  if (visited.has(loopKey)) return { resolved: false, reason: "cycle" };
  visited.add(loopKey);

  let text;
  try {
    if (!existsSync(shimPath)) return { resolved: false, reason: "not_found" };
    text = readFileSync(shimPath, "utf8");
  } catch {
    return { resolved: false, reason: "read_failed" };
  }
  if (typeof text !== "string") return { resolved: false, reason: "read_failed" };

  const dir = win.dirname(shimPath);
  const vars = {};
  const env = {};
  const lookup = {};
  for (const [k, v] of Object.entries(opts.env || {})) {
    if (v !== undefined && v !== null) lookup[String(k).toLowerCase()] = String(v);
  }
  const candidates = [];
  const lines = text.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^@?echo\b/i.test(line) || /^rem\b/i.test(line) || /^::/.test(line)) continue;

    // set "NAME=VALUE"  |  SET NAME=VALUE  |  set NAME=VALUE  |  SET dp0=%~dp0
    const setMatch = line.match(/^(?:@?set\s+)(?:"([A-Za-z_][A-Za-z0-9_]*)=([^"]*)"|([A-Za-z_][A-Za-z0-9_]*)=(.*))$/i);
    if (setMatch) {
      const name = setMatch[1] || setMatch[3];
      let value = setMatch[2] !== undefined ? setMatch[2] : setMatch[4] || "";
      value = value.trim();
      const lower = name.toLowerCase();
      if (lower === "dp0") {
        vars.dp0 = dir + "\\";
        lookup.dp0 = vars.dp0;
        continue;
      }
      if (lower === "errorlevel" || lower === "path") continue;
      if (/%[A-Za-z_][A-Za-z0-9_]*%/.test(value) || /%~/.test(value)) {
        value = value.replace(/%~dp0/gi, dir + "\\");
        value = expandCmdValue(value, lookup);
      }
      // Skip values that still contain unresolved %VAR% tokens.
      if (/%[A-Za-z_][A-Za-z0-9_]*%/.test(value) || /%~/.test(value)) continue;
      const exportable =
        lower === "temp" ||
        lower === "tmp" ||
        lower === "bun_install_cache_dir" ||
        lower.startsWith("xdg_") ||
        lower.startsWith("opencode_");
      if (exportable) env[name] = value;
      lookup[lower] = value;
      continue;
    }

    // Quoted path targets: call "C:\...\x.cmd" %* / "%dp0%\...\x.exe" %*
    const quoted = [];
    const re = /"([^"]+)"/g;
    let m;
    while ((m = re.exec(line)) !== null) quoted.push(m[1]);
    for (const q of quoted) {
      let sub = q.replace(/%~dp0/gi, dir + "\\");
      if (/%[A-Za-z_][A-Za-z0-9_]*%/.test(sub)) sub = expandCmdValue(sub, lookup);
      if (!isResolvablePath(sub)) continue;
      if (/\.(exe|cmd|bat|js|mjs|cjs)$/i.test(sub)) {
        let normalized;
        try {
          normalized = win.normalize(sub);
        } catch {
          normalized = sub;
        }
        candidates.push(normalized);
      }
    }
  }

  // Prefer the executable/call target that appears in an invocation line over
  // incidental quoted paths (e.g. a comment).
  let target = null;
  for (const candidate of candidates) {
    if (target === null) target = candidate;
    if (/\.(exe|js|mjs|cjs)$/i.test(candidate)) {
      target = candidate;
      break;
    }
  }
  if (!target) return { resolved: false, reason: "no_target" };

  if (/\.(cmd|bat)$/i.test(target)) {
    const inner = resolveWindowsCmdShim(target, {
      readFileSync,
      existsSync,
      env: opts.env || {},
      depth: depth + 1,
      visited,
    });
    if (!inner.resolved) return { resolved: false, reason: inner.reason || "inner_unresolved" };
    return {
      resolved: true,
      command: inner.command,
      prefixArgs: inner.prefixArgs || [],
      env: { ...env, ...(inner.env || {}) },
      chain: [shimPath, ...(inner.chain || [])],
    };
  }
  try {
    if (!existsSync(target)) return { resolved: false, reason: "target_not_found" };
  } catch {
    return { resolved: false, reason: "target_not_found" };
  }
  if (/\.(js|mjs|cjs)$/i.test(target)) {
    return {
      resolved: true,
      command: (opts.env && opts.env.OPENCODE_NODE) || "node",
      prefixArgs: [target],
      env,
      chain: [shimPath],
    };
  }
  if (/\.exe$/i.test(target)) {
    return {
      resolved: true,
      command: target,
      prefixArgs: [],
      env,
      chain: [shimPath],
    };
  }
  return { resolved: false, reason: "unsupported_target" };
}

function applyDefaultEnv(baseEnv, config) {
  const env = { ...(baseEnv || {}) };
  if (env.OPENCODE_DISABLE_MODELS_FETCH === undefined) env.OPENCODE_DISABLE_MODELS_FETCH = "1";
  if (env.OPENCODE_DISABLE_AUTOUPDATE === undefined) env.OPENCODE_DISABLE_AUTOUPDATE = "1";
  const cfgEnv = config?.workers?.opencode?.env;
  if (cfgEnv && typeof cfgEnv === "object" && !Array.isArray(cfgEnv)) {
    for (const [k, v] of Object.entries(cfgEnv)) {
      if (env[k] === undefined && v !== undefined && v !== null) env[k] = String(v);
    }
  }
  return env;
}

/* -------------------------------------------------------------------------- */
/* Shared battle board injection (native OPENCODE_CONFIG_CONTENT overlay)     */
/* -------------------------------------------------------------------------- */

const BOARD_DELTA_DIRNAME = "agent-commander-opencode";
const NOOP_BOARD_COMMIT = () => ({ ok: true, committed: false, marked: 0, repos: [] });

function normBoardPathKey(p) {
  const s = String(p || "").replace(/\\/g, "/");
  return process.platform === "win32" ? s.toLowerCase() : s;
}

function boardDeltaFilePath(repoRoot, worker, tmpDir) {
  const key = normBoardPathKey(path.resolve(repoRoot)).replace(/\/+$/, "");
  const hash = crypto.createHash("sha1").update(key).digest("hex").slice(0, 12);
  const safeWorker = (String(worker || "opencode").replace(/[^A-Za-z0-9._-]/g, "_") || "opencode").slice(0, 40);
  const base = (typeof tmpDir === "string" && tmpDir.trim() ? tmpDir.trim() : os.tmpdir());
  return path.join(base, BOARD_DELTA_DIRNAME, `${hash}-${safeWorker}.md`);
}

function removeFileQuietly(file) {
  if (!file) return;
  try {
    fs.unlinkSync(file);
  } catch {
    // Best-effort cleanup only.
  }
}

function writeFileQuietly(file, text) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, text, "utf8");
      fs.renameSync(tmp, file);
    } catch {
      removeFileQuietly(tmp);
      fs.writeFileSync(file, text, "utf8");
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Prepare OpenCode-native battle-board injection for one dispatch.
 *
 * Returns an object that is always safe to inspect:
 *   { enabled, reason?, fallbackText?, repoRoot, worker, boardPath, deltaPath,
 *     deltaText, overlay?, env?, deltaResult, commit }
 *
 * - No git repo / no `.commander/board.json` → `{ enabled:false, reason:"no_board" }`,
 *   input env untouched.
 * - Board with changes → delta rendered to a file under the OS temp dir (never
 *   inside the repo) and listed in the `instructions` overlay; `commit()` marks
 *   messages read + persists claim/alert seen-state after successful delivery.
 * - Existing invalid `OPENCODE_CONFIG_CONTENT` → env is left untouched and the
 *   delta text is returned as `fallbackText` for prompt injection.
 * - `mode: "prompt"` forces prompt fallback; `mode: "off"` disables entirely.
 * - Never mutates `env` / `process.env`.
 */
export function prepareOpencodeBoardInjection(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const cwd = str(opts.cwd) || process.cwd();
  const worker = str(opts.worker) || "opencode";
  const env = opts.env && typeof opts.env === "object" ? opts.env : process.env;
  const mode = str(opts.mode).toLowerCase() || "config";
  const empty = (extra = {}) => ({
    enabled: false,
    repoRoot: null,
    worker,
    boardPath: null,
    deltaPath: null,
    deltaText: "",
    deltaResult: null,
    commit: NOOP_BOARD_COMMIT,
    ...extra,
  });
  if (mode === "off" || mode === "disabled") return empty({ reason: "disabled" });
  if (opts.dryRun === true) return empty({ reason: "dry_run" });

  let repoRoot = null;
  try {
    repoRoot = findRepoRoot(cwd);
  } catch {
    repoRoot = null;
  }
  if (!repoRoot) return empty({ reason: "no_board" });
  let hasBoard = false;
  try {
    hasBoard = fs.existsSync(boardJsonPath(repoRoot));
  } catch {
    hasBoard = false;
  }
  if (!hasBoard) return empty({ repoRoot, reason: "no_board" });

  const boardPath = boardMdPath(repoRoot);
  const deltaPath = boardDeltaFilePath(repoRoot, worker, opts.tmpDir);
  const boardOpts = opts.boardOpts && typeof opts.boardOpts === "object" ? opts.boardOpts : {};

  let deltaResult = null;
  try {
    deltaResult = collectBoardDeltas({ ...boardOpts, repoRoot, worker, commit: false });
  } catch {
    deltaResult = null;
  }
  if (!deltaResult || typeof deltaResult !== "object") {
    return empty({ repoRoot, boardPath, deltaPath: null, reason: "board_error" });
  }
  const deltaText =
    deltaResult.changed === true && typeof deltaResult.text === "string" ? deltaResult.text : "";

  const commit = () => {
    if (deltaResult.changed !== true || !deltaText) return NOOP_BOARD_COMMIT();
    try {
      return commitBoardDeltas(deltaResult, boardOpts);
    } catch {
      return { ok: false, committed: false, marked: 0, repos: [] };
    }
  };
  const base = {
    repoRoot,
    worker,
    boardPath,
    deltaPath: null,
    deltaText,
    deltaResult,
    commit,
  };

  // Forced prompt fallback (or optional dry run): never write files, never touch env.
  if (mode === "prompt") {
    removeFileQuietly(deltaPath);
    return { enabled: false, reason: "prompt_mode", fallbackText: deltaText, ...base };
  }
  if (opts.dryRun === true) {
    return { enabled: false, reason: "dry_run", fallbackText: deltaText, ...base };
  }

  // Validate any inherited overlay BEFORE touching the filesystem / env.
  let existing = null;
  const rawExisting = env ? env.OPENCODE_CONFIG_CONTENT : undefined;
  if (rawExisting !== undefined && rawExisting !== null) {
    const textExisting = String(rawExisting).trim();
    if (textExisting !== "") {
      let parsed;
      try {
        parsed = JSON.parse(textExisting);
      } catch {
        parsed = undefined;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {
          enabled: false,
          reason: "existing_config_invalid",
          fallbackText: deltaText,
          ...base,
        };
      }
      existing = parsed;
    }
  }

  // Delta file lives outside the repo (OS temp dir) so git status stays clean.
  let writtenDeltaPath = null;
  if (deltaText) {
    if (!writeFileQuietly(deltaPath, deltaText)) {
      return {
        enabled: false,
        reason: "delta_write_failed",
        fallbackText: deltaText,
        ...base,
      };
    }
    writtenDeltaPath = deltaPath;
  } else {
    // No new delta: remove any stale file for this repo/worker so it is not re-read.
    removeFileQuietly(deltaPath);
  }

  const existingInstructions =
    existing && Array.isArray(existing.instructions)
      ? existing.instructions.filter((item) => typeof item === "string" && item.trim())
      : [];
  const mergedInstructions = [];
  const seen = new Set();
  for (const item of [...existingInstructions, boardPath, ...(writtenDeltaPath ? [writtenDeltaPath] : [])]) {
    const key = normBoardPathKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    mergedInstructions.push(item);
  }
  const overlay = { ...(existing || {}), instructions: mergedInstructions };
  const newEnv = { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(overlay) };

  return {
    enabled: true,
    ...base,
    deltaPath: writtenDeltaPath,
    overlay,
    env: newEnv,
  };
}

/** Spawn spec with stdin isolated ("ignore") and Windows shim handling. */
export function buildOpencodeSpawnSpec(bin, argv, opts = {}) {
  const platform = opts.platform || process.platform;
  const cwd = opts.cwd || process.cwd();
  const config = opts.config || {};
  const env = applyDefaultEnv(opts.env || process.env, config);
  const fsImpl = opts.fs && typeof opts.fs === "object" ? opts.fs : null;
  const readFileFn =
    typeof opts.readFileSync === "function"
      ? opts.readFileSync
      : fsImpl && typeof fsImpl.readFileSync === "function"
        ? fsImpl.readFileSync
        : undefined;
  const existsFn =
    typeof opts.existsSync === "function"
      ? opts.existsSync
      : fsImpl && typeof fsImpl.existsSync === "function"
        ? fsImpl.existsSync
        : undefined;

  if (platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    const shim = resolveWindowsCmdShim(bin, {
      readFileSync: readFileFn,
      existsSync: existsFn,
      env,
    });
    if (shim.resolved) {
      const options = {
        cwd,
        env: { ...env, ...(shim.env || {}) },
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
      };
      return {
        command: shim.command,
        args: [...(shim.prefixArgs || []), ...argv],
        options,
        resolvedVia: "shim",
        shimChain: shim.chain || [bin],
      };
    }
    const comSpec = env.ComSpec || env.COMSPEC || "cmd.exe";
    const quoted = argv.map((a) => quoteCmdArg(a)).join(" ");
    return {
      command: comSpec,
      args: ["/d", "/s", "/c", `""${bin}" ${quoted}"`],
      options: {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        windowsVerbatimArguments: true,
      },
      resolvedVia: "cmd-fallback",
      shimReason: shim.reason || "unresolved",
    };
  }

  return {
    command: bin,
    args: [...argv],
    options: {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    },
    resolvedVia: "direct",
  };
}

function emptyParsed() {
  return {
    sessionId: null,
    reply: "",
    textParts: [],
    usage: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    cost: 0,
    tools: [],
    events: 0,
    errors: [],
    nonJson: [],
  };
}

/** Parse `opencode run --format json` NDJSON output; never throws. */
export function parseOpencodeJsonEvents(stdout) {
  const result = emptyParsed();
  if (typeof stdout !== "string" || !stdout) return result;
  const groups = new Map();
  let lastGroup = null;
  const addText = (key, text) => {
    const groupKey = key || "__no_message_id__";
    let group = groups.get(groupKey);
    if (!group) {
      group = { key: key || null, texts: [] };
      groups.set(groupKey, group);
    }
    group.texts.push(text);
    lastGroup = group;
  };

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      result.nonJson.push(rawLine);
      continue;
    }
    if (!ev || typeof ev !== "object" || Array.isArray(ev)) {
      result.nonJson.push(rawLine);
      continue;
    }
    result.events += 1;
    if (typeof ev.sessionID === "string" && ev.sessionID) result.sessionId = ev.sessionID;
    const part = ev.part && typeof ev.part === "object" ? ev.part : {};
    const type = typeof ev.type === "string" ? ev.type : "";

    if (type === "text" || (part.type === "text" && type !== "tool" && !/^tool/i.test(type))) {
      const text = typeof part.text === "string" ? part.text : typeof ev.text === "string" ? ev.text : "";
      if (text !== "") {
        addText(
          typeof part.messageID === "string" && part.messageID
            ? part.messageID
            : typeof ev.messageID === "string" && ev.messageID
              ? ev.messageID
              : null,
          text
        );
        result.textParts.push(text);
      }
    }

    if (type === "step_finish" || part.type === "step-finish") {
      const tokens = part.tokens && typeof part.tokens === "object" ? part.tokens : ev.tokens;
      if (tokens && typeof tokens === "object") {
        const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
        const input = n(tokens.input);
        const output = n(tokens.output);
        const reasoning = n(tokens.reasoning);
        const cacheRead = n(tokens.cache && tokens.cache.read);
        const cacheWrite = n(tokens.cache && tokens.cache.write);
        result.usage.input += input;
        result.usage.output += output;
        result.usage.reasoning += reasoning;
        result.usage.cacheRead += cacheRead;
        result.usage.cacheWrite += cacheWrite;
        result.usage.total += Number.isFinite(Number(tokens.total))
          ? Number(tokens.total)
          : input + output + reasoning;
      }
      const cost = Number(part.cost !== undefined ? part.cost : ev.cost);
      if (Number.isFinite(cost)) result.cost += cost;
    }

    const isToolEvent = /^tool/i.test(type) || /^tool/i.test(String(part.type || ""));
    if (isToolEvent) {
      const state = part.state && typeof part.state === "object" ? part.state : {};
      const input = state.input && typeof state.input === "object" ? state.input : part.input || {};
      const name = firstNonEmpty(part.tool, part.name, ev.tool, ev.name);
      const status = firstNonEmpty(state.status, part.status, ev.status);
      const summaryCandidate = [state.title, input.description, input.command, input.filePath, part.summary].find(
        (v) => typeof v === "string" && v.trim()
      );
      let summary = typeof summaryCandidate === "string" ? summaryCandidate.trim() : "";
      if (summary.length > 200) summary = summary.slice(0, 200);
      const callId = firstNonEmpty(part.callID, part.callId, part.toolCallId, part.id, ev.callID);
      if (callId) {
        const existing = result.tools.find((t) => t && t._callId === callId);
        if (existing) {
          existing.name = name || existing.name;
          existing.status = status || existing.status;
          existing.summary = summary || existing.summary;
          continue;
        }
      }
      if (name || summary) {
        const entry = { name, status, summary };
        if (callId) Object.defineProperty(entry, "_callId", { value: callId, enumerable: false });
        result.tools.push(entry);
      }
    }

    if (type === "error" || ev.error) {
      const err = ev.error;
      let message = "";
      if (typeof err === "string") message = err;
      else if (err && typeof err === "object") {
        message = firstNonEmpty(err.data && err.data.message, err.message, err.name);
        if (!message) {
          try {
            message = JSON.stringify(err);
          } catch {
            message = "error";
          }
        }
      }
      if (!message) message = firstNonEmpty(ev.message);
      if (message) result.errors.push(message);
    }
  }

  if (lastGroup) result.reply = lastGroup.texts.join("\n");
  return result;
}

export function createOpencodeAdapter(deps = {}) {
  const platform = deps.platform || process.platform;
  const baseEnv = deps.env || process.env;
  const spawnImpl = deps.spawn || spawn;
  const resolveFn = typeof deps.resolveCommand === "function" ? deps.resolveCommand : resolveCommand;
  const existsSync = typeof deps.existsSync === "function" ? deps.existsSync : fs.existsSync;
  const readFileSync = typeof deps.readFileSync === "function" ? deps.readFileSync : fs.readFileSync;
  const statSync = typeof deps.statSync === "function" ? deps.statSync : fs.statSync;
  const nowFn = typeof deps.now === "function" ? deps.now : () => new Date();
  const setTimer = typeof deps.setTimeout === "function" ? deps.setTimeout : setTimeout;
  const clearTimer = typeof deps.clearTimeout === "function" ? deps.clearTimeout : clearTimeout;

  const getConfig =
    typeof deps.getConfig === "function"
      ? deps.getConfig
      : () => {
          try {
            return loadConfig();
          } catch {
            return {};
          }
        };
  const currentConfig = () => {
    try {
      return getConfig() || {};
    } catch {
      return {};
    }
  };
  const currentEnv = () => (typeof baseEnv === "function" ? baseEnv() : baseEnv);
  const findBinary =
    typeof deps.findBinary === "function"
      ? () => deps.findBinary()
      : () =>
          resolveOpencodeBinary({
            env: currentEnv(),
            platform,
            config: currentConfig(),
            resolveCommand: resolveFn,
            existsSync,
          });

  const jobs = new Map();
  let lastJobId = null;
  let seq = 1;
  let versionCache = null;

  const nowMs = () => {
    const value = nowFn();
    if (value instanceof Date) return value.getTime();
    const n = Number(value);
    return Number.isFinite(n) ? n : Date.now();
  };

  const isoNow = () => {
    const value = nowFn();
    if (value instanceof Date) return value.toISOString();
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
  };

  function killChildTree(child) {
    if (!child) return;
    try {
      if (typeof deps.killTree === "function") {
        deps.killTree(child.pid, child);
        return;
      }
    } catch {}
    try {
      if (typeof child.kill === "function") child.kill("SIGTERM");
    } catch {}
  }

  function abortJob(job) {
    if (!job || job.state !== "running") return false;
    job.aborted = true;
    job.state = "aborted";
    job.finishedAt = isoNow();
    if (job.timer) {
      try {
        clearTimer(job.timer);
      } catch {}
      job.timer = null;
    }
    killChildTree(job.child);
    return true;
  }

  function findJob(args = {}) {
    if (args.jobId !== undefined && args.jobId !== null && String(args.jobId).trim()) {
      const job = jobs.get(String(args.jobId).trim());
      if (job) return job;
    }
    if (args.sessionId !== undefined && args.sessionId !== null && String(args.sessionId).trim()) {
      const sid = String(args.sessionId).trim();
      for (const job of jobs.values()) {
        if (job.sessionId === sid || (job.parsed && job.parsed.sessionId === sid)) return job;
      }
    }
    return null;
  }

  async function defaultRunCli(bin, argv, opts = {}) {
    const cfg = currentConfig();
    let spec;
    try {
      spec = buildOpencodeSpawnSpec(bin, argv, {
        platform,
        env: currentEnv(),
        cwd: opts.cwd || process.cwd(),
        config: cfg,
        readFileSync,
        existsSync,
      });
    } catch (err) {
      return {
        ok: false,
        code: null,
        signal: null,
        stdout: "",
        stderr: String(err && err.message ? err.message : err),
        timedOut: false,
      };
    }
    const timeoutMs = positiveNumber(opts.timeoutMs) || positiveNumber(deps.cliTimeoutMs) || DEFAULT_CLI_TIMEOUT_MS;
    return await new Promise((resolve) => {
      let child;
      try {
        child = spawnImpl(spec.command, spec.args, spec.options);
      } catch (err) {
        resolve({
          ok: false,
          code: null,
          signal: null,
          stdout: "",
          stderr: String(err && err.message ? err.message : err),
          timedOut: false,
        });
        return;
      }
      let stdout = "";
      let stderr = "";
      let settled = false;
      let timer = null;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        if (timer) {
          try {
            clearTimer(timer);
          } catch {}
        }
        resolve(res);
      };
      if (child.stdout && typeof child.stdout.on === "function") {
        child.stdout.on("data", (buf) => {
          stdout = appendTail(stdout, String(buf), 500000);
        });
      }
      if (child.stderr && typeof child.stderr.on === "function") {
        child.stderr.on("data", (buf) => {
          stderr = appendTail(stderr, String(buf), 100000);
        });
      }
      if (typeof child.on === "function") {
        child.on("error", (err) => {
          finish({
            ok: false,
            code: null,
            signal: null,
            stdout,
            stderr: appendTail(stderr, String(err && err.message ? err.message : err), 100000),
            timedOut: false,
          });
        });
        child.on("close", (code, signal) => {
          finish({ ok: code === 0, code: code ?? null, signal: signal || null, stdout, stderr, timedOut: false });
        });
      }
      timer = setTimer(() => {
        killChildTree(child);
        finish({ ok: false, code: null, signal: null, stdout, stderr, timedOut: true });
      }, timeoutMs);
      if (timer && typeof timer.unref === "function") timer.unref();
    });
  }

  const runCli = typeof deps.runCli === "function" ? deps.runCli : defaultRunCli;

  function emitTextOfMessage(message) {
    if (!message || typeof message !== "object") return "";
    const parts = Array.isArray(message.parts) ? message.parts : [];
    return parts
      .filter((p) => p && p.type === "text" && typeof p.text === "string" && p.text)
      .map((p) => p.text)
      .join("\n");
  }

  function parseJsonBlock(text) {
    if (typeof text !== "string") return null;
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      return null;
    }
  }

  function parseJsonArrayBlock(text) {
    if (typeof text !== "string") return null;
    const start = text.indexOf("[");
    const end = text.lastIndexOf("]");
    if (start < 0 || end <= start) return null;
    try {
      const parsed = JSON.parse(text.slice(start, end + 1));
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  function limitOrDefault(limitArg, fallback, max = 500) {
    const n = Number(limitArg);
    if (Number.isFinite(n) && n > 0) return Math.min(max, Math.floor(n));
    return fallback;
  }

  const adapter = {
    name: "opencode",
    kind: "cli-exec",
    mode: "cli-exec",

    describe() {
      const cfg = currentConfig();
      const bin = findBinary();
      let running = 0;
      for (const job of jobs.values()) if (job.state === "running") running += 1;
      return {
        worker: "opencode",
        kind: "cli-exec",
        mode: "cli-exec",
        available: Boolean(bin),
        binary: bin,
        defaultModel: resolveOpencodeModel({}, cfg),
        note: bin
          ? "Uses `opencode run --format json` in background jobs."
          : "Not installed in PATH yet. Install OpenCode CLI or set OPENCODE_BIN / workers.opencode.bin to activate.",
        activeJobs: running,
      };
    },

    async send(args = {}) {
      const cfg = currentConfig();
      const bin = findBinary();
      if (!bin) return { worker: "opencode", ok: false, reason: "opencode_not_installed" };
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      if (!prompt) return { worker: "opencode", ok: false, reason: "empty_prompt" };

      const cwd = firstNonEmpty(args.cwd, args.workspacePath, args.workspace) || process.cwd();
      let cwdStat = null;
      try {
        cwdStat = statSync(cwd);
      } catch {
        cwdStat = null;
      }
      if (!cwdStat || (typeof cwdStat.isDirectory === "function" && !cwdStat.isDirectory())) {
        return { worker: "opencode", ok: false, reason: "cwd_not_found", cwd };
      }

      const dispatchEnv = args.env && typeof args.env === "object" ? args.env : currentEnv();
      const boardModeRaw = cfg?.workers?.opencode?.boardInjection;
      const boardMode =
        boardModeRaw === false
          ? "off"
          : typeof boardModeRaw === "string"
            ? boardModeRaw.trim().toLowerCase()
            : "";
      let boardInjection;
      try {
        if (args.dryRun === true) {
          boardInjection = {
            enabled: false,
            reason: "dry_run",
            repoRoot: null,
            worker: "opencode",
            boardPath: null,
            deltaPath: null,
            deltaText: "",
            deltaResult: null,
            commit: () => ({ ok: true, committed: false, marked: 0, repos: [] }),
          };
        } else {
          const prepareBoard =
            typeof deps.prepareBoardInjection === "function" ? deps.prepareBoardInjection : prepareOpencodeBoardInjection;
          const boardWorker = firstNonEmpty(
            args.boardWorker,
            dispatchEnv && dispatchEnv.COMMANDER_BOARD_WORKER,
            process.env.COMMANDER_BOARD_WORKER,
            "opencode"
          );
          boardInjection = prepareBoard({
            cwd,
            worker: boardWorker,
            env: dispatchEnv,
            config: cfg,
            tmpDir: args.boardTmpDir,
            mode: boardMode || "config",
            boardOpts: {
              env: dispatchEnv,
              ...(cfg?.board?.registryPath ? { registryPath: cfg.board.registryPath } : {}),
            },
          });
        }
      } catch {
        boardInjection = {
          enabled: false,
          reason: "board_error",
          repoRoot: null,
          worker: "opencode",
          boardPath: null,
          deltaPath: null,
          deltaText: "",
          deltaResult: null,
          commit: () => ({ ok: true, committed: false, marked: 0, repos: [] }),
        };
      }
      if (!boardInjection || typeof boardInjection !== "object") {
        boardInjection = {
          enabled: false,
          reason: "board_error",
          deltaResult: null,
          commit: () => ({ ok: true, committed: false, marked: 0, repos: [] }),
        };
      }
      const boardFallbackText =
        typeof boardInjection.fallbackText === "string" ? boardInjection.fallbackText : "";
      const effectivePrompt = boardFallbackText ? `${prompt}\n\n${boardFallbackText}` : prompt;

      const model = resolveOpencodeModel(args, cfg);
      const format = normalizeOpencodeFormat(args.format, cfg);
      const agent = firstNonEmpty(args.agent, args.agentPreset, cfg?.workers?.opencode?.defaultAgent);
      const timeoutMs =
        positiveNumber(args.timeoutMs) ||
        positiveNumber(cfg?.workers?.opencode?.timeoutMs) ||
        DEFAULT_OPENCODE_TIMEOUT_MS;
      const idleTimeoutMs =
        positiveNumber(args.idleTimeoutMs) ||
        positiveNumber(cfg?.workers?.opencode?.idleTimeoutMs) ||
        DEFAULT_OPENCODE_IDLE_TIMEOUT_MS;
      const maxTimeoutMs =
        positiveNumber(args.maxTimeoutMs) ||
        positiveNumber(cfg?.workers?.opencode?.maxTimeoutMs) ||
        DEFAULT_OPENCODE_MAX_TIMEOUT_MS;
      const argv = buildOpencodeArgs({ ...args, prompt: effectivePrompt }, cfg);

      let spec;
      try {
        spec = buildOpencodeSpawnSpec(bin, argv, {
          platform,
          // A per-dispatch env override lets the Commander prepend the
          // git-guard wrapper to PATH without mutating process.env.
          env: boardInjection.enabled && boardInjection.env ? boardInjection.env : dispatchEnv,
          cwd,
          config: cfg,
          readFileSync,
          existsSync,
        });
      } catch (err) {
        return {
          worker: "opencode",
          ok: false,
          reason: err && err.code === "UNSAFE_CMD_ARGUMENT" ? "invalid_argument" : "spawn_failed",
          error: String(err && err.message ? err.message : err),
        };
      }

      if (args.dryRun) {
        return {
          worker: "opencode",
          ok: true,
          dryRun: true,
          binary: bin,
          cwd,
          model,
          format,
          agent,
          timeoutMs,
          idleTimeoutMs,
          maxTimeoutMs,
          command: bin,
          args: argv,
          spawnCommand: spec.command,
          spawnArgs: spec.args,
          resolvedVia: spec.resolvedVia,
          boardInjection: {
            enabled: boardInjection.enabled === true,
            ...(boardInjection.reason ? { reason: boardInjection.reason } : {}),
            instructions: Array.isArray(boardInjection.overlay?.instructions)
              ? boardInjection.overlay.instructions
              : [],
          },
        };
      }

      const jobId = `opencode_${seq++}`;
      const startedAtMs = nowMs();
      const job = {
        id: jobId,
        state: "running",
        cwd,
        model,
        format,
        agent,
        timeoutMs,
        idleTimeoutMs,
        maxTimeoutMs,
        startedAtMs,
        lastProgressMs: startedAtMs,
        lastProgressAt: isoNow(),
        timeoutExtensions: 0,
        timeoutReason: null,
        startedAt: isoNow(),
        finishedAt: null,
        exitCode: null,
        stdout: "",
        stderr: "",
        raw: "",
        sessionId: null,
        parsed: emptyParsed(),
        timedOut: false,
        aborted: false,
        child: null,
        timer: null,
        boardInjection,
        boardCommitted: false,
      };
      jobs.set(jobId, job);
      lastJobId = jobId;

      let child;
      try {
        child = spawnImpl(spec.command, spec.args, spec.options);
      } catch (err) {
        job.state = "error";
        job.finishedAt = isoNow();
        job.stderr = appendTail(job.stderr, String(err && err.message ? err.message : err));
        return {
          worker: "opencode",
          ok: false,
          reason: "spawn_failed",
          jobId,
          error: job.stderr,
        };
      }
      job.child = child;

      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      let stdoutFlushed = false;
      let stderrFlushed = false;
      const touchProgress = () => {
        job.lastProgressMs = nowMs();
        job.lastProgressAt = isoNow();
      };
      const absorbStdout = (text) => {
        if (!text) return;
        job.stdout = appendTail(job.stdout, text, 4000);
        job.raw = appendTail(job.raw, text, MAX_RAW_STDOUT);
        job.parsed = parseOpencodeJsonEvents(job.raw);
        job.sessionId = job.parsed.sessionId || job.sessionId;
        touchProgress();
      };
      const absorbStderr = (text) => {
        if (!text) return;
        job.stderr = appendTail(job.stderr, text, 2000);
        touchProgress();
      };
      const flushStdout = () => {
        if (stdoutFlushed) return;
        stdoutFlushed = true;
        const rest = stdoutDecoder.end();
        if (rest) absorbStdout(rest);
      };
      const flushStderr = () => {
        if (stderrFlushed) return;
        stderrFlushed = true;
        const rest = stderrDecoder.end();
        if (rest) absorbStderr(rest);
      };
      const flushDecoders = () => {
        flushStdout();
        flushStderr();
      };

      if (child.stdout && typeof child.stdout.on === "function") {
        child.stdout.on("data", (buf) => {
          if (stdoutFlushed) return;
          const text = stdoutDecoder.write(buf);
          if (text) absorbStdout(text);
          else if (buf && buf.length) touchProgress();
        });
        child.stdout.on("end", flushStdout);
        child.stdout.on("close", flushStdout);
      }
      if (child.stderr && typeof child.stderr.on === "function") {
        child.stderr.on("data", (buf) => {
          if (stderrFlushed) return;
          const text = stderrDecoder.write(buf);
          if (text) absorbStderr(text);
          else if (buf && buf.length) touchProgress();
        });
        child.stderr.on("end", flushStderr);
        child.stderr.on("close", flushStderr);
      }
      if (typeof child.on === "function") {
        child.on("error", (err) => {
          flushDecoders();
          if (job.state === "running") job.state = "error";
          if (!job.finishedAt) job.finishedAt = isoNow();
          absorbStderr(String(err && err.message ? err.message : err));
        });
        child.on("close", (code) => {
          flushDecoders();
          job.exitCode = code === undefined ? job.exitCode : code;
          if (job.timer) {
            try {
              clearTimer(job.timer);
            } catch {}
            job.timer = null;
          }
          if (job.state === "running") {
            job.state = code === 0 ? "idle" : "error";
          }
          if (!job.finishedAt) job.finishedAt = isoNow();
          job.parsed = parseOpencodeJsonEvents(job.raw);
          job.sessionId = job.parsed.sessionId || job.sessionId;
          if (code === 0 && job.state === "idle") {
            try {
              const injection = job.boardInjection;
              if (
                !job.boardCommitted &&
                injection &&
                injection.deltaResult &&
                injection.deltaResult.changed === true &&
                (injection.enabled === true || typeof injection.fallbackText === "string")
              ) {
                job.boardCommitted = true;
                if (typeof injection.commit === "function") injection.commit();
              }
            } catch {
              // Board bookkeeping must never break the job completion path.
            }
          }
        });
      }

      const armDeadline = (delayMs) => {
        if (job.timer) {
          try {
            clearTimer(job.timer);
          } catch {}
          job.timer = null;
        }
        if (job.state !== "running") return;
        const timer = setTimer(onDeadline, Math.max(0, delayMs));
        if (timer && typeof timer.unref === "function") timer.unref();
        job.timer = timer;
      };
      const terminateOnTimeout = (reason) => {
        job.timedOut = true;
        job.timeoutReason = reason;
        job.state = "timeout";
        job.finishedAt = isoNow();
        killChildTree(job.child);
      };
      const onDeadline = () => {
        if (job.state !== "running") return;
        job.timer = null;
        const now = nowMs();
        const elapsed = now - job.startedAtMs;
        const idleFor = now - job.lastProgressMs;
        if (elapsed >= job.maxTimeoutMs) {
          terminateOnTimeout("hard_ceiling_reached");
          return;
        }
        if (idleFor < job.idleTimeoutMs) {
          const remainingHard = job.maxTimeoutMs - elapsed;
          const grace = Math.max(1, Math.min(job.idleTimeoutMs, remainingHard));
          job.timeoutExtensions += 1;
          armDeadline(grace);
          return;
        }
        terminateOnTimeout("stalled_no_progress");
      };
      armDeadline(timeoutMs);

      return {
        worker: "opencode",
        ok: true,
        sent: true,
        jobId,
        state: "running",
        cwd,
        model,
        format,
        sessionId: null,
        timeoutMs,
      };
    },

    async status(args = {}) {
      const cfg = currentConfig();
      const bin = findBinary();
      const defaultModel = resolveOpencodeModel({}, cfg);
      let job = findJob(args);
      if (!job && !str(args.jobId) && !str(args.sessionId) && lastJobId) {
        job = jobs.get(lastJobId) || null;
      }
      if (!job) {
        return {
          worker: "opencode",
          available: Boolean(bin),
          binary: bin,
          defaultModel,
          state: bin ? "idle" : "unavailable",
          jobCount: jobs.size,
          lastJob: null,
        };
      }
      const parsed = job.parsed || emptyParsed();
      return {
        worker: "opencode",
        available: Boolean(bin),
        binary: bin,
        defaultModel,
        jobId: job.id,
        sessionId: job.sessionId || parsed.sessionId || null,
        state: job.state,
        cwd: job.cwd,
        model: job.model,
        format: job.format,
        agent: job.agent || "",
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
        exitCode: job.exitCode,
        timedOut: job.timedOut === true,
        timeoutReason: job.timeoutReason || null,
        timeoutExtensions: job.timeoutExtensions || 0,
        lastProgressAt: job.lastProgressAt || null,
        timeoutMs: job.timeoutMs,
        idleTimeoutMs: job.idleTimeoutMs,
        maxTimeoutMs: job.maxTimeoutMs,
        aborted: job.aborted === true,
        stdoutTail: job.stdout.slice(-4000),
        stderrTail: job.stderr.slice(-2000),
        reply: parsed.reply,
        lastReply: { text: parsed.reply },
        usage: parsed.usage,
        cost: parsed.cost,
        tools: parsed.tools,
        events: parsed.events,
      };
    },

    async abort(args = {}) {
      const job = findJob(args);
      if (!job) {
        return {
          worker: "opencode",
          ok: false,
          reason: str(args.jobId) ? "job_not_found" : str(args.sessionId) ? "session_not_running" : "job_not_found",
        };
      }
      if (job.state !== "running") {
        return {
          worker: "opencode",
          ok: false,
          reason: "session_not_running",
          jobId: job.id,
          sessionId: job.sessionId || (job.parsed && job.parsed.sessionId) || null,
          state: job.state,
        };
      }
      abortJob(job);
      return {
        worker: "opencode",
        ok: true,
        jobId: job.id,
        sessionId: job.sessionId || (job.parsed && job.parsed.sessionId) || null,
        state: "aborted",
      };
    },

    async control(args = {}) {
      const action = str(args.action);
      const cfg = currentConfig();
      const bin = findBinary();
      const defaultModel = resolveOpencodeModel({}, cfg);
      const verbose = args.verbose === true;

      if (!OPENCODE_CONTROL_ACTIONS.includes(action)) {
        return {
          worker: "opencode",
          ok: false,
          reason: "unknown_action",
          action,
          actions: OPENCODE_CONTROL_ACTIONS.slice(),
        };
      }

      if (action === "abort") {
        const result = await adapter.abort(args);
        return { ...result, action: "abort" };
      }

      if (!bin) {
        return {
          worker: "opencode",
          ok: false,
          action,
          available: false,
          binary: null,
          defaultModel,
          reason: "opencode_not_installed",
        };
      }

      const invoke = async (argv) => {
        try {
          const res = await runCli(bin, argv, {});
          return res && typeof res === "object"
            ? res
            : { ok: false, code: null, stdout: "", stderr: "cli_failed" };
        } catch (err) {
          return {
            ok: false,
            code: null,
            stdout: "",
            stderr: String(err && err.message ? err.message : err),
          };
        }
      };
      const failureError = (res) => {
        if (res && res.timedOut) return "timed_out";
        return (
          String((res && (res.stderr || res.stdout || res.error)) || "cli_failed")
            .trim()
            .slice(0, 500) || "cli_failed"
        );
      };

      if (action === "health") {
        let res;
        try {
          if (versionCache && versionCache.bin === bin) {
            res = versionCache.res;
          } else {
            res = await runCli(bin, ["--version"], { timeoutMs: 10000 });
            if (res && res.ok) versionCache = { bin, res };
          }
        } catch (err) {
          res = { ok: false, code: null, stdout: "", stderr: String(err && err.message ? err.message : err) };
        }
        const ok = Boolean(res && res.ok);
        const firstLine =
          String((res && res.stdout) || "")
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean)[0] || "";
        const version = ok ? firstLine || null : null;
        let running = 0;
        for (const job of jobs.values()) if (job.state === "running") running += 1;
        const out = {
          worker: "opencode",
          ok,
          action: "health",
          available: true,
          binary: bin,
          version,
          mode: "cli-exec",
          defaultModel,
          running,
          lastJobId,
        };
        if (!ok) {
          out.reason = res && res.timedOut ? "version_timeout" : "version_failed";
          out.error = failureError(res);
        }
        if (verbose) out.raw = { stdout: (res && res.stdout) || "", stderr: (res && res.stderr) || "" };
        return out;
      }

      if (action === "models") {
        const provider = str(args.provider);
        const argv = ["models"];
        if (provider) argv.push(provider);
        const res = await invoke(argv);
        if (!res || !res.ok) {
          return {
            worker: "opencode",
            ok: false,
            action: "models",
            available: true,
            binary: bin,
            defaultModel,
            reason: res && res.timedOut ? "models_timeout" : "models_failed",
            error: failureError(res),
          };
        }
        const all = [];
        for (const rawLine of String(res.stdout || "").split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line || line.includes("\u001b")) continue;
          if (!/^[^\s/]+\/\S+$/.test(line)) continue;
          all.push(line);
        }
        const hasLimit = positiveNumber(args.limit) > 0;
        const limit = hasLimit ? limitOrDefault(args.limit, 50, 500) : verbose ? all.length : 50;
        const out = {
          worker: "opencode",
          ok: true,
          action: "models",
          available: true,
          defaultModel,
          count: all.length,
          models: all.slice(0, limit),
        };
        if (verbose) {
          out.all = all;
          out.raw = res.stdout;
        }
        return out;
      }

      if (action === "agents") {
        const res = await invoke(["agent", "list"]);
        if (!res || !res.ok) {
          return {
            worker: "opencode",
            ok: false,
            action: "agents",
            available: true,
            binary: bin,
            defaultModel,
            reason: res && res.timedOut ? "agents_timeout" : "agents_failed",
            error: failureError(res),
          };
        }
        const all = [];
        for (const line of String(res.stdout || "").split(/\r?\n/)) {
          const m = line.trim().match(/^(\S+)\s+\((primary|subagent)\)\s*$/);
          if (m) all.push({ name: m[1], mode: m[2] });
        }
        const hasLimit = positiveNumber(args.limit) > 0;
        const limit = hasLimit ? limitOrDefault(args.limit, 30, 500) : verbose ? all.length : 30;
        const out = {
          worker: "opencode",
          ok: true,
          action: "agents",
          available: true,
          defaultModel,
          count: all.length,
          agents: all.slice(0, limit),
        };
        if (verbose) {
          out.all = all;
          out.raw = res.stdout;
        }
        return out;
      }

      if (action === "sessions") {
        const requested = positiveNumber(args.limit);
        const n = requested ? Math.min(200, Math.max(1, Math.floor(requested))) : verbose ? 50 : 10;
        const res = await invoke(["session", "list", "--format", "json", "-n", String(n)]);
        if (!res || !res.ok) {
          return {
            worker: "opencode",
            ok: false,
            action: "sessions",
            available: true,
            binary: bin,
            defaultModel,
            reason: res && res.timedOut ? "sessions_timeout" : "sessions_failed",
            error: failureError(res),
          };
        }
        const parsed = parseJsonArrayBlock(String(res.stdout || ""));
        if (!parsed) {
          return {
            worker: "opencode",
            ok: false,
            action: "sessions",
            available: true,
            binary: bin,
            defaultModel,
            reason: "sessions_parse_failed",
            error: String(res.stdout || "").trim().slice(0, 500) || "unparseable session list",
          };
        }
        const mapped = parsed
          .filter((s) => s && typeof s === "object")
          .map((s) => ({
            id: s.id || s.sessionId || "",
            title: s.title || "",
            updated: s.updated !== undefined ? s.updated : s.time && s.time.updated !== undefined ? s.time.updated : null,
            created: s.created !== undefined ? s.created : s.time && s.time.created !== undefined ? s.time.created : null,
            directory: s.directory || "",
          }));
        const out = {
          worker: "opencode",
          ok: true,
          action: "sessions",
          available: true,
          defaultModel,
          count: mapped.length,
          sessions: mapped,
        };
        if (verbose) {
          out.all = parsed;
          out.raw = res.stdout;
        }
        return out;
      }

      // session_export / inspect_session
      const sessionId = str(args.sessionId);
      if (!sessionId) {
        return {
          worker: "opencode",
          ok: false,
          action,
          available: true,
          binary: bin,
          defaultModel,
          reason: "session_id_required",
        };
      }
      const res = await invoke(["export", sessionId]);
      if (!res || !res.ok) {
        return {
          worker: "opencode",
          ok: false,
          action,
          sessionId,
          available: true,
          binary: bin,
          defaultModel,
          reason: "session_export_failed",
          error: failureError(res),
        };
      }
      const exported = parseJsonBlock(String(res.stdout || ""));
      if (!exported) {
        return {
          worker: "opencode",
          ok: false,
          action,
          sessionId,
          available: true,
          binary: bin,
          defaultModel,
          reason: "session_export_parse_failed",
          error: String(res.stdout || "").trim().slice(0, 500) || "unparseable export output",
        };
      }
      const info = exported.info && typeof exported.info === "object" ? exported.info : {};
      const messages = Array.isArray(exported.messages) ? exported.messages : [];
      let lastAssistantText = "";
      let lastAnyText = "";
      for (const message of messages) {
        const role = message && message.info && message.info.role;
        const text = emitTextOfMessage(message);
        if (text) {
          lastAnyText = text;
          if (role === "assistant") lastAssistantText = text;
        }
      }
      const lastReply = lastAssistantText || lastAnyText || "";
      let model = "";
      if (typeof info.model === "string") model = info.model;
      else if (info.model && typeof info.model === "object") {
        const providerID = info.model.providerID || info.model.provider || "";
        const modelID = info.model.id || info.model.modelID || info.model.model || "";
        model = providerID && modelID ? `${providerID}/${modelID}` : modelID || providerID;
      }
      const out = {
        worker: "opencode",
        ok: true,
        action,
        available: true,
        binary: bin,
        defaultModel,
        sessionId,
        session: {
          id: info.id || sessionId,
          title: info.title || "",
          directory: info.directory || "",
          agent: info.agent || "",
          model,
          cost: info.cost !== undefined ? info.cost : 0,
          tokens: info.tokens || null,
        },
        messageCount: messages.length,
        lastReply,
      };
      if (verbose) out.export = exported;
      return out;
    },

    close() {
      let killed = 0;
      for (const job of jobs.values()) {
        if (job.state === "running" && abortJob(job)) killed += 1;
      }
      return killed;
    },
  };

  return adapter;
}

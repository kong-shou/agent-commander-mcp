import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { loadConfig as defaultLoadConfig, resolveApiKey } from "./commander-config.mjs";

/**
 * Low-token OpenAI-compatible API micro-proxy (v1.6.3).
 *
 * Wraps opencode-go (https://opencode.ai/inference/go/openai/v1) or any custom
 * OpenAI-compatible gateway with four purpose-built roles:
 *   - scout    : tiny code coordinate card (<= 350 chars) from safe file reads
 *   - judge    : compact JSON completion verdict from git diff --stat + outputs
 *   - reviewer : independent red-team defect list from git diff / files
 *   - ask      : direct concise Q&A
 *
 * Security: API keys are never logged, returned, or echoed in errors.
 * NOTE: plugin/lib/api-worker.mjs is a generated copy of this file
 * (see scripts/install-antigravity-plugin.mjs).
 */

const SCOUT_HARD_MAX_CHARS = 350;
const SCOUT_DEFAULT_MAX_FILES = 6;
const SCOUT_MAX_FILES_LIMIT = 20;
const SCOUT_PER_FILE_CHARS = 8000;
const SCOUT_MAX_TOTAL_CHARS = 24000;
const SCOUT_SEARCH_FILE_BYTES = 512 * 1024;
const SCOUT_SEARCH_SCAN_LIMIT = 2000;
const REVIEWER_DEFAULT_MAX_DIFF_CHARS = 60000;
const PROCESS_SESSION_ID = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
const ROLE_MAX_TOKENS = {
  scout: 2400,
  judge: 1800,
  reviewer: 3000,
  ask: 2400,
};
const ROLE_DEFAULT_REASONING_EFFORT = {
  scout: "low",
  judge: "low",
  reviewer: "high",
};
const VALID_REASONING_EFFORTS = new Set(["low", "medium", "high"]);
const RETRY_DEFAULT_MAX_ATTEMPTS = 3;
const RETRY_MAX_ATTEMPTS_CAP = 10;
const RETRY_DEFAULT_DELAY_MS = 250;
const RETRY_MAX_DELAY_MS = 2000;
const RETRYABLE_HTTP_STATUSES = new Set([408, 409, 425, 429]);

/** opencode-go requires the x-opencode-session routing header. */
export function isOpencodeGateway({ provider, baseUrl } = {}) {
  return /opencode\.ai/i.test(String(baseUrl || "")) || /opencode/i.test(String(provider || ""));
}

/** Gateways known to accept the OpenAI-style reasoning_effort field. */
export function supportsReasoningEffort({ provider, baseUrl } = {}) {
  return (
    isOpencodeGateway({ provider, baseUrl }) ||
    /deepseek/i.test(String(provider || "")) ||
    /deepseek/i.test(String(baseUrl || ""))
  );
}

/**
 * Builds /chat/completions request headers. For opencode.ai / opencode*
 * providers a stable x-opencode-session id is injected: explicit sessionId
 * wins, otherwise a per-role/per-process stable id (cache-friendly pings).
 */
export function buildChatCompletionHeaders({
  apiKey,
  provider,
  baseUrl,
  role,
  sessionId,
  processSessionId = PROCESS_SESSION_ID,
} = {}) {
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
  };
  if (isOpencodeGateway({ provider, baseUrl })) {
    const explicit = typeof sessionId === "string" ? sessionId.trim() : "";
    headers["x-opencode-session"] =
      explicit || `agent-commander-${role || "default"}-${processSessionId}`;
  }
  return headers;
}

function pickSessionId(args = {}) {
  for (const key of ["sessionId", "opencodeSession", "x-opencode-session"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".cache",
  "coverage",
  ".idea",
  ".vscode",
  "target",
  "vendor",
]);

const BINARY_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".bmp",
  ".pdf",
  ".zip",
  ".gz",
  ".tar",
  ".7z",
  ".rar",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bin",
  ".class",
  ".jar",
  ".wasm",
  ".mp3",
  ".mp4",
  ".mov",
  ".avi",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".lock",
]);

const SCOUT_SYSTEM = [
  "你是极速代码侦察兵（scout），服务于总指挥的省 Token 工作流。",
  "只输出一份 ≤350 字的精确坐标卡；每行一条，最多 5 行，格式：",
  "相对路径:行号（file:line） — 符号签名/定义 — 关键约束或用途",
  "规则：必须基于给定片段；不要代码块围栏、不要寒暄、不要展开源码；没有把握的项直接省略。",
].join("\n");

const JUDGE_SYSTEM = [
  "你是严格的交付验收裁判（judge）。只输出一个紧凑 JSON 对象，不要代码块围栏、不要解释：",
  '{"verdict":"PASS"|"WARN"|"NEEDS_FIX","summary":"一句话结论","issues":["简洁问题列表"],"nextAction":"可选下一步行动"}',
  "判定标准：测试失败、关键目标未达成或存在阻塞性缺陷 => NEEDS_FIX；只有小问题/风险 => WARN；目标完成且测试通过 => PASS。",
].join("\n");

const CONTINUE_CHECK_SYSTEM = [
  "你是 tool_limit 自动续跑裁判（judge / continue_check）。只输出一个紧凑 JSON 对象，不要代码块围栏、不要解释：",
  '{"verdict":"DONE"|"CONTINUE"|"ABORT","summary":"一句话原因"}',
  "铁律：",
  "1. 只核对原始 goal 的必做项是否已完成，不扩大验收范围。",
  "2. 明确忽略所有模型主动提出的礼貌性扩展追问（如「要不要顺手…」「是否需要我…」「下一步建议」「可选优化」「要不要把什么什么做了」等），这些不是原始 goal 的必做项。",
  '3. 只要原始 goal 已完成，一律输出 {"verdict":"DONE","summary":"..."}。',
  '4. 仅当原始 goal 确实未完成，且因工具调用上限/中途中断停下时，输出 {"verdict":"CONTINUE","summary":"..."}。',
  '5. 明显卡死在相同报错/死循环时，输出 {"verdict":"ABORT","summary":"..."}。',
].join("\n");

const REVIEWER_SYSTEM = [
  "你是独立红队代码审查员（reviewer）。只输出一个紧凑 JSON 对象，不要代码块围栏、不要解释：",
  '{"status":"clean"|"issues","p0":["阻塞/安全/数据丢失"],"p1":["高风险"],"p2":["小问题/建议"],"summary":"一句话结论"}',
  '没有发现缺陷时 status="clean" 且三个数组为空。',
].join("\n");

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function resolveCwd(cwd) {
  if (typeof cwd === "string" && cwd.trim()) return path.resolve(cwd.trim());
  return process.cwd();
}

function normalizeFiles(files) {
  if (Array.isArray(files)) {
    return files
      .filter((f) => typeof f === "string")
      .map((f) => f.trim())
      .filter(Boolean);
  }
  if (typeof files === "string" && files.trim()) {
    return files
      .split(/[,\n]/)
      .map((f) => f.trim())
      .filter(Boolean);
  }
  return [];
}

function clampPositiveInt(value, fallback, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  const int = Math.floor(n);
  return max ? Math.min(int, max) : int;
}

function clipText(value, maxChars) {
  if (value === undefined || value === null) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 20))}\n...[truncated]`;
}

function stripCodeFences(text) {
  let s = String(text ?? "").trim();
  const match = s.match(/^```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)\n?```$/);
  if (match) s = match[1].trim();
  return s;
}

function normalizeReasoningEffort(value) {
  if (typeof value !== "string") return "";
  const effort = value.trim().toLowerCase();
  return VALID_REASONING_EFFORTS.has(effort) ? effort : "";
}

function resolveSystemPrompt(roleCfg, fallback) {
  const custom =
    typeof roleCfg?.systemPrompt === "string" ? roleCfg.systemPrompt.trim() : "";
  return custom || fallback;
}

function compactUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== "object") return undefined;
  const input = Number(rawUsage.prompt_tokens ?? rawUsage.input_tokens);
  const output = Number(rawUsage.completion_tokens ?? rawUsage.output_tokens);
  const reasoningRaw =
    rawUsage.reasoning_tokens ??
    rawUsage.completion_tokens_details?.reasoning_tokens ??
    rawUsage.output_tokens_details?.reasoning_tokens;
  const reasoning = Number(reasoningRaw);
  const usage = {
    in: Number.isFinite(input) ? input : 0,
    out: Number.isFinite(output) ? output : 0,
  };
  if (Number.isFinite(reasoning) && reasoning > 0) usage.reasoning = reasoning;
  return usage;
}

function extractJsonObject(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (isPlainObject(parsed)) return parsed;
  } catch {}
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(raw.slice(start, end + 1));
      if (isPlainObject(parsed)) return parsed;
    } catch {}
  }
  return null;
}

function normalizeStringArray(value) {
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === "string" ? item.trim() : JSON.stringify(item)))
      .filter(Boolean);
  }
  if (typeof value === "string" && value.trim()) return [value.trim()];
  if (isPlainObject(value)) return [JSON.stringify(value)];
  return [];
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sanitizeSecretText(text, secrets = []) {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 3) {
      out = out.split(secret).join("***");
    }
  }
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1***");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, "sk-***");
  return out;
}

function isRetryableHttpStatus(status) {
  return RETRYABLE_HTTP_STATUSES.has(status) || (status >= 500 && status <= 599);
}

function normalizeRetryDelayMs(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(RETRY_MAX_DELAY_MS, n);
}

function parseRetryAfterMs(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  let ms = null;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    ms = Math.round(Number(text) * 1000);
  } else {
    const at = Date.parse(text);
    if (Number.isFinite(at)) ms = Math.max(0, at - Date.now());
  }
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
  return Math.min(RETRY_MAX_DELAY_MS, ms);
}

function retryAfterFromResponse(res) {
  try {
    const headers = res?.headers;
    if (!headers) return null;
    if (typeof headers.get === "function") return parseRetryAfterMs(headers.get("retry-after"));
    if (typeof headers === "object") {
      const key = Object.keys(headers).find((k) => k.toLowerCase() === "retry-after");
      if (key) return parseRetryAfterMs(headers[key]);
    }
  } catch {}
  return null;
}

function computeRetryDelayMs(attempt, baseDelayMs, retryAfterMs) {
  const exponential = Math.min(
    RETRY_MAX_DELAY_MS,
    baseDelayMs * 2 ** Math.max(0, attempt - 1)
  );
  const honored =
    retryAfterMs === null || retryAfterMs === undefined
      ? exponential
      : Math.max(exponential, retryAfterMs);
  return Math.min(RETRY_MAX_DELAY_MS, honored);
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeBaseUrlForCompare(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return raw.replace(/\/+$/, "");
    }
    parsed.hash = "";
    const href = parsed.href;
    const search = parsed.search;
    const beforeQuery = href.slice(0, href.length - search.length);
    return `${beforeQuery.replace(/\/+$/, "")}${search}`;
  } catch {
    return raw.replace(/\/+$/, "");
  }
}

function isInsideDir(baseReal, target) {
  const rel = path.relative(baseReal, target);
  if (!rel) return false;
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function resolveSafeFile(cwd, input) {
  let baseReal;
  try {
    baseReal = fs.realpathSync(path.resolve(String(cwd || ".")));
  } catch {
    return { ok: false, error: "cwd_not_found" };
  }
  const raw = String(input || "").trim();
  if (!raw) return { ok: false, error: "empty_path" };
  const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(baseReal, raw);
  if (!isInsideDir(baseReal, candidate)) return { ok: false, error: "outside_cwd" };
  let real;
  try {
    real = fs.realpathSync(candidate);
  } catch {
    return { ok: false, error: "not_found" };
  }
  if (!isInsideDir(baseReal, real)) return { ok: false, error: "outside_cwd" };
  try {
    const stat = fs.statSync(real);
    if (!stat.isFile()) return { ok: false, error: "not_file" };
  } catch {
    return { ok: false, error: "not_found" };
  }
  const rel = path.relative(baseReal, real).split(path.sep).join("/");
  return { ok: true, path: real, rel };
}

function makeFileSnippet(relPath, text, charLimit) {
  const lines = String(text ?? "").split(/\r?\n/);
  const parts = [];
  let chars = 0;
  let endLine = 0;
  let truncated = false;
  for (let i = 0; i < lines.length; i += 1) {
    const numbered = `${i + 1}| ${lines[i]}`;
    if (chars + numbered.length + 1 > charLimit) {
      if (parts.length === 0) {
        parts.push(numbered.slice(0, Math.max(0, charLimit)));
        endLine = i + 1;
      }
      truncated = true;
      break;
    }
    parts.push(numbered);
    chars += numbered.length + 1;
    endLine = i + 1;
  }
  let content = parts.join("\n");
  if (truncated) content += `\n... [truncated at line ${endLine}]`;
  return {
    path: relPath,
    startLine: 1,
    endLine: endLine || 1,
    content,
    truncated,
  };
}

function searchPatternInCwd(baseReal, pattern, opts) {
  const maxFiles = opts.maxFiles;
  const perFileChars = opts.perFileChars;
  const maxTotalChars = opts.totalChars;
  let regex;
  try {
    regex = new RegExp(pattern, "i");
  } catch {
    regex = new RegExp(escapeRegex(pattern), "i");
  }
  const results = [];
  const stack = [baseReal];
  let scanned = 0;
  while (stack.length && results.length < maxFiles && scanned < SCOUT_SEARCH_SCAN_LIMIT) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    for (const entry of entries) {
      if (results.length >= maxFiles || scanned >= SCOUT_SEARCH_SCAN_LIMIT) break;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (BINARY_EXTS.has(path.extname(entry.name).toLowerCase())) continue;
      scanned += 1;
      let stat;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size > SCOUT_SEARCH_FILE_BYTES) continue;
      let text;
      try {
        text = fs.readFileSync(full, "utf8");
      } catch {
        continue;
      }
      if (text.includes("\u0000")) continue;
      const lines = text.split(/\r?\n/);
      const chunks = [];
      let chars = 0;
      let matchesInFile = 0;
      for (let i = 0; i < lines.length && matchesInFile < 3; i += 1) {
        regex.lastIndex = 0;
        if (!regex.test(lines[i])) continue;
        matchesInFile += 1;
        const start = Math.max(0, i - 2);
        const end = Math.min(lines.length - 1, i + 2);
        const chunkLines = [];
        for (let j = start; j <= end; j += 1) chunkLines.push(`${j + 1}| ${lines[j]}`);
        const chunkText = chunkLines.join("\n");
        if (chars + chunkText.length > perFileChars) break;
        chars += chunkText.length + 1;
        chunks.push({ startLine: start + 1, endLine: end + 1, text: chunkText });
      }
      if (chunks.length) {
        const rel = path.relative(baseReal, full).split(path.sep).join("/");
        let content = chunks
          .map((c) => `[L${c.startLine}-L${c.endLine}]\n${c.text}`)
          .join("\n...\n");
        if (content.length > perFileChars) {
          const limit = Math.max(1, perFileChars);
          content = `${content.slice(0, Math.max(0, limit - 16))}\n...[truncated]`;
        }
        results.push({
          path: rel,
          startLine: chunks[0].startLine,
          endLine: chunks[chunks.length - 1].endLine,
          content,
          truncated: content.includes("[truncated]"),
        });
      }
    }
  }
  return limitSnippetsTotal(results, maxTotalChars);
}

function limitSnippetsTotal(results, maxTotalChars) {
  let total = 0;
  const out = [];
  for (const item of results) {
    if (total + item.content.length > maxTotalChars) {
      const remain = maxTotalChars - total;
      if (remain > 80) {
        const content = `${item.content.slice(0, Math.max(0, remain - 16))}\n...[truncated]`;
        out.push({ ...item, content, truncated: true });
      }
      break;
    }
    out.push(item);
    total += item.content.length;
  }
  return out;
}

function collectScoutContext({ cwd, files, pattern, maxFiles, perFileChars, totalChars }) {
  let baseReal;
  try {
    baseReal = fs.realpathSync(cwd);
  } catch {
    return { error: "cwd_not_found", snippets: [], skipped: [] };
  }
  const fileList = normalizeFiles(files);
  const snippets = [];
  const skipped = [];
  if (fileList.length) {
    let total = 0;
    for (const file of fileList.slice(0, maxFiles)) {
      const resolved = resolveSafeFile(baseReal, file);
      if (!resolved.ok) {
        skipped.push({ file, reason: resolved.error });
        continue;
      }
      let text;
      try {
        text = fs.readFileSync(resolved.path, "utf8");
      } catch {
        skipped.push({ file, reason: "unreadable" });
        continue;
      }
      const remain = totalChars - total;
      if (remain <= 0) break;
      const snippet = makeFileSnippet(resolved.rel, text, Math.min(perFileChars, remain));
      snippets.push(snippet);
      total += snippet.content.length;
    }
    if (!snippets.length) {
      const reason = skipped.some((s) => s.reason === "outside_cwd") ? "no_safe_files" : "no_snippets_found";
      return { error: reason, snippets, skipped };
    }
    return { snippets, skipped };
  }
  if (typeof pattern === "string" && pattern.trim()) {
    const found = searchPatternInCwd(baseReal, pattern.trim(), {
      maxFiles,
      perFileChars: Math.min(perFileChars, 4000),
      totalChars,
    });
    if (!found.length) return { error: "no_snippets_found", snippets: [], skipped };
    return { snippets: found, skipped };
  }
  return { error: "scout_needs_files_or_pattern", snippets: [], skipped };
}

function formatSnippets(snippets) {
  return snippets
    .map(
      (s) =>
        `--- ${s.path}:${s.startLine}-${s.endLine}${s.truncated ? " [truncated]" : ""} ---\n${s.content}`
    )
    .join("\n\n");
}

function defaultExecFileImpl(file, args, options) {
  return execFileSync(file, args, {
    ...(options || {}),
    stdio: ["ignore", "pipe", "ignore"],
  });
}

async function runGit(execFileImpl, gitArgs, cwd, timeoutMs = 5000) {
  try {
    const result = await Promise.resolve(
      execFileImpl("git", gitArgs, {
        cwd,
        encoding: "utf8",
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      })
    );
    let text = "";
    if (typeof result === "string") text = result;
    else if (Buffer.isBuffer(result)) text = result.toString("utf8");
    else if (result && typeof result.stdout !== "undefined") {
      text = Buffer.isBuffer(result.stdout) ? result.stdout.toString("utf8") : String(result.stdout);
    } else if (result !== undefined && result !== null) {
      text = String(result);
    }
    return { ok: true, text };
  } catch (err) {
    return { ok: false, text: "", error: sanitizeSecretText(err?.message || "git_failed") };
  }
}

function parseGitPathList(text) {
  const out = [];
  for (const chunk of String(text ?? "").split("\0")) {
    for (const line of chunk.split(/\r?\n/)) {
      if (line) out.push(line);
    }
  }
  return out;
}

async function listUntrackedFiles(execFileImpl, cwd, timeoutMs = 5000) {
  const git = await runGit(
    execFileImpl,
    ["ls-files", "--others", "--exclude-standard", "-z"],
    cwd,
    timeoutMs
  );
  if (!git.ok) return { ok: false, files: [], error: git.error };
  return { ok: true, files: parseGitPathList(git.text) };
}

function collectReviewerFiles(cwd, files, maxChars, labelPrefix = "") {
  let total = 0;
  const parts = [];
  let skipped = 0;
  for (const file of files) {
    if (total >= maxChars) break;
    const resolved = resolveSafeFile(cwd, file);
    if (!resolved.ok) {
      skipped += 1;
      continue;
    }
    let text;
    try {
      text = fs.readFileSync(resolved.path, "utf8");
    } catch {
      skipped += 1;
      continue;
    }
    const remain = maxChars - total;
    let truncated = false;
    if (text.length > remain) {
      text = text.slice(0, Math.max(0, remain - 20));
      truncated = true;
    }
    const block = `--- ${labelPrefix}${resolved.rel} ---\n${text}${truncated ? "\n...[truncated]" : ""}`;
    parts.push(block);
    total += block.length + 2;
  }
  return { content: parts.join("\n\n"), skipped };
}

function extractContent(data) {
  const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
  let content =
    choice?.message?.content ?? choice?.text ?? data?.message?.content ?? data?.output_text ?? "";
  if (Array.isArray(content)) {
    content = content
      .map((part) => (typeof part === "string" ? part : part?.text || part?.content || ""))
      .join("");
  }
  return typeof content === "string" ? content.trim() : String(content ?? "").trim();
}

function extractFinishReason(data) {
  const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
  const reason = choice?.finish_reason ?? data?.finish_reason ?? data?.stop_reason ?? "";
  return typeof reason === "string" ? reason : String(reason ?? "");
}

async function callChatCompletion({
  cfg,
  apiKey,
  model,
  messages,
  maxTokens,
  reasoningEffort,
  jsonMode = false,
  timeoutMs,
  fetchImpl,
  baseUrlOverride,
  provider,
  role,
  sessionId,
  processSessionId,
  maxAttempts,
  retryDelayMs,
}) {
  const api = isPlainObject(cfg?.api) ? cfg.api : {};
  const rawBase = String(baseUrlOverride || api.baseUrl || "").trim();
  if (!rawBase) {
    return { ok: false, error: "missing_base_url", retryable: false, attempts: 0, status: 0 };
  }
  let normalizedBase;
  try {
    const parsed = new URL(rawBase);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("bad protocol");
    normalizedBase = rawBase.replace(/\/+$/, "");
  } catch {
    return { ok: false, error: "invalid_base_url", retryable: false, attempts: 0, status: 0 };
  }
  const endpoint = /\/chat\/completions$/i.test(normalizedBase)
    ? normalizedBase
    : `${normalizedBase}/chat/completions`;
  const timeout = Math.max(1, Number(timeoutMs || api.timeoutMs) || 60000);
  const attemptsLimit = clampPositiveInt(
    maxAttempts,
    RETRY_DEFAULT_MAX_ATTEMPTS,
    RETRY_MAX_ATTEMPTS_CAP
  );
  const baseDelayMs = normalizeRetryDelayMs(retryDelayMs, RETRY_DEFAULT_DELAY_MS);

  const payload = { model, messages, stream: false };
  if (maxTokens) payload.max_tokens = maxTokens;
  if (reasoningEffort) payload.reasoning_effort = reasoningEffort;
  if (jsonMode) payload.response_format = { type: "json_object" };
  const headers = buildChatCompletionHeaders({
    apiKey,
    provider: provider !== undefined ? provider : api.provider,
    baseUrl: rawBase,
    role,
    sessionId,
    processSessionId,
  });

  // One attempt = fetch + full response-body read. The same timeout timer and
  // AbortController cover both phases, so a stalled res.text() cannot hang forever.
  const tryOnce = async () => {
    const controller = new AbortController();
    let timer = null;
    let timedOut = false;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          controller.abort();
        } catch {}
        const err = new Error(`request_timeout_after_${timeout}ms`);
        err.code = "REQUEST_TIMEOUT";
        reject(err);
      }, timeout);
    });
    const isTimeoutError = (err) =>
      timedOut ||
      err?.code === "REQUEST_TIMEOUT" ||
      /^request_timeout/.test(String(err?.message || ""));
    try {
      const res = await Promise.race([
        Promise.resolve().then(() =>
          fetchImpl(endpoint, {
            method: "POST",
            headers,
            body: JSON.stringify(payload),
            signal: controller.signal,
          })
        ),
        timeoutPromise,
      ]);

      let rawText = "";
      let data = null;
      try {
        if (res && typeof res.text === "function") {
          rawText = await Promise.race([
            Promise.resolve().then(() => res.text()),
            timeoutPromise,
          ]);
        } else if (res && typeof res.json === "function") {
          data = await Promise.race([
            Promise.resolve().then(() => res.json()),
            timeoutPromise,
          ]);
          rawText = JSON.stringify(data);
        } else if (res && typeof res.body === "string") {
          rawText = res.body;
        }
      } catch (err) {
        const status = typeof res?.status === "number" ? res.status : 0;
        const timeoutFailure = isTimeoutError(err);
        const rawMessage = timeoutFailure
          ? `request_timeout_after_${timeout}ms`
          : err?.message || String(err || "response_read_failed");
        return {
          ok: false,
          status,
          error: sanitizeSecretText(
            timeoutFailure ? rawMessage : `response_read_failed: ${rawMessage}`,
            [apiKey]
          ).slice(0, 500),
          retryable: true,
        };
      }

      if (!data && rawText) {
        try {
          data = JSON.parse(rawText);
        } catch {
          data = null;
        }
      }
      const status = typeof res?.status === "number" ? res.status : data ? 200 : 0;
      const okStatus = res
        ? res.ok === true || (res.ok === undefined && status >= 200 && status < 300)
        : false;
      if (!okStatus) {
        let message = "";
        if (data && data.error) {
          message =
            typeof data.error === "string"
              ? data.error
              : data.error.message || JSON.stringify(data.error);
        } else if (data && data.message) {
          message = String(data.message);
        } else {
          message = rawText || `HTTP ${status || "error"}`;
        }
        message = sanitizeSecretText(String(message).slice(0, 400), [apiKey]);
        return {
          ok: false,
          status,
          error: `HTTP ${status || "error"}: ${message}`,
          retryable: !res || status === 0 ? true : isRetryableHttpStatus(status),
          retryAfterMs: retryAfterFromResponse(res),
        };
      }
      if (!data || !isPlainObject(data)) {
        return { ok: false, status, error: "invalid_json_response", retryable: false };
      }
      if (data.error && !data.choices) {
        const message =
          typeof data.error === "string" ? data.error : data.error.message || "api_error";
        return {
          ok: false,
          status,
          error: `API error: ${sanitizeSecretText(message, [apiKey]).slice(0, 400)}`,
          retryable: false,
        };
      }
      const text = extractContent(data);
      const usage = compactUsage(data.usage);
      const finishReason = extractFinishReason(data);
      if (!text) {
        return {
          ok: false,
          status,
          reason: "empty_content",
          finishReason,
          retryable: false,
          ...(usage ? { usage } : {}),
        };
      }
      return {
        ok: true,
        status,
        text,
        finishReason,
        ...(usage ? { usage } : {}),
        rawModel: data.model,
      };
    } catch (err) {
      const rawMessage = isTimeoutError(err)
        ? `request_timeout_after_${timeout}ms`
        : err?.message || String(err || "fetch_failed");
      return {
        ok: false,
        status: 0,
        error: sanitizeSecretText(rawMessage, [apiKey]).slice(0, 500),
        retryable: true,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  let attempt = 0;
  let lastResult = null;
  while (attempt < attemptsLimit) {
    attempt += 1;
    const outcome = await tryOnce();
    if (outcome.ok) {
      const { retryAfterMs: _retryAfterMs, ...rest } = outcome;
      return { ...rest, attempts: attempt };
    }
    lastResult = outcome;
    if (!outcome.retryable || attempt >= attemptsLimit) break;
    const delay = computeRetryDelayMs(attempt, baseDelayMs, outcome.retryAfterMs ?? null);
    if (delay > 0) await sleepMs(delay);
  }
  const { retryAfterMs: _retryAfterMs, ...rest } = lastResult || {
    ok: false,
    status: 0,
    error: "fetch_failed",
    retryable: true,
  };
  return {
    ...rest,
    retryable: rest.retryable === true,
    attempts: attempt,
    status: typeof rest.status === "number" ? rest.status : 0,
  };
}

export function createApiWorker(deps = {}) {
  const loadConfigDep =
    typeof deps.loadConfig === "function" ? deps.loadConfig : () => defaultLoadConfig();
  const fetchImpl = typeof deps.fetchImpl === "function" ? deps.fetchImpl : (...args) => globalThis.fetch(...args);
  const execFileImpl = typeof deps.execFileImpl === "function" ? deps.execFileImpl : defaultExecFileImpl;
  const env = deps.env || process.env;
  const processSessionId =
    typeof deps.processSessionId === "string" && deps.processSessionId.trim()
      ? deps.processSessionId.trim()
      : PROCESS_SESSION_ID;
  const maxAttempts = clampPositiveInt(
    deps.maxAttempts,
    RETRY_DEFAULT_MAX_ATTEMPTS,
    RETRY_MAX_ATTEMPTS_CAP
  );
  const retryDelayMs = normalizeRetryDelayMs(deps.retryDelayMs, RETRY_DEFAULT_DELAY_MS);

  async function getConfig() {
    try {
      const cfg = await Promise.resolve(loadConfigDep());
      if (isPlainObject(cfg)) return cfg;
    } catch {}
    return {};
  }

  function describeFromConfig(rawCfg) {
    const cfg = isPlainObject(rawCfg) ? rawCfg : {};
    const api = isPlainObject(cfg.api) ? cfg.api : {};
    const stored = typeof api.apiKey === "string" ? api.apiKey.trim() : "";
    const effective = stored || resolveApiKey(cfg, env);
    const keySource = stored ? "config" : effective ? "env" : "none";
    const enabledRoles = ["scout", "judge", "reviewer"].filter(
      (role) => api.roles?.[role]?.enabled !== false
    );
    return {
      ok: true,
      configured: keySource !== "none",
      hasApiKey: keySource !== "none",
      keySource,
      apiEnabled: api.enabled !== false,
      provider: String(api.provider || "opencode-go"),
      model: String(api.defaultModel || "deepseek-v4.1-flash"),
      baseUrl: String(api.baseUrl || ""),
      enabledRoles,
    };
  }

  function describe() {
    const result = loadConfigDep();
    if (result && typeof result.then === "function") {
      return Promise.resolve(result).then(describeFromConfig);
    }
    return describeFromConfig(result);
  }

  async function run(input = {}) {
    const args = isPlainObject(input) ? input : {};
    const requestedRole = String(args.role || "ask").trim().toLowerCase();
    const isContinueCheckRole = requestedRole === "continue_check";
    const role = isContinueCheckRole ? "judge" : requestedRole;
    if (!["scout", "judge", "reviewer", "ask"].includes(role)) {
      return { ok: false, role: requestedRole, error: "unknown_role" };
    }
    const isContinueCheckMode =
      isContinueCheckRole ||
      (role === "judge" && String(args.mode || "").trim().toLowerCase() === "continue_check");
    const cfg = await getConfig();
    const api = isPlainObject(cfg.api) ? cfg.api : {};
    const provider = String(api.provider || "opencode-go").trim();
    const sessionId = pickSessionId(args);
    if (api.enabled === false) {
      return { ok: false, role, error: "api_disabled" };
    }
    const roleCfg = isPlainObject(api.roles?.[role]) ? api.roles[role] : {};
    if (role !== "ask" && roleCfg.enabled === false) {
      return { ok: false, role, error: "role_disabled" };
    }
    const apiKey = resolveApiKey(cfg, env);
    const model = String(args.model || roleCfg.model || api.defaultModel || "deepseek-v4.1-flash").trim();
    if (!apiKey) {
      return { ok: false, role, model, error: "missing_api_key", keySource: "none" };
    }
    const reasoningEffort = supportsReasoningEffort({ provider, baseUrl: api.baseUrl })
      ? normalizeReasoningEffort(
          args.reasoningEffort ??
            roleCfg.reasoningEffort ??
            ROLE_DEFAULT_REASONING_EFFORT[role]
        )
      : "";
    function failure(result) {
      const meta = {};
      if (typeof result?.retryable === "boolean") meta.retryable = result.retryable;
      if (typeof result?.attempts === "number") meta.attempts = result.attempts;
      if (typeof result?.status === "number") meta.status = result.status;
      if (result?.reason === "empty_content") {
        return {
          ok: false,
          role,
          model,
          reason: "empty_content",
          finishReason: result.finishReason || "",
          ...(result.usage ? { usage: result.usage } : {}),
          ...meta,
        };
      }
      return { ok: false, role, model, error: result?.error || "api_error", ...meta };
    }

    if (role === "ask") {
      const prompt = String(args.prompt || args.query || "").trim();
      if (!prompt) return { ok: false, role, model, error: "empty_prompt" };
      const system =
        typeof args.system === "string" && args.system.trim()
          ? args.system.trim()
          : "你是简洁高效的编程助手，直接回答问题，不要寒暄。";
      const result = await callChatCompletion({
        cfg,
        apiKey,
        model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: prompt },
        ],
        maxTokens: ROLE_MAX_TOKENS.ask,
        reasoningEffort,
        jsonMode: args.json === true,
        timeoutMs: api.timeoutMs,
        fetchImpl,
        provider,
        role,
        sessionId,
        processSessionId,
        maxAttempts,
        retryDelayMs,
      });
      if (!result.ok) return failure(result);
      return {
        ok: true,
        role,
        model,
        text: result.text,
        ...(result.usage ? { usage: result.usage } : {}),
      };
    }

    if (role === "scout") {
      const cwd = resolveCwd(args.cwd);
      const maxFiles = clampPositiveInt(
        args.maxFiles,
        SCOUT_DEFAULT_MAX_FILES,
        SCOUT_MAX_FILES_LIMIT
      );
      const context = collectScoutContext({
        cwd,
        files: args.files,
        pattern: args.pattern,
        maxFiles,
        perFileChars: SCOUT_PER_FILE_CHARS,
        totalChars: SCOUT_MAX_TOTAL_CHARS,
      });
      if (context.error) {
        return { ok: false, role, model, error: context.error };
      }
      const query = String(args.query || args.prompt || args.focus || "定位相关代码").trim();
      const userContent = [
        `【侦察目标】${query}`,
        `【cwd】${cwd}`,
        formatSnippets(context.snippets),
        context.skipped.length ? `【已跳过】${context.skipped.length} 个不安全或不可读路径` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      const maxChars = Math.min(
        SCOUT_HARD_MAX_CHARS,
        Math.max(1, Number(roleCfg.maxOutputChars) || SCOUT_HARD_MAX_CHARS)
      );
      const result = await callChatCompletion({
        cfg,
        apiKey,
        model,
        messages: [
          { role: "system", content: resolveSystemPrompt(roleCfg, SCOUT_SYSTEM) },
          { role: "user", content: userContent },
        ],
        maxTokens: ROLE_MAX_TOKENS.scout,
        reasoningEffort,
        jsonMode: false,
        timeoutMs: api.timeoutMs,
        fetchImpl,
        provider,
        role,
        sessionId,
        processSessionId,
        maxAttempts,
        retryDelayMs,
      });
      if (!result.ok) return failure(result);
      let text = stripCodeFences(result.text).trim();
      if (text.length > maxChars) text = text.slice(0, maxChars);
      return {
        ok: true,
        role,
        model,
        text,
        ...(result.usage ? { usage: result.usage } : {}),
      };
    }

    if (role === "judge") {
      if (isContinueCheckMode) {
        const goal = String(args.goal || args.query || args.prompt || "").trim();
        const workerOutput = clipText(args.workerOutput, 12000);
        const reason = String(args.reason || "tool_limit").trim() || "tool_limit";
        const userContent = [
          `【原始 goal】${goal || "(未提供)"}`,
          `【中断原因】${reason}`,
          `【workerOutput】\n${workerOutput || "(无输出)"}`,
          args.focus ? `【重点关注】\n${String(args.focus).trim()}` : "",
        ]
          .filter(Boolean)
          .join("\n\n");
        const result = await callChatCompletion({
          cfg,
          apiKey,
          model,
          messages: [
            { role: "system", content: CONTINUE_CHECK_SYSTEM },
            { role: "user", content: userContent },
          ],
          maxTokens: ROLE_MAX_TOKENS.judge,
          reasoningEffort,
          jsonMode: true,
          timeoutMs: api.timeoutMs,
          fetchImpl,
          provider,
          role,
          sessionId,
          processSessionId,
          maxAttempts,
          retryDelayMs,
        });
        if (!result.ok) {
          const errorText = result.error || result.reason || "api_error";
          const failReason = String(errorText).slice(0, 200);
          return {
            ok: false,
            retryable: result.retryable === true,
            error: errorText,
            ...(typeof result.attempts === "number" ? { attempts: result.attempts } : {}),
            ...(typeof result.status === "number" ? { status: result.status } : {}),
            summary: `continue_check 调用失败（${failReason}），快速唤醒总指挥`,
            ...(result.reason ? { reason: result.reason } : {}),
            ...(result.finishReason ? { finishReason: result.finishReason } : {}),
            ...(result.usage ? { usage: result.usage } : {}),
          };
        }
        const parsed = extractJsonObject(stripCodeFences(result.text));
        if (!parsed) {
          return {
            ok: false,
            verdict: "ABORT",
            summary: "continue_check 返回无法解析，快速唤醒总指挥",
            error: "invalid_json_response",
            ...(result.usage ? { usage: result.usage } : {}),
          };
        }
        const rawVerdict = String(parsed.verdict || "").trim().toUpperCase();
        if (!["CONTINUE", "DONE", "ABORT"].includes(rawVerdict)) {
          return {
            ok: false,
            verdict: "ABORT",
            summary: `continue_check 返回无效 verdict（${rawVerdict || "空"}），快速唤醒总指挥`,
            error: "invalid_verdict",
            ...(result.usage ? { usage: result.usage } : {}),
          };
        }
        const summary =
          typeof parsed.summary === "string"
            ? parsed.summary.trim().slice(0, 800)
            : String(parsed.summary ?? "").trim().slice(0, 800);
        return {
          ok: true,
          verdict: rawVerdict,
          summary,
          ...(result.usage ? { usage: result.usage } : {}),
        };
      }
      const cwd = resolveCwd(args.cwd);
      const git = await runGit(execFileImpl, ["diff", "--stat", "HEAD"], cwd, 5000);
      const diffStat = git.ok ? git.text.trim() : "";
      const untracked = await listUntrackedFiles(execFileImpl, cwd, 5000);
      const untrackedText = untracked.ok
        ? untracked.files.length
          ? untracked.files.join("\n")
          : "(无未跟踪文件)"
        : "(未跟踪文件枚举失败，已安全降级)";
      const diffStatContent = [
        diffStat || (git.ok ? "(无未提交改动)" : "(非 git 目录或 git 不可用，已安全降级)"),
        `【未跟踪文件（git ls-files --others --exclude-standard）】\n${untrackedText}`,
      ].join("\n\n");
      const goal = String(args.goal || args.query || args.prompt || "").trim();
      const outputLimit = args.verbose === true ? 20000 : 8000;
      const workerOutput = clipText(args.workerOutput, outputLimit);
      const testOutput = clipText(args.testOutput, outputLimit);
      const userContent = [
        `【目标】${goal || "(未提供)"}`,
        `【git diff --stat HEAD】\n${diffStatContent}`,
        workerOutput ? `【workerOutput】\n${workerOutput}` : "",
        testOutput ? `【testOutput】\n${testOutput}` : "",
        args.focus ? `【重点关注】\n${String(args.focus).trim()}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      const result = await callChatCompletion({
        cfg,
        apiKey,
        model,
        messages: [
          { role: "system", content: resolveSystemPrompt(roleCfg, JUDGE_SYSTEM) },
          { role: "user", content: userContent },
        ],
        maxTokens: ROLE_MAX_TOKENS.judge,
        reasoningEffort,
        jsonMode: true,
        timeoutMs: api.timeoutMs,
        fetchImpl,
        provider,
        role,
        sessionId,
        processSessionId,
        maxAttempts,
        retryDelayMs,
      });
      if (!result.ok) return failure(result);
      const parsed = extractJsonObject(stripCodeFences(result.text));
      if (!parsed) return { ok: false, role, model, error: "invalid_json_response" };
      let verdict = String(parsed.verdict || "").trim().toUpperCase();
      if (!["PASS", "WARN", "NEEDS_FIX"].includes(verdict)) verdict = "WARN";
      const summary =
        typeof parsed.summary === "string"
          ? parsed.summary.trim().slice(0, 800)
          : String(parsed.summary ?? "").slice(0, 800);
      const issues = normalizeStringArray(parsed.issues);
      let nextAction;
      if (typeof parsed.nextAction === "string" && parsed.nextAction.trim()) {
        nextAction = parsed.nextAction.trim().slice(0, 500);
      }
      return {
        ok: true,
        role,
        model,
        verdict,
        summary,
        issues,
        ...(nextAction ? { nextAction } : {}),
        ...(result.usage ? { usage: result.usage } : {}),
      };
    }

    // reviewer
    const cwd = resolveCwd(args.cwd);
    const maxDiffChars = Math.max(
      1,
      Number(roleCfg.maxDiffChars) || REVIEWER_DEFAULT_MAX_DIFF_CHARS
    );
    const fileList = normalizeFiles(args.files);
    let diffText = "";
    let sourceLabel = "git diff";
    if (fileList.length) {
      sourceLabel = "files";
      const collected = collectReviewerFiles(cwd, fileList, maxDiffChars);
      if (!collected.content && collected.skipped > 0) {
        return { ok: false, role, model, error: "no_safe_files" };
      }
      diffText = collected.content;
    } else {
      const git = await runGit(execFileImpl, ["diff", "HEAD"], cwd, 8000);
      diffText = git.ok ? git.text.trim() : "";
      sourceLabel = "git diff HEAD";
      if (!git.ok) sourceLabel = "git diff (unavailable, degraded)";
      const untracked = await listUntrackedFiles(execFileImpl, cwd, 5000);
      if (untracked.ok && untracked.files.length) {
        const header = diffText ? "\n\n--- untracked files ---\n" : "--- untracked files ---\n";
        const remaining = maxDiffChars - diffText.length - header.length;
        if (remaining > 0) {
          const collected = collectReviewerFiles(
            cwd,
            untracked.files,
            remaining,
            "untracked: "
          );
          if (collected.content) {
            diffText = `${diffText}${header}${collected.content}`;
            sourceLabel = `${sourceLabel} + untracked files`;
          }
        }
      }
    }
    if (diffText.length > maxDiffChars) {
      const marker = "\n...[truncated]";
      diffText = diffText.slice(0, Math.max(0, maxDiffChars - marker.length)) + marker;
    }
    const query = String(args.query || args.prompt || args.focus || "").trim();
    const userContent = [
      `【审查目标】${query || "独立红队审查：寻找缺陷、风险、遗漏"}`,
      `【来源】${sourceLabel}`,
      args.focus ? `【重点关注】${String(args.focus).trim()}` : "",
      `【待审内容】\n${diffText || "(无改动 / 非 git 目录且未指定 files)"}`,
    ]
      .filter(Boolean)
      .join("\n\n");
    const result = await callChatCompletion({
      cfg,
      apiKey,
      model,
      messages: [
        { role: "system", content: resolveSystemPrompt(roleCfg, REVIEWER_SYSTEM) },
        { role: "user", content: userContent },
      ],
      maxTokens: ROLE_MAX_TOKENS.reviewer,
      reasoningEffort,
      jsonMode: true,
      timeoutMs: api.timeoutMs,
      fetchImpl,
      provider,
      role,
      sessionId,
      processSessionId,
      maxAttempts,
      retryDelayMs,
    });
    if (!result.ok) return failure(result);
    const parsed = extractJsonObject(stripCodeFences(result.text));
    if (!parsed) return { ok: false, role, model, error: "invalid_json_response" };
    const p0 = normalizeStringArray(parsed.p0);
    const p1 = normalizeStringArray(parsed.p1);
    const p2 = normalizeStringArray(parsed.p2);
    let status = String(parsed.status || "").trim().toLowerCase();
    if (status !== "clean" && status !== "issues") {
      status = p0.length || p1.length || p2.length ? "issues" : "clean";
    }
    const summary = typeof parsed.summary === "string" ? parsed.summary.trim().slice(0, 800) : "";
    return {
      ok: true,
      role,
      model,
      status,
      p0,
      p1,
      p2,
      summary,
      ...(result.usage ? { usage: result.usage } : {}),
    };
  }

  async function testConnection(override = {}) {
    const opts = isPlainObject(override) ? override : {};
    const cfg = await getConfig();
    const api = isPlainObject(cfg.api) ? cfg.api : {};
    const provider = String(opts.provider || api.provider || "opencode-go").trim();
    const model = String(opts.model || api.defaultModel || "deepseek-v4.1-flash").trim();
    const started = Date.now();
    const latencyMs = () => Math.max(0, Date.now() - started);

    const configuredEnvName =
      typeof api.apiKeyEnv === "string" && api.apiKeyEnv.trim()
        ? api.apiKeyEnv.trim()
        : "OPENCODE_GO_API_KEY";
    const requestedEnvName =
      typeof opts.apiKeyEnv === "string" ? opts.apiKeyEnv.trim() : "";
    if (
      requestedEnvName &&
      requestedEnvName !== configuredEnvName &&
      requestedEnvName !== "OPENCODE_API_KEY"
    ) {
      return {
        ok: false,
        latencyMs: latencyMs(),
        provider,
        model,
        error: "api_key_env_not_allowed",
      };
    }

    const explicitApiKey = typeof opts.apiKey === "string" ? opts.apiKey.trim() : "";
    const configBaseUrl = String(api.baseUrl || "").trim();
    const hasBaseUrlOverride =
      typeof opts.baseUrl === "string" && opts.baseUrl.trim() !== "";
    const baseUrl = hasBaseUrlOverride ? opts.baseUrl.trim() : configBaseUrl;
    if (
      hasBaseUrlOverride &&
      normalizeBaseUrlForCompare(baseUrl) !== normalizeBaseUrlForCompare(configBaseUrl) &&
      !explicitApiKey
    ) {
      return {
        ok: false,
        latencyMs: latencyMs(),
        provider,
        model,
        error: "base_url_override_not_allowed",
      };
    }

    let apiKey = "";
    if (explicitApiKey) {
      apiKey = explicitApiKey;
    } else if (requestedEnvName) {
      apiKey =
        String(env[requestedEnvName] || "").trim() ||
        String(env.OPENCODE_API_KEY || "").trim();
    } else {
      apiKey = resolveApiKey(cfg, env);
    }
    if (!apiKey) {
      return { ok: false, latencyMs: latencyMs(), provider, model, error: "missing_api_key" };
    }
    if (!baseUrl) {
      return { ok: false, latencyMs: latencyMs(), provider, model, error: "missing_base_url" };
    }
    const timeoutMs = Math.min(Number(opts.timeoutMs) || Number(api.timeoutMs) || 60000, 30000);
    const tempCfg = {
      ...cfg,
      api: { ...api, provider, baseUrl, timeoutMs },
    };
    const result = await callChatCompletion({
      cfg: tempCfg,
      apiKey,
      model,
      messages: [
        {
          role: "system",
          content: "You are a connectivity probe. Reply with one short word: pong",
        },
        { role: "user", content: "ping" },
      ],
      maxTokens: 16,
      jsonMode: false,
      timeoutMs,
      fetchImpl,
      provider,
      role: "test",
      sessionId: pickSessionId(opts),
      processSessionId,
      maxAttempts,
      retryDelayMs,
    });
    if (!result.ok) {
      return {
        ok: false,
        latencyMs: latencyMs(),
        provider,
        model,
        error: result.error || result.reason || "api_error",
        ...(typeof result.retryable === "boolean" ? { retryable: result.retryable } : {}),
        ...(typeof result.attempts === "number" ? { attempts: result.attempts } : {}),
        ...(typeof result.status === "number" ? { status: result.status } : {}),
      };
    }
    const preview = String(result.text || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80);
    return {
      ok: true,
      latencyMs: latencyMs(),
      provider,
      model,
      replyPreview: preview || "(ok)",
    };
  }

  return {
    run,
    testConnection,
    describe,
  };
}

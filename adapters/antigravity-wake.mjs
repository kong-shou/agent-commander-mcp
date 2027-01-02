import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import * as commanderInbox from "./commander-inbox.mjs";
import { workerProfile } from "./worker-roles.mjs";
import { loadConfig, resolveApiKey } from "./commander-config.mjs";
import * as commanderJobs from "./commander-jobs.mjs";
import * as commanderLeases from "./commander-leases.mjs";
import { traceAppend } from "./commander-trace.mjs";

// Namespace imports keep this module loadable while the shared modules gain
// newer claim/heartbeat helpers, and bind to the real exports at call time.
const {
  formatInboxNotice,
  inboxAppendEvent,
  inboxConsumeEvent,
  inboxGet,
  inboxMark,
} = commanderInbox;
const {
  jobsList,
  jobsMark,
  jobsPending,
  jobsUpsert,
} = commanderJobs;
const { releaseByJobKey } = commanderLeases;

/**
 * Antigravity (反重力) completion delivery.
 *
 * Two channels deliver the same per-conversation inbox event, exactly once:
 *   1. Plugin hook injection (primary, in-context): the plugin's PreInvocation
 *      / PostInvocation / Stop hooks drain pending events for their conversation
 *      and inject them straight into the agent context (injectSteps / Stop
 *      continue). Hook delivery marks the event deliveredAt, so the wake pump
 *      below stays quiet.
 *   2. Idle wake (fallback for a conversation that already ended its turn):
 *      the local language server's `agentapi send-message` starts a new turn
 *      in that conversation with the formatted notice. This pump waits while
 *      the conversation is RUNNING (the hook should pick the event up); it
 *      sends once the conversation is IDLE (or after a long force window).
 *
 * The server writes the inbox event when a worker finishes; observe() marks
 * it consumed when the commander already read the result via worker_wait /
 * worker_status, suppressing both channels.
 */

const HUB_DIRS = [
  path.join(os.homedir(), ".gemini", "antigravity", "daemon"),
  path.join(os.homedir(), ".gemini", "antigravity-ide", "daemon"),
];

export const TOOL_LIMIT_CONTINUE_PROMPT =
  "请仅继续完成原任务中尚未完成的部分，不要重复已完成内容，也不要扩展任何未要求的新功能或优化。";

const TOOL_LIMIT_ERROR_CODE_RE = /tool[_\s-]?call[_\s-]?limit|TOOL_LIMIT/i;
// A legacy status snapshot could only prove a real limit screen via its
// whole response tail being the notice itself — never via a longer answer
// that merely starts with / quotes the wording.
const TOOL_LIMIT_LEGACY_TAIL_RE =
  /^(?:(?:工具调用(?:次数)?已达上限)(?:[，,。.！!\s]*(?:请稍后(?:再试|重试)?|请重试|请开启新对话|请开始新对话))?[。.!！\s]*|(?:tool call limit(?: reached)?|you(?:['’]ve| have) reached the tool[ -]call limit)(?:[.,!\s]*(?:please\s+)?try again later)?[.!]?\s*)$/i;
// Real Gemini tool-limit replies begin with the limit notice followed by a
// progress summary (often far longer than 200 chars), e.g.
// "工具调用次数已达上限，当前无法直接读写...". Anchor to the START and require
// a boundary right after the notice so a normal answer that merely quotes or
// explains the wording mid-sentence never matches (P1-16).
export const TOOL_LIMIT_LEADING_TEXT_RE =
  /^\s*(?:工具调用(?:次数)?已达上限|已达到?\s*工具调用(?:次数)?上限|tool call limit reached|you(?:['’]ve| have) reached the tool[ -]call limit)(?=$|[\s，,。.！!：:；;、）)])/i;

function matchesToolLimitErrorCode(value, depth = 0) {
  if (value === undefined || value === null || depth > 2) return false;
  if (typeof value === "string" || typeof value === "number") {
    return TOOL_LIMIT_ERROR_CODE_RE.test(String(value));
  }
  if (typeof value !== "object") return false;
  for (const key of ["code", "type", "errorCode", "reason", "name"]) {
    const field = value[key];
    if (
      (typeof field === "string" || typeof field === "number") &&
      TOOL_LIMIT_ERROR_CODE_RE.test(String(field))
    ) {
      return true;
    }
  }
  for (const key of ["error", "cause", "detail", "data"]) {
    const nested = value[key];
    if (nested && nested !== value && typeof nested === "object") {
      if (matchesToolLimitErrorCode(nested, depth + 1)) return true;
    }
  }
  return false;
}

/**
 * Hard signal: Gemini stopped because its tool-call limit was reached.
 *
 * Only real structured markers / system error codes count. Legacy status
 * snapshots are accepted only when state is "tool_limit" AND the response tail
 * is a short standalone limit notice (never a normal answer that merely
 * quotes or explains the limit wording).
 */
export function isToolLimitSnapshot(snap) {
  if (!snap || typeof snap !== "object") return false;
  const signal =
    typeof snap.toolLimitSignal === "string"
      ? snap.toolLimitSignal.trim().toLowerCase()
      : snap.toolLimitSignal;
  if (
    snap.toolLimitStructured === true ||
    snap.toolLimitUi === true ||
    signal === true ||
    signal === "ui" ||
    signal === "system_error"
  ) {
    return true;
  }
  if (
    matchesToolLimitErrorCode(snap.systemError) ||
    matchesToolLimitErrorCode(snap.structuredError) ||
    matchesToolLimitErrorCode(snap.errorCode) ||
    matchesToolLimitErrorCode(snap.code)
  ) {
    return true;
  }
  if (snap.state !== "tool_limit" || snap.hasToolLimit === false) return false;
  const tail = typeof snap.lastResponseTail === "string" ? snap.lastResponseTail.trim() : "";
  if (!tail) return false;
  const compact = tail.replace(/\s+/g, " ");
  if (TOOL_LIMIT_LEADING_TEXT_RE.test(compact)) {
    // A real limit reply with a progress summary is longer than a standalone
    // notice; short non-standalone fragments still rely on the strict legacy
    // rule below so a brief prose answer is not misread.
    if (compact.length > 200) return true;
  }
  if (compact.length > 200) return false;
  return TOOL_LIMIT_LEGACY_TAIL_RE.test(compact);
}

/**
 * True when a wake monitor is bound to a specific worker sessionId and the
 * polled snapshot carries a DIFFERENT non-empty sessionId (e.g. Doubao's
 * single SPA window was switched to another commander's conversation). Such a
 * snapshot must be skipped — never treated as this job's completion.
 */
export function isForeignSessionSnapshot(boundSessionId, snapshot) {
  const bound = String(boundSessionId || "").trim();
  if (!bound) return false;
  if (!snapshot || typeof snapshot !== "object") return true;
  const raw = snapshot.sessionId;
  if (raw === undefined || raw === null) return true;
  const actual = String(raw).trim();
  if (!actual) return true;
  return actual !== bound;
}

/**
 * Doubao assigns a real conversation id only after a brand-new chat has been
 * submitted, so a monitor armed from the send result can be bound to a
 * *provisional* UI id:
 *
 *   ?viewId=101  ->  /chat/local_8f2c1d6e  ->  /chat/38463238109075714
 *
 * Provisional ids are deliberately limited to well-known prefixes. A random
 * non-numeric string (e.g. a commander `conversationId` UUID) is NOT
 * provisional, so it can never be silently accepted as another worker's chat.
 */
const PROVISIONAL_SESSION_ID_RE = /^(?:local|tmp|temp|pending|draft|ephemeral)[_:-]/i;

export function isProvisionalSessionId(value) {
  const id = value === undefined || value === null ? "" : String(value).trim();
  if (!id) return false;
  if (/^\d+$/.test(id)) return false; // settled numeric chat id
  return PROVISIONAL_SESSION_ID_RE.test(id);
}

/**
 * Re-bind a wake monitor from a provisional session id to the concrete id the
 * SAME view settled on. Returns true when the monitor was re-bound.
 *
 * Without this, a job armed during the `local_*` window keeps a binding that
 * can never equal `/chat/<digits>`, so `isForeignSessionSnapshot` skips every
 * tick and the completion wake never fires.
 */
export function adoptPromotedSessionId(rec, snapshot) {
  if (!rec || typeof rec !== "object") return false;
  if (!snapshot || typeof snapshot !== "object") return false;
  const bound = String(rec.sessionId || "").trim();
  const actual = String(snapshot.sessionId || "").trim();
  if (!bound || !actual) return false;
  if (!isProvisionalSessionId(bound)) return false;
  if (isProvisionalSessionId(actual)) return false;
  const boundTarget = String(rec.targetId || "").trim();
  const actualTarget = String(snapshot.targetId || "").trim();
  // Unknown target on either side still means "same monitor", but two known and
  // different targets are a different surface and must stay foreign.
  if (boundTarget && actualTarget && boundTarget !== actualTarget) return false;
  rec.sessionId = actual;
  if (!Array.isArray(rec.sessionAliases)) rec.sessionAliases = [];
  if (!rec.sessionAliases.includes(bound)) rec.sessionAliases.push(bound);
  if (rec.sessionAliases.length > 8) rec.sessionAliases.splice(0, rec.sessionAliases.length - 8);
  return true;
}

/**
 * True when a wake monitor is bound to a specific CDP view (targetId) and the
 * polled snapshot reports a DIFFERENT view.
 *
 * This is the multi-view guard for Doubao: several `viewId` surfaces run their
 * own streams, so a monitor must only read the view that issued the request.
 * Unknown targetIds (older snapshots / workers that omit the field) stay
 * trusted so this can never turn into a false "foreign" verdict alone.
 */
export function isForeignTargetSnapshot(boundTargetId, snapshot) {
  const bound = String(boundTargetId || "").trim();
  if (!bound) return false;
  if (!snapshot || typeof snapshot !== "object") return false;
  const raw = snapshot.targetId;
  if (raw === undefined || raw === null) return false;
  const actual = String(raw).trim();
  if (!actual) return false;
  return actual !== bound;
}

function normalizeTailForCompare(text) {
  return String(text || "")
    .replace(/\r\n?/g, "\n")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function shingleSet(text) {
  const set = new Set();
  if (text.length < 3) {
    if (text) set.add(text);
    return set;
  }
  for (let i = 0; i <= text.length - 3; i += 1) set.add(text.slice(i, i + 3));
  return set;
}

/**
 * True when two tool_limit reply tails are identical or highly similar
 * (e.g. the same error repeated with only whitespace/minor padding changes).
 */
export function isSimilarToolLimitTail(left, right) {
  const a = normalizeTailForCompare(left);
  const b = normalizeTailForCompare(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const shorter = Math.min(a.length, b.length);
  const longer = Math.max(a.length, b.length);
  if (shorter >= 24 && (a.includes(b) || b.includes(a))) {
    return shorter / longer >= 0.6;
  }
  if (shorter < 12) return false;
  const x = a.slice(-2000);
  const y = b.slice(-2000);
  const setA = shingleSet(x);
  const setB = shingleSet(y);
  if (!setA.size || !setB.size) return false;
  let intersection = 0;
  for (const gram of setA) {
    if (setB.has(gram)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 && intersection / union >= 0.7;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function normalizeLsAddress(raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  return /^https?:\/\//i.test(value) ? value : `http://${value}`;
}

function readLiveHubs() {
  const hubs = [];
  for (const dir of HUB_DIRS) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!/^hub_.*\.json$/i.test(name)) continue;
      const file = path.join(dir, name);
      try {
        const json = JSON.parse(fs.readFileSync(file, "utf8"));
        const pid = Number(json?.pid);
        const httpPort = Number(json?.httpPort);
        if (!httpPort || !json?.csrfToken || !isPidAlive(pid)) continue;
        hubs.push({
          file,
          mtimeMs: fs.statSync(file).mtimeMs,
          pid,
          httpPort,
          csrfToken: String(json.csrfToken),
        });
      } catch {
        // ignore unreadable or half-written descriptors
      }
    }
  }
  hubs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return hubs;
}

function resolveAgentapiLauncher() {
  const envExe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  if (envExe && fs.existsSync(envExe)) {
    return { exePath: envExe, argsPrefix: ["agentapi"], source: "env" };
  }
  const batCandidates = [
    path.join(process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), ".gemini", "antigravity"), "bin", "agentapi.bat"),
    path.join(os.homedir(), ".gemini", "antigravity", "bin", "agentapi.bat"),
  ];
  for (const bat of batCandidates) {
    try {
      if (!fs.existsSync(bat)) continue;
      const match = fs.readFileSync(bat, "utf8").match(/"([^"\r\n]+\.exe)"/i);
      if (match && fs.existsSync(match[1])) {
        return { exePath: match[1], argsPrefix: ["agentapi"], source: "agentapi.bat" };
      }
    } catch {
      // try the next candidate
    }
  }
  const fallbacks = [
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Programs", "antigravity", "resources", "bin", "language_server.exe")
      : "",
  ].filter(Boolean);
  for (const exe of fallbacks) {
    if (fs.existsSync(exe)) return { exePath: exe, argsPrefix: ["agentapi"], source: "fallback" };
  }
  return null;
}

export function resolveWakeTransport() {
  const launcher = resolveAgentapiLauncher();
  let lsAddress = normalizeLsAddress(process.env.ANTIGRAVITY_LS_ADDRESS);
  let csrfToken = String(process.env.ANTIGRAVITY_CSRF_TOKEN || "");
  let source = lsAddress && csrfToken ? "env" : "";
  if (!lsAddress || !csrfToken) {
    const hubs = readLiveHubs();
    const preferred = hubs.find((h) => h.pid === process.ppid) || hubs[0];
    if (preferred) {
      lsAddress = `http://127.0.0.1:${preferred.httpPort}`;
      csrfToken = preferred.csrfToken;
      source = "hub";
    }
  }
  if (!lsAddress || !csrfToken) return { ok: false, reason: "antigravity_ls_not_found" };
  if (!launcher) return { ok: false, reason: "antigravity_agentapi_not_found" };
  return { ok: true, lsAddress, csrfToken, exePath: launcher.exePath, argsPrefix: launcher.argsPrefix, source };
}

async function postConversationService(transport, method, body, timeoutMs = 5000) {
  const res = await fetch(`${transport.lsAddress}/product.v1.ConversationService/${method}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      "x-antigravity-csrf-token": transport.csrfToken,
    },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  if (!res.ok) {
    const message = data?.message || data?.error || `HTTP ${res.status}`;
    throw new Error(`ConversationService.${method} failed: ${message}`);
  }
  return data || {};
}

/**
 * Detects the Commander's own conversation only when it is unambiguous:
 * exactly one conversation may be RUN_STATE_RUNNING. Zero or multiple running
 * conversations deliberately return ok:false instead of guessing by
 * updateTime (which could bind A's job to B's conversation).
 */
export async function detectRunningConversation(transport = resolveWakeTransport()) {
  if (!transport?.ok) {
    return {
      ok: false,
      conversationId: null,
      reason: "antigravity_wake_unavailable",
      runningCount: 0,
      runningIds: [],
    };
  }
  const data = await postConversationService(transport, "ListConversations", { pageSize: 50 });
  const list = Array.isArray(data.conversations) ? data.conversations : [];
  const running = list.filter(
    (c) => c && c.state && c.state.runState === "RUN_STATE_RUNNING"
  );
  const runningIds = running
    .map((c) => (c && c.id !== undefined && c.id !== null ? String(c.id) : ""))
    .filter(Boolean);
  if (running.length === 1 && runningIds.length === 1) {
    return {
      ok: true,
      conversationId: runningIds[0],
      runningCount: 1,
      runningIds,
    };
  }
  return {
    ok: false,
    conversationId: null,
    reason: "conversation_not_detected",
    runningCount: running.length,
    runningIds,
  };
}

/** Returns the unique RUNNING conversation ID, or null when ambiguous/absent. */
export async function detectRunningConversationId(transport = resolveWakeTransport()) {
  const detected = await detectRunningConversation(transport);
  return detected.ok ? detected.conversationId : null;
}

/** Reads a conversation's run state: RUN_STATE_RUNNING / RUN_STATE_IDLE / "" (unknown). */
export async function getConversationState(transport = resolveWakeTransport(), conversationId) {
  if (!transport?.ok) throw new Error(transport?.reason || "antigravity_wake_unavailable");
  const data = await postConversationService(transport, "GetConversation", { conversationId });
  const conversation = data?.conversation || data;
  return conversation?.state?.runState || "";
}

/**
 * Sends a title + message into an Antigravity conversation through the
 * product's own `agentapi send-message`. On an idle conversation with history
 * this starts a new turn there (verified against the running App).
 */
export function sendWakeMessage({ conversationId, title = "子助手完工通知", content }, transport = resolveWakeTransport()) {
  return new Promise((resolve) => {
    if (!transport?.ok) {
      return resolve({ ok: false, error: transport?.reason || "antigravity_wake_unavailable" });
    }
    const args = [
      ...(transport.argsPrefix || ["agentapi"]),
      "send-message",
      ...(title ? [`--title=${title}`] : []),
      conversationId,
      content,
    ];
    let child;
    try {
      child = spawn(transport.exePath, args, {
        env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: transport.lsAddress, ANTIGRAVITY_CSRF_TOKEN: transport.csrfToken },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      return resolve({ ok: false, error: String(err?.message || err) });
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      done({ ok: false, error: "agentapi_send_message_timeout" });
    }, 20000);
    if (timer.unref) timer.unref();
    child.stdout.on("data", (buf) => {
      stdout += buf.toString("utf8");
    });
    child.stderr.on("data", (buf) => {
      stderr += buf.toString("utf8");
    });
    child.on("error", (err) => done({ ok: false, error: String(err?.message || err) }));
    child.on("close", (code) => {
      const text = (stdout || "").trim();
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      if (parsed && parsed.response && parsed.response.sendMessage) {
        return done({ ok: true, recipientId: parsed.response.sendMessage.recipientId });
      }
      const error = parsed?.error || (stderr || text || `agentapi_exit_${code}`).slice(0, 500);
      done({ ok: false, error, exitCode: code });
    });
  });
}

function defaultLog() {}

function readWakeConfig() {
  try {
    const cfg = loadConfig();
    return {
      wake: cfg?.wake && typeof cfg.wake === "object" ? cfg.wake : {},
      geminiWeb:
        cfg?.workers?.geminiWeb && typeof cfg.workers.geminiWeb === "object"
          ? cfg.workers.geminiWeb
          : {},
    };
  } catch {
    return { wake: {}, geminiWeb: {} };
  }
}

function isFilterPermissionWakeEnabled() {
  return readWakeConfig().geminiWeb.filterPermissionWake !== false;
}

/**
 * Returns true if the response tail is a Gemini Bridge browser permission card
 * (which the browser auto-confirms) rather than a real final reply.
 */
export function isPermissionPromptText(text) {
  const s = String(text || "");
  return /要允许\s*Gemini\s*使用/.test(s) && /允许一次|始终允许/.test(s);
}

/**
 * Returns true while a web worker is still actively executing or sitting on a
 * transient browser-auto-confirmed permission prompt (must NOT wake early).
 */
export function isTransientWebState(snap, opts = {}) {
  if (!snap || typeof snap !== "object") return false;
  if (snap.state === "running") return true;
  const filterPermissionWake =
    opts && typeof opts.filterPermissionWake === "boolean"
      ? opts.filterPermissionWake
      : isFilterPermissionWakeEnabled();
  if (!filterPermissionWake) return false;
  if (snap.state === "waiting_permission") return true;
  if (snap.hasPendingPermission === true) return true;
  if (isPermissionPromptText(snap.lastResponseTail)) return true;
  return false;
}

/**
 * Builds the post-send completion baseline from the worker send result
 * (`send_doubao_prompt.js` records responseCountBefore / lastResponseTailBefore
 * on the page it actually sends into, which may be a freshly switched
 * conversation or workspace). Never reuse the pre-switch baseline.
 */
export function resolvePostSendBaseline(result) {
  if (!result || typeof result !== "object") return null;
  return {
    responseCount: result.responseCountBefore,
    lastResponseTail: result.lastResponseTailBefore,
  };
}

function normalizeIssues(issues) {
  if (Array.isArray(issues)) {
    return issues
      .map((item) => (typeof item === "string" ? item : JSON.stringify(item)))
      .map((text) => String(text || "").replace(/\s+/g, " ").trim())
      .filter(Boolean);
  }
  if (typeof issues === "string" && issues.trim()) {
    return [issues.replace(/\s+/g, " ").trim()];
  }
  return [];
}

/** Compact one-line judge banner prepended to the inbox preview. */
export function formatJudgeBanner(judge = {}) {
  if (!judge || judge.ok === false || judge.error) {
    const err = String(judge?.error || "judge_failed").replace(/\s+/g, " ").trim().slice(0, 200);
    return `[judge: error] ${err}`;
  }
  const verdict = String(judge.verdict || "WARN").trim().toUpperCase();
  const summary = String(judge.summary || "").replace(/\s+/g, " ").trim().slice(0, 300);
  const issues = normalizeIssues(judge.issues).slice(0, 5);
  let banner = `[judge: ${verdict}]${summary ? ` ${summary}` : ""}`;
  if (issues.length) banner += ` | issues: ${issues.join("; ")}`;
  if (judge.note) banner += ` | ${String(judge.note).replace(/\s+/g, " ").trim()}`;
  return banner;
}

/** Compact repair prompt sent straight back to the original worker session. */
export function buildFixPrompt({ summary, issues, nextAction, autoRetryCount, singleLine = false } = {}) {
  const list = normalizeIssues(issues).slice(0, 8).map((item) => String(item).replace(/\s+/g, " ").trim()).filter(Boolean);
  const lines = [
    `【自动验收打回 · 第 ${Number(autoRetryCount) || 1} 次修复】`,
    summary ? `判决摘要：${String(summary).replace(/\s+/g, " ").trim()}` : "",
    list.length ? `需修复问题：${singleLine ? list.map((issue, index) => `${index + 1}. ${issue}`).join("；") : ""}` : "",
    ...(singleLine ? [] : list.map((issue, index) => `${index + 1}. ${issue}`)),
    nextAction ? `建议下一步：${String(nextAction).replace(/\s+/g, " ").trim()}` : "",
    "请直接在原任务上修复以上问题并运行相关验证；完成后简要汇报改动与测试结果。",
  ].filter(Boolean);
  return lines.join(singleLine ? "；" : "\n");
}

function buildPreview(kind, snapshot) {
  if (!snapshot) return "";
  const raw =
    kind === "cli"
      ? snapshot.exitCode === 0
        ? snapshot.stdoutTail || snapshot.stderrTail
        : snapshot.stderrTail || snapshot.stdoutTail
      : snapshot.lastResponseTail;
  const text = String(raw || "").replace(/\r\n/g, "\n").trim();
  return text.length > 1500 ? text.slice(-1500) : text;
}

/**
 * Tracks dispatched workers, writes one inbox event on completion, and runs
 * the idle-wake pump. Hook injection (plugin/scripts/inbox-hook.mjs) shares
 * the same inbox file.
 *
 * arm():
 *   kind "cli": poll() returns status snapshots; done when state !== "running".
 *   kind "web": done once state was "running" and later stops, or response
 *               counters moved past the pre-send baseline (or idle give-up).
 * observe(worker, jobId): commander already read the finished result via
 *   worker_wait / worker_status -> inbox event consumed, pump cancelled.
 */
export function createWakeManager(deps = {}) {
  const records = new Map();
  let generationSeq = 0;
  let claimSeq = 0;
  const WAKE_CLAIM_TTL_MS = 60 * 1000;
  const now = deps.now || (() => Date.now());
  const schedule = deps.setTimeout || setTimeout;
  const unschedule = deps.clearTimeout || clearTimeout;
  const send = deps.sendMessage || sendWakeMessage;
  const getState = deps.getConversationState || getConversationState;
  const resolveTransport = deps.resolveTransport || resolveWakeTransport;
  const log = deps.log || defaultLog;
  const revertCheck = typeof deps.revertCheck === "function" ? deps.revertCheck : null;

  // Claim emulation over inboxGet/inboxMark for harnesses (or older shared
  // modules) that do not inject the atomic claim/ack/release functions.
  function fallbackClaimEvent(eventId, via, opts = {}) {
    if (!eventId) return null;
    const evt = inbox.get(eventId);
    if (!evt) return null;
    if (evt.deliveredAt || evt.consumedAt) return null;
    const at =
      typeof opts?.now === "number" && Number.isFinite(opts.now) ? opts.now : now();
    if (evt.deliveryClaimId) {
      const expires = Date.parse(String(evt.deliveryClaimExpiresAt || ""));
      if (!Number.isFinite(expires) || expires > at) return null;
    }
    const ttlMs = Math.max(
      1000,
      Number(opts?.claimTtlMs) || Number(opts?.ttlMs) || WAKE_CLAIM_TTL_MS
    );
    const claimId = `wake-claim-${at}-${process.pid || 0}-${++claimSeq}`;
    const patch = {
      deliveryClaimId: claimId,
      deliveringAt: new Date(at).toISOString(),
      deliveringVia: via || "agentapi-wake",
      deliveryClaimExpiresAt: new Date(at + ttlMs).toISOString(),
    };
    try {
      inbox.mark(eventId, patch);
    } catch {
      return null;
    }
    const after = inbox.get(eventId);
    return { ...(after || evt), ...patch };
  }

  function fallbackAckClaim(eventId, claimId, opts = {}) {
    if (!eventId) return null;
    const evt = inbox.get(eventId);
    if (!evt) return null;
    if (!claimId || evt.deliveryClaimId !== claimId) return null;
    const patch = {
      deliveredAt: new Date(now()).toISOString(),
      deliveredVia: opts?.via || "agentapi-wake",
      deliveryClaimId: null,
      deliveringAt: null,
      deliveringVia: null,
      deliveryClaimExpiresAt: null,
    };
    try {
      inbox.mark(eventId, patch);
    } catch {
      return null;
    }
    return { ...evt, ...patch };
  }

  function fallbackReleaseClaim(eventId, claimId) {
    if (!eventId || !claimId) return false;
    const evt = inbox.get(eventId);
    if (!evt || !evt.deliveryClaimId || evt.deliveryClaimId !== claimId) return false;
    try {
      inbox.mark(eventId, {
        deliveryClaimId: null,
        deliveringAt: null,
        deliveringVia: null,
        deliveryClaimExpiresAt: null,
      });
      return true;
    } catch {
      return false;
    }
  }

  const hasCustomInboxStore = Boolean(
    deps.inboxAppend || deps.inboxGet || deps.inboxMark || deps.inboxConsume
  );
  const moduleClaim =
    typeof commanderInbox.inboxClaimEvent === "function" ? commanderInbox.inboxClaimEvent : null;
  const moduleAck =
    typeof commanderInbox.inboxAckClaim === "function" ? commanderInbox.inboxAckClaim : null;
  const moduleRelease =
    typeof commanderInbox.inboxReleaseClaim === "function"
      ? commanderInbox.inboxReleaseClaim
      : null;
  const inbox = {
    appendEvent: deps.inboxAppend || inboxAppendEvent,
    get: deps.inboxGet || inboxGet,
    mark: deps.inboxMark || inboxMark,
    consume: deps.inboxConsume || inboxConsumeEvent,
    format: deps.inboxFormat || formatInboxNotice,
    claim:
      typeof deps.inboxClaimEvent === "function"
        ? deps.inboxClaimEvent
        : moduleClaim && !hasCustomInboxStore
        ? moduleClaim
        : fallbackClaimEvent,
    ack:
      typeof deps.inboxAckClaim === "function"
        ? deps.inboxAckClaim
        : moduleAck && !hasCustomInboxStore
        ? moduleAck
        : fallbackAckClaim,
    release:
      typeof deps.inboxReleaseClaim === "function"
        ? deps.inboxReleaseClaim
        : moduleRelease && !hasCustomInboxStore
        ? moduleRelease
        : fallbackReleaseClaim,
  };
  const profileOf = deps.workerProfile || workerProfile;
  const jobs = {
    upsert: typeof deps.jobsUpsert === "function" ? deps.jobsUpsert : jobsUpsert,
    mark: typeof deps.jobsMark === "function" ? deps.jobsMark : jobsMark,
    pending: typeof deps.jobsPending === "function" ? deps.jobsPending : jobsPending,
    list: typeof deps.jobsList === "function" ? deps.jobsList : jobsList,
    touch:
      typeof deps.jobsTouch === "function"
        ? deps.jobsTouch
        : typeof deps.jobsUpsert === "function"
        ? () => null
        : typeof commanderJobs.jobsTouch === "function"
        ? commanderJobs.jobsTouch
        : null,
  };
  const releaseLease =
    typeof deps.releaseByJobKey === "function" ? deps.releaseByJobKey : releaseByJobKey;
  const renewLease =
    typeof deps.renewLeasesByJobKey === "function"
      ? deps.renewLeasesByJobKey
      : typeof commanderLeases.renewLeasesByJobKey === "function"
      ? commanderLeases.renewLeasesByJobKey
      : null;
  const customRenewLease = typeof deps.renewLeasesByJobKey === "function";
  const customTouchJob = typeof deps.jobsTouch === "function";
  function safeReleaseLease(rec) {
    if (!rec || !rec.key) return;
    if (
      rec.kind !== "web" &&
      rec.worker !== "gemini-web" &&
      rec.worker !== "doubao"
    ) {
      return;
    }
    try {
      releaseLease(rec.key);
    } catch (err) {
      log(`[agent-commander] lease release failed: ${err?.message || err}`);
    }
  }
  function safeRenewLease(rec) {
    if (!rec || !rec.key || rec.done) return;
    if (
      rec.kind !== "web" &&
      rec.worker !== "gemini-web" &&
      rec.worker !== "doubao"
    ) {
      return;
    }
    if (typeof renewLease !== "function") return;
    try {
      // The default module writes the real lease state file. Tests often use a
      // synthetic clock starting at 0; never stamp real leases with epoch 0
      // (custom injected renewers still receive the manager clock).
      renewLease(rec.key, {
        ttlMs: rec.leaseTtlMs,
        now: customRenewLease ? now() : Date.now(),
      });
    } catch (err) {
      log(`[agent-commander] lease renew failed: ${err?.message || err}`);
    }
  }
  function safeTouchJob(rec) {
    if (!rec || !rec.key || rec.done) return;
    if (typeof jobs.touch !== "function") return;
    try {
      jobs.touch(rec.key, rec.ownerInstanceId || undefined, {
        now: customTouchJob ? now() : Date.now(),
      });
    } catch (err) {
      log(`[agent-commander] jobs touch failed: ${err?.message || err}`);
    }
  }

  function isCurrentRec(rec) {
    if (!rec) return false;
    const current = records.get(rec.key);
    return Boolean(
      current === rec &&
        rec.generation === current.generation &&
        !rec.closed &&
        !rec.cancelled &&
        !rec.superseded
    );
  }

  function isWakeStale(rec) {
    if (!rec) return true;
    return Boolean(rec.observed || !isCurrentRec(rec));
  }

  function settleObservedIfCurrent(rec) {
    if (!rec || !isCurrentRec(rec)) return;
    safeConsume(rec.eventId, "observe-before-finalize");
    markJob(rec, "observed", { reason: "observed" });
    safeReleaseLease(rec);
  }

  // True when an awaited continuation must stop: observed, closed, superseded,
  // or replaced by a newer generation with the same key.
  function stopIfStale(rec) {
    if (!rec) return true;
    if (rec.observed) {
      settleObservedIfCurrent(rec);
      return true;
    }
    return !isCurrentRec(rec);
  }

  function supersedeRecord(oldRec) {
    if (!oldRec) return;
    if (oldRec.timer) {
      unschedule(oldRec.timer);
      oldRec.timer = null;
    }
    if (oldRec.pumpTimer) {
      unschedule(oldRec.pumpTimer);
      oldRec.pumpTimer = null;
    }
    oldRec.superseded = true;
    oldRec.cancelled = true;
    oldRec.closed = true;
    oldRec.done = true;
    markJob(oldRec, "superseded", { reason: "superseded" });
    safeReleaseLease(oldRec);
  }

  function scheduleWakePump(rec, delayMs) {
    if (!rec || !rec.armed) return;
    if (isWakeStale(rec)) return;
    if (rec.pumpTimer) {
      unschedule(rec.pumpTimer);
      rec.pumpTimer = null;
    }
    const wait = Math.max(0, Number(delayMs) || 0);
    rec.pumpTimer = schedule(() => {
      rec.pumpTimer = null;
      return runWake(rec);
    }, wait);
    if (rec.pumpTimer && rec.pumpTimer.unref) rec.pumpTimer.unref();
  }

  function schedulePump(rec) {
    scheduleWakePump(rec, rec.pumpIntervalMs);
  }

  async function releaseInboxClaim(rec, claimId) {
    if (!rec || !rec.eventId || !claimId) return false;
    try {
      return Boolean(await inbox.release(rec.eventId, claimId));
    } catch (err) {
      log(`[agent-commander] inbox release claim failed: ${err?.message || err}`);
      return false;
    }
  }

  async function ackInboxDelivery(rec, claimId) {
    if (!rec || !rec.eventId) return true;
    let acked = null;
    try {
      acked = await inbox.ack(rec.eventId, claimId, { via: "agentapi-wake", now: now() });
    } catch (err) {
      log(`[agent-commander] inbox ack failed: ${err?.message || err}`);
    }
    if (acked) return true;
    let latest = null;
    try {
      latest = inbox.get(rec.eventId);
    } catch {
      return false;
    }
    if (!latest) return false;
    if (latest.deliveredAt) return true;
    if (latest.consumedAt) return false;
    if (!claimId || latest.deliveryClaimId !== claimId) return false;
    safeMark(rec.eventId, {
      deliveredAt: new Date(now()).toISOString(),
      deliveredVia: "agentapi-wake",
      deliveryClaimId: null,
      deliveringAt: null,
      deliveringVia: null,
      deliveryClaimExpiresAt: null,
    });
    return true;
  }

  function deriveAdapterJobId(jobId) {
    const raw = jobId === undefined || jobId === null ? "" : String(jobId).trim();
    if (!raw) return null;
    const hashIndex = raw.lastIndexOf("#");
    return hashIndex > 0 ? raw.slice(0, hashIndex) : raw;
  }

  function collectSendOverrides(sendRes) {
    const overrides = {};
    if (!sendRes || typeof sendRes !== "object") return overrides;
    if (sendRes.jobId !== undefined && sendRes.jobId !== null && String(sendRes.jobId).trim() !== "") {
      overrides.jobId = sendRes.jobId;
    }
    if (
      sendRes.adapterJobId !== undefined &&
      sendRes.adapterJobId !== null &&
      String(sendRes.adapterJobId).trim() !== ""
    ) {
      overrides.adapterJobId = sendRes.adapterJobId;
    }
    if (
      sendRes.sessionId !== undefined &&
      sendRes.sessionId !== null &&
      String(sendRes.sessionId).trim() !== ""
    ) {
      overrides.sessionId = sendRes.sessionId;
    }
    if (
      sendRes.targetId !== undefined &&
      sendRes.targetId !== null &&
      String(sendRes.targetId).trim() !== ""
    ) {
      overrides.targetId = sendRes.targetId;
    }
    if (
      sendRes.urlContains !== undefined &&
      sendRes.urlContains !== null &&
      String(sendRes.urlContains).trim() !== ""
    ) {
      overrides.urlContains = sendRes.urlContains;
    }
    if (typeof sendRes.cwd === "string" && sendRes.cwd.trim()) {
      overrides.cwd = sendRes.cwd;
    }
    return overrides;
  }

  const loadConfigDep = typeof deps.loadConfig === "function" ? deps.loadConfig : loadConfig;
  const autoGateHook = typeof deps.autoGate === "function" ? deps.autoGate : null;
  const sendFixHook = typeof deps.sendFix === "function" ? deps.sendFix : null;
  const continueCheckHook =
    typeof deps.continueCheck === "function"
      ? deps.continueCheck
      : typeof deps.judgeContinue === "function"
      ? deps.judgeContinue
      : null;
  const sendContinueHook =
    typeof deps.sendContinue === "function" ? deps.sendContinue : sendFixHook;
  const env = deps.env && typeof deps.env === "object" ? deps.env : process.env;
  const trace = typeof deps.traceAppend === "function" ? deps.traceAppend : traceAppend;

  function safeTrace(event) {
    try {
      trace(event);
    } catch {}
  }

  function traceGate(rec, status, summary, extra = {}) {
    if (!rec) return;
    safeTrace({
      kind: "gate",
      from: rec.conversationId || "commander",
      to: rec.worker,
      ...(rec.key ? { jobKey: rec.key } : {}),
      ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
      ...(rec.conversationId ? { conversationId: rec.conversationId } : {}),
      status: String(status || "WARN"),
      summary: String(summary || status || "gate").replace(/\s+/g, " ").slice(0, 300),
      ...(extra.durationMs !== undefined
        ? { durationMs: Math.max(0, Number(extra.durationMs) || 0) }
        : {}),
      ...(extra.usage ? { usage: extra.usage } : {}),
      meta: {
        mode: extra.mode || "autoGate",
        ...(extra.meta || {}),
      },
    });
  }

  function traceComplete(rec, status, summary, extra = {}) {
    if (!rec) return;
    safeTrace({
      kind: "complete",
      from: rec.conversationId || "commander",
      to: rec.worker,
      ...(rec.key ? { jobKey: rec.key } : {}),
      ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
      ...(rec.conversationId ? { conversationId: rec.conversationId } : {}),
      status: String(status || "ok"),
      summary: String(summary || status || "complete").replace(/\s+/g, " ").slice(0, 300),
      durationMs: Math.max(0, Number(now() - (rec.startedAt || now())) || 0),
      meta: {
        ...(rec.jobId ? { jobId: rec.jobId } : {}),
        ...(extra.exitCode !== undefined && extra.exitCode !== null
          ? { exitCode: extra.exitCode }
          : {}),
        observed: Boolean(rec.observed),
        timedOut: Boolean(rec.timedOut),
        ...(extra.meta || {}),
      },
    });
  }

  function readJudgeConfig() {
    try {
      const cfg = loadConfigDep();
      const judge = cfg?.api?.roles?.judge;
      if (!judge || typeof judge !== "object") {
        return { enabled: false, autoGate: false, maxAutoRetries: 0 };
      }
      const max = Number(judge.maxAutoRetries);
      return {
        enabled: judge.enabled === true,
        autoGate: judge.autoGate === true,
        maxAutoRetries: Number.isFinite(max) && max >= 0 ? Math.floor(max) : 1,
      };
    } catch {
      return { enabled: false, autoGate: false, maxAutoRetries: 0 };
    }
  }

  function readToolLimitConfig() {
    let cfg = {};
    try {
      const loaded = loadConfigDep();
      if (loaded && typeof loaded === "object") cfg = loaded;
    } catch {
      cfg = {};
    }
    const geminiWeb =
      cfg?.workers?.geminiWeb && typeof cfg.workers.geminiWeb === "object"
        ? cfg.workers.geminiWeb
        : {};
    const maxRaw = Number(geminiWeb.maxToolLimitContinues);
    const maxToolLimitContinues = Number.isFinite(maxRaw)
      ? Math.min(10, Math.max(1, Math.floor(maxRaw)))
      : 3;
    const api = cfg?.api && typeof cfg.api === "object" ? cfg.api : {};
    const judgeRole = api.roles?.judge;
    const judgeEnabled = !judgeRole || judgeRole.enabled !== false;
    let apiKeyPresent = false;
    try {
      apiKeyPresent = Boolean(resolveApiKey(cfg, env));
    } catch {
      apiKeyPresent = false;
    }
    if (!apiKeyPresent) {
      apiKeyPresent = api.configured === true || api.hasApiKey === true;
    }
    return {
      autoContinueOnToolLimit: geminiWeb.autoContinueOnToolLimit === true,
      maxToolLimitContinues,
      judgeBeforeContinue: geminiWeb.judgeBeforeContinue !== false,
      judgeAvailable: api.enabled !== false && judgeEnabled && apiKeyPresent,
    };
  }

  function persistJob(rec) {
    if (!rec || !rec.armed || rec.persist === false) return;
    const record = {
      key: rec.key,
      worker: rec.worker,
      jobId: rec.jobId,
      adapterJobId: rec.adapterJobId || null,
      sessionId: rec.sessionId || null,
      kind: rec.kind,
      conversationId: rec.conversationId,
      targetId: rec.targetId || null,
      urlContains: rec.urlContains || null,
      baseline: rec.baseline || null,
      title: rec.title,
      ...(rec.goal ? { goal: rec.goal } : {}),
      ...(rec.cwd ? { cwd: rec.cwd } : {}),
      autoRetryCount: Number(rec.autoRetryCount) || 0,
      toolLimitContinues: Math.max(0, Math.floor(Number(rec.toolLimitContinues) || 0)),
      lastToolLimitTail: typeof rec.lastToolLimitTail === "string" ? rec.lastToolLimitTail : "",
      createdAt: rec.createdAt,
      ...(rec.ownerInstanceId ? { ownerInstanceId: rec.ownerInstanceId } : {}),
      state: "pending",
    };
    try {
      jobs.upsert(record);
    } catch (err) {
      log(`[agent-commander] jobs upsert failed: ${err?.message || err}`);
    }
  }

  function markJob(rec, state, extra = {}) {
    if (!rec || !rec.key || rec.persist === false) return;
    try {
      jobs.mark(rec.key, { state, ...extra });
    } catch (err) {
      log(`[agent-commander] jobs mark failed: ${err?.message || err}`);
    }
  }

  function canAutoContinue(rec) {
    if (!rec) return false;
    if (rec.sessionId) return true;
    if (rec.targetId && (rec.kind === "web" || rec.worker === "gemini-web" || rec.worker === "doubao")) {
      return true;
    }
    return false;
  }

  function isNormalCompletion(rec, status, exitCode) {
    if (rec.timedOut) return false;
    const state = String(status || "").toLowerCase();
    if (["error", "failed", "cancelled", "canceled", "aborted", "tool_limit"].includes(state)) {
      return false;
    }
    if (rec.kind === "cli" && exitCode !== 0) return false;
    return true;
  }

  async function runAutoGateJudge(rec, workerOutput) {
    try {
      const res = await autoGateHook({
        worker: rec.worker,
        kind: rec.kind,
        key: rec.key,
        jobId: rec.jobId,
        sessionId: rec.sessionId,
        targetId: rec.targetId,
        urlContains: rec.urlContains,
        conversationId: rec.conversationId,
        cwd: rec.cwd || undefined,
        goal: rec.goal || "",
        workerOutput,
        autoRetryCount: rec.autoRetryCount,
      });
      if (res && typeof res === "object" && res.ok !== false && typeof res.verdict === "string") {
        return res;
      }
      return { ok: false, error: String(res?.error || "invalid_judge_result") };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  }

  function rearmRecord(rec, overrides = {}) {
    const hasOverride = (key) =>
      Object.prototype.hasOwnProperty.call(overrides, key) && overrides[key] !== undefined;
    const nextJobId = hasOverride("jobId") ? overrides.jobId : rec.jobId;
    const nextAdapterJobId = hasOverride("adapterJobId")
      ? overrides.adapterJobId
        ? String(overrides.adapterJobId)
        : null
      : hasOverride("jobId")
      ? deriveAdapterJobId(nextJobId)
      : rec.adapterJobId || null;
    const result = arm({
      key: rec.key,
      worker: rec.worker,
      profile: rec.profile,
      jobId: nextJobId,
      adapterJobId: nextAdapterJobId,
      kind: rec.kind,
      poll: rec.poll,
      baseline: hasOverride("baseline") ? overrides.baseline : rec.baseline,
      conversationId: rec.conversationId,
      transport: rec.transport,
      title: rec.title,
      sessionId: hasOverride("sessionId") ? overrides.sessionId : rec.sessionId,
      targetId: hasOverride("targetId") ? overrides.targetId : rec.targetId,
      urlContains: hasOverride("urlContains") ? overrides.urlContains : rec.urlContains,
      goal: rec.goal,
      cwd: hasOverride("cwd") ? overrides.cwd : rec.cwd,
      autoRetryCount: hasOverride("autoRetryCount") ? overrides.autoRetryCount : rec.autoRetryCount,
      toolLimitContinues: hasOverride("toolLimitContinues")
        ? overrides.toolLimitContinues
        : rec.toolLimitContinues,
      lastToolLimitTail: hasOverride("lastToolLimitTail")
        ? overrides.lastToolLimitTail
        : rec.lastToolLimitTail,
      createdAt: rec.createdAt,
      pollMs: rec.pollMs,
      firstDelayMs: rec.firstDelayMs,
      wakeDelayMs: rec.wakeDelayMs,
      pumpIntervalMs: rec.pumpIntervalMs,
      maxWaitMs: rec.maxWaitMs,
      maxWakeWaitMs: rec.maxWakeWaitMs,
      forceWakeAfterMs: rec.forceWakeAfterMs,
      idleGiveUpMs: rec.idleGiveUpMs,
      leaseTtlMs: rec.leaseTtlMs,
      persist: rec.persist,
      ownerInstanceId: rec.ownerInstanceId || undefined,
    });
    // A failed re-arm (wake disabled/transport lost) must not orphan the
    // finishing record: restore it as current so finalize can still notify.
    if (!result || result.armed !== true) {
      if (records.get(rec.key) !== rec) records.set(rec.key, rec);
    }
    return result;
  }

  function resolveContinueBaseline(rec, sendRes, snapshot) {
    if (sendRes && sendRes.baseline !== undefined) return sendRes.baseline;
    if (sendRes && (sendRes.lastResponseTailBefore !== undefined || sendRes.switchedConversation)) {
      return resolvePostSendBaseline(sendRes);
    }
    if (sendRes && typeof sendRes.responseCountBefore === "number") {
      return {
        responseCount: sendRes.responseCountBefore,
        lastResponseTail:
          typeof snapshot?.lastResponseTail === "string" ? snapshot.lastResponseTail : "",
      };
    }
    if (snapshot && typeof snapshot.responseCount === "number") {
      return {
        responseCount: snapshot.responseCount,
        lastResponseTail:
          typeof snapshot.lastResponseTail === "string" ? snapshot.lastResponseTail : "",
      };
    }
    return rec.baseline || null;
  }

  async function handleToolLimitAutoContinue(rec, snapshot, preview) {
    const cfg = readToolLimitConfig();
    if (!cfg.autoContinueOnToolLimit) return { handled: false };
    const stale = () => ({
      handled: true,
      continued: false,
      aborted: true,
      stale: true,
      banner: "",
    });
    if (stopIfStale(rec)) return stale();
    const tail = typeof snapshot?.lastResponseTail === "string" ? snapshot.lastResponseTail : "";
    const currentCount = Math.max(0, Math.floor(Number(rec.toolLimitContinues) || 0));
    const max = cfg.maxToolLimitContinues;
    const abort = (reason, gateStatus = "ABORT", extra = {}) => {
      traceGate(rec, gateStatus, reason, { mode: "continue_check", ...extra });
      return {
        handled: true,
        continued: false,
        banner: `[tool_limit: aborted] ${String(reason || "aborted")
          .replace(/\s+/g, " ")
          .trim()}`,
      };
    };

    if (currentCount >= max) {
      return abort(
        `已达到最大自动续跑次数 (${currentCount}/${max})，停止自动续跑并唤醒总指挥`
      );
    }
    if (rec.lastToolLimitTail && isSimilarToolLimitTail(rec.lastToolLimitTail, tail)) {
      return abort(
        "检测到与上次 tool_limit 回复尾部高度相似（疑似卡死或死循环），停止自动续跑并唤醒总指挥"
      );
    }

    if (cfg.judgeBeforeContinue && cfg.judgeAvailable) {
      if (!continueCheckHook) {
        return abort("continue_check 裁判通道未配置，停止自动续跑并唤醒总指挥");
      }
      let judgeRes;
      try {
        judgeRes = await continueCheckHook({
          worker: rec.worker,
          kind: rec.kind,
          key: rec.key,
          jobId: rec.jobId,
          sessionId: rec.sessionId,
          targetId: rec.targetId,
          urlContains: rec.urlContains,
          conversationId: rec.conversationId,
          cwd: rec.cwd || undefined,
          goal: rec.goal || "",
          workerOutput: preview,
          reason: "tool_limit",
          toolLimitContinues: currentCount,
          maxToolLimitContinues: max,
        });
      } catch (err) {
        if (stopIfStale(rec)) return stale();
        return abort(`continue_check 异常: ${String(err?.message || err).slice(0, 300)}`);
      }
      if (stopIfStale(rec)) return stale();
      if (!judgeRes || typeof judgeRes !== "object") {
        return abort("continue_check 返回无效结果，停止自动续跑并唤醒总指挥");
      }
      const verdict = String(judgeRes.verdict || "").trim().toUpperCase();
      const judgeSummary = String(judgeRes.summary || judgeRes.error || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 300);
      const gateStatus =
        judgeRes.ok === false
          ? "ABORT"
          : verdict === "CONTINUE" || verdict === "DONE" || verdict === "ABORT"
          ? verdict
          : "ABORT";
      if (judgeRes.ok === false || verdict !== "CONTINUE") {
        const label = verdict || "ABORT";
        return abort(
          `judge ${label}${judgeSummary ? `: ${judgeSummary}` : ""}`,
          gateStatus,
          { usage: judgeRes.usage }
        );
      }
      traceGate(
        rec,
        "CONTINUE",
        judgeSummary ? `judge CONTINUE: ${judgeSummary}` : "judge CONTINUE",
        { mode: "continue_check", usage: judgeRes.usage }
      );
    }

    if (!sendContinueHook) {
      return abort("续跑发送通道不可用，停止自动续跑并唤醒总指挥");
    }
    if (stopIfStale(rec)) return stale();
    const nextCount = currentCount + 1;
    let sendRes;
    try {
      sendRes = await sendContinueHook({
        worker: rec.worker,
        kind: rec.kind,
        key: rec.key,
        jobId: rec.jobId,
        sessionId: rec.sessionId,
        targetId: rec.targetId,
        urlContains: rec.urlContains,
        conversationId: rec.conversationId,
        cwd: rec.cwd,
        goal: rec.goal,
        baseline: rec.baseline,
        lastResponseTail: tail,
        prompt: TOOL_LIMIT_CONTINUE_PROMPT,
        message: TOOL_LIMIT_CONTINUE_PROMPT,
        reason: "tool_limit",
        toolLimitContinues: nextCount,
      });
    } catch (err) {
      sendRes = { ok: false, error: String(err?.message || err) };
    }
    if (stopIfStale(rec)) return stale();
    if (!sendRes || sendRes.ok === false || sendRes.sent === false) {
      return abort(
        `续跑发送失败: ${String(sendRes?.error || sendRes?.reason || "send_failed").slice(0, 200)}`
      );
    }
    const newBaseline = resolveContinueBaseline(rec, sendRes, snapshot);
    if (stopIfStale(rec)) return stale();
    const wake = rearmRecord(rec, {
      ...collectSendOverrides(sendRes),
      baseline: newBaseline,
      toolLimitContinues: nextCount,
      lastToolLimitTail: tail,
    });
    if (!wake || wake.armed !== true) {
      return abort(`续跑已发送但重新挂载监控失败: ${wake?.reason || "rearm_failed"}`);
    }
    if (!cfg.judgeBeforeContinue || !cfg.judgeAvailable) {
      traceGate(rec, "CONTINUE", `自动续跑 ${nextCount}/${max}`, { mode: "continue_check" });
    }
    return { handled: true, continued: true, toolLimitContinues: nextCount };
  }

  async function tryAutoRetry(rec, judgeRes) {
    if (stopIfStale(rec)) return { ok: false, error: "stale" };
    const nextRetryCount = (Number(rec.autoRetryCount) || 0) + 1;
    const issues = normalizeIssues(judgeRes.issues).slice(0, 8);
    const prompt = buildFixPrompt({
      summary: judgeRes.summary,
      issues,
      nextAction: judgeRes.nextAction,
      autoRetryCount: nextRetryCount,
      singleLine: rec.worker === "gemini-web",
    });
    let fixRes;
    try {
      fixRes = await sendFixHook({
        worker: rec.worker,
        kind: rec.kind,
        key: rec.key,
        jobId: rec.jobId,
        sessionId: rec.sessionId,
        targetId: rec.targetId,
        urlContains: rec.urlContains,
        conversationId: rec.conversationId,
        cwd: rec.cwd,
        goal: rec.goal,
        prompt,
        message: prompt,
        autoRetryCount: nextRetryCount,
        judge: {
          verdict: judgeRes.verdict,
          summary: judgeRes.summary || "",
          issues,
        },
      });
    } catch (err) {
      fixRes = { ok: false, error: String(err?.message || err) };
    }
    if (stopIfStale(rec)) return { ok: false, error: "stale" };
    if (!fixRes || fixRes.ok === false || fixRes.sent === false) {
      return { ok: false, error: fixRes?.error || fixRes?.reason || "fix_send_failed" };
    }
    const newBaseline =
      rec.kind === "web"
        ? fixRes.baseline !== undefined
          ? fixRes.baseline
          : fixRes.lastResponseTailBefore !== undefined || fixRes.switchedConversation
          ? resolvePostSendBaseline(fixRes)
          : rec.baseline
        : rec.baseline;
    if (stopIfStale(rec)) return { ok: false, error: "stale" };
    const wake = rearmRecord(rec, {
      ...collectSendOverrides(fixRes),
      baseline: newBaseline,
      autoRetryCount: nextRetryCount,
    });
    if (!wake || wake.armed !== true) {
      return { ok: false, error: wake?.reason || "rearm_failed" };
    }
    return { ok: true, autoRetryCount: nextRetryCount };
  }

  function safeMark(eventId, patch) {
    if (!eventId) return;
    try {
      inbox.mark(eventId, patch);
    } catch (err) {
      log(`[agent-commander] inbox mark failed: ${err?.message || err}`);
    }
  }

  function safeConsume(eventId, via) {
    if (!eventId) return;
    try {
      inbox.consume(eventId, via);
    } catch (err) {
      log(`[agent-commander] inbox consume failed: ${err?.message || err}`);
    }
  }

  async function runWake(rec) {
    if (!rec) return;
    if (
      rec.closed ||
      rec.cancelled ||
      rec.superseded ||
      records.get(rec.key) !== rec
    ) {
      return;
    }
    if (rec.observed) {
      safeConsume(rec.eventId, "observe");
      return;
    }
    let evt = null;
    try {
      evt = rec.eventId ? inbox.get(rec.eventId) : rec.fallbackEvent;
    } catch (err) {
      rec.deliveryError = "inbox_get_failed";
      log(`[agent-commander] inbox get failed: ${err?.message || err}`);
      return;
    }
    if (!evt) return;
    if (evt.deliveredAt || evt.consumedAt) {
      rec.delivered = Boolean(evt.deliveredAt);
      if (evt.deliveredAt) {
        rec.deliveryError = null;
        if (evt.deliveredVia) rec.deliveredVia = evt.deliveredVia;
      }
      return;
    }
    if (now() - (rec.finishedAt || now()) > rec.maxWakeWaitMs) {
      rec.deliveryError = "wake_timeout";
      return;
    }
    let state = "";
    let stateErr = null;
    try {
      state = String((await getState(rec.transport, rec.conversationId)) || "").trim();
    } catch (err) {
      state = "";
      stateErr = err;
    }
    if (isWakeStale(rec)) return;
    const knownStates = new Set([
      "RUN_STATE_RUNNING",
      "RUN_STATE_CANCELLING",
      "RUN_STATE_IDLE",
    ]);
    if (!state || !knownStates.has(state)) {
      // Unknown/errored conversation state must never be treated as IDLE.
      rec.deliveryError = stateErr ? "state_unavailable" : "state_unknown";
      schedulePump(rec);
      return;
    }
    const running = state === "RUN_STATE_RUNNING" || state === "RUN_STATE_CANCELLING";
    const overdue = running && now() - (rec.finishedAt || now()) >= rec.forceWakeAfterMs;
    if (running && !overdue) {
      rec.deliveryError = "waiting_hook_or_idle";
      schedulePump(rec);
      return;
    }

    // Atomically claim the event before sending so a concurrent hook drain
    // cannot deliver the same notification twice.
    let claimed = null;
    let claimId = null;
    if (rec.eventId) {
      try {
        claimed = await inbox.claim(rec.eventId, "agentapi-wake", {
          now: now(),
          claimTtlMs: WAKE_CLAIM_TTL_MS,
          ttlMs: WAKE_CLAIM_TTL_MS,
        });
      } catch (err) {
        log(`[agent-commander] inbox claim failed: ${err?.message || err}`);
        claimed = null;
      }
      if (isWakeStale(rec)) {
        const pendingClaimId = claimed && claimed.deliveryClaimId;
        if (pendingClaimId) await releaseInboxClaim(rec, pendingClaimId);
        return;
      }
      if (!claimed) {
        let latest = null;
        try {
          latest = inbox.get(rec.eventId);
        } catch {}
        if (latest && (latest.deliveredAt || latest.consumedAt)) {
          rec.delivered = Boolean(latest.deliveredAt);
          rec.deliveryError = null;
          if (latest.deliveredAt && latest.deliveredVia) {
            rec.deliveredVia = latest.deliveredVia;
          }
          return;
        }
        if (!latest) {
          rec.deliveryError = "event_missing";
          return;
        }
        // Another channel (hook) is actively delivering: wait, never send.
        rec.deliveryError = "delivery_in_progress";
        schedulePump(rec);
        return;
      }
      claimId = claimed.deliveryClaimId || null;
    }

    // Re-check the event after claiming (observe may consume while awaiting).
    if (rec.eventId) {
      let latest = null;
      try {
        latest = inbox.get(rec.eventId);
      } catch {}
      if (isWakeStale(rec) || !latest || latest.deliveredAt || latest.consumedAt) {
        if (claimId) await releaseInboxClaim(rec, claimId);
        if (latest && (latest.deliveredAt || latest.consumedAt)) {
          rec.delivered = Boolean(latest.deliveredAt);
          rec.deliveryError = null;
        }
        return;
      }
    }
    if (isWakeStale(rec)) {
      if (claimId) await releaseInboxClaim(rec, claimId);
      return;
    }
    rec.delivering = true;
    let res;
    try {
      res = await send(
        { conversationId: rec.conversationId, title: rec.title, content: inbox.format(evt) },
        rec.transport
      );
    } catch (err) {
      res = { ok: false, error: String(err?.message || err) };
    } finally {
      rec.delivering = false;
    }
    if (rec.eventId) {
      let latest = null;
      try {
        latest = inbox.get(rec.eventId);
      } catch {}
      if (latest && (latest.deliveredAt || latest.consumedAt)) {
        if (claimId) await releaseInboxClaim(rec, claimId);
        rec.delivered = Boolean(latest.deliveredAt);
        rec.deliveryError = null;
        if (latest.deliveredAt && latest.deliveredVia) {
          rec.deliveredVia = latest.deliveredVia;
        }
        return;
      }
    }
    if (res && res.ok === true) {
      let recorded = true;
      if (rec.eventId) recorded = await ackInboxDelivery(rec, claimId);
      if (recorded) {
        rec.delivered = true;
        rec.deliveryError = null;
        rec.deliveredVia = "agentapi-wake";
        return;
      }
      let latest = null;
      try {
        latest = rec.eventId ? inbox.get(rec.eventId) : null;
      } catch {}
      if (latest && (latest.deliveredAt || latest.consumedAt)) {
        rec.delivered = Boolean(latest.deliveredAt);
        rec.deliveryError = null;
        return;
      }
      rec.deliveryError = "ack_failed";
      schedulePump(rec);
      return;
    }

    // Explicit send failure/timeout: roll back the claim so the event stays
    // pending for the hook or a later pump attempt.
    if (claimId) await releaseInboxClaim(rec, claimId);
    if (isWakeStale(rec)) return;
    rec.deliveryError = res?.error || res?.reason || "send_failed";
    const errorBrief = String(rec.deliveryError).replace(/\s+/g, " ").trim().slice(0, 200);
    safeTrace({
      kind: "submit",
      from: "agentapi-wake",
      to: rec.conversationId || "",
      ...(rec.key ? { jobKey: rec.key } : {}),
      ...(rec.conversationId ? { conversationId: rec.conversationId } : {}),
      status: "failed",
      summary: `唤醒投递失败：${errorBrief}`,
      delivery: { via: "agentapi-wake", state: "pending" },
      meta: {
        error: errorBrief,
        ...(rec.jobId ? { jobId: rec.jobId } : {}),
      },
    });
    schedulePump(rec);
  }

  async function finalize(rec, snapshot) {
    if (rec.done) return;
    rec.done = true;
    rec.finalSnapshot = snapshot;
    rec.finishedAt = now();
    if (rec.timer) {
      unschedule(rec.timer);
      rec.timer = null;
    }
    if (!rec.detected) {
      if (rec.observed) {
        if (isCurrentRec(rec)) {
          safeConsume(rec.eventId, "observe-before-finalize");
          markJob(rec, "observed", { reason: "observed" });
          safeReleaseLease(rec);
          traceComplete(rec, "observed", "任务结果已被读取，无需通知");
        }
        return;
      }
      if (!isCurrentRec(rec)) return;
      const shouldNotify = Boolean(
        rec.timedOut || rec.pollExhausted || rec.waitingPermission
      );
      if (!shouldNotify) {
        // Plain idle give-up (no running/increase/tail change): keep legacy
        // silent expiry semantics.
        markJob(rec, "expired", { reason: "not_detected" });
        safeReleaseLease(rec);
        traceComplete(rec, "not_detected", "未检测到任务完工快照");
        return;
      }
      const lastState = String(snapshot?.state || "").trim().toLowerCase();
      const waitingPermission =
        lastState === "waiting_permission" ||
        snapshot?.hasPendingPermission === true ||
        Boolean(rec.waitingPermission);
      let status;
      let reason;
      let preview;
      if (rec.pollExhausted) {
        status = "timeout";
        reason = "poll_exhausted";
        preview = `轮询连续失败 ${rec.errors} 次，最后错误：${rec.lastError || "unknown"}`;
      } else if (waitingPermission) {
        status = "blocked";
        reason = "waiting_permission_timeout";
        preview = "任务持续等待授权至超时，请总指挥检查/授权";
      } else {
        status = "timeout";
        reason = "timeout";
        preview = `等待超过 maxWaitMs=${rec.maxWaitMs}ms 未检测到完工快照`;
      }
      traceComplete(rec, status, preview);
      let event = null;
      try {
        event = inbox.appendEvent({
          conversationId: rec.conversationId,
          worker: rec.worker,
          workerLabel: rec.profile.label,
          role: rec.profile.role,
          jobId: rec.jobId,
          jobKey: rec.key,
          sessionId: rec.sessionId,
          status,
          exitCode: null,
          preview,
        });
        rec.eventId = event?.id || null;
      } catch (err) {
        log(`[agent-commander] inbox append failed: ${err?.message || err}`);
      }
      rec.fallbackEvent = {
        id: null,
        conversationId: rec.conversationId,
        worker: rec.worker,
        workerLabel: rec.profile.label,
        role: rec.profile.role,
        jobId: rec.jobId,
        status,
        exitCode: null,
        preview,
      };
      markJob(rec, "expired", { reason });
      safeReleaseLease(rec);
      scheduleWakePump(rec, rec.wakeDelayMs);
      return;
    }

    const toolLimitSignal =
      rec.kind === "web" && rec.worker === "gemini-web" && isToolLimitSnapshot(snapshot);
    const status =
      rec.kind === "cli"
        ? snapshot && snapshot.exitCode === 0
          ? "ok"
          : "error"
        : toolLimitSignal
        ? "tool_limit"
        : String(snapshot?.state || "ok");
    const exitCode = rec.kind === "cli" && snapshot ? snapshot.exitCode ?? null : null;
    let preview = buildPreview(rec.kind, snapshot);

    // Gemini web tool_limit auto-continue: structured signal only, gated by
    // config, repetition/max limits, and an optional goal-vs-output judge.
    if (!rec.observed && !rec.timedOut && toolLimitSignal) {
      const toolLimit = await handleToolLimitAutoContinue(rec, snapshot, preview);
      if (stopIfStale(rec)) return;
      if (toolLimit && toolLimit.continued) {
        // Re-armed with the same key; do not wake the Commander early.
        return;
      }
      if (toolLimit && toolLimit.handled && toolLimit.banner) {
        preview = preview ? `${toolLimit.banner}\n${preview}` : toolLimit.banner;
      }
    }

    // Judge auto-gate: verify normal completions in the background before
    // deciding whether to wake the Commander or send a repair prompt back.
    if (!rec.observed && !rec.timedOut) {
      const judgeCfg = readJudgeConfig();
      if (
        judgeCfg.autoGate &&
        judgeCfg.enabled &&
        autoGateHook &&
        isNormalCompletion(rec, status, exitCode)
      ) {
        const judgeStarted = Date.now();
        const judgeRes = await runAutoGateJudge(rec, preview);
        if (stopIfStale(rec)) return;
        const judgeDurationMs = Math.max(0, Date.now() - judgeStarted);
        const gateStatus =
          judgeRes.ok === false
            ? "ERROR"
            : String(judgeRes.verdict || "WARN").trim().toUpperCase() || "WARN";
        const gateSummary =
          judgeRes.ok === false
            ? `judge autoGate 失败：${judgeRes.error || "judge_error"}`
            : `judge autoGate ${gateStatus}${judgeRes.summary ? `: ${judgeRes.summary}` : ""}`;
        traceGate(rec, gateStatus, gateSummary, {
          mode: "autoGate",
          durationMs: judgeDurationMs,
          usage: judgeRes.usage,
          meta: {
            issues: normalizeIssues(judgeRes.issues).slice(0, 5),
          },
        });
        if (
          !rec.observed &&
          judgeRes.ok !== false &&
          judgeRes.verdict === "NEEDS_FIX" &&
          (Number(rec.autoRetryCount) || 0) < judgeCfg.maxAutoRetries &&
          canAutoContinue(rec) &&
          sendFixHook
        ) {
          const retry = await tryAutoRetry(rec, judgeRes);
          if (stopIfStale(rec)) return;
          if (retry.ok) {
            // Re-armed with the same key; do not wake the Commander early.
            return;
          }
          judgeRes.note = `自动打回失败: ${retry.error}`;
        }
        if (!rec.observed) {
          preview = preview
            ? `${formatJudgeBanner(judgeRes)}\n${preview}`
            : formatJudgeBanner(judgeRes);
        }
      }
    }

    // Shared battle board: verify protectedFiles before the completion notice
    // is built so [REVERT_DETECTED] reaches the Commander in the wake preview.
    if (revertCheck) {
      try {
        const revertRes = await revertCheck(rec, snapshot);
        if (revertRes && revertRes.banner) {
          preview = preview ? `${revertRes.banner}\n${preview}` : revertRes.banner;
        }
      } catch {}
    }

    if (stopIfStale(rec)) return;
    traceComplete(rec, rec.timedOut ? "timeout" : status, preview || `任务结束（${status}）`, {
      exitCode,
    });

    if (stopIfStale(rec)) return;
    let event = null;
    try {
      event = inbox.appendEvent({
        conversationId: rec.conversationId,
        worker: rec.worker,
        workerLabel: rec.profile.label,
        role: rec.profile.role,
        jobId: rec.jobId,
        jobKey: rec.key,
        sessionId: rec.sessionId,
        status,
        exitCode,
        preview,
      });
      rec.eventId = event?.id || null;
    } catch (err) {
      log(`[agent-commander] inbox append failed: ${err?.message || err}`);
    }
    rec.fallbackEvent = {
      id: null,
      conversationId: rec.conversationId,
      worker: rec.worker,
      workerLabel: rec.profile.label,
      role: rec.profile.role,
      jobId: rec.jobId,
      status,
      exitCode,
      preview,
    };

    if (rec.observed) {
      safeConsume(rec.eventId, "observe-before-finalize");
      markJob(rec, "observed", { reason: "observed" });
      safeReleaseLease(rec);
      return;
    }
    markJob(rec, rec.timedOut ? "expired" : "done", rec.timedOut ? { reason: "timeout" } : {});
    safeReleaseLease(rec);
    scheduleWakePump(rec, rec.wakeDelayMs);
  }

  function arm(params = {}) {
    const kind = params.kind === "web" ? "web" : "cli";
    const pollMs = Math.max(250, Number(params.pollMs) || (kind === "web" ? 3000 : 2000));
    const firstDelayMs = Math.max(50, Number(params.firstDelayMs) || pollMs);
    const wakeCfg = readWakeConfig().wake;
    const wakeEnabled = wakeCfg.enabled !== false;
    const paramWakeDelay =
      params.wakeDelayMs !== undefined &&
      params.wakeDelayMs !== null &&
      params.wakeDelayMs !== "" &&
      Number.isFinite(Number(params.wakeDelayMs))
        ? Math.max(0, Number(params.wakeDelayMs))
        : null;
    const wakeDelayMs =
      paramWakeDelay !== null
        ? paramWakeDelay
        : Math.max(
            0,
            Number.isFinite(Number(wakeCfg.wakeDelayMs)) ? Number(wakeCfg.wakeDelayMs) : 4000
          );
    const pumpIntervalMs = Math.max(250, Number(params.pumpIntervalMs) || 3000);
    const maxWaitMs = Math.max(1000, Number(params.maxWaitMs) || (kind === "web" ? 30 * 60 * 1000 : 4 * 60 * 60 * 1000));
    const maxWakeWaitMs = Math.max(1000, Number(params.maxWakeWaitMs) || 30 * 60 * 1000);
    const paramForceWakeAfterMs =
      params.forceWakeAfterMs !== undefined &&
      params.forceWakeAfterMs !== null &&
      params.forceWakeAfterMs !== "" &&
      Number.isFinite(Number(params.forceWakeAfterMs))
        ? Math.max(1000, Number(params.forceWakeAfterMs))
        : null;
    const forceWakeAfterMs =
      paramForceWakeAfterMs !== null
        ? paramForceWakeAfterMs
        : Math.max(
            1000,
            Number.isFinite(Number(wakeCfg.forceWakeAfterMs))
              ? Number(wakeCfg.forceWakeAfterMs)
              : 90000
          );
    const transport = params.transport || resolveTransport();
    const transportOk = Boolean(transport && transport.ok);
    const conversationId = params.conversationId ? String(params.conversationId).trim() : "";
    const armed = wakeEnabled && transportOk && Boolean(conversationId);
    const reason = !wakeEnabled
      ? "disabled"
      : armed
      ? null
      : !transportOk
      ? "antigravity_wake_unavailable"
      : "conversation_not_detected";
    const profile = params.profile || profileOf(params.worker);
    const rawJobId = params.jobId ? String(params.jobId) : null;
    const hasExplicitAdapterJobId = Object.prototype.hasOwnProperty.call(
      params,
      "adapterJobId"
    );
    const adapterJobId = hasExplicitAdapterJobId
      ? params.adapterJobId
        ? String(params.adapterJobId)
        : null
      : deriveAdapterJobId(rawJobId);
    const rawLeaseTtl = Number(params.leaseTtlMs);
    const leaseTtlMs =
      Number.isFinite(rawLeaseTtl) && rawLeaseTtl > 0 ? rawLeaseTtl : 30 * 60 * 1000;
    const ownerInstanceId =
      (typeof params.ownerInstanceId === "string" && params.ownerInstanceId.trim()) ||
      (typeof deps.ownerInstanceId === "string" && deps.ownerInstanceId.trim()) ||
      null;
    const rec = {
      key: String(params.key || `${params.worker}:${params.jobId || now()}`),
      worker: String(params.worker || "unknown"),
      jobId: rawJobId,
      adapterJobId,
      sessionId: params.sessionId ? String(params.sessionId) : null,
      targetId: params.targetId ? String(params.targetId) : null,
      urlContains: params.urlContains ? String(params.urlContains) : null,
      kind,
      poll: params.poll,
      baseline: params.baseline || null,
      transport,
      profile,
      title: params.title || `子助手完工通知：${profile.short || params.worker}${params.jobId ? " " + params.jobId : ""}`,
      conversationId: conversationId || null,
      armed,
      reason,
      pollMs,
      firstDelayMs,
      wakeDelayMs,
      pumpIntervalMs,
      maxWaitMs,
      maxWakeWaitMs,
      forceWakeAfterMs,
      idleGiveUpMs: Math.max(1000, Number(params.idleGiveUpMs) || 120000),
      leaseTtlMs,
      goal: typeof params.goal === "string" ? params.goal : "",
      cwd: typeof params.cwd === "string" ? params.cwd : "",
      autoRetryCount: Math.max(0, Math.floor(Number(params.autoRetryCount) || 0)),
      toolLimitContinues: Math.max(0, Math.floor(Number(params.toolLimitContinues) || 0)),
      lastToolLimitTail:
        typeof params.lastToolLimitTail === "string" ? params.lastToolLimitTail : "",
      createdAt: params.createdAt || new Date().toISOString(),
      persist: params.persist !== false,
      ownerInstanceId,
      startedAt: now(),
      finishedAt: null,
      generation: ++generationSeq,
      closed: false,
      cancelled: false,
      superseded: false,
      done: false,
      detected: false,
      delivered: false,
      delivering: false,
      observed: false,
      deliveryError: null,
      deliveredVia: null,
      timedOut: false,
      waitingPermission: false,
      pollExhausted: false,
      lastError: null,
      sawRunning: false,
      errors: 0,
      eventId: null,
      fallbackEvent: null,
      timer: null,
      pumpTimer: null,
      finalSnapshot: null,
    };

    // Supersede overlapping active monitors: the same key re-armed while
    // active, or another active record for the same worker + non-empty
    // sessionId (a new dispatch replaced that job). A rearm after the old
    // record finished (done=true) just cancels any leftover timers; its job
    // state is owned by the new persistJob below.
    for (const old of Array.from(records.values())) {
      if (old === rec) continue;
      if (old.key === rec.key) {
        if (old.timer) {
          unschedule(old.timer);
          old.timer = null;
        }
        if (old.pumpTimer) {
          unschedule(old.pumpTimer);
          old.pumpTimer = null;
        }
        if (!old.done) supersedeRecord(old);
        continue;
      }
      if (old.done || old.worker !== rec.worker) continue;
      const nextSession = String(rec.sessionId || "").trim();
      const oldSession = String(old.sessionId || "").trim();
      if (!nextSession || !oldSession || nextSession !== oldSession) continue;
      supersedeRecord(old);
    }
    records.set(rec.key, rec);
    if (!armed) {
      rec.done = true;
      return { armed, conversationId: conversationId || null, reason, key: rec.key };
    }
    if (typeof rec.poll !== "function") {
      rec.done = true;
      rec.armed = false;
      rec.reason = "missing_poll";
      return { armed: false, conversationId: conversationId || null, reason: rec.reason, key: rec.key };
    }
    persistJob(rec);

    const tick = async () => {
      rec.timer = null;
      if (rec.done) return;
      if (isWakeStale(rec)) return;
      safeRenewLease(rec);
      safeTouchJob(rec);
      if (now() - rec.startedAt > rec.maxWaitMs) {
        rec.timedOut = true;
        return finalize(rec, rec.finalSnapshot);
      }
      let snap;
      const ctx = {
        key: rec.key,
        worker: rec.worker,
        jobId: rec.adapterJobId || rec.jobId,
        adapterJobId: rec.adapterJobId,
        sessionId: rec.sessionId,
        targetId: rec.targetId,
        urlContains: rec.urlContains,
        conversationId: rec.conversationId,
      };
      try {
        snap = await rec.poll(ctx);
        if (rec.done || isWakeStale(rec)) return;
        rec.errors = 0;
      } catch (err) {
        if (rec.done || isWakeStale(rec)) return;
        rec.errors += 1;
        rec.lastError = String(err?.message || err);
        if (rec.errors >= (rec.kind === "web" ? 3 : 5)) {
          rec.pollExhausted = true;
          rec.timedOut = true;
          return finalize(rec, rec.finalSnapshot);
        }
      }
      if (rec.done || isWakeStale(rec)) return;
      if (snap && typeof snap === "object") {
        const snapWaiting =
          snap.state === "waiting_permission" || snap.hasPendingPermission === true;
        if (rec.kind === "web" && isForeignSessionSnapshot(rec.sessionId, snap)) {
          // A new chat navigates ?viewId=N -> /chat/local_* -> /chat/<digits>.
          // While bound to the provisional id, promotion on the SAME view is
          // the same conversation finally settling — re-bind and keep polling
          // instead of treating the whole job as foreign forever.
          if (adoptPromotedSessionId(rec, snap)) {
            rec.finalSnapshot = snap;
          }
          rec.timer = schedule(tick, rec.pollMs);
          if (rec.timer && rec.timer.unref) rec.timer.unref();
          return;
        }
        // Multi-view workers (Doubao): never read another view's stream as this
        // job's completion. Each job is bound to the view that issued it.
        if (rec.kind === "web" && isForeignTargetSnapshot(rec.targetId, snap)) {
          rec.timer = schedule(tick, rec.pollMs);
          if (rec.timer && rec.timer.unref) rec.timer.unref();
          return;
        }
        rec.waitingPermission = snapWaiting;
        rec.finalSnapshot = snap;
        if (rec.kind === "web") {
          const inProgress = isTransientWebState(snap);
          if (inProgress) rec.sawRunning = true;
          const grew =
            rec.baseline &&
            typeof snap.responseCount === "number" &&
            typeof rec.baseline.responseCount === "number" &&
            snap.responseCount > rec.baseline.responseCount;
          const filterPermissionWake = isFilterPermissionWakeEnabled();
          const tailChanged =
            rec.baseline &&
            typeof snap.lastResponseTail === "string" &&
            typeof rec.baseline.lastResponseTail === "string" &&
            snap.lastResponseTail.trim().length > 0 &&
            (!filterPermissionWake || !isPermissionPromptText(snap.lastResponseTail)) &&
            snap.lastResponseTail !== rec.baseline.lastResponseTail;
          const toolLimitNow =
            !inProgress && rec.worker === "gemini-web" && isToolLimitSnapshot(snap);
          if (!inProgress && (toolLimitNow || rec.sawRunning || grew || tailChanged)) {
            rec.detected = true;
            return finalize(rec, snap);
          }
          if (!inProgress && !rec.sawRunning && !grew && !tailChanged && now() - rec.startedAt >= rec.idleGiveUpMs) {
            return finalize(rec, snap);
          }
        } else if (snap.state !== "running") {
          rec.detected = true;
          return finalize(rec, snap);
        }
      }
      rec.timer = schedule(tick, rec.pollMs);
      if (rec.timer && rec.timer.unref) rec.timer.unref();
    };
    rec.timer = schedule(tick, rec.firstDelayMs);
    if (rec.timer && rec.timer.unref) rec.timer.unref();
    return { armed, conversationId: conversationId || null, reason, key: rec.key };
  }

  function observe(workerName, jobId, meta = {}) {
    const info = meta && typeof meta === "object" ? meta : {};
    for (const rec of records.values()) {
      if (rec.worker !== workerName) continue;
      if (rec.superseded || rec.cancelled) continue;
      if (
        info.conversationId &&
        rec.conversationId &&
        String(info.conversationId).trim() !== String(rec.conversationId).trim()
      ) {
        continue;
      }
      if (
        info.sessionId &&
        rec.sessionId &&
        String(info.sessionId).trim() !== String(rec.sessionId).trim()
      ) {
        // A monitor re-bound from a provisional id (Doubao /chat/local_* ->
        // /chat/<digits>) still answers to every id it was ever bound to, so a
        // commander observing the settled id can retire it.
        const probe = String(info.sessionId).trim();
        const aliases = Array.isArray(rec.sessionAliases) ? rec.sessionAliases : [];
        if (!aliases.some((alias) => String(alias || "").trim() === probe)) continue;
      }
      if (
        info.targetId &&
        rec.targetId &&
        String(info.targetId).trim() !== String(rec.targetId).trim()
      ) {
        continue;
      }
      if (rec.jobId) {
        const probe = jobId === undefined || jobId === null ? "" : String(jobId).trim();
        const aliases = [rec.jobId, rec.adapterJobId, rec.sessionId]
          .filter((value) => value !== undefined && value !== null && String(value).trim() !== "")
          .map((value) => String(value).trim());
        if (!probe || !aliases.includes(probe)) continue;
      } else if (rec.kind !== "web") {
        continue;
      } else if (rec.sessionId && jobId) {
        const probe = String(jobId).trim();
        const aliases = [rec.sessionId, rec.adapterJobId]
          .filter((value) => value !== undefined && value !== null && String(value).trim() !== "")
          .map((value) => String(value).trim());
        if (!aliases.includes(probe)) continue;
      }
      rec.observed = true;
      if (rec.timer) {
        unschedule(rec.timer);
        rec.timer = null;
      }
      if (rec.pumpTimer) {
        unschedule(rec.pumpTimer);
        rec.pumpTimer = null;
      }
      safeConsume(rec.eventId, "observe");
      markJob(rec, "observed", { reason: "observed" });
      safeReleaseLease(rec);
    }
  }

  function publicView(rec) {
    return {
      key: rec.key,
      worker: rec.worker,
      jobId: rec.jobId,
      adapterJobId: rec.adapterJobId || null,
      sessionId: rec.sessionId,
      targetId: rec.targetId,
      urlContains: rec.urlContains,
      cwd: rec.cwd,
      kind: rec.kind,
      armed: rec.armed,
      reason: rec.reason,
      conversationId: rec.conversationId,
      generation: rec.generation,
      closed: Boolean(rec.closed),
      cancelled: Boolean(rec.cancelled),
      superseded: Boolean(rec.superseded),
      done: rec.done,
      detected: rec.detected,
      observed: rec.observed,
      delivered: rec.delivered,
      deliveredVia: rec.deliveredVia,
      eventId: rec.eventId,
      deliveryError: rec.deliveryError,
      timedOut: rec.timedOut,
      waitingPermission: Boolean(rec.waitingPermission),
      pollExhausted: Boolean(rec.pollExhausted),
      leaseTtlMs: rec.leaseTtlMs,
      autoRetryCount: rec.autoRetryCount,
      toolLimitContinues: rec.toolLimitContinues,
      lastToolLimitTail: rec.lastToolLimitTail,
      waitedMs: (rec.finishedAt || now()) - rec.startedAt,
    };
  }

  function get(key) {
    const rec = records.get(key);
    return rec ? publicView(rec) : null;
  }

  /**
   * Returns the send-time baseline of the best matching monitor for a worker
   * (most recent generation first). Used by worker_wait so a task that already
   * finished before the first poll (or one still warming up) is compared with
   * what the page looked like before dispatch instead of wall-clock idle time.
   */
  function getBaseline(workerName, meta = {}) {
    const wantedWorker = String(workerName || "").trim().toLowerCase();
    if (!wantedWorker) return null;
    const info = meta && typeof meta === "object" ? meta : {};
    const trim = (value) => (value === undefined || value === null ? "" : String(value).trim());
    let best = null;
    for (const rec of records.values()) {
      if (String(rec.worker || "").trim().toLowerCase() !== wantedWorker) continue;
      if (rec.superseded || rec.cancelled) continue;
      if (!rec.baseline) continue;
      if (info.conversationId && rec.conversationId && trim(info.conversationId) !== trim(rec.conversationId)) {
        continue;
      }
      if (info.sessionId && rec.sessionId && trim(info.sessionId) !== trim(rec.sessionId)) {
        continue;
      }
      if (info.targetId && rec.targetId && trim(info.targetId) !== trim(rec.targetId)) {
        continue;
      }
      const probe = trim(info.jobId);
      if (probe) {
        const aliases = [rec.jobId, rec.adapterJobId, rec.sessionId]
          .map(trim)
          .filter(Boolean);
        if (aliases.length && !aliases.includes(probe)) continue;
      }
      if (!best || (Number(rec.generation) || 0) >= (Number(best.generation) || 0)) {
        best = rec;
      }
    }
    if (!best) return null;
    try {
      return JSON.parse(JSON.stringify(best.baseline));
    } catch {
      return best.baseline;
    }
  }

  function describe() {
    return Array.from(records.values()).map(publicView);
  }

  function close() {
    for (const rec of records.values()) {
      if (rec.timer) {
        unschedule(rec.timer);
        rec.timer = null;
      }
      if (rec.pumpTimer) {
        unschedule(rec.pumpTimer);
        rec.pumpTimer = null;
      }
      rec.closed = true;
      rec.done = true;
    }
  }

  return { arm, observe, get, describe, getBaseline, close };
}

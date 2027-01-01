/**
 * Shared output compaction helpers for the MCP layer.
 * Zero dependencies; pure functions so they can be unit-tested directly.
 */

import { loadConfig } from "./commander-config.mjs";

export const DEFAULT_TAIL_LIMIT = 1200;
export const VERBOSE_TAIL_LIMIT = 4000;

function readOutputConfig() {
  try {
    const cfg = loadConfig();
    const output = cfg?.output || {};
    return {
      compactDefault: output.compactDefault !== false,
      tailLimit:
        Number.isFinite(Number(output.tailLimit)) && Number(output.tailLimit) > 0
          ? Math.floor(Number(output.tailLimit))
          : DEFAULT_TAIL_LIMIT,
      verboseTailLimit:
        Number.isFinite(Number(output.verboseTailLimit)) && Number(output.verboseTailLimit) > 0
          ? Math.floor(Number(output.verboseTailLimit))
          : VERBOSE_TAIL_LIMIT,
    };
  } catch {
    return {
      compactDefault: true,
      tailLimit: DEFAULT_TAIL_LIMIT,
      verboseTailLimit: VERBOSE_TAIL_LIMIT,
    };
  }
}

/**
 * Recursively removes null / undefined / "" / empty arrays while preserving
 * meaningful falsy values such as `false` and `0`.
 */
export function compactValue(value) {
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      const next = compactValue(item);
      if (next === null || next === undefined || next === "") continue;
      if (Array.isArray(next) && next.length === 0) continue;
      out.push(next);
    }
    return out;
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, raw] of Object.entries(value)) {
      if (raw === null || raw === undefined || raw === "") continue;
      const next = compactValue(raw);
      if (next === null || next === undefined || next === "") continue;
      if (Array.isArray(next) && next.length === 0) continue;
      out[key] = next;
    }
    return out;
  }
  return value;
}

export function truncateTail(text, maxLen) {
  if (typeof text !== "string") return text;
  const limit =
    maxLen === undefined || maxLen === null ? readOutputConfig().tailLimit : maxLen;
  if (text.length <= limit) return text;
  return text.slice(-limit);
}

const WEB_FALSEY_NOISE_KEYS = [
  "hasDraft",
  "stopBtn",
  "busyNodes",
  "hasPendingPermission",
  "hasToolLimit",
  "hasError",
  "lastBridgeOp",
  "canSend",
  "lowQuota",
  "quotaReset",
  "weeklyPercent",
  "weeklyReset",
  "tier",
];

function compactModelValue(model) {
  if (!model) return model;
  if (typeof model === "string") return model;
  if (typeof model === "object") {
    const provider = model.provider || model.providerId || "";
    const id = model.model || model.modelId || model.id || "";
    let text = provider && id ? `${provider}/${id}` : id || provider;
    if (text && model.reasoningEffort) text += ` (${model.reasoningEffort})`;
    return text || model;
  }
  return model;
}

/**
 * Compacts a worker status/send/wait snapshot:
 * - always removes promptPreview
 * - truncates stdoutTail / lastResponseTail to 1200 chars (4000 when verbose)
 * - strips falsy diagnostic noise from web/desktop workers unless verbose
 * - removes deepseek's duplicate nested `bridge` object, flattening error /
 *   non-empty pendingInput, and turns a model object into "provider/model (effort)"
 */
export function compactWorkerStatus(workerName, snapshot, verbose = false) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return snapshot;
  const out = { ...snapshot };
  delete out.promptPreview;

  const outputCfg = readOutputConfig();
  if (!verbose && outputCfg.compactDefault === false) return out;

  const tailLimit = verbose ? outputCfg.verboseTailLimit : outputCfg.tailLimit;
  if (typeof out.stdoutTail === "string") out.stdoutTail = truncateTail(out.stdoutTail, tailLimit);
  if (typeof out.reply === "string") out.reply = truncateTail(out.reply, tailLimit);
  if (!verbose && Array.isArray(out.tools) && out.tools.length > 20) {
    out.tools = out.tools.slice(0, 20);
  }
  if (typeof out.lastReply === "string") out.lastReply = truncateTail(out.lastReply, tailLimit);
  if (out.lastReply && typeof out.lastReply === "object" && typeof out.lastReply.text === "string") {
    out.lastReply = {
      ...out.lastReply,
      text: truncateTail(out.lastReply.text, tailLimit),
    };
  }
  if (typeof out.lastResponseTail === "string") {
    out.lastResponseTail = truncateTail(out.lastResponseTail, tailLimit);
  }

  const name = String(workerName || out.worker || "").toLowerCase();
  const isWeb =
    name === "gemini-web" ||
    name === "gemini" ||
    name === "doubao" ||
    out.kind === "browser-cdp" ||
    out.kind === "desktop-cdp";
  if (isWeb && !verbose) {
    for (const key of WEB_FALSEY_NOISE_KEYS) {
      const v = out[key];
      if (v === false || v === 0 || v === null || v === undefined || v === "") delete out[key];
    }
  }

  if (name === "deepseek") {
    if (out.bridge && typeof out.bridge === "object") {
      const bridge = out.bridge;
      if (Array.isArray(bridge.pendingInput) && bridge.pendingInput.length && out.pendingInput === undefined) {
        out.pendingInput = bridge.pendingInput;
      }
      if (bridge.error && out.error === undefined) out.error = bridge.error;
      delete out.bridge;
    }
    if (out.model && typeof out.model === "object") out.model = compactModelValue(out.model);
    if (Array.isArray(out.pendingInput) && out.pendingInput.length === 0) delete out.pendingInput;
  }
  return out;
}

/** armed=true collapses to `{ armed: true }`; armed=false keeps only reason. */
export function compactWake(wake) {
  if (!wake || typeof wake !== "object") return wake;
  if (wake.armed) return { armed: true };
  return { armed: false, reason: wake.reason || "unavailable" };
}

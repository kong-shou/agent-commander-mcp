import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { traceAppend } from "./commander-trace.mjs";

/**
 * Shared completion-notification inbox for agent-commander.
 *
 * Two parties touch the same JSON file:
 *   - the MCP server appends an event when a worker finishes;
 *   - the Antigravity plugin hook (plugin/scripts/inbox-hook.mjs) drains
 *     undelivered events for its conversation and injects them into context
 *     via injectSteps / Stop-continue.
 * The idle-wake pump also marks events as delivered (agentapi send-message).
 * Exactly one channel wins: deliveredAt / consumedAt are terminal.
 *
 * Path: ~/.gemini/antigravity-commander/inbox.json (override: AGENT_COMMANDER_INBOX).
 * NOTE: plugin/lib/commander-inbox.mjs is a generated copy of this file
 * (see scripts/install-antigravity-plugin.mjs).
 */

export function resolveInboxPath() {
  return process.env.AGENT_COMMANDER_INBOX || path.join(os.homedir(), ".gemini", "antigravity-commander", "inbox.json");
}

function emptyState() {
  return { version: 1, seq: 0, events: [] };
}

function sleepSync(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, ms);
  } catch {
    // Atomics.wait unavailable: busy spin briefly
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function withInbox(fn) {
  const file = resolveInboxPath();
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
    const state = readState(file);
    const result = fn(state);
    writeState(file, state);
    return result;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      fs.unlinkSync(lock);
    } catch {}
  }
}

function readState(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (data && Array.isArray(data.events)) {
      return { version: 1, seq: Number(data.seq) || 0, events: data.events };
    }
  } catch {}
  return emptyState();
}

function writeState(file, state) {
  const text = JSON.stringify(state, null, 2);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  try {
    fs.renameSync(tmp, file);
  } catch {
    try {
      fs.writeFileSync(file, text, "utf8");
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
  }
}

function prune(state) {
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  let events = state.events.filter((ev) => {
    const t = Date.parse(ev?.createdAt || "");
    return Number.isFinite(t) && t >= cutoff;
  });
  if (events.length > 300) events = events.slice(-300);
  state.events = events;
}

export function inboxList() {
  return readState(resolveInboxPath()).events;
}

export function inboxGet(eventId) {
  return inboxList().find((ev) => ev.id === eventId) || null;
}

/** Undelivered, unconsumed events addressed to this conversation. */
export function inboxPendingFor(conversationId) {
  const cid = String(conversationId || "").trim();
  if (!cid) return [];
  return inboxList().filter((ev) => ev.conversationId === cid && !ev.deliveredAt && !ev.consumedAt);
}

export function inboxAppendEvent(input = {}) {
  const event = withInbox((state) => {
    state.seq = (Number(state.seq) || 0) + 1;
    const event = {
      id: `evt_${String(state.seq).padStart(4, "0")}`,
      conversationId: String(input.conversationId || ""),
      worker: String(input.worker || "unknown"),
      workerLabel: String(input.workerLabel || input.worker || "unknown"),
      role: String(input.role || ""),
      jobId: input.jobId ? String(input.jobId) : null,
      ...(input.jobKey ? { jobKey: String(input.jobKey) } : {}),
      ...(input.sessionId ? { sessionId: String(input.sessionId) } : {}),
      status: String(input.status || "ok"),
      exitCode: input.exitCode ?? null,
      preview: String(input.preview || ""),
      createdAt: new Date().toISOString(),
      deliveredAt: null,
      deliveredVia: null,
      consumedAt: null,
      consumedVia: null,
    };
    state.events.push(event);
    prune(state);
    return event;
  });
  traceInboxEvent(
    event,
    "pending",
    event.deliveredVia || "inbox",
    `完工通知入队：${event.workerLabel || event.worker}（${event.status}）`
  );
  return event;
}

/** Patch an event by id. Pass null values to clear; returns updated event or null. */
export function inboxMark(eventId, patch = {}) {
  if (!eventId) return null;
  const event = withInbox((state) => {
    const event = state.events.find((ev) => ev.id === eventId);
    if (!event) return null;
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) event[key] = value;
    }
    return event;
  });
  if (event) {
    const state = event.consumedAt ? "consumed" : event.deliveredAt ? "delivered" : "pending";
    const via =
      event.consumedVia ||
      event.deliveredVia ||
      patch?.consumedVia ||
      patch?.deliveredVia ||
      "inbox";
    traceInboxEvent(
      event,
      state,
      via,
      `通知状态更新：${event.workerLabel || event.worker} → ${state}`
    );
  }
  return event;
}

/** Mark event as consumed because the commander already read the result in-turn. */
export function inboxConsumeEvent(eventId, via = "observe") {
  if (!eventId) return null;
  const event = withInbox((state) => {
    const event = state.events.find((ev) => ev.id === eventId);
    if (!event) return null;
    if (!event.consumedAt) {
      event.consumedAt = new Date().toISOString();
      event.consumedVia = via;
    }
    return event;
  });
  if (event) {
    traceInboxEvent(
      event,
      "consumed",
      event.consumedVia || via || "observe",
      `通知已被消费：${event.workerLabel || event.worker}（${event.consumedVia || via || "observe"}）`
    );
  }
  return event;
}

/** Atomically mark all pending events for a conversation as delivered by a hook. */
export function inboxDrainPending(conversationId, via = "hook") {
  const cid = String(conversationId || "").trim();
  if (!cid) return [];
  const drained = withInbox((state) => {
    const drained = [];
    const nowIso = new Date().toISOString();
    for (const ev of state.events) {
      if (ev.conversationId !== cid) continue;
      if (ev.deliveredAt || ev.consumedAt) continue;
      ev.deliveredAt = nowIso;
      ev.deliveredVia = via;
      drained.push({ ...ev });
    }
    return drained;
  });
  for (const ev of drained) {
    traceInboxEvent(
      ev,
      "delivered",
      ev.deliveredVia || via || "hook",
      `通知已投递：${ev.workerLabel || ev.worker}（${ev.deliveredVia || via || "hook"}）`
    );
  }
  return drained;
}

function traceInboxEvent(event, state, via, summary) {
  if (!event || typeof event !== "object") return;
  try {
    traceAppend({
      kind: "submit",
      from: String(event.worker || "inbox"),
      to: String(event.conversationId || ""),
      ...(event.jobKey ? { jobKey: String(event.jobKey) } : {}),
      ...(event.sessionId ? { sessionId: String(event.sessionId) } : {}),
      ...(event.conversationId ? { conversationId: String(event.conversationId) } : {}),
      status: state,
      summary: String(summary || `通知${state}`),
      delivery: { via: String(via || "inbox"), state },
      meta: {
        eventId: event.id || undefined,
        worker: event.worker || undefined,
        jobId: event.jobId || undefined,
        inboxStatus: event.status || undefined,
      },
    });
  } catch {}
}

export function formatInboxNotice(ev) {
  const lines = [];
  lines.push(`【子助手完工通知】${ev.workerLabel || ev.worker}${ev.role ? `（${ev.role}）` : ""}`);
  const bits = [];
  if (ev.jobId) bits.push(`任务 ${ev.jobId}`);
  if (ev.status === "ok") bits.push("正常结束");
  else if (ev.status === "error") bits.push(`执行失败${ev.exitCode !== null && ev.exitCode !== undefined ? `（exitCode=${ev.exitCode}）` : ""}`);
  else bits.push(`已结束（state=${ev.status}）`);
  if (ev.exitCode === 0) bits.push("exitCode=0");
  lines.push(bits.join(" · "));
  if (ev.preview) {
    lines.push("结果预览：");
    lines.push(ev.preview);
  } else {
    lines.push("（没有可显示的文本输出，请用 worker_status 查看详情）");
  }
  if (ev.jobId) {
    lines.push(`如需完整输出或要验收，请调用 worker_status(worker="${ev.worker}", jobId="${ev.jobId}")；若已在当前回合处理过，请忽略本通知。`);
  } else {
    lines.push(`如需完整输出或要验收，请调用 worker_status(worker="${ev.worker}")；若已在当前回合处理过，请忽略本通知。`);
  }
  return lines.join("\n");
}

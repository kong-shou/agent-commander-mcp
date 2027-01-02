import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  TOOL_LIMIT_CONTINUE_PROMPT,
  adoptPromotedSessionId,
  createWakeManager,
  detectRunningConversation,
  detectRunningConversationId,
  isForeignSessionSnapshot,
  isForeignTargetSnapshot,
  isPermissionPromptText,
  isProvisionalSessionId,
  isSimilarToolLimitTail,
  isToolLimitSnapshot,
  isTransientWebState,
  resolvePostSendBaseline,
} from "../adapters/antigravity-wake.mjs";
import {
  acquireLease,
  doubaoViewLeaseKeys,
  findDoubaoViewLease,
  isLeasedByOther,
  listActiveLeases,
  releaseByJobKey,
} from "../adapters/commander-leases.mjs";

function withTempLeaseEnv(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const saved = {
    leases: process.env.AGENT_COMMANDER_LEASES,
    jobs: process.env.AGENT_COMMANDER_JOBS,
    inbox: process.env.AGENT_COMMANDER_INBOX,
  };
  process.env.AGENT_COMMANDER_LEASES = path.join(dir, "leases.json");
  process.env.AGENT_COMMANDER_JOBS = path.join(dir, "jobs.json");
  process.env.AGENT_COMMANDER_INBOX = path.join(dir, "inbox.json");
  return Promise.resolve()
    .then(() => fn({ dir }))
    .finally(() => {
      for (const [key, value] of [
        ["AGENT_COMMANDER_LEASES", saved.leases],
        ["AGENT_COMMANDER_JOBS", saved.jobs],
        ["AGENT_COMMANDER_INBOX", saved.inbox],
      ]) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function makeWakeHarness(overrides = {}) {
  let nowMs = 0;
  const timers = [];
  let timerSeq = 1;
  const events = [];
  const jobs = new Map();
  const renewCalls = [];
  let claimSeq = 0;
  const inboxClaimEvent = (eventId, via, opts = {}) => {
    const ev = events.find((item) => item.id === eventId);
    if (!ev) return null;
    if (ev.deliveredAt || ev.consumedAt) return null;
    const at =
      typeof opts?.now === "number" && Number.isFinite(opts.now)
        ? opts.now
        : typeof opts?.now === "function"
        ? Number(opts.now())
        : nowMs;
    if (ev.deliveryClaimId) {
      const expires = Date.parse(String(ev.deliveryClaimExpiresAt || ""));
      if (!Number.isFinite(expires) || expires > at) return null;
    }
    const ttl = Number(opts?.claimTtlMs) || Number(opts?.ttlMs) || 60000;
    ev.deliveryClaimId = `test-claim-${++claimSeq}`;
    ev.deliveringAt = new Date(at).toISOString();
    ev.deliveringVia = via || "agentapi-wake";
    ev.deliveryClaimExpiresAt = new Date(at + ttl).toISOString();
    return { ...ev };
  };
  const inboxAckClaim = (eventId, claimId, opts = {}) => {
    const ev = events.find((item) => item.id === eventId);
    if (!ev) return null;
    if (!claimId || ev.deliveryClaimId !== claimId) return null;
    if (ev.deliveredAt || ev.consumedAt) return null;
    const at = typeof opts?.now === "number" ? opts.now : nowMs;
    ev.deliveredAt = new Date(at).toISOString();
    ev.deliveredVia = opts?.via || ev.deliveringVia || "agentapi-wake";
    ev.deliveryClaimId = null;
    ev.deliveringAt = null;
    ev.deliveringVia = null;
    ev.deliveryClaimExpiresAt = null;
    return { ...ev };
  };
  const inboxReleaseClaim = (eventId, claimId) => {
    const ev = events.find((item) => item.id === eventId);
    if (!ev || !claimId || ev.deliveryClaimId !== claimId) return false;
    ev.deliveryClaimId = null;
    ev.deliveringAt = null;
    ev.deliveringVia = null;
    ev.deliveryClaimExpiresAt = null;
    return true;
  };
  const mgr = createWakeManager({
    now: () => nowMs,
    setTimeout: (fn, ms) => {
      const timer = { id: timerSeq++, fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (timer) => {
      if (timer) timer.cleared = true;
    },
    getConversationState: async () => "RUN_STATE_RUNNING",
    sendMessage: async () => ({ ok: true }),
    resolveTransport: () => ({ ok: true }),
    inboxAppend: (event) => {
      const saved = { ...event, id: `evt-${events.length + 1}` };
      events.push(saved);
      return saved;
    },
    inboxGet: (id) => events.find((ev) => ev.id === id) || null,
    inboxMark: (id, patch) => {
      const ev = events.find((item) => item.id === id);
      if (ev) Object.assign(ev, patch);
    },
    inboxConsume: (id, via) => {
      const ev = events.find((item) => item.id === id);
      if (ev && !ev.consumedAt) ev.consumedAt = new Date().toISOString();
    },
    inboxClaimEvent,
    inboxAckClaim,
    inboxReleaseClaim,
    inboxFormat: () => "notice",
    workerProfile: () => ({ label: "豆包", short: "豆包", role: "画图" }),
    loadConfig: () => ({
      wake: {},
      workers: { geminiWeb: {} },
      api: { roles: { judge: { enabled: true, autoGate: false, maxAutoRetries: 1 } } },
    }),
    jobsUpsert: (record) => {
      const prev = jobs.get(record.key) || {};
      const saved = { ...prev, ...record, updatedAt: new Date().toISOString() };
      jobs.set(record.key, saved);
      return saved;
    },
    jobsMark: (key, patch) => {
      const current = jobs.get(key) || { key };
      const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
      if (next.state && next.state !== "pending" && !next.finishedAt) {
        next.finishedAt = new Date().toISOString();
      }
      jobs.set(key, next);
      return next;
    },
    jobsPending: () => Array.from(jobs.values()).filter((job) => job.state === "pending"),
    jobsList: () => Array.from(jobs.values()),
    jobsTouch: () => null,
    releaseByJobKey: () => true,
    renewLeasesByJobKey: (key, opts) => {
      renewCalls.push({ key, ...(opts || {}) });
      return 1;
    },
    traceAppend: () => {},
    log: () => {},
    ...overrides,
  });
  async function runNextTimer() {
    const timer = timers.find((t) => !t.cleared);
    if (!timer) return false;
    timer.cleared = true;
    await timer.fn();
    return true;
  }
  return {
    mgr,
    events,
    jobs,
    runNextTimer,
    timers,
    renewCalls,
    claimEvent: inboxClaimEvent,
    ackClaim: inboxAckClaim,
    releaseClaim: inboxReleaseClaim,
    advance(ms) {
      nowMs += ms;
    },
  };
}

function armCli(
  h,
  {
    key,
    worker = "deepseek",
    jobId = "sess-1",
    sessionId = "sess-1",
    poll,
    autoRetryCount = 0,
    ...extra
  }
) {
  return h.mgr.arm({
    key,
    worker,
    kind: "cli",
    jobId,
    sessionId,
    poll,
    conversationId: "c1",
    transport: { ok: true },
    pollMs: 250,
    firstDelayMs: 250,
    wakeDelayMs: 0,
    maxWaitMs: 100000,
    goal: "ship v1.6.1",
    cwd: "D:\\proj",
    autoRetryCount,
    ...extra,
  });
}

function judgeConfig(maxAutoRetries = 1, autoGate = true, enabled = true) {
  return {
    wake: {},
    workers: { geminiWeb: {} },
    api: { roles: { judge: { enabled, autoGate, maxAutoRetries } } },
  };
}

function armWeb(
  h,
  {
    key,
    baseline,
    poll,
    maxWaitMs = 100000,
    idleGiveUpMs = 1000,
    ...extra
  }
) {
  return h.mgr.arm({
    key,
    worker: "doubao",
    kind: "web",
    poll,
    baseline,
    conversationId: "c1",
    transport: { ok: true },
    pollMs: 250,
    firstDelayMs: 250,
    idleGiveUpMs,
    maxWaitMs,
    ...extra,
  });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushUntil(predicate, limit = 100) {
  for (let i = 0; i < limit && !predicate(); i += 1) {
    await Promise.resolve();
  }
  assert.ok(predicate(), "expected async condition was not reached");
}

test("resolvePostSendBaseline uses post-switch before values, not old baseline", () => {
  const baseline = resolvePostSendBaseline({
    switchedConversation: true,
    responseCountBefore: 0,
    lastResponseTailBefore: "",
    responseCount: 99,
    lastResponseTail: "old conversation tail",
  });
  assert.deepEqual(baseline, { responseCount: 0, lastResponseTail: "" });
  assert.equal(resolvePostSendBaseline(null), null);
});

test("empty response tail never counts as tailChanged (no false completion)", async () => {
  const h = makeWakeHarness();
  const res = armWeb(h, {
    key: "k-empty",
    baseline: { responseCount: 2, lastResponseTail: "" },
    poll: async () => ({ state: "idle", responseCount: 2, lastResponseTail: "" }),
  });
  assert.equal(res.armed, true);
  await h.runNextTimer();
  assert.equal(h.mgr.get("k-empty").done, false);
  assert.equal(h.mgr.get("k-empty").detected, false);
  h.advance(2000);
  await h.runNextTimer();
  const view = h.mgr.get("k-empty");
  assert.equal(view.done, true);
  assert.equal(view.detected, false);
  assert.equal(h.events.length, 0);
  h.mgr.close();
});

test("non-empty changed tail counts as completion and is included in event preview", async () => {
  const h = makeWakeHarness();
  armWeb(h, {
    key: "k-tail",
    baseline: { responseCount: 2, lastResponseTail: "" },
    poll: async () => ({ state: "idle", responseCount: 2, lastResponseTail: "final answer" }),
  });
  await h.runNextTimer();
  const view = h.mgr.get("k-tail");
  assert.equal(view.done, true);
  assert.equal(view.detected, true);
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].preview, "final answer");
  h.mgr.close();
});

test("switched-conversation baseline treats blank new conversation as not finished", async () => {
  const h = makeWakeHarness();
  // Old pre-switch baseline from a long conversation; after switching, the new
  // conversation is blank (count 0, tail ""). Using the old baseline would have
  // falsely detected completion; the post-send baseline must be used instead.
  const baseline = resolvePostSendBaseline({
    switchedConversation: true,
    responseCountBefore: 0,
    lastResponseTailBefore: "",
  });
  armWeb(h, {
    key: "k-switch",
    baseline,
    poll: async () => ({ state: "idle", responseCount: 0, lastResponseTail: "" }),
  });
  await h.runNextTimer();
  assert.equal(h.mgr.get("k-switch").done, false);
  assert.equal(h.mgr.get("k-switch").detected, false);
  h.advance(2000);
  await h.runNextTimer();
  assert.equal(h.mgr.get("k-switch").done, true);
  assert.equal(h.mgr.get("k-switch").detected, false);
  assert.equal(h.events.length, 0);
  h.mgr.close();
});

test("responseCount growth still detects completion when tail is unchanged", async () => {
  const h = makeWakeHarness();
  armWeb(h, {
    key: "k-count",
    baseline: { responseCount: 1, lastResponseTail: "same" },
    poll: async () => ({ state: "idle", responseCount: 2, lastResponseTail: "same" }),
  });
  await h.runNextTimer();
  assert.equal(h.mgr.get("k-count").done, true);
  assert.equal(h.mgr.get("k-count").detected, true);
  assert.equal(h.events.length, 1);
  h.mgr.close();
});

test("waiting_permission and Gemini Bridge permission prompt text are filtered and never trigger early wake", async () => {
  const h = makeWakeHarness();
  const permText = "Gemini Bridge\n要允许 Gemini 使用“run command”吗？\n不允许\n允许一次\n始终允许";
  assert.equal(isPermissionPromptText(permText), true);
  assert.equal(isTransientWebState({ state: "waiting_permission", hasPendingPermission: true }), true);
  assert.equal(isTransientWebState({ state: "idle", lastResponseTail: permText }), true);

  const sequence = [
    { state: "waiting_permission", hasPendingPermission: true, responseCount: 3, lastResponseTail: permText },
    { state: "idle", responseCount: 3, lastResponseTail: permText },
    { state: "running", responseCount: 4, lastResponseTail: "正在连接 Gemini Bridge" },
    { state: "idle", responseCount: 5, lastResponseTail: "showcase.html 已生成" },
  ];
  let idx = 0;
  armWeb(h, {
    key: "k-perm",
    baseline: { responseCount: 2, lastResponseTail: "old" },
    poll: async () => sequence[Math.min(idx++, sequence.length - 1)],
  });

  // Tick 1: waiting_permission -> stay active, no event
  await h.runNextTimer();
  assert.equal(h.mgr.get("k-perm").done, false);
  assert.equal(h.events.length, 0);

  // Tick 2: transient idle flicker still showing permission prompt card -> stay active, no event
  await h.runNextTimer();
  assert.equal(h.mgr.get("k-perm").done, false);
  assert.equal(h.events.length, 0);

  // Tick 3: browser auto-confirmed, back to running -> stay active
  await h.runNextTimer();
  assert.equal(h.mgr.get("k-perm").done, false);
  assert.equal(h.events.length, 0);

  // Tick 4: truly idle with real final answer -> finalize once
  await h.runNextTimer();
  assert.equal(h.mgr.get("k-perm").done, true);
  assert.equal(h.mgr.get("k-perm").detected, true);
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].preview, "showcase.html 已生成");
  h.mgr.close();
});

test("arm persists pending job record with metadata and observe marks it observed", () => {
  const h = makeWakeHarness();
  armCli(h, { key: "k-persist", poll: async () => ({ state: "running" }) });
  const rec = h.jobs.get("k-persist");
  assert.ok(rec);
  assert.equal(rec.state, "pending");
  assert.equal(rec.worker, "deepseek");
  assert.equal(rec.jobId, "sess-1");
  assert.equal(rec.sessionId, "sess-1");
  assert.equal(rec.kind, "cli");
  assert.equal(rec.conversationId, "c1");
  assert.equal(rec.goal, "ship v1.6.1");
  assert.equal(rec.cwd, "D:\\proj");
  assert.equal(rec.autoRetryCount, 0);
  assert.equal(typeof rec.createdAt, "string");
  h.mgr.observe("deepseek", "sess-1");
  assert.equal(h.jobs.get("k-persist").state, "observed");
  h.mgr.close();
});

test("judge autoGate stays off by default (no judge call, no banner)", async () => {
  let judgeCalls = 0;
  const h = makeWakeHarness({
    loadConfig: () => judgeConfig(1, false, true),
    autoGate: async () => {
      judgeCalls += 1;
      return { ok: true, verdict: "PASS", summary: "x", issues: [] };
    },
  });
  const seq = [{ state: "running" }, { state: "idle", exitCode: 0, stdoutTail: "done" }];
  let i = 0;
  armCli(h, { key: "k-off", poll: async () => seq[Math.min(i++, seq.length - 1)] });
  await h.runNextTimer();
  await h.runNextTimer();
  assert.equal(judgeCalls, 0);
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].preview, "done");
  h.mgr.close();
});

test("judge autoGate PASS prepends compact verdict banner to inbox preview", async () => {
  const judgeCalls = [];
  const fixCalls = [];
  const h = makeWakeHarness({
    loadConfig: () => judgeConfig(1, true, true),
    autoGate: async (ctx) => {
      judgeCalls.push(ctx);
      return { ok: true, verdict: "PASS", summary: "all green", issues: [] };
    },
    sendFix: async (ctx) => {
      fixCalls.push(ctx);
      return { ok: true, sent: true };
    },
  });
  const seq = [{ state: "running" }, { state: "idle", exitCode: 0, stdoutTail: "done output" }];
  let i = 0;
  armCli(h, { key: "k-pass", poll: async () => seq[Math.min(i++, seq.length - 1)] });
  await h.runNextTimer();
  assert.equal(h.mgr.get("k-pass").done, false);
  await h.runNextTimer();
  assert.equal(judgeCalls.length, 1);
  assert.equal(judgeCalls[0].goal, "ship v1.6.1");
  assert.equal(judgeCalls[0].cwd, "D:\\proj");
  assert.equal(judgeCalls[0].workerOutput, "done output");
  assert.equal(fixCalls.length, 0);
  assert.equal(h.events.length, 1);
  assert.match(h.events[0].preview, /^\[judge: PASS\] all green\n/);
  assert.match(h.events[0].preview, /done output/);
  assert.equal(h.jobs.get("k-pass").state, "done");
  h.mgr.close();
});

test("judge autoGate NEEDS_FIX sends repair prompt, re-arms monitor, and does not wake early", async () => {
  const judgeCalls = [];
  const judgeResults = [
    {
      ok: true,
      verdict: "NEEDS_FIX",
      summary: "tests failed",
      issues: ["bug A", "bug B"],
      nextAction: "fix tests",
    },
    { ok: true, verdict: "PASS", summary: "fixed now", issues: [] },
  ];
  const fixCalls = [];
  const h = makeWakeHarness({
    loadConfig: () => judgeConfig(1, true, true),
    autoGate: async (ctx) => {
      judgeCalls.push(ctx);
      return judgeResults.shift() || { ok: true, verdict: "WARN", summary: "no more", issues: [] };
    },
    sendFix: async (ctx) => {
      fixCalls.push(ctx);
      return { ok: true, sent: true, jobId: "sess-1", sessionId: "sess-1" };
    },
  });
  const seq = [
    { state: "running" },
    { state: "idle", exitCode: 0, stdoutTail: "first attempt" },
    { state: "running" },
    { state: "idle", exitCode: 0, stdoutTail: "fixed output" },
  ];
  let i = 0;
  armCli(h, { key: "k-retry", poll: async () => seq[Math.min(i++, seq.length - 1)] });
  await h.runNextTimer();
  await h.runNextTimer();
  assert.equal(judgeCalls.length, 1);
  assert.equal(fixCalls.length, 1);
  assert.match(fixCalls[0].prompt, /tests failed/);
  assert.match(fixCalls[0].prompt, /bug A/);
  assert.match(fixCalls[0].prompt, /bug B/);
  assert.equal(h.events.length, 0, "commander must not be woken early");
  assert.equal(h.jobs.get("k-retry").state, "pending");
  assert.equal(h.jobs.get("k-retry").autoRetryCount, 1);
  assert.equal(h.mgr.get("k-retry").done, false);
  await h.runNextTimer();
  assert.equal(h.events.length, 0);
  await h.runNextTimer();
  assert.equal(judgeCalls.length, 2);
  assert.equal(h.events.length, 1);
  assert.match(h.events[0].preview, /^\[judge: PASS\] fixed now\n/);
  assert.match(h.events[0].preview, /fixed output/);
  assert.equal(h.jobs.get("k-retry").state, "done");
  assert.equal(h.jobs.get("k-retry").autoRetryCount, 1);
  h.mgr.close();
});

test("judge autoGate wakes normally after maxAutoRetries is exhausted", async () => {
  const fixCalls = [];
  const h = makeWakeHarness({
    loadConfig: () => judgeConfig(1, true, true),
    autoGate: async () => ({
      ok: true,
      verdict: "NEEDS_FIX",
      summary: "still broken",
      issues: ["bug Z"],
    }),
    sendFix: async (ctx) => {
      fixCalls.push(ctx);
      return { ok: true, sent: true };
    },
  });
  const seq = [{ state: "running" }, { state: "idle", exitCode: 0, stdoutTail: "attempt" }];
  let i = 0;
  armCli(h, {
    key: "k-max",
    autoRetryCount: 1,
    poll: async () => seq[Math.min(i++, seq.length - 1)],
  });
  await h.runNextTimer();
  await h.runNextTimer();
  assert.equal(fixCalls.length, 0);
  assert.equal(h.events.length, 1);
  assert.match(h.events[0].preview, /^\[judge: NEEDS_FIX\] still broken \| issues: bug Z/);
  assert.equal(h.jobs.get("k-max").state, "done");
  h.mgr.close();
});

test("judge autoGate failure fails open and still wakes the commander", async () => {
  const sent = [];
  const h = makeWakeHarness({
    loadConfig: () => judgeConfig(1, true, true),
    autoGate: async () => {
      throw new Error("judge down");
    },
    sendFix: async () => {
      throw new Error("should not be called");
    },
    getConversationState: async () => "RUN_STATE_IDLE",
    sendMessage: async (payload) => {
      sent.push(payload);
      return { ok: true };
    },
    inboxFormat: (evt) => String(evt.preview || ""),
  });
  const seq = [{ state: "running" }, { state: "idle", exitCode: 0, stdoutTail: "worker done" }];
  let i = 0;
  armCli(h, { key: "k-failopen", poll: async () => seq[Math.min(i++, seq.length - 1)] });
  await h.runNextTimer();
  await h.runNextTimer();
  assert.equal(h.events.length, 1);
  assert.match(h.events[0].preview, /^\[judge: error\] judge down\n/);
  assert.match(h.events[0].preview, /worker done/);
  assert.equal(h.events[0].deliveredAt, undefined);
  await h.runNextTimer();
  assert.equal(sent.length, 1);
  assert.match(sent[0].content, /judge: error/);
  assert.equal(h.events[0].deliveredVia, "agentapi-wake");
  h.mgr.close();
});

function toolLimitConfig(geminiPatch = {}) {
  return {
    wake: {},
    workers: {
      geminiWeb: {
        filterPermissionWake: true,
        singleLineHint: true,
        autoContinueOnToolLimit: true,
        maxToolLimitContinues: 3,
        judgeBeforeContinue: true,
        ...geminiPatch,
      },
    },
    api: {
      enabled: true,
      apiKey: "sk-test-judge-key",
      roles: { judge: { enabled: true, autoGate: false, maxAutoRetries: 1 } },
    },
  };
}

function armGeminiWeb(h, options = {}) {
  return h.mgr.arm({
    key: options.key || "gemini:web:k1",
    worker: "gemini-web",
    kind: "web",
    poll: options.poll,
    baseline: options.baseline || { responseCount: 1, lastResponseTail: "old" },
    targetId: "T1",
    urlContains: "gemini.google.com",
    conversationId: "c1",
    transport: { ok: true },
    pollMs: 250,
    firstDelayMs: 250,
    wakeDelayMs: 0,
    idleGiveUpMs: 1000,
    maxWaitMs: 100000,
    goal: options.goal || "完成设置页三项控件",
    toolLimitContinues: options.toolLimitContinues || 0,
    lastToolLimitTail: options.lastToolLimitTail || "",
  });
}

test("isToolLimitSnapshot / isSimilarToolLimitTail accept only structured signals or short standalone legacy notices", () => {
  // Legacy state alone or hasToolLimit flag alone is NOT a hard signal.
  assert.equal(isToolLimitSnapshot({ state: "tool_limit" }), false);
  assert.equal(isToolLimitSnapshot({ state: "tool_limit", hasToolLimit: false }), false);
  assert.equal(isToolLimitSnapshot({ state: "idle", hasToolLimit: true }), false);
  assert.equal(isToolLimitSnapshot({ state: "idle", hasToolLimit: false }), false);
  assert.equal(isToolLimitSnapshot({ state: "idle", lastResponseTail: "工具调用已达上限" }), false);
  // Short standalone legacy notice with state=tool_limit is still accepted.
  assert.equal(
    isToolLimitSnapshot({
      state: "tool_limit",
      hasToolLimit: true,
      lastResponseTail: "工具调用已达上限，请稍后再试",
    }),
    true
  );
  assert.equal(
    isToolLimitSnapshot({
      state: "tool_limit",
      lastResponseTail: "  tool call limit reached. Please try again later.  ",
    }),
    true
  );
  assert.equal(
    isToolLimitSnapshot({
      state: "tool_limit",
      hasToolLimit: false,
      lastResponseTail: "工具调用已达上限，请稍后再试",
    }),
    false
  );
  // A normal answer that quotes/explains the wording must never be a signal.
  const longAnswer =
    "任务已经完成。说明：页面偶尔出现的“工具调用已达上限 / tool call limit”只是提示文案，我在这里引用它是为了解释错误处理逻辑，并非本任务失败。".repeat(
      3
    );
  assert.ok(longAnswer.length > 200);
  assert.equal(
    isToolLimitSnapshot({
      state: "idle",
      hasToolLimit: true,
      lastResponseTail: `工具调用已达上限 / tool call limit 是页面提示文案，以下是正常最终回答：${longAnswer}`,
    }),
    false
  );
  assert.equal(
    isToolLimitSnapshot({
      state: "tool_limit",
      hasToolLimit: true,
      lastResponseTail: longAnswer,
    }),
    false
  );
  assert.equal(
    isToolLimitSnapshot({
      state: "tool_limit",
      lastResponseTail: "解释一下：工具调用已达上限只是界面上的提示文案。",
    }),
    false
  );
  // Even when a prose answer starts with the notice wording, extra explanatory
  // text means it is not a standalone system notice.
  assert.equal(
    isToolLimitSnapshot({
      state: "tool_limit",
      hasToolLimit: true,
      lastResponseTail: "工具调用已达上限的解释：本任务其实已经正常完成，以下是结果说明。",
    }),
    false
  );
  assert.equal(
    isToolLimitSnapshot({
      state: "tool_limit",
      hasToolLimit: true,
      lastResponseTail: "工具调用已达上限，尾部输出",
    }),
    false
  );
  // Real Gemini reply: begins with the limit notice and continues with a long
  // progress summary (>200 chars). toolLimitUi stays false, but state is
  // "tool_limit" and it must still count as a hard signal for auto-continue.
  const realLimitReply =
    "工具调用次数已达上限，当前无法直接读写文件。已完成进度摘要：已更新 index.html 的归档面板与 flow 轮询逻辑，已核对 /api/config 与 /api/status 的字段映射，" +
    "剩余工作：补齐设置页的 Gemini 自动续跑控件、跑完 npm run check 与相关单测，并汇报最终改动范围。".repeat(3);
  assert.ok(realLimitReply.length > 200);
  assert.equal(
    isToolLimitSnapshot({
      state: "tool_limit",
      toolLimitUi: false,
      hasToolLimit: true,
      lastResponseTail: realLimitReply,
    }),
    true
  );
  // A normal answer that quotes the same wording in its BODY (not leading)
  // must never be misread as a tool-limit reply.
  const quotedInBody =
    `任务全部完成，以下是说明。注意：界面提示“工具调用次数已达上限”只是文案引用，` +
    "并非本次任务的真实状态，所有检查均已通过。".repeat(10);
  assert.ok(quotedInBody.length > 200);
  assert.equal(
    isToolLimitSnapshot({
      state: "tool_limit",
      hasToolLimit: true,
      lastResponseTail: quotedInBody,
    }),
    false
  );
  // Explicit structured markers / error codes.
  assert.equal(isToolLimitSnapshot({ state: "idle", toolLimitStructured: true }), true);
  assert.equal(isToolLimitSnapshot({ state: "idle", toolLimitUi: true }), true);
  assert.equal(isToolLimitSnapshot({ state: "idle", toolLimitSignal: true }), true);
  assert.equal(isToolLimitSnapshot({ state: "idle", toolLimitSignal: "ui" }), true);
  assert.equal(isToolLimitSnapshot({ state: "idle", toolLimitSignal: "system_error" }), true);
  assert.equal(isToolLimitSnapshot({ state: "idle", toolLimitSignal: "other" }), false);
  assert.equal(isToolLimitSnapshot({ systemError: { code: "TOOL_CALL_LIMIT" } }), true);
  assert.equal(isToolLimitSnapshot({ systemError: { type: "tool_call_limit_exceeded" } }), true);
  assert.equal(isToolLimitSnapshot({ structuredError: { code: "tool-call-limit" } }), true);
  assert.equal(isToolLimitSnapshot({ structuredError: { type: "other_error" } }), false);
  assert.equal(isToolLimitSnapshot({ errorCode: "TOOL_LIMIT" }), true);
  assert.equal(isToolLimitSnapshot({ code: "tool_call_limit" }), true);
  assert.equal(isToolLimitSnapshot({ errorCode: "OTHER" }), false);
  assert.equal(isToolLimitSnapshot(null), false);
  assert.equal(isSimilarToolLimitTail("same tail", "same   tail"), true);
  assert.equal(
    isSimilarToolLimitTail(
      "工具调用已达上限，请稍后重试。错误码 500，工作流节点 A 失败。",
      "工具调用已达上限，请稍后重试。错误码 500，工作流节点 A 失败。"
    ),
    true
  );
  assert.equal(isSimilarToolLimitTail("alpha result complete", "totally different output"), false);
  assert.equal(isSimilarToolLimitTail("", "anything"), false);
});

test("autoContinueOnToolLimit default false: tool_limit wakes normally without judge or continuation", async () => {
  let judgeCalls = 0;
  let sendCalls = 0;
  const h = makeWakeHarness({
    loadConfig: () => ({
      wake: {},
      workers: { geminiWeb: { filterPermissionWake: true, singleLineHint: true } },
      api: { roles: { judge: { enabled: true } } },
    }),
    continueCheck: async () => {
      judgeCalls += 1;
      return { ok: true, verdict: "CONTINUE", summary: "should not run" };
    },
    sendFix: async () => {
      sendCalls += 1;
      return { ok: true, sent: true };
    },
  });
  const seq = [
    { state: "running", responseCount: 1, lastResponseTail: "old" },
    {
      state: "tool_limit",
      hasToolLimit: true,
      responseCount: 2,
      lastResponseTail: "工具调用已达上限，请稍后再试",
    },
  ];
  let idx = 0;
  armGeminiWeb(h, { key: "k-default-off", poll: async () => seq[Math.min(idx++, seq.length - 1)] });
  await h.runNextTimer();
  await h.runNextTimer();
  assert.equal(judgeCalls, 0);
  assert.equal(sendCalls, 0);
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].status, "tool_limit");
  assert.equal(h.events[0].preview, "工具调用已达上限，请稍后再试");
  assert.equal(h.mgr.get("k-default-off").toolLimitContinues, 0);
  assert.equal(h.jobs.get("k-default-off").state, "done");
  h.mgr.close();
});

test("normal idle response mentioning 要不要 / 是否需要 NEVER triggers auto-continue (hard-signal only)", async () => {
  let judgeCalls = 0;
  let sendCalls = 0;
  const h = makeWakeHarness({
    loadConfig: () => toolLimitConfig(),
    continueCheck: async () => {
      judgeCalls += 1;
      return { ok: true, verdict: "CONTINUE", summary: "should not run" };
    },
    sendFix: async () => {
      sendCalls += 1;
      return { ok: true, sent: true };
    },
  });
  const idleText =
    "已完成原任务。要不要我顺手把整页样式也优化一下？是否需要我继续补可选优化？下一步建议可以做主题动画。";
  const seq = [
    { state: "running", responseCount: 1, lastResponseTail: "old" },
    { state: "idle", hasToolLimit: false, responseCount: 2, lastResponseTail: idleText },
  ];
  let idx = 0;
  armGeminiWeb(h, { key: "k-idle-ask", poll: async () => seq[Math.min(idx++, seq.length - 1)] });
  await h.runNextTimer();
  await h.runNextTimer();
  assert.equal(judgeCalls, 0, "normal idle must never call continue_check");
  assert.equal(sendCalls, 0, "normal idle must never send a continuation");
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].status, "idle");
  assert.equal(h.events[0].preview, idleText);
  assert.equal(h.jobs.get("k-idle-ask").state, "done");
  h.mgr.close();
});

test("judgeBeforeContinue false skips judge and sends single-line continuation, re-arms baseline, no early wake", async () => {
  let judgeCalls = 0;
  const sendCalls = [];
  const h = makeWakeHarness({
    loadConfig: () => toolLimitConfig({ judgeBeforeContinue: false }),
    continueCheck: async () => {
      judgeCalls += 1;
      return { ok: true, verdict: "ABORT", summary: "must be skipped" };
    },
    sendFix: async (ctx) => {
      sendCalls.push(ctx);
      return {
        ok: true,
        sent: true,
        targetId: "T1",
        responseCountBefore: 4,
        lastResponseTailBefore: "工具调用已达上限，请稍后再试",
      };
    },
  });
  const seq = [
    { state: "running", responseCount: 1, lastResponseTail: "old" },
    {
      state: "tool_limit",
      hasToolLimit: true,
      responseCount: 4,
      lastResponseTail: "工具调用已达上限，请稍后再试",
    },
    { state: "running", responseCount: 4, lastResponseTail: "工具调用已达上限，请稍后再试" },
    { state: "idle", responseCount: 5, lastResponseTail: "续跑完成的新结果" },
  ];
  let idx = 0;
  armGeminiWeb(h, { key: "k-direct", poll: async () => seq[Math.min(idx++, seq.length - 1)] });
  await h.runNextTimer();
  await h.runNextTimer();
  assert.equal(judgeCalls, 0);
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0].prompt, TOOL_LIMIT_CONTINUE_PROMPT);
  assert.equal(sendCalls[0].message, TOOL_LIMIT_CONTINUE_PROMPT);
  assert.equal(sendCalls[0].prompt.includes("\n"), false);
  assert.equal(sendCalls[0].prompt.includes("\r"), false);
  assert.equal(sendCalls[0].targetId, "T1");
  assert.equal(sendCalls[0].urlContains, "gemini.google.com");
  assert.equal(sendCalls[0].goal, "完成设置页三项控件");
  assert.equal(h.events.length, 0, "commander must not be woken early after continuation");
  assert.equal(h.jobs.get("k-direct").state, "pending");
  assert.equal(h.jobs.get("k-direct").toolLimitContinues, 1);
  assert.equal(h.jobs.get("k-direct").lastToolLimitTail, "工具调用已达上限，请稍后再试");
  const view = h.mgr.get("k-direct");
  assert.equal(view.toolLimitContinues, 1);
  assert.equal(view.done, false);

  await h.runNextTimer();
  assert.equal(h.events.length, 0);
  await h.runNextTimer();
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].status, "idle");
  assert.match(h.events[0].preview, /续跑完成的新结果/);
  assert.equal(h.jobs.get("k-direct").state, "done");
  assert.equal(h.jobs.get("k-direct").toolLimitContinues, 1);
  h.mgr.close();
});

test("judgeBeforeContinue true calls continue_check with goal/output and continues only on CONTINUE", async () => {
  const judgeCtxs = [];
  const sendCalls = [];
  const h = makeWakeHarness({
    loadConfig: () => toolLimitConfig(),
    continueCheck: async (ctx) => {
      judgeCtxs.push(ctx);
      return { ok: true, verdict: "CONTINUE", summary: "原 goal 尚缺测试" };
    },
    sendFix: async (ctx) => {
      sendCalls.push(ctx);
      return { ok: true, sent: true, baseline: { responseCount: 3, lastResponseTail: "上限尾" } };
    },
  });
  const seq = [
    { state: "running", responseCount: 1, lastResponseTail: "old" },
    {
      state: "tool_limit",
      toolLimitStructured: true,
      hasToolLimit: true,
      responseCount: 3,
      lastResponseTail: "上限尾",
    },
    { state: "running", responseCount: 3, lastResponseTail: "上限尾" },
    { state: "idle", responseCount: 4, lastResponseTail: "裁判放行后的最终结果" },
  ];
  let idx = 0;
  armGeminiWeb(h, { key: "k-judge-continue", poll: async () => seq[Math.min(idx++, seq.length - 1)] });
  await h.runNextTimer();
  await h.runNextTimer();
  assert.equal(judgeCtxs.length, 1);
  assert.equal(judgeCtxs[0].goal, "完成设置页三项控件");
  assert.equal(judgeCtxs[0].workerOutput, "上限尾");
  assert.equal(judgeCtxs[0].reason, "tool_limit");
  assert.equal(judgeCtxs[0].worker, "gemini-web");
  assert.equal(judgeCtxs[0].targetId, "T1");
  assert.equal(sendCalls.length, 1);
  assert.equal(h.events.length, 0);
  assert.equal(h.jobs.get("k-judge-continue").toolLimitContinues, 1);
  await h.runNextTimer();
  await h.runNextTimer();
  assert.equal(h.events.length, 1);
  assert.match(h.events[0].preview, /裁判放行后的最终结果/);
  h.mgr.close();
});

test("judge DONE / ABORT / exception wakes commander immediately with compact reason and no continuation", async () => {
  for (const [label, hook] of [
    ["done", async () => ({ ok: true, verdict: "DONE", summary: "原 goal 已完成" })],
    ["abort", async () => ({ ok: true, verdict: "ABORT", summary: "卡在相同报错" })],
    ["error", async () => { throw new Error("judge down"); }],
  ]) {
    const sendCalls = [];
    const h = makeWakeHarness({
      loadConfig: () => toolLimitConfig(),
      continueCheck: hook,
      sendFix: async (ctx) => {
        sendCalls.push(ctx);
        return { ok: true, sent: true };
      },
    });
    const seq = [
      { state: "running", responseCount: 1, lastResponseTail: "old" },
      {
        state: "tool_limit",
        toolLimitStructured: true,
        hasToolLimit: true,
        responseCount: 2,
        lastResponseTail: "工具调用已达上限，尾部输出",
      },
    ];
    let idx = 0;
    armGeminiWeb(h, { key: `k-judge-${label}`, poll: async () => seq[Math.min(idx++, seq.length - 1)] });
    await h.runNextTimer();
    await h.runNextTimer();
    assert.equal(sendCalls.length, 0, `${label} must not continue`);
    assert.equal(h.events.length, 1, `${label} must wake commander`);
    assert.match(h.events[0].preview, /^\[tool_limit: aborted\] (?:judge |continue_check )/);
    assert.equal(h.events[0].status, "tool_limit");
    assert.match(h.events[0].preview, /工具调用已达上限，尾部输出/);
    assert.equal(h.jobs.get(`k-judge-${label}`).state, "done");
    h.mgr.close();
  }
});

test("tool_limit at maxToolLimitContinues auto-aborts and wakes commander with [tool_limit: aborted]", async () => {
  let judgeCalls = 0;
  let sendCalls = 0;
  const h = makeWakeHarness({
    loadConfig: () => toolLimitConfig({ maxToolLimitContinues: 2 }),
    continueCheck: async () => {
      judgeCalls += 1;
      return { ok: true, verdict: "CONTINUE", summary: "would continue" };
    },
    sendFix: async () => {
      sendCalls += 1;
      return { ok: true, sent: true };
    },
  });
  const seq = [
    { state: "running", responseCount: 1, lastResponseTail: "old" },
    {
      state: "tool_limit",
      toolLimitUi: true,
      hasToolLimit: true,
      responseCount: 2,
      lastResponseTail: "又到上限了",
    },
  ];
  let idx = 0;
  armGeminiWeb(h, {
    key: "k-max",
    toolLimitContinues: 2,
    poll: async () => seq[Math.min(idx++, seq.length - 1)],
  });
  await h.runNextTimer();
  await h.runNextTimer();
  assert.equal(judgeCalls, 0);
  assert.equal(sendCalls, 0);
  assert.equal(h.events.length, 1);
  assert.match(h.events[0].preview, /^\[tool_limit: aborted\] 已达到最大自动续跑次数 \(2\/2\)/);
  assert.match(h.events[0].preview, /又到上限了/);
  assert.equal(h.jobs.get("k-max").toolLimitContinues, 2);
  h.mgr.close();
});

test("tool_limit with repeated/similar tail auto-aborts and wakes commander without judge or send", async () => {
  let judgeCalls = 0;
  let sendCalls = 0;
  const previousTail = "工具调用已达上限，请稍后再试。错误码 500，工作流节点 A 失败。";
  const h = makeWakeHarness({
    loadConfig: () => toolLimitConfig(),
    continueCheck: async () => {
      judgeCalls += 1;
      return { ok: true, verdict: "CONTINUE", summary: "would continue" };
    },
    sendFix: async () => {
      sendCalls += 1;
      return { ok: true, sent: true };
    },
  });
  const seq = [
    { state: "running", responseCount: 1, lastResponseTail: "old" },
    {
      state: "tool_limit",
      toolLimitStructured: true,
      hasToolLimit: true,
      responseCount: 2,
      lastResponseTail: `  ${previousTail}\n`,
    },
  ];
  let idx = 0;
  armGeminiWeb(h, {
    key: "k-dup",
    lastToolLimitTail: previousTail,
    poll: async () => seq[Math.min(idx++, seq.length - 1)],
  });
  await h.runNextTimer();
  await h.runNextTimer();
  assert.equal(judgeCalls, 0);
  assert.equal(sendCalls, 0);
  assert.equal(h.events.length, 1);
  assert.match(h.events[0].preview, /^\[tool_limit: aborted\] 检测到与上次 tool_limit/);
  assert.match(h.events[0].preview, /错误码 500/);
  assert.equal(h.jobs.get("k-dup").state, "done");
  h.mgr.close();
});

test("P0-1: detectRunningConversation requires exactly one RUNNING conversation", async () => {
  const transport = { ok: true, lsAddress: "http://127.0.0.1:9", csrfToken: "csrf" };
  const originalFetch = globalThis.fetch;
  const calls = [];
  const setResponse = (conversations) => {
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ conversations }),
      };
    };
  };
  try {
    const conv = (id, runState, updateTime) => ({ id, state: { runState, updateTime } });
    setResponse([
      conv("conv-A", "RUN_STATE_RUNNING", "2026-01-01T00:00:01Z"),
      conv("conv-C", "RUN_STATE_IDLE", "2026-01-01T00:00:09Z"),
    ]);
    const single = await detectRunningConversation(transport);
    assert.deepEqual(single, {
      ok: true,
      conversationId: "conv-A",
      runningCount: 1,
      runningIds: ["conv-A"],
    });
    assert.equal(await detectRunningConversationId(transport), "conv-A");
    assert.match(String(calls[0].url), /product\.v1\.ConversationService\/ListConversations$/);
    assert.equal(JSON.parse(calls[0].init.body).pageSize, 50);

    setResponse([
      conv("conv-A", "RUN_STATE_RUNNING", "2026-01-01T00:00:01Z"),
      conv("conv-B", "RUN_STATE_RUNNING", "2026-01-01T00:00:99Z"),
      conv("conv-C", "RUN_STATE_IDLE", "2026-01-01T00:00:09Z"),
    ]);
    const multiple = await detectRunningConversation(transport);
    assert.equal(multiple.ok, false);
    assert.equal(multiple.conversationId, null);
    assert.equal(multiple.reason, "conversation_not_detected");
    assert.equal(multiple.runningCount, 2);
    assert.deepEqual(multiple.runningIds, ["conv-A", "conv-B"]);
    assert.equal(
      await detectRunningConversationId(transport),
      null,
      "must never pick the most recently updated RUNNING conversation"
    );

    setResponse([conv("conv-C", "RUN_STATE_IDLE", "2026-01-01T00:00:09Z")]);
    const none = await detectRunningConversation(transport);
    assert.equal(none.ok, false);
    assert.equal(none.conversationId, null);
    assert.equal(none.reason, "conversation_not_detected");
    assert.equal(none.runningCount, 0);
    assert.deepEqual(none.runningIds, []);
    assert.equal(await detectRunningConversationId(transport), null);

    const before = calls.length;
    const unavailable = await detectRunningConversation({
      ok: false,
      reason: "antigravity_ls_not_found",
    });
    assert.deepEqual(unavailable, {
      ok: false,
      conversationId: null,
      reason: "antigravity_wake_unavailable",
      runningCount: 0,
      runningIds: [],
    });
    assert.equal(calls.length, before, "unavailable transport must not call the service");
    assert.equal(await detectRunningConversationId({ ok: false }), null);

    globalThis.fetch = async () => {
      throw new Error("network down");
    };
    await assert.rejects(() => detectRunningConversation(transport), /network down/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("P1-7: bound session treats null/empty/missing snapshot sessionId as foreign", () => {
  assert.equal(isForeignSessionSnapshot("chat-A", { sessionId: "chat-B" }), true);
  assert.equal(isForeignSessionSnapshot("chat-A", { sessionId: "chat-A" }), false);
  assert.equal(isForeignSessionSnapshot(" chat-A ", { sessionId: "chat-A" }), false);
  assert.equal(isForeignSessionSnapshot("chat-A", { sessionId: null }), true);
  assert.equal(isForeignSessionSnapshot("chat-A", { sessionId: undefined }), true);
  assert.equal(isForeignSessionSnapshot("chat-A", { sessionId: "" }), true);
  assert.equal(isForeignSessionSnapshot("chat-A", { sessionId: "   " }), true);
  assert.equal(isForeignSessionSnapshot("chat-A", {}), true);
  assert.equal(isForeignSessionSnapshot("chat-A", null), true);
  assert.equal(isForeignSessionSnapshot("", { sessionId: "chat-B" }), false);
  assert.equal(isForeignSessionSnapshot("   ", { sessionId: null }), false);
});

test("P1-16: normal answer quoting tool-limit text with hasToolLimit=true never auto-continues", async () => {
  let judgeCalls = 0;
  let sendCalls = 0;
  const h = makeWakeHarness({
    loadConfig: () => toolLimitConfig({ judgeBeforeContinue: false }),
    continueCheck: async () => {
      judgeCalls += 1;
      return { ok: true, verdict: "CONTINUE", summary: "must not run" };
    },
    sendFix: async () => {
      sendCalls += 1;
      return { ok: true, sent: true };
    },
  });
  const longAnswer =
    `任务全部完成，测试通过。这里只是引用页面文案“工具调用已达上限 / tool call limit”解释错误提示逻辑，并非任务失败。${"补充说明：所有修改均已验证。".repeat(8)}`;
  const seq = [
    { state: "running", responseCount: 1, lastResponseTail: "old" },
    { state: "idle", hasToolLimit: true, responseCount: 2, lastResponseTail: longAnswer },
  ];
  let idx = 0;
  armGeminiWeb(h, {
    key: "k-normal-quote",
    poll: async () => seq[Math.min(idx++, seq.length - 1)],
  });
  await h.runNextTimer();
  await h.runNextTimer();
  assert.equal(judgeCalls, 0);
  assert.equal(sendCalls, 0);
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].status, "idle");
  assert.equal(h.events[0].preview, longAnswer);
  assert.equal(h.mgr.get("k-normal-quote").toolLimitContinues, 0);
  h.mgr.close();
});

test("P1-13: arm supersedes active monitors with the same key or same worker+sessionId", async () => {
  const h = makeWakeHarness();
  let oldPolls = 0;
  let newPolls = 0;
  armCli(h, {
    key: "deepseek:old",
    jobId: "sess-1#1",
    adapterJobId: "sess-1",
    sessionId: "sess-1",
    poll: async () => {
      oldPolls += 1;
      return { state: "running" };
    },
  });
  const oldTimer = h.timers.find((timer) => !timer.cleared);
  armCli(h, {
    key: "deepseek:new",
    jobId: "sess-1#2",
    adapterJobId: "sess-1",
    sessionId: "sess-1",
    poll: async () => {
      newPolls += 1;
      return { state: "running" };
    },
  });
  assert.equal(oldTimer.cleared, true, "old timer must be cancelled");
  const oldView = h.mgr.get("deepseek:old");
  assert.equal(oldView.done, true);
  assert.equal(oldView.superseded, true);
  assert.equal(oldView.cancelled, true);
  assert.equal(oldView.closed, true);
  assert.equal(h.jobs.get("deepseek:old").state, "superseded");
  assert.equal(h.jobs.get("deepseek:old").reason, "superseded");
  assert.equal(h.jobs.get("deepseek:new").state, "pending");
  await h.runNextTimer();
  assert.equal(oldPolls, 0, "superseded monitor must never poll the new job");
  assert.equal(newPolls, 1);
  assert.equal(Array.from(h.jobs.values()).filter((j) => j.state === "pending").length, 1);
  h.mgr.close();

  const h2 = makeWakeHarness();
  let firstPolls = 0;
  let secondPolls = 0;
  armCli(h2, {
    key: "deepseek:same",
    jobId: "sess-9#1",
    sessionId: "sess-9",
    poll: async () => {
      firstPolls += 1;
      return { state: "running" };
    },
  });
  const firstTimer = h2.timers.find((timer) => !timer.cleared);
  armCli(h2, {
    key: "deepseek:same",
    jobId: "sess-9#2",
    adapterJobId: "sess-9",
    sessionId: "sess-9",
    poll: async () => {
      secondPolls += 1;
      return { state: "running" };
    },
  });
  assert.equal(firstTimer.cleared, true);
  assert.equal(h2.jobs.get("deepseek:same").state, "pending");
  assert.equal(h2.jobs.get("deepseek:same").jobId, "sess-9#2");
  assert.equal(h2.jobs.get("deepseek:same").adapterJobId, "sess-9");
  await h2.runNextTimer();
  assert.equal(firstPolls, 0);
  assert.equal(secondPolls, 1);
  assert.equal(Array.from(h2.jobs.values()).filter((j) => j.state === "pending").length, 1);
  h2.mgr.close();
});

test("P1-13: observe matches dispatcher jobId aliases and cancels the polling timer", async () => {
  const h = makeWakeHarness();
  let polls = 0;
  armCli(h, {
    key: "deepseek:alias1",
    jobId: "sess-1#2",
    adapterJobId: "sess-1",
    sessionId: "sess-1",
    poll: async () => {
      polls += 1;
      return { state: "running" };
    },
  });
  assert.equal(h.jobs.get("deepseek:alias1").adapterJobId, "sess-1");
  assert.equal(h.mgr.get("deepseek:alias1").adapterJobId, "sess-1");
  h.mgr.observe("deepseek", "sess-1");
  assert.equal(h.mgr.get("deepseek:alias1").observed, true);
  assert.equal(h.jobs.get("deepseek:alias1").state, "observed");
  assert.equal(await h.runNextTimer(), false, "observed monitor timer must be cancelled");
  assert.equal(polls, 0);
  h.mgr.close();

  const h2 = makeWakeHarness();
  armCli(h2, {
    key: "deepseek:alias2",
    jobId: "sess-2#7",
    adapterJobId: "sess-2",
    sessionId: "sess-2",
    poll: async () => ({ state: "running" }),
  });
  h2.mgr.observe("deepseek", "sess-2#7");
  assert.equal(h2.mgr.get("deepseek:alias2").observed, true);
  assert.equal(h2.jobs.get("deepseek:alias2").state, "observed");
  h2.mgr.close();

  const h3 = makeWakeHarness();
  armCli(h3, {
    key: "deepseek:alias3",
    jobId: "sess-3#1",
    adapterJobId: "sess-3",
    sessionId: "sess-3",
    poll: async () => ({ state: "running" }),
  });
  h3.mgr.observe("deepseek", "sess-3");
  assert.equal(h3.mgr.get("deepseek:alias3").observed, true);
  h3.mgr.close();
});

test("P1-15: rearm switches target/session/adapterJobId and the next poll receives fresh ctx", async () => {
  const ctxs = [];
  const sendCalls = [];
  const h = makeWakeHarness({
    loadConfig: () => toolLimitConfig({ judgeBeforeContinue: false }),
    sendFix: async (ctx) => {
      sendCalls.push(ctx);
      return {
        ok: true,
        sent: true,
        jobId: "raw-2",
        adapterJobId: "raw-2",
        sessionId: "S2",
        targetId: "T2",
        urlContains: "gemini.google.com/newchat",
        cwd: "/new/cwd",
        baseline: { responseCount: 2, lastResponseTail: "限额提示" },
      };
    },
  });
  const seq = [
    { state: "running", sessionId: "S1", responseCount: 1, lastResponseTail: "old" },
    {
      state: "tool_limit",
      toolLimitStructured: true,
      sessionId: "S1",
      responseCount: 2,
      lastResponseTail: "工具调用已达上限，请稍后再试",
    },
    { state: "running", sessionId: "S2", responseCount: 2, lastResponseTail: "限额提示" },
    { state: "idle", sessionId: "S2", responseCount: 3, lastResponseTail: "新目标完成结果" },
  ];
  let idx = 0;
  const armed = h.mgr.arm({
    key: "gemini:web:ctx1",
    worker: "gemini-web",
    kind: "web",
    poll: async (ctx) => {
      ctxs.push(ctx);
      return seq[Math.min(idx++, seq.length - 1)];
    },
    baseline: { responseCount: 1, lastResponseTail: "old" },
    sessionId: "S1",
    targetId: "T1",
    urlContains: "gemini.google.com",
    conversationId: "c1",
    transport: { ok: true },
    pollMs: 250,
    firstDelayMs: 250,
    wakeDelayMs: 0,
    idleGiveUpMs: 1000,
    maxWaitMs: 100000,
    goal: "完成切换后的任务",
    cwd: "/old/cwd",
  });
  assert.equal(armed.armed, true);
  await h.runNextTimer();
  assert.deepEqual(ctxs[0], {
    key: "gemini:web:ctx1",
    worker: "gemini-web",
    jobId: null,
    adapterJobId: null,
    sessionId: "S1",
    targetId: "T1",
    urlContains: "gemini.google.com",
    conversationId: "c1",
  });
  await h.runNextTimer();
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0].targetId, "T1");
  assert.equal(h.events.length, 0);
  const view = h.mgr.get("gemini:web:ctx1");
  assert.equal(view.done, false);
  assert.equal(view.targetId, "T2");
  assert.equal(view.sessionId, "S2");
  assert.equal(view.jobId, "raw-2");
  assert.equal(view.adapterJobId, "raw-2");
  assert.equal(view.urlContains, "gemini.google.com/newchat");
  assert.equal(view.cwd, "/new/cwd");
  assert.equal(view.toolLimitContinues, 1);
  const job = h.jobs.get("gemini:web:ctx1");
  assert.equal(job.state, "pending");
  assert.equal(job.targetId, "T2");
  assert.equal(job.sessionId, "S2");
  assert.equal(job.jobId, "raw-2");
  assert.equal(job.adapterJobId, "raw-2");
  assert.equal(job.urlContains, "gemini.google.com/newchat");
  assert.equal(job.cwd, "/new/cwd");
  await h.runNextTimer();
  assert.equal(ctxs.length, 3);
  assert.deepEqual(ctxs[2], {
    key: "gemini:web:ctx1",
    worker: "gemini-web",
    jobId: "raw-2",
    adapterJobId: "raw-2",
    sessionId: "S2",
    targetId: "T2",
    urlContains: "gemini.google.com/newchat",
    conversationId: "c1",
  });
  await h.runNextTimer();
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].status, "idle");
  assert.match(h.events[0].preview, /新目标完成结果/);
  assert.equal(ctxs[3].sessionId, "S2");
  assert.equal(ctxs[3].targetId, "T2");
  assert.equal(h.jobs.get("gemini:web:ctx1").state, "done");
  h.mgr.close();
});

test("P2-14: active web wake ticks renew leases by jobKey with leaseTtlMs; cli does not", async () => {
  const h = makeWakeHarness();
  let polls = 0;
  armWeb(h, {
    key: "doubao:web:renew",
    baseline: { responseCount: 1, lastResponseTail: "old" },
    poll: async () => {
      polls += 1;
      return { state: "running", responseCount: 1, lastResponseTail: "old" };
    },
    leaseTtlMs: 120000,
  });
  assert.equal(h.mgr.get("doubao:web:renew").leaseTtlMs, 120000);
  assert.equal(h.renewCalls.length, 0);
  await h.runNextTimer();
  assert.equal(polls, 1);
  assert.equal(h.renewCalls.length, 1);
  assert.equal(h.renewCalls[0].key, "doubao:web:renew");
  assert.equal(h.renewCalls[0].ttlMs, 120000);
  assert.equal(typeof h.renewCalls[0].now, "number");
  h.advance(250);
  await h.runNextTimer();
  assert.equal(h.renewCalls.length, 2);
  assert.equal(h.renewCalls[1].now, 250);
  h.mgr.close();

  const hDefault = makeWakeHarness();
  armWeb(hDefault, {
    key: "doubao:web:default-ttl",
    baseline: { responseCount: 1, lastResponseTail: "old" },
    poll: async () => ({ state: "running", responseCount: 1, lastResponseTail: "old" }),
  });
  assert.equal(hDefault.mgr.get("doubao:web:default-ttl").leaseTtlMs, 30 * 60 * 1000);
  hDefault.mgr.close();

  const hCli = makeWakeHarness();
  let cliPolls = 0;
  armCli(hCli, {
    key: "deepseek:cli-norenew",
    jobId: "sess-r",
    sessionId: "sess-r",
    poll: async () => {
      cliPolls += 1;
      return { state: "running" };
    },
  });
  assert.equal(hCli.mgr.get("deepseek:cli-norenew").leaseTtlMs, 30 * 60 * 1000);
  await hCli.runNextTimer();
  assert.equal(cliPolls, 1);
  assert.equal(hCli.renewCalls.length, 0, "cli monitors must not renew web leases");
  hCli.mgr.close();
});

test("P1-17: web poll exhaustion (3 consecutive errors) emits a timeout inbox event and wakes", async () => {
  const sent = [];
  const h = makeWakeHarness({
    getConversationState: async () => "RUN_STATE_IDLE",
    sendMessage: async (payload) => {
      sent.push(payload);
      return { ok: true };
    },
    loadConfig: () => ({
      wake: {},
      workers: { geminiWeb: {} },
      api: { roles: { judge: { enabled: false, autoGate: false, maxAutoRetries: 0 } } },
    }),
  });
  let polls = 0;
  armWeb(h, {
    key: "k-pollerr",
    baseline: { responseCount: 1, lastResponseTail: "old" },
    poll: async () => {
      polls += 1;
      throw new Error("cdp boom");
    },
    wakeDelayMs: 0,
  });
  await h.runNextTimer();
  assert.equal(polls, 1);
  assert.equal(h.mgr.get("k-pollerr").done, false);
  assert.equal(h.events.length, 0);
  await h.runNextTimer();
  assert.equal(h.events.length, 0);
  await h.runNextTimer();
  assert.equal(polls, 3);
  const view = h.mgr.get("k-pollerr");
  assert.equal(view.done, true);
  assert.equal(view.detected, false);
  assert.equal(view.timedOut, true);
  assert.equal(view.pollExhausted, true);
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].status, "timeout");
  assert.equal(h.events[0].exitCode, null);
  assert.equal(h.events[0].jobKey, "k-pollerr");
  assert.match(h.events[0].preview, /轮询连续失败 3 次/);
  assert.match(h.events[0].preview, /cdp boom/);
  assert.equal(h.jobs.get("k-pollerr").state, "expired");
  assert.equal(h.jobs.get("k-pollerr").reason, "poll_exhausted");
  assert.ok(view.eventId);
  assert.equal(h.timers.filter((timer) => !timer.cleared).length, 1, "wake pump must be scheduled");
  await h.runNextTimer();
  assert.equal(sent.length, 1);
  assert.match(sent[0].content, /notice/);
  assert.equal(h.events[0].deliveredVia, "agentapi-wake");
  assert.ok(h.events[0].deliveredAt);
  h.mgr.close();
});

test("P1-17: waiting_permission until maxWait emits a blocked inbox event and wakes", async () => {
  const sent = [];
  const h = makeWakeHarness({
    getConversationState: async () => "RUN_STATE_IDLE",
    sendMessage: async (payload) => {
      sent.push(payload);
      return { ok: true };
    },
    loadConfig: () => ({
      wake: {},
      workers: { geminiWeb: {} },
      api: { roles: { judge: { enabled: false, autoGate: false, maxAutoRetries: 0 } } },
    }),
  });
  const permSnap = {
    state: "waiting_permission",
    hasPendingPermission: true,
    responseCount: 1,
    lastResponseTail: "要允许 Gemini 使用 run command 吗？",
  };
  armWeb(h, {
    key: "k-permtimeout",
    baseline: { responseCount: 1, lastResponseTail: "old" },
    poll: async () => permSnap,
    maxWaitMs: 1000,
    idleGiveUpMs: 60000,
    wakeDelayMs: 0,
  });
  await h.runNextTimer();
  assert.equal(h.mgr.get("k-permtimeout").done, false);
  assert.equal(h.mgr.get("k-permtimeout").waitingPermission, true);
  h.advance(1001);
  await h.runNextTimer();
  const view = h.mgr.get("k-permtimeout");
  assert.equal(view.done, true);
  assert.equal(view.detected, false);
  assert.equal(view.timedOut, true);
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].status, "blocked");
  assert.equal(h.events[0].exitCode, null);
  assert.match(h.events[0].preview, /等待授权/);
  assert.equal(h.jobs.get("k-permtimeout").state, "expired");
  assert.equal(h.jobs.get("k-permtimeout").reason, "waiting_permission_timeout");
  assert.equal(h.timers.filter((timer) => !timer.cleared).length, 1);
  await h.runNextTimer();
  assert.equal(sent.length, 1);
  assert.equal(h.events[0].deliveredVia, "agentapi-wake");
  h.mgr.close();
});

test("P1-17: maxWait timeout without permission emits a timeout inbox event and wakes", async () => {
  const sent = [];
  const h = makeWakeHarness({
    getConversationState: async () => "RUN_STATE_IDLE",
    sendMessage: async (payload) => {
      sent.push(payload);
      return { ok: true };
    },
    loadConfig: () => ({
      wake: {},
      workers: { geminiWeb: {} },
      api: { roles: { judge: { enabled: false, autoGate: false, maxAutoRetries: 0 } } },
    }),
  });
  armWeb(h, {
    key: "k-maxtimeout",
    baseline: { responseCount: 1, lastResponseTail: "old" },
    poll: async () => ({ state: "running", responseCount: 1, lastResponseTail: "working" }),
    maxWaitMs: 1000,
    wakeDelayMs: 0,
  });
  await h.runNextTimer();
  h.advance(1001);
  await h.runNextTimer();
  const view = h.mgr.get("k-maxtimeout");
  assert.equal(view.done, true);
  assert.equal(view.timedOut, true);
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].status, "timeout");
  assert.equal(h.events[0].exitCode, null);
  assert.match(h.events[0].preview, /maxWaitMs/);
  assert.match(h.events[0].preview, /未检测到完工快照/);
  assert.equal(h.jobs.get("k-maxtimeout").state, "expired");
  assert.equal(h.jobs.get("k-maxtimeout").reason, "timeout");
  await h.runNextTimer();
  assert.equal(sent.length, 1);
  assert.equal(h.events[0].deliveredVia, "agentapi-wake");
  h.mgr.close();
});

test("P1-18: errored/empty/unknown conversation states wait without sending and retry next pump", async () => {
  let stateCalls = 0;
  const sent = [];
  const h = makeWakeHarness({
    getConversationState: async () => {
      stateCalls += 1;
      if (stateCalls === 1) throw new Error("ls temporarily down");
      if (stateCalls === 2) return "";
      if (stateCalls === 3) return "RUN_STATE_BRAND_NEW";
      return "RUN_STATE_IDLE";
    },
    sendMessage: async (payload) => {
      sent.push(payload);
      return { ok: true };
    },
    loadConfig: () => ({
      wake: {},
      workers: { geminiWeb: {} },
      api: { roles: { judge: { enabled: false, autoGate: false, maxAutoRetries: 0 } } },
    }),
  });
  const seq = [
    { state: "running", exitCode: null },
    { state: "idle", exitCode: 0, stdoutTail: "done" },
  ];
  let i = 0;
  armCli(h, {
    key: "k-stateerr",
    poll: async () => seq[Math.min(i++, seq.length - 1)],
    wakeDelayMs: 0,
  });
  await h.runNextTimer();
  await h.runNextTimer();
  assert.equal(h.events.length, 1);
  assert.equal(sent.length, 0);
  for (const expected of ["state_unavailable", "state_unknown", "state_unknown"]) {
    await h.runNextTimer();
    assert.equal(sent.length, 0, "unknown state must never be treated as IDLE");
    assert.equal(h.mgr.get("k-stateerr").deliveryError, expected);
    assert.equal(h.events[0].deliveredAt, undefined);
  }
  assert.equal(h.timers.filter((timer) => !timer.cleared).length, 1, "pump retry must stay scheduled");
  await h.runNextTimer();
  assert.equal(sent.length, 1);
  assert.equal(h.events[0].deliveredVia, "agentapi-wake");
  assert.ok(h.events[0].deliveredAt);
  assert.equal(h.mgr.get("k-stateerr").deliveryError, null);
  h.mgr.close();
});

test("P1-18: an in-flight wake claim blocks concurrent hook delivery (only one send)", async () => {
  const sendGate = deferred();
  const sent = [];
  const h = makeWakeHarness({
    getConversationState: async () => "RUN_STATE_IDLE",
    sendMessage: async (payload) => {
      sent.push(payload);
      await sendGate.promise;
      return { ok: true };
    },
    loadConfig: () => ({
      wake: {},
      workers: { geminiWeb: {} },
      api: { roles: { judge: { enabled: false, autoGate: false, maxAutoRetries: 0 } } },
    }),
  });
  const seq = [
    { state: "running", exitCode: null },
    { state: "idle", exitCode: 0, stdoutTail: "done" },
  ];
  let i = 0;
  armCli(h, {
    key: "k-claim",
    poll: async () => seq[Math.min(i++, seq.length - 1)],
    wakeDelayMs: 0,
  });
  await h.runNextTimer();
  await h.runNextTimer();
  assert.equal(h.events.length, 1);
  const pumpPromise = h.runNextTimer();
  await flushUntil(() => sent.length === 1);
  const evt = h.events[0];
  assert.ok(evt.deliveryClaimId, "wake must hold an active delivery claim before sending");
  assert.equal(evt.deliveringVia, "agentapi-wake");
  // Simulate the hook trying to claim the same event while send is in flight.
  assert.equal(h.claimEvent(evt.id, "hook"), null, "hook must not claim an event already claimed by wake");
  assert.equal(h.claimEvent(evt.id, "agentapi-wake"), null);
  assert.equal(sent.length, 1);
  sendGate.resolve();
  await pumpPromise;
  assert.equal(sent.length, 1, "no duplicate send");
  assert.equal(evt.deliveredVia, "agentapi-wake");
  assert.ok(evt.deliveredAt);
  assert.ok(!evt.deliveryClaimId);
  assert.equal(h.mgr.get("k-claim").delivered, true);
  h.mgr.close();
});

test("P1-18: send failure/timeout rolls back the claim and the next pump retries", async () => {
  let attempts = 0;
  const h = makeWakeHarness({
    getConversationState: async () => "RUN_STATE_IDLE",
    sendMessage: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("send exploded");
      if (attempts === 2) return { ok: false, error: "send rejected" };
      return { ok: true };
    },
    loadConfig: () => ({
      wake: {},
      workers: { geminiWeb: {} },
      api: { roles: { judge: { enabled: false, autoGate: false, maxAutoRetries: 0 } } },
    }),
  });
  const seq = [
    { state: "running", exitCode: null },
    { state: "idle", exitCode: 0, stdoutTail: "done" },
  ];
  let i = 0;
  armCli(h, {
    key: "k-rollback",
    poll: async () => seq[Math.min(i++, seq.length - 1)],
    wakeDelayMs: 0,
  });
  await h.runNextTimer();
  await h.runNextTimer();
  assert.equal(h.events.length, 1);
  await h.runNextTimer();
  assert.equal(attempts, 1);
  assert.equal(h.events[0].deliveredAt, undefined);
  assert.ok(!h.events[0].deliveryClaimId, "thrown send must release its claim");
  assert.match(h.mgr.get("k-rollback").deliveryError, /send exploded/);
  assert.equal(h.mgr.get("k-rollback").delivered, false);
  assert.equal(h.timers.filter((timer) => !timer.cleared).length, 1);
  await h.runNextTimer();
  assert.equal(attempts, 2);
  assert.equal(h.events[0].deliveredAt, undefined);
  assert.ok(!h.events[0].deliveryClaimId, "ok:false send must release its claim");
  assert.equal(h.mgr.get("k-rollback").deliveryError, "send rejected");
  assert.equal(h.mgr.get("k-rollback").delivered, false);
  await h.runNextTimer();
  assert.equal(attempts, 3);
  assert.equal(h.events[0].deliveredVia, "agentapi-wake");
  assert.ok(h.events[0].deliveredAt);
  assert.ok(!h.events[0].deliveryClaimId);
  assert.equal(h.mgr.get("k-rollback").deliveryError, null);
  assert.equal(h.mgr.get("k-rollback").delivered, true);
  h.mgr.close();
});

test("P1-18: claim fallback over legacy inboxGet/inboxMark still delivers once", async () => {
  const h = makeWakeHarness({
    inboxClaimEvent: undefined,
    inboxAckClaim: undefined,
    inboxReleaseClaim: undefined,
    getConversationState: async () => "RUN_STATE_IDLE",
    loadConfig: () => ({
      wake: {},
      workers: { geminiWeb: {} },
      api: { roles: { judge: { enabled: false, autoGate: false, maxAutoRetries: 0 } } },
    }),
  });
  const seq = [
    { state: "running", exitCode: null },
    { state: "idle", exitCode: 0, stdoutTail: "fallback ok" },
  ];
  let i = 0;
  armCli(h, {
    key: "k-fallback-claim",
    poll: async () => seq[Math.min(i++, seq.length - 1)],
    wakeDelayMs: 0,
  });
  await h.runNextTimer();
  await h.runNextTimer();
  assert.equal(h.events.length, 1);
  await h.runNextTimer();
  assert.equal(h.events[0].deliveredVia, "agentapi-wake");
  assert.ok(h.events[0].deliveredAt);
  assert.ok(!h.events[0].deliveryClaimId);
  h.mgr.close();
});

test("P2-7: observe during a pending autoGate judge suppresses repair, event and rearm", async () => {
  const judgeGate = deferred();
  let judgeStarted = 0;
  let fixCalls = 0;
  const h = makeWakeHarness({
    loadConfig: () => judgeConfig(1, true, true),
    autoGate: async () => {
      judgeStarted += 1;
      return await judgeGate.promise;
    },
    sendFix: async () => {
      fixCalls += 1;
      return { ok: true, sent: true };
    },
  });
  const seq = [
    { state: "running" },
    { state: "idle", exitCode: 0, stdoutTail: "done" },
  ];
  let i = 0;
  armCli(h, {
    key: "k-obs-judge",
    poll: async () => seq[Math.min(i++, seq.length - 1)],
  });
  await h.runNextTimer();
  const pendingTick = h.runNextTimer();
  await flushUntil(() => judgeStarted === 1);
  h.mgr.observe("deepseek", "sess-1");
  assert.equal(h.mgr.get("k-obs-judge").observed, true);
  judgeGate.resolve({
    ok: true,
    verdict: "NEEDS_FIX",
    summary: "fix it",
    issues: ["bug X"],
  });
  await pendingTick;
  assert.equal(fixCalls, 0, "observed task must not be sent a repair prompt");
  assert.equal(h.events.length, 0);
  assert.equal(h.jobs.get("k-obs-judge").state, "observed");
  assert.equal(h.mgr.get("k-obs-judge").observed, true);
  assert.equal(Array.from(h.jobs.values()).filter((j) => j.state === "pending").length, 0);
  assert.equal(h.timers.filter((timer) => !timer.cleared).length, 0);
  h.mgr.close();
});

test("P2-7: observe during a pending tool_limit continueCheck suppresses continuation and rearm", async () => {
  const judgeGate = deferred();
  let judgeStarted = 0;
  let sendCalls = 0;
  const h = makeWakeHarness({
    loadConfig: () => toolLimitConfig(),
    continueCheck: async () => {
      judgeStarted += 1;
      return await judgeGate.promise;
    },
    sendFix: async () => {
      sendCalls += 1;
      return { ok: true, sent: true };
    },
  });
  const seq = [
    { state: "running", responseCount: 1, lastResponseTail: "old" },
    {
      state: "tool_limit",
      toolLimitStructured: true,
      responseCount: 2,
      lastResponseTail: "工具调用已达上限，请稍后再试",
    },
  ];
  let idx = 0;
  armGeminiWeb(h, {
    key: "k-obs-continue",
    poll: async () => seq[Math.min(idx++, seq.length - 1)],
  });
  await h.runNextTimer();
  const pendingTick = h.runNextTimer();
  await flushUntil(() => judgeStarted === 1);
  h.mgr.observe("gemini-web", "T1");
  assert.equal(h.mgr.get("k-obs-continue").observed, true);
  judgeGate.resolve({ ok: true, verdict: "CONTINUE", summary: "continue" });
  await pendingTick;
  assert.equal(sendCalls, 0, "observed task must not be continued");
  assert.equal(h.events.length, 0);
  assert.equal(h.jobs.get("k-obs-continue").state, "observed");
  assert.equal(h.mgr.get("k-obs-continue").done, true);
  assert.equal(h.mgr.get("k-obs-continue").toolLimitContinues, 0);
  assert.equal(h.timers.filter((timer) => !timer.cleared).length, 0);
  h.mgr.close();
});

test("P2-7: observe during a pending autoGate fix send suppresses rearm and notification", async () => {
  const fixGate = deferred();
  let fixStarted = 0;
  let fixCalls = 0;
  const h = makeWakeHarness({
    loadConfig: () => judgeConfig(1, true, true),
    autoGate: async () => ({
      ok: true,
      verdict: "NEEDS_FIX",
      summary: "fix it",
      issues: ["bug"],
    }),
    sendFix: async () => {
      fixCalls += 1;
      fixStarted += 1;
      return await fixGate.promise;
    },
  });
  const seq = [
    { state: "running" },
    { state: "idle", exitCode: 0, stdoutTail: "first attempt" },
  ];
  let i = 0;
  armCli(h, {
    key: "k-obs-fix",
    poll: async () => seq[Math.min(i++, seq.length - 1)],
  });
  await h.runNextTimer();
  const pendingTick = h.runNextTimer();
  await flushUntil(() => fixStarted === 1);
  h.mgr.observe("deepseek", "sess-1");
  fixGate.resolve({ ok: true, sent: true, jobId: "sess-1", sessionId: "sess-1" });
  await pendingTick;
  assert.equal(fixCalls, 1, "sendFix was already in flight");
  assert.equal(h.events.length, 0);
  assert.equal(h.jobs.get("k-obs-fix").state, "observed");
  assert.equal(Array.from(h.jobs.values()).filter((j) => j.state === "pending").length, 0);
  assert.equal(h.mgr.get("k-obs-fix").observed, true);
  assert.equal(h.mgr.describe().length, 1, "observed task must not be re-armed as a new record");
  assert.equal(h.timers.filter((timer) => !timer.cleared).length, 0);
  h.mgr.close();
});

test("getBaseline returns the latest matching send-time baseline for worker_wait", async () => {
  const h = makeWakeHarness();
  const baseline = { responseCount: 7, lastResponseTail: "before dispatch" };
  const armed = h.mgr.arm({
    key: "doubao:web:baseline-1",
    worker: "doubao",
    kind: "web",
    targetId: "T1",
    sessionId: "chat-1",
    baseline,
    conversationId: "c1",
    transport: { ok: true },
    pollMs: 100000,
    firstDelayMs: 100000,
    maxWaitMs: 1000000,
    poll: async () => ({ state: "running", sessionId: "chat-1" }),
  });
  assert.equal(armed.armed, true);
  assert.deepEqual(
    h.mgr.getBaseline("doubao", {
      sessionId: "chat-1",
      targetId: "T1",
      conversationId: "c1",
    }),
    baseline
  );
  assert.deepEqual(h.mgr.getBaseline("doubao", { sessionId: "chat-1" }), baseline);
  assert.equal(h.mgr.getBaseline("doubao", { sessionId: "chat-other" }), null);
  assert.equal(h.mgr.getBaseline("gemini-web", { sessionId: "chat-1" }), null);
  // Mutating the returned copy must not corrupt the monitor's baseline.
  const copy = h.mgr.getBaseline("doubao", { sessionId: "chat-1" });
  copy.responseCount = 999;
  assert.equal(
    h.mgr.getBaseline("doubao", { sessionId: "chat-1" }).responseCount,
    7
  );
  h.mgr.close();
});

test("isForeignTargetSnapshot: unbound or targetId-less snapshots stay trusted, other views are foreign", () => {
  // Unbound monitor: never foreign, whatever the snapshot says.
  assert.equal(isForeignTargetSnapshot("", { targetId: "V2" }), false);
  assert.equal(isForeignTargetSnapshot("   ", { targetId: "V2" }), false);
  assert.equal(isForeignTargetSnapshot(null, { targetId: "V2" }), false);
  assert.equal(isForeignTargetSnapshot(undefined, { targetId: "V2" }), false);
  // Snapshot without a targetId: unknown, so never a false "foreign" verdict.
  assert.equal(isForeignTargetSnapshot("V1", {}), false);
  assert.equal(isForeignTargetSnapshot("V1", { targetId: null }), false);
  assert.equal(isForeignTargetSnapshot("V1", { targetId: undefined }), false);
  assert.equal(isForeignTargetSnapshot("V1", { targetId: "" }), false);
  assert.equal(isForeignTargetSnapshot("V1", { targetId: "   " }), false);
  assert.equal(isForeignTargetSnapshot("V1", null), false);
  assert.equal(isForeignTargetSnapshot("V1", undefined), false);
  // Same view (whitespace-insensitive) is own.
  assert.equal(isForeignTargetSnapshot("V1", { targetId: "V1" }), false);
  assert.equal(isForeignTargetSnapshot(" V1 ", { targetId: " V1 " }), false);
  // Different view is foreign.
  assert.equal(isForeignTargetSnapshot("V1", { targetId: "V2" }), true);
  assert.equal(isForeignTargetSnapshot("V1", { targetId: "v1" }), true);
});

test("P1-multi-view: two doubao jobs finalize on their own views independently, V1 first, V2 still pending", async () => {
  const h = makeWakeHarness();
  const jobs = [
    {
      key: "doubao:web:mv-A",
      targetId: "V1",
      sessionId: "dc-1",
      answer: "V1 answer",
    },
    {
      key: "doubao:web:mv-B",
      targetId: "V2",
      sessionId: "dc-2",
      answer: "V2 answer",
    },
  ];
  const polls = new Map();
  for (const job of jobs) {
    const sequence = [
      {
        ok: true,
        state: "running",
        targetId: job.targetId,
        sessionId: job.sessionId,
        responseCount: 0,
        lastResponseTail: "",
      },
      {
        ok: true,
        state: "idle",
        targetId: job.targetId,
        sessionId: job.sessionId,
        responseCount: 1,
        lastResponseTail: job.answer,
      },
    ];
    let idx = 0;
    polls.set(job.key, () => sequence[Math.min(idx++, sequence.length - 1)]);
  }
  for (const job of jobs) {
    const armed = armWeb(h, {
      key: job.key,
      targetId: job.targetId,
      sessionId: job.sessionId,
      baseline: { responseCount: 0, lastResponseTail: "" },
      poll: async (ctx) => {
        // Each monitor only ever polls the view it was bound to.
        assert.equal(ctx.targetId, job.targetId);
        return await polls.get(job.key)();
      },
    });
    assert.equal(armed.armed, true);
  }
  assert.equal(h.mgr.describe().length, 2, "both jobs stay armed side by side");

  // Tick 1 for each record: both still running.
  await h.runNextTimer();
  await h.runNextTimer();
  assert.equal(h.mgr.get(jobs[0].key).done, false);
  assert.equal(h.mgr.get(jobs[1].key).done, false);
  assert.equal(h.jobs.get(jobs[0].key).state, "pending");
  assert.equal(h.jobs.get(jobs[1].key).state, "pending");

  // V1 finishes while V2 is still running.
  await h.runNextTimer();
  assert.equal(h.mgr.get(jobs[0].key).done, true);
  assert.equal(h.mgr.get(jobs[0].key).detected, true);
  assert.equal(h.jobs.get(jobs[0].key).state, "done");
  assert.equal(h.mgr.get(jobs[1].key).done, false, "V2 must not be finalized by V1's snapshot");
  assert.equal(h.mgr.get(jobs[1].key).detected, false);
  assert.equal(h.jobs.get(jobs[1].key).state, "pending");
  assert.equal(h.events.length, 1, "only V1 produced a wake event");
  assert.equal(h.events[0].jobKey, jobs[0].key);
  assert.equal(h.events[0].preview, jobs[0].answer);

  // Then V2 finishes on its own view: its own, separate wake.
  await h.runNextTimer();
  assert.equal(h.mgr.get(jobs[1].key).done, true);
  assert.equal(h.mgr.get(jobs[1].key).detected, true);
  assert.equal(h.jobs.get(jobs[1].key).state, "done");
  assert.equal(h.events.length, 2);
  assert.equal(h.events[1].jobKey, jobs[1].key);
  assert.equal(h.events[1].preview, jobs[1].answer);
  assert.notEqual(h.events[0].id, h.events[1].id, "each view gets its own inbox event");
  h.mgr.close();
});

test("P1-multi-view: a snapshot from another view never counts as completion", async () => {
  const h = makeWakeHarness();
  const key = "doubao:web:cross-view";
  const sequence = [
    {
      ok: true,
      state: "running",
      targetId: "V1",
      sessionId: "dc-1",
      responseCount: 0,
      lastResponseTail: "",
    },
    {
      // Another supervisor's view is idle with a grown answer count: must be
      // ignored instead of finalizing this job.
      ok: true,
      state: "idle",
      targetId: "V2",
      sessionId: "dc-1",
      responseCount: 9,
      lastResponseTail: "someone else's finished answer",
    },
    {
      ok: true,
      state: "idle",
      targetId: "V1",
      sessionId: "dc-1",
      responseCount: 1,
      lastResponseTail: "V1 answer",
    },
  ];
  let idx = 0;
  armWeb(h, {
    key,
    targetId: "V1",
    sessionId: "dc-1",
    baseline: { responseCount: 0, lastResponseTail: "" },
    poll: async () => sequence[Math.min(idx++, sequence.length - 1)],
  });

  await h.runNextTimer();
  assert.equal(h.mgr.get(key).done, false);

  await h.runNextTimer();
  const view = h.mgr.get(key);
  assert.equal(view.done, false, "foreign view snapshot must not finalize the job");
  assert.equal(view.detected, false);
  assert.equal(h.events.length, 0, "no wake event for another view's completion");
  assert.equal(h.jobs.get(key).state, "pending");
  assert.equal(h.timers.filter((timer) => !timer.cleared).length, 1, "the job keeps polling");

  // Back on the bound view: real completion finalizes and notifies.
  await h.runNextTimer();
  assert.equal(h.mgr.get(key).done, true);
  assert.equal(h.mgr.get(key).detected, true);
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].preview, "V1 answer");
  h.mgr.close();
});

test("P1-multi-view: finalize releases only that view's lease so it is immediately reusable", async () => {
  await withTempLeaseEnv("acm-wake-view-lease-", async () => {
    const jobKey = "doubao:web:V1";
    const otherJobKey = "doubao:web:V2";
    const h = makeWakeHarness({
      // Real lease store: renew heartbeats and the release on finalize must
      // reach the temporary AGENT_COMMANDER_LEASES file. `undefined` restores
      // the module renewer, which stamps real wall-clock time (a custom
      // renewer would receive the harness clock, which starts at 0).
      renewLeasesByJobKey: undefined,
      releaseByJobKey: (key) => releaseByJobKey(key),
    });
    acquireLease({
      resourceKey: "doubao:target:V1",
      worker: "doubao",
      targetId: "V1",
      conversationId: "conv-1",
      jobKey,
    });
    acquireLease({
      resourceKey: "doubao:target:V2",
      worker: "doubao",
      targetId: "V2",
      conversationId: "conv-1",
      jobKey: otherJobKey,
    });
    assert.equal(isLeasedByOther(doubaoViewLeaseKeys("V1", "dc-1"), "conv-2"), true);

    const sequence = [
      {
        ok: true,
        state: "running",
        targetId: "V1",
        sessionId: "dc-1",
        responseCount: 0,
        lastResponseTail: "",
      },
      {
        ok: true,
        state: "idle",
        targetId: "V1",
        sessionId: "dc-1",
        responseCount: 1,
        lastResponseTail: "V1 answer",
      },
    ];
    let idx = 0;
    armWeb(h, {
      key: jobKey,
      targetId: "V1",
      sessionId: "dc-1",
      baseline: { responseCount: 0, lastResponseTail: "" },
      poll: async () => sequence[Math.min(idx++, sequence.length - 1)],
    });
    assert.equal(listActiveLeases().length, 2);

    await h.runNextTimer();
    // The tick heartbeats the lease without dropping it while running.
    assert.equal(listActiveLeases().length, 2);
    assert.equal(isLeasedByOther(doubaoViewLeaseKeys("V1", "dc-1"), "conv-2"), true);

    await h.runNextTimer();
    assert.equal(h.mgr.get(jobKey).done, true);
    assert.equal(h.events.length, 1);
    // Finalize released V1's view lease only; V2's view stays owned.
    assert.equal(isLeasedByOther(doubaoViewLeaseKeys("V1", "dc-1"), "conv-2"), false);
    assert.equal(findDoubaoViewLease({ targetId: "V1" }), null, "no residual lease pins V1");
    assert.equal(isLeasedByOther(doubaoViewLeaseKeys("V2", "dc-2"), "conv-2"), true);
    assert.deepEqual(
      listActiveLeases().map((lease) => [lease.resourceKey, lease.jobKey]),
      [["doubao:target:V2", otherJobKey]]
    );
    h.mgr.close();
  });
});

// --- Bug 1 regression -------------------------------------------------------
// A Doubao new chat navigates ?viewId=101 -> /chat/local_<hex> -> /chat/<digits>.
// A monitor armed inside the provisional window used to stay bound to `local_*`
// forever, so `isForeignSessionSnapshot(bound, snapshot)` was true on every
// tick, each tick merely rescheduled, and the completion wake never fired.

test("Bug 1: isProvisionalSessionId accepts only the known provisional UI id prefixes", () => {
  for (const id of ["local_8f2c", "local:abc", "tmp_x", "pending-x", "draft_1"]) {
    assert.equal(isProvisionalSessionId(id), true, `${id} must be provisional`);
  }
  for (const id of [
    "38463238109075714",
    "",
    null,
    "31a4e3b9-9b0b-4c7a-a361-61f4f42531c9",
    "chat-A",
  ]) {
    assert.equal(
      isProvisionalSessionId(id),
      false,
      `${JSON.stringify(id)} must never be treated as provisional`
    );
  }
  // Surrounding whitespace is ignored, and the match is case-insensitive.
  assert.equal(isProvisionalSessionId("  local_8f2c  "), true);
  assert.equal(isProvisionalSessionId("LOCAL_8F2C"), true);
  // A prefix has to be followed by a separator; a bare word is a real id.
  assert.equal(isProvisionalSessionId("local"), false);
  assert.equal(isProvisionalSessionId("draft"), false);
  // A settled numeric chat id is concrete even though digits are not a prefix.
  assert.equal(isProvisionalSessionId(38463238109075714), false);
  assert.equal(isProvisionalSessionId(undefined), false);
});

test("Bug 1: adoptPromotedSessionId re-binds a provisional monitor to the settled id", () => {
  const rec = { sessionId: "local_8f2c", targetId: "view-1" };
  const snapshot = { sessionId: "38463238109075714", targetId: "view-1" };
  assert.equal(adoptPromotedSessionId(rec, snapshot), true);
  assert.equal(rec.sessionId, "38463238109075714");
  assert.deepEqual(rec.sessionAliases, ["local_8f2c"], "the old provisional id is remembered");
  assert.equal(rec.targetId, "view-1", "adoption never rewrites the view binding");

  // Unknown target on either side still means "the same monitor".
  const noBoundTarget = { sessionId: "tmp_A" };
  assert.equal(adoptPromotedSessionId(noBoundTarget, { sessionId: "7001" }), true);
  assert.equal(noBoundTarget.sessionId, "7001");
  const noSnapshotTarget = { sessionId: "pending_b", targetId: "view-9" };
  assert.equal(adoptPromotedSessionId(noSnapshotTarget, { sessionId: "7002" }), true);
  assert.equal(noSnapshotTarget.sessionId, "7002");

  // A concrete binding is never rewritten by a promotion.
  const concrete = { sessionId: "38463238109075714", targetId: "view-1" };
  assert.equal(adoptPromotedSessionId(concrete, { sessionId: "9999001" }), false);
  assert.equal(concrete.sessionId, "38463238109075714");
  assert.equal(concrete.sessionAliases, undefined);

  // Provisional -> provisional is not a promotion (nothing settled yet).
  const stillLocal = { sessionId: "local_a" };
  assert.equal(adoptPromotedSessionId(stillLocal, { sessionId: "pending-b" }), false);
  assert.equal(stillLocal.sessionId, "local_a");

  // Missing / empty ids never promote, and nullish inputs are refused.
  assert.equal(adoptPromotedSessionId(stillLocal, { sessionId: "" }), false);
  assert.equal(adoptPromotedSessionId(stillLocal, { sessionId: null }), false);
  assert.equal(adoptPromotedSessionId(stillLocal, {}), false);
  assert.equal(adoptPromotedSessionId(stillLocal, null), false);
  assert.equal(adoptPromotedSessionId(null, { sessionId: "123" }), false);
  assert.equal(stillLocal.sessionId, "local_a");

  // Two KNOWN and different views are a different surface: never adopt.
  const otherView = { sessionId: "local_8f2c", targetId: "view-1" };
  assert.equal(
    adoptPromotedSessionId(otherView, { sessionId: "38463238109075714", targetId: "view-2" }),
    false
  );
  assert.equal(otherView.sessionId, "local_8f2c");
  assert.equal(otherView.sessionAliases, undefined);

  // Repeated promotions keep the alias trail bounded.
  const churn = { sessionId: "local_boot", targetId: "view-1" };
  for (let i = 0; i < 10; i += 1) {
    churn.sessionId = `local_${i}`;
    assert.equal(adoptPromotedSessionId(churn, { sessionId: String(5000 + i) }), true);
  }
  assert.equal(churn.sessionId, "5009");
  assert.equal(churn.sessionAliases.length, 8, "alias history is capped");
  assert.deepEqual(churn.sessionAliases, [
    "local_2",
    "local_3",
    "local_4",
    "local_5",
    "local_6",
    "local_7",
    "local_8",
    "local_9",
  ]);
});

test("Bug 1: a monitor armed on a provisional local_* chat adopts the settled id and still wakes exactly once", async () => {
  await withTempLeaseEnv("acm-bug1-promote-", async () => {
    const h = makeWakeHarness();
    const key = "doubao:web:promote-local";
    const sequence = [
      // Armed from the send result: the SPA is still on /chat/local_*.
      { ok: true, state: "running", sessionId: "local_8f2c", responseCount: 1, lastResponseTail: "" },
      // Same view, same chat, id finally settled: /chat/38463238109075714.
      {
        ok: true,
        state: "idle",
        targetId: "view-1",
        sessionId: "38463238109075714",
        responseCount: 2,
        lastResponseTail: "画好了",
      },
    ];
    let idx = 0;
    const pollCtx = [];
    armWeb(h, {
      key,
      targetId: "view-1",
      sessionId: "local_8f2c",
      baseline: { responseCount: 0, lastResponseTail: "" },
      poll: async (ctx) => {
        pollCtx.push(ctx.sessionId);
        return sequence[Math.min(idx++, sequence.length - 1)];
      },
    });
    assert.equal(h.mgr.get(key).done, false);
    assert.equal(h.mgr.get(key).sessionId, "local_8f2c");

    // Tick 1: still on the provisional id and running — nothing to settle.
    await h.runNextTimer();
    assert.equal(h.mgr.get(key).done, false);
    assert.equal(h.events.length, 0);

    // Tick 2: the snapshot carries the settled id. That is a PROMOTION on the
    // same view, not a foreign conversation: re-bind and keep polling.
    await h.runNextTimer();
    const promoted = h.mgr.get(key);
    assert.equal(promoted.done, false, "the promotion tick must not finalize the job");
    assert.equal(promoted.detected, false, "nothing may be delivered before the settled read");
    assert.equal(h.events.length, 0, "no wake event on the promotion tick");
    assert.equal(
      promoted.sessionId,
      "38463238109075714",
      "the monitor must re-bind from local_* to the settled chat id"
    );
    assert.equal(promoted.targetId, "view-1");
    assert.equal(h.jobs.get(key).state, "pending", "the job is still pending after promotion");
    assert.equal(
      h.timers.filter((timer) => !timer.cleared).length,
      1,
      "promotion reschedules instead of going idle"
    );

    // Tick 3: now the bound id and the live id agree, so the job settles.
    await h.runNextTimer();
    assert.equal(h.mgr.get(key).done, true, "the monitor is not stuck");
    assert.equal(h.mgr.get(key).detected, true);
    assert.equal(h.mgr.get(key).sessionId, "38463238109075714");
    assert.equal(h.jobs.get(key).state, "done");
    assert.equal(h.events.length, 1, "the completion wake fires exactly once");
    assert.equal(h.events[0].jobKey, key);
    assert.equal(h.events[0].status, "idle", "web wakes report the settled snapshot state");
    assert.equal(h.events[0].sessionId, "38463238109075714");
    assert.equal(h.events[0].preview, "画好了");
    assert.deepEqual(
      pollCtx,
      ["local_8f2c", "local_8f2c", "38463238109075714"],
      "polls follow the chat across the id promotion"
    );
    h.mgr.close();
  });
});

test("Bug 1: a genuinely different concrete session on the same view is still foreign and never wakes", async () => {
  await withTempLeaseEnv("acm-bug1-foreign-", async () => {
    const h = makeWakeHarness();
    const key = "doubao:web:foreign-concrete";
    // Same view, another conversation: the old guard must still hold.
    armWeb(h, {
      key,
      targetId: "view-1",
      sessionId: "dc-1",
      baseline: { responseCount: 0, lastResponseTail: "" },
      poll: async () => ({
        ok: true,
        state: "idle",
        targetId: "view-1",
        sessionId: "dc-2",
        responseCount: 9,
        lastResponseTail: "someone else's answer",
      }),
    });

    for (let i = 0; i < 3; i += 1) {
      await h.runNextTimer();
      assert.equal(h.mgr.get(key).done, false, "a foreign session never counts as completion");
    }
    assert.equal(h.events.length, 0, "a foreign session releases no wake event");
    assert.equal(h.mgr.get(key).sessionId, "dc-1", "a concrete binding is never rewritten");
    assert.equal(h.jobs.get(key).state, "pending");
    assert.equal(h.timers.filter((timer) => !timer.cleared).length, 1);
    h.mgr.close();
  });
});

test("Bug 1: a snapshot from another view still does not settle the job, and skips the alias trail", async () => {
  await withTempLeaseEnv("acm-bug1-view-", async () => {
    const h = makeWakeHarness();
    const key = "doubao:web:other-view";
    const sequence = [
      // Another view's stream: even with a provisional id it must stay untouched.
      {
        ok: true,
        state: "idle",
        targetId: "view-2",
        sessionId: "local_99",
        responseCount: 9,
        lastResponseTail: "other view",
      },
      // Our own view, on the provisional id.
      {
        ok: true,
        state: "idle",
        targetId: "view-1",
        sessionId: "local_8f2c",
        responseCount: 0,
        lastResponseTail: "",
      },
      // Our own view, settled: promotion then completion on the following tick.
      {
        ok: true,
        state: "idle",
        targetId: "view-1",
        sessionId: "38463238109075714",
        responseCount: 2,
        lastResponseTail: "V1 answer",
      },
    ];
    let idx = 0;
    armWeb(h, {
      key,
      targetId: "view-1",
      sessionId: "local_8f2c",
      baseline: { responseCount: 0, lastResponseTail: "" },
      poll: async () => sequence[Math.min(idx++, sequence.length - 1)],
    });

    await h.runNextTimer();
    assert.equal(h.mgr.get(key).done, false);
    assert.equal(
      h.mgr.get(key).sessionId,
      "local_8f2c",
      "another view's provisional id must never be adopted"
    );

    // Still on the owning view's provisional id: nothing has settled yet.
    await h.runNextTimer();
    assert.equal(h.mgr.get(key).done, false);
    assert.equal(h.mgr.get(key).sessionId, "local_8f2c");
    assert.equal(h.events.length, 0);

    // Promotion on the owning view: re-bound, still not woken.
    await h.runNextTimer();
    assert.equal(h.mgr.get(key).done, false);
    assert.equal(h.mgr.get(key).sessionId, "38463238109075714");
    assert.equal(h.events.length, 0);

    // Now the settled id matches the binding, so the job completes.
    await h.runNextTimer();
    assert.equal(h.mgr.get(key).done, true);
    assert.equal(h.events.length, 1);
    assert.equal(h.events[0].sessionId, "38463238109075714");
    h.mgr.close();
  });
});

test("Bug 1 control: a normal concrete binding still settles and wakes once", async () => {
  await withTempLeaseEnv("acm-bug1-control-", async () => {
    const h = makeWakeHarness();
    const key = "doubao:web:concrete-control";
    const sequence = [
      { ok: true, state: "running", targetId: "view-1", sessionId: "dc-7", responseCount: 1 },
      {
        ok: true,
        state: "idle",
        targetId: "view-1",
        sessionId: "dc-7",
        responseCount: 2,
        lastResponseTail: "done early",
      },
    ];
    let idx = 0;
    armWeb(h, {
      key,
      targetId: "view-1",
      sessionId: "dc-7",
      baseline: { responseCount: 0, lastResponseTail: "" },
      poll: async () => sequence[Math.min(idx++, sequence.length - 1)],
    });

    await h.runNextTimer();
    assert.equal(h.mgr.get(key).done, false);
    await h.runNextTimer();
    assert.equal(h.mgr.get(key).done, true, "a non-provisional session must still settle");
    assert.equal(h.events.length, 1);
    assert.equal(h.events[0].sessionId, "dc-7", "no promotion happens for a concrete binding");
    assert.equal(h.events[0].preview, "done early");
    h.mgr.close();
  });
});

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TOOL_LIMIT_CONTINUE_PROMPT,
  createWakeManager,
  isPermissionPromptText,
  isSimilarToolLimitTail,
  isToolLimitSnapshot,
  isTransientWebState,
  resolvePostSendBaseline,
} from "../adapters/antigravity-wake.mjs";

function makeWakeHarness(overrides = {}) {
  let nowMs = 0;
  const timers = [];
  let timerSeq = 1;
  const events = [];
  const jobs = new Map();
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
    advance(ms) {
      nowMs += ms;
    },
  };
}

function armCli(h, { key, worker = "deepseek", jobId = "sess-1", sessionId = "sess-1", poll, autoRetryCount = 0 }) {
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
  });
}

function judgeConfig(maxAutoRetries = 1, autoGate = true, enabled = true) {
  return {
    wake: {},
    workers: { geminiWeb: {} },
    api: { roles: { judge: { enabled, autoGate, maxAutoRetries } } },
  };
}

function armWeb(h, { key, baseline, poll }) {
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
    idleGiveUpMs: 1000,
    maxWaitMs: 100000,
  });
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

test("isToolLimitSnapshot / isSimilarToolLimitTail detect hard tool_limit signals and repeated tails", () => {
  assert.equal(isToolLimitSnapshot({ state: "tool_limit" }), true);
  assert.equal(isToolLimitSnapshot({ state: "idle", hasToolLimit: true }), true);
  assert.equal(isToolLimitSnapshot({ state: "idle", hasToolLimit: false }), false);
  assert.equal(isToolLimitSnapshot({ state: "idle", lastResponseTail: "工具调用已达上限" }), false);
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
    { state: "tool_limit", hasToolLimit: true, responseCount: 3, lastResponseTail: "上限尾" },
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
    { state: "tool_limit", hasToolLimit: true, responseCount: 2, lastResponseTail: "又到上限了" },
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

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  jobsGet,
  jobsList,
  jobsMark,
  jobsPending,
  jobsPrune,
  jobsRemove,
  jobsUpsert,
  resolveJobsPath,
} from "../adapters/commander-jobs.mjs";
import { inboxList } from "../adapters/commander-inbox.mjs";
import { createWakeManager } from "../adapters/antigravity-wake.mjs";
import { restorePendingJobs } from "../server.mjs";

function withTempEnv(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const jobsFile = path.join(dir, "jobs.json");
  const inboxFile = path.join(dir, "inbox.json");
  const traceFile = path.join(dir, "trace.jsonl");
  const saved = {
    jobs: process.env.AGENT_COMMANDER_JOBS,
    inbox: process.env.AGENT_COMMANDER_INBOX,
    trace: process.env.AGENT_COMMANDER_TRACE,
  };
  process.env.AGENT_COMMANDER_JOBS = jobsFile;
  process.env.AGENT_COMMANDER_INBOX = inboxFile;
  process.env.AGENT_COMMANDER_TRACE = traceFile;
  return Promise.resolve()
    .then(() => fn({ dir, jobsFile, inboxFile }))
    .finally(() => {
      for (const [key, value] of [
        ["AGENT_COMMANDER_JOBS", saved.jobs],
        ["AGENT_COMMANDER_INBOX", saved.inbox],
        ["AGENT_COMMANDER_TRACE", saved.trace],
      ]) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

test("jobs.json: env override, pending record read/write, terminal mark, and pruning", async () => {
  await withTempEnv("acm-jobs-", async ({ jobsFile }) => {
    assert.equal(resolveJobsPath(), jobsFile);

    const record = jobsUpsert({
      key: "deepseek:sess-1",
      worker: "deepseek",
      jobId: "sess-1",
      sessionId: "sess-1",
      kind: "cli",
      conversationId: "conv-1",
      targetId: null,
      urlContains: null,
      baseline: null,
      title: "子助手完工通知：DeepSeek sess-1",
      goal: "ship v1.6.1",
      cwd: "D:\\proj",
      autoRetryCount: 0,
      createdAt: "2026-12-30T00:00:00.000Z",
      state: "pending",
    });
    assert.equal(record.key, "deepseek:sess-1");
    assert.equal(record.state, "pending");
    assert.equal(record.createdAt, "2026-12-30T00:00:00.000Z");
    assert.equal(record.finishedAt, null);
    assert.equal(record.toolLimitContinues, 0);
    assert.equal(record.lastToolLimitTail, "");

    const onDisk = JSON.parse(fs.readFileSync(jobsFile, "utf8"));
    assert.equal(onDisk.version, 1);
    assert.equal(onDisk.jobs.length, 1);
    assert.equal(onDisk.jobs[0].goal, "ship v1.6.1");

    assert.equal(jobsPending().length, 1);
    assert.equal(jobsGet("deepseek:sess-1").worker, "deepseek");
    assert.deepEqual(jobsGet("missing"), null);

    const done = jobsMark("deepseek:sess-1", { state: "done", judgeBanner: "[judge: PASS] ok" });
    assert.equal(done.state, "done");
    assert.equal(typeof done.finishedAt, "string");
    assert.equal(jobsPending().length, 0);
    assert.equal(jobsGet("deepseek:sess-1").judgeBanner, "[judge: PASS] ok");

    const reopened = jobsUpsert({
      key: "deepseek:sess-1",
      state: "pending",
      autoRetryCount: 1,
      toolLimitContinues: 2,
      lastToolLimitTail: "same tool_limit tail",
    });
    assert.equal(reopened.state, "pending");
    assert.equal(reopened.finishedAt, null);
    assert.equal(reopened.createdAt, "2026-12-30T00:00:00.000Z");
    assert.equal(reopened.autoRetryCount, 1);
    assert.equal(reopened.toolLimitContinues, 2);
    assert.equal(reopened.lastToolLimitTail, "same tool_limit tail");
    assert.equal(jobsPending().length, 1);

    assert.equal(jobsRemove("deepseek:sess-1"), true);
    assert.equal(jobsList().length, 0);

    // Prune: drop finished records older than 7 days, keep pending, cap at 100.
    const now = Date.now();
    const oldIso = new Date(now - 8 * 24 * 60 * 60 * 1000).toISOString();
    const recent = (offsetMs) => new Date(now - offsetMs).toISOString();
    const jobs = [
      ...Array.from({ length: 120 }, (_, i) => ({
        key: `done-${i}`,
        worker: "deepseek",
        kind: "cli",
        state: "done",
        createdAt: recent(i * 1000),
        finishedAt: recent(i * 1000),
        updatedAt: recent(i * 1000),
      })),
      {
        key: "old-done",
        worker: "deepseek",
        kind: "cli",
        state: "done",
        createdAt: oldIso,
        finishedAt: oldIso,
        updatedAt: oldIso,
      },
      {
        key: "pending-keep",
        worker: "doubao",
        kind: "web",
        state: "pending",
        createdAt: recent(9999999),
        updatedAt: recent(9999999),
      },
    ];
    fs.writeFileSync(jobsFile, JSON.stringify({ version: 1, jobs }), "utf8");
    const pruned = jobsPrune();
    assert.equal(pruned.before, 122);
    assert.ok(pruned.after <= 100);
    const list = jobsList();
    assert.ok(list.length <= 100);
    assert.ok(list.some((job) => job.key === "pending-keep"));
    assert.equal(list.some((job) => job.key === "old-done"), false);
    assert.ok(list.some((job) => job.key === "done-0"), "newest finished record is kept");
    assert.equal(list.find((job) => job.key === "done-0").state, "done");
  });
});

test("restorePendingJobs re-attaches deepseek and web wake monitors after restart and marks jobs done", async () => {
  await withTempEnv("acm-restore-", async () => {
    jobsUpsert({
      key: "deepseek:sess-9",
      worker: "deepseek",
      jobId: "sess-9",
      sessionId: "sess-9",
      kind: "cli",
      conversationId: "conv-1",
      targetId: null,
      urlContains: null,
      baseline: null,
      title: "子助手完工通知：DeepSeek sess-9",
      goal: "finish backend",
      cwd: "D:\\proj",
      autoRetryCount: 0,
      createdAt: new Date().toISOString(),
      state: "pending",
    });
    jobsUpsert({
      key: "doubao:web:T1",
      worker: "doubao",
      jobId: null,
      sessionId: "dchat-1",
      kind: "web",
      conversationId: "conv-1",
      targetId: "T1",
      urlContains: "/chat",
      baseline: { responseCount: 1, lastResponseTail: "old tail" },
      title: "子助手完工通知：豆包",
      goal: "finish frontend",
      cwd: "",
      autoRetryCount: 0,
      toolLimitContinues: 2,
      lastToolLimitTail: "persisted tool limit tail",
      createdAt: new Date().toISOString(),
      state: "pending",
    });
    jobsUpsert({
      key: "codex:cli-1",
      worker: "codex",
      jobId: "cli-1",
      sessionId: null,
      kind: "cli",
      conversationId: "conv-1",
      targetId: null,
      urlContains: null,
      baseline: null,
      title: "子助手完工通知：Codex cli-1",
      autoRetryCount: 0,
      createdAt: new Date().toISOString(),
      state: "pending",
    });
    jobsUpsert({
      key: "done-already",
      worker: "deepseek",
      jobId: "sess-old",
      sessionId: "sess-old",
      kind: "cli",
      conversationId: "conv-1",
      state: "done",
    });
    // jobsUpsert forces pending; restore the already-done record explicitly.
    jobsMark("done-already", { state: "done" });

    let nowMs = 0;
    const timers = [];
    let timerSeq = 1;
    const wakeManager = createWakeManager({
      now: () => nowMs,
      setTimeout: (fn, ms) => {
        const timer = { id: timerSeq++, fn, ms, cleared: false };
        timers.push(timer);
        return timer;
      },
      clearTimeout: (timer) => {
        if (timer) timer.cleared = true;
      },
      getConversationState: async () => "RUN_STATE_IDLE",
      sendMessage: async () => ({ ok: true }),
      resolveTransport: () => ({ ok: true }),
      traceAppend: () => {},
      log: () => {},
      loadConfig: () => ({
        wake: {},
        workers: { geminiWeb: {} },
        api: { roles: { judge: { enabled: false, autoGate: false, maxAutoRetries: 0 } } },
      }),
    });

    const calls = [];
    const fakeWorkers = {
      deepseek: {
        name: "deepseek",
        status: async (args) => {
          calls.push({ worker: "deepseek", args });
          return {
            worker: "deepseek",
            jobId: "sess-9",
            sessionId: "sess-9",
            state: "idle",
            exitCode: 0,
            stdoutTail: "deepseek finished after restart",
          };
        },
      },
      doubao: {
        name: "doubao",
        status: async (args) => {
          calls.push({ worker: "doubao", args });
          return {
            worker: "doubao",
            targetId: "T1",
            state: "idle",
            responseCount: 2,
            lastResponseTail: "doubao finished after restart",
          };
        },
      },
    };

    const summary = await restorePendingJobs({
      wakeManager,
      getWorker: (name) => fakeWorkers[name],
      resolveTransport: () => ({ ok: true }),
    });
    assert.equal(summary.total, 3);
    assert.equal(summary.restored, 2);
    assert.equal(summary.expired, 1);
    assert.equal(summary.failed, 0);
    assert.deepEqual(summary.keys.sort(), ["deepseek:sess-9", "doubao:web:T1"]);
    assert.equal(jobsGet("codex:cli-1").state, "expired");
    assert.equal(jobsGet("done-already").state, "done");
    assert.equal(jobsPending().length, 2);
    const described = wakeManager.describe();
    assert.equal(described.length, 2);
    assert.ok(described.every((item) => item.armed === true && item.done === false));
    const restoredDoubao = wakeManager.get("doubao:web:T1");
    assert.equal(restoredDoubao.toolLimitContinues, 2);
    assert.equal(restoredDoubao.lastToolLimitTail, "persisted tool limit tail");

    for (let i = 0; i < 20; i += 1) {
      const timer = timers.find((item) => !item.cleared);
      if (!timer) break;
      timer.cleared = true;
      await timer.fn();
      nowMs += Math.max(1, Number(timer.ms) || 0);
    }

    const deepseekCall = calls.find((call) => call.worker === "deepseek");
    assert.equal(deepseekCall.args.sessionId, "sess-9");
    assert.equal(deepseekCall.args.jobId, "sess-9");
    const doubaoCall = calls.find((call) => call.worker === "doubao");
    assert.equal(doubaoCall.args.targetId, "T1");
    assert.equal(doubaoCall.args.urlContains, "/chat");

    assert.equal(jobsGet("deepseek:sess-9").state, "done");
    assert.equal(jobsGet("doubao:web:T1").state, "done");
    const events = inboxList();
    assert.equal(events.length, 2);
    assert.ok(events.every((event) => event.conversationId === "conv-1"));
    assert.ok(events.some((event) => event.preview.includes("deepseek finished after restart")));
    assert.ok(events.some((event) => event.preview.includes("doubao finished after restart")));
    wakeManager.close();
  });
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  getJobsInstanceId,
  jobsClaim,
  jobsGet,
  jobsHeartbeat,
  jobsList,
  jobsMark,
  jobsPending,
  jobsPrune,
  jobsReleaseClaim,
  jobsRemove,
  jobsTouch,
  jobsUpsert,
  resolveJobsPath,
} from "../adapters/commander-jobs.mjs";
import {
  inboxAckClaim,
  inboxAppendEvent,
  inboxClaimEvent,
  inboxClaimPending,
  inboxConsumeEvent,
  inboxGet,
  inboxList,
  inboxMark,
  inboxPendingFor,
  inboxReleaseClaim,
} from "../adapters/commander-inbox.mjs";
import { acquireLease, listActiveLeases } from "../adapters/commander-leases.mjs";
import { createWakeManager } from "../adapters/antigravity-wake.mjs";
import { loadInboxModule, runInboxHook } from "../plugin/scripts/inbox-hook.mjs";
import { restorePendingJobs } from "../server.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOOK_PATH = path.resolve(TEST_DIR, "..", "plugin", "scripts", "inbox-hook.mjs");

function withTempEnv(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const jobsFile = path.join(dir, "jobs.json");
  const inboxFile = path.join(dir, "inbox.json");
  const traceFile = path.join(dir, "trace.jsonl");
  const leasesFile = path.join(dir, "leases.json");
  const saved = {
    jobs: process.env.AGENT_COMMANDER_JOBS,
    inbox: process.env.AGENT_COMMANDER_INBOX,
    trace: process.env.AGENT_COMMANDER_TRACE,
    leases: process.env.AGENT_COMMANDER_LEASES,
    boardRegistry: process.env.COMMANDER_BOARD_REGISTRY,
    boardHookState: process.env.COMMANDER_BOARD_HOOK_STATE,
    boardWorker: process.env.COMMANDER_BOARD_WORKER,
  };
  process.env.AGENT_COMMANDER_JOBS = jobsFile;
  process.env.AGENT_COMMANDER_INBOX = inboxFile;
  process.env.AGENT_COMMANDER_TRACE = traceFile;
  process.env.AGENT_COMMANDER_LEASES = leasesFile;
  // Keep the inbox-hook tests off the user's real board registry/state.
  delete process.env.COMMANDER_BOARD_REGISTRY;
  delete process.env.COMMANDER_BOARD_HOOK_STATE;
  delete process.env.COMMANDER_BOARD_WORKER;
  return Promise.resolve()
    .then(() => fn({ dir, jobsFile, inboxFile, traceFile, leasesFile }))
    .finally(() => {
      for (const [key, value] of [
        ["AGENT_COMMANDER_JOBS", saved.jobs],
        ["AGENT_COMMANDER_INBOX", saved.inbox],
        ["AGENT_COMMANDER_TRACE", saved.trace],
        ["AGENT_COMMANDER_LEASES", saved.leases],
        ["COMMANDER_BOARD_REGISTRY", saved.boardRegistry],
        ["COMMANDER_BOARD_HOOK_STATE", saved.boardHookState],
        ["COMMANDER_BOARD_WORKER", saved.boardWorker],
      ]) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function stubWakeManager(armResults) {
  const calls = [];
  return {
    calls,
    get: () => null,
    describe: () => [],
    close: () => {},
    arm: (rec) => {
      calls.push(rec.key);
      const index = Math.min(calls.length - 1, armResults.length - 1);
      return armResults[index];
    },
  };
}

function fakeDeepseekWorker(sessionId, tail = "done after restore") {
  return {
    name: "deepseek",
    status: async () => ({
      worker: "deepseek",
      jobId: sessionId,
      sessionId,
      state: "idle",
      exitCode: 0,
      stdoutTail: tail,
    }),
  };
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
      renewLeasesByJobKey: () => 0,
      releaseByJobKey: () => true,
      jobsTouch: () => null,
      jobsHeartbeat: () => ({ updated: 0, keys: [] }),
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
            sessionId: "dchat-1",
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

test("jobs.json atomic claim: ownership, renewal, heartbeat/touch, expiry, dead-pid takeover, release and terminal cleanup", async () => {
  await withTempEnv("acm-jobs-claim-", async () => {
    const key = "deepseek:sess-claim";
    const upserted = jobsUpsert({
      key,
      worker: "deepseek",
      jobId: "sess-claim",
      sessionId: "sess-claim",
      kind: "cli",
      conversationId: "conv-1",
      state: "pending",
    });
    assert.equal(upserted.ownerInstanceId, getJobsInstanceId());
    assert.equal(upserted.ownerPid, process.pid);
    assert.equal(typeof upserted.claimedAt, "string");
    assert.equal(typeof upserted.heartbeatAt, "string");
    const seededExpires = Date.parse(upserted.claimExpiresAt);
    assert.ok(seededExpires > Date.now() + 30000 && seededExpires <= Date.now() + 65000);
    assert.equal(getJobsInstanceId(), getJobsInstanceId(), "instance id is stable within one process");

    // Explicit ownerInstanceId on upsert is honored.
    const explicit = jobsUpsert({
      key: "deepseek:sess-explicit",
      worker: "deepseek",
      ownerInstanceId: "explicit-owner",
      state: "pending",
    });
    assert.equal(explicit.ownerInstanceId, "explicit-owner");
    assert.equal(jobsRemove("deepseek:sess-explicit"), true);

    // release only succeeds for the current owner and only clears claim fields.
    assert.equal(jobsReleaseClaim(key, "someone-else"), false);
    assert.equal(jobsReleaseClaim(key, getJobsInstanceId()), true);
    const cleared = jobsGet(key);
    assert.equal(cleared.state, "pending");
    assert.equal(cleared.ownerInstanceId, undefined);
    assert.equal(cleared.ownerPid, undefined);
    assert.equal(cleared.claimedAt, undefined);
    assert.equal(cleared.heartbeatAt, undefined);
    assert.equal(cleared.claimExpiresAt, undefined);

    const t0 = Date.parse("2026-01-01T00:00:00.000Z");
    const iso = (ms) => new Date(ms).toISOString();

    const a = jobsClaim(key, "owner-A", { now: t0, claimTtlMs: 1000 });
    assert.equal(a.claimed, true);
    assert.equal(a.job.ownerInstanceId, "owner-A");
    assert.equal(a.job.ownerPid, process.pid);
    assert.equal(a.job.claimedAt, iso(t0));
    assert.equal(a.job.heartbeatAt, iso(t0));
    assert.equal(a.job.claimExpiresAt, iso(t0 + 1000));
    assert.equal(jobsGet(key).ownerInstanceId, "owner-A", "claim is persisted to jobs.json");

    const bBusy = jobsClaim(key, "owner-B", { now: t0 + 999, claimTtlMs: 1000 });
    assert.equal(bBusy.claimed, false);
    assert.equal(bBusy.reason, "claimed_by_other");
    assert.equal(bBusy.owner, "owner-A");

    // Same owner re-claims = renewal success.
    const aRenewed = jobsClaim(key, "owner-A", { now: t0 + 500, claimTtlMs: 1000 });
    assert.equal(aRenewed.claimed, true);
    assert.equal(aRenewed.job.claimedAt, iso(t0 + 500));
    assert.equal(aRenewed.job.heartbeatAt, iso(t0 + 500));
    assert.equal(aRenewed.job.claimExpiresAt, iso(t0 + 1500));
    assert.equal(jobsClaim(key, "owner-B", { now: t0 + 1499 }).claimed, false);

    // After claimTtl elapsed another owner may take over.
    const bTakeover = jobsClaim(key, "owner-B", { now: t0 + 1501, claimTtlMs: 1000 });
    assert.equal(bTakeover.claimed, true);
    assert.equal(bTakeover.job.ownerInstanceId, "owner-B");
    assert.equal(bTakeover.job.claimExpiresAt, iso(t0 + 2501));
    assert.equal(jobsReleaseClaim(key, "owner-A"), false, "old owner cannot release the new claim");
    assert.equal(jobsReleaseClaim(key, "owner-B"), true);

    // A dead ownerPid is recoverable immediately, even before claimExpiresAt.
    const dead = jobsClaim(key, "owner-dead", { now: t0 + 2000, claimTtlMs: 60000, pid: 999999999 });
    assert.equal(dead.claimed, true);
    assert.equal(dead.job.ownerPid, 999999999);
    const rescue = jobsClaim(key, "owner-C", { now: t0 + 2001 });
    assert.equal(rescue.claimed, true, "dead pid can be taken over before expiry");
    assert.equal(rescue.job.ownerInstanceId, "owner-C");
    assert.equal(rescue.job.ownerPid, process.pid);

    // touch / heartbeat refresh heartbeat + expiry for the matching owner only.
    assert.equal(jobsTouch(key, "owner-A", { now: t0 + 2500 }), null);
    const touched = jobsTouch(key, "owner-C", { now: t0 + 3000, claimTtlMs: 5000 });
    assert.equal(touched.ownerInstanceId, "owner-C");
    assert.equal(touched.heartbeatAt, iso(t0 + 3000));
    assert.equal(touched.claimExpiresAt, iso(t0 + 8000));
    assert.equal(jobsGet(key).claimExpiresAt, iso(t0 + 8000));

    assert.deepEqual(jobsHeartbeat("owner-A", { now: t0 + 3500 }), { updated: 0, keys: [] });
    const hb = jobsHeartbeat("owner-C", { now: t0 + 4000, claimTtlMs: 5000 });
    assert.equal(hb.updated, 1);
    assert.deepEqual(hb.keys, [key]);
    assert.equal(jobsGet(key).heartbeatAt, iso(t0 + 4000));
    assert.equal(jobsGet(key).claimExpiresAt, iso(t0 + 9000));

    // Terminal state clears the claim and blocks claim/touch/heartbeat.
    const done = jobsMark(key, { state: "done" });
    assert.equal(done.state, "done");
    for (const field of ["ownerInstanceId", "ownerPid", "claimedAt", "heartbeatAt", "claimExpiresAt"]) {
      assert.equal(done[field], undefined, `${field} cleared on terminal mark`);
    }
    const afterDone = jobsClaim(key, "owner-D", { now: t0 + 5000 });
    assert.equal(afterDone.claimed, false);
    assert.equal(afterDone.reason, "not_pending");
    assert.equal(jobsTouch(key, "owner-C", { now: t0 + 5000 }), null);
    assert.equal(jobsHeartbeat("owner-C", { now: t0 + 5000 }).updated, 0);
    assert.deepEqual(jobsClaim("missing:key", "owner-X"), { claimed: false, reason: "not_found" });
    assert.equal(jobsPending().length, 0);

    // Concurrent claims (two MCP processes at the same instant): exactly one wins.
    const raceKey = "deepseek:sess-race";
    jobsUpsert({ key: raceKey, worker: "deepseek", conversationId: "conv-1", state: "pending" });
    assert.equal(jobsReleaseClaim(raceKey, getJobsInstanceId()), true);
    const [raceA, raceB] = await Promise.all([
      Promise.resolve().then(() => jobsClaim(raceKey, "race-owner-A", { claimTtlMs: 60000 })),
      Promise.resolve().then(() => jobsClaim(raceKey, "race-owner-B", { claimTtlMs: 60000 })),
    ]);
    const winners = [raceA, raceB].filter((r) => r.claimed === true);
    const losers = [raceA, raceB].filter((r) => r.claimed === false);
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 1);
    assert.equal(losers[0].reason, "claimed_by_other");
    assert.equal(jobsGet(raceKey).ownerInstanceId, winners[0].job.ownerInstanceId);
  });
});

test("inbox claim protocol: atomic claim, ack, release, expiry takeover and terminal claim cleanup", async () => {
  await withTempEnv("acm-inbox-claim-", async () => {
    // Real clock base: inboxPendingFor() uses Date.now() internally, so fake
    // timestamps in the past would make claims look expired to that query.
    const t0 = Date.now();
    const iso = (ms) => new Date(ms).toISOString();
    const e1 = inboxAppendEvent({ conversationId: "conv-1", worker: "deepseek", status: "ok", preview: "one" });
    const e2 = inboxAppendEvent({ conversationId: "conv-1", worker: "doubao", status: "ok", preview: "two" });
    assert.equal(inboxPendingFor("conv-1").length, 2);

    assert.equal(inboxClaimEvent("missing", "agentapi-wake", { now: t0 }), null);
    assert.equal(inboxAckClaim(e1.id, "wrong", { now: t0 }), null);
    assert.equal(inboxReleaseClaim(e1.id, "wrong"), false);

    const c1 = inboxClaimEvent(e1.id, "agentapi-wake", { now: t0, claimTtlMs: 1000 });
    assert.ok(c1);
    assert.ok(c1.deliveryClaimId);
    assert.equal(c1.deliveringVia, "agentapi-wake");
    assert.equal(c1.deliveringAt, iso(t0));
    assert.equal(c1.deliveryClaimExpiresAt, iso(t0 + 1000));
    assert.equal(c1.deliveredAt, null);
    // Second claim while active returns null.
    assert.equal(inboxClaimEvent(e1.id, "hook:Stop", { now: t0 + 500 }), null);
    // Pending queries and claimPending skip the actively claimed event.
    assert.deepEqual(inboxPendingFor("conv-1").map((ev) => ev.id), [e2.id]);
    const hookClaims = inboxClaimPending("conv-1", "hook:Stop", { now: t0 + 100, claimTtlMs: 1000 });
    assert.deepEqual(hookClaims.map((ev) => ev.id), [e2.id]);
    assert.ok(hookClaims[0].deliveryClaimId);
    assert.notEqual(hookClaims[0].deliveryClaimId, c1.deliveryClaimId);
    assert.equal(hookClaims[0].deliveringVia, "hook:Stop");
    assert.deepEqual(inboxPendingFor("conv-1"), []);
    assert.deepEqual(inboxClaimPending("conv-1", "hook:Stop", { now: t0 + 200 }), []);

    assert.equal(inboxAckClaim(e1.id, "not-the-token", { now: t0 + 300 }), null);
    assert.equal(inboxReleaseClaim(e1.id, "not-the-token"), false);
    // Release returns the event to pending and touches neither deliveredAt nor consumedAt.
    assert.equal(inboxReleaseClaim(e1.id, c1.deliveryClaimId), true);
    const released = inboxGet(e1.id);
    assert.equal(released.deliveredAt, null);
    assert.equal(released.consumedAt, null);
    assert.equal(released.deliveryClaimId, undefined);
    assert.equal(released.deliveringAt, undefined);
    assert.equal(released.deliveringVia, undefined);
    assert.equal(released.deliveryClaimExpiresAt, undefined);
    assert.ok(inboxPendingFor("conv-1").some((ev) => ev.id === e1.id));
    assert.equal(inboxReleaseClaim(e1.id, c1.deliveryClaimId), false, "stale token cannot release twice");

    // Stale token cannot ack after re-claim; ack stamps deliveredAt and clears the claim.
    const c2 = inboxClaimEvent(e1.id, "agentapi-wake", { now: t0 + 400, claimTtlMs: 1000 });
    assert.ok(c2 && c2.deliveryClaimId !== c1.deliveryClaimId);
    assert.equal(inboxAckClaim(e1.id, c1.deliveryClaimId, { now: t0 + 500 }), null);
    const acked = inboxAckClaim(e1.id, c2.deliveryClaimId, { now: t0 + 500 });
    assert.ok(acked);
    assert.equal(acked.deliveredAt, iso(t0 + 500));
    assert.equal(acked.deliveredVia, "agentapi-wake");
    assert.equal(acked.deliveryClaimId, undefined);
    assert.equal(acked.deliveringAt, undefined);
    assert.equal(acked.deliveringVia, undefined);
    assert.equal(acked.deliveryClaimExpiresAt, undefined);
    assert.equal(acked.consumedAt, null);
    assert.equal(inboxAckClaim(e1.id, c2.deliveryClaimId, { now: t0 + 600 }), null, "already delivered");
    assert.equal(inboxClaimEvent(e1.id, "hook:Stop", { now: t0 + 600 }), null, "delivered event not claimable");

    const ack2 = inboxAckClaim(e2.id, hookClaims[0].deliveryClaimId, { now: t0 + 600 });
    assert.ok(ack2);
    assert.equal(ack2.deliveredVia, "hook:Stop");
    assert.equal(ack2.deliveryClaimId, undefined);
    assert.equal(inboxPendingFor("conv-1").length, 0);

    // Expired claims can be taken over; the old token becomes useless.
    const e3 = inboxAppendEvent({ conversationId: "conv-2", worker: "deepseek", preview: "three" });
    const c3 = inboxClaimEvent(e3.id, "agentapi-wake", { now: t0, claimTtlMs: 1000 });
    assert.ok(c3);
    assert.equal(inboxClaimEvent(e3.id, "hook:Stop", { now: t0 + 999 }), null, "before expiry the claim is active");
    const c4 = inboxClaimEvent(e3.id, "hook:Stop", { now: t0 + 1000, claimTtlMs: 500 });
    assert.ok(c4, "at expiry the old claim is no longer active and can be taken over");
    assert.notEqual(c4.deliveryClaimId, c3.deliveryClaimId);
    assert.equal(c4.deliveringVia, "hook:Stop");
    assert.equal(c4.deliveryClaimExpiresAt, iso(t0 + 1500));
    assert.equal(inboxAckClaim(e3.id, c3.deliveryClaimId, { now: t0 + 1001 }), null);
    assert.ok(inboxAckClaim(e3.id, c4.deliveryClaimId, { now: t0 + 1001 }));

    // Delivered / consumed events are never claimed again.
    const e4 = inboxAppendEvent({ conversationId: "conv-3", worker: "deepseek", preview: "four" });
    const e5 = inboxAppendEvent({ conversationId: "conv-3", worker: "deepseek", preview: "five" });
    inboxMark(e4.id, { deliveredAt: iso(t0), deliveredVia: "manual" });
    inboxConsumeEvent(e5.id, "observe", { now: t0 });
    assert.deepEqual(inboxClaimPending("conv-3", "hook:Stop", { now: t0 }), []);
    assert.equal(inboxClaimEvent(e4.id, "hook:Stop", { now: t0 }), null);
    assert.equal(inboxClaimEvent(e5.id, "hook:Stop", { now: t0 }), null);

    // inboxMark / inboxConsumeEvent clear claim fields when terminal.
    const e6 = inboxAppendEvent({ conversationId: "conv-term", worker: "deepseek", preview: "mark terminal" });
    assert.ok(inboxClaimEvent(e6.id, "agentapi-wake", { now: t0, claimTtlMs: 60000 }));
    const marked = inboxMark(e6.id, { deliveredAt: iso(t0 + 10), deliveredVia: "manual" });
    assert.equal(marked.deliveredAt, iso(t0 + 10));
    for (const field of ["deliveryClaimId", "deliveringAt", "deliveringVia", "deliveryClaimExpiresAt"]) {
      assert.equal(marked[field], undefined, `${field} cleared by terminal inboxMark`);
    }

    const e7 = inboxAppendEvent({ conversationId: "conv-term", worker: "deepseek", preview: "consume" });
    assert.ok(inboxClaimEvent(e7.id, "agentapi-wake", { now: t0, claimTtlMs: 60000 }));
    const consumed = inboxConsumeEvent(e7.id, "observe", { now: t0 + 20 });
    assert.equal(consumed.consumedAt, iso(t0 + 20));
    assert.equal(consumed.consumedVia, "observe");
    assert.equal(consumed.deliveryClaimId, undefined);
    assert.equal(consumed.deliveryClaimExpiresAt, undefined);

    const e8 = inboxAppendEvent({ conversationId: "conv-term", worker: "deepseek", preview: "claimPending then consume" });
    const pendingClaims = inboxClaimPending("conv-term", "hook:Stop", { now: t0, claimTtlMs: 60000 });
    assert.deepEqual(pendingClaims.map((ev) => ev.id), [e8.id]);
    const consumed2 = inboxConsumeEvent(e8.id, "observe", { now: t0 + 30 });
    assert.equal(consumed2.deliveryClaimId, undefined);
    assert.equal(consumed2.deliveredAt, null);
    assert.equal(jobsList().length, 0);
  });
});

test("inbox prune: only delivered+consumed terminal records are evicted; pending events survive above the cap; inboxList is read-only", async () => {
  await withTempEnv("acm-inbox-prune-", async ({ dir, inboxFile }) => {
    const day = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const old = (offsetDays) => new Date(now - offsetDays * day).toISOString();
    const tOld = old(10);
    const tDeliveredOld = old(9);
    const tConsumedOld = old(8);
    const tDeliveredOnly = old(7);
    const tRecentDelivered = old(2);
    const tRecentConsumed = old(1);
    let seq = 0;
    const events = [];
    const add = (fields) => {
      seq += 1;
      events.push({
        id: `evt_${String(seq).padStart(4, "0")}`,
        conversationId: "conv-old",
        worker: "deepseek",
        workerLabel: "deepseek",
        role: "",
        jobId: null,
        status: "ok",
        exitCode: 0,
        preview: "x",
        createdAt: tOld,
        deliveredAt: null,
        deliveredVia: null,
        consumedAt: null,
        consumedVia: null,
        ...fields,
      });
    };
    for (let i = 0; i < 5; i += 1) add({});
    add({ deliveredAt: tDeliveredOld, consumedAt: tConsumedOld, deliveredVia: "hook", consumedVia: "observe" });
    add({ deliveredAt: tDeliveredOnly, deliveredVia: "hook" });
    add({ deliveredAt: tRecentDelivered, consumedAt: tRecentConsumed, deliveredVia: "hook", consumedVia: "observe" });
    add({
      deliveredAt: tDeliveredOld,
      deliveryClaimId: "clm_old",
      deliveringAt: tDeliveredOld,
      deliveringVia: "hook",
      deliveryClaimExpiresAt: tDeliveredOnly,
    });
    fs.writeFileSync(inboxFile, JSON.stringify({ version: 1, seq, events }, null, 2), "utf8");
    const beforeBytes = fs.readFileSync(inboxFile, "utf8");

    const listed = inboxList();
    assert.equal(listed.length, 9, "inboxList never prunes");
    assert.equal(fs.readFileSync(inboxFile, "utf8"), beforeBytes, "read-only query leaves the file untouched");

    const appended = inboxAppendEvent({ conversationId: "conv-new", worker: "deepseek", preview: "fresh" });
    assert.ok(appended.id);
    const after = inboxList();
    const oldPending = after.filter((ev) => ev.conversationId === "conv-old" && !ev.deliveredAt && !ev.consumedAt);
    assert.equal(oldPending.length, 5, "all pending events are preserved, even above the TTL");
    assert.equal(
      after.some((ev) => ev.deliveredAt === tDeliveredOld && ev.consumedAt === tConsumedOld),
      false,
      "old delivered+consumed record is evicted by TTL"
    );
    assert.ok(
      after.some((ev) => ev.deliveredAt === tDeliveredOnly && ev.consumedAt === null),
      "old delivered-only record is kept"
    );
    assert.ok(
      after.some((ev) => ev.deliveredAt === tRecentDelivered && ev.consumedAt === tRecentConsumed),
      "recent delivered+consumed record is kept"
    );
    assert.ok(
      after.some((ev) => ev.deliveredAt === tDeliveredOld && ev.consumedAt === null && ev.deliveryClaimId === "clm_old"),
      "claimed delivered-only record is kept"
    );
    assert.ok(after.some((ev) => ev.id === appended.id));
    assert.equal(after.length, 9, "5 pending + delivered-only + recent terminal + claimed + appended minus the 1 expired terminal");
    assert.equal(fs.existsSync(`${inboxFile}.lock`), false, "lock released after write");
    assert.equal(fs.readdirSync(dir).some((name) => name.includes(".tmp")), false, "no tmp files left behind");

    // Cap behavior: 305 recent terminal records + 1 pending -> oldest terminal records evicted down to 300.
    const recentBase = Date.now();
    const terminal = Array.from({ length: 305 }, (_, i) => {
      const stamp = new Date(recentBase - (i + 1) * 1000).toISOString();
      return {
        id: `evt_${String(i + 1).padStart(4, "0")}`,
        conversationId: "conv-term",
        worker: "deepseek",
        workerLabel: "deepseek",
        status: "ok",
        preview: "x",
        createdAt: stamp,
        deliveredAt: stamp,
        deliveredVia: "hook",
        consumedAt: stamp,
        consumedVia: "observe",
      };
    });
    fs.writeFileSync(inboxFile, JSON.stringify({ version: 1, seq: 305, events: terminal }, null, 2), "utf8");
    assert.equal(inboxList().length, 305, "read-only list does not prune terminal records either");
    const fresh = inboxAppendEvent({ conversationId: "conv-fresh", worker: "deepseek", preview: "fresh" });
    const capped = inboxList();
    assert.equal(capped.length, 300);
    assert.ok(capped.some((ev) => ev.id === fresh.id), "pending event survives the cap");
    assert.ok(capped.some((ev) => ev.id === "evt_0001"), "newest terminal record is kept");
    assert.ok(capped.some((ev) => ev.id === "evt_0299"));
    for (const evicted of ["evt_0300", "evt_0301", "evt_0302", "evt_0303", "evt_0304", "evt_0305"]) {
      assert.equal(capped.some((ev) => ev.id === evicted), false, `${evicted} (oldest terminal) evicted first`);
    }
  });
});

test("inbox prune above 300: pending/delivered-only/claimed events are never trimmed; the cap only evicts delivered+consumed records", async () => {
  await withTempEnv("acm-inbox-cap-", async ({ dir, inboxFile }) => {
    const day = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const at = (daysAgo) => new Date(now - daysAgo * day).toISOString();
    const tOld = at(10);
    const tTerminalOldest = at(3);
    const tTerminalMiddle = at(2);
    const tTerminalNewest = at(1);
    let seq = 0;
    const events = [];
    const add = (fields) => {
      seq += 1;
      events.push({
        id: `evt_${String(seq).padStart(4, "0")}`,
        conversationId: "conv-old",
        worker: "deepseek",
        workerLabel: "deepseek",
        status: "ok",
        preview: "x",
        createdAt: tOld,
        deliveredAt: null,
        deliveredVia: null,
        consumedAt: null,
        consumedVia: null,
        ...fields,
      });
    };
    for (let i = 0; i < 310; i += 1) add({});
    add({ deliveredAt: tTerminalOldest, consumedAt: tTerminalOldest, deliveredVia: "hook", consumedVia: "observe" });
    add({ deliveredAt: tTerminalMiddle, consumedAt: tTerminalMiddle, deliveredVia: "hook", consumedVia: "observe" });
    add({ deliveredAt: tTerminalNewest, consumedAt: tTerminalNewest, deliveredVia: "hook", consumedVia: "observe" });
    add({ deliveredAt: at(7), deliveredVia: "hook" });
    add({
      deliveredAt: at(9),
      deliveryClaimId: "clm_keep",
      deliveringAt: at(9),
      deliveringVia: "hook",
      deliveryClaimExpiresAt: at(7),
    });
    fs.writeFileSync(inboxFile, JSON.stringify({ version: 1, seq, events }, null, 2), "utf8");
    const beforeBytes = fs.readFileSync(inboxFile, "utf8");
    assert.equal(inboxList().length, 315, "read-only inboxList never prunes, even above 300");
    assert.equal(fs.readFileSync(inboxFile, "utf8"), beforeBytes, "read-only query leaves the file untouched");

    const appended = inboxAppendEvent({ conversationId: "conv-new", worker: "deepseek", preview: "fresh" });
    const after = inboxList();
    assert.equal(after.length, 313, "310 pending + delivered-only + claimed + appended; never trimmed further");
    assert.equal(
      after.filter((ev) => ev.conversationId === "conv-old" && !ev.deliveredAt && !ev.consumedAt).length,
      310,
      "all 310 pending events survive above the cap"
    );
    assert.ok(
      after.some((ev) => ev.deliveredAt === at(7) && ev.consumedAt === null),
      "delivered-only record survives above the cap"
    );
    assert.ok(
      after.some((ev) => ev.deliveryClaimId === "clm_keep" && ev.consumedAt === null),
      "claimed (not consumed) record survives above the cap"
    );
    assert.ok(after.some((ev) => ev.id === appended.id), "appended event survives");
    for (const stamp of [tTerminalOldest, tTerminalMiddle, tTerminalNewest]) {
      assert.equal(
        after.some((ev) => ev.deliveredAt === stamp && ev.consumedAt === stamp),
        false,
        "cap evicts only delivered+consumed terminal records when the total exceeds 300"
      );
    }
    assert.equal(fs.existsSync(`${inboxFile}.lock`), false);
    assert.equal(fs.readdirSync(dir).some((name) => name.endsWith(".tmp")), false);
  });
});

test("corrupt inbox/jobs state is backed up and rejected with STATE_CORRUPT, never overwritten", async () => {
  await withTempEnv("acm-corrupt-", async ({ dir, inboxFile, jobsFile }) => {
    const badInbox = "{ this is not valid json";
    fs.writeFileSync(inboxFile, badInbox, "utf8");
    assert.throws(() => inboxList(), (err) => err && err.code === "STATE_CORRUPT");
    const inboxBackups = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith("inbox.json.corrupt-") && name.endsWith(".bak"));
    assert.equal(inboxBackups.length, 1);
    assert.equal(fs.readFileSync(path.join(dir, inboxBackups[0]), "utf8"), badInbox);
    assert.equal(fs.readFileSync(inboxFile, "utf8"), badInbox, "corrupt file is not overwritten by a read");
    assert.throws(
      () => inboxAppendEvent({ conversationId: "c", worker: "deepseek" }),
      (err) => err && err.code === "STATE_CORRUPT"
    );
    assert.equal(fs.readFileSync(inboxFile, "utf8"), badInbox, "corrupt file is not overwritten by a write");
    assert.equal(fs.existsSync(`${inboxFile}.lock`), false, "lock released after corrupt read");

    const badStructure = JSON.stringify({ version: 1, events: "not-an-array" });
    fs.writeFileSync(inboxFile, badStructure, "utf8");
    assert.throws(() => inboxList(), (err) => err && err.code === "STATE_CORRUPT");
    assert.throws(() => inboxClaimPending("c"), (err) => err && err.code === "STATE_CORRUPT");
    assert.equal(fs.readFileSync(inboxFile, "utf8"), badStructure);
    fs.writeFileSync(inboxFile, "[]", "utf8");
    assert.throws(() => inboxList(), (err) => err && err.code === "STATE_CORRUPT");
    assert.equal(fs.readFileSync(inboxFile, "utf8"), "[]");

    const badJobs = "{ oops";
    fs.writeFileSync(jobsFile, badJobs, "utf8");
    assert.throws(() => jobsList(), (err) => err && err.code === "STATE_CORRUPT");
    assert.throws(() => jobsPending(), (err) => err && err.code === "STATE_CORRUPT");
    assert.throws(() => jobsUpsert({ key: "k", worker: "deepseek" }), (err) => err && err.code === "STATE_CORRUPT");
    assert.throws(() => jobsPrune(), (err) => err && err.code === "STATE_CORRUPT");
    assert.equal(fs.readFileSync(jobsFile, "utf8"), badJobs, "corrupt jobs.json is not overwritten");
    const jobBackups = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith("jobs.json.corrupt-") && name.endsWith(".bak"));
    assert.ok(jobBackups.length >= 1);
    assert.ok(jobBackups.some((name) => fs.readFileSync(path.join(dir, name), "utf8") === badJobs));
    assert.equal(fs.existsSync(`${jobsFile}.lock`), false, "jobs lock released after corrupt read");

    const badJobsStructure = JSON.stringify({ version: 1, jobs: {} });
    fs.writeFileSync(jobsFile, badJobsStructure, "utf8");
    assert.throws(() => jobsList(), (err) => err && err.code === "STATE_CORRUPT");
    assert.equal(fs.readFileSync(jobsFile, "utf8"), badJobsStructure);

    // Missing files remain empty states.
    fs.rmSync(inboxFile, { force: true });
    fs.rmSync(jobsFile, { force: true });
    assert.deepEqual(inboxList(), []);
    assert.deepEqual(jobsList(), []);
  });
});

test("atomic writes never fall back to in-place truncation; rename retries transient failures; stale/dead locks are reclaimed safely", async () => {
  await withTempEnv("acm-atomic-", async ({ dir, inboxFile, jobsFile }) => {
    inboxAppendEvent({ conversationId: "conv-rename", worker: "deepseek", preview: "keep me" });
    jobsUpsert({ key: "deepseek:rename", worker: "deepseek", conversationId: "conv-rename", state: "pending" });
    const originalRename = fs.renameSync;
    try {
      // Transient failure: first two renames fail, the third succeeds (retry).
      let failuresLeft = 2;
      let renameCalls = 0;
      fs.renameSync = (...args) => {
        // Only intercept atomic state writes for inbox.json; trace writes use renameSync too.
        if (args[1] === inboxFile) {
          renameCalls += 1;
          if (failuresLeft > 0) {
            failuresLeft -= 1;
            const err = new Error("EPERM: rename busy");
            err.code = "EPERM";
            throw err;
          }
        }
        return originalRename.apply(fs, args);
      };
      const second = inboxAppendEvent({ conversationId: "conv-rename", worker: "deepseek", preview: "second" });
      assert.ok(second.id);
      assert.equal(renameCalls, 3);
      assert.equal(failuresLeft, 0);
      assert.equal(inboxList().filter((ev) => ev.conversationId === "conv-rename").length, 2);

      // Persistent failure: throws after exactly 5 attempts, previous file stays intact, no tmp/lock left.
      const inboxBefore = fs.readFileSync(inboxFile, "utf8");
      let attempts = 0;
      fs.renameSync = (...args) => {
        if (args[1] === inboxFile) {
          attempts += 1;
          const err = new Error("EPERM: rename denied");
          err.code = "EPERM";
          throw err;
        }
        return originalRename.apply(fs, args);
      };
      assert.throws(
        () => inboxAppendEvent({ conversationId: "conv-rename", worker: "deepseek", preview: "must not land" }),
        /atomic rename failed/
      );
      assert.equal(attempts, 5);
      assert.equal(fs.readFileSync(inboxFile, "utf8"), inboxBefore, "inbox.json untouched (no in-place write)");
      assert.equal(fs.readFileSync(inboxFile, "utf8").includes("must not land"), false);
      assert.equal(fs.existsSync(`${inboxFile}.lock`), false, "lock released after failed write");
      assert.equal(
        fs.readdirSync(dir).some((name) => name.startsWith("inbox.json.") && name.endsWith(".tmp")),
        false,
        "inbox tmp file cleaned up after rename failure"
      );

      // jobs.json: same guarantee.
      const jobsBefore = fs.readFileSync(jobsFile, "utf8");
      attempts = 0;
      fs.renameSync = (...args) => {
        if (args[1] === jobsFile) {
          attempts += 1;
          const err = new Error("EPERM: rename denied");
          err.code = "EPERM";
          throw err;
        }
        return originalRename.apply(fs, args);
      };
      assert.throws(
        () => jobsUpsert({ key: "deepseek:rename-2", worker: "deepseek", state: "pending" }),
        /atomic rename failed/
      );
      assert.equal(attempts, 5);
      assert.equal(fs.readFileSync(jobsFile, "utf8"), jobsBefore, "jobs.json untouched (no in-place write)");
      assert.equal(fs.existsSync(`${jobsFile}.lock`), false, "jobs lock released after failed write");
      assert.equal(
        fs.readdirSync(dir).some((name) => name.startsWith("jobs.json.") && name.endsWith(".tmp")),
        false,
        "jobs tmp file cleaned up after rename failure"
      );
    } finally {
      fs.renameSync = originalRename;
    }

    // Legacy non-JSON lock with old mtime is reclaimed.
    const lockPath = `${inboxFile}.lock`;
    const old = new Date(Date.now() - 60000);
    fs.writeFileSync(lockPath, "legacy-lock", "utf8");
    fs.utimesSync(lockPath, old, old);
    const afterLegacy = inboxAppendEvent({ conversationId: "conv-lock", worker: "deepseek", preview: "legacy" });
    assert.ok(afterLegacy.id);
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);

    // JSON lock owned by a dead pid + old mtime is reclaimed.
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ name: "inbox", token: "dead-owner", pid: 999999999, acquiredAt: old.toISOString() }),
      "utf8"
    );
    fs.utimesSync(lockPath, old, old);
    const afterDead = inboxAppendEvent({ conversationId: "conv-lock", worker: "deepseek", preview: "dead" });
    assert.ok(afterDead.id);
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);

    // Live owner is never stolen even with an old mtime; waiter times out and leaves the lock alone.
    const liveLock = JSON.stringify({ name: "inbox", token: "live-owner", pid: process.pid, acquiredAt: old.toISOString() });
    fs.writeFileSync(lockPath, liveLock, "utf8");
    fs.utimesSync(lockPath, old, old);
    let timeoutErr = null;
    try {
      inboxAppendEvent({ conversationId: "conv-lock", worker: "deepseek", preview: "blocked" }, { lockTimeoutMs: 120, lockStaleMs: 50 });
    } catch (err) {
      timeoutErr = err;
    }
    assert.ok(timeoutErr, "waiting on a live lock times out");
    assert.equal(timeoutErr.code, "LOCK_TIMEOUT");
    assert.equal(fs.readFileSync(lockPath, "utf8"), liveLock, "timed-out waiter must not delete a live lock");
    fs.unlinkSync(lockPath);
  });
});

test("restorePendingJobs: two racing instances arm a pending job only once", async () => {
  await withTempEnv("acm-restore-race-", async () => {
    const key = "deepseek:sess-race-restore";
    jobsUpsert({
      key,
      worker: "deepseek",
      jobId: "sess-race-restore",
      sessionId: "sess-race-restore",
      kind: "cli",
      conversationId: "conv-1",
      state: "pending",
    });
    // Simulate a record written by a previous process (no live owner yet).
    assert.equal(jobsReleaseClaim(key, getJobsInstanceId()), true);
    const wakeA = stubWakeManager([{ armed: true, done: false }]);
    const wakeB = stubWakeManager([{ armed: true, done: false }]);
    const worker = fakeDeepseekWorker("sess-race-restore");
    const base = {
      getWorker: () => worker,
      resolveTransport: async () => ({ ok: true }),
      retryDelaysMs: [0, 0],
      sleep: async () => {},
    };
    const [sa, sb] = await Promise.all([
      restorePendingJobs({ ...base, wakeManager: wakeA, instanceId: "restore-instance-A" }),
      restorePendingJobs({ ...base, wakeManager: wakeB, instanceId: "restore-instance-B" }),
    ]);
    assert.equal(wakeA.calls.length + wakeB.calls.length, 1, "only one instance arms the pending job");
    const summaries = [sa, sb];
    assert.equal(summaries.filter((s) => s.restored === 1).length, 1);
    const loser = summaries.find((s) => s.restored === 0);
    assert.ok(loser, "the losing instance must not report restored");
    if (typeof loser.skipped === "number") assert.equal(loser.skipped, 1);
    const job = jobsGet(key);
    assert.equal(job.state, "pending");
    assert.equal(job.ownerInstanceId, wakeA.calls.length === 1 ? "restore-instance-A" : "restore-instance-B");
  });
});

test("restorePendingJobs: arm failure keeps the lease and retries until restored", async () => {
  await withTempEnv("acm-restore-retry-", async () => {
    const key = "deepseek:sess-retry";
    jobsUpsert({
      key,
      worker: "deepseek",
      jobId: "sess-retry",
      sessionId: "sess-retry",
      kind: "cli",
      conversationId: "conv-1",
      state: "pending",
    });
    assert.ok(
      acquireLease({
        resourceKey: "deepseek:sess-retry-resource",
        worker: "deepseek",
        conversationId: "conv-1",
        jobKey: key,
      })
    );
    const wake = stubWakeManager([
      { armed: false, reason: "antigravity_wake_unavailable" },
      { armed: false, reason: "antigravity_wake_unavailable" },
      { armed: true, done: false },
    ]);
    const summary = await restorePendingJobs({
      wakeManager: wake,
      getWorker: () => fakeDeepseekWorker("sess-retry"),
      resolveTransport: async () => ({ ok: true }),
      retryDelaysMs: [0, 0, 0],
      sleep: async () => {},
    });
    assert.equal(wake.calls.length, 3, "two failed arm attempts + one successful retry");
    assert.equal(summary.restored, 1);
    assert.equal(summary.failed, 0);
    assert.equal(jobsGet(key).state, "pending");
    assert.ok(
      listActiveLeases().some((lease) => lease.jobKey === key),
      "lease is preserved while arm retries and after it succeeds"
    );
  });
});

test("restorePendingJobs: exhausted arm retries mark the job failed, notify the original conversation and keep the lease", async () => {
  await withTempEnv("acm-restore-fail-", async () => {
    const key = "deepseek:sess-dead";
    jobsUpsert({
      key,
      worker: "deepseek",
      jobId: "sess-dead",
      sessionId: "sess-dead",
      kind: "cli",
      conversationId: "conv-origin",
      state: "pending",
    });
    assert.ok(
      acquireLease({
        resourceKey: "deepseek:sess-dead-resource",
        worker: "deepseek",
        conversationId: "conv-origin",
        jobKey: key,
      })
    );
    const wake = stubWakeManager([{ armed: false, reason: "antigravity_wake_unavailable" }]);
    const summary = await restorePendingJobs({
      wakeManager: wake,
      getWorker: () => fakeDeepseekWorker("sess-dead"),
      resolveTransport: async () => ({ ok: true }),
      retryDelaysMs: [0, 0, 0],
      sleep: async () => {},
    });
    assert.ok(wake.calls.length >= 3, "initial arm attempt plus retries");
    assert.equal(summary.restored, 0);
    assert.equal(summary.failed, 1);
    const job = jobsGet(key);
    assert.equal(job.state, "failed");
    assert.equal(job.claimExpiresAt, undefined);
    assert.equal(job.ownerInstanceId, undefined);
    const events = inboxList().filter((ev) => ev.conversationId === "conv-origin");
    assert.equal(events.length, 1, "failure notice goes to the original conversation");
    assert.notEqual(events[0].status, "ok");
    assert.equal(jobsGet(key).state, "failed");
    assert.ok(
      listActiveLeases().some((lease) => lease.jobKey === key),
      "lease is not released when arm retries are exhausted"
    );
  });
});

test("inbox hook: claim → inject → ack; write failure releases; delivered/consumed/active claims are skipped; fail-open {}", async () => {
  await withTempEnv("acm-hook-", async () => {
    const inbox = await loadInboxModule();
    assert.equal(typeof inbox.inboxClaimPending, "function");
    assert.equal(typeof inbox.inboxAckClaim, "function");
    assert.equal(typeof inbox.inboxReleaseClaim, "function");
    assert.equal(typeof inbox.formatInboxNotice, "function");

    const a = inboxAppendEvent({ conversationId: "conv-hook", worker: "deepseek", preview: "deepseek done" });
    const b = inboxAppendEvent({ conversationId: "conv-hook", worker: "doubao", status: "error", exitCode: 2, preview: "doubao failed" });
    let written = null;
    const out = await runInboxHook(JSON.stringify({ hookEventName: "Stop", conversationId: "conv-hook" }), {
      write: async (text) => {
        written = text;
      },
    });
    assert.equal(out.decision, "continue");
    assert.match(out.reason, /deepseek done/);
    assert.match(out.reason, /doubao failed/);
    assert.deepEqual(JSON.parse(written), out);
    for (const id of [a.id, b.id]) {
      const ev = inboxGet(id);
      assert.ok(ev.deliveredAt, "deliveredAt set only after a successful write");
      assert.equal(ev.deliveredVia, "hook:Stop");
      assert.equal(ev.deliveryClaimId, undefined);
      assert.equal(ev.deliveryClaimExpiresAt, undefined);
    }
    assert.deepEqual(inboxPendingFor("conv-hook"), []);
    assert.deepEqual(await runInboxHook(JSON.stringify({ hookEventName: "Stop", conversationId: "conv-hook" })), {});

    // Write failure: claim released, event still pending, next round retries and succeeds.
    const c = inboxAppendEvent({ conversationId: "conv-fail", worker: "deepseek", preview: "retry me" });
    const failedOut = await runInboxHook(JSON.stringify({ hookEventName: "Stop", conversationId: "conv-fail" }), {
      write: async () => {
        throw new Error("EPIPE");
      },
    });
    assert.deepEqual(failedOut, {});
    const still = inboxGet(c.id);
    assert.equal(still.deliveredAt, null, "failed write must not mark delivered");
    assert.equal(still.consumedAt, null);
    assert.equal(still.deliveryClaimId, undefined, "claim released after write failure");
    assert.ok(inboxPendingFor("conv-fail").some((ev) => ev.id === c.id));
    let retryText = "";
    const retryOut = await runInboxHook(JSON.stringify({ hookEventName: "Stop", conversationId: "conv-fail" }), {
      write: (text) => {
        retryText = text;
      },
    });
    assert.equal(retryOut.decision, "continue");
    assert.match(retryOut.reason, /retry me/);
    assert.deepEqual(JSON.parse(retryText), retryOut);
    assert.ok(inboxGet(c.id).deliveredAt, "retry round delivers and acks");

    // Already delivered / consumed / actively claimed events are skipped and untouched.
    const delivered = inboxAppendEvent({ conversationId: "conv-mix", worker: "deepseek", preview: "already delivered" });
    inboxMark(delivered.id, { deliveredAt: new Date().toISOString(), deliveredVia: "agentapi-wake" });
    const consumed = inboxAppendEvent({ conversationId: "conv-mix", worker: "deepseek", preview: "already consumed" });
    inboxConsumeEvent(consumed.id, "observe");
    const claimedEv = inboxAppendEvent({ conversationId: "conv-mix", worker: "deepseek", preview: "claimed by wake" });
    const claim = inboxClaimEvent(claimedEv.id, "agentapi-wake", { claimTtlMs: 60000 });
    assert.ok(claim);
    assert.deepEqual(
      await runInboxHook(JSON.stringify({ hookEventName: "Stop", conversationId: "conv-mix" }), { write: async () => {} }),
      {}
    );
    const stillClaimed = inboxGet(claimedEv.id);
    assert.equal(stillClaimed.deliveryClaimId, claim.deliveryClaimId, "active claim untouched by hook");
    assert.equal(stillClaimed.deliveredAt, null);

    // PreInvocation / PostInvocation output shapes + per-event deliveredVia.
    const inj = inboxAppendEvent({ conversationId: "conv-inj", worker: "deepseek", preview: "inject me" });
    const pre = await runInboxHook(JSON.stringify({ hookEventName: "PreInvocation", conversationId: "conv-inj" }));
    assert.ok(Array.isArray(pre.injectSteps));
    assert.match(pre.injectSteps[0].systemMessage.systemMessage, /inject me/);
    assert.equal(pre.terminationBehavior, undefined);
    assert.ok(inboxGet(inj.id).deliveredAt);
    assert.equal(inboxGet(inj.id).deliveredVia, "hook:PreInvocation");
    const inj2 = inboxAppendEvent({ conversationId: "conv-inj2", worker: "deepseek", preview: "post me" });
    const post = await runInboxHook(JSON.stringify({ hookEventName: "PostInvocation", conversationId: "conv-inj2" }));
    assert.equal(post.terminationBehavior, "force_continue");
    assert.ok(Array.isArray(post.injectSteps));
    assert.match(post.injectSteps[0].systemMessage.systemMessage, /post me/);
    assert.ok(inboxGet(inj2.id).deliveredAt);
    assert.equal(inboxGet(inj2.id).deliveredVia, "hook:PostInvocation");

    // Unknown event / malformed stdin / missing conversation / broken inbox module: fail-open {}.
    const untouched = inboxAppendEvent({ conversationId: "conv-unknown", worker: "deepseek", preview: "leave pending" });
    assert.deepEqual(await runInboxHook(JSON.stringify({ hookEventName: "UnknownEvent", conversationId: "conv-unknown" })), {});
    assert.deepEqual(await runInboxHook("not json"), {});
    assert.deepEqual(await runInboxHook(JSON.stringify({ hookEventName: "Stop", conversationId: "" })), {});
    assert.deepEqual(
      await runInboxHook(JSON.stringify({ hookEventName: "Stop", conversationId: "conv-unknown" }), {
        loadInbox: async () => {
          throw new Error("module missing");
        },
      }),
      {}
    );
    const ev = inboxGet(untouched.id);
    assert.equal(ev.deliveredAt, null);
    assert.equal(ev.deliveryClaimId, undefined);
    assert.ok(inboxPendingFor("conv-unknown").some((item) => item.id === untouched.id));
  });
});

test("inbox hook CLI: stdout EPIPE releases the claim without crashing", async () => {
  await withTempEnv("acm-hook-epipe-", async () => {
    const ev = inboxAppendEvent({ conversationId: "conv-epipe", worker: "deepseek", preview: "pipe me" });
    const child = spawn(process.execPath, [HOOK_PATH], {
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.on("error", () => {});
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    // Close the read end before the hook writes its JSON output.
    child.stdout.destroy();
    const exitCode = await new Promise((resolve) => {
      child.on("error", () => resolve(-1));
      child.on("close", (code) => resolve(code));
      child.stdin.end(JSON.stringify({ hookEventName: "Stop", conversationId: "conv-epipe" }));
    });
    assert.equal(exitCode, 0, `hook should exit cleanly after EPIPE (stderr: ${stderr})`);
    const after = inboxGet(ev.id);
    assert.equal(after.deliveredAt, null, "EPIPE must not ack the event");
    assert.equal(after.deliveryClaimId, undefined, "claim released after EPIPE");
    assert.ok(inboxPendingFor("conv-epipe").some((item) => item.id === ev.id));
  });
});

test("inbox hook CLI: successful stdout write prints the notice and acks the claimed events", async () => {
  await withTempEnv("acm-hook-cli-", async () => {
    const ev = inboxAppendEvent({ conversationId: "conv-cli", worker: "deepseek", preview: "cli delivered" });
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [HOOK_PATH], {
        env: process.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
      child.stdin.end(JSON.stringify({ hookEventName: "Stop", conversationId: "conv-cli" }));
    });
    assert.equal(result.code, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.equal(out.decision, "continue");
    assert.match(out.reason, /cli delivered/);
    const after = inboxGet(ev.id);
    assert.ok(after.deliveredAt, "deliveredAt set after the CLI stdout write succeeded");
    assert.equal(after.deliveredVia, "hook:Stop");
    assert.equal(after.deliveryClaimId, undefined);
  });
});

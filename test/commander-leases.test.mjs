import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  acquireLease,
  doubaoViewLeaseKeys,
  findDoubaoViewLease,
  isLeasedByOther,
  listActiveLeases,
  releaseByJobKey,
  releaseLease,
  renewLeasesByJobKey,
  resolveLeasesPath,
  viewOperationLockName,
  withOperationLock,
} from "../adapters/commander-leases.mjs";
import {
  createGeminiWebAdapter,
  extractGeminiChatId,
  pickGeminiTarget,
} from "../adapters/gemini-web.mjs";
import { createWakeManager, isForeignSessionSnapshot } from "../adapters/antigravity-wake.mjs";
import { createDoubaoAdapter, DOUBAO_VIEW_LOCK_NAMESPACE } from "../adapters/doubao.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptsDir = path.join(root, "scripts");

function withTempLeaseEnv(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const leasesFile = path.join(dir, "leases.json");
  const jobsFile = path.join(dir, "jobs.json");
  const inboxFile = path.join(dir, "inbox.json");
  const saved = {
    leases: process.env.AGENT_COMMANDER_LEASES,
    jobs: process.env.AGENT_COMMANDER_JOBS,
    inbox: process.env.AGENT_COMMANDER_INBOX,
  };
  process.env.AGENT_COMMANDER_LEASES = leasesFile;
  process.env.AGENT_COMMANDER_JOBS = jobsFile;
  process.env.AGENT_COMMANDER_INBOX = inboxFile;
  return Promise.resolve()
    .then(() => fn({ dir, leasesFile, jobsFile, inboxFile }))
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

test("leases.json: env override, acquire/conflict/release, releaseByJobKey, and expiry cleanup", async () => {
  assert.equal(resolveLeasesPath({ AGENT_COMMANDER_LEASES: "  C:/tmp/custom-leases.json  " }), "C:/tmp/custom-leases.json");
  assert.match(resolveLeasesPath({}), /antigravity-commander[\\/]leases\.json$/);

  await withTempLeaseEnv("acm-leases-", async ({ leasesFile }) => {
    assert.equal(resolveLeasesPath(), leasesFile);
    const lease = acquireLease({
      resourceKey: "gemini-web:tab:T1",
      worker: "gemini-web",
      targetId: "T1",
      sessionId: "chatA",
      conversationId: "conv-1",
      jobKey: "job-1",
    });
    assert.equal(lease.resourceKey, "gemini-web:tab:T1");
    assert.equal(lease.worker, "gemini-web");
    assert.equal(lease.targetId, "T1");
    assert.equal(lease.sessionId, "chatA");
    assert.equal(lease.conversationId, "conv-1");
    assert.equal(lease.jobKey, "job-1");
    assert.equal(typeof lease.acquiredAt, "string");
    assert.equal(typeof lease.expiresAt, "string");
    const ttl = Date.parse(lease.expiresAt) - Date.parse(lease.acquiredAt);
    assert.ok(ttl >= 30 * 60 * 1000 - 50 && ttl <= 30 * 60 * 1000 + 50, `default TTL should be 30m, got ${ttl}`);

    assert.equal(listActiveLeases().length, 1);
    assert.equal(isLeasedByOther("gemini-web:tab:T1", "conv-1"), false);
    assert.equal(isLeasedByOther("gemini-web:tab:T1", "conv-2"), true);
    assert.equal(isLeasedByOther("gemini-web:tab:other", "conv-2"), false);
    assert.equal(
      acquireLease({
        resourceKey: "gemini-web:tab:T1",
        worker: "gemini-web",
        conversationId: "conv-2",
      }),
      null,
      "another conversation must not steal an active lease"
    );
    assert.equal(listActiveLeases()[0].conversationId, "conv-1");

    assert.equal(
      acquireLease({
        resourceKey: "gemini-web:tab:T1",
        worker: "gemini-web",
        targetId: "T1",
        sessionId: "chatA",
        conversationId: "conv-1",
        jobKey: "job-2",
      }),
      null,
      "same conversation must not overwrite an active lease for a different jobKey"
    );
    assert.equal(listActiveLeases()[0].jobKey, "job-1");
    assert.equal(listActiveLeases().length, 1);

    const refreshed = acquireLease({
      resourceKey: "gemini-web:tab:T1",
      worker: "gemini-web",
      targetId: "T1",
      sessionId: "chatA",
      conversationId: "conv-1",
      jobKey: "job-1",
    });
    assert.equal(refreshed.jobKey, "job-1");
    assert.equal(listActiveLeases().length, 1);

    const refreshedWithoutJobKey = acquireLease({
      resourceKey: "gemini-web:tab:T1",
      worker: "gemini-web",
      targetId: "T1",
      sessionId: "chatA",
      conversationId: "conv-1",
    });
    assert.equal(refreshedWithoutJobKey.jobKey, "job-1");
    assert.equal(listActiveLeases().length, 1);

    assert.equal(releaseLease("gemini-web:tab:T1", { conversationId: "conv-2" }), false);
    assert.equal(listActiveLeases().length, 1);
    assert.equal(releaseLease("gemini-web:tab:T1", { conversationId: "conv-1" }), true);
    assert.equal(listActiveLeases().length, 0);

    acquireLease({
      resourceKey: "gemini-web:tab:T2",
      worker: "gemini-web",
      targetId: "T2",
      conversationId: "conv-1",
      jobKey: "job-multi",
    });
    acquireLease({
      resourceKey: "gemini-web:chat:chatB",
      worker: "gemini-web",
      targetId: "T2",
      sessionId: "chatB",
      conversationId: "conv-1",
      jobKey: "job-multi",
    });
    assert.equal(listActiveLeases().length, 2);
    assert.equal(releaseByJobKey("job-multi"), true);
    assert.equal(listActiveLeases().length, 0);

    // Expired leases are pruned automatically when read (and removed on disk).
    const now = Date.now();
    fs.writeFileSync(
      leasesFile,
      JSON.stringify({
        version: 1,
        leases: [
          {
            resourceKey: "gemini-web:tab:EXPIRED",
            worker: "gemini-web",
            conversationId: "conv-old",
            jobKey: "old-job",
            acquiredAt: new Date(now - 120000).toISOString(),
            expiresAt: new Date(now - 1000).toISOString(),
          },
          {
            resourceKey: "gemini-web:tab:ACTIVE",
            worker: "gemini-web",
            conversationId: "conv-live",
            jobKey: "live-job",
            acquiredAt: new Date(now - 1000).toISOString(),
            expiresAt: new Date(now + 60000).toISOString(),
          },
        ],
      }),
      "utf8"
    );
    const active = listActiveLeases();
    assert.equal(active.length, 1);
    assert.equal(active[0].resourceKey, "gemini-web:tab:ACTIVE");
    assert.equal(isLeasedByOther("gemini-web:tab:EXPIRED", "conv-2"), false);
    const onDisk = JSON.parse(fs.readFileSync(leasesFile, "utf8"));
    assert.equal(onDisk.leases.length, 1);
    assert.equal(onDisk.leases[0].resourceKey, "gemini-web:tab:ACTIVE");
  });
});

test("withOperationLock serializes concurrent operations, releases on error, and recovers stale locks", async () => {
  await withTempLeaseEnv("acm-oplock-", async ({ dir }) => {
    let active = 0;
    let maxActive = 0;
    const order = [];
    const results = await Promise.all(
      [0, 1, 2, 3].map((i) =>
        withOperationLock(
          "doubao-ui",
          async () => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            await new Promise((resolve) => setTimeout(resolve, 20));
            order.push(i);
            active -= 1;
            return i;
          },
          { pollMs: 5, timeoutMs: 2000 }
        )
      )
    );
    assert.deepEqual(results, [0, 1, 2, 3]);
    assert.equal(maxActive, 1);
    assert.equal(order.length, 4);
    const lockFile = path.join(dir, ".doubao-ui.op.lock");
    assert.equal(fs.existsSync(lockFile), false, "lock file cleaned after release");

    await assert.rejects(
      () =>
        withOperationLock(
          "doubao-ui",
          async () => {
            throw new Error("boom");
          },
          { pollMs: 5, timeoutMs: 2000 }
        ),
      /boom/
    );
    assert.equal(fs.existsSync(lockFile), false);
    const afterError = await withOperationLock("doubao-ui", async () => "ok", {
      pollMs: 5,
      timeoutMs: 2000,
    });
    assert.equal(afterError, "ok");

    const staleFile = path.join(dir, ".stale.op.lock");
    fs.writeFileSync(staleFile, "stale", "utf8");
    const old = new Date(Date.now() - 100000);
    fs.utimesSync(staleFile, old, old);
    const recovered = await withOperationLock("stale", async () => "recovered", {
      staleMs: 50,
      timeoutMs: 500,
      pollMs: 5,
    });
    assert.equal(recovered, "recovered");
    assert.equal(fs.existsSync(staleFile), false);
  });
});

test("withOperationLock: a live holder past staleMs is not stolen and the waiter times out cleanly", async () => {
  await withTempLeaseEnv("acm-oplock-live-", async ({ dir }) => {
    const lockFile = path.join(dir, ".live.op.lock");
    let signalStarted;
    const started = new Promise((resolve) => {
      signalStarted = resolve;
    });
    let releaseHolder;
    const gate = new Promise((resolve) => {
      releaseHolder = resolve;
    });
    const holder = withOperationLock(
      "live",
      async () => {
        signalStarted();
        await gate;
        return "holder-finished";
      },
      { staleMs: 50, timeoutMs: 2000, pollMs: 5 }
    );
    await started;
    const before = JSON.parse(fs.readFileSync(lockFile, "utf8"));
    assert.equal(typeof before.token, "string");
    assert.ok(before.token.length >= 16);
    assert.equal(before.name, "live");
    assert.equal(before.pid, process.pid);
    assert.equal(typeof before.acquiredAt, "string");
    assert.ok(Number.isFinite(Date.parse(before.acquiredAt)));

    await new Promise((resolve) => setTimeout(resolve, 200));
    await assert.rejects(
      () =>
        withOperationLock("live", async () => "must-not-run", {
          staleMs: 50,
          timeoutMs: 40,
          pollMs: 5,
        }),
      (err) => err && err.code === "OPERATION_LOCK_TIMEOUT" && /live/.test(err.message)
    );

    assert.equal(fs.existsSync(lockFile), true, "live lock must survive a waiter timeout");
    const during = JSON.parse(fs.readFileSync(lockFile, "utf8"));
    assert.equal(during.token, before.token, "live lock token must be unchanged");
    assert.equal(fs.existsSync(`${lockFile}.reclaim`), false, "reclaim mutex is released");

    releaseHolder();
    assert.equal(await holder, "holder-finished");
    assert.equal(fs.existsSync(lockFile), false, "owner releases its lock in finally");

    const next = await withOperationLock("live", async () => "next", {
      staleMs: 50,
      timeoutMs: 500,
      pollMs: 5,
    });
    assert.equal(next, "next");
    assert.equal(fs.existsSync(lockFile), false);
  });
});

test("withOperationLock: heartbeat keeps refreshing mtime during a long hold", async () => {
  await withTempLeaseEnv("acm-oplock-heartbeat-", async ({ dir }) => {
    const lockFile = path.join(dir, ".heartbeat.op.lock");
    let signalStarted;
    const started = new Promise((resolve) => {
      signalStarted = resolve;
    });
    let releaseHolder;
    const gate = new Promise((resolve) => {
      releaseHolder = resolve;
    });
    const holder = withOperationLock(
      "heartbeat",
      async () => {
        signalStarted();
        await gate;
        return "long-hold-done";
      },
      { staleMs: 60, timeoutMs: 2000, pollMs: 5 }
    );
    await started;
    const first = fs.statSync(lockFile).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 200));
    const second = fs.statSync(lockFile).mtimeMs;
    assert.ok(second > first, `heartbeat should advance mtime (${first} -> ${second})`);
    assert.ok(Date.now() - second < 150, "mtime was refreshed recently");
    assert.equal(JSON.parse(fs.readFileSync(lockFile, "utf8")).pid, process.pid);
    releaseHolder();
    assert.equal(await holder, "long-hold-done");
    assert.equal(fs.existsSync(lockFile), false);
  });
});

test("withOperationLock: release leaves a lock alone when its token was replaced", async () => {
  await withTempLeaseEnv("acm-oplock-replaced-", async ({ dir }) => {
    const lockFile = path.join(dir, ".replaced.op.lock");
    let signalStarted;
    const started = new Promise((resolve) => {
      signalStarted = resolve;
    });
    let releaseHolder;
    const gate = new Promise((resolve) => {
      releaseHolder = resolve;
    });
    let originalToken = null;
    const holder = withOperationLock(
      "replaced",
      async () => {
        originalToken = JSON.parse(fs.readFileSync(lockFile, "utf8")).token;
        signalStarted();
        await gate;
        return "owner-done";
      },
      { staleMs: 500, timeoutMs: 2000, pollMs: 5 }
    );
    await started;
    assert.equal(typeof originalToken, "string");
    const replacement = {
      token: "another-owner-token",
      name: "replaced",
      pid: process.pid,
      acquiredAt: new Date().toISOString(),
    };
    fs.writeFileSync(lockFile, JSON.stringify(replacement), "utf8");
    releaseHolder();
    assert.equal(await holder, "owner-done");
    assert.equal(fs.existsSync(lockFile), true, "replaced lock must not be unlinked by the old owner");
    const onDisk = JSON.parse(fs.readFileSync(lockFile, "utf8"));
    assert.equal(onDisk.token, "another-owner-token");
    assert.notEqual(onDisk.token, originalToken);
  });
});

test("locks: stale JSON locks from dead pids are reclaimed (operation and state locks)", async () => {
  await withTempLeaseEnv("acm-locks-deadpid-", async ({ dir, leasesFile }) => {
    const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    const deadPid = exited.pid;
    assert.ok(Number.isInteger(deadPid) && deadPid > 0, "child pid captured");
    assert.throws(() => process.kill(deadPid, 0), "spawned helper should have exited");
    const old = new Date(Date.now() - 10000);

    const opLock = path.join(dir, ".deadpid.op.lock");
    fs.writeFileSync(
      opLock,
      JSON.stringify({
        token: "dead-op-token",
        name: "deadpid",
        pid: deadPid,
        acquiredAt: new Date().toISOString(),
      }),
      "utf8"
    );
    fs.utimesSync(opLock, old, old);
    const result = await withOperationLock(
      "deadpid",
      async () => {
        const active = JSON.parse(fs.readFileSync(opLock, "utf8"));
        assert.notEqual(active.token, "dead-op-token");
        assert.equal(active.pid, process.pid);
        return "reclaimed-op";
      },
      { staleMs: 50, timeoutMs: 500, pollMs: 5 }
    );
    assert.equal(result, "reclaimed-op");
    assert.equal(fs.existsSync(opLock), false);

    const stateLock = `${leasesFile}.lock`;
    fs.writeFileSync(
      stateLock,
      JSON.stringify({
        token: "dead-state-token",
        name: "leases-state",
        pid: deadPid,
        acquiredAt: new Date().toISOString(),
      }),
      "utf8"
    );
    fs.utimesSync(stateLock, old, old);
    assert.deepEqual(listActiveLeases(), [], "state lock from a dead pid is reclaimed");
    assert.equal(fs.existsSync(stateLock), false, "state lock released after the operation");
  });
});

test("renewLeasesByJobKey extends only matching active leases and records renewal timestamps", async () => {
  await withTempLeaseEnv("acm-leases-renew-", async () => {
    const t0 = Date.parse("2026-01-01T00:00:00.000Z");
    const base = { worker: "gemini-web", conversationId: "conv-1" };
    acquireLease({ ...base, resourceKey: "gemini-web:tab:A", jobKey: "job-renew" }, { now: t0, ttlMs: 1000 });
    acquireLease({ ...base, resourceKey: "gemini-web:chat:A", jobKey: "job-renew" }, { now: t0, ttlMs: 1000 });
    acquireLease({ ...base, resourceKey: "gemini-web:tab:B", jobKey: "job-other" }, { now: t0, ttlMs: 1000 });

    const t1 = t0 + 500;
    const renewedCount = renewLeasesByJobKey("job-renew", { now: t1, ttlMs: 60000 });
    assert.equal(renewedCount, 2);

    const active = listActiveLeases({ now: () => t1 + 1 });
    const renewed = active.filter((lease) => lease.jobKey === "job-renew");
    assert.equal(renewed.length, 2);
    for (const lease of renewed) {
      assert.equal(Date.parse(lease.expiresAt), t1 + 60000);
      assert.equal(lease.renewedAt, new Date(t1).toISOString());
      assert.equal(lease.heartbeatAt, new Date(t1).toISOString());
    }
    const other = active.find((lease) => lease.jobKey === "job-other");
    assert.equal(Date.parse(other.expiresAt), t0 + 1000, "other jobKey must not be renewed");
    assert.equal(other.renewedAt, undefined);
    assert.equal(other.heartbeatAt, undefined);

    // Default TTL stays 30 minutes and opts.now may be a function.
    assert.equal(renewLeasesByJobKey("job-other", { now: () => t1 + 100 }), 1);
    const otherAfter = listActiveLeases({ now: t1 + 101 }).find((lease) => lease.jobKey === "job-other");
    assert.equal(Date.parse(otherAfter.expiresAt), t1 + 100 + 30 * 60 * 1000);
    assert.equal(renewLeasesByJobKey("job-unknown", { now: t1 }), 0);
    assert.equal(renewLeasesByJobKey("", { now: t1 }), 0);

    // Expired leases are never revived by a later renewal.
    const expiredBase = { ...base, resourceKey: "gemini-web:tab:EXP", jobKey: "job-expired" };
    acquireLease(expiredBase, { now: t0, ttlMs: 100 });
    assert.equal(renewLeasesByJobKey("job-expired", { now: t0 + 500, ttlMs: 60000 }), 0);
    assert.equal(
      listActiveLeases({ now: t0 + 501 }).some((lease) => lease.jobKey === "job-expired"),
      false
    );

    // Renewing far in the future prunes the previously renewed leases as expired.
    const farFuture = t1 + 100 + 30 * 60 * 1000 + 1;
    assert.equal(renewLeasesByJobKey("job-renew", { now: farFuture, ttlMs: 60000 }), 0);
    assert.deepEqual(listActiveLeases({ now: farFuture }), []);
  });
});

test("leases.json: corrupt or structurally invalid state is backed up and rejected, never overwritten", async () => {
  await withTempLeaseEnv("acm-leases-corrupt-", async ({ dir, leasesFile }) => {
    const backupNames = () =>
      fs.readdirSync(dir).filter((name) => /^leases\.json\.corrupt-\d+-[0-9a-f]+\.bak$/.test(name));

    const invalidJson = "{ this is not valid json";
    fs.writeFileSync(leasesFile, invalidJson, "utf8");
    assert.throws(
      () => listActiveLeases(),
      (err) => err && err.code === "STATE_CORRUPT" && /invalid JSON|corrupt/i.test(err.message)
    );
    let backups = backupNames();
    assert.equal(backups.length, 1);
    assert.equal(fs.readFileSync(path.join(dir, backups[0]), "utf8"), invalidJson);
    assert.equal(fs.readFileSync(leasesFile, "utf8"), invalidJson, "corrupt file must not be overwritten");

    assert.throws(
      () =>
        acquireLease({
          resourceKey: "gemini-web:tab:NEW",
          worker: "gemini-web",
          conversationId: "conv-1",
          jobKey: "job-new",
        }),
      (err) => err && err.code === "STATE_CORRUPT"
    );
    assert.equal(fs.readFileSync(leasesFile, "utf8"), invalidJson, "failed acquire must not overwrite corrupt state");
    assert.equal(backupNames().length, 2, "every corrupt read preserves a backup");
    assert.equal(fs.existsSync(`${leasesFile}.lock`), false, "state lock released after STATE_CORRUPT");

    const badShape = JSON.stringify({ version: 1, leases: "not-an-array" });
    fs.writeFileSync(leasesFile, badShape, "utf8");
    assert.throws(
      () => listActiveLeases(),
      (err) => err && err.code === "STATE_CORRUPT" && /structure|leases array|corrupt/i.test(err.message)
    );
    assert.equal(fs.readFileSync(leasesFile, "utf8"), badShape);
    const latest = backupNames().at(-1);
    assert.equal(fs.readFileSync(path.join(dir, latest), "utf8"), badShape);

    // Once repaired (or removed), the state file works normally again.
    fs.writeFileSync(leasesFile, JSON.stringify({ version: 1, leases: [] }), "utf8");
    assert.deepEqual(listActiveLeases(), []);
    const lease = acquireLease({
      resourceKey: "gemini-web:tab:NEW",
      worker: "gemini-web",
      conversationId: "conv-1",
      jobKey: "job-new",
    });
    assert.equal(lease.resourceKey, "gemini-web:tab:NEW");
    assert.equal(listActiveLeases().length, 1);
  });
});

test("leases.json: rename failure is retried then thrown, never falling back to an in-place write", async () => {
  await withTempLeaseEnv("acm-leases-rename-", async ({ dir, leasesFile }) => {
    const original =
      `${JSON.stringify(
        {
          version: 1,
          leases: [
            {
              resourceKey: "gemini-web:tab:OLD",
              worker: "gemini-web",
              conversationId: "conv-old",
              jobKey: "job-old",
              acquiredAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 600000).toISOString(),
            },
          ],
        },
        null,
        2
      )}\n`;
    fs.writeFileSync(leasesFile, original, "utf8");
    const realRenameSync = fs.renameSync;
    let renameAttempts = 0;
    fs.renameSync = function patchedRenameSync(from, to) {
      if (String(to) === leasesFile) {
        renameAttempts += 1;
        const err = new Error("EPERM: simulated rename denial");
        err.code = "EPERM";
        throw err;
      }
      return realRenameSync.call(fs, from, to);
    };
    try {
      assert.throws(
        () =>
          acquireLease({
            resourceKey: "gemini-web:tab:NEW",
            worker: "gemini-web",
            conversationId: "conv-new",
            jobKey: "job-new",
          }),
        (err) =>
          err &&
          err.code === "STATE_WRITE_FAILED" &&
          /EPERM|simulated rename denial/.test(err.message)
      );
    } finally {
      fs.renameSync = realRenameSync;
    }
    assert.equal(renameAttempts, 5, "rename is retried a bounded number of times");
    assert.equal(fs.readFileSync(leasesFile, "utf8"), original, "existing leases.json stays byte-identical");
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")),
      [],
      "temporary file is cleaned up after rename failure"
    );
    assert.equal(fs.existsSync(`${leasesFile}.lock`), false, "state lock released after write failure");

    // With rename restored, the next operation succeeds against the intact state.
    const lease = acquireLease({
      resourceKey: "gemini-web:tab:NEW",
      worker: "gemini-web",
      conversationId: "conv-new",
      jobKey: "job-new",
    });
    assert.equal(lease.resourceKey, "gemini-web:tab:NEW");
    assert.equal(listActiveLeases().length, 2);
  });
});

test("extractGeminiChatId and pickGeminiTarget: explicit session, lease avoidance, all-busy, release switches freely", async () => {
  assert.equal(extractGeminiChatId("https://gemini.google.com/app/abc_123-X"), "abc_123-X");
  assert.equal(extractGeminiChatId("https://gemini.google.com/u/0/app/chat42?x=1"), "chat42");
  assert.equal(extractGeminiChatId("https://gemini.google.com/app/"), null);
  assert.equal(extractGeminiChatId("https://example.com/chat/123"), null);
  assert.equal(extractGeminiChatId(null), null);

  const tabs = [
    { targetId: "t1", title: "Gemini", url: "https://gemini.google.com/app/aaa" },
    { targetId: "t2", title: "Gemini", url: "https://gemini.google.com/u/0/app/bbb" },
    { targetId: "t3", title: "Gemini", url: "https://gemini.google.com/app/" },
  ];

  const explicit = pickGeminiTarget(tabs, { sessionId: "bbb" });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.targetId, "t2");
  assert.equal(explicit.sessionId, "bbb");

  const missing = pickGeminiTarget(tabs, { sessionId: "zzz" });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "session_not_open");
  assert.equal(missing.needsNewTab, true);

  const newChatPick = pickGeminiTarget(tabs, { newChat: true });
  assert.equal(newChatPick.ok, false);
  assert.equal(newChatPick.reason, "new_chat_required");

  await withTempLeaseEnv("acm-gemini-pick-", async () => {
    acquireLease({
      resourceKey: "gemini-web:tab:t2",
      worker: "gemini-web",
      targetId: "t2",
      sessionId: "bbb",
      conversationId: "conv-1",
      jobKey: "job-1",
    });
    const avoided = pickGeminiTarget(tabs, {
      conversationId: "conv-2",
      leases: listActiveLeases(),
    });
    assert.equal(avoided.ok, true);
    assert.notEqual(avoided.targetId, "t2");

    const sameOwner = pickGeminiTarget(tabs, {
      conversationId: "conv-1",
      leases: listActiveLeases(),
    });
    assert.equal(sameOwner.ok, true);

    acquireLease({
      resourceKey: "gemini-web:chat:aaa",
      worker: "gemini-web",
      targetId: "t1",
      sessionId: "aaa",
      conversationId: "conv-1",
      jobKey: "job-1",
    });
    acquireLease({
      resourceKey: "gemini-web:tab:t3",
      worker: "gemini-web",
      targetId: "t3",
      conversationId: "conv-1",
      jobKey: "job-1",
    });
    acquireLease({
      resourceKey: "gemini-web:chat:ccc",
      worker: "gemini-web",
      sessionId: "ccc",
      conversationId: "conv-1",
      jobKey: "job-1",
    });
    const busy = pickGeminiTarget(tabs, {
      conversationId: "conv-2",
      leases: listActiveLeases(),
    });
    assert.equal(busy.ok, false);
    assert.equal(busy.reason, "no_free_gemini_tab");
    const busyExplicit = pickGeminiTarget(tabs, {
      sessionId: "bbb",
      conversationId: "conv-2",
      leases: listActiveLeases(),
    });
    assert.equal(busyExplicit.ok, false);
    assert.equal(busyExplicit.reason, "no_free_gemini_tab");
    const busyNoTab = pickGeminiTarget(tabs, {
      sessionId: "ccc",
      conversationId: "conv-2",
      leases: listActiveLeases(),
    });
    assert.equal(busyNoTab.ok, false);
    assert.equal(busyNoTab.reason, "no_free_gemini_tab");

    assert.equal(releaseByJobKey("job-1"), true);
    const freed = pickGeminiTarget(tabs, {
      sessionId: "bbb",
      conversationId: "conv-2",
      leases: listActiveLeases(),
    });
    assert.equal(freed.ok, true);
    assert.equal(freed.targetId, "t2");
    assert.equal(freed.sessionId, "bbb");
  });
});

function createGeminiFake({ tabs = [] } = {}) {
  let created = 0;
  let generated = 0;
  const targetState = new Map();
  const targets = tabs.map((tab) => {
    const entry = { type: "page", targetId: tab.targetId, url: tab.url, title: tab.title || "Gemini" };
    targetState.set(entry.targetId, { href: entry.url, title: entry.title });
    return entry;
  });
  const createCalls = [];
  const evalCalls = [];
  const cdp = {
    async send(method, params = {}) {
      if (method === "Target.getTargets") return { targetInfos: targets };
      if (method === "Target.createTarget") {
        created += 1;
        const targetId = `new-${created}`;
        const url = params.url;
        const initialUrl = url === "https://gemini.google.com/app" ? "https://gemini.google.com/app/" : url;
        createCalls.push({ url, targetId });
        targets.push({ type: "page", targetId, url: initialUrl, title: "Gemini" });
        targetState.set(targetId, { href: initialUrl, title: "Gemini" });
        return { targetId };
      }
      throw new Error(`unexpected CDP method ${method}`);
    },
    close() {},
  };
  const evalInTarget = async (cdpArg, targetId, expression) => {
    evalCalls.push({ targetId, expression });
    const state = targetState.get(targetId) || { href: "", title: "Gemini" };
    if (String(expression).includes("activate-connector")) {
      return { ok: true, skipped: true, reason: "bridge_button_not_found" };
    }
    if (String(expression).includes("const tb = document.querySelector")) {
      return { ready: true, href: state.href, title: state.title };
    }
    if (String(expression) === "String(location.href || '')") {
      return state.href;
    }
    if (String(expression).includes("responseCountBefore")) {
      let returnedUrl = state.href;
      if (/\/app\/?($|[?#])/.test(state.href)) {
        generated += 1;
        state.href = `https://gemini.google.com/app/gen-${generated}`;
        targetState.set(targetId, state);
      }
      return {
        ok: true,
        sent: true,
        responseCountBefore: 0,
        lastResponseTailBefore: "",
        url: returnedUrl,
      };
    }
    if (String(expression).includes("fetchOfficialQuota")) {
      return {
        state: "idle",
        title: state.title,
        url: state.href,
        sessionId: extractGeminiChatId(state.href),
        textboxReady: true,
        responseCount: 0,
        lastResponseTail: "",
      };
    }
    throw new Error(`unexpected eval expression: ${String(expression).slice(0, 80)}`);
  };
  return { cdp, evalInTarget, createCalls, evalCalls };
}

test("gemini-web adapter: explicit sessionId opens /app/<id>, newChat opens fresh /app and resolves chatId", async () => {
  await withTempLeaseEnv("acm-gemini-adapter-", async () => {
    const fakeStatus = createGeminiFake({ tabs: [] });
    const adapterStatus = createGeminiWebAdapter(scriptsDir, {
      cdp: fakeStatus.cdp,
      evalInTarget: fakeStatus.evalInTarget,
      sleep: async () => {},
    });
    const status = await adapterStatus.status({ sessionId: "perm_123", conversationId: "conv-1" });
    assert.equal(fakeStatus.createCalls.length, 1);
    assert.equal(fakeStatus.createCalls[0].url, "https://gemini.google.com/app/perm_123");
    assert.equal(status.targetId, "new-1");
    assert.equal(status.sessionId, "perm_123");
    adapterStatus.close();

    const fakeSend = createGeminiFake({
      tabs: [
        { targetId: "old-tab", url: "https://gemini.google.com/app/old_chat", title: "旧会话" },
      ],
    });
    const adapter = createGeminiWebAdapter(scriptsDir, {
      cdp: fakeSend.cdp,
      evalInTarget: fakeSend.evalInTarget,
      sleep: async () => {},
    });
    acquireLease({
      resourceKey: "gemini-web:tab:old-tab",
      worker: "gemini-web",
      targetId: "old-tab",
      sessionId: "old_chat",
      conversationId: "conv-1",
      jobKey: "old-job",
    });
    const sent = await adapter.send({
      prompt: "hello",
      newChat: true,
      conversationId: "conv-1",
      jobKey: "job-new",
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.sent, true);
    assert.equal(fakeSend.createCalls.length, 1);
    assert.equal(fakeSend.createCalls[0].url, "https://gemini.google.com/app");
    assert.equal(sent.targetId, "new-1");
    assert.match(sent.sessionId, /^gen-\d+$/);
    const leases = listActiveLeases();
    assert.equal(leases.some((lease) => lease.resourceKey === "gemini-web:tab:new-1" && lease.jobKey === "job-new" && lease.conversationId === "conv-1"), true);
    assert.equal(leases.some((lease) => lease.resourceKey === `gemini-web:chat:${sent.sessionId}` && lease.jobKey === "job-new"), true);
    // P0-2: an explicit switch only releases leases of the current jobKey.
    // Another active jobKey's lease (old-job) must never be swept by owner.
    assert.equal(
      leases.some(
        (lease) =>
          lease.resourceKey === "gemini-web:tab:old-tab" &&
          lease.jobKey === "old-job" &&
          lease.conversationId === "conv-1"
      ),
      true,
      "explicit switch keeps another active jobKey's lease intact"
    );
    adapter.close();
  });
});

test("gemini-web adapter: all tabs busy returns no_free_gemini_tab, autoOpenTab opens a free /app tab", async () => {
  await withTempLeaseEnv("acm-gemini-busy-", async () => {
    const fake = createGeminiFake({
      tabs: [
        { targetId: "t1", url: "https://gemini.google.com/app/chat-1", title: "Gemini" },
        { targetId: "t2", url: "https://gemini.google.com/app/chat-2", title: "Gemini" },
      ],
    });
    const adapter = createGeminiWebAdapter(scriptsDir, {
      cdp: fake.cdp,
      evalInTarget: fake.evalInTarget,
      sleep: async () => {},
    });
    acquireLease({
      resourceKey: "gemini-web:tab:t1",
      worker: "gemini-web",
      targetId: "t1",
      sessionId: "chat-1",
      conversationId: "other-boss",
      jobKey: "other-job-1",
    });
    acquireLease({
      resourceKey: "gemini-web:tab:t2",
      worker: "gemini-web",
      targetId: "t2",
      sessionId: "chat-2",
      conversationId: "other-boss",
      jobKey: "other-job-1",
    });
    const busy = await adapter.send({ prompt: "hello", conversationId: "my-conv" });
    assert.equal(busy.ok, false);
    assert.equal(busy.reason, "no_free_gemini_tab");
    assert.equal(fake.createCalls.length, 0);

    const opened = await adapter.send({
      prompt: "hello",
      conversationId: "my-conv",
      autoOpenTab: true,
      jobKey: "job-auto",
    });
    assert.equal(opened.ok, true);
    assert.equal(fake.createCalls.length, 1);
    assert.equal(fake.createCalls[0].url, "https://gemini.google.com/app");
    assert.equal(opened.targetId, "new-1");
    assert.equal(listActiveLeases().some((lease) => lease.jobKey === "job-auto" && lease.conversationId === "my-conv"), true);
    adapter.close();
  });
});

test("gemini-web v1.6.5: default dispatch avoids the same supervisor's own active jobKey tab", async () => {
  await withTempLeaseEnv("acm-gemini-own-busy-", async () => {
    const tabs = [
      { targetId: "tab-a", url: "https://gemini.google.com/app/chat-a", title: "Gemini" },
      { targetId: "tab-b", url: "https://gemini.google.com/app/chat-b", title: "Gemini" },
    ];
    acquireLease({
      resourceKey: "gemini-web:tab:tab-a",
      worker: "gemini-web",
      targetId: "tab-a",
      sessionId: "chat-a",
      conversationId: "conv-1",
      jobKey: "job-1",
    });
    acquireLease({
      resourceKey: "gemini-web:chat:chat-a",
      worker: "gemini-web",
      targetId: "tab-a",
      sessionId: "chat-a",
      conversationId: "conv-1",
      jobKey: "job-1",
    });

    const picked = pickGeminiTarget(tabs, {
      conversationId: "conv-1",
      leases: listActiveLeases(),
    });
    assert.equal(picked.ok, true);
    assert.equal(picked.targetId, "tab-b");
    assert.equal(picked.sessionId, "chat-b");

    const fake = createGeminiFake({ tabs });
    const adapter = createGeminiWebAdapter(scriptsDir, {
      cdp: fake.cdp,
      evalInTarget: fake.evalInTarget,
      sleep: async () => {},
    });
    const sent = await adapter.send({
      prompt: "second task",
      conversationId: "conv-1",
      jobKey: "job-2",
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.targetId, "tab-b");
    assert.equal(sent.sessionId, "chat-b");
    const leases = listActiveLeases();
    assert.equal(
      leases.some(
        (lease) =>
          lease.resourceKey === "gemini-web:tab:tab-b" &&
          lease.jobKey === "job-2" &&
          lease.conversationId === "conv-1"
      ),
      true
    );
    assert.equal(
      leases.some(
        (lease) =>
          lease.resourceKey === "gemini-web:tab:tab-a" &&
          lease.jobKey === "job-1" &&
          lease.conversationId === "conv-1"
      ),
      true,
      "first job's lease stays intact"
    );
    adapter.close();
  });
});

test("gemini-web v1.6.5: only own leased tab returns no_free_gemini_tab and autoOpenTab opens /app", async () => {
  await withTempLeaseEnv("acm-gemini-own-only-", async () => {
    const tabs = [
      { targetId: "tab-a", url: "https://gemini.google.com/app/chat-a", title: "Gemini" },
    ];
    acquireLease({
      resourceKey: "gemini-web:tab:tab-a",
      worker: "gemini-web",
      targetId: "tab-a",
      sessionId: "chat-a",
      conversationId: "conv-1",
      jobKey: "job-1",
    });
    acquireLease({
      resourceKey: "gemini-web:chat:chat-a",
      worker: "gemini-web",
      targetId: "tab-a",
      sessionId: "chat-a",
      conversationId: "conv-1",
      jobKey: "job-1",
    });

    const picked = pickGeminiTarget(tabs, {
      conversationId: "conv-1",
      leases: listActiveLeases(),
    });
    assert.equal(picked.ok, false);
    assert.equal(picked.reason, "no_free_gemini_tab");

    const fake = createGeminiFake({ tabs });
    const adapter = createGeminiWebAdapter(scriptsDir, {
      cdp: fake.cdp,
      evalInTarget: fake.evalInTarget,
      sleep: async () => {},
    });
    const busy = await adapter.send({
      prompt: "second task",
      conversationId: "conv-1",
      jobKey: "job-2",
    });
    assert.equal(busy.ok, false);
    assert.equal(busy.reason, "no_free_gemini_tab");
    assert.equal(fake.createCalls.length, 0);

    const opened = await adapter.send({
      prompt: "second task",
      conversationId: "conv-1",
      jobKey: "job-2",
      autoOpenTab: true,
    });
    assert.equal(opened.ok, true);
    assert.equal(fake.createCalls.length, 1);
    assert.equal(fake.createCalls[0].url, "https://gemini.google.com/app");
    assert.equal(opened.targetId, "new-1");
    const leases = listActiveLeases();
    assert.equal(
      leases.some(
        (lease) => lease.resourceKey === "gemini-web:tab:new-1" && lease.jobKey === "job-2"
      ),
      true
    );
    assert.equal(
      leases.some(
        (lease) => lease.resourceKey === "gemini-web:tab:tab-a" && lease.jobKey === "job-1"
      ),
      true
    );
    adapter.close();
  });
});

test("gemini-web v1.6.5: explicit sessionId/targetId is rejected as busy while another jobKey holds an active lease", async () => {
  await withTempLeaseEnv("acm-gemini-explicit-own-", async () => {
    const tabs = [
      { targetId: "tab-a", url: "https://gemini.google.com/app/chat-a", title: "Gemini" },
      { targetId: "tab-b", url: "https://gemini.google.com/app/chat-b", title: "Gemini" },
    ];
    acquireLease({
      resourceKey: "gemini-web:tab:tab-a",
      worker: "gemini-web",
      targetId: "tab-a",
      sessionId: "chat-a",
      conversationId: "conv-1",
      jobKey: "job-1",
    });
    acquireLease({
      resourceKey: "gemini-web:chat:chat-a",
      worker: "gemini-web",
      targetId: "tab-a",
      sessionId: "chat-a",
      conversationId: "conv-1",
      jobKey: "job-1",
    });

    const bySession = pickGeminiTarget(tabs, {
      sessionId: "chat-a",
      conversationId: "conv-1",
      leases: listActiveLeases(),
    });
    assert.equal(bySession.ok, true);
    assert.equal(bySession.targetId, "tab-a");
    const byTarget = pickGeminiTarget(tabs, {
      targetId: "tab-a",
      conversationId: "conv-1",
      leases: listActiveLeases(),
    });
    assert.equal(byTarget.ok, true);
    assert.equal(byTarget.targetId, "tab-a");

    const fake = createGeminiFake({ tabs });
    const adapter = createGeminiWebAdapter(scriptsDir, {
      cdp: fake.cdp,
      evalInTarget: fake.evalInTarget,
      sleep: async () => {},
    });
    const sentByTarget = await adapter.send({
      prompt: "continue via targetId",
      targetId: "tab-a",
      conversationId: "conv-1",
      jobKey: "job-2",
    });
    // P0-2: the tab still has an active lease for job-1; a second jobKey of
    // the same supervisor must be rejected as busy instead of sweeping it.
    assert.equal(sentByTarget.ok, false);
    assert.equal(sentByTarget.reason, "no_free_gemini_tab");
    assert.equal(sentByTarget.busy, true);
    let activeLeases = listActiveLeases();
    assert.equal(activeLeases.length, 2);
    assert.equal(
      activeLeases.every((lease) => lease.jobKey === "job-1" && lease.conversationId === "conv-1"),
      true,
      "job-1's tab/chat leases stay active after the rejected send"
    );
    assert.equal(fake.evalCalls.length, 0, "rejected send must not touch the page");

    const sentBySession = await adapter.send({
      prompt: "continue via sessionId",
      sessionId: "chat-a",
      conversationId: "conv-1",
      jobKey: "job-3",
    });
    assert.equal(sentBySession.ok, false);
    assert.equal(sentBySession.reason, "no_free_gemini_tab");
    assert.equal(sentBySession.busy, true);
    activeLeases = listActiveLeases();
    assert.equal(activeLeases.length, 2);
    assert.equal(
      activeLeases.every((lease) => lease.jobKey === "job-1"),
      true,
      "a rejected sessionId send must not rewrite or drop job-1's leases"
    );
    assert.equal(fake.evalCalls.length, 0, "rejected send must not touch the page");
    adapter.close();
  });
});

test("gemini-web v1.6.5: releasing the active lease makes the tab selectable again", async () => {
  await withTempLeaseEnv("acm-gemini-own-release-", async () => {
    const tabs = [
      { targetId: "tab-a", url: "https://gemini.google.com/app/chat-a", title: "Gemini" },
      { targetId: "tab-b", url: "https://gemini.google.com/app/chat-b", title: "Gemini" },
    ];
    acquireLease({
      resourceKey: "gemini-web:tab:tab-a",
      worker: "gemini-web",
      targetId: "tab-a",
      sessionId: "chat-a",
      conversationId: "conv-1",
      jobKey: "job-1",
    });
    acquireLease({
      resourceKey: "gemini-web:chat:chat-a",
      worker: "gemini-web",
      targetId: "tab-a",
      sessionId: "chat-a",
      conversationId: "conv-1",
      jobKey: "job-1",
    });
    const busyPick = pickGeminiTarget(tabs, {
      conversationId: "conv-1",
      leases: listActiveLeases(),
    });
    assert.equal(busyPick.ok, true);
    assert.equal(busyPick.targetId, "tab-b");

    assert.equal(releaseByJobKey("job-1"), true);
    const reused = pickGeminiTarget(tabs, {
      conversationId: "conv-1",
      leases: listActiveLeases(),
    });
    assert.equal(reused.ok, true);
    assert.equal(reused.targetId, "tab-a");
    assert.equal(reused.sessionId, "chat-a");

    const fake = createGeminiFake({ tabs });
    const adapter = createGeminiWebAdapter(scriptsDir, {
      cdp: fake.cdp,
      evalInTarget: fake.evalInTarget,
      sleep: async () => {},
    });
    const sent = await adapter.send({
      prompt: "reuse tab-a",
      conversationId: "conv-1",
      jobKey: "job-2",
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.targetId, "tab-a");
    assert.equal(sent.sessionId, "chat-a");
    adapter.close();
  });
});

test("doubao adapter wraps control/send DOM operations with a per-view operation lock", async () => {
  const lockCalls = [];
  const cdp = {
    async send(method) {
      if (method === "Target.getTargets") {
        return {
          targetInfos: [
            { type: "page", targetId: "chat", url: "chrome://doubao-chat/chat/123", title: "豆包" },
          ],
        };
      }
      throw new Error(`unexpected CDP method ${method}`);
    },
    close() {},
  };
  const readScript = (filePath) => {
    const base = path.basename(filePath);
    if (base === "doubao_control.js") return "__CTRL__";
    if (base === "send_doubao_prompt.js") return "__SEND__";
    if (base === "check_doubao_status.js") return "__STATUS__";
    return `__${base}__`;
  };
  const evalInTarget = async (cdpArg, targetId, expression) => {
    if (expression.includes("__CTRL__")) {
      if (expression.includes('"workspaces"')) return { ok: true, workspaces: [] };
      return {
        ok: true,
        ready: true,
        sessionId: "123",
        url: "chrome://doubao-chat/chat/123",
        editorReady: true,
      };
    }
    if (expression.includes("__SEND__")) {
      return {
        ok: true,
        sent: true,
        responseCountBefore: 0,
        lastResponseTailBefore: "",
        sessionId: "123",
        url: "chrome://doubao-chat/chat/123",
      };
    }
    if (expression.includes("__STATUS__")) {
      // A view is dispatchable only when the status probe reports a usable
      // editor, so the health probe must carry these flags.
      return {
        ok: true,
        state: "idle",
        sessionId: "123",
        responseCount: 0,
        lastResponseTail: "",
        textboxReady: true,
        editorEditable: true,
      };
    }
    return { ok: true, ready: true, editorReady: true, sessionId: "123" };
  };
  const adapter = createDoubaoAdapter(scriptsDir, {
    cdp,
    evalInTarget,
    readScript,
    withOperationLock: async (name, fn) => {
      lockCalls.push(name);
      return await fn();
    },
  });
  // The lock is scoped to the view (targetId), not to the whole doubao worker:
  // two views must never serialize behind each other.
  const viewLock = "doubao-view:chat";
  assert.equal(viewLock, viewOperationLockName(DOUBAO_VIEW_LOCK_NAMESPACE, "chat"));
  const ws = await adapter.control({ action: "workspaces" });
  assert.equal(ws.ok, true);
  const sent = await adapter.send({ prompt: "hello", sessionId: "123" });
  assert.equal(sent.ok, true);
  assert.deepEqual(lockCalls, [viewLock, viewLock]);
  // tabs/views is read-only and must not take the per-view operation lock.
  const tabs = await adapter.control({ action: "tabs" });
  assert.equal(tabs.ok, true);
  const views = await adapter.control({ action: "views" });
  assert.equal(views.ok, true);
  assert.deepEqual(lockCalls, [viewLock, viewLock]);
  adapter.close();
});

function makeWakeHarness() {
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
    inboxConsume: (id) => {
      const ev = events.find((item) => item.id === id);
      if (ev && !ev.consumedAt) ev.consumedAt = new Date().toISOString();
    },
    inboxFormat: () => "notice",
    workerProfile: () => ({ label: "豆包", short: "豆包", role: "画图" }),
    loadConfig: () => ({
      wake: {},
      workers: { geminiWeb: {} },
      api: { roles: { judge: { enabled: false, autoGate: false, maxAutoRetries: 0 } } },
    }),
    jobsUpsert: (record) => {
      const prev = jobs.get(record.key) || {};
      const saved = { ...prev, ...record };
      jobs.set(record.key, saved);
      return saved;
    },
    jobsMark: (key, patch) => {
      const current = jobs.get(key) || { key };
      const next = { ...current, ...patch };
      jobs.set(key, next);
      return next;
    },
    jobsPending: () => Array.from(jobs.values()).filter((job) => job.state === "pending"),
    jobsList: () => Array.from(jobs.values()),
    traceAppend: () => {},
    log: () => {},
    // Lease heartbeats are exercised in the dedicated leases tests; keep the
    // wake harness from mixing its fake `now` (starts at 0) into real leases.
    renewLeasesByJobKey: () => 0,
  });
  async function runNextTimer() {
    const timer = timers.find((item) => !item.cleared);
    if (!timer) return false;
    timer.cleared = true;
    await timer.fn();
    return true;
  }
  return { mgr, events, jobs, runNextTimer, advance(ms) { nowMs += ms; } };
}

test("doubao wake monitor skips snapshots from another supervisor's session (no false completion / notification)", async () => {
  await withTempLeaseEnv("acm-wake-foreign-", async () => {
    assert.equal(isForeignSessionSnapshot("chat-A", { sessionId: "chat-B" }), true);
    assert.equal(isForeignSessionSnapshot("chat-A", { sessionId: "chat-A" }), false);
    // With a bound session a null/empty snapshot is foreign: it belongs to a
    // different tab/session view (e.g. Doubao opened on /chat/) and must not
    // be mistaken for the bound job finishing.
    assert.equal(isForeignSessionSnapshot("chat-A", { sessionId: null }), true);
    assert.equal(isForeignSessionSnapshot("", { sessionId: "chat-B" }), false);

    const h = makeWakeHarness();
    acquireLease({
      resourceKey: "doubao:session:chat-A",
      worker: "doubao",
      targetId: "T1",
      sessionId: "chat-A",
      conversationId: "conv-A",
      jobKey: "doubao:web:k1",
    });
    const sequence = [
      { state: "running", sessionId: "chat-A", responseCount: 1, lastResponseTail: "old" },
      { state: "idle", sessionId: "chat-B", responseCount: 5, lastResponseTail: "other boss answer" },
      { state: "idle", sessionId: "chat-A", responseCount: 2, lastResponseTail: "A final answer" },
    ];
    let idx = 0;
    const armed = h.mgr.arm({
      key: "doubao:web:k1",
      worker: "doubao",
      kind: "web",
      targetId: "T1",
      sessionId: "chat-A",
      baseline: { responseCount: 1, lastResponseTail: "old" },
      conversationId: "conv-A",
      transport: { ok: true },
      pollMs: 250,
      firstDelayMs: 250,
      wakeDelayMs: 0,
      idleGiveUpMs: 1000,
      maxWaitMs: 100000,
      poll: async () => sequence[Math.min(idx++, sequence.length - 1)],
    });
    assert.equal(armed.armed, true);
    assert.equal(listActiveLeases().length, 1);

    await h.runNextTimer();
    assert.equal(h.mgr.get("doubao:web:k1").done, false);

    // Foreign session snapshot: must be ignored, no completion, no inbox event.
    await h.runNextTimer();
    assert.equal(h.mgr.get("doubao:web:k1").done, false);
    assert.equal(h.mgr.get("doubao:web:k1").detected, false);
    assert.equal(h.events.length, 0);
    assert.equal(h.jobs.get("doubao:web:k1").state, "pending");
    assert.equal(listActiveLeases().length, 1, "lease stays active while job is still running");

    // Back on the bound session: real completion finalized and lease released.
    await h.runNextTimer();
    const view = h.mgr.get("doubao:web:k1");
    assert.equal(view.done, true);
    assert.equal(view.detected, true);
    assert.equal(h.events.length, 1);
    assert.equal(h.events[0].preview, "A final answer");
    assert.equal(h.jobs.get("doubao:web:k1").state, "done");
    assert.equal(listActiveLeases().length, 0, "finalize releases the runtime lease");
    h.mgr.close();
  });
});

test("wake observe releases only the matching supervisor's lease; other session monitors stay pending", async () => {
  await withTempLeaseEnv("acm-wake-observe-", async () => {
    const h = makeWakeHarness();
    acquireLease({
      resourceKey: "doubao:session:chat-A",
      worker: "doubao",
      targetId: "T1",
      sessionId: "chat-A",
      conversationId: "conv-A",
      jobKey: "doubao:web:A",
    });
    acquireLease({
      resourceKey: "doubao:session:chat-B",
      worker: "doubao",
      targetId: "T1",
      sessionId: "chat-B",
      conversationId: "conv-B",
      jobKey: "doubao:web:B",
    });
    for (const [key, sessionId, conversationId] of [
      ["doubao:web:A", "chat-A", "conv-A"],
      ["doubao:web:B", "chat-B", "conv-B"],
    ]) {
      const res = h.mgr.arm({
        key,
        worker: "doubao",
        kind: "web",
        targetId: "T1",
        sessionId,
        baseline: { responseCount: 0, lastResponseTail: "" },
        conversationId,
        transport: { ok: true },
        pollMs: 100000,
        firstDelayMs: 100000,
        maxWaitMs: 1000000,
        poll: async () => ({ state: "running", sessionId, responseCount: 0, lastResponseTail: "" }),
      });
      assert.equal(res.armed, true);
    }
    h.mgr.observe("doubao", "chat-B", {
      sessionId: "chat-B",
      targetId: "T1",
      conversationId: "conv-B",
    });
    assert.equal(h.jobs.get("doubao:web:B").state, "observed");
    assert.equal(h.jobs.get("doubao:web:A").state, "pending");
    const remaining = listActiveLeases();
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].resourceKey, "doubao:session:chat-A");
    assert.equal(remaining[0].jobKey, "doubao:web:A");
    h.mgr.close();
  });
});

test("doubaoViewLeaseKeys: target-first keys, dropped when a side is empty", () => {
  assert.deepEqual(doubaoViewLeaseKeys("V1", "dc-1"), [
    "doubao:target:V1",
    "doubao:session:dc-1",
  ]);
  assert.deepEqual(doubaoViewLeaseKeys(" V1 ", " dc-1 "), [
    "doubao:target:V1",
    "doubao:session:dc-1",
  ]);
  assert.deepEqual(doubaoViewLeaseKeys("V1", ""), ["doubao:target:V1"]);
  assert.deepEqual(doubaoViewLeaseKeys("V1", undefined), ["doubao:target:V1"]);
  assert.deepEqual(doubaoViewLeaseKeys("", "dc-1"), ["doubao:session:dc-1"]);
  assert.deepEqual(doubaoViewLeaseKeys(null, "dc-1"), ["doubao:session:dc-1"]);
  assert.deepEqual(doubaoViewLeaseKeys("", ""), []);
  assert.deepEqual(doubaoViewLeaseKeys("   ", "   "), []);
  assert.deepEqual(doubaoViewLeaseKeys(undefined, undefined), []);
});

test("viewOperationLockName: sanitized namespace, verbatim targetId, view/default fallbacks", () => {
  assert.equal(viewOperationLockName("doubao-view", "V1"), "doubao-view:V1");
  assert.equal(viewOperationLockName(DOUBAO_VIEW_LOCK_NAMESPACE, "V1"), "doubao-view:V1");
  // Namespace is sanitized, the targetId part is kept verbatim.
  assert.equal(viewOperationLockName("doubao view/x", "V1"), "doubao_view_x:V1");
  assert.equal(viewOperationLockName("doubao-view", " we ird:id "), "doubao-view:we ird:id");
  // Empty namespace -> "view"; empty targetId -> "default".
  assert.equal(viewOperationLockName("", "V1"), "view:V1");
  assert.equal(viewOperationLockName(null, "V1"), "view:V1");
  assert.equal(viewOperationLockName("   ", "V1"), "view:V1");
  assert.equal(viewOperationLockName("doubao-view", ""), "doubao-view:default");
  assert.equal(viewOperationLockName("doubao-view", "   "), "doubao-view:default");
  assert.equal(viewOperationLockName(undefined, undefined), "view:default");
  // Distinct views never collapse onto the same lock name.
  assert.notEqual(
    viewOperationLockName("doubao-view", "V1"),
    viewOperationLockName("doubao-view", "V2")
  );
});

test("findDoubaoViewLease: resourceKey first, then targetId/sessionId markers, expired filtered", async () => {
  await withTempLeaseEnv("acm-find-view-lease-", async () => {
    const now = Date.now();
    const future = new Date(now + 60000).toISOString();
    const past = new Date(now - 60000).toISOString();
    const lease = (extra) => ({
      resourceKey: "doubao:target:V1",
      targetId: "V1",
      sessionId: "dc-1",
      conversationId: "conv-1",
      jobKey: "job-1",
      expiresAt: future,
      ...extra,
    });

    assert.equal(findDoubaoViewLease({ targetId: "V1" }, { leases: [], now }), null);
    // Empty view (no targetId, no sessionId) never matches anything.
    assert.equal(findDoubaoViewLease({}, { leases: [lease()], now }), null);
    assert.equal(findDoubaoViewLease({ targetId: "   ", sessionId: "" }, { leases: [lease()], now }), null);
    assert.equal(findDoubaoViewLease(null, { leases: [lease()], now }), null);

    // Tier 1: exact resourceKey (target key or session key).
    assert.equal(
      findDoubaoViewLease({ targetId: "V1" }, { leases: [lease()], now })?.jobKey,
      "job-1"
    );
    assert.equal(
      findDoubaoViewLease(
        { sessionId: "dc-1" },
        { leases: [lease({ resourceKey: "doubao:session:dc-1" })], now }
      )?.resourceKey,
      "doubao:session:dc-1"
    );

    // Tier 2: resourceKey unrelated, but the lease's targetId pins the view.
    assert.equal(
      findDoubaoViewLease(
        { targetId: "V1" },
        { leases: [lease({ resourceKey: "doubao:session:other" })], now }
      )?.targetId,
      "V1"
    );

    // Tier 3: only the lease's sessionId matches the view's sessionId.
    const sessionPinned = lease({
      resourceKey: "doubao:target:V9",
      targetId: "V9",
      sessionId: "dc-1",
    });
    assert.equal(
      findDoubaoViewLease({ sessionId: "dc-1" }, { leases: [sessionPinned], now })?.targetId,
      "V9"
    );

    // A lease that matches nothing is skipped and a later match still wins.
    const unrelated = lease({ resourceKey: "doubao:target:V9", targetId: "V9", sessionId: "dc-9" });
    assert.equal(
      findDoubaoViewLease({ targetId: "V1", sessionId: "dc-1" }, { leases: [unrelated, lease()], now })
        ?.targetId,
      "V1"
    );

    // Expired / never-expiring leases are filtered out.
    assert.equal(findDoubaoViewLease({ targetId: "V1" }, { leases: [lease({ expiresAt: past })], now }), null);
    const noExpiry = lease();
    delete noExpiry.expiresAt;
    assert.equal(findDoubaoViewLease({ targetId: "V1" }, { leases: [noExpiry], now }), null);

    // An explicit `leases` array is authoritative: the on-disk lease is ignored.
    acquireLease({
      resourceKey: "doubao:target:V1",
      worker: "doubao",
      targetId: "V1",
      sessionId: "dc-1",
      conversationId: "conv-1",
      jobKey: "job-disk",
    });
    assert.equal(findDoubaoViewLease({ targetId: "V1" }, { leases: [] }), null);
    // Without `leases` it reads the lease store.
    assert.equal(findDoubaoViewLease({ targetId: "V1" })?.jobKey, "job-disk");
    // The live sessionId pins the view even when only the target key exists.
    assert.equal(findDoubaoViewLease({ sessionId: "dc-1" })?.jobKey, "job-disk");
    assert.equal(findDoubaoViewLease({ sessionId: "dc-missing" }), null);
  });
});

test("withOperationLock: per-view doubao locks run concurrently, the same view still serializes", async () => {
  await withTempLeaseEnv("acm-oplock-per-view-", async ({ dir }) => {
    const lockFile = (targetId) => path.join(dir, `.doubao-view_${targetId}.op.lock`);
    let active = 0;
    let maxActive = 0;
    const holdsOwnLock = [];
    const runOnView = (targetId) =>
      withOperationLock(
        viewOperationLockName(DOUBAO_VIEW_LOCK_NAMESPACE, targetId),
        async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          holdsOwnLock.push(`${targetId}:${fs.existsSync(lockFile(targetId))}`);
          await new Promise((resolve) => setTimeout(resolve, 30));
          active -= 1;
          return targetId;
        },
        { pollMs: 5, timeoutMs: 2000 }
      );

    // Two different views: both enter the critical section at the same time.
    const results = await Promise.all([runOnView("V1"), runOnView("V2")]);
    assert.deepEqual(results, ["V1", "V2"]);
    assert.equal(maxActive, 2, "distinct views must not serialize behind one another");
    assert.deepEqual(holdsOwnLock.sort(), ["V1:true", "V2:true"]);
    assert.equal(fs.existsSync(lockFile("V1")), false, "per-view lock file cleaned up");
    assert.equal(fs.existsSync(lockFile("V2")), false, "per-view lock file cleaned up");

    // Control group: the same view still serializes.
    active = 0;
    maxActive = 0;
    const sameView = await Promise.all([runOnView("V1"), runOnView("V1")]);
    assert.deepEqual(sameView, ["V1", "V1"]);
    assert.equal(maxActive, 1, "the same view lock must still be exclusive");
    assert.equal(fs.existsSync(lockFile("V1")), false);
  });
});

/**
 * Doubao CDP/eval fake with independent per-view chat surfaces, mirroring the
 * `createGeminiFake` approach used above. Every view reports its own healthy
 * editor and its own sessionId, so the adapter can dispatch to either one.
 */
function createDoubaoFake({ views = [] } = {}) {
  const sessions = new Map(views.map((view) => [view.targetId, view.sessionId]));
  const urlOf = (targetId) =>
    (views.find((view) => view.targetId === targetId) || {}).url ||
    "chrome://doubao-chat/chat/";
  const sentTo = [];
  const cdp = {
    async send(method) {
      if (method === "Target.getTargets") {
        return {
          targetInfos: views.map((view) => ({
            type: "page",
            targetId: view.targetId,
            url: view.url,
            title: "豆包",
          })),
        };
      }
      throw new Error(`unexpected CDP method ${method}`);
    },
    close() {},
  };
  const readScript = (filePath) => {
    const base = path.basename(filePath);
    if (base === "doubao_control.js") return "__CTRL__";
    if (base === "send_doubao_prompt.js") return "__SEND__";
    if (base === "check_doubao_status.js") return "__STATUS__";
    return `__${base}__`;
  };
  const evalInTarget = async (cdpArg, targetId, expression) => {
    const sessionId = sessions.get(targetId) || "";
    const url = urlOf(targetId);
    if (expression.includes("__STATUS__")) {
      return {
        ok: true,
        state: "idle",
        sessionId,
        url,
        responseCount: 0,
        lastResponseTail: "",
        textboxReady: true,
        editorEditable: true,
      };
    }
    if (expression.includes("__SEND__")) {
      sentTo.push({ targetId, expression });
      return {
        ok: true,
        sent: true,
        responseCountBefore: 0,
        lastResponseTailBefore: "",
        sessionId,
        url,
      };
    }
    if (expression.includes("__CTRL__")) {
      if (expression.includes('"workspaces"')) return { ok: true, workspaces: [] };
      return { ok: true, ready: true, sessionId, url, editorReady: true };
    }
    return { ok: true, ready: true, editorReady: true, sessionId, url };
  };
  return {
    cdp,
    readScript,
    evalInTarget,
    views,
    sentTo,
    /** Which view actually received a dispatch for this prompt. */
    landingOf: (prompt) => {
      const hit = sentTo.find((entry) => entry.expression.includes(prompt));
      return hit ? hit.targetId : null;
    },
  };
}

const DOUBAO_TWO_VIEWS = [
  { targetId: "V1", url: "chrome://doubao-chat/chat/dc-1", sessionId: "dc-1" },
  { targetId: "V2", url: "chrome://doubao-chat/chat/dc-2", sessionId: "dc-2" },
];

test("doubao: two views dispatch concurrently without blocking and lease distinct per-view jobKeys", async () => {
  await withTempLeaseEnv("acm-doubao-two-views-", async ({ dir }) => {
    const fake = createDoubaoFake({ views: DOUBAO_TWO_VIEWS });
    const adapter = createDoubaoAdapter(scriptsDir, {
      cdp: fake.cdp,
      evalInTarget: fake.evalInTarget,
      readScript: fake.readScript,
      sleep: async () => {},
      // Real lock implementation: per-view locks live in the temp lease dir.
      withOperationLock,
    });

    const overview = await adapter.control({ action: "views" });
    assert.equal(overview.ok, true);
    assert.equal(overview.count, 2);
    assert.equal(overview.healthyCount, 2);
    assert.equal(overview.leasedCount, 0);

    const [first, second] = await Promise.all([
      adapter.send({ prompt: "draw view one", conversationId: "conv-1", jobKey: "job-A" }),
      adapter.send({ prompt: "draw view two", conversationId: "conv-1", jobKey: "job-B" }),
    ]);
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.notEqual(first.targetId, second.targetId, "each dispatch must own its own view");
    assert.deepEqual([first.targetId, second.targetId].sort(), ["V1", "V2"]);
    assert.deepEqual(
      [first.sessionId, second.sessionId].sort(),
      ["dc-1", "dc-2"]
    );
    assert.deepEqual(
      fake.sentTo.map((entry) => entry.targetId).sort(),
      ["V1", "V2"]
    );
    assert.equal(fake.landingOf("draw view one"), first.targetId);
    assert.equal(fake.landingOf("draw view two"), second.targetId);

    const viewLeases = listActiveLeases().filter((lease) =>
      String(lease.resourceKey || "").startsWith("doubao:target:")
    );
    assert.equal(viewLeases.length, 2, "one pre-lease per dispatched view");
    assert.deepEqual(
      viewLeases.map((lease) => lease.resourceKey).sort(),
      ["doubao:target:V1", "doubao:target:V2"]
    );
    const jobKeys = viewLeases.map((lease) => lease.jobKey);
    assert.equal(new Set(jobKeys).size, 2, "each view lease carries its own jobKey");
    assert.deepEqual(jobKeys.slice().sort(), ["job-A", "job-B"]);
    // The job that landed on a view owns that view's lease.
    const leaseOfView = (targetId) =>
      viewLeases.find((lease) => lease.resourceKey === `doubao:target:${targetId}`);
    assert.equal(leaseOfView(fake.landingOf("draw view one")).jobKey, "job-A");
    assert.equal(leaseOfView(fake.landingOf("draw view two")).jobKey, "job-B");

    // Both per-view locks were released (no leftover lock files).
    assert.equal(fs.existsSync(path.join(dir, ".doubao-view_V1.op.lock")), false);
    assert.equal(fs.existsSync(path.join(dir, ".doubao-view_V2.op.lock")), false);
    adapter.close();
  });
});

test("doubao: releasing the view lease lets the next dispatch reuse that view immediately", async () => {
  await withTempLeaseEnv("acm-doubao-reuse-view-", async () => {
    const fake = createDoubaoFake({ views: DOUBAO_TWO_VIEWS });
    const adapter = createDoubaoAdapter(scriptsDir, {
      cdp: fake.cdp,
      evalInTarget: fake.evalInTarget,
      readScript: fake.readScript,
      sleep: async () => {},
      withOperationLock,
    });

    const first = await adapter.send({ prompt: "p1", conversationId: "conv-1", jobKey: "job-1" });
    assert.equal(first.ok, true);
    assert.equal(first.targetId, "V1");
    assert.equal(first.sessionId, "dc-1");
    assert.equal(isLeasedByOther(doubaoViewLeaseKeys("V1", "dc-1"), "conv-2"), true);

    // Another supervisor must be routed to the still-free view.
    const second = await adapter.send({ prompt: "p2", conversationId: "conv-2", jobKey: "job-2" });
    assert.equal(second.ok, true);
    assert.equal(second.targetId, "V2", "a view leased by another owner must be skipped");

    // Feed completion back: wake/server releases the finished job's view lease.
    assert.equal(releaseLease("doubao:target:V1", { conversationId: "conv-1", jobKey: "job-1" }), true);
    assert.equal(isLeasedByOther(doubaoViewLeaseKeys("V1", "dc-1"), "conv-2"), false);
    assert.equal(findDoubaoViewLease({ targetId: "V1" }), null, "no residual lease pins the view");

    // The released view is reusable right away (no stale lease blocking it).
    const third = await adapter.send({ prompt: "p3", conversationId: "conv-3", jobKey: "job-3" });
    assert.equal(third.ok, true);
    assert.equal(third.targetId, "V1", "released view must be picked again");
    assert.equal(third.sessionId, "dc-1");
    assert.deepEqual(
      listActiveLeases()
        .filter((lease) => String(lease.resourceKey || "").startsWith("doubao:target:"))
        .map((lease) => [lease.resourceKey, lease.jobKey])
        .sort(),
      [
        ["doubao:target:V1", "job-3"],
        ["doubao:target:V2", "job-2"],
      ]
    );
    adapter.close();
  });
});

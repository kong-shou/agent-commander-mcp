import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  acquireLease,
  isLeasedByOther,
  listActiveLeases,
  releaseByJobKey,
  releaseLease,
  resolveLeasesPath,
  withOperationLock,
} from "../adapters/commander-leases.mjs";
import {
  createGeminiWebAdapter,
  extractGeminiChatId,
  pickGeminiTarget,
} from "../adapters/gemini-web.mjs";
import { createWakeManager, isForeignSessionSnapshot } from "../adapters/antigravity-wake.mjs";
import { createDoubaoAdapter } from "../adapters/doubao.mjs";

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
    assert.equal(leases.some((lease) => lease.resourceKey === "gemini-web:tab:old-tab"), false, "explicit switch releases old lease");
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

test("gemini-web v1.6.5: explicit sessionId/targetId is not blocked by the same supervisor's lease", async () => {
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
    assert.equal(sentByTarget.ok, true);
    assert.equal(sentByTarget.targetId, "tab-a");
    assert.equal(sentByTarget.sessionId, "chat-a");
    assert.equal(
      listActiveLeases().some(
        (lease) => lease.resourceKey === "gemini-web:tab:tab-a" && lease.jobKey === "job-2"
      ),
      true
    );

    const sentBySession = await adapter.send({
      prompt: "continue via sessionId",
      sessionId: "chat-a",
      conversationId: "conv-1",
      jobKey: "job-3",
    });
    assert.equal(sentBySession.ok, true);
    assert.equal(sentBySession.targetId, "tab-a");
    assert.equal(sentBySession.sessionId, "chat-a");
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

test("doubao adapter wraps control/send DOM operations with the doubao-ui operation lock", async () => {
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
      return { ok: true, sessionId: "123", url: "chrome://doubao-chat/chat/123", editorReady: true };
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
      return { ok: true, state: "idle", sessionId: "123", responseCount: 0, lastResponseTail: "" };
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
  const ws = await adapter.control({ action: "workspaces" });
  assert.equal(ws.ok, true);
  const sent = await adapter.send({ prompt: "hello", sessionId: "123" });
  assert.equal(sent.ok, true);
  assert.deepEqual(lockCalls, ["doubao-ui", "doubao-ui"]);
  // tabs is read-only and must not take the UI operation lock.
  const tabs = await adapter.control({ action: "tabs" });
  assert.equal(tabs.ok, true);
  assert.deepEqual(lockCalls, ["doubao-ui", "doubao-ui"]);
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
    assert.equal(isForeignSessionSnapshot("chat-A", { sessionId: null }), false);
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

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_CONFIG,
  loadConfig,
  saveConfig,
} from "../adapters/commander-config.mjs";
import {
  createGeminiWebAdapter,
  extractGeminiChatId,
} from "../adapters/gemini-web.mjs";
import { releaseByJobKey } from "../adapters/commander-leases.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptsDir = path.join(root, "scripts");
const authSrc = fs.readFileSync(path.join(scriptsDir, "authorize_gemini_bridge.js"), "utf8");

function withTempConfig(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-bridge-config-"));
  const file = path.join(dir, "config.json");
  const previous = process.env.AGENT_COMMANDER_CONFIG;
  process.env.AGENT_COMMANDER_CONFIG = file;
  const cleanup = () => {
    if (previous === undefined) delete process.env.AGENT_COMMANDER_CONFIG;
    else process.env.AGENT_COMMANDER_CONFIG = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  };
  try {
    const result = fn({ dir, file });
    if (result && typeof result.then === "function") {
      return Promise.resolve(result).finally(cleanup);
    }
    cleanup();
    return result;
  } catch (err) {
    cleanup();
    throw err;
  }
}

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

function makeBridgeEnv({
  buttonPresent = true,
  activated = false,
  inShadow = true,
  ticket = "GB-ABCD-EF12-3456",
  fillOnActivate = true,
  activateOnClickWithoutTicket = false,
  redirectUrl = "https://gemini.google.com/app/chat_bound_1",
  dropTicket = false,
} = {}) {
  const state = {
    href: "https://gemini.google.com/app/",
    draft: "",
    activated,
    sendDisabled: true,
    activateClicks: 0,
    sendClicks: 0,
  };
  const responses = [];
  const textbox = {
    get innerText() {
      return state.draft;
    },
    get textContent() {
      return state.draft;
    },
  };
  const sendBtn = {
    get disabled() {
      return state.sendDisabled;
    },
    getAttribute(name) {
      return name === "aria-label" ? "Send" : "";
    },
    click() {
      state.sendClicks += 1;
      state.draft = "";
      state.sendDisabled = true;
      state.activated = true;
      state.responseCount = (state.responseCount || 0) + 1;
      responses.push({ innerText: "bridge authorized" });
      if (redirectUrl) state.href = redirectUrl;
    },
  };
  const activateBtn = {
    getAttribute(name) {
      if (name === "data-action") return "activate-connector";
      if (name === "data-activated") return state.activated ? "true" : "false";
      return "";
    },
    click() {
      state.activateClicks += 1;
      if (activateOnClickWithoutTicket) {
        state.activated = true;
        return;
      }
      if (fillOnActivate) {
        state.draft = dropTicket
          ? "@Gemini Bridge please connect"
          : `@Gemini Bridge ${ticket} please connect`;
        state.sendDisabled = false;
      }
    },
  };
  let shadowRoot = null;
  if (buttonPresent) {
    shadowRoot = {
      querySelectorAll(selector) {
        if (selector === "button") return [activateBtn];
        if (selector === "*") return [activateBtn];
        return [];
      },
    };
  }
  const host = { shadowRoot };
  const document = {
    querySelector(selector) {
      if (/rich-textarea|输入提示|Enter a prompt/.test(selector)) return textbox;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === "button") {
        if (buttonPresent && !inShadow) return [activateBtn, sendBtn];
        return [sendBtn];
      }
      if (selector === "*") return [host];
      if (selector.includes("message-content")) return responses;
      return [];
    },
  };
  const location = {
    get href() {
      return state.href;
    },
    set href(value) {
      state.href = String(value);
    },
  };
  return { state, document, location, activateBtn, sendBtn, textbox };
}

async function runAuthorize(options, env) {
  const fn = new Function(
    "document",
    "location",
    "setTimeout",
    "clearTimeout",
    `return (${authSrc})(${JSON.stringify(options)});`
  );
  return await fn(env.document, env.location, setTimeout, clearTimeout);
}

test("authorize_gemini_bridge skips safely when the Shadow DOM activate button is absent", async () => {
  const env = makeBridgeEnv({ buttonPresent: false });
  const res = await runAuthorize(
    { bootWaitMs: 25, ticketWaitMs: 30, bindWaitMs: 30, pollMs: 2 },
    env
  );
  assert.deepEqual(res, {
    ok: true,
    skipped: true,
    reason: "bridge_button_not_found",
  });
  assert.equal(env.state.activateClicks, 0);
});

test("authorize_gemini_bridge returns alreadyActivated without clicking when data-activated=true", async () => {
  const env = makeBridgeEnv({ activated: true });
  const res = await runAuthorize(
    { bootWaitMs: 30, ticketWaitMs: 30, bindWaitMs: 30, pollMs: 2 },
    env
  );
  assert.deepEqual(res, {
    ok: true,
    alreadyActivated: true,
    skipped: true,
  });
  assert.equal(env.state.activateClicks, 0);
});

test("authorize_gemini_bridge clicks activate, sends GB ticket draft, and parses /app/<chatId> redirect", async () => {
  const env = makeBridgeEnv({
    activated: false,
    ticket: "GB-ABCD-EF12-3456",
    redirectUrl: "https://gemini.google.com/app/bound_chat_42?hl=zh",
  });
  const res = await runAuthorize(
    { bootWaitMs: 60, ticketWaitMs: 200, bindWaitMs: 200, pollMs: 2 },
    env
  );
  assert.equal(res.ok, true);
  assert.equal(res.activated, true);
  assert.equal(res.sent, true);
  assert.equal(res.ticketFound, true);
  assert.equal(res.sessionId, "bound_chat_42");
  assert.equal(res.url, "https://gemini.google.com/app/bound_chat_42?hl=zh");
  assert.equal(env.state.activateClicks, 1);
  assert.equal(env.state.sendClicks, 1);
  assert.equal(env.state.activated, true);
});

test("authorize_gemini_bridge supports UUID session tickets and already-activated-sent=false path", async () => {
  const uuidEnv = makeBridgeEnv({
    ticket: "123e4567-e89b-42d3-a456-426614174000",
    redirectUrl: "https://gemini.google.com/app/uuid_chat",
  });
  const uuidRes = await runAuthorize(
    { bootWaitMs: 40, ticketWaitMs: 150, bindWaitMs: 150, pollMs: 2 },
    uuidEnv
  );
  assert.equal(uuidRes.ok, true);
  assert.equal(uuidRes.sent, true);
  assert.equal(uuidRes.sessionId, "uuid_chat");
  assert.equal(uuidEnv.state.sendClicks, 1);

  const autoEnv = makeBridgeEnv({ activateOnClickWithoutTicket: true });
  const autoRes = await runAuthorize(
    { bootWaitMs: 40, ticketWaitMs: 100, bindWaitMs: 50, pollMs: 2 },
    autoEnv
  );
  assert.deepEqual(autoRes, { ok: true, activated: true, sent: false });
  assert.equal(autoEnv.state.activateClicks, 1);
  assert.equal(autoEnv.state.sendClicks, 0);
});

test("authorize_gemini_bridge returns ticket_timeout and respects dryRun", async () => {
  const timeoutEnv = makeBridgeEnv({
    fillOnActivate: true,
    dropTicket: true,
  });
  const timedOut = await runAuthorize(
    { bootWaitMs: 20, ticketWaitMs: 25, bindWaitMs: 20, pollMs: 2 },
    timeoutEnv
  );
  assert.deepEqual(timedOut, { ok: false, reason: "ticket_timeout" });
  assert.equal(timeoutEnv.state.activateClicks, 1);

  const dryEnv = makeBridgeEnv();
  const dry = await runAuthorize(
    { bootWaitMs: 20, ticketWaitMs: 20, bindWaitMs: 20, pollMs: 2, dryRun: true },
    dryEnv
  );
  assert.deepEqual(dry, {
    ok: true,
    dryRun: true,
    foundButton: true,
    alreadyActivated: false,
  });
  assert.equal(dryEnv.state.sendClicks, 0);
});

test("config v1.6.6: autoAuthorizeBridge defaults to true and saveConfig validates boolean", () => {
  assert.equal(DEFAULT_CONFIG.workers.geminiWeb.autoAuthorizeBridge, true);
  withTempConfig(({ file }) => {
    assert.equal(loadConfig().workers.geminiWeb.autoAuthorizeBridge, true);

    const savedOff = saveConfig({
      workers: { geminiWeb: { autoAuthorizeBridge: false } },
    });
    assert.equal(savedOff.workers.geminiWeb.autoAuthorizeBridge, false);
    assert.equal(loadConfig().workers.geminiWeb.autoAuthorizeBridge, false);
    const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(onDisk.workers.geminiWeb.autoAuthorizeBridge, false);

    const savedOn = saveConfig({
      workers: { geminiWeb: { autoAuthorizeBridge: true } },
    });
    assert.equal(savedOn.workers.geminiWeb.autoAuthorizeBridge, true);
    assert.equal(loadConfig().workers.geminiWeb.autoAuthorizeBridge, true);

    assert.throws(
      () => saveConfig({ workers: { geminiWeb: { autoAuthorizeBridge: "yes" } } }),
      /workers\.geminiWeb\.autoAuthorizeBridge/
    );
    assert.throws(
      () => saveConfig({ workers: { geminiWeb: { autoAuthorizeBridge: 1 } } }),
      /workers\.geminiWeb\.autoAuthorizeBridge/
    );

    // Legacy config without the new key keeps the default true.
    fs.writeFileSync(
      file,
      JSON.stringify({ workers: { geminiWeb: { judgeBeforeContinue: false } } }),
      "utf8"
    );
    const bumped = new Date(Date.now() + 2000);
    fs.utimesSync(file, bumped, bumped);
    const legacy = loadConfig();
    assert.equal(legacy.workers.geminiWeb.judgeBeforeContinue, false);
    assert.equal(legacy.workers.geminiWeb.autoAuthorizeBridge, true);
  });
});

function createAdapterFake({
  tabs = [],
  authResults = [],
  statusSequence = [],
} = {}) {
  let created = 0;
  let generated = 0;
  const targets = tabs.map((tab) => ({
    type: "page",
    targetId: tab.targetId,
    url: tab.url,
    title: tab.title || "Gemini",
  }));
  const targetUrls = new Map(targets.map((t) => [t.targetId, t.url]));
  const calls = { auth: [], status: [], send: [], order: [] };
  const cdp = {
    async send(method, params = {}) {
      if (method === "Target.getTargets") return { targetInfos: targets };
      if (method === "Target.createTarget") {
        created += 1;
        const targetId = `new-${created}`;
        const url = params.url === "https://gemini.google.com/app"
          ? "https://gemini.google.com/app/"
          : params.url;
        targets.push({ type: "page", targetId, url, title: "Gemini" });
        targetUrls.set(targetId, url);
        return { targetId };
      }
      throw new Error(`unexpected CDP method ${method}`);
    },
    close() {},
  };
  const readScript = (filePath) => {
    const base = path.basename(filePath);
    if (base === "authorize_gemini_bridge.js") return "__AUTH__";
    if (base === "check_gemini_status.js") return "__STATUS__";
    if (base === "send_gemini_prompt.js") return "__SEND__";
    return fs.readFileSync(filePath, "utf8");
  };
  const evalInTarget = async (cdpArg, targetId, expression) => {
    const text = String(expression);
    if (text.includes("__AUTH__")) {
      calls.auth.push({ targetId, expression: text });
      calls.order.push("auth");
      const res = authResults.length > 0
        ? authResults.shift()
        : { ok: true, skipped: true, reason: "bridge_button_not_found" };
      if (res && res.sessionId) {
        targetUrls.set(
          targetId,
          res.url || `https://gemini.google.com/app/${res.sessionId}`
        );
      }
      return res;
    }
    if (text.includes("__STATUS__")) {
      calls.status.push({ targetId, expression: text });
      calls.order.push("status");
      if (statusSequence.length > 1) return statusSequence.shift();
      return statusSequence[0] || { state: "idle", textboxReady: true, hasDraft: false };
    }
    if (text.includes("__SEND__")) {
      calls.send.push({ targetId, expression: text });
      calls.order.push("send");
      let url = targetUrls.get(targetId) || "https://gemini.google.com/app/";
      if (/\/app\/?($|[?#])/.test(url)) {
        generated += 1;
        url = `https://gemini.google.com/app/gen_${generated}`;
        targetUrls.set(targetId, url);
      }
      return {
        ok: true,
        sent: true,
        responseCountBefore: 0,
        lastResponseTailBefore: "",
        url,
        ...(extractGeminiChatId(url) ? { sessionId: extractGeminiChatId(url) } : {}),
      };
    }
    if (text.includes("const tb = document.querySelector")) {
      return {
        ready: true,
        href: targetUrls.get(targetId) || "https://gemini.google.com/app/",
        title: "Gemini",
      };
    }
    if (text === "String(location.href || '')") {
      return targetUrls.get(targetId) || "";
    }
    throw new Error(`unexpected eval expression: ${text.slice(0, 120)}`);
  };
  return { cdp, evalInTarget, readScript, calls };
}

function makeAdapter(fake, geminiConfig = { autoAuthorizeBridge: true }) {
  return createGeminiWebAdapter(scriptsDir, {
    cdp: fake.cdp,
    evalInTarget: fake.evalInTarget,
    readScript: fake.readScript,
    loadConfig: () => ({ workers: { geminiWeb: { ...geminiConfig } } }),
    sleep: async () => {},
  });
}

test("gemini-web adapter: autoAuthorizeBridge=false skips authorize script", async () => {
  await withTempLeaseEnv("acm-bridge-off-", async () => {
    const fake = createAdapterFake({
      tabs: [{ targetId: "t1", url: "https://gemini.google.com/app/chat1", title: "Gemini" }],
    });
    const adapter = makeAdapter(fake, { autoAuthorizeBridge: true });
    const sent = await adapter.send({
      prompt: "normal task",
      targetId: "t1",
      conversationId: "conv-1",
      autoAuthorizeBridge: false,
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.sent, true);
    assert.equal(fake.calls.auth.length, 0);
    assert.equal(fake.calls.send.length, 1);
    assert.equal("bridgeAuth" in sent, false);
    adapter.close();
  });
});

test("gemini-web adapter: newChat auto-authorizes, waits through waiting_permission to idle, then sends real prompt", async () => {
  await withTempLeaseEnv("acm-bridge-auto-", async () => {
    const fake = createAdapterFake({
      tabs: [{ targetId: "t1", url: "https://gemini.google.com/app/chat1", title: "Gemini" }],
      authResults: [
        {
          ok: true,
          activated: true,
          sent: true,
          ticketFound: true,
          sessionId: "bound_77",
          url: "https://gemini.google.com/app/bound_77",
        },
      ],
      statusSequence: [
        { state: "running", textboxReady: false, hasDraft: false },
        { state: "waiting_permission", textboxReady: true, hasDraft: false },
        { state: "idle", textboxReady: true, hasDraft: false },
      ],
    });
    const adapter = makeAdapter(fake);
    const sent = await adapter.send({
      prompt: "real task",
      newChat: true,
      conversationId: "conv-2",
      authWaitMs: 500,
      authPollMs: 5,
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.sent, true);
    assert.equal(sent.sessionId, "bound_77");
    assert.deepEqual(sent.bridgeAuth, { activated: true, sent: true });
    assert.deepEqual(fake.calls.order, [
      "auth",
      "status",
      "status",
      "status",
      "send",
    ]);
    assert.equal(fake.calls.auth[0].targetId, "new-1");
    assert.equal(fake.calls.send.length, 1);
    adapter.close();
  });
});

test("gemini-web adapter: config autoAuthorizeBridge=false blocks even explicit arg; existing tab does not auto-run", async () => {
  await withTempLeaseEnv("acm-bridge-gates-", async () => {
    const tab = { targetId: "t1", url: "https://gemini.google.com/app/chat1", title: "Gemini" };
    const fakeBlocked = createAdapterFake({ tabs: [tab] });
    const blockedAdapter = makeAdapter(fakeBlocked, { autoAuthorizeBridge: false });
    const blocked = await blockedAdapter.send({
      prompt: "explicit arg but config off",
      newChat: true,
      conversationId: "conv-3",
      autoAuthorizeBridge: true,
    });
    assert.equal(blocked.ok, true);
    assert.equal(fakeBlocked.calls.auth.length, 0);
    assert.equal(fakeBlocked.calls.send.length, 1);
    releaseByJobKey(blocked.leaseJobKey);
    blockedAdapter.close();

    const fakeExisting = createAdapterFake({ tabs: [tab] });
    const existingAdapter = makeAdapter(fakeExisting);
    const existing = await existingAdapter.send({
      prompt: "existing tab",
      targetId: "t1",
      conversationId: "conv-4",
    });
    assert.equal(existing.ok, true);
    assert.equal(fakeExisting.calls.auth.length, 0);
    assert.equal(fakeExisting.calls.send.length, 1);
    releaseByJobKey(existing.leaseJobKey);
    existingAdapter.close();

    const fakeExplicit = createAdapterFake({
      tabs: [tab],
      authResults: [{ ok: true, alreadyActivated: true, skipped: true }],
    });
    const explicitAdapter = makeAdapter(fakeExplicit);
    const explicit = await explicitAdapter.send({
      prompt: "existing tab explicit auth",
      targetId: "t1",
      conversationId: "conv-5",
      autoAuthorizeBridge: true,
      autoOpenTab: false,
    });
    assert.equal(explicit.ok, true);
    assert.equal(fakeExplicit.calls.auth.length, 1);
    assert.equal(fakeExplicit.calls.status.length, 0);
    assert.equal(fakeExplicit.calls.send.length, 1);
    assert.deepEqual(explicit.bridgeAuth, {
      alreadyActivated: true,
      skipped: true,
    });
    releaseByJobKey(explicit.leaseJobKey);
    explicitAdapter.close();
  });
});

test("gemini-web adapter: ticket_timeout surfaces as compact warning and still sends task", async () => {
  await withTempLeaseEnv("acm-bridge-timeout-", async () => {
    const fake = createAdapterFake({
      tabs: [{ targetId: "t1", url: "https://gemini.google.com/app/chat1", title: "Gemini" }],
      authResults: [{ ok: false, reason: "ticket_timeout" }],
    });
    const adapter = makeAdapter(fake);
    const sent = await adapter.send({
      prompt: "task after timeout",
      newChat: true,
      conversationId: "conv-6",
    });
    assert.equal(sent.ok, true);
    assert.deepEqual(sent.bridgeAuth, { warning: "ticket_timeout" });
    assert.equal(fake.calls.auth.length, 1);
    assert.equal(fake.calls.send.length, 1);
    adapter.close();
  });
});

test("gemini-web adapter: dryRun never runs authorization even with autoAuthorizeBridge=true", async () => {
  await withTempLeaseEnv("acm-bridge-dry-", async () => {
    const fake = createAdapterFake({
      tabs: [{ targetId: "t1", url: "https://gemini.google.com/app/chat1", title: "Gemini" }],
    });
    const originalEval = fake.evalInTarget;
    fake.evalInTarget = async (cdpArg, targetId, expression) => {
      if (String(expression).includes("__SEND__")) {
        return { ok: true, dryRun: true, textboxReady: true, sendBtnReady: true, responseCountBefore: 0, base: "" };
      }
      return originalEval(cdpArg, targetId, expression);
    };
    const adapter = createGeminiWebAdapter(scriptsDir, {
      cdp: fake.cdp,
      evalInTarget: fake.evalInTarget,
      readScript: fake.readScript,
      loadConfig: () => ({ workers: { geminiWeb: { autoAuthorizeBridge: true } } }),
      sleep: async () => {},
    });
    const res = await adapter.send({
      prompt: "dry",
      targetId: "t1",
      conversationId: "conv-7",
      dryRun: true,
      autoAuthorizeBridge: true,
    });
    assert.equal(res.dryRun, true);
    assert.equal(fake.calls.auth.length, 0);
    adapter.close();
  });
});

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import { EventEmitter } from "node:events";
import { Readable, PassThrough } from "node:stream";
import {
  createDeepSeekAdapter,
  normalizePermission,
} from "../adapters/deepseek.mjs";
import {
  __testing,
  normalizePermission as bridgeNormalizePermission,
} from "../dsh-bridge/lib/index.js";
import { createCodexAdapter } from "../adapters/codex.mjs";

import {
  DEFAULT_CONFIG,
  loadConfig,
  saveConfig,
} from "../adapters/commander-config.mjs";
import {
  GEMINI_BRIDGE_AUTH_DEFAULTS,
  authorizeBridgeViaCdp,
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
  enableDelayMs = 0,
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
        if (enableDelayMs > 0) {
          state.sendDisabled = true;
          setTimeout(() => {
            state.sendDisabled = false;
          }, enableDelayMs);
        } else {
          state.sendDisabled = false;
        }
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
  assert.equal(dryEnv.state.activateClicks, 0);
});

test("authorize_gemini_bridge aborts on a pre-existing GB or UUID ticket draft without clicking or sending", async () => {
  for (const ticket of [
    "GB-ABCD-EF12-3456",
    "123e4567-e89b-42d3-a456-426614174000",
  ]) {
    const env = makeBridgeEnv();
    const original = `My notes keep ${ticket} untouched`;
    env.state.draft = original;
    const res = await runAuthorize(
      { bootWaitMs: 30, ticketWaitMs: 30, bindWaitMs: 30, pollMs: 2 },
      env
    );
    assert.deepEqual(res, { ok: false, reason: "existing_ticket_draft" });
    assert.equal(env.state.activateClicks, 0);
    assert.equal(env.state.sendClicks, 0);
    assert.equal(env.state.draft, original);
  }
});

test("authorize_gemini_bridge waits for the Send button to enable after a freshly injected ticket", async () => {
  const env = makeBridgeEnv({
    ticket: "GB-ABCD-EF12-3456",
    enableDelayMs: 30,
    redirectUrl: "https://gemini.google.com/app/delayed_send",
  });
  const res = await runAuthorize(
    { bootWaitMs: 30, ticketWaitMs: 20, bindWaitMs: 80, pollMs: 2 },
    env
  );
  assert.equal(res.ok, true);
  assert.equal(res.activated, true);
  assert.equal(res.sent, true);
  assert.equal(res.sessionId, "delayed_send");
  assert.equal(env.state.activateClicks, 1);
  assert.equal(env.state.sendClicks, 1);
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
    assert.deepEqual(sent.bridgeAuth, {
      ok: false,
      reason: "ticket_timeout",
      warning: "ticket_timeout",
    });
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

test("authorizeBridgeViaCdp pierces closed Shadow DOM and clicks activate via Input.dispatchMouseEvent", async () => {
  const calls = [];
  const doc = {
    root: {
      nodeId: 1,
      nodeName: "#document",
      children: [
        {
          nodeId: 5,
          nodeName: "DIV",
          attributes: ["contenteditable", "true"],
        },
        {
          nodeId: 2,
          nodeName: "DIV",
          shadowRoots: [
            {
              nodeId: 3,
              nodeName: "#document-fragment",
              children: [
                {
                  nodeId: 4,
                  nodeName: "BUTTON",
                  attributes: [
                    "data-action",
                    "activate-connector",
                    "data-activated",
                    "false",
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  };
  const cdp = {
    async send(method, params = {}, sessionId, timeoutMs) {
      calls.push({ method, params, sessionId, timeoutMs });
      switch (method) {
        case "Target.attachToTarget":
          assert.equal(params.targetId, "target-closed");
          assert.equal(params.flatten, true);
          return { sessionId: "cdp-session-1" };
        case "Page.bringToFront":
          return {};
        case "DOM.enable":
          return {};
        case "DOM.getDocument":
          assert.equal(params.depth, -1);
          assert.equal(params.pierce, true);
          return doc;
        case "DOM.resolveNode":
          if (params.nodeId === 5) {
            return { object: { objectId: "editor-object-1" } };
          }
          assert.equal(params.nodeId, 4);
          return { object: { objectId: "btn-object-1" } };
        case "Runtime.callFunctionOn":
          assert.equal(params.returnByValue, true);
          if (params.objectId === "editor-object-1") {
            return { result: { value: { x: 200, y: 80, width: 360, height: 48 } } };
          }
          assert.equal(params.objectId, "btn-object-1");
          return { result: { value: { x: 321.5, y: 123.25, width: 30, height: 20 } } };
        case "Input.dispatchMouseEvent":
          return {};
        case "Runtime.evaluate":
          assert.match(params.expression, /GB-\[0-9A-F\]\{4\}/);
          assert.equal(params.awaitPromise, true);
          assert.equal(params.returnByValue, true);
          return {
            result: {
              value: {
                ok: true,
                activated: true,
                sent: true,
                ticketFound: true,
                sessionId: "closed_bound_1",
                url: "https://gemini.google.com/app/closed_bound_1",
              },
            },
          };
        case "Target.detachFromTarget":
          return {};
        default:
          throw new Error(`unexpected CDP method ${method}`);
      }
    },
  };
  const res = await authorizeBridgeViaCdp(cdp, "target-closed", {
    sleep: async () => {},
    bootWaitMs: 50,
    ticketWaitMs: 50,
    bindWaitMs: 50,
    pollMs: 5,
  });
  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  assert.equal(res.sessionId, "closed_bound_1");
  const docCall = calls.find((call) => call.method === "DOM.getDocument");
  assert.equal(docCall.sessionId, "cdp-session-1");
  const clicks = calls
    .filter((call) => call.method === "Input.dispatchMouseEvent")
    .map((call) => call.params);
  assert.deepEqual(
    clicks.map((click) => click.type),
    ["mouseMoved", "mousePressed", "mouseReleased"]
  );
  for (const click of clicks) {
    assert.equal(click.x, 321.5);
    assert.equal(click.y, 123.25);
  }
  assert.equal(clicks[1].button, "left");
  assert.equal(clicks[1].clickCount, 1);
  assert.equal(clicks[2].button, "left");
  assert.equal(clicks[2].clickCount, 1);
  assert.ok(calls.some((call) => call.method === "Target.detachFromTarget"));
});

test("authorizeBridgeViaCdp returns alreadyActivated without mouse events", async () => {
  const methods = [];
  const cdp = {
    async send(method) {
      methods.push(method);
      switch (method) {
        case "Target.attachToTarget":
          return { sessionId: "s1" };
        case "Page.bringToFront":
        case "DOM.enable":
        case "Target.detachFromTarget":
          return {};
        case "DOM.getDocument":
          return {
            root: {
              nodeId: 1,
              nodeName: "#document",
              shadowRoots: [
                {
                  nodeId: 2,
                  nodeName: "#document-fragment",
                  children: [
                    {
                      nodeId: 3,
                      nodeName: "BUTTON",
                      attributes: [
                        "data-action",
                        "activate-connector",
                        "data-activated",
                        "true",
                      ],
                    },
                  ],
                },
              ],
            },
          };
        default:
          throw new Error(`unexpected CDP method ${method}`);
      }
    },
  };
  const res = await authorizeBridgeViaCdp(cdp, "target-already", {
    sleep: async () => {},
    bootWaitMs: 20,
    pollMs: 5,
  });
  assert.deepEqual(res, { ok: true, alreadyActivated: true, skipped: true });
  assert.equal(methods.includes("Input.dispatchMouseEvent"), false);
  assert.ok(methods.includes("Target.detachFromTarget"));
});

class FakeDomEvent {
  constructor(type, init = {}) {
    this.type = type;
    Object.assign(this, init);
  }
}
class FakeDomInputEvent extends FakeDomEvent {}
class FakeDomKeyboardEvent extends FakeDomEvent {}

function makeCdpBridgeHarness(options = {}) {
  const {
    fillOnClick = 1,
    ticket = "GB-ABCD-EF12-3456",
    draftForTicket = (value) => `@Gemini Bridge\n\uFEFF${value.slice(0, 8)}\u200B${value.slice(8)}\nplease connect`,
    sendMode = "enabled",
    redirectUrl = "https://gemini.google.com/app/cdp_bound_1",
    editorReadyAfter = 0,
    buttonRectReadyAfter = 0,
    offscreenOnce = false,
  } = options;

  const state = {
    href: "https://gemini.google.com/app/",
    draft: "",
    activated: false,
    sendDisabled: true,
    activateClicks: 0,
    sendClicks: 0,
    enterFallbacks: 0,
    inputEvents: 0,
    focusCalls: 0,
    responseCount: 0,
    buttonNodeCounter: 10,
    buttonRectCalls: 0,
    editorRectCalls: 0,
    resolveNodeIds: [],
    rectEvents: [],
    events: [],
    sleeps: [],
  };

  function completeSend() {
    state.draft = "";
    state.sendDisabled = true;
    state.activated = true;
    state.responseCount += 1;
    if (redirectUrl) state.href = redirectUrl;
  }

  const textbox = {
    get innerText() {
      return state.draft;
    },
    get textContent() {
      return state.draft;
    },
    focus() {
      state.focusCalls += 1;
      state.events.push({ kind: "focus" });
    },
    dispatchEvent(ev) {
      state.events.push({
        kind: "domEvent",
        type: ev?.type || "",
        key: ev?.key || "",
      });
      if (ev && (ev.type === "input" || ev.type === "change")) {
        state.inputEvents += 1;
        if (sendMode === "enable-on-input" && state.draft) {
          state.sendDisabled = false;
        }
      }
      if (ev && ev.type === "keydown" && ev.key === "Enter" && state.draft) {
        if (sendMode === "enter-fallback") {
          state.enterFallbacks += 1;
          completeSend();
        }
      }
      return true;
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
      completeSend();
    },
  };

  function handleActivateClick() {
    state.activateClicks += 1;
    if (state.activateClicks >= fillOnClick) {
      state.draft =
        typeof draftForTicket === "function" ? draftForTicket(ticket) : String(draftForTicket);
      state.sendDisabled = sendMode !== "enabled";
    }
  }

  const documentObj = {
    querySelector(selector) {
      if (/rich-textarea|输入提示|Enter a prompt/.test(selector)) return textbox;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === "button") return [sendBtn];
      if (selector === "*") return [];
      if (selector.includes("message-content")) {
        return Array.from({ length: state.responseCount }, () => ({ innerText: "bridge authorized" }));
      }
      return [];
    },
  };
  const locationObj = {
    get href() {
      return state.href;
    },
  };

  const calls = [];
  let firstButtonNodeId = null;
  const cdp = {
    async send(method, params = {}, sessionId) {
      calls.push({ method, params, sessionId });
      switch (method) {
        case "Target.attachToTarget":
          return { sessionId: "page-session-1" };
        case "Page.bringToFront":
        case "DOM.enable":
        case "DOM.scrollIntoViewIfNeeded":
        case "Target.detachFromTarget":
          return {};
        case "DOM.getDocument": {
          state.buttonNodeCounter += 1;
          const buttonNodeId = state.buttonNodeCounter;
          if (firstButtonNodeId === null) firstButtonNodeId = buttonNodeId;
          return {
            root: {
              nodeId: 1,
              nodeName: "#document",
              children: [
                {
                  nodeId: 5,
                  nodeName: "DIV",
                  attributes: ["contenteditable", "true"],
                },
                {
                  nodeId: 2,
                  nodeName: "DIV",
                  children: [
                    {
                      nodeId: buttonNodeId,
                      nodeName: "BUTTON",
                      attributes: [
                        "data-action",
                        "activate-connector",
                        "data-activated",
                        state.activated ? "true" : "false",
                      ],
                    },
                  ],
                },
              ],
            },
          };
        }
        case "DOM.resolveNode": {
          state.resolveNodeIds.push(params.nodeId);
          if (params.nodeId === 5) {
            return { object: { objectId: "editor-object" } };
          }
          return { object: { objectId: `btn-${params.nodeId}` } };
        }
        case "Runtime.callFunctionOn": {
          if (params.objectId === "editor-object") {
            state.editorRectCalls += 1;
            const ready = state.editorRectCalls > editorReadyAfter;
            return {
              result: {
                value: ready
                  ? { x: 200, y: 80, width: 360, height: 48 }
                  : { x: 0, y: 0, width: 0, height: 0 },
              },
            };
          }
          if (String(params.objectId).startsWith("btn-")) {
            state.buttonRectCalls += 1;
            const nodeId = Number(String(params.objectId).slice(4));
            const ready = state.buttonRectCalls > buttonRectReadyAfter;
            let rect;
            if (!ready) {
              rect = { x: 0, y: 0, width: 0, height: 0, inViewport: false };
            } else if (offscreenOnce && state.buttonRectCalls === buttonRectReadyAfter + 1) {
              rect = { x: 900, y: 700, width: 30, height: 20, inViewport: false };
            } else if (firstButtonNodeId !== null && nodeId !== firstButtonNodeId) {
              rect = { x: 400, y: 220, width: 40, height: 24, inViewport: true };
            } else {
              rect = { x: 321.5, y: 123.25, width: 30, height: 20, inViewport: true };
            }
            state.rectEvents.push({
              objectId: params.objectId,
              nodeId,
              rect,
              at: calls.length,
            });
            return { result: { value: rect } };
          }
          throw new Error(`unexpected callFunctionOn objectId ${params.objectId}`);
        }
        case "Input.dispatchMouseEvent": {
          state.events.push({
            kind: "input",
            type: params.type,
            x: params.x,
            y: params.y,
          });
          if (params.type === "mouseReleased") handleActivateClick();
          return {};
        }
        case "Runtime.evaluate": {
          try {
            const fn = new Function(
              "document",
              "location",
              "setTimeout",
              "clearTimeout",
              "Event",
              "InputEvent",
              "KeyboardEvent",
              `return (${params.expression});`
            );
            const value = await fn(
              documentObj,
              locationObj,
              setTimeout,
              clearTimeout,
              FakeDomEvent,
              FakeDomInputEvent,
              FakeDomKeyboardEvent
            );
            return { result: { value } };
          } catch (err) {
            return {
              exceptionDetails: {
                exception: { description: String(err?.stack || err) },
              },
            };
          }
        }
        default:
          throw new Error(`unexpected CDP method ${method}`);
      }
    },
  };

  const sleep = async (ms) => {
    state.sleeps.push(ms);
    await new Promise((resolve) => setTimeout(resolve, Math.min(2, ms)));
  };
  return { cdp, state, calls, sleep };
}

test("authorizeBridgeViaCdp defaults use 12s boot / 15s ticket wait", () => {
  assert.equal(GEMINI_BRIDGE_AUTH_DEFAULTS.bootWaitMs, 12000);
  assert.equal(GEMINI_BRIDGE_AUTH_DEFAULTS.ticketWaitMs, 15000);
  assert.equal(GEMINI_BRIDGE_AUTH_DEFAULTS.retryClickWaitMs, 2500);
  assert.equal(GEMINI_BRIDGE_AUTH_DEFAULTS.hoverWaitMs, 80);
  assert.equal(GEMINI_BRIDGE_AUTH_DEFAULTS.sendReadyWaitMs, 2000);
});

test("authorizeBridgeViaCdp waits for editor + nonzero button rect and scrolls offscreen compact button before clicking", async () => {
  const h = makeCdpBridgeHarness({
    editorReadyAfter: 2,
    buttonRectReadyAfter: 2,
    offscreenOnce: true,
  });
  const res = await authorizeBridgeViaCdp(h.cdp, "target-wait", {
    sleep: h.sleep,
    bootWaitMs: 300,
    ticketWaitMs: 200,
    bindWaitMs: 100,
    pollMs: 5,
    sendReadyWaitMs: 30,
  });
  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  assert.equal(res.clicked, 1);
  assert.equal(res.retries, 0);
  assert.equal(res.ticketFound, true);
  assert.equal(h.state.sendClicks, 1);

  const firstPressedIndex = h.state.events.findIndex(
    (ev) => ev.kind === "input" && ev.type === "mousePressed"
  );
  assert.ok(firstPressedIndex >= 0);
  const validRectEvents = h.state.rectEvents.filter(
    (ev) => ev.rect.width > 0 && ev.rect.height > 0 && ev.rect.inViewport !== false
  );
  assert.ok(validRectEvents.length > 0);
  const firstPressedCallIndex = h.calls.findIndex(
    (c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mousePressed"
  );
  assert.ok(firstPressedCallIndex >= 0);
  assert.ok(validRectEvents[0].at < firstPressedCallIndex);
  assert.ok(h.calls.some((c) => c.method === "DOM.scrollIntoViewIfNeeded"));
  // Hover uses a real mouseMoved, then waits the 80ms hover grace before press.
  assert.ok(h.state.sleeps.includes(80));
  const inputTypes = h.state.events
    .filter((ev) => ev.kind === "input")
    .map((ev) => ev.type);
  const clickTypes = inputTypes.filter((type) => type !== "mouseMoved");
  assert.deepEqual(inputTypes.slice(-3), ["mouseMoved", "mousePressed", "mouseReleased"]);
  assert.ok(clickTypes.includes("mousePressed"));
});

test("authorizeBridgeViaCdp retries swallowed first click with fresh nodeId/coords, handles zero-width multiline ticket, and sends", async () => {
  const h = makeCdpBridgeHarness({
    fillOnClick: 2,
    ticket: "GB-ABCD-EF12-3456",
    draftForTicket: (value) =>
      `@Gemini Bridge\n\uFEFF${value.slice(0, 8)}\u200B${value.slice(8)}\nplease connect`,
    redirectUrl: "https://gemini.google.com/app/retry_bound_2",
  });
  const res = await authorizeBridgeViaCdp(h.cdp, "target-retry", {
    sleep: h.sleep,
    bootWaitMs: 200,
    ticketWaitMs: 160,
    bindWaitMs: 100,
    retryClickWaitMs: 25,
    pollMs: 5,
    sendReadyWaitMs: 30,
  });
  assert.equal(res.ok, true);
  assert.equal(res.activated, true);
  assert.equal(res.sent, true);
  assert.equal(res.ticketFound, true);
  assert.equal(res.clicked, 2);
  assert.equal(res.retries, 1);
  assert.equal(res.sessionId, "retry_bound_2");
  assert.equal(h.state.activateClicks, 2);
  assert.equal(h.state.sendClicks, 1);

  const released = h.state.events.filter(
    (ev) => ev.kind === "input" && ev.type === "mouseReleased"
  );
  assert.equal(released.length, 2);
  assert.equal(released[0].x, 321.5);
  assert.equal(released[0].y, 123.25);
  assert.equal(released[1].x, 400);
  assert.equal(released[1].y, 220);

  const buttonResolveIds = h.state.resolveNodeIds.filter((id) => id !== 5);
  assert.ok(new Set(buttonResolveIds).size >= 2, "retry must re-query the latest button nodeId");
  const docs = h.calls.filter((c) => c.method === "DOM.getDocument");
  assert.ok(docs.length >= 2);
  assert.equal(docs[0].params.depth, -1);
  assert.equal(docs[0].params.pierce, true);
});

test("authContinueInPage focuses + dispatches input to enable Angular send, and falls back to Enter after 2s", async () => {
  const inputHarness = makeCdpBridgeHarness({
    fillOnClick: 1,
    sendMode: "enable-on-input",
    redirectUrl: "https://gemini.google.com/app/input_enabled_3",
  });
  const inputRes = await authorizeBridgeViaCdp(inputHarness.cdp, "target-input", {
    sleep: inputHarness.sleep,
    bootWaitMs: 150,
    ticketWaitMs: 160,
    bindWaitMs: 80,
    retryClickWaitMs: 25,
    pollMs: 5,
    sendReadyWaitMs: 120,
  });
  assert.equal(inputRes.ok, true);
  assert.equal(inputRes.sent, true);
  assert.equal(inputHarness.state.sendClicks, 1);
  assert.equal(inputHarness.state.enterFallbacks, 0);
  assert.ok(inputHarness.state.focusCalls >= 1);
  assert.ok(inputHarness.state.inputEvents >= 1);

  const enterHarness = makeCdpBridgeHarness({
    fillOnClick: 1,
    sendMode: "enter-fallback",
    redirectUrl: "https://gemini.google.com/app/enter_fallback_4",
  });
  const enterRes = await authorizeBridgeViaCdp(enterHarness.cdp, "target-enter", {
    sleep: enterHarness.sleep,
    bootWaitMs: 150,
    ticketWaitMs: 160,
    bindWaitMs: 80,
    retryClickWaitMs: 25,
    pollMs: 5,
    sendReadyWaitMs: 30,
  });
  assert.equal(enterRes.ok, true);
  assert.equal(enterRes.sent, true);
  assert.equal(enterRes.sendVia, "enter");
  assert.equal(enterHarness.state.sendClicks, 0);
  assert.equal(enterHarness.state.enterFallbacks, 1);
  assert.ok(
    enterHarness.state.events.some(
      (ev) => ev.kind === "domEvent" && ev.type === "keydown" && ev.key === "Enter"
    )
  );
});

test("authorizeBridgeViaCdp returns clear ok:false diagnostics after both clicks time out without ticket", async () => {
  const h = makeCdpBridgeHarness({ fillOnClick: 999 });
  const res = await authorizeBridgeViaCdp(h.cdp, "target-timeout", {
    sleep: h.sleep,
    bootWaitMs: 150,
    ticketWaitMs: 70,
    bindWaitMs: 40,
    retryClickWaitMs: 25,
    pollMs: 5,
    sendReadyWaitMs: 20,
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "ticket_timeout");
  assert.equal(res.clicked, 2);
  assert.equal(res.ticketFound, false);
  assert.equal(res.retries, 1);
  assert.equal(h.state.activateClicks, 2);
  assert.equal(h.state.sendClicks, 0);
  assert.equal(
    h.state.events.filter((ev) => ev.kind === "input" && ev.type === "mousePressed").length,
    2
  );
});

// Lane A cross-adapter regression tests (DeepSeek + Codex).
// Kept in this allowed Lane A test file per the strict file boundary.

const dsSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function startFakeBridge(handlers, options = {}) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = null;
    try {
      body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
    } catch {
      body = null;
    }
    calls.push({ method: req.method, path: url.pathname, query: url.searchParams, body });
    const send = (code, obj) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (url.pathname === "/health") {
      return send(200, { ok: true, name: "dsh-commander-bridge", version: "1.1.3" });
    }
    const key = `${req.method} ${url.pathname}`;
    const handler = handlers[key] || handlers[url.pathname];
    if (!handler && url.pathname === "/permission") {
      if (options.oldBridge) {
        return send(404, { ok: false, error: "not found", path: "/permission" });
      }
      if (req.method === "GET") {
        return send(200, {
          ok: true,
          sessionId: url.searchParams.get("sessionId"),
          current: "workspace-write",
          defaultPreset: "workspace-write",
          options: ["read-only", "workspace-write", "danger-full-access", "auto"],
        });
      }
      return send(200, {
        ok: true,
        sessionId: body?.sessionId,
        current: body?.permission || "danger-full-access",
      });
    }
    if (!handler) return send(404, { ok: false, error: `unhandled ${key}` });
    try {
      const out = await handler(body, url, calls);
      send(200, out);
    } catch (err) {
      send(500, { ok: false, error: String(err?.message || err) });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function withBridge(handlers, fn, options = {}) {
  const bridge = await startFakeBridge(handlers, options);
  const previous = process.env.AGENT_COMMANDER_DSH_BRIDGE_URL;
  process.env.AGENT_COMMANDER_DSH_BRIDGE_URL = bridge.url;
  try {
    return await fn(bridge);
  } finally {
    if (previous === undefined) delete process.env.AGENT_COMMANDER_DSH_BRIDGE_URL;
    else process.env.AGENT_COMMANDER_DSH_BRIDGE_URL = previous;
    await bridge.close();
  }
}

function makeReq(method, url, body) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body), "utf8")]);
  req.method = method;
  req.url = url;
  req.headers = {};
  return req;
}

function makeRes() {
  return {
    statusCode: null,
    bodyText: "",
    writableEnded: false,
    writeHead(code) {
      this.statusCode = code;
    },
    end(text) {
      this.bodyText = String(text || "");
      this.writableEnded = true;
    },
    json() {
      return JSON.parse(this.bodyText);
    },
  };
}

async function callBridge(method, url, body, ctx) {
  __testing.state.ctx = ctx;
  const req = makeReq(method, url, body);
  const res = makeRes();
  await __testing.handle(req, res);
  return { status: res.statusCode, body: res.json() };
}

function makeStateOnlyCtx(stateOverrides = {}) {
  return {
    sessionController: {
      async state() {
        return { running: false, active: false, queue: null, pendingInput: [], cursor: null, ...stateOverrides };
      },
      async create() {
        return { sessionId: "sess-bridge-create", agentPreset: null };
      },
      async rename(args) {
        return { title: args.title };
      },
    },
  };
}

// ---------------------------------------------------------------------------
// P0-6: permission must be verified before /send
// ---------------------------------------------------------------------------

test("P0-6: POST /permission 500 returns bridge_permission_failed and never calls /send", async () => {
  const handlers = {
    "POST /session/create": () => ({
      ok: true,
      sessionId: "s-perm-500",
      cwd: "D:\\x",
      title: "t",
      model: null,
      warnings: [],
    }),
    "POST /permission": () => {
      throw new Error("permission boom");
    },
    "POST /send": () => ({ ok: true, accepted: true }),
  };
  await withBridge(handlers, async (bridge) => {
    const adapter = createDeepSeekAdapter();
    const res = await adapter.send({ prompt: "hi" });
    assert.equal(res.worker, "deepseek");
    assert.equal(res.ok, false);
    assert.equal(res.mode, "bridge");
    assert.equal(res.reason, "bridge_permission_failed");
    assert.match(res.error, /permission boom/);
    assert.equal(res.sessionId, "s-perm-500");
    assert.equal(
      bridge.calls.some((c) => c.method === "POST" && c.path === "/send"),
      false
    );
  });
});

test("P0-6: POST /permission returning a different current returns bridge_permission_failed and never calls /send", async () => {
  const handlers = {
    "POST /session/create": () => ({
      ok: true,
      sessionId: "s-perm-mismatch",
      cwd: "D:\\x",
      title: "t",
      model: null,
      warnings: [],
    }),
    "POST /permission": (body) => ({
      ok: true,
      sessionId: body.sessionId,
      current: "workspace-write",
    }),
    "POST /send": () => ({ ok: true, accepted: true }),
  };
  await withBridge(handlers, async (bridge) => {
    const adapter = createDeepSeekAdapter();
    const res = await adapter.send({ prompt: "hi", permission: "read-only" });
    assert.equal(res.ok, false);
    assert.equal(res.mode, "bridge");
    assert.equal(res.reason, "bridge_permission_failed");
    assert.equal(res.sessionId, "s-perm-mismatch");
    assert.match(res.error, /read-only/);
    assert.match(res.error, /workspace-write/);
    const permCall = bridge.calls.find((c) => c.method === "POST" && c.path === "/permission");
    assert.equal(permCall.body.permission, "read-only");
    assert.equal(
      bridge.calls.some((c) => c.method === "POST" && c.path === "/send"),
      false
    );
  });
});

test("P0-6: created.permission already matching the request skips /permission and sends normally", async () => {
  const handlers = {
    "POST /session/create": () => ({
      ok: true,
      sessionId: "s-perm-ok",
      cwd: "D:\\x",
      title: "t",
      permission: "read-only",
      model: null,
      warnings: [],
    }),
    "POST /send": () => ({ ok: true, accepted: true }),
  };
  await withBridge(handlers, async (bridge) => {
    const adapter = createDeepSeekAdapter();
    const res = await adapter.send({ prompt: "hi", permission: "readonly" });
    assert.equal(res.ok, true);
    assert.equal(res.permission, "read-only");
    assert.equal(
      bridge.calls.some((c) => c.method === "POST" && c.path === "/permission"),
      false
    );
    assert.equal(
      bridge.calls.some((c) => c.method === "POST" && c.path === "/send"),
      true
    );
  });
});

// ---------------------------------------------------------------------------
// P1-10: no silent headless fallback for bound sessions / steer
// ---------------------------------------------------------------------------

test("P1-10: bridge unavailable with sessionId or steer returns bridge_unavailable and never spawns", async () => {
  let spawnCount = 0;
  const adapter = createDeepSeekAdapter({
    findBridge: async () => null,
    findBinary: () => "C:\\fake\\dsh.exe",
    spawn: () => {
      spawnCount += 1;
      throw new Error("spawn must not be called");
    },
  });

  const withSession = await adapter.send({ prompt: "continue", sessionId: "sess-123" });
  assert.equal(withSession.ok, false);
  assert.equal(withSession.worker, "deepseek");
  assert.equal(withSession.reason, "bridge_unavailable");
  assert.equal(withSession.sessionId, "sess-123");

  const steer = await adapter.send({ prompt: "steer", mode: "steer" });
  assert.equal(steer.ok, false);
  assert.equal(steer.reason, "bridge_unavailable");

  const steerWithSession = await adapter.send({
    prompt: "steer2",
    sessionId: "sess-456",
    mode: "steer",
  });
  assert.equal(steerWithSession.ok, false);
  assert.equal(steerWithSession.reason, "bridge_unavailable");
  assert.equal(spawnCount, 0);
});

test("P1-10: bridge unavailable without session binding still allows headless fallback", async () => {
  let spawnCount = 0;
  const adapter = createDeepSeekAdapter({
    findBridge: async () => null,
    findBinary: () => "C:\\fake\\dsh.exe",
    spawn: () => {
      spawnCount += 1;
      throw new Error("dryRun must not spawn");
    },
  });
  const dry = await adapter.send({ prompt: "new task", dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.mode, "headless-fallback");
  assert.equal(dry.dryRun, true);
  assert.equal(spawnCount, 0);
});

// ---------------------------------------------------------------------------
// P1-11: adapter and bridge state semantics
// ---------------------------------------------------------------------------

test("P1-11: direct status /state 500 returns unknown, not idle/headless-fallback", async () => {
  const handlers = {
    "GET /state": () => {
      throw new Error("state boom");
    },
  };
  await withBridge(handlers, async () => {
    const adapter = createDeepSeekAdapter();
    const st = await adapter.status({ sessionId: "sess-state-500" });
    assert.equal(st.ok, false);
    assert.equal(st.state, "unknown");
    assert.equal(st.exitCode, null);
    assert.equal(st.mode, "bridge");
    assert.match(String(st.error || ""), /state boom/);
    assert.notEqual(st.state, "idle");
  });
});

test("P1-11: direct status returns unknown when findBridge throws", async () => {
  const adapter = createDeepSeekAdapter({
    findBridge: async () => {
      throw new Error("probe failed");
    },
  });
  const st = await adapter.status({ sessionId: "sess-probe-fail" });
  assert.equal(st.ok, false);
  assert.equal(st.state, "unknown");
  assert.match(String(st.error || ""), /probe failed/);
});

test("P1-11: stale lastReply (startedAt - 1000) is not treated as this turn's completion", async () => {
  const handlers = {
    "POST /session/create": () => ({
      ok: true,
      sessionId: "sess-stale-reply",
      cwd: "D:\\x",
      title: "t",
      permission: "danger-full-access",
      model: null,
      warnings: [],
    }),
    "POST /send": () => ({ ok: true, accepted: true }),
    "GET /state": () => ({
      ok: true,
      running: false,
      lastReply: { text: "OLD REPLY", at: Date.now() - 1000 },
      turnEndReason: null,
      lastTurnEndAt: null,
      error: null,
    }),
  };
  await withBridge(handlers, async () => {
    const adapter = createDeepSeekAdapter();
    const sent = await adapter.send({ prompt: "fresh task" });
    assert.equal(sent.ok, true);
    const st = await adapter.status({ jobId: sent.jobId });
    assert.notEqual(st.state, "idle");
    assert.equal(st.state, "running");
    assert.notEqual(st.stdoutTail, "OLD REPLY");
    assert.equal(st.exitCode, null);
  });
});

test("P1-11: sawRunning then turn ended without fresh reply finishes as error (empty_reply)", async () => {
  let stateCalls = 0;
  const handlers = {
    "POST /session/create": () => ({
      ok: true,
      sessionId: "sess-empty-reply",
      cwd: "D:\\x",
      title: "t",
      permission: "danger-full-access",
      model: null,
      warnings: [],
    }),
    "POST /send": () => ({ ok: true, accepted: true }),
    "GET /state": () => {
      stateCalls += 1;
      if (stateCalls === 1) {
        return { ok: true, running: true, lastReply: null, turnEndReason: null, error: null };
      }
      return {
        ok: true,
        running: false,
        lastReply: null,
        turnEndReason: "completed",
        lastTurnEndAt: Date.now(),
        error: null,
      };
    },
  };
  await withBridge(handlers, async () => {
    const adapter = createDeepSeekAdapter();
    const sent = await adapter.send({ prompt: "work" });
    const running = await adapter.status({ jobId: sent.jobId });
    assert.equal(running.state, "running");
    const ended = await adapter.status({ jobId: sent.jobId });
    assert.equal(ended.state, "error");
    assert.equal(ended.exitCode, 1);
    assert.match(String(ended.stderrTail || ""), /empty_reply/);
  });
});

test("P1-11: turnEndReason cancelled/blocked finish as cancelled/error with exitCode 1", async () => {
  await withBridge(
    {
      "POST /session/create": () => ({
        ok: true,
        sessionId: "sess-cancelled",
        cwd: "D:\\x",
        title: "t",
        permission: "danger-full-access",
        model: null,
        warnings: [],
      }),
      "POST /send": () => ({ ok: true, accepted: true }),
      "GET /state": () => ({ ok: true, running: false, turnEndReason: "cancelled", lastReply: null, error: null }),
    },
    async () => {
      const adapter = createDeepSeekAdapter();
      const sent = await adapter.send({ prompt: "work" });
      const st = await adapter.status({ jobId: sent.jobId });
      assert.equal(st.state, "cancelled");
      assert.equal(st.exitCode, 1);
    }
  );

  await withBridge(
    {
      "POST /session/create": () => ({
        ok: true,
        sessionId: "sess-blocked",
        cwd: "D:\\x",
        title: "t",
        permission: "danger-full-access",
        model: null,
        warnings: [],
      }),
      "POST /send": () => ({ ok: true, accepted: true }),
      "GET /state": () => ({ ok: true, running: false, turnEndReason: "blocked", lastReply: null, error: null }),
    },
    async () => {
      const adapter = createDeepSeekAdapter();
      const sent = await adapter.send({ prompt: "work" });
      const st = await adapter.status({ jobId: sent.jobId });
      assert.equal(st.state, "error");
      assert.equal(st.exitCode, 1);
    }
  );
});

test("P1-11 bridge: handleEvent records turn/end reasons, metadata, ignores interrupted replies, turn/start clears stale state", async () => {
  const sid = `evt-sid-${Date.now()}`;
  const state = __testing.state;

  // interrupted assistant/message must be ignored
  assert.equal(
    __testing.extractReply({
      message: { role: "assistant", content: [{ type: "text", text: "partial" }] },
      interrupted: true,
    }),
    null
  );
  __testing.handleEvent(
    { id: sid },
    {
      type: "assistant/message",
      data: {
        message: { role: "assistant", content: [{ type: "text", text: "partial" }] },
        interrupted: true,
      },
    }
  );
  assert.equal(state.lastReply.get(sid), undefined);

  // normal reply then turn/start clears it
  __testing.handleEvent(
    { id: sid },
    {
      type: "assistant/message",
      data: { message: { role: "assistant", content: [{ type: "text", text: "old answer" }] } },
    }
  );
  assert.equal(state.lastReply.get(sid)?.text, "old answer");
  __testing.handleEvent({ id: sid }, { type: "turn/start", data: { requestId: "req-start", turnId: "turn-start" } });
  assert.equal(state.lastReply.get(sid), undefined);
  assert.equal(state.turnEndReason.get(sid), undefined);
  assert.equal(state.errors.get(sid), undefined);
  assert.equal(state.lastRequestId.get(sid), "req-start");
  assert.equal(state.turnRequestId.get(sid), "req-start");
  assert.equal(state.turnId.get(sid), "turn-start");
  assert.ok(state.lastTurnStart.get(sid) > 0);

  // aborted turn end => cancelled
  __testing.handleEvent(
    { id: sid },
    { type: "turn/end", data: { reason: "aborted", requestId: "req-abort", turnId: "turn-abort" } }
  );
  assert.equal(state.turnEndReason.get(sid), "cancelled");
  assert.equal(state.lastTurnEnd.get(sid) > 0, true);
  assert.equal(state.lastRequestId.get(sid), "req-abort");
  assert.equal(state.turnId.get(sid), "turn-abort");

  // /state exposes the recorded fields
  const ctx = makeStateOnlyCtx({ running: false });
  try {
    const got = await callBridge("GET", `/state?sessionId=${sid}`, undefined, ctx);
    assert.equal(got.status, 200);
    assert.equal(got.body.turnEndReason, "cancelled");
    assert.equal(got.body.requestId, "req-abort");
    assert.equal(got.body.turnRequestId, "req-abort");
    assert.equal(got.body.lastReply, null);
    assert.equal(got.body.lastTurnStartAt > 0, true);
    assert.equal(got.body.lastTurnEndAt > 0, true);
  } finally {
    __testing.state.ctx = null;
  }

  // blocked turn end => error (and error message recorded)
  const sid2 = `evt-sid2-${Date.now()}`;
  __testing.handleEvent({ id: sid2 }, { type: "turn/start", data: {} });
  __testing.handleEvent({ id: sid2 }, { type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: "good" }] } } });
  __testing.handleEvent({ id: sid2 }, { type: "turn/end", data: { reason: "blocked", message: "need approval" } });
  assert.equal(state.turnEndReason.get(sid2), "error");
  assert.match(String(state.errors.get(sid2) || ""), /need approval/);
});

test("P1-11 bridge: POST /send returns generated requestId, records turnId and metadata", async () => {
  const sid = `send-sid-${Date.now()}`;
  const promptCalls = [];
  const ctx = {
    sessionController: {
      async prompt(payload) {
        promptCalls.push(payload);
        return { accepted: true };
      },
      async state() {
        return { running: false, active: false, queue: null, pendingInput: [], cursor: null };
      },
    },
  };
  try {
    const res = await callBridge("POST", "/send", { sessionId: sid, text: "hello", turnId: "turn-provided" }, ctx);
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(typeof res.body.requestId, "string");
    assert.ok(res.body.requestId.length > 0);
    assert.equal(res.body.turnId, "turn-provided");
    assert.equal(promptCalls.length, 1);
    assert.equal(promptCalls[0].requestId, res.body.requestId);
    assert.equal(__testing.state.lastRequestId.get(sid), res.body.requestId);
    assert.equal(__testing.state.turnRequestId.get(sid), res.body.requestId);
    assert.equal(__testing.state.turnId.get(sid), "turn-provided");

    const got = await callBridge("GET", `/state?sessionId=${sid}`, undefined, ctx);
    assert.equal(got.status, 200);
    assert.equal(got.body.requestId, res.body.requestId);
    assert.equal(got.body.turnRequestId, res.body.requestId);
    assert.equal(got.body.turnId, "turn-provided");
  } finally {
    __testing.state.ctx = null;
  }
});

// ---------------------------------------------------------------------------
// P1-12: model selection failure / mismatch must block /send
// ---------------------------------------------------------------------------

test("P1-12 bridge: /session/create records modelError on selection failure and keeps warnings", async () => {
  const ctx = {
    sessionController: {
      async create() {
        return { sessionId: "sess-model-bridge-fail", agentPreset: null };
      },
      async rename(args) {
        return { title: args.title };
      },
      async selectModel() {
        throw new Error("model not found");
      },
    },
  };
  try {
    const res = await callBridge(
      "POST",
      "/session/create",
      { provider: "bad-provider", model: "bad-model", title: "T" },
      ctx
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.sessionId, "sess-model-bridge-fail");
    assert.match(String(res.body.modelError || ""), /model not found/);
    assert.ok(Array.isArray(res.body.warnings));
    assert.ok(res.body.warnings.some((w) => /^model:/.test(w)));
  } finally {
    __testing.state.ctx = null;
  }
});

test("P1-12 bridge: /model rejects fallback model and accepts verified selection (incl. reasoningEffort)", async () => {
  const mkCtx = (selectImpl) => ({
    sessionController: {
      async selectModel(want) {
        return await selectImpl(want);
      },
    },
  });

  // mismatch: asked p/m, got default p/default
  {
    const ctx = mkCtx(async () => ({ selected: { provider: "p", model: "default-model" } }));
    try {
      const res = await callBridge("POST", "/model", { sessionId: "s-mismatch", provider: "p", model: "m" }, ctx);
      assert.equal(res.status, 500);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.selected.provider, "p");
      assert.equal(res.body.selected.model, "default-model");
      assert.match(String(res.body.error || ""), /model_selection_mismatch/);
    } finally {
      __testing.state.ctx = null;
    }
  }

  // throw => ok:false 500 with error
  {
    const ctx = mkCtx(async () => {
      throw new Error("switch failed");
    });
    try {
      const res = await callBridge("POST", "/model", { sessionId: "s-throw", provider: "p", model: "m" }, ctx);
      assert.equal(res.status, 500);
      assert.equal(res.body.ok, false);
      assert.match(String(res.body.error || ""), /switch failed/);
    } finally {
      __testing.state.ctx = null;
    }
  }

  // string selection with effort matches
  {
    const ctx = mkCtx(async () => ({ selected: "p/m (high)" }));
    try {
      const res = await callBridge(
        "POST",
        "/model",
        { sessionId: "s-ok", provider: "p", model: "m", reasoningEffort: "high" },
        ctx
      );
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.equal(res.body.selected.provider, "p");
      assert.equal(res.body.selected.model, "m");
      assert.equal(res.body.selected.reasoningEffort, "high");
    } finally {
      __testing.state.ctx = null;
    }
  }

  // requested effort missing from actual selection => mismatch
  {
    const ctx = mkCtx(async () => ({ selected: { provider: "p", model: "m" } }));
    try {
      const res = await callBridge(
        "POST",
        "/model",
        { sessionId: "s-effort-miss", provider: "p", model: "m", reasoningEffort: "high" },
        ctx
      );
      assert.equal(res.status, 500);
      assert.equal(res.body.ok, false);
    } finally {
      __testing.state.ctx = null;
    }
  }
});

test("P1-12 adapter: create modelError/mismatch returns bridge_model_failed and never calls /send", async () => {
  const handlers = {
    "POST /session/create": () => ({
      ok: false,
      sessionId: "sess-model-fail",
      cwd: "D:\\x",
      title: "t",
      permission: "danger-full-access",
      model: { provider: "other", model: "default-model" },
      modelError: "model selection failed",
      warnings: ["model: model selection failed"],
    }),
    "POST /permission": (body) => ({ ok: true, sessionId: body.sessionId, current: body.permission }),
    "POST /model": () => {
      throw new Error("still unavailable");
    },
    "POST /send": () => ({ ok: true, accepted: true }),
  };
  await withBridge(handlers, async (bridge) => {
    const adapter = createDeepSeekAdapter();
    const res = await adapter.send({
      prompt: "hi",
      model: "opencode-go/deepseek-v4.1-flash",
    });
    assert.equal(res.ok, false);
    assert.equal(res.mode, "bridge");
    assert.equal(res.reason, "bridge_model_failed");
    assert.equal(res.sessionId, "sess-model-fail");
    const modelCall = bridge.calls.find((c) => c.method === "POST" && c.path === "/model");
    assert.ok(modelCall, "should attempt POST /model repair");
    assert.equal(modelCall.body.provider, "opencode-go");
    assert.equal(modelCall.body.model, "deepseek-v4.1-flash");
    assert.equal(
      bridge.calls.some((c) => c.method === "POST" && c.path === "/send"),
      false
    );
  });
});

test("P1-12 adapter: POST /model returning a different model blocks /send", async () => {
  const handlers = {
    "POST /session/create": () => ({
      ok: true,
      sessionId: "sess-model-repair-mismatch",
      cwd: "D:\\x",
      title: "t",
      permission: "danger-full-access",
      model: null,
      warnings: [],
    }),
    "POST /model": () => ({ ok: true, selected: { provider: "p", model: "some-default" } }),
    "POST /send": () => ({ ok: true, accepted: true }),
  };
  await withBridge(handlers, async (bridge) => {
    const adapter = createDeepSeekAdapter();
    const res = await adapter.send({ prompt: "hi", provider: "p", model: "wanted" });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "bridge_model_failed");
    assert.equal(res.sessionId, "sess-model-repair-mismatch");
    assert.equal(res.selected.model, "some-default");
    assert.equal(
      bridge.calls.some((c) => c.method === "POST" && c.path === "/send"),
      false
    );
  });
});

test("P1-12 adapter: matching new-session model (string with effort) skips /model and sends", async () => {
  const handlers = {
    "POST /session/create": () => ({
      ok: true,
      sessionId: "sess-model-match",
      cwd: "D:\\x",
      title: "t",
      permission: "danger-full-access",
      model: "p/m (high)",
      warnings: [],
    }),
    "POST /model": () => {
      throw new Error("should not be called");
    },
    "POST /send": () => ({ ok: true, accepted: true }),
  };
  await withBridge(handlers, async (bridge) => {
    const adapter = createDeepSeekAdapter();
    const res = await adapter.send({
      prompt: "hi",
      provider: "p",
      model: "m",
      reasoningEffort: "high",
    });
    assert.equal(res.ok, true);
    assert.equal(res.sent, true);
    assert.equal(
      bridge.calls.some((c) => c.method === "POST" && c.path === "/model"),
      false
    );
    assert.equal(
      bridge.calls.some((c) => c.method === "POST" && c.path === "/send"),
      true
    );
  });
});

test("P1-12 adapter: continuation explicit model validates POST /model selected", async () => {
  // match (no effort requested, fake omits effort)
  await withBridge(
    {
      "POST /model": (body) => ({ ok: true, selected: { provider: body.provider, model: body.model } }),
      "POST /send": () => ({ ok: true, accepted: true }),
    },
    async (bridge) => {
      const adapter = createDeepSeekAdapter();
      const res = await adapter.send({ prompt: "hi", sessionId: "cont-ok", model: "p/m" });
      assert.equal(res.ok, true);
      assert.equal(res.sessionId, "cont-ok");
      assert.equal(
        bridge.calls.some((c) => c.method === "POST" && c.path === "/session/create"),
        false
      );
      assert.equal(
        bridge.calls.some((c) => c.method === "POST" && c.path === "/model"),
        true
      );
      assert.equal(
        bridge.calls.some((c) => c.method === "POST" && c.path === "/send"),
        true
      );
    }
  );

  // mismatch
  await withBridge(
    {
      "POST /model": () => ({ ok: true, selected: { provider: "p", model: "other" } }),
      "POST /send": () => ({ ok: true, accepted: true }),
    },
    async (bridge) => {
      const adapter = createDeepSeekAdapter();
      const res = await adapter.send({ prompt: "hi", sessionId: "cont-bad", model: "p/m" });
      assert.equal(res.ok, false);
      assert.equal(res.reason, "bridge_model_failed");
      assert.equal(res.sessionId, "cont-bad");
      assert.equal(
        bridge.calls.some((c) => c.method === "POST" && c.path === "/send"),
        false
      );
    }
  );

  // requested effort missing from selected => fail
  await withBridge(
    {
      "POST /model": () => ({ ok: true, selected: { provider: "p", model: "m" } }),
      "POST /send": () => ({ ok: true, accepted: true }),
    },
    async (bridge) => {
      const adapter = createDeepSeekAdapter();
      const res = await adapter.send({
        prompt: "hi",
        sessionId: "cont-effort",
        provider: "p",
        model: "m",
        reasoningEffort: "high",
      });
      assert.equal(res.ok, false);
      assert.equal(res.reason, "bridge_model_failed");
      assert.equal(
        bridge.calls.some((c) => c.method === "POST" && c.path === "/send"),
        false
      );
    }
  );
});

// ---------------------------------------------------------------------------
// P1-13: independent job ids per dispatch, old jobs remain queryable
// ---------------------------------------------------------------------------

test("P1-13: same session dispatched twice gets distinct jobIds; both jobs remain queryable", async () => {
  const handlers = {
    "POST /session/create": () => ({
      ok: true,
      sessionId: "sess-same",
      cwd: "D:\\x",
      title: "t",
      permission: "danger-full-access",
      model: null,
      warnings: [],
    }),
    "POST /send": () => ({ ok: true, accepted: true }),
    "GET /state": () => ({
      ok: true,
      running: false,
      turnEndReason: "completed",
      lastTurnEndAt: Date.now(),
      lastReply: { text: "done", at: Date.now() },
      error: null,
    }),
  };
  await withBridge(handlers, async () => {
    const adapter = createDeepSeekAdapter();
    const first = await adapter.send({ prompt: "one" });
    assert.equal(first.ok, true);
    assert.equal(first.jobId, first.sessionId);
    assert.equal(first.jobId, "sess-same");

    const second = await adapter.send({ prompt: "two", sessionId: first.sessionId });
    assert.equal(second.ok, true);
    assert.equal(second.sessionId, "sess-same");
    assert.notEqual(second.jobId, first.jobId);
    assert.match(second.jobId, /^sess-same#/);

    const oldStatus = await adapter.status({ jobId: first.jobId });
    assert.equal(oldStatus.jobId, first.jobId);
    assert.equal(oldStatus.sessionId, "sess-same");
    assert.equal(oldStatus.state, "idle");
    assert.equal(oldStatus.exitCode, 0);

    const newStatus = await adapter.status({ jobId: second.jobId });
    assert.equal(newStatus.jobId, second.jobId);
    assert.equal(newStatus.sessionId, "sess-same");
    assert.equal(newStatus.state, "idle");

    const bySession = await adapter.status({ sessionId: "sess-same" });
    assert.equal(bySession.jobId, second.jobId);
  });
});

// ---------------------------------------------------------------------------
// P2-5: transient /state transport errors retry with backoff, never finish error
// ---------------------------------------------------------------------------

test("P2-5: three consecutive /state 500s keep job running, then recover to idle with fresh reply", async () => {
  let stateCalls = 0;
  const handlers = {
    "POST /session/create": () => ({
      ok: true,
      sessionId: "sess-flaky-state",
      cwd: "D:\\x",
      title: "t",
      permission: "danger-full-access",
      model: null,
      warnings: [],
    }),
    "POST /send": () => ({ ok: true, accepted: true }),
    "GET /state": () => {
      stateCalls += 1;
      if (stateCalls <= 3) throw new Error("temporary bridge outage");
      return {
        ok: true,
        running: false,
        turnEndReason: "completed",
        lastTurnEndAt: Date.now(),
        lastReply: { text: "recovered answer", at: Date.now() },
        error: null,
      };
    },
  };
  await withBridge(handlers, async () => {
    const adapter = createDeepSeekAdapter();
    const sent = await adapter.send({ prompt: "work" });
    assert.equal(sent.ok, true);

    let sawReconnecting = false;
    let final = null;
    for (let i = 0; i < 40; i++) {
      const st = await adapter.status({ jobId: sent.jobId });
      if (st.bridgeReconnecting) sawReconnecting = true;
      assert.notEqual(st.state, "error", `iteration ${i} should not finish as error`);
      if (st.state === "idle") {
        final = st;
        break;
      }
      await dsSleep(120);
    }
    assert.ok(final, "job should eventually recover to idle");
    assert.equal(final.exitCode, 0);
    assert.equal(final.stdoutTail, "recovered answer");
    assert.equal(sawReconnecting, true);
    assert.ok(stateCalls >= 4, `expected at least 4 /state calls, got ${stateCalls}`);
  });
});

// ---------------------------------------------------------------------------
// P2-6: ambiguous workspace title must not pick first / create / send
// ---------------------------------------------------------------------------

test("P2-6: duplicate workspace titles return ambiguous_workspace without create or send; unique title still matches", async () => {
  const handlers = {
    "GET /workspaces": () => ({
      ok: true,
      workspaces: [
        { id: "w1", title: "同名项目", path: "D:\\Projects\\A" },
        { id: "w2", title: "同名项目", path: "D:\\Projects\\B" },
        { id: "w3", title: "唯一项目", path: "D:\\Projects\\C" },
      ],
    }),
    "POST /workspace/create": () => {
      throw new Error("workspace create must not be called");
    },
    "POST /session/create": (body) => ({
      ok: true,
      sessionId: "sess-ws",
      workspaceId: body.workspaceId,
      cwd: "D:\\Projects\\C",
      title: "t",
      permission: "danger-full-access",
      model: null,
      warnings: [],
    }),
    "POST /send": () => ({ ok: true, accepted: true }),
  };
  await withBridge(handlers, async (bridge) => {
    const adapter = createDeepSeekAdapter();
    const ambiguous = await adapter.send({ prompt: "hi", workspace: "同名项目" });
    assert.equal(ambiguous.ok, false);
    assert.equal(ambiguous.mode, "bridge");
    assert.equal(ambiguous.reason, "ambiguous_workspace");
    assert.match(String(ambiguous.error || ""), /ambiguous_workspace/);
    assert.match(String(ambiguous.error || ""), /w1/);
    assert.match(String(ambiguous.error || ""), /w2/);
    assert.match(String(ambiguous.error || ""), /D:\\Projects\\A/);
    assert.match(String(ambiguous.error || ""), /D:\\Projects\\B/);
    assert.equal(
      bridge.calls.some((c) => c.path === "/session/create" || c.path === "/send" || c.path === "/workspace/create"),
      false
    );

    const unique = await adapter.send({ prompt: "hi", workspace: "唯一项目" });
    assert.equal(unique.ok, true);
    assert.equal(unique.workspaceId, "w3");
    const createCall = bridge.calls.find((c) => c.method === "POST" && c.path === "/session/create");
    assert.equal(createCall.body.workspaceId, "w3");
    assert.equal(
      bridge.calls.some((c) => c.method === "POST" && c.path === "/workspace/create"),
      false
    );
  });
});

// ---------------------------------------------------------------------------
// P2-12: UTF-8 split across chunks must not produce U+FFFD
// ---------------------------------------------------------------------------

test("P2-12: CLI stdout/stderr decode split UTF-8 (Chinese + emoji) across chunks without U+FFFD", async () => {
  let child = null;
  let spawnCall = null;
  const adapter = createDeepSeekAdapter({
    findBridge: async () => null,
    findBinary: () => "C:\\fake\\dsh.exe",
    spawn: (bin, args, options) => {
      spawnCall = { bin, args, options };
      child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      return child;
    },
  });
  const sent = await adapter.send({ prompt: "你好🙂", cwd: "D:\\work" });
  assert.equal(sent.ok, true);
  assert.equal(sent.mode, "headless-fallback");
  assert.equal(sent.state, "running");
  assert.ok(child, "spawn stub should have been called");
  assert.equal(spawnCall.bin, "C:\\fake\\dsh.exe");

  const expectedOut = "中文🙂结尾";
  for (const byte of Buffer.from(expectedOut, "utf8")) {
    child.stdout.emit("data", Buffer.from([byte]));
  }
  const zhBytes = Buffer.from("中", "utf8"); // E4 B8 AD
  child.stderr.emit("data", Buffer.from([zhBytes[0], zhBytes[1]]));
  child.stderr.emit("data", Buffer.from([zhBytes[2]]));
  child.emit("close", 0);

  const st = await adapter.status({ jobId: sent.jobId });
  assert.equal(st.state, "idle");
  assert.equal(st.exitCode, 0);
  assert.equal(st.stdoutTail.includes("\uFFFD"), false);
  assert.equal(st.stdoutTail, expectedOut);
  assert.equal(st.stderrTail.includes("\uFFFD"), false);
  assert.equal(st.stderrTail, "中");
});

// Keep these aliases used so linters / future edits don't silently drop the
// contract checks for normalizePermission parity between the two modules.
test("permission normalization parity between adapter and bridge", () => {
  for (const alias of ["full", "readonly", "workspace", "完全权限", "default"]) {
    assert.equal(normalizePermission(alias), bridgeNormalizePermission(alias));
  }
});

// ---------------------------------------------------------------------------
// 测试替身：不启动任何真实进程
// ---------------------------------------------------------------------------

class FakeStream extends EventEmitter {
  constructor() {
    super();
  }
  emitData(buf) {
    this.emit("data", buf);
  }
}

class FakeStdin extends EventEmitter {
  constructor() {
    super();
    this.chunks = [];
    this.ended = false;
    this.endCalls = 0;
    this.writeCalls = [];
  }
  write(chunk, encoding) {
    const buf = Buffer.isBuffer(chunk)
      ? Buffer.from(chunk)
      : Buffer.from(String(chunk), encoding || "utf8");
    this.chunks.push(buf);
    this.writeCalls.push({ chunk, encoding });
    return true;
  }
  end(chunk) {
    if (chunk !== undefined) this.write(chunk);
    this.endCalls += 1;
    this.ended = true;
    this.emit("finish");
    return this;
  }
  text() {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new FakeStream();
    this.stderr = new FakeStream();
    this.stdin = new FakeStdin();
  }
}

function setup({
  bin,
  platform = "win32",
  env = { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
  withFindBinary = true,
} = {}) {
  const calls = [];
  let child = null;
  const spawn = (command, args, options) => {
    child = new FakeChild();
    calls.push({ command, args, options, child });
    return child;
  };
  const deps = { spawn, platform, env };
  if (withFindBinary) deps.findBinary = () => bin;
  const adapter = createCodexAdapter(deps);
  return { adapter, calls, spawn, getChild: () => child };
}

// 含空格、&、|、%VAR%、单双引号、$()、反引号、^、中文、emoji、换行的“恶意”prompt。
// 首尾没有空白，这样 trim() 不会改变它，可做逐字节比较。
const NASTY_PROMPT = [
  '请执行 "echo hello & whoami | more %PATH% %COMSPEC%"',
  "SELECT 'single quoted' ; $(id) `id` ^caret ^&",
  "第二行：中文🚀测试，带空格与&竖线|百分号%USERPROFILE%",
].join("\n");

// ---------------------------------------------------------------------------
// P1-24：命令行注入
// ---------------------------------------------------------------------------

test("P1-24: .exe 直接 spawn(bin, ['exec','-'], {shell:false})，prompt 完整经 stdin 进入", async () => {
  const bin = "C:\\Program Files\\Codex CLI\\codex.exe";
  const { adapter, calls, getChild } = setup({ bin });
  const res = await adapter.send({ prompt: NASTY_PROMPT, cwd: "C:\\work\\repo" });

  // 返回值/状态契约保持不变
  assert.equal(res.worker, "codex");
  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  assert.equal(res.jobId, "codex_1");
  assert.equal(res.state, "running");
  assert.equal(res.cwd, "C:\\work\\repo");
  assert.equal(res.sentLength, NASTY_PROMPT.length);

  assert.equal(calls.length, 1);
  const { command, args, options } = calls[0];
  assert.equal(command, bin);
  assert.deepEqual(args, ["exec", "-"]);
  assert.equal(options.shell, false);
  assert.deepEqual(options.stdio, ["pipe", "pipe", "pipe"]);
  assert.equal(options.cwd, "C:\\work\\repo");
  assert.equal(options.windowsVerbatimArguments, undefined);

  // argv 中只有固定的 "exec -"，prompt 及其任何片段都不在命令行里
  const argvText = args.join(" ");
  assert.equal(argvText, "exec -");
  for (const token of [
    "echo hello",
    "whoami",
    "&",
    "|",
    "%PATH%",
    "%COMSPEC%",
    "%USERPROFILE%",
    "中文",
    "🚀",
    "\n",
  ]) {
    assert.ok(!argvText.includes(token), `argv 不应包含 ${JSON.stringify(token)}`);
  }

  // prompt 逐字节从 stdin 进入，写入后 end()
  const stdin = getChild().stdin;
  assert.equal(stdin.ended, true);
  assert.equal(stdin.endCalls, 1);
  assert.equal(stdin.text(), NASTY_PROMPT);
  assert.equal(Buffer.concat(stdin.chunks).toString("utf8"), NASTY_PROMPT);
  assert.ok(stdin.listenerCount("error") >= 1, "stdin 必须挂 error 监听器（EPIPE）");
});

test("P1-24: .cmd（路径含空格）走 cmd.exe /d /s /c 固定命令串，shell:false + windowsVerbatimArguments:true", async () => {
  const bin = "C:\\Users\\Me Name\\AppData\\Roaming\\npm\\codex.cmd";
  const comSpec = "C:\\Windows\\System32\\cmd.exe";
  const { adapter, calls, getChild } = setup({ bin, env: { ComSpec: comSpec } });

  const res = await adapter.send({ prompt: NASTY_PROMPT, cwd: "C:\\work" });
  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  assert.equal(res.sentLength, NASTY_PROMPT.length);

  assert.equal(calls.length, 1);
  const { command, args, options } = calls[0];
  assert.equal(command, comSpec);
  assert.deepEqual(args, ["/d", "/s", "/c", `""${bin}" exec -"`]);
  assert.equal(options.shell, false);
  assert.equal(options.windowsVerbatimArguments, true);
  assert.deepEqual(options.stdio, ["pipe", "pipe", "pipe"]);
  assert.equal(options.cwd, "C:\\work");

  // 命令串只含被解析的 bin 路径和固定的 "exec -"，不含 prompt 的任何字符类别
  const cmdLine = args[3];
  assert.equal(cmdLine, `""${bin}" exec -"`);
  assert.ok(cmdLine.startsWith('""') && cmdLine.endsWith('"'));
  assert.ok(cmdLine.includes(`"${bin}"`));
  for (const token of ["&", "|", "%", "^", "\r", "\n", "echo", "whoami", "中文", "🚀"]) {
    assert.ok(!cmdLine.includes(token), `cmd 命令行不应包含 ${JSON.stringify(token)}`);
  }
  for (let i = 0; i < 3; i += 1) {
    assert.ok(!args[i].includes(NASTY_PROMPT), "固定开关参数不含 prompt");
  }

  assert.equal(getChild().stdin.text(), NASTY_PROMPT);
  assert.equal(getChild().stdin.ended, true);
});

test("P1-24: .BAT（大写扩展名）同样包装；ComSpec 缺失时回退 cmd.exe", async () => {
  const bin = "C:\\Program Files\\Codex\\codex.BAT";
  const { adapter, calls, getChild } = setup({ bin, env: {} });
  const prompt = 'line1 & calc.exe | more %PATH% "quoted"\nline2';

  const res = await adapter.send({ prompt, cwd: "C:\\work" });
  assert.equal(res.ok, true);

  const { command, args, options } = calls[0];
  assert.equal(command, "cmd.exe");
  assert.deepEqual(args, ["/d", "/s", "/c", `""${bin}" exec -"`]);
  assert.equal(options.shell, false);
  assert.equal(options.windowsVerbatimArguments, true);
  assert.ok(!args.join(" ").includes("calc.exe"));
  assert.equal(getChild().stdin.text(), prompt);
});

test("P1-24: 非 win32 平台不启用 cmd.exe 包装，仍是 shell:false 的直启", async () => {
  const bin = "/opt/codex/codex.cmd";
  const { adapter, calls, getChild } = setup({ bin, platform: "linux", env: {} });
  const res = await adapter.send({ prompt: "hello & world | %PATH%", cwd: "/tmp/work" });

  assert.equal(res.ok, true);
  const { command, args, options } = calls[0];
  assert.equal(command, bin);
  assert.deepEqual(args, ["exec", "-"]);
  assert.equal(options.shell, false);
  assert.equal(options.windowsVerbatimArguments, undefined);
  assert.deepEqual(options.stdio, ["pipe", "pipe", "pipe"]);
  assert.equal(getChild().stdin.text(), "hello & world | %PATH%");
});

test("P1-24: 依赖注入 — env.CODEX_BIN 优先，且 ComSpec 取自注入的环境", async () => {
  const bin = "C:\\tools with space\\codex.cmd";
  const { adapter, calls } = setup({
    platform: "win32",
    env: { CODEX_BIN: bin, ComSpec: "D:\\Windows\\System32\\cmd.exe" },
    withFindBinary: false,
  });
  assert.equal(adapter.describe().binary, bin);
  const res = await adapter.send({ prompt: "hi & bye", cwd: "C:\\work" });
  assert.equal(res.ok, true);
  assert.equal(calls[0].command, "D:\\Windows\\System32\\cmd.exe");
  assert.deepEqual(calls[0].args, ["/d", "/s", "/c", `""${bin}" exec -"`]);
});

test("P1-24: 依赖注入 — 默认查找走 deps.resolveCommand('codex', platform)", async () => {
  const seen = [];
  let child;
  const adapter = createCodexAdapter({
    platform: "win32",
    env: {},
    resolveCommand: (cmd, platform) => {
      seen.push([cmd, platform]);
      return "C:\\resolved\\codex.exe";
    },
    spawn: (command, args, options) => {
      child = new FakeChild();
      seen.push(["spawn", command, args, options.shell]);
      return child;
    },
  });
  const res = await adapter.send({ prompt: "hello", cwd: "C:\\work" });
  assert.equal(res.ok, true);
  assert.deepEqual(seen[0], ["codex", "win32"]);
  assert.deepEqual(seen[1], ["spawn", "C:\\resolved\\codex.exe", ["exec", "-"], false]);
});

test("P1-24: stdin 已销毁（EPIPE/ERR_STREAM_DESTROYED）不会崩溃，send 仍返回 running，close 仍更新状态", async () => {
  let child;
  const adapter = createCodexAdapter({
    platform: "win32",
    env: { ComSpec: "cmd.exe" },
    findBinary: () => "C:\\bin\\codex.exe",
    spawn: () => {
      child = new FakeChild();
      child.stdin = new PassThrough();
      child.stdin.destroy();
      return child;
    },
  });

  const res = await adapter.send({ prompt: "hello 中文🚀", cwd: "C:\\work" });
  assert.equal(res.ok, true);
  assert.equal(res.sent, true);

  // 给销毁流上的异步 error 事件一个派发窗口；无监听器时这里会触发 uncaughtException
  await new Promise((resolve) => setTimeout(resolve, 30));

  let st = await adapter.status({ jobId: res.jobId });
  assert.equal(st.state, "running");

  child.emit("close", 0);
  st = await adapter.status({ jobId: res.jobId });
  assert.equal(st.state, "idle");
  assert.equal(st.exitCode, 0);
  assert.ok(st.finishedAt);
});

test("P1-24: stdin.write/end 同步抛错也被吞掉，send 正常返回", async () => {
  let child;
  const adapter = createCodexAdapter({
    platform: "win32",
    env: { ComSpec: "cmd.exe" },
    findBinary: () => "C:\\bin\\codex.exe",
    spawn: () => {
      child = new FakeChild();
      child.stdin = new EventEmitter();
      child.stdin.write = () => {
        throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      };
      child.stdin.end = () => {
        throw Object.assign(new Error("end EPIPE"), { code: "EPIPE" });
      };
      return child;
    },
  });

  const res = await adapter.send({ prompt: "hello", cwd: "C:\\work" });
  assert.equal(res.ok, true);
  assert.equal(res.state, "running");
  child.emit("close", 0);
  const st = await adapter.status({ jobId: res.jobId });
  assert.equal(st.state, "idle");
  assert.equal(st.exitCode, 0);
});

// ---------------------------------------------------------------------------
// P2-12：UTF-8 跨 chunk 解码
// ---------------------------------------------------------------------------

function feedBytes(stream, bytes, sizes) {
  let offset = 0;
  let i = 0;
  while (offset < bytes.length) {
    const size = sizes[i % sizes.length];
    i += 1;
    const end = Math.min(offset + size, bytes.length);
    stream.emit("data", Buffer.from(bytes.subarray(offset, end)));
    offset = end;
  }
}

test("P2-12: stdout/stderr 按单字节切片喂入 '中文🚀测试'，tail 完整且无 U+FFFD，close 更新 state/exitCode/finishedAt", async () => {
  const { adapter, getChild } = setup({ bin: "C:\\bin\\codex.exe" });
  const res = await adapter.send({ prompt: "hi", cwd: "C:\\work" });
  const child = getChild();

  const text = "中文🚀测试";
  const bytes = Buffer.from(text, "utf8");
  assert.equal(bytes.length, 16); // 3+3+4+3+3
  for (const byte of bytes) {
    const one = Buffer.from([byte]);
    child.stdout.emit("data", one);
    child.stderr.emit("data", one);
  }

  // close 之前：跨 chunk 已正确拼回，且不提前产生替换字符
  let st = await adapter.status({ jobId: res.jobId });
  assert.equal(st.stdoutTail, text);
  assert.equal(st.stderrTail, text);
  assert.equal(st.state, "running");
  assert.equal(st.exitCode, null);
  assert.equal(st.finishedAt, null);
  assert.ok(!st.stdoutTail.includes("\uFFFD"), "stdout 不应出现 U+FFFD");
  assert.ok(!st.stderrTail.includes("\uFFFD"), "stderr 不应出现 U+FFFD");
  assert.equal(st.stdoutTail.length, text.length);
  assert.equal(st.stderrTail.length, text.length);

  child.emit("close", 0);
  st = await adapter.status({ jobId: res.jobId });
  assert.equal(st.stdoutTail, text);
  assert.equal(st.stderrTail, text);
  assert.equal(st.state, "idle");
  assert.equal(st.exitCode, 0);
  assert.ok(st.finishedAt, "close 必须写入 finishedAt");
});

test("P2-12: 不等长切片 + stdout/stderr end + close 多次 flush 不重复", async () => {
  const { adapter, getChild } = setup({ bin: "C:\\bin\\codex.exe" });
  const res = await adapter.send({ prompt: "hi", cwd: "C:\\work" });
  const child = getChild();

  const outText = "中文🚀测试";
  const errText = "错误⚠️完成🎉";
  feedBytes(child.stdout, Buffer.from(outText, "utf8"), [1, 2, 3, 5, 4, 7, 1]);
  feedBytes(child.stderr, Buffer.from(errText, "utf8"), [5, 1, 3, 2, 9]);

  // 先 end 再 close：decoder.end() 可能被多次调用，但内容只追加一次
  child.stdout.emit("end");
  child.stderr.emit("end");
  child.stdout.emit("end");
  child.stderr.emit("end");
  child.emit("close", 0);
  child.emit("close", 0);

  const st = await adapter.status({ jobId: res.jobId });
  assert.equal(st.stdoutTail, outText);
  assert.equal(st.stderrTail, errText);
  assert.equal(st.state, "idle");
  assert.equal(st.exitCode, 0);
  assert.ok(!st.stdoutTail.includes("\uFFFD"));
  assert.ok(!st.stderrTail.includes("\uFFFD"));
});

test("P2-12: 半截多字节在 error 时 flush 一次；随后 close 不重复 flush；error 更新 state/finishedAt，close 更新 exitCode", async () => {
  const { adapter, getChild } = setup({ bin: "C:\\bin\\codex.exe" });
  const res = await adapter.send({ prompt: "hi", cwd: "C:\\work" });
  const child = getChild();

  // 0xE4 是“中”的首字节、0xE6 是“测”的首字节；后面没有续字节，flush 时各产生一个 U+FFFD
  child.stdout.emit("data", Buffer.from([0xe4]));
  child.stderr.emit("data", Buffer.from([0xe6]));

  child.emit("error", new Error("spawn boom"));
  let st = await adapter.status({ jobId: res.jobId });
  assert.equal(st.state, "error");
  assert.equal(st.exitCode, null);
  assert.ok(st.finishedAt, "error 必须写入 finishedAt");
  assert.equal(st.stdoutTail, "\uFFFD");
  assert.equal(st.stderrTail, "\uFFFDError: spawn boom");
  assert.equal((st.stdoutTail.match(/\uFFFD/g) || []).length, 1);
  assert.equal((st.stderrTail.match(/\uFFFD/g) || []).length, 1);

  const finishedAtAfterError = st.finishedAt;
  child.emit("close", 1);
  st = await adapter.status({ jobId: res.jobId });
  assert.equal(st.state, "error");
  assert.equal(st.exitCode, 1);
  assert.ok(st.finishedAt);
  assert.equal(st.stdoutTail, "\uFFFD", "close 不应再次 flush 出第二个 U+FFFD");
  assert.equal(st.stderrTail, "\uFFFDError: spawn boom", "close 不应重复追加 stderr");
  assert.equal((st.stdoutTail.match(/\uFFFD/g) || []).length, 1);
  assert.ok(typeof finishedAtAfterError === "string");
});

test("P2-12: 4 字节 emoji 恰好跨在 chunk 边界（2+2）也无 U+FFFD；普通 chunk 正常拼接", async () => {
  const { adapter, getChild } = setup({ bin: "C:\\bin\\codex.exe" });
  const res = await adapter.send({ prompt: "hi", cwd: "C:\\work" });
  const child = getChild();

  const rocket = Buffer.from("🚀", "utf8"); // f0 9f 9a 80
  assert.equal(rocket.length, 4);
  child.stdout.emit("data", rocket.subarray(0, 2));
  child.stderr.emit("data", Buffer.from("ab"));
  child.stdout.emit("data", rocket.subarray(2));
  child.stderr.emit("data", Buffer.from([0xe4, 0xb8]));
  child.stderr.emit("data", Buffer.from([0xad]));
  child.stdout.emit("data", Buffer.from("cd", "utf8"));

  child.emit("close", 0);
  const st = await adapter.status({ jobId: res.jobId });
  assert.equal(st.stdoutTail, "🚀cd");
  assert.equal(st.stderrTail, "ab中");
  assert.ok(!st.stdoutTail.includes("\uFFFD"));
  assert.ok(!st.stderrTail.includes("\uFFFD"));
});

// ---------------------------------------------------------------------------
// 兼容性回归
// ---------------------------------------------------------------------------

test("兼容性: 空 prompt / 未安装 / dryRun / describe / 默认 status / 非零退出码", async () => {
  const bin = "C:\\bin\\codex.exe";
  const { adapter, calls, getChild } = setup({ bin });

  // 空 prompt：不 spawn
  assert.deepEqual(await adapter.send({ prompt: "   " }), {
    worker: "codex",
    ok: false,
    reason: "empty_prompt",
  });
  assert.equal(calls.length, 0);

  // dryRun：不 spawn，返回原结构
  assert.deepEqual(await adapter.send({ prompt: "hello", dryRun: true, cwd: "C:\\w" }), {
    worker: "codex",
    ok: true,
    dryRun: true,
    binary: bin,
    cwd: "C:\\w",
  });
  assert.equal(calls.length, 0);

  // describe
  const desc = adapter.describe();
  assert.equal(desc.worker, "codex");
  assert.equal(desc.kind, "cli-exec");
  assert.equal(desc.available, true);
  assert.equal(desc.binary, bin);

  // 无任务时的 status
  let st = await adapter.status();
  assert.equal(st.worker, "codex");
  assert.equal(st.available, true);
  assert.equal(st.state, "idle");
  assert.equal(st.lastJob, null);

  // 第一个任务（默认 cwd = process.cwd()）
  const r1 = await adapter.send({ prompt: "first" });
  assert.equal(r1.jobId, "codex_1");
  assert.equal(r1.cwd, process.cwd());
  st = await adapter.status();
  assert.equal(st.jobId, "codex_1");
  assert.equal(st.state, "running");
  getChild().emit("close", 2);
  st = await adapter.status();
  assert.equal(st.state, "error");
  assert.equal(st.exitCode, 2);
  assert.ok(st.startedAt);
  assert.ok(st.finishedAt);

  // 第二个任务：jobId 递增，status() 默认取最近任务
  const r2 = await adapter.send({ prompt: "second", cwd: "C:\\work" });
  assert.equal(r2.jobId, "codex_2");
  st = await adapter.status();
  assert.equal(st.jobId, "codex_2");
  assert.equal(st.state, "running");
  assert.equal(st.cwd, "C:\\work");
  getChild().emit("close", 0);
  st = await adapter.status();
  assert.equal(st.state, "idle");
  assert.equal(st.exitCode, 0);

  // 旧 jobId 仍可查询
  const old = await adapter.status({ jobId: "codex_1" });
  assert.equal(old.state, "error");
  assert.equal(old.exitCode, 2);

  // 未安装：send/describe/status
  const none = createCodexAdapter({
    platform: "win32",
    env: {},
    findBinary: () => null,
    spawn: () => {
      throw new Error("must not spawn when binary is missing");
    },
  });
  assert.deepEqual(await none.send({ prompt: "x" }), {
    worker: "codex",
    ok: false,
    reason: "codex_not_installed",
  });
  assert.equal(none.describe().available, false);
  assert.equal(none.describe().binary, null);
  const noneStatus = await none.status();
  assert.equal(noneStatus.available, false);
  assert.equal(noneStatus.state, "unavailable");
  assert.equal(noneStatus.lastJob, null);
});

test("兼容性: 默认参数调用 createCodexAdapter() 仍可用（不注入任何依赖）", async () => {
  // 只读路径：status/describe 不会 spawn，也不会因默认依赖缺失而抛错
  const adapter = createCodexAdapter();
  assert.equal(typeof adapter.send, "function");
  assert.equal(typeof adapter.status, "function");
  assert.equal(typeof adapter.describe, "function");
  const desc = adapter.describe();
  assert.equal(desc.worker, "codex");
  assert.equal(typeof desc.available, "boolean");
  const st = await adapter.status();
  assert.equal(st.worker, "codex");
  assert.ok(["idle", "unavailable"].includes(st.state));
});

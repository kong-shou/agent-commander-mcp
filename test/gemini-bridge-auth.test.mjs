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

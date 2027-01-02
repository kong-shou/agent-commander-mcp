import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildGeminiAppUrl,
  createGeminiWebAdapter,
  evaluateAccountHealth,
  extractGeminiAccountIndex,
} from "../adapters/gemini-web.mjs";
import { acquireLease, listActiveLeases } from "../adapters/commander-leases.mjs";
import { isToolLimitSnapshot } from "../adapters/antigravity-wake.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptsDir = path.join(root, "scripts");
const statusSrc = fs.readFileSync(
  path.join(scriptsDir, "check_gemini_status.js"),
  "utf8"
);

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

function makeStatusEnv({
  href = "https://gemini.google.com/app",
  bodyText = "",
  textbox = true,
  buttons = [],
  responses = [],
  conversations = [],
  authContainers = [],
  uiNotices = [],
  title = "Gemini",
} = {}) {
  const buttonObjs = buttons.map((spec) => {
    const item = typeof spec === "string" ? { label: spec } : spec || {};
    const label = String(item.label || "");
    const aria = String(item.aria || "");
    const disabled = item.disabled === true;
    const visible = item.visible !== false;
    return {
      innerText: label,
      textContent: label,
      disabled,
      hidden: !visible,
      style: {},
      getAttribute(name) {
        if (name === "aria-label") return aria;
        if (name === "aria-disabled") return item.ariaDisabled ? "true" : "";
        if (name === "value") return String(item.value || "");
        return "";
      },
      getBoundingClientRect() {
        return { width: visible ? 40 : 0, height: visible ? 20 : 0 };
      },
    };
  });
  const textboxObj = textbox
    ? {
        innerText: "",
        textContent: "",
        style: {},
        getAttribute(name) {
          if (name === "aria-disabled") return "";
          if (name === "contenteditable") return "true";
          return "";
        },
        getBoundingClientRect() {
          return { width: 360, height: 48 };
        },
      }
    : null;
  const responseObjs = responses.map((value) => ({
    innerText: String(value || ""),
    textContent: String(value || ""),
  }));
  const conversationObjs = conversations.map((item) => {
    const spec = typeof item === "string" ? { text: item } : item || {};
    const text = String(spec.text !== undefined ? spec.text : spec.innerText || "");
    return {
      innerText: text,
      textContent: text,
      tagName: String(spec.tagName || ""),
      className: String(spec.className || ""),
      parentElement: null,
    };
  });
  const authContainerObjs = authContainers.map((item) => {
    const spec = typeof item === "string" ? { text: item } : item || {};
    const text = String(spec.text !== undefined ? spec.text : "");
    const visible = spec.visible !== false;
    return {
      innerText: text,
      textContent: text,
      hidden: !visible,
      style: {},
      parentElement: spec.parentConversationIndex !== undefined
        ? conversationObjs[spec.parentConversationIndex] || null
        : null,
      getAttribute(name) {
        if (name === "aria-hidden") return visible ? "" : "true";
        if (name === "class") return String(spec.className || "");
        return "";
      },
      getBoundingClientRect() {
        return { width: visible ? 320 : 0, height: visible ? 40 : 0 };
      },
    };
  });
  const uiNoticeObjs = uiNotices.map((item) => {
    const spec = typeof item === "string" ? { text: item } : item || {};
    const text = String(spec.text !== undefined ? spec.text : "");
    const visible = spec.visible !== false;
    const node = {
      innerText: text,
      textContent: text,
      hidden: !visible,
      style: {},
      tagName: String(spec.tagName || "DIV"),
      className: String(spec.className || "system-message"),
      parentElement: spec.parentResponseBody
        ? { tagName: "MESSAGE-CONTENT", className: "message-content", parentElement: null }
        : null,
      getAttribute(name) {
        if (name === "aria-hidden") return visible ? "" : "true";
        if (name === "class") return String(spec.className || "system-message");
        return "";
      },
      getBoundingClientRect() {
        return { width: visible ? 320 : 0, height: visible ? 40 : 0 };
      },
    };
    if (spec.containsResponseBody) {
      node.querySelector = (selector) =>
        /message-content|model-response-text/.test(selector) ? responseObjs[0] || {} : null;
    }
    return node;
  });
  const document = {
    title,
    body: { innerText: bodyText, textContent: bodyText },
    querySelector(selector) {
      if (/rich-textarea|输入提示|Enter a prompt/.test(selector)) return textboxObj;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === "button") return buttonObjs;
      if (selector.includes("a, [role=")) return buttonObjs;
      if (selector.includes("user-query") || selector.includes("conversation-container")) {
        return [...responseObjs, ...conversationObjs];
      }
      if (selector.includes("message-content") && !selector.includes("system-message")) {
        return responseObjs;
      }
      if (selector.includes("system-message")) return uiNoticeObjs;
      if (selector.includes('role="alert"')) return authContainerObjs;
      if (selector === "*") return [];
      return [];
    },
  };
  const location = {
    href,
    pathname: new URL(href).pathname,
  };
  return { document, location };
}

async function runStatus(options, env, { fetchImpl } = {}) {
  const fn = new Function(
    "document",
    "location",
    "setTimeout",
    "clearTimeout",
    "fetch",
    `return (${statusSrc})(${JSON.stringify(options)});`
  );
  return await fn(
    env.document,
    env.location,
    setTimeout,
    clearTimeout,
    fetchImpl ||
      (async () => {
        throw new Error("fetch should not be called when includeQuota=false");
      })
  );
}

function createAccountFake({
  tabs = [],
  statusByTarget = {},
  statusByAccount = {},
} = {}) {
  let created = 0;
  let generated = 0;
  const targets = tabs.map((tab) => ({
    type: "page",
    targetId: tab.targetId,
    url: tab.url,
    title: tab.title || "Gemini",
  }));
  const targetUrls = new Map(targets.map((target) => [target.targetId, target.url]));
  const statusCallsByTarget = new Map();
  const calls = {
    status: [],
    send: [],
    editor: [],
    create: [],
    close: [],
    order: [],
  };

  const resolveStatus = (targetId) => {
    const url = targetUrls.get(targetId) || "";
    const index = extractGeminiAccountIndex(url);
    let entry = statusByTarget[targetId];
    if (entry === undefined) entry = statusByAccount[index];
    if (typeof entry === "function") {
      const count = statusCallsByTarget.get(targetId) || 0;
      statusCallsByTarget.set(targetId, count + 1);
      entry = entry({ targetId, url, index, count });
    }
    const base =
      entry && typeof entry === "object"
        ? entry
        : {
            usable: true,
            authReason: null,
            quotaPercent: 80,
            lowQuota: false,
          };
    return {
      state: "idle",
      title: "Gemini",
      url,
      accountIndex: index,
      usable: true,
      authReason: null,
      quotaPercent: null,
      lowQuota: false,
      textboxReady: true,
      hasDraft: false,
      responseCount: 0,
      lastResponseTail: "",
      ...base,
      url: base.url === undefined ? url : base.url,
      accountIndex:
        base.accountIndex === undefined ? index : base.accountIndex,
    };
  };

  const cdp = {
    async send(method, params = {}) {
      if (method === "Target.getTargets") {
        return { targetInfos: targets.map((target) => ({ ...target })) };
      }
      if (method === "Target.createTarget") {
        created += 1;
        const targetId = `new-${created}`;
        const url = String(params.url || "");
        calls.create.push({ targetId, url });
        targets.push({ type: "page", targetId, url, title: "Gemini" });
        targetUrls.set(targetId, url);
        return { targetId };
      }
      if (method === "Target.closeTarget") {
        calls.close.push(params.targetId);
        const index = targets.findIndex((target) => target.targetId === params.targetId);
        if (index >= 0) targets.splice(index, 1);
        targetUrls.delete(params.targetId);
        return {};
      }
      throw new Error(`unexpected CDP method ${method}`);
    },
    close() {},
  };

  const readScript = (filePath) => {
    const base = path.basename(filePath);
    if (base === "check_gemini_status.js") return "__STATUS__";
    if (base === "send_gemini_prompt.js") return "__SEND__";
    return fs.readFileSync(filePath, "utf8");
  };

  const evalInTarget = async (cdpArg, targetId, expression) => {
    const text = String(expression);
    if (text.includes("__STATUS__")) {
      calls.status.push({ targetId, expression: text });
      calls.order.push("status");
      return resolveStatus(targetId);
    }
    if (text.includes("__SEND__")) {
      calls.send.push({ targetId, expression: text });
      calls.order.push("send");
      if (/"dryRun":true/.test(text)) {
        return {
          ok: true,
          dryRun: true,
          textboxReady: true,
          sendBtnReady: true,
          responseCountBefore: 0,
          base: "",
        };
      }
      let url = targetUrls.get(targetId) || "";
      if (/\/app\/?($|[?#])/.test(url)) {
        generated += 1;
        const index = extractGeminiAccountIndex(url);
        const prefix =
          index > 0
            ? `https://gemini.google.com/u/${index}/app/`
            : "https://gemini.google.com/app/";
        url = `${prefix}gen_${generated}`;
        targetUrls.set(targetId, url);
        const entry = targets.find((target) => target.targetId === targetId);
        if (entry) entry.url = url;
      }
      const sessionMatch = url.match(/\/app\/([a-zA-Z0-9_-]+)/);
      return {
        ok: true,
        sent: true,
        responseCountBefore: 0,
        lastResponseTailBefore: "",
        url,
        ...(sessionMatch ? { sessionId: sessionMatch[1] } : {}),
      };
    }
    if (text.includes("readyState")) {
      calls.editor.push({ targetId });
      calls.order.push("editor");
      return {
        ready: true,
        visible: true,
        readyState: "complete",
        href: targetUrls.get(targetId) || "",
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

function makeAccountAdapter(fake, geminiConfig = {}) {
  return createGeminiWebAdapter(scriptsDir, {
    cdp: fake.cdp,
    evalInTarget: fake.evalInTarget,
    readScript: fake.readScript,
    loadConfig: () => ({ workers: { geminiWeb: { ...geminiConfig } } }),
    sleep: async () => {},
  });
}

test("Gemini account URL helpers parse /u/0, /u/1, /u/2 and build app URLs", () => {
  assert.equal(
    extractGeminiAccountIndex("https://gemini.google.com/u/0/app"),
    0
  );
  assert.equal(
    extractGeminiAccountIndex("https://gemini.google.com/u/1/app/chat_abc?hl=zh"),
    1
  );
  assert.equal(
    extractGeminiAccountIndex("https://gemini.google.com/u/2/app"),
    2
  );
  assert.equal(
    extractGeminiAccountIndex("https://gemini.google.com/app/chat_0"),
    0
  );
  assert.equal(
    extractGeminiAccountIndex(
      "https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fgemini.google.com%2Fu%2F2%2Fapp"
    ),
    0
  );
  assert.equal(
    extractGeminiAccountIndex("https://gemini.google.com/u/2/apple"),
    0
  );
  assert.equal(extractGeminiAccountIndex("/u/1/app/chat_x"), 1);
  assert.equal(
    buildGeminiAppUrl(0),
    "https://gemini.google.com/app"
  );
  assert.equal(
    buildGeminiAppUrl(1),
    "https://gemini.google.com/u/1/app"
  );
  assert.equal(
    buildGeminiAppUrl(2),
    "https://gemini.google.com/u/2/app"
  );
});

test("evaluateAccountHealth rejects expired 90% account before trusting quota", () => {
  const expired = evaluateAccountHealth({
    usable: false,
    authReason: "session_expired",
    quotaPercent: 90,
    lowQuota: false,
  });
  assert.deepEqual(expired, {
    usable: false,
    quotaOk: false,
    quotaPercent: 90,
    reason: "session_expired",
  });

  assert.deepEqual(
    evaluateAccountHealth({
      usable: false,
      authReason: "login_required",
      quotaPercent: 2,
      lowQuota: true,
    }),
    {
      usable: false,
      quotaOk: false,
      quotaPercent: 2,
      reason: "login_required",
    }
  );
  assert.deepEqual(
    evaluateAccountHealth({ usable: true, quotaPercent: 4, lowQuota: false }),
    { usable: true, quotaOk: false, quotaPercent: 4, reason: "low_quota" }
  );
  assert.deepEqual(
    evaluateAccountHealth({ usable: true, quotaPercent: 5, lowQuota: false }),
    { usable: true, quotaOk: true, quotaPercent: 5, reason: null }
  );
  assert.deepEqual(
    evaluateAccountHealth(
      { usable: true, quotaPercent: 12, lowQuota: false },
      { minQuotaPercent: 15 }
    ),
    { usable: true, quotaOk: false, quotaPercent: 12, reason: "low_quota" }
  );
  // A numeric quotaPercent is authoritative: the script's legacy lowQuota
  // flag must not override the configured threshold.
  assert.deepEqual(
    evaluateAccountHealth({ usable: true, quotaPercent: 50, lowQuota: true }),
    { usable: true, quotaOk: true, quotaPercent: 50, reason: null }
  );
  // Without a numeric quotaPercent, lowQuota remains the fallback signal.
  assert.deepEqual(
    evaluateAccountHealth({ usable: true, lowQuota: true }),
    { usable: true, quotaOk: false, quotaPercent: null, reason: "low_quota" }
  );
  // Legacy status payloads without usable/quota fields remain sendable.
  assert.deepEqual(
    evaluateAccountHealth({ state: "idle", textboxReady: true }),
    { usable: true, quotaOk: true, quotaPercent: null, reason: null }
  );
});

test("check_gemini_status keeps legacy fields and adds account diagnostics", async () => {
  const env = makeStatusEnv({
    href: "https://gemini.google.com/u/2/app/chat_existing",
    bodyText: "Ready to chat",
    textbox: true,
    buttons: [{ label: "Send", aria: "Send" }],
  });
  const res = await runStatus({ includeQuota: false }, env);
  for (const key of [
    "state",
    "title",
    "url",
    "sessionId",
    "model",
    "quotaPercent",
    "lowQuota",
    "quotaReset",
    "weeklyPercent",
    "weeklyReset",
    "tier",
    "lastBridgeOp",
    "textboxReady",
    "hasDraft",
    "canSend",
    "stopBtn",
    "busyNodes",
    "hasPendingPermission",
    "hasToolLimit",
    "hasError",
    "responseCount",
    "lastResponseTail",
  ]) {
    assert.equal(Object.hasOwn(res, key), true, `missing legacy field ${key}`);
  }
  assert.equal(res.state, "idle");
  assert.equal(res.sessionId, "chat_existing");
  assert.equal(res.textboxReady, true);
  assert.equal(res.canSend, true);
  assert.equal(res.quotaPercent, null);
  assert.equal(res.lowQuota, false);
  assert.equal(res.accountIndex, 2);
  assert.equal(res.usable, true);
  assert.equal(res.authReason, null);
});

test("check_gemini_status classifies login, expiry, editor and account failures", async () => {
  const loginUrl = await runStatus(
    { includeQuota: false },
    makeStatusEnv({
      href: "https://accounts.google.com/ServiceLogin?continue=x",
      textbox: true,
    })
  );
  assert.equal(loginUrl.usable, false);
  assert.equal(loginUrl.authReason, "login_required");

  const expired = await runStatus(
    { includeQuota: false },
    makeStatusEnv({
      href: "https://gemini.google.com/u/1/app",
      bodyText: "会话已过期，请重新登录",
      textbox: false,
    })
  );
  assert.equal(expired.accountIndex, 1);
  assert.equal(expired.usable, false);
  assert.equal(expired.authReason, "session_expired");

  const signInButton = await runStatus(
    { includeQuota: false },
    makeStatusEnv({
      href: "https://gemini.google.com/u/1/app",
      textbox: false,
      buttons: [{ label: "Sign in", aria: "Sign in" }],
    })
  );
  assert.equal(signInButton.usable, false);
  assert.equal(signInButton.authReason, "login_required");

  const emptyPage = await runStatus(
    { includeQuota: false },
    makeStatusEnv({
      href: "https://gemini.google.com/u/2/app",
      bodyText: "Something went wrong",
      textbox: false,
    })
  );
  assert.equal(emptyPage.accountIndex, 2);
  assert.equal(emptyPage.usable, false);
  assert.equal(emptyPage.authReason, "editor_unavailable");

  const accountError = await runStatus(
    { includeQuota: false },
    makeStatusEnv({
      href: "https://gemini.google.com/app",
      bodyText: "Account error. This account is disabled.",
      textbox: false,
    })
  );
  assert.equal(accountError.usable, false);
  assert.equal(accountError.authReason, "account_error");

  const responseMentionsExpiry = await runStatus(
    { includeQuota: false },
    makeStatusEnv({
      href: "https://gemini.google.com/u/2/app/chat_ok",
      bodyText: "Answer: Session expired",
      responses: ["Answer: Session expired"],
      textbox: true,
    })
  );
  assert.equal(responseMentionsExpiry.usable, true);
  assert.equal(responseMentionsExpiry.authReason, null);
});

test("check_gemini_status preserves quota fields, account prefix and XSRF flow", async () => {
  const requests = [];
  const fetchImpl = async (url, options = {}) => {
    requests.push({ url, options });
    if (url.endsWith("/xsrfToken")) {
      return { ok: true, text: async () => "xsrf-token-123" };
    }
    return {
      ok: true,
      text: async () =>
        ")]}'\n" +
        JSON.stringify([
          {
            data: {
              viewer: {
                if_can_see_usage_limits: {
                  rpcs: {
                    getUsageInfo: {
                      subscriptionTier: "Google AI Pro",
                      pools: [
                        {
                          poolType: "GXU_FIVE_HOURLY",
                          percentageUsed: 0.25,
                          gxu: {
                            windowRefreshesAt: "2099-01-01T00:00:00.000Z",
                          },
                        },
                        {
                          poolType: "GXU_WEEKLY",
                          percentageUsed: 0.9,
                          gxu: {
                            windowRefreshesAt: "2099-01-08T00:00:00.000Z",
                          },
                        },
                      ],
                    },
                  },
                },
              },
            },
          },
        ]),
    };
  };
  const res = await runStatus(
    { includeQuota: true },
    makeStatusEnv({
      href: "https://gemini.google.com/u/2/app/chat_existing",
      textbox: true,
    }),
    { fetchImpl }
  );
  assert.equal(requests.length, 2);
  assert.equal(
    requests[0].url,
    "https://gemini.google.com/u/2/_/BardChatUi/graphql/xsrfToken"
  );
  assert.equal(
    requests[1].url,
    "https://gemini.google.com/u/2/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery"
  );
  assert.equal(
    requests[1].options.headers["X-Framework-XSRF-Token"],
    "xsrf-token-123"
  );
  assert.equal(JSON.parse(requests[1].options.body).variables.includeUsageLimits, true);
  assert.equal(res.accountIndex, 2);
  assert.equal(res.usable, true);
  assert.equal(res.authReason, null);
  assert.equal(res.quotaPercent, 75);
  // Weekly remaining is 10% (used 90%): low under the legacy <=15 default.
  assert.equal(res.lowQuota, true);
  assert.equal(res.weeklyPercent, 10);
  assert.equal(res.tier, "Google AI Pro");
  assert.equal(typeof res.quotaReset, "string");
  assert.equal(typeof res.weeklyReset, "string");

  const failed = await runStatus(
    { includeQuota: true },
    makeStatusEnv({ href: "https://gemini.google.com/app", textbox: true }),
    { fetchImpl: async () => ({ ok: false, text: async () => "" }) }
  );
  assert.equal(failed.quotaPercent, null);
  assert.equal(failed.lowQuota, false);
  assert.equal(failed.weeklyPercent, null);
  assert.equal(failed.usable, true);
});

test("gemini-web adapter: switches from low quota to healthy account and opens fresh session", async () => {
  await withTempLeaseEnv("acm-accounts-switch-", async () => {
    const fake = createAccountFake({
      tabs: [
        {
          targetId: "t0",
          url: "https://gemini.google.com/u/0/app/chat0",
          title: "Gemini 0",
        },
        {
          targetId: "t1",
          url: "https://gemini.google.com/u/1/app/chat1",
          title: "Gemini 1",
        },
        {
          targetId: "t2",
          url: "https://gemini.google.com/u/2/app/chat2",
          title: "Gemini 2",
        },
      ],
      statusByAccount: {
        0: {
          usable: true,
          authReason: null,
          quotaPercent: 4,
          lowQuota: true,
        },
        1: {
          usable: false,
          authReason: "session_expired",
          quotaPercent: 90,
          lowQuota: false,
        },
        2: {
          usable: true,
          authReason: null,
          quotaPercent: 82,
          lowQuota: false,
        },
      },
    });
    const adapter = makeAccountAdapter(fake);
    const sent = await adapter.send({
      prompt: "switch task",
      targetId: "t0",
      conversationId: "conv-switch",
      jobKey: "job-switch",
      accounts: [0, 1, 2],
      authWaitMs: 0,
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.sent, true);
    assert.equal(sent.targetId, "new-1");
    assert.match(sent.url, /\/u\/2\/app\//);
    assert.deepEqual(sent.switchedAccount, {
      from: 0,
      to: 2,
      reason: "low_quota",
      fromQuota: 4,
      toQuota: 82,
    });
    assert.deepEqual(sent.skippedAccounts, [
      { accountIndex: 1, reason: "session_expired", quotaPercent: 90 },
    ]);
    assert.deepEqual(sent.recommendedAccounts, [
      { accountIndex: 2, quotaPercent: 82, usable: true, reason: null },
    ]);
    assert.deepEqual(
      fake.calls.create.map((item) => item.url),
      ["https://gemini.google.com/u/2/app"]
    );
    assert.deepEqual(
      fake.calls.editor.map((item) => item.targetId),
      ["new-1"]
    );
    assert.deepEqual(
      fake.calls.send.map((item) => item.targetId),
      ["new-1"]
    );
    assert.equal(fake.calls.order.slice(-1)[0], "send");
    assert.equal(
      fake.calls.status.some((item) => item.targetId === "t0"),
      true
    );
    assert.equal(
      fake.calls.status.some((item) => item.targetId === "t1"),
      true
    );
    const leases = listActiveLeases();
    assert.equal(
      leases.some((lease) => lease.resourceKey === "gemini-web:tab:new-1"),
      true
    );
    assert.equal(
      leases.some((lease) => lease.resourceKey === "gemini-web:tab:t0"),
      false
    );
    adapter.close();
  });
});

test("gemini-web adapter: expired current account with 90% quota switches for auth reason", async () => {
  await withTempLeaseEnv("acm-accounts-expired-", async () => {
    const fake = createAccountFake({
      tabs: [
        {
          targetId: "t0",
          url: "https://gemini.google.com/u/0/app/chat0",
          title: "Gemini 0",
        },
        {
          targetId: "t1",
          url: "https://gemini.google.com/u/1/app/chat1",
          title: "Gemini 1",
        },
      ],
      statusByAccount: {
        0: {
          usable: false,
          authReason: "session_expired",
          quotaPercent: 90,
          lowQuota: false,
        },
        1: {
          usable: true,
          authReason: null,
          quotaPercent: 70,
          lowQuota: false,
        },
      },
    });
    const adapter = makeAccountAdapter(fake);
    const sent = await adapter.send({
      prompt: "expired current account",
      targetId: "t0",
      conversationId: "conv-expired",
      jobKey: "job-expired",
      accounts: [0, 1],
      authWaitMs: 0,
    });
    assert.equal(sent.ok, true);
    assert.deepEqual(sent.switchedAccount, {
      from: 0,
      to: 1,
      reason: "session_expired",
      fromQuota: 90,
      toQuota: 70,
    });
    assert.deepEqual(sent.recommendedAccounts, [
      { accountIndex: 1, quotaPercent: 70, usable: true, reason: null },
    ]);
    assert.deepEqual(sent.skippedAccounts, []);
    assert.match(sent.url, /\/u\/1\/app\//);
    adapter.close();
  });
});

test("gemini-web adapter: honors minQuotaPercent override and config candidateAccounts", async () => {
  await withTempLeaseEnv("acm-accounts-threshold-", async () => {
    const fake = createAccountFake({
      tabs: [
        {
          targetId: "t0",
          url: "https://gemini.google.com/u/0/app/chat0",
          title: "Gemini 0",
        },
      ],
      statusByAccount: {
        0: {
          usable: true,
          authReason: null,
          quotaPercent: 12,
          lowQuota: false,
        },
        1: {
          usable: true,
          authReason: null,
          quotaPercent: 20,
          lowQuota: false,
        },
      },
    });
    const adapter = makeAccountAdapter(fake, {
      accounts: [0, 1],
      candidateAccounts: [1],
      minQuotaPercent: 15,
    });
    const sent = await adapter.send({
      prompt: "threshold task",
      targetId: "t0",
      conversationId: "conv-threshold",
      jobKey: "job-threshold",
      authWaitMs: 0,
    });
    assert.equal(sent.ok, true);
    assert.deepEqual(sent.switchedAccount, {
      from: 0,
      to: 1,
      reason: "low_quota",
      fromQuota: 12,
      toQuota: 20,
    });
    assert.deepEqual(
      fake.calls.create.map((item) => item.url),
      ["https://gemini.google.com/u/1/app"]
    );
    adapter.close();
  });
});

test("gemini-web adapter: candidateAccounts probes fresh tabs and closes dead login page", async () => {
  await withTempLeaseEnv("acm-accounts-probe-", async () => {
    const fake = createAccountFake({
      tabs: [
        {
          targetId: "t0",
          url: "https://gemini.google.com/u/0/app/chat0",
          title: "Gemini 0",
        },
      ],
      statusByAccount: {
        0: {
          usable: true,
          authReason: null,
          quotaPercent: 3,
          lowQuota: true,
        },
        1: {
          usable: false,
          authReason: "session_expired",
          quotaPercent: 95,
          lowQuota: false,
        },
        2: {
          usable: true,
          authReason: null,
          quotaPercent: 60,
          lowQuota: false,
        },
      },
    });
    const adapter = makeAccountAdapter(fake);
    const sent = await adapter.send({
      prompt: "probe candidate tabs",
      targetId: "t0",
      conversationId: "conv-probe",
      jobKey: "job-probe",
      candidateAccounts: [1, 2],
      accounts: [0, 1, 2],
      authWaitMs: 0,
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.targetId, "new-2");
    assert.deepEqual(sent.switchedAccount, {
      from: 0,
      to: 2,
      reason: "low_quota",
      fromQuota: 3,
      toQuota: 60,
    });
    assert.deepEqual(sent.skippedAccounts, [
      { accountIndex: 1, reason: "session_expired", quotaPercent: 95 },
    ]);
    assert.deepEqual(
      fake.calls.create.map((item) => item.url),
      [
        "https://gemini.google.com/u/1/app",
        "https://gemini.google.com/u/2/app",
      ]
    );
    assert.deepEqual(fake.calls.close, ["new-1"]);
    assert.equal(
      fake.calls.close.includes("new-2"),
      false
    );
    adapter.close();
  });
});

test("gemini-web adapter: no available account returns complete diagnostics without sending", async () => {
  await withTempLeaseEnv("acm-accounts-none-", async () => {
    const fake = createAccountFake({
      tabs: [
        {
          targetId: "t0",
          url: "https://gemini.google.com/u/0/app/chat0",
          title: "Gemini 0",
        },
        {
          targetId: "t1",
          url: "https://gemini.google.com/u/1/app/chat1",
          title: "Gemini 1",
        },
        {
          targetId: "t2",
          url: "https://gemini.google.com/u/2/app/chat2",
          title: "Gemini 2",
        },
      ],
      statusByAccount: {
        0: {
          usable: true,
          authReason: null,
          quotaPercent: 4,
          lowQuota: true,
        },
        1: {
          usable: false,
          authReason: "session_expired",
          quotaPercent: 90,
          lowQuota: false,
        },
        2: {
          usable: true,
          authReason: null,
          quotaPercent: 2,
          lowQuota: true,
        },
      },
    });
    const adapter = makeAccountAdapter(fake);
    const res = await adapter.send({
      prompt: "no healthy account",
      targetId: "t0",
      conversationId: "conv-none",
      jobKey: "job-none",
      accounts: [0, 1, 2],
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "no_available_account");
    assert.deepEqual(res.currentAccount, {
      accountIndex: 0,
      usable: true,
      authReason: null,
      quotaPercent: 4,
      reason: "low_quota",
    });
    assert.deepEqual(res.recommendedAccounts, []);
    assert.deepEqual(res.skippedAccounts, [
      { accountIndex: 1, reason: "session_expired", quotaPercent: 90 },
      { accountIndex: 2, reason: "low_quota", quotaPercent: 2 },
    ]);
    assert.equal(fake.calls.send.length, 0);
    assert.equal(fake.calls.create.length, 0);
    assert.equal(
      listActiveLeases().some((lease) => lease.conversationId === "conv-none"),
      false
    );
    adapter.close();
  });
});

test("gemini-web adapter: autoSwitchAccount=false never opens probe tabs", async () => {
  await withTempLeaseEnv("acm-accounts-noswitch-", async () => {
    const fake = createAccountFake({
      tabs: [
        {
          targetId: "t0",
          url: "https://gemini.google.com/u/0/app/chat0",
          title: "Gemini 0",
        },
      ],
      statusByAccount: {
        0: {
          usable: true,
          authReason: null,
          quotaPercent: 1,
          lowQuota: true,
        },
        1: {
          usable: true,
          authReason: null,
          quotaPercent: 80,
          lowQuota: false,
        },
      },
    });
    const adapter = makeAccountAdapter(fake);
    const res = await adapter.send({
      prompt: "no new probe tabs",
      targetId: "t0",
      conversationId: "conv-noswitch",
      jobKey: "job-noswitch",
      accounts: [0, 1],
      candidateAccounts: [1],
      autoSwitchAccount: false,
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "no_available_account");
    assert.deepEqual(res.skippedAccounts, [
      { accountIndex: 1, reason: "not_open", quotaPercent: null },
    ]);
    assert.equal(fake.calls.create.length, 0);
    assert.equal(fake.calls.close.length, 0);
    assert.equal(fake.calls.send.length, 0);
    adapter.close();
  });
});

test("gemini-web adapter: disableAccountSwitch=true bypasses account preflight", async () => {
  await withTempLeaseEnv("acm-accounts-disabled-", async () => {
    const fake = createAccountFake({
      tabs: [
        {
          targetId: "t0",
          url: "https://gemini.google.com/u/0/app/chat0",
          title: "Gemini 0",
        },
      ],
      statusByAccount: {
        0: {
          usable: false,
          authReason: "session_expired",
          quotaPercent: 0,
          lowQuota: true,
        },
      },
    });
    const adapter = makeAccountAdapter(fake);
    const res = await adapter.send({
      prompt: "forced current account",
      targetId: "t0",
      conversationId: "conv-disabled",
      jobKey: "job-disabled",
      accounts: [0, 1],
      disableAccountSwitch: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.sent, true);
    assert.equal(fake.calls.status.length, 0);
    assert.equal(fake.calls.send.length, 1);
    assert.equal("switchedAccount" in res, false);
    adapter.close();
  });
});

test("gemini-web adapter: dryRun skips account preflight", async () => {
  await withTempLeaseEnv("acm-accounts-dry-", async () => {
    const fake = createAccountFake({
      tabs: [
        {
          targetId: "t0",
          url: "https://gemini.google.com/u/0/app/chat0",
          title: "Gemini 0",
        },
      ],
      statusByAccount: {
        0: {
          usable: false,
          authReason: "login_required",
          quotaPercent: 0,
          lowQuota: true,
        },
      },
    });
    const adapter = makeAccountAdapter(fake);
    const res = await adapter.send({
      prompt: "dry run",
      targetId: "t0",
      conversationId: "conv-dry-accounts",
      jobKey: "job-dry-accounts",
      accounts: [0, 1],
      dryRun: true,
    });
    assert.equal(res.dryRun, true);
    assert.equal(fake.calls.status.length, 0);
    assert.equal(fake.calls.create.length, 0);
    adapter.close();
  });
});

test("evaluateAccountHealth requires both five-hour and weekly pools to meet the threshold", () => {
  assert.deepEqual(
    evaluateAccountHealth(
      { usable: true, quotaPercent: 80, weeklyPercent: 3, lowQuota: false },
      { minQuotaPercent: 5 }
    ),
    {
      usable: true,
      quotaOk: false,
      quotaPercent: 80,
      weeklyPercent: 3,
      effectiveQuotaPercent: 3,
      reason: "low_quota",
    }
  );
  assert.deepEqual(
    evaluateAccountHealth(
      { usable: true, quotaPercent: 12, lowQuota: true },
      { minQuotaPercent: 5 }
    ),
    { usable: true, quotaOk: true, quotaPercent: 12, reason: null }
  );
  assert.deepEqual(
    evaluateAccountHealth(
      { usable: true, quotaPercent: 12, weeklyPercent: 80, lowQuota: true },
      { minQuotaPercent: 5 }
    ),
    {
      usable: true,
      quotaOk: true,
      quotaPercent: 12,
      weeklyPercent: 80,
      effectiveQuotaPercent: 12,
      reason: null,
    }
  );
  assert.deepEqual(
    evaluateAccountHealth(
      { usable: true, quotaPercent: 12, weeklyPercent: 80, lowQuota: false },
      { minQuotaPercent: 15 }
    ),
    {
      usable: true,
      quotaOk: false,
      quotaPercent: 12,
      weeklyPercent: 80,
      effectiveQuotaPercent: 12,
      reason: "low_quota",
    }
  );
});

test("check_gemini_status ignores expiry/login phrases in prompts and history while the editor is usable", async () => {
  const env = makeStatusEnv({
    href: "https://gemini.google.com/u/2/app/chat_alive",
    bodyText: "请先登录 会话已过期 session expired 无法登录 Account error",
    textbox: true,
    buttons: [{ label: "Sign in", aria: "Sign in" }],
    conversations: [
      {
        text: "请先登录 会话已过期 session expired 无法登录 Account error",
        tagName: "USER-QUERY",
      },
    ],
    responses: ["session expired"],
  });
  const res = await runStatus({ includeQuota: false }, env);
  assert.equal(res.usable, true);
  assert.equal(res.authReason, null);
});

test("check_gemini_status empty-editor body fallback strips conversations but still reads visible auth alerts", async () => {
  const history =
    "请先登录 会话已过期 session expired Account error. This account is disabled.";
  const fromHistory = await runStatus(
    { includeQuota: false },
    makeStatusEnv({
      href: "https://gemini.google.com/u/1/app",
      textbox: false,
      bodyText: `${history} Loading workspace`,
      conversations: [{ text: history, tagName: "CONVERSATION-CONTAINER" }],
    })
  );
  assert.equal(fromHistory.usable, false);
  assert.equal(fromHistory.authReason, "editor_unavailable");

  const fromAlert = await runStatus(
    { includeQuota: false },
    makeStatusEnv({
      href: "https://gemini.google.com/u/1/app",
      textbox: false,
      bodyText: "Loading workspace",
      authContainers: [{ text: "Session expired. Please sign in again." }],
    })
  );
  assert.equal(fromAlert.usable, false);
  assert.equal(fromAlert.authReason, "session_expired");

  const hiddenAlert = await runStatus(
    { includeQuota: false },
    makeStatusEnv({
      href: "https://gemini.google.com/u/1/app",
      textbox: false,
      bodyText: "Loading workspace",
      authContainers: [{ text: "Session expired", visible: false }],
    })
  );
  assert.equal(hiddenAlert.usable, false);
  assert.equal(hiddenAlert.authReason, "editor_unavailable");
});

test("check_gemini_status uses options.minQuotaPercent for lowQuota and the legacy <=15 default otherwise", async () => {
  const fetchWith = (fiveUsed, weeklyUsed) => async (url) => {
    if (String(url).endsWith("/xsrfToken")) {
      return { ok: true, text: async () => "token-123" };
    }
    return {
      ok: true,
      text: async () =>
        ")]}'\n" +
        JSON.stringify([
          {
            data: {
              viewer: {
                if_can_see_usage_limits: {
                  rpcs: {
                    getUsageInfo: {
                      subscriptionTier: "Google AI Pro",
                      pools: [
                        { poolType: "GXU_FIVE_HOURLY", percentageUsed: fiveUsed },
                        { poolType: "GXU_WEEKLY", percentageUsed: weeklyUsed },
                      ],
                    },
                  },
                },
              },
            },
          },
        ]),
    };
  };
  const makeEnv = () =>
    makeStatusEnv({
      href: "https://gemini.google.com/u/1/app",
      textbox: true,
    });

  const atFive = await runStatus(
    { includeQuota: true, minQuotaPercent: 5 },
    makeEnv(),
    { fetchImpl: fetchWith(0.88, 0.2) }
  );
  assert.equal(atFive.quotaPercent, 12);
  assert.equal(atFive.weeklyPercent, 80);
  assert.equal(atFive.lowQuota, false);

  const atFifteen = await runStatus(
    { includeQuota: true, minQuotaPercent: 15 },
    makeEnv(),
    { fetchImpl: fetchWith(0.88, 0.2) }
  );
  assert.equal(atFifteen.quotaPercent, 12);
  assert.equal(atFifteen.lowQuota, true);

  const weeklyLow = await runStatus(
    { includeQuota: true, minQuotaPercent: 5 },
    makeEnv(),
    { fetchImpl: fetchWith(0.2, 0.97) }
  );
  assert.equal(weeklyLow.quotaPercent, 80);
  assert.equal(weeklyLow.weeklyPercent, 3);
  assert.equal(weeklyLow.lowQuota, true);
});

test("gemini-web leases: job B newChat on the same conversation keeps job A tab and chat leases", async () => {
  await withTempLeaseEnv("acm-lease-newchat-", async () => {
    const fake = createAccountFake({
      tabs: [
        {
          targetId: "tA",
          url: "https://gemini.google.com/u/0/app/chatA",
          title: "Gemini A",
        },
      ],
    });
    const adapter = makeAccountAdapter(fake);
    const a = await adapter.send({
      prompt: "task A",
      targetId: "tA",
      conversationId: "conv-shared",
      jobKey: "job-A",
    });
    assert.equal(a.ok, true);
    assert.equal(a.sent, true);
    let leases = listActiveLeases();
    assert.equal(
      leases.some(
        (lease) => lease.resourceKey === "gemini-web:tab:tA" && lease.jobKey === "job-A"
      ),
      true
    );
    assert.equal(
      leases.some(
        (lease) =>
          lease.resourceKey === "gemini-web:chat:chatA" && lease.jobKey === "job-A"
      ),
      true
    );

    const b = await adapter.send({
      prompt: "task B",
      newChat: true,
      conversationId: "conv-shared",
      jobKey: "job-B",
      authWaitMs: 0,
    });
    assert.equal(b.ok, true);
    assert.equal(b.sent, true);
    assert.equal(b.sessionId, "gen_1");
    leases = listActiveLeases();
    assert.equal(
      leases.some(
        (lease) => lease.resourceKey === "gemini-web:tab:tA" && lease.jobKey === "job-A"
      ),
      true,
      "job A tab lease must survive job B's newChat switch"
    );
    assert.equal(
      leases.some(
        (lease) =>
          lease.resourceKey === "gemini-web:chat:chatA" && lease.jobKey === "job-A"
      ),
      true,
      "job A chat lease must survive job B's newChat switch"
    );
    assert.equal(
      leases.some(
        (lease) => lease.resourceKey === "gemini-web:tab:new-1" && lease.jobKey === "job-B"
      ),
      true
    );
    assert.equal(
      leases.some(
        (lease) =>
          lease.resourceKey === "gemini-web:chat:gen_1" && lease.jobKey === "job-B"
      ),
      true
    );
    adapter.close();
  });
});

test("gemini-web leases: job B explicit sessionId keeps job A leases on other tabs and chats", async () => {
  await withTempLeaseEnv("acm-lease-session-", async () => {
    const fake = createAccountFake({
      tabs: [
        {
          targetId: "tA",
          url: "https://gemini.google.com/u/0/app/chatA",
          title: "Gemini A",
        },
        {
          targetId: "tB",
          url: "https://gemini.google.com/u/0/app/chatB",
          title: "Gemini B",
        },
      ],
    });
    const adapter = makeAccountAdapter(fake);
    const a = await adapter.send({
      prompt: "task A",
      targetId: "tA",
      conversationId: "conv-shared",
      jobKey: "job-A",
    });
    assert.equal(a.ok, true);
    const b = await adapter.send({
      prompt: "task B",
      sessionId: "chatB",
      conversationId: "conv-shared",
      jobKey: "job-B",
    });
    assert.equal(b.ok, true);
    assert.equal(b.targetId, "tB");
    const leases = listActiveLeases();
    for (const [resourceKey, jobKey] of [
      ["gemini-web:tab:tA", "job-A"],
      ["gemini-web:chat:chatA", "job-A"],
      ["gemini-web:tab:tB", "job-B"],
      ["gemini-web:chat:chatB", "job-B"],
    ]) {
      assert.equal(
        leases.some(
          (lease) => lease.resourceKey === resourceKey && lease.jobKey === jobKey
        ),
        true,
        `${resourceKey} (${jobKey}) should remain leased`
      );
    }
    adapter.close();
  });
});

test("gemini-web leases: same jobKey old leases are precisely released on newChat switch", async () => {
  await withTempLeaseEnv("acm-lease-samejob-", async () => {
    acquireLease({
      resourceKey: "gemini-web:tab:tOld",
      worker: "gemini-web",
      targetId: "tOld",
      conversationId: "conv-same",
      jobKey: "job-J",
    });
    acquireLease({
      resourceKey: "gemini-web:chat:oldChat",
      worker: "gemini-web",
      targetId: "tOld",
      sessionId: "oldChat",
      conversationId: "conv-same",
      jobKey: "job-J",
    });
    acquireLease({
      resourceKey: "gemini-web:tab:tOther",
      worker: "gemini-web",
      targetId: "tOther",
      conversationId: "conv-other",
      jobKey: "job-other",
    });
    const fake = createAccountFake({ tabs: [] });
    const adapter = makeAccountAdapter(fake);
    const res = await adapter.send({
      prompt: "new chat for same job",
      newChat: true,
      conversationId: "conv-same",
      jobKey: "job-J",
      authWaitMs: 0,
    });
    assert.equal(res.ok, true);
    assert.equal(res.sent, true);
    const leases = listActiveLeases();
    assert.equal(
      leases.some((lease) => lease.resourceKey === "gemini-web:tab:tOld"),
      false
    );
    assert.equal(
      leases.some((lease) => lease.resourceKey === "gemini-web:chat:oldChat"),
      false
    );
    assert.equal(
      leases.some(
        (lease) => lease.resourceKey === "gemini-web:tab:new-1" && lease.jobKey === "job-J"
      ),
      true
    );
    assert.equal(
      leases.some(
        (lease) => lease.resourceKey === "gemini-web:chat:gen_1" && lease.jobKey === "job-J"
      ),
      true
    );
    assert.equal(
      leases.some(
        (lease) => lease.resourceKey === "gemini-web:tab:tOther" && lease.jobKey === "job-other"
      ),
      true
    );
    adapter.close();
  });
});

test("gemini-web leases: active lease owned by another jobKey makes target busy and blocks send", async () => {
  await withTempLeaseEnv("acm-lease-busy-", async () => {
    acquireLease({
      resourceKey: "gemini-web:tab:tA",
      worker: "gemini-web",
      targetId: "tA",
      conversationId: "conv-shared",
      jobKey: "job-A",
    });
    acquireLease({
      resourceKey: "gemini-web:chat:chatA",
      worker: "gemini-web",
      targetId: "tA",
      sessionId: "chatA",
      conversationId: "conv-shared",
      jobKey: "job-A",
    });
    const fake = createAccountFake({
      tabs: [
        {
          targetId: "tA",
          url: "https://gemini.google.com/u/0/app/chatA",
          title: "Gemini A",
        },
      ],
    });
    const adapter = makeAccountAdapter(fake);
    const res = await adapter.send({
      prompt: "must not send",
      targetId: "tA",
      sessionId: "chatA",
      conversationId: "conv-shared",
      jobKey: "job-B",
      authWaitMs: 0,
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "no_free_gemini_tab");
    assert.equal(res.busy, true);
    assert.equal(fake.calls.send.length, 0);
    let leases = listActiveLeases();
    assert.equal(
      leases.some(
        (lease) => lease.resourceKey === "gemini-web:tab:tA" && lease.jobKey === "job-A"
      ),
      true
    );
    assert.equal(
      leases.some(
        (lease) =>
          lease.resourceKey === "gemini-web:chat:chatA" && lease.jobKey === "job-A"
      ),
      true
    );
    assert.equal(
      leases.some((lease) => lease.jobKey === "job-B"),
      false
    );

    // No jobKey on the caller must not release the owner's active leases either.
    const resNoKey = await adapter.send({
      prompt: "still must not send",
      targetId: "tA",
      sessionId: "chatA",
      conversationId: "conv-shared",
      authWaitMs: 0,
    });
    assert.equal(resNoKey.ok, false);
    assert.equal(resNoKey.reason, "no_free_gemini_tab");
    assert.equal(resNoKey.busy, true);
    assert.equal(fake.calls.send.length, 0);
    leases = listActiveLeases();
    assert.equal(
      leases.some(
        (lease) => lease.resourceKey === "gemini-web:tab:tA" && lease.jobKey === "job-A"
      ),
      true
    );
    assert.equal(
      leases.some(
        (lease) =>
          lease.resourceKey === "gemini-web:chat:chatA" && lease.jobKey === "job-A"
      ),
      true
    );
    adapter.close();
  });
});

test("gemini-web adapter: fresh candidate tab waits for editor readiness before probing status", async () => {
  await withTempLeaseEnv("acm-accounts-editor-", async () => {
    const fake = createAccountFake({
      tabs: [
        {
          targetId: "t0",
          url: "https://gemini.google.com/u/0/app/chat0",
          title: "Gemini 0",
        },
      ],
      statusByAccount: {
        0: { usable: true, authReason: null, quotaPercent: 2, lowQuota: true },
        1: { usable: true, authReason: null, quotaPercent: 85, lowQuota: false },
      },
    });
    const baseEval = fake.evalInTarget;
    let editorPolls = 0;
    let candidateEditorReady = false;
    let statusProbedBeforeReady = false;
    const evalInTarget = async (cdpArg, targetId, expression) => {
      const text = String(expression);
      if (text.includes("readyState")) {
        editorPolls += 1;
        if (editorPolls >= 3) candidateEditorReady = true;
        if (!candidateEditorReady) {
          return {
            ready: false,
            visible: false,
            readyState: "interactive",
            href: "https://gemini.google.com/u/1/app",
            title: "Gemini",
          };
        }
        return {
          ready: true,
          visible: true,
          readyState: "complete",
          href: "https://gemini.google.com/u/1/app",
          title: "Gemini",
        };
      }
      if (
        text.includes("__STATUS__") &&
        targetId === "new-1" &&
        !candidateEditorReady
      ) {
        // Simulates the real status script seeing an unmounted editor while
        // the fresh tab is still loading.
        statusProbedBeforeReady = true;
        return {
          state: "idle",
          title: "Gemini",
          url: "https://gemini.google.com/u/1/app",
          accountIndex: 1,
          usable: false,
          authReason: "editor_unavailable",
          quotaPercent: null,
          lowQuota: false,
          textboxReady: false,
          hasDraft: false,
          responseCount: 0,
          lastResponseTail: "",
        };
      }
      return baseEval(cdpArg, targetId, expression);
    };
    const adapter = createGeminiWebAdapter(scriptsDir, {
      cdp: fake.cdp,
      evalInTarget,
      readScript: fake.readScript,
      loadConfig: () => ({ workers: { geminiWeb: {} } }),
      sleep: async () => {},
    });
    const sent = await adapter.send({
      prompt: "wait for editor before probe",
      targetId: "t0",
      conversationId: "conv-editor",
      jobKey: "job-editor",
      candidateAccounts: [1],
      authWaitMs: 0,
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.sent, true);
    assert.equal(sent.targetId, "new-1");
    assert.equal(sent.switchedAccount.to, 1);
    assert.ok(editorPolls >= 3);
    assert.equal(statusProbedBeforeReady, false);
    assert.deepEqual(sent.skippedAccounts, []);
    assert.equal(fake.calls.close.includes("new-1"), false);
    adapter.close();
  });
});

test("gemini-web adapter: transient editor_unavailable probe results are retried, not treated as auth failure", async () => {
  await withTempLeaseEnv("acm-accounts-editor-retry-", async () => {
    const fake = createAccountFake({
      tabs: [
        {
          targetId: "t0",
          url: "https://gemini.google.com/u/0/app/chat0",
          title: "Gemini 0",
        },
      ],
      statusByAccount: {
        0: { usable: true, authReason: null, quotaPercent: 2, lowQuota: true },
        1: ({ count }) =>
          count === 0
            ? {
                usable: false,
                authReason: "editor_unavailable",
                quotaPercent: null,
                lowQuota: false,
                textboxReady: false,
              }
            : {
                usable: true,
                authReason: null,
                quotaPercent: 75,
                lowQuota: false,
              },
      },
    });
    const adapter = makeAccountAdapter(fake);
    const sent = await adapter.send({
      prompt: "retry transient editor status",
      targetId: "t0",
      conversationId: "conv-editor-retry",
      jobKey: "job-editor-retry",
      candidateAccounts: [1],
      authWaitMs: 0,
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.sent, true);
    assert.equal(sent.switchedAccount.to, 1);
    assert.deepEqual(sent.skippedAccounts, []);
    assert.equal(
      fake.calls.status.filter((item) => item.targetId === "new-1").length >= 2,
      true
    );
    adapter.close();
  });
});

test("gemini-web adapter: ranks healthy candidates by worst pool and recommends weekly-aware entries", async () => {
  await withTempLeaseEnv("acm-accounts-rank-", async () => {
    const fake = createAccountFake({
      tabs: [
        {
          targetId: "t0",
          url: "https://gemini.google.com/u/0/app/chat0",
          title: "Gemini 0",
        },
        {
          targetId: "t1",
          url: "https://gemini.google.com/u/1/app/chat1",
          title: "Gemini 1",
        },
        {
          targetId: "t2",
          url: "https://gemini.google.com/u/2/app/chat2",
          title: "Gemini 2",
        },
      ],
      statusByAccount: {
        0: {
          usable: true,
          authReason: null,
          quotaPercent: 80,
          weeklyPercent: 3,
          lowQuota: false,
        },
        1: {
          usable: true,
          authReason: null,
          quotaPercent: 90,
          weeklyPercent: 10,
          lowQuota: false,
        },
        2: {
          usable: true,
          authReason: null,
          quotaPercent: 70,
          weeklyPercent: 60,
          lowQuota: false,
        },
      },
    });
    const adapter = makeAccountAdapter(fake);
    const sent = await adapter.send({
      prompt: "rank accounts by worst pool",
      targetId: "t0",
      conversationId: "conv-rank",
      jobKey: "job-rank",
      accounts: [0, 1, 2],
      authWaitMs: 0,
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.sent, true);
    assert.deepEqual(sent.switchedAccount, {
      from: 0,
      to: 2,
      reason: "low_quota",
      fromQuota: 80,
      toQuota: 70,
    });
    assert.deepEqual(sent.recommendedAccounts, [
      {
        accountIndex: 2,
        quotaPercent: 70,
        usable: true,
        reason: null,
        weeklyPercent: 60,
        effectiveQuotaPercent: 60,
      },
      {
        accountIndex: 1,
        quotaPercent: 90,
        usable: true,
        reason: null,
        weeklyPercent: 10,
        effectiveQuotaPercent: 10,
      },
    ]);
    assert.deepEqual(
      fake.calls.create.map((item) => item.url),
      ["https://gemini.google.com/u/2/app"]
    );
    assert.equal(sent.targetId, "new-1");
    assert.match(sent.url, /\/u\/2\/app\//);
    assert.deepEqual(sent.skippedAccounts, []);
    adapter.close();
  });
});

test("gemini-web adapter: closes unselected healthy probe tabs after choosing the best candidate", async () => {
  await withTempLeaseEnv("acm-accounts-temp-close-", async () => {
    const fake = createAccountFake({
      tabs: [
        {
          targetId: "t0",
          url: "https://gemini.google.com/u/0/app/chat0",
          title: "Gemini 0",
        },
      ],
      statusByAccount: {
        0: { usable: true, authReason: null, quotaPercent: 1, lowQuota: true },
        1: { usable: true, authReason: null, quotaPercent: 60, lowQuota: false },
        2: { usable: true, authReason: null, quotaPercent: 80, lowQuota: false },
      },
    });
    const adapter = makeAccountAdapter(fake);
    const sent = await adapter.send({
      prompt: "probe two healthy candidates",
      targetId: "t0",
      conversationId: "conv-two-temp",
      jobKey: "job-two-temp",
      candidateAccounts: [1, 2],
      accounts: [0, 1, 2],
      authWaitMs: 0,
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.sent, true);
    assert.equal(sent.targetId, "new-2");
    assert.match(sent.url, /\/u\/2\/app\//);
    assert.deepEqual(sent.skippedAccounts, []);
    assert.deepEqual(
      fake.calls.create.map((item) => item.url),
      [
        "https://gemini.google.com/u/1/app",
        "https://gemini.google.com/u/2/app",
      ]
    );
    assert.deepEqual(fake.calls.close, ["new-1"]);
    assert.equal(fake.calls.close.includes("new-2"), false);
    adapter.close();
  });
});

test("gemini-web adapter: openTarget closes its new tab when the editor never becomes ready", async () => {
  await withTempLeaseEnv("acm-open-fail-", async () => {
    const fake = createAccountFake({ tabs: [] });
    const baseEval = fake.evalInTarget;
    const evalInTarget = async (cdpArg, targetId, expression) => {
      const text = String(expression);
      if (text.includes("readyState")) {
        return {
          ready: false,
          visible: false,
          readyState: "loading",
          href: targetId === "new-1" ? "https://gemini.google.com/app" : "",
          title: "Gemini",
        };
      }
      return baseEval(cdpArg, targetId, expression);
    };
    const adapter = createGeminiWebAdapter(scriptsDir, {
      cdp: fake.cdp,
      evalInTarget,
      readScript: fake.readScript,
      loadConfig: () => ({ workers: { geminiWeb: {} } }),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))),
      editorReadyTimeoutMs: 40,
    });
    const res = await adapter.send({
      prompt: "never ready",
      newChat: true,
      conversationId: "conv-open-fail",
      jobKey: "job-open-fail",
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "gemini_editor_not_ready");
    assert.equal(res.targetId, "new-1");
    assert.deepEqual(fake.calls.create.map((item) => item.url), [
      "https://gemini.google.com/app",
    ]);
    assert.deepEqual(fake.calls.close, ["new-1"]);
    assert.equal(fake.calls.send.length, 0);
    assert.equal(
      listActiveLeases().some((lease) => lease.conversationId === "conv-open-fail"),
      false
    );
    adapter.close();
  });
});

test("gemini-web adapter: newChat followed by no_available_account closes the fresh tab and releases leases", async () => {
  await withTempLeaseEnv("acm-newchat-noaccount-", async () => {
    const fake = createAccountFake({
      tabs: [
        {
          targetId: "t0",
          url: "https://gemini.google.com/u/0/app/chat0",
          title: "Gemini 0",
        },
      ],
      statusByAccount: {
        0: { usable: true, authReason: null, quotaPercent: 1, lowQuota: true },
        1: { usable: true, authReason: null, quotaPercent: 2, lowQuota: true },
      },
    });
    const adapter = makeAccountAdapter(fake);
    const res = await adapter.send({
      prompt: "no healthy account after new chat",
      newChat: true,
      conversationId: "conv-newchat-none",
      jobKey: "job-newchat-none",
      candidateAccounts: [1],
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "no_available_account");
    assert.equal(res.targetId, "new-1");
    assert.equal(fake.calls.send.length, 0);
    assert.equal(fake.calls.close.includes("new-1"), true);
    assert.equal(fake.calls.close.includes("new-2"), true);
    assert.equal(
      listActiveLeases().some((lease) => lease.conversationId === "conv-newchat-none"),
      false
    );
    adapter.close();
  });
});

test("gemini-web adapter: closes the switched target when re-acquiring its lease fails as busy", async () => {
  await withTempLeaseEnv("acm-switch-busy-", async () => {
    acquireLease({
      resourceKey: "gemini-web:tab:new-1",
      worker: "gemini-web",
      targetId: "new-1",
      conversationId: "other-conv",
      jobKey: "other-job",
    });
    const fake = createAccountFake({
      tabs: [
        {
          targetId: "t0",
          url: "https://gemini.google.com/u/0/app/chat0",
          title: "Gemini 0",
        },
      ],
      statusByAccount: {
        0: { usable: true, authReason: null, quotaPercent: 1, lowQuota: true },
        1: { usable: true, authReason: null, quotaPercent: 85, lowQuota: false },
      },
    });
    const adapter = makeAccountAdapter(fake);
    const res = await adapter.send({
      prompt: "switch target is busy",
      targetId: "t0",
      conversationId: "conv-switch-busy",
      jobKey: "job-switch-busy",
      candidateAccounts: [1],
      authWaitMs: 0,
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "no_free_gemini_tab");
    assert.equal(res.busy, true);
    assert.equal(res.targetId, "new-1");
    assert.equal(fake.calls.send.length, 0);
    assert.deepEqual(fake.calls.close, ["new-1"]);
    const leases = listActiveLeases();
    assert.equal(
      leases.some(
        (lease) =>
          lease.resourceKey === "gemini-web:tab:new-1" && lease.jobKey === "other-job"
      ),
      true
    );
    assert.equal(
      leases.some((lease) => lease.conversationId === "conv-switch-busy"),
      false
    );
    adapter.close();
  });
});

test("check_gemini_status flags structured toolLimitUi for a standalone UI notice even after a long reply", async () => {
  const longReply =
    "已完成大部分实现并运行了相关检查。".repeat(30) +
    "接下来还需要收尾。";
  assert.ok(longReply.length > 200);
  const env = makeStatusEnv({
    href: "https://gemini.google.com/u/1/app/chat_limit",
    textbox: true,
    responses: [longReply],
    uiNotices: [{ text: "工具调用已达上限，请稍后重试", className: "system-message" }],
  });
  const res = await runStatus({ includeQuota: false }, env);
  assert.equal(res.toolLimitUi, true);
  assert.equal(res.toolLimitSignal, "ui");
  assert.equal(res.hasToolLimit, true);
  assert.equal(res.state, "tool_limit");
  assert.equal(isToolLimitSnapshot(res), true);
});

test("check_gemini_status ignores quoted tool-limit wording in message-content and in-body/containing notices", async () => {
  const quoted =
    "任务已经完成。说明：页面偶尔出现的“工具调用已达上限 / tool call limit”只是提示文案，" +
    "我在这里引用它是为了解释错误处理逻辑，并非本任务失败。".repeat(3);
  const fromBody = await runStatus(
    { includeQuota: false },
    makeStatusEnv({
      href: "https://gemini.google.com/u/1/app/chat_ok",
      textbox: true,
      responses: [quoted],
    })
  );
  assert.notEqual(fromBody.toolLimitUi, true);
  assert.equal(fromBody.toolLimitSignal, null);
  assert.equal(isToolLimitSnapshot(fromBody), false);

  const insideResponse = await runStatus(
    { includeQuota: false },
    makeStatusEnv({
      href: "https://gemini.google.com/u/1/app/chat_ok",
      textbox: true,
      responses: [quoted],
      uiNotices: [{ text: "工具调用已达上限", parentResponseBody: true }],
    })
  );
  assert.notEqual(insideResponse.toolLimitUi, true);
  assert.equal(isToolLimitSnapshot(insideResponse), false);

  const wrappingResponse = await runStatus(
    { includeQuota: false },
    makeStatusEnv({
      href: "https://gemini.google.com/u/1/app/chat_ok",
      textbox: true,
      responses: [quoted],
      uiNotices: [{ text: "工具调用已达上限", containsResponseBody: true }],
    })
  );
  assert.notEqual(wrappingResponse.toolLimitUi, true);
  assert.equal(isToolLimitSnapshot(wrappingResponse), false);

  const hiddenNotice = await runStatus(
    { includeQuota: false },
    makeStatusEnv({
      href: "https://gemini.google.com/u/1/app/chat_ok",
      textbox: true,
      responses: [quoted],
      uiNotices: [{ text: "工具调用已达上限", visible: false }],
    })
  );
  assert.notEqual(hiddenNotice.toolLimitUi, true);
  assert.equal(isToolLimitSnapshot(hiddenNotice), false);
});

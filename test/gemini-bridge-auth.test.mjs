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
import { createGeminiWebAdapter, extractGeminiChatId } from "../adapters/gemini-web.mjs";
import { releaseByJobKey } from "../adapters/commander-leases.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptsDir = path.join(root, "scripts");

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

function createDirectSendFake({ tabs = [] } = {}) {
  let created = 0;
  let generated = 0;
  const targets = tabs.map((tab) => ({
    type: "page",
    targetId: tab.targetId,
    url: tab.url,
    title: tab.title || "Gemini",
  }));
  const targetUrls = new Map(targets.map((t) => [t.targetId, t.url]));
  const calls = { eval: [], scripts: [], order: [] };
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
    calls.scripts.push(base);
    if (base === "authorize_gemini_bridge.js") {
      throw new Error("legacy authorize_gemini_bridge.js must not be read");
    }
    if (base === "check_gemini_status.js") return "__STATUS__";
    if (base === "send_gemini_prompt.js") return "__SEND__";
    return fs.readFileSync(filePath, "utf8");
  };
  const evalInTarget = async (cdpArg, targetId, expression) => {
    const text = String(expression);
    calls.eval.push({ targetId, expression: text });
    if (text.includes("__SEND__")) {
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
    if (text.includes("__STATUS__")) {
      return { state: "idle", textboxReady: true, hasDraft: false };
    }
    if (text.includes("readyState")) {
      calls.order.push("editor");
      return {
        ready: true,
        visible: true,
        readyState: "complete",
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

function makeDirectAdapter(fake, geminiConfig = {}) {
  return createGeminiWebAdapter(scriptsDir, {
    cdp: fake.cdp,
    evalInTarget: fake.evalInTarget,
    readScript: fake.readScript,
    loadConfig: () => ({ workers: { geminiWeb: { ...geminiConfig } } }),
    sleep: async () => {},
  });
}

test("legacy Gemini-Bridge authorize script is removed", () => {
  assert.equal(fs.existsSync(path.join(scriptsDir, "authorize_gemini_bridge.js")), false);
});

test("gemini-web adapter: newChat opens /app and directly sends the prompt (no legacy auth/ticket step)", async () => {
  await withTempLeaseEnv("acm-direct-send-", async () => {
    const fake = createDirectSendFake({ tabs: [] });
    const adapter = makeDirectAdapter(fake);
    const sent = await adapter.send({
      prompt: "real task",
      newChat: true,
      conversationId: "conv-direct-1",
      autoAuthorizeBridge: true,
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.sent, true);
    assert.equal(sent.sessionId, "gen_1");
    assert.equal("bridgeAuth" in sent, false);
    assert.deepEqual(fake.calls.order, ["editor", "send"]);
    assert.equal(fake.calls.scripts.includes("authorize_gemini_bridge.js"), false);
    releaseByJobKey(sent.leaseJobKey);
    adapter.close();
  });
});

test("gemini-web adapter: existing tab sends directly with no auth status polling", async () => {
  await withTempLeaseEnv("acm-direct-existing-", async () => {
    const fake = createDirectSendFake({
      tabs: [{ targetId: "t1", url: "https://gemini.google.com/app/chat1", title: "Gemini" }],
    });
    const adapter = makeDirectAdapter(fake, { autoAuthorizeBridge: true });
    const sent = await adapter.send({
      prompt: "follow up",
      targetId: "t1",
      conversationId: "conv-direct-2",
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.sent, true);
    assert.deepEqual(fake.calls.order, ["send"]);
    assert.equal("bridgeAuth" in sent, false);
    releaseByJobKey(sent.leaseJobKey);
    adapter.close();
  });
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

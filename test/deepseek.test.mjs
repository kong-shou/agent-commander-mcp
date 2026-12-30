import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  createDeepSeekAdapter,
  normalizePermission,
  parsePermissionText,
} from "../adapters/deepseek.mjs";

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

test("deepseek send: workspace name match + provider/model shorthand, no old workspace create", async () => {
  const handlers = {
    "GET /workspaces": () => ({
      ok: true,
      workspaces: [{ id: "w1", title: "小鲸鱼2号", path: "D:\\dsh\\x", sessionIds: ["old"] }],
    }),
    "POST /session/create": (body) => ({
      ok: true,
      sessionId: "sess1",
      cwd: "D:\\dsh\\x",
      workspaceId: body.workspaceId,
      title: "T",
      model: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
      warnings: [],
    }),
    "POST /send": () => ({ ok: true, accepted: true }),
  };
  await withBridge(handlers, async (bridge) => {
    const adapter = createDeepSeekAdapter();
    const res = await adapter.send({
      prompt: "hi",
      workspace: "小鲸鱼2号",
      model: "opencode-go/deepseek-v4.1-flash",
    });
    assert.equal(res.ok, true);
    assert.equal(res.sent, true);
    assert.equal(res.sessionId, "sess1");
    assert.equal(res.jobId, "sess1");
    assert.equal(res.workspaceId, "w1");
    assert.equal(res.cwd, "D:\\dsh\\x");
    assert.equal(res.model, "opencode-go/deepseek-v4.1-flash");
    assert.equal(res.workspaceCreated, false);
    const createCall = bridge.calls.find((c) => c.method === "POST" && c.path === "/session/create");
    assert.equal(createCall.body.workspaceId, "w1");
    assert.equal(createCall.body.provider, "opencode-go");
    assert.equal(createCall.body.model, "deepseek-v4.1-flash");
    assert.equal(createCall.body.cwd, undefined);
    assert.equal(
      bridge.calls.some((c) => c.method === "POST" && c.path === "/workspace/create"),
      false
    );
    const sendCall = bridge.calls.find((c) => c.method === "POST" && c.path === "/send");
    assert.equal(sendCall.body.sessionId, "sess1");
    assert.equal(sendCall.body.text, "hi");
  });
});

test("deepseek send: workspace local path not registered auto-creates in one step", async () => {
  const handlers = {
    "GET /workspaces": () => ({ ok: true, workspaces: [] }),
    "POST /workspace/create": (body) => ({
      ok: true,
      workspace: { id: "w9", title: "Proj", path: body.path },
    }),
    "POST /session/create": (body) => ({
      ok: true,
      sessionId: "sess2",
      cwd: "D:\\New Work\\Proj",
      workspaceId: body.workspaceId,
      title: "t",
      model: null,
      warnings: [],
    }),
    "POST /send": () => ({ ok: true, accepted: true }),
  };
  await withBridge(handlers, async (bridge) => {
    const adapter = createDeepSeekAdapter();
    const res = await adapter.send({ prompt: "hi", workspace: "D:\\New Work\\Proj" });
    assert.equal(res.ok, true);
    assert.equal(res.workspaceId, "w9");
    assert.equal(res.workspaceCreated, true);
    assert.equal(res.cwd, "D:\\New Work\\Proj");
    const wsCreate = bridge.calls.find((c) => c.method === "POST" && c.path === "/workspace/create");
    assert.deepEqual(wsCreate.body, { path: "D:\\New Work\\Proj" });
    const createCall = bridge.calls.find((c) => c.method === "POST" && c.path === "/session/create");
    assert.equal(createCall.body.workspaceId, "w9");
  });
});

test("deepseek send: legacy workspacePath matches existing path and workspaceId-only backfills cwd", async () => {
  const handlers = {
    "GET /workspaces": () => ({
      ok: true,
      workspaces: [{ id: "w1", title: "X", path: "D:\\Work\\Proj", sessionIds: [] }],
    }),
    "POST /session/create": (body) => ({
      ok: true,
      sessionId: "sess3",
      cwd: body.workspaceId === "w1" ? "D:\\Work\\Proj" : "D:\\WS\\FromBridge",
      workspaceId: body.workspaceId || null,
      title: "t",
      model: null,
      warnings: [],
    }),
    "POST /send": () => ({ ok: true, accepted: true }),
  };
  await withBridge(handlers, async (bridge) => {
    const adapter = createDeepSeekAdapter();
    const res = await adapter.send({ prompt: "hi", workspacePath: "d:/work/proj/" });
    assert.equal(res.ok, true);
    assert.equal(res.workspaceId, "w1");
    assert.equal(
      bridge.calls.some((c) => c.method === "POST" && c.path === "/workspace/create"),
      false
    );
    assert.equal(res.cwd, "D:\\Work\\Proj");

    const adapter2 = createDeepSeekAdapter();
    const res2 = await adapter2.send({ prompt: "hi", workspaceId: "w2" });
    assert.equal(res2.ok, true);
    assert.equal(res2.workspaceId, "w2");
    assert.equal(res2.cwd, "D:\\WS\\FromBridge");
    const createCall = bridge.calls.filter((c) => c.method === "POST" && c.path === "/session/create").pop();
    assert.equal(createCall.body.workspaceId, "w2");
    assert.equal(createCall.body.cwd, undefined);
  });
});

test("deepseek send: unknown non-path workspace name fails without creating", async () => {
  const handlers = {
    "GET /workspaces": () => ({ ok: true, workspaces: [] }),
    "POST /session/create": () => ({ ok: true, sessionId: "nope" }),
  };
  await withBridge(handlers, async (bridge) => {
    const adapter = createDeepSeekAdapter();
    const res = await adapter.send({ prompt: "hi", workspace: "不存在的项目名" });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "bridge_create_failed");
    assert.match(res.error, /workspace_not_found/);
    assert.equal(
      bridge.calls.some((c) => c.path === "/workspace/create" || c.path === "/session/create"),
      false
    );
  });
});

test("deepseek compact status: flattened error/pendingInput, string model, no promptPreview/bridge", async () => {
  const handlers = {
    "GET /state": () => ({
      running: false,
      lastReply: { text: "final", at: 1 },
      error: null,
      model: { provider: "p", model: "m", reasoningEffort: "high" },
      pendingInput: [],
    }),
  };
  await withBridge(handlers, async () => {
    const adapter = createDeepSeekAdapter();
    const st = await adapter.status({ sessionId: "abc" });
    assert.equal(st.state, "idle");
    assert.equal(st.model, "p/m (high)");
    assert.equal(st.bridge, undefined);
    assert.equal(st.pendingInput, undefined);
    assert.equal(st.error, undefined);
    assert.equal(st.jobId, "abc");
    assert.equal(st.sessionId, "abc");
    assert.equal(st.exitCode, 0);
    assert.equal(st.stdoutTail, "final");
  });
});

test("deepseek dsh_control: compact/verbose/limit workspaces/models/commands and model shorthand", async () => {
  const handlers = {
    "GET /workspaces": () => ({
      ok: true,
      ready: true,
      workspaces: [
        {
          id: "w1",
          title: "Proj",
          path: "D:\\Proj",
          createdAt: "t0",
          updatedAt: "t1",
          sessionIds: ["s1", "s2", "s3", "s4"],
        },
        { id: "w2", title: "Two", path: "D:\\Two", sessionIds: [] },
      ],
    }),
    "GET /models": (body, url) => ({
      ok: true,
      default: { provider: "p", model: "m0" },
      selected: { provider: "p", model: "m1", reasoningEffort: "high" },
      groups: [
        {
          id: "p",
          name: "P",
          models: [
            {
              id: "m1",
              name: "M1",
              description: "desc1",
              reasoning: { efforts: [{ id: "low" }, { id: "max" }] },
            },
            { id: "m2", description: "desc2" },
          ],
        },
      ],
    }),
    "GET /commands": () => ({
      ok: true,
      commands: [{ name: "compact", description: "x".repeat(100) }],
      skills: [{ name: "seedline", desc: "y".repeat(100) }],
      warnings: [],
    }),
    "POST /model": (body) => ({ ok: true, selected: { provider: body.provider, model: body.model } }),
    "POST /session/create": (body) => ({ ok: true, sessionId: "new-sess", cwd: null, workspaceId: null, title: null, model: null, warnings: [] }),
  };
  await withBridge(handlers, async (bridge) => {
    const adapter = createDeepSeekAdapter();

    const wsDef = await adapter.control({ action: "workspaces" });
    assert.equal(wsDef.workspaces.length, 2);
    assert.deepEqual(wsDef.workspaces[0], {
      id: "w1",
      title: "Proj",
      path: "D:\\Proj",
      sessions: 4,
      recent: ["s1", "s2", "s3"],
    });
    assert.equal(wsDef.workspaces[0].sessionIds, undefined);
    const wsVerbose = await adapter.control({ action: "workspaces", verbose: true });
    assert.deepEqual(wsVerbose.workspaces[0].sessionIds, ["s1", "s2", "s3", "s4"]);
    const wsLimit = await adapter.control({ action: "workspaces", limit: 1 });
    assert.equal(wsLimit.workspaces.length, 1);

    const modelsDef = await adapter.control({ action: "models" });
    assert.equal(modelsDef.default, "p/m0");
    assert.equal(modelsDef.selected, "p/m1");
    assert.deepEqual(modelsDef.groups, [{ id: "p", models: ["m1 [low|max]", "m2"] }]);
    const modelsVerbose = await adapter.control({ action: "models", verbose: true });
    assert.equal(modelsVerbose.groups[0].models[0].description, "desc1");
    const modelsLimit = await adapter.control({ action: "models", limit: 1 });
    assert.equal(modelsLimit.groups[0].models.length, 1);

    const cmdsDef = await adapter.control({ action: "commands", limit: 1 });
    assert.equal(cmdsDef.commands.length, 1);
    assert.ok(cmdsDef.commands[0].startsWith("/compact: "));
    assert.ok(cmdsDef.commands[0].length <= "/compact: ".length + 60);
    assert.ok(cmdsDef.skills[0].length <= "seedline: ".length + 60);
    const cmdsVerbose = await adapter.control({ action: "commands", verbose: true });
    assert.equal(cmdsVerbose.commands[0].description.length, 100);

    const setRes = await adapter.control({
      action: "set_model",
      sessionId: "s1",
      model: "opencode-go/deepseek-v4.1-flash",
    });
    assert.equal(setRes.ok, true);
    const modelCall = bridge.calls.find((c) => c.method === "POST" && c.path === "/model");
    assert.equal(modelCall.body.provider, "opencode-go");
    assert.equal(modelCall.body.model, "deepseek-v4.1-flash");

    const createRes = await adapter.control({
      action: "create_session",
      cwd: "D:\\x",
      model: "opencode-go/deepseek-v4.1-flash",
    });
    assert.equal(createRes.ok, true);
    const createCall = bridge.calls.find((c) => c.method === "POST" && c.path === "/session/create");
    assert.equal(createCall.body.provider, "opencode-go");
    assert.equal(createCall.body.model, "deepseek-v4.1-flash");
    assert.equal(createCall.body.cwd, "D:\\x");
  });
});

test("normalizePermission aliases and /permission text parser", () => {
  for (const [input, expected] of [
    ["full", "danger-full-access"],
    ["all", "danger-full-access"],
    ["完全权限", "danger-full-access"],
    ["danger-full-access", "danger-full-access"],
    ["workspace", "workspace-write"],
    ["workspace-write", "workspace-write"],
    ["readonly", "read-only"],
    ["read-only", "read-only"],
    ["auto", "auto"],
    ["default", "default"],
  ]) {
    assert.equal(normalizePermission(input), expected, `alias ${input}`);
    assert.equal(normalizePermission(String(input).toUpperCase()), expected, `upper ${input}`);
  }
  assert.equal(normalizePermission(""), "");

  const parsed = parsePermissionText(
    "current preset danger-full-access (available: read-only, workspace-write, danger-full-access, auto)"
  );
  assert.equal(parsed.current, "danger-full-access");
  assert.deepEqual(parsed.options, [
    "read-only",
    "workspace-write",
    "danger-full-access",
    "auto",
  ]);
  assert.equal(parsePermissionText("current preset: readonly (available: readonly)").current, "read-only");
});

test("deepseek dsh_control permission_get / permission_set use new bridge endpoints", async () => {
  const handlers = {
    "GET /permission": (body, url) => ({
      ok: true,
      sessionId: url.searchParams.get("sessionId"),
      current: "workspace-write",
      defaultPreset: "workspace-write",
      options: ["read-only", "workspace-write", "danger-full-access", "auto"],
    }),
    "POST /permission": (body) => {
      body.permission = normalizePermission(body.permission);
      return { ok: true, sessionId: body.sessionId, current: body.permission };
    },
  };
  await withBridge(handlers, async (bridge) => {
    const adapter = createDeepSeekAdapter();
    const got = await adapter.control({ action: "permission_get", sessionId: "s1" });
    assert.equal(got.ok, true);
    assert.equal(got.sessionId, "s1");
    assert.equal(got.current, "workspace-write");
    assert.equal(got.defaultPreset, "workspace-write");
    assert.deepEqual(got.options, ["read-only", "workspace-write", "danger-full-access", "auto"]);
    const getCall = bridge.calls.find((c) => c.method === "GET" && c.path === "/permission");
    assert.equal(getCall.query.get("sessionId"), "s1");

    const set = await adapter.control({
      action: "permission_set",
      sessionId: "s1",
      permission: "readonly",
    });
    assert.equal(set.ok, true);
    assert.equal(set.current, "read-only");
    const postCall = bridge.calls.find((c) => c.method === "POST" && c.path === "/permission");
    assert.deepEqual(postCall.body, { sessionId: "s1", permission: "read-only" });
  });
});

test("deepseek dsh_control permission_get/set fall back to /send slash command on old bridge 404", async () => {
  const handlers = {
    "POST /send": (body) => {
      if (body.text === "/permission") {
        return {
          ok: true,
          command: true,
          result: {
            kind: "text",
            text: "current preset danger-full-access (available: read-only, workspace-write, danger-full-access, auto)",
          },
        };
      }
      if (body.text.startsWith("/permission ")) {
        return {
          ok: true,
          command: true,
          result: { kind: "text", text: `permission set to ${body.text.split(" ")[1]}` },
        };
      }
      return { ok: true, accepted: true };
    },
  };
  await withBridge(
    handlers,
    async (bridge) => {
      const adapter = createDeepSeekAdapter();
      const got = await adapter.control({ action: "permission_get", sessionId: "old-s1" });
      assert.equal(got.ok, true);
      assert.equal(got.current, "danger-full-access");
      assert.deepEqual(got.options, [
        "read-only",
        "workspace-write",
        "danger-full-access",
        "auto",
      ]);
      const set = await adapter.control({
        action: "permission_set",
        sessionId: "old-s1",
        permission: "完全权限",
      });
      assert.equal(set.ok, true);
      assert.equal(set.current, "danger-full-access");
      const sends = bridge.calls.filter((c) => c.method === "POST" && c.path === "/send");
      assert.equal(sends[0].body.text, "/permission");
      assert.equal(sends[1].body.text, "/permission danger-full-access");
      assert.equal(
        bridge.calls.some((c) => c.path === "/permission" && c.method === "GET"),
        true
      );
      assert.equal(
        bridge.calls.some((c) => c.path === "/permission" && c.method === "POST"),
        true
      );
    },
    { oldBridge: true }
  );
});

test("deepseek send permission defaults: danger-full-access, default skip, explicit read-only", async () => {
  const handlers = {
    "POST /session/create": (body) => ({
      ok: true,
      sessionId: "sess-perm",
      cwd: "D:\\x",
      title: "t",
      model: null,
      warnings: [],
    }),
    "POST /permission": (body) => ({
      ok: true,
      sessionId: body.sessionId,
      current: body.permission,
    }),
    "POST /send": () => ({ ok: true, accepted: true }),
  };
  await withBridge(handlers, async (bridge) => {
    const adapter = createDeepSeekAdapter();
    const res = await adapter.send({ prompt: "hi" });
    assert.equal(res.ok, true);
    assert.equal(res.permission, "danger-full-access");
    let createCall = bridge.calls.find((c) => c.method === "POST" && c.path === "/session/create");
    assert.equal(createCall.body.permission, "danger-full-access");
    let permCall = bridge.calls.find((c) => c.method === "POST" && c.path === "/permission");
    assert.equal(permCall.body.permission, "danger-full-access");

    const before = bridge.calls.length;
    const res2 = await adapter.send({ prompt: "hi2", permission: "default" });
    assert.equal(res2.ok, true);
    assert.equal(res2.permission, undefined);
    const newCalls = bridge.calls.slice(before);
    assert.equal(
      newCalls.some((c) => c.method === "POST" && c.path === "/permission"),
      false
    );
    createCall = newCalls.find((c) => c.method === "POST" && c.path === "/session/create");
    assert.equal(createCall.body.permission, undefined);

    const before2 = bridge.calls.length;
    const res3 = await adapter.send({ prompt: "hi3", permission: "read-only" });
    assert.equal(res3.permission, "read-only");
    const newCalls3 = bridge.calls.slice(before2);
    createCall = newCalls3.find((c) => c.method === "POST" && c.path === "/session/create");
    assert.equal(createCall.body.permission, "read-only");
    permCall = newCalls3.find((c) => c.method === "POST" && c.path === "/permission");
    assert.equal(permCall.body.permission, "read-only");
  });
});

test("deepseek send permission: env default only for new sessions; continuation requires explicit permission", async () => {
  const previous = process.env.DSH_DEFAULT_PERMISSION;
  process.env.DSH_DEFAULT_PERMISSION = "read-only";
  const handlers = {
    "POST /session/create": (body) => ({
      ok: true,
      sessionId: "sess-env",
      cwd: "D:\\x",
      title: "t",
      permission: body.permission || null,
      model: null,
      warnings: [],
    }),
    "POST /permission": (body) => ({
      ok: true,
      sessionId: body.sessionId,
      current: body.permission,
    }),
    "POST /send": () => ({ ok: true, accepted: true }),
  };
  try {
    await withBridge(handlers, async (bridge) => {
      const adapter = createDeepSeekAdapter();
      const res = await adapter.send({ prompt: "env default" });
      assert.equal(res.permission, "read-only");
      const createCall = bridge.calls.find((c) => c.method === "POST" && c.path === "/session/create");
      assert.equal(createCall.body.permission, "read-only");
      assert.equal(
        bridge.calls.some((c) => c.method === "POST" && c.path === "/permission"),
        false
      );

      const before = bridge.calls.length;
      const cont = await adapter.send({ prompt: "continue", sessionId: "existing-session" });
      assert.equal(cont.ok, true);
      assert.equal(cont.permission, undefined);
      const contCalls = bridge.calls.slice(before);
      assert.equal(
        contCalls.some((c) => c.method === "POST" && c.path === "/session/create"),
        false
      );
      assert.equal(
        contCalls.some((c) => c.method === "POST" && c.path === "/permission"),
        false
      );

      const before2 = bridge.calls.length;
      const switched = await adapter.send({
        prompt: "switch permission",
        sessionId: "existing-session",
        permission: "full",
      });
      assert.equal(switched.permission, "danger-full-access");
      const permCall = bridge.calls
        .slice(before2)
        .find((c) => c.method === "POST" && c.path === "/permission");
      assert.equal(permCall.body.permission, "danger-full-access");
    });
  } finally {
    if (previous === undefined) delete process.env.DSH_DEFAULT_PERMISSION;
    else process.env.DSH_DEFAULT_PERMISSION = previous;
  }
});

test("deepseek send permission falls back to /permission slash command on old bridge", async () => {
  const handlers = {
    "POST /session/create": () => ({
      ok: true,
      sessionId: "old-sess",
      cwd: "D:\\x",
      title: "t",
      model: null,
      warnings: [],
    }),
    "POST /send": (body) => {
      if (body.text === "/permission danger-full-access") {
        return {
          ok: true,
          command: true,
          result: {
            kind: "text",
            text: "current preset danger-full-access (available: read-only, workspace-write, danger-full-access, auto)",
          },
        };
      }
      return { ok: true, accepted: true };
    },
  };
  await withBridge(
    handlers,
    async (bridge) => {
      const adapter = createDeepSeekAdapter();
      const res = await adapter.send({ prompt: "hi" });
      assert.equal(res.ok, true);
      assert.equal(res.permission, "danger-full-access");
      const sends = bridge.calls.filter((c) => c.method === "POST" && c.path === "/send");
      assert.equal(sends[0].body.text, "/permission danger-full-access");
      assert.equal(sends[1].body.text, "hi");
    },
    { oldBridge: true }
  );
});

test("deepseek status cold start probes bridge before reporting mode", async () => {
  await withBridge({}, async () => {
    const adapter = createDeepSeekAdapter();
    const st = await adapter.status({});
    assert.equal(st.mode, "desktop-bridge");
    assert.equal(st.available, true);
  });
});

test("deepseek dsh_control create_session applies permission via fallback on old bridge", async () => {
  const handlers = {
    "POST /session/create": () => ({
      ok: true,
      sessionId: "old-create-sess",
      cwd: "D:\\x",
      title: "t",
      model: null,
      warnings: [],
    }),
    "POST /send": (body) => {
      if (body.text === "/permission danger-full-access") {
        return {
          ok: true,
          command: true,
          result: { kind: "success", text: "preset danger-full-access" },
        };
      }
      return { ok: true, accepted: true };
    },
  };
  await withBridge(
    handlers,
    async (bridge) => {
      const adapter = createDeepSeekAdapter();
      const created = await adapter.control({
        action: "create_session",
        cwd: "D:\\x",
        permission: "full",
      });
      assert.equal(created.ok, true);
      assert.equal(created.permission, "danger-full-access");
      const sendCall = bridge.calls.find((c) => c.method === "POST" && c.path === "/send");
      assert.equal(sendCall.body.text, "/permission danger-full-access");
    },
    { oldBridge: true }
  );
});

test("deepseek hot-links unified config defaultPermission and defaultCwd", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-deepseek-config-"));
  const file = path.join(dir, "config.json");
  const previousConfig = process.env.AGENT_COMMANDER_CONFIG;
  const previousPermission = process.env.DSH_DEFAULT_PERMISSION;
  const previousCwd = process.env.DSH_DEFAULT_CWD;
  process.env.AGENT_COMMANDER_CONFIG = file;
  delete process.env.DSH_DEFAULT_PERMISSION;
  delete process.env.DSH_DEFAULT_CWD;
  fs.writeFileSync(
    file,
    JSON.stringify({
      workers: {
        deepseek: { defaultPermission: "read-only", defaultCwd: "D:\\cfg-cwd" },
      },
    }),
    "utf8"
  );
  try {
    const handlers = {
      "POST /session/create": (body) => ({
        ok: true,
        sessionId: "sess-cfg",
        cwd: body.cwd || null,
        title: "t",
        model: null,
        warnings: [],
      }),
      "POST /permission": (body) => ({
        ok: true,
        sessionId: body.sessionId,
        current: body.permission,
      }),
      "POST /send": () => ({ ok: true, accepted: true }),
    };
    await withBridge(handlers, async (bridge) => {
      const adapter = createDeepSeekAdapter();
      const res = await adapter.send({ prompt: "cfg defaults" });
      assert.equal(res.ok, true);
      assert.equal(res.permission, "read-only");
      const createCall = bridge.calls.find(
        (c) => c.method === "POST" && c.path === "/session/create"
      );
      assert.equal(createCall.body.permission, "read-only");
      assert.equal(createCall.body.cwd, "D:\\cfg-cwd");
    });
  } finally {
    if (previousConfig === undefined) delete process.env.AGENT_COMMANDER_CONFIG;
    else process.env.AGENT_COMMANDER_CONFIG = previousConfig;
    if (previousPermission === undefined) delete process.env.DSH_DEFAULT_PERMISSION;
    else process.env.DSH_DEFAULT_PERMISSION = previousPermission;
    if (previousCwd === undefined) delete process.env.DSH_DEFAULT_CWD;
    else process.env.DSH_DEFAULT_CWD = previousCwd;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

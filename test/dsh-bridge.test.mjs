import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { __testing, normalizePermission } from "../dsh-bridge/lib/index.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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

function makeCtx({ workspaces = [], createImpl } = {}) {
  const created = [];
  const renames = [];
  return {
    created,
    renames,
    ctx: {
      workspaceRegistry: { list: () => workspaces },
      sessionController: {
        async create(want) {
          created.push(want);
          if (createImpl) return createImpl(want);
          return { sessionId: "sess-1", agentPreset: null };
        },
        async rename(args) {
          renames.push(args);
          return { title: args.title };
        },
      },
    },
  };
}

test("dsh-bridge /session/create returns cwd from workspaceRegistry list when only workspaceId is given", async () => {
  const { ctx, created, renames } = makeCtx({
    workspaces: [
      { id: "w1", title: "Demo", path: "D:\\Projects\\Demo" },
      { id: "w2", title: "Other", path: "D:\\Projects\\Other" },
    ],
  });
  const { status, body } = await callBridge(
    "POST",
    "/session/create",
    { workspaceId: "w1", title: "Hello" },
    ctx
  );
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.sessionId, "sess-1");
  assert.equal(body.workspaceId, "w1");
  assert.equal(body.cwd, "D:\\Projects\\Demo");
  assert.equal(body.title, "Hello");
  assert.deepEqual(created[0], { workspaceId: "w1" });
  assert.equal(renames[0].title, "Hello");
  __testing.state.ctx = null;
});

test("dsh-bridge /session/create keeps an explicit cwd and returns null when workspace is unknown", async () => {
  const { ctx } = makeCtx({ workspaces: [{ id: "w1", path: "D:\\WS" }] });
  const explicit = await callBridge(
    "POST",
    "/session/create",
    { workspaceId: "w1", cwd: "D:\\Explicit" },
    ctx
  );
  assert.equal(explicit.status, 200);
  assert.equal(explicit.body.cwd, "D:\\Explicit");

  const unknown = await callBridge("POST", "/session/create", { workspaceId: "missing" }, ctx);
  assert.equal(unknown.status, 200);
  assert.equal(unknown.body.cwd, null);

  const withCwdOnly = await callBridge("POST", "/session/create", { cwd: "D:\\OnlyCwd" }, ctx);
  assert.equal(withCwdOnly.status, 200);
  assert.equal(withCwdOnly.body.cwd, "D:\\OnlyCwd");
  __testing.state.ctx = null;
});

test("dsh-bridge reports version 1.1.3 in health and package.json", async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "dsh-bridge", "package.json"), "utf8"));
  assert.equal(pkg.version, "1.1.3");
  const { status, body } = await callBridge("GET", "/health", undefined, {});
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.name, "dsh-commander-bridge");
  assert.equal(body.version, "1.1.3");
  __testing.state.ctx = null;
});

function makePermissionCtx(opts = {}) {
  const calls = { resolve: [], set: [], commands: [], current: [] };
  let current = opts.current || "workspace-write";
  const agent = { id: "agent-1" };
  const pp =
    opts.native === false
      ? undefined
      : {
          defaultPreset: opts.defaultPreset ?? "workspace-write",
          async catalog() {
            return (
              opts.catalog ?? [
                { id: "read-only" },
                { id: "workspace-write" },
                { id: "danger-full-access" },
                { id: "auto" },
              ]
            );
          },
          async current(target) {
            calls.current.push(target);
            return current;
          },
          async set(target, preset) {
            calls.set.push({ target, preset });
            if (opts.setError) throw new Error(opts.setError);
            current = preset;
            if (opts.setFalse) return false;
            return true;
          },
        };
  const commands = {
    async execute(agentArg, line) {
      calls.commands.push({ agent: agentArg, line });
      if (opts.commandError) throw new Error(opts.commandError);
      if (line === "/permission") {
        return {
          result: {
            kind: "text",
            text: `current preset ${current} (available: read-only, workspace-write, danger-full-access, auto)`,
          },
        };
      }
      if (line.startsWith("/permission ")) {
        current = line.slice("/permission ".length).trim();
        return {
          result: {
            kind: "text",
            text: `current preset ${current} (available: read-only, workspace-write, danger-full-access, auto)`,
          },
        };
      }
      return { result: { kind: "text", text: "" } };
    },
  };
  const ctx = {
    ...(pp ? { permissionPresets: pp } : {}),
    sessionController: {
      async resolveAgent(sessionId) {
        calls.resolve.push(sessionId);
        return { agent };
      },
      async create(want) {
        calls.created = want;
        return { sessionId: "sess-new", agentPreset: null };
      },
      async rename(args) {
        return { title: args.title };
      },
    },
    commands,
  };
  return { ctx, calls, agent, getCurrent: () => current };
}

test("normalizePermission canonicalizes aliases", () => {
  assert.equal(normalizePermission("full"), "danger-full-access");
  assert.equal(normalizePermission("all"), "danger-full-access");
  assert.equal(normalizePermission("完全权限"), "danger-full-access");
  assert.equal(normalizePermission("danger-full-access"), "danger-full-access");
  assert.equal(normalizePermission("workspace"), "workspace-write");
  assert.equal(normalizePermission("workspace-write"), "workspace-write");
  assert.equal(normalizePermission("readonly"), "read-only");
  assert.equal(normalizePermission("read-only"), "read-only");
  assert.equal(normalizePermission("auto"), "auto");
  assert.equal(normalizePermission("DEFAULT"), "default");
});

test("dsh-bridge GET/POST /permission uses permissionPresets service natively", async () => {
  const { ctx, calls, agent } = makePermissionCtx({ current: "workspace-write" });
  __testing.state.permissionPresets = null;
  const got = await callBridge("GET", "/permission?sessionId=s1", undefined, ctx);
  assert.equal(got.status, 200);
  assert.equal(got.body.ok, true);
  assert.equal(got.body.sessionId, "s1");
  assert.equal(got.body.current, "workspace-write");
  assert.equal(got.body.defaultPreset, "workspace-write");
  assert.deepEqual(got.body.options, [
    "read-only",
    "workspace-write",
    "danger-full-access",
    "auto",
  ]);
  assert.deepEqual(calls.resolve, ["s1"]);
  assert.equal(calls.commands.length, 0);

  const set = await callBridge(
    "POST",
    "/permission",
    { sessionId: "s1", permission: "full" },
    ctx
  );
  assert.equal(set.status, 200);
  assert.equal(set.body.ok, true);
  assert.equal(set.body.sessionId, "s1");
  assert.equal(set.body.current, "danger-full-access");
  assert.equal(calls.set.length, 1);
  assert.equal(calls.set[0].target, agent);
  assert.equal(calls.set[0].preset, "danger-full-access");
  assert.equal(calls.commands.length, 0);
  __testing.state.ctx = null;
  __testing.state.permissionPresets = null;
});

test("dsh-bridge /permission falls back to commands.execute(/permission) when service unavailable", async () => {
  const { ctx, calls } = makePermissionCtx({ native: false, current: "read-only" });
  __testing.state.permissionPresets = null;
  const got = await callBridge("GET", "/permission?sessionId=s2", undefined, ctx);
  assert.equal(got.status, 200);
  assert.equal(got.body.ok, true);
  assert.equal(got.body.current, "read-only");
  assert.deepEqual(got.body.options, [
    "read-only",
    "workspace-write",
    "danger-full-access",
    "auto",
  ]);
  assert.equal(calls.commands[0].line, "/permission");

  const set = await callBridge(
    "POST",
    "/permission",
    { sessionId: "s2", permission: "完全权限" },
    ctx
  );
  assert.equal(set.status, 200);
  assert.equal(set.body.current, "danger-full-access");
  assert.equal(calls.commands[1].line, "/permission danger-full-access");
  __testing.state.ctx = null;
  __testing.state.permissionPresets = null;
});

test("dsh-bridge svc falls back to state.permissionPresets from optional injection", async () => {
  const { ctx, agent } = makePermissionCtx({ current: "auto" });
  const pp = ctx.permissionPresets;
  delete ctx.permissionPresets;
  __testing.state.permissionPresets = pp;
  const got = await callBridge("GET", "/permission?sessionId=s3", undefined, ctx);
  assert.equal(got.status, 200);
  assert.equal(got.body.current, "auto");
  assert.equal(got.body.defaultPreset, "workspace-write");
  __testing.state.ctx = null;
  __testing.state.permissionPresets = null;
  assert.ok(agent);
});

test("dsh-bridge /session/create applies body.permission and records failures as warnings", async () => {
  const okCase = makePermissionCtx({ current: "workspace-write" });
  __testing.state.permissionPresets = null;
  const res = await callBridge(
    "POST",
    "/session/create",
    { sessionId: "ignored", title: "WithPerm", permission: "full" },
    okCase.ctx
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.sessionId, "sess-new");
  assert.equal(res.body.permission, "danger-full-access");
  assert.equal(okCase.calls.set.length, 1);
  assert.equal(okCase.calls.set[0].preset, "danger-full-access");
  assert.deepEqual(okCase.calls.created, {});

  const defCase = makePermissionCtx({});
  const before = defCase.calls.set.length;
  const resDefault = await callBridge(
    "POST",
    "/session/create",
    { title: "KeepDefault", permission: "default" },
    defCase.ctx
  );
  assert.equal(resDefault.status, 200);
  assert.equal(resDefault.body.ok, true);
  assert.equal(resDefault.body.permission, "default");
  assert.equal(defCase.calls.set.length, before);

  const failCase = makePermissionCtx({ setError: "no native", commandError: "no command" });
  const resFail = await callBridge(
    "POST",
    "/session/create",
    { title: "FailPerm", permission: "read-only" },
    failCase.ctx
  );
  assert.equal(resFail.status, 200);
  assert.equal(resFail.body.ok, true);
  assert.equal(resFail.body.sessionId, "sess-new");
  assert.equal(resFail.body.permission, null);
  assert.ok(resFail.body.warnings.some((w) => /^permission:/.test(w)));
  __testing.state.ctx = null;
  __testing.state.permissionPresets = null;
});

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { execFileSync } from "node:child_process";
import { __testing, normalizePermission } from "../dsh-bridge/lib/index.js";
import * as board from "../adapters/commander-board.mjs";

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

/* -------------------------------------------------------------------------- */
/* Teammate context hook (agent/pre-step board delta injection)               */
/* -------------------------------------------------------------------------- */

const BOARD_ENV_KEYS = [
  "COMMANDER_BOARD_REGISTRY",
  "COMMANDER_BOARD_HOOK_STATE",
  "COMMANDER_BOARD_WORKER",
  "COMMANDER_BOARD_MODULE",
];

function makeTempRepo() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-bridge-hook-"));
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo, { recursive: true });
  const git = (args) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-q"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "README.md"), "# demo\n", "utf8");
  git(["add", "README.md"]);
  git(["commit", "-q", "-m", "init"]);
  return {
    tmp,
    repo,
    registry: path.join(tmp, "board-repos.json"),
    hookState: path.join(tmp, "board-hook-state.json"),
    gitStatus: () =>
      execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" }),
  };
}

/** Fresh temp git repo + isolated board registry/hook-state env; always restored. */
async function withBoardEnv(fn) {
  const info = makeTempRepo();
  const saved = {};
  for (const key of BOARD_ENV_KEYS) saved[key] = process.env[key];
  process.env.COMMANDER_BOARD_REGISTRY = info.registry;
  process.env.COMMANDER_BOARD_HOOK_STATE = info.hookState;
  delete process.env.COMMANDER_BOARD_WORKER;
  delete process.env.COMMANDER_BOARD_MODULE;
  try {
    await fn(info);
  } finally {
    for (const key of BOARD_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    try {
      fs.rmSync(info.tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {}
  }
}

/** Fake DSH context recording handlers; supports get()/properties/effect/logger. */
function makeHookCtx({ cwd } = {}) {
  const handlers = new Map();
  const cleanups = [];
  const warnings = [];
  return {
    handlers,
    cleanups,
    warnings,
    on(name, fn, opts) {
      const list = handlers.get(name) || [];
      const entry = { fn, opts };
      list.push(entry);
      handlers.set(name, list);
      return () => {
        const cur = handlers.get(name) || [];
        const i = cur.indexOf(entry);
        if (i >= 0) cur.splice(i, 1);
      };
    },
    get(key) {
      if (key === "workingDirectory" && cwd) return { get: () => cwd };
      return undefined;
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === "function") cleanups.push(cleanup);
    },
    logger: { warn: (...args) => warnings.push(args.join(" ")) },
  };
}

function installHook(ctx, overrides = {}) {
  return __testing.installTeammateContextHook(ctx, {
    collectDeltas: (o) => board.collectBoardDeltas(o),
    commitDeltas: (d) => board.commitBoardDeltas(d),
    workerFor: () => "deepseek",
    ...overrides,
  });
}

function preStepOf(ctx) {
  const list = ctx.handlers.get("agent/pre-step") || [];
  assert.equal(list.length, 1, "agent/pre-step registered exactly once");
  assert.deepEqual(list[0].opts, { prepend: true });
  return list[0].fn;
}

function sessionEventOf(ctx) {
  const list = ctx.handlers.get("session/event") || [];
  assert.equal(list.length, 1, "session/event registered exactly once");
  return list[0].fn;
}

function enterNext() {
  return async () => ({ kind: "enter", messages: [], startsRequestSeries: true });
}

function makePayload({ id = "s1", repo, session, signal } = {}) {
  return {
    agent: { id, session: session || { id, header: { cwd: repo } } },
    messages: [],
    turn: 1,
    step: 1,
    signal: signal || new AbortController().signal,
    modelSelection: {},
  };
}

function readBoardJson(repo) {
  return JSON.parse(fs.readFileSync(path.join(repo, ".commander", "board.json"), "utf8"));
}

test("teammate hook: no board delta leaves the pre-step decision untouched and writes nothing", async () => {
  await withBoardEnv(async ({ repo, hookState, gitStatus }) => {
    const ctx = makeHookCtx({ cwd: repo });
    const dispose = installHook(ctx);
    try {
      const decision = await preStepOf(ctx)(makePayload({ repo }), enterNext());
      assert.deepEqual(decision, { kind: "enter", messages: [], startsRequestSeries: true });
      assert.equal(fs.existsSync(path.join(repo, ".commander")), false, "no write without a delta");
      assert.equal(fs.existsSync(hookState), false, "hook state not written without a commit");
      assert.equal(gitStatus(), "");
      assert.deepEqual(ctx.warnings, []);
    } finally {
      dispose();
    }
  });
});

test("teammate hook: injects unread messages + new claims, commits read-state only after user/message", async () => {
  await withBoardEnv(async ({ repo, hookState, gitStatus }) => {
    const posted = board.postMessage({
      cwd: repo,
      from: "opencode",
      to: "deepseek",
      kind: "warning",
      text: "first line\nsecond line",
    });
    assert.equal(posted.ok, true);
    const registered = board.registerDispatchTask({
      cwd: repo,
      worker: "deepseek",
      title: "board hook test",
      claims: ["README.md"],
    });
    assert.equal(registered.ok, true);

    const ctx = makeHookCtx({ cwd: repo });
    const dispose = installHook(ctx);
    try {
      const decision = await preStepOf(ctx)(makePayload({ repo }), enterNext());
      assert.equal(decision.kind, "enter");
      assert.equal(decision.startsRequestSeries, true, "other decision fields preserved");
      assert.equal(decision.messages.length, 1);
      const injected = decision.messages[0];
      assert.equal(injected.role, "user");
      assert.ok(typeof injected.id === "string" && injected.id.length > 0);
      assert.equal(injected.content.length, 1);
      assert.equal(injected.content[0].type, "text");
      const text = injected.content[0].text;
      assert.ok(text.startsWith("<commander_board_delta>"));
      assert.ok(text.includes("first line second line"), "message text rendered inside delta block");
      assert.ok(text.includes("claims:"));
      assert.ok(text.includes("README.md"));
      assert.equal(injected.source.kind, "commander-bridge");
      assert.ok(typeof injected.source.token === "string" && injected.source.token.length === 24);

      // Commit is deferred until the session actually persists the message.
      let onDisk = readBoardJson(repo);
      assert.equal(onDisk.messages.length, 1);
      assert.ok(!onDisk.messages[0].readBy.includes("deepseek"), "unread until user/message commit");
      assert.equal(fs.existsSync(hookState), false, "hook state written only by commit");

      // Still inflight: a retry within the same delivery must not inject a second message.
      const retry = await preStepOf(ctx)(makePayload({ repo }), enterNext());
      assert.equal(retry.messages.length, 0, "at most one pending delivery per session");

      await sessionEventOf(ctx)({ id: "s1", header: { cwd: repo } }, { type: "user/message", data: { id: injected.id } });

      onDisk = readBoardJson(repo);
      assert.ok(onDisk.messages[0].readBy.includes("deepseek"), "marked read after user/message");
      assert.equal(fs.existsSync(hookState), true, "hook state written by commit");
      const hookStateJson = JSON.parse(fs.readFileSync(hookState, "utf8"));
      assert.ok(Object.keys(hookStateJson.repos || {}).length >= 1);

      const again = await preStepOf(ctx)(makePayload({ repo }), enterNext());
      assert.equal(again.messages.length, 0, "no re-injection after commit");
      assert.equal(again.startsRequestSeries, true);

      // Board writes must not dirty the repo (".commander/" is excluded).
      assert.equal(gitStatus(), "");
      assert.deepEqual(ctx.warnings, []);
    } finally {
      dispose();
    }
  });
});

test("teammate hook: turn/end without delivery keeps the message unread and the next step re-injects", async () => {
  await withBoardEnv(async ({ repo, hookState }) => {
    board.postMessage({ cwd: repo, from: "opencode", to: "deepseek", kind: "note", text: "retry me" });
    const ctx = makeHookCtx({ cwd: repo });
    const dispose = installHook(ctx);
    try {
      const first = await preStepOf(ctx)(makePayload({ repo }), enterNext());
      assert.equal(first.messages.length, 1);
      const injected = first.messages[0];
      assert.ok(injected.content[0].text.includes("retry me"));

      await sessionEventOf(ctx)({ id: "s1" }, { type: "turn/end", data: { reason: "error" } });

      let onDisk = readBoardJson(repo);
      assert.ok(!onDisk.messages[0].readBy.includes("deepseek"), "turn/end must not commit read-state");
      assert.equal(fs.existsSync(hookState), false);

      const second = await preStepOf(ctx)(makePayload({ repo }), enterNext());
      assert.equal(second.messages.length, 1, "later step retries the delivery");
      assert.notEqual(second.messages[0].id, injected.id, "retry uses a fresh synthetic message id");
      assert.equal(second.messages[0].content[0].text, injected.content[0].text);

      // A stale user/message for the abandoned delivery must not commit the new pending one.
      await sessionEventOf(ctx)({ id: "s1" }, { type: "user/message", data: { id: injected.id } });
      onDisk = readBoardJson(repo);
      assert.ok(!onDisk.messages[0].readBy.includes("deepseek"), "stale message id does not commit");
      assert.equal(fs.existsSync(hookState), false);
    } finally {
      dispose();
    }
  });
});

test("teammate hook: reject decisions and aborted signals pass through without collecting or committing", async () => {
  await withBoardEnv(async ({ repo, hookState }) => {
    board.postMessage({ cwd: repo, from: "opencode", to: "deepseek", kind: "note", text: "must not inject" });
    const calls = { collect: 0, commit: 0 };
    const ctx = makeHookCtx({ cwd: repo });
    const dispose = installHook(ctx, {
      collectDeltas: (o) => {
        calls.collect += 1;
        return board.collectBoardDeltas(o);
      },
      commitDeltas: (d) => {
        calls.commit += 1;
        return board.commitBoardDeltas(d);
      },
    });
    try {
      const rejectDecision = { kind: "reject" };
      const rejected = await preStepOf(ctx)(makePayload({ repo }), async () => rejectDecision);
      assert.equal(rejected, rejectDecision);
      assert.equal(calls.collect, 0);
      assert.equal(calls.commit, 0);

      const ac = new AbortController();
      ac.abort();
      const abortedDecision = { kind: "enter", messages: [], startsRequestSeries: true };
      const aborted = await preStepOf(ctx)(makePayload({ repo, signal: ac.signal }), async () => abortedDecision);
      assert.deepEqual(aborted, abortedDecision);
      assert.equal(calls.collect, 0);
      assert.equal(calls.commit, 0);

      const onDisk = readBoardJson(repo);
      assert.ok(!onDisk.messages[0].readBy.includes("deepseek"));
      assert.equal(fs.existsSync(hookState), false);
    } finally {
      dispose();
    }
  });
});

test("teammate hook: resume dedupe commits the delta when its token is already in the session log", async () => {
  await withBoardEnv(async ({ repo, hookState }) => {
    board.postMessage({ cwd: repo, from: "opencode", to: "deepseek", kind: "warning", text: "survives restart" });

    // First process: inject (no commit yet).
    const firstCtx = makeHookCtx({ cwd: repo });
    const disposeFirst = installHook(firstCtx);
    let injected;
    try {
      const first = await preStepOf(firstCtx)(makePayload({ repo }), enterNext());
      assert.equal(first.messages.length, 1);
      injected = first.messages[0];
    } finally {
      disposeFirst();
    }

    // Resumed process: the synthetic message (same token) is already persisted in the log.
    const session = {
      id: "s1",
      header: { cwd: repo },
      snapshotEvents: () => [{ type: "user/message", data: injected }, { type: "assistant/message", data: {} }],
    };
    let commits = 0;
    const ctx = makeHookCtx({ cwd: repo });
    const dispose = installHook(ctx, {
      commitDeltas: (d) => {
        commits += 1;
        return board.commitBoardDeltas(d);
      },
    });
    try {
      const decision = await preStepOf(ctx)(makePayload({ repo, session }), enterNext());
      assert.equal(decision.kind, "enter");
      assert.equal(decision.messages.length, 0, "no duplicate injection after resume");
      assert.equal(commits, 1);
      const onDisk = readBoardJson(repo);
      assert.ok(onDisk.messages[0].readBy.includes("deepseek"), "resume dedupe commits read-state");
      assert.equal(fs.existsSync(hookState), true);
    } finally {
      dispose();
    }
  });
});

test("teammate hook: collect/commit failures and a missing board module fail open", async () => {
  await withBoardEnv(async ({ repo }) => {
    board.postMessage({ cwd: repo, from: "opencode", to: "deepseek", kind: "warning", text: "boom" });

    // collectDeltas throws: decision unchanged, warning logged, nothing thrown.
    const throwingCtx = makeHookCtx({ cwd: repo });
    const disposeThrowing = installHook(throwingCtx, {
      collectDeltas: () => {
        throw new Error("collect exploded");
      },
    });
    try {
      const original = { kind: "enter", messages: [], startsRequestSeries: true };
      const decision = await preStepOf(throwingCtx)(makePayload({ repo }), async () => original);
      assert.deepEqual(decision, original);
      assert.ok(throwingCtx.warnings.some((w) => w.includes("collect exploded")));
    } finally {
      disposeThrowing();
    }

    // Board module unavailable (default deps return null): decision unchanged.
    const missingCtx = makeHookCtx({ cwd: repo });
    const disposeMissing = installHook(missingCtx, {
      collectDeltas: () => null,
      commitDeltas: () => {
        throw new Error("must not commit");
      },
    });
    try {
      const original = { kind: "enter", messages: [], startsRequestSeries: true };
      const decision = await preStepOf(missingCtx)(makePayload({ repo }), async () => original);
      assert.deepEqual(decision, original);
    } finally {
      disposeMissing();
    }

    // commitDeltas throwing on user/message must not escape the event handler.
    const commitCtx = makeHookCtx({ cwd: repo });
    const disposeCommit = installHook(commitCtx, {
      commitDeltas: () => {
        throw new Error("commit exploded");
      },
    });
    try {
      const injected = await preStepOf(commitCtx)(makePayload({ repo }), enterNext());
      assert.equal(injected.messages.length, 1);
      await sessionEventOf(commitCtx)({ id: "s1" }, { type: "user/message", data: { id: injected.messages[0].id } });
      assert.ok(commitCtx.warnings.some((w) => w.includes("commit exploded")));
    } finally {
      disposeCommit();
    }

    const onDisk = readBoardJson(repo);
    assert.ok(!onDisk.messages[0].readBy.includes("deepseek"));
  });
});

test("teammate hook: default deps use the board module and honour COMMANDER_BOARD_WORKER at dispatch time", async () => {
  await withBoardEnv(async ({ repo }) => {
    board.postMessage({ cwd: repo, from: "opencode", to: "deepseek", kind: "note", text: "for the whale" });
    __testing.resetBoardModuleCache();
    const ctx = makeHookCtx({ cwd: repo });
    const dispose = __testing.installTeammateContextHook(ctx);
    try {
      // Another worker's session must not receive a message addressed to deepseek.
      process.env.COMMANDER_BOARD_WORKER = "other-worker";
      const other = await preStepOf(ctx)(makePayload({ repo }), enterNext());
      assert.equal(other.messages.length, 0);

      // Default worker for dsh-bridge sessions is "deepseek".
      delete process.env.COMMANDER_BOARD_WORKER;
      const decision = await preStepOf(ctx)(makePayload({ repo }), enterNext());
      assert.equal(decision.messages.length, 1);
      assert.ok(decision.messages[0].content[0].text.includes("for the whale"));
    } finally {
      dispose();
      __testing.resetBoardModuleCache();
    }
  });
});

test("teammate hook: loadBoardModule resolves the repo fallback (cached) with collect/commit functions", () => {
  const savedModule = process.env.COMMANDER_BOARD_MODULE;
  delete process.env.COMMANDER_BOARD_MODULE;
  try {
    __testing.resetBoardModuleCache();
    const mod = __testing.loadBoardModule();
    assert.ok(mod, "board module should resolve from the repo fallback");
    assert.equal(typeof mod.collectBoardDeltas, "function");
    assert.equal(typeof mod.commitBoardDeltas, "function");
    assert.equal(mod.collectBoardDeltas, board.collectBoardDeltas);
    assert.equal(mod.commitBoardDeltas, board.commitBoardDeltas);
    assert.equal(__testing.loadBoardModule(), mod, "cached");
  } finally {
    if (savedModule === undefined) delete process.env.COMMANDER_BOARD_MODULE;
    else process.env.COMMANDER_BOARD_MODULE = savedModule;
    __testing.resetBoardModuleCache();
  }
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

/* -------------------------------------------------------------------------- */
/* Teammate hook against the real DSH 1.1.3 event shapes                      */
/* -------------------------------------------------------------------------- */

/**
 * Fake DSH 1.1.3 session built from the installed runtime:
 * - `snapshotEvents()` returns the committed log (dsh-session-store Session),
 * - `append()` publishes a committed `session/event` synchronously with
 *   `callbackArgs = [session, event]`,
 * - a `user/message` event carries the message itself at `event.data`
 *   (`assertMessageEventShape`: `type === 'user/message' ? record : record.message`).
 *
 * Options model the divergences the hook must survive:
 * - idLocation: where the committed id shows up on the delivered event,
 * - argOrder: `(session, event)` vs `(event, session)`,
 * - emit: false simulates a host that appended the message without ever
 *   delivering a matching `session/event`,
 * - headerOnlyId: `session.id` is absent, only `session.header.id` exists.
 */
function makeDshSession(
  ctx,
  {
    id = "ses_1",
    cwd,
    idLocation = "data.id",
    argOrder = "session-first",
    emit = true,
    headerOnlyId = false,
    snapshotEvents = true,
  } = {}
) {
  const log = [];
  const session = {
    header: { id, cwd },
    log,
    append(type, data) {
      const event = { type, seq: log.length, data };
      log.push(event);
      if (!emit) return event;
      const delivered =
        idLocation === "data.message.id"
          ? { type: event.type, seq: event.seq, data: { message: { id: data.id } } }
          : idLocation === "data.messageId"
            ? { type: event.type, seq: event.seq, data: { messageId: data.id } }
            : { type: event.type, seq: event.seq, data: { id: data.id } };
      for (const { fn } of ctx.handlers.get("session/event") || []) {
        if (argOrder === "event-first") fn(delivered, session);
        else fn(session, delivered);
      }
      return event;
    },
  };
  if (snapshotEvents) session.snapshotEvents = () => log.slice();
  if (!headerOnlyId) session.id = id;
  return session;
}

/** `agent/pre-step` payload as dispatched by dsh-agent-loop preStep(). */
function makeDshPayload({ agent, step = 1, signal } = {}) {
  return {
    agent,
    messages: [],
    turn: 1,
    step,
    signal: signal || new AbortController().signal,
    modelSelection: {},
  };
}

/** DSH's step(): every decision message is appended as `user/message`. */
function commitDecisionMessages(session, decision) {
  for (const message of decision.messages) session.append("user/message", message);
}

test("teammate hook (DSH 1.1.3 shape): the committed synthetic message writes readBy=deepseek", async () => {
  await withBoardEnv(async ({ repo, gitStatus }) => {
    const posted = board.postMessage({
      cwd: repo,
      from: "commander",
      to: "deepseek",
      kind: "note",
      text: "broadcast hello",
    });
    assert.equal(posted.ok, true);

    const ctx = makeHookCtx({ cwd: repo });
    const dispose = installHook(ctx);
    try {
      const session = makeDshSession(ctx, { id: "ses_1", cwd: repo });
      const agent = { id: "ses_1", session };

      const first = await preStepOf(ctx)(makeDshPayload({ agent }), enterNext());
      assert.equal(first.kind, "enter");
      assert.equal(first.startsRequestSeries, true, "other decision fields preserved");
      assert.equal(first.messages.length, 1);

      const injected = first.messages[0];
      assert.equal(injected.role, "user");
      assert.ok(typeof injected.id === "string" && injected.id.length > 0);
      assert.equal(injected.content.length, 1);
      assert.equal(injected.content[0].type, "text");
      assert.ok(injected.content[0].text.includes("broadcast hello"), "board text is the message body");
      assert.equal(injected.source.kind, "commander-bridge");
      assert.ok(typeof injected.source.token === "string" && injected.source.token.length === 24);

      // Nothing committed yet: the delivery is only a proposal.
      assert.deepEqual(readBoardJson(repo).messages[0].readBy, []);

      // A retry of the same step must not inject a second message.
      const retry = await preStepOf(ctx)(makeDshPayload({ agent }), enterNext());
      assert.equal(retry.messages.length, 0, "at most one pending delivery per session");

      commitDecisionMessages(session, first);
      assert.deepEqual(readBoardJson(repo).messages[0].readBy, ["deepseek"], "commit writes the worker name");

      const after = await preStepOf(ctx)(makeDshPayload({ agent, step: 2 }), enterNext());
      assert.equal(after.messages.length, 0, "no re-delivery after the commit");
      assert.equal(after.startsRequestSeries, true);
      assert.deepEqual(ctx.warnings, []);
      assert.equal(gitStatus(), "", "board writes stay out of the repo status");
    } finally {
      dispose();
    }
  });
});

test("teammate hook (DSH 1.1.3 shape): commits from every observed committed-message id location", async () => {
  for (const idLocation of ["data.id", "data.message.id", "data.messageId"]) {
    await withBoardEnv(async ({ repo }) => {
      board.postMessage({ cwd: repo, from: "commander", to: "deepseek", kind: "note", text: `id ${idLocation}` });
      const ctx = makeHookCtx({ cwd: repo });
      const dispose = installHook(ctx);
      try {
        const session = makeDshSession(ctx, { id: "ses_id", cwd: repo, idLocation });
        const agent = { id: "ses_id", session };
        const decision = await preStepOf(ctx)(makeDshPayload({ agent }), enterNext());
        assert.equal(decision.messages.length, 1, `injected for ${idLocation}`);
        commitDecisionMessages(session, decision);
        assert.deepEqual(
          readBoardJson(repo).messages[0].readBy,
          ["deepseek"],
          `readBy written for ${idLocation}`
        );
        assert.deepEqual(ctx.warnings, []);
      } finally {
        dispose();
      }
    });
  }
});

test("teammate hook (DSH 1.1.3 shape): an agent.id/session.id mismatch still commits", async () => {
  await withBoardEnv(async ({ repo }) => {
    board.postMessage({ cwd: repo, from: "commander", to: "deepseek", kind: "note", text: "mismatched ids" });
    const ctx = makeHookCtx({ cwd: repo });
    const dispose = installHook(ctx);
    try {
      const session = makeDshSession(ctx, { id: "ses_store", cwd: repo, headerOnlyId: true });
      // The agent view and the store view disagree; the commit must still land.
      const agent = { id: "agent-runtime-id", session };
      const decision = await preStepOf(ctx)(makeDshPayload({ agent }), enterNext());
      assert.equal(decision.messages.length, 1);
      commitDecisionMessages(session, decision);
      assert.deepEqual(readBoardJson(repo).messages[0].readBy, ["deepseek"]);
      assert.deepEqual(ctx.warnings, []);

      const after = await preStepOf(ctx)(makeDshPayload({ agent, step: 2 }), enterNext());
      assert.equal(after.messages.length, 0, "no re-delivery once committed");
    } finally {
      dispose();
    }
  });
});

test("teammate hook (DSH 1.1.3 shape): tolerates (event, session) argument order", async () => {
  await withBoardEnv(async ({ repo }) => {
    board.postMessage({ cwd: repo, from: "commander", to: "deepseek", kind: "note", text: "reversed args" });
    const ctx = makeHookCtx({ cwd: repo });
    const dispose = installHook(ctx);
    try {
      const session = makeDshSession(ctx, { id: "ses_rev", cwd: repo, argOrder: "event-first" });
      const agent = { id: "ses_rev", session };
      const decision = await preStepOf(ctx)(makeDshPayload({ agent }), enterNext());
      assert.equal(decision.messages.length, 1);
      commitDecisionMessages(session, decision);
      assert.deepEqual(readBoardJson(repo).messages[0].readBy, ["deepseek"]);
      assert.deepEqual(ctx.warnings, []);
    } finally {
      dispose();
    }
  });
});

test("teammate hook (DSH 1.1.3 shape): a missed session/event still commits from the session log", async () => {
  await withBoardEnv(async ({ repo }) => {
    board.postMessage({ cwd: repo, from: "commander", to: "deepseek", kind: "note", text: "heal me" });
    const ctx = makeHookCtx({ cwd: repo });
    const dispose = installHook(ctx);
    try {
      const session = makeDshSession(ctx, { id: "ses_heal", cwd: repo, emit: false });
      const agent = { id: "ses_heal", session };
      const first = await preStepOf(ctx)(makeDshPayload({ agent }), enterNext());
      assert.equal(first.messages.length, 1);

      // The host appended the message but never delivered a matching event.
      commitDecisionMessages(session, first);
      assert.deepEqual(readBoardJson(repo).messages[0].readBy, [], "still unread without a commit path");

      // The next step observes the log and finishes the read-state commit.
      const next = await preStepOf(ctx)(makeDshPayload({ agent, step: 2 }), enterNext());
      assert.equal(next.messages.length, 0, "no second delivery");
      assert.deepEqual(readBoardJson(repo).messages[0].readBy, ["deepseek"]);
      assert.deepEqual(ctx.warnings, []);
    } finally {
      dispose();
    }
  });
});

test("teammate hook (DSH 1.1.3 shape): turn/end commits when the log proves the append", async () => {
  await withBoardEnv(async ({ repo }) => {
    board.postMessage({ cwd: repo, from: "commander", to: "deepseek", kind: "note", text: "end with proof" });
    const ctx = makeHookCtx({ cwd: repo });
    const dispose = installHook(ctx);
    try {
      const session = makeDshSession(ctx, { id: "ses_end", cwd: repo, emit: false });
      const agent = { id: "ses_end", session };
      const decision = await preStepOf(ctx)(makeDshPayload({ agent }), enterNext());
      assert.equal(decision.messages.length, 1);
      commitDecisionMessages(session, decision);

      sessionEventOf(ctx)(session, { type: "turn/end", data: { reason: "stop" } });
      assert.deepEqual(readBoardJson(repo).messages[0].readBy, ["deepseek"], "log proof commits at turn/end");
      assert.deepEqual(ctx.warnings, []);

      const after = await preStepOf(ctx)(makeDshPayload({ agent: { id: "ses_end", session }, step: 2 }), enterNext());
      assert.equal(after.messages.length, 0);
    } finally {
      dispose();
    }
  });
});

test("teammate hook (DSH 1.1.3 shape): throwing board calls never break the decision", async () => {
  await withBoardEnv(async ({ repo }) => {
    board.postMessage({ cwd: repo, from: "commander", to: "deepseek", kind: "note", text: "boom" });

    const collectCtx = makeHookCtx({ cwd: repo });
    const disposeCollect = installHook(collectCtx, {
      collectDeltas: () => {
        throw new Error("collect boom");
      },
    });
    try {
      const session = makeDshSession(collectCtx, { id: "ses_boom", cwd: repo });
      const decision = await preStepOf(collectCtx)(
        makeDshPayload({ agent: { id: "ses_boom", session } }),
        enterNext()
      );
      assert.deepEqual(decision, { kind: "enter", messages: [], startsRequestSeries: true });
      assert.ok(
        collectCtx.warnings.some((w) => /collect boom/.test(w)),
        "collect failure is only a warning"
      );
    } finally {
      disposeCollect();
    }

    const commitCtx = makeHookCtx({ cwd: repo });
    const disposeCommit = installHook(commitCtx, {
      commitDeltas: () => {
        throw new Error("commit boom");
      },
    });
    try {
      const session = makeDshSession(commitCtx, { id: "ses_boom2", cwd: repo });
      const agent = { id: "ses_boom2", session };
      const decision = await preStepOf(commitCtx)(makeDshPayload({ agent }), enterNext());
      assert.equal(decision.messages.length, 1, "injection still happens");
      commitDecisionMessages(session, decision);
      assert.ok(
        commitCtx.warnings.some((w) => /commit boom/.test(w)),
        "commit failure is only a warning"
      );
      // Fail-open: the session/event hook stays usable after the failure.
      sessionEventOf(commitCtx)(session, { type: "turn/end", data: {} });
      assert.deepEqual(readBoardJson(repo).messages[0].readBy, [], "no read-state written");
    } finally {
      disposeCommit();
    }
  });
});

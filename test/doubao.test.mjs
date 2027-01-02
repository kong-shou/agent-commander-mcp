import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  compactDoubaoConversations,
  compactDoubaoWorkspaces,
  createDoubaoAdapter,
  DOUBAO_VIEW_LOCK_NAMESPACE,
  doubaoSessionVerdict,
  doubaoViewHealth,
  isDoubaoChatViewUrl,
  isDoubaoProvisionalSessionId,
  parseDoubaoViewId,
  pickDoubaoView,
  pickDoubaoTarget,
  resolveDoubaoWsUrl,
  restartDoubaoWithCdp,
} from "../adapters/doubao.mjs";
import {
  acquireLease,
  doubaoViewLeaseKeys,
  findDoubaoViewLease,
  listActiveLeases,
  viewOperationLockName,
} from "../adapters/commander-leases.mjs";
import { DEFAULT_CONFIG, loadConfig, saveConfig } from "../adapters/commander-config.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptsDir = path.join(root, "scripts");
const tempWorkspaceMapDir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-doubao-test-"));
process.on("exit", () => {
  try {
    fs.rmSync(tempWorkspaceMapDir, { recursive: true, force: true });
  } catch {}
});
let workspaceMapCounter = 0;
const nextWorkspaceMapPath = () =>
  path.join(tempWorkspaceMapDir, `workspace-map-${++workspaceMapCounter}.json`);
const controlScriptSrc = fs.readFileSync(path.join(scriptsDir, "doubao_control.js"), "utf8");
const statusScriptSrc = fs.readFileSync(path.join(scriptsDir, "check_doubao_status.js"), "utf8");
const sendScriptSrc = fs.readFileSync(path.join(scriptsDir, "send_doubao_prompt.js"), "utf8");

/**
 * Hermetic lease store: points AGENT_COMMANDER_LEASES at a throwaway file so a
 * multi-view test can write/inspect REAL lease and lock files without touching
 * the developer's own ~/.antigravity-commander state.
 */
function withTempLeaseEnv(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const leasesFile = path.join(dir, "leases.json");
  const saved = process.env.AGENT_COMMANDER_LEASES;
  process.env.AGENT_COMMANDER_LEASES = leasesFile;
  return Promise.resolve()
    .then(() => fn({ dir, leasesFile }))
    .finally(() => {
      if (saved === undefined) delete process.env.AGENT_COMMANDER_LEASES;
      else process.env.AGENT_COMMANDER_LEASES = saved;
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

const makeProject = (id, title, dir, convIds = []) => ({
  projectId: String(id),
  workspaceId: String(id),
  name: title,
  title,
  workspacePath: dir,
  folders: [
    {
      projectFolderId: `folder-${id}`,
      projectId: String(id),
      folderDeviceId: "device-1",
      folderDeviceName: "PC",
      folderName: title,
      workspace: dir,
      isPrimary: true,
    },
  ],
  conversationIds: convIds,
});

function createHarness(overrides = {}) {
  const calls = [];
  const cdpCalls = [];
  const tabs = overrides.tabs || [
    { type: "page", targetId: "bg", url: "doubao://doubao-background/", title: "bg" },
    { type: "page", targetId: "launcher", url: "doubao://doubao-launcher/home", title: "launcher" },
    { type: "page", targetId: "preheat", url: "https://preheat.local/", title: "" },
    { type: "page", targetId: "iframe", url: "chrome://drive-iframe/", title: "" },
    { type: "page", targetId: "devtools", url: "devtools://devtools/bundled/inspector.html", title: "" },
    { type: "page", targetId: "blank", url: "about:blank", title: "" },
    {
      type: "page",
      targetId: "chat",
      url: "chrome://doubao-chat/chat/workspace/777",
      title: "豆包",
    },
  ];
  const cdp = {
    async send(method, params = {}) {
      cdpCalls.push({ method, params });
      if (method === "Target.getTargets") return { targetInfos: tabs };
      if (method === "Target.createTarget") {
        const custom = overrides.createTarget;
        let targetId = "";
        if (typeof custom === "function") {
          const created = await custom(params, cdpCalls);
          targetId = String((created && created.targetId) || "");
        } else if (custom && typeof custom === "object") {
          targetId = String(custom.targetId || "");
        } else if (typeof custom === "string") {
          targetId = custom;
        }
        if (custom !== undefined && custom !== null && !targetId) {
          throw new Error("createTarget produced no targetId");
        }
        if (!targetId) targetId = `auto-${cdpCalls.length}`;
        tabs.push({
          type: "page",
          targetId,
          url: String((params && params.url) || ""),
          title: "新视图",
        });
        return { targetId };
      }
      if (method === "Target.closeTarget") {
        if (typeof overrides.closeTarget === "function") {
          await overrides.closeTarget(params, cdpCalls);
        }
        const closedId = String((params && params.targetId) || "");
        const index = tabs.findIndex((tab) => tab.targetId === closedId);
        if (index >= 0) tabs.splice(index, 1);
        return { success: true };
      }
      throw new Error(`unexpected CDP method ${method}`);
    },
    close() {},
  };
  const resolveOverride = (value, args, calls) =>
    typeof value === "function" ? value(args, calls) : value;

  const defaultStatus = {
    ok: true,
    state: "idle",
    title: "豆包",
    url: "chrome://doubao-chat/chat/123",
    sessionId: "123",
    workspaceId: null,
    inWorkspace: false,
    textboxReady: true,
    responseCount: 3,
    lastResponseTail: "prev",
  };
  const defaultSend = (prompt, options) => ({
    ok: true,
    sent: true,
    sentLength: prompt.length,
    responseCountBefore: 1,
    lastResponseTailBefore: "old",
    sessionId: "999",
    workspaceId: options.workspaceId ?? null,
    workspaceTitle: options.workspaceTitle ?? null,
    workspaceCreated: options.workspaceCreated === true,
    switchedConversation: options.switchedConversation === true,
    newChat: options.newChat === true,
    chatMode: options.chatMode || null,
    url: "chrome://doubao-chat/chat/999",
  });

  // Per-target status/health: `statusByTarget` wins, then a functional
  // `statusResponse(targetId)`, then the shared `statusResponse` value (the
  // historical behaviour) and finally `defaultStatus`.
  const statusFor = (targetId) => {
    const byTarget = overrides.statusByTarget;
    if (byTarget && typeof byTarget === "object" && targetId in byTarget) {
      const hit = byTarget[targetId];
      return typeof hit === "function" ? hit(targetId, calls) : hit;
    }
    const shared = overrides.statusResponse;
    if (typeof shared === "function") return shared(targetId, calls);
    return shared || defaultStatus;
  };

  const controlResponses = {
    workspaces: (args) =>
      resolveOverride(overrides.workspaces, args, calls) || { ok: true, workspaces: [], projects: [] },
    create_workspace: (args) =>
      resolveOverride(overrides.createWorkspace, args, calls) || {
        ok: true,
        existed: false,
        workspace: args.path,
        workspaceId: "p-new",
        projectId: "p-new",
        title: args.title || "New",
      },
    open_workspace: (args) =>
      resolveOverride(overrides.openWorkspace, args, calls) || {
        ok: true,
        workspaceId: args.workspaceId,
        projectId: args.workspaceId,
        title: args.title || "Proj",
        workspacePath: "D:\\matched",
        url: `chrome://doubao-chat/chat/workspace/${args.workspaceId}`,
        editorReady: true,
      },
    new_chat: (args) => ({
      ok: true,
      chatMode: args.chatMode,
      mode: "new_chat",
      sessionId: null,
      workspaceId: null,
      url: "chrome://doubao-chat/chat/",
      editorReady: true,
    }),
    open_conversation: (args) => ({
      ok: true,
      method: "click",
      sessionId: args.sessionId,
      url: `chrome://doubao-chat/chat/${args.sessionId}`,
      editorReady: true,
      switched: true,
    }),
    conversations: () =>
      resolveOverride(overrides.conversations, {}, calls) || { ok: true, conversations: [] },
  };

  const readScript = (p) => {
    const base = path.basename(p);
    if (base === "doubao_control.js") return "__CTRL__";
    if (base === "check_doubao_status.js") return "__STATUS__";
    if (base === "send_doubao_prompt.js") return "__SEND__";
    return `__${base}__`;
  };

  const evalInTarget = async (cdpArg, targetId, expression) => {
    const fn = new Function(
      "__CTRL__",
      "__SEND__",
      "__STATUS__",
      `return (${expression});`
    );
    return await fn(
      async (action, args = {}) => {
        if (action === "__ready") {
          calls.push({ kind: "ready", action, args, targetId });
          const customReady =
            overrides.readyResponse || overrides.ready || overrides.control?.__ready;
          if (customReady) {
            return await resolveOverride(customReady, args, calls);
          }
          const hasSession =
            args &&
            args.expectSessionId !== undefined &&
            args.expectSessionId !== null &&
            String(args.expectSessionId).trim() !== "";
          const hasWs =
            args &&
            args.expectWorkspaceId !== undefined &&
            args.expectWorkspaceId !== null &&
            String(args.expectWorkspaceId).trim() !== "";
          let sid = hasSession ? String(args.expectSessionId) : "999";
          if (
            !hasSession &&
            args &&
            args.rejectSessionId !== undefined &&
            args.rejectSessionId !== null &&
            String(args.rejectSessionId) === sid
          ) {
            sid = "1001";
          }
          const wsid = hasWs ? String(args.expectWorkspaceId) : hasSession ? null : "777";
          const url = wsid
            ? `chrome://doubao-chat/chat/workspace/${wsid}`
            : `chrome://doubao-chat/chat/${sid}`;
          return {
            ok: true,
            ready: true,
            editorReady: true,
            url,
            sessionId: sid,
            workspaceId: wsid,
            inWorkspace: Boolean(wsid),
            plainChat: false,
          };
        }
        calls.push({ kind: "control", action, args, targetId });
        const custom = overrides.control?.[action];
        if (custom) {
          return await resolveOverride(custom, args, calls);
        }
        if (controlResponses[action]) return await controlResponses[action](args);
        return { ok: true };
      },
      async (prompt, options = {}) => {
        calls.push({ kind: "send", prompt, options, targetId });
        const sendFn = overrides.sendResponse || defaultSend;
        return await sendFn(prompt, options);
      },
      () => {
        calls.push({ kind: "status", targetId });
        return statusFor(targetId);
      }
    );
  };

  const adapterDeps = {
    workspaceMapPath: nextWorkspaceMapPath(),
    ...(overrides.workspaceMap
      ? { readWorkspaceMap: () => overrides.workspaceMap }
      : {}),
    ...(overrides.adapterDeps && typeof overrides.adapterDeps === "object"
      ? overrides.adapterDeps
      : {}),
  };
  const adapter = createDoubaoAdapter(scriptsDir, {
    cdp,
    evalInTarget,
    readScript,
    ...adapterDeps,
  });
  return { adapter, calls, cdpCalls, tabs };
}

test("pickDoubaoTarget excludes helper pages and prefers doubao-chat / doubao.com chat pages", () => {
  const tabs = [
    { targetId: "bg", url: "doubao://doubao-background/", title: "bg" },
    { targetId: "launcher", url: "doubao://doubao-launcher/abc", title: "launcher" },
    { targetId: "preheat", url: "https://x/preheat", title: "preheat" },
    { targetId: "iframe", url: "https://x/drive-iframe/y", title: "iframe" },
    { targetId: "dev", url: "devtools://devtools", title: "devtools" },
    { targetId: "blank", url: "about:blank", title: "" },
    { targetId: "web", url: "https://www.doubao.com/chat/123", title: "豆包网页" },
    { targetId: "chat", url: "chrome://doubao-chat/chat/456", title: "豆包" },
  ];
  assert.equal(pickDoubaoTarget(tabs).targetId, "chat");
  assert.equal(pickDoubaoTarget([tabs[0], tabs[6]]).targetId, "web");
  assert.equal(pickDoubaoTarget([tabs[0], tabs[1], tabs[7]]).targetId, "chat");
  assert.equal(pickDoubaoTarget([tabs[0], tabs[1], tabs[2]]), null);
  assert.equal(pickDoubaoTarget(tabs, { targetId: "bg" }).targetId, "bg");
  assert.equal(pickDoubaoTarget(tabs, { urlContains: "doubao-launcher" }).targetId, "launcher");
  assert.throws(() => pickDoubaoTarget(tabs, { targetId: "nope" }), /not found/);
  assert.throws(() => pickDoubaoTarget(tabs, { urlContains: "missing" }), /No Doubao target/);
  assert.equal(pickDoubaoTarget([]), null);
});

test("doubao workspace/conversation compaction shapes", () => {
  const projects = [
    makeProject("1", "Proj", "D:\\Proj", ["a", "b", "c"]),
    makeProject("2", "Two", "D:\\Two", []),
  ];
  const def = compactDoubaoWorkspaces(projects, {});
  assert.deepEqual(def, [
    { id: "1", title: "Proj", path: "D:\\Proj", count: 3 },
    { id: "2", title: "Two", path: "D:\\Two", count: 0 },
  ]);
  assert.equal(def[0].conversationIds, undefined);
  assert.equal(def[0].folders, undefined);
  const verbose = compactDoubaoWorkspaces(projects, { verbose: true });
  assert.deepEqual(verbose[0].conversationIds, ["a", "b", "c"]);
  assert.equal(verbose[0].folders[0].folderDeviceId, "device-1");
  assert.equal(compactDoubaoWorkspaces(projects, { limit: 1 }).length, 1);

  const convs = Array.from({ length: 10 }, (_, i) => ({
    sessionId: String(i + 1),
    title: `T${i + 1}`,
    href: `/chat/${i + 1}`,
  }));
  const convDef = compactDoubaoConversations(convs, {});
  assert.equal(convDef.length, 8);
  assert.deepEqual(convDef[0], { sessionId: "1", title: "T1" });
  assert.equal(convDef[0].href, undefined);
  assert.equal(compactDoubaoConversations(convs, { limit: 3 }).length, 3);
  const convVerbose = compactDoubaoConversations(convs, { verbose: true, limit: 2 });
  assert.equal(convVerbose.length, 2);
  assert.equal(convVerbose[0].href, "/chat/1");
});

test("doubao_control workspaces alias is compact, supports verbose/limit, and rejects unknown actions", async () => {
  const projects = [
    makeProject("1", "Proj", "D:\\Proj", ["a", "b", "c"]),
    makeProject("2", "Two", "D:\\Two", []),
  ];
  await withTempLeaseEnv("acm-doubao-ws-", async () => {
    const h = createHarness({ workspaces: { ok: true, workspaces: projects, projects } });
    const def = await h.adapter.control({ action: "projects" });
    // Control now first probes/locks a specific VIEW, so the workspaces DOM call
    // is no longer the very first recorded call: it is the first control call.
    const controlCalls = h.calls.filter((call) => call.kind === "control");
    assert.equal(controlCalls[0].action, "workspaces");
    assert.equal(controlCalls[0].targetId, "chat");
    assert.equal(def.ok, true);
    assert.equal(def.targetId, "chat");
    assert.deepEqual(def.workspaces, [
      { id: "1", title: "Proj", path: "D:\\Proj", count: 3 },
      { id: "2", title: "Two", path: "D:\\Two", count: 0 },
    ]);
    const verbose = await h.adapter.control({ action: "workspaces", verbose: true });
    assert.deepEqual(verbose.workspaces[0].conversationIds, ["a", "b", "c"]);
    const limited = await h.adapter.control({ action: "workspaces", limit: 1 });
    assert.equal(limited.workspaces.length, 1);

    const unknown = await h.adapter.control({ action: "wat" });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error, "unknown_action");
  });
});

test("doubao_control conversations default limit 8, optional limit/verbose, and inspect summary", async () => {
  const convs = Array.from({ length: 10 }, (_, i) => ({
    sessionId: String(i + 1),
    title: `T${i + 1}`,
    href: `/chat/${i + 1}`,
  }));
  const projects = [makeProject("1", "Proj", "D:\\Proj"), makeProject("2", "Two", "D:\\Two")];
  const h = createHarness({
    conversations: { ok: true, conversations: convs },
    workspaces: { ok: true, workspaces: projects, projects },
    statusResponse: {
      ok: true,
      state: "idle",
      title: "豆包",
      url: "chrome://doubao-chat/chat/workspace/777",
      sessionId: null,
      workspaceId: "777",
      inWorkspace: true,
      textboxReady: true,
      responseCount: 1,
      lastResponseTail: "",
    },
  });
  const def = await h.adapter.control({ action: "conversations" });
  assert.equal(def.conversations.length, 8);
  assert.deepEqual(def.conversations[0], { sessionId: "1", title: "T1" });
  assert.equal(def.conversations[0].href, undefined);
  const limited = await h.adapter.control({ action: "conversations", limit: 3 });
  assert.equal(limited.conversations.length, 3);
  const verbose = await h.adapter.control({ action: "conversations", verbose: true, limit: 2 });
  assert.equal(verbose.conversations[0].href, "/chat/1");

  const inspected = await h.adapter.control({ action: "inspect" });
  assert.deepEqual(inspected, {
    url: "chrome://doubao-chat/chat/workspace/777",
    title: "豆包",
    sessionId: null,
    workspaceId: "777",
    state: "idle",
    textboxReady: true,
    workspaceCount: 2,
    recentCount: 10,
  });
});

test("doubao send default opens a new task chat and picks the real chat target", async () => {
  const h = createHarness();
  const res = await h.adapter.send({ prompt: "hello" });
  assert.equal(res.ok, true);
  assert.equal(res.route, "new_chat");
  assert.equal(res.newChat, true);
  assert.equal(res.switchedConversation, false);
  assert.equal(res.chatMode, "task");
  assert.equal(res.sessionId, "999");
  const controls = h.calls.filter((c) => c.kind === "control");
  assert.equal(controls.length, 1);
  assert.equal(controls[0].action, "new_chat");
  assert.deepEqual(controls[0].args, { chatMode: "task" });
  assert.equal(controls[0].targetId, "chat");
  const sendCall = h.calls.find((c) => c.kind === "send");
  assert.equal(sendCall.targetId, "chat");
  assert.equal(sendCall.prompt, "hello");
  assert.equal(sendCall.options.newChat, true);
  assert.equal(sendCall.options.switchedConversation, false);
  assert.equal(sendCall.options.chatMode, "task");
});

test("doubao send chatMode chat uses create conversation mode", async () => {
  const h = createHarness();
  const res = await h.adapter.send({ prompt: "hello", chatMode: "chat" });
  assert.equal(res.route, "new_chat");
  assert.equal(res.chatMode, "chat");
  const ctrl = h.calls.find((c) => c.kind === "control");
  assert.equal(ctrl.action, "new_chat");
  assert.deepEqual(ctrl.args, { chatMode: "chat" });
});

test("doubao send newChat:false stays in current conversation without control navigation", async () => {
  const h = createHarness({
    sendResponse: (prompt, options) => ({
      ok: true,
      sent: true,
      responseCountBefore: 5,
      lastResponseTailBefore: "prev",
      sessionId: "123",
      switchedConversation: options.switchedConversation,
      newChat: options.newChat,
      chatMode: options.chatMode,
    }),
  });
  const res = await h.adapter.send({ prompt: "hello", newChat: false });
  assert.equal(res.route, "stay");
  assert.equal(res.newChat, false);
  assert.equal(res.switchedConversation, false);
  assert.equal(h.calls.filter((c) => c.kind === "control").length, 0);
  const sendCall = h.calls.find((c) => c.kind === "send");
  assert.equal(sendCall.options.newChat, false);
});

test("doubao send sessionId opens existing conversation and marks switchedConversation", async () => {
  const h = createHarness();
  const res = await h.adapter.send({ prompt: "follow-up", sessionId: "123" });
  assert.equal(res.ok, true);
  assert.equal(res.route, "session");
  assert.equal(res.switchedConversation, true);
  assert.equal(res.newChat, false);
  const ctrl = h.calls.find((c) => c.kind === "control");
  assert.equal(ctrl.action, "open_conversation");
  assert.deepEqual(ctrl.args, { sessionId: "123" });
  const sendCall = h.calls.find((c) => c.kind === "send");
  assert.equal(sendCall.options.switchedConversation, true);
  assert.equal(sendCall.options.newChat, false);
});

test("doubao send workspaceId opens project homepage for a new task", async () => {
  const h = createHarness();
  const res = await h.adapter.send({ prompt: "task", workspaceId: "777" });
  assert.equal(res.ok, true);
  assert.equal(res.route, "workspace");
  assert.equal(res.newChat, true);
  assert.equal(res.workspaceId, "777");
  assert.equal(res.workspaceTitle, "Proj");
  const controls = h.calls.filter((c) => c.kind === "control");
  assert.equal(controls.length, 1);
  assert.equal(controls[0].action, "open_workspace");
  assert.equal(controls[0].args.workspaceId, "777");
  const sendCall = h.calls.find((c) => c.kind === "send");
  assert.equal(sendCall.options.newChat, true);
  assert.equal(sendCall.options.workspaceId, "777");
});

test("doubao send workspacePath+workspaceTitle creates/reuses workspace then opens it", async () => {
  const h = createHarness({
    createWorkspace: (args) => ({
      ok: true,
      existed: false,
      workspace: args.path,
      workspaceId: "p8",
      projectId: "p8",
      title: args.title || "New",
    }),
    openWorkspace: (args) => ({
      ok: true,
      workspaceId: args.workspaceId,
      projectId: args.workspaceId,
      title: args.title || "New",
      workspacePath: "D:\\New",
      editorReady: true,
    }),
  });
  const res = await h.adapter.send({
    prompt: "task",
    workspacePath: "D:\\New",
    workspaceTitle: "MyProj",
  });
  assert.equal(res.ok, true);
  assert.equal(res.route, "workspace");
  assert.equal(res.workspaceCreated, true);
  assert.equal(res.workspaceId, "p8");
  assert.equal(res.workspaceTitle, "MyProj");
  assert.equal(res.newChat, true);
  const createCall = h.calls.find((c) => c.kind === "control" && c.action === "create_workspace");
  assert.deepEqual(createCall.args, { path: "D:\\New", title: "MyProj" });
  const openCall = h.calls.find((c) => c.kind === "control" && c.action === "open_workspace");
  assert.equal(openCall.args.workspaceId, "p8");
  const sendCall = h.calls.find((c) => c.kind === "send");
  assert.equal(sendCall.options.workspaceCreated, true);
  assert.equal(sendCall.options.workspaceId, "p8");
});

test("doubao send workspace shortcut matches existing project by name/id/path", async () => {
  const projects = [
    makeProject("p7", "小鲸鱼2号", "D:\\work\\x", ["c1"]),
    makeProject("p8", "Other", "D:\\Other", []),
  ];
  for (const workspace of ["小鲸鱼2号", "p7", "d:/WORK/x/"]) {
    const h = createHarness({
      workspaces: { ok: true, workspaces: projects, projects },
      openWorkspace: (args) => ({
        ok: true,
        workspaceId: args.workspaceId,
        projectId: args.workspaceId,
        title: args.title || "小鲸鱼2号",
        editorReady: true,
      }),
    });
    const res = await h.adapter.send({ prompt: "task", workspace });
    assert.equal(res.ok, true, `workspace=${workspace}`);
    assert.equal(res.route, "workspace");
    assert.equal(res.newChat, true);
    assert.equal(res.workspaceId, "p7");
    assert.equal(res.workspaceTitle, "小鲸鱼2号");
    assert.equal(res.workspaceCreated, false);
    assert.equal(
      h.calls.some((c) => c.kind === "control" && c.action === "create_workspace"),
      false
    );
    const openCall = h.calls.find((c) => c.kind === "control" && c.action === "open_workspace");
    assert.equal(openCall.args.workspaceId, "p7");
  }
});

test("doubao send workspace shortcut auto-creates a missing local path in one step", async () => {
  const h = createHarness({
    workspaces: { ok: true, workspaces: [], projects: [] },
    createWorkspace: (args) => ({
      ok: true,
      existed: false,
      workspace: args.path,
      workspaceId: "p9",
      projectId: "p9",
      title: "New Dir",
    }),
    openWorkspace: (args) => ({
      ok: true,
      workspaceId: args.workspaceId,
      projectId: args.workspaceId,
      title: "New Dir",
      workspacePath: "D:\\New Dir",
      editorReady: true,
    }),
  });
  const res = await h.adapter.send({ prompt: "task", workspace: "D:\\New Dir" });
  assert.equal(res.ok, true);
  assert.equal(res.workspaceId, "p9");
  assert.equal(res.workspaceTitle, "New Dir");
  assert.equal(res.workspaceCreated, true);
  assert.equal(res.newChat, true);
  const createCall = h.calls.find((c) => c.kind === "control" && c.action === "create_workspace");
  assert.equal(createCall.args.path, "D:\\New Dir");
  const openCall = h.calls.find((c) => c.kind === "control" && c.action === "open_workspace");
  assert.equal(openCall.args.workspaceId, "p9");
});

test("doubao send workspace shortcut rejects an unknown non-path name", async () => {
  const h = createHarness({
    workspaces: { ok: true, workspaces: [makeProject("1", "Known", "D:\\Known")], projects: [] },
  });
  const res = await h.adapter.send({ prompt: "task", workspace: "不存在" });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "workspace_not_found");
  assert.deepEqual(res.available, ["Known"]);
  assert.equal(h.calls.some((c) => c.kind === "send"), false);
});

test("doubao control tabs and inspect never require helper pages", async () => {
  await withTempLeaseEnv("acm-doubao-tabs-", async () => {
    const h = createHarness();
    const tabs = await h.adapter.control({ action: "tabs", limit: 2 });
    assert.equal(tabs.ok, true);
    // Background / launcher home / preheat / drive-iframe / devtools / about:blank
    // are helper pages; exactly one real chat view remains.
    assert.equal(tabs.count, 1);
    assert.equal(tabs.tabs.length, 1);
    assert.equal(tabs.healthyCount, 1);
    assert.equal(tabs.leasedCount, 0);
    assert.deepEqual(tabs.tabs, tabs.views);
    assert.equal(tabs.views[0].targetId, "chat");
    assert.equal(tabs.views[0].healthy, true);
    assert.equal(tabs.views[0].textboxReady, true);
    assert.equal(tabs.views[0].leased, false);
    assert.equal(
      h.calls.filter((call) => call.kind === "status").length >= 1,
      true,
      "tabs must probe view health through the status script"
    );

    const inspected = await h.adapter.control({ action: "inspect" });
    assert.equal(inspected.sessionId, "123");
    assert.equal(inspected.state, "idle");
    assert.equal(inspected.textboxReady, true);
    assert.equal(inspected.workspaceCount, 0);
    assert.equal(inspected.recentCount, 0);
  });
});

test("doubao hot-links unified config defaultNewChat/defaultChatMode/cdpPort/autoLaunch", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-doubao-config-"));
  const file = path.join(dir, "config.json");
  const envKeys = [
    "AGENT_COMMANDER_CONFIG",
    "DOUBAO_CDP_PORT",
    "DOUBAO_AUTO_LAUNCH",
    "DOUBAO_NEW_CHAT",
    "DOUBAO_CHAT_MODE",
  ];
  const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  process.env.AGENT_COMMANDER_CONFIG = file;
  delete process.env.DOUBAO_CDP_PORT;
  delete process.env.DOUBAO_AUTO_LAUNCH;
  delete process.env.DOUBAO_NEW_CHAT;
  delete process.env.DOUBAO_CHAT_MODE;
  try {
    fs.writeFileSync(
      file,
      JSON.stringify({
        workers: {
          doubao: {
            defaultNewChat: false,
            defaultChatMode: "chat",
            cdpPort: 9333,
            autoLaunch: false,
          },
        },
      }),
      "utf8"
    );
    const h1 = createHarness();
    const res1 = await h1.adapter.send({ prompt: "hello" });
    assert.equal(res1.ok, true);
    assert.equal(res1.route, "stay");
    assert.equal(res1.newChat, false);
    assert.equal(res1.chatMode, "chat");
    assert.equal(h1.calls.filter((c) => c.kind === "control").length, 0);
    const desc1 = h1.adapter.describe();
    assert.equal(desc1.cdpPort, 9333);
    assert.equal(desc1.autoLaunch, false);

    const portResult = await h1.adapter.control({ action: "new_chat" });
    assert.equal(portResult.ok, true);
    const newChatCall = h1.calls.find((c) => c.kind === "control" && c.action === "new_chat");
    assert.deepEqual(newChatCall.args, { chatMode: "chat" });

    fs.writeFileSync(
      file,
      JSON.stringify({
        workers: {
          doubao: {
            defaultNewChat: true,
            defaultChatMode: "task",
            cdpPort: 9333,
            autoLaunch: false,
          },
        },
      }),
      "utf8"
    );
    const bumped = new Date(Date.now() + 2000);
    fs.utimesSync(file, bumped, bumped);
    const h2 = createHarness();
    const res2 = await h2.adapter.send({ prompt: "hello" });
    assert.equal(res2.route, "new_chat");
    assert.equal(res2.newChat, true);
    assert.equal(res2.chatMode, "task");

    // Explicit args win over config.
    const h3 = createHarness();
    const res3 = await h3.adapter.send({ prompt: "hello", newChat: false, chatMode: "chat" });
    assert.equal(res3.route, "stay");
    assert.equal(res3.newChat, false);
    assert.equal(res3.chatMode, "chat");

    // Env vars win over config.
    process.env.DOUBAO_CDP_PORT = "9555";
    process.env.DOUBAO_AUTO_LAUNCH = "1";
    process.env.DOUBAO_NEW_CHAT = "1";
    process.env.DOUBAO_CHAT_MODE = "chat";
    const descEnv = h2.adapter.describe();
    assert.equal(descEnv.cdpPort, 9555);
    assert.equal(descEnv.autoLaunch, true);
    const h4 = createHarness();
    const res4 = await h4.adapter.send({ prompt: "hello" });
    assert.equal(res4.route, "new_chat");
    assert.equal(res4.chatMode, "chat");
  } finally {
    for (const key of envKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("config v1.7.1: workers.doubao.autoRestartWithCdp defaults true and saveConfig validates boolean", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-doubao-autorestart-config-"));
  const file = path.join(dir, "config.json");
  const env = { AGENT_COMMANDER_CONFIG: file };
  try {
    assert.equal(DEFAULT_CONFIG.workers.doubao.autoRestartWithCdp, true);
    assert.equal(loadConfig(env).workers.doubao.autoRestartWithCdp, true);

    const savedOff = saveConfig(
      { workers: { doubao: { autoRestartWithCdp: false } } },
      { env }
    );
    assert.equal(savedOff.workers.doubao.autoRestartWithCdp, false);
    assert.equal(loadConfig(env).workers.doubao.autoRestartWithCdp, false);
    const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(onDisk.workers.doubao.autoRestartWithCdp, false);

    assert.throws(
      () =>
        saveConfig(
          { workers: { doubao: { autoRestartWithCdp: "yes" } } },
          { env }
        ),
      /workers\.doubao\.autoRestartWithCdp/
    );

    fs.writeFileSync(
      file,
      JSON.stringify({ workers: { doubao: { autoLaunch: false } } }),
      "utf8"
    );
    const bumped = new Date(Date.now() + 2000);
    fs.utimesSync(file, bumped, bumped);
    const legacy = loadConfig(env);
    assert.equal(legacy.workers.doubao.autoLaunch, false);
    assert.equal(legacy.workers.doubao.autoRestartWithCdp, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("restartDoubaoWithCdp stops process, waits for exit, relaunches with --remote-debugging-port=9223 and waits for CDP", async () => {
  const commands = [];
  const sleeps = [];
  const wsUrl = "ws://127.0.0.1:9223/devtools/browser/restarted";
  let runningPolls = 0;
  let probeCalls = 0;
  const execFileSync = (file, args) => {
    commands.push({ file, args });
    return "0";
  };
  const isDoubaoRunning = () => {
    runningPolls += 1;
    return runningPolls < 3; // true -> still exiting -> false
  };
  const probeDoubaoHttp = async (port) => {
    assert.equal(port, 9223);
    probeCalls += 1;
    return probeCalls >= 2 ? wsUrl : null;
  };
  const ws = await restartDoubaoWithCdp("D:\\Doubao\\app\\Doubao.exe", 9223, {
    platform: "win32",
    execFileSync,
    isDoubaoRunning,
    probeDoubaoHttp,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    stopTimeoutMs: 200,
    cdpTimeoutMs: 200,
    processPollMs: 10,
    cdpPollMs: 12,
  });
  assert.equal(ws, wsUrl);
  assert.ok(runningPolls >= 3);
  assert.ok(probeCalls >= 2);
  assert.ok(sleeps.includes(10));
  assert.ok(sleeps.includes(12));

  assert.equal(commands.length, 2);
  assert.equal(commands[0].file, "powershell.exe");
  const stopScript = commands[0].args.join(" ");
  assert.match(stopScript, /Get-Process -Name 'Doubao' -ErrorAction SilentlyContinue \| Stop-Process -Force/);
  assert.equal(commands[1].file, "powershell.exe");
  const launchScript = commands[1].args.join(" ");
  assert.match(launchScript, /--remote-debugging-port=9223/);
  assert.match(launchScript, /Doubao\.exe/);
});

test("restartDoubaoWithCdp falls back to taskkill when PowerShell stop fails", async () => {
  const commands = [];
  let attempts = 0;
  const execFileSync = (file, args) => {
    commands.push({ file, args });
    if (file === "powershell.exe" && args.join(" ").includes("Get-Process -Name 'Doubao'")) {
      throw new Error("powershell stop failed");
    }
    return "0";
  };
  const ws = await restartDoubaoWithCdp("D:\\Doubao\\app\\Doubao.exe", 9223, {
    platform: "win32",
    execFileSync,
    isDoubaoRunning: () => {
      attempts += 1;
      return attempts === 1;
    },
    launchDoubaoDetached: (exe, port) => {
      commands.push({ launch: true, exe, port });
    },
    waitForDoubaoWs: async (port) => {
      assert.equal(port, 9223);
      return "ws://127.0.0.1:9223/devtools/browser/fallback";
    },
    sleep: async () => {},
    stopTimeoutMs: 100,
    cdpTimeoutMs: 100,
  });
  assert.equal(ws, "ws://127.0.0.1:9223/devtools/browser/fallback");
  const taskkill = commands.find((c) => c.file === "taskkill");
  assert.ok(taskkill);
  assert.deepEqual(taskkill.args, ["/IM", "Doubao.exe", "/F"]);
  const launch = commands.find((c) => c.launch);
  assert.equal(launch.exe, "D:\\Doubao\\app\\Doubao.exe");
  assert.equal(launch.port, 9223);
});

test("resolveDoubaoWsUrl auto-restarts running Doubao without CDP when autoRestartWithCdp=true", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-doubao-autorestart-"));
  const file = path.join(dir, "config.json");
  const exePath = path.join(dir, "Doubao.exe");
  fs.writeFileSync(exePath, "");
  fs.writeFileSync(
    file,
    JSON.stringify({
      workers: {
        doubao: {
          cdpPort: 9223,
          autoLaunch: true,
          autoRestartWithCdp: true,
        },
      },
    }),
    "utf8"
  );
  try {
    const env = { AGENT_COMMANDER_CONFIG: file };
    const wsUrl = "ws://127.0.0.1:9223/devtools/browser/auto-restart";
    const commands = [];
    const state = { running: true, stopped: false, launched: false, probeCalls: 0 };
    const execFileSync = (exe, args) => {
      const text = args.join(" ");
      commands.push({ exe, text });
      if (exe === "powershell.exe" && text.includes("Stop-Process -Force")) {
        state.stopped = true;
      }
      if (exe === "powershell.exe" && text.includes("Win32_Process")) {
        state.launched = true;
      }
      return "0";
    };
    const ws = await resolveDoubaoWsUrl({
      env,
      activePortPath: path.join(dir, "missing-DevToolsActivePort"),
      exePath,
      execFileSync,
      platform: "win32",
      isDoubaoRunning: () => {
        if (!state.running) return false;
        if (state.stopped) {
          state.running = false;
          return false;
        }
        return true;
      },
      probeDoubaoHttp: async (port) => {
        assert.equal(port, 9223);
        state.probeCalls += 1;
        return state.launched ? wsUrl : null;
      },
      sleep: async () => {},
      stopTimeoutMs: 100,
      cdpTimeoutMs: 100,
      processPollMs: 5,
      cdpPollMs: 5,
    });
    assert.equal(ws, wsUrl);
    assert.equal(state.stopped, true);
    assert.equal(state.launched, true);
    assert.ok(state.probeCalls >= 2);
    assert.ok(commands.some((c) => /Stop-Process -Force/.test(c.text)));
    assert.ok(commands.some((c) => /--remote-debugging-port=9223/.test(c.text)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveDoubaoWsUrl keeps original error when autoRestartWithCdp=false or DOUBAO_AUTO_RESTART=0", async () => {
  for (const mode of ["config-false", "env-zero"]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-doubao-norestart-"));
    const file = path.join(dir, "config.json");
    const exePath = path.join(dir, "Doubao.exe");
    fs.writeFileSync(exePath, "");
    fs.writeFileSync(
      file,
      JSON.stringify({
        workers: {
          doubao: {
            cdpPort: 9223,
            autoLaunch: true,
            autoRestartWithCdp: mode !== "config-false",
          },
        },
      }),
      "utf8"
    );
    try {
      const env = {
        AGENT_COMMANDER_CONFIG: file,
        ...(mode === "env-zero" ? { DOUBAO_AUTO_RESTART: "0" } : {}),
      };
      let stopOrLaunchCalled = false;
      await assert.rejects(
        () =>
          resolveDoubaoWsUrl({
            env,
            activePortPath: path.join(dir, "missing-DevToolsActivePort"),
            exePath,
            platform: "win32",
            execFileSync: () => {
              stopOrLaunchCalled = true;
              return "0";
            },
            isDoubaoRunning: () => true,
            probeDoubaoHttp: async () => null,
            sleep: async () => {},
          }),
        (err) => {
          assert.match(
            String(err?.message || err),
            /Doubao is already running without CDP port 9223\. Exit Doubao completely \(including system tray\) and retry\./
          );
          assert.equal(/auto-restart failed/.test(String(err?.message || err)), false);
          return true;
        }
      );
      assert.equal(stopOrLaunchCalled, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------------------
// Audit regression tests: P0-4 / P1-6 / P1-7 / P1-8 / P1-9 / P2-4
// ---------------------------------------------------------------------------

function makeInstantAdapterDeps() {
  const clock = { now: 0 };
  return {
    clock,
    deps: {
      now: () => clock.now,
      sleep: async (ms) => {
        clock.now += Math.max(1, Number(ms) || 1);
      },
      withOperationLock: async (_name, fn) => await fn(),
    },
  };
}

function makePromptSendEnv({ initialHref = "chrome://doubao-chat/chat/111", messages = ["old answer"] } = {}) {
  const state = {
    messages: [...messages],
    bodyText: "",
    clicked: false,
    events: [],
    buttons: null,
    onClick: null,
  };
  const location = { href: initialHref };
  const editor = {
    tagName: "DIV",
    innerText: "",
    textContent: "",
    focus() {},
    dispatchEvent(ev) {
      state.events.push(
        `${ev && ev.type ? ev.type : ""}${ev && ev.key ? ":" + ev.key : ""}`
      );
      return true;
    },
  };
  const sendButton = {
    disabled: false,
    innerText: "",
    getAttribute(name) {
      if (name === "aria-label") return "发送";
      if (name === "data-testid") return "send";
      return "";
    },
    click() {
      state.clicked = true;
      if (typeof state.onClick === "function") state.onClick(state, location);
    },
  };
  const document = {
    title: "豆包",
    body: {
      get innerText() {
        return state.bodyText;
      },
    },
    querySelector(sel) {
      if (/ProseMirror|chat_input_input/.test(sel)) return editor;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === "button") return state.buttons ? state.buttons(state) : [sendButton];
      if (sel.includes("receive_message")) {
        return state.messages.map((t) =>
          typeof t === "string" ? { innerText: t } : t
        );
      }
      return [];
    },
    execCommand(cmd, _ui, value) {
      if (cmd === "selectAll") return true;
      if (cmd === "delete") {
        editor.innerText = "";
        editor.textContent = "";
        return true;
      }
      if (cmd === "insertText") {
        editor.innerText = String(value);
        editor.textContent = String(value);
        return true;
      }
      return true;
    },
  };
  return { document, location, state, editor, sendButton };
}

async function runPromptSend(prompt, options, env) {
  class FakeEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
      Object.assign(this, init);
    }
  }
  class FakeInputEvent extends FakeEvent {}
  class FakeKeyboardEvent extends FakeEvent {}
  const fn = new Function(
    "document",
    "location",
    "Event",
    "InputEvent",
    "KeyboardEvent",
    `return (${sendScriptSrc})(${JSON.stringify(prompt)}, ${JSON.stringify(options)});`
  );
  return await fn(env.document, env.location, FakeEvent, FakeInputEvent, FakeKeyboardEvent);
}

function runStatusScript(document, location) {
  const fn = new Function("document", "location", `return (${statusScriptSrc})();`);
  return fn(document, location);
}

function makeControlTimer() {
  const clock = { now: 0 };
  class FakeDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(clock.now);
      else super(...args);
    }
    static now() {
      return clock.now;
    }
  }
  const fakeSetTimeout = (fn, ms = 0) => {
    const id = setTimeout(() => {
      clock.now += Math.max(0, Number(ms) || 0);
      fn();
    }, 1);
    return id;
  };
  return {
    clock,
    async run(action, args, env) {
      const fn = new Function(
        "document",
        "location",
        "setTimeout",
        "URL",
        "HTMLInputElement",
        "HTMLTextAreaElement",
        "Event",
        "Date",
        `return (${controlScriptSrc})(${JSON.stringify(action)}, ${JSON.stringify(args)});`
      );
      return await fn(
        env.document,
        env.location,
        fakeSetTimeout,
        URL,
        class {},
        class {},
        class {},
        FakeDate
      );
    },
  };
}

test("P0-4 open_conversation ready:false fails control and never invokes send", async () => {
  const { deps } = makeInstantAdapterDeps();
  const h = createHarness({
    adapterDeps: deps,
    control: {
      open_conversation: () => ({
        ok: true,
        method: "navigate",
        sessionId: "123",
        url: "chrome://doubao-chat/chat/100",
        navigating: true,
        switched: true,
      }),
    },
    readyResponse: () => ({
      ok: true,
      ready: false,
      editorReady: true,
      url: "chrome://doubao-chat/chat/100",
      sessionId: "100",
      workspaceId: null,
      plainChat: false,
    }),
  });
  const res = await h.adapter.send({ prompt: "follow-up", sessionId: "123" });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "control_not_ready");
  assert.equal(h.calls.some((c) => c.kind === "send"), false);
  assert.ok(h.calls.some((c) => c.kind === "ready"));
});

test("P0-4 waitForReady ready:false fails even if editorReady is true", async () => {
  const { deps } = makeInstantAdapterDeps();
  const h = createHarness({
    adapterDeps: deps,
    control: {
      open_conversation: () => ({
        ok: true,
        method: "click",
        sessionId: "123",
        url: "chrome://doubao-chat/chat/123",
        ready: false,
        editorReady: false,
        switched: true,
      }),
    },
    readyResponse: () => ({
      ok: true,
      ready: false,
      editorReady: true,
      url: "chrome://doubao-chat/chat/123",
      sessionId: "123",
      workspaceId: null,
    }),
  });
  const res = await h.adapter.send({ prompt: "follow-up", sessionId: "123" });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "control_not_ready");
  assert.equal(h.calls.some((c) => c.kind === "send"), false);
});

test("P0-4 direct control result with mismatched URL sessionId blocks send", async () => {
  const { deps } = makeInstantAdapterDeps();
  const h = createHarness({
    adapterDeps: deps,
    control: {
      open_conversation: (args) => ({
        ok: true,
        method: "click",
        sessionId: args.sessionId,
        url: "chrome://doubao-chat/chat/999",
        editorReady: true,
        switched: true,
      }),
    },
  });
  const res = await h.adapter.send({ prompt: "follow-up", sessionId: "123" });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "control_not_ready");
  assert.equal(h.calls.some((c) => c.kind === "send"), false);
});

test("P0-4 send preflight rejects a target whose sessionId no longer matches", async () => {
  const { deps } = makeInstantAdapterDeps();
  const h = createHarness({
    adapterDeps: deps,
    readyResponse: (args) => ({
      ok: true,
      ready: true,
      editorReady: true,
      url: "chrome://doubao-chat/chat/456",
      sessionId: "456",
      workspaceId: null,
      plainChat: false,
    }),
  });
  const res = await h.adapter.send({ prompt: "follow-up", sessionId: "123" });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "target_not_ready");
  assert.equal(res.error, "control_not_ready");
  assert.equal(h.calls.some((c) => c.kind === "send"), false);
});

test("P0-4 new_chat redirected to /chat/<newSessionId> is accepted without forcing plain /chat", async () => {
  const { deps } = makeInstantAdapterDeps();
  let sawRejectSession = false;
  const h = createHarness({
    adapterDeps: deps,
    control: {
      new_chat: () => ({
        ok: true,
        chatMode: "task",
        mode: "new_chat",
        sessionId: "200",
        previousSessionId: "100",
        workspaceId: null,
        url: "chrome://doubao-chat/chat/200",
        editorReady: false,
        navigating: true,
      }),
    },
    readyResponse: (args) => {
      if (args.rejectSessionId !== undefined) {
        assert.equal(String(args.rejectSessionId), "100");
        sawRejectSession = true;
      }
      return {
        ok: true,
        ready: true,
        editorReady: true,
        url: "chrome://doubao-chat/chat/200",
        sessionId: "200",
        workspaceId: null,
        plainChat: false,
      };
    },
  });
  const res = await h.adapter.send({ prompt: "hello" });
  assert.equal(res.ok, true);
  assert.equal(res.route, "new_chat");
  assert.equal(sawRejectSession, true);
  assert.ok(h.calls.some((c) => c.kind === "send"));
});

test("P1-6 stale DevToolsActivePort is probed and falls back to configured port probe", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-doubao-stale-port-"));
  try {
    const portFile = path.join(dir, "DevToolsActivePort");
    fs.writeFileSync(portFile, "9444\n/devtools/browser/stale\n", "utf8");
    const probed = [];
    const wsUrl = "ws://127.0.0.1:9223/devtools/browser/live";
    const res = await resolveDoubaoWsUrl({
      env: {},
      activePortPath: portFile,
      port: 9223,
      autoLaunch: false,
      readDoubaoConfig: () => ({ cdpPort: 9223 }),
      probeDoubaoHttp: async (port) => {
        probed.push(port);
        return port === 9223 ? wsUrl : null;
      },
    });
    assert.equal(res, wsUrl);
    assert.deepEqual(probed, [9444, 9223]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-6 stale DevToolsActivePort falls back to auto-launch inside doubao-cdp-launch lock", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-doubao-stale-launch-"));
  try {
    const portFile = path.join(dir, "DevToolsActivePort");
    const exePath = path.join(dir, "Doubao.exe");
    fs.writeFileSync(portFile, "9444\n/devtools/browser/stale\n", "utf8");
    fs.writeFileSync(exePath, "");
    const wsUrl = "ws://127.0.0.1:9223/devtools/browser/launched";
    const state = { launched: false, launches: 0, probes: [] };
    const locks = [];
    const res = await resolveDoubaoWsUrl({
      env: {},
      activePortPath: portFile,
      exePath,
      port: 9223,
      autoLaunch: true,
      autoRestartWithCdp: true,
      readDoubaoConfig: () => ({ cdpPort: 9223 }),
      isDoubaoRunning: () => false,
      withOperationLock: async (name, fn) => {
        locks.push(name);
        return await fn();
      },
      launchDoubaoDetached: async () => {
        state.launches += 1;
        state.launched = true;
      },
      probeDoubaoHttp: async (port) => {
        state.probes.push(port);
        return state.launched && port === 9223 ? wsUrl : null;
      },
      waitForDoubaoWs: async (port) => {
        assert.equal(port, 9223);
        return state.launched ? wsUrl : null;
      },
      sleep: async () => {},
    });
    assert.equal(res, wsUrl);
    assert.deepEqual(locks, ["doubao-cdp-launch"]);
    assert.equal(state.launches, 1);
    assert.deepEqual(state.probes, [9444, 9223, 9444, 9223]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-6 concurrent resolveDoubaoWsUrl shares single-flight and launches only once", async () => {
  const wsUrl = "ws://127.0.0.1:9223/devtools/browser/concurrent";
  const activePortPath = path.join(
    os.tmpdir(),
    `acm-doubao-missing-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  );
  const state = { launched: false, launches: 0, restarts: 0, locks: 0, probes: 0 };
  const deps = {
    env: {},
    activePortPath,
    port: 9223,
    exePath: "D:\\Fake\\Doubao.exe",
    exeExists: true,
    autoLaunch: true,
    autoRestartWithCdp: true,
    readDoubaoConfig: () => ({}),
    fileExists: () => false,
    withOperationLock: async (_name, fn) => {
      state.locks += 1;
      await new Promise((r) => setTimeout(r, 5));
      return await fn();
    },
    isDoubaoRunning: async () => false,
    launchDoubaoDetached: async () => {
      state.launches += 1;
      await new Promise((r) => setTimeout(r, 15));
      state.launched = true;
    },
    restartDoubaoWithCdp: async () => {
      state.restarts += 1;
      return wsUrl;
    },
    probeDoubaoHttp: async (port) => {
      state.probes += 1;
      await new Promise((r) => setTimeout(r, 2));
      return state.launched && port === 9223 ? wsUrl : null;
    },
    waitForDoubaoWs: async () => (state.launched ? wsUrl : null),
    sleep: async () => {},
  };
  const [a, b] = await Promise.all([resolveDoubaoWsUrl(deps), resolveDoubaoWsUrl(deps)]);
  assert.equal(a, wsUrl);
  assert.equal(b, wsUrl);
  assert.equal(state.launches, 1);
  assert.equal(state.restarts, 0);
  assert.equal(state.locks, 1);
  assert.ok(state.probes >= 2);
});

test("P1-6 single-flight failure is cleaned up and lock re-probes before killing or launching", async () => {
  const wsUrl = "ws://127.0.0.1:9223/devtools/browser/retry";
  const missing1 = path.join(
    os.tmpdir(),
    `acm-doubao-retry-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  );
  let launchAttempts = 0;
  let launched = false;
  const retryDeps = {
    env: {},
    activePortPath: missing1,
    port: 9223,
    exePath: "D:\\Fake\\Doubao.exe",
    exeExists: true,
    autoLaunch: true,
    autoRestartWithCdp: true,
    readDoubaoConfig: () => ({}),
    fileExists: () => false,
    withOperationLock: async (_name, fn) => await fn(),
    isDoubaoRunning: async () => false,
    launchDoubaoDetached: async () => {
      launchAttempts += 1;
      if (launchAttempts === 1) throw new Error("launch boom");
      launched = true;
    },
    probeDoubaoHttp: async (port) => (launched && port === 9223 ? wsUrl : null),
    waitForDoubaoWs: async () => (launched ? wsUrl : null),
    sleep: async () => {},
  };
  await assert.rejects(() => resolveDoubaoWsUrl(retryDeps), /launch boom/);
  const retried = await resolveDoubaoWsUrl(retryDeps);
  assert.equal(retried, wsUrl);
  assert.equal(launchAttempts, 2);

  const wsUrl2 = "ws://127.0.0.1:9223/devtools/browser/reprobed";
  const missing2 = path.join(
    os.tmpdir(),
    `acm-doubao-reprobe-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  );
  let live = false;
  let locks = 0;
  let launches = 0;
  let restarts = 0;
  const res = await resolveDoubaoWsUrl({
    env: {},
    activePortPath: missing2,
    port: 9223,
    exePath: "D:\\Fake\\Doubao.exe",
    exeExists: true,
    autoLaunch: true,
    autoRestartWithCdp: true,
    readDoubaoConfig: () => ({}),
    fileExists: () => false,
    withOperationLock: async (_name, fn) => {
      locks += 1;
      live = true;
      return await fn();
    },
    isDoubaoRunning: () => {
      throw new Error("isDoubaoRunning must not run after a live in-lock re-probe");
    },
    launchDoubaoDetached: () => {
      launches += 1;
    },
    restartDoubaoWithCdp: () => {
      restarts += 1;
      return wsUrl2;
    },
    probeDoubaoHttp: async (port) => (live && port === 9223 ? wsUrl2 : null),
    sleep: async () => {},
  });
  assert.equal(res, wsUrl2);
  assert.equal(locks, 1);
  assert.equal(launches, 0);
  assert.equal(restarts, 0);
});

test("P1-7 status: an unreadable bound session is pending, a conflicting one is foreign", async () => {
  const lock = { withOperationLock: async (_name, fn) => await fn() };
  const emptyPageStatus = {
    ok: true,
    state: "idle",
    title: "豆包",
    url: "chrome://doubao-chat/chat/",
    sessionId: null,
    workspaceId: null,
    inWorkspace: false,
    textboxReady: true,
    responseCount: 0,
    lastResponseTail: "",
  };
  const h = createHarness({ adapterDeps: lock, statusResponse: emptyPageStatus });
  // Bug 1 contract: an EMPTY/unreadable chat id (the SPA is mid-navigation on
  // /chat) is unknown, never evidence of a different conversation. A
  // conflicting CONCRETE id is still foreign and is asserted right below with
  // full strength, so nothing here is relaxed.
  const sess = await h.adapter.status({ sessionId: "123" });
  assert.notEqual(sess.ok, false);
  assert.notEqual(sess.state, "foreign");
  assert.equal(sess.foreign, undefined);
  assert.notEqual(sess.reason, "foreign_session");
  assert.equal(sess.sessionVerdict, "session_pending");
  assert.equal(sess.sessionProvisional, true);
  assert.equal(sess.expectedSessionId, "123");
  assert.equal(sess.url, "chrome://doubao-chat/chat/");
  assert.equal(sess.sessionId, null);
  assert.equal(sess.workspaceId, null);

  // A bound session that conflicts with a settled id is genuinely foreign.
  const hMismatch = createHarness({
    adapterDeps: lock,
    statusResponse: {
      ...emptyPageStatus,
      url: "chrome://doubao-chat/chat/456",
      sessionId: "456",
    },
  });
  const mismatch = await hMismatch.adapter.status({ sessionId: "123" });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.state, "foreign");
  assert.equal(mismatch.foreign, true);
  assert.equal(mismatch.reason, "foreign_session");
  assert.equal(mismatch.expectedSessionId, "123");
  assert.equal(mismatch.sessionId, "456");
  assert.equal("lastResponseTail" in mismatch, false);
  assert.equal("responseCount" in mismatch, false);

  const ws = await h.adapter.status({ workspaceId: "777" });
  assert.equal(ws.ok, false);
  assert.equal(ws.state, "foreign");
  assert.equal(ws.foreign, true);
  assert.equal(ws.reason, "foreign_workspace");
  assert.equal(ws.workspaceId, null);
  assert.equal("lastResponseTail" in ws, false);
  const proj = await h.adapter.status({ projectId: "777" });
  assert.equal(proj.reason, "foreign_workspace");

  const h2 = createHarness({
    adapterDeps: lock,
    statusResponse: {
      ok: true,
      state: "idle",
      title: "豆包",
      url: "chrome://doubao-chat/chat/123",
      sessionId: "123",
      workspaceId: null,
      inWorkspace: false,
      textboxReady: true,
      responseCount: 2,
      lastResponseTail: "done",
    },
  });
  const matched = await h2.adapter.status({ sessionId: "123" });
  assert.equal(matched.ok, true);
  assert.equal(matched.state, "idle");
  assert.equal(matched.sessionId, "123");
  assert.equal(matched.lastResponseTail, "done");
  assert.equal(matched.foreign, undefined);

  const h3 = createHarness({
    adapterDeps: lock,
    statusResponse: {
      ok: true,
      state: "idle",
      title: "豆包",
      url: "chrome://doubao-chat/chat/workspace/777",
      sessionId: null,
      workspaceId: "777",
      inWorkspace: true,
      textboxReady: true,
      responseCount: 1,
      lastResponseTail: "",
    },
  });
  const matchedWs = await h3.adapter.status({ workspaceId: "777", projectId: "777" });
  assert.equal(matchedWs.ok, true);
  assert.equal(matchedWs.state, "idle");
  assert.equal(matchedWs.workspaceId, "777");
  assert.equal(matchedWs.foreign, undefined);
});

test("P1-8: stale non-empty receive_message with live body progress is running", () => {
  const makeDoc = ({ bodyText = "", messages = ["old answer"], buttons = [] }) => ({
    title: "豆包",
    body: { innerText: bodyText },
    querySelector(sel) {
      if (/ProseMirror|chat_input_input|textarea/.test(sel)) {
        return { innerText: "", value: undefined };
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel === "button") return buttons;
      if (sel.includes("receive_message")) return messages.map((t) => ({ innerText: t }));
      return [];
    },
  });
  const location = {
    href: "chrome://doubao-chat/chat/workspace/777",
    pathname: "/chat/workspace/777",
    origin: "",
  };
  const progressOnly = runStatusScript(
    makeDoc({ bodyText: "正在执行工具\n已处理 48 秒", messages: ["old answer"] }),
    location
  );
  assert.equal(progressOnly.state, "running");
  assert.equal(progressOnly.lastResponseTail, "old answer");

  const bodyBusy = runStatusScript(
    makeDoc({ bodyText: "正在思考", messages: ["old answer"] }),
    location
  );
  assert.equal(bodyBusy.state, "running");

  const completed = runStatusScript(
    makeDoc({ bodyText: "已完成\n共用时 2 分 12 秒", messages: ["old answer"] }),
    location
  );
  assert.equal(completed.state, "idle");
});

test("placeholder reply text (正在工作中 / 正在联网搜索) is running, not idle", () => {
  const makeDoc = ({ bodyText = "", messages = [] }) => ({
    title: "豆包",
    body: { innerText: bodyText },
    querySelector(sel) {
      if (/ProseMirror|chat_input_input|textarea/.test(sel)) {
        return { innerText: "", value: undefined };
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel === "button") return [];
      if (sel.includes("receive_message")) return messages.map((t) => ({ innerText: t }));
      return [];
    },
  });
  const location = {
    href: "chrome://doubao-chat/chat/workspace/777",
    pathname: "/chat/workspace/777",
    origin: "",
  };

  // Forward: bare in-progress placeholder replies must be running.
  for (const placeholder of [
    "正在工作中",
    "正在联网搜索",
    "正在思考",
    "思考中",
    "正在生成",
    "Working...",
    "Searching...",
  ]) {
    assert.equal(
      runStatusScript(makeDoc({ bodyText: placeholder, messages: [placeholder] }), location).state,
      "running",
      `placeholder=${placeholder}`
    );
    assert.equal(
      runStatusScript(makeDoc({ bodyText: placeholder, messages: [] }), location).state,
      "running",
      `bodyOnly placeholder=${placeholder}`
    );
  }

  // Reverse: a complete research report mentioning the words stays idle.
  const report =
    "调研报告：\n1. 系统状态提示正在工作中，这是前端占位文案。\n2. 搜索服务返回正常。\n结论：一切正常，已完成调研。";
  assert.equal(
    runStatusScript(makeDoc({ bodyText: report, messages: [report] }), location).state,
    "idle"
  );
});

test("P1-8 send refuses when body progress is running even without a stop button", async () => {
  const progressEnv = makePromptSendEnv();
  progressEnv.editor.innerText = "old draft";
  progressEnv.editor.textContent = "old draft";
  progressEnv.state.bodyText = "正在执行工具\n已处理 48 秒";
  const progressRes = await runPromptSend(
    "new prompt",
    { dryRun: false, clearExisting: true, waitMs: 0, confirmWaitMs: 20 },
    progressEnv
  );
  assert.equal(progressRes.ok, false);
  assert.equal(progressRes.reason, "running");
  assert.equal(progressEnv.state.clicked, false);
  assert.equal(progressEnv.editor.innerText, "old draft");

  const busyEnv = makePromptSendEnv();
  busyEnv.state.bodyText = "正在思考";
  const busyRes = await runPromptSend("new prompt", { dryRun: false, waitMs: 0 }, busyEnv);
  assert.equal(busyRes.ok, false);
  assert.equal(busyRes.reason, "running");
  assert.equal(busyEnv.state.clicked, false);
});

test("P1-9 send rejects empty or whitespace prompt without touching the old draft", async () => {
  const env = makePromptSendEnv();
  env.editor.innerText = "old draft";
  env.editor.textContent = "old draft";
  for (const prompt of ["", "   \n\t "]) {
    const res = await runPromptSend(
      prompt,
      { dryRun: false, clearExisting: true, waitMs: 0, confirmWaitMs: 20 },
      env
    );
    assert.equal(res.ok, false);
    assert.equal(res.reason, "empty_prompt");
    assert.equal(env.state.clicked, false);
    assert.equal(env.editor.innerText, "old draft");
  }
  const dry = await runPromptSend("   ", { dryRun: true }, env);
  assert.equal(dry.ok, false);
  assert.equal(dry.reason, "empty_prompt");
  assert.equal(env.editor.innerText, "old draft");
});

test("P1-9 click without any submission signal returns send_not_confirmed sent:false", async () => {
  const env = makePromptSendEnv();
  const res = await runPromptSend(
    "hello",
    { dryRun: false, clearExisting: true, waitMs: 0, confirmWaitMs: 40 },
    env
  );
  assert.equal(env.state.clicked, true);
  assert.equal(res.ok, false);
  assert.equal(res.sent, false);
  assert.equal(res.reason, "send_not_confirmed");
  assert.equal(env.editor.innerText, "hello");
});

test("P1-9 swallowed Enter fallback without any confirmation returns send_not_confirmed", async () => {
  const env = makePromptSendEnv();
  env.state.buttons = () => [];
  const res = await runPromptSend(
    "hello",
    { dryRun: false, clearExisting: true, waitMs: 0, confirmWaitMs: 40 },
    env
  );
  assert.ok(env.state.events.includes("keydown:Enter"));
  assert.equal(res.ok, false);
  assert.equal(res.sent, false);
  assert.equal(res.reason, "send_not_confirmed");
  assert.equal(env.editor.innerText, "hello");
});

test("P1-9 confirmed response_count growth returns ok:true sent:true with confirmedBy", async () => {
  const env = makePromptSendEnv();
  env.state.onClick = (state) => {
    state.messages.push("new answer");
  };
  const res = await runPromptSend(
    "hello",
    { dryRun: false, clearExisting: true, waitMs: 0, confirmWaitMs: 100 },
    env
  );
  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  assert.equal(res.confirmedBy, "response_count");
  assert.equal(res.responseCountBefore, 1);
  assert.equal(res.lastResponseTailBefore, "old answer");
  assert.equal(res.sessionId, "111");
  assert.equal(env.editor.innerText, "hello");
});

test("P2-4 doubao_control new_chat reads beforeSession before click and is immediately ready", async () => {
  const location = {
    href: "chrome://doubao-chat/chat/100",
    pathname: "/chat/100",
    origin: "",
  };
  const editor = { tagName: "DIV" };
  const btn = {
    click() {
      location.href = "chrome://doubao-chat/chat/200";
      location.pathname = "/chat/200";
    },
  };
  const document = {
    title: "豆包",
    querySelector(sel) {
      if (sel.includes("create_office_task_button")) return btn;
      if (/ProseMirror|chat_input_input/.test(sel)) return editor;
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };
  const timer = makeControlTimer();
  const res = await timer.run("new_chat", { chatMode: "task" }, { document, location });
  assert.equal(res.ok, true);
  assert.equal(res.editorReady, true);
  assert.equal(res.sessionId, "200");
  assert.equal(res.previousSessionId, "100");
  assert.equal(timer.clock.now, 0);
});

test("P2-4 doubao_control new_chat clicks the inner handler row (not the wrapper) for both chat and task modes", async () => {
  for (const [chatMode, selector] of [
    ["chat", '[data-testid="create_conversation_button"]'],
    ["task", '[data-testid="create_office_task_button"]'],
  ]) {
    const location = {
      href: "chrome://doubao-chat/chat/38463548810002178",
      pathname: "/chat/38463548810002178",
      origin: "",
    };
    const editor = {
      tagName: "DIV",
      innerText: "",
      isContentEditable: true,
      getAttribute(name) {
        if (name === "contenteditable") return "true";
        if (name === "data-testid") return "chat_input_input";
        return "";
      },
    };
    const clicks = [];
    const oldBubble = { isConnected: true };
    const inner = {
      tagName: "DIV",
      getAttribute(name) {
        return name === "role" ? "button" : "";
      },
      getClientRects() {
        return [{}];
      },
      click() {
        clicks.push("inner");
        oldBubble.isConnected = false;
        location.href = "chrome://doubao-chat/chat";
        location.pathname = "/chat";
      },
    };
    inner.__reactProps$test = { onClick() {} };
    const outer = {
      tagName: "DIV",
      children: [inner],
      getAttribute(name) {
        return name === "data-testid" ? "create_conversation_button" : "";
      },
      getClientRects() {
        return [{}];
      },
      click() {
        clicks.push("outer");
      },
    };
    const document = {
      title: "豆包",
      querySelector(sel) {
        if (sel === selector) return outer;
        if (/ProseMirror|chat_input_input/.test(sel)) return editor;
        return null;
      },
      querySelectorAll(sel) {
        if (sel.includes("receive_message")) return [oldBubble];
        return [];
      },
    };
    const timer = makeControlTimer();
    const res = await timer.run("new_chat", { chatMode }, { document, location });
    assert.equal(res.ok, true, chatMode);
    assert.equal(res.editorReady, true, chatMode);
    assert.equal(res.sessionId, null, chatMode);
    assert.equal(res.previousSessionId, "38463548810002178", chatMode);
    assert.equal(res.clickTarget.reason, "click_handler", chatMode);
    assert.deepEqual(clicks, ["inner"], chatMode);
  }
});

test("P2-4 doubao_control new_chat waits for a delayed route change, cleared editor and removed old bubbles", async () => {
  const location = {
    href: "chrome://doubao-chat/chat/38463548810002178",
    pathname: "/chat/38463548810002178",
    origin: "",
  };
  const editor = {
    tagName: "DIV",
    innerText: "",
    isContentEditable: true,
    getAttribute(name) {
      if (name === "contenteditable") return "true";
      return "";
    },
  };
  const oldBubble = { isConnected: true };
  let checks = 0;
  const applyNavigation = () => {
    if (location.pathname === "/chat") return;
    oldBubble.isConnected = false;
    location.href = "chrome://doubao-chat/chat";
    location.pathname = "/chat";
  };
  const inner = {
    tagName: "DIV",
    getClientRects() {
      return [{}];
    },
    click() {},
  };
  inner.__reactProps$test = { onClick() {} };
  const outer = {
    tagName: "DIV",
    children: [inner],
    getAttribute() {
      return "";
    },
    getClientRects() {
      return [{}];
    },
    click() {},
  };
  const document = {
    title: "豆包",
    querySelector(sel) {
      if (sel.includes("create_conversation_button")) return outer;
      if (/ProseMirror|chat_input_input/.test(sel)) {
        checks += 1;
        // Route + editor clear + bubble unmount land a few polls after the click.
        if (checks > 3) applyNavigation();
        return editor;
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel.includes("receive_message")) return [oldBubble];
      return [];
    },
  };
  const timer = makeControlTimer();
  const res = await timer.run("new_chat", { chatMode: "chat" }, { document, location });
  assert.equal(res.ok, true);
  assert.equal(res.editorReady, true);
  assert.equal(res.url, "chrome://doubao-chat/chat");
  assert.equal(res.waitState, "ready");
  assert.ok(checks > 3);
  assert.ok(timer.clock.now > 0);
});

test("P2-4 doubao_control new_chat does not report ready while stale message bubbles remain mounted", async () => {
  const location = {
    href: "chrome://doubao-chat/chat/38463548810002178",
    pathname: "/chat/38463548810002178",
    origin: "",
  };
  const editor = {
    tagName: "DIV",
    innerText: "",
    isContentEditable: true,
    getAttribute(name) {
      return name === "contenteditable" ? "true" : "";
    },
  };
  const oldBubble = { isConnected: true };
  const inner = {
    tagName: "DIV",
    getClientRects() {
      return [{}];
    },
    click() {
      location.href = "chrome://doubao-chat/chat";
      location.pathname = "/chat";
    },
  };
  inner.__reactProps$test = { onClick() {} };
  const outer = {
    tagName: "DIV",
    children: [inner],
    getAttribute() {
      return "";
    },
    getClientRects() {
      return [{}];
    },
    click() {},
  };
  const document = {
    title: "豆包",
    querySelector(sel) {
      if (sel.includes("create_office_task_button")) return outer;
      if (/ProseMirror|chat_input_input/.test(sel)) return editor;
      return null;
    },
    querySelectorAll(sel) {
      if (sel.includes("receive_message")) return [oldBubble];
      return [];
    },
  };
  const timer = makeControlTimer();
  const res = await timer.run("new_chat", { chatMode: "task" }, { document, location });
  assert.equal(res.ok, true);
  assert.equal(res.editorReady, false);
  assert.equal(res.waitState, "old_messages_present");
});

function makeCreateWorkspaceEnv({ projectAfterCreate = null } = {}) {
  const clicked = { value: false };
  const handlerFiber = {
    memoizedProps: {
      onFoldersChange: () => {},
      currentDeviceId: "device-1",
      currentDeviceName: "PC",
    },
    memoizedState: null,
    return: null,
  };
  const folderList = {
    __reactFiber$test: handlerFiber,
    getClientRects() {
      return [{}];
    },
  };
  const confirmBtn = {
    getClientRects() {
      return [{}];
    },
    click() {
      clicked.value = true;
    },
  };
  const trigger = { click() {} };
  const section = projectAfterCreate
    ? {
        __reactFiber$project: {
          memoizedProps: { project: projectAfterCreate },
          child: null,
          sibling: null,
          return: null,
        },
      }
    : null;
  const document = {
    title: "豆包",
    querySelector(sel) {
      if (sel.includes("project-create-menu-trigger")) return trigger;
      if (sel === '[data-testid="project-shared-project-folder-list"]') {
        return clicked.value ? null : folderList;
      }
      if (sel === '[data-testid="project-shared-create-project-confirm"]') {
        return clicked.value ? null : confirmBtn;
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel.includes('section[data-testid="project-grouped-section"]')) {
        return clicked.value && section ? [section] : [];
      }
      return [];
    },
  };
  const location = {
    href: "chrome://doubao-chat/chat/",
    pathname: "/chat/",
    origin: "",
  };
  return { document, location };
}

test("P2-4 create_workspace returns create_unconfirmed when dialog closes but list never shows the project", async () => {
  const env = makeCreateWorkspaceEnv();
  const timer = makeControlTimer();
  const res = await timer.run("create_workspace", { path: "D:\\NewProj" }, env);
  assert.equal(res.ok, false);
  assert.equal(res.error, "create_unconfirmed");
  assert.equal(res.workspace, "D:\\NewProj");
  assert.equal(res.workspaceId, null);
  assert.equal(res.projectId, null);
  assert.ok(Array.isArray(res.warnings));
});

test("P2-4 create_workspace returns ok:true only when a valid projectId is found in the list", async () => {
  const env = makeCreateWorkspaceEnv({
    projectAfterCreate: {
      projectId: "p-new",
      name: "NewProj",
      folders: [
        {
          projectFolderId: "f-new",
          projectId: "p-new",
          workspace: "D:\\NewProj",
          isPrimary: true,
        },
      ],
      conversationIds: [],
    },
  });
  const timer = makeControlTimer();
  const res = await timer.run("create_workspace", { path: "D:\\NewProj" }, env);
  assert.equal(res.ok, true);
  assert.equal(res.workspaceId, "p-new");
  assert.equal(res.projectId, "p-new");
});

// ---------------------------------------------------------------------------
// Adapter-layer regressions for the Doubao P0 defects
// Audit: P0-1 (silent write_failed / send_not_confirmed) and P0-2 (workspace
// path guard + control diagnostics that used to collapse into a bare reason).
// Script-layer coverage lives in test/doubao-scripts.test.mjs on purpose.
// ---------------------------------------------------------------------------

/**
 * Project entries with no `folders` and no `workspacePath`: exactly what the
 * real client returns for workspaces whose folder bindings are not exposed.
 * A local path cannot be proven missing from this list, so the adapter must
 * refuse instead of creating a duplicate project.
 */
const makeUnboundProject = (id, title) => ({
  projectId: String(id),
  workspaceId: String(id),
  title,
});

function makeEscalationStub(handler) {
  const calls = [];
  return {
    calls,
    transport: {
      async escalate(payload) {
        calls.push(payload);
        const value = handler(payload, calls.length - 1, calls);
        if (value instanceof Error) throw value;
        return value;
      },
    },
  };
}

const WRITE_FAILED_SIGNALS = {
  url_changed: false,
  editor_cleared: false,
  response_count: false,
  running: false,
};

const EDITOR_SELECTOR_STRICT = '[data-testid="chat_input"] .ProseMirror';

test("P0-2 workspace shortcut proceeds to create when projects expose no folder bindings instead of hard-blocking", async () => {
  const projects = [makeUnboundProject("p1", "Alpha"), makeUnboundProject("p2", "Beta")];
  const h = createHarness({ workspaces: { ok: true, workspaces: projects, projects } });
  const res = await h.adapter.send({ prompt: "task", workspace: "D:\\Missing" });
  assert.equal(res.ok, true);
  assert.equal(res.route, "workspace");
  assert.equal(res.workspaceId, "p-new");
  assert.equal(res.workspaceCreated, true);
  const createCall = h.calls.find((c) => c.kind === "control" && c.action === "create_workspace");
  assert.ok(createCall, "create_workspace must be invoked");
  assert.equal(createCall.args.path, "D:\\Missing");
  assert.equal(h.calls.some((c) => c.kind === "control" && c.action === "open_workspace"), true);
  assert.equal(h.calls.some((c) => c.kind === "send"), true);
});

test("P0-2 workspace shortcut resolves a cached path -> workspaceId mapping without recreating", async () => {
  const projects = [makeUnboundProject("p1", "Alpha"), makeUnboundProject("p2", "Beta")];
  const h = createHarness({
    workspaces: { ok: true, workspaces: projects, projects },
    workspaceMap: {
      "d:/missing": { workspaceId: "p2", path: "D:\\Missing", title: "Beta" },
    },
  });
  const res = await h.adapter.send({ prompt: "task", workspace: "D:\\Missing" });
  assert.equal(res.ok, true);
  assert.equal(res.workspaceId, "p2");
  assert.equal(res.workspaceTitle, "Beta");
  assert.equal(res.workspaceCreated, false);
  assert.equal(
    h.calls.some((c) => c.kind === "control" && c.action === "create_workspace"),
    false
  );
  const openCall = h.calls.find((c) => c.kind === "control" && c.action === "open_workspace");
  assert.equal(openCall.args.workspaceId, "p2");
});

test("P0-2 workspace shortcut falls back to normalized project-name matching for unbound paths", async () => {
  const projects = [makeUnboundProject("p1", "Alpha"), makeUnboundProject("p2", "Beta")];
  const h = createHarness({ workspaces: { ok: true, workspaces: projects, projects } });
  const res = await h.adapter.send({ prompt: "task", workspace: "D:\\work\\alpha\\" });
  assert.equal(res.ok, true);
  assert.equal(res.workspaceId, "p1");
  assert.equal(res.workspaceTitle, "Alpha");
  assert.equal(res.workspaceCreated, false);
  assert.equal(
    h.calls.some((c) => c.kind === "control" && c.action === "create_workspace"),
    false
  );
  const openCall = h.calls.find((c) => c.kind === "control" && c.action === "open_workspace");
  assert.equal(openCall.args.workspaceId, "p1");
});

test("P0-2 adapter persists a created workspaceBinding and reuses it on later dispatches", async () => {
  const mapPath = nextWorkspaceMapPath();
  const projects = [makeUnboundProject("p1", "Alpha")];
  const first = createHarness({
    adapterDeps: { workspaceMapPath: mapPath },
    workspaces: { ok: true, workspaces: projects, projects },
    createWorkspace: (args) => ({
      ok: true,
      existed: false,
      workspace: args.path,
      workspaceId: "p8",
      projectId: "p8",
      title: "New",
      workspaceBinding: {
        normPath: "d:/new",
        path: args.path,
        workspaceId: "p8",
        title: "New",
      },
    }),
    openWorkspace: (args) => ({
      ok: true,
      workspaceId: args.workspaceId,
      projectId: args.workspaceId,
      title: "New",
      workspacePath: "D:\\New",
      editorReady: true,
    }),
  });
  const created = await first.adapter.send({ prompt: "task", workspacePath: "D:\\New" });
  assert.equal(created.ok, true);
  assert.equal(created.workspaceId, "p8");
  const saved = JSON.parse(fs.readFileSync(mapPath, "utf8"));
  assert.equal(saved["d:/new"].workspaceId, "p8");

  const second = createHarness({
    adapterDeps: { workspaceMapPath: mapPath },
    workspaces: {
      ok: true,
      workspaces: [makeUnboundProject("p1", "Alpha"), makeUnboundProject("p8", "New")],
      projects: [makeUnboundProject("p1", "Alpha"), makeUnboundProject("p8", "New")],
    },
    openWorkspace: (args) => ({
      ok: true,
      workspaceId: args.workspaceId,
      projectId: args.workspaceId,
      title: "New",
      editorReady: true,
    }),
  });
  // The second harness reads the persisted file map; no create_workspace call.
  const reused = await second.adapter.send({ prompt: "task", workspace: "D:\\New" });
  assert.equal(reused.ok, true);
  assert.equal(reused.workspaceId, "p8");
  assert.equal(
    second.calls.some((c) => c.kind === "control" && c.action === "create_workspace"),
    false
  );
});

test("P0-2 forceCreate:true bypasses the workspace path guard and creates the project deliberately", async () => {
  const projects = [makeUnboundProject("p1", "Alpha")];
  const h = createHarness({
    workspaces: { ok: true, workspaces: projects, projects },
    createWorkspace: (args) => ({
      ok: true,
      existed: false,
      workspace: args.path,
      workspaceId: "p-new",
      projectId: "p-new",
      title: "Missing",
    }),
    openWorkspace: (args) => ({
      ok: true,
      workspaceId: args.workspaceId,
      projectId: args.workspaceId,
      title: "Missing",
      workspacePath: "D:\\Missing",
      editorReady: true,
    }),
  });
  const res = await h.adapter.send({ prompt: "task", workspace: "D:\\Missing", forceCreate: true });
  assert.equal(res.ok, true);
  assert.equal(res.route, "workspace");
  assert.equal(res.workspaceId, "p-new");
  assert.equal(res.workspaceCreated, true);
  const createCall = h.calls.find((c) => c.kind === "control" && c.action === "create_workspace");
  assert.equal(createCall.args.path, "D:\\Missing");
  assert.equal(createCall.args.forceCreate, true);
  const sendCall = h.calls.find((c) => c.kind === "send");
  assert.equal(sendCall.options.workspaceId, "p-new");
});

test("P0-2 empty project list keeps auto-creating the requested workspace path", async () => {
  const h = createHarness({
    workspaces: { ok: true, workspaces: [], projects: [] },
    createWorkspace: (args) => ({
      ok: true,
      existed: false,
      workspace: args.path,
      workspaceId: "p9",
      projectId: "p9",
      title: "Auto",
    }),
    openWorkspace: (args) => ({
      ok: true,
      workspaceId: args.workspaceId,
      projectId: args.workspaceId,
      title: "Auto",
      workspacePath: "D:\\Auto",
      editorReady: true,
    }),
  });
  const res = await h.adapter.send({ prompt: "task", workspace: "D:\\Auto" });
  assert.equal(res.ok, true);
  assert.equal(res.workspaceId, "p9");
  assert.equal(res.workspaceCreated, true);
  const createCall = h.calls.find((c) => c.kind === "control" && c.action === "create_workspace");
  assert.equal(createCall.args.path, "D:\\Auto");
  assert.equal(createCall.args.forceCreate, undefined);
  assert.ok(h.calls.some((c) => c.kind === "send"));
});

test("P0-2 create_workspace create_trigger_not_found keeps selector hits and sidebar state in the send result", async () => {
  const selectorHits = { menuTrigger: 0, emptyCreate: 0, ariaNewProject: 0 };
  const triggerSelectors = [
    '[data-testid="project-create-menu-trigger"]',
    '[aria-label="新建项目"]',
  ];
  const candidates = [{ workspaceId: "p1", title: "Alpha" }];
  const h = createHarness({
    createWorkspace: () => ({
      ok: false,
      error: "create_trigger_not_found",
      selectorHits,
      triggerSelectors,
      sidebarVisible: false,
      url: "chrome://doubao-chat/chat/",
      waitedMs: 7000,
      candidates,
    }),
  });
  const res = await h.adapter.send({ prompt: "task", workspacePath: "D:\\NewProj" });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "create_trigger_not_found");
  assert.equal(res.route, "workspace");
  // diagnostics must stay at the top level, not be collapsed into `reason`
  assert.deepEqual(res.selectorHits, selectorHits);
  assert.deepEqual(res.triggerSelectors, triggerSelectors);
  assert.equal(res.sidebarVisible, false);
  assert.equal(res.url, "chrome://doubao-chat/chat/");
  assert.equal(res.waitedMs, 7000);
  assert.deepEqual(res.candidates, candidates);
  assert.equal(h.calls.some((c) => c.kind === "send"), false);
});

test("P0-2 open_workspace failure keeps control diagnostics instead of collapsing to a bare reason", async () => {
  const selectorHits = { projectRow: 0, sidebarEntry: 0, menuTrigger: 1 };
  const candidates = [{ workspaceId: "777", title: "Proj" }];
  const h = createHarness({
    openWorkspace: () => ({
      ok: false,
      error: "workspace_open_timeout",
      selectorHits,
      triggerSelectors: ['[data-testid="project-row"]'],
      sidebarVisible: true,
      url: "chrome://doubao-chat/chat/workspace/777",
      waitedMs: 8000,
      candidates,
    }),
  });
  const res = await h.adapter.send({ prompt: "task", workspaceId: "777" });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "workspace_open_timeout");
  assert.deepEqual(res.selectorHits, selectorHits);
  assert.equal(res.sidebarVisible, true);
  assert.equal(res.url, "chrome://doubao-chat/chat/workspace/777");
  assert.equal(res.waitedMs, 8000);
  assert.deepEqual(res.candidates, candidates);
  assert.equal(h.calls.some((c) => c.kind === "send"), false);
});

test("P0-1 write_failed escalates to CDP insert and retries only the send half", async () => {
  const { deps } = makeInstantAdapterDeps();
  const prompt = "写一份周报";
  let sendCount = 0;
  const escalations = makeEscalationStub(() => ({
    ok: true,
    inserted: true,
    sendButtonFound: true,
    editorSelector: EDITOR_SELECTOR_STRICT,
    stage: "done",
  }));
  const h = createHarness({
    adapterDeps: { ...deps, doubaoInputTransport: escalations.transport },
    sendResponse: () => {
      sendCount += 1;
      if (sendCount === 1) {
        return {
          ok: false,
          sent: false,
          reason: "write_failed",
          retryWithCdp: true,
          editorSelector: EDITOR_SELECTOR_STRICT,
          editorEditable: true,
          sendButtonFound: true,
          writeTextLength: 0,
          signals: { ...WRITE_FAILED_SIGNALS },
        };
      }
      return {
        ok: true,
        sent: true,
        confirmedBy: "response_count",
        signals: { ...WRITE_FAILED_SIGNALS, editor_cleared: true, response_count: true },
      };
    },
  });
  const res = await h.adapter.send({ prompt });
  assert.equal(escalations.calls.length, 1);
  assert.equal(escalations.calls[0].targetId, "chat");
  assert.equal(escalations.calls[0].text, prompt);
  assert.equal(escalations.calls[0].clickSend, false);
  const sends = h.calls.filter((c) => c.kind === "send");
  assert.equal(sends.length, 2);
  assert.equal(sends[0].options.skipWrite, undefined);
  assert.equal(sends[1].options.skipWrite, true);
  assert.ok((sends[1].options.waitMs || 0) >= 2500, "retry must widen the confirm window");
  assert.equal(res.ok, true);
  assert.equal(res.cdpEscalation.attempted, true);
  assert.equal(res.cdpEscalation.mode, "cdp_after_failure");
  assert.equal(res.cdpEscalation.steps.length, 1);
  assert.equal(res.cdpEscalation.steps[0].kind, "insert_text_after_failure");
  assert.equal(res.cdpEscalation.steps[0].inserted, true);
  assert.equal(res.cdpEscalation.firstAttempt.reason, "write_failed");
});

test("P0-1 failed CDP escalation keeps write_failed and never re-runs the script a second time", async () => {
  const { deps } = makeInstantAdapterDeps();
  const escalations = makeEscalationStub(() => ({
    ok: false,
    inserted: false,
    error: "attachToTarget returned no sessionId",
  }));
  const h = createHarness({
    adapterDeps: { ...deps, doubaoInputTransport: escalations.transport },
    sendResponse: () => ({
      ok: false,
      sent: false,
      reason: "write_failed",
      retryWithCdp: true,
      editorSelector: EDITOR_SELECTOR_STRICT,
      editorEditable: true,
      sendButtonFound: true,
      writeTextLength: 0,
      signals: { ...WRITE_FAILED_SIGNALS },
    }),
  });
  const res = await h.adapter.send({ prompt: "hello" });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "write_failed");
  assert.equal(res.cdpEscalation.attempted, true);
  assert.equal(res.cdpEscalation.mode, "cdp_after_failure");
  assert.equal(res.cdpEscalation.steps[0].ok, false);
  assert.equal(res.cdpEscalation.steps[0].inserted, false);
  assert.match(String(res.cdpEscalation.steps[0].error), /no sessionId/);
  // a failed escalation must not trigger a second scripted write
  assert.equal(h.calls.filter((c) => c.kind === "send").length, 1);
});

test("P0-1 cdpInput:true types through CDP first and skips the scripted write", async () => {
  const { deps } = makeInstantAdapterDeps();
  const escalations = makeEscalationStub(() => ({
    ok: true,
    inserted: true,
    sendButtonFound: true,
    editorSelector: EDITOR_SELECTOR_STRICT,
    stage: "done",
  }));
  const h = createHarness({
    adapterDeps: { ...deps, doubaoInputTransport: escalations.transport },
    sendResponse: () => ({
      ok: true,
      sent: true,
      confirmedBy: "response_count",
      signals: { ...WRITE_FAILED_SIGNALS, editor_cleared: true, response_count: true },
    }),
  });
  const res = await h.adapter.send({ prompt: "hello", cdpInput: true });
  assert.equal(res.ok, true);
  assert.equal(res.cdpEscalation.attempted, true);
  assert.equal(res.cdpEscalation.mode, "cdp_first");
  assert.equal(escalations.calls.length, 1);
  assert.equal(escalations.calls[0].targetId, "chat");
  assert.equal(escalations.calls[0].text, "hello");
  assert.equal(escalations.calls[0].clickSend, false);
  const sends = h.calls.filter((c) => c.kind === "send");
  assert.equal(sends.length, 1);
  assert.equal(sends[0].options.skipWrite, true);
});

test("P0-1 send_not_confirmed clicks the measured send button via CDP mouse without clearing the draft", async () => {
  const { deps } = makeInstantAdapterDeps();
  const escalations = makeEscalationStub(() => ({
    ok: true,
    inserted: false,
    clicked: true,
    sendButtonFound: true,
    stage: "click",
  }));
  const h = createHarness({
    adapterDeps: { ...deps, doubaoInputTransport: escalations.transport },
    sendResponse: () => ({
      ok: false,
      sent: false,
      reason: "send_not_confirmed",
      retryWithCdp: false,
      sendButtonFound: true,
      responseCountBefore: 2,
      editorSelector: EDITOR_SELECTOR_STRICT,
      editorEditable: true,
      writeTextLength: 5,
      signals: { ...WRITE_FAILED_SIGNALS },
    }),
  });
  const res = await h.adapter.send({ prompt: "hello" });
  assert.equal(escalations.calls.length, 1);
  assert.equal(escalations.calls[0].clickSend, true);
  // never wipe a draft that is already sitting in the composer
  assert.equal(escalations.calls[0].clear, false);
  const steps = res.cdpEscalation.steps;
  assert.ok(Array.isArray(steps));
  assert.equal(steps[steps.length - 1].kind, "dispatch_mouse_click");
  assert.equal(steps[steps.length - 1].clicked, true);
  assert.ok(h.calls.some((c) => c.kind === "status"), "response growth must be polled");
  assert.equal(res.ok, true);
  assert.equal(res.confirmedBy, "cdp_mouse_click");
  assert.equal(res.cdpConfirmed.responseCount, 3);
});

test("P0-1 send_not_confirmed keeps editor diagnostics and all four signal keys in the result", async () => {
  const { deps } = makeInstantAdapterDeps();
  const signals = { ...WRITE_FAILED_SIGNALS };
  const escalations = makeEscalationStub(() => ({
    ok: false,
    inserted: false,
    clicked: false,
    error: "send button not measurable",
  }));
  const h = createHarness({
    adapterDeps: { ...deps, doubaoInputTransport: escalations.transport },
    sendResponse: () => ({
      ok: false,
      sent: false,
      reason: "send_not_confirmed",
      retryWithCdp: false,
      editorSelector: EDITOR_SELECTOR_STRICT,
      editorEditable: true,
      sendButtonFound: false,
      writeTextLength: 0,
      signals,
    }),
  });
  const res = await h.adapter.send({ prompt: "hello" });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "send_not_confirmed");
  assert.equal(res.editorSelector, EDITOR_SELECTOR_STRICT);
  assert.equal(res.editorEditable, true);
  assert.equal(res.sendButtonFound, false);
  assert.equal(res.writeTextLength, 0);
  assert.deepEqual(res.signals, signals);
  assert.deepEqual(Object.keys(res.signals).sort(), [
    "editor_cleared",
    "response_count",
    "running",
    "url_changed",
  ]);
});

// ---------------------------------------------------------------------------
// Doubao multi-View in-page concurrency: view discovery, health gating,
// per-view leases and per-view operation locks.
// ---------------------------------------------------------------------------

/** One CDP status payload for a single view (`?viewId=<viewId>`). */
function makeViewStatus(viewId, extra = {}) {
  return {
    ok: true,
    state: "idle",
    title: `豆包 ${viewId}`,
    url: `doubao://doubao-launcher/chat?viewId=${viewId}`,
    // Real conversation ids are numeric: the ready/expect matcher parses
    // `/chat/(\d+)` out of the reported url.
    sessionId: `9${viewId}`,
    workspaceId: null,
    inWorkspace: false,
    textboxReady: true,
    editorEditable: true,
    responseCount: 1,
    lastResponseTail: "",
    ...extra,
  };
}

/** Launcher `/chat?viewId=` targets, i.e. real editable Doubao views. */
function makeViewTabs(viewIds) {
  return viewIds.map((viewId) => ({
    type: "page",
    targetId: `V${viewId}`,
    url: `doubao://doubao-launcher/chat?viewId=${viewId}`,
    title: `豆包 ${viewId}`,
  }));
}

function makeTwoViewHarness(extra = {}) {
  return createHarness({
    tabs: makeViewTabs(["101", "102"]),
    statusByTarget: {
      V101: makeViewStatus("101"),
      V102: makeViewStatus("102"),
    },
    ...extra,
  });
}

/**
 * Fake monotonic clock for adapter polling loops: `sleep(ms)` advances time
 * instead of waiting, so `openViewTimeoutMs` deadlines resolve instantly.
 */
function makeInstantViewDeps() {
  const clock = { now: Date.now() };
  return {
    clock,
    deps: {
      now: () => clock.now,
      sleep: async (ms) => {
        clock.now += Math.max(1, Number(ms) || 1);
      },
      withOperationLock: async (_name, fn) => await fn(),
    },
  };
}

test("doubao view helpers: viewId parsing, launcher /chat is a real view, health reasons, picker reasons", () => {
  assert.equal(parseDoubaoViewId("doubao://doubao-launcher/chat?viewId=101"), "101");
  assert.equal(parseDoubaoViewId("https://doubao.example/chat?a=1&viewId=202"), "202");
  assert.equal(parseDoubaoViewId("chrome://doubao-chat/chat/123"), "");

  // Launcher pages hosting a real chat surface are views, not helpers.
  assert.equal(isDoubaoChatViewUrl("doubao://doubao-launcher/chat?viewId=101"), true);
  assert.equal(isDoubaoChatViewUrl("chrome://doubao-launcher/chat"), true);
  assert.equal(isDoubaoChatViewUrl("doubao://doubao-launcher/home"), false);
  assert.equal(isDoubaoChatViewUrl("doubao://doubao-background/"), false);
  assert.equal(isDoubaoChatViewUrl("chrome://drive-iframe/x"), false);
  assert.equal(isDoubaoChatViewUrl("devtools://devtools/bundled/inspector.html"), false);
  assert.equal(isDoubaoChatViewUrl("about:blank"), false);
  assert.equal(isDoubaoChatViewUrl("https://preheat.local/"), false);

  assert.deepEqual(doubaoViewHealth({ editorEditable: false }), {
    ok: false,
    reason: "editor_not_editable",
  });
  assert.deepEqual(doubaoViewHealth({ textboxReady: false }), {
    ok: false,
    reason: "textbox_missing",
  });
  assert.deepEqual(doubaoViewHealth({ state: "foreign" }), {
    ok: false,
    reason: "foreign_session",
  });
  assert.deepEqual(
    doubaoViewHealth({ healthProbed: true, textboxReady: null, editorEditable: null }),
    { ok: false, reason: "editor_not_ready" }
  );
  assert.deepEqual(doubaoViewHealth({ healthProbed: true, textboxReady: true }), {
    ok: true,
    reason: null,
  });
  assert.deepEqual(doubaoViewHealth(null), { ok: false, reason: "invalid_view" });

  assert.deepEqual(doubaoViewLeaseKeys("V1", "9101"), [
    "doubao:target:V1",
    "doubao:session:9101",
  ]);
  assert.deepEqual(doubaoViewLeaseKeys("V1", ""), ["doubao:target:V1"]);
  assert.deepEqual(doubaoViewLeaseKeys("", "9101"), ["doubao:session:9101"]);
  assert.deepEqual(doubaoViewLeaseKeys("", ""), []);
  assert.equal(viewOperationLockName(DOUBAO_VIEW_LOCK_NAMESPACE, "V1"), "doubao-view:V1");
  assert.equal(viewOperationLockName(DOUBAO_VIEW_LOCK_NAMESPACE, "101"), "doubao-view:101");

  const views = [
    {
      targetId: "fake",
      viewId: "100",
      url: "doubao://doubao-launcher/chat?viewId=100",
      title: "",
      state: "idle",
      editorEditable: false,
      textboxReady: true,
      sessionId: "9100",
      leased: false,
      healthy: false,
      healthReason: "editor_not_editable",
    },
    {
      targetId: "V1",
      viewId: "101",
      url: "doubao://doubao-launcher/chat?viewId=101",
      title: "",
      state: "running",
      editorEditable: true,
      textboxReady: true,
      sessionId: "9101",
      leased: false,
      healthy: true,
    },
    {
      targetId: "V2",
      viewId: "102",
      url: "doubao://doubao-launcher/chat?viewId=102",
      title: "",
      state: "idle",
      editorEditable: true,
      textboxReady: true,
      sessionId: "9102",
      leased: false,
      healthy: true,
    },
  ];
  const auto = pickDoubaoView(views);
  assert.equal(auto.ok, true);
  assert.equal(auto.targetId, "V2"); // fake skipped, idle wins over running
  assert.equal(auto.viewId, "102");
  assert.equal(pickDoubaoView(views, { targetId: "101" }).targetId, "V1"); // viewId value hits
  assert.equal(pickDoubaoView(views, { sessionId: "9101" }).targetId, "V1");
  assert.equal(pickDoubaoView(views, { targetId: "nope" }).reason, "target_not_found");
  assert.equal(pickDoubaoView(views, { targetId: "fake" }).reason, "view_not_editable");
  assert.equal(pickDoubaoView(views, { sessionId: "nope" }).reason, "session_not_open");

  const ownLease = {
    resourceKey: "doubao:target:V2",
    conversationId: "conv-A",
    jobKey: "job-1",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  assert.equal(findDoubaoViewLease({ targetId: "V2" }, { leases: [ownLease] }), ownLease);
  assert.equal(findDoubaoViewLease({ targetId: "V1" }, { leases: [ownLease] }), null);
  // Automatic mode also skips the caller's own running job...
  assert.equal(
    pickDoubaoView(views, { owner: "conv-A", leases: [ownLease] }).targetId,
    "V1"
  );
  // ...but an explicit target still continues its own conversation.
  assert.equal(
    pickDoubaoView(views, { targetId: "V2", owner: "conv-A", leases: [ownLease] }).targetId,
    "V2"
  );
  const bothLeased = [
    ownLease,
    {
      resourceKey: "doubao:target:V1",
      conversationId: "conv-B",
      jobKey: "job-b",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
  ];
  const busy = pickDoubaoView(views, { owner: "conv-A", leases: bothLeased });
  assert.equal(busy.ok, false);
  assert.equal(busy.reason, "no_free_doubao_view");
  assert.equal(busy.busy, true);
  assert.equal(busy.views.length, 3);
});

test("doubao multi-view: control tabs/views list every chat view with health and lease fields", async () => {
  await withTempLeaseEnv("acm-doubao-views-", async () => {
    const h = createHarness({
      tabs: [
        ...makeViewTabs(["101", "102", "103"]),
        { type: "page", targetId: "bg", url: "doubao://doubao-background/", title: "bg" },
        { type: "page", targetId: "blank", url: "about:blank", title: "" },
      ],
      statusByTarget: {
        V101: makeViewStatus("101"),
        V102: makeViewStatus("102"),
        // Fake view: the input node exists but nothing is contenteditable.
        V103: makeViewStatus("103", { editorEditable: false }),
      },
    });
    const res = await h.adapter.control({ action: "tabs" });
    assert.equal(res.ok, true);
    assert.equal(res.count, 3);
    assert.equal(res.healthyCount, 2);
    assert.equal(res.leasedCount, 0);
    assert.deepEqual(
      res.views.map((view) => view.targetId),
      ["V101", "V102", "V103"]
    );
    assert.deepEqual(Object.keys(res.views[0]).sort(), [
      "editorEditable",
      "healthy",
      "leased",
      "sessionId",
      "state",
      "targetId",
      "textboxReady",
      "title",
      "url",
      "viewId",
    ]);
    assert.deepEqual(res.views[0], {
      targetId: "V101",
      viewId: "101",
      url: "doubao://doubao-launcher/chat?viewId=101",
      title: "豆包 101",
      state: "idle",
      editorEditable: true,
      textboxReady: true,
      sessionId: "9101",
      leased: false,
      healthy: true,
    });
    assert.deepEqual(
      res.views[2],
      {
        targetId: "V103",
        viewId: "103",
        url: "doubao://doubao-launcher/chat?viewId=103",
        title: "豆包 103",
        state: "idle",
        editorEditable: false,
        textboxReady: true,
        sessionId: "9103",
        leased: false,
        healthy: false,
        healthReason: "editor_not_editable",
      },
      "the fake view must be reported unhealthy with its reason"
    );
    // `tabs` and `views` are the same projection, both directions.
    assert.deepEqual(res.tabs, res.views);
    const alias = await h.adapter.control({ action: "views" });
    assert.equal(alias.ok, true);
    assert.equal(alias.count, 3);
    assert.deepEqual(alias.views, res.views);
    assert.deepEqual(alias.tabs, res.tabs);

    const limited = await h.adapter.control({ action: "tabs", limit: 2 });
    assert.equal(limited.count, 2);
    assert.deepEqual(
      limited.views.map((view) => view.targetId),
      ["V101", "V102"]
    );
    assert.equal(limited.healthyCount, 2);
  });
});

test("doubao multi-view: automatic send skips the fake view even when it is listed first", async () => {
  await withTempLeaseEnv("acm-doubao-skipfake-", async () => {
    const h = createHarness({
      tabs: [
        {
          type: "page",
          targetId: "fake",
          url: "doubao://doubao-launcher/chat?viewId=100",
          title: "假视图",
        },
        ...makeViewTabs(["101"]),
      ],
      statusByTarget: {
        fake: makeViewStatus("100", { editorEditable: false }),
        V101: makeViewStatus("101"),
      },
    });
    const res = await h.adapter.send({ prompt: "hello" });
    assert.equal(res.ok, true);
    assert.equal(res.targetId, "V101");
    assert.equal(res.viewId, "101");
    const sendCalls = h.calls.filter((call) => call.kind === "send");
    assert.equal(sendCalls.length, 1);
    assert.equal(sendCalls[0].targetId, "V101");
    assert.equal(
      h.calls.some((call) => call.kind === "send" && call.targetId === "fake"),
      false,
      "a fake view must never receive a dispatch"
    );
  });
});

test("doubao multi-view: one supervisor's two jobs split across View1/View2 without stealing", async () => {
  await withTempLeaseEnv("acm-doubao-split-", async () => {
    const h = makeTwoViewHarness();
    const first = await h.adapter.send({
      prompt: "task one",
      conversationId: "conv-A",
      jobKey: "job-1",
    });
    assert.equal(first.ok, true);
    assert.equal(first.targetId, "V101");
    assert.equal(first.viewId, "101");

    let leases = listActiveLeases();
    const view1Lease = leases.find((lease) => lease.resourceKey === "doubao:target:V101");
    assert.ok(view1Lease, "the dispatch must claim doubao:target:V101");
    assert.equal(view1Lease.conversationId, "conv-A");
    assert.equal(view1Lease.jobKey, "job-1");

    // A forged/foreign lease can never take job-1's view while it is running.
    assert.equal(
      acquireLease({
        resourceKey: "doubao:target:V101",
        worker: "doubao",
        targetId: "V101",
        sessionId: "9101",
        conversationId: "conv-B",
        jobKey: "job-x",
      }),
      null
    );

    // Same supervisor, next job: the live job-1 lease forces a different view.
    const second = await h.adapter.send({
      prompt: "task two",
      conversationId: "conv-A",
      jobKey: "job-2",
    });
    assert.equal(second.ok, true);
    assert.equal(second.targetId, "V102");
    assert.notEqual(second.targetId, first.targetId);

    leases = listActiveLeases();
    const targetLeases = Object.fromEntries(
      leases
        .filter((lease) => String(lease.resourceKey || "").startsWith("doubao:target:"))
        .map((lease) => [lease.resourceKey, lease.jobKey])
    );
    assert.deepEqual(targetLeases, {
      "doubao:target:V101": "job-1",
      "doubao:target:V102": "job-2",
    });
    // No cross-talk: each view received exactly one dispatch, in order.
    assert.deepEqual(
      h.calls
        .filter((call) => call.kind === "send")
        .map((call) => `${call.targetId}:${call.prompt}`),
      ["V101:task one", "V102:task two"]
    );
  });
});

test("doubao multi-view: all healthy views leased elsewhere returns no_free_doubao_view and sends nothing", async () => {
  await withTempLeaseEnv("acm-doubao-busy-", async () => {
    acquireLease({
      resourceKey: "doubao:target:V101",
      worker: "doubao",
      targetId: "V101",
      sessionId: "9101",
      conversationId: "conv-B",
      jobKey: "job-b1",
    });
    acquireLease({
      resourceKey: "doubao:target:V102",
      worker: "doubao",
      targetId: "V102",
      sessionId: "9102",
      conversationId: "conv-B",
      jobKey: "job-b2",
    });
    const h = makeTwoViewHarness();
    const res = await h.adapter.send({
      prompt: "hello",
      conversationId: "conv-A",
      jobKey: "job-a",
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "no_free_doubao_view");
    assert.equal(res.busy, true);
    assert.equal(res.views.length, 2);
    assert.deepEqual(
      res.views.map((view) => view.targetId),
      ["V101", "V102"]
    );
    assert.ok(res.views.every((view) => view.leased === true && view.leasedBy === "conv-B"));
    assert.match(String(res.error), /no_free_doubao_view/);

    // The running jobs are untouched: nothing typed, no lease stolen/added.
    assert.equal(h.calls.some((call) => call.kind === "send"), false);
    assert.equal(h.calls.some((call) => call.kind === "control"), false);
    const leases = listActiveLeases();
    assert.equal(leases.length, 2);
    assert.ok(leases.every((lease) => lease.conversationId === "conv-B"));
  });
});

test("doubao multi-view: sessionId and explicit targetId route precisely, unknown session is structured", async () => {
  await withTempLeaseEnv("acm-doubao-route-", async () => {
    const h = makeTwoViewHarness();
    const bySession = await h.adapter.send({ prompt: "follow up", sessionId: "9102" });
    assert.equal(bySession.ok, true);
    assert.equal(bySession.targetId, "V102");
    assert.equal(bySession.route, "session");
    assert.equal(h.calls.filter((call) => call.kind === "send")[0].targetId, "V102");

    // Explicit targetId wins even when the caller already holds that view.
    assert.ok(
      acquireLease({
        resourceKey: "doubao:target:V101",
        worker: "doubao",
        targetId: "V101",
        sessionId: "9101",
        conversationId: "conv-A",
        jobKey: "job-1",
      })
    );
    const ownedLease = listActiveLeases().find(
      (lease) => lease.resourceKey === "doubao:target:V101"
    );
    assert.ok(ownedLease, "V101 must really be leased by the caller before this send");
    assert.equal(ownedLease.conversationId, "conv-A");
    assert.equal(ownedLease.jobKey, "job-1");
    const byTarget = await h.adapter.send({
      prompt: "continue here",
      targetId: "V101",
      conversationId: "conv-A",
      jobKey: "job-1",
      newChat: false,
    });
    assert.equal(byTarget.ok, true);
    assert.equal(byTarget.targetId, "V101");
    assert.equal(byTarget.viewId, "101");
    // The own lease is refreshed in place, never duplicated.
    assert.equal(
      listActiveLeases().filter((lease) => lease.resourceKey === "doubao:target:V101").length,
      1
    );
    const lastSend = h.calls.filter((call) => call.kind === "send").at(-1);
    assert.equal(lastSend.targetId, "V101");
    assert.equal(lastSend.prompt, "continue here");

    const missing = await h.adapter.send({ prompt: "hi", sessionId: "nope" });
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, "session_not_open");
    assert.equal(missing.busy, undefined);
    assert.equal(
      h.calls.filter((call) => call.kind === "send").length,
      2,
      "an unroutable session must not type into any view"
    );
  });
});

test("doubao multi-view: autoOpenView degrades when createTarget fails or the new view is not editable", async () => {
  await withTempLeaseEnv("acm-doubao-autoview-", async () => {
    acquireLease({
      resourceKey: "doubao:target:V101",
      worker: "doubao",
      targetId: "V101",
      sessionId: "9101",
      conversationId: "conv-B",
      jobKey: "job-b1",
    });
    acquireLease({
      resourceKey: "doubao:target:V102",
      worker: "doubao",
      targetId: "V102",
      sessionId: "9102",
      conversationId: "conv-B",
      jobKey: "job-b2",
    });

    // (1) CDP refuses to create a target at all.
    const failing = createHarness({
      tabs: makeViewTabs(["101", "102"]),
      statusByTarget: { V101: makeViewStatus("101"), V102: makeViewStatus("102") },
      createTarget: () => {
        throw new Error("target creation blocked");
      },
    });
    const res1 = await failing.adapter.send({
      prompt: "hello",
      conversationId: "conv-A",
      jobKey: "job-a",
      autoOpenView: true,
    });
    assert.equal(res1.ok, false);
    assert.equal(res1.reason, "no_free_doubao_view");
    assert.equal(res1.busy, true);
    assert.equal(res1.views.length, 2);
    assert.equal(res1.autoOpenView.attempted, true);
    assert.equal(res1.autoOpenView.ok, false);
    assert.match(res1.autoOpenView.error, /createTarget failed/);
    assert.equal(failing.calls.some((call) => call.kind === "send"), false);
    assert.equal(
      failing.cdpCalls.some((call) => call.method === "Target.closeTarget"),
      false
    );

    // (2) Target is created but never becomes editable -> it is closed again.
    const failedOpen = makeInstantViewDeps();
    const opened = createHarness({
      tabs: makeViewTabs(["101", "102"]),
      statusByTarget: {
        V101: makeViewStatus("101"),
        V102: makeViewStatus("102"),
        "auto-1": makeViewStatus("103", { editorEditable: false }),
      },
      createTarget: () => ({ targetId: "auto-1" }),
      adapterDeps: failedOpen.deps,
    });
    const res2 = await opened.adapter.send({
      prompt: "hello",
      conversationId: "conv-A",
      jobKey: "job-a",
      autoOpenView: true,
      openViewTimeoutMs: 1200,
    });
    assert.equal(
      opened.cdpCalls.some(
        (call) =>
          call.method === "Target.createTarget" &&
          call.params.url === "doubao://doubao-launcher/chat"
      ),
      true,
      "autoOpenView must ask CDP for the default launcher chat url"
    );
    assert.equal(res2.ok, false);
    assert.equal(res2.reason, "no_free_doubao_view");
    assert.equal(res2.autoOpenView.attempted, true);
    assert.equal(res2.autoOpenView.ok, false);
    assert.equal(res2.autoOpenView.error, "opened_view_not_editable");
    const closed = opened.cdpCalls.filter((call) => call.method === "Target.closeTarget");
    assert.equal(closed.length, 1);
    assert.equal(closed[0].params.targetId, "auto-1");
    assert.equal(opened.tabs.some((tab) => tab.targetId === "auto-1"), false);
    assert.equal(opened.calls.some((call) => call.kind === "send"), false);

    // (3) A fresh HEALTHY view is used and never closed.
    const healthyOpen = makeInstantViewDeps();
    const grown = createHarness({
      tabs: makeViewTabs(["101", "102"]),
      statusByTarget: {
        V101: makeViewStatus("101"),
        V102: makeViewStatus("102"),
        "auto-2": makeViewStatus("104"),
      },
      createTarget: () => ({ targetId: "auto-2" }),
      adapterDeps: healthyOpen.deps,
    });
    const res3 = await grown.adapter.send({
      prompt: "hello",
      conversationId: "conv-A",
      jobKey: "job-a",
      autoOpenView: true,
    });
    assert.equal(res3.ok, true);
    assert.equal(res3.targetId, "auto-2");
    assert.equal(res3.viewId, "104");
    assert.equal(
      grown.cdpCalls.some((call) => call.method === "Target.closeTarget"),
      false
    );
    assert.equal(grown.calls.filter((call) => call.kind === "send")[0].targetId, "auto-2");
  });
});

test("doubao multi-view: DOUBAO_AUTO_OPEN_VIEW=0 hard-disables view creation even when autoOpenView:true", async () => {
  await withTempLeaseEnv("acm-doubao-autoview-kill-", async () => {
    acquireLease({
      resourceKey: "doubao:target:V101",
      worker: "doubao",
      targetId: "V101",
      sessionId: "9101",
      conversationId: "conv-B",
      jobKey: "job-b1",
    });
    acquireLease({
      resourceKey: "doubao:target:V102",
      worker: "doubao",
      targetId: "V102",
      sessionId: "9102",
      conversationId: "conv-B",
      jobKey: "job-b2",
    });
    const h = createHarness({
      tabs: makeViewTabs(["101", "102"]),
      statusByTarget: { V101: makeViewStatus("101"), V102: makeViewStatus("102") },
      createTarget: () => ({ targetId: "auto-9" }),
      adapterDeps: { ...makeInstantViewDeps().deps, env: { DOUBAO_AUTO_OPEN_VIEW: "0" } },
    });
    const res = await h.adapter.send({
      prompt: "hello",
      conversationId: "conv-A",
      jobKey: "job-a",
      autoOpenView: true,
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "no_free_doubao_view");
    assert.equal(res.autoOpenView.attempted, false);
    assert.equal(res.autoOpenView.error, "auto_open_view_disabled_by_env");
    // Nothing was created, nothing was typed, running jobs untouched.
    assert.equal(
      h.cdpCalls.some((call) => call.method === "Target.createTarget"),
      false,
      "env kill switch must not ask CDP for a new view"
    );
    assert.equal(h.calls.some((call) => call.kind === "send"), false);
    assert.equal(listActiveLeases().length, 2);
  });
});

test("doubao multi-view: dispatch locks are per view (doubao-view:<targetId>), never doubao-ui", async () => {
  await withTempLeaseEnv("acm-doubao-locks-", async () => {
    const lockNames = [];
    const h = makeTwoViewHarness({
      adapterDeps: {
        withOperationLock: async (name, fn) => {
          lockNames.push(String(name));
          return await fn();
        },
      },
    });
    const first = await h.adapter.send({ prompt: "one", targetId: "V101" });
    const second = await h.adapter.send({ prompt: "two", targetId: "V102" });
    assert.equal(first.ok, true);
    assert.equal(first.targetId, "V101");
    assert.equal(second.ok, true);
    assert.equal(second.targetId, "V102");
    assert.deepEqual(lockNames, [
      viewOperationLockName(DOUBAO_VIEW_LOCK_NAMESPACE, "V101"),
      viewOperationLockName(DOUBAO_VIEW_LOCK_NAMESPACE, "V102"),
    ]);
    assert.deepEqual(lockNames, ["doubao-view:V101", "doubao-view:V102"]);
    assert.equal(lockNames.includes("doubao-ui"), false);
  });
});

// ---------------------------------------------------------------------------
// Bug 1 regression: a commander `conversationId` (UUID) must never become a
// Doubao session expectation, and a provisional / unreadable chat id must
// never be reported as a foreign session.
//
// Real-machine failure this locks down:
//   worker_send(worker:"doubao", newChat:true, chatMode:"chat")  -> viewId=101
//     ?viewId=101  ->  /chat/local_...  ->  /chat/38463238109075714
//   worker_status(worker:"doubao", targetId:"8B2609B1...")   (no sessionId)
//     -> { ok:false, state:"foreign", reason:"foreign_session",
//          expectedSessionId:"31a4e3b9-9b0b-4c7a-a361-61f4f42531c9" }
// The UUID above is the supervisor conversationId, not a Doubao chat id, and
// the same false verdict froze the completion wake monitor.
// ---------------------------------------------------------------------------

const BUG1_CONVERSATION_ID = "31a4e3b9-9b0b-4c7a-a361-61f4f42531c9";
const BUG1_CHAT_ID = "38463238109075714";
const BUG1_OTHER_CHAT_ID = "51234567890123456";

/** Fake `check_doubao_status.js` payload for a settled Doubao chat view. */
function makeBug1Status(extra = {}) {
  return {
    ok: true,
    state: "idle",
    title: "豆包",
    url: `https://www.doubao.com/chat/${BUG1_CHAT_ID}`,
    sessionId: BUG1_CHAT_ID,
    workspaceId: null,
    inWorkspace: false,
    textboxReady: true,
    editorEditable: true,
    responseCount: 2,
    lastResponseTail: "done",
    ...extra,
  };
}

/**
 * One real editable Doubao view (`V1`) reporting a settled numeric chat id.
 * `statusExtra` overrides single status fields, which is how these tests
 * simulate "the id has not settled yet" and "this is another conversation".
 */
function makeBug1Harness(statusExtra = {}) {
  const { deps } = makeInstantAdapterDeps();
  return createHarness({
    tabs: [
      { type: "page", targetId: "BG", url: "doubao://doubao-background/", title: "bg" },
      {
        type: "page",
        targetId: "V1",
        url: `https://www.doubao.com/chat/${BUG1_CHAT_ID}`,
        title: "豆包",
      },
    ],
    statusByTarget: { V1: makeBug1Status(statusExtra) },
    adapterDeps: deps,
  });
}

test("Bug 1: isDoubaoProvisionalSessionId is true only for well-known provisional prefixes", () => {
  for (const id of ["local_8f2c", "local:abc", "tmp_x", "TEMP_1", "pending-x"]) {
    assert.equal(isDoubaoProvisionalSessionId(id), true, `${id} must be provisional`);
  }
  for (const id of [BUG1_CHAT_ID, "", null, undefined, BUG1_CONVERSATION_ID, "work-123"]) {
    assert.equal(
      isDoubaoProvisionalSessionId(id),
      false,
      `${String(id)} must NOT be provisional`
    );
  }
  // The exact regression: a supervisor UUID is an ordinary non-numeric string.
  assert.equal(isDoubaoProvisionalSessionId(BUG1_CONVERSATION_ID), false);
  // A settled numeric chat id is never provisional, whatever its length.
  assert.equal(isDoubaoProvisionalSessionId("0"), false);
});

test("Bug 1: doubaoSessionVerdict covers every reason and never treats a UUID as provisional", () => {
  // No expectation at all (the `worker_status` call that used to go foreign).
  assert.deepEqual(doubaoSessionVerdict("", BUG1_CHAT_ID), {
    match: true,
    foreign: false,
    provisional: false,
    reason: "no_expectation",
  });
  assert.deepEqual(doubaoSessionVerdict("", ""), {
    match: true,
    foreign: false,
    provisional: true,
    reason: "no_expectation_pending",
  });
  assert.equal(doubaoSessionVerdict(undefined, null).reason, "no_expectation_pending");
  assert.equal(doubaoSessionVerdict(null, null).foreign, false);

  // Unreadable actual id: unknown is never a different conversation.
  assert.deepEqual(doubaoSessionVerdict(BUG1_CHAT_ID, null), {
    match: true,
    foreign: false,
    provisional: true,
    reason: "session_pending",
  });
  assert.deepEqual(doubaoSessionVerdict(BUG1_CHAT_ID, ""), {
    match: true,
    foreign: false,
    provisional: true,
    reason: "session_pending",
  });

  // Same id.
  assert.deepEqual(doubaoSessionVerdict(BUG1_CHAT_ID, BUG1_CHAT_ID), {
    match: true,
    foreign: false,
    provisional: false,
    reason: "exact",
  });

  // THE reported bug: UUID expectation vs the real numeric chat id. The UUID
  // must not be rescued as provisional.
  assert.deepEqual(doubaoSessionVerdict(BUG1_CONVERSATION_ID, BUG1_CHAT_ID), {
    match: false,
    foreign: true,
    provisional: false,
    reason: "different_conversation",
  });

  // Two concrete but different conversations.
  assert.deepEqual(doubaoSessionVerdict(BUG1_CHAT_ID, BUG1_OTHER_CHAT_ID), {
    match: false,
    foreign: true,
    provisional: false,
    reason: "different_conversation",
  });

  // Two UI artifacts: indistinguishable before promotion.
  assert.deepEqual(doubaoSessionVerdict("local_abc", "local_7a1b"), {
    match: true,
    foreign: false,
    provisional: true,
    reason: "both_provisional",
  });

  // A new chat promoted to its settled id on the SAME view.
  assert.deepEqual(
    doubaoSessionVerdict("local_abc", BUG1_CHAT_ID, { targetId: "A", boundTargetId: "A" }),
    { match: true, foreign: false, provisional: false, reason: "promoted_from_local" }
  );
  // The same promotion observed on ANOTHER view is a different session.
  assert.deepEqual(
    doubaoSessionVerdict("local_abc", BUG1_CHAT_ID, { targetId: "A", boundTargetId: "B" }),
    { match: false, foreign: true, provisional: false, reason: "promoted_on_other_view" }
  );

  // A settled id is bound and the SPA momentarily shows a fresh local_*.
  assert.deepEqual(doubaoSessionVerdict(BUG1_CHAT_ID, "local_8f2c"), {
    match: true,
    foreign: false,
    provisional: true,
    reason: "local_settling",
  });
});

test("Bug 1: status ignores conversationId and never reports a false foreign_session", async () => {
  const h = makeBug1Harness();
  // The exact shape the server polls with: targetId + the supervisor
  // conversationId (a UUID), NO sessionId.
  const withConv = await h.adapter.status({
    targetId: "V1",
    conversationId: BUG1_CONVERSATION_ID,
    jobKey: "job-1",
  });
  assert.notEqual(withConv.ok, false);
  assert.notEqual(withConv.state, "foreign");
  assert.notEqual(withConv.reason, "foreign_session");
  assert.equal(withConv.foreign, undefined);
  assert.equal(withConv.sessionId, BUG1_CHAT_ID);
  assert.equal(withConv.url, `https://www.doubao.com/chat/${BUG1_CHAT_ID}`);
  // No expectation was created at all, so there is nothing to label.
  assert.equal(withConv.expectedSessionId, undefined);
  assert.equal(withConv.sessionVerdict, undefined);

  const withoutConv = await h.adapter.status({ targetId: "V1" });
  assert.notEqual(withoutConv.ok, false);
  assert.notEqual(withoutConv.state, "foreign");
  assert.notEqual(withoutConv.reason, "foreign_session");
  assert.equal(withoutConv.sessionId, BUG1_CHAT_ID);
  assert.deepEqual(
    { ok: withoutConv.ok, state: withoutConv.state, sessionId: withoutConv.sessionId },
    { ok: withConv.ok, state: withConv.state, sessionId: withConv.sessionId }
  );
});

test("Bug 1: status still reports foreign_session for a genuinely different concrete chat", async () => {
  const h = makeBug1Harness({
    sessionId: BUG1_OTHER_CHAT_ID,
    url: `https://www.doubao.com/chat/${BUG1_OTHER_CHAT_ID}`,
  });
  const res = await h.adapter.status({ targetId: "V1", sessionId: BUG1_CHAT_ID });
  assert.equal(res.ok, false);
  assert.equal(res.state, "foreign");
  assert.equal(res.foreign, true);
  assert.equal(res.reason, "foreign_session");
  assert.equal(res.expectedSessionId, BUG1_CHAT_ID);
  assert.equal(res.sessionId, BUG1_OTHER_CHAT_ID);
  assert.equal(res.sessionVerdict, "different_conversation");
  // A foreign verdict is a diagnostic payload, not a chat snapshot.
  assert.equal("lastResponseTail" in res, false);
  assert.equal("responseCount" in res, false);

  // Same verdict when the expectation arrives as `expectedSessionId`.
  const viaExpected = await h.adapter.status({
    targetId: "V1",
    expectedSessionId: BUG1_CHAT_ID,
  });
  assert.equal(viaExpected.ok, false);
  assert.equal(viaExpected.reason, "foreign_session");
  assert.equal(viaExpected.expectedSessionId, BUG1_CHAT_ID);

  // A UUID passed *deliberately* as sessionId is still an unknown id, not a
  // provisional one: the fix must not blanket-accept every non-numeric id.
  const uuidAsSession = await h.adapter.status({
    targetId: "V1",
    sessionId: BUG1_CONVERSATION_ID,
  });
  assert.equal(uuidAsSession.ok, false);
  assert.equal(uuidAsSession.reason, "foreign_session");
  assert.equal(uuidAsSession.expectedSessionId, BUG1_CONVERSATION_ID);
});

test("Bug 1: status treats local_* -> settled id on the same view as promoted, not foreign", async () => {
  const h = makeBug1Harness();
  const promoted = await h.adapter.status({ targetId: "V1", sessionId: "local_8f2c" });
  assert.notEqual(promoted.ok, false);
  assert.notEqual(promoted.state, "foreign");
  assert.notEqual(promoted.reason, "foreign_session");
  assert.equal(promoted.sessionVerdict, "promoted_from_local");
  assert.equal(promoted.expectedSessionId, "local_8f2c");
  assert.equal(promoted.sessionId, BUG1_CHAT_ID);
  // Promotion is a settled id: nothing provisional to flag.
  assert.equal(promoted.sessionProvisional, undefined);

  // local_* vs a different local_* is still the same conversation-to-be.
  const hLocal = makeBug1Harness({
    sessionId: "local_7a1b",
    url: "https://www.doubao.com/chat/local_7a1b",
  });
  const bothLocal = await hLocal.adapter.status({ targetId: "V1", sessionId: "local_8f2c" });
  assert.notEqual(bothLocal.ok, false);
  assert.notEqual(bothLocal.state, "foreign");
  assert.equal(bothLocal.sessionVerdict, "both_provisional");
  assert.equal(bothLocal.sessionProvisional, true);
  assert.equal(bothLocal.sessionId, "local_7a1b");
});

test("Bug 1: an unreadable chat id is pending, never foreign", async () => {
  const h = makeBug1Harness({
    sessionId: null,
    url: "https://www.doubao.com/chat/local_8f2c",
  });
  const bySession = await h.adapter.status({ targetId: "V1", sessionId: BUG1_CHAT_ID });
  assert.notEqual(bySession.ok, false);
  assert.notEqual(bySession.state, "foreign");
  assert.notEqual(bySession.reason, "foreign_session");
  assert.equal(bySession.sessionVerdict, "session_pending");
  assert.equal(bySession.sessionProvisional, true);
  assert.equal(bySession.expectedSessionId, BUG1_CHAT_ID);
  assert.equal(bySession.sessionId, null);

  const byExpected = await h.adapter.status({
    targetId: "V1",
    expectedSessionId: BUG1_CHAT_ID,
  });
  assert.notEqual(byExpected.ok, false);
  assert.notEqual(byExpected.state, "foreign");
  assert.equal(byExpected.sessionVerdict, "session_pending");
  assert.equal(byExpected.sessionProvisional, true);
});

test("Bug 1: open_conversation readiness never pins the supervisor conversationId", async () => {
  await withTempLeaseEnv("acm-doubao-bug1-ready-", async () => {
    const { deps } = makeInstantAdapterDeps();
    const build = () =>
      createHarness({
        tabs: [
          { type: "page", targetId: "BG", url: "doubao://doubao-background/", title: "bg" },
          {
            type: "page",
            targetId: "V1",
            url: `https://www.doubao.com/chat/${BUG1_CHAT_ID}`,
            title: "豆包",
          },
        ],
        statusByTarget: { V1: makeBug1Status() },
        adapterDeps: deps,
        control: {
          // Navigating to a fresh chat: the control script has no id to report
          // yet, exactly like the real /chat/<id> redirect in flight.
          open_conversation: () => ({
            ok: true,
            method: "navigate",
            sessionId: null,
            url: "https://www.doubao.com/chat/",
            navigating: true,
            switched: true,
          }),
        },
        readyResponse: () => ({
          ok: true,
          ready: true,
          editorReady: true,
          url: `https://www.doubao.com/chat/${BUG1_CHAT_ID}`,
          sessionId: BUG1_CHAT_ID,
          workspaceId: null,
          inWorkspace: false,
          plainChat: false,
        }),
      });
    const readyCallsOf = (h) => h.calls.filter((call) => call.kind === "ready");

    // Only `conversationId` (the value the server injects on every web poll):
    // the readiness probe must stay unpinned and the id must never travel into
    // it as `expectSessionId`.
    const hConv = build();
    const convOnly = await hConv.adapter.control({
      action: "open_conversation",
      targetId: "V1",
      conversationId: BUG1_CONVERSATION_ID,
      jobKey: "job-1",
    });
    assert.notEqual(convOnly.ok, false);
    const convReady = readyCallsOf(hConv);
    assert.ok(convReady.length >= 1, "open_conversation must wait for readiness");
    for (const call of convReady) {
      assert.equal(call.args.expectSessionId, undefined);
      assert.equal(
        Object.values(call.args).some((value) => String(value) === BUG1_CONVERSATION_ID),
        false,
        "the conversationId must never reach the readiness probe"
      );
    }

    // With a real Doubao sessionId the probe IS pinned to it.
    const hSession = build();
    const withSession = await hSession.adapter.control({
      action: "open_conversation",
      targetId: "V1",
      sessionId: BUG1_CHAT_ID,
      conversationId: BUG1_CONVERSATION_ID,
    });
    assert.notEqual(withSession.ok, false);
    const sessionReady = readyCallsOf(hSession);
    assert.ok(sessionReady.length >= 1);
    assert.equal(sessionReady[0].args.expectSessionId, BUG1_CHAT_ID);
  });
});

test("Bug 1: the session-verdict helpers are public named exports", async () => {
  const mod = await import("../adapters/doubao.mjs");
  assert.equal(typeof mod.isDoubaoProvisionalSessionId, "function");
  assert.equal(typeof mod.doubaoSessionVerdict, "function");
  assert.equal(typeof mod.createDoubaoAdapter, "function");
  // The imported bindings must be the very same functions.
  assert.equal(mod.isDoubaoProvisionalSessionId, isDoubaoProvisionalSessionId);
  assert.equal(mod.doubaoSessionVerdict, doubaoSessionVerdict);
});

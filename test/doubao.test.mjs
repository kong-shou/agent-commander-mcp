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
  pickDoubaoTarget,
  resolveDoubaoWsUrl,
  restartDoubaoWithCdp,
} from "../adapters/doubao.mjs";
import { DEFAULT_CONFIG, loadConfig, saveConfig } from "../adapters/commander-config.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptsDir = path.join(root, "scripts");
const controlScriptSrc = fs.readFileSync(path.join(scriptsDir, "doubao_control.js"), "utf8");
const statusScriptSrc = fs.readFileSync(path.join(scriptsDir, "check_doubao_status.js"), "utf8");
const sendScriptSrc = fs.readFileSync(path.join(scriptsDir, "send_doubao_prompt.js"), "utf8");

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
    async send(method) {
      if (method === "Target.getTargets") return { targetInfos: tabs };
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
        return overrides.statusResponse || defaultStatus;
      }
    );
  };

  const adapter = createDoubaoAdapter(scriptsDir, {
    cdp,
    evalInTarget,
    readScript,
    ...(overrides.adapterDeps && typeof overrides.adapterDeps === "object"
      ? overrides.adapterDeps
      : {}),
  });
  return { adapter, calls };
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
  const h = createHarness({ workspaces: { ok: true, workspaces: projects, projects } });
  const def = await h.adapter.control({ action: "projects" });
  assert.equal(h.calls[0].action, "workspaces");
  assert.equal(def.ok, true);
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
  const h = createHarness();
  const tabs = await h.adapter.control({ action: "tabs", limit: 2 });
  assert.equal(tabs.ok, true);
  assert.equal(tabs.tabs.length, 2);
  assert.equal(tabs.count, 2);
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

test("P1-7 status rejects empty or mismatched bound session/workspace as foreign", async () => {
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
  const sess = await h.adapter.status({ sessionId: "123" });
  assert.equal(sess.ok, false);
  assert.equal(sess.state, "foreign");
  assert.equal(sess.foreign, true);
  assert.equal(sess.reason, "foreign_session");
  assert.equal(sess.url, "chrome://doubao-chat/chat/");
  assert.equal(sess.sessionId, null);
  assert.equal(sess.workspaceId, null);
  assert.equal("lastResponseTail" in sess, false);
  assert.equal("responseCount" in sess, false);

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

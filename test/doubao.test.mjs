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
        calls.push({ kind: "control", action, args, targetId });
        if (action === "__ready") {
          return {
            ok: true,
            ready: true,
            editorReady: true,
            url: "chrome://doubao-chat/chat/999",
            sessionId: "999",
            workspaceId: "777",
            inWorkspace: true,
            plainChat: false,
          };
        }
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

  const adapter = createDoubaoAdapter(scriptsDir, { cdp, evalInTarget, readScript });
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

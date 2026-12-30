import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const controlSrc = fs.readFileSync(path.join(root, "scripts", "doubao_control.js"), "utf8");
const statusSrc = fs.readFileSync(path.join(root, "scripts", "check_doubao_status.js"), "utf8");
const sendSrc = fs.readFileSync(path.join(root, "scripts", "send_doubao_prompt.js"), "utf8");

async function runControl(action, args, env) {
  const fn = new Function(
    "document",
    "location",
    "setTimeout",
    "URL",
    "HTMLInputElement",
    "HTMLTextAreaElement",
    "Event",
    `return (${controlSrc})(${JSON.stringify(action)}, ${JSON.stringify(args)});`
  );
  return await fn(env.document, env.location, setTimeout, URL, class {}, class {}, class {});
}

function makeProjectDom() {
  const fiber = {
    memoizedProps: {
      project: {
        projectId: "p1",
        name: "Proj",
        folders: [
          {
            projectFolderId: "f1",
            projectId: "p1",
            folderDeviceId: "dev1",
            folderDeviceName: "PC",
            folderName: "Proj",
            workspace: "D:\\Work\\Proj\\",
            isPrimary: true,
          },
        ],
        conversationIds: ["c1", "c2"],
      },
    },
    child: null,
    sibling: null,
    return: null,
  };
  const section = { __reactFiber$abc: fiber };
  const document = {
    title: "豆包",
    querySelectorAll(sel) {
      if (sel.includes('section[data-testid="project-grouped-section"]')) return [section];
      return [];
    },
    querySelector() {
      return null;
    },
  };
  const location = {
    href: "chrome://doubao-chat/chat/31337",
    pathname: "/chat/31337",
    origin: "",
  };
  return { document, location };
}

test("doubao_control workspaces reads React fiber project folders and aliases projects", async () => {
  const env = makeProjectDom();
  const res = await runControl("workspaces", {}, env);
  assert.equal(res.ok, true);
  assert.equal(res.workspaces.length, 1);
  const p = res.workspaces[0];
  assert.equal(p.projectId, "p1");
  assert.equal(p.name, "Proj");
  assert.equal(p.workspacePath, "D:\\Work\\Proj\\");
  assert.equal(p.folders[0].workspace, "D:\\Work\\Proj\\");
  assert.equal(p.folders[0].folderDeviceId, "dev1");
  assert.deepEqual(p.conversationIds, ["c1", "c2"]);
  const alias = await runControl("projects", {}, env);
  assert.deepEqual(alias.workspaces, res.workspaces);
});

test("doubao_control create_workspace reuses existing project by normalized Windows path", async () => {
  const env = makeProjectDom();
  const res = await runControl("create_workspace", { path: "d:/work/proj/" }, env);
  assert.equal(res.ok, true);
  assert.equal(res.existed, true);
  assert.equal(res.workspaceId, "p1");
  assert.equal(res.workspace, "D:\\Work\\Proj\\");
  const alias = await runControl("create_project", { cwd: "D:\\WORK\\PROJ" }, env);
  assert.equal(alias.ok, true);
  assert.equal(alias.existed, true);
  assert.equal(alias.workspaceId, "p1");
});

test("doubao_control conversations filters numeric /chat/<id> links and deduplicates", async () => {
  const anchors = [
    { innerText: "Chat One", getAttribute: (n) => (n === "href" ? "/chat/101" : "") },
    { innerText: "Chat One dup", getAttribute: (n) => (n === "href" ? "/chat/101?x=1" : "") },
    { innerText: "Workspace", getAttribute: (n) => (n === "href" ? "/chat/workspace/77" : "") },
    { innerText: "Bad", getAttribute: (n) => (n === "href" ? "/chat/abc" : "") },
    {
      innerText: "",
      getAttribute: (n) => (n === "href" ? "/chat/202" : n === "title" ? "T202" : ""),
    },
  ];
  const env = {
    location: { href: "chrome://doubao-chat/chat/101", pathname: "/chat/101", origin: "" },
    document: {
      title: "豆包",
      querySelectorAll(sel) {
        if (sel.startsWith("a[href")) return anchors;
        return [];
      },
      querySelector() {
        return null;
      },
    },
  };
  const res = await runControl("conversations", {}, env);
  assert.equal(res.ok, true);
  assert.deepEqual(res.conversations, [
    { sessionId: "101", title: "Chat One", href: "/chat/101" },
    { sessionId: "202", title: "T202", href: "/chat/202" },
  ]);
  assert.equal(res.sessionId, "101");
});

test("doubao_control open_conversation clicks sidebar link and reports editor ready", async () => {
  const editor = { tagName: "DIV" };
  const location = { href: "chrome://doubao-chat/chat/100", pathname: "/chat/100", origin: "" };
  const anchor = {
    innerText: "Five",
    getAttribute: (n) => (n === "href" ? "/chat/555" : ""),
    click() {
      location.href = "chrome://doubao-chat/chat/555";
      location.pathname = "/chat/555";
    },
  };
  const env = {
    location,
    document: {
      title: "豆包",
      querySelectorAll(sel) {
        if (sel.startsWith("a[href")) return [anchor];
        return [];
      },
      querySelector(sel) {
        if (/ProseMirror|chat_input_input/.test(sel)) return editor;
        return null;
      },
    },
  };
  const res = await runControl("open_conversation", { sessionId: "555" }, env);
  assert.equal(res.ok, true);
  assert.equal(res.method, "click");
  assert.equal(res.sessionId, "555");
  assert.equal(res.editorReady, true);
  assert.equal(res.switched, true);
  assert.equal(location.href, "chrome://doubao-chat/chat/555");
});

test("check_doubao_status returns sessionId, workspaceId, and inWorkspace parsed from URL", () => {
  const makeDoc = () => ({
    title: "豆包",
    body: { innerText: "" },
    querySelector(sel) {
      if (/ProseMirror|chat_input_input|textarea/.test(sel)) {
        return { innerText: "", value: undefined };
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel === "button") return [];
      if (sel.includes("receive_message")) return [{ innerText: "hello world" }];
      return [];
    },
  });
  const run = (href, pathname) => {
    const fn = new Function(
      "document",
      "location",
      `return (${statusSrc})();`
    );
    return fn(makeDoc(), { href, pathname, origin: "" });
  };
  const ws = run("chrome://doubao-chat/chat/workspace/777", "/chat/workspace/777");
  assert.equal(ws.workspaceId, "777");
  assert.equal(ws.sessionId, null);
  assert.equal(ws.inWorkspace, true);
  assert.equal(ws.responseCount, 1);
  assert.equal(ws.lastResponseTail, "hello world");
  assert.equal(ws.state, "idle");
  assert.equal(ws.textboxReady, true);

  const chat = run("chrome://doubao-chat/chat/321", "/chat/321");
  assert.equal(chat.sessionId, "321");
  assert.equal(chat.workspaceId, null);
  assert.equal(chat.inWorkspace, false);
});

test("check_doubao_status treats 已处理 N 秒 progress as running until 共用时 summary", () => {
  const runStatus = (messages, bodyText = "") => {
    const document = {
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
    };
    const fn = new Function("document", "location", `return (${statusSrc})();`);
    return fn(document, {
      href: "chrome://doubao-chat/chat/workspace/777",
      pathname: "/chat/workspace/777",
      origin: "",
    });
  };

  assert.equal(runStatus(["调用工具中\n已处理 48 秒"]).state, "running");
  assert.equal(runStatus(["已处理 48 秒\n共用时 2 分 12 秒"]).state, "idle");
  assert.equal(runStatus(["已完成\n共用时 2 分 12 秒"]).state, "idle");
  assert.equal(runStatus([], "正在执行工具\n已处理 48 秒").state, "running");
  assert.equal(runStatus(["已处理 48 秒"]).state, "running");
});

function makeSendEnv({ initialHref, finalHref, messages = ["old answer"] }) {
  const location = { href: initialHref };
  let clicked = false;
  const editor = {
    tagName: "DIV",
    innerText: "",
    textContent: "",
    focus() {},
    dispatchEvent() {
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
      clicked = true;
      if (finalHref) location.href = finalHref;
    },
  };
  const document = {
    title: "豆包",
    querySelector(sel) {
      if (/ProseMirror|chat_input_input/.test(sel)) return editor;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === "button") return [sendButton];
      if (sel.includes("receive_message")) return messages.map((t) => ({ innerText: t }));
      return [];
    },
    execCommand() {
      return true;
    },
  };
  const env = {
    document,
    location,
    wasClicked: () => clicked,
  };
  return env;
}

async function runSend(prompt, options, env) {
  class FakeEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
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
    `return (${sendSrc})(${JSON.stringify(prompt)}, ${JSON.stringify(options)});`
  );
  return await fn(env.document, env.location, FakeEvent, FakeInputEvent, FakeKeyboardEvent);
}

test("send_doubao_prompt records baseline and detects /chat/ -> /chat/<newSessionId> redirect", async () => {
  const env = makeSendEnv({
    initialHref: "chrome://doubao-chat/chat/",
    finalHref: "chrome://doubao-chat/chat/12345",
    messages: ["old answer"],
  });
  const res = await runSend("hello", { dryRun: false, clearExisting: true, waitMs: 100, newChat: true, chatMode: "task" }, env);
  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  assert.equal(res.responseCountBefore, 1);
  assert.equal(res.lastResponseTailBefore, "old answer");
  assert.equal(res.sessionId, "12345");
  assert.equal(res.urlBefore, "chrome://doubao-chat/chat/");
  assert.equal(res.url, "chrome://doubao-chat/chat/12345");
  assert.equal(res.sessionChanged, true);
  assert.equal(res.newChat, true);
  assert.equal(res.chatMode, "task");
  assert.equal(res.workspaceId, null);
  assert.equal(env.wasClicked(), true);
});

test("send_doubao_prompt detects workspace homepage -> /chat/<newSessionId> and preserves workspace metadata", async () => {
  const env = makeSendEnv({
    initialHref: "chrome://doubao-chat/chat/workspace/777",
    finalHref: "chrome://doubao-chat/chat/222",
  });
  const res = await runSend(
    "hello",
    {
      dryRun: false,
      clearExisting: true,
      waitMs: 100,
      workspaceId: "777",
      workspaceTitle: "Proj",
      workspaceCreated: true,
      switchedConversation: false,
      newChat: true,
      chatMode: "task",
    },
    env
  );
  assert.equal(res.ok, true);
  assert.equal(res.sessionId, "222");
  assert.equal(res.workspaceId, "777");
  assert.equal(res.workspaceTitle, "Proj");
  assert.equal(res.workspaceCreated, true);
  assert.equal(res.newChat, true);
  assert.equal(res.urlBefore, "chrome://doubao-chat/chat/workspace/777");
});

test("send_doubao_prompt keeps existing session id and flags when staying/switching", async () => {
  const env = makeSendEnv({
    initialHref: "chrome://doubao-chat/chat/111",
    finalHref: null,
  });
  const res = await runSend(
    "follow up",
    { dryRun: false, clearExisting: true, waitMs: 100, switchedConversation: true, newChat: false },
    env
  );
  assert.equal(res.ok, true);
  assert.equal(res.sessionId, "111");
  assert.equal(res.sessionChanged, false);
  assert.equal(res.switchedConversation, true);
  assert.equal(res.newChat, false);
  assert.equal(res.urlBefore, "chrome://doubao-chat/chat/111");
});

test("send_doubao_prompt dryRun reports baseline without clicking send", async () => {
  const env = makeSendEnv({
    initialHref: "chrome://doubao-chat/chat/111",
    finalHref: "chrome://doubao-chat/chat/999",
  });
  const res = await runSend("draft only", { dryRun: true, clearExisting: true, waitMs: 100 }, env);
  assert.equal(res.ok, true);
  assert.equal(res.dryRun, true);
  assert.equal(res.responseCountBefore, 1);
  assert.equal(res.lastResponseTailBefore, "old answer");
  assert.equal(res.textboxReady, true);
  assert.equal(res.hasDraft, false);
  assert.equal(res.sendBtnReady, true);
  assert.equal(env.wasClicked(), false);
  assert.equal(env.location.href, "chrome://doubao-chat/chat/111");
});

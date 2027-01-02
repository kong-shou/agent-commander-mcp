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
      // The real client drops the draft once the prompt is submitted: model that
      // so `editor_cleared` is a genuine "draft -> empty" transition instead of
      // a permanent false positive on an empty composer.
      editor.innerText = "";
      editor.textContent = "";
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
    execCommand(cmd, _showUi, value) {
      if (cmd === "insertText") {
        editor.innerText = String(value ?? "");
        editor.textContent = editor.innerText;
      }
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

// ===========================================================================
// P0 regression suite — real structural fixtures for the two landed fixes:
//   1) editable-only composer resolution + execCommand-only write (send)
//   2) workspace_path_unavailable + async/semantic create trigger (control)
//   3) editorSelector / editorEditable reporting (status)
// Fixtures below model the real Doubao DOM nesting:
//   [data-testid="chat_input"]  >  [data-testid="chat_input_input"]  >  .ProseMirror
// ===========================================================================

const PROSEMIRROR_IN_COMPOSER = '[data-testid="chat_input"] .ProseMirror';

function stubNode(overrides = {}) {
  return {
    tagName: "DIV",
    textContent: "",
    innerText: "",
    hidden: false,
    isContentEditable: false,
    getAttribute: () => "",
    getClientRects: () => [{ width: 12, height: 12 }],
    dispatchEvent: () => true,
    focus() {},
    ...overrides,
  };
}

// Variant of runSend that keeps the KeyboardEvent init dict, so the Enter
// fallback can be asserted on the actual event payload (not just `clicked`).
async function runSendWithEvents(prompt, options, env) {
  class FakeEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
      this.init = init;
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

function makeComposerFixture(opts = {}) {
  const {
    href = "chrome://doubao-chat/chat/111",
    editorText = "",
    editorEditable = true,
    insertTextOk = true,
    hasSendButton = true,
    onSend = null,
  } = opts;

  const messages = [{ innerText: "old answer" }];
  const events = [];
  const location = { href };
  const state = { clicked: false, insertTextCalls: 0 };

  // Inner surface: the only writable node in the real composer.
  const inner = stubNode({
    tagName: "DIV",
    innerText: editorText,
    isContentEditable: editorEditable,
    getAttribute(name) {
      if (name === "contenteditable") return editorEditable ? "true" : null;
      if (name === "data-testid") return "chat_input_input";
      return "";
    },
    dispatchEvent(ev) {
      events.push(ev);
      return true;
    },
  });

  // Outer composer: a plain wrapper that must never receive the text.
  const container = stubNode({
    tagName: "SECTION",
    getAttribute(name) {
      if (name === "data-testid") return "chat_input";
      if (name === "contenteditable") return null;
      return "";
    },
  });

  // A second editable ProseMirror further down the page (preview/other panel).
  // It must never win over the composer-scoped match.
  const decoy = stubNode({
    tagName: "DIV",
    innerText: "",
    isContentEditable: editorEditable,
    getAttribute(name) {
      if (name === "contenteditable") return editorEditable ? "true" : null;
      if (name === "data-testid") return "preview_editor";
      return "";
    },
  });

  const sendButton = stubNode({
    tagName: "BUTTON",
    getAttribute(name) {
      if (name === "aria-label") return "发送";
      if (name === "data-testid") return "send";
      return "";
    },
    click() {
      state.clicked = true;
      if (typeof onSend === "function") onSend({ messages, inner, location });
    },
  });

  container.querySelectorAll = (sel) =>
    sel === "button" && hasSendButton ? [sendButton] : [];

  const document = {
    title: "豆包",
    body: { innerText: "" },
    querySelector(sel) {
      if (sel === PROSEMIRROR_IN_COMPOSER) return inner;
      if (sel === ".ProseMirror") return decoy;
      if (sel === '[data-testid="chat_input"]') return container;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === "button") return hasSendButton ? [sendButton] : [];
      if (sel.includes("receive_message")) return messages;
      return [];
    },
    execCommand(command, _showUi, value) {
      if (command === "insertText") {
        state.insertTextCalls += 1;
        if (insertTextOk !== true) return false;
        inner.innerText = String(value);
        inner.textContent = String(value);
        return true;
      }
      return true;
    },
  };

  return { document, location, state, events, messages, inner, container, decoy, sendButton };
}

test("send_doubao_prompt writes the editable ProseMirror inside a non-editable wrapper and never touches the wrapper", async () => {
  const prompt = "hello nested editor";
  const env = makeComposerFixture({
    editorEditable: true,
    onSend({ messages }) {
      messages.push({ innerText: "reply" });
    },
  });

  const res = await runSendWithEvents(prompt, { waitMs: 0, confirmWaitMs: 300 }, env);

  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  // Composer-subtree selector wins over the global `.ProseMirror` fallback.
  assert.equal(res.editorSelector, PROSEMIRROR_IN_COMPOSER);
  assert.equal(res.editorEditable, true);
  assert.equal(res.editorTag, "DIV");
  // The text landed on the inner editable node only.
  assert.equal(env.inner.innerText, prompt);
  // The outer wrapper was never written through.
  assert.equal(env.container.textContent, "");
  assert.equal(env.container.innerText, "");
  // The composer subtree won over the global `.ProseMirror` match: the decoy
  // editable editor elsewhere on the page stayed untouched.
  assert.equal(env.decoy.innerText, "");
  assert.equal(env.decoy.textContent, "");
  assert.equal(res.writeStrategy, "execCommand_insertText_unfocused");
  assert.equal(res.writeTextLength, prompt.length);
  assert.equal(res.clicked, "button");
  assert.equal(res.sendButtonFound, true);
  assert.equal(res.confirmedBy, "response_count");
  assert.equal(res.signals.response_count, true);
  assert.equal(env.state.clicked, true);
});

test("send_doubao_prompt refuses a non-editable composer with editor_not_editable and writes nothing", async () => {
  const env = makeComposerFixture({ editorEditable: false });

  const res = await runSendWithEvents("must not be written", { waitMs: 0, confirmWaitMs: 50 }, env);

  assert.equal(res.ok, false);
  assert.equal(res.sent, false);
  assert.equal(res.reason, "editor_not_editable");
  assert.equal(res.editorEditable, false);
  assert.equal(res.editorSelector, null);
  assert.deepEqual(res.rejectedSelectors, [PROSEMIRROR_IN_COMPOSER, ".ProseMirror"]);
  assert.equal(res.writeTextLength, 0);
  assert.equal(res.writeStrategy, "none");
  assert.equal(res.clicked, "none");
  assert.equal(res.sendButtonFound, false);
  // Nothing reached the DOM: no insertText, no button click.
  assert.equal(env.state.insertTextCalls, 0);
  assert.equal(env.state.clicked, false);
  assert.equal(env.inner.innerText, "");
  assert.equal(env.container.textContent, "");
  assert.equal(env.events.length, 0);
});

test("send_doubao_prompt reports write_failed + retryWithCdp and leaves the draft untouched when insertText fails", async () => {
  const env = makeComposerFixture({ editorEditable: true, editorText: "existing draft", insertTextOk: false });

  const res = await runSendWithEvents("new prompt", { waitMs: 0, confirmWaitMs: 50 }, env);

  assert.equal(res.ok, false);
  assert.equal(res.sent, false);
  assert.equal(res.reason, "write_failed");
  assert.equal(res.retryWithCdp, true);
  assert.equal(res.editorSelector, PROSEMIRROR_IN_COMPOSER);
  assert.equal(res.editorEditable, true);
  assert.equal(res.writeStrategy, "none");
  assert.equal(res.writeTextLength, 0);
  assert.equal(res.clicked, "none");
  assert.equal(res.sendButtonFound, true);
  // insertText was attempted exactly once, and no destructive fallback ran.
  assert.equal(env.state.insertTextCalls, 1);
  assert.equal(env.inner.innerText, "existing draft");
  assert.equal(env.container.textContent, "");
  assert.equal(env.state.clicked, false);
});

test("send_doubao_prompt reports send_not_confirmed with all four signals measured cold", async () => {
  const prompt = "diagnostic prompt";
  // Click triggers nothing: no redirect, no clear, no new message, not running.
  const env = makeComposerFixture({ editorEditable: true, onSend: null });

  const res = await runSendWithEvents(prompt, { waitMs: 0, confirmWaitMs: 20 }, env);

  assert.equal(res.ok, false);
  assert.equal(res.sent, false);
  assert.equal(res.reason, "send_not_confirmed");
  assert.equal(res.sendButtonFound, true);
  assert.equal(res.clicked, "button");
  assert.equal(res.writeTextLength, prompt.length);
  assert.equal(res.writeStrategy, "execCommand_insertText_unfocused");
  assert.equal(res.editorSelector, PROSEMIRROR_IN_COMPOSER);
  assert.equal(res.editorEditable, true);
  assert.equal(res.confirmWaitMs, 20);
  assert.deepEqual(Object.keys(res.signals).sort(), [
    "editor_cleared",
    "response_count",
    "running",
    "url_changed",
  ]);
  assert.equal(res.signals.url_changed, false);
  assert.equal(res.signals.editor_cleared, false);
  assert.equal(res.signals.response_count, false);
  assert.equal(res.signals.running, false);
  assert.equal(res.url, res.urlBefore);
  // The button really was clicked even though nothing was confirmed.
  assert.equal(env.state.clicked, true);
});

test("send_doubao_prompt falls back to Enter keydown when no send button exists and still reports cold signals", async () => {
  const prompt = "enter fallback";
  const env = makeComposerFixture({ editorEditable: true, hasSendButton: false });

  const res = await runSendWithEvents(prompt, { waitMs: 0, confirmWaitMs: 20 }, env);

  assert.equal(res.ok, false);
  assert.equal(res.sent, false);
  assert.equal(res.reason, "send_not_confirmed");
  assert.equal(res.sendButtonFound, false);
  assert.equal(res.clicked, "enter");
  assert.equal(res.editorSelector, PROSEMIRROR_IN_COMPOSER);
  assert.equal(res.writeTextLength, prompt.length);
  const keydown = env.events.filter((ev) => ev.type === "keydown");
  assert.equal(keydown.length, 1);
  assert.equal(keydown[0].init.key, "Enter");
  assert.equal(keydown[0].init.code, "Enter");
  assert.equal(keydown[0].bubbles, true);
  assert.deepEqual(Object.keys(res.signals).sort(), [
    "editor_cleared",
    "response_count",
    "running",
    "url_changed",
  ]);
  assert.equal(res.signals.url_changed, false);
  assert.equal(res.signals.editor_cleared, false);
  assert.equal(res.signals.response_count, false);
  assert.equal(res.signals.running, false);
  assert.equal(env.state.clicked, false);
});

// --- doubao_control create_workspace -------------------------------------

function makeCreateFixture(opts = {}) {
  const {
    dirPath = "D:\\New",
    existingWorkspace = "D:\\Other",
    withFolders = true,
    semanticOnly = false,
    triggerDelayCalls = 0,
  } = opts;

  const project = {
    projectId: "p1",
    name: "Alpha",
    conversationIds: ["c1"],
  };
  if (withFolders) {
    project.folders = [
      {
        projectFolderId: "f0",
        projectId: "p1",
        folderDeviceId: "dev1",
        folderDeviceName: "PC",
        workspace: existingWorkspace,
        folderName: "Other",
        isPrimary: true,
      },
    ];
  }

  const sectionFiber = {
    memoizedProps: { project },
    child: null,
    sibling: null,
    return: null,
  };
  const section = { __reactFiber$section: sectionFiber };

  const counts = {
    menuTrigger: 0,
    emptyCreate: 0,
    ariaNewProject: 0,
    triggerClicks: 0,
    confirmClicks: 0,
    foldersPassed: null,
  };

  const triggerNode = stubNode({
    tagName: "BUTTON",
    click() {
      counts.triggerClicks += 1;
    },
  });

  const folderList = stubNode({ tagName: "DIV" });
  folderList["__reactFiber$folderList"] = {
    memoizedProps: {
      onFoldersChange(folders) {
        counts.foldersPassed = folders;
      },
    },
    memoizedState: undefined,
    child: null,
    sibling: null,
    return: null,
  };

  const confirmNode = stubNode({
    tagName: "BUTTON",
    click() {
      counts.confirmClicks += 1;
      // The real client writes the new folder binding into the project list.
      project.folders = [
        {
          projectFolderId: "f1",
          projectId: "p1",
          folderDeviceId: "dev1",
          folderDeviceName: "PC",
          workspace: dirPath,
          folderName: "New",
          isPrimary: true,
        },
      ];
    },
  });

  const document = {
    title: "豆包",
    body: { innerText: "" },
    querySelector(sel) {
      if (sel === '[data-testid="conversation-list-v2-project-create-menu-trigger"]') {
        counts.menuTrigger += 1;
        if (semanticOnly) return null;
        return counts.menuTrigger > triggerDelayCalls ? triggerNode : null;
      }
      if (sel === '[data-testid="conversation-list-v2-project-empty-create-blank"]') {
        counts.emptyCreate += 1;
        return null;
      }
      if (sel === '[data-testid="project-grouped-section"] button[aria-label="新建项目"]') {
        counts.ariaNewProject += 1;
        return semanticOnly ? triggerNode : null;
      }
      if (sel === '[data-testid="project-shared-project-folder-list"]') {
        return counts.confirmClicks > 0 ? null : folderList;
      }
      if (sel === '[data-testid="project-shared-create-project-confirm"]') {
        return counts.confirmClicks > 0 ? null : confirmNode;
      }
      if (sel === '[data-testid="project-grouped-section"]') return section;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'section[data-testid="project-grouped-section"]') return [section];
      return [];
    },
  };

  const location = { href: "chrome://doubao-chat/chat/", pathname: "/chat/", origin: "" };
  return { document, location, counts, project, triggerNode, confirmNode, folderList };
}

test("doubao_control create_workspace creates despite unexposed folder bindings and returns a reusable binding", async () => {
  const env = makeCreateFixture({ dirPath: "D:\\NoFolders", withFolders: false });

  const res = await runControl("create_workspace", { path: "D:\\NoFolders" }, env);

  assert.equal(res.ok, true);
  assert.equal(res.existed, false);
  assert.equal(res.matchedBy, "created");
  assert.equal(res.workspace, "D:\\NoFolders");
  assert.equal(res.workspaceId, "p1");
  assert.equal(res.pathBindingUnverified, true);
  assert.ok(Array.isArray(res.warnings));
  assert.ok(res.warnings.includes("workspace_path_binding_unverified"));
  assert.ok(res.workspaceBinding);
  assert.equal(res.workspaceBinding.normPath, "d:/nofolders");
  assert.equal(res.workspaceBinding.path, "D:\\NoFolders");
  assert.equal(res.workspaceBinding.workspaceId, "p1");
  assert.equal(env.counts.triggerClicks, 1);
  assert.equal(env.counts.confirmClicks, 1);
});

test("doubao_control create_workspace matches an unbound path to a project by normalized basename", async () => {
  const env = makeCreateFixture({ dirPath: "D:\\Work\\Alpha\\", withFolders: false });

  const res = await runControl("create_workspace", { path: "D:\\Work\\Alpha\\" }, env);

  assert.equal(res.ok, true);
  assert.equal(res.existed, true);
  assert.equal(res.matchedBy, "name");
  assert.equal(res.workspaceId, "p1");
  assert.equal(res.title, "Alpha");
  assert.ok(res.workspaceBinding);
  assert.equal(res.workspaceBinding.workspaceId, "p1");
  // No dialog was opened: the existing project was reused.
  assert.equal(env.counts.triggerClicks, 0);
  assert.equal(env.counts.confirmClicks, 0);
});

test("doubao_control create_workspace reuses a cached path -> workspaceId mapping when bindings are unavailable", async () => {
  const env = makeCreateFixture({ dirPath: "D:\\Cache\\Zeta", withFolders: false });

  const res = await runControl(
    "create_workspace",
    {
      path: "D:\\Cache\\Zeta",
      workspaceMap: {
        "d:/cache/zeta": { workspaceId: "p1", path: "D:\\Cache\\Zeta", title: "Alpha" },
      },
    },
    env
  );

  assert.equal(res.ok, true);
  assert.equal(res.existed, true);
  assert.equal(res.matchedBy, "cache");
  assert.equal(res.workspaceId, "p1");
  assert.equal(res.workspace, "D:\\Cache\\Zeta");
  assert.equal(env.counts.triggerClicks, 0);
  assert.equal(env.counts.confirmClicks, 0);
});

test("doubao_control create_workspace polls for a late-mounting create trigger and completes the flow", async () => {
  const env = makeCreateFixture({ dirPath: "D:\\New", triggerDelayCalls: 2 });

  const res = await runControl("create_workspace", { path: "D:\\New" }, env);

  assert.equal(res.ok, true);
  assert.equal(res.existed, false);
  assert.equal(res.workspace, "D:\\New");
  assert.equal(res.workspaceId, "p1");
  assert.equal(res.projectId, "p1");
  // Polling really happened: the trigger selector was queried more than once
  // (null, null, then the node on the third pass), and the post-wait re-read in
  // createWorkspace probes it one more time -> 3 polling probes + 1 re-read.
  assert.ok(env.counts.menuTrigger > 1, `expected >1 trigger probes, got ${env.counts.menuTrigger}`);
  assert.equal(env.counts.menuTrigger, 4);
  assert.ok(env.counts.menuTrigger > 2, "trigger must be probed past the delayed-mount threshold");
  assert.equal(env.counts.triggerClicks, 1);
  assert.equal(env.counts.confirmClicks, 1);
  // The folder payload handed to the React handler carries the target path.
  assert.ok(Array.isArray(env.counts.foldersPassed));
  assert.equal(env.counts.foldersPassed.length, 1);
  assert.equal(env.counts.foldersPassed[0].workspace, "D:\\New");
  assert.equal(env.counts.foldersPassed[0].folderName, "New");
});

test("doubao_control create_workspace falls back to the semantic aria-label create trigger", async () => {
  const env = makeCreateFixture({ dirPath: "D:\\Sem", semanticOnly: true });

  const res = await runControl("create_workspace", { path: "D:\\Sem" }, env);

  assert.equal(res.ok, true);
  assert.equal(res.existed, false);
  assert.equal(res.workspaceId, "p1");
  // Both testid selectors missed every time; only the aria-label node matched.
  assert.ok(env.counts.menuTrigger > 0);
  assert.ok(env.counts.ariaNewProject > 0);
  assert.equal(env.counts.triggerClicks, 1);
  assert.equal(env.counts.confirmClicks, 1);
  assert.equal(env.counts.foldersPassed[0].workspace, "D:\\Sem");
});

// --- check_doubao_status editor identification ----------------------------

function runStatusWithDocument(document, href = "chrome://doubao-chat/chat/321") {
  const fn = new Function("document", "location", `return (${statusSrc})();`);
  return fn(document, { href, pathname: "/chat/321", origin: "" });
}

test("check_doubao_status reports editorEditable/editorSelector and ignores non-editable wrappers", () => {
  const wrapper = stubNode({
    tagName: "DIV",
    innerText: "",
    isContentEditable: false,
    getAttribute(name) {
      if (name === "contenteditable") return null;
      if (name === "data-testid") return "chat_input_input";
      return "";
    },
  });
  const wrapperDoc = {
    title: "豆包",
    body: { innerText: "" },
    querySelector(sel) {
      if (sel === PROSEMIRROR_IN_COMPOSER) return wrapper;
      if (sel === ".ProseMirror") return wrapper;
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };
  const notReady = runStatusWithDocument(wrapperDoc);
  assert.equal(notReady.textboxReady, false);
  assert.equal(notReady.editorEditable, false);
  assert.equal(notReady.editorSelector, null);
  assert.equal(notReady.hasDraft, false);

  const editable = stubNode({
    tagName: "DIV",
    innerText: "typed draft",
    isContentEditable: true,
    getAttribute(name) {
      if (name === "contenteditable") return "true";
      return "";
    },
  });
  const readyDoc = {
    title: "豆包",
    body: { innerText: "" },
    querySelector(sel) {
      if (sel === PROSEMIRROR_IN_COMPOSER) return editable;
      if (sel === ".ProseMirror") return editable;
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };
  const ready = runStatusWithDocument(readyDoc);
  assert.equal(ready.textboxReady, true);
  assert.equal(ready.editorEditable, true);
  assert.equal(ready.editorSelector, PROSEMIRROR_IN_COMPOSER);
  assert.equal(ready.hasDraft, true);
});

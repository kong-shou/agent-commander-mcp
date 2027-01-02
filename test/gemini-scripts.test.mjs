import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isToolLimitSnapshot } from "../adapters/antigravity-wake.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sendSrc = fs.readFileSync(path.join(root, "scripts", "send_gemini_prompt.js"), "utf8");
const statusSrc = fs.readFileSync(path.join(root, "scripts", "check_gemini_status.js"), "utf8");

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    Object.assign(this, init);
  }
}
class FakeInputEvent extends FakeEvent {}
class FakeKeyboardEvent extends FakeEvent {}
class FakeClipboardEvent extends FakeEvent {}
class FakeDataTransfer {
  constructor() {
    this.data = new Map();
  }
  setData(type, value) {
    this.data.set(type, String(value));
  }
  getData(type) {
    return this.data.get(type) || "";
  }
}

function makeGeminiEnv({
  initialDraft = "",
  initialSendDisabled = false,
  failInsertText = false,
  onPaste = null,
  clickAddsResponse = true,
  clickShowsStop = false,
  insertTextTruncateTo = null,
  insertTextNoop = false,
  menuOptions = null,
  menuInitialOptions = null,
  menuOptionsDelayMs = 0,
  chipInitially = false,
  convertMentionToChip = false,
  paragraphSeparator = "\n",
  trailingNewlines = "",
  insertTextTransform = null,
} = {}) {
  const events = [];
  const execCalls = [];
  const innerHtmlSets = [];
  const state = {
    sendDisabled: initialSendDisabled,
    clicked: false,
    clickCount: 0,
    cursorAtEnd: false,
    stopVisible: false,
    selectedAll: false,
    menuOpen: false,
    menuOpenedCount: 0,
    menuOpenedAt: 0,
    optionClicks: 0,
    connectorClicks: 0,
  };
  const responses = [{ innerText: "old answer" }];
  const makeDomNode = (tagName) => ({
    tagName: String(tagName).toUpperCase(),
    parentNode: null,
    children: [],
    _text: "",
    get firstChild() {
      return this.children[0] || null;
    },
    get childNodes() {
      return this.children;
    },
    getAttribute() {
      return "";
    },
    appendChild(child) {
      if (!child) return child;
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    },
    get textContent() {
      if (this.children.length) return this.children.map((child) => child.textContent).join("");
      return this._text;
    },
    set textContent(value) {
      this.children = [];
      this._text = String(value);
    },
  });
  const createElement = (tag) => makeDomNode(tag);
  const textbox = makeDomNode("div");
  const isChipNode = (node) =>
    Boolean(node && (String(node.tagName || "").includes("CHIP") || /mention-chip|connector-chip/.test(String(node.className || ""))));
  const chipsInTextbox = () =>
    textbox.children.filter(isChipNode);
  const addChip = (name) => {
    const chip = makeDomNode("mention-chip");
    chip.tagName = "MENTION-CHIP";
    chip.className = "mention-chip";
    chip._text = String(name);
    chip.getAttribute = (attrName) => {
      if (attrName === "data-mention" || attrName === "data-connector-name") return String(name);
      if (attrName === "aria-label") return String(name);
      return "";
    };
    textbox.appendChild(chip);
    return chip;
  };
  const optionNodes = (menuOptions || []).map((name) => {
    const node = makeDomNode("div");
    node._name = String(name);
    node.getAttribute = (attrName) => {
      if (attrName === "role") return "option";
      if (attrName === "aria-label") return String(name);
      return "";
    };
    node._text = String(name);
    node.click = () => {
      state.optionClicks += 1;
      state.menuOpen = false;
      if (String(name).includes("Gemini Bridge")) {
        state.connectorClicks += 1;
        if (textbox._text.endsWith("@")) {
          textbox._text = textbox._text.slice(0, -1);
        }
        addChip(name);
      }
    };
    return node;
  });
  const menuRoot = makeDomNode("div");
  menuRoot.className = "cdk-overlay-pane";
  textbox.className = "ql-editor ql-blank";
  textbox.classList = {
    remove(name) {
      if (name === "ql-blank") {
        textbox.className = textbox.className.replace(/\bql-blank\b/g, "").trim();
      }
    },
  };
  textbox.focus = () => {};
  textbox.dispatchEvent = (evt) => {
    events.push(evt);
    if (evt && evt.type === "paste" && onPaste) {
      onPaste(evt, { textbox, state, innerHtmlSets, events });
    }
    return true;
  };
  if (initialDraft) {
    const initialP = createElement("p");
    initialP.textContent = initialDraft;
    textbox.appendChild(initialP);
  }
  if (chipInitially) {
    addChip("Gemini Bridge");
  }
  Object.defineProperty(textbox, "innerText", {
    get() {
      const nonChipChildren = textbox.children.filter((child) => !isChipNode(child));
      const parts = [];
      if (textbox._text) parts.push(textbox._text);
      if (nonChipChildren.length) {
        parts.push(nonChipChildren.map((child) => child.textContent).join(paragraphSeparator) + trailingNewlines);
      }
      return parts.join("\n");
    },
    set(value) {
      textbox.children = textbox.children.filter(isChipNode);
      textbox._text = String(value);
    },
  });
  Object.defineProperty(textbox, "innerHTML", {
    get() {
      return textbox.children
        .map((p) => {
          const inner = p.children.length
            ? p.children
                .map((child) => (child.tagName === "BR" ? "<br>" : child.textContent))
                .join("")
            : p.textContent;
          return `<p>${inner}</p>`;
        })
        .join("");
    },
    set(value) {
      innerHtmlSets.push(String(value));
      throw new TypeError(
        "Failed to set the 'innerHTML' property on 'Element': This document requires 'TrustedHTML' assignment."
      );
    },
  });
  const sendButton = {
    get disabled() {
      return state.sendDisabled;
    },
    getAttribute(name) {
      if (name === "aria-label") return "Send";
      return "";
    },
    click() {
      state.clicked = true;
      state.clickCount += 1;
      if (clickAddsResponse) responses.push({ innerText: "new answer" });
      if (clickShowsStop) state.stopVisible = true;
    },
  };
  const stopButton = {
    disabled: false,
    innerText: "Stop response",
    textContent: "Stop response",
    getAttribute(name) {
      if (name === "aria-label") return "Stop response";
      return "";
    },
    click() {},
  };
  const document = {
    createElement,
    querySelector(sel) {
      if (/rich-textarea|输入提示|Enter a prompt/.test(sel)) return textbox;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === "button") return state.stopVisible ? [sendButton, stopButton] : [sendButton];
      if (sel.includes("message-content")) return responses;
      if (
        sel.includes("mention-chip") ||
        sel.includes("connector-chip") ||
        sel.includes("[data-mention]")
      ) {
        return chipsInTextbox();
      }
      if (sel.includes("option") || sel.includes("menuitem")) {
        if (!state.menuOpen) return [];
        if (
          Array.isArray(menuInitialOptions) &&
          Date.now() - state.menuOpenedAt < menuOptionsDelayMs
        ) {
          return optionNodes.filter((node) => menuInitialOptions.includes(node._name));
        }
        return optionNodes.slice();
      }
      if (sel.includes("listbox") || sel.includes("cdk-overlay-pane")) {
        return state.menuOpen ? [menuRoot] : [];
      }
      return [];
    },
    execCommand(cmd, ui, value) {
      execCalls.push({ cmd, value });
      if (cmd === "selectAll") {
        state.selectedAll = true;
        return true;
      }
      if (cmd === "delete") {
        if (state.selectedAll) {
          textbox.children = [];
          textbox._text = "";
          state.selectedAll = false;
          return true;
        }
        if (textbox._text) {
          textbox._text = textbox._text.slice(0, -1);
        } else if (textbox.children.length) {
          const last = textbox.children[textbox.children.length - 1];
          if (isChipNode(last)) {
            const text = last.textContent;
            textbox.children.pop();
            const p = createElement("p");
            p.textContent = text.slice(0, -1);
            if (p.textContent) textbox.children.push(p);
          }
        }
        return true;
      }
      if (cmd === "insertText") {
        if (failInsertText) return false;
        if (typeof value === "string") {
          if (insertTextNoop) return true;
          if (value === "@" && Array.isArray(menuOptions)) {
            state.menuOpen = true;
            state.menuOpenedCount += 1;
            state.menuOpenedAt = Date.now();
          }
          const previous = textbox.innerText;
          let stored =
            insertTextTruncateTo !== null && insertTextTruncateTo !== undefined
              ? value.slice(0, insertTextTruncateTo)
              : value;
          if (typeof insertTextTransform === "function") {
            stored = String(insertTextTransform(stored));
          }
          let chipName = null;
          if (convertMentionToChip && /@gemini bridge/i.test(stored)) {
            stored = stored.replace(/@gemini bridge/gi, " ");
            chipName = "Gemini Bridge";
          }
          textbox.children = textbox.children.filter(isChipNode);
          textbox._text = previous ? previous + stored : stored;
          if (chipName) addChip(chipName);
        }
        return true;
      }
      return false;
    },
    createRange() {
      return {
        selectNodeContents(node) {
          this.node = node;
        },
        collapse(toStart) {
          if (toStart === false && this.node === textbox) state.cursorAtEnd = true;
        },
      };
    },
    getSelection() {
      return {
        removeAllRanges() {},
        addRange(range) {
          state.selectedRange = range;
        },
      };
    },
  };
  return { document, textbox, events, execCalls, innerHtmlSets, state, responses };
}

async function runGeminiSend(prompt, options, env) {
  const fn = new Function(
    "document",
    "location",
    "Event",
    "InputEvent",
    "KeyboardEvent",
    "DataTransfer",
    "ClipboardEvent",
    `return (${sendSrc})(${JSON.stringify(prompt)}, ${JSON.stringify(options)});`
  );
  return await fn(
    env.document,
    { href: "https://gemini.google.com/app/" },
    FakeEvent,
    FakeInputEvent,
    FakeKeyboardEvent,
    FakeDataTransfer,
    FakeClipboardEvent
  );
}

test("send_gemini_prompt injects multiline text as Quill paragraphs without newline insertText", async () => {
  const env = makeGeminiEnv();
  const res = await runGeminiSend(
    "line1\r\nline2\r\n\r\nline4",
    { waitMs: 60, clearExisting: true },
    env
  );

  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  assert.equal(res.responseCountBefore, 1);
  assert.equal(res.lastResponseTailBefore, "old answer");
  assert.equal(res.draftLength, "line1\nline2\n\nline4".length);
  assert.equal(env.textbox.innerHTML, "<p>line1</p><p>line2</p><p><br></p><p>line4</p>");
  assert.equal(env.textbox.className.includes("ql-blank"), false);
  assert.equal(env.innerHtmlSets.length, 0);
  assert.equal(env.textbox.firstChild.tagName, "P");
  assert.equal(env.execCalls.filter((call) => call.cmd === "insertText").length, 0);
  assert.equal(env.state.cursorAtEnd, true);
  assert.equal(env.state.clicked, true);

  const inputEvents = env.events.filter((evt) => evt.type === "input");
  assert.equal(inputEvents.length, 1);
  assert.equal(inputEvents[0].bubbles, true);
  assert.equal(inputEvents[0].inputType, "insertFromPaste");
  const changeEvents = env.events.filter((evt) => evt.type === "change");
  assert.equal(changeEvents.length, 1);
  assert.equal(changeEvents[0].bubbles, true);
});

test("send_gemini_prompt falls back to DataTransfer + ClipboardEvent paste when multiline send stays disabled", async () => {
  let pastedText = null;
  const env = makeGeminiEnv({
    initialSendDisabled: true,
    onPaste(evt, api) {
      pastedText = evt.clipboardData ? evt.clipboardData.getData("text/plain") : null;
      api.textbox.textContent = pastedText || "";
      api.state.sendDisabled = false;
    },
  });
  const res = await runGeminiSend("part1\npart2", { waitMs: 25 }, env);

  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  assert.equal(pastedText, "part1\npart2");
  assert.equal(env.state.clicked, true);
  assert.equal(env.execCalls.filter((call) => call.cmd === "insertText").length, 0);
  assert.equal(env.textbox.children.length, 0);
  const pasteEvents = env.events.filter((evt) => evt.type === "paste");
  assert.equal(pasteEvents.length, 1);
  assert.equal(pasteEvents[0].bubbles, true);
  assert.equal(pasteEvents[0].clipboardData.getData("text/plain"), "part1\npart2");
  assert.equal(env.innerHtmlSets.length, 0);
  assert.equal(res.draftLength, "part1\npart2".length);
});

test("send_gemini_prompt singleLine collapses newlines and keeps execCommand insertText path", async () => {
  const env = makeGeminiEnv();
  const res = await runGeminiSend(
    "first\r\nsecond\r\n\r\nthird",
    { singleLine: true, waitMs: 60 },
    env
  );

  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  const insertCalls = env.execCalls.filter((call) => call.cmd === "insertText");
  assert.equal(insertCalls.length, 1);
  assert.equal(insertCalls[0].value, "first second third");
  assert.equal(insertCalls[0].value.includes("\n"), false);
  assert.equal(res.sentLength, "first second third".length);
  assert.equal(res.draftLength, "first second third".length);
  const inputEvents = env.events.filter((evt) => evt.type === "input");
  assert.equal(inputEvents.length, 1);
  assert.equal(inputEvents[0].inputType, "insertText");
  assert.equal(inputEvents[0].data, "first second third");
  assert.equal(inputEvents[0].inputType === "insertFromPaste", false);
});

test("send_gemini_prompt single-line execCommand failure falls back to a single <p>", async () => {
  const env = makeGeminiEnv({ failInsertText: true });
  const res = await runGeminiSend("plain text", { waitMs: 60 }, env);

  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  assert.equal(env.textbox.innerHTML, "<p>plain text</p>");
  assert.equal(env.textbox.className.includes("ql-blank"), false);
  assert.equal(res.draftLength, "plain text".length);
  const inputEvents = env.events.filter((evt) => evt.type === "input");
  assert.equal(inputEvents.length, 1);
  assert.equal(inputEvents[0].inputType, "insertText");
  assert.equal(inputEvents[0].data, "plain text");
  assert.equal(env.state.clicked, true);
});

test("send_gemini_prompt is TrustedHTML-safe and never assigns innerHTML", async () => {
  const env = makeGeminiEnv();
  const res = await runGeminiSend("safe <b> & text\nsecond line\n\nlast", { waitMs: 60 }, env);
  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  assert.equal(env.innerHtmlSets.length, 0, "innerHTML setter must never be called");
  assert.equal(env.textbox.children.length, 4);
  assert.equal(env.textbox.children[0].tagName, "P");
  assert.equal(env.textbox.children[0].textContent, "safe <b> & text");
  assert.equal(env.textbox.children[1].textContent, "second line");
  assert.equal(env.textbox.children[2].children[0].tagName, "BR");
  assert.equal(env.textbox.children[3].textContent, "last");
  assert.equal(/\binnerHTML\s*=/.test(sendSrc), false, "source must not assign innerHTML");
});

test("send_gemini_prompt rejects empty or whitespace-only prompts without clicking the old draft", async () => {
  for (const prompt of ["", "   ", "\r\n\t \n"]) {
    const env = makeGeminiEnv({ initialDraft: "old unsent draft" });
    const res = await runGeminiSend(prompt, { waitMs: 20, confirmWaitMs: 10 }, env);
    assert.equal(res.ok, false);
    assert.equal(res.reason, "empty_prompt");
    assert.equal(res.draftLength, "old unsent draft".length);
    assert.equal(env.state.clicked, false);
    assert.equal(env.state.clickCount, 0);
    assert.equal(env.textbox.innerText, "old unsent draft");
    assert.equal(env.execCalls.length, 0);
  }
});

test("send_gemini_prompt clearExisting:false keeps the existing draft and appends multiline paragraphs", async () => {
  const env = makeGeminiEnv({ initialDraft: "keep my draft" });
  const res = await runGeminiSend(
    "line1\r\nline2",
    { waitMs: 20, clearExisting: false },
    env
  );
  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  assert.equal(
    env.textbox.innerHTML,
    "<p>keep my draft</p><p>line1</p><p>line2</p>"
  );
  assert.equal(res.draftLength, "keep my draft\nline1\nline2".length);
  assert.equal(env.state.clicked, true);
  assert.equal(env.execCalls.filter((call) => call.cmd === "delete").length, 0);
  assert.equal(env.execCalls.filter((call) => call.cmd === "selectAll").length, 0);
});

test("send_gemini_prompt clearExisting:false single-line appends after the existing draft", async () => {
  const env = makeGeminiEnv({ initialDraft: "keep " });
  const res = await runGeminiSend(
    "more text",
    { waitMs: 20, clearExisting: false },
    env
  );
  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  assert.equal(env.textbox.innerText, "keep more text");
  assert.equal(res.draftLength, "keep more text".length);
  assert.equal(env.state.clicked, true);
});

test("send_gemini_prompt rejects truncated writes instead of reporting sent", async () => {
  const env = makeGeminiEnv({ insertTextTruncateTo: 3 });
  const res = await runGeminiSend(
    "abcdefghij",
    { waitMs: 20, confirmWaitMs: 10 },
    env
  );
  assert.equal(res.ok, false);
  assert.notEqual(res.sent, true);
  assert.equal(res.reason, "draft_mismatch");
  assert.equal(res.draftLength, 3);
  assert.equal(env.textbox.innerText, "abc");
  assert.equal(env.state.clicked, false);
  assert.equal(env.state.clickCount, 0);
});

test("send_gemini_prompt rejects dropped writes and never clicks Send with the old draft", async () => {
  const env = makeGeminiEnv({
    initialDraft: "stale draft",
    insertTextNoop: true,
  });
  const res = await runGeminiSend(
    "new prompt",
    { waitMs: 20, confirmWaitMs: 10, clearExisting: false },
    env
  );
  assert.equal(res.ok, false);
  assert.notEqual(res.sent, true);
  assert.equal(res.reason, "draft_mismatch");
  assert.equal(res.draftLength, "stale draft".length);
  assert.equal(env.textbox.innerText, "stale draft");
  assert.equal(env.state.clicked, false);
});

test("send_gemini_prompt normalizes NBSP and CRLF before comparing the written draft", async () => {
  const env = makeGeminiEnv();
  const res = await runGeminiSend("first\u00A0part\r\nsecond", { waitMs: 20 }, env);
  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  assert.equal(env.textbox.innerHTML, "<p>first\u00A0part</p><p>second</p>");
  assert.equal(res.draftLength, "first\u00A0part\nsecond".length);
});

test("send_gemini_prompt returns send_not_confirmed when neither response growth nor stop state appears", async () => {
  const env = makeGeminiEnv({ clickAddsResponse: false });
  const res = await runGeminiSend("no response yet", { waitMs: 20, confirmWaitMs: 25 }, env);
  assert.equal(res.ok, false);
  assert.equal(res.sent, false);
  assert.equal(res.reason, "send_not_confirmed");
  assert.equal(res.responseCountBefore, 1);
  assert.equal(res.responseCountAfter, 1);
  assert.equal(env.state.clicked, true);
  assert.equal(env.state.clickCount, 1);
});

test("send_gemini_prompt confirms the send when the stop button appears even without response growth", async () => {
  const env = makeGeminiEnv({
    clickAddsResponse: false,
    clickShowsStop: true,
  });
  const res = await runGeminiSend("stop state appears", { waitMs: 20, confirmWaitMs: 30 }, env);
  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  assert.equal(res.responseCountAfter, 1);
  assert.equal(env.state.clicked, true);
});

test("send_gemini_prompt reuses an existing connector chip without reopening the @ menu", async () => {
  const env = makeGeminiEnv({
    chipInitially: true,
    menuOptions: ["Google Drive", "Gemini Bridge"],
  });
  const res = await runGeminiSend(
    "hello with existing chip",
    { waitMs: 20, attachConnector: true, requireConnector: true, mentionWaitMs: 20 },
    env
  );
  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  assert.equal(res.connectorAttached, true);
  assert.equal(res.connectorAction, "already_present");
  assert.equal(env.state.menuOpenedCount, 0);
  assert.equal(env.state.connectorClicks, 0);
  assert.equal(env.execCalls.filter((call) => call.value === "@").length, 0);
  assert.equal(env.state.clicked, true);
});

test("send_gemini_prompt opens the @ menu and inserts the Gemini Bridge connector chip", async () => {
  const env = makeGeminiEnv({ menuOptions: ["Google Drive", "Gemini Bridge"] });
  const res = await runGeminiSend(
    "please use the connector",
    { waitMs: 20, attachConnector: true, requireConnector: true, mentionWaitMs: 30 },
    env
  );
  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  assert.equal(res.connectorAttached, true);
  assert.equal(res.connectorAction, "inserted");
  assert.equal(env.state.menuOpenedCount, 1);
  assert.equal(env.state.connectorClicks, 1);
  assert.equal(env.state.optionClicks, 1);
  assert.equal(
    env.textbox.children.some(
      (child) => child.tagName === "MENTION-CHIP" && child.textContent === "Gemini Bridge"
    ),
    true
  );
  assert.equal(env.textbox.innerText.endsWith("@"), false);
  assert.equal(env.state.clicked, true);
});

test("send_gemini_prompt requireConnector refuses to send when the connector is missing and reports available options", async () => {
  const env = makeGeminiEnv({ menuOptions: ["Google Drive", "Gmail"] });
  const res = await runGeminiSend(
    "do not send without connector",
    { waitMs: 20, requireConnector: true, mentionWaitMs: 20 },
    env
  );
  assert.equal(res.ok, false);
  assert.equal(res.sent, false);
  assert.equal(res.reason, "connector_not_found");
  assert.equal(res.connectorName, "Gemini Bridge");
  assert.deepEqual(res.availableConnectors, ["Google Drive", "Gmail"]);
  assert.equal(env.state.clicked, false);
  assert.equal(env.state.clickCount, 0);
  assert.equal(env.state.menuOpenedCount, 1);
});

test("send_gemini_prompt requireConnector returns connector_not_found with an empty list when no @ menu appears", async () => {
  const env = makeGeminiEnv();
  const res = await runGeminiSend(
    "no menu at all",
    { waitMs: 20, requireConnector: true, mentionWaitMs: 20 },
    env
  );
  assert.equal(res.ok, false);
  assert.equal(res.sent, false);
  assert.equal(res.reason, "connector_not_found");
  assert.equal(res.connectorName, "Gemini Bridge");
  assert.deepEqual(res.availableConnectors, []);
  assert.equal(env.state.clicked, false);
});

test("send_gemini_prompt accepts a draft whose @Gemini Bridge mention was converted to an inline chip", async () => {
  const env = makeGeminiEnv({ convertMentionToChip: true });
  const res = await runGeminiSend(
    "please ask @Gemini Bridge to summarize",
    { waitMs: 20, confirmWaitMs: 20 },
    env
  );
  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  assert.notEqual(res.reason, "draft_mismatch");
  assert.equal(res.connectorAttached, true);
  assert.equal(
    env.textbox.children.some(
      (child) => child.tagName === "MENTION-CHIP" && child.textContent === "Gemini Bridge"
    ),
    true
  );
  assert.equal(env.state.clicked, true);
});

test("send_gemini_prompt accepts real Quill innerText with inflated blank lines between paragraphs", async () => {
  const env = makeGeminiEnv({
    paragraphSeparator: "\n\n\n",
    trailingNewlines: "\n\n\n",
  });
  const prompt =
    "你是团队原生能力最强的 Gemini 子助手，负责前端页面/视觉/动效设计、复杂架构攻坚与代码终审。\n@Gemini Bridge 请检查 scripts/send_gemini_prompt.js\n\n确认多段落渲染不会触发 draft_mismatch。";
  const res = await runGeminiSend(prompt, { waitMs: 20, confirmWaitMs: 20 }, env);
  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  assert.notEqual(res.reason, "draft_mismatch");
  assert.equal(env.state.clicked, true);
});

test("send_gemini_prompt accepts policyPrefix + long Chinese prompt with @Gemini Bridge inline chip", async () => {
  const env = makeGeminiEnv({ convertMentionToChip: true });
  const prefix =
    "你是团队原生能力最强的 Gemini 子助手，负责前端页面/视觉/动效设计、复杂架构攻坚与代码终审。请充分发挥原生 Gemini 在视觉审美、复杂推理与长上下文理解上的优势；架构方案与终审结论要明确、可执行。必须遵守共享作战板约定：只改自己负责的文件，不删除、不覆盖、不回滚队友的改动。";
  const body =
    "@Gemini Bridge 请只读检查 scripts/send_gemini_prompt.js 的草稿规范化逻辑，确认包含 policyPrefix、行内 chip 与长中文正文的 prompt 不会触发 draft_mismatch，并汇报精确差异与修复结果。";
  const res = await runGeminiSend(`${prefix}; ${body}`, { waitMs: 20, confirmWaitMs: 20 }, env);
  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  assert.notEqual(res.reason, "draft_mismatch");
  assert.equal(res.connectorAttached, true);
  assert.equal(
    env.textbox.children.some(
      (child) => child.tagName === "MENTION-CHIP" && child.textContent === "Gemini Bridge"
    ),
    true
  );
  assert.equal(env.state.clicked, true);
});

test("send_gemini_prompt accepts smart-punctuation / zero-width / NBSP drift in Quill drafts", async () => {
  const env = makeGeminiEnv({
    insertTextTransform: (value) =>
      String(value)
        .replace(/"([^"]*)"/g, "\u201C$1\u201D")
        .replace(/\.\.\./g, "\u2026")
        .replace(/ /g, "\u00A0") + "\u200B",
  });
  const res = await runGeminiSend(
    '"quoted"... and  spaced',
    { waitMs: 20, confirmWaitMs: 20, singleLine: true },
    env
  );
  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  assert.notEqual(res.reason, "draft_mismatch");
  assert.equal(env.state.clicked, true);
});

test("send_gemini_prompt waits for lazily rendered connectors after the @ menu first shows non-connector items", async () => {
  const env = makeGeminiEnv({
    menuOptions: ["Upload files", "Add from Drive", "Gemini Bridge"],
    menuInitialOptions: ["Upload files", "Add from Drive"],
    menuOptionsDelayMs: 30,
  });
  const res = await runGeminiSend(
    "async connectors please",
    { waitMs: 20, confirmWaitMs: 20, attachConnector: true, requireConnector: true, mentionWaitMs: 250 },
    env
  );
  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  assert.equal(res.connectorAttached, true);
  assert.equal(res.connectorAction, "inserted");
  assert.equal(env.state.menuOpenedCount, 1);
  assert.equal(env.state.connectorClicks, 1);
  assert.equal(
    env.textbox.children.some(
      (child) => child.tagName === "MENTION-CHIP" && child.textContent === "Gemini Bridge"
    ),
    true
  );
  assert.equal(env.state.clicked, true);
});

function makeStatusEnv({ responses = [] } = {}) {
  const responseObjs = responses.map((value) => ({
    innerText: String(value || ""),
    textContent: String(value || ""),
  }));
  const textboxObj = {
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
  };
  const document = {
    title: "Gemini",
    body: { innerText: "", textContent: "" },
    querySelector(selector) {
      if (/rich-textarea|输入提示|Enter a prompt/.test(selector)) return textboxObj;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === "button") return [];
      if (selector.includes("a, [role=")) return [];
      if (selector.includes("user-query") || selector.includes("conversation-container")) {
        return responseObjs;
      }
      if (selector.includes("message-content") && !selector.includes("system-message")) {
        return responseObjs;
      }
      if (selector.includes("system-message") || selector.includes('role="alert"')) return [];
      return [];
    },
  };
  const href = "https://gemini.google.com/u/1/app/chat_limit";
  const location = { href, pathname: new URL(href).pathname, origin: "https://gemini.google.com" };
  return { document, location };
}

async function runStatus(options, env) {
  const fn = new Function(
    "document",
    "location",
    "setTimeout",
    "clearTimeout",
    "fetch",
    `return (${statusSrc})(${JSON.stringify(options)});`
  );
  return await fn(env.document, env.location, setTimeout, clearTimeout, async () => {
    throw new Error("unexpected fetch in status test");
  });
}

test("check_gemini_status detects real leading tool-limit reply (>200 chars) and ignores quoted body wording", async () => {
  const realLimitReply =
    "工具调用次数已达上限，当前无法直接读写文件。已完成进度摘要：已更新 index.html 的归档面板与 flow 轮询逻辑，已核对 /api/config 与 /api/status 的字段映射，" +
    "剩余工作：补齐设置页的 Gemini 自动续跑控件、跑完 npm run check 与相关单测，并汇报最终改动范围。".repeat(3);
  assert.ok(realLimitReply.length > 200);
  const realRes = await runStatus(
    { includeQuota: false },
    makeStatusEnv({ responses: [realLimitReply] })
  );
  assert.equal(realRes.toolLimitUi, false);
  assert.equal(realRes.hasToolLimit, true);
  assert.equal(realRes.state, "tool_limit");
  assert.equal(realRes.toolLimitSignal, "leading");
  assert.equal(isToolLimitSnapshot(realRes), true);

  const quotedInBody =
    `任务全部完成，以下是说明。注意：界面提示“工具调用次数已达上限”只是文案引用，` +
    "并非本次任务的真实状态，所有检查均已通过。".repeat(10);
  assert.ok(quotedInBody.length > 200);
  const quotedRes = await runStatus(
    { includeQuota: false },
    makeStatusEnv({ responses: [quotedInBody] })
  );
  assert.equal(quotedRes.hasToolLimit, false);
  assert.equal(quotedRes.state, "idle");
  assert.equal(quotedRes.toolLimitSignal, null);
  assert.equal(isToolLimitSnapshot(quotedRes), false);
});

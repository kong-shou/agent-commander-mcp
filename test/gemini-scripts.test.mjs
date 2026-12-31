import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sendSrc = fs.readFileSync(path.join(root, "scripts", "send_gemini_prompt.js"), "utf8");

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
  Object.defineProperty(textbox, "innerText", {
    get() {
      if (textbox.children.length) {
        return textbox.children.map((child) => child.textContent).join("\n");
      }
      return textbox._text;
    },
    set(value) {
      textbox.children = [];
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
      return [];
    },
    execCommand(cmd, ui, value) {
      execCalls.push({ cmd, value });
      if (cmd === "selectAll") return true;
      if (cmd === "delete") {
        textbox.children = [];
        textbox._text = "";
        return true;
      }
      if (cmd === "insertText") {
        if (failInsertText) return false;
        if (typeof value === "string") {
          if (insertTextNoop) return true;
          const previous = textbox.innerText;
          const stored =
            insertTextTruncateTo !== null && insertTextTruncateTo !== undefined
              ? value.slice(0, insertTextTruncateTo)
              : value;
          textbox.children = [];
          textbox._text = previous ? previous + stored : stored;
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
  const authSrc = fs.readFileSync(
    path.join(root, "scripts", "authorize_gemini_bridge.js"),
    "utf8"
  );
  assert.equal(/innerHTML/.test(authSrc), false, "authorize script must not touch innerHTML");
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

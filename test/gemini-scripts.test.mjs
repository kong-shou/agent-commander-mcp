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
} = {}) {
  const events = [];
  const execCalls = [];
  const innerHtmlSets = [];
  const state = {
    sendDisabled: initialSendDisabled,
    clicked: false,
    cursorAtEnd: false,
  };
  let html = initialDraft ? `<p>${initialDraft}</p>` : "<p><br></p>";
  const textbox = {
    tagName: "DIV",
    className: "ql-editor ql-blank",
    innerText: initialDraft,
    textContent: initialDraft,
    classList: {
      remove(name) {
        if (name === "ql-blank") {
          textbox.className = textbox.className.replace(/\bql-blank\b/g, "").trim();
        }
      },
    },
    focus() {},
    dispatchEvent(evt) {
      events.push(evt);
      if (evt && evt.type === "paste" && onPaste) onPaste(evt, { textbox, state, innerHtmlSets, events });
      return true;
    },
  };
  Object.defineProperty(textbox, "innerHTML", {
    get() {
      return html;
    },
    set(value) {
      html = String(value);
      innerHtmlSets.push(html);
      const paragraphs = [...html.matchAll(/<p>([\s\S]*?)<\/p>/gi)].map((m) =>
        m[1]
          .replace(/<br\s*\/?>/gi, "")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&amp;/g, "&")
      );
      textbox.innerText = paragraphs.join("\n");
      textbox.textContent = textbox.innerText;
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
    },
  };
  const document = {
    querySelector(sel) {
      if (/rich-textarea|输入提示|Enter a prompt/.test(sel)) return textbox;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === "button") return [sendButton];
      if (sel.includes("message-content")) return [{ innerText: "old answer" }];
      return [];
    },
    execCommand(cmd, ui, value) {
      execCalls.push({ cmd, value });
      if (cmd === "selectAll") return true;
      if (cmd === "delete") {
        textbox.innerText = "";
        textbox.textContent = "";
        html = "";
        return true;
      }
      if (cmd === "insertText") {
        if (failInsertText) return false;
        if (typeof value === "string") {
          textbox.innerText = value;
          textbox.textContent = value;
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
  return { document, textbox, events, execCalls, innerHtmlSets, state };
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
  assert.equal(env.innerHtmlSets.includes(""), true);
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
      api.state.sendDisabled = false;
    },
  });
  const res = await runGeminiSend("part1\npart2", { waitMs: 25 }, env);

  assert.equal(res.ok, true);
  assert.equal(res.sent, true);
  assert.equal(pastedText, "part1\npart2");
  assert.equal(env.state.clicked, true);
  assert.equal(env.execCalls.filter((call) => call.cmd === "insertText").length, 0);
  assert.equal(
    env.innerHtmlSets.includes("<p>part1</p><p>part2</p>"),
    true
  );
  const pasteEvents = env.events.filter((evt) => evt.type === "paste");
  assert.equal(pasteEvents.length, 1);
  assert.equal(pasteEvents[0].bubbles, true);
  assert.equal(pasteEvents[0].clipboardData.getData("text/plain"), "part1\npart2");
  assert.equal(env.innerHtmlSets.includes(""), true);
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

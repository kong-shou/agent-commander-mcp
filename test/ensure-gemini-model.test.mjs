import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createGeminiWebAdapter } from "../adapters/gemini-web.mjs";
import { DEFAULT_CONFIG } from "../adapters/commander-config.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptsDir = path.join(root, "scripts");
const modelSrc = fs.readFileSync(path.join(scriptsDir, "ensure_gemini_model.js"), "utf8");

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    Object.assign(this, init);
  }
}
class FakeKeyboardEvent extends FakeEvent {}
class FakeMouseEvent extends FakeEvent {}

function makeModelEnv({
  model = "auto",
  thinking = "medium",
  models = null,
  thinkingLevels = null,
  thinkingTriggerText = "Thinking level",
} = {}) {
  const state = {
    model,
    thinking,
    menuOpen: false,
    thinkingOpen: false,
    menuOpenClicks: 0,
    modelOptionClicks: {},
    thinkingClicks: {},
    triggerClicks: 0,
    escapeCount: 0,
    optionClickLog: [],
  };
  const modelDefs = models || [
    { key: "auto", label: "Auto", sub: "Adapts to your needs" },
    { key: "helium", label: "Helium", sub: "Everyday help" },
    { key: "neon", label: "Neon", sub: "Deeper analysis" },
    { key: "carbon", label: "Carbon", sub: "Code & complex work", locked: true },
  ];
  const thinkingDefs = thinkingLevels || [
    { key: "low", label: "Low", sub: "Fast and efficient" },
    { key: "medium", label: "Medium", sub: "Balanced depth" },
    { key: "high", label: "High", sub: "Extra thorough" },
  ];
  const labels = {
    auto: "Auto",
    helium: "氦",
    neon: "氖",
    carbon: "碳",
  };
  const thinkingLabels = { low: "低", medium: "中", high: "高" };
  const makeNode = (tagName) => ({
    tagName: String(tagName).toUpperCase(),
    nodeName: String(tagName).toUpperCase(),
    parentNode: null,
    children: [],
    style: {},
    className: "",
    hidden: false,
    textContent: "",
    innerText: "",
    getAttribute() {
      return "";
    },
    querySelectorAll() {
      return [];
    },
    querySelector() {
      return null;
    },
    dispatchEvent() {
      return true;
    },
  });
  const optionNodes = new Map();
  const thinkingOptionNodes = new Map();
  const menuRoot = makeNode("div");
  menuRoot.className = "cdk-overlay-pane";
  menuRoot.querySelectorAll = (selector) => {
    const out = [];
    if (state.menuOpen) {
      for (const node of optionNodes.values()) out.push(node);
    }
    if (state.thinkingOpen) {
      for (const node of thinkingOptionNodes.values()) out.push(node);
    }
    return out;
  };
  const makeOptionNode = (def, kind) => {
    const node = makeNode("button");
    node._def = def;
    node._kind = kind;
    node.role = "menuitemradio";
    node.getAttribute = (name) => {
      if (name === "role") return "menuitemradio";
      if (name === "aria-disabled") return def.disabled === true ? "true" : "";
      return "";
    };
    if (def.locked) {
      const icon = makeNode("span");
      icon.getAttribute = (name) => (name === "data-icon" ? "lock" : "");
      icon.parentNode = node;
      node.children.push(icon);
    }
    Object.defineProperty(node, "textContent", {
      get() {
        return `${def.label} ${def.sub || ""}`.trim();
      },
    });
    Object.defineProperty(node, "innerText", {
      get() {
        return this.textContent;
      },
    });
    node.disabled = def.disabled === true;
    node.click = () => {
      if (def.disabled === true || def.locked === true) return;
      state.optionClickLog.push({ kind, key: def.key });
      if (kind === "model") {
        state.modelOptionClicks[def.key] = (state.modelOptionClicks[def.key] || 0) + 1;
        state.model = def.key;
        state.menuOpen = false;
        state.thinkingOpen = false;
      } else {
        state.thinkingClicks[def.key] = (state.thinkingClicks[def.key] || 0) + 1;
        state.thinking = def.key;
        state.menuOpen = false;
        state.thinkingOpen = false;
      }
    };
    return node;
  };
  for (const def of modelDefs) optionNodes.set(def.key, makeOptionNode(def, "model"));
  for (const def of thinkingDefs) thinkingOptionNodes.set(def.key, makeOptionNode(def, "thinking"));
  const thinkingTrigger = makeNode("button");
  thinkingTrigger.role = "menuitem";
  thinkingTrigger.getAttribute = (name) => (name === "role" ? "menuitem" : "");
  thinkingTrigger.textContent = thinkingTriggerText;
  thinkingTrigger.innerText = thinkingTriggerText;
  thinkingTrigger.click = () => {
    state.triggerClicks += 1;
    state.thinkingOpen = true;
  };

  const body = makeNode("body");
  const document = {
    body,
    activeElement: body,
    createElement: (tag) => makeNode(tag),
    querySelector(selector) {
      if (/模式选择器|model|模型/i.test(selector)) return modelButton;
      return null;
    },
    querySelectorAll(selector) {
      if (selector.includes('role="menu"') || selector.includes("cdk-overlay-pane")) {
        return state.menuOpen || state.thinkingOpen ? [menuRoot] : [];
      }
      if (selector === "button" || selector.includes('role="button"')) return [modelButton];
      return [];
    },
    dispatchEvent(evt) {
      if (evt && evt.type === "keydown" && evt.key === "Escape") {
        state.escapeCount += 1;
        state.menuOpen = false;
        state.thinkingOpen = false;
      }
      return true;
    },
  };
  const modelButton = makeNode("button");
  modelButton.getAttribute = (name) => {
    if (name === "aria-label") return "模式选择器";
    return "";
  };
  Object.defineProperty(modelButton, "textContent", {
    get() {
      return `${labels[state.model] || state.model} ${thinkingLabels[state.thinking] || state.thinking} ⌃`;
    },
  });
  Object.defineProperty(modelButton, "innerText", {
    get() {
      return this.textContent;
    },
  });
  modelButton.click = () => {
    state.menuOpenClicks += 1;
    state.menuOpen = !state.menuOpen;
    if (!state.menuOpen) state.thinkingOpen = false;
  };
  // The trigger node is rendered inside the menu root.
  const originalRootQueryAll = menuRoot.querySelectorAll;
  menuRoot.querySelectorAll = (selector) => {
    const out = originalRootQueryAll(selector);
    if (state.menuOpen) out.push(thinkingTrigger);
    return out;
  };
  body.dispatchEvent = (evt) => {
    if (evt && evt.type === "keydown" && evt.key === "Escape") {
      state.escapeCount += 1;
      state.menuOpen = false;
      state.thinkingOpen = false;
    }
    if (evt && (evt.type === "click" || evt.type === "mousedown")) {
      state.menuOpen = false;
      state.thinkingOpen = false;
    }
    return true;
  };
  return { document, window: {}, state };
}

async function runModel(env, options = {}) {
  const fn = new Function(
    "document",
    "location",
    "window",
    "Event",
    "KeyboardEvent",
    "MouseEvent",
    `return (${modelSrc})(${JSON.stringify(options)});`
  );
  return await fn(
    env.document,
    { href: "https://gemini.google.com/app/" },
    env.window,
    FakeEvent,
    FakeKeyboardEvent,
    FakeMouseEvent
  );
}

test("ensure_gemini_model: locked Carbon is skipped and Neon + High are selected", async () => {
  const env = makeModelEnv({ model: "helium", thinking: "medium" });
  const res = await runModel(env);

  assert.equal(res.ok, true);
  assert.equal(res.switched, true);
  assert.equal(res.model, "Neon");
  assert.equal(res.thinking, "High");
  assert.equal(res.switchedModel, true);
  assert.equal(res.switchedThinking, true);
  assert.equal(env.state.model, "neon");
  assert.equal(env.state.thinking, "high");
  assert.equal(env.state.modelOptionClicks.carbon || 0, 0, "locked Carbon must never be clicked");
  assert.equal(env.state.modelOptionClicks.neon, 1);
  assert.equal(env.state.thinkingClicks.high, 1);
  assert.equal(env.state.menuOpen, false, "menu must be closed after selection");
  assert.equal(env.state.thinkingOpen, false);
});

test("ensure_gemini_model: unlocked Carbon is selected with High thinking", async () => {
  const env = makeModelEnv({
    model: "auto",
    thinking: "low",
    models: [
      { key: "auto", label: "Auto", sub: "Adapts to your needs" },
      { key: "helium", label: "Helium", sub: "Everyday help" },
      { key: "neon", label: "Neon", sub: "Deeper analysis" },
      { key: "carbon", label: "Carbon", sub: "Code & complex work" },
    ],
  });
  const res = await runModel(env);

  assert.equal(res.ok, true);
  assert.equal(res.switched, true);
  assert.equal(res.model, "Carbon");
  assert.equal(res.thinking, "High");
  assert.equal(env.state.model, "carbon");
  assert.equal(env.state.thinking, "high");
  assert.equal(env.state.modelOptionClicks.carbon, 1);
  assert.equal(env.state.menuOpen, false);
});

test("ensure_gemini_model: already Neon High takes the fast path without opening the menu", async () => {
  const env = makeModelEnv({ model: "auto", thinking: "low" });
  const first = await runModel(env);
  assert.equal(first.model, "Neon", "first run discovers Carbon is locked and caches Neon/High");
  assert.equal(first.thinking, "High");

  env.state.menuOpenClicks = 0;
  env.state.triggerClicks = 0;
  env.state.optionClickLog = [];
  env.state.model = "neon";
  env.state.thinking = "high";
  env.state.menuOpen = false;
  env.state.thinkingOpen = false;

  const second = await runModel(env);
  assert.equal(second.ok, true);
  assert.equal(second.switched, false);
  assert.equal(second.model, "Neon");
  assert.equal(second.thinking, "High");
  assert.equal(second.cached, true);
  assert.equal(env.state.menuOpenClicks, 0, "fast path must not click the model button");
  assert.equal(env.state.triggerClicks, 0);
  assert.equal(env.state.optionClickLog.length, 0);
});

test("ensure_gemini_model: user sneaking thinking down to Low after Neon High is detected and fixed", async () => {
  const env = makeModelEnv({ model: "auto", thinking: "low" });
  const first = await runModel(env);
  assert.equal(first.model, "Neon");
  assert.equal(first.thinking, "High");
  assert.equal(env.state.model, "neon");
  assert.equal(env.state.thinking, "high");

  // Simulate the user manually lowering thinking in the page UI.
  env.state.menuOpenClicks = 0;
  env.state.thinkingClicks = {};
  env.state.optionClickLog = [];
  env.state.thinking = "low";
  env.state.menuOpen = false;
  env.state.thinkingOpen = false;

  const second = await runModel(env);
  assert.equal(second.ok, true);
  assert.equal(second.switched, true, "thinking mismatch must NOT be hidden by the stale cache");
  assert.equal(second.before.thinking, "Low");
  assert.equal(second.after.thinking, "High");
  assert.equal(second.model, "Neon");
  assert.equal(second.thinking, "High");
  assert.equal(env.state.model, "neon");
  assert.equal(env.state.thinking, "high");
  assert.ok(env.state.menuOpenClicks >= 1, "must open the menu to re-check the real state");
  assert.equal(env.state.thinkingClicks.high, 1);
});

test("ensure_gemini_model: explicit model='he' + thinkingLevel='low' switches to Helium Low", async () => {
  const env = makeModelEnv({ model: "auto", thinking: "low" });
  const first = await runModel(env);
  assert.equal(first.model, "Neon");
  assert.equal(first.thinking, "High");

  const second = await runModel(env, { model: "he", thinkingLevel: "low" });
  assert.equal(second.ok, true);
  assert.equal(second.switched, true);
  assert.equal(second.model, "Helium");
  assert.equal(second.thinking, "Low");
  assert.equal(second.targetModel, "helium");
  assert.equal(second.targetThinking, "low");
  assert.equal(second.switchedModel, true);
  assert.equal(second.switchedThinking, true);
  assert.equal(env.state.model, "helium");
  assert.equal(env.state.thinking, "low");
  assert.equal(env.state.modelOptionClicks.helium, 1);
  assert.equal(env.state.thinkingClicks.low, 1);
});

test("ensure_gemini_model: Chinese button text (氖 低 → 氖 高) is parsed and fixed", async () => {
  const env = makeModelEnv({ model: "neon", thinking: "low" });
  const res = await runModel(env);
  assert.equal(res.ok, true);
  assert.equal(res.switched, true);
  assert.equal(res.before.model, "Neon");
  assert.equal(res.before.thinking, "Low");
  assert.equal(res.after.model, "Neon");
  assert.equal(res.after.thinking, "High");
  assert.equal(env.state.model, "neon");
  assert.equal(env.state.thinking, "high");
  assert.equal(env.state.thinkingClicks.high, 1);
  assert.equal(env.state.modelOptionClicks.carbon || 0, 0);
});

test("ensure_gemini_model: explicit locked model falls back with fallback:true", async () => {
  const env = makeModelEnv({ model: "helium", thinking: "low" });
  const res = await runModel(env, { model: "carbon", thinkingLevel: "medium" });
  assert.equal(res.ok, true);
  assert.equal(res.fallback, true);
  assert.equal(res.modelFallback, true);
  assert.equal(res.model, "Neon");
  assert.equal(res.thinking, "Medium");
  assert.equal(env.state.model, "neon");
  assert.equal(env.state.thinking, "medium");
});

test("ensure_gemini_model: Carbon High fast-paths even without cache", async () => {
  const env = makeModelEnv({ model: "carbon", thinking: "high" });
  const res = await runModel(env);
  assert.equal(res.ok, true);
  assert.equal(res.switched, false);
  assert.equal(res.model, "Carbon");
  assert.equal(res.thinking, "High");
  assert.equal(env.state.menuOpenClicks, 0);
});

test("ensure_gemini_model: abnormal menu returns ok:false with current state and closes menu", async () => {
  const env = makeModelEnv({ model: "neon", thinking: "medium" });
  env.state.menuOpenClicks = 0;
  // Simulate the menu never rendering options after the button click.
  env.document.querySelectorAll = (selector) => {
    if (selector.includes("cdk-overlay-pane")) return [];
    if (selector === "button") return [];
    return [];
  };
  const originalClick = env.document.querySelector("button[aria-label*=\"模式选择器\"]")?.click;
  void originalClick;
  const res = await runModel(env, { menuWaitMs: 60, pollMs: 10 });

  assert.equal(res.ok, false);
  assert.equal(res.reason, "model_menu_not_found");
  assert.equal(res.current.model, "Neon");
  assert.equal(res.current.thinking, "Medium");
  assert.ok(env.state.escapeCount >= 1, "menu must still be dismissed on failure");
});

test("ensure_gemini_model: non-model menu items (Upload & tools / Add files) are never selected", async () => {
  const env = makeModelEnv({
    model: "neon",
    thinking: "medium",
    models: [
      { key: "auto", label: "Auto", sub: "Adapts to your needs" },
      { key: "upload", label: "Upload & tools", sub: "" },
      { key: "addfiles", label: "Add files", sub: "" },
      { key: "helium", label: "Helium", sub: "Everyday help" },
      { key: "neon", label: "Neon", sub: "Deeper analysis" },
      { key: "carbon", label: "Carbon", sub: "Code & complex work", locked: true },
    ],
  });
  const res = await runModel(env);

  assert.equal(res.ok, true);
  assert.equal(res.model, "Neon");
  assert.equal(res.thinking, "High");
  assert.equal(res.targetModel, "neon");
  assert.equal(res.before.model, "Neon");
  assert.equal(res.after.model, "Neon");
  assert.equal(res.after.thinking, "High");
  assert.equal(env.state.model, "neon");
  assert.equal(env.state.thinking, "high");
  assert.equal(
    env.state.modelOptionClicks.upload || 0,
    0,
    "Upload & tools must never be treated as a model or clicked"
  );
  assert.equal(env.state.modelOptionClicks.addfiles || 0, 0, "Add files must never be clicked");
  assert.equal(env.state.modelOptionClicks.carbon || 0, 0, "locked Carbon must never be clicked");
  assert.equal(env.state.thinkingClicks.high, 1);
  assert.equal(env.state.menuOpen, false);
});

// --- Real Gemini DOM (2026+) mock -------------------------------------------
// Mirrors the live gemini.google.com /app DOM captured from Chrome 9333:
//   button[data-test-id="bard-mode-menu-button"]  (secondary thinking label
//     omitted when thinking === "low")
//   persistent MAT-ACTION-LIST[role="menu"] (Upload files / Add from Drive)
//   .popover-menu > gem-menu[role="menu"][data-test-id="gem-mode-menu"]
//     > gem-menu-item[role="menuitemradio"] (.label + .sublabel + check/lock icon)
//     > gem-menu-item[role="menuitem"][aria-haspopup="true"] "Thinking level"
//   lazy submenu gem-menu[role="menu"]#ng-menu-sub with Low / Medium / High.
const REAL_MODEL_DEFS = [
  { key: "auto", label: "Auto", sublabel: "Adapts to your needs" },
  { key: "helium", label: "Everyday help", sublabel: "Helium", short: "Helium" },
  { key: "neon", label: "Deeper analysis", sublabel: "Neon", short: "Neon" },
  { key: "carbon", label: "Code & complex work", sublabel: "Carbon", short: "Carbon", locked: true },
];
const REAL_THINKING_DEFS = [
  { key: "low", label: "Low", sublabel: "Fast and efficient" },
  { key: "medium", label: "Medium", sublabel: "Balanced depth" },
  { key: "high", label: "High", sublabel: "Extra thorough" },
];

function makeRealGeminiEnv({ model = "neon", thinking = "low", hoverOpens = true, hoverDelay = 20 } = {}) {
  const state = {
    model,
    thinking,
    menuOpen: false,
    thinkingOpen: false,
    hoverOpened: false,
    menuOpenClicks: 0,
    triggerClicks: 0,
    modelOptionClicks: {},
    thinkingClicks: {},
    optionClickLog: [],
    escapeCount: 0,
  };

  function matchesSimple(el, part) {
    let rest = part.trim();
    if (!rest || !el || !el.tagName) return false;
    const tagMatch = rest.match(/^[a-zA-Z][\w-]*/);
    if (tagMatch) {
      if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    const classMatches = [...rest.matchAll(/\.([\w-]+)/g)];
    for (const m of classMatches) {
      const classes = String(el.className || "").split(/\s+/);
      if (!classes.includes(m[1])) return false;
    }
    const attrMatches = [...rest.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)];
    for (const m of attrMatches) {
      const v = el.getAttribute(m[1]);
      if (m[2] === undefined) {
        if (!v) return false;
      } else if (v !== m[2]) {
        return false;
      }
    }
    const leftover = rest
      .replace(/\.([\w-]+)/g, "")
      .replace(/\[([\w-]+)(?:="([^"]*)")?\]/g, "")
      .trim();
    return leftover === "";
  }
  function matchesSelector(el, selector) {
    return String(selector)
      .split(",")
      .some((part) => {
        const tokens = part.trim().split(/\s+/);
        if (!matchesSimple(el, tokens[tokens.length - 1])) return false;
        let node = el.parentNode;
        for (let i = tokens.length - 2; i >= 0; i -= 1) {
          while (node && !matchesSimple(node, tokens[i])) node = node.parentNode;
          if (!node) return false;
          node = node.parentNode;
        }
        return true;
      });
  }

  class RealNode {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.nodeName = this.tagName;
      this.parentNode = null;
      this.parentElement = null;
      this.children = [];
      this.childNodes = this.children;
      this.style = {};
      this.className = "";
      this.hidden = false;
      this.ownText = "";
      this.attrs = {};
      this.listeners = {};
      this.disabled = false;
    }
    get textContent() {
      const parts = [this.ownText, ...this.children.map((c) => c.textContent)];
      return parts.filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
    }
    get innerText() {
      return this.textContent;
    }
    getAttribute(name) {
      if (name === "class") return this.className || this.attrs.class || "";
      return this.attrs[name] === undefined ? "" : this.attrs[name];
    }
    setAttribute(name, value) {
      if (name === "class") this.className = String(value);
      else this.attrs[name] = String(value);
    }
    appendChild(child) {
      child.parentNode = this;
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    addEventListener(type, fn) {
      (this.listeners[type] = this.listeners[type] || []).push(fn);
    }
    dispatchEvent(evt) {
      if (!evt) return true;
      for (const fn of this.listeners[evt.type] || []) fn.call(this, evt);
      return true;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (matchesSelector(child, selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 100, height: 30, right: 100, bottom: 30 };
    }
  }

  const el = (tag, { text = "", cls = "", attrs = {} } = {}) => {
    const node = new RealNode(tag);
    node.className = cls;
    node.ownText = text;
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    return node;
  };

  const body = el("body");
  const document = {
    body,
    activeElement: body,
    getElementById(id) {
      let found = null;
      const walk = (node) => {
        for (const child of node.children) {
          if (found) return;
          if (child.getAttribute("id") === id) found = child;
          walk(child);
        }
      };
      walk(body);
      return found;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      return body.querySelectorAll(selector);
    },
    dispatchEvent(evt) {
      if (evt && evt.type === "keydown" && evt.key === "Escape") closeAll();
      return true;
    },
  };
  body.dispatchEvent = (evt) => {
    if (evt && evt.type === "keydown" && evt.key === "Escape") {
      state.escapeCount += 1;
      closeAll();
    }
    if (evt && (evt.type === "mousedown" || evt.type === "click")) closeAll();
    return true;
  };

  const modelLabel = (key) => {
    const def = REAL_MODEL_DEFS.find((m) => m.key === key);
    return def ? def.short || def.label : key;
  };

  const modelButton = el("button", {
    cls: "mdc-button input-area-switch",
    attrs: {
      "data-test-id": "bard-mode-menu-button",
      role: "button",
      "aria-haspopup": "true",
      "aria-expanded": "false",
    },
  });
  body.appendChild(modelButton);
  const syncModelButton = () => {
    modelButton.children = [];
    modelButton.childNodes = modelButton.children;
    const primary = el("span", { text: modelLabel(state.model), cls: "gds-body-m picker-primary-text" });
    primary.parentNode = modelButton;
    modelButton.children.push(primary);
    const thinkingDef = REAL_THINKING_DEFS.find((t) => t.key === state.thinking);
    if (thinkingDef && state.thinking !== "low") {
      const secondary = el("span", {
        text: thinkingDef.label,
        cls: "gds-body-m picker-secondary-text",
      });
      secondary.parentNode = modelButton;
      modelButton.children.push(secondary);
    }
    const parts = [modelLabel(state.model)];
    if (thinkingDef && state.thinking !== "low") parts.push(thinkingDef.label);
    modelButton.attrs["aria-label"] = `Open mode picker, currently ${parts.join(" ")}`;
    modelButton.attrs["aria-expanded"] = state.menuOpen ? "true" : "false";
  };
  syncModelButton();

  // Persistent Upload / Drive menu: always visible with role="menu".
  const uploadMenu = el("mat-action-list", {
    cls: "mat-mdc-action-list mdc-list simplified-input-menu",
    attrs: { role: "menu" },
  });
  const uploadBtn = el("button", {
    cls: "mat-mdc-list-item",
    attrs: {
      role: "menuitem",
      "aria-haspopup": "dialog",
      "data-test-id": "local-images-files-uploader-button",
      "aria-label": "Upload files. Documents, data, code files",
    },
  });
  uploadBtn.click = () => {
    state.optionClickLog.push({ kind: "upload", key: "upload" });
    state.modelOptionClicks.upload = (state.modelOptionClicks.upload || 0) + 1;
  };
  const driveBtn = el("button", {
    cls: "mat-mdc-list-item",
    attrs: {
      role: "menuitem",
      "data-test-id": "uploader-drive-button",
      "aria-label": "Add from Drive. Sheets, Docs, Slides",
    },
  });
  driveBtn.click = () => {
    state.optionClickLog.push({ kind: "upload", key: "drive" });
    state.modelOptionClicks.drive = (state.modelOptionClicks.drive || 0) + 1;
  };
  uploadMenu.appendChild(uploadBtn);
  uploadMenu.appendChild(driveBtn);
  body.appendChild(uploadMenu);

  let mainMenu = null;
  let subMenu = null;
  let triggerEl = null;

  const closeAll = () => {
    state.menuOpen = false;
    state.thinkingOpen = false;
    if (mainMenu && mainMenu.parentNode) {
      body.children = body.children.filter((c) => c !== mainMenu);
      mainMenu = null;
    }
    if (subMenu && subMenu.parentNode) {
      body.children = body.children.filter((c) => c !== subMenu);
      subMenu = null;
    }
    triggerEl = null;
    body.children = body.children.filter((c) => c !== modelButton && c !== uploadMenu);
    body.children.unshift(modelButton, uploadMenu);
    modelButton.parentNode = body;
    uploadMenu.parentNode = body;
    syncModelButton();
  };

  const selectedIcon = () => {
    const iconWrap = el("gem-icon", { attrs: { "aria-label": "Selected" } });
    iconWrap.appendChild(
      el("mat-icon", { attrs: { "data-mat-icon-name": "check", fonticon: "check" } })
    );
    return iconWrap;
  };
  const lockIcon = () => {
    const iconWrap = el("gem-icon");
    iconWrap.appendChild(
      el("mat-icon", {
        attrs: { "data-mat-icon-name": "lock", fonticon: "lock", "data-mat-icon-type": "font" },
      })
    );
    return iconWrap;
  };
  const makeMenuLabel = (label, sublabel) => {
    const labelContainer = el("div", { cls: "label-container" });
    labelContainer.appendChild(el("span", { text: label, cls: "label" }));
    if (sublabel) labelContainer.appendChild(el("div", { text: sublabel, cls: "sublabel" }));
    return labelContainer;
  };

  const renderSubmenu = () => {
    if (subMenu && subMenu.parentNode) {
      body.children = body.children.filter((c) => c !== subMenu);
      subMenu = null;
    }
    subMenu = el("gem-menu", {
      attrs: { role: "menu", id: "ng-menu-sub", "data-visible": "true", "aria-disabled": "false", tabindex: "-1" },
    });
    for (const def of REAL_THINKING_DEFS) {
      const selected = state.thinking === def.key;
      const item = el("gem-menu-item", {
        cls: selected ? "ng-star-inserted selected" : "ng-star-inserted",
        attrs: {
          role: "menuitemradio",
          "aria-checked": selected ? "true" : "false",
          "aria-haspopup": "false",
          "aria-disabled": "false",
          tabindex: "-1",
        },
      });
      const content = el("gem-menu-item-content", {
        cls: selected ? "checkmark-only selected" : "checkmark-only",
      });
      const leading = el("div", { cls: "leading-container" });
      if (selected) leading.appendChild(selectedIcon());
      content.appendChild(leading);
      content.appendChild(makeMenuLabel(def.label, def.sublabel));
      content.appendChild(el("div", { cls: "trailing-container" }));
      item.appendChild(content);
      item.click = () => {
        state.thinkingClicks[def.key] = (state.thinkingClicks[def.key] || 0) + 1;
        state.optionClickLog.push({ kind: "thinking", key: def.key });
        state.thinking = def.key;
        closeAll();
      };
      subMenu.appendChild(item);
    }
    if (triggerEl) triggerEl.attrs["aria-expanded"] = "true";
    body.appendChild(subMenu);
  };
  const openSubmenu = () => {
    if (!state.menuOpen) return;
    state.thinkingOpen = true;
    renderSubmenu();
  };

  const renderMainMenu = () => {
    mainMenu = el("gem-menu", {
      attrs: {
        role: "menu",
        id: "ng-menu-main",
        "data-test-id": "gem-mode-menu",
        "data-visible": "true",
        "aria-disabled": "false",
        tabindex: "-1",
      },
    });
    for (const def of REAL_MODEL_DEFS) {
      const selected = state.model === def.key;
      const item = el("gem-menu-item", {
        cls: selected ? "ng-star-inserted selected" : "ng-star-inserted",
        attrs: {
          role: "menuitemradio",
          "data-mode-id": def.key,
          "data-test-id": `bard-mode-option-${def.key}`,
          "aria-checked": selected ? "true" : "false",
          "aria-haspopup": "false",
          "aria-disabled": "false",
          tabindex: "-1",
        },
      });
      const content = el("gem-menu-item-content", {
        cls: selected ? "checkmark-only selected" : "checkmark-only",
      });
      const leading = el("div", { cls: "leading-container" });
      if (selected) leading.appendChild(selectedIcon());
      if (def.locked) leading.appendChild(lockIcon());
      content.appendChild(leading);
      content.appendChild(makeMenuLabel(def.label, def.sublabel));
      content.appendChild(el("div", { cls: "trailing-container" }));
      item.appendChild(content);
      item.click = () => {
        if (def.locked || def.disabled) return;
        state.modelOptionClicks[def.key] = (state.modelOptionClicks[def.key] || 0) + 1;
        state.optionClickLog.push({ kind: "model", key: def.key });
        state.model = def.key;
        closeAll();
      };
      mainMenu.appendChild(item);
    }
    mainMenu.appendChild(el("mat-divider", { cls: "mat-divider", attrs: { role: "separator" } }));
    triggerEl = el("gem-menu-item", {
      cls: "ng-star-inserted",
      attrs: {
        role: "menuitem",
        value: "thinking_level",
        "aria-haspopup": "true",
        "aria-expanded": "false",
        "aria-controls": "ng-menu-sub",
        "aria-disabled": "false",
        tabindex: "-1",
      },
    });
    const triggerContent = el("gem-menu-item-content");
    const triggerLeading = el("div", { cls: "leading-container" });
    triggerContent.appendChild(triggerLeading);
    triggerContent.appendChild(makeMenuLabel("Thinking level", ""));
    const trailing = el("div", { cls: "trailing-container" });
    const arrow = el("gem-icon");
    arrow.appendChild(el("mat-icon", { attrs: { "data-mat-icon-name": "arrow_right", fonticon: "arrow_right" } }));
    trailing.appendChild(arrow);
    triggerContent.appendChild(trailing);
    triggerEl.appendChild(triggerContent);
    triggerEl.click = () => {
      state.triggerClicks += 1;
      openSubmenu();
    };
    const lazyHover = () => {
      if (!hoverOpens || !state.menuOpen || state.thinkingOpen) return;
      setTimeout(() => {
        if (!hoverOpens || !state.menuOpen || state.thinkingOpen) return;
        state.hoverOpened = true;
        openSubmenu();
      }, hoverDelay);
    };
    triggerEl.addEventListener("mouseover", lazyHover);
    triggerEl.addEventListener("pointerover", lazyHover);
    mainMenu.appendChild(triggerEl);
    body.appendChild(mainMenu);
  };

  modelButton.click = () => {
    state.menuOpenClicks += 1;
    if (state.menuOpen) {
      closeAll();
      return;
    }
    state.menuOpen = true;
    state.thinkingOpen = false;
    syncModelButton();
    renderMainMenu();
  };

  return {
    document,
    window: {},
    state,
    querySelectorAll: (sel) => body.querySelectorAll(sel),
  };
}

test("real Gemini DOM: persistent Upload role=menu does not cause no_model_options (Neon Low -> Neon High)", async () => {
  const env = makeRealGeminiEnv({ model: "neon", thinking: "low" });
  assert.equal(env.state.menuOpen, false);
  assert.equal(env.querySelectorAll('[role="menu"]').length, 1, "only the Upload menu is mounted before click");
  assert.equal(env.state.modelOptionClicks.upload || 0, 0);

  const res = await runModel(env, { model: "best", thinkingLevel: "high" });

  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.reason, undefined);
  assert.equal(res.switched, true);
  assert.equal(res.before.model, "Neon");
  assert.equal(res.before.thinking, null, "Low hides the secondary label on the real trigger");
  assert.equal(res.after.model, "Neon");
  assert.equal(res.after.thinking, "High");
  assert.equal(res.model, "Neon");
  assert.equal(res.thinking, "High");
  assert.equal(env.state.model, "neon");
  assert.equal(env.state.thinking, "high");
  assert.equal(env.state.menuOpenClicks, 1, "must open the real model menu");
  assert.equal(env.state.hoverOpened, true, "thinking submenu opens from hover");
  assert.equal(env.state.triggerClicks, 0);
  assert.equal(env.state.modelOptionClicks.carbon || 0, 0, "locked Carbon (lock mat-icon) never clicked");
  assert.equal(env.state.modelOptionClicks.upload || 0, 0, "Upload files never clicked");
  assert.equal(env.state.modelOptionClicks.drive || 0, 0, "Add from Drive never clicked");
  assert.equal(env.state.thinkingClicks.high, 1);
  assert.equal(env.state.menuOpen, false, "model menu closed after selection");
  assert.equal(env.state.thinkingOpen, false, "thinking submenu closed after selection");

  // Re-open the menu like the live verification and confirm aria-checked on High.
  env.document.querySelector('button[data-test-id="bard-mode-menu-button"]').click();
  const checked = env
    .querySelectorAll('gem-menu-item[role="menuitemradio"]')
    .filter((item) => item.getAttribute("aria-checked") === "true")
    .map((item) => item.innerText);
  assert.equal(checked.some((t) => /Deeper analysis Neon/.test(t)), true);
  assert.equal(checked.some((t) => /High Extra thorough/.test(t)), false, "High lives in the lazy submenu");
  env.document.querySelector('button[data-test-id="bard-mode-menu-button"]').click();

  // Second run takes the zero-click fast path because button shows "Neon High".
  env.state.menuOpenClicks = 0;
  env.state.optionClickLog = [];
  const second = await runModel(env, { model: "best", thinkingLevel: "high" });
  assert.equal(second.ok, true);
  assert.equal(second.switched, false);
  assert.equal(second.cached, true);
  assert.equal(second.after.thinking, "High");
  assert.equal(env.state.menuOpenClicks, 0);
  assert.equal(env.state.optionClickLog.length, 0);
});

test("real Gemini DOM: Helium Low switches to Neon High with lazy hover submenu", async () => {
  const env = makeRealGeminiEnv({ model: "helium", thinking: "low" });
  const res = await runModel(env, { model: "best", thinkingLevel: "high" });

  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.switchedModel, true);
  assert.equal(res.switchedThinking, true);
  assert.equal(res.before.model, "Helium");
  assert.equal(res.before.thinking, null);
  assert.equal(res.after.model, "Neon");
  assert.equal(res.after.thinking, "High");
  assert.equal(env.state.model, "neon");
  assert.equal(env.state.thinking, "high");
  assert.equal(env.state.modelOptionClicks.helium || 0, 0);
  assert.equal(env.state.modelOptionClicks.neon, 1);
  assert.equal(env.state.modelOptionClicks.carbon || 0, 0);
  assert.equal(env.state.thinkingClicks.high, 1);
  assert.equal(env.state.menuOpen, false);
  const btn = env.document.querySelector('button[data-test-id="bard-mode-menu-button"]');
  assert.match(btn.getAttribute("aria-label"), /currently Neon High$/);
  assert.equal(btn.querySelector(".picker-secondary-text").textContent, "High");
});

test("real Gemini DOM: explicit thinkingLevel='low' hides secondary text and verifies as Low", async () => {
  const env = makeRealGeminiEnv({ model: "neon", thinking: "high" });
  const res = await runModel(env, { model: "neon", thinkingLevel: "low" });

  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.verified, true);
  assert.equal(res.switchedThinking, true);
  assert.equal(res.before.thinking, "High");
  assert.equal(res.after.model, "Neon");
  assert.equal(res.after.thinking, "Low");
  assert.equal(env.state.model, "neon");
  assert.equal(env.state.thinking, "low");
  assert.equal(env.state.thinkingClicks.low, 1);
  const btn = env.document.querySelector('button[data-test-id="bard-mode-menu-button"]');
  assert.equal(btn.innerText, "Neon", "Low omits the secondary thinking label");
  assert.equal(btn.querySelector(".picker-secondary-text"), null);
});

test("real Gemini DOM: thinking submenu falls back to click when hover does not render", async () => {
  const env = makeRealGeminiEnv({ model: "neon", thinking: "low", hoverOpens: false });
  const res = await runModel(env, { model: "best", thinkingLevel: "high", menuWaitMs: 400, pollMs: 10 });

  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.thinking, "High");
  assert.equal(env.state.thinking, "high");
  assert.equal(env.state.hoverOpened, false);
  assert.ok(env.state.triggerClicks >= 1, "must click the Thinking level trigger when hover yields nothing");
  assert.equal(env.state.thinkingClicks.high, 1);
});

function makeAdapterFake({ modelHandler = null } = {}) {
  const calls = { order: [], eval: [], scripts: [] };
  const cdp = {
    async send(method) {
      if (method === "Target.getTargets") {
        return {
          targetInfos: [
            {
              type: "page",
              targetId: "t0",
              url: "https://gemini.google.com/app/chat1",
              title: "Gemini",
            },
          ],
        };
      }
      throw new Error(`unexpected CDP method ${method}`);
    },
    close() {},
  };
  const readScript = (filePath) => {
    const base = path.basename(filePath);
    calls.scripts.push(base);
    if (base === "check_gemini_status.js") return "__STATUS__";
    if (base === "send_gemini_prompt.js") return "__SEND__";
    if (base === "ensure_gemini_model.js") return "__MODEL__";
    return fs.readFileSync(filePath, "utf8");
  };
  const evalInTarget = async (cdpArg, targetId, expression) => {
    const text = String(expression);
    calls.eval.push({ targetId, text });
    if (text.includes("__MODEL__")) {
      calls.order.push("model");
      if (typeof modelHandler === "function") return await modelHandler(text);
      return { ok: true, switched: true, model: "Neon", thinking: "High" };
    }
    if (text.includes("__SEND__")) {
      calls.order.push("send");
      return {
        ok: true,
        sent: true,
        responseCountBefore: 0,
        lastResponseTailBefore: "",
        url: "https://gemini.google.com/app/chat1",
      };
    }
    if (text.includes("__STATUS__")) {
      calls.order.push("status");
      return { state: "idle", textboxReady: true, url: "https://gemini.google.com/app/chat1" };
    }
    if (text.includes("readyState")) {
      return {
        ready: true,
        visible: true,
        readyState: "complete",
        href: "https://gemini.google.com/app/chat1",
        title: "Gemini",
      };
    }
    if (text === "String(location.href || '')") {
      return "https://gemini.google.com/app/chat1";
    }
    throw new Error(`unexpected eval expression: ${text.slice(0, 100)}`);
  };
  return { cdp, evalInTarget, readScript, calls };
}

function makeAdapter(fake, geminiConfig = {}) {
  return createGeminiWebAdapter(scriptsDir, {
    cdp: fake.cdp,
    evalInTarget: fake.evalInTarget,
    readScript: fake.readScript,
    loadConfig: () => ({ workers: { geminiWeb: { ...geminiConfig } } }),
    sleep: async () => {},
    probeDedicatedChrome: async (port) => ({ ok: false, port, error: "offline" }),
    launchDedicatedChrome: async () => ({ ok: false, launched: false, reason: "skipped" }),
    getGeminiBridgeSettings: () => ({
      bridgeCliPath: "",
      dedicatedChrome: { enabled: false, port: 9333, profile: "", visible: false, autoLaunch: false },
    }),
  });
}

test("gemini-web adapter: model selection failure never blocks sending", async () => {
  const fake = makeAdapterFake({
    modelHandler: async () => {
      throw new Error("model menu exploded");
    },
  });
  const adapter = makeAdapter(fake, { autoSelectBestModel: true });
  try {
    const res = await adapter.send({
      prompt: "hello",
      targetId: "t0",
      autoSwitchAccount: false,
    });
    assert.equal(res.ok, true);
    assert.equal(res.sent, true);
    assert.equal(res.modelSelection.ok, false);
    assert.equal(res.modelSelection.reason, "model_selection_error");
    assert.match(res.modelSelection.error, /model menu exploded/);
    assert.deepEqual(fake.calls.order, ["status", "model", "send"]);
  } finally {
    adapter.close();
  }
});

test("gemini-web adapter: autoSelectBestModel=false skips model selection but still sends", async () => {
  const fake = makeAdapterFake();
  const adapter = makeAdapter(fake, { autoSelectBestModel: false });
  try {
    const res = await adapter.send({
      prompt: "hello",
      targetId: "t0",
      autoSwitchAccount: false,
    });
    assert.equal(res.ok, true);
    assert.equal(res.sent, true);
    assert.equal("modelSelection" in res, false);
    assert.deepEqual(fake.calls.order, ["status", "send"]);
    assert.equal(fake.calls.scripts.includes("ensure_gemini_model.js"), false);
  } finally {
    adapter.close();
  }
});

test("gemini-web adapter: model selection runs before send by default and reports diagnostics", async () => {
  const fake = makeAdapterFake();
  const adapter = makeAdapter(fake, {});
  try {
    const res = await adapter.send({
      prompt: "hello",
      targetId: "t0",
      autoSwitchAccount: false,
    });
    assert.equal(res.ok, true);
    assert.equal(res.sent, true);
    assert.equal(res.modelSelection.ok, true);
    assert.equal(res.modelSelection.model, "Neon");
    assert.equal(res.modelSelection.thinking, "High");
    assert.deepEqual(fake.calls.order, ["status", "model", "send"]);
  } finally {
    adapter.close();
  }
});

test("gemini-web adapter: passes explicit model and thinkingLevel to ensure_gemini_model", async () => {
  let seenExpr = "";
  const fake = makeAdapterFake({
    modelHandler: async (expr) => {
      seenExpr = expr;
      return { ok: true, switched: true, model: "Helium", thinking: "Low" };
    },
  });
  const adapter = makeAdapter(fake, {});
  try {
    const res = await adapter.send({
      prompt: "hello",
      targetId: "t0",
      autoSwitchAccount: false,
      model: "he",
      thinkingLevel: "low",
    });
    assert.equal(res.ok, true);
    assert.equal(res.modelSelection.model, "Helium");
    assert.match(seenExpr, /"model":"he"/);
    assert.match(seenExpr, /"thinkingLevel":"low"/);
  } finally {
    adapter.close();
  }
});

test("commander config defaults workers.geminiWeb.autoSelectBestModel to true", () => {
  assert.equal(DEFAULT_CONFIG.workers.geminiWeb.autoSelectBestModel, true);
});

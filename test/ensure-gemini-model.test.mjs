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

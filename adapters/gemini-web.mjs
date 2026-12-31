import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  acquireLease,
  isLeasedByOther,
  listActiveLeases,
  releaseLease,
} from "./commander-leases.mjs";
import { loadConfig } from "./commander-config.mjs";

export class CdpClient {
  constructor(resolveWsUrl) {
    this.resolveWsUrl = resolveWsUrl;
    this.ws = null;
    this.wsUrl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.connecting = null;
  }

  async ensureConnected() {
    const url = await this.resolveWsUrl();
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.wsUrl === url) {
      return;
    }
    if (this.connecting) {
      return this.connecting;
    }
    this.connecting = this.#connect(url).finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  async #connect(url) {
    this.close();
    this.wsUrl = url;
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { ws.close(); } catch {}
          reject(new Error(`Timed out connecting to CDP at ${url}. Approve remote debugging if prompted.`));
        }
      }, 30000);

      ws.addEventListener("open", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.ws = ws;
          resolve();
        }
      });
      ws.addEventListener("error", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Failed to connect to CDP at ${url}.`));
        }
      });
      ws.addEventListener("close", () => {
        this.#failAllPending(new Error("CDP connection closed."));
        if (this.ws === ws) this.ws = null;
      });
      ws.addEventListener("message", (event) => {
        let msg;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (msg && typeof msg.id === "number" && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej, timer: t } = this.pending.get(msg.id);
          clearTimeout(t);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
          else res(msg.result);
        }
      });
    });
  }

  #failAllPending(err) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this.pending.clear();
  }

  close() {
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    this.#failAllPending(new Error("CDP client closed."));
  }

  async send(method, params = {}, sessionId = undefined, timeoutMs = 15000) {
    await this.ensureConnected();
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command ${method} timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }
}

export async function evalInTarget(cdp, targetId, expression, timeoutMs = 15000) {
  const { sessionId } = await cdp.send("Target.attachToTarget", {
    targetId,
    flatten: true,
  });
  try {
    const evalResult = await cdp.send(
      "Runtime.evaluate",
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      },
      sessionId,
      timeoutMs
    );
    if (evalResult?.exceptionDetails) {
      const desc =
        evalResult.exceptionDetails.exception?.description ||
        evalResult.exceptionDetails.text ||
        "Runtime evaluation error";
      throw new Error(desc);
    }
    return evalResult?.result?.value;
  } finally {
    try {
      await cdp.send("Target.detachFromTarget", { sessionId }, undefined, 3000);
    } catch {}
  }
}

async function authContinueInPage(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const readMs = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  const ticketWaitMs = readMs(opts.ticketWaitMs, 15000);
  const bindWaitMs = readMs(opts.bindWaitMs, 8000);
  const retryAfterMs = readMs(opts.retryAfterMs, 0);
  const sendReadyWaitMs = readMs(opts.sendReadyWaitMs, 2000);
  const pollRaw = Number(opts.pollMs);
  const pollMs =
    Number.isFinite(pollRaw) && pollRaw > 0 ? Math.min(1000, Math.max(1, pollRaw)) : 120;
  const TICKET_RE =
    /(?:GB-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})/i;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const stripZeroWidth = (value) =>
    String(value || "")
      .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF\u00AD]/g, "")
      .replace(/\u00A0/g, " ");
  // Multi-paragraph drafts and zero-width characters (FEFF / 200B) are common
  // when the extension fills the editor; normalize before matching tickets.
  const txt = (el) => stripZeroWidth((el && (el.innerText || el.textContent)) || "").trim();
  const attr = (el, name) => (el && el.getAttribute && el.getAttribute(name)) || "";
  const collectButtons = (root, out = [], seen = new Set()) => {
    if (!root || seen.has(root)) return out;
    seen.add(root);
    let all = [];
    try {
      all = root.querySelectorAll ? Array.from(root.querySelectorAll("*")) : [];
    } catch {
      all = [];
    }
    try {
      const buttons = root.querySelectorAll ? root.querySelectorAll("button") : [];
      for (let i = 0; i < buttons.length; i += 1) {
        const b = buttons[i];
        if (b && !out.includes(b)) out.push(b);
      }
    } catch {}
    for (let i = 0; i < all.length; i += 1) {
      const el = all[i];
      if (el && el.shadowRoot) collectButtons(el.shadowRoot, out, seen);
    }
    return out;
  };
  const findTextbox = () =>
    document.querySelector(
      'rich-textarea [contenteditable="true"], [aria-label*="输入提示"], [aria-label*="Enter a prompt"]'
    );
  const findActivateButton = () => {
    const buttons = collectButtons(document);
    for (let i = 0; i < buttons.length; i += 1) {
      if (attr(buttons[i], "data-action") === "activate-connector") return buttons[i];
    }
    return null;
  };
  const findSendButton = (exclude) => {
    const buttons = collectButtons(document);
    for (let i = 0; i < buttons.length; i += 1) {
      const b = buttons[i];
      if (b === exclude) continue;
      if (/发送|Send/.test(attr(b, "aria-label") + txt(b))) return b;
    }
    return null;
  };
  const isRunning = () => {
    const buttons = collectButtons(document);
    for (let i = 0; i < buttons.length; i += 1) {
      const b = buttons[i];
      if (
        b &&
        !b.disabled &&
        /停止回答|Stop response|停止生成/.test(attr(b, "aria-label") + txt(b))
      ) {
        return true;
      }
    }
    return false;
  };
  const responseCount = () => {
    try {
      return document.querySelectorAll("message-content, model-response, .model-response-text").length;
    } catch {
      return 0;
    }
  };
  const extractSessionId = (url) => {
    const match = String(url || "").match(/\/app\/([a-zA-Z0-9_-]+)/);
    return match ? match[1] : null;
  };
  // Angular's send button often stays disabled until the editor receives a
  // real input/focus signal after the extension injects the ticket draft.
  const nudgeEditor = (box) => {
    if (!box) return;
    try {
      if (typeof box.focus === "function") box.focus();
    } catch {}
    if (typeof box.dispatchEvent !== "function") return;
    try {
      let ev = null;
      try {
        ev =
          typeof InputEvent === "function"
            ? new InputEvent("input", {
                bubbles: true,
                cancelable: false,
                inputType: "insertText",
                data: null,
              })
            : new Event("input", { bubbles: true, cancelable: false });
      } catch {
        try {
          ev = new Event("input", { bubbles: true });
        } catch {}
      }
      if (ev) box.dispatchEvent(ev);
    } catch {}
    try {
      box.dispatchEvent(new Event("change", { bubbles: true }));
    } catch {}
  };
  const dispatchEnter = (box) => {
    let target = box;
    if (!target || typeof target.dispatchEvent !== "function") {
      let fallback = null;
      try {
        fallback = document.activeElement || document.body || document;
      } catch {
        fallback = null;
      }
      if (fallback && typeof fallback.dispatchEvent === "function") {
        target = fallback;
      } else if (document && typeof document.dispatchEvent === "function") {
        target = document;
      }
    }
    if (!target || typeof target.dispatchEvent !== "function") return false;
    let dispatched = false;
    const types = ["keydown", "keypress", "keyup"];
    for (let i = 0; i < types.length; i += 1) {
      try {
        let ev = null;
        try {
          ev =
            typeof KeyboardEvent === "function"
              ? new KeyboardEvent(types[i], {
                  key: "Enter",
                  code: "Enter",
                  keyCode: 13,
                  which: 13,
                  bubbles: true,
                  cancelable: true,
                })
              : null;
        } catch {}
        if (!ev) {
          try {
            ev = new Event(types[i], { bubbles: true, cancelable: true });
            ev.key = "Enter";
            ev.code = "Enter";
            ev.keyCode = 13;
            ev.which = 13;
          } catch {
            ev = null;
          }
        }
        if (ev) {
          target.dispatchEvent(ev);
          dispatched = true;
        }
      } catch {}
    }
    return dispatched;
  };

  const responseCountBefore = responseCount();
  const startedAt = Date.now();
  const ticketDeadline = startedAt + ticketWaitMs;
  let ticket = "";
  while (Date.now() < ticketDeadline) {
    const box = findTextbox();
    const draft = box ? txt(box) : "";
    const compactDraft = draft.replace(/\s+/g, "");
    const match = compactDraft.match(TICKET_RE) || draft.match(TICKET_RE);
    if (match) {
      ticket = match[0];
      break;
    }
    if (attr(findActivateButton(), "data-activated") === "true") {
      return { ok: true, activated: true, sent: false };
    }
    if (retryAfterMs > 0 && Date.now() - startedAt >= retryAfterMs) {
      return {
        ok: false,
        reason: "click_not_registered",
        ticketFound: false,
        retryable: true,
      };
    }
    await sleep(Math.min(pollMs, Math.max(1, ticketDeadline - Date.now())));
  }
  if (!ticket) return { ok: false, reason: "ticket_timeout", ticketFound: false };

  const box = findTextbox();
  const findEnabledSend = () => {
    const candidate = findSendButton(findActivateButton());
    return candidate && !candidate.disabled ? candidate : null;
  };
  let sendBtn = findEnabledSend();
  if (!sendBtn) {
    nudgeEditor(box);
    const sendDeadline = Date.now() + sendReadyWaitMs;
    while (Date.now() < sendDeadline) {
      sendBtn = findEnabledSend();
      if (sendBtn) break;
      await sleep(Math.min(pollMs, Math.max(1, sendDeadline - Date.now())));
    }
  }
  let sendVia = "click";
  if (sendBtn) {
    sendBtn.click();
  } else {
    sendVia = "enter";
    const dispatched = dispatchEnter(box);
    if (!dispatched) {
      return { ok: false, reason: "send_button_not_ready", ticketFound: true };
    }
    await sleep(Math.min(250, Math.max(10, pollMs)));
  }

  const bindDeadline = Date.now() + bindWaitMs;
  let url = String(location.href || "");
  let sessionId = extractSessionId(url);
  while (!sessionId && Date.now() < bindDeadline) {
    url = String(location.href || "");
    sessionId = extractSessionId(url);
    if (sessionId) break;
    const currentBox = findTextbox();
    const draft = currentBox ? txt(currentBox) : "";
    const replyDone =
      responseCount() > responseCountBefore && !isRunning() && !TICKET_RE.test(draft);
    if (replyDone) break;
    await sleep(Math.min(pollMs, Math.max(1, bindDeadline - Date.now())));
  }
  url = String(location.href || "");
  sessionId = extractSessionId(url) || sessionId || null;
  return {
    ok: true,
    activated: true,
    sent: true,
    ticketFound: true,
    ...(sendVia === "enter" ? { sendVia } : {}),
    sessionId,
    url,
  };
}

const AUTH_CONTINUE_FN_SRC = authContinueInPage.toString();

function nodeAttribute(node, name) {
  const attrs = Array.isArray(node?.attributes) ? node.attributes : [];
  const target = String(name).toLowerCase();
  for (let i = 0; i + 1 < attrs.length; i += 2) {
    if (String(attrs[i]).toLowerCase() === target) return String(attrs[i + 1]);
  }
  return "";
}

function nodeHasAttribute(node, name) {
  const attrs = Array.isArray(node?.attributes) ? node.attributes : [];
  const target = String(name).toLowerCase();
  for (let i = 0; i + 1 < attrs.length; i += 2) {
    if (String(attrs[i]).toLowerCase() === target) return true;
  }
  return false;
}

function findActivateButtonInDomTree(root) {
  const stack = [root];
  const seen = new Set();
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (seen.has(node)) continue;
    seen.add(node);
    if (
      String(node.nodeName || "").toUpperCase() === "BUTTON" &&
      nodeAttribute(node, "data-action") === "activate-connector"
    ) {
      return node;
    }
    const kids = [
      ...(Array.isArray(node.children) ? node.children : []),
      ...(Array.isArray(node.shadowRoots) ? node.shadowRoots : []),
      ...(node.contentDocument ? [node.contentDocument] : []),
    ];
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
  }
  return null;
}

function findEditorNodesInDomTree(root) {
  const stack = [root];
  const seen = new Set();
  const high = [];
  const low = [];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (seen.has(node)) continue;
    seen.add(node);
    const tag = String(node.nodeName || "").toUpperCase();
    const contenteditable = nodeHasAttribute(node, "contenteditable")
      ? nodeAttribute(node, "contenteditable").toLowerCase()
      : null;
    const aria = nodeAttribute(node, "aria-label");
    if (
      (contenteditable !== null && (contenteditable === "true" || contenteditable === "")) ||
      /输入提示|Enter a prompt|输入问题|Ask Gemini|Message Gemini/i.test(aria)
    ) {
      high.push(node);
    } else if (tag === "RICH-TEXTAREA") {
      low.push(node);
    }
    const kids = [
      ...(Array.isArray(node.children) ? node.children : []),
      ...(Array.isArray(node.shadowRoots) ? node.shadowRoots : []),
      ...(node.contentDocument ? [node.contentDocument] : []),
    ];
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
  }
  return [...high, ...low];
}

function isValidButtonRect(rect) {
  if (!rect || typeof rect !== "object") return false;
  const x = Number(rect.x);
  const y = Number(rect.y);
  const width = Number(rect.width);
  const height = Number(rect.height);
  if (![x, y, width, height].every(Number.isFinite)) return false;
  if (width <= 0 || height <= 0) return false;
  if (rect.inViewport === false) return false;
  return true;
}

function resolveParamsForNode(node) {
  return node && node.nodeId !== undefined && node.nodeId !== null && Number(node.nodeId) > 0
    ? { nodeId: node.nodeId }
    : { backendNodeId: node.backendNodeId };
}

async function resolveNodeObjectId(cdp, sessionId, node) {
  const resolveParams = resolveParamsForNode(node);
  const resolved = await cdp.send("DOM.resolveNode", resolveParams, sessionId);
  const objectId = resolved?.object?.objectId;
  if (!objectId) return null;
  return { objectId, resolveParams };
}

async function callRectFunction(cdp, sessionId, objectId, functionDeclaration) {
  const res = await cdp.send(
    "Runtime.callFunctionOn",
    {
      objectId,
      functionDeclaration,
      returnByValue: true,
      awaitPromise: false,
    },
    sessionId
  );
  if (res?.exceptionDetails) return null;
  return res?.result?.value || null;
}

const EDITOR_RECT_FN =
  "function() { const r = this.getBoundingClientRect ? this.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 }; return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height, left: r.left, top: r.top }; }";

const EDITOR_PAGE_PROBE_EXPR =
  '(() => { try { const tb = document.querySelector(\'rich-textarea [contenteditable="true"], [aria-label*="输入提示"], [aria-label*="Enter a prompt"]\'); if (!tb) return { __geminiEditorProbe: true, ready: false, width: 0, height: 0 }; const r = tb.getBoundingClientRect(); return { __geminiEditorProbe: true, ready: r.width > 0 && r.height > 0, width: r.width, height: r.height }; } catch (e) { return { __geminiEditorProbe: true, ready: false, width: 0, height: 0 }; } })()';

const BUTTON_RECT_FN =
  "function() { const read = (el) => { const r = el.getBoundingClientRect(); const vw = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0; const vh = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0; return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height, viewportWidth: vw, viewportHeight: vh, inViewport: r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 && (vw <= 0 || r.right <= vw) && (vh <= 0 || r.bottom <= vh) }; }; let v = read(this); if (v.width <= 0 || v.height <= 0 || !v.inViewport) { try { if (typeof this.scrollIntoViewIfNeeded === 'function') this.scrollIntoViewIfNeeded(true); else if (typeof this.scrollIntoView === 'function') this.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {} v = read(this); } if (v.width <= 0 || v.height <= 0 || !v.inViewport) { let el = this; let target = null; for (let i = 0; i < 6 && el; i += 1) { try { const r = read(el); if (r.width > 0 && r.height > 0 && r.inViewport) { target = r; break; } } catch (e) {} try { el = el.parentElement || (el.getRootNode && el.getRootNode().host) || null; } catch (e) { el = null; } } const hx = target ? target.x : v.x; const hy = target ? target.y : v.y; if (target) v.hoverTarget = { x: target.x, y: target.y, width: target.width, height: target.height }; try { this.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true, view: window, clientX: hx, clientY: hy })); this.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false, cancelable: true, view: window, clientX: hx, clientY: hy })); } catch (e) {} } return v; }";

export const GEMINI_BRIDGE_AUTH_DEFAULTS = Object.freeze({
  bootWaitMs: 12000,
  ticketWaitMs: 15000,
  bindWaitMs: 8000,
  retryClickWaitMs: 2500,
  hoverWaitMs: 80,
  sendReadyWaitMs: 2000,
});

async function probeEditorReady(cdp, sessionId, root) {
  const candidates = findEditorNodesInDomTree(root);
  for (const node of candidates.slice(0, 6)) {
    try {
      const obj = await resolveNodeObjectId(cdp, sessionId, node);
      if (!obj) continue;
      const rect = await callRectFunction(cdp, sessionId, obj.objectId, EDITOR_RECT_FN);
      if (rect && Number(rect.width) > 0 && Number(rect.height) > 0) return true;
    } catch {}
  }
  if (candidates.length === 0) {
    try {
      const res = await cdp.send(
        "Runtime.evaluate",
        {
          expression: EDITOR_PAGE_PROBE_EXPR,
          returnByValue: true,
          awaitPromise: false,
        },
        sessionId,
        3000
      );
      const value = res?.result?.value;
      if (value && value.__geminiEditorProbe === true) {
        return value.ready === true && Number(value.width) > 0 && Number(value.height) > 0;
      }
    } catch {}
  }
  return false;
}

async function probeButtonRect(cdp, sessionId, button, wait, hoverWaitMs) {
  let obj = null;
  try {
    obj = await resolveNodeObjectId(cdp, sessionId, button);
  } catch {
    return null;
  }
  if (!obj) return null;
  let rect = null;
  try {
    rect = await callRectFunction(cdp, sessionId, obj.objectId, BUTTON_RECT_FN);
  } catch {
    return null;
  }
  if (!isValidButtonRect(rect)) {
    try {
      await cdp.send("DOM.scrollIntoViewIfNeeded", obj.resolveParams, sessionId);
    } catch {}
    const hover = rect && rect.hoverTarget ? rect.hoverTarget : null;
    const hx = hover ? Number(hover.x) : Number(rect?.x);
    const hy = hover ? Number(hover.y) : Number(rect?.y);
    if (
      Number.isFinite(hx) &&
      Number.isFinite(hy) &&
      (hover ||
        (Number(rect?.width) > 0 && Number(rect?.height) > 0) ||
        Number.isFinite(Number(rect?.x)))
    ) {
      try {
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: hx, y: hy }, sessionId);
      } catch {}
    }
    await wait(hoverWaitMs);
  }
  return { ...obj, rect };
}

async function waitForActivateReady(
  cdp,
  sessionId,
  { deadline, maxAttempts, options, wait, pollMs, hoverWaitMs }
) {
  let sawButton = false;
  let sawEditor = false;
  let attempts = 0;
  while (attempts < maxAttempts) {
    attempts += 1;
    const doc = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }, sessionId);
    const root = doc?.root ?? doc;
    const button = findActivateButtonInDomTree(root);
    if (button) {
      sawButton = true;
      if (nodeAttribute(button, "data-activated") === "true") {
        return { status: "activated" };
      }
      if (options.dryRun === true) {
        return { status: "dryRun" };
      }
      const editorReady = await probeEditorReady(cdp, sessionId, root);
      if (editorReady) {
        sawEditor = true;
        const buttonInfo = await probeButtonRect(cdp, sessionId, button, wait, hoverWaitMs);
        if (buttonInfo && isValidButtonRect(buttonInfo.rect)) {
          return { status: "ready", button, rect: buttonInfo.rect };
        }
      }
    }
    if (Date.now() >= deadline) break;
    await wait(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }
  if (!sawButton) return { status: "missing" };
  if (!sawEditor) return { status: "editor_timeout" };
  return { status: "button_not_ready" };
}

async function clickActivateButton(cdp, sessionId, rect, wait, hoverWaitMs) {
  if (!isValidButtonRect(rect)) return false;
  try {
    await cdp.send("Page.bringToFront", {}, sessionId);
  } catch {}
  const x = Number(rect.x);
  const y = Number(rect.y);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sessionId);
  await wait(hoverWaitMs);
  await cdp.send(
    "Input.dispatchMouseEvent",
    { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 },
    sessionId
  );
  await cdp.send(
    "Input.dispatchMouseEvent",
    { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 },
    sessionId
  );
  return true;
}

async function evaluateAuthContinue(cdp, sessionId, flowOptions, timeoutMs) {
  const flowRes = await cdp.send(
    "Runtime.evaluate",
    {
      expression: `(${AUTH_CONTINUE_FN_SRC})(${JSON.stringify(flowOptions)})`,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    },
    sessionId,
    timeoutMs
  );
  if (flowRes?.exceptionDetails) {
    const desc =
      flowRes.exceptionDetails.exception?.description ||
      flowRes.exceptionDetails.text ||
      "bridge_auth_eval_failed";
    throw new Error(desc);
  }
  const value = flowRes?.result?.value;
  if (!value || typeof value !== "object") {
    throw new Error("bridge_auth_result_missing");
  }
  return value;
}

/**
 * Clicks the Gemini-Bridge activate connector through raw CDP DOM traversal
 * (`DOM.getDocument({ depth: -1, pierce: true })` reaches CLOSED shadow roots
 * where page JS `el.shadowRoot` is null) and a trusted `Input.dispatchMouseEvent`
 * click. Afterwards the in-page ticket/send/bind flow is polled via
 * `Runtime.evaluate`. Throws on CDP transport/unsupported errors so callers can
 * fall back to the legacy JS script (used by mock/older environments).
 */
export async function authorizeBridgeViaCdp(cdp, targetId, opts = {}) {
  const options = opts && typeof opts === "object" ? opts : {};
  const readMs = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  const bootWaitMs = readMs(options.bootWaitMs, GEMINI_BRIDGE_AUTH_DEFAULTS.bootWaitMs);
  const ticketWaitMs = readMs(options.ticketWaitMs, GEMINI_BRIDGE_AUTH_DEFAULTS.ticketWaitMs);
  const bindWaitMs = readMs(options.bindWaitMs, GEMINI_BRIDGE_AUTH_DEFAULTS.bindWaitMs);
  const retryClickWaitMs = readMs(
    options.retryClickWaitMs ?? options.firstClickWaitMs,
    GEMINI_BRIDGE_AUTH_DEFAULTS.retryClickWaitMs
  );
  const hoverWaitMs = readMs(options.hoverWaitMs, GEMINI_BRIDGE_AUTH_DEFAULTS.hoverWaitMs);
  const sendReadyWaitMs = readMs(
    options.sendReadyWaitMs,
    GEMINI_BRIDGE_AUTH_DEFAULTS.sendReadyWaitMs
  );
  const retryBootWaitMs = readMs(options.retryBootWaitMs, 3000);
  const pollRaw = Number(options.pollMs);
  const pollMs =
    Number.isFinite(pollRaw) && pollRaw > 0 ? Math.min(1000, Math.max(1, pollRaw)) : 120;
  const wait =
    typeof options.sleep === "function"
      ? options.sleep
      : (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  let sessionId = null;
  try {
    const attached = await cdp.send("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    sessionId = attached && attached.sessionId ? attached.sessionId : null;
    if (!sessionId) throw new Error("bridge_auth_attach_failed");

    try {
      await cdp.send("Page.bringToFront", {}, sessionId);
    } catch {}
    await cdp.send("DOM.enable", {}, sessionId);

    const bootDeadline = Date.now() + bootWaitMs;
    const bootMaxAttempts = Math.max(
      1,
      Math.ceil(Math.max(1, bootWaitMs) / Math.max(1, pollMs)) + 8
    );
    const first = await waitForActivateReady(cdp, sessionId, {
      deadline: bootDeadline,
      maxAttempts: bootMaxAttempts,
      options,
      wait,
      pollMs,
      hoverWaitMs,
    });
    if (first.status === "missing") {
      return { ok: true, skipped: true, reason: "bridge_button_not_found" };
    }
    if (first.status === "activated") {
      return { ok: true, alreadyActivated: true, skipped: true };
    }
    if (first.status === "dryRun") {
      return { ok: true, dryRun: true, foundButton: true, alreadyActivated: false };
    }
    if (first.status !== "ready") {
      return {
        ok: false,
        reason: first.status,
        clicked: 0,
        ticketFound: false,
        retries: 0,
      };
    }

    const firstClicked = await clickActivateButton(
      cdp,
      sessionId,
      first.rect,
      wait,
      hoverWaitMs
    );
    if (!firstClicked) {
      return {
        ok: false,
        reason: "bridge_button_click_failed",
        clicked: 0,
        ticketFound: false,
        retries: 0,
      };
    }

    const effectiveRetryAfterMs =
      retryClickWaitMs <= 0
        ? 0
        : retryClickWaitMs >= ticketWaitMs
        ? Math.max(1, Math.floor(ticketWaitMs / 2))
        : retryClickWaitMs;
    const flowTimeout = (retryAfterMs) =>
      Math.max(
        5000,
        ticketWaitMs + bindWaitMs + sendReadyWaitMs + retryAfterMs + 5000
      );

    let value = await evaluateAuthContinue(
      cdp,
      sessionId,
      {
        ticketWaitMs,
        bindWaitMs,
        pollMs,
        retryAfterMs: effectiveRetryAfterMs,
        sendReadyWaitMs,
      },
      flowTimeout(effectiveRetryAfterMs)
    );

    const retryableFirstFailure =
      value &&
      value.ok === false &&
      value.ticketFound !== true &&
      (value.retryable === true ||
        value.reason === "click_not_registered" ||
        value.reason === "ticket_timeout");
    if (retryableFirstFailure) {
      // The extension panel often mounts after the first click and swallows
      // it. Re-query the latest nodeId + coordinates and click once more.
      const retryWait = Math.max(0, Math.min(bootWaitMs, retryBootWaitMs));
      const retryDeadline = Date.now() + retryWait;
      const retryMaxAttempts = Math.max(
        1,
        Math.ceil(Math.max(1, retryWait) / Math.max(1, pollMs)) + 5
      );
      const second = await waitForActivateReady(cdp, sessionId, {
        deadline: retryDeadline,
        maxAttempts: retryMaxAttempts,
        options,
        wait,
        pollMs,
        hoverWaitMs,
      });
      if (second.status === "activated") {
        return {
          ok: true,
          activated: true,
          sent: false,
          clicked: 1,
          retries: 0,
        };
      }
      if (second.status !== "ready") {
        return {
          ok: false,
          reason:
            second.status === "missing"
              ? "bridge_button_not_found_after_retry"
              : second.status,
          clicked: 1,
          ticketFound: false,
          retries: 0,
        };
      }
      const secondClicked = await clickActivateButton(
        cdp,
        sessionId,
        second.rect,
        wait,
        hoverWaitMs
      );
      if (!secondClicked) {
        return {
          ok: false,
          reason: "bridge_button_click_failed",
          clicked: 1,
          ticketFound: false,
          retries: 0,
        };
      }
      value = await evaluateAuthContinue(
        cdp,
        sessionId,
        {
          ticketWaitMs,
          bindWaitMs,
          pollMs,
          retryAfterMs: 0,
          sendReadyWaitMs,
        },
        flowTimeout(0)
      );
      if (value.ok === false) {
        return {
          ...value,
          ok: false,
          reason: String(value.reason || "authorize_failed"),
          clicked: 2,
          ticketFound: value.ticketFound === true,
          retries: 1,
        };
      }
      return {
        ...value,
        clicked: 2,
        ticketFound: value.ticketFound === true,
        retries: 1,
      };
    }

    if (value.ok === false) {
      return {
        ...value,
        ok: false,
        reason: String(value.reason || "authorize_failed"),
        clicked: 1,
        ticketFound: value.ticketFound === true,
        retries: 0,
      };
    }
    return {
      ...value,
      clicked: 1,
      ticketFound: value.ticketFound === true,
      retries: 0,
    };
  } finally {
    if (sessionId) {
      try {
        await cdp.send("Target.detachFromTarget", { sessionId }, undefined, 3000);
      } catch {}
    }
  }
}

export function readScript(filePath) {
  return fs.readFileSync(filePath, "utf8").trim().replace(/;+\s*$/, "");
}

function resolveChromeActivePortPath() {
  if (process.env.CHROME_DEVTOOLS_ACTIVE_PORT) {
    return process.env.CHROME_DEVTOOLS_ACTIVE_PORT;
  }
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "Google", "Chrome", "User Data", "DevToolsActivePort");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome", "DevToolsActivePort");
  }
  return path.join(os.homedir(), ".config", "google-chrome", "DevToolsActivePort");
}

function getChromeWsUrl() {
  if (process.env.CHROME_WS_URL) return process.env.CHROME_WS_URL;
  const portFile = resolveChromeActivePortPath();
  if (!fs.existsSync(portFile)) {
    throw new Error(
      `Chrome DevToolsActivePort not found at ${portFile}. Enable remote debugging (chrome://inspect/#remote-debugging) or set CHROME_WS_URL.`
    );
  }
  const lines = fs
    .readFileSync(portFile, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) {
    throw new Error(`Invalid DevToolsActivePort file at ${portFile}.`);
  }
  const wsPath = lines[1].startsWith("/") ? lines[1] : `/${lines[1]}`;
  return `ws://127.0.0.1:${lines[0]}${wsPath}`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Extract permanent Gemini chat id from `/app/<chatId>` (supports `/u/0/app/<chatId>`). */
export function extractGeminiChatId(url) {
  const match = String(url || "").match(/\/app\/([a-zA-Z0-9_-]+)/);
  return match ? match[1] : null;
}

/** Extract the Gemini account index from `/u/<n>/app`; defaults to 0. */
export function extractGeminiAccountIndex(url) {
  const raw = String(url || "").trim();
  if (!raw) return 0;
  let pathname = raw.split(/[?#]/)[0];
  try {
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) pathname = new URL(raw).pathname;
  } catch {}
  const match = pathname.match(/\/u\/(\d+)(?=\/(?:app(?:\/|$)|$)|$)/i);
  if (!match) return 0;
  const index = Number(match[1]);
  return Number.isSafeInteger(index) && index >= 0 ? index : 0;
}

/** Build a fresh Gemini app URL for the requested account index. */
export function buildGeminiAppUrl(accountIndex) {
  const index = Number(accountIndex);
  if (!Number.isFinite(index) || index <= 0) return "https://gemini.google.com/app";
  return `https://gemini.google.com/u/${Math.trunc(index)}/app`;
}

function parseQuotaPercent(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Pure account-health evaluator. Usability is checked first so an expired
 * account that still reports a healthy quota is never recommended.
 *
 * Both the five-hour pool (quotaPercent) and the weekly pool
 * (weeklyPercent), when reported, must meet the configured threshold.
 * A numeric quotaPercent is authoritative: the status script's fixed
 * lowQuota flag (legacy <= 15%) must not override minQuotaPercent.
 */
export function evaluateAccountHealth(status, { minQuotaPercent = 5 } = {}) {
  const src = status && typeof status === "object" ? status : {};
  const quotaPercent = parseQuotaPercent(src.quotaPercent);
  const weeklyPercent = parseQuotaPercent(src.weeklyPercent);
  const usable = src.usable !== false;
  const shape = (quotaOk, reason) => {
    const out = { usable, quotaOk, quotaPercent };
    if (weeklyPercent !== null) {
      const pools = [quotaPercent, weeklyPercent].filter((v) => v !== null);
      out.weeklyPercent = weeklyPercent;
      out.effectiveQuotaPercent = pools.length ? Math.min(...pools) : null;
    }
    out.reason = reason;
    return out;
  };
  if (!usable) {
    const authReason =
      typeof src.authReason === "string" && src.authReason.trim()
        ? src.authReason.trim()
        : "account_error";
    return shape(false, authReason);
  }
  const thresholdNumber = Number(minQuotaPercent);
  const threshold =
    Number.isFinite(thresholdNumber) && thresholdNumber >= 0 ? thresholdNumber : 5;
  const weeklyOk = weeklyPercent === null || weeklyPercent >= threshold;
  const quotaOk =
    quotaPercent !== null
      ? quotaPercent >= threshold && weeklyOk
      : src.lowQuota !== true && weeklyOk;
  return shape(quotaOk, quotaOk ? null : "low_quota");
}

function trimText(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

function collectGeminiAccountCandidates(source) {
  if (source === undefined || source === null) return [];
  const items = Array.isArray(source) ? source : [source];
  const out = [];
  for (const item of items) {
    if (item === undefined || item === null) continue;
    let accountIndex = null;
    let targetId = "";
    let url = "";
    if (typeof item === "object") {
      url = trimText(item.url);
      targetId = trimText(item.targetId || item.tabId);
      if (item.accountIndex !== undefined && item.accountIndex !== null) {
        accountIndex = Number(item.accountIndex);
      } else if (item.index !== undefined && item.index !== null) {
        accountIndex = Number(item.index);
      } else if (url) {
        accountIndex = extractGeminiAccountIndex(url);
      } else if (
        item.id !== undefined &&
        item.id !== null &&
        /^\d+$/.test(String(item.id).trim())
      ) {
        accountIndex = Number(String(item.id).trim());
      }
    } else {
      const value = String(item).trim();
      if (/^\d+$/.test(value)) accountIndex = Number(value);
      else if (value) accountIndex = extractGeminiAccountIndex(value);
    }
    if (!Number.isSafeInteger(accountIndex) || accountIndex < 0) continue;
    out.push({ accountIndex, targetId, url });
  }
  return out;
}

function toIdSet(value) {
  if (!value) return new Set();
  if (value instanceof Set) return new Set(Array.from(value).map((item) => String(item)));
  if (Array.isArray(value)) return new Set(value.map((item) => String(item)));
  return new Set([String(value)]);
}

function leaseIsExpired(lease, nowMs = Date.now()) {
  if (!lease || lease.expiresAt === undefined || lease.expiresAt === null) {
    return false;
  }
  const expires = Date.parse(String(lease.expiresAt));
  if (!Number.isFinite(expires)) return true;
  return expires <= nowMs;
}

function leaseTargetsGeminiTab(lease, tab, chatId) {
  if (!lease || typeof lease !== "object") return false;
  const targetId = trimText(tab && tab.targetId);
  const resourceKey = trimText(lease.resourceKey);
  const leaseTarget = trimText(lease.targetId);
  const leaseSession = trimText(lease.sessionId);
  if (
    targetId &&
    (leaseTarget === targetId ||
      resourceKey === `gemini-web:tab:${targetId}` ||
      resourceKey === `tab:${targetId}` ||
      resourceKey === targetId)
  ) {
    return true;
  }
  if (
    chatId &&
    (leaseSession === chatId ||
      resourceKey === `gemini-web:chat:${chatId}` ||
      resourceKey === `chat:${chatId}` ||
      resourceKey === chatId)
  ) {
    return true;
  }
  return false;
}

function leaseBlocksGeminiTab(lease, tab, chatId, owner, options = {}) {
  if (!leaseTargetsGeminiTab(lease, tab, chatId)) return false;
  if (leaseIsExpired(lease)) return false;
  const leaseOwner = trimText(lease.conversationId);
  if (!leaseOwner) return false;
  if (leaseOwner !== owner) return true;
  if (!options || options.includeOwnActiveJobs !== true) return false;
  return Boolean(trimText(lease.jobKey));
}

function geminiPickSuccess(target, sessionId) {
  const chatId = extractGeminiChatId(target.url) || trimText(sessionId) || null;
  return {
    ok: true,
    target,
    targetId: target.targetId,
    sessionId: chatId,
    url: target.url || "",
    title: target.title || "",
  };
}

function geminiPickFailure(reason, extra = {}) {
  return { ok: false, reason, code: reason, ...extra };
}

/**
 * Pure Gemini target picker (no filesystem / CDP side effects).
 *
 * opts:
 *   - targetId / urlContains: explicit override (wins when present)
 *   - sessionId: match `/app/<chatId>`
 *   - newChat: true -> returns `new_chat_required` (caller must open a new tab)
 *   - conversationId / ownerConversationId / owner: current supervisor id
 *   - leases / activeLeases: active lease records (from commander-leases)
 *   - occupiedTargetIds / occupiedSessionIds / occupied: extra busy resources
 *   - isLeasedByOther(resourceKey, owner): optional lease predicate
 *
 * Default selection skips tabs/chatIds actively leased by ANOTHER
 * conversationId OR by the caller's own active jobKey lease, and prefers a
 * free Gemini tab. When every existing tab is busy it returns
 * `{ ok: false, reason: "no_free_gemini_tab" }`. Explicit targetId /
 * urlContains / sessionId keeps the flexible switch / continue behavior for
 * the caller's own leased sessions.
 */
export function pickGeminiTarget(tabs, opts = {}) {
  const list = (Array.isArray(tabs) ? tabs : []).filter(
    (tab) => tab && typeof tab === "object"
  );
  const options = opts && typeof opts === "object" ? opts : {};
  const explicitTargetId = trimText(options.targetId);
  const urlContains = trimText(options.urlContains);
  const sessionId = trimText(options.sessionId);
  const owner = trimText(
    options.conversationId ?? options.ownerConversationId ?? options.owner ?? ""
  );
  const leases = Array.isArray(options.leases)
    ? options.leases
    : Array.isArray(options.activeLeases)
    ? options.activeLeases
    : [];
  const extraOccupied = Array.isArray(options.occupied)
    ? options.occupied
    : options.occupied && typeof options.occupied === "object"
    ? [options.occupied]
    : [];
  const occupiedTargets = toIdSet(options.occupiedTargetIds);
  const occupiedSessions = toIdSet(options.occupiedSessionIds);
  const isBlocked = (tab, chatId, blockOptions = {}) => {
    const includeOwnActiveJobs = blockOptions.includeOwnActiveJobs === true;
    const targetId = trimText(tab.targetId);
    if (targetId && occupiedTargets.has(targetId)) return true;
    if (chatId && occupiedSessions.has(chatId)) return true;
    for (const item of extraOccupied) {
      if (typeof item === "string") {
        if (item === targetId || (chatId && item === chatId)) return true;
      } else if (
        leaseBlocksGeminiTab(item, tab, chatId, owner, { includeOwnActiveJobs })
      ) {
        return true;
      }
    }
    if (typeof options.isLeasedByOther === "function") {
      try {
        if (targetId && options.isLeasedByOther(`gemini-web:tab:${targetId}`, owner)) {
          return true;
        }
        if (chatId && options.isLeasedByOther(`gemini-web:chat:${chatId}`, owner)) {
          return true;
        }
      } catch {}
    }
    for (const lease of leases) {
      if (leaseBlocksGeminiTab(lease, tab, chatId, owner, { includeOwnActiveJobs })) {
        return true;
      }
    }
    return false;
  };

  if (options.newChat === true) {
    return geminiPickFailure("new_chat_required", { newChat: true, needsNewTab: true });
  }

  if (explicitTargetId) {
    const exact = list.find((tab) => trimText(tab.targetId) === explicitTargetId);
    if (!exact) {
      return geminiPickFailure("target_not_found", {
        targetId: explicitTargetId,
        needsNewTab: false,
      });
    }
    return geminiPickSuccess(exact, extractGeminiChatId(exact.url) || sessionId || null);
  }

  if (urlContains) {
    const matched = list.find(
      (tab) =>
        trimText(tab.url).includes(urlContains) || trimText(tab.title).includes(urlContains)
    );
    if (!matched) {
      return geminiPickFailure("no_matching_tab", {
        urlContains,
        needsNewTab: false,
      });
    }
    return geminiPickSuccess(matched, extractGeminiChatId(matched.url) || sessionId || null);
  }

  if (sessionId) {
    const sessionBlocked =
      occupiedSessions.has(sessionId) ||
      extraOccupied.some((item) =>
        typeof item === "string"
          ? item === sessionId
          : leaseBlocksGeminiTab(item, { targetId: "" }, sessionId, owner)
      ) ||
      (typeof options.isLeasedByOther === "function" &&
        Boolean(
          (() => {
            try {
              return options.isLeasedByOther(`gemini-web:chat:${sessionId}`, owner);
            } catch {
              return false;
            }
          })()
        )) ||
      leases.some((lease) =>
        leaseBlocksGeminiTab(lease, { targetId: "" }, sessionId, owner)
      );
    if (sessionBlocked) {
      return geminiPickFailure("no_free_gemini_tab", {
        sessionId,
        total: list.length,
        busy: true,
      });
    }
    const matches = list.filter((tab) => extractGeminiChatId(tab.url) === sessionId);
    if (!matches.length) {
      return geminiPickFailure("session_not_open", {
        sessionId,
        needsNewTab: true,
        openUrl: `https://gemini.google.com/app/${sessionId}`,
      });
    }
    const free = matches.filter((tab) => !isBlocked(tab, sessionId));
    if (!free.length) {
      return geminiPickFailure("no_free_gemini_tab", {
        sessionId,
        total: list.length,
        busy: true,
      });
    }
    return geminiPickSuccess(free[0], sessionId);
  }

  const free = list.filter(
    (tab) =>
      !isBlocked(tab, extractGeminiChatId(tab.url), {
        includeOwnActiveJobs: true,
      })
  );
  if (!free.length) {
    return geminiPickFailure("no_free_gemini_tab", {
      total: list.length,
      busy: list.length > 0,
    });
  }
  const picked =
    free.find((tab) => trimText(tab.title).includes("桥接")) ||
    free.find((tab) => Boolean(extractGeminiChatId(tab.url))) ||
    free.find((tab) => /\/app(?:\/|$|[?#])/.test(trimText(tab.url))) ||
    free[0];
  return geminiPickSuccess(picked, extractGeminiChatId(picked.url));
}

function makeTargetError(reason, message, extra = {}) {
  const err = new Error(message || reason);
  err.reason = reason;
  err.code = reason;
  Object.assign(err, extra);
  return err;
}

const GEMINI_APP_URL = "https://gemini.google.com/app";
const GEMINI_EDITOR_READY_EXPR =
  '(() => { const tb = document.querySelector(\'rich-textarea [contenteditable="true"], [aria-label*="输入提示"], [aria-label*="Enter a prompt"]\'); const r = tb ? tb.getBoundingClientRect() : null; const visible = !!(r && r.width > 0 && r.height > 0); return { ready: !!tb, visible, readyState: String(document.readyState || ""), href: String(location.href || ""), title: String(document.title || "") }; })()';

export function createGeminiWebAdapter(scriptsDir, deps = {}) {
  const statusScriptPath = path.join(scriptsDir, "check_gemini_status.js");
  const sendScriptPath = path.join(scriptsDir, "send_gemini_prompt.js");
  const authScriptPath = path.join(scriptsDir, "authorize_gemini_bridge.js");
  const Cdp = deps.CdpClient || CdpClient;
  const cdp = deps.cdp || new Cdp(() => getChromeWsUrl());
  const evaluate = deps.evalInTarget || evalInTarget;
  const read = deps.readScript || readScript;
  const wait = deps.sleep || sleep;
  const editorReadyTimeoutMs = (() => {
    const raw = Number(deps.editorReadyTimeoutMs);
    return Number.isFinite(raw) && raw > 0 ? raw : 20000;
  })();
  const loadConfigDep = typeof deps.loadConfig === "function" ? deps.loadConfig : loadConfig;
  const cdpAuthorize =
    typeof deps.authorizeBridgeViaCdp === "function"
      ? deps.authorizeBridgeViaCdp
      : authorizeBridgeViaCdp;

  function summarizeBridgeAuth(authRes, warning) {
    const src = authRes && typeof authRes === "object" ? authRes : {};
    const out = {};
    const hasSuccessSignal =
      src.activated === true ||
      src.sent === true ||
      src.alreadyActivated === true ||
      src.skipped === true;
    const explicitFailure =
      src.ok === false ||
      ((Boolean(warning) || Boolean(src.reason)) && !hasSuccessSignal && src.ok !== true);
    if (explicitFailure) {
      out.ok = false;
      const reason = String(src.reason || warning || "authorize_failed")
        .split(":")[0]
        .trim()
        .slice(0, 160);
      if (reason) out.reason = reason;
      if (src.clicked !== undefined && Number.isFinite(Number(src.clicked))) {
        out.clicked = Number(src.clicked);
      }
      if (src.ticketFound !== undefined) out.ticketFound = Boolean(src.ticketFound);
      if (src.retries !== undefined && Number.isFinite(Number(src.retries))) {
        out.retries = Number(src.retries);
      }
    }
    if (src.activated === true) out.activated = true;
    if (src.alreadyActivated === true) out.alreadyActivated = true;
    if (src.skipped === true) out.skipped = true;
    if (src.sent === true) out.sent = true;
    if (src.warning) out.warning = String(src.warning).slice(0, 200);
    const warn =
      warning ||
      (src.ok === false && !out.warning ? String(src.reason || "authorize_failed") : "");
    if (warn) out.warning = String(warn).slice(0, 200);
    return out;
  }

  function leaseOwnerOf(args = {}) {
    return trimText(
      args.conversationId ||
        args.ownerConversationId ||
        process.env.ANTIGRAVITY_CONVERSATION_ID ||
        ""
    );
  }

  function safeActiveLeases() {
    try {
      return listActiveLeases();
    } catch {
      return [];
    }
  }

  async function listTabs() {
    const result = await cdp.send("Target.getTargets");
    const infos = Array.isArray(result?.targetInfos) ? result.targetInfos : [];
    return infos
      .filter((t) => t.type === "page" && typeof t.url === "string" && t.url.includes("gemini.google.com"))
      .map((t) => ({ targetId: t.targetId, title: t.title || "", url: t.url }));
  }

  async function waitForEditorReady(targetId, fallbackUrl = "", timeoutMs = 20000, { settleMs = 1200 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let lastUrl = fallbackUrl;
    let lastTitle = "";
    while (Date.now() < deadline) {
      try {
        const info = await evaluate(cdp, targetId, GEMINI_EDITOR_READY_EXPR, 4000);
        if (info && typeof info === "object") {
          if (info.href) lastUrl = String(info.href);
          if (info.title) lastTitle = String(info.title);
          const docComplete = info.readyState === undefined || info.readyState === "complete";
          const editorVisible = info.visible === undefined || info.visible === true;
          if (info.ready && docComplete && editorVisible && String(lastUrl).includes("gemini.google.com")) {
            // Let Gemini's SPA streaming listener and Bridge extension finish attaching
            // before filling and sending on freshly opened tabs.
            if (settleMs > 0) await wait(settleMs);
            return { targetId, url: lastUrl, title: lastTitle };
          }
        }
      } catch {}
      await wait(250);
    }
    throw makeTargetError(
      "gemini_editor_not_ready",
      `Gemini tab targetId=${targetId} did not become fully loaded and editor-ready within ${timeoutMs}ms.`,
      { targetId }
    );
  }

  async function openTarget(url) {
    const created = await cdp.send("Target.createTarget", { url });
    const targetId = created && created.targetId ? String(created.targetId) : "";
    if (!targetId) {
      throw makeTargetError(
        "target_create_failed",
        `Target.createTarget did not return a targetId for ${url}.`
      );
    }
    await wait(250);
    try {
      const ready = await waitForEditorReady(targetId, url, editorReadyTimeoutMs, {
        settleMs: 1200,
      });
      return { targetId, url: ready.url || url, title: ready.title || "" };
    } catch (err) {
      await closeTemporaryTarget(targetId);
      throw err;
    }
  }

  async function probeTargetStatus(target, { includeQuota = true, minQuotaPercent } = {}) {
    const fnSrc = read(statusScriptPath);
    const options = { includeQuota };
    if (minQuotaPercent !== undefined) options.minQuotaPercent = minQuotaPercent;
    const data = await evaluate(
      cdp,
      target.targetId,
      `(${fnSrc})(${JSON.stringify(options)})`,
      12000
    );
    const status = data && typeof data === "object" ? data : {};
    const sessionId =
      status.sessionId ||
      extractGeminiChatId(status.url) ||
      extractGeminiChatId(target.url) ||
      null;
    return { worker: "gemini-web", targetId: target.targetId, ...status, sessionId };
  }

  async function closeTemporaryTarget(targetId) {
    if (!targetId) return false;
    try {
      await cdp.send("Target.closeTarget", { targetId });
      return true;
    } catch {
      return false;
    }
  }

  async function createRawTarget(url) {
    const created = await cdp.send("Target.createTarget", { url });
    const targetId = created && created.targetId ? String(created.targetId) : "";
    if (!targetId) {
      throw makeTargetError(
        "target_create_failed",
        `Target.createTarget did not return a targetId for ${url}.`
      );
    }
    await wait(250);
    return { targetId, url, title: "" };
  }

  async function openNewAccountTarget(url) {
    const created = await cdp.send("Target.createTarget", { url });
    const targetId = created && created.targetId ? String(created.targetId) : "";
    if (!targetId) {
      throw makeTargetError(
        "target_create_failed",
        `Target.createTarget did not return a targetId for ${url}.`
      );
    }
    await wait(250);
    try {
      const ready = await waitForEditorReady(targetId, url, editorReadyTimeoutMs, {
        settleMs: 1200,
      });
      return { targetId, url: ready.url || url, title: ready.title || "" };
    } catch (err) {
      await closeTemporaryTarget(targetId);
      throw err;
    }
  }

  async function maybeSwitchGeminiAccount({ args, cfg, target }) {
    if (args.dryRun === true || args.disableAccountSwitch === true) {
      return { action: "continue" };
    }
    let tabs = [];
    try {
      tabs = await listTabs();
    } catch {
      tabs = [];
    }
    const geminiCfg =
      cfg && cfg.workers && cfg.workers.geminiWeb && typeof cfg.workers.geminiWeb === "object"
        ? cfg.workers.geminiWeb
        : {};
    const explicitCandidateSource =
      args.candidateAccounts !== undefined
        ? args.candidateAccounts
        : geminiCfg.candidateAccounts;
    const accountSource =
      args.accounts !== undefined ? args.accounts : geminiCfg.accounts;
    const explicitCandidates = collectGeminiAccountCandidates(explicitCandidateSource);
    const configuredAccounts = collectGeminiAccountCandidates(accountSource);
    const tabsById = new Map(tabs.map((tab) => [tab.targetId, tab]));
    const tabsByIndex = new Map();
    for (const tab of tabs) {
      const index = extractGeminiAccountIndex(tab.url);
      if (!tabsByIndex.has(index)) tabsByIndex.set(index, []);
      tabsByIndex.get(index).push(tab);
    }
    const multiAccountTabsExist = tabsByIndex.size > 1;
    const hasSwitchOption =
      args.candidateAccounts !== undefined ||
      args.accounts !== undefined ||
      Object.prototype.hasOwnProperty.call(args, "disableAccountSwitch") ||
      Object.prototype.hasOwnProperty.call(args, "minQuotaPercent") ||
      Object.prototype.hasOwnProperty.call(args, "autoSwitchAccount");
    const shouldCheck =
      hasSwitchOption ||
      explicitCandidates.length > 0 ||
      configuredAccounts.length > 0 ||
      multiAccountTabsExist;
    if (!shouldCheck) {
      return { action: "continue" };
    }

    const thresholdSource =
      args.minQuotaPercent !== undefined ? args.minQuotaPercent : geminiCfg.minQuotaPercent;
    const rawThreshold = Number(thresholdSource);
    const minQuotaPercent =
      thresholdSource !== undefined &&
      thresholdSource !== null &&
      Number.isFinite(rawThreshold) &&
      rawThreshold >= 0
        ? rawThreshold
        : 5;

    let currentStatus = null;
    try {
      currentStatus = await probeTargetStatus(target, { includeQuota: true, minQuotaPercent });
    } catch (err) {
      currentStatus = {
        usable: false,
        authReason: "account_error",
        quotaPercent: null,
        error: String(err?.message || err),
      };
    }
    const currentHealth = evaluateAccountHealth(currentStatus, { minQuotaPercent });
    const rawStatusIndex =
      currentStatus &&
      currentStatus.accountIndex !== undefined &&
      currentStatus.accountIndex !== null &&
      currentStatus.accountIndex !== ""
        ? Number(currentStatus.accountIndex)
        : Number.NaN;
    const statusIndex = rawStatusIndex;
    const currentIndex =
      Number.isSafeInteger(statusIndex) && statusIndex >= 0
        ? statusIndex
        : extractGeminiAccountIndex(
            (currentStatus && currentStatus.url) || target.url || ""
          );
    if (currentHealth.usable && currentHealth.quotaOk) {
      return { action: "continue", currentHealth, currentIndex };
    }

    const baseCandidates = [
      ...configuredAccounts,
      ...Array.from(tabsByIndex.keys()).map((accountIndex) => ({
        accountIndex,
        targetId: "",
        url: "",
      })),
    ];
    const candidateMap = new Map();
    for (const candidate of [...baseCandidates, ...explicitCandidates]) {
      if (candidate.accountIndex === currentIndex) continue;
      if (!candidateMap.has(candidate.accountIndex)) {
        candidateMap.set(candidate.accountIndex, { ...candidate });
      } else {
        const previous = candidateMap.get(candidate.accountIndex);
        if (!previous.targetId && candidate.targetId) previous.targetId = candidate.targetId;
        if (!previous.url && candidate.url) previous.url = candidate.url;
      }
    }
    const candidates = Array.from(candidateMap.values());
    const canOpenProbeTab =
      args.autoSwitchAccount !== false &&
      (explicitCandidates.length > 0 || multiAccountTabsExist);
    const findExistingTab = (candidate) => {
      if (candidate.targetId && tabsById.has(candidate.targetId)) {
        return tabsById.get(candidate.targetId);
      }
      if (candidate.url) {
        const byUrl = tabs.find((tab) => tab.url === candidate.url);
        if (byUrl) return byUrl;
      }
      return (tabsByIndex.get(candidate.accountIndex) || [])[0] || null;
    };

    const skippedAccounts = [];
    const healthy = [];
    for (let order = 0; order < candidates.length; order += 1) {
      const candidate = candidates[order];
      const accountIndex = candidate.accountIndex;
      let tab = findExistingTab(candidate);
      let tempTargetId = "";
      let tempCandidate = false;
      let status = null;
      try {
        if (!tab) {
          if (!canOpenProbeTab) {
            skippedAccounts.push({ accountIndex, reason: "not_open", quotaPercent: null });
            continue;
          }
          const candidateUrl = buildGeminiAppUrl(accountIndex);
          tab = await createRawTarget(candidateUrl);
          tempTargetId = tab.targetId;
          tempCandidate = true;
          try {
            const ready = await waitForEditorReady(tempTargetId, candidateUrl, 20000, {
              settleMs: 1200,
            });
            tab = {
              targetId: tempTargetId,
              url: ready.url || candidateUrl,
              title: ready.title || "",
            };
          } catch {
            await closeTemporaryTarget(tempTargetId);
            tempTargetId = "";
            skippedAccounts.push({
              accountIndex,
              reason: "editor_unavailable",
              quotaPercent: null,
            });
            continue;
          }
        }
        const maxProbeAttempts = tempCandidate ? 3 : 1;
        for (let attempt = 0; attempt < maxProbeAttempts; attempt += 1) {
          try {
            status = await probeTargetStatus(tab, { includeQuota: true, minQuotaPercent });
          } catch {
            status = null;
          }
          if (status) {
            const provisionalHealth = evaluateAccountHealth(status, { minQuotaPercent });
            if (
              provisionalHealth.usable ||
              provisionalHealth.reason !== "editor_unavailable"
            ) {
              break;
            }
          }
          if (attempt + 1 < maxProbeAttempts) await wait(150);
        }
        if (!status) {
          if (tempTargetId) await closeTemporaryTarget(tempTargetId);
          skippedAccounts.push({
            accountIndex,
            reason: tempCandidate ? "editor_unavailable" : "account_error",
            quotaPercent: null,
          });
          continue;
        }
        const health = evaluateAccountHealth(status, { minQuotaPercent });
        if (!health.usable || !health.quotaOk) {
          if (tempTargetId) await closeTemporaryTarget(tempTargetId);
          skippedAccounts.push({
            accountIndex,
            reason:
              health.reason || (health.usable ? "low_quota" : "account_error"),
            quotaPercent: health.quotaPercent,
          });
          continue;
        }
        healthy.push({
          accountIndex,
          order,
          health,
          tab,
          tempTargetId,
          candidateUrl: buildGeminiAppUrl(accountIndex),
        });
      } catch (err) {
        if (tempTargetId) await closeTemporaryTarget(tempTargetId);
        skippedAccounts.push({
          accountIndex,
          reason: tempCandidate ? "editor_unavailable" : "account_error",
          quotaPercent: null,
        });
      }
    }

    const effectiveQuota = (health) => {
      const effective = health && health.effectiveQuotaPercent;
      if (typeof effective === "number" && Number.isFinite(effective)) return effective;
      const quota = health && health.quotaPercent;
      return typeof quota === "number" && Number.isFinite(quota) ? quota : null;
    };
    healthy.sort((a, b) => {
      const aq = effectiveQuota(a.health);
      const bq = effectiveQuota(b.health);
      const av = aq === null ? -Infinity : aq;
      const bv = bq === null ? -Infinity : bq;
      if (av !== bv) return bv - av;
      return a.order - b.order;
    });
    const toRecommendation = (item) => ({
      accountIndex: item.accountIndex,
      quotaPercent: item.health.quotaPercent,
      usable: true,
      reason: null,
      ...(item.health.weeklyPercent !== undefined && item.health.weeklyPercent !== null
        ? {
            weeklyPercent: item.health.weeklyPercent,
            effectiveQuotaPercent: item.health.effectiveQuotaPercent,
          }
        : {}),
    });
    const failedOpenIndexes = new Set();
    let chosen = null;
    let chosenTarget = null;
    try {
      for (let i = 0; i < healthy.length; i += 1) {
        const item = healthy[i];
        try {
          let opened;
          if (item.tempTargetId) {
            try {
              const ready = await waitForEditorReady(
                item.tempTargetId,
                item.candidateUrl,
                20000,
                { settleMs: 1200 }
              );
              opened = {
                targetId: item.tempTargetId,
                url: ready.url || item.candidateUrl,
                title: ready.title || "",
              };
            } catch (err) {
              await closeTemporaryTarget(item.tempTargetId);
              item.tempTargetId = "";
              throw err;
            }
          } else {
            opened = await openNewAccountTarget(item.candidateUrl);
          }
          chosen = item;
          chosenTarget = opened;
          break;
        } catch (err) {
          failedOpenIndexes.add(item.accountIndex);
          skippedAccounts.push({
            accountIndex: item.accountIndex,
            reason: "editor_unavailable",
            quotaPercent: item.health.quotaPercent,
          });
        }
      }
    } finally {
      // Close every healthy probe tab that was not selected so parallel
      // preflight checks do not accumulate background Gemini tabs.
      for (const item of healthy) {
        if (!item.tempTargetId) continue;
        if (chosen === item) continue;
        await closeTemporaryTarget(item.tempTargetId);
        item.tempTargetId = "";
      }
    }
    const recommendedAccounts = healthy
      .filter((item) => !failedOpenIndexes.has(item.accountIndex))
      .map(toRecommendation);
    if (chosen && chosenTarget) {
      return {
        action: "switched",
        target: chosenTarget,
        switchedAccount: {
          from: currentIndex,
          to: chosen.accountIndex,
          reason:
            currentHealth.reason ||
            (currentHealth.usable ? "low_quota" : "account_error"),
          fromQuota: currentHealth.quotaPercent,
          toQuota: chosen.health.quotaPercent,
        },
        recommendedAccounts,
        skippedAccounts,
      };
    }
    return {
      action: "unavailable",
      currentAccount: {
        accountIndex: currentIndex,
        usable: currentHealth.usable,
        authReason: currentHealth.usable ? null : currentHealth.reason,
        quotaPercent: currentHealth.quotaPercent,
        reason: currentHealth.reason,
        ...(currentStatus && currentStatus.error
          ? { error: currentStatus.error }
          : {}),
      },
      recommendedAccounts,
      skippedAccounts,
    };
  }

  async function resolveTarget(args = {}, { forSend = false } = {}) {
    const explicitSessionId = trimText(args.sessionId);
    const tabs = await listTabs();
    if (args.newChat === true) {
      const opened = await openTarget(GEMINI_APP_URL);
      return {
        target: opened,
        sessionId: extractGeminiChatId(opened.url),
        created: true,
        newChat: true,
      };
    }
    if (args.targetId) {
      const targetId = trimText(args.targetId);
      const exact = tabs.find((tab) => tab.targetId === targetId);
      if (exact) {
        const exactSessionId = extractGeminiChatId(exact.url);
        const mismatchedForSend =
          forSend &&
          explicitSessionId &&
          exactSessionId &&
          exactSessionId !== explicitSessionId;
        if (!mismatchedForSend) {
          return {
            target: exact,
            sessionId: exactSessionId || explicitSessionId || null,
            created: false,
          };
        }
      } else if (!explicitSessionId) {
        throw makeTargetError(
          "target_not_found",
          `Gemini tab targetId=${targetId} not found.`,
          { targetId }
        );
      }
    }
    if (args.urlContains) {
      const urlContains = trimText(args.urlContains);
      const matched = tabs.find(
        (tab) =>
          String(tab.url || "").includes(urlContains) ||
          String(tab.title || "").includes(urlContains)
      );
      if (matched) {
        const matchedSessionId = extractGeminiChatId(matched.url);
        const mismatchedForSend =
          forSend &&
          explicitSessionId &&
          matchedSessionId &&
          matchedSessionId !== explicitSessionId;
        if (!mismatchedForSend) {
          return {
            target: matched,
            sessionId: matchedSessionId || explicitSessionId || null,
            created: false,
          };
        }
      } else if (!explicitSessionId) {
        throw makeTargetError(
          "no_matching_tab",
          `No Gemini tab matching "${urlContains}" found.`,
          { urlContains }
        );
      }
    }
    const owner = leaseOwnerOf(args);
    const picked = pickGeminiTarget(tabs, {
      sessionId: explicitSessionId,
      conversationId: owner,
      leases: safeActiveLeases(),
      isLeasedByOther,
    });
    if (picked.ok) {
      return { target: picked.target, sessionId: picked.sessionId, created: false };
    }
    if (picked.reason === "session_not_open" && explicitSessionId) {
      const opened = await openTarget(`https://gemini.google.com/app/${explicitSessionId}`);
      return {
        target: opened,
        sessionId: explicitSessionId,
        created: true,
      };
    }
    if (
      picked.reason === "no_free_gemini_tab" &&
      args.autoOpenTab === true &&
      !explicitSessionId
    ) {
      const opened = await openTarget(GEMINI_APP_URL);
      return {
        target: opened,
        sessionId: extractGeminiChatId(opened.url),
        created: true,
      };
    }
    throw makeTargetError(
      picked.reason,
      picked.reason === "no_free_gemini_tab"
        ? "All open Gemini tabs/chatIds are actively leased (no_free_gemini_tab; includes the caller's own running jobs). Pass autoOpenTab:true to open a fresh /app tab."
        : `Gemini target unavailable: ${picked.reason}`,
      picked
    );
  }

  function acquireProvisionalLeases(args, target, sessionId, requestedJobKey) {
    const owner = leaseOwnerOf(args);
    if (!owner) return { acquired: false, owner: "", jobKey: null, keys: [] };
    const jobKey =
      trimText(requestedJobKey) ||
      `pending:gemini-web:${owner}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
    const resourceKeys = [`gemini-web:tab:${target.targetId}`];
    if (sessionId) resourceKeys.push(`gemini-web:chat:${sessionId}`);
    const keys = [];
    try {
      for (const resourceKey of resourceKeys) {
        const lease = acquireLease({
          resourceKey,
          worker: "gemini-web",
          targetId: target.targetId,
          ...(sessionId ? { sessionId } : {}),
          conversationId: owner,
          jobKey,
        });
        if (!lease) {
          throw makeTargetError(
            "no_free_gemini_tab",
            `Gemini resource ${resourceKey} is leased by another active job (no_free_gemini_tab).`,
            { resourceKey, busy: true }
          );
        }
        keys.push(resourceKey);
      }
    } catch (err) {
      try {
        for (const key of keys) {
          releaseLease(key, { conversationId: owner, jobKey });
        }
      } catch {}
      throw err;
    }
    return { acquired: true, owner, jobKey, keys };
  }

  function releaseOwnLeasesForTarget(owner, target, sessionId, jobKey) {
    const currentJobKey = trimText(jobKey);
    if (!owner || !target || !target.targetId || !currentJobKey) return;
    const keys = new Set([`gemini-web:tab:${target.targetId}`]);
    if (sessionId) keys.add(`gemini-web:chat:${sessionId}`);
    try {
      for (const lease of listActiveLeases()) {
        if (lease.worker !== "gemini-web") continue;
        if (lease.conversationId !== owner) continue;
        if (trimText(lease.jobKey) !== currentJobKey) continue;
        if (!keys.has(lease.resourceKey)) continue;
        releaseLease(lease.resourceKey, { conversationId: owner, jobKey: currentJobKey });
      }
    } catch {}
  }

  function releaseSwitchedLeases(provisional, args) {
    if (!provisional.acquired) return;
    const jobKey = trimText(provisional.jobKey);
    if (!jobKey) return;
    const explicitSwitch =
      args.newChat === true || Boolean(trimText(args.sessionId));
    if (!explicitSwitch) return;
    const keep = new Set(provisional.keys);
    try {
      for (const lease of listActiveLeases()) {
        if (lease.worker !== "gemini-web") continue;
        if (lease.conversationId !== provisional.owner) continue;
        if (trimText(lease.jobKey) !== jobKey) continue;
        if (keep.has(lease.resourceKey)) continue;
        releaseLease(lease.resourceKey, {
          conversationId: provisional.owner,
          jobKey,
        });
      }
    } catch {}
  }

  async function waitForChatId(targetId, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    let lastUrl = "";
    while (Date.now() < deadline) {
      try {
        const href = await evaluate(cdp, targetId, "String(location.href || '')", 3000);
        lastUrl = String(href || "");
        const sessionId = extractGeminiChatId(lastUrl);
        if (sessionId) return { sessionId, url: lastUrl };
      } catch {}
      await wait(150);
    }
    return { sessionId: extractGeminiChatId(lastUrl), url: lastUrl };
  }

  return {
    name: "gemini-web",
    kind: "browser-cdp",
    describe() {
      const activePortExists = Boolean(process.env.CHROME_WS_URL) || fs.existsSync(resolveChromeActivePortPath());
      return {
        worker: "gemini-web",
        kind: "browser-cdp",
        available: activePortExists,
        note: activePortExists
          ? "Chrome DevToolsActivePort detected; pairs with Gemini-Bridge + built-in GraphQL quota lookup."
          : "Enable Chrome remote debugging or set CHROME_WS_URL.",
      };
    },
    listTabs,
    async status(args = {}) {
      let resolved;
      try {
        resolved = await resolveTarget(args, { forSend: false });
      } catch (err) {
        if (err && err.reason === "no_free_gemini_tab") {
          return {
            worker: "gemini-web",
            ok: false,
            reason: err.reason,
            error: String(err.message || err),
          };
        }
        throw err;
      }
      const target = resolved.target;
      const fnSrc = read(statusScriptPath);
      const options = { includeQuota: args.includeQuota !== false };
      const data = await evaluate(
        cdp,
        target.targetId,
        `(${fnSrc})(${JSON.stringify(options)})`,
        12000
      );
      const sessionId =
        (data && data.sessionId) ||
        extractGeminiChatId(data && data.url) ||
        extractGeminiChatId(target.url) ||
        resolved.sessionId ||
        null;
      return { worker: "gemini-web", targetId: target.targetId, ...data, sessionId };
    },
    async send(args = {}) {
      const prompt = typeof args.prompt === "string" ? args.prompt : "";
      const canRetrySelection = !(
        args.newChat === true ||
        trimText(args.targetId) ||
        trimText(args.urlContains) ||
        trimText(args.sessionId)
      );
      let target = null;
      let sessionId = null;
      let openedNewTab = false;
      let provisional;
      const closeOpenedTab = async () => {
        if (!openedNewTab || !target || !target.targetId) return;
        const id = target.targetId;
        openedNewTab = false;
        await closeTemporaryTarget(id);
      };
      const maxAttempts = canRetrySelection ? 3 : 1;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        let resolved;
        try {
          resolved = await resolveTarget(args, { forSend: true });
        } catch (err) {
          if (err && err.reason) {
            return {
              worker: "gemini-web",
              ok: false,
              reason: err.reason,
              ...(err.targetId ? { targetId: err.targetId } : {}),
              ...(err.sessionId ? { sessionId: err.sessionId } : {}),
              ...(err.resourceKey ? { resourceKey: err.resourceKey } : {}),
              error: String(err.message || err),
            };
          }
          throw err;
        }
        target = resolved.target;
        openedNewTab =
          resolved.created === true &&
          (args.newChat === true || args.autoOpenTab === true);
        sessionId =
          resolved.sessionId ||
          extractGeminiChatId(target.url) ||
          trimText(args.sessionId) ||
          null;
        try {
          if (!canRetrySelection) {
            releaseOwnLeasesForTarget(
              leaseOwnerOf(args),
              target,
              sessionId,
              args.jobKey || args.leaseJobKey
            );
          }
          provisional = acquireProvisionalLeases(
            args,
            target,
            sessionId,
            args.jobKey || args.leaseJobKey
          );
          break;
        } catch (err) {
          if (
            err &&
            err.reason === "no_free_gemini_tab" &&
            attempt + 1 < maxAttempts
          ) {
            continue;
          }
          if (err && err.reason) {
            await closeOpenedTab();
            return {
              worker: "gemini-web",
              ok: false,
              reason: err.reason,
              targetId: target.targetId,
              ...(sessionId ? { sessionId } : {}),
              ...(err.busy ? { busy: true } : {}),
              error: String(err.message || err),
            };
          }
          throw err;
        }
      }
      let targetId = target.targetId;
      const releaseProvisional = () => {
        if (!provisional || !provisional.acquired) return;
        try {
          const keys = Array.isArray(provisional.keys) ? provisional.keys.slice() : [];
          for (const key of keys) {
            releaseLease(key, {
              conversationId: provisional.owner,
              jobKey: provisional.jobKey,
            });
          }
        } catch {}
        provisional.acquired = false;
        provisional.keys = [];
      };
      let bridgeAuth = null;
      let cfg = {};
      try {
        cfg = loadConfigDep() || {};
      } catch {
        cfg = {};
      }
      let switchedAccount = null;
      let recommendedAccounts = null;
      let skippedAccounts = null;
      if (args.dryRun !== true && args.disableAccountSwitch !== true) {
        const accountSwitch = await maybeSwitchGeminiAccount({ args, cfg, target });
        if (accountSwitch.action === "unavailable") {
          releaseProvisional();
          await closeOpenedTab();
          return {
            worker: "gemini-web",
            ok: false,
            reason: "no_available_account",
            targetId,
            ...(sessionId ? { sessionId } : {}),
            currentAccount: accountSwitch.currentAccount,
            recommendedAccounts: accountSwitch.recommendedAccounts,
            skippedAccounts: accountSwitch.skippedAccounts,
            error: `No usable Gemini account with sufficient quota is available (current account ${accountSwitch.currentAccount.accountIndex}: ${accountSwitch.currentAccount.reason || "unavailable"}).`,
          };
        }
        if (accountSwitch.action === "switched") {
          releaseProvisional();
          await closeOpenedTab();
          target = accountSwitch.target;
          targetId = target.targetId;
          sessionId = extractGeminiChatId(target.url) || null;
          openedNewTab = true;
          try {
            provisional = acquireProvisionalLeases(
              args,
              target,
              sessionId,
              args.jobKey || args.leaseJobKey
            );
          } catch (err) {
            await closeOpenedTab();
            return {
              worker: "gemini-web",
              ok: false,
              reason: err && err.reason ? err.reason : "no_free_gemini_tab",
              targetId,
              ...(err && err.busy ? { busy: true } : {}),
              switchedAccount: accountSwitch.switchedAccount,
              recommendedAccounts: accountSwitch.recommendedAccounts,
              skippedAccounts: accountSwitch.skippedAccounts,
              error: String((err && err.message) || err),
            };
          }
          switchedAccount = accountSwitch.switchedAccount;
          recommendedAccounts = accountSwitch.recommendedAccounts;
          skippedAccounts = accountSwitch.skippedAccounts;
        }
      }
      const bridgeAuthEnabled = cfg?.workers?.geminiWeb?.autoAuthorizeBridge !== false;
      const shouldAuthorizeBridge =
        args.dryRun !== true &&
        args.autoAuthorizeBridge !== false &&
        bridgeAuthEnabled &&
        (openedNewTab === true || args.autoAuthorizeBridge === true);
      if (shouldAuthorizeBridge) {
        try {
          const rawAuthTimeout = Number(args.authorizeTimeoutMs);
          const authTimeoutMs =
            Number.isFinite(rawAuthTimeout) && rawAuthTimeout > 0
              ? Math.min(120000, Math.max(5000, rawAuthTimeout))
              : 60000;
          let authRes = null;
          try {
            // Real-browser path: closed Shadow DOM needs raw CDP DOM pierce +
            // trusted Input.dispatchMouseEvent click. If CDP is unavailable
            // (mock transports / older builds), fall back to the legacy JS.
            const viaCdp = await cdpAuthorize(cdp, targetId, {
              bootWaitMs: Math.min(GEMINI_BRIDGE_AUTH_DEFAULTS.bootWaitMs, authTimeoutMs),
              ticketWaitMs: Math.min(GEMINI_BRIDGE_AUTH_DEFAULTS.ticketWaitMs, authTimeoutMs),
              bindWaitMs: Math.min(GEMINI_BRIDGE_AUTH_DEFAULTS.bindWaitMs, authTimeoutMs),
              retryClickWaitMs: GEMINI_BRIDGE_AUTH_DEFAULTS.retryClickWaitMs,
              hoverWaitMs: GEMINI_BRIDGE_AUTH_DEFAULTS.hoverWaitMs,
              sendReadyWaitMs: GEMINI_BRIDGE_AUTH_DEFAULTS.sendReadyWaitMs,
              pollMs: 120,
              sleep: wait,
            });
            if (viaCdp && typeof viaCdp === "object") authRes = viaCdp;
          } catch {
            authRes = null;
          }
          if (!authRes) {
            const authFnSrc = read(authScriptPath);
            authRes = await evaluate(
              cdp,
              targetId,
              `(${authFnSrc})(${JSON.stringify({ dryRun: false })})`,
              authTimeoutMs
            );
          }
          bridgeAuth = summarizeBridgeAuth(authRes);
          if (authRes && authRes.ok === false) {
            bridgeAuth = summarizeBridgeAuth(authRes, String(authRes.reason || "authorize_failed"));
          }
          if (authRes && authRes.sessionId) {
            sessionId = String(authRes.sessionId);
          }
          if (authRes && authRes.sent === true) {
            const rawAuthWait = Number(args.authWaitMs);
            const authWaitMs =
              Number.isFinite(rawAuthWait) && rawAuthWait >= 0
                ? Math.min(120000, rawAuthWait)
                : 25000;
            const rawAuthPoll = Number(args.authPollMs);
            const authPollMs =
              Number.isFinite(rawAuthPoll) && rawAuthPoll > 0
                ? Math.min(5000, rawAuthPoll)
                : 300;
            const authDeadline = Date.now() + authWaitMs;
            let authReady = false;
            let statusFnSrc = "";
            try {
              statusFnSrc = read(statusScriptPath);
            } catch {}
            while (true) {
              if (statusFnSrc) {
                try {
                  const st = await evaluate(
                    cdp,
                    targetId,
                    `(${statusFnSrc})(${JSON.stringify({ includeQuota: false })})`,
                    12000
                  );
                  const state = st && typeof st === "object" ? String(st.state || "") : "";
                  if (
                    state === "idle" &&
                    st &&
                    st.textboxReady !== false &&
                    st.hasDraft !== true
                  ) {
                    authReady = true;
                    break;
                  }
                } catch {}
              }
              if (Date.now() >= authDeadline) break;
              await wait(Math.min(authPollMs, Math.max(0, authDeadline - Date.now())));
            }
            if (!authReady) {
              bridgeAuth = {
                ...(bridgeAuth || {}),
                warning: (bridgeAuth && bridgeAuth.warning) || "auth_wait_timeout",
              };
            }
          }
        } catch (err) {
          bridgeAuth = summarizeBridgeAuth(
            null,
            `authorize_error: ${String(err?.message || err).slice(0, 160)}`
          );
        }
      }
      const options = {
        dryRun: Boolean(args.dryRun),
        clearExisting: args.clearExisting !== false,
        waitMs: typeof args.waitMs === "number" ? args.waitMs : 1500,
      };
      const fnSrc = read(sendScriptPath);
      let data;
      try {
        data = await evaluate(
          cdp,
          targetId,
          `(${fnSrc})(${JSON.stringify(prompt)}, ${JSON.stringify(options)})`,
          Math.max(10000, options.waitMs + 5000)
        );
      } catch (err) {
        releaseProvisional();
        await closeOpenedTab();
        throw err;
      }
      if (!data || data.ok === false || data.dryRun || !data.sent) {
        releaseProvisional();
        await closeOpenedTab();
        return {
          worker: "gemini-web",
          targetId,
          ...(sessionId ? { sessionId } : {}),
          ...(data && typeof data === "object" ? data : { ok: false }),
          ...(bridgeAuth ? { bridgeAuth } : {}),
          ...(switchedAccount
            ? { switchedAccount, recommendedAccounts, skippedAccounts }
            : {}),
        };
      }
      let finalSessionId =
        extractGeminiChatId(data.url) ||
        (data.sessionId ? String(data.sessionId) : "") ||
        sessionId ||
        null;
      if (!finalSessionId) {
        const rawWait = Number(args.chatIdWaitMs);
        const waitMs =
          Number.isFinite(rawWait) && rawWait >= 0 ? Math.min(30000, rawWait) : 5000;
        const waited = await waitForChatId(targetId, waitMs);
        if (waited.sessionId) finalSessionId = waited.sessionId;
        if (waited.url && !data.url) data = { ...data, url: waited.url };
      }
      if (finalSessionId) sessionId = finalSessionId;
      if (provisional.acquired && sessionId) {
        const chatKey = `gemini-web:chat:${sessionId}`;
        if (!provisional.keys.includes(chatKey)) {
          try {
            const lease = acquireLease({
              resourceKey: chatKey,
              worker: "gemini-web",
              targetId,
              sessionId,
              conversationId: provisional.owner,
              jobKey: provisional.jobKey,
            });
            if (lease) provisional.keys.push(chatKey);
          } catch {}
        }
      }
      releaseSwitchedLeases(provisional, args);
      return {
        worker: "gemini-web",
        targetId,
        ...data,
        sessionId: sessionId || null,
        ...(provisional.acquired ? { leaseJobKey: provisional.jobKey } : {}),
        ...(bridgeAuth ? { bridgeAuth } : {}),
        ...(switchedAccount
          ? { switchedAccount, recommendedAccounts, skippedAccounts }
          : {}),
      };
    },
    close() {
      cdp.close();
    },
  };
}

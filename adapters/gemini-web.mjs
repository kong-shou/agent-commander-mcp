import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  acquireLease,
  isLeasedByOther,
  listActiveLeases,
  releaseByJobKey,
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

function trimText(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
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
  '(() => { const tb = document.querySelector(\'rich-textarea [contenteditable="true"], [aria-label*="输入提示"], [aria-label*="Enter a prompt"]\'); return { ready: !!tb, href: String(location.href || ""), title: String(document.title || "") }; })()';

export function createGeminiWebAdapter(scriptsDir, deps = {}) {
  const statusScriptPath = path.join(scriptsDir, "check_gemini_status.js");
  const sendScriptPath = path.join(scriptsDir, "send_gemini_prompt.js");
  const authScriptPath = path.join(scriptsDir, "authorize_gemini_bridge.js");
  const Cdp = deps.CdpClient || CdpClient;
  const cdp = deps.cdp || new Cdp(() => getChromeWsUrl());
  const evaluate = deps.evalInTarget || evalInTarget;
  const read = deps.readScript || readScript;
  const wait = deps.sleep || sleep;
  const loadConfigDep = typeof deps.loadConfig === "function" ? deps.loadConfig : loadConfig;

  function summarizeBridgeAuth(authRes, warning) {
    const src = authRes && typeof authRes === "object" ? authRes : {};
    const out = {};
    if (src.activated === true) out.activated = true;
    if (src.alreadyActivated === true) out.alreadyActivated = true;
    if (src.skipped === true) out.skipped = true;
    if (src.sent === true) out.sent = true;
    const warn = warning || (src.ok === false ? String(src.reason || "authorize_failed") : "");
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

  async function waitForEditorReady(targetId, fallbackUrl = "", timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    let lastUrl = fallbackUrl;
    let lastTitle = "";
    while (Date.now() < deadline) {
      try {
        const info = await evaluate(cdp, targetId, GEMINI_EDITOR_READY_EXPR, 4000);
        if (info && typeof info === "object") {
          if (info.href) lastUrl = String(info.href);
          if (info.title) lastTitle = String(info.title);
          if (info.ready && String(lastUrl).includes("gemini.google.com")) {
            return { targetId, url: lastUrl, title: lastTitle };
          }
        }
      } catch {}
      await wait(200);
    }
    throw makeTargetError(
      "gemini_editor_not_ready",
      `Gemini tab targetId=${targetId} did not become editor-ready within ${timeoutMs}ms.`,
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
    await wait(100);
    const ready = await waitForEditorReady(targetId, url, 15000);
    return { targetId, url: ready.url || url, title: ready.title || "" };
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
            `Gemini resource ${resourceKey} is leased by another commander (no_free_gemini_tab).`,
            { resourceKey }
          );
        }
        keys.push(resourceKey);
      }
    } catch (err) {
      try {
        releaseByJobKey(jobKey);
      } catch {}
      throw err;
    }
    return { acquired: true, owner, jobKey, keys };
  }

  function releaseOwnLeasesForTarget(owner, target, sessionId) {
    if (!owner || !target || !target.targetId) return;
    const keys = new Set([`gemini-web:tab:${target.targetId}`]);
    if (sessionId) keys.add(`gemini-web:chat:${sessionId}`);
    try {
      for (const lease of listActiveLeases()) {
        if (lease.worker !== "gemini-web") continue;
        if (lease.conversationId !== owner) continue;
        if (!keys.has(lease.resourceKey)) continue;
        releaseLease(lease.resourceKey, { conversationId: owner });
      }
    } catch {}
  }

  function releaseSwitchedLeases(provisional, args) {
    if (!provisional.acquired) return;
    const explicitSwitch =
      args.newChat === true || Boolean(trimText(args.sessionId));
    if (!explicitSwitch) return;
    const keep = new Set(provisional.keys);
    try {
      for (const lease of listActiveLeases()) {
        if (lease.worker !== "gemini-web") continue;
        if (lease.conversationId !== provisional.owner) continue;
        if (keep.has(lease.resourceKey)) continue;
        releaseLease(lease.resourceKey, { conversationId: provisional.owner });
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
            releaseOwnLeasesForTarget(leaseOwnerOf(args), target, sessionId);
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
            return {
              worker: "gemini-web",
              ok: false,
              reason: err.reason,
              targetId: target.targetId,
              ...(sessionId ? { sessionId } : {}),
              error: String(err.message || err),
            };
          }
          throw err;
        }
      }
      const targetId = target.targetId;
      const releaseProvisional = () => {
        if (!provisional || !provisional.acquired) return;
        try {
          releaseByJobKey(provisional.jobKey);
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
      const bridgeAuthEnabled = cfg?.workers?.geminiWeb?.autoAuthorizeBridge !== false;
      const shouldAuthorizeBridge =
        args.dryRun !== true &&
        args.autoAuthorizeBridge !== false &&
        bridgeAuthEnabled &&
        (openedNewTab === true || args.autoAuthorizeBridge === true);
      if (shouldAuthorizeBridge) {
        try {
          const authFnSrc = read(authScriptPath);
          const rawAuthTimeout = Number(args.authorizeTimeoutMs);
          const authTimeoutMs =
            Number.isFinite(rawAuthTimeout) && rawAuthTimeout > 0
              ? Math.min(120000, Math.max(5000, rawAuthTimeout))
              : 45000;
          let authRes = await evaluate(
            cdp,
            targetId,
            `(${authFnSrc})(${JSON.stringify({ dryRun: false })})`,
            authTimeoutMs
          );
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
        throw err;
      }
      if (!data || data.ok === false || data.dryRun || !data.sent) {
        releaseProvisional();
        return {
          worker: "gemini-web",
          targetId,
          ...(sessionId ? { sessionId } : {}),
          ...(data && typeof data === "object" ? data : { ok: false }),
          ...(bridgeAuth ? { bridgeAuth } : {}),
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
      };
    },
    close() {
      cdp.close();
    },
  };
}

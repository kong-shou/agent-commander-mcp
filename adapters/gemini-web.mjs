import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

export function createGeminiWebAdapter(scriptsDir) {
  const statusScriptPath = path.join(scriptsDir, "check_gemini_status.js");
  const sendScriptPath = path.join(scriptsDir, "send_gemini_prompt.js");
  const cdp = new CdpClient(() => getChromeWsUrl());

  async function listTabs() {
    const result = await cdp.send("Target.getTargets");
    const infos = Array.isArray(result?.targetInfos) ? result.targetInfos : [];
    return infos
      .filter((t) => t.type === "page" && typeof t.url === "string" && t.url.includes("gemini.google.com"))
      .map((t) => ({ targetId: t.targetId, title: t.title || "", url: t.url }));
  }

  async function resolveTarget({ targetId, urlContains } = {}) {
    const tabs = await listTabs();
    if (tabs.length === 0) throw new Error("No open gemini.google.com tab found in Chrome.");
    if (targetId) {
      const exact = tabs.find((t) => t.targetId === targetId);
      if (!exact) throw new Error(`Gemini tab targetId=${targetId} not found.`);
      return exact;
    }
    if (urlContains) {
      const matched = tabs.find((t) => t.url.includes(urlContains) || t.title.includes(urlContains));
      if (!matched) throw new Error(`No Gemini tab matching "${urlContains}" found.`);
      return matched;
    }
    return (
      tabs.find((t) => t.url.includes("/app/") && t.title.includes("桥接")) ||
      tabs.find((t) => t.url.includes("/app/")) ||
      tabs[0]
    );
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
      const target = await resolveTarget(args);
      const fnSrc = readScript(statusScriptPath);
      const options = { includeQuota: args.includeQuota !== false };
      const data = await evalInTarget(cdp, target.targetId, `(${fnSrc})(${JSON.stringify(options)})`, 12000);
      return { worker: "gemini-web", targetId: target.targetId, ...data };
    },
    async send(args = {}) {
      const target = await resolveTarget(args);
      const fnSrc = readScript(sendScriptPath);
      const prompt = typeof args.prompt === "string" ? args.prompt : "";
      const options = {
        dryRun: Boolean(args.dryRun),
        clearExisting: args.clearExisting !== false,
        waitMs: typeof args.waitMs === "number" ? args.waitMs : 1500,
      };
      const data = await evalInTarget(
        cdp,
        target.targetId,
        `(${fnSrc})(${JSON.stringify(prompt)}, ${JSON.stringify(options)})`,
        Math.max(10000, options.waitMs + 5000)
      );
      return { worker: "gemini-web", targetId: target.targetId, ...data };
    },
    close() {
      cdp.close();
    },
  };
}

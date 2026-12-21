#!/usr/bin/env node
/**
 * web-gemini-mcp — Standalone zero-dependency stdio MCP server for delegating
 * tasks to an open Google Gemini web tab over Chrome DevTools Protocol (CDP),
 * paired with Gemini-Bridge for local agent execution and built-in official
 * quota lookup via Gemini's GraphQL endpoint.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS_DIR = path.join(__dirname, "scripts");
const STATUS_SCRIPT_PATH = path.join(SCRIPTS_DIR, "check_gemini_status.js");
const SEND_SCRIPT_PATH = path.join(SCRIPTS_DIR, "send_gemini_prompt.js");

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "web-gemini-mcp", version: "1.0.0" };

function resolveDevToolsActivePortPath() {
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

function getBrowserWsUrl() {
  if (process.env.CHROME_WS_URL) {
    return process.env.CHROME_WS_URL;
  }
  const portFile = resolveDevToolsActivePortPath();
  if (!fs.existsSync(portFile)) {
    throw new Error(
      `Chrome DevToolsActivePort file not found at ${portFile}. ` +
        `Enable remote debugging in Chrome (chrome://inspect/#remote-debugging) or set CHROME_WS_URL.`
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
  const port = lines[0];
  const wsPath = lines[1].startsWith("/") ? lines[1] : `/${lines[1]}`;
  return `ws://127.0.0.1:${port}${wsPath}`;
}

class CdpClient {
  constructor() {
    this.ws = null;
    this.wsUrl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.connecting = null;
  }

  async ensureConnected() {
    const url = getBrowserWsUrl();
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
          try {
            ws.close();
          } catch {}
          reject(
            new Error(
              `Timed out connecting to Chrome CDP at ${url}. Approve browser remote-debugging if prompted.`
            )
          );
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
          reject(new Error(`Failed to connect to Chrome CDP at ${url}.`));
        }
      });
      ws.addEventListener("close", () => {
        this.#failAllPending(new Error("Chrome CDP connection closed."));
        if (this.ws === ws) {
          this.ws = null;
        }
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
          if (msg.error) {
            rej(new Error(msg.error.message || JSON.stringify(msg.error)));
          } else {
            res(msg.result);
          }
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
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    this.#failAllPending(new Error("Chrome CDP client closed."));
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

const cdp = new CdpClient();

async function listGeminiTargets() {
  const result = await cdp.send("Target.getTargets");
  const infos = Array.isArray(result?.targetInfos) ? result.targetInfos : [];
  return infos
    .filter((t) => t.type === "page" && typeof t.url === "string" && t.url.includes("gemini.google.com"))
    .map((t) => ({
      targetId: t.targetId,
      title: t.title || "",
      url: t.url,
    }));
}

async function resolveTarget({ targetId, urlContains } = {}) {
  const tabs = await listGeminiTargets();
  if (tabs.length === 0) {
    throw new Error("No open gemini.google.com tab found in Chrome.");
  }
  if (targetId) {
    const exact = tabs.find((t) => t.targetId === targetId);
    if (!exact) throw new Error(`Gemini tab with targetId=${targetId} not found.`);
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

async function evalInTarget(targetId, expression, timeoutMs = 15000) {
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

function readScript(filePath) {
  return fs.readFileSync(filePath, "utf8").trim().replace(/;+\s*$/, "");
}

const TOOLS = [
  {
    name: "gemini_list_tabs",
    description: "List open gemini.google.com tabs in Chrome with targetId, title, and URL.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "gemini_status",
    description:
      "Read compact status JSON from the active Google Gemini web tab (state, model, official 5h/weekly quota & reset time, lastBridgeOp, textboxReady, responseCount, lastResponseTail) without dumping the page DOM or accessibility tree.",
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "Optional CDP targetId from gemini_list_tabs." },
        urlContains: { type: "string", description: "Optional URL or title substring to select a specific Gemini tab." },
        includeQuota: { type: "boolean", description: "Query official Gemini GraphQL quota endpoint (default true)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "gemini_send",
    description:
      "Send a prompt directly to the active Google Gemini web tab. Safely refuses to send while Gemini is running. Pass dryRun=true to check readiness without sending.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Prompt text to send (empty string submits existing draft)." },
        dryRun: { type: "boolean", description: "If true, verify readiness without inserting or sending." },
        clearExisting: { type: "boolean", description: "Clear existing draft text before inserting prompt (default true)." },
        waitMs: { type: "number", description: "Max milliseconds to wait for Send button to enable (default 1500)." },
        targetId: { type: "string", description: "Optional CDP targetId from gemini_list_tabs." },
        urlContains: { type: "string", description: "Optional URL or title substring to select a specific Gemini tab." },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
];

async function handleToolCall(name, args = {}) {
  if (name === "gemini_list_tabs") {
    const tabs = await listGeminiTargets();
    return { tabs };
  }
  if (name === "gemini_status") {
    const target = await resolveTarget(args);
    const fnSrc = readScript(STATUS_SCRIPT_PATH);
    const options = { includeQuota: args.includeQuota !== false };
    const data = await evalInTarget(target.targetId, `(${fnSrc})(${JSON.stringify(options)})`, 12000);
    return { targetId: target.targetId, ...data };
  }
  if (name === "gemini_send") {
    const target = await resolveTarget(args);
    const fnSrc = readScript(SEND_SCRIPT_PATH);
    const prompt = typeof args.prompt === "string" ? args.prompt : "";
    const options = {
      dryRun: Boolean(args.dryRun),
      clearExisting: args.clearExisting !== false,
      waitMs: typeof args.waitMs === "number" ? args.waitMs : 1500,
    };
    const expression = `(${fnSrc})(${JSON.stringify(prompt)}, ${JSON.stringify(options)})`;
    const data = await evalInTarget(target.targetId, expression, Math.max(10000, options.waitMs + 5000));
    return { targetId: target.targetId, ...data };
  }
  throw new Error(`Unknown tool: ${name}`);
}

function writeMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  writeMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  writeMessage({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handleMessage(msg) {
  if (!msg || msg.jsonrpc !== "2.0") return;
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;

  try {
    if (method === "initialize") {
      sendResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
      return;
    }
    if (method === "ping") {
      sendResult(id, {});
      return;
    }
    if (method === "tools/list") {
      sendResult(id, { tools: TOOLS });
      return;
    }
    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const out = await handleToolCall(toolName, toolArgs);
      sendResult(id, {
        content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
      });
      return;
    }
    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    if (method === "tools/call") {
      sendResult(id, {
        isError: true,
        content: [{ type: "text", text: err?.message || String(err) }],
      });
      return;
    }
    sendError(id, -32000, err?.message || String(err));
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  handleMessage(parsed);
});

rl.on("close", () => {
  cdp.close();
  process.exit(0);
});

process.on("SIGINT", () => {
  cdp.close();
  process.exit(0);
});
process.on("SIGTERM", () => {
  cdp.close();
  process.exit(0);
});

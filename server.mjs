#!/usr/bin/env node
/**
 * agent-commander-mcp — Zero-dependency unified stdio MCP server for
 * orchestrating multiple AI harnesses & web/desktop agents from one
 * Commander agent.
 *
 * Workers:
 *   - gemini-web : Chrome CDP + Gemini-Bridge + built-in official GraphQL quota
 *   - doubao     : Doubao desktop CDP adapter (Tiptap / receive_message)
 *   - deepseek   : DeepSeek Harness CLI (`dsh headless`) background runner
 *   - codex      : Codex CLI (`codex exec`) auto-detected background runner
 */

import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import { createGeminiWebAdapter } from "./adapters/gemini-web.mjs";
import { createDoubaoAdapter } from "./adapters/doubao.mjs";
import { createDeepSeekAdapter } from "./adapters/deepseek.mjs";
import { createCodexAdapter } from "./adapters/codex.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS_DIR = path.join(__dirname, "scripts");

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "agent-commander-mcp", version: "1.0.0" };

const workers = new Map([
  ["gemini-web", createGeminiWebAdapter(SCRIPTS_DIR)],
  ["doubao", createDoubaoAdapter(SCRIPTS_DIR)],
  ["deepseek", createDeepSeekAdapter()],
  ["codex", createCodexAdapter()],
]);

function getWorker(name) {
  const key = String(name || "").trim().toLowerCase();
  const alias = key === "gemini" ? "gemini-web" : key === "dsh" ? "deepseek" : key;
  const worker = workers.get(alias);
  if (!worker) {
    throw new Error(`Unknown worker "${name}". Available workers: ${Array.from(workers.keys()).join(", ")}.`);
  }
  return worker;
}

const TOOLS = [
  {
    name: "worker_list",
    description:
      "List all configured AI harness workers (gemini-web, doubao, deepseek, codex) with availability and connection notes.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "worker_status",
    description:
      "Read compact status JSON from a specific worker (gemini-web, doubao, deepseek, or codex) without dumping full DOM trees.",
    inputSchema: {
      type: "object",
      properties: {
        worker: {
          type: "string",
          enum: ["gemini-web", "doubao", "deepseek", "codex"],
          description: "Target worker ID.",
        },
        targetId: { type: "string", description: "Optional CDP targetId (gemini-web/doubao)." },
        urlContains: { type: "string", description: "Optional URL/title filter (gemini-web/doubao)." },
        includeQuota: { type: "boolean", description: "Fetch official quota on gemini-web (default true)." },
        jobId: { type: "string", description: "Optional background job ID (deepseek/codex)." },
      },
      required: ["worker"],
      additionalProperties: false,
    },
  },
  {
    name: "worker_send",
    description:
      "Safely dispatch a task prompt to a worker (gemini-web, doubao, deepseek, or codex). Browser/desktop workers refuse while running; CLI workers run asynchronously as background jobs.",
    inputSchema: {
      type: "object",
      properties: {
        worker: {
          type: "string",
          enum: ["gemini-web", "doubao", "deepseek", "codex"],
          description: "Target worker ID.",
        },
        prompt: { type: "string", description: "Task prompt text." },
        cwd: { type: "string", description: "Working directory for CLI workers (deepseek/codex)." },
        dryRun: { type: "boolean", description: "Verify readiness without sending or spawning." },
        clearExisting: { type: "boolean", description: "Clear existing draft in CDP editor (default true)." },
        waitMs: { type: "number", description: "Max ms to wait for Send button in CDP editors (default 1500)." },
        targetId: { type: "string", description: "Optional CDP targetId (gemini-web/doubao)." },
        urlContains: { type: "string", description: "Optional URL/title filter (gemini-web/doubao)." },
      },
      required: ["worker", "prompt"],
      additionalProperties: false,
    },
  },
  // Backward-compatible aliases for web-gemini-mcp callers.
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
    description: "Alias for worker_status(worker='gemini-web').",
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string" },
        urlContains: { type: "string" },
        includeQuota: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "gemini_send",
    description: "Alias for worker_send(worker='gemini-web').",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        dryRun: { type: "boolean" },
        clearExisting: { type: "boolean" },
        waitMs: { type: "number" },
        targetId: { type: "string" },
        urlContains: { type: "string" },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
];

async function handleToolCall(name, args = {}) {
  if (name === "worker_list") {
    return {
      workers: Array.from(workers.values()).map((w) => w.describe()),
    };
  }
  if (name === "worker_status") {
    return await getWorker(args.worker).status(args);
  }
  if (name === "worker_send") {
    return await getWorker(args.worker).send(args);
  }
  if (name === "gemini_list_tabs") {
    return { tabs: await getWorker("gemini-web").listTabs() };
  }
  if (name === "gemini_status") {
    return await getWorker("gemini-web").status(args);
  }
  if (name === "gemini_send") {
    return await getWorker("gemini-web").send(args);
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
      const out = await handleToolCall(params?.name, params?.arguments || {});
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

function shutdown() {
  for (const w of workers.values()) {
    try {
      w.close();
    } catch {}
  }
  process.exit(0);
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

rl.on("close", shutdown);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

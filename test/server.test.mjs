import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  INSTRUCTIONS,
  SERVER_INFO,
  TOOLS,
  formatToolResultText,
  handleApiAgent,
  handleMessage,
  handleToolCall,
  handleWorkerList,
  handleWorkerSend,
  releaseObservedWebLeases,
  resolveOwnerConversationBinding,
  restorePendingJobs,
  validateToolArguments,
  waitForWorker,
} from "../server.mjs";
import { saveConfig } from "../adapters/commander-config.mjs";
import { createOpencodeAdapter } from "../adapters/opencode.mjs";
import {
  getJobsInstanceId,
  jobsClaim,
  jobsGet,
  jobsPending,
  jobsReleaseClaim,
  jobsUpsert,
} from "../adapters/commander-jobs.mjs";
import { inboxList } from "../adapters/commander-inbox.mjs";
import { listActiveLeases } from "../adapters/commander-leases.mjs";
import * as commanderBoard from "../adapters/commander-board.mjs";

test("server v1.7.0 instructions and tool schemas expose compact/doubao/workspace/lease controls", () => {
  assert.equal(SERVER_INFO.version, "1.7.1");
  assert.match(INSTRUCTIONS, /doubao_control/);
  assert.match(INSTRUCTIONS, /workspace/);
  assert.match(INSTRUCTIONS, /verbose/);
  assert.match(INSTRUCTIONS, /provider\/model/);
  assert.match(INSTRUCTIONS, /danger-full-access/);
  assert.match(INSTRUCTIONS, /permission_get/);

  const tools = new Map(TOOLS.map((t) => [t.name, t]));
  assert.ok(tools.has("doubao_control"));
  assert.deepEqual(tools.get("doubao_control").inputSchema.properties.action.enum, [
    "workspaces",
    "projects",
    "create_workspace",
    "create_project",
    "open_workspace",
    "open_project",
    "new_chat",
    "conversations",
    "open_conversation",
    "inspect",
    "tabs",
    "views",
  ]);
  for (const key of [
    "verbose",
    "limit",
    "workspaceId",
    "workspacePath",
    "workspaceTitle",
    "chatMode",
    "sessionId",
    "health",
    "autoOpenView",
    "openViewUrl",
  ]) {
    assert.ok(tools.get("doubao_control").inputSchema.properties[key], `doubao_control missing ${key}`);
  }
  // Doubao multi-view surface (v1.7.1): health probe toggle + opt-in auto-open.
  const doubaoProps = tools.get("doubao_control").inputSchema.properties;
  assert.equal(doubaoProps.health.type, "boolean", "doubao_control.health must be a boolean toggle");
  assert.equal(doubaoProps.autoOpenView.type, "boolean", "doubao_control.autoOpenView must be boolean");
  assert.equal(doubaoProps.openViewUrl.type, "string", "doubao_control.openViewUrl must be a string URL");
  assert.ok(
    doubaoProps.action.enum.includes("views"),
    "doubao_control action enum must expose views"
  );
  for (const key of [
    "workspace",
    "newChat",
    "chatMode",
    "verbose",
    "forceCreate",
    "permission",
    "goal",
    "attachConnector",
    "requireConnector",
    "connectorName",
    "mentionWaitMs",  ]) {
    assert.ok(tools.get("worker_send").inputSchema.properties[key], `worker_send missing ${key}`);
  }
  // worker_send must be able to ask the doubao adapter to open a fresh view
  // when every healthy view is already leased.
  const workerSendProps = tools.get("worker_send").inputSchema.properties;
  assert.ok(workerSendProps.autoOpenView, "worker_send missing autoOpenView");
  assert.equal(workerSendProps.autoOpenView.type, "boolean", "worker_send.autoOpenView must be boolean");
  assert.equal(workerSendProps.openViewUrl.type, "string", "worker_send.openViewUrl must be a string URL");
  assert.ok(tools.get("worker_list").inputSchema.properties.verbose);
  assert.ok(tools.get("worker_status").inputSchema.properties.verbose);
  assert.ok(tools.get("worker_status").inputSchema.properties.sessionId);
  assert.ok(tools.get("worker_wait").inputSchema.properties.verbose);
  assert.ok(tools.get("worker_wait").inputSchema.properties.sessionId);
  assert.ok(tools.get("dsh_control").inputSchema.properties.verbose);
  assert.ok(tools.get("dsh_control").inputSchema.properties.limit);
  assert.ok(tools.get("dsh_control").inputSchema.properties.permission);
  assert.ok(tools.get("dsh_control").inputSchema.properties.action.enum.includes("permission_get"));
  assert.ok(tools.get("dsh_control").inputSchema.properties.action.enum.includes("permission_set"));
  assert.ok(tools.has("opencode_control"));
  assert.deepEqual(tools.get("opencode_control").inputSchema.properties.action.enum, [
    "health",
    "models",
    "agents",
    "sessions",
    "session_export",
    "inspect_session",
    "abort",
  ]);
  for (const key of ["provider", "sessionId", "jobId", "limit", "verbose"]) {
    assert.ok(tools.get("opencode_control").inputSchema.properties[key], `opencode_control missing ${key}`);
  }
  for (const key of [
    "variant",
    "agent",
    "continueLast",
    "fork",
    "format",
    "files",
    "timeoutMs",
    "thinking",
    "sessionId",
    "title",
    "workspace",
    "workspacePath",
    "cwd",
    "model",
    "provider",
    "reasoningEffort",
    "agentPreset",
    "dryRun",
    "goal",
    "noWake",
    "conversationId",
  ]) {
    assert.ok(tools.get("worker_send").inputSchema.properties[key], `worker_send missing ${key}`);
  }
  for (const toolName of ["worker_status", "worker_send", "worker_wait"]) {
    assert.ok(
      tools.get(toolName).inputSchema.properties.worker.enum.includes("opencode"),
      `${toolName} worker enum missing opencode`
    );
  }
  assert.match(INSTRUCTIONS, /opencode_control/);
  assert.match(INSTRUCTIONS, /opencode/);
});

test("server v1.6.5 instructions document concurrent multi-session dispatch per worker", () => {
  assert.match(INSTRUCTIONS, /deepseek[^。\n]*全并发/);
  assert.match(INSTRUCTIONS, /gemini-web[^。\n]*并发/);
  assert.match(INSTRUCTIONS, /newChat:\s*true/);
  assert.match(INSTRUCTIONS, /autoOpenTab:\s*true/);
  assert.match(INSTRUCTIONS, /自己名下正在跑的活跃任务/);
  // v1.7.1: doubao concurrency is documented as real in-page multi-view
  // concurrency (per-view wake + release) instead of the old "single window SPA"
  // limitation wording.
  assert.match(INSTRUCTIONS, /多视图/);
  assert.match(INSTRUCTIONS, /各视图独立完工唤醒/);
  assert.match(INSTRUCTIONS, /no_free_doubao_view/);
  assert.match(INSTRUCTIONS, /autoOpenView:true/);
  assert.match(INSTRUCTIONS, /完工后释放该视图租约可立即复用/);
  assert.ok(
    INSTRUCTIONS.includes("doubao_control(action='tabs'/'views')"),
    "instructions must point at doubao_control views for the view list"
  );
  assert.ok(!/单窗口 SPA/.test(INSTRUCTIONS), "the stale single-window SPA limitation must be gone");
});

test("server v1.6.3 exposes api_agent, masked apiAgent brief status, and commander iron rules", async () => {
  const tools = new Map(TOOLS.map((t) => [t.name, t]));
  assert.ok(tools.has("api_agent"));
  assert.deepEqual(tools.get("api_agent").inputSchema.properties.role.enum, [
    "scout",
    "judge",
    "reviewer",
    "ask",
    "status",
    "test",
  ]);
  for (const key of [
    "query",
    "prompt",
    "cwd",
    "files",
    "pattern",
    "maxFiles",
    "goal",
    "workerOutput",
    "testOutput",
    "focus",
    "system",
    "model",
    "json",
    "verbose",
    "sessionId",
    "mode",
    "reason",
  ]) {
    assert.ok(tools.get("api_agent").inputSchema.properties[key], `api_agent missing ${key}`);
  }
  assert.match(INSTRUCTIONS, /api_agent/);
  assert.match(INSTRUCTIONS, /禁亲啃大源码/);
  assert.match(INSTRUCTIONS, /禁亲包大施工与大验收/);
  assert.match(INSTRUCTIONS, /默认精简省 Token/);
  assert.match(INSTRUCTIONS, /wake\.armed=true/);
  assert.match(INSTRUCTIONS, /api_agent\(role="scout"/);
  assert.match(INSTRUCTIONS, /禁止原地轮询/);
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  for (const rel of [
    "rules/agent-commander.md",
    "plugin/rules/AGENTS.md",
    "plugin/skills/commander-delegate/SKILL.md",
  ]) {
    const text = fs.readFileSync(path.join(root, rel), "utf8");
    assert.match(text, /禁亲啃大源码/, `${rel} missing 铁律 1`);
    assert.match(text, /禁亲包大施工与大验收/, `${rel} missing 铁律 2`);
    assert.match(text, /api_agent\(role="scout"/, `${rel} missing scout rule`);
    assert.match(text, /api_agent\(role="reviewer"/, `${rel} missing reviewer rule`);
    assert.match(text, /api_agent\(role="judge"/, `${rel} missing judge rule`);
    assert.match(text, /wake\.armed=true/, `${rel} missing wake rule`);
    assert.match(text, /禁止原地轮询/, `${rel} missing no-polling rule`);
  }

  const list = await handleWorkerList({});
  assert.ok(list.apiAgent && typeof list.apiAgent === "object");
  assert.equal("apiKey" in list.apiAgent, false);
  assert.equal("apiKeyMasked" in list.apiAgent, false);
  assert.equal(typeof list.apiAgent.keySource, "string");
  assert.equal(typeof list.apiAgent.provider, "string");
  assert.equal(typeof list.apiAgent.model, "string");
  assert.ok(Array.isArray(list.apiAgent.enabledRoles));

  const status = await handleToolCall("api_agent", { role: "status" });
  assert.equal(status.ok, true);
  assert.equal("apiKey" in status, false);
  assert.equal(typeof status.keySource, "string");
  const bad = await handleToolCall("api_agent", { role: "wat" });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, "unknown_role");
});

test("server instructions, worker_send description, and rule files enforce specialty hard gate / anti-cross-role rules", () => {
  assert.match(INSTRUCTIONS, /严格按专长硬派，严禁串岗/);
  assert.match(INSTRUCTIONS, /前端\/UI\/HTML\/CSS/);
  assert.match(INSTRUCTIONS, /必须派 gemini-web/);
  assert.match(INSTRUCTIONS, /严禁派给 deepseek/);
  assert.match(INSTRUCTIONS, /paused_by_policy/);
  assert.match(INSTRUCTIONS, /派活前强制 3 问自检/);
  assert.match(INSTRUCTIONS, /同一文件\/同一 UI 目录/);
  assert.match(INSTRUCTIONS, /后端\/API\/CLI\/脚本\/数据层/);
  assert.match(INSTRUCTIONS, /必须派 doubao/);

  const workerSend = TOOLS.find((t) => t.name === "worker_send");
  assert.ok(workerSend);
  assert.match(workerSend.description, /Hard specialty gate/);
  assert.match(workerSend.description, /前端\/UI\/HTML\/CSS/);
  assert.match(workerSend.description, /必须派 gemini-web/);
  assert.match(workerSend.description, /严禁派给 deepseek/);
  assert.match(workerSend.description, /paused_by_policy/);
  assert.match(workerSend.description, /后端\/API\/CLI\/脚本\/数据层/);
  assert.match(workerSend.description, /必须派 opencode/);
  assert.match(workerSend.description, /必须派 doubao/);
  assert.match(workerSend.description, /大源码侦察先调 api_agent\(role='scout'\)/);

  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  for (const rel of [
    "rules/agent-commander.md",
    "plugin/rules/AGENTS.md",
    "plugin/skills/commander-delegate/SKILL.md",
  ]) {
    const text = fs.readFileSync(path.join(root, rel), "utf8");
    assert.match(text, /严格按专长硬派，严禁串岗/, `${rel} missing hard routing gate`);
    assert.match(text, /必须派 `gemini-web`/, `${rel} missing gemini-web UI gate`);
    assert.match(text, /严禁派给 `opencode` 或 `deepseek`/, `${rel} missing deepseek cross-role ban`);
    assert.match(text, /严禁总指挥自己包办/, `${rel} missing commander self-do ban`);
    assert.match(text, /paused_by_policy/, `${rel} missing degraded-mode exception`);
    assert.match(text, /派活前强制 3 问自检/, `${rel} missing 3-question check`);
    for (const mark of ["①", "②", "③"]) {
      assert.ok(text.includes(mark), `${rel} missing self-check item ${mark}`);
    }
    assert.match(text, /同一文件\/同一 UI 目录/, `${rel} missing shared-file boundary rule`);
    assert.match(text, /后端 \/ API \/ CLI \/ 脚本 \/ 数据层/, `${rel} missing backend routing`);
    assert.match(text, /画图 \/ 配图 \/ 图像处理 \/ 视觉素材/, `${rel} missing doubao routing`);
    assert.match(text, /api_agent\(role="scout"\)/, `${rel} missing scout rule`);
    assert.match(text, /api_agent\(role="reviewer"\)/, `${rel} missing reviewer rule`);
    assert.match(text, /api_agent\(role="judge"\)/, `${rel} missing judge rule`);
    assert.match(text, /wake\.armed=true/, `${rel} missing immediate-stop wake rule`);
    assert.match(text, /禁止原地轮询/, `${rel} missing no-polling rule`);
    assert.match(text, /单行或分号串联/, `${rel} missing gemini single-line hint`);
    assert.match(text, /裸换行/, `${rel} missing bare-newline reminder`);
  }
  const skill = fs.readFileSync(
    path.join(root, "plugin/skills/commander-delegate/SKILL.md"),
    "utf8"
  );
  assert.match(skill, /## 派活前强制 3 问自检/);
  const agents = fs.readFileSync(path.join(root, "plugin/rules/AGENTS.md"), "utf8");
  assert.match(agents, /\*\*派活前强制 3 问自检\*\*/);
});

test("server instructions and worker_send description warn about gemini-web bare newlines", () => {
  assert.match(INSTRUCTIONS, /gemini-web[^\n]*换行/);
  assert.match(INSTRUCTIONS, /单行/);
  const workerSend = TOOLS.find((t) => t.name === "worker_send");
  assert.ok(workerSend);
  assert.match(workerSend.description, /For gemini-web[^.]*newlines/i);
  assert.match(workerSend.description, /single-line/i);
});

test("worker_list default is compact; verbose restores duties and routing; output serialization is single-line", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "acm-list-test-"));
  const saved = {
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
    DSH_HOME: process.env.DSH_HOME,
    BRIDGE_URL: process.env.AGENT_COMMANDER_DSH_BRIDGE_URL,
  };
  process.env.USERPROFILE = tmp;
  process.env.HOME = tmp;
  process.env.DSH_HOME = path.join(tmp, ".dsh");
  process.env.AGENT_COMMANDER_DSH_BRIDGE_URL = "http://127.0.0.1:1";
  try {
    const compactList = await handleWorkerList({});
    assert.equal(compactList.workers.length, 5);
    assert.equal(compactList.routing, undefined);
    for (const w of compactList.workers) {
      assert.equal(typeof w.worker, "string");
      assert.equal(typeof w.available, "boolean");
      assert.equal(typeof w.role, "string");
      assert.equal(w.duties, undefined);
      assert.equal(w.label, undefined);
      assert.equal(w.binary, undefined);
      assert.equal(w.executableFound, undefined);
      assert.equal(w.cdpPort, undefined);
      assert.equal(w.autoLaunch, undefined);
      if (w.available) assert.equal(w.note, undefined);
      else assert.equal(typeof w.note, "string");
    }

    const viaTool = await handleToolCall("worker_list", {});
    assert.deepEqual(viaTool, compactList);

    const verboseList = await handleToolCall("worker_list", { verbose: true });
    assert.equal(verboseList.workers.length, 5);
    assert.equal(verboseList.routing.length, 5);
    for (const w of verboseList.workers) {
      assert.ok(Array.isArray(w.duties));
      assert.equal(typeof w.label, "string");
    }
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      const key = name === "BRIDGE_URL" ? "AGENT_COMMANDER_DSH_BRIDGE_URL" : name;
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("formatToolResultText is compact single-line JSON, strips null/empty, verbose keeps full object", () => {
  const out = {
    ok: false,
    exitCode: 0,
    available: false,
    gone: null,
    empty: [],
    emptyString: "",
    nested: { keep: true, drop: null, empty: "" },
  };
  const compact = formatToolResultText(out, false);
  assert.equal(compact.includes("\n"), false);
  assert.deepEqual(JSON.parse(compact), {
    ok: false,
    exitCode: 0,
    available: false,
    nested: { keep: true },
  });
  const verbose = formatToolResultText(out, true);
  assert.equal(verbose.includes("\n"), false);
  assert.deepEqual(JSON.parse(verbose), out);
});

test("worker_status via handleToolCall is compact (no promptPreview) and doubao_control validates action", async () => {
  const codexStatus = await handleToolCall("worker_status", { worker: "codex" });
  assert.equal(codexStatus.worker, "codex");
  assert.equal(typeof codexStatus.state, "string");
  assert.equal("promptPreview" in codexStatus, false);

  const unknown = await handleToolCall("doubao_control", { action: "wat" });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error, "unknown_action");
  assert.ok(Array.isArray(unknown.actions));
  assert.ok(unknown.actions.includes("inspect"));
});

async function withTempCommanderConfig(config, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-server-policy-"));
  const file = path.join(dir, "config.json");
  const traceFile = path.join(dir, "trace.jsonl");
  const previous = process.env.AGENT_COMMANDER_CONFIG;
  const previousTrace = process.env.AGENT_COMMANDER_TRACE;
  process.env.AGENT_COMMANDER_CONFIG = file;
  process.env.AGENT_COMMANDER_TRACE = traceFile;
  saveConfig(config, { env: { AGENT_COMMANDER_CONFIG: file } });
  try {
    return await fn({ dir, file });
  } finally {
    if (previous === undefined) delete process.env.AGENT_COMMANDER_CONFIG;
    else process.env.AGENT_COMMANDER_CONFIG = previous;
    if (previousTrace === undefined) delete process.env.AGENT_COMMANDER_TRACE;
    else process.env.AGENT_COMMANDER_TRACE = previousTrace;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("worker_list honors policy custom role and paused_by_policy in compact/verbose modes", async () => {
  await withTempCommanderConfig(
    {
      policy: {
        workers: {
          deepseek: { role: "后端与发布负责人" },
          doubao: { enabled: false },
          "gemini-web": { role: "前端设计官" },
        },
      },
    },
    async () => {
      const compact = await handleWorkerList({});
      const deepseek = compact.workers.find((w) => w.worker === "deepseek");
      assert.equal(deepseek.role, "后端与发布负责人");
      assert.equal(deepseek.enabled, true);
      assert.equal(deepseek.policyEnabled, true);
      const gemini = compact.workers.find((w) => w.worker === "gemini-web");
      assert.equal(gemini.role, "前端设计官");
      const doubao = compact.workers.find((w) => w.worker === "doubao");
      assert.equal(doubao.enabled, false);
      assert.equal(doubao.policyEnabled, false);
      assert.equal(doubao.note, "paused_by_policy");
      assert.equal(typeof doubao.available, "boolean");

      const verbose = await handleWorkerList({ verbose: true });
      const deepseekVerbose = verbose.workers.find((w) => w.worker === "deepseek");
      assert.equal(deepseekVerbose.role, "后端与发布负责人");
      assert.ok(Array.isArray(deepseekVerbose.duties));
      const doubaoVerbose = verbose.workers.find((w) => w.worker === "doubao");
      assert.equal(doubaoVerbose.enabled, false);
      assert.equal(doubaoVerbose.policyEnabled, false);
      assert.equal(doubaoVerbose.note, "paused_by_policy");
      assert.equal(typeof doubaoVerbose.available, "boolean");
    }
  );
});

test("worker_send blocks disabled workers before invoking adapters", async () => {
  await withTempCommanderConfig(
    {
      policy: {
        workers: {
          codex: { enabled: false },
          "gemini-web": { enabled: false },
        },
      },
    },
    async () => {
      const blocked = await handleWorkerSend({ worker: "codex", prompt: "hello" });
      assert.equal(blocked.worker, "codex");
      assert.equal(blocked.ok, false);
      assert.equal(blocked.reason, "worker_disabled_by_policy");
      assert.match(blocked.message, /codex/);
      assert.match(blocked.message, /policy/);

      const aliasBlocked = await handleWorkerSend({
        worker: "gemini",
        prompt: "hello",
        dryRun: true,
      });
      assert.equal(aliasBlocked.worker, "gemini-web");
      assert.equal(aliasBlocked.ok, false);
      assert.equal(aliasBlocked.reason, "worker_disabled_by_policy");
    }
  );
});

test("worker_send rewrites prompts with policy, skips DSH slash commands and dryRun, and previews policyApplied", async () => {
  const sends = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = null;
    try {
      body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
    } catch {}
    const send = (obj) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (url.pathname === "/health") {
      return send({ ok: true, name: "dsh-commander-bridge", version: "1.1.3" });
    }
    if (url.pathname === "/session/create") {
      return send({
        ok: true,
        sessionId: "sess-policy-1",
        cwd: process.cwd(),
        permission: "danger-full-access",
      });
    }
    if (url.pathname === "/send") {
      sends.push(body);
      return send({ ok: true });
    }
    return send({ ok: false, error: "not_found" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const prevBridge = process.env.AGENT_COMMANDER_DSH_BRIDGE_URL;
  const prevCwd = process.env.DSH_DEFAULT_CWD;
  const prevCodexBin = process.env.CODEX_BIN;
  const prevConversation = process.env.ANTIGRAVITY_CONVERSATION_ID;
  process.env.AGENT_COMMANDER_DSH_BRIDGE_URL = `http://127.0.0.1:${port}`;
  process.env.DSH_DEFAULT_CWD = process.cwd();
  process.env.CODEX_BIN = process.execPath;
  // Pin the owner conversation so this unit test never probes the real
  // Antigravity language server for RUNNING conversations.
  process.env.ANTIGRAVITY_CONVERSATION_ID = "conv-policy-test";
  try {
    await withTempCommanderConfig(
      {
        policy: {
          globalPrefix: "GLOBAL-PRE",
          globalSuffix: "GLOBAL-SUF",
          workers: {
            deepseek: { promptPrefix: "DS-PRE", promptSuffix: "DS-SUF" },
            codex: { promptPrefix: "CX-PRE", promptSuffix: "CX-SUF" },
          },
        },
      },
      async () => {
        const normal = await handleWorkerSend({
          worker: "deepseek",
          prompt: "do the work",
          noWake: true,
        });
        assert.equal(normal.ok, true);
        assert.equal(normal.policyApplied, true);
        assert.equal(
          sends[0].text,
          "GLOBAL-PRE\n\nDS-PRE\n\ndo the work\n\nDS-SUF\n\nGLOBAL-SUF"
        );

        const slash = await handleWorkerSend({
          worker: "deepseek",
          prompt: "/compact",
          noWake: true,
        });
        assert.equal(slash.ok, true);
        assert.equal(slash.policyApplied, false);
        assert.equal(sends[1].text, "/compact");

        const dryRun = await handleWorkerSend({
          worker: "codex",
          prompt: "preview only",
          dryRun: true,
        });
        assert.equal(dryRun.ok, true);
        assert.equal(dryRun.dryRun, true);
        assert.equal(dryRun.policyApplied, true);
        assert.equal(sends.length, 2, "dryRun must not send to the adapter");
      }
    );
  } finally {
    if (prevBridge === undefined) delete process.env.AGENT_COMMANDER_DSH_BRIDGE_URL;
    else process.env.AGENT_COMMANDER_DSH_BRIDGE_URL = prevBridge;
    if (prevCwd === undefined) delete process.env.DSH_DEFAULT_CWD;
    else process.env.DSH_DEFAULT_CWD = prevCwd;
    if (prevCodexBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = prevCodexBin;
    if (prevConversation === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
    else process.env.ANTIGRAVITY_CONVERSATION_ID = prevConversation;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }
});

// ---------------------------------------------------------------------------
// Lane B audit regressions (P0-1, P0-3, P1-13, P1-14, P1-19, P1-21, P2-9)
// ---------------------------------------------------------------------------

async function withServerTempEnv(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acm-server-lane-b-"));
  const keys = [
    "AGENT_COMMANDER_JOBS",
    "AGENT_COMMANDER_INBOX",
    "AGENT_COMMANDER_TRACE",
    "AGENT_COMMANDER_LEASES",
    "AGENT_COMMANDER_CONFIG",
    "ANTIGRAVITY_CONVERSATION_ID",
  ];
  const saved = {};
  for (const key of keys) saved[key] = process.env[key];
  process.env.AGENT_COMMANDER_JOBS = path.join(dir, "jobs.json");
  process.env.AGENT_COMMANDER_INBOX = path.join(dir, "inbox.json");
  process.env.AGENT_COMMANDER_TRACE = path.join(dir, "trace.jsonl");
  process.env.AGENT_COMMANDER_LEASES = path.join(dir, "leases.json");
  process.env.AGENT_COMMANDER_CONFIG = path.join(dir, "no-such-config.json");
  delete process.env.ANTIGRAVITY_CONVERSATION_ID;
  try {
    return await fn({ dir });
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeSpyWakeManager({ armed = true, reason = null, baseline = null } = {}) {
  const arms = [];
  const observes = [];
  const baselineCalls = [];
  return {
    arms,
    observes,
    baselineCalls,
    arm(params) {
      arms.push(params);
      const ok = typeof armed === "function" ? armed(params, arms.length) : armed;
      if (ok) {
        return { armed: true, conversationId: params.conversationId || null, reason: null, key: params.key };
      }
      return {
        armed: false,
        conversationId: params.conversationId || null,
        reason: typeof reason === "string" ? reason : "conversation_not_detected",
        key: params.key,
      };
    },
    observe(...args) {
      observes.push(args);
    },
    get() {
      return null;
    },
    getBaseline(...args) {
      baselineCalls.push(args);
      return typeof baseline === "function" ? baseline(...args) : baseline;
    },
    describe() {
      return [];
    },
    close() {},
  };
}

function makeFakeWebWorker({ name = "gemini-web", kind = "browser-cdp", sendImpl, statusImpl } = {}) {
  const calls = { send: [], status: [] };
  return {
    name,
    kind,
    calls,
    async status(args) {
      calls.status.push(args);
      if (statusImpl) return await statusImpl(args, calls.status.length);
      return {
        ok: true,
        worker: name,
        state: "idle",
        targetId: args.targetId || "T1",
        sessionId: args.sessionId || "S1",
        responseCount: 1,
        lastResponseTail: "baseline",
      };
    },
    async send(args) {
      calls.send.push(args);
      if (sendImpl) return await sendImpl(args, calls.send.length);
      return {
        ok: true,
        sent: true,
        worker: name,
        targetId: args.targetId || "T1",
        sessionId: args.sessionId || "S1",
      };
    },
  };
}

test("P0-1: resolveOwnerConversationBinding never guesses between multiple RUNNING conversations", async () => {
  await withServerTempEnv(async () => {
    let detectCalls = 0;
    const okTransport = { ok: true, lsAddress: "http://127.0.0.1:9", csrfToken: "x" };
    const twoRunning = async () => {
      detectCalls += 1;
      return {
        ok: false,
        conversationId: "",
        reason: "conversation_not_detected",
        runningCount: 2,
        runningIds: ["conv-A", "conv-B"],
      };
    };
    const explicit = await resolveOwnerConversationBinding(
      { conversationId: "conv-X" },
      { transport: okTransport, detect: twoRunning }
    );
    assert.deepEqual(explicit, { conversationId: "conv-X", source: "explicit", ambiguous: false });
    assert.equal(detectCalls, 0, "explicit conversationId must not trigger detection");

    process.env.ANTIGRAVITY_CONVERSATION_ID = "conv-ENV";
    const fromEnv = await resolveOwnerConversationBinding(
      {},
      { transport: { ok: false }, detect: twoRunning }
    );
    assert.equal(fromEnv.conversationId, "conv-ENV");
    assert.equal(fromEnv.source, "explicit");
    assert.equal(fromEnv.ambiguous, false);
    assert.equal(detectCalls, 0, "env conversation id must not trigger detection");
    delete process.env.ANTIGRAVITY_CONVERSATION_ID;

    const noTransport = await resolveOwnerConversationBinding(
      {},
      { transport: { ok: false, reason: "antigravity_ls_not_found" }, detect: twoRunning }
    );
    assert.equal(noTransport.conversationId, "");
    assert.equal(noTransport.source, "none");
    assert.equal(noTransport.ambiguous, false);
    assert.equal(noTransport.transportOk, false);
    assert.equal(detectCalls, 0);

    const ambiguous = await resolveOwnerConversationBinding(
      {},
      { transport: okTransport, detect: twoRunning }
    );
    assert.equal(ambiguous.conversationId, "");
    assert.equal(ambiguous.source, "auto");
    assert.equal(ambiguous.ambiguous, true);
    assert.equal(ambiguous.reason, "conversation_not_detected");
    assert.equal(ambiguous.runningCount, 2);
    assert.equal(detectCalls, 1);

    const unique = await resolveOwnerConversationBinding(
      {},
      {
        transport: okTransport,
        detect: async () => ({
          ok: true,
          conversationId: "conv-A",
          reason: null,
          runningCount: 1,
          runningIds: ["conv-A"],
        }),
      }
    );
    assert.equal(unique.conversationId, "conv-A");
    assert.equal(unique.source, "auto");
    assert.equal(unique.ambiguous, false);
    assert.equal(unique.runningCount, 1);

    const none = await resolveOwnerConversationBinding(
      {},
      {
        transport: okTransport,
        detect: async () => ({
          ok: false,
          conversationId: "",
          reason: "conversation_not_detected",
          runningCount: 0,
          runningIds: [],
        }),
      }
    );
    assert.equal(none.conversationId, "");
    assert.equal(none.source, "auto");
    assert.equal(none.ambiguous, false);
    assert.equal(none.reason, "conversation_not_detected");
    assert.equal(none.runningCount, 0);

    const asString = await resolveOwnerConversationBinding(
      {},
      { transport: okTransport, detect: async () => "conv-STR" }
    );
    assert.equal(asString.conversationId, "conv-STR");
    assert.equal(asString.ambiguous, false);

    const thrown = await resolveOwnerConversationBinding(
      {},
      {
        transport: okTransport,
        detect: async () => {
          throw new Error("boom");
        },
      }
    );
    assert.equal(thrown.conversationId, "");
    assert.equal(thrown.error, "detect_failed");
  });
});

test("P0-1: handleWorkerSend refuses an ambiguous owner binding before send/lease/arm", async () => {
  await withServerTempEnv(async () => {
    const worker = makeFakeWebWorker();
    const wm = makeSpyWakeManager();
    const okTransport = { ok: true, lsAddress: "http://127.0.0.1:9", csrfToken: "x" };
    const result = await handleWorkerSend(
      { worker: "gemini-web", prompt: "do it" },
      {
        getWorker: () => worker,
        wakeManager: wm,
        config: {},
        resolveTransport: () => okTransport,
        detect: async () => ({
          ok: false,
          conversationId: "",
          reason: "conversation_not_detected",
          runningCount: 3,
          runningIds: ["a", "b", "c"],
        }),
      }
    );
    assert.equal(result.worker, "gemini-web");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "conversation_not_detected");
    assert.match(result.message, /3 个 RUNNING/);
    assert.match(result.message, /ANTIGRAVITY_CONVERSATION_ID/);
    assert.equal(worker.calls.send.length, 0);
    assert.equal(worker.calls.status.length, 0);
    assert.equal(wm.arms.length, 0);
    assert.deepEqual(listActiveLeases(), []);

    // dryRun is still allowed through, but does not bind/lease/arm.
    const dryWorker = makeFakeWebWorker({
      sendImpl: async (args) => ({ ok: true, sent: false, dryRun: true, worker: "gemini-web" }),
    });
    const dry = await handleWorkerSend(
      { worker: "gemini-web", prompt: "do it", dryRun: true },
      {
        getWorker: () => dryWorker,
        wakeManager: wm,
        config: {},
        resolveTransport: () => okTransport,
        detect: async () => ({
          ok: false,
          conversationId: "",
          reason: "conversation_not_detected",
          runningCount: 2,
        }),
      }
    );
    assert.equal(dry.dryRun, true);
    assert.equal(dryWorker.calls.send.length, 1);
    assert.ok(!dryWorker.calls.send[0].conversationId);
    assert.equal(wm.arms.length, 0);
    assert.deepEqual(listActiveLeases(), []);
  });
});

test("P0-1: zero RUNNING conversations still sends without binding or arming wake", async () => {
  await withServerTempEnv(async () => {
    const worker = makeFakeWebWorker();
    const wm = makeSpyWakeManager({
      // Mirror the real wake manager: without a conversationId wake cannot arm.
      armed: (params) => Boolean(params.conversationId),
      reason: "conversation_not_detected",
    });
    const result = await handleWorkerSend(
      { worker: "gemini-web", prompt: "still send" },
      {
        getWorker: () => worker,
        wakeManager: wm,
        config: {},
        resolveTransport: () => ({ ok: true }),
        detect: async () => ({
          ok: false,
          conversationId: "",
          reason: "conversation_not_detected",
          runningCount: 0,
          runningIds: [],
        }),
      }
    );
    assert.equal(result.ok, true);
    assert.equal(result.wake.armed, false);
    assert.equal(result.wake.reason, "conversation_not_detected");
    assert.equal(worker.calls.send.length, 1);
    assert.equal(worker.calls.send[0].conversationId, undefined);
    assert.equal(wm.arms.length, 1);
    assert.equal(wm.arms[0].conversationId, "");
    assert.deepEqual(listActiveLeases(), [], "no owner conversation => no lease");
  });
});

test("P0-3: noWake gemini dispatch keeps its lease and returns wake disabled", async () => {
  await withServerTempEnv(async () => {
    const worker = makeFakeWebWorker();
    const wm = makeSpyWakeManager();
    const result = await handleWorkerSend(
      {
        worker: "gemini-web",
        prompt: "build page",
        conversationId: "conv-A",
        targetId: "T1",
        sessionId: "S1",
        noWake: true,
      },
      { getWorker: () => worker, wakeManager: wm, config: {}, resolveTransport: () => ({ ok: false }) }
    );
    assert.equal(result.ok, true);
    assert.equal(result.sent, true);
    assert.deepEqual(result.wake, { armed: false, reason: "disabled" });
    assert.equal(wm.arms.length, 0);
    const jobKey = worker.calls.send[0].jobKey;
    assert.ok(typeof jobKey === "string" && jobKey.startsWith("gemini-web:web:"));
    const leases = listActiveLeases();
    assert.equal(leases.length, 2, "gemini-web tab + chat leases must survive noWake");
    assert.ok(leases.every((lease) => lease.jobKey === jobKey));
    assert.ok(leases.every((lease) => lease.conversationId === "conv-A"));
    assert.deepEqual(
      leases.map((lease) => lease.resourceKey).sort(),
      ["gemini-web:chat:S1", "gemini-web:tab:T1"]
    );

    // observing the finished snapshot releases exactly those leases
    const released = releaseObservedWebLeases(
      "gemini-web",
      { ok: true, state: "idle", targetId: "T1", sessionId: "S1" },
      "conv-A"
    );
    assert.equal(released, 2);
    assert.deepEqual(listActiveLeases(), []);
  });
});

test("P0-3: unarmed wake keeps the lease; worker_status observe releases it", async () => {
  await withServerTempEnv(async () => {
    const worker = makeFakeWebWorker();
    const wmArm = makeSpyWakeManager({ armed: false, reason: "antigravity_wake_unavailable" });
    const result = await handleWorkerSend(
      {
        worker: "gemini-web",
        prompt: "build page",
        conversationId: "conv-A",
        targetId: "T1",
        sessionId: "S1",
      },
      {
        getWorker: () => worker,
        wakeManager: wmArm,
        config: {},
        resolveTransport: () => ({ ok: false, reason: "antigravity_ls_not_found" }),
      }
    );
    assert.equal(result.ok, true);
    assert.deepEqual(result.wake, { armed: false, reason: "antigravity_wake_unavailable" });
    assert.equal(wmArm.arms.length, 1);
    assert.equal(wmArm.arms[0].conversationId, "conv-A");
    const jobKey = worker.calls.send[0].jobKey;
    let leases = listActiveLeases();
    assert.equal(leases.length, 2, "unarmed wake must NOT release the new lease");
    assert.ok(leases.every((lease) => lease.jobKey === jobKey && lease.conversationId === "conv-A"));

    const wmStatus = makeSpyWakeManager();
    const status = await handleToolCall(
      "worker_status",
      { worker: "gemini-web", conversationId: "conv-A", targetId: "T1", sessionId: "S1" },
      { getWorker: () => worker, wakeManager: wmStatus }
    );
    assert.equal(status.worker, "gemini-web");
    assert.equal(wmStatus.observes.length, 1);
    assert.equal(wmStatus.observes[0][0], "gemini-web");
    leases = listActiveLeases();
    assert.deepEqual(leases, [], "worker_status observe must release the finished task's lease");
  });
});

test("P0-3: failed or dryRun gemini dispatch leaves no lease behind", async () => {
  await withServerTempEnv(async () => {
    const failedWorker = makeFakeWebWorker({
      sendImpl: async () => ({ ok: false, sent: false, error: "send_failed", worker: "gemini-web" }),
    });
    const wm = makeSpyWakeManager();
    const failed = await handleWorkerSend(
      { worker: "gemini-web", prompt: "x", conversationId: "conv-A", targetId: "T1", sessionId: "S1", noWake: true },
      { getWorker: () => failedWorker, wakeManager: wm, config: {}, resolveTransport: () => ({ ok: false }) }
    );
    assert.equal(failed.ok, false);
    assert.equal(failed.error, "send_failed");
    assert.deepEqual(listActiveLeases(), []);

    const throwingWorker = makeFakeWebWorker({
      sendImpl: async () => {
        throw new Error("bridge down");
      },
    });
    await assert.rejects(
      () =>
        handleWorkerSend(
          { worker: "gemini-web", prompt: "x", conversationId: "conv-A", targetId: "T1", sessionId: "S1" },
          { getWorker: () => throwingWorker, wakeManager: wm, config: {}, resolveTransport: () => ({ ok: false }) }
        ),
      /bridge down/
    );
    assert.deepEqual(listActiveLeases(), []);

    const dryWorker = makeFakeWebWorker({
      sendImpl: async () => ({ ok: true, sent: false, dryRun: true, worker: "gemini-web" }),
    });
    const dry = await handleWorkerSend(
      { worker: "gemini-web", prompt: "x", conversationId: "conv-A", targetId: "T1", sessionId: "S1", dryRun: true },
      { getWorker: () => dryWorker, wakeManager: wm, config: {}, resolveTransport: () => ({ ok: false }) }
    );
    assert.equal(dry.dryRun, true);
    assert.deepEqual(listActiveLeases(), []);
  });
});

test("P0-3: gemini_send delegates to handleWorkerSend (policy + wake + lease semantics)", async () => {
  await withServerTempEnv(async () => {
    const worker = makeFakeWebWorker();
    const wm = makeSpyWakeManager();
    const result = await handleToolCall(
      "gemini_send",
      {
        prompt: "fix header",
        conversationId: "conv-A",
        targetId: "T1",
        sessionId: "S1",
        noWake: true,
      },
      {
        getWorker: () => worker,
        wakeManager: wm,
        config: { policy: { workers: { "gemini-web": { promptPrefix: "UI-PRE" } } } },
        resolveTransport: () => ({ ok: false }),
      }
    );
    assert.equal(result.worker, "gemini-web");
    assert.equal(result.ok, true);
    assert.equal(result.sent, true);
    assert.equal(result.policyApplied, true);
    assert.deepEqual(result.wake, { armed: false, reason: "disabled" });
    assert.match(worker.calls.send[0].prompt, /UI-PRE/);
    assert.match(worker.calls.send[0].prompt, /fix header/);
    const jobKey = worker.calls.send[0].jobKey;
    const leases = listActiveLeases();
    assert.equal(leases.length, 2);
    assert.ok(leases.every((lease) => lease.jobKey === jobKey && lease.conversationId === "conv-A"));
    assert.equal(wm.arms.length, 0);
  });
});

test("P1-13: repeated deepseek dispatch gets unique wake key/jobId and keeps sessionId", async () => {
  await withServerTempEnv(async () => {
    const sends = [];
    const statusCalls = [];
    const worker = {
      name: "deepseek",
      kind: "cli",
      async status(args) {
        statusCalls.push(args);
        return { ok: true, worker: "deepseek", jobId: "sess-1", sessionId: "sess-1", state: "idle" };
      },
      async send(args) {
        sends.push(args);
        return { ok: true, sent: true, jobId: "sess-1", sessionId: "sess-1" };
      },
    };
    const wm = makeSpyWakeManager({ armed: false, reason: "conversation_not_detected" });
    const options = {
      getWorker: () => worker,
      wakeManager: wm,
      config: {},
      resolveTransport: () => ({ ok: false }),
    };
    const first = await handleWorkerSend(
      { worker: "deepseek", prompt: "one", sessionId: "sess-1", conversationId: "conv-A" },
      options
    );
    const second = await handleWorkerSend(
      { worker: "deepseek", prompt: "two", sessionId: "sess-1", conversationId: "conv-A" },
      options
    );
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(wm.arms.length, 2);
    const [a, b] = wm.arms;
    assert.notEqual(a.key, b.key);
    assert.notEqual(a.jobId, b.jobId);
    assert.match(a.jobId, /^sess-1#\d+$/);
    assert.match(b.jobId, /^sess-1#\d+$/);
    assert.equal(a.key, `deepseek:${a.jobId}`);
    assert.equal(b.key, `deepseek:${b.jobId}`);
    assert.equal(a.sessionId, "sess-1");
    assert.equal(b.sessionId, "sess-1");
    assert.equal(a.adapterJobId, "sess-1");
    assert.equal(b.adapterJobId, "sess-1");
    assert.equal(a.kind, "cli");
    assert.equal(b.kind, "cli");

    // Poll closures read the LIVE ctx target/session/url/conversation values.
    await a.poll();
    await a.poll({
      adapterJobId: "sess-1",
      jobId: "sess-1",
      sessionId: "sess-1-new",
    });
    const call1 = statusCalls[statusCalls.length - 2];
    const call2 = statusCalls[statusCalls.length - 1];
    assert.equal(call1.jobId, "sess-1");
    assert.equal(call1.sessionId, "sess-1");
    assert.equal(call2.jobId, "sess-1");
    assert.equal(call2.sessionId, "sess-1-new");

    // Trace dispatch events use the unique dispatch key.
    const traceLines = fs
      .readFileSync(process.env.AGENT_COMMANDER_TRACE, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    const dispatched = traceLines.filter((ev) => ev.kind === "dispatch" && ev.to === "deepseek");
    assert.equal(dispatched.length, 2);
    assert.equal(dispatched[0].jobKey, a.key);
    assert.equal(dispatched[1].jobKey, b.key);
  });
});

test("P1-14: restorePendingJobs atomically claims pending jobs; a racing instance skips", async () => {
  await withServerTempEnv(async () => {
    jobsUpsert({
      key: "deepseek:sess-race",
      worker: "deepseek",
      jobId: "sess-race",
      sessionId: "sess-race",
      kind: "cli",
      conversationId: "conv-A",
      state: "pending",
    });
    // Simulate a record written by a previous process with no live owner.
    assert.equal(jobsReleaseClaim("deepseek:sess-race", getJobsInstanceId()), true);
    const arms = [];
    const wm = {
      get() {
        return null;
      },
      arm(params) {
        arms.push(params);
        return { armed: true, key: params.key };
      },
      observe() {},
      close() {},
    };
    const worker = {
      name: "deepseek",
      kind: "cli",
      async status() {
        return { ok: true, worker: "deepseek", jobId: "sess-race", sessionId: "sess-race", state: "idle" };
      },
    };
    const base = {
      wakeManager: wm,
      getWorker: () => worker,
      resolveTransport: () => ({ ok: true }),
      retryDelaysMs: [],
      sleep: async () => {},
    };
    const raceA = restorePendingJobs({ ...base, instanceId: "proc-A" });
    const raceB = restorePendingJobs({ ...base, instanceId: "proc-B" });
    const [a, b] = await Promise.all([raceA, raceB]);
    assert.equal(arms.length, 1, "only one instance may arm the pending job");
    const restoredCount = a.restored + b.restored;
    const skippedCount = a.skipped + b.skipped;
    assert.equal(restoredCount, 1);
    assert.equal(skippedCount, 1);
    const loser = a.restored === 1 ? b : a;
    assert.equal(loser.claimedByOther, 1);
    assert.equal(loser.restored, 0);
    const winner = a.restored === 1 ? a : b;
    assert.deepEqual(winner.keys, ["deepseek:sess-race"]);
    assert.equal(jobsGet("deepseek:sess-race").state, "pending");

    // A manual claim by another live owner makes restore skip without arming.
    jobsUpsert({
      key: "deepseek:sess-other",
      worker: "deepseek",
      jobId: "sess-other",
      sessionId: "sess-other",
      kind: "cli",
      conversationId: "conv-A",
      state: "pending",
    });
    assert.equal(jobsReleaseClaim("deepseek:sess-other", getJobsInstanceId()), true);
    assert.equal(jobsClaim("deepseek:sess-other", "proc-A").claimed, true);
    const skipSummary = await restorePendingJobs({ ...base, instanceId: "proc-B" });
    // Both pending records (the raced one and the manually claimed one) are
    // owned by a live instance now, so this instance must skip both.
    assert.equal(skipSummary.total, 2);
    assert.equal(skipSummary.skipped, 2);
    assert.equal(skipSummary.claimedByOther, 2);
    assert.equal(skipSummary.restored, 0);
    assert.equal(arms.length, 1, "the already-claimed job must not be armed again");
    assert.equal(jobsGet("deepseek:sess-other").state, "pending");
  });
});

test("P1-14: restorePendingJobs acquires the web lease first and retries arming until restored", async () => {
  await withServerTempEnv(async () => {
    jobsUpsert({
      key: "doubao:web:W1",
      worker: "doubao",
      jobId: null,
      sessionId: "dc-1",
      kind: "web",
      conversationId: "conv-A",
      targetId: "T1",
      urlContains: "/chat",
      baseline: { responseCount: 1, lastResponseTail: "old tail" },
      state: "pending",
    });
    const armParams = [];
    const wm = {
      get() {
        return null;
      },
      arm(params) {
        armParams.push(params);
        return armParams.length < 3
          ? { armed: false, reason: "antigravity_wake_unavailable" }
          : { armed: true, key: params.key };
      },
      observe() {},
      close() {},
    };
    const sleeps = [];
    const statusCalls = [];
    const worker = {
      name: "doubao",
      kind: "desktop-cdp",
      async status(args) {
        statusCalls.push(args);
        return {
          ok: true,
          worker: "doubao",
          state: "idle",
          targetId: args.targetId || "T1",
          sessionId: args.sessionId || "dc-1",
          responseCount: 1,
          lastResponseTail: "old tail",
        };
      },
    };
    const summary = await restorePendingJobs({
      wakeManager: wm,
      getWorker: () => worker,
      resolveTransport: () => ({ ok: true }),
      retryDelaysMs: [0, 0],
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    assert.equal(summary.total, 1);
    assert.equal(summary.restored, 1);
    assert.equal(summary.retried, 2);
    assert.equal(summary.failed, 0);
    assert.equal(summary.notified, 0);
    assert.deepEqual(summary.keys, ["doubao:web:W1"]);
    assert.equal(armParams.length, 3);
    assert.equal(sleeps.length, 2);
    assert.equal(jobsGet("doubao:web:W1").state, "pending");
    const leases = listActiveLeases();
    assert.ok(
      leases.some(
        (lease) =>
          lease.jobKey === "doubao:web:W1" &&
          lease.conversationId === "conv-A" &&
          lease.resourceKey === "doubao:session:dc-1"
      ),
      "restore must re-acquire the web lease before arming and keep it after retries"
    );
    assert.equal(armParams[0].jobId, null);
    assert.equal(armParams[0].sessionId, "dc-1");
    assert.equal(armParams[0].targetId, "T1");
    assert.equal(armParams[0].conversationId, "conv-A");

    // The restored poll closure reads ctx values dynamically.
    await armParams[2].poll({
      targetId: "T9",
      sessionId: "dc-1",
      urlContains: "/chat/new",
      conversationId: "conv-A",
    });
    const live = statusCalls[statusCalls.length - 1];
    assert.equal(live.targetId, "T9");
    assert.equal(live.sessionId, "dc-1");
    assert.equal(live.urlContains, "/chat/new");
    assert.equal(live.conversationId, "conv-A");
    assert.equal(live.includeQuota, false);

    // Without ctx (legacy wake managers) it falls back to persisted values.
    await armParams[2].poll();
    const fallback = statusCalls[statusCalls.length - 1];
    assert.equal(fallback.targetId, "T1");
    assert.equal(fallback.urlContains, "/chat");
  });
});

test("P1-14: exhausted arm retries mark the job failed, notify inbox and keep the lease", async () => {
  await withServerTempEnv(async () => {
    jobsUpsert({
      key: "gemini-web:web:W2",
      worker: "gemini-web",
      jobId: null,
      sessionId: "gc-1",
      kind: "web",
      conversationId: "conv-N",
      targetId: "T2",
      urlContains: null,
      baseline: null,
      state: "pending",
    });
    let armCalls = 0;
    const wm = {
      get() {
        return null;
      },
      arm() {
        armCalls += 1;
        return { armed: false, reason: "conversation_not_detected" };
      },
      observe() {},
      close() {},
    };
    const worker = {
      name: "gemini-web",
      kind: "browser-cdp",
      async status() {
        return { ok: true, worker: "gemini-web", state: "idle", targetId: "T2", sessionId: "gc-1" };
      },
    };
    const summary = await restorePendingJobs({
      wakeManager: wm,
      getWorker: () => worker,
      resolveTransport: () => ({ ok: false, reason: "antigravity_wake_unavailable" }),
      retryDelaysMs: [0, 0],
      sleep: async () => {},
    });
    assert.equal(summary.total, 1);
    assert.equal(summary.restored, 0);
    assert.equal(summary.failed, 1);
    assert.equal(summary.retried, 2);
    assert.equal(summary.notified, 1);
    assert.equal(armCalls, 3);
    const job = jobsGet("gemini-web:web:W2");
    assert.equal(job.state, "failed");
    assert.equal(job.reason, "wake_arm_failed:conversation_not_detected");
    assert.equal(typeof job.finishedAt, "string");
    assert.equal(jobsPending().length, 0);
    const events = inboxList();
    assert.equal(events.length, 1);
    assert.equal(events[0].conversationId, "conv-N");
    assert.equal(events[0].worker, "gemini-web");
    assert.equal(events[0].status, "error");
    assert.equal(events[0].exitCode, null);
    assert.equal(events[0].jobKey, "gemini-web:web:W2");
    assert.equal(events[0].sessionId, "gc-1");
    assert.match(events[0].preview, /\[wake\]/);
    assert.match(events[0].preview, /conversation_not_detected/);
    assert.match(events[0].preview, /worker_status/);
    const leases = listActiveLeases();
    assert.ok(
      leases.some(
        (lease) =>
          lease.jobKey === "gemini-web:web:W2" &&
          lease.conversationId === "conv-N" &&
          lease.resourceKey === "gemini-web:chat:gc-1"
      ),
      "arm failure must retain the pre-acquired lease"
    );
  });
});

test("P1-19: waitForWorker web does not settle on a pre-send idle snapshot (no wall-clock fallback)", async () => {
  await withServerTempEnv(async () => {
    const clock = { t: 10_000 };
    const snapshots = [
      { ok: true, worker: "gemini-web", state: "idle", targetId: "T1", sessionId: "S1", responseCount: 1, lastResponseTail: "old answer" },
      { ok: true, worker: "gemini-web", state: "idle", targetId: "T1", sessionId: "S1", responseCount: 1, lastResponseTail: "old answer" },
      { ok: true, worker: "gemini-web", state: "running", targetId: "T1", sessionId: "S1", responseCount: 1, lastResponseTail: "old answer" },
      { ok: true, worker: "gemini-web", state: "idle", targetId: "T1", sessionId: "S1", responseCount: 2, lastResponseTail: "fresh answer" },
    ];
    const worker = makeFakeWebWorker({
      statusImpl: async () => snapshots[Math.min(worker.calls.status.length - 1, snapshots.length - 1)],
    });
    const wm = makeSpyWakeManager({ baseline: null });
    const result = await waitForWorker(
      { worker: "gemini-web", conversationId: "conv-A", sessionId: "S1", targetId: "T1", timeoutMs: 60000, pollMs: 5000 },
      {
        getWorker: () => worker,
        wakeManager: wm,
        now: () => clock.t,
        sleep: async (ms) => {
          clock.t += Math.max(1, ms);
        },
      }
    );
    assert.equal(result.done, true);
    assert.equal(result.timedOut, false);
    assert.equal(result.lastResponseTail, "fresh answer");
    assert.equal(worker.calls.status.length, 4, "must wait through idle -> running -> idle");
    assert.equal(wm.observes.length, 1);
    assert.equal(wm.observes[0][0], "gemini-web");

    // Endless pre-send idle snapshots must time out with done:false.
    const clock2 = { t: 0 };
    const slow = makeFakeWebWorker({
      statusImpl: async () => ({
        ok: true,
        worker: "gemini-web",
        state: "idle",
        targetId: "T1",
        sessionId: "S1",
        responseCount: 1,
        lastResponseTail: "old answer",
      }),
    });
    const wm2 = makeSpyWakeManager({ baseline: null });
    const timedOut = await waitForWorker(
      { worker: "gemini-web", conversationId: "conv-A", sessionId: "S1", targetId: "T1", timeoutMs: 1000, pollMs: 250 },
      {
        getWorker: () => slow,
        wakeManager: wm2,
        now: () => clock2.t,
        sleep: async (ms) => {
          clock2.t += ms;
        },
      }
    );
    assert.equal(timedOut.done, false);
    assert.equal(timedOut.timedOut, true);
    assert.equal(timedOut.waitedMs, 1000);
    assert.equal(wm2.observes.length, 0);
    assert.ok(slow.calls.status.length >= 4);
  });
});

test("P1-19: waitForWorker web settles on baseline growth/tail change and gets send-time baseline", async () => {
  await withServerTempEnv(async () => {
    const baseline = { responseCount: 3, lastResponseTail: "before send" };
    const wm = makeSpyWakeManager({ baseline });
    const worker = makeFakeWebWorker({
      statusImpl: async () => ({
        ok: true,
        worker: "gemini-web",
        state: "idle",
        targetId: "T1",
        sessionId: "S1",
        responseCount: 4,
        lastResponseTail: "after send",
      }),
    });
    const result = await waitForWorker(
      { worker: "gemini-web", conversationId: "conv-A", sessionId: "S1", targetId: "T1", jobId: "j1", timeoutMs: 5000, pollMs: 1000 },
      { getWorker: () => worker, wakeManager: wm, now: () => 0, sleep: async () => {} }
    );
    assert.equal(result.done, true);
    assert.equal(result.timedOut, false);
    assert.equal(worker.calls.status.length, 1);
    assert.equal(wm.observes.length, 1);
    assert.deepEqual(wm.baselineCalls[0], [
      "gemini-web",
      { jobId: "j1", sessionId: "S1", targetId: "T1", conversationId: "conv-A" },
    ]);

    // No running observation, no growth, same tail -> timeout (not done).
    const wm2 = makeSpyWakeManager({ baseline });
    const worker2 = makeFakeWebWorker({
      statusImpl: async () => ({
        ok: true,
        worker: "gemini-web",
        state: "idle",
        targetId: "T1",
        sessionId: "S1",
        responseCount: 3,
        lastResponseTail: "before send",
      }),
    });
    let t = 0;
    const res2 = await waitForWorker(
      { worker: "gemini-web", conversationId: "conv-A", sessionId: "S1", targetId: "T1", timeoutMs: 1000, pollMs: 250 },
      {
        getWorker: () => worker2,
        wakeManager: wm2,
        now: () => t,
        sleep: async (ms) => {
          t += ms;
        },
      }
    );
    assert.equal(res2.done, false);
    assert.equal(res2.timedOut, true);
    assert.equal(wm2.observes.length, 0);
  });
});

test("P1-19: waitForWorker web ignores permission prompts as tail changes", async () => {
  await withServerTempEnv(async () => {
    const wm = makeSpyWakeManager({ baseline: { responseCount: 1, lastResponseTail: "old" } });
    const promptTail = "要允许 Gemini 使用麦克风吗？ 允许一次 始终允许";
    const worker = makeFakeWebWorker({
      statusImpl: async () => ({
        ok: true,
        worker: "gemini-web",
        state: "waiting_permission",
        targetId: "T1",
        sessionId: "S1",
        responseCount: 1,
        lastResponseTail: promptTail,
        hasPendingPermission: true,
      }),
    });
    let t = 0;
    const result = await waitForWorker(
      { worker: "gemini-web", conversationId: "conv-A", sessionId: "S1", targetId: "T1", timeoutMs: 1000, pollMs: 250 },
      {
        getWorker: () => worker,
        wakeManager: wm,
        now: () => t,
        sleep: async (ms) => {
          t += ms;
        },
      }
    );
    assert.equal(result.done, false);
    assert.equal(result.timedOut, true);
    assert.equal(wm.observes.length, 0);
  });
});

test("P1-19: waitForWorker web waits through ok:false, target mismatch and foreign session until timeout", async () => {
  await withServerTempEnv(async () => {
    const statuses = [
      { ok: false, error: "editor_unavailable", state: "idle", targetId: "T1", sessionId: "S1" },
      { ok: true, worker: "gemini-web", state: "idle", targetId: "T-OTHER", sessionId: "S1", responseCount: 9, lastResponseTail: "wrong tab" },
      { ok: true, worker: "gemini-web", state: "idle", targetId: "T1", sessionId: "S-OTHER", responseCount: 9, lastResponseTail: "wrong chat" },
    ];
    let t = 0;
    const worker = makeFakeWebWorker({
      statusImpl: async (args, count) => statuses[Math.min(count - 1, statuses.length - 1)],
    });
    const wm = makeSpyWakeManager({ baseline: { responseCount: 1, lastResponseTail: "old" } });
    const result = await waitForWorker(
      { worker: "gemini-web", conversationId: "conv-A", sessionId: "S1", targetId: "T1", timeoutMs: 1000, pollMs: 250 },
      {
        getWorker: () => worker,
        wakeManager: wm,
        now: () => t,
        sleep: async (ms) => {
          t += ms;
        },
      }
    );
    assert.equal(result.done, false);
    assert.equal(result.timedOut, true);
    assert.equal(result.waitedMs, 1000);
    assert.equal(wm.observes.length, 0);
    assert.equal(worker.calls.status.length, 5);
  });
});

test("P1-19: waitForWorker pins newChat tab/session and the final quota refresh never reopens /app", async () => {
  await withServerTempEnv(async () => {
    const seen = [];
    const worker = makeFakeWebWorker({
      statusImpl: async (args, count) => {
        seen.push({ ...args });
        if (count === 1) {
          return {
            ok: true,
            worker: "gemini-web",
            state: "running",
            targetId: "TNEW",
            sessionId: "SNEW",
            responseCount: 1,
            lastResponseTail: "boot",
          };
        }
        if (args.includeQuota === true) {
          return {
            ok: true,
            worker: "gemini-web",
            state: "idle",
            targetId: "TNEW",
            sessionId: "SNEW",
            responseCount: 1,
            lastResponseTail: "quota final",
            quota: { fiveHour: 88 },
          };
        }
        return {
          ok: true,
          worker: "gemini-web",
          state: "idle",
          targetId: "TNEW",
          sessionId: "SNEW",
          responseCount: 1,
          lastResponseTail: "final answer",
        };
      },
    });
    let t = 0;
    const wm = makeSpyWakeManager({ baseline: null });
    const result = await waitForWorker(
      { worker: "gemini-web", conversationId: "conv-A", newChat: true, includeQuota: true, timeoutMs: 5000, pollMs: 1000 },
      {
        getWorker: () => worker,
        wakeManager: wm,
        now: () => t,
        sleep: async (ms) => {
          t += ms;
        },
      }
    );
    assert.equal(result.done, true);
    assert.equal(result.timedOut, false);
    assert.equal(result.lastResponseTail, "quota final");
    assert.equal(seen.length, 3);
    assert.equal(seen[0].newChat, true);
    assert.equal(seen[1].newChat, undefined);
    assert.equal(seen[1].targetId, "TNEW");
    assert.equal(seen[1].sessionId, "SNEW");
    assert.equal(seen[1].includeQuota, false);
    assert.equal(seen[2].includeQuota, true);
    assert.equal(seen[2].newChat, undefined);
    assert.equal(seen[2].targetId, "TNEW");
    assert.equal(seen[2].sessionId, "SNEW");
    assert.equal(wm.observes.length, 1);
  });
});

test("P1-19: waitForWorker CLI requires ok!==false, matching jobId and job info before settling", async () => {
  await withServerTempEnv(async () => {
    const statuses = [
      { ok: false, jobId: "sess-1", sessionId: "sess-1", state: "idle", error: "bridge_unavailable" },
      { ok: true, jobId: "sess-OTHER", sessionId: "sess-OTHER", state: "idle" },
      { ok: true, jobId: "sess-1", sessionId: "sess-1", state: "running" },
      { ok: true, jobId: "sess-1", sessionId: "sess-1", state: "idle", exitCode: 0, stdoutTail: "done" },
    ];
    const statusCalls = [];
    const worker = {
      name: "deepseek",
      kind: "cli",
      async status(args) {
        statusCalls.push(args);
        return statuses[Math.min(statusCalls.length - 1, statuses.length - 1)];
      },
    };
    const wm = makeSpyWakeManager();
    let t = 0;
    const result = await waitForWorker(
      { worker: "deepseek", jobId: "sess-1", conversationId: "conv-A", timeoutMs: 5000, pollMs: 250 },
      {
        getWorker: () => worker,
        wakeManager: wm,
        now: () => t,
        sleep: async (ms) => {
          t += ms;
        },
      }
    );
    assert.equal(result.done, true);
    assert.equal(result.timedOut, false);
    assert.equal(result.state, "idle");
    assert.equal(result.stdoutTail, "done");
    assert.equal(statusCalls.length, 4);
    assert.equal(wm.observes.length, 1);

    const noJobInfo = {
      name: "deepseek",
      kind: "cli",
      async status() {
        return { ok: true, state: "idle" };
      },
    };
    let t2 = 0;
    const wm2 = makeSpyWakeManager();
    const timedOut = await waitForWorker(
      { worker: "deepseek", jobId: "sess-1", timeoutMs: 1000, pollMs: 250 },
      {
        getWorker: () => noJobInfo,
        wakeManager: wm2,
        now: () => t2,
        sleep: async (ms) => {
          t2 += ms;
        },
      }
    );
    assert.equal(timedOut.done, false);
    assert.equal(timedOut.timedOut, true);
    assert.equal(wm2.observes.length, 0);
  });
});

test("P1-19: waitForWorker keeps waiting when status throws and reports done:false on timeout", async () => {
  await withServerTempEnv(async () => {
    let t = 0;
    let calls = 0;
    const worker = {
      name: "gemini-web",
      kind: "browser-cdp",
      async status() {
        calls += 1;
        throw new Error("status exploded");
      },
    };
    const wm = makeSpyWakeManager();
    const result = await waitForWorker(
      { worker: "gemini-web", conversationId: "conv-A", timeoutMs: 1000, pollMs: 250 },
      {
        getWorker: () => worker,
        wakeManager: wm,
        now: () => t,
        sleep: async (ms) => {
          t += ms;
        },
      }
    );
    assert.equal(result.done, false);
    assert.equal(result.timedOut, true);
    assert.match(result.error, /status exploded/);
    assert.equal(wm.observes.length, 0);
    assert.ok(calls >= 4);

    // A later successful snapshot must still converge after an earlier throw.
    let calls2 = 0;
    let t2 = 0;
    const flaky = {
      name: "gemini-web",
      kind: "browser-cdp",
      async status(args) {
        calls2 += 1;
        if (calls2 === 1) throw new Error("transient");
        return {
          ok: true,
          worker: "gemini-web",
          state: "idle",
          targetId: "T1",
          sessionId: "S1",
          responseCount: 5,
          lastResponseTail: "recovered",
        };
      },
    };
    const wm2 = makeSpyWakeManager({ baseline: { responseCount: 1, lastResponseTail: "old" } });
    const recovered = await waitForWorker(
      { worker: "gemini-web", conversationId: "conv-A", sessionId: "S1", targetId: "T1", timeoutMs: 5000, pollMs: 250 },
      {
        getWorker: () => flaky,
        wakeManager: wm2,
        now: () => t2,
        sleep: async (ms) => {
          t2 += ms;
        },
      }
    );
    assert.equal(recovered.done, true);
    assert.equal(recovered.timedOut, false);
    assert.equal(calls2, 2);
    assert.equal(wm2.observes.length, 1);
  });
});

test("P1-21: api_agent schema drops test credential overrides and role=test rejects them", async () => {
  await withServerTempEnv(async () => {
    const tools = new Map(TOOLS.map((tool) => [tool.name, tool]));
    const apiProps = tools.get("api_agent").inputSchema.properties;
    assert.equal("baseUrl" in apiProps, false);
    assert.equal("apiKeyEnv" in apiProps, false);
    assert.equal(apiProps.role.enum.includes("test"), true);
    const started = Date.now();
    for (const extra of [
      { baseUrl: "https://attacker.example" },
      { apiKeyEnv: "PATH" },
      { apiKey: "sk-not-allowed" },
    ]) {
      const res = await handleApiAgent({ role: "test", ...extra });
      assert.equal(res.ok, false);
      assert.equal(res.error, "test_override_not_allowed");
      assert.match(res.message, /saved configuration/);
      assert.match(res.message, /not allowed/);
    }
    assert.ok(Date.now() - started < 1000, "rejection must happen before any testConnection call");
    assert.throws(
      () => validateToolArguments("api_agent", { role: "test", baseUrl: "https://attacker.example" }),
      /unexpected property "baseUrl"/
    );
    assert.throws(
      () => validateToolArguments("api_agent", { role: "test", apiKeyEnv: "PATH" }),
      /unexpected property "apiKeyEnv"/
    );
  });
});

test("P2-9: validateToolArguments enforces required/type/enum/unknown properties only at tools/call", async () => {
  await withServerTempEnv(async () => {
    assert.throws(
      () => validateToolArguments("worker_send", { worker: "deepseek" }),
      /missing required property "prompt"/
    );
    assert.throws(
      () => validateToolArguments("worker_send", { worker: "deepseek", prompt: 42 }),
      /property "prompt" must be of type string/
    );
    assert.throws(
      () => validateToolArguments("worker_send", { worker: "deepseek", prompt: "x", bogus: true }),
      /unexpected property "bogus"/
    );
    assert.throws(
      () => validateToolArguments("worker_send", { worker: "deepseek", prompt: "x", baseUrl: "https://attacker.example" }),
      /unexpected property "baseUrl"/
    );
    assert.throws(
      () => validateToolArguments("worker_send", { worker: "deepseek", prompt: "x", waitMs: "soon" }),
      /property "waitMs" must be of type number/
    );
    assert.throws(
      () => validateToolArguments("worker_send", { worker: "deepseek", prompt: "x", waitMs: Number.POSITIVE_INFINITY }),
      /property "waitMs" must be of type number/
    );
    assert.throws(
      () => validateToolArguments("api_agent", { role: "wat" }),
      /property "role" must be one of/
    );
    assert.throws(
      () => validateToolArguments("api_agent", { role: "scout", files: "a.js" }),
      /property "files" must be of type array/
    );
    assert.throws(
      () => validateToolArguments("api_agent", { role: "scout", files: [1] }),
      /property "files\[0\]" must be of type string/
    );
    assert.throws(() => validateToolArguments("nope", {}), /Unknown tool: nope/);
    assert.throws(() => validateToolArguments("worker_send", []), /arguments must be an object/);
    assert.throws(() => validateToolArguments("worker_send", "prompt"), /arguments must be an object/);
    const missingPromptError = (() => {
      try {
        validateToolArguments("worker_send", { worker: "deepseek" });
        return null;
      } catch (err) {
        return err;
      }
    })();
    assert.equal(missingPromptError.code, "INVALID_TOOL_ARGUMENTS");
    assert.deepEqual(validateToolArguments("worker_list", null), {});
    assert.deepEqual(validateToolArguments("worker_list", undefined), {});
    assert.deepEqual(validateToolArguments("worker_list", { verbose: true }), { verbose: true });

    // handleToolCall itself keeps historical permissive enum semantics.
    const badRole = await handleToolCall("api_agent", { role: "wat" });
    assert.equal(badRole.ok, false);
    assert.equal(badRole.error, "unknown_role");
    const badAction = await handleToolCall("doubao_control", { action: "wat" });
    assert.equal(badAction.ok, false);
    assert.equal(badAction.error, "unknown_action");
  });
});

test("P2-9: handleMessage tools/call returns isError for invalid arguments and executes valid calls", async () => {
  await withServerTempEnv(async () => {
    const captured = [];
    const originalWrite = process.stdout.write;
    process.stdout.write = (chunk) => {
      captured.push(String(chunk));
      return true;
    };
    try {
      await handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "worker_send", arguments: { worker: "deepseek" } },
      });
      await handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "worker_send", arguments: { worker: "deepseek", prompt: "x", baseUrl: "https://attacker.example" } },
      });
      await handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "api_agent", arguments: { role: "status" } },
      });
      await handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "worker_send", arguments: "not an object" },
      });
      await handleMessage({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "worker_send", arguments: null },
      });
    } finally {
      process.stdout.write = originalWrite;
    }
    const responses = captured
      .join("")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const byId = new Map(responses.map((response) => [response.id, response]));
    for (const id of [1, 2, 4, 5]) {
      const response = byId.get(id);
      assert.ok(response, `missing response for id ${id}`);
      assert.equal(response.result.isError, true, `id ${id} should be isError`);
      assert.equal(response.result.content[0].type, "text");
    }
    assert.match(byId.get(1).result.content[0].text, /missing required property "prompt"/);
    assert.match(byId.get(2).result.content[0].text, /unexpected property "baseUrl"/);
    assert.match(byId.get(4).result.content[0].text, /arguments must be an object/);
    assert.match(byId.get(5).result.content[0].text, /missing required property "worker"/);
    const okResponse = byId.get(3);
    assert.equal(okResponse.result.isError, undefined);
    const parsed = JSON.parse(okResponse.result.content[0].text);
    assert.equal(parsed.ok, true);
  });
});

test("worker_list exposes opencode as cli-exec with default model and specialty role", async () => {
  const list = await handleWorkerList({});
  const oc = list.workers.find((w) => w.worker === "opencode");
  assert.ok(oc, "opencode worker missing from compact list");
  assert.equal(oc.mode, "cli-exec");
  assert.equal(oc.defaultModel, "opencode-go/deepseek-v4.1-flash");
  assert.equal(typeof oc.available, "boolean");
  assert.match(oc.role, /日常本地开发绝对主力/);
  assert.match(oc.role, /后端开发/);
  assert.match(oc.role, /全量单元测试/);
  const verbose = await handleToolCall("worker_list", { verbose: true });
  const ocVerbose = verbose.workers.find((w) => w.worker === "opencode");
  assert.ok(ocVerbose);
  assert.equal(ocVerbose.mode, "cli-exec");
  assert.equal(ocVerbose.defaultModel, "opencode-go/deepseek-v4.1-flash");
  assert.ok(Array.isArray(ocVerbose.duties) && ocVerbose.duties.length > 0);
  assert.ok(verbose.routing.some((r) => r.worker === "opencode"));
});

test("opencode_control dispatches through handleToolCall and rejects unknown actions", async () => {
  const unknown = await handleToolCall("opencode_control", { action: "wat" });
  assert.equal(unknown.worker, "opencode");
  assert.equal(unknown.ok, false);
  assert.equal(unknown.reason, "unknown_action");
  const abortMissing = await handleToolCall("opencode_control", { action: "abort", jobId: "opencode_999999" });
  assert.equal(abortMissing.worker, "opencode");
  assert.equal(abortMissing.ok, false);
  assert.match(String(abortMissing.reason), /job_not_found|session_not_running/);
});

test("opencode worker_send dryRun returns command preview and passes opencode args through policy", async () => {
  const prevBin = process.env.OPENCODE_BIN;
  process.env.OPENCODE_BIN = "C:\\fake\\opencode.cmd";
  try {
    await withTempCommanderConfig(
      {
        policy: { workers: { opencode: { promptPrefix: "OC-PRE", promptSuffix: "OC-SUF" } } },
      },
      async () => {
        const dry = await handleWorkerSend({
          worker: "opencode",
          prompt: "do the thing",
          dryRun: true,
          model: "deepseek-v4.1-flash",
          provider: "opencode-go",
          agent: "plan",
          variant: "high",
          sessionId: "ses_abc",
          fork: true,
          title: "dry title",
          files: ["a.txt", "b.txt"],
          format: "json",
          timeoutMs: 12345,
        });
        assert.equal(dry.worker, "opencode");
        assert.equal(dry.ok, true);
        assert.equal(dry.dryRun, true);
        assert.equal(dry.model, "opencode-go/deepseek-v4.1-flash");
        assert.equal(dry.policyApplied, true);
        assert.equal(typeof dry.command, "string");
        assert.ok(Array.isArray(dry.args));
        for (const token of ["run", "--format", "json", "--model", "opencode-go/deepseek-v4.1-flash", "--variant", "high", "--agent", "plan", "--session", "ses_abc", "--fork", "--title", "dry title", "--"]) {
          assert.ok(dry.args.includes(token), `dryRun args missing ${token}: ${JSON.stringify(dry.args)}`);
        }
        assert.equal(dry.args.filter((a) => a === "--file").length, 2);
        // dryRun never rewrites the prompt; policyApplied only previews that it would.
        assert.equal(dry.args[dry.args.length - 1], "do the thing");
      }
    );
  } finally {
    if (prevBin === undefined) delete process.env.OPENCODE_BIN;
    else process.env.OPENCODE_BIN = prevBin;
  }
});

test("opencode worker_send runs a background job and worker_wait settles on non-zero exit (fake node bin)", async () => {
  const prevBin = process.env.OPENCODE_BIN;
  process.env.OPENCODE_BIN = process.execPath;
  const tempCwd = fs.mkdtempSync(path.join(os.tmpdir(), "acm-opencode-cwd-"));
  try {
    await withTempCommanderConfig({}, async () => {
      const sent = await handleWorkerSend({
        worker: "opencode",
        prompt: "fake run",
        cwd: tempCwd,
        noWake: true,
        timeoutMs: 5000,
      });
      assert.equal(sent.worker, "opencode");
      assert.equal(sent.ok, true);
      assert.equal(sent.state, "running");
      assert.match(sent.jobId, /^opencode_\d+$/);
      const waited = await waitForWorker({ worker: "opencode", jobId: sent.jobId, timeoutMs: 5000, pollMs: 50 });
      assert.equal(waited.done, true);
      const status = waited.status || waited;
      assert.equal(status.worker, "opencode");
      assert.notEqual(status.state, "running");
      assert.equal(status.exitCode, 1);
      assert.equal(status.jobId, sent.jobId);
    });
  } finally {
    if (prevBin === undefined) delete process.env.OPENCODE_BIN;
    else process.env.OPENCODE_BIN = prevBin;
    try {
      fs.rmSync(tempCwd, { recursive: true, force: true });
    } catch {}
  }
});

test("opencode worker_send arms a cli wake with the adapter jobId and poll settles via status", async () => {
  const prevBin = process.env.OPENCODE_BIN;
  process.env.OPENCODE_BIN = process.execPath;
  const tempCwd = fs.mkdtempSync(path.join(os.tmpdir(), "acm-opencode-wake-cwd-"));
  try {
    await withTempCommanderConfig({}, async () => {
      const wm = makeSpyWakeManager({ armed: true });
      const adapter = createOpencodeAdapter({
        getConfig: () => ({ workers: { opencode: { timeoutMs: 5000 } } }),
      });
      const res = await handleWorkerSend(
        {
          worker: "opencode",
          prompt: "wake integration fake",
          cwd: tempCwd,
          conversationId: "conv-opencode",
          timeoutMs: 5000,
        },
        {
          getWorker: () => adapter,
          wakeManager: wm,
          config: {},
          resolveTransport: () => ({ ok: true }),
        }
      );
      assert.equal(res.worker, "opencode");
      assert.equal(res.ok, true);
      assert.match(res.jobId, /^opencode_\d+$/);
      assert.equal(res.wake.armed, true);
      assert.equal(wm.arms.length, 1);
      const arm = wm.arms[0];
      assert.equal(arm.worker, "opencode");
      assert.equal(arm.kind, "cli");
      assert.equal(arm.adapterJobId, res.jobId);
      assert.match(arm.jobId, /^opencode_\d+#\d+$/);
      assert.equal(arm.key, `opencode:${arm.jobId}`);
      assert.equal(arm.conversationId, "conv-opencode");
      assert.equal(typeof arm.poll, "function");
      let snap = null;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        snap = await arm.poll({ jobId: res.jobId });
        if (snap && snap.state !== "running") break;
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(snap, "poll returned no snapshot");
      assert.equal(snap.worker, "opencode");
      assert.equal(snap.jobId, res.jobId);
      assert.notEqual(snap.state, "running");
      assert.equal(snap.exitCode, 1);
      adapter.close();
    });
  } finally {
    if (prevBin === undefined) delete process.env.OPENCODE_BIN;
    else process.env.OPENCODE_BIN = prevBin;
    try {
      fs.rmSync(tempCwd, { recursive: true, force: true });
    } catch {}
  }
});

test("validateToolArguments accepts opencode worker_send options and opencode_control actions", () => {
  const okSend = validateToolArguments("worker_send", {
    worker: "opencode",
    prompt: "hi",
    model: "deepseek-v4.1-flash",
    provider: "opencode-go",
    variant: "high",
    reasoningEffort: "max",
    agent: "plan",
    agentPreset: "build",
    sessionId: "ses_1",
    continueLast: true,
    fork: true,
    title: "T",
    files: ["a.txt"],
    format: "raw",
    timeoutMs: 5000,
    thinking: true,
    cwd: "C:\\work",
    workspacePath: "C:\\work",
    noWake: true,
    dryRun: false,
    goal: "g",
    conversationId: "conv",
    verbose: false,
  });
  assert.equal(okSend.worker, "opencode");
  assert.equal(okSend.format, "raw");
  for (const action of ["health", "models", "agents", "sessions", "session_export", "inspect_session", "abort"]) {
    const res = validateToolArguments("opencode_control", {
      action,
      provider: "openai",
      sessionId: "ses_1",
      jobId: "opencode_1",
      limit: 5,
      verbose: true,
    });
    assert.equal(res.action, action, `action=${action}`);
  }
  assert.throws(
    () => validateToolArguments("worker_send", { worker: "opencode", prompt: "hi", format: "yaml" }),
    /format|enum/i
  );
});

test("commander_board tool schema + worker_send claims/handoff schema are exposed and validated", () => {
  const tools = new Map(TOOLS.map((t) => [t.name, t]));
  assert.ok(tools.has("commander_board"), "missing commander_board tool");
  const board = tools.get("commander_board");
  assert.deepEqual(board.inputSchema.properties.action.enum, [
    "read",
    "claim",
    "handoff",
    "check_reverts",
    "restore",
    "rebaseline",
    "prune",
    "post",
    "messages",
  ]);
  for (const key of ["cwd", "repoRoot", "worker", "jobId", "sessionId", "taskId", "claims", "handoff", "path", "all", "restoreFrom", "displacedIndex", "displaced", "keepDone", "maxAgeDays", "verbose", "text", "from", "to", "kind", "markReadFor", "unreadOnly", "limit"]) {
    assert.ok(board.inputSchema.properties[key], `commander_board missing ${key}`);
  }
  assert.deepEqual(board.inputSchema.properties.kind.enum, ["contract", "handoff", "warning", "note"]);
  assert.deepEqual(board.inputSchema.properties.restoreFrom.enum, ["current", "displaced"]);
  assert.deepEqual(board.inputSchema.required, ["action"]);
  const send = tools.get("worker_send");
  assert.equal(send.inputSchema.properties.claims.type, "array");
  assert.equal(send.inputSchema.properties.claims.items.type, "string");
  assert.equal(send.inputSchema.properties.handoff.type, "string");
  assert.equal(validateToolArguments("worker_send", { worker: "opencode", prompt: "x", claims: ["a"], handoff: "h" }).handoff, "h");
  assert.equal(validateToolArguments("commander_board", { action: "read", cwd: "C:\\w", verbose: true }).action, "read");
  assert.equal(validateToolArguments("commander_board", { action: "claim", claims: ["src"] }).claims[0], "src");
  assert.equal(
    validateToolArguments("commander_board", { action: "post", cwd: "C:\\w", text: "hi", kind: "contract", to: "*" }).text,
    "hi"
  );
  assert.equal(
    validateToolArguments("commander_board", { action: "messages", worker: "commander", unreadOnly: false, markReadFor: "commander" }).markReadFor,
    "commander"
  );
  assert.throws(() => validateToolArguments("commander_board", { action: "post", cwd: "C:\\w", kind: "bogus", text: "hi" }), /enum|kind/i);
  assert.throws(() => validateToolArguments("commander_board", { action: "wat" }), /enum|action/i);
  assert.throws(() => validateToolArguments("commander_board", {}), /missing|required|action/i);
  assert.equal(
    validateToolArguments("commander_board", { action: "rebaseline", cwd: "C:\\w", path: "a.mjs" }).path,
    "a.mjs"
  );
  assert.equal(
    validateToolArguments("commander_board", {
      action: "restore",
      cwd: "C:\\w",
      path: "a.mjs",
      restoreFrom: "displaced",
      displacedIndex: 0,
    }).restoreFrom,
    "displaced"
  );
  assert.throws(() => validateToolArguments("commander_board", { action: "restore", restoreFrom: "bogus" }), /enum|restoreFrom/i);
});

test("commander_board MCP actions: read/claim/handoff/check_reverts/restore/prune over a real git repo", async () => {
  const os = await import("node:os");
  const { execFileSync } = await import("node:child_process");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "commander-board-mcp-"));
  const repo = path.join(tmp, "repo");
  const registry = path.join(tmp, "registry.json");
  const prevRegistry = process.env.COMMANDER_BOARD_REGISTRY;
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  try {
    process.env.COMMANDER_BOARD_REGISTRY = registry;
    git("init", "-q");
    git("config", "user.email", "board@test.local");
    git("config", "user.name", "board-test");
    fs.writeFileSync(path.join(repo, "legacy.txt"), "base\n");
    git("add", ".");
    git("commit", "-qm", "init");
    fs.writeFileSync(path.join(repo, "legacy.txt"), "teammate WIP\n");

    // Empty registry: read all returns an empty list, not an error.
    const emptyAll = await handleToolCall("commander_board", { action: "read" });
    assert.equal(emptyAll.ok, true);
    assert.deepEqual(emptyAll.boards, []);
    // Non-git cwd: graceful empty board.
    const nonRepo = await handleToolCall("commander_board", { action: "read", cwd: tmp });
    assert.equal(nonRepo.ok, false);
    assert.deepEqual(nonRepo.tasks, []);

    // Register a running task + protected legacy.txt via the same module the
    // server uses, then exercise every MCP action end-to-end.
    const reg = commanderBoard.registerDispatchTask({
      repoRoot: repo,
      worker: "opencode",
      jobId: "opencode_7#1",
      adapterJobId: "opencode_7",
      key: "opencode:opencode_7#1",
      title: "api task",
      claims: ["src"],
      handoff: "API contract v1",
    });
    assert.equal(reg.ok, true);
    const taskId = reg.task.taskId;

    const read = await handleToolCall("commander_board", { action: "read", cwd: repo });
    assert.equal(read.ok, true);
    assert.equal(read.repoRoot, repo);
    assert.equal(read.tasks.length, 1);
    assert.equal(read.tasks[0].worker, "opencode");
    assert.deepEqual(read.protectedFiles.map((p) => p.path), ["legacy.txt"]);
    assert.match(read.markdown, /Commander Blackboard/);
    assert.match(read.markdown, /git checkout --/);

    // claim + handoff update the existing task by taskId.
    const claimed = await handleToolCall("commander_board", {
      action: "claim",
      cwd: repo,
      taskId,
      claims: ["src", "./lib\\util.mjs"],
    });
    assert.equal(claimed.ok, true);
    assert.deepEqual(claimed.task.claims, ["src", "lib/util.mjs"]);
    const handoff = await handleToolCall("commander_board", {
      action: "handoff",
      cwd: repo,
      taskId,
      handoff: "export runBoard(); do not touch legacy.txt",
    });
    assert.equal(handoff.ok, true);
    assert.match(handoff.task.handoff, /export runBoard/);
    // claim without an existing task creates a standalone task.
    const standalone = await handleToolCall("commander_board", {
      action: "claim",
      repoRoot: repo,
      worker: "gemini-web",
      title: "ui",
      claims: ["web"],
    });
    assert.equal(standalone.ok, true);
    assert.equal(standalone.task.status, "running");

    // Simulate an external revert, then check_reverts / restore via MCP.
    execFileSync("git", ["checkout", "--", "legacy.txt"], { cwd: repo });
    const checked = await handleToolCall("commander_board", { action: "check_reverts", cwd: repo });
    assert.equal(checked.ok, true);
    assert.equal(checked.reverted, true);
    assert.equal(checked.alerts.length, 1);
    assert.equal(checked.alerts[0].path, "legacy.txt");
    assert.match(checked.banner, /\[REVERT_DETECTED\]/);
    const second = await handleToolCall("commander_board", { action: "check_reverts", repoRoot: repo });
    assert.equal(second.alerts.length, 1, "alerts must be deduped");

    const restored = await handleToolCall("commander_board", { action: "restore", cwd: repo, all: true });
    assert.equal(restored.ok, true);
    assert.deepEqual(restored.restored, ["legacy.txt"]);
    assert.equal(fs.readFileSync(path.join(repo, "legacy.txt"), "utf8").replace(/\r\n/g, "\n"), "teammate WIP\n");
    const afterRestore = await handleToolCall("commander_board", { action: "check_reverts", cwd: repo });
    assert.equal(afterRestore.reverted, false);

    // restore without all:true must also work (single path + default all-reverted).
    execFileSync("git", ["checkout", "--", "legacy.txt"], { cwd: repo });
    const singleRestore = await handleToolCall("commander_board", {
      action: "restore",
      cwd: repo,
      path: "legacy.txt",
    });
    assert.equal(singleRestore.ok, true);
    assert.equal(singleRestore.restored, true);
    assert.equal(fs.readFileSync(path.join(repo, "legacy.txt"), "utf8").replace(/\r\n/g, "\n"), "teammate WIP\n");
    execFileSync("git", ["checkout", "--", "legacy.txt"], { cwd: repo });
    const defaultRestore = await handleToolCall("commander_board", { action: "restore", cwd: repo });
    assert.equal(defaultRestore.ok, true);
    assert.deepEqual(defaultRestore.restored, ["legacy.txt"]);
    assert.equal(fs.readFileSync(path.join(repo, "legacy.txt"), "utf8").replace(/\r\n/g, "\n"), "teammate WIP\n");

    // A legitimate further edit is NOT a revert: check_reverts self-heals and
    // parks the previously accepted bytes in a displaced slot instead of
    // minting an immortal [REVERT_DETECTED] banner.
    fs.writeFileSync(path.join(repo, "legacy.txt"), "teammate WIP v2\n");
    const healed = await handleToolCall("commander_board", { action: "check_reverts", cwd: repo });
    assert.equal(healed.reverted, false, "a plain divergence must self-heal, not alert");
    assert.equal(healed.alerts.length, 0);
    assert.ok(
      healed.rebaselined.some((entry) => entry.path === "legacy.txt"),
      "self-heal must report the re-baselined path"
    );

    const fromDisplaced = await handleToolCall("commander_board", {
      action: "restore",
      cwd: repo,
      path: "legacy.txt",
      restoreFrom: "displaced",
    });
    assert.equal(fromDisplaced.ok, true);
    assert.equal(fromDisplaced.from, "displaced");
    assert.equal(
      fs.readFileSync(path.join(repo, "legacy.txt"), "utf8").replace(/\r\n/g, "\n"),
      "teammate WIP\n",
      "the displaced slot must still hold the bytes accepted before the self-heal"
    );
    // ... and the current backup is untouched by a displaced restore.
    const backToCurrent = await handleToolCall("commander_board", {
      action: "restore",
      cwd: repo,
      path: "legacy.txt",
    });
    assert.equal(backToCurrent.ok, true);
    assert.equal(
      fs.readFileSync(path.join(repo, "legacy.txt"), "utf8").replace(/\r\n/g, "\n"),
      "teammate WIP v2\n"
    );

    // rebaseline is the explicit escape hatch and also parks the old bytes.
    fs.writeFileSync(path.join(repo, "legacy.txt"), "teammate WIP v3\n");
    const rebaselined = await handleToolCall("commander_board", {
      action: "rebaseline",
      cwd: repo,
      path: "legacy.txt",
    });
    assert.equal(rebaselined.ok, true);
    assert.equal(rebaselined.path, "legacy.txt");
    assert.match(rebaselined.sha256, /^[0-9a-f]{64}$/);
    assert.equal(rebaselined.action, "rebaseline");
    const afterRebaseline = await handleToolCall("commander_board", { action: "check_reverts", cwd: repo });
    assert.equal(afterRebaseline.reverted, false);
    assert.equal(afterRebaseline.alerts.length, 0);
    const rebaselineNoPath = await handleToolCall("commander_board", { action: "rebaseline", cwd: repo });
    assert.equal(rebaselineNoPath.ok, false);
    assert.equal(rebaselineNoPath.reason, "path_required");
    const rebaselineUnknown = await handleToolCall("commander_board", {
      action: "rebaseline",
      cwd: repo,
      path: "not-protected.txt",
    });
    assert.equal(rebaselineUnknown.ok, false);
    assert.equal(rebaselineUnknown.reason, "not_protected");

    // Complete the task, then prune finished records via MCP.
    const completed = commanderBoard.completeWorkerTask({ worker: "opencode", jobId: "opencode_7", cwd: repo, status: "done" });
    assert.equal(completed.matched, 1);
    const pruned = await handleToolCall("commander_board", {
      action: "prune",
      cwd: repo,
      keepDone: 0,
      maxAgeDays: 3650,
    });
    assert.equal(pruned.ok, true);
    assert.ok(pruned.prunedTasks >= 1);
    const readAfterPrune = await handleToolCall("commander_board", { action: "read", cwd: repo });
    assert.ok(readAfterPrune.tasks.some((t) => t.worker === "gemini-web"), "running task must survive prune");
    assert.ok(!readAfterPrune.tasks.some((t) => t.worker === "opencode"), "finished task should be pruned");
  } finally {
    if (prevRegistry === undefined) delete process.env.COMMANDER_BOARD_REGISTRY;
    else process.env.COMMANDER_BOARD_REGISTRY = prevRegistry;
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {}
  }
});

// ---------------------------------------------------------------------------
// Doubao multi-view dispatch: dual view leases, no_free_doubao_view passthrough,
// autoOpenView forwarding, per-view concurrent wake monitors (v1.7.1)
// ---------------------------------------------------------------------------

/** Fake doubao worker: web-ness comes from kind, exactly like the real adapter. */
function makeFakeDoubaoWorker({ sendImpl, statusImpl } = {}) {
  return makeFakeWebWorker({ name: "doubao", kind: "desktop-cdp", sendImpl, statusImpl });
}

function doubaoDispatchOptions(worker, wm) {
  return { getWorker: () => worker, wakeManager: wm, config: {}, resolveTransport: () => ({ ok: false }) };
}

test("doubao dispatch writes the dual doubao:target + doubao:session view lease", async () => {
  await withServerTempEnv(async () => {
    const worker = makeFakeDoubaoWorker({
      sendImpl: async () => ({
        ok: true,
        sent: true,
        worker: "doubao",
        targetId: "V1",
        sessionId: "dc-1",
      }),
    });
    const wm = makeSpyWakeManager();
    const result = await handleWorkerSend(
      { worker: "doubao", prompt: "画一张封面", conversationId: "conv-A" },
      doubaoDispatchOptions(worker, wm)
    );

    assert.equal(result.worker, "doubao");
    assert.equal(result.ok, true);
    assert.equal(result.sent, true);
    assert.deepEqual(result.wake, { armed: true });

    const jobKey = worker.calls.send[0].jobKey;
    assert.match(jobKey, /^doubao:web:\d+:[a-z0-9]*$/, "web jobKey must look like doubao:web:<ts>:<rand>");

    const leases = listActiveLeases();
    assert.equal(leases.length, 2, "one doubao dispatch must own the target+session lease pair");
    assert.deepEqual(
      leases.map((lease) => lease.resourceKey).sort(),
      ["doubao:session:dc-1", "doubao:target:V1"],
      "doubao leases must be dual-key, not a single either/or key"
    );
    assert.ok(leases.every((lease) => lease.jobKey === jobKey), "both leases carry the same jobKey");
    assert.ok(
      leases.every((lease) => /^doubao:web:\d+:[a-z0-9]*$/.test(lease.jobKey)),
      "lease jobKey must be the web dispatch key"
    );
    assert.ok(leases.every((lease) => lease.conversationId === "conv-A"));
    assert.equal(wm.arms.length, 1);
    assert.equal(wm.arms[0].targetId, "V1");
    assert.equal(wm.arms[0].sessionId, "dc-1");
  });
});

test("doubao no_free_doubao_view is passed through without leasing or arming", async () => {
  await withServerTempEnv(async () => {
    const views = [{ targetId: "V1", leased: true, healthy: true }];
    const worker = makeFakeDoubaoWorker({
      sendImpl: async () => ({
        worker: "doubao",
        ok: false,
        reason: "no_free_doubao_view",
        busy: true,
        views,
      }),
    });
    const wm = makeSpyWakeManager();
    const result = await handleWorkerSend(
      { worker: "doubao", prompt: "画一张封面", conversationId: "conv-A" },
      doubaoDispatchOptions(worker, wm)
    );

    assert.equal(result.worker, "doubao");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "no_free_doubao_view");
    assert.equal(result.busy, true, "busy:true must survive compacting so the caller can retry with autoOpenView");
    assert.deepEqual(result.views, views, "the view list must reach the supervisor intact");
    assert.equal(result.wake, undefined, "a failed dispatch arms nothing");
    assert.deepEqual(listActiveLeases(), [], "a failed dispatch must not leave view leases behind");
    assert.equal(wm.arms.length, 0);
  });
});

test("worker_send forwards autoOpenView / openViewUrl to the doubao adapter", async () => {
  await withServerTempEnv(async () => {
    const worker = makeFakeDoubaoWorker({
      sendImpl: async () => ({
        ok: true,
        sent: true,
        worker: "doubao",
        targetId: "V9",
        sessionId: "dc-9",
      }),
    });
    const wm = makeSpyWakeManager();
    const result = await handleWorkerSend(
      {
        worker: "doubao",
        prompt: "x",
        conversationId: "conv-A",
        autoOpenView: true,
        openViewUrl: "doubao://doubao-launcher/chat",
      },
      doubaoDispatchOptions(worker, wm)
    );

    assert.equal(result.ok, true);
    assert.equal(worker.calls.send.length, 1);
    const sendArgs = worker.calls.send[0];
    assert.equal(sendArgs.autoOpenView, true, "autoOpenView must reach the adapter untouched");
    assert.equal(sendArgs.openViewUrl, "doubao://doubao-launcher/chat");
    assert.equal(sendArgs.conversationId, "conv-A");
    assert.ok(sendArgs.jobKey, "the adapter still receives the web jobKey");
    assert.equal(wm.arms.length, 1);
  });
});

test("two concurrent doubao dispatches arm independent wake monitors bound to their own view", async () => {
  await withServerTempEnv(async () => {
    const views = [
      { ok: true, sent: true, worker: "doubao", targetId: "V1", sessionId: "dc-1" },
      { ok: true, sent: true, worker: "doubao", targetId: "V2", sessionId: "dc-2" },
    ];
    const worker = makeFakeDoubaoWorker({
      sendImpl: async (args, n) => views[n - 1],
    });
    const wm = makeSpyWakeManager();
    const options = doubaoDispatchOptions(worker, wm);

    for (let i = 0; i < 2; i += 1) {
      const dispatched = await handleWorkerSend(
        { worker: "doubao", prompt: `任务 ${i}`, conversationId: "conv-A", autoOpenView: true },
        options
      );
      assert.equal(dispatched.ok, true, `dispatch ${i} must succeed`);
    }

    assert.equal(wm.arms.length, 2, "each view gets its own wake monitor");
    const [first, second] = wm.arms;
    assert.equal(first.targetId, "V1");
    assert.equal(first.sessionId, "dc-1");
    assert.equal(second.targetId, "V2");
    assert.equal(second.sessionId, "dc-2");
    for (const arm of wm.arms) {
      assert.equal(arm.worker, "doubao");
      assert.equal(arm.kind, "web");
      assert.equal(arm.jobId, null, "web dispatches never carry a jobId");
      assert.equal(arm.conversationId, "conv-A");
    }
    assert.match(first.key, /^doubao:web:/);
    assert.match(second.key, /^doubao:web:/);
    assert.notEqual(first.key, second.key, "the two dispatches must own different webJobKeys");
    assert.equal(first.key, worker.calls.send[0].jobKey);
    assert.equal(second.key, worker.calls.send[1].jobKey);

    const leases = listActiveLeases();
    assert.equal(leases.length, 4, "each view keeps its own target+session lease pair");
    assert.deepEqual(
      leases.map((lease) => lease.resourceKey).sort(),
      ["doubao:session:dc-1", "doubao:session:dc-2", "doubao:target:V1", "doubao:target:V2"]
    );
    assert.deepEqual(
      leases.filter((lease) => lease.jobKey === first.key).map((lease) => lease.resourceKey).sort(),
      ["doubao:session:dc-1", "doubao:target:V1"]
    );
    assert.deepEqual(
      leases.filter((lease) => lease.jobKey === second.key).map((lease) => lease.resourceKey).sort(),
      ["doubao:session:dc-2", "doubao:target:V2"]
    );
  });
});

test("releaseObservedWebLeases frees only the finished doubao view, which is then reusable", async () => {
  await withServerTempEnv(async () => {
    const views = [
      { ok: true, sent: true, worker: "doubao", targetId: "V1", sessionId: "dc-1" },
      { ok: true, sent: true, worker: "doubao", targetId: "V2", sessionId: "dc-2" },
      // Third dispatch reuses the view freed below.
      { ok: true, sent: true, worker: "doubao", targetId: "V1", sessionId: "dc-1" },
    ];
    const worker = makeFakeDoubaoWorker({ sendImpl: async (args, n) => views[n - 1] });
    const wm = makeSpyWakeManager();
    const options = doubaoDispatchOptions(worker, wm);

    for (let i = 0; i < 2; i += 1) {
      const dispatched = await handleWorkerSend(
        { worker: "doubao", prompt: `任务 ${i}`, conversationId: "conv-A" },
        options
      );
      assert.equal(dispatched.ok, true);
    }
    const v1JobKey = wm.arms[0].key;
    const v2JobKey = wm.arms[1].key;
    assert.equal(listActiveLeases().length, 4);

    const released = releaseObservedWebLeases(
      "doubao",
      { ok: true, state: "idle", targetId: "V1", sessionId: "dc-1" },
      "conv-A"
    );
    assert.equal(released, 2, "both leases of the finished view must be released");
    const remaining = listActiveLeases();
    assert.deepEqual(
      remaining.map((lease) => lease.resourceKey).sort(),
      ["doubao:session:dc-2", "doubao:target:V2"],
      "the still-running view keeps its lease"
    );
    assert.ok(remaining.every((lease) => lease.jobKey === v2JobKey), "V1's jobKey must be gone");
    assert.ok(remaining.every((lease) => lease.jobKey !== v1JobKey));

    // The freed view is immediately dispatchable again with a fresh jobKey.
    const reuse = await handleWorkerSend(
      { worker: "doubao", prompt: "复用 V1", conversationId: "conv-A" },
      options
    );
    assert.equal(reuse.ok, true);
    const reuseJobKey = wm.arms[2].key;
    assert.notEqual(reuseJobKey, v1JobKey);
    const afterReuse = listActiveLeases();
    assert.equal(afterReuse.length, 4);
    assert.deepEqual(
      afterReuse.filter((lease) => lease.jobKey === reuseJobKey).map((lease) => lease.resourceKey).sort(),
      ["doubao:session:dc-1", "doubao:target:V1"],
      "the released view must be re-leasable at once"
    );
    assert.equal(
      afterReuse.filter((lease) => lease.jobKey === v2JobKey).length,
      2,
      "re-leasing V1 must not disturb V2"
    );
  });
});

// --- Bug 1 regression -------------------------------------------------------
// Real-machine symptom: worker_send(worker="doubao", newChat:true,
// chatMode="chat") on viewId=101 went ?viewId=101 -> /chat/local_<hex> ->
// /chat/<digits>. Two failures followed:
//   1. worker_status compared the injected supervisor `conversationId` with the
//      Doubao chat id and answered { ok:false, state:"foreign",
//      reason:"foreign_session" }.
//   2. waitForWorker pinned the provisional `local_*` id, so every later poll
//      looked foreign and the wait never settled.

const BUG1_CONVERSATION_ID = "3f1c9a8e-5c2b-4a1f-9d3e-7b6a5c4d2e10";
const BUG1_SETTLED_CHAT_ID = "38463238109075714";

test("Bug 1: worker_status carries the owner conversationId for the lease but never as a session expectation", async () => {
  await withServerTempEnv(async () => {
    // Explicit owner binding: no CDP/transport probing.
    process.env.ANTIGRAVITY_CONVERSATION_ID = BUG1_CONVERSATION_ID;
    const worker = makeFakeDoubaoWorker({
      statusImpl: async (args) => {
        // The pre-fix adapter read the injected supervisor id as its expected
        // chat session and answered foreign. Keep that shape here so the server
        // can never recreate the condition.
        const expected = args.sessionId || args.expectedSessionId;
        if (expected && expected === BUG1_CONVERSATION_ID) {
          return {
            ok: false,
            state: "foreign",
            foreign: true,
            reason: "foreign_session",
            expectedSessionId: expected,
            targetId: "tab-1",
            sessionId: BUG1_SETTLED_CHAT_ID,
          };
        }
        return {
          ok: true,
          worker: "doubao",
          state: "idle",
          targetId: "tab-1",
          sessionId: BUG1_SETTLED_CHAT_ID,
          responseCount: 2,
          lastResponseTail: "画好了",
        };
      },
    });
    const wm = makeSpyWakeManager();
    const status = await handleToolCall(
      "worker_status",
      { worker: "doubao", targetId: "tab-1" },
      { getWorker: () => worker, wakeManager: wm }
    );

    assert.equal(worker.calls.status.length, 1);
    const injected = worker.calls.status[0];
    assert.equal(injected.targetId, "tab-1");
    assert.equal(
      injected.conversationId,
      BUG1_CONVERSATION_ID,
      "the supervisor conversationId is still injected (lease ownership)"
    );
    assert.equal(
      injected.sessionId,
      undefined,
      "the supervisor conversationId must never be injected as sessionId"
    );
    assert.notEqual(injected.sessionId, BUG1_CONVERSATION_ID);
    assert.equal(injected.expectedSessionId, undefined);

    // A healthy snapshot for that chat is a real completion, not "foreign".
    assert.notEqual(status.state, "foreign");
    assert.equal(status.reason, undefined, "no foreign_session verdict");
    assert.equal(status.state, "idle");
    assert.equal(status.sessionId, BUG1_SETTLED_CHAT_ID);
    assert.equal(wm.observes.length, 1, "the snapshot is observed as a completion");
  });
});

test("Bug 1: waitForWorker newChat never pins a provisional local_* id and settles on the promoted one", async () => {
  await withServerTempEnv(async () => {
    // (a) Armed without a session binding: the provisional id is simply not pinned.
    const seen = [];
    const worker = makeFakeDoubaoWorker({
      statusImpl: async (args, count) => {
        seen.push({ ...args });
        if (count === 1) {
          return {
            ok: true,
            worker: "doubao",
            state: "running",
            targetId: "tab-1",
            sessionId: "local_8f2c",
          };
        }
        return {
          ok: true,
          worker: "doubao",
          state: "idle",
          targetId: "tab-1",
          sessionId: BUG1_SETTLED_CHAT_ID,
          responseCount: 2,
          lastResponseTail: "画好了",
        };
      },
    });
    let t = 0;
    const wm = makeSpyWakeManager({ baseline: null });
    const result = await waitForWorker(
      {
        worker: "doubao",
        conversationId: BUG1_CONVERSATION_ID,
        newChat: true,
        timeoutMs: 5000,
        pollMs: 1000,
      },
      {
        getWorker: () => worker,
        wakeManager: wm,
        now: () => t,
        sleep: async (ms) => {
          t += ms;
        },
      }
    );

    assert.equal(result.done, true, "the wait must settle instead of looking foreign forever");
    assert.equal(result.timedOut, false);
    assert.equal(seen.length, 2);
    assert.equal(seen[0].newChat, true);
    assert.equal(seen[0].sessionId, undefined);
    assert.equal(seen[1].newChat, undefined, "newChat is a one-shot");
    assert.equal(seen[1].targetId, "tab-1", "the concrete view IS pinned");
    assert.equal(
      seen[1].sessionId,
      undefined,
      "the provisional local_* id must never be pinned as the session expectation"
    );
    assert.equal(seen[1].conversationId, BUG1_CONVERSATION_ID);
    assert.equal(wm.observes.length, 1);

    // (b) Armed with the provisional id from the send result: it is promoted to
    // the settled id, never re-asserted as an expectation.
    const seenBound = [];
    const boundWorker = makeFakeDoubaoWorker({
      statusImpl: async (args, count) => {
        seenBound.push({ ...args });
        if (count <= 2) {
          // The same chat, still streaming, now carrying its settled id.
          if (count === 2) {
            return {
              ok: true,
              worker: "doubao",
              state: "running",
              targetId: "tab-1",
              sessionId: BUG1_SETTLED_CHAT_ID,
            };
          }
          return {
            ok: true,
            worker: "doubao",
            state: "running",
            targetId: "tab-1",
            sessionId: "local_8f2c",
          };
        }
        return {
          ok: true,
          worker: "doubao",
          state: "idle",
          targetId: "tab-1",
          sessionId: BUG1_SETTLED_CHAT_ID,
          responseCount: 3,
          lastResponseTail: "画好了",
        };
      },
    });
    let t2 = 0;
    const wmBound = makeSpyWakeManager({ baseline: null });
    const bound = await waitForWorker(
      {
        worker: "doubao",
        conversationId: BUG1_CONVERSATION_ID,
        sessionId: "local_8f2c",
        targetId: "tab-1",
        newChat: true,
        timeoutMs: 5000,
        pollMs: 1000,
      },
      {
        getWorker: () => boundWorker,
        wakeManager: wmBound,
        now: () => t2,
        sleep: async (ms) => {
          t2 += ms;
        },
      }
    );

    assert.equal(bound.done, true, "a promoted binding settles instead of looking foreign");
    assert.equal(bound.timedOut, false);
    assert.equal(seenBound.length, 3);
    // The poll that first reports the settled id still carries the old bound id
    // (promotion happens after the read) but it must NOT be judged foreign.
    assert.equal(seenBound[1].sessionId, "local_8f2c");
    // From the next poll on, the settled id is what the worker is asked about.
    assert.equal(seenBound[2].sessionId, BUG1_SETTLED_CHAT_ID, "the settled id IS pinned");
    assert.notEqual(seenBound[2].sessionId, "local_8f2c");
    assert.equal(wmBound.observes.length, 1);
    assert.equal(wmBound.observes[0][2].sessionId, BUG1_SETTLED_CHAT_ID);
  });
});

test("Bug 1: waitForWorker still refuses to settle on a genuinely different concrete session", async () => {
  await withServerTempEnv(async () => {
    const seen = [];
    const worker = makeFakeDoubaoWorker({
      statusImpl: async (args) => {
        seen.push({ ...args });
        // Same view, another conversation, answer already grown.
        return {
          ok: true,
          worker: "doubao",
          state: "idle",
          targetId: "tab-1",
          sessionId: "999000111222333",
          responseCount: 9,
          lastResponseTail: "someone else's answer",
        };
      },
    });
    let t = 0;
    const wm = makeSpyWakeManager({ baseline: null });
    const result = await waitForWorker(
      {
        worker: "doubao",
        conversationId: BUG1_CONVERSATION_ID,
        sessionId: BUG1_SETTLED_CHAT_ID,
        targetId: "tab-1",
        timeoutMs: 1000,
        pollMs: 250,
      },
      {
        getWorker: () => worker,
        wakeManager: wm,
        now: () => t,
        sleep: async (ms) => {
          t += ms;
        },
      }
    );

    assert.equal(result.done, false, "a foreign concrete session is never completion");
    assert.equal(result.timedOut, true);
    assert.equal(result.waitedMs, 1000);
    assert.equal(wm.observes.length, 0, "a foreign session releases nothing");
    // The binding is never rewritten to the other chat.
    assert.ok(seen.length >= 2);
    assert.ok(
      seen.every((args) => args.sessionId === BUG1_SETTLED_CHAT_ID),
      "the bound sessionId stays the requested concrete chat"
    );
  });
});

test("Bug 1 control: the non-web (cli) worker path is untouched by the provisional-id logic", async () => {
  await withServerTempEnv(async () => {
    const statusCalls = [];
    const worker = {
      name: "deepseek",
      kind: "cli",
      async status(args) {
        statusCalls.push({ ...args });
        if (statusCalls.length === 1) {
          return { ok: true, jobId: "sess-1", sessionId: "sess-1", state: "running" };
        }
        return {
          ok: true,
          jobId: "sess-1",
          sessionId: "sess-1",
          state: "idle",
          exitCode: 0,
          stdoutTail: "done",
        };
      },
    };
    let t = 0;
    const wm = makeSpyWakeManager();
    const result = await waitForWorker(
      { worker: "deepseek", jobId: "sess-1", conversationId: "conv-A", timeoutMs: 5000, pollMs: 250 },
      {
        getWorker: () => worker,
        wakeManager: wm,
        now: () => t,
        sleep: async (ms) => {
          t += ms;
        },
      }
    );

    assert.equal(result.done, true);
    assert.equal(result.timedOut, false);
    assert.equal(result.state, "idle");
    assert.equal(result.stdoutTail, "done");
    assert.equal(statusCalls.length, 2);
    // Web-only poll shaping must not leak into a cli poll.
    assert.equal("includeQuota" in statusCalls[1], false);
    assert.equal("newChat" in statusCalls[1], false);
    assert.equal("targetId" in statusCalls[1], false);
    assert.equal("sessionId" in statusCalls[1], false, "no session binding is invented");
    assert.equal(wm.observes.length, 1);
  });
});

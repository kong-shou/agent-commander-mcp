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
import { jobsClaim, jobsGet, jobsPending, jobsUpsert } from "../adapters/commander-jobs.mjs";
import { inboxList } from "../adapters/commander-inbox.mjs";
import { listActiveLeases } from "../adapters/commander-leases.mjs";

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
  ]);
  for (const key of ["verbose", "limit", "workspaceId", "workspacePath", "workspaceTitle", "chatMode", "sessionId"]) {
    assert.ok(tools.get("doubao_control").inputSchema.properties[key], `doubao_control missing ${key}`);
  }
  for (const key of ["workspace", "newChat", "chatMode", "verbose", "forceCreate", "permission", "goal", "autoAuthorizeBridge"]) {
    assert.ok(tools.get("worker_send").inputSchema.properties[key], `worker_send missing ${key}`);
  }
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
});

test("server v1.6.5 instructions document concurrent multi-session dispatch per worker", () => {
  assert.match(INSTRUCTIONS, /deepseek[^。\n]*全并发/);
  assert.match(INSTRUCTIONS, /gemini-web[^。\n]*并发/);
  assert.match(INSTRUCTIONS, /newChat:\s*true/);
  assert.match(INSTRUCTIONS, /autoOpenTab:\s*true/);
  assert.match(INSTRUCTIONS, /单窗口 SPA/);
  assert.match(INSTRUCTIONS, /自己名下正在跑的活跃任务/);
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
  assert.match(workerSend.description, /必须派 deepseek/);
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
    assert.match(text, /严禁派给 `deepseek`/, `${rel} missing deepseek cross-role ban`);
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
    assert.equal(compactList.workers.length, 4);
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
    assert.equal(verboseList.workers.length, 4);
    assert.equal(verboseList.routing.length, 4);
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
  process.env.AGENT_COMMANDER_DSH_BRIDGE_URL = `http://127.0.0.1:${port}`;
  process.env.DSH_DEFAULT_CWD = process.cwd();
  process.env.CODEX_BIN = process.execPath;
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
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }
});

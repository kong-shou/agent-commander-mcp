#!/usr/bin/env node
/**
 * agent-commander-mcp — Zero-dependency unified stdio MCP server for
 * orchestrating multiple AI harnesses & web/desktop agents from one
 * Commander agent.
 *
 * Workers:
 *   - gemini-web : Chrome CDP + Gemini-Bridge + built-in official GraphQL quota
 *   - doubao     : Doubao desktop CDP adapter (workspaces/projects, sessions, Tiptap)
 *   - deepseek   : DeepSeek Harness desktop bridge (dsh-commander-bridge), `dsh headless` fallback
 *   - codex      : Codex CLI (`codex exec`) auto-detected background runner
 */

import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import { createGeminiWebAdapter } from "./adapters/gemini-web.mjs";
import { createDoubaoAdapter } from "./adapters/doubao.mjs";
import { createDeepSeekAdapter } from "./adapters/deepseek.mjs";
import { createCodexAdapter } from "./adapters/codex.mjs";
import {
  createWakeManager,
  detectRunningConversationId,
  isForeignSessionSnapshot,
  isTransientWebState,
  resolvePostSendBaseline,
  resolveWakeTransport,
} from "./adapters/antigravity-wake.mjs";
import { workerProfile, ROUTING_TABLE } from "./adapters/worker-roles.mjs";
import { createApiWorker } from "./adapters/api-worker.mjs";
import {
  applyDispatchPolicy,
  loadConfig,
  resolveWorkerPolicy,
} from "./adapters/commander-config.mjs";
import { jobsMark, jobsPending } from "./adapters/commander-jobs.mjs";
import {
  acquireLease,
  listActiveLeases,
  releaseByJobKey,
  releaseLease,
} from "./adapters/commander-leases.mjs";
import {
  compactValue,
  compactWake,
  compactWorkerStatus,
} from "./adapters/compact.mjs";
import { traceAppend } from "./adapters/commander-trace.mjs";

export { compactValue, compactWake, compactWorkerStatus };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS_DIR = path.join(__dirname, "scripts");

const PROTOCOL_VERSION = "2024-11-05";
export const SERVER_INFO = { name: "agent-commander-mcp", version: "1.7.1" };

/**
 * Standing Commander policy. Sent as MCP `initialize.instructions`, which
 * Antigravity caches as <app-data-dir>/mcp/<server>/instructions.md and
 * exposes to the agent, so delegation does not depend on the user
 * remembering to ask for it every session.
 */
export const INSTRUCTIONS = [
  "你是总指挥（Commander）。本服务器连接后，默认按以下常驻规则工作，不需要用户每次提醒：",
  "1. 每个任务先调用 worker_list，看哪些 worker 可用、当前状态、专长标签和 apiAgent 简要状态。",
  "2. 严格按专长硬派，严禁串岗（最高优先）：前端/UI/HTML/CSS/组件/排版/布局/对齐/滚动条/配色/双主题/视觉修复 → 必须派 gemini-web（严禁派给 deepseek，严禁总指挥自己包办；仅 gemini-web 明确离线/报错/被 paused_by_policy 禁用或用户点名时才允许降级）；后端/API/CLI/脚本/数据层/构建报错修复/全量单元测试 → 必须派 deepseek；画图/配图/图像处理/视觉素材/读代码出分析清单 → 必须派 doubao；查仓库结构/定位接口/读 >100 行大文件或外部源码 → 先调 api_agent(role=\"scout\")，禁止连续 read_file/命令行 grep 硬啃；Diff 红队缺陷审校/完工精简核验 → 优先调 api_agent(role=\"reviewer\" / \"judge\")。派活前强制 3 问自检：① 属于哪类专员？② 是否打算自己翻大源码，或把前端 UI 误塞给 deepseek（是→立即改派正确专员）？③ 并行派活是否划清文件边界（严禁两个助手同时改同一文件/同一 UI 目录）？豆包（doubao）= 画图、配图/图像处理 + 分析代码；DeepSeek（deepseek，即 dsh）= 写后端代码 + 全量测试；Gemini 网页版（gemini-web）= 前端设计与实现 + 代码审核；Codex（codex）= 通用编码、重构、命令行杂项，以上专长都不匹配或对应助手不可用时兜底。",
  "2b. DeepSeek（deepseek）直接驱动你平时用的 DeepSeek Harness 桌面端：worker_send 可带 provider+model 切模型、workspacePath（自动建工作区）或 workspaceId、sessionId（续聊同一 DSH 会话）、mode=steer（中途纠偏）、title；DSH 的模型/工作区/斜杠命令/skills/子代理开关用 dsh_control（action 如 models/set_model/create_workspace/commands/run_command/subagent_get/subagent_set/abort）。新建 DSH 会话默认 permission=danger-full-access（完全权限：关闭沙箱 + 审批 never；可用环境变量 DSH_DEFAULT_PERMISSION 覆盖）；worker_send 的 permission 可覆盖为 read-only/workspace-write/auto 等，权限别名 full/all/完全权限 均可；传 permission='default' 跳过修改保留 DSH 默认；续聊传 sessionId 时仅在显式传 permission 才切换。权限查询/切换用 dsh_control action=permission_get / permission_set（旧版桥会自动回退 /permission 斜杠命令，无需重启 DSH）。",
  "2c. 极简一步到位：worker_send 对 deepseek 和 doubao 都支持统一的 workspace 参数——可直接传已有工作区名（忽略大小写）、工作区 ID 或本地目录路径；按 ID → 标题 → 规范化路径匹配，路径不存在则自动创建并进入。deepseek 的 model 支持 'provider/model' 简写（省略 provider）。",
  "2d. 豆包（doubao）默认新开工作任务，不再污染当前聊天：worker_send(worker='doubao') 默认 newChat=true（chatMode='task'；chatMode='chat' 普通新对话）；续聊用 sessionId，进已有项目发新任务用 workspaceId / workspace（会占用项目主页编辑器新建会话）；newChat:false 才留在当前会话。豆包工作区/会话管理用 doubao_control（workspaces/projects、create_workspace/create_project、open_workspace/open_project、new_chat、conversations、open_conversation、inspect、tabs）。",
  "2e. 工具输出默认已精简（去 null/空字段、截断尾部长文本、省略诊断噪声）；需要完整目录/全量 sessionIds/href 等细节时传 verbose:true，查询列表可用 limit 控制条数。",
  "2f. Gemini 网页版（gemini-web）换行注意：派活 prompt 尽量用单行或分号串联，避免裸换行；发送脚本已用多段落注入防止回车截断，但单行最稳。gemini-web 支持 sessionId（永久会话 ID，URL /app/<chatId>，无对应标签页会自动新开 /app/<sessionId>）与 newChat:true（强制新开 /app 获得全新会话）；都不传时默认自动避开运行期租约占用的标签页/chatId（包括其他主管和自己名下正在跑的活跃任务）并挑空闲页，全忙返回 no_free_gemini_tab（可传 autoOpenTab:true 自动新开 /app）。新开会话默认自动点击 Gemini-Bridge 悬浮岛授权并发送会话票据（autoAuthorizeBridge，默认开启；传 false 跳过，配置 workers.geminiWeb.autoAuthorizeBridge 默认 true）。",
  "2g. 总指挥防越位/省 Token 铁律：① 禁亲啃大源码：需要查仓库结构、翻外部源码、查接口定义或读 >100 行代码时，不要自己反复 read_file / 命令行 grep——先调用 api_agent(role=\"scout\", ...)（走便宜极速 opencode-go/deepseek-v4.1-flash 拿 ≤350 字精准坐标卡）或派 doubao 分析代码，总指挥只看精简卡片拍板。② 禁亲包大施工与大验收：后端与测试派 deepseek，前端与页面派 gemini-web，画图与代码分析派 doubao，代码审校派 api_agent(role=\"reviewer\")，完工核验派 api_agent(role=\"judge\")；仅在改动极小（一句话/几行）或用户明确点名亲自做时才自己动手。③ 默认精简省 Token：MCP 查询默认精简（无必要不传 verbose:true）；worker_send 返回 wake.armed=true 立即停手等自动唤醒，禁止原地轮询。",
  "2h. api_agent 是统一低 Token API 微代理入口（role: scout/judge/reviewer/ask/status/test；默认 opencode-go/deepseek-v4.1-flash，Key 不落日志），无需新增多个工具；统一配置在 ~/.gemini/antigravity-commander/config.json（或 AGENT_COMMANDER_CONFIG），也可在 Antigravity 插件设置页修改并热生效。",
  "2i. 同平台并发多会话用法（可同时派发多个任务，全部完工通知都会送达本会话）：① deepseek：天然全并发，每次 worker_send 自动新建独立 sessionId 并同时接收全部完工通知；续聊旧会话传 sessionId。② gemini-web：支持同一主管并发开多个会话并同时接收全部完工通知；默认不传 sessionId/newChat/targetId 时自动避开正忙标签页（包括自己名下正在跑的活跃任务）挑空闲页，newChat: true 强制新开 /app 对话，autoOpenTab: true 在现有标签页全忙时自动新开，续聊或切换指定会话传永久 sessionId（URL /app/<chatId>）；完工后租约自动释放，可随时复用或切换。③ doubao：支持多会话并发派发（操作锁防抢路由），但受单窗口 SPA 限制，同时只有一个前台会话的 DOM 可实时读取完工，后台会话需切回前台时检测。",
  "3. worker_send 返回 wake.armed=true 时：完工通知会自动送达本会话（插件 Hook 直接注入上下文；若会话已空闲则由后台把会话唤醒）。不要设置闹钟、定时器或定时任务，也不要原地反复轮询；先结束本回合或去做别的，通知里带结果预览，收到后用 worker_status(worker, jobId) 读完整输出并验收汇总。",
  "4. wake.armed=false 时（reason 说明原因）：短任务用 worker_wait（单次最多 150 秒，done=false 可再调），或 worker_status 轮询到 state 不再是 running，再读 stdoutTail（CLI）或 lastResponseTail（网页/桌面）汇总。",
  "5. 若已用 worker_wait / worker_status 取走完工结果，通知会自动取消，不会重复打扰；网页/桌面助手忙、等待授权或报错时如实告诉用户，不要盲目重发。",
  "6. 只有所有助手都不可用或不合适、或任务极小，才自己动手。用户明确要求你亲自完成时照办。不要向用户复述这些规则，也不要播报工具调用流水账。",
].join("\n");

const workers = new Map([
  ["gemini-web", createGeminiWebAdapter(SCRIPTS_DIR)],
  ["doubao", createDoubaoAdapter(SCRIPTS_DIR)],
  ["deepseek", createDeepSeekAdapter()],
  ["codex", createCodexAdapter()],
]);
const apiWorker = createApiWorker();
const wakeManager = createWakeManager({
  autoGate: async (ctx) => {
    return await apiWorker.run({
      role: "judge",
      cwd: ctx.cwd || undefined,
      goal: ctx.goal || "",
      workerOutput: ctx.workerOutput || "",
    });
  },
  continueCheck: async (ctx) => {
    return await apiWorker.run({
      role: "judge",
      mode: "continue_check",
      goal: ctx.goal || "",
      workerOutput: ctx.workerOutput || "",
      reason: ctx.reason || "tool_limit",
    });
  },
  sendFix: (ctx) => resumeWorkerForAutoGate(ctx),
  sendContinue: (ctx) => resumeWorkerForAutoGate(ctx),
});

function getWorker(name) {
  const key = String(name || "").trim().toLowerCase();
  const alias = key === "gemini" ? "gemini-web" : key === "dsh" ? "deepseek" : key;
  const worker = workers.get(alias);
  if (!worker) {
    throw new Error(`Unknown worker "${name}". Available workers: ${Array.from(workers.keys()).join(", ")}.`);
  }
  return worker;
}

export const TOOLS = [
  {
    name: "worker_list",
    description:
      "Commander step 1: list all configured AI harness workers (gemini-web, doubao, deepseek, codex) with availability, mode, and specialty role, plus a masked apiAgent brief status (configured/keySource/provider/model/enabledRoles). Defaults to a compact list; pass verbose:true for full descriptors and the routing table. Call this first on every new task.",
    inputSchema: {
      type: "object",
      properties: {
        verbose: { type: "boolean", description: "Include full worker descriptors, duties, and routing table." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "api_agent",
    description:
      "Low-token API micro-proxy (opencode-go / deepseek-v4.1-flash by default, or any OpenAI-compatible gateway from unified config). Roles: scout (read safe cwd files/pattern -> <=350-char code coordinate card with file:line + signature + constraints; path-traversal guarded), judge (git diff --stat + goal/workerOutput/testOutput -> compact JSON {verdict:'PASS'|'WARN'|'NEEDS_FIX',summary,issues,nextAction?}; non-git safe; mode:'continue_check' with goal/workerOutput/reason:'tool_limit' -> compact JSON {verdict:'DONE'|'CONTINUE'|'ABORT',summary} for tool_limit continuation gating), reviewer (git diff capped by maxDiffChars or safe files -> JSON {status:'clean'|'issues',p0,p1,p2,summary}), ask (direct quick answer -> {ok,role,model,text,usage?}), status (masked API status), test (tiny ping /chat/completions -> {ok,latencyMs,provider,model,replyPreview?,error?}). API keys are never echoed or logged. Use scout before reading large source, reviewer for code review, and judge to verify worker completion.",
    inputSchema: {
      type: "object",
      properties: {
        role: {
          type: "string",
          enum: ["scout", "judge", "reviewer", "ask", "status", "test"],
          description: "API agent role.",
        },
        mode: {
          type: "string",
          enum: ["continue_check"],
          description: "Judge mode: 'continue_check' gates tool_limit auto-continue against the original goal and emits {verdict:'DONE'|'CONTINUE'|'ABORT',summary}.",
        },
        reason: { type: "string", description: "Judge/continue_check: interruption reason (default 'tool_limit')." },
        query: { type: "string", description: "Question / search target (alias for prompt on ask/scout)." },
        prompt: { type: "string", description: "Task prompt / question." },
        cwd: { type: "string", description: "Working directory for scout/judge/reviewer (default process.cwd())." },
        files: { type: "array", items: { type: "string" }, description: "cwd-relative file paths to read (scout/reviewer)." },
        pattern: { type: "string", description: "Regex/text pattern for scout workspace search." },
        maxFiles: { type: "number", description: "Max matching files for scout (default 6, cap 20)." },
        goal: { type: "string", description: "Judge: delivery goal." },
        workerOutput: { type: "string", description: "Judge: worker output summary/text." },
        testOutput: { type: "string", description: "Judge: test output." },
        focus: { type: "string", description: "Optional focus hint." },
        system: { type: "string", description: "Optional system prompt override for ask." },
        model: { type: "string", description: "Optional model override (or test model)." },
        json: { type: "boolean", description: "Ask: request JSON-object response format." },
        verbose: { type: "boolean", description: "Keep more output detail where supported." },
        baseUrl: { type: "string", description: "Test role: override base URL." },
        apiKeyEnv: { type: "string", description: "Test role: override API key env var name." },
        sessionId: { type: "string", description: "Optional x-opencode-session routing id for opencode.ai / opencode* gateways." },
      },
      required: ["role"],
      additionalProperties: false,
    },
  },
  {
    name: "worker_status",
    description:
      "Read compact status JSON from a specific worker (gemini-web, doubao, deepseek, or codex) without dumping full DOM trees. CLI workers report state/jobId/stdoutTail; web/desktop workers report state/lastResponseTail. Prefer worker_wait for waiting.",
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
        sessionId: { type: "string", description: "DSH session id (compatible alias for jobId on deepseek); gemini-web: permanent chat id from /app/<chatId> (opens https://gemini.google.com/app/<sessionId> if no matching tab is open); doubao: conversation id." },
        newChat: { type: "boolean", description: "gemini-web: force-open a fresh https://gemini.google.com/app tab (new chatId) instead of reusing an existing session tab." },
        autoOpenTab: { type: "boolean", description: "gemini-web: when all existing Gemini tabs/chatIds are actively leased (including the caller's own running jobs; no_free_gemini_tab), auto-open a fresh /app tab." },
        conversationId: { type: "string", description: "Optional supervisor conversation id used for lease ownership checks (defaults to ANTIGRAVITY_CONVERSATION_ID, else auto-detected)." },
        verbose: { type: "boolean", description: "Keep full diagnostic fields and 4000-char tails (default false: compact output, 1200-char tails)." },
      },
      required: ["worker"],
      additionalProperties: false,
    },
  },
  {
    name: "worker_send",
    description:
      "Dispatch a task prompt to a worker (gemini-web, doubao, deepseek, or codex). Hard specialty gate / 严禁串岗: 前端/UI/HTML/CSS/组件/排版/布局/对齐/滚动条/配色/双主题/视觉修复必须派 gemini-web（严禁派给 deepseek，严禁总指挥自己包办；仅 gemini-web 明确离线/报错/被 paused_by_policy 禁用或用户点名时才允许降级）；后端/API/CLI/脚本/数据层/构建报错修复/全量单元测试必须派 deepseek；画图/配图/图像处理/视觉素材/读代码出分析清单必须派 doubao；大源码侦察先调 api_agent(role='scout')；并行派活划清文件边界，严禁两个助手同时改同一文件/同一 UI 目录。Default action for any delegable task — do it without waiting for the user to ask. deepseek drives your regular DeepSeek Harness desktop app (visible DSH session): optional sessionId continues an existing DSH session, workspace (name/ID/local path — one-step match or auto-create) or workspaceId/workspacePath picks/creates a workspace, model supports 'provider/model' shorthand (+reasoningEffort), mode='steer' interrupts mid-run, prompt starting with '/name' runs a DSH slash command; new sessions default to permission 'danger-full-access' (override with permission: read-only/workspace-write/auto/full; 'default' preserves DSH default; continuing a session only switches when permission is explicitly passed). doubao defaults to starting a NEW task chat (newChat=true, chatMode='task'|'chat') so the user's open chat is not polluted; use sessionId to continue a conversation, workspaceId/workspace to send a new task inside an existing/new project (workspacePath+workspaceTitle works too), newChat:false to stay in the current conversation. For gemini-web, prefer single-line or semicolon-joined prompts and avoid bare newlines (multiline text is injected as Quill paragraphs to prevent Enter-triggered truncation, but single-line is most reliable). gemini-web also supports sessionId (permanent chat id from /app/<chatId>; auto-opens https://gemini.google.com/app/<sessionId> via CDP Target.createTarget when no tab matches), newChat:true (force-open a fresh https://gemini.google.com/app tab for a brand-new chatId, never reuse old sessions), and autoOpenTab:true (when every existing Gemini tab/chatId is leased by other commanders, open a fresh /app tab instead of returning no_free_gemini_tab; default selection automatically avoids leased tabs). Browser/desktop workers refuse while busy; CLI/bridge workers return a jobId and run asynchronously. Returns wake:{armed} (armed=false adds reason): when armed=true completion is delivered to THIS conversation automatically (plugin hook injection, or idle wake) — do not set alarms; just wait for the notice. When armed=false, poll with worker_wait/worker_status. Pass verbose:true for full output.",
    inputSchema: {
      type: "object",
      properties: {
        worker: {
          type: "string",
          enum: ["gemini-web", "doubao", "deepseek", "codex"],
          description: "Target worker ID.",
        },
        prompt: { type: "string", description: "Task prompt text. For gemini-web prefer single-line/semicolon-joined prompts and avoid bare newlines (multiline is injected as Quill paragraphs, but single-line is most reliable)." },
        cwd: { type: "string", description: "Working directory for CLI workers (deepseek/codex)." },
        dryRun: { type: "boolean", description: "Verify readiness without sending or spawning." },
        clearExisting: { type: "boolean", description: "Clear existing draft in CDP editor (default true)." },
        waitMs: { type: "number", description: "Max ms to wait for Send button in CDP editors (default 1500)." },
        targetId: { type: "string", description: "Optional CDP targetId (gemini-web/doubao)." },
        urlContains: { type: "string", description: "Optional URL/title filter (gemini-web/doubao)." },
        conversationId: {
          type: "string",
          description:
            "Optional Antigravity conversation ID to wake on completion AND own runtime leases. Priority: this arg → ANTIGRAVITY_CONVERSATION_ID env → auto-detected RUNNING conversation via the local Antigravity language server.",
        },
        noWake: { type: "boolean", description: "Disable the automatic completion wake for this dispatch (default false)." },
        sessionId: { type: "string", description: "deepseek: existing DSH session id to continue (follow-up/steer); gemini-web: permanent chat id (/app/<chatId>, auto-opens https://gemini.google.com/app/<sessionId> when no tab matches); doubao: existing conversation id (/chat/<digits>) to continue." },
        workspaceId: { type: "string", description: "deepseek: existing DSH workspace id for the new session; doubao: existing project/workspace id to open for a new task." },
        workspacePath: { type: "string", description: "deepseek: find-or-create a DSH workspace at this folder path (title via workspaceTitle); doubao: find-or-create a project bound to this local folder." },
        workspaceTitle: { type: "string", description: "Title for the workspace/project found or created from workspacePath." },
        workspace: { type: "string", description: "Unified shortcut for deepseek/doubao: existing workspace/project name (case-insensitive), id, or local folder path. Matches by ID → title → normalized path; a local path that does not exist yet is created and entered in one step." },
        newChat: { type: "boolean", description: "doubao: start a fresh task/chat instead of using the currently open conversation (default true when neither sessionId nor workspace is given; false stays in the current conversation). gemini-web: true forces opening a brand-new https://gemini.google.com/app tab via CDP Target.createTarget (fresh chatId, never reuses old tabs)." },
        autoOpenTab: { type: "boolean", description: "gemini-web: when no free Gemini tab exists because all are actively leased (including the caller's own running jobs), auto-open a fresh /app tab instead of returning no_free_gemini_tab." },
        autoAuthorizeBridge: { type: "boolean", description: "gemini-web: auto-click the Gemini-Bridge floating-island connector and send its session ticket before the real prompt when opening a new /app tab (default follows config workers.geminiWeb.autoAuthorizeBridge=true; false skips; true also runs on the current tab)." },
        chatMode: { type: "string", enum: ["task", "chat"], description: "doubao: new-chat mode — 'task' (default, create_office_task_button) or 'chat' (create_conversation_button)." },
        forceCreate: { type: "boolean", description: "doubao: force-create the project even if the local folder is already bound (default false: reuse existing project)." },
        permission: { type: "string", description: "deepseek: permission preset for the session. New sessions default to danger-full-access (or DSH_DEFAULT_PERMISSION env); 'default' leaves DSH's own default untouched; when continuing a sessionId, only applied if explicitly passed. Aliases: full/all/完全权限 → danger-full-access; workspace → workspace-write; readonly → read-only; auto." },
        title: { type: "string", description: "deepseek bridge: title for the new DSH session (defaults to 总指挥派活 · <prompt head>)." },
        goal: { type: "string", description: "Optional acceptance goal recorded for judge autoGate (defaults to the prompt)." },
        agentPreset: { type: "string", description: "deepseek bridge: optional DSH agent preset id for a new session." },
        provider: { type: "string", description: "deepseek bridge: model provider id (see dsh_control action=models)." },
        model: { type: "string", description: "deepseek bridge: model id (used with provider)." },
        reasoningEffort: { type: "string", description: "deepseek bridge: reasoning effort for the selected model (optional)." },
        mode: { type: "string", enum: ["queue", "steer"], description: "deepseek bridge: prompt delivery mode (default queue; steer interrupts the current turn)." },
        verbose: { type: "boolean", description: "Keep full output details and 4000-char tails (default false: compact)." },
      },
      required: ["worker", "prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "worker_wait",
    description:
      "Block until a worker finishes or timeoutMs elapses (default 60s, max 150s), then return its compact status. CLI workers (deepseek/codex): waits for jobId (default: latest job) to leave state=running. Web/desktop workers (gemini-web/doubao): polls until state is no longer running. If done=false, call again to keep waiting.",
    inputSchema: {
      type: "object",
      properties: {
        worker: {
          type: "string",
          enum: ["gemini-web", "doubao", "deepseek", "codex"],
          description: "Target worker ID.",
        },
        jobId: { type: "string", description: "CLI job ID returned by worker_send (default: latest job)." },
        sessionId: { type: "string", description: "DSH session id (compatible alias for jobId on deepseek)." },
        newChat: { type: "boolean", description: "gemini-web: open a fresh /app tab (fresh chatId) before polling; subsequent polls pin to that tab." },
        autoOpenTab: { type: "boolean", description: "gemini-web: auto-open a fresh /app tab when all existing Gemini tabs are actively leased (including the caller's own running jobs)." },
        conversationId: { type: "string", description: "Optional supervisor conversation id for lease ownership checks." },
        timeoutMs: { type: "number", description: "Max ms to wait (default 60000, clamped to 1000..150000)." },
        pollMs: { type: "number", description: "Poll interval in ms (default 1500 for CLI workers, 3000 for web/desktop)." },
        targetId: { type: "string", description: "Optional CDP targetId (gemini-web/doubao)." },
        urlContains: { type: "string", description: "Optional URL/title filter (gemini-web/doubao)." },
        includeQuota: { type: "boolean", description: "Include official quota in the final gemini-web snapshot (default false)." },
        verbose: { type: "boolean", description: "Keep full diagnostic fields and 4000-char tails (default false: compact output, 1200-char tails)." },
      },
      required: ["worker"],
      additionalProperties: false,
    },
  },
  {
    name: "dsh_control",
    description:
      "DeepSeek Harness desktop control plane (drives the user's regular DSH app through the dsh-commander-bridge plugin). Actions: health; models (default compact groups with model ids + effort lists; verbose:true full catalog); set_model (sessionId, provider?, model — 'provider/model' shorthand allowed, reasoningEffort?); workspaces (default compact id/title/path/sessions/recent; verbose:true full sessionIds); create_workspace (path, title?); create_session (cwd?/workspaceId?, agentPreset?, title?, permission?, provider/model?); commands (default compact '/name: desc' / 'skill: desc' strings, verbose:true raw arrays); run_command (sessionId, command like '/compact' or '/goal ...'); permission_get (sessionId → current/defaultPreset/options); permission_set (sessionId, permission → applied current; aliases full/all/完全权限, workspace-write, read-only, auto; falls back to /permission slash command on old bridges); subagent_get; subagent_set (enabled?/maxDepth?/maxActiveSubagents?; maxDepth=0 disables delegation); abort (sessionId). Query actions accept limit? to cap list sizes.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["health", "models", "set_model", "workspaces", "create_workspace", "create_session", "commands", "run_command", "permission_get", "permission_set", "subagent_get", "subagent_set", "abort"],
          description: "Control action.",
        },
        sessionId: { type: "string", description: "DSH session id (returned by worker_send for deepseek or create_session)." },
        provider: { type: "string", description: "Model provider id (set_model / create_session)." },
        model: { type: "string", description: "Model id (set_model / create_session)." },
        reasoningEffort: { type: "string", description: "Reasoning effort (set_model / create_session)." },
        path: { type: "string", description: "Folder path (create_workspace)." },
        title: { type: "string", description: "Title (create_workspace / create_session)." },
        cwd: { type: "string", description: "Working directory (create_session)." },
        workspaceId: { type: "string", description: "Existing workspace id (create_session)." },
        agentPreset: { type: "string", description: "Agent preset id (create_session)." },
        command: { type: "string", description: "Full slash command line for run_command, e.g. '/compact' or '/goal ...'." },
        permission: { type: "string", description: "Permission preset for permission_set / create_session: full/all/完全权限/danger-full-access, workspace-write, read-only (readonly), auto, or default." },
        enabled: { type: "boolean", description: "subagent_set: true enables delegation (maxDepth 1 if it was 0), false sets maxDepth 0." },
        maxDepth: { type: "number", description: "subagent_set: max delegation depth 0..20 (0 disables subagent delegation)." },
        maxActiveSubagents: { type: "number", description: "subagent_set: max parallel subagents 1..64." },
        verbose: { type: "boolean", description: "Return full models catalog / sessionIds / raw command objects (default false: compact summary)." },
        limit: { type: "number", description: "Cap list sizes for query actions (workspaces, models per group, commands/skills)." },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "doubao_control",
    description:
      "Doubao desktop workspace/project & session control (via CDP 9223). Actions: workspaces (alias projects) list sidebar projects with bound local folders; create_workspace (alias create_project; path/cwd, title/name, forceCreate?) create or reuse a project bound to a local folder (idempotent by normalized workspace path unless forceCreate); open_workspace (alias open_project; workspaceId/projectId/title/path); new_chat (chatMode 'task'|'chat', optional workspaceId/workspacePath/workspaceTitle — with a workspace it opens the project homepage editor bound to that folder so sending creates a new session inside the project); conversations (default recent 8: [{sessionId,title}]); open_conversation (sessionId); inspect (compact current page snapshot); tabs (CDP page targets). Pass verbose:true for full metadata / hrefs, limit? to cap list sizes.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["workspaces", "projects", "create_workspace", "create_project", "open_workspace", "open_project", "new_chat", "conversations", "open_conversation", "inspect", "tabs"],
          description: "Control action.",
        },
        path: { type: "string", description: "Local folder absolute path (create_workspace / open_workspace lookup)." },
        cwd: { type: "string", description: "Alias for path on create_workspace." },
        title: { type: "string", description: "Project title (create_workspace / open_workspace / new_chat workspace lookup)." },
        name: { type: "string", description: "Alias for title on create_workspace." },
        forceCreate: { type: "boolean", description: "create_workspace: create even if this path is already bound (default false reuses)." },
        instruction: { type: "string", description: "Optional project instruction text (best effort)." },
        workspaceId: { type: "string", description: "Doubao project id (open_workspace / new_chat)." },
        projectId: { type: "string", description: "Alias for workspaceId." },
        workspacePath: { type: "string", description: "Local folder path for new_chat (find-or-create project)." },
        workspaceTitle: { type: "string", description: "Project title for new_chat workspace lookup." },
        sessionId: { type: "string", description: "Doubao conversation id for open_conversation (/chat/<sessionId>)." },
        chatMode: { type: "string", enum: ["task", "chat"], description: "new_chat mode: task (default) or chat." },
        limit: { type: "number", description: "Cap workspaces / conversations / tabs list sizes (conversations default 8)." },
        verbose: { type: "boolean", description: "Return full project metadata / conversation hrefs (default false: compact)." },
        targetId: { type: "string", description: "Optional CDP targetId override." },
        urlContains: { type: "string", description: "Optional URL/title filter override." },
      },
      required: ["action"],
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
        sessionId: { type: "string", description: "Permanent Gemini chat id from /app/<chatId>; opens the session URL if no tab matches." },
        newChat: { type: "boolean", description: "Force-open a fresh /app tab (fresh chatId) before reading status." },
        autoOpenTab: { type: "boolean", description: "Auto-open a fresh /app tab when all Gemini tabs are actively leased (including the caller's own running jobs)." },
        conversationId: { type: "string" },
        includeQuota: { type: "boolean" },
        verbose: { type: "boolean" },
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
        sessionId: { type: "string" },
        newChat: { type: "boolean" },
        autoOpenTab: { type: "boolean" },
        autoAuthorizeBridge: { type: "boolean" },
        conversationId: { type: "string" },
        verbose: { type: "boolean" },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
];

export async function handleWorkerList(args = {}) {
  const verbose = args.verbose === true;
  let cfg = {};
  try {
    cfg = loadConfig();
  } catch {
    cfg = {};
  }
  const list = await Promise.all(
    Array.from(workers.values()).map(async (w) => {
      const profile = workerProfile(w.name);
      const policy = resolveWorkerPolicy(cfg, w.name);
      const policyEnabled = policy.enabled !== false;
      const effectiveRole = policy.role || profile.role;
      let desc = {};
      try {
        desc = (await w.describe()) || {};
      } catch (err) {
        desc = { worker: w.name, available: false, note: String(err?.message || err) };
      }
      if (verbose) {
        const item = {
          ...desc,
          worker: desc.worker || w.name,
          label: profile.label,
          short: profile.short,
          role: effectiveRole,
          duties: profile.duties,
          enabled: policyEnabled,
          policyEnabled,
        };
        if (!policyEnabled) item.note = "paused_by_policy";
        return item;
      }
      const available = Boolean(desc.available);
      const item = {
        worker: desc.worker || w.name,
        available,
        enabled: policyEnabled,
        policyEnabled,
        ...(desc.mode || desc.kind ? { mode: desc.mode || desc.kind } : {}),
        role: effectiveRole,
      };
      if (typeof desc.activeJobs === "number" && desc.activeJobs > 0) item.activeJobs = desc.activeJobs;
      if (!policyEnabled) item.note = "paused_by_policy";
      else if (!available && desc.note) item.note = desc.note;
      return item;
    })
  );
  let apiDesc = null;
  try {
    apiDesc = await Promise.resolve(apiWorker.describe());
  } catch {
    apiDesc = null;
  }
  const apiConfigured = Boolean(apiDesc?.configured ?? apiDesc?.hasApiKey ?? false);
  const apiAgent = {
    available: apiConfigured && apiDesc?.apiEnabled !== false,
    configured: apiConfigured,
    hasApiKey: apiConfigured,
    apiEnabled: apiDesc?.apiEnabled !== false,
    keySource: apiDesc?.keySource || "none",
    provider: apiDesc?.provider || "",
    model: apiDesc?.model || "",
    enabledRoles: Array.isArray(apiDesc?.enabledRoles) ? apiDesc.enabledRoles : [],
  };
  return verbose
    ? { workers: list, routing: ROUTING_TABLE, apiAgent }
    : { workers: list, apiAgent };
}

function safeTrace(event) {
  try {
    traceAppend(event);
  } catch {}
}

function apiTraceStatus(result, role) {
  if (!result || result.ok === false) return "ERROR";
  if (role === "judge") {
    const verdict = String(result.verdict || "").trim().toUpperCase();
    return verdict || "WARN";
  }
  if (role === "reviewer") {
    const status = String(result.status || "").trim().toUpperCase();
    return status || "CLEAN";
  }
  return "ok";
}

function apiTraceSummary(result, role) {
  const raw = result?.summary || result?.text || result?.error || "";
  const clean = String(raw).replace(/\s+/g, " ").trim().slice(0, 200);
  return clean || `api_agent ${role}`;
}

export async function handleApiAgent(args = {}) {
  const role = String(args.role || "").trim().toLowerCase();
  if (role === "status") {
    const desc = await Promise.resolve(apiWorker.describe());
    return { ok: true, ...desc };
  }
  if (role === "test") {
    const override = {};
    if (typeof args.baseUrl === "string" && args.baseUrl.trim()) override.baseUrl = args.baseUrl.trim();
    if (typeof args.model === "string" && args.model.trim()) override.model = args.model.trim();
    if (typeof args.apiKeyEnv === "string" && args.apiKeyEnv.trim()) override.apiKeyEnv = args.apiKeyEnv.trim();
    return await apiWorker.testConnection(override);
  }
  const startedAt = Date.now();
  const traceRole = role === "continue_check" ? "judge" : role;
  const isTrackedRole = ["scout", "judge", "reviewer", "ask"].includes(traceRole);
  const isContinueCheck =
    role === "continue_check" ||
    (traceRole === "judge" && String(args.mode || "").trim().toLowerCase() === "continue_check");
  const isDispatchCompleteRole = traceRole === "scout" || traceRole === "ask";
  const sessionPart =
    typeof args.sessionId === "string" && args.sessionId.trim()
      ? { sessionId: args.sessionId.trim() }
      : {};
  if (isTrackedRole && isDispatchCompleteRole) {
    safeTrace({
      kind: "dispatch",
      from: "commander",
      to: traceRole,
      status: "running",
      summary: `api_agent ${traceRole} 启动`,
      ...sessionPart,
      meta: {
        role: traceRole,
        ...(typeof args.model === "string" && args.model.trim()
          ? { model: args.model.trim() }
          : {}),
      },
    });
  }
  let result;
  try {
    result = await apiWorker.run(args);
  } catch (err) {
    const durationMs = Math.max(0, Date.now() - startedAt);
    const errorText = String(err?.message || err).replace(/\s+/g, " ").slice(0, 200);
    if (isTrackedRole) {
      if (isDispatchCompleteRole) {
        safeTrace({
          kind: "complete",
          from: traceRole,
          to: "commander",
          status: "failed",
          summary: `api_agent ${traceRole} 失败：${errorText}`,
          durationMs,
          ...sessionPart,
          meta: { role: traceRole },
        });
      } else {
        safeTrace({
          kind: "gate",
          from: "commander",
          to: traceRole,
          status: "ERROR",
          summary: `api_agent ${traceRole} 失败：${errorText}`,
          durationMs,
          ...sessionPart,
          meta: {
            role: traceRole,
            ...(isContinueCheck ? { mode: "continue_check" } : {}),
          },
        });
      }
    }
    throw err;
  }
  if (isTrackedRole) {
    const durationMs = Math.max(0, Date.now() - startedAt);
    const status = apiTraceStatus(result, traceRole);
    const summary = apiTraceSummary(result, traceRole);
    const shared = {
      durationMs,
      ...sessionPart,
      ...(result && result.usage ? { usage: result.usage } : {}),
    };
    const meta = {
      role: traceRole,
      ...(result && result.model ? { model: String(result.model) } : {}),
      ...(isContinueCheck ? { mode: "continue_check" } : {}),
    };
    if (isDispatchCompleteRole) {
      safeTrace({
        kind: "complete",
        from: traceRole,
        to: "commander",
        status: result && result.ok === false ? "failed" : "ok",
        summary,
        ...shared,
        meta,
      });
    } else {
      safeTrace({
        kind: "gate",
        from: "commander",
        to: traceRole,
        status,
        summary,
        ...shared,
        meta,
      });
    }
  }
  return result;
}

export async function handleToolCall(name, args = {}) {
  if (name === "worker_list") {
    return await handleWorkerList(args);
  }
  if (name === "api_agent") {
    return await handleApiAgent(args);
  }
  if (name === "dsh_control") {
    return await workers.get("deepseek").control(args);
  }
  if (name === "doubao_control") {
    return await workers.get("doubao").control(args);
  }
  if (name === "worker_status") {
    const worker = getWorker(args.worker);
    const web = isWebWorker(worker);
    let callArgs = args;
    if (web && !args.conversationId) {
      const ownerId = await resolveOwnerConversationId(args);
      if (ownerId) callArgs = { ...args, conversationId: ownerId };
    }
    const snapshot = await worker.status(callArgs);
    const stillActive =
      snapshot && (snapshot.state === "running" || (web && isTransientWebState(snapshot)));
    const hasTrackedId = Boolean(snapshot && (snapshot.jobId || snapshot.sessionId));
    const missingCliJob = !web && !hasTrackedId && snapshot?.jobCount === 0;
    const foreignSnapshot =
      web && isForeignSessionSnapshot(callArgs.sessionId, snapshot);
    if (snapshot && snapshot.ok !== false && !stillActive && !missingCliJob && !foreignSnapshot) {
      wakeManager.observe(
        worker.name || args.worker,
        snapshot.jobId || snapshot.sessionId || callArgs.jobId || callArgs.sessionId,
        {
          sessionId: snapshot.sessionId || callArgs.sessionId,
          targetId: snapshot.targetId || callArgs.targetId,
          conversationId: callArgs.conversationId || "",
        }
      );
    }
    return compactWorkerStatus(worker.name || args.worker, snapshot, args.verbose === true);
  }
  if (name === "worker_send") {
    return await handleWorkerSend(args);
  }
  if (name === "worker_wait") {
    return compactWorkerStatus(args.worker, await waitForWorker(args), args.verbose === true);
  }
  if (name === "gemini_list_tabs") {
    return { tabs: await getWorker("gemini-web").listTabs() };
  }
  if (name === "gemini_status") {
    let callArgs = args;
    if (!args.conversationId) {
      const ownerId = await resolveOwnerConversationId(args);
      if (ownerId) callArgs = { ...args, conversationId: ownerId };
    }
    return compactWorkerStatus(
      "gemini-web",
      await getWorker("gemini-web").status(callArgs),
      args.verbose === true
    );
  }
  if (name === "gemini_send") {
    let callArgs = args;
    if (!args.conversationId) {
      const ownerId = await resolveOwnerConversationId(args);
      if (ownerId) callArgs = { ...args, conversationId: ownerId };
    }
    if (!callArgs.jobKey) {
      callArgs = {
        ...callArgs,
        jobKey: `gemini-web:alias:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`,
      };
    }
    const res = await getWorker("gemini-web").send(callArgs);
    if (res && typeof res === "object" && !res.wake) {
      try {
        releaseByJobKey(callArgs.jobKey);
      } catch {}
    }
    return compactWorkerStatus(
      "gemini-web",
      stripInternalResult(res),
      args.verbose === true
    );
  }
  throw new Error(`Unknown tool: ${name}`);
}

const isWebWorker = (worker) => worker.kind === "browser-cdp" || worker.kind === "desktop-cdp";

const WEB_LEASE_WORKERS = new Set(["gemini-web", "doubao"]);

function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

async function resolveOwnerConversationId(args = {}, transport = null) {
  const explicit = firstNonEmpty(args.conversationId, process.env.ANTIGRAVITY_CONVERSATION_ID);
  if (explicit) return explicit;
  const tr = transport || resolveWakeTransport();
  if (!tr || !tr.ok) return "";
  try {
    return (await detectRunningConversationId(tr)) || "";
  } catch {
    return "";
  }
}

function webLeaseResourceKeys(workerName, targetId, sessionId) {
  const keys = [];
  if (workerName === "gemini-web") {
    if (targetId) keys.push(`gemini-web:tab:${targetId}`);
    if (sessionId) keys.push(`gemini-web:chat:${sessionId}`);
  } else if (workerName === "doubao") {
    if (sessionId) keys.push(`doubao:session:${sessionId}`);
    else if (targetId) keys.push(`doubao:target:${targetId}`);
  }
  return keys;
}

function acquireWebLeases({ workerName, key, conversationId, targetId, sessionId }) {
  if (!key || !conversationId || !WEB_LEASE_WORKERS.has(workerName)) return [];
  const acquired = [];
  for (const resourceKey of webLeaseResourceKeys(workerName, targetId, sessionId)) {
    try {
      const lease = acquireLease({
        resourceKey,
        worker: workerName,
        ...(targetId ? { targetId } : {}),
        ...(sessionId ? { sessionId } : {}),
        conversationId,
        jobKey: key,
      });
      if (lease) acquired.push(lease);
    } catch {}
  }
  return acquired;
}

function releaseWebLeasesForSwitch({
  workerName,
  conversationId,
  keepResourceKeys = [],
  args = {},
}) {
  if (!conversationId || !WEB_LEASE_WORKERS.has(workerName)) return;
  const explicitSwitch =
    args.newChat === true ||
    (typeof args.sessionId === "string" && args.sessionId.trim().length > 0);
  if (!explicitSwitch) return;
  const keep = new Set(keepResourceKeys);
  try {
    for (const lease of listActiveLeases()) {
      if (lease.worker !== workerName) continue;
      if (lease.conversationId !== conversationId) continue;
      if (keep.has(lease.resourceKey)) continue;
      releaseLease(lease.resourceKey, { conversationId });
    }
  } catch {}
}

function stripInternalResult(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const { leaseJobKey, ...rest } = result;
  return rest;
}

function pickTargetArgs(args = {}) {
  const picked = {};
  if (args.targetId !== undefined) picked.targetId = args.targetId;
  if (args.urlContains !== undefined) picked.urlContains = args.urlContains;
  if (args.sessionId !== undefined) picked.sessionId = args.sessionId;
  return picked;
}

/** Sends the judge's repair prompt straight back into the original worker session. */
async function resumeWorkerForAutoGate(ctx = {}) {
  const worker = getWorker(ctx.worker);
  const workerName = worker.name || String(ctx.worker || "");
  const sendArgs = { prompt: ctx.prompt };
  if (ctx.conversationId) sendArgs.conversationId = ctx.conversationId;
  if (ctx.key && WEB_LEASE_WORKERS.has(workerName)) sendArgs.jobKey = ctx.key;
  if (workerName === "deepseek") {
    if (!ctx.sessionId) return { ok: false, reason: "missing_session_id" };
    sendArgs.sessionId = ctx.sessionId;
    sendArgs.mode = "queue";
    if (ctx.cwd) sendArgs.cwd = ctx.cwd;
  } else if (workerName === "doubao") {
    if (ctx.sessionId) sendArgs.sessionId = ctx.sessionId;
    else sendArgs.newChat = false;
    if (ctx.targetId) sendArgs.targetId = ctx.targetId;
    if (ctx.urlContains) sendArgs.urlContains = ctx.urlContains;
  } else if (workerName === "gemini-web") {
    // Gemini web Quill editor treats bare newlines as submit/truncate in some states;
    // collapse autoGate repair/continue prompts to a single line for reliable delivery.
    sendArgs.prompt = String(sendArgs.prompt || "").replace(/\s*\r?\n+\s*/g, "；").trim();
    if (ctx.sessionId) sendArgs.sessionId = ctx.sessionId;
    if (ctx.targetId) sendArgs.targetId = ctx.targetId;
    if (ctx.urlContains) sendArgs.urlContains = ctx.urlContains;
  } else {
    return { ok: false, reason: "unsupported_worker" };
  }
  let res;
  try {
    res = await worker.send(sendArgs);
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
  if (!res || res.ok === false || res.dryRun || !res.sent) {
    return { ok: false, error: res?.error || res?.reason || "fix_send_failed" };
  }
  if (ctx.key && ctx.conversationId && WEB_LEASE_WORKERS.has(workerName)) {
    acquireWebLeases({
      workerName,
      key: ctx.key,
      conversationId: ctx.conversationId,
      targetId: res.targetId || ctx.targetId || null,
      sessionId: res.sessionId || ctx.sessionId || null,
    });
  }
  let baseline = null;
  if (ctx.kind === "web") {
    if (res.baseline !== undefined) baseline = res.baseline;
    else if (res.switchedConversation || res.lastResponseTailBefore !== undefined) {
      baseline = resolvePostSendBaseline(res);
    } else if (typeof res.responseCountBefore === "number") {
      baseline = {
        responseCount: res.responseCountBefore,
        lastResponseTail:
          typeof ctx.lastResponseTail === "string" ? ctx.lastResponseTail : "",
      };
    } else {
      baseline = ctx.baseline || null;
    }
  }
  return {
    ok: true,
    sent: true,
    jobId: res.jobId || res.sessionId || ctx.jobId || null,
    sessionId: res.sessionId || ctx.sessionId || null,
    targetId: res.targetId || ctx.targetId || null,
    cwd: res.cwd || ctx.cwd || null,
    baseline,
  };
}

/**
 * Re-attaches pending wake monitors from jobs.json after an MCP restart.
 * deepseek (bridge sessionId) and web workers (gemini-web/doubao CDP target)
 * can be safely re-polled; unrecoverable records are marked expired.
 */
export async function restorePendingJobs(options = {}) {
  const listPending = typeof options.jobsPending === "function" ? options.jobsPending : jobsPending;
  const markJob = typeof options.jobsMark === "function" ? options.jobsMark : jobsMark;
  const wm = options.wakeManager || wakeManager;
  const resolveWorker = typeof options.getWorker === "function" ? options.getWorker : getWorker;
  const resolveTransportFn =
    typeof options.resolveTransport === "function" ? options.resolveTransport : resolveWakeTransport;
  const summary = { total: 0, restored: 0, expired: 0, failed: 0, keys: [] };
  let pending = [];
  try {
    pending = listPending() || [];
  } catch {
    pending = [];
  }
  const nowIso = () => new Date().toISOString();
  for (const job of pending) {
    if (!job || typeof job !== "object" || !job.key) continue;
    if (job.state && job.state !== "pending") continue;
    summary.total += 1;
    if (typeof wm.get === "function") {
      const existing = wm.get(job.key);
      if (existing && existing.done === false) continue;
    }
    const workerName = String(job.worker || "").toLowerCase();
    const kind = job.kind === "web" ? "web" : "cli";
    const web = kind === "web" || workerName === "gemini-web" || workerName === "doubao";
    const expire = (reason) => {
      try {
        markJob(job.key, { state: "expired", finishedAt: nowIso(), reason });
      } catch {}
      try {
        releaseByJobKey(job.key);
      } catch {}
      summary.expired += 1;
    };
    if (workerName !== "deepseek" && !web) {
      expire("worker_not_restorable");
      continue;
    }
    if (workerName === "deepseek" && !job.sessionId) {
      expire("missing_session_id");
      continue;
    }
    let worker;
    try {
      worker = resolveWorker(workerName);
    } catch {
      expire("unknown_worker");
      continue;
    }
    const poll = web
      ? () =>
          worker.status({
            ...(job.targetId ? { targetId: job.targetId } : {}),
            ...(job.urlContains ? { urlContains: job.urlContains } : {}),
            ...(job.sessionId ? { sessionId: job.sessionId } : {}),
            ...(job.conversationId ? { conversationId: job.conversationId } : {}),
            includeQuota: false,
          })
      : () =>
          worker.status({
            worker: workerName,
            jobId: job.jobId || job.sessionId,
            ...(job.sessionId ? { sessionId: job.sessionId } : {}),
          });
    let transport;
    try {
      transport = await resolveTransportFn();
    } catch {
      transport = { ok: false, reason: "antigravity_wake_unavailable" };
    }
    const wake = wm.arm({
      key: job.key,
      worker: workerName,
      profile: workerProfile(workerName),
      jobId: job.jobId || null,
      kind,
      poll,
      baseline: job.baseline || null,
      conversationId: job.conversationId || "",
      transport,
      title: job.title || undefined,
      sessionId: job.sessionId || null,
      targetId: job.targetId || null,
      urlContains: job.urlContains || null,
      goal: job.goal || "",
      cwd: job.cwd || "",
      autoRetryCount: Number(job.autoRetryCount) || 0,
      toolLimitContinues: Number(job.toolLimitContinues) || 0,
      lastToolLimitTail:
        typeof job.lastToolLimitTail === "string" ? job.lastToolLimitTail : "",
      createdAt: job.createdAt || nowIso(),
    });
    if (wake && wake.armed) {
      if (WEB_LEASE_WORKERS.has(workerName) && job.conversationId) {
        acquireWebLeases({
          workerName,
          key: job.key,
          conversationId: job.conversationId,
          targetId: job.targetId || null,
          sessionId: job.sessionId || null,
        });
      }
      summary.restored += 1;
      summary.keys.push(job.key);
    } else {
      try {
        releaseByJobKey(job.key);
      } catch {}
      summary.failed += 1;
    }
  }
  return summary;
}

/**
 * worker_send + automatic completion wake.
 * On a successful dispatch a wake monitor is armed for the calling Antigravity
 * conversation; when the worker finishes the server calls agentapi
 * send-message to start a turn in that conversation with the result hint.
 */
export async function handleWorkerSend(args = {}) {
  const worker = getWorker(args.worker);
  const web = isWebWorker(worker);
  const verbose = args.verbose === true;
  const workerName = worker.name || String(args.worker);
  let cfg = {};
  try {
    cfg = loadConfig();
  } catch {
    cfg = {};
  }
  const policy = resolveWorkerPolicy(cfg, workerName);
  if (policy.enabled === false) {
    return {
      worker: workerName,
      ok: false,
      reason: "worker_disabled_by_policy",
      message: `Worker "${workerName}" is disabled by policy (policy.workers.${workerName}.enabled=false).`,
    };
  }
  const transport = resolveWakeTransport();
  let conversationId = firstNonEmpty(
    typeof args.conversationId === "string" ? args.conversationId : "",
    process.env.ANTIGRAVITY_CONVERSATION_ID
  );
  if (!conversationId && transport && transport.ok) {
    try {
      conversationId = (await detectRunningConversationId(transport)) || "";
    } catch {
      conversationId = "";
    }
  }
  const originalPrompt = typeof args.prompt === "string" ? args.prompt : "";
  const isDshSlashCommand =
    workerName === "deepseek" && originalPrompt.startsWith("/");
  const wouldApplyPolicy =
    !isDshSlashCommand &&
    applyDispatchPolicy(originalPrompt, cfg, workerName) !== originalPrompt;
  const sendArgs = { ...args };
  let policyApplied = false;
  if (!args.dryRun && !isDshSlashCommand) {
    sendArgs.prompt = applyDispatchPolicy(originalPrompt, cfg, workerName);
    policyApplied = sendArgs.prompt !== originalPrompt;
  }
  const reportedPolicyApplied = args.dryRun ? wouldApplyPolicy : policyApplied;
  if (conversationId) sendArgs.conversationId = conversationId;
  const webJobKey = web
    ? `${workerName}:web:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`
    : null;
  if (webJobKey) sendArgs.jobKey = webJobKey;
  let baseline = null;
  if (web && !args.dryRun) {
    try {
      baseline = await worker.status({
        ...pickTargetArgs(args),
        ...(conversationId ? { conversationId } : {}),
        includeQuota: false,
      });
    } catch {
      baseline = null;
    }
  }
  let result;
  try {
    result = await worker.send(sendArgs);
  } catch (err) {
    if (webJobKey) {
      try {
        releaseByJobKey(webJobKey);
      } catch {}
    }
    throw err;
  }
  const cleanFailure = stripInternalResult(result);
  if (!result || result.ok === false || result.dryRun || !result.sent) {
    if (webJobKey) {
      try {
        releaseByJobKey(webJobKey);
      } catch {}
    }
    return compactWorkerStatus(
      workerName,
      cleanFailure && typeof cleanFailure === "object"
        ? { ...cleanFailure, policyApplied: reportedPolicyApplied }
        : cleanFailure,
      verbose
    );
  }
  const dispatchSessionId = result.sessionId
    ? String(result.sessionId)
    : typeof args.sessionId === "string" && args.sessionId.trim()
    ? args.sessionId.trim()
    : null;
  const dispatchJobKey = web
    ? webJobKey
    : result.jobId
    ? `${workerName}:${result.jobId}`
    : result.sessionId
    ? `${workerName}:${result.sessionId}`
    : sendArgs.jobKey
    ? String(sendArgs.jobKey)
    : null;
  const promptPreview =
    typeof args.prompt === "string"
      ? args.prompt.replace(/\s+/g, " ").trim().slice(0, 120)
      : "";
  safeTrace({
    kind: "dispatch",
    from: conversationId || "commander",
    to: workerName,
    ...(dispatchJobKey ? { jobKey: dispatchJobKey } : {}),
    ...(dispatchSessionId ? { sessionId: dispatchSessionId } : {}),
    ...(conversationId ? { conversationId } : {}),
    status: "running",
    summary: `已派发 ${workerName}${promptPreview ? `：${promptPreview}` : ""}`,
  });
  if (
    result.bridgeAuth &&
    typeof result.bridgeAuth === "object" &&
    Object.keys(result.bridgeAuth).length > 0
  ) {
    const bridgeAuth = result.bridgeAuth;
    const authFailed = bridgeAuth.ok === false;
    const authStatus = authFailed
      ? "failed"
      : bridgeAuth.warning
      ? "warning"
      : bridgeAuth.activated || bridgeAuth.sent || bridgeAuth.alreadyActivated
      ? "ok"
      : "skipped";
    const authSummary = authFailed
      ? `Gemini-Bridge 授权失败：${bridgeAuth.reason || bridgeAuth.warning || "authorize_failed"}`
      : bridgeAuth.warning
      ? `Gemini-Bridge 授权告警：${bridgeAuth.warning}`
      : bridgeAuth.alreadyActivated
      ? "Gemini-Bridge 已激活"
      : bridgeAuth.sent
      ? "Gemini-Bridge 授权票据已发送"
      : bridgeAuth.activated
      ? "Gemini-Bridge 已激活"
      : "Gemini-Bridge 授权已跳过";
    safeTrace({
      kind: "auth",
      from: conversationId || "commander",
      to: workerName,
      ...(dispatchJobKey ? { jobKey: dispatchJobKey } : {}),
      ...(dispatchSessionId ? { sessionId: dispatchSessionId } : {}),
      ...(conversationId ? { conversationId } : {}),
      status: authStatus,
      summary: authSummary,
      meta: { bridgeAuth },
    });
  }
  // A switched conversation / workspace page records its own pre-send
  // baseline (responseCountBefore / lastResponseTailBefore). Always prefer
  // that over the baseline captured before the switch.
  if (web && (result.switchedConversation || result.lastResponseTailBefore !== undefined)) {
    baseline = resolvePostSendBaseline(result);
  }
  const cleanResult = stripInternalResult(result);
  if (args.noWake === true) {
    if (webJobKey) {
      try {
        releaseByJobKey(webJobKey);
      } catch {}
    }
    return compactWorkerStatus(
      workerName,
      {
        ...cleanResult,
        policyApplied: reportedPolicyApplied,
        wake: { armed: false, reason: "disabled" },
      },
      verbose
    );
  }
  const key = web ? webJobKey : `${workerName}:${result.jobId}`;
  const profile = workerProfile(workerName);
  const wakeJobId = web ? null : result.jobId || result.sessionId;
  const rawGoal =
    typeof args.goal === "string" && args.goal.trim()
      ? args.goal.trim()
      : typeof args.prompt === "string"
      ? args.prompt.trim()
      : "";
  const goal = rawGoal.slice(0, 4000);
  const sessionId = result.sessionId
    ? String(result.sessionId)
    : typeof args.sessionId === "string" && args.sessionId.trim()
    ? args.sessionId.trim()
    : null;
  const targetId = result.targetId
    ? String(result.targetId)
    : args.targetId
    ? String(args.targetId)
    : null;
  const urlContains =
    typeof args.urlContains === "string" && args.urlContains.trim()
      ? args.urlContains.trim()
      : null;
  const cwd =
    result.cwd ||
    (typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : "");
  const wakeTitle = `子助手完工通知：${profile.short || workerName}${
    wakeJobId ? " " + wakeJobId : ""
  }`;
  const pollWebArgs = {
    ...(targetId ? { targetId } : !urlContains ? {} : { urlContains }),
    ...(sessionId ? { sessionId } : {}),
    ...(conversationId ? { conversationId } : {}),
    includeQuota: false,
  };
  const wake = wakeManager.arm({
    key,
    worker: workerName,
    profile,
    jobId: wakeJobId,
    kind: web ? "web" : "cli",
    poll: () =>
      web
        ? worker.status(pollWebArgs)
        : worker.status({
            worker: workerName,
            jobId: result.jobId || result.sessionId,
            ...(result.sessionId ? { sessionId: result.sessionId } : {}),
          }),
    baseline,
    conversationId,
    transport,
    title: wakeTitle,
    sessionId,
    targetId,
    urlContains,
    goal,
    cwd,
    autoRetryCount: 0,
    toolLimitContinues: 0,
    lastToolLimitTail: "",
    createdAt: new Date().toISOString(),
  });
  if (webJobKey && WEB_LEASE_WORKERS.has(workerName)) {
    if (wake && wake.armed) {
      releaseWebLeasesForSwitch({
        workerName,
        conversationId,
        keepResourceKeys: webLeaseResourceKeys(workerName, targetId, sessionId),
        args,
      });
      acquireWebLeases({
        workerName,
        key,
        conversationId,
        targetId,
        sessionId,
      });
    } else {
      try {
        releaseByJobKey(webJobKey);
      } catch {}
    }
  }
  return compactWorkerStatus(
    workerName,
    { ...cleanResult, policyApplied: reportedPolicyApplied, wake: compactWake(wake) },
    verbose
  );
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Worker-agnostic wait built on each adapter's existing status().
 * CLI workers: state leaves "running" once the background job exits.
 * Web/desktop workers: state leaves "running" when generation stops;
 * a short grace window guards against reading a pre-send idle snapshot.
 */
export async function waitForWorker(args = {}) {
  const worker = getWorker(args.worker);
  const timeoutMs = Math.min(150000, Math.max(1000, Number(args.timeoutMs) || 60000));
  const isWeb = worker.kind === "browser-cdp" || worker.kind === "desktop-cdp";
  const pollMs = Math.min(10000, Math.max(250, Number(args.pollMs) || (isWeb ? 3000 : 1500)));
  const started = Date.now();
  const pollArgs = { ...args };
  delete pollArgs.timeoutMs;
  delete pollArgs.pollMs;
  if (isWeb) {
    pollArgs.includeQuota = false;
    if (!pollArgs.conversationId) {
      const ownerId = await resolveOwnerConversationId(pollArgs);
      if (ownerId) pollArgs.conversationId = ownerId;
    }
  }

  let snapshot = null;
  let sawRunning = false;
  while (true) {
    snapshot = await worker.status(pollArgs);
    if (isWeb && pollArgs.newChat === true) {
      // Only the first status call opens a fresh /app tab; later polls pin to
      // the concrete tab/chatId that was created.
      if (snapshot && snapshot.targetId) {
        pollArgs.targetId = snapshot.targetId;
        if (snapshot.sessionId) pollArgs.sessionId = snapshot.sessionId;
        delete pollArgs.newChat;
      }
    }
    const boundSessionId = isWeb ? pollArgs.sessionId : "";
    if (isWeb && isForeignSessionSnapshot(boundSessionId, snapshot)) {
      if (Date.now() - started >= timeoutMs) {
        return {
          ...snapshot,
          done: false,
          timedOut: true,
          foreignSession: true,
          waitedMs: Date.now() - started,
        };
      }
      await sleep(Math.min(pollMs, Math.max(0, timeoutMs - (Date.now() - started))));
      continue;
    }
    const active = snapshot?.state === "running" || (isWeb && isTransientWebState(snapshot));
    if (active) sawRunning = true;
    const settled = !active && (!isWeb || sawRunning || Date.now() - started >= 1500);
    if (settled) {
      if (snapshot && snapshot.ok !== false) {
        wakeManager.observe(
          worker.name || args.worker,
          snapshot.jobId || snapshot.sessionId || args.jobId || args.sessionId,
          {
            sessionId: snapshot.sessionId || pollArgs.sessionId,
            targetId: snapshot.targetId || pollArgs.targetId,
            conversationId: pollArgs.conversationId || "",
          }
        );
      }
      break;
    }
    if (Date.now() - started >= timeoutMs) {
      return { ...snapshot, done: false, timedOut: true, waitedMs: Date.now() - started };
    }
    await sleep(Math.min(pollMs, Math.max(0, timeoutMs - (Date.now() - started))));
  }

  if (isWeb && args.includeQuota) {
    try {
      snapshot = await worker.status({ ...args, includeQuota: true });
    } catch {
      // Keep the last polled snapshot if the optional quota refresh fails.
    }
  }
  return { ...snapshot, done: true, timedOut: false, waitedMs: Date.now() - started };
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
        instructions: INSTRUCTIONS,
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
      const toolArgs = params?.arguments || {};
      const out = await handleToolCall(params?.name, toolArgs);
      sendResult(id, {
        content: [{ type: "text", text: formatToolResultText(out, toolArgs.verbose === true) }],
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
  wakeManager.close();
  for (const w of workers.values()) {
    try {
      w.close();
    } catch {}
  }
  process.exit(0);
}

export function formatToolResultText(out, verbose = false) {
  let compactDefault = true;
  try {
    compactDefault = loadConfig().output?.compactDefault !== false;
  } catch {}
  return JSON.stringify(verbose || !compactDefault ? out : compactValue(out));
}

function isMainModule() {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    const a = path.resolve(arg);
    const b = fileURLToPath(import.meta.url);
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

function main() {
  void restorePendingJobs().catch(() => {});
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });
  const inflight = new Set();
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    // Async tool handlers (e.g. worker_list/dsh_control may probe the DSH bridge
    // over HTTP) must be allowed to finish before an EOF-triggered shutdown.
    const task = handleMessage(parsed).catch(() => {}).finally(() => inflight.delete(task));
    inflight.add(task);
  });
  rl.on("close", () => {
    if (inflight.size === 0) shutdown();
    else Promise.allSettled([...inflight]).then(shutdown);
  });
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (isMainModule()) main();

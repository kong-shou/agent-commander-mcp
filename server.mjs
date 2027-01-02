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
 *   - opencode   : OpenCode CLI (`opencode run --format json`) local all-round runner
 */

import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import { createGeminiWebAdapter } from "./adapters/gemini-web.mjs";
import { createDoubaoAdapter } from "./adapters/doubao.mjs";
import { createDeepSeekAdapter } from "./adapters/deepseek.mjs";
import { createCodexAdapter } from "./adapters/codex.mjs";
import { createOpencodeAdapter } from "./adapters/opencode.mjs";
import {
  createWakeManager,
  isForeignSessionSnapshot,
  isProvisionalSessionId,
  isPermissionPromptText,
  isTransientWebState,
  resolvePostSendBaseline,
  resolveWakeTransport,
} from "./adapters/antigravity-wake.mjs";
// Namespace import so this module can still load while the wake agent is
// adding the newer exports (detectRunningConversation / getBaseline) in
// parallel; the functions are resolved lazily at call time below.
import * as antigravityWakeModule from "./adapters/antigravity-wake.mjs";
import { workerProfile, ROUTING_TABLE } from "./adapters/worker-roles.mjs";
import { createApiWorker } from "./adapters/api-worker.mjs";
import {
  applyDispatchPolicy,
  loadConfig,
  resolveWorkerPolicy,
} from "./adapters/commander-config.mjs";
import { jobsMark, jobsPending } from "./adapters/commander-jobs.mjs";
import * as commanderJobsModule from "./adapters/commander-jobs.mjs";
import { inboxAppendEvent } from "./adapters/commander-inbox.mjs";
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
import * as commanderBoard from "./adapters/commander-board.mjs";
import { buildGuardedEnv } from "./adapters/git-guard.mjs";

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
  "2. 严格按专长硬派，严禁串岗（最高优先）：前端/UI/HTML/CSS/组件/排版/布局/对齐/滚动条/配色/双主题/视觉修复/复杂架构攻坚/代码终审 → 必须派 gemini-web（严禁派给 deepseek，严禁总指挥自己包办；仅 gemini-web 明确离线/报错/被 paused_by_policy 禁用或用户点名时才允许降级）；后端/API/CLI/脚本/数据层/构建报错修复/修 Bug/全量单元测试/跨目录运维安装/代码体检与提交 → 必须派 opencode（日常本地开发绝对主力）；画图/配图/图像处理/视觉素材/外部大代码库深度分析清单/联网调研 → 必须派 doubao；B 站视频或深度联动（dsh-bili-whale / dsh-bili-dm 等）及按需调用 DSH 专属插件（Blender 3D、无水印出图等） → 派 deepseek（保留完整调用能力，但不再承担常规后端开发与测试）；查仓库结构/定位接口/读 >100 行大文件或外部源码 → 先调 api_agent(role=\"scout\")，禁止连续 read_file/命令行 grep 硬啃；Diff 红队缺陷审校/完工精简核验 → 优先调 api_agent(role=\"reviewer\" / \"judge\")。派活前强制 3 问自检：① 属于哪类专员？② 是否打算自己翻大源码，或把前端 UI 误塞给 deepseek（是→立即改派正确专员）？③ 并行派活是否划清文件边界（严禁两个助手同时改同一文件/同一 UI 目录）？OpenCode CLI（opencode）= 日常本地开发绝对主力（后端开发、API/CLI/脚本、修 Bug、全量单元测试、跨目录运维安装、代码体检与提交）；Gemini 网页版（gemini-web）= 前端 UI 视觉设计与页面实现 + 复杂架构攻坚 + 代码终审；豆包（doubao）= 画图/配图/图像处理 + 免费深度读外部大代码库出分析清单与联网调研；DeepSeek（deepseek，即 dsh）= B 站视频/深度联动（dsh-bili-whale / dsh-bili-dm 等）及按需调用 DSH 专属插件（Blender 3D、无水印出图等），保留完整调用能力，不再承担常规后端开发与测试；Codex（codex）= 通用编码、重构、命令行杂项，以上专长都不匹配或对应助手不可用时兜底。",
  "2b. DeepSeek（deepseek）直接驱动你平时用的 DeepSeek Harness 桌面端：worker_send 可带 provider+model 切模型、workspacePath（自动建工作区）或 workspaceId、sessionId（续聊同一 DSH 会话）、mode=steer（中途纠偏）、title；DSH 的模型/工作区/斜杠命令/skills/子代理开关用 dsh_control（action 如 models/set_model/create_workspace/commands/run_command/subagent_get/subagent_set/abort）。新建 DSH 会话默认 permission=danger-full-access（完全权限：关闭沙箱 + 审批 never；可用环境变量 DSH_DEFAULT_PERMISSION 覆盖）；worker_send 的 permission 可覆盖为 read-only/workspace-write/auto 等，权限别名 full/all/完全权限 均可；传 permission='default' 跳过修改保留 DSH 默认；续聊传 sessionId 时仅在显式传 permission 才切换。权限查询/切换用 dsh_control action=permission_get / permission_set（旧版桥会自动回退 /permission 斜杠命令，无需重启 DSH）。",
  "2c. 极简一步到位：worker_send 对 deepseek 和 doubao 都支持统一的 workspace 参数——可直接传已有工作区名（忽略大小写）、工作区 ID 或本地目录路径；按 ID → 标题 → 规范化路径匹配，路径不存在则自动创建并进入。deepseek 的 model 支持 'provider/model' 简写（省略 provider）。",
  "2d. 豆包（doubao）默认新开工作任务，不再污染当前聊天：worker_send(worker='doubao') 默认 newChat=true（chatMode='task'；chatMode='chat' 普通新对话）；续聊用 sessionId，进已有项目发新任务用 workspaceId / workspace（会占用项目主页编辑器新建会话）；newChat:false 才留在当前会话。豆包工作区/会话管理用 doubao_control（workspaces/projects、create_workspace/create_project、open_workspace/open_project、new_chat、conversations、open_conversation、inspect、tabs）。",
  "2e. 工具输出默认已精简（去 null/空字段、截断尾部长文本、省略诊断噪声）；需要完整目录/全量 sessionIds/href 等细节时传 verbose:true，查询列表可用 limit 控制条数。",
  "2f. Gemini 网页版（gemini-web）换行注意：派活 prompt 尽量用单行或分号串联，避免裸换行；发送脚本已用多段落注入防止回车截断，但单行最稳。gemini-web 支持 sessionId（永久会话 ID，URL /app/<chatId>，无对应标签页会自动新开 /app/<sessionId>）与 newChat:true（强制新开 /app 获得全新会话）；都不传时默认自动避开运行期租约占用的标签页/chatId（包括其他主管和自己名下正在跑的活跃任务）并挑空闲页，全忙返回 no_free_gemini_tab（可传 autoOpenTab:true 自动新开 /app）。gemini-web 同时支持原生 mode=\"steer\"（走 Gemini-Bridge fork CLI：会话正在 running 或标签页被租约占满时同样可用，不需要窗口焦点、不占租约、不注册看板任务、也不挂完工唤醒，返回 wake.armed=false 与 reason=steer_does_not_arm_wake），中途纠偏/追加指令用 worker_send(worker=\"gemini-web\", mode=\"steer\", prompt=...)，可选 sessionId / sessionPath / cid / scope 精确定位会话。若 http://127.0.0.1:9333 离线，适配器默认自动执行 \"D:\\Gemini work\\gemini-bridge-rs\\target\\release\\gemini-bridge.exe\" --json launch-chrome --port 9333 --profile \"D:\\Tools\\gemini-chrome-profile\" 拉起专用 Chrome 并轮询 CDP 就绪（可用 workers.geminiWeb.dedicatedChrome.autoLaunch=false 或 GEMINI_DEDICATED_CHROME_AUTO_LAUNCH=0 关闭；绝不碰用户主浏览器 9222/DevToolsActivePort）。",
   "2g. 总指挥防越位/省 Token 铁律：① 禁亲啃大源码：需要查仓库结构、翻外部源码、查接口定义或读 >100 行代码时，不要自己反复 read_file / 命令行 grep——先调用 api_agent(role=\"scout\", ...)（走便宜极速 opencode-go/deepseek-v4.1-flash 拿 ≤350 字精准坐标卡）或派 doubao 分析代码，总指挥只看精简卡片拍板。② 禁亲包大施工与大验收：后端与测试派 opencode，前端与页面派 gemini-web，画图与代码分析派 doubao，B 站视频/深度联动及 DSH 专属插件派 deepseek，代码审校派 api_agent(role=\"reviewer\")，完工核验派 api_agent(role=\"judge\")；仅在改动极小（一句话/几行）或用户明确点名亲自做时才自己动手。③ 默认精简省 Token：MCP 查询默认精简（无必要不传 verbose:true）；worker_send 返回 wake.armed=true 立即停手等自动唤醒，禁止原地轮询。",
  "2h. api_agent 是统一低 Token API 微代理入口（role: scout/judge/reviewer/ask/status/test；默认 opencode-go/deepseek-v4.1-flash，Key 不落日志），无需新增多个工具；统一配置在 ~/.gemini/antigravity-commander/config.json（或 AGENT_COMMANDER_CONFIG），也可在 Antigravity 插件设置页修改并热生效。",
  "2i. 同平台并发多会话用法（可同时派发多个任务，全部完工通知都会送达本会话）：① deepseek：天然全并发，每次 worker_send 自动新建独立 sessionId 并同时接收全部完工通知；续聊旧会话传 sessionId。② gemini-web：支持同一主管并发开多个会话并同时接收全部完工通知；默认不传 sessionId/newChat/targetId 时自动避开正忙标签页（包括自己名下正在跑的活跃任务）挑空闲页，newChat: true 强制新开 /app 对话，autoOpenTab: true 在现有标签页全忙时自动新开，续聊或切换指定会话传永久 sessionId（URL /app/<chatId>）；完工后租约自动释放，可随时复用或切换。③ doubao：支持同一主管多视图（多 view/target）页内真并发，各视图独立完工唤醒（多视图共用同一豆包客户端，用 doubao_control(action='tabs'/'views') 看视图清单与 leased/editorEditable）；默认不传 sessionId/targetId 时自动避开正忙或已被租用（含自己名下正在跑的活跃任务）的视图，优选编辑器可用的健康视图并跳过未挂载编辑器的假视图；续聊传 sessionId（或 targetId）精准路由到对应视图；全部健康视图忙时返回 no_free_doubao_view（绝不强占在跑会话），可选 autoOpenView:true 尝试新开视图；每任务绑定自己的 targetId+sessionId 独立检测完工，完工后释放该视图租约可立即复用。",
   "2j. OpenCode CLI（opencode）是日常本地开发绝对主力（cli-exec，~2s 全权限本地 CLI，默认模型 opencode-go/deepseek-v4.1-flash）：负责后端开发、API/CLI/脚本、修 Bug、全量单元测试、跨目录运维安装、代码体检与提交，也适合多跳只读侦察、小改验证、本地代码分析。worker_send(worker='opencode', prompt, cwd/workspace/workspacePath, model='provider/model' 或 provider+model, variant/reasoningEffort, agent/agentPreset, sessionId 续聊, continueLast, fork, title, files, format='json'|'raw', timeoutMs, dryRun, goal, noWake, conversationId, verbose)。模型/代理/会话/导出/中止用 opencode_control（action: health/models/agents/sessions/session_export(inspect_session)/abort；默认精简，verbose/limit 可调）。",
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
  ["opencode", createOpencodeAdapter()],
]);
const apiWorker = createApiWorker();
const wakeManager = createWakeManager({
  revertCheck: async (rec, snapshot) => {
    try {
      const res = commanderBoard.completeWorkerTask({
        worker: rec.worker,
        jobId: rec.adapterJobId || rec.jobId || null,
        adapterJobId: rec.adapterJobId || null,
        key: rec.key || null,
        sessionId: rec.sessionId || null,
        cwd: rec.cwd || null,
        status: boardTaskStatus(snapshot),
        snapshot,
      });
      return { alerts: res?.alerts || [], banner: res?.banner || "" };
    } catch {
      return null;
    }
  },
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
  const alias =
    key === "gemini" ? "gemini-web" : key === "dsh" ? "deepseek" : key === "oc" ? "opencode" : key;
  const worker = workers.get(alias);
  if (!worker) {
    throw new Error(`Unknown worker "${name}". Available workers: ${Array.from(workers.keys()).join(", ")}.`);
  }
  return worker;
}

const BOARD_ACTIONS = [
  "read",
  "claim",
  "handoff",
  "check_reverts",
  "restore",
  "rebaseline",
  "prune",
  "post",
  "messages",
];
const NATIVE_BOARD_INJECTION_WORKERS = new Set(["deepseek", "opencode"]);

function boardTaskStatus(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return null;
  const state = String(snapshot.state || "").trim().toLowerCase();
  if (["error", "failed", "timeout", "aborted", "cancelled", "canceled"].includes(state)) return "failed";
  if (state === "running") return null;
  if (typeof snapshot.exitCode === "number" && snapshot.exitCode !== 0) return "failed";
  if (["idle", "done", "complete", "completed", "ok", "success"].includes(state)) return "done";
  if (snapshot.done === true && typeof snapshot.exitCode !== "number") return "done";
  return null;
}

function boardRuntimeOptions(cfg = {}) {
  const board = cfg && typeof cfg === "object" && cfg.board && typeof cfg.board === "object" ? cfg.board : {};
  const opts = {};
  if (typeof board.registryPath === "string" && board.registryPath.trim()) {
    opts.registryPath = board.registryPath.trim();
  }
  const days = Number(board.backupRetentionDays);
  if (Number.isFinite(days) && days >= 0) opts.maxAgeDays = days;
  const maxBackups = Number(board.maxBackups);
  if (Number.isFinite(maxBackups) && maxBackups >= 0) opts.maxBackups = Math.floor(maxBackups);
  return opts;
}

function resolveBoardCwd(args = {}) {
  const direct = firstNonEmpty(args.cwd, args.workspacePath);
  if (direct) return direct;
  const ws = firstNonEmpty(args.workspace);
  if (ws && (path.isAbsolute(ws) || ws.includes("/") || ws.includes("\\"))) return ws;
  // No explicit workspace hint: the adapter's implicit process.cwd() is NOT
  // treated as a shared repo, so plain dispatches keep their prompt verbatim
  // and never snapshot the directory the MCP server happens to run in.
  return "";
}

/** Attach [REVERT_DETECTED] alerts to a finished worker snapshot. */
function attachBoardReverts(workerName, snapshot, requestArgs = {}, cfg = {}) {
  if (!snapshot || typeof snapshot !== "object" || snapshot.ok === false) return snapshot;
  // worker_wait timeout results carry { done:false, timedOut:true, state:"running" }:
  // the task is still running and must not be marked done/failed.
  if (snapshot.done !== true && (String(snapshot.state || "").toLowerCase() === "running" || snapshot.timedOut === true)) {
    return snapshot;
  }
  const status = boardTaskStatus(snapshot);
  if (!status) return snapshot;
  try {
    const res = commanderBoard.completeWorkerTask({
      worker: workerName,
      jobId: snapshot.jobId || requestArgs.jobId || null,
      adapterJobId: snapshot.jobId || requestArgs.jobId || null,
      sessionId: snapshot.sessionId || requestArgs.sessionId || null,
      key: requestArgs.jobKey || requestArgs.key || null,
      cwd: snapshot.cwd || requestArgs.cwd || null,
      status,
      snapshot,
      ...boardRuntimeOptions(cfg),
    });
    if (res && Array.isArray(res.alerts) && res.alerts.length > 0) {
      return {
        ...snapshot,
        revertAlerts: res.alerts.map((a) => ({
          repoRoot: a.repoRoot,
          path: a.path,
          kind: a.kind,
          expectedSha256: a.expectedSha256,
          actualSha256: a.actualSha256,
          backupPath: a.backupPath,
        })),
        revertWarning: res.banner || "",
      };
    }
  } catch {}
  return snapshot;
}

function compactBoardTask(task) {
  if (!task || typeof task !== "object") return task;
  return {
    taskId: task.taskId,
    worker: task.worker,
    jobId: task.jobId,
    adapterJobId: task.adapterJobId,
    sessionId: task.sessionId,
    title: task.title,
    status: task.status,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    claims: task.claims || [],
    handoff: task.handoff || "",
    ...(task.repoRoot ? { repoRoot: task.repoRoot } : {}),
  };
}

/**
 * MCP tool `commander_board` — read/claim/handoff/check_reverts/restore/prune.
 */
/**
 * `restore` source selection: the current backup (default) or a displaced
 * slot that holds the previously accepted bytes of a self-healed file.
 */
function restoreSourceArgs(args = {}) {
  const out = {};
  const from = String(args.restoreFrom || "").trim();
  if (from === "displaced" || from === "current") out.from = from;
  const idx = Number(args.displacedIndex);
  if (Number.isInteger(idx)) out.displacedIndex = idx;
  return out;
}

export async function handleCommanderBoard(args = {}) {
  const action = String(args.action || "").trim();
  const verbose = args.verbose === true;
  const target = firstNonEmpty(args.repoRoot, args.cwd);
  if (!BOARD_ACTIONS.includes(action)) {
    return { ok: false, reason: "unknown_action", action, actions: BOARD_ACTIONS.slice() };
  }

  if (action === "read") {
    if (target) {
      const view = commanderBoard.boardView(target, { includeMarkdown: true });
      if (!view.ok) {
        return {
          ok: false,
          reason: view.reason || "not_git_repo",
          repoRoot: null,
          tasks: [],
          protectedFiles: [],
          revertAlerts: [],
        };
      }
      const out = {
        ok: true,
        repoRoot: view.repoRoot,
        boardPath: view.boardPath,
        markdownPath: view.markdownPath,
        updatedAt: view.updatedAt,
        tasks: view.tasks.map(compactBoardTask),
        protectedFiles: view.protectedFiles,
        revertAlerts: view.revertAlerts,
        messages: view.messages || [],
        markdown: view.markdown,
      };
      if (verbose) out.counts = {
        tasks: view.tasks.length,
        running: view.tasks.filter((t) => t.status === "running").length,
        protected: view.protectedFiles.length,
        revertAlerts: view.revertAlerts.length,
      };
      return out;
    }
    const boards = [];
    for (const root of commanderBoard.listTrackedRepos()) {
      const view = commanderBoard.boardView(root, { includeMarkdown: verbose });
      boards.push({
        repoRoot: view.repoRoot,
        updatedAt: view.updatedAt,
        tasks: view.tasks.map(compactBoardTask),
        protectedFiles: view.protectedFiles,
        revertAlerts: view.revertAlerts,
        messages: view.messages || [],
        ...(verbose ? { markdown: view.markdown } : {}),
      });
    }
    return {
      ok: true,
      count: boards.length,
      boards,
      ...(verbose
        ? {
            counts: {
              repos: boards.length,
              running: boards.reduce((n, b) => n + b.tasks.filter((t) => t.status === "running").length, 0),
              protected: boards.reduce((n, b) => n + b.protectedFiles.length, 0),
              revertAlerts: boards.reduce((n, b) => n + b.revertAlerts.length, 0),
              messages: boards.reduce((n, b) => n + (b.messages || []).length, 0),
            },
          }
        : {}),
    };
  }

  if (action === "post") {
    if (!target) return { ok: false, reason: "cwd_or_repoRoot_required", action };
    if (typeof args.text !== "string" || !args.text.trim()) {
      return { ok: false, reason: "text_required", action };
    }
    const res = commanderBoard.postMessage({
      repoRoot: target,
      from: typeof args.from === "string" && args.from.trim() ? args.from : "commander",
      to: args.to,
      kind: args.kind,
      text: args.text,
    });
    if (!res.ok) return { ...res, action };
    return {
      ok: true,
      action,
      repoRoot: res.repoRoot,
      message: res.message,
      updatedAt: res.board?.updatedAt || null,
    };
  }

  if (action === "messages") {
    const reader =
      typeof args.worker === "string" && args.worker.trim()
        ? args.worker.trim()
        : typeof args.markReadFor === "string" && args.markReadFor.trim()
        ? args.markReadFor.trim()
        : "commander";
    const res = commanderBoard.listMessages({
      ...(target ? { repoRoot: target } : {}),
      reader,
      unreadOnly: args.unreadOnly !== false,
      markReadFor: args.markReadFor === true ? true : args.markReadFor,
      kind: args.kind,
      limit: args.limit,
    });
    if (!res.ok) return { ...res, action };
    return { ok: true, action, ...res };
  }

  if (action === "claim" || action === "handoff") {
    if (!target) return { ok: false, reason: "cwd_or_repoRoot_required", action };
    if (action === "handoff" && typeof args.handoff !== "string") {
      return { ok: false, reason: "handoff_required", action };
    }
    if (action === "claim" && !Array.isArray(args.claims)) {
      return { ok: false, reason: "claims_required", action };
    }
    const payload = {
      cwd: target,
      taskId: args.taskId,
      worker: args.worker,
      jobId: args.jobId,
      sessionId: args.sessionId,
      title: args.title,
      claims: args.claims,
      handoff: args.handoff,
    };
    let res = commanderBoard.updateTask(payload);
    if (!res.ok && res.reason === "task_not_found") {
      res = commanderBoard.upsertTask({
        cwd: target,
        taskId: args.taskId,
        worker: args.worker || "commander",
        jobId: args.jobId,
        sessionId: args.sessionId,
        title: args.title,
        claims: Array.isArray(args.claims) ? args.claims : [],
        handoff: typeof args.handoff === "string" ? args.handoff : "",
      });
    }
    if (!res.ok) return { ...res, action };
    return {
      ok: true,
      action,
      repoRoot: res.repoRoot,
      task: compactBoardTask(res.task),
      updatedAt: res.board?.updatedAt || null,
    };
  }

  if (action === "check_reverts") {
    if (target) {
      const res = commanderBoard.checkReverts(target, {});
      return {
        ok: res.ok !== false,
        action,
        repoRoot: res.repoRoot || null,
        reverted: Boolean(res.reverted),
        count: (res.alerts || []).length,
        alerts: res.alerts || [],
        newAlerts: res.newAlerts || [],
        rebaselined: res.rebaselined || [],
        rebaselinedCount: res.rebaselinedCount || 0,
        banner: res.banner || "",
        ...(res.reason ? { reason: res.reason } : {}),
      };
    }
    const alerts = [];
    const repos = [];
    const rebaselined = [];
    const rebaselinedSeen = new Set();
    for (const root of commanderBoard.listTrackedRepos()) {
      const res = commanderBoard.checkReverts(root, {});
      if (res.ok === false) continue;
      repos.push({ repoRoot: root, alerts: res.alerts || [], banner: res.banner || "" });
      alerts.push(...(res.alerts || []).map((a) => ({ ...a, repoRoot: root })));
      for (const entry of res.rebaselined || []) {
        const key = `${root}|${entry.path}`;
        if (rebaselinedSeen.has(key)) continue;
        rebaselinedSeen.add(key);
        rebaselined.push({ ...entry, repoRoot: root });
      }
    }
    return {
      ok: true,
      action,
      reverted: alerts.length > 0,
      count: alerts.length,
      alerts,
      rebaselined,
      rebaselinedCount: rebaselined.length,
      banner: repos
        .map((r) => r.banner)
        .filter(Boolean)
        .join("\n"),
      ...(verbose ? { repos } : {}),
    };
  }

  if (action === "restore") {
    if (target) {
      if (args.all === true || !(typeof args.path === "string" && args.path.trim())) {
        const res = commanderBoard.restoreAllReverted({ repoRoot: target, all: args.all === true });
        return { ...res, action };
      }
      const res = commanderBoard.restoreProtectedFile({
        repoRoot: target,
        path: args.path,
        ...restoreSourceArgs(args),
      });
      return { ...res, action };
    }
    const repos = [];
    const restored = [];
    const failed = [];
    for (const root of commanderBoard.listTrackedRepos()) {
      if (args.all === true || !(typeof args.path === "string" && args.path.trim())) {
        const res = commanderBoard.restoreAllReverted({ repoRoot: root, all: args.all === true });
        if (res.reason) continue;
        repos.push({ repoRoot: root, restored: res.restored, failed: res.failed });
        for (const p of res.restored) restored.push({ repoRoot: root, path: p });
        for (const f of res.failed) failed.push({ repoRoot: root, ...f });
      } else {
        const res = commanderBoard.restoreProtectedFile({
          repoRoot: root,
          path: args.path,
          ...restoreSourceArgs(args),
        });
        if (res.reason === "not_protected") continue;
        repos.push({ repoRoot: root, ...res });
        if (res.ok) restored.push({ repoRoot: root, path: res.path });
        else failed.push({ repoRoot: root, path: res.path || args.path, reason: res.reason });
      }
    }
    return { ok: failed.length === 0, action, restored, failed, repos };
  }

  // rebaseline: accept the CURRENT bytes of a protected file as the new
  // baseline. This is the explicit escape hatch for "the owner legitimately
  // edited a protected file further"; the previous accepted bytes are parked in
  // the displaced-backup slot so nothing is destroyed.
  if (action === "rebaseline") {
    if (!(typeof args.path === "string" && args.path.trim())) {
      return { ok: false, reason: "path_required", action };
    }
    if (typeof commanderBoard.rebaselineProtectedFile !== "function") {
      return { ok: false, reason: "rebaseline_unavailable", action };
    }
    const opts = { displaced: args.displaced !== false };
    if (target) {
      const res = commanderBoard.rebaselineProtectedFile(target, args.path, opts);
      return { ...res, action };
    }
    for (const root of commanderBoard.listTrackedRepos()) {
      const res = commanderBoard.rebaselineProtectedFile(root, args.path, opts);
      if (res.reason === "not_protected" || res.reason === "file_missing") continue;
      return { ...res, action };
    }
    return { ok: false, reason: "not_protected", action, path: args.path };
  }

  // prune
  const pruneOpts = {
    keepDone: args.keepDone,
    maxAgeDays: args.maxAgeDays,
  };
  if (target) {
    const res = commanderBoard.pruneBoard(target, pruneOpts);
    return {
      ok: res.ok !== false,
      action,
      repoRoot: res.repoRoot || null,
      prunedTasks: res.prunedTasks || 0,
      prunedProtected: res.prunedProtected || 0,
      prunedAlerts: res.prunedAlerts || 0,
      removedBackups: res.removedBackups || 0,
      ...(res.reason ? { reason: res.reason } : {}),
    };
  }
  const totals = { prunedTasks: 0, prunedProtected: 0, prunedAlerts: 0, removedBackups: 0 };
  const repos = [];
  for (const root of commanderBoard.listTrackedRepos()) {
    const res = commanderBoard.pruneBoard(root, pruneOpts);
    if (res.ok === false) continue;
    totals.prunedTasks += res.prunedTasks || 0;
    totals.prunedProtected += res.prunedProtected || 0;
    totals.prunedAlerts += res.prunedAlerts || 0;
    totals.removedBackups += res.removedBackups || 0;
    repos.push({ repoRoot: root, ...res, board: undefined });
  }
  return { ok: true, action, ...totals, ...(verbose ? { repos } : { count: repos.length }) };
}

export const TOOLS = [
  {
    name: "worker_list",
    description:
      "Commander step 1: list all configured AI harness workers (gemini-web, doubao, deepseek, codex, opencode) with availability, mode, default model, and specialty role, plus a masked apiAgent brief status (configured/keySource/provider/model/enabledRoles). Note: gemini-web's dedicated Chrome on http://127.0.0.1:9333 auto-launches on demand by default via gemini-bridge.exe --json launch-chrome --port 9333 --profile \"D:\\Tools\\gemini-chrome-profile\" and polls CDP until ready (never touches the user's main Chrome 9222/DevToolsActivePort; disable with workers.geminiWeb.dedicatedChrome.autoLaunch=false or GEMINI_DEDICATED_CHROME_AUTO_LAUNCH=0). Defaults to a compact list; pass verbose:true for full descriptors and the routing table. Call this first on every new task.",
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
        sessionId: { type: "string", description: "Optional x-opencode-session routing id for opencode.ai / opencode* gateways." },
      },
      required: ["role"],
      additionalProperties: false,
    },
  },
  {
    name: "worker_status",
    description:
      "Read compact status JSON from a specific worker (gemini-web, doubao, deepseek, codex, or opencode) without dumping full DOM trees. CLI workers report state/jobId/stdoutTail (opencode also reports sessionId, reply/lastReply.text, usage, cost, tools); web/desktop workers report state/lastResponseTail. Prefer worker_wait for waiting.",
    inputSchema: {
      type: "object",
      properties: {
        worker: {
          type: "string",
          enum: ["gemini-web", "doubao", "deepseek", "codex", "opencode"],
          description: "Target worker ID.",
        },
        targetId: { type: "string", description: "Optional CDP targetId (gemini-web/doubao)." },
        urlContains: { type: "string", description: "Optional URL/title filter (gemini-web/doubao)." },
        includeQuota: { type: "boolean", description: "Fetch official quota on gemini-web (default true)." },
        autoLaunchChrome: {
          type: "boolean",
          description:
            "gemini-web only: controls the on-demand off-screen cold launch of the dedicated Chrome on port 9333 (bridge CLI --json launch-chrome --port 9333 --profile <profile>). Auto-launch is ON by default (workers.geminiWeb.dedicatedChrome.autoLaunch=true) and polls CDP until ready; disable it with workers.geminiWeb.dedicatedChrome.autoLaunch=false or GEMINI_DEDICATED_CHROME_AUTO_LAUNCH=0. Never touches the user's main Chrome 9222/DevToolsActivePort.",
        },
        jobId: { type: "string", description: "Optional background job ID (deepseek/codex/opencode)." },
        sessionId: { type: "string", description: "DSH session id (compatible alias for jobId on deepseek); opencode: OpenCode session id (matches the running/finished background job that produced it); gemini-web: permanent chat id from /app/<chatId> (opens https://gemini.google.com/app/<sessionId> if no matching tab is open); doubao: conversation id." },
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
      "Dispatch a task prompt to a worker (gemini-web, doubao, deepseek, codex, or opencode). Hard specialty gate / 严禁串岗: 前端/UI/HTML/CSS/组件/排版/布局/对齐/滚动条/配色/双主题/视觉修复/复杂架构攻坚/代码终审必须派 gemini-web（严禁派给 deepseek，严禁总指挥自己包办；仅 gemini-web 明确离线/报错/被 paused_by_policy 禁用或用户点名时才允许降级；若 http://127.0.0.1:9333 离线，先自动执行 \"D:\\Gemini work\\gemini-bridge-rs\\target\\release\\gemini-bridge.exe\" --json launch-chrome --port 9333 --profile \"D:\\Tools\\gemini-chrome-profile\" 拉起专用 Chrome 9333 并等 CDP 就绪，绝不碰用户主浏览器 9222/DevToolsActivePort，也不要叫用户手动开或降级给 opencode）；后端/API/CLI/脚本/数据层/构建报错修复/修 Bug/全量单元测试/跨目录运维安装/代码体检与提交必须派 opencode（日常本地开发绝对主力）；画图/配图/图像处理/视觉素材/外部大代码库深度分析清单/联网调研必须派 doubao；B 站视频或深度联动（dsh-bili-whale / dsh-bili-dm 等）及 DSH 专属插件（Blender 3D、无水印出图等）派 deepseek（保留完整调用能力，不再承担常规后端开发与测试）；大源码侦察先调 api_agent(role='scout')；并行派活划清文件边界，严禁两个助手同时改同一文件/同一 UI 目录。Default action for any delegable task — do it without waiting for the user to ask. deepseek drives your regular DeepSeek Harness desktop app (visible DSH session): optional sessionId continues an existing DSH session, workspace (name/ID/local path — one-step match or auto-create) or workspaceId/workspacePath picks/creates a workspace, model supports 'provider/model' shorthand (+reasoningEffort), mode='steer' interrupts mid-run, prompt starting with '/name' runs a DSH slash command; new sessions default to permission 'danger-full-access' (override with permission: read-only/workspace-write/auto/full; 'default' preserves DSH default; continuing a session only switches when permission is explicitly passed). doubao defaults to starting a NEW task chat (newChat=true, chatMode='task'|'chat') so the user's open chat is not polluted; use sessionId to continue a conversation, workspaceId/workspace to send a new task inside an existing/new project (workspacePath+workspaceTitle works too), newChat:false to stay in the current conversation; doubao is multi-view (one desktop client exposes several view/target surfaces) and leases PER VIEW: the default dispatch skips views that are busy or leased (including your own running jobs) plus fake views whose editor never mounted (doubao_control(action='views') lists targetId/viewId/state/editorEditable/leased), sessionId or targetId routes precisely to one view, and when every healthy view is taken it returns no_free_doubao_view (busy:true) instead of hijacking a running view unless autoOpenView:true (optional openViewUrl) opens a fresh one. For gemini-web, prefer single-line or semicolon-joined prompts and avoid bare newlines (multiline text is injected as Quill paragraphs to prevent Enter-triggered truncation, but single-line is most reliable). If http://127.0.0.1:9333 is unreachable, gemini-web auto-launches the dedicated Chrome with gemini-bridge.exe --json launch-chrome --port 9333 --profile \"D:\\Tools\\gemini-chrome-profile\", polls CDP until ready, then connects (never touches the user's main Chrome 9222/DevToolsActivePort; disable via workers.geminiWeb.dedicatedChrome.autoLaunch=false or GEMINI_DEDICATED_CHROME_AUTO_LAUNCH=0; a launch failure returns a clear error containing the exact command and reason). gemini-web also supports sessionId (permanent chat id from /app/<chatId>; auto-opens https://gemini.google.com/app/<sessionId> via CDP Target.createTarget when no tab matches), newChat:true (force-open a fresh https://gemini.google.com/app tab for a brand-new chatId, never reuse old sessions), and autoOpenTab:true (when every existing Gemini tab/chatId is leased by other commanders, open a fresh /app tab instead of returning no_free_gemini_tab; default selection automatically avoids leased tabs). Browser/desktop workers refuse while busy; CLI/bridge workers return a jobId and run asynchronously. Returns wake:{armed} (armed=false adds reason): when armed=true completion is delivered to THIS conversation automatically (plugin hook injection, or idle wake) — do not set alarms; just wait for the notice. When armed=false, poll with worker_wait/worker_status. Pass verbose:true for full output. opencode runs the local OpenCode CLI (`opencode run`, cli-exec, default model opencode-go/deepseek-v4.1-flash): supports cwd/workspace/workspacePath, model ('provider/model' shorthand or provider + model), variant/reasoningEffort (--variant), agent/agentPreset (--agent, e.g. build/plan/custom), sessionId (--session continue), continueLast (--continue), fork (--fork, auto-continues last when no session given), title (--title), files (--file array), format ('json' default -> --format json, or 'raw'/'default' -> plain text), timeoutMs (default 600000, kills the process tree -> state timeout), dryRun, goal, noWake, conversationId, thinking and verbose. Returns jobId (opencode_N); poll with worker_status/worker_wait and read reply/lastReply.text, sessionId, usage, cost and tools.",
    inputSchema: {
      type: "object",
      properties: {
        worker: {
          type: "string",
          enum: ["gemini-web", "doubao", "deepseek", "codex", "opencode"],
          description: "Target worker ID.",
        },
        prompt: { type: "string", description: "Task prompt text. For gemini-web prefer single-line/semicolon-joined prompts and avoid bare newlines (multiline is injected as Quill paragraphs, but single-line is most reliable)." },
        cwd: { type: "string", description: "Working directory for CLI workers (deepseek/codex/opencode)." },
        dryRun: { type: "boolean", description: "Verify readiness without sending or spawning." },
        clearExisting: { type: "boolean", description: "Clear existing draft in CDP editor (default true)." },
        waitMs: { type: "number", description: "Max ms to wait for Send button in CDP editors (default 1500)." },
        attachConnector: { type: "boolean", description: "gemini-web: open the @ mention menu and insert the named connector chip before sending (default false)." },
        requireConnector: { type: "boolean", description: "gemini-web: require the connector chip to be attached/selected; refuse to send with connector_not_found when unavailable (implies attachConnector)." },
        connectorName: { type: "string", description: "gemini-web: connector display name to attach/verify (default 'Gemini Bridge')." },
        mentionWaitMs: { type: "number", description: "gemini-web: max ms to wait for the @ mention menu/connector option (0..10000, default 800)." },
        targetId: { type: "string", description: "Optional CDP targetId (gemini-web/doubao)." },
        urlContains: { type: "string", description: "Optional URL/title filter (gemini-web/doubao)." },
        conversationId: {
          type: "string",
          description:
            "Optional Antigravity conversation ID to wake on completion AND own runtime leases. Priority: this arg → ANTIGRAVITY_CONVERSATION_ID env → auto-detected RUNNING conversation via the local Antigravity language server.",
        },
        noWake: { type: "boolean", description: "Disable the automatic completion wake for this dispatch (default false)." },
        sessionId: { type: "string", description: "deepseek: existing DSH session id to continue (follow-up/steer); opencode: existing OpenCode session id to continue (CLI --session); gemini-web: permanent chat id (/app/<chatId>, auto-opens https://gemini.google.com/app/<sessionId> when no tab matches); doubao: existing conversation id (/chat/<digits>) to continue." },
        workspaceId: { type: "string", description: "deepseek: existing DSH workspace id for the new session; doubao: existing project/workspace id to open for a new task." },
        workspacePath: { type: "string", description: "deepseek: find-or-create a DSH workspace at this folder path (title via workspaceTitle); doubao: find-or-create a project bound to this local folder." },
        workspaceTitle: { type: "string", description: "Title for the workspace/project found or created from workspacePath." },
        workspace: { type: "string", description: "Unified shortcut for deepseek/doubao: existing workspace/project name (case-insensitive), id, or local folder path. Matches by ID → title → normalized path; a local path that does not exist yet is created and entered in one step." },
        newChat: { type: "boolean", description: "doubao: start a fresh task/chat instead of using the currently open conversation (default true when neither sessionId nor workspace is given; false stays in the current conversation). gemini-web: true forces opening a brand-new https://gemini.google.com/app tab via CDP Target.createTarget (fresh chatId, never reuses old tabs)." },
        autoOpenTab: { type: "boolean", description: "gemini-web: when no free Gemini tab exists because all are actively leased (including the caller's own running jobs), auto-open a fresh /app tab instead of returning no_free_gemini_tab." },
        autoOpenView: { type: "boolean", description: "doubao: when every healthy Doubao view is already leased/busy (including the caller's own running jobs), try opening a fresh view via CDP Target.createTarget instead of returning no_free_doubao_view (degrades gracefully; default off)." },
        openViewUrl: { type: "string", description: "doubao: URL used by autoOpenView (default doubao://doubao-launcher/chat)." },        chatMode: { type: "string", enum: ["task", "chat"], description: "doubao: new-chat mode — 'task' (default, create_office_task_button) or 'chat' (create_conversation_button)." },
        forceCreate: { type: "boolean", description: "doubao: force-create the project even if the local folder is already bound (default false: reuse existing project)." },
        permission: { type: "string", description: "deepseek: permission preset for the session. New sessions default to danger-full-access (or DSH_DEFAULT_PERMISSION env); 'default' leaves DSH's own default untouched; when continuing a sessionId, only applied if explicitly passed. Aliases: full/all/完全权限 → danger-full-access; workspace → workspace-write; readonly → read-only; auto." },
        title: { type: "string", description: "deepseek bridge: title for the new DSH session (defaults to 总指挥派活 · <prompt head>); opencode: session title (CLI --title)." },
        goal: { type: "string", description: "Optional acceptance goal recorded for judge autoGate (defaults to the prompt)." },
        agentPreset: { type: "string", description: "deepseek bridge: optional DSH agent preset id for a new session; opencode: alias for agent (build / plan / custom, CLI --agent)." },
        agent: { type: "string", description: "opencode: agent to use (build / plan / custom, CLI --agent)." },
        provider: { type: "string", description: "Model provider id (opencode: combined with model as provider/model; deepseek bridge: see dsh_control action=models)." },
        model: { type: "string", description: "Model id. opencode: 'provider/model' shorthand or provider + model (default opencode-go/deepseek-v4.1-flash); deepseek bridge: model id (used with provider); gemini-web: 'best'/'auto' (default: Carbon if unlocked → Neon → Helium), or explicit 'he'/'helium'/'氦', 'ne'/'neon'/'氖', 'carbon'/'碳' (locked/unavailable explicit model safely falls back to strongest available with fallback:true)." },
        reasoningEffort: { type: "string", description: "Reasoning effort for the selected model (opencode maps this to CLI --variant; gemini-web alias for thinkingLevel: high/高, medium/med/中, low/低, default high)." },
        thinkingLevel: { type: "string", description: "gemini-web: thinking level (aliases: high/高, medium/med/中, low/低; default high). Checked/selected before every send; the real model button text is always re-read." },
        variant: { type: "string", description: "opencode: model variant / provider-specific reasoning effort (CLI --variant, e.g. high, max, minimal)." },
        continueLast: { type: "boolean", description: "opencode: continue the last session (CLI --continue)." },
        fork: { type: "boolean", description: "opencode: fork the session before continuing (CLI --fork; requires sessionId/continueLast, auto-adds --continue when neither is given)." },
        format: { type: "string", enum: ["json", "raw", "default"], description: "opencode: output format. json (default) uses --format json and parses sessionId/reply/usage/tools; raw/default uses plain text output (--format default)." },
        files: { type: "array", items: { type: "string" }, description: "opencode: attachment file paths (each → CLI --file)." },
        timeoutMs: { type: "number", description: "opencode: initial background job timeout in ms (default config workers.opencode.timeoutMs = 1800000 / 30 min). On expiry, if output is still flowing within idleTimeoutMs the deadline is extended automatically; the process tree is only killed when idle for idleTimeoutMs (timeoutReason=stalled_no_progress) or at maxTimeoutMs (timeoutReason=hard_ceiling_reached), then state becomes timeout." },
        idleTimeoutMs: { type: "number", description: "opencode: max ms without any stdout/stderr progress before a running job is treated as stalled and killed (default config workers.opencode.idleTimeoutMs = 300000 / 5 min)." },
        maxTimeoutMs: { type: "number", description: "opencode: hard ceiling in ms from job start; reaching it always kills the process tree (default config workers.opencode.maxTimeoutMs = 3600000 / 60 min)." },
        thinking: { type: ["boolean", "string"], description: "opencode: boolean to show thinking blocks (CLI --thinking); gemini-web: string alias for thinkingLevel (high/medium/low/高/中/低)." },
        sessionPath: { type: "string", description: "gemini-web steer: explicit Gemini web session path for the bridge CLI (default /app/<sessionId> when sessionId is given)." },
        cid: { type: "string", description: "gemini-web steer: optional bridge CLI cid (--cid) pinning the target conversation." },
        scope: { type: "string", description: "gemini-web steer: optional bridge CLI scope (--scope session|global|unassigned; default session)." },
        mode: {
          type: "string",
          enum: ["queue", "steer"],
          description:
            "Prompt delivery mode (default queue). deepseek bridge: steer interrupts the current turn. gemini-web: native steer IS supported — mode='steer' rides the Gemini-Bridge fork CLI, so it also works while that session is running or every Gemini tab is leased/occupied, needs no window focus, takes no runtime lease, registers nothing on the shared board and never arms a wake (returns wake.armed=false with reason steer_does_not_arm_wake); optional sessionId / sessionPath / cid / scope refine the target conversation. Other workers ignore it.",
        },
        claims: {
          type: "array",
          items: { type: "string" },
          description:
            "Shared-board task claim: repo-relative files/directories this worker is allowed to modify (e.g. [\"src/api\",\"test/api.test.mjs\"]). Dirty files OUTSIDE claims are snapshotted into .commander/backups before dispatch and protected from revert. Injected into .commander/board.md and the [Commander Blackboard] prompt section.",
        },
        handoff: {
          type: "string",
          description:
            "Shared-board handoff note (interface contract / what teammates must know), shown to teammates in .commander/board.md and the [Commander Blackboard] prompt section.",
        },
        verbose: { type: "boolean", description: "Keep full output details and 4000-char tails (default false: compact)." },
      },
      required: ["worker", "prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "commander_board",
    description:
      "Multi-agent shared battle board (per git repo: .commander/board.json + compact .commander/board.md) and anti-revert guard. Actions: read (compact board for cwd/repoRoot, or all tracked repos when omitted; includes messages[]); post (append an inter-agent message with text/from/to/kind to one repo's board); messages (list unread/all messages addressed to a worker; unreadOnly default true; markReadFor marks them read for an endpoint); claim (set this task's claimed paths with claims:[...]); handoff (write a handoff/contract note, plus optional claims); check_reverts (rescan protectedFiles sha256, returns active revertAlerts and a [REVERT_DETECTED] banner; a plain divergence that is NOT a revert-to-HEAD self-heals by re-baselining and parking the previous bytes in a displaced slot, so only missing/reverted_to_head stay as alerts); restore (lossless restore of one protected file via path, or all reverted/tampered files when all:true; works across tracked repos when cwd omitted; restoreFrom:'displaced' + displacedIndex restores the previously accepted bytes instead of the newest backup); rebaseline (accept the CURRENT bytes of one protected file as the new baseline, path required, displaced:false to skip parking the old bytes); prune (drop old finished tasks/alerts/unreferenced backups; keepDone/maxAgeDays). Messages kinds: contract|handoff|warning|note; to defaults to \"*\" (broadcast) or a worker name. Default output is compact; pass verbose:true for full markdown/full task objects. Claimed files are exempt from protection; every OTHER dirty file at dispatch time is backed up and protected.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["read", "claim", "handoff", "check_reverts", "restore", "rebaseline", "prune", "post", "messages"],
          description: "Board action.",
        },
        cwd: { type: "string", description: "Working directory (a git worktree root or any folder inside it). Omit to operate on all tracked repos where supported." },
        repoRoot: { type: "string", description: "Explicit repo root (alias/priority over cwd)." },
        worker: { type: "string", description: "Worker name owning the task (claim/handoff)." },
        jobId: { type: "string", description: "Task job id (claim/handoff lookup; adapter job id or unique job id)." },
        sessionId: { type: "string", description: "Task session id (claim/handoff lookup)." },
        taskId: { type: "string", description: "Explicit board taskId (claim/handoff lookup)." },
        title: { type: "string", description: "Optional task title when claim/handoff creates a standalone task." },
        claims: { type: "array", items: { type: "string" }, description: "Repo-relative files/directories claimed by this task." },
        handoff: { type: "string", description: "Handoff / interface contract note for teammates." },
        text: { type: "string", description: "post: message body (required, non-empty; trimmed and capped at 2000 chars)." },
        from: { type: "string", description: "post: sender name (default 'commander')." },
        to: { type: "string", description: "post: target endpoint — '*' (default broadcast) or a worker name (comma list allowed)." },
        kind: { type: "string", enum: ["contract", "handoff", "warning", "note"], description: "post: message kind (default 'note')." },
        markReadFor: { type: "string", description: "messages: endpoint name(s) to mark the returned messages read for (comma-separated)." },
        unreadOnly: { type: "boolean", description: "messages: only return unread messages for the reader (default true; false returns all)." },
        limit: { type: "number", description: "messages: maximum number of messages returned (most recent N)." },
        path: { type: "string", description: "Repo-relative protected file path for restore/rebaseline." },
        all: { type: "boolean", description: "restore: restore every reverted/tampered protected file (idempotent; also re-copies intact protected files)." },
        restoreFrom: {
          type: "string",
          enum: ["current", "displaced"],
          description: "restore: read the current backup (default) or a displaced slot holding the previously accepted bytes.",
        },
        displacedIndex: {
          type: "number",
          description: "restore + restoreFrom:'displaced': which displaced slot (0 = oldest, default = newest).",
        },
        displaced: {
          type: "boolean",
          description: "rebaseline: park the previous accepted bytes in a displaced slot (default true; false discards them).",
        },
        keepDone: { type: "number", description: "prune: keep the latest N finished tasks (default 10)." },
        maxAgeDays: { type: "number", description: "prune: drop finished tasks/backups older than N days (default 7)." },
        verbose: { type: "boolean", description: "Include full markdown/verbose fields." },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "worker_wait",
    description:
      "Block until a worker finishes or timeoutMs elapses (default 60s, max 150s), then return its compact status. CLI workers (deepseek/codex/opencode): waits for jobId (default: latest job) to leave state=running. Web/desktop workers (gemini-web/doubao): polls until state is no longer running. If done=false, call again to keep waiting.",
    inputSchema: {
      type: "object",
      properties: {
        worker: {
          type: "string",
          enum: ["gemini-web", "doubao", "deepseek", "codex", "opencode"],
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
          enum: ["workspaces", "projects", "create_workspace", "create_project", "open_workspace", "open_project", "new_chat", "conversations", "open_conversation", "inspect", "tabs", "views"],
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
        health: {
          type: "boolean",
          description:
            "tabs/views: probe each view's live editor health (state, editorEditable, textboxReady, sessionId, leased). Default true; false returns the raw target list only.",
        },
        autoOpenView: {
          type: "boolean",
          description:
            "When the routed action finds every healthy view leased/busy, try opening a fresh Doubao view via CDP Target.createTarget (opt-in; degrades gracefully).",
        },
        openViewUrl: { type: "string", description: "Override URL used by autoOpenView (default doubao://doubao-launcher/chat)." },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "opencode_control",
    description:
      "OpenCode CLI worker control (cli-exec, local `opencode` 1.x). Actions: health (binary, version, availability, default model, running job count); models (list `opencode models`, optional provider filter, limit default 50); agents (list `opencode agent list` as [{name, mode:'primary'|'subagent'}], limit default 30); sessions (recent `opencode session list --format json -n N`, limit default 10, fields id/title/updated/created/directory); session_export (alias inspect_session; requires sessionId; `opencode export <id>` → compact session summary + messageCount + lastReply; verbose returns full export); abort (kill a running background opencode job by jobId or sessionId; abort only works for jobs still running in this server process). Default output is compact; pass verbose:true for raw/full data and limit to cap list sizes.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["health", "models", "agents", "sessions", "session_export", "inspect_session", "abort"],
          description: "Control action.",
        },
        provider: { type: "string", description: "models: optional provider id filter (passed as positional to `opencode models <provider>`)." },
        sessionId: { type: "string", description: "session_export / inspect_session: OpenCode session id to export; abort: session id of a running job." },
        jobId: { type: "string", description: "abort: background job id returned by worker_send (opencode_N)." },
        limit: { type: "number", description: "Cap list sizes: models default 50, agents default 30, sessions default 10 (1..200)." },
        verbose: { type: "boolean", description: "Return full/raw data (default false: compact)." },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  // Backward-compatible aliases for web-gemini-mcp callers.
  {
    name: "gemini_list_tabs",
    description: "List open gemini.google.com tabs in the dedicated Chrome on http://127.0.0.1:9333 with targetId, title, and URL. When 9333 is offline the adapter auto-launches it via gemini-bridge.exe --json launch-chrome --port 9333 --profile \"D:\\Tools\\gemini-chrome-profile\", waits for CDP to be ready, then lists tabs (never touches the user's main Chrome 9222/DevToolsActivePort; disable with workers.geminiWeb.dedicatedChrome.autoLaunch=false or GEMINI_DEDICATED_CHROME_AUTO_LAUNCH=0).",
    inputSchema: {
      type: "object",
      properties: {
        autoLaunchChrome: {
          type: "boolean",
          description:
            "仅对 gemini-web：控制专用 Chrome 9333 的按需离屏冷启动（bridge CLI --json launch-chrome --port 9333 --profile <profile>）。默认开启（workers.geminiWeb.dedicatedChrome.autoLaunch=true），9333 离线会自动拉起并轮询 CDP 就绪；可用 workers.geminiWeb.dedicatedChrome.autoLaunch=false 或 GEMINI_DEDICATED_CHROME_AUTO_LAUNCH=0 关闭。绝不碰用户主浏览器 9222/DevToolsActivePort。",
        },
      },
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
        autoLaunchChrome: {
          type: "boolean",
          description:
            "仅对 gemini-web：控制专用 Chrome 9333 的按需离屏冷启动（bridge CLI --json launch-chrome --port 9333 --profile <profile>）。默认开启（workers.geminiWeb.dedicatedChrome.autoLaunch=true），9333 离线会自动拉起并轮询 CDP 就绪；可用 workers.geminiWeb.dedicatedChrome.autoLaunch=false 或 GEMINI_DEDICATED_CHROME_AUTO_LAUNCH=0 关闭。绝不碰用户主浏览器 9222/DevToolsActivePort。",
        },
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
        autoOpenTab: { type: "boolean" },        mode: {
          type: "string",
          enum: ["queue", "steer"],
          description:
            "gemini-web: 'steer' performs a native mid-run interruption through the Gemini-Bridge fork CLI (works while the session is running or every tab is leased; no tab focus, no lease, no wake armed).",
        },
        sessionPath: { type: "string", description: "gemini-web steer: explicit session path for the bridge CLI (default /app/<sessionId>)." },
        cid: { type: "string", description: "gemini-web steer: optional bridge CLI cid (--cid)." },
        scope: { type: "string", description: "gemini-web steer: optional bridge CLI scope (--scope session|global|unassigned)." },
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
        ...(desc.defaultModel ? { defaultModel: desc.defaultModel } : {}),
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
    const hasOverride = ["baseUrl", "apiKeyEnv", "apiKey"].some(
      (key) => typeof args[key] === "string" && args[key].trim().length > 0
    );
    if (hasOverride) {
      return {
        ok: false,
        error: "test_override_not_allowed",
        message:
          "api_agent test only uses saved configuration; baseUrl/apiKeyEnv/apiKey overrides are not allowed.",
      };
    }
    const override = {};
    if (typeof args.model === "string" && args.model.trim()) override.model = args.model.trim();
    if (typeof args.sessionId === "string" && args.sessionId.trim()) override.sessionId = args.sessionId.trim();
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
  const callId = isTrackedRole
    ? `api_${traceRole}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    : "";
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
        callId,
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
          meta: { role: traceRole, callId },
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
            callId,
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
      callId,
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

export async function handleToolCall(name, args = {}, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const resolveWorker = typeof opts.getWorker === "function" ? opts.getWorker : getWorker;
  const wm =
    opts.wakeManager && typeof opts.wakeManager === "object" ? opts.wakeManager : wakeManager;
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
  if (name === "opencode_control") {
    const opencodeWorker = resolveWorker("opencode");
    if (!opencodeWorker || typeof opencodeWorker.control !== "function") {
      return { worker: "opencode", ok: false, reason: "opencode_control_unavailable" };
    }
    return await opencodeWorker.control(args);
  }
  if (name === "worker_status") {
    const worker = resolveWorker(args.worker);
    const workerName = worker.name || args.worker;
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
      try {
        if (typeof wm.observe === "function") {
          wm.observe(
            workerName,
            snapshot.jobId || snapshot.sessionId || callArgs.jobId || callArgs.sessionId,
            {
              sessionId: snapshot.sessionId || callArgs.sessionId,
              targetId: snapshot.targetId || callArgs.targetId,
              conversationId: callArgs.conversationId || "",
            }
          );
        }
      } catch {}
      releaseObservedWebLeases(workerName, snapshot, callArgs.conversationId || "");
    }
    return compactWorkerStatus(
      workerName,
      attachBoardReverts(workerName, snapshot, callArgs),
      args.verbose === true
    );
  }
  if (name === "worker_send") {
    return await handleWorkerSend(args, opts);
  }
  if (name === "worker_wait") {
    const waited = await waitForWorker(args, opts);
    return compactWorkerStatus(
      args.worker,
      attachBoardReverts(args.worker, waited, args),
      args.verbose === true
    );
  }
  if (name === "commander_board") {
    return await handleCommanderBoard(args);
  }
  if (name === "gemini_list_tabs") {
    return { tabs: await resolveWorker("gemini-web").listTabs(args) };
  }
  if (name === "gemini_status") {
    let callArgs = args;
    if (!args.conversationId) {
      const ownerId = await resolveOwnerConversationId(args);
      if (ownerId) callArgs = { ...args, conversationId: ownerId };
    }
    const snapshot = await resolveWorker("gemini-web").status(callArgs);
    const stillActive =
      snapshot &&
      (snapshot.state === "running" || isTransientWebState(snapshot));
    const foreignSnapshot = isForeignSessionSnapshot(callArgs.sessionId, snapshot);
    if (snapshot && snapshot.ok !== false && !stillActive && !foreignSnapshot) {
      try {
        if (typeof wm.observe === "function") {
          wm.observe(
            "gemini-web",
            snapshot.jobId || snapshot.sessionId || callArgs.jobId || callArgs.sessionId,
            {
              sessionId: snapshot.sessionId || callArgs.sessionId,
              targetId: snapshot.targetId || callArgs.targetId,
              conversationId: callArgs.conversationId || "",
            }
          );
        }
      } catch {}
      releaseObservedWebLeases("gemini-web", snapshot, callArgs.conversationId || "");
    }
    return compactWorkerStatus("gemini-web", snapshot, args.verbose === true);
  }
  if (name === "gemini_send") {
    // Compatibility alias: delegate to the main dispatch path so policy
    // rewriting, wake monitoring and runtime leases all apply.
    return await handleWorkerSend({ ...args, worker: "gemini-web" }, opts);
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

let dispatchSeq = 0;

async function detectRunningConversationCompat(transport) {
  if (typeof antigravityWakeModule.detectRunningConversation === "function") {
    return await antigravityWakeModule.detectRunningConversation(transport);
  }
  // The wake module has not (yet) shipped the ambiguity-aware detector.
  // Fail closed: never guess by picking the most recently updated RUNNING
  // conversation; callers may still bind explicitly via arg/env.
  return {
    ok: false,
    conversationId: "",
    reason: "conversation_not_detected",
    runningCount: 0,
    runningIds: [],
  };
}

/**
 * Resolves which supervisor conversation owns a dispatch / status call.
 * Explicit arg or env always wins. Otherwise only a UNIQUE RUNNING
 * conversation is auto-bound; 0 or >1 RUNNING never guesses.
 */
export async function resolveOwnerConversationBinding(args = {}, options = {}) {
  const a = args && typeof args === "object" ? args : {};
  const o = options && typeof options === "object" ? options : {};
  const explicit = firstNonEmpty(
    typeof a.conversationId === "string" ? a.conversationId : "",
    process.env.ANTIGRAVITY_CONVERSATION_ID
  );
  if (explicit) {
    return { conversationId: explicit, source: "explicit", ambiguous: false };
  }
  let transport;
  try {
    transport = o.transport ?? resolveWakeTransport();
  } catch {
    transport = null;
  }
  if (!transport || !transport.ok) {
    return { conversationId: "", source: "none", ambiguous: false, transportOk: false };
  }
  let detected;
  try {
    const detect =
      typeof o.detect === "function"
        ? o.detect
        : (tr) => detectRunningConversationCompat(tr);
    detected = await detect(transport);
  } catch {
    return { conversationId: "", source: "auto", ambiguous: false, error: "detect_failed" };
  }
  if (typeof detected === "string") {
    const id = detected.trim();
    if (id) return { conversationId: id, source: "auto", ambiguous: false, runningCount: 1 };
    return {
      conversationId: "",
      source: "auto",
      ambiguous: false,
      reason: "conversation_not_detected",
      runningCount: 0,
    };
  }
  if (!detected || typeof detected !== "object") {
    return {
      conversationId: "",
      source: "auto",
      ambiguous: false,
      reason: "conversation_not_detected",
      runningCount: 0,
    };
  }
  const rawCount = Number(detected.runningCount);
  const runningCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;
  if (runningCount > 1) {
    return {
      conversationId: "",
      source: "auto",
      ambiguous: true,
      reason: "conversation_not_detected",
      runningCount,
    };
  }
  if (
    typeof detected.conversationId === "string" &&
    detected.conversationId.trim() &&
    (detected.ok === true || runningCount === 1) &&
    detected.reason !== "conversation_not_detected"
  ) {
    return {
      conversationId: detected.conversationId.trim(),
      source: "auto",
      ambiguous: false,
      runningCount: 1,
    };
  }
  if (detected.reason === "antigravity_wake_unavailable" && !detected.conversationId) {
    return {
      conversationId: "",
      source: "none",
      ambiguous: false,
      transportOk: false,
      reason: "antigravity_wake_unavailable",
    };
  }
  if (runningCount === 0) {
    return {
      conversationId: "",
      source: "auto",
      ambiguous: false,
      reason: "conversation_not_detected",
      runningCount: 0,
    };
  }
  // Running count is 1 but no usable conversationId: do not guess.
  return {
    conversationId: "",
    source: "auto",
    ambiguous: false,
    reason: detected.reason ? String(detected.reason) : "conversation_not_detected",
    runningCount,
  };
}

async function resolveOwnerConversationId(args = {}, transport = null, detect = null) {
  const options = {};
  if (transport !== null && transport !== undefined) options.transport = transport;
  if (typeof detect === "function") options.detect = detect;
  const binding = await resolveOwnerConversationBinding(args, options);
  return binding.conversationId || "";
}

function webLeaseResourceKeys(workerName, targetId, sessionId) {
  const keys = [];
  if (workerName === "gemini-web") {
    if (targetId) keys.push(`gemini-web:tab:${targetId}`);
    if (sessionId) keys.push(`gemini-web:chat:${sessionId}`);
  } else if (workerName === "doubao") {
    // Per-view leases (multi-`viewId` concurrency): the CDP target is the
    // primary unit, the live conversation is the secondary pin so a continue
    // still routes to the view showing that session. Dual keys mirror
    // gemini-web's tab+chat pair instead of the old single-key fallback.
    if (targetId) keys.push(`doubao:target:${targetId}`);
    if (sessionId) keys.push(`doubao:session:${sessionId}`);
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
  jobKey = "",
  keepResourceKeys = [],
  args = {},
}) {
  if (!conversationId || !WEB_LEASE_WORKERS.has(workerName)) return;
  const explicitSwitch =
    args.newChat === true ||
    (typeof args.sessionId === "string" && args.sessionId.trim().length > 0);
  if (!explicitSwitch) return;
  const keep = new Set(keepResourceKeys);
  const ownerJobKey = String(jobKey || "").trim();
  try {
    for (const lease of listActiveLeases()) {
      if (lease.worker !== workerName) continue;
      if (lease.conversationId !== conversationId) continue;
      // Only release leftovers of the CURRENT dispatch jobKey. Another
      // concurrent job of the same supervisor keeps its own tab/chat leases.
      if (ownerJobKey && String(lease.jobKey || "").trim() !== ownerJobKey) continue;
      if (keep.has(lease.resourceKey)) continue;
      releaseLease(lease.resourceKey, { conversationId, ...(ownerJobKey ? { jobKey: ownerJobKey } : {}) });
    }
  } catch {}
}

/**
 * Releases runtime leases that belong to a finished web/desktop task.
 * Only called once a snapshot is known to be valid, non-active and bound to
 * the lease (matching sessionId or targetId), so a noWake dispatch or a task
 * without a wake monitor still frees its tab/chat at observe/terminal time.
 */
export function releaseObservedWebLeases(workerName, snapshot, conversationId = "") {
  try {
    const name = String(workerName || snapshot?.worker || "").toLowerCase();
    if (!WEB_LEASE_WORKERS.has(name)) return 0;
    if (!snapshot || typeof snapshot !== "object" || snapshot.ok === false) return 0;
    if (snapshot.state === "running" || isTransientWebState(snapshot)) return 0;
    const snapSession =
      typeof snapshot.sessionId === "string" ? snapshot.sessionId.trim() : "";
    const snapTarget =
      typeof snapshot.targetId === "string" ? snapshot.targetId.trim() : "";
    if (!snapSession && !snapTarget) return 0;
    const cid = typeof conversationId === "string" ? conversationId.trim() : "";
    let released = 0;
    for (const lease of listActiveLeases()) {
      if (!lease || lease.worker !== name) continue;
      const leaseCid =
        lease.conversationId !== undefined && lease.conversationId !== null
          ? String(lease.conversationId).trim()
          : "";
      if (cid && leaseCid && leaseCid !== cid) continue;
      const leaseSession =
        lease.sessionId !== undefined && lease.sessionId !== null
          ? String(lease.sessionId).trim()
          : "";
      const leaseTarget =
        lease.targetId !== undefined && lease.targetId !== null
          ? String(lease.targetId).trim()
          : "";
      const matches =
        (snapSession && leaseSession && snapSession === leaseSession) ||
        (snapTarget && leaseTarget && snapTarget === leaseTarget);
      if (!matches) continue;
      try {
        releaseLease(lease.resourceKey, {
          conversationId: lease.conversationId,
          jobKey: lease.jobKey,
        });
        released += 1;
      } catch {}
    }
    return released;
  } catch {
    return 0;
  }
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

function jobsModuleInstanceId() {
  try {
    if (typeof commanderJobsModule.getJobsInstanceId === "function") {
      const id = commanderJobsModule.getJobsInstanceId();
      if (id) return String(id);
    }
  } catch {}
  return process.env.AGENT_COMMANDER_INSTANCE_ID || `instance-${process.pid}`;
}

function jobsModuleClaim(key, ownerInstanceId, opts = {}) {
  if (typeof commanderJobsModule.jobsClaim === "function") {
    return commanderJobsModule.jobsClaim(key, ownerInstanceId, opts);
  }
  // Older jobs module without claim support: preserve previous behaviour.
  return { claimed: true, job: null };
}

function jobsModuleTouch(key, ownerInstanceId, opts = {}) {
  if (typeof commanderJobsModule.jobsTouch === "function") {
    return commanderJobsModule.jobsTouch(key, ownerInstanceId, opts);
  }
  return { key };
}

function deriveRestoredAdapterJobId(job, workerName) {
  if (typeof job.adapterJobId === "string" && job.adapterJobId.trim()) {
    return job.adapterJobId.trim();
  }
  const jid = job.jobId ? String(job.jobId).trim() : "";
  const sid = job.sessionId ? String(job.sessionId).trim() : "";
  if (
    jid &&
    sid &&
    jid !== sid &&
    jid.startsWith(`${sid}#`) &&
    /^#\d+$/.test(jid.slice(sid.length))
  ) {
    // Newer dispatch keys are "<adapterJobId>#<seq>"; recover the raw id.
    return sid;
  }
  return jid || sid || null;
}

/**
 * Re-attaches pending wake monitors from jobs.json after an MCP restart.
 * deepseek (bridge sessionId) and web workers (gemini-web/doubao CDP target)
 * can be safely re-polled; unrecoverable records are marked expired.
 *
 * Multi-instance safety: each pending job is claimed atomically first, web
 * leases are re-acquired before arming (and retained on failure), and arming
 * is retried with backoff. If arming still fails the record is marked failed
 * and the original supervisor conversation receives an inbox notification.
 */
export async function restorePendingJobs(options = {}) {
  const listPending = typeof options.jobsPending === "function" ? options.jobsPending : jobsPending;
  const markJob = typeof options.jobsMark === "function" ? options.jobsMark : jobsMark;
  const wm = options.wakeManager || wakeManager;
  const resolveWorker = typeof options.getWorker === "function" ? options.getWorker : getWorker;
  const resolveTransportFn =
    typeof options.resolveTransport === "function" ? options.resolveTransport : resolveWakeTransport;
  const instanceId =
    typeof options.instanceId === "string" && options.instanceId.trim()
      ? options.instanceId.trim()
      : jobsModuleInstanceId();
  const claimJob = typeof options.jobsClaim === "function" ? options.jobsClaim : jobsModuleClaim;
  const touchJob = typeof options.jobsTouch === "function" ? options.jobsTouch : jobsModuleTouch;
  const appendInbox =
    typeof options.inboxAppend === "function" ? options.inboxAppend : inboxAppendEvent;
  const retryDelaysMs = Array.isArray(options.retryDelaysMs)
    ? options.retryDelaysMs
    : [500, 1500, 3000];
  const waitSleep = typeof options.sleep === "function" ? options.sleep : sleep;
  const claimOpts =
    options.claimTtlMs !== undefined && options.claimTtlMs !== null
      ? { claimTtlMs: options.claimTtlMs }
      : {};
  const summary = {
    total: 0,
    restored: 0,
    expired: 0,
    failed: 0,
    skipped: 0,
    claimedByOther: 0,
    retried: 0,
    notified: 0,
    keys: [],
  };
  let pending = [];
  try {
    pending = listPending() || [];
  } catch (err) {
    // A corrupt jobs.json is not an empty queue: surface it so callers can
    // back up/inspect the file instead of silently treating pending work as gone.
    if (err && err.code === "STATE_CORRUPT") throw err;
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
    // Atomic cross-process claim: if another live instance owns the record,
    // do not arm, do not touch its leases and do not change its state.
    let claim = null;
    try {
      claim = claimJob(job.key, instanceId, claimOpts);
    } catch {
      claim = null;
    }
    if (!claim || claim.claimed !== true) {
      summary.skipped += 1;
      summary.claimedByOther += 1;
      continue;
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
    const adapterJobId = deriveRestoredAdapterJobId(job, workerName);
    const poll = web
      ? (ctx) => {
          const c = ctx && typeof ctx === "object" ? ctx : null;
          const targetId = c ? c.targetId : job.targetId;
          const urlContains = c ? c.urlContains : job.urlContains;
          const sessionId = c ? c.sessionId : job.sessionId;
          const conversationId = c ? c.conversationId : job.conversationId;
          return worker.status({
            ...(targetId ? { targetId: String(targetId) } : {}),
            ...(urlContains ? { urlContains: String(urlContains) } : {}),
            ...(sessionId ? { sessionId: String(sessionId) } : {}),
            ...(conversationId ? { conversationId: String(conversationId) } : {}),
            includeQuota: false,
          });
        }
      : (ctx) => {
          const c = ctx && typeof ctx === "object" ? ctx : null;
          const jobIdNow =
            (c && (c.adapterJobId || c.jobId)) || adapterJobId || job.jobId || job.sessionId;
          const sid = (c && c.sessionId) || job.sessionId;
          return worker.status({
            worker: workerName,
            ...(jobIdNow ? { jobId: String(jobIdNow) } : {}),
            ...(sid ? { sessionId: String(sid) } : {}),
          });
        };
    const profile = workerProfile(workerName);
    // Re-establish runtime leases BEFORE arming and keep them even if every
    // arming attempt fails: the worker may still be running in the browser.
    if (web && job.conversationId && WEB_LEASE_WORKERS.has(workerName)) {
      acquireWebLeases({
        workerName,
        key: job.key,
        conversationId: job.conversationId,
        targetId: job.targetId || null,
        sessionId: job.sessionId || null,
      });
    }
    const maxAttempts = 1 + retryDelaysMs.length;
    let wake = null;
    let restored = false;
    const touch = () => {
      try {
        touchJob(job.key, instanceId);
      } catch {}
    };
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      // Renew our claim before each arm attempt.
      touch();
      let transport;
      try {
        transport = await resolveTransportFn();
      } catch {
        transport = { ok: false, reason: "antigravity_wake_unavailable" };
      }
      try {
        wake = wm.arm({
          key: job.key,
          worker: workerName,
          profile,
          jobId: job.jobId || null,
          adapterJobId: adapterJobId || null,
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
      } catch {
        wake = { armed: false, reason: "arm_failed" };
      }
      // ... and after each attempt.
      touch();
      if (wake && wake.armed === true) {
        restored = true;
        break;
      }
      if (attempt < maxAttempts - 1) {
        summary.retried += 1;
        const rawDelay = Number(retryDelaysMs[attempt]);
        const delay = Number.isFinite(rawDelay) && rawDelay > 0 ? rawDelay : 0;
        await waitSleep(delay);
        // Re-touch right after sleeping so the claim stays alive across the
        // backoff and before the next attempt.
        touch();
      }
    }
    if (restored) {
      summary.restored += 1;
      summary.keys.push(job.key);
      continue;
    }
    summary.failed += 1;
    const armReason = (wake && wake.reason) || "unknown";
    try {
      markJob(job.key, {
        state: "failed",
        finishedAt: nowIso(),
        reason: `wake_arm_failed:${armReason}`,
      });
    } catch {}
    if (job.conversationId) {
      try {
        appendInbox({
          conversationId: job.conversationId,
          worker: workerName,
          workerLabel: profile.label,
          role: profile.role,
          jobId: job.jobId || job.adapterJobId || null,
          jobKey: job.key,
          sessionId: job.sessionId || null,
          status: "error",
          exitCode: null,
          preview: `[wake] 无法挂载完工监控（reason=${armReason}）：任务可能仍在后台运行，请用 worker_status 检查任务状态后再决定重试或手动验收。`,
        });
        summary.notified += 1;
      } catch {}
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
export async function handleWorkerSend(args = {}, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const resolveWorker =
    typeof opts.getWorker === "function" ? opts.getWorker : getWorker;
  const wm =
    opts.wakeManager && typeof opts.wakeManager === "object" ? opts.wakeManager : wakeManager;
  const worker = resolveWorker(args.worker);
  const web = isWebWorker(worker);
  const verbose = args.verbose === true;
  const workerName = worker.name || String(args.worker);
  let cfg = {};
  if (opts.config && typeof opts.config === "object") {
    cfg = opts.config;
  } else {
    try {
      cfg = loadConfig();
    } catch {
      cfg = {};
    }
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
  // Native mid-run interruption for gemini-web via the Gemini-Bridge fork CLI.
  // Deliberately returns early here: steer must NOT rewrite the policy prompt,
  // inject the blackboard, register a board task, take/steal a lease, read
  // worker.status for a baseline, or arm a wake — that is what keeps it usable
  // while the session is "running" or every Gemini tab is leased/occupied.
  const steerMode =
    workerName === "gemini-web" && String(args.mode || "").trim().toLowerCase() === "steer";
  if (steerMode) {
    if (typeof worker.steer !== "function") {
      return {
        worker: workerName,
        ok: false,
        sent: false,
        steered: false,
        mode: "steer",
        reason: "steer_not_supported",
        error:
          "gemini-web adapter does not expose steer() (Gemini-Bridge fork CLI steer unavailable); upgrade the adapter instead of falling back to queue.",
      };
    }
    let steered;
    try {
      steered = await worker.steer({
        prompt: typeof args.prompt === "string" ? args.prompt : "",
        sessionId: args.sessionId,
        sessionPath: args.sessionPath,
        cid: args.cid,
        scope: args.scope,
        timeoutMs: args.timeoutMs,
        dryRun: args.dryRun === true,
        conversationId: typeof args.conversationId === "string" ? args.conversationId : "",
        jobKey: args.jobKey,
      });
    } catch (err) {
      return {
        worker: workerName,
        ok: false,
        sent: false,
        steered: false,
        mode: "steer",
        reason: "steer_failed",
        error: String((err && err.message) || err),
      };
    }
    if (!steered || typeof steered !== "object") {
      return {
        worker: workerName,
        ok: false,
        sent: false,
        steered: false,
        mode: "steer",
        reason: "steer_failed",
        error: "steer() returned no result object.",
      };
    }
    return { ...steered, wake: { armed: false, reason: "steer_does_not_arm_wake" } };
  }
  let transport;
  try {
    transport =
      typeof opts.resolveTransport === "function"
        ? await opts.resolveTransport()
        : resolveWakeTransport();
  } catch {
    transport = { ok: false, reason: "antigravity_wake_unavailable" };
  }
  const binding = await resolveOwnerConversationBinding(args, {
    transport,
    ...(typeof opts.detect === "function" ? { detect: opts.detect } : {}),
  });
  const conversationId = binding.conversationId || "";
  if (binding.ambiguous && args.dryRun !== true) {
    // Never guess between multiple RUNNING supervisor conversations, and do
    // not send / lease / arm anything before refusing.
    return {
      worker: workerName,
      ok: false,
      reason: "conversation_not_detected",
      message: `无法唯一识别当前主管会话：检测到 ${Number(binding.runningCount) || 0} 个 RUNNING 会话，请显式传 conversationId 或设置 ANTIGRAVITY_CONVERSATION_ID。`,
    };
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
  // Shared battle board: register the task + snapshot other dirty files BEFORE
  // the worker starts, then inject the compact [Commander Blackboard] section.
  let boardCtx = null;
  let gitGuardInfo = null;
  if (!args.dryRun) {
    const boardCwd = resolveBoardCwd(args);
    const repoRoot = boardCwd ? commanderBoard.findRepoRoot(boardCwd) : null;
    if (repoRoot) {
      try {
        const reg = commanderBoard.registerDispatchTask({
          repoRoot,
          worker: workerName,
          title:
            typeof args.title === "string" && args.title.trim()
              ? args.title.trim()
              : firstNonEmpty(originalPrompt).replace(/\s+/g, " ").slice(0, 80),
          claims: Array.isArray(args.claims) ? args.claims : [],
          handoff: typeof args.handoff === "string" ? args.handoff : "",
          sessionId: typeof args.sessionId === "string" ? args.sessionId : null,
          ...boardRuntimeOptions(cfg),
        });
        if (reg.ok) {
          // Non-native workers (gemini-web / doubao / codex) receive unread
          // teammate messages inside the compact [Commander Blackboard]
          // prompt section; mark those exact ids read only after the send
          // succeeds. deepseek/opencode use native hooks instead and must
          // keep their unread inbox intact for that hook.
          let pendingMessageIds = [];
          if (!NATIVE_BOARD_INJECTION_WORKERS.has(workerName)) {
            try {
              const listed = commanderBoard.listMessages({
                repoRoot,
                reader: workerName,
                unreadOnly: true,
                limit: 50,
                ...boardRuntimeOptions(cfg),
              });
              pendingMessageIds = (listed.messages || []).map((m) => m.id);
            } catch {
              pendingMessageIds = [];
            }
          }
          const section = commanderBoard.buildBlackboardSection({
            repoRoot,
            selfTaskId: reg.task.taskId,
            worker: workerName,
            includeMessages: !NATIVE_BOARD_INJECTION_WORKERS.has(workerName),
            singleLine: workerName === "gemini-web",
            ...boardRuntimeOptions(cfg),
          });
          if (section) {
            sendArgs.prompt = commanderBoard.appendBlackboardToPrompt(sendArgs.prompt, section, {
              worker: workerName,
              singleLine: workerName === "gemini-web",
            });
          }
          boardCtx = {
            repoRoot,
            taskId: reg.task.taskId,
            blackboardApplied: Boolean(section),
            protectedCount: (reg.board?.protectedFiles || []).length,
            pendingMessageIds,
          };
        }
      } catch {
        boardCtx = null;
      }
      // Command-level anti-revert guard for local CLI workers: prepend a
      // generated git wrapper to the child's PATH when the repo board has
      // protected files or another running task.
      if (boardCtx && (worker.kind === "cli-exec" || ["opencode", "codex", "deepseek"].includes(workerName))) {
        try {
          // Exclude this just-registered task: the guard defaults on only when
          // there are protected dirty files or OTHER (teammate) active tasks.
          const guardBoard = commanderBoard.readBoard(repoRoot);
          guardBoard.tasks = guardBoard.tasks.filter((t) => t.taskId !== boardCtx.taskId);
          const guarded = buildGuardedEnv({
            repoRoot,
            cwd: boardCwd,
            env: process.env,
            config: cfg,
            worker: workerName,
            board: guardBoard,
          });
          if (guarded && guarded.enabled && guarded.env) {
            sendArgs.env = guarded.env;
            gitGuardInfo = { enabled: true, binDir: guarded.binDir, realGit: guarded.realGit };
          }
        } catch {
          gitGuardInfo = null;
        }
      }
    }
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
    if (boardCtx?.taskId) {
      try {
        commanderBoard.removeTask({ repoRoot: boardCtx.repoRoot, taskId: boardCtx.taskId });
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
    if (boardCtx?.taskId) {
      try {
        commanderBoard.removeTask({ repoRoot: boardCtx.repoRoot, taskId: boardCtx.taskId });
      } catch {}
      boardCtx = null;
    }
    return compactWorkerStatus(
      workerName,
      cleanFailure && typeof cleanFailure === "object"
        ? { ...cleanFailure, policyApplied: reportedPolicyApplied }
        : cleanFailure,
      verbose
    );
  }
  // The worker accepted the prompt: the injected unread messages count as
  // delivered/read for non-native workers.
  if (boardCtx?.pendingMessageIds && boardCtx.pendingMessageIds.length > 0) {
    try {
      commanderBoard.markMessagesRead({
        repoRoot: boardCtx.repoRoot,
        reader: workerName,
        ids: boardCtx.pendingMessageIds,
        ...boardRuntimeOptions(cfg),
      });
    } catch {}
  }
  const dispatchSessionId = result.sessionId
    ? String(result.sessionId)
    : typeof args.sessionId === "string" && args.sessionId.trim()
    ? args.sessionId.trim()
    : null;
  const adapterJobId = result.jobId || result.sessionId || null;
  let uniqueJobId = null;
  let key = web ? webJobKey : null;
  if (!web) {
    const seq = ++dispatchSeq;
    uniqueJobId = adapterJobId
      ? `${adapterJobId}#${seq}`
      : `${workerName}:job#${seq}`;
    key = `${workerName}:${uniqueJobId}`;
  }
  const dispatchJobKey = key;
  let boardInfo = null;
  if (boardCtx?.taskId) {
    try {
      const fin = commanderBoard.finalizeDispatchTask({
        repoRoot: boardCtx.repoRoot,
        taskId: boardCtx.taskId,
        worker: workerName,
        jobId: uniqueJobId || adapterJobId || dispatchSessionId || dispatchJobKey,
        adapterJobId: adapterJobId ? String(adapterJobId) : null,
        key: dispatchJobKey,
        sessionId: dispatchSessionId,
        ...boardRuntimeOptions(cfg),
      });
      boardInfo = {
        repoRoot: boardCtx.repoRoot,
        taskId: boardCtx.taskId,
        blackboardApplied: boardCtx.blackboardApplied,
        protectedCount: fin.board
          ? (fin.board.protectedFiles || []).length
          : boardCtx.protectedCount,
        ...(gitGuardInfo ? { gitGuard: true } : {}),
      };
    } catch {
      boardInfo = {
        repoRoot: boardCtx.repoRoot,
        taskId: boardCtx.taskId,
        blackboardApplied: boardCtx.blackboardApplied,
        protectedCount: boardCtx.protectedCount,
        ...(gitGuardInfo ? { gitGuard: true } : {}),
      };
    }
  }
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
  // A switched conversation / workspace page records its own pre-send
  // baseline (responseCountBefore / lastResponseTailBefore). Always prefer
  // that over the baseline captured before the switch.
  if (web && (result.switchedConversation || result.lastResponseTailBefore !== undefined)) {
    baseline = resolvePostSendBaseline(result);
  }
  const cleanResult = stripInternalResult(result);
  const rawGoal =
    typeof args.goal === "string" && args.goal.trim()
      ? args.goal.trim()
      : typeof args.prompt === "string"
      ? args.prompt.trim()
      : "";
  const goal = rawGoal.slice(0, 4000);
  const sessionId = dispatchSessionId;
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

  // Runtime leases are acquired for EVERY successful web dispatch (noWake,
  // wake disabled/unavailable, or armed) as soon as the owner conversation is
  // known, and BEFORE wakeManager.arm: arming may supersede an older monitor
  // for the same conversation and release the older jobKey's leases.
  if (web && webJobKey && conversationId && WEB_LEASE_WORKERS.has(workerName)) {
    acquireWebLeases({
      workerName,
      key: webJobKey,
      conversationId,
      targetId,
      sessionId,
    });
  }
  if (args.noWake === true) {
    return compactWorkerStatus(
      workerName,
      {
        ...cleanResult,
        policyApplied: reportedPolicyApplied,
        wake: { armed: false, reason: "disabled" },
        ...(boardInfo ? { board: boardInfo } : {}),
      },
      verbose
    );
  }
  const profile = workerProfile(workerName);
  const wakeJobId = web ? null : uniqueJobId || adapterJobId;
  const titleJobId = web ? null : adapterJobId;
  const wakeTitle = `子助手完工通知：${profile.short || workerName}${
    titleJobId ? " " + titleJobId : ""
  }`;
  const pollWeb = (ctx) => {
    const c = ctx && typeof ctx === "object" ? ctx : null;
    const pollTarget = c ? c.targetId : targetId;
    const pollSession = c ? c.sessionId : sessionId;
    const pollUrl = c ? c.urlContains : urlContains;
    const pollConversation = firstNonEmpty(c && c.conversationId, conversationId);
    return worker.status({
      ...(pollTarget
        ? { targetId: String(pollTarget) }
        : pollUrl
        ? { urlContains: String(pollUrl) }
        : {}),
      ...(pollSession ? { sessionId: String(pollSession) } : {}),
      ...(pollConversation ? { conversationId: pollConversation } : {}),
      includeQuota: false,
    });
  };
  const pollCli = (ctx) => {
    const c = ctx && typeof ctx === "object" ? ctx : null;
    const pollJobId =
      (c && (c.adapterJobId || c.jobId)) || adapterJobId || result.jobId || result.sessionId;
    const pollSession = (c && c.sessionId) || sessionId;
    return worker.status({
      worker: workerName,
      ...(pollJobId ? { jobId: String(pollJobId) } : {}),
      ...(pollSession ? { sessionId: String(pollSession) } : {}),
    });
  };
  const wake = wm.arm({
    key,
    worker: workerName,
    profile,
    jobId: wakeJobId,
    adapterJobId: adapterJobId ? String(adapterJobId) : null,
    kind: web ? "web" : "cli",
    poll: web ? pollWeb : pollCli,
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
  if (web && webJobKey && conversationId && WEB_LEASE_WORKERS.has(workerName)) {
    if (wake && wake.armed) {
      // Keep the existing explicit-switch cleanup semantics; the freshly
      // acquired lease above is protected by keepResourceKeys.
      releaseWebLeasesForSwitch({
        workerName,
        conversationId,
        jobKey: webJobKey,
        keepResourceKeys: webLeaseResourceKeys(workerName, targetId, sessionId),
        args,
      });
    }
    // Re-acquire after arming: superseding an older monitor for the same
    // conversation may have released the old jobKey's lease on this very
    // resource (which made the pre-arm acquire conflict/no-op). Acquiring
    // with the new jobKey again is idempotent and closes that gap.
    acquireWebLeases({
      workerName,
      key: webJobKey,
      conversationId,
      targetId,
      sessionId,
    });
  }
  return compactWorkerStatus(
    workerName,
    {
      ...cleanResult,
      policyApplied: reportedPolicyApplied,
      wake: compactWake(wake),
      ...(boardInfo ? { board: boardInfo } : {}),
    },
    verbose
  );
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function cliJobMatchesRequested(requested, snapshot) {
  if (!requested) return true;
  const req = String(requested).trim();
  if (!req) return true;
  for (const field of [snapshot?.jobId, snapshot?.sessionId]) {
    if (field === undefined || field === null) continue;
    const value = String(field).trim();
    if (!value) continue;
    if (value === req) return true;
    // Tolerate decorated dispatch ids ("<adapterJobId>#<seq>").
    if (value.startsWith(`${req}#`)) return true;
  }
  return false;
}

/**
 * Worker-agnostic wait built on each adapter's existing status().
 * CLI workers: state leaves "running" once the background job exits; the
 * snapshot must carry a matching jobId/sessionId.
 * Web/desktop workers: only settles on a valid, non-foreign snapshot after
 * the task was observed running, or after the response baseline grew/changed.
 * A pre-send idle snapshot is never treated as completion (no wall-clock
 * grace fallback), and status errors keep waiting until timeout.
 */
export async function waitForWorker(args = {}, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const resolveWorker = typeof opts.getWorker === "function" ? opts.getWorker : getWorker;
  const wm =
    opts.wakeManager && typeof opts.wakeManager === "object" ? opts.wakeManager : wakeManager;
  const now = typeof opts.now === "function" ? opts.now : Date.now;
  const waitSleep = typeof opts.sleep === "function" ? opts.sleep : sleep;
  const worker = resolveWorker(args.worker);
  const workerName = worker.name || String(args.worker);
  const timeoutMs = Math.min(150000, Math.max(1000, Number(args.timeoutMs) || 60000));
  const isWeb = isWebWorker(worker);
  const pollMs = Math.min(10000, Math.max(250, Number(args.pollMs) || (isWeb ? 3000 : 1500)));
  const started = now();
  const elapsed = () => Math.max(0, now() - started);
  const pollArgs = { ...args };
  delete pollArgs.timeoutMs;
  delete pollArgs.pollMs;
  if (isWeb) {
    pollArgs.includeQuota = false;
    if (!pollArgs.conversationId) {
      const ownerId = await resolveOwnerConversationId(
        pollArgs,
        opts.transport !== undefined ? opts.transport : null,
        typeof opts.detect === "function" ? opts.detect : null
      );
      if (ownerId) pollArgs.conversationId = ownerId;
    }
  }

  let baseline = null;
  if (isWeb) {
    try {
      if (typeof wm.getBaseline === "function") {
        baseline =
          wm.getBaseline(workerName, {
            jobId: args.jobId,
            sessionId: pollArgs.sessionId,
            targetId: pollArgs.targetId,
            conversationId: pollArgs.conversationId,
          }) || null;
      }
    } catch {
      baseline = null;
    }
  }

  let snapshot = null;
  let lastError = null;
  let sawRunning = false;
  const timeoutResult = (extra = {}) => ({
    ...(snapshot && typeof snapshot === "object" ? snapshot : {}),
    ...(lastError && !(snapshot && snapshot.error) ? { error: lastError } : {}),
    ...extra,
    done: false,
    timedOut: true,
    waitedMs: elapsed(),
  });
  const waitNext = async () => {
    await waitSleep(Math.min(pollMs, Math.max(0, timeoutMs - elapsed())));
  };

  // Doubao assigns the real chat id only after a brand-new chat has been
  // submitted, so a `newChat` wait observes this sequence:
  //   ?viewId=N  ->  /chat/local_*  ->  /chat/<digits>
  // `local_*` is a UI artifact of the same conversation. Binding it as the
  // session expectation makes every later poll look foreign, so the settled id
  // is tracked separately and adopted BEFORE the next status call.
  const newChatFlow = isWeb && args.newChat === true;
  let settledSessionId = "";
  let settledTargetId = "";

  while (true) {
    if (isWeb && settledSessionId) {
      const boundSession = String(pollArgs.sessionId || "").trim();
      const boundTarget =
        typeof pollArgs.targetId === "string" ? pollArgs.targetId.trim() : "";
      const sameView = !boundTarget || !settledTargetId || boundTarget === settledTargetId;
      const shouldAdopt = boundSession ? isProvisionalSessionId(boundSession) : newChatFlow;
      if (sameView && shouldAdopt && boundSession !== settledSessionId) {
        pollArgs.sessionId = settledSessionId;
      }
    }
    let current;
    try {
      current = await worker.status(pollArgs);
      lastError = null;
    } catch (err) {
      // A failed status poll is never convergence.
      lastError = String(err?.message || err);
      if (elapsed() >= timeoutMs) return timeoutResult();
      await waitNext();
      continue;
    }
    if (!current || typeof current !== "object") {
      lastError = "status_unavailable";
      if (elapsed() >= timeoutMs) return timeoutResult();
      await waitNext();
      continue;
    }
    snapshot = current;
    if (isWeb && pollArgs.newChat === true && current.targetId) {
      // Only the status call carrying newChat may open a fresh /app tab; every
      // later poll (and the final quota refresh) pins to that concrete tab and
      // must not reopen /app again.
      pollArgs.targetId = String(current.targetId);
      // Never pin a provisional UI id (Doubao /chat/local_*): it is not the
      // conversation id, and pinning it makes every later poll look foreign.
      const firstSession = String(current.sessionId || "").trim();
      if (firstSession && !isProvisionalSessionId(firstSession)) {
        pollArgs.sessionId = firstSession;
      }
      delete pollArgs.newChat;
    }
    if (isWeb) {
      const liveSession = String(current.sessionId || "").trim();
      const liveTarget = String(current.targetId || "").trim();
      if (liveSession && !isProvisionalSessionId(liveSession)) {
        settledSessionId = liveSession;
        settledTargetId = liveTarget;
      }
    }

    let settled = false;
    if (isWeb) {
      const boundSessionId = pollArgs.sessionId || args.sessionId || "";
      const pinnedTargetId =
        typeof pollArgs.targetId === "string" && pollArgs.targetId.trim()
          ? pollArgs.targetId.trim()
          : "";
      const foreign = isForeignSessionSnapshot(boundSessionId, current);
      const targetMismatch = Boolean(
        current.ok !== false &&
          pinnedTargetId &&
          current.targetId &&
          String(current.targetId).trim() !== pinnedTargetId
      );
      if (current.ok !== false && !foreign && !targetMismatch) {
        const active =
          current.state === "running" || isTransientWebState(current);
        if (active) sawRunning = true;
        if (!active) {
          if (!baseline) {
            // No send-time baseline was recorded: the first valid non-active
            // snapshot becomes the baseline; only later growth settles.
            baseline = {
              responseCount:
                typeof current.responseCount === "number"
                  ? current.responseCount
                  : undefined,
              lastResponseTail:
                typeof current.lastResponseTail === "string"
                  ? current.lastResponseTail
                  : "",
            };
          }
          const grew =
            Boolean(baseline) &&
            typeof current.responseCount === "number" &&
            typeof baseline.responseCount === "number" &&
            current.responseCount > baseline.responseCount;
          const currentTail =
            typeof current.lastResponseTail === "string"
              ? current.lastResponseTail.trim()
              : "";
          const baselineTail =
            baseline && typeof baseline.lastResponseTail === "string"
              ? baseline.lastResponseTail
              : "";
          const tailChanged =
            Boolean(baseline) &&
            currentTail.length > 0 &&
            !isPermissionPromptText(currentTail) &&
            currentTail !== baselineTail;
          settled = sawRunning || grew || tailChanged;
          if (settled) {
            try {
              if (typeof wm.observe === "function") {
                wm.observe(
                  workerName,
                  current.jobId || current.sessionId || args.jobId || args.sessionId,
                  {
                    sessionId: current.sessionId || pollArgs.sessionId,
                    targetId: current.targetId || pollArgs.targetId,
                    conversationId: pollArgs.conversationId || "",
                  }
                );
              }
            } catch {}
            releaseObservedWebLeases(workerName, current, pollArgs.conversationId || "");
          }
        }
      }
    } else {
      const requested = args.jobId || args.sessionId;
      const hasJobInfo = Boolean(current.jobId || current.sessionId);
      const matches =
        current.ok !== false &&
        hasJobInfo &&
        cliJobMatchesRequested(requested, current);
      if (matches) {
        const active = current.state === "running";
        if (active) sawRunning = true;
        if (!active) {
          settled = true;
          try {
            if (typeof wm.observe === "function") {
              wm.observe(
                workerName,
                current.jobId || current.sessionId || args.jobId || args.sessionId,
                {
                  sessionId: current.sessionId || pollArgs.sessionId,
                  targetId: current.targetId || pollArgs.targetId,
                  conversationId: pollArgs.conversationId || "",
                }
              );
            }
          } catch {}
        }
      }
    }
    if (settled) break;
    if (elapsed() >= timeoutMs) return timeoutResult();
    await waitNext();
  }

  if (isWeb && args.includeQuota) {
    const quotaArgs = { ...pollArgs, includeQuota: true };
    delete quotaArgs.newChat;
    try {
      const refreshed = await worker.status(quotaArgs);
      // Never overwrite a confirmed completion with an error, a foreign
      // session, or a snapshot from a different pinned tab.
      const refreshedOk =
        refreshed &&
        typeof refreshed === "object" &&
        refreshed.ok !== false &&
        !isForeignSessionSnapshot(pollArgs.sessionId, refreshed) &&
        !(
          pollArgs.targetId &&
          refreshed.targetId &&
          String(refreshed.targetId).trim() !== String(pollArgs.targetId).trim()
        );
      if (refreshedOk) snapshot = refreshed;
    } catch {
      // Keep the last polled snapshot if the optional quota refresh fails.
    }
  }
  return { ...snapshot, done: true, timedOut: false, waitedMs: elapsed() };
}

function isPlainArgsObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function invalidToolArguments(name, detail) {
  const err = new Error(`Invalid arguments for tool "${name}": ${detail}`);
  err.code = "INVALID_TOOL_ARGUMENTS";
  return err;
}

function schemaTypeMatches(type, value) {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "object":
      return isPlainArgsObject(value);
    case "array":
      return Array.isArray(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

function validateSchemaValue(toolName, schema, value, pathStr) {
  if (!schema || typeof schema !== "object") return;
  const where = pathStr ? `property "${pathStr}"` : "arguments";
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => schemaTypeMatches(type, value))) {
      throw invalidToolArguments(
        toolName,
        `${where} must be of type ${types.join(" or ")}`
      );
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((allowed) => allowed === value)) {
    throw invalidToolArguments(
      toolName,
      `${where} must be one of: ${schema.enum.map((allowed) => JSON.stringify(allowed)).join(", ")}`
    );
  }
  if (Array.isArray(value)) {
    if (schema.items && typeof schema.items === "object") {
      value.forEach((item, index) => {
        validateSchemaValue(toolName, schema.items, item, `${pathStr}[${index}]`);
      });
    }
    return;
  }
  if (!isPlainArgsObject(value)) return;
  const hasObjectRules =
    schema.properties !== undefined ||
    schema.required !== undefined ||
    schema.additionalProperties !== undefined;
  if (!hasObjectRules) return;
  const props = isPlainArgsObject(schema.properties) ? schema.properties : {};
  if (Array.isArray(schema.required)) {
    for (const req of schema.required) {
      if (!Object.prototype.hasOwnProperty.call(value, req) || value[req] === undefined) {
        const missingPath = pathStr ? `${pathStr}.${req}` : String(req);
        throw invalidToolArguments(toolName, `missing required property "${missingPath}"`);
      }
    }
  }
  for (const [key, childValue] of Object.entries(value)) {
    const childPath = pathStr ? `${pathStr}.${key}` : key;
    if (Object.prototype.hasOwnProperty.call(props, key)) {
      validateSchemaValue(toolName, props[key], childValue, childPath);
    } else if (schema.additionalProperties === false) {
      throw invalidToolArguments(toolName, `unexpected property "${childPath}"`);
    } else if (isPlainArgsObject(schema.additionalProperties)) {
      validateSchemaValue(toolName, schema.additionalProperties, childValue, childPath);
    }
  }
}

/**
 * Validates tools/call arguments against the tool's declared inputSchema.
 * Only the MCP protocol entrypoint enforces this; handleToolCall keeps its
 * historical permissive semantics for direct callers/tests.
 */
export function validateToolArguments(name, args) {
  const tool = TOOLS.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  const normalized = args === undefined || args === null ? {} : args;
  if (!isPlainArgsObject(normalized)) {
    throw invalidToolArguments(name, "arguments must be an object");
  }
  validateSchemaValue(name, tool.inputSchema || { type: "object" }, normalized, "");
  return normalized;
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

export async function handleMessage(msg) {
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
      const toolName = params?.name;
      const toolArgs = validateToolArguments(toolName, params?.arguments ?? {});
      const out = await handleToolCall(toolName, toolArgs);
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

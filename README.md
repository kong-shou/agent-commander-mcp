# agent-commander-mcp

Zero-dependency unified local stdio MCP server for orchestrating multiple AI harnesses and web/desktop agents from one Commander agent—no full-page snapshots, no extra runtime dependencies.

## Supported Workers

| Worker | Transport | Notes |
| --- | --- | --- |
| `gemini-web` | Chrome CDP (dedicated Chrome `9333`) | Pairs with [Gemini-Bridge](https://github.com/Sword-New-New/Gemini-Bridge) for local file/command execution, plus built-in official GraphQL quota lookup (zero extension dependency). Never connects to the user's main Chrome (`DevToolsActivePort` / `9222`). |
| `doubao` | Doubao Desktop CDP (`9223` default) | Start Doubao with `"D:\Doubao\app\Doubao.exe" --remote-debugging-port=9223` (or set `DOUBAO_WS_URL`). Supports projects/workspaces bound to local folders, new task/chat conversations, conversation switching, and compact status (`sessionId` / `workspaceId` / `inWorkspace`). `worker_send` defaults to a fresh task chat (`newChat=true`, `chatMode="task"`) so the user's open chat is not polluted. Completion notices carry text output (`lastResponseTail`); generated images stay in the Doubao conversation (no image export yet). |
| `deepseek` | DSH desktop bridge (`dsh-commander-bridge` plugin), `dsh headless` fallback | Preferred: drives the running DeepSeek Harness desktop app (same profile/models/plugins) through a loopback HTTP bridge — visible DSH sessions, model switching (including `provider/model` shorthand), workspaces, slash commands, subagent settings. Falls back to `dsh headless "<prompt>"` only when the bridge is not reachable (headless needs its provider credential). |
| `codex` | Native CLI (`codex exec`) | Auto-activates once `codex` is installed in `PATH` (or `CODEX_BIN` is set). |
| `opencode` | OpenCode CLI (`cli-exec`, 1.19.6) | Daily-driver local development worker (~2s full-permission CLI): backend development, API/CLI/scripts, bug fixes, full unit tests, cross-directory ops installs, code health checks and commits. Binary lookup order: `OPENCODE_BIN` → `workers.opencode.bin` → `opencode` on `PATH` → Windows fallback `D:\Tools\opencode\opencode.cmd`. Default model `opencode-go/deepseek-v4.1-flash` (ds flash). Keeps `OPENCODE_DISABLE_MODELS_FETCH=1` and `OPENCODE_DISABLE_AUTOUPDATE=1` unless explicitly overridden; stdin is always isolated (`stdio: ["ignore","pipe","pipe"]`) to avoid hangs. On Windows, `.cmd` launch first statically parses the shim, spawns the underlying `opencode.exe` directly and replicates the shim's `set` environment (avoiding `cmd.exe` escaping/injection issues with `%`, `^`, `"`), falling back to `cmd.exe /d /s /c` only when static parsing fails. |

## Worker Roles (按专长派活)

`worker_list` returns each worker with a `label`, `short`, `role`, and `duties` from `adapters/worker-roles.mjs`; the same routing is in the server `instructions`, the always-on rule, and the plugin rule:

| Worker | 专长（默认分工） | 说明 |
| --- | --- | --- |
| `doubao`（豆包） | 画图、配图/图像处理 + 分析代码 | 桌面端项目工作区 + 会话控制；默认新开工作任务，不污染当前聊天 |
| `opencode`（OpenCode CLI） | 日常本地开发绝对主力：后端开发、API/CLI/脚本、修 Bug、全量单元测试、跨目录运维安装、代码体检与提交 | `cli-exec` worker；`~2s` 全权限本地 CLI，默认模型 `opencode-go/deepseek-v4.1-flash`（ds flash） |
| `gemini-web`（网页版 Gemini） | 前端 UI 视觉设计与页面实现 + 复杂架构攻坚 + 代码终审 | 双号原生最强 Gemini + 1.27 MB Rust 桥 + 离屏 9333；通过 Chrome CDP 操控 |
| `doubao`（豆包） | 画图/配图/图像处理 + 免费深度读外部大代码库出分析清单与联网调研 | 免费 + 多 View 并发 |
| `deepseek`（dsh） | B 站视频/深度联动（`dsh-bili-whale` / `dsh-bili-dm` 等）+ DSH 专属插件按需调用（Blender 3D、无水印出图等） | 保留完整调用能力，不再承担常规后端开发与测试；直接驱动 DSH 桌面端桥（可见会话、模型/工作区切换），桥不可用才回退 `dsh headless` |
| `codex`（Codex） | 通用编码、重构、命令行杂项（兜底） | 未指定专长或以上都不匹配/不可用时使用；需本机已安装 Codex CLI |

Modify `adapters/worker-roles.mjs` to change duties, then re-run the plugin installer so the plugin rule and hook copy stay in sync.

## MCP Tools

| Tool | Description |
| --- | --- |
| `worker_list` | Compact worker list (includes `opencode`): `{ workers: [{ worker, available, enabled, policyEnabled, mode, defaultModel?, role, activeJobs?, note? }], apiAgent: { available, configured, keySource, provider, model, enabledRoles } }` (`defaultModel` is shown for workers that expose it, e.g. `opencode`; worker note only when unavailable; `apiAgent` is masked). `verbose:true` returns full worker descriptors, duties, and routing table. |
| `api_agent` | Unified low-token API micro-proxy (`opencode-go` / `deepseek-v4.1-flash` by default, or any OpenAI-compatible gateway). Roles: `scout` (safe cwd file/pattern snippets → ≤350-char coordinate card with `file:line` + signature + constraints), `judge` (`git diff --stat` + goal/workerOutput/testOutput → compact JSON `{verdict:"PASS"|"WARN"|"NEEDS_FIX",summary,issues,nextAction?}`; non-git safely degrades; `mode:"continue_check"` with `goal`/`workerOutput`/`reason:"tool_limit"` → compact `{verdict:"DONE"|"CONTINUE"|"ABORT",summary}` ignoring polite expansion offers, fail-open `ABORT`), `reviewer` (capped `git diff` or safe files → JSON `{status:"clean"|"issues",p0,p1,p2,summary}`), `ask` (quick direct answer `{ok,role,model,text,usage?}`), `status` (masked API status), `test` (short `/chat/completions` ping → `{ok,latencyMs,provider,model,replyPreview?,error?}`). API keys are never echoed or logged. |
| `worker_status` | Compact status for any worker (`gemini-web`, `doubao`, `deepseek`, `codex`, `opencode`); accepts `jobId` or `sessionId` for deepseek, and `verbose:true` for full diagnostics + 4000-char tails. For `opencode` it reports `sessionId`, `state` (`running`/`idle`/`error`/`timeout`/`aborted`), `reply` / `lastReply.text` (final reply text parsed from `--format json`; `raw`/`default` mode keeps raw text in `stdoutTail` and leaves `reply` empty), `usage` (token totals `input`/`output`/`reasoning`/`cacheRead`/`cacheWrite`/`total`), `cost`, `tools` (tool-call summary), `events` (JSON event count), `stdoutTail`, `stderrTail`, `exitCode`, etc. |
| `worker_send` | Dispatch a task prompt to any worker. Unified `workspace` shortcut (name / id / local path, auto-creates a missing local path in one step) for deepseek & doubao; deepseek `model` accepts `provider/model` shorthand and new sessions default to `permission: "danger-full-access"` (override with `permission: "read-only"|"workspace-write"|"auto"|"default"`; continuation only switches when explicitly passed); doubao defaults to a new task chat (`newChat=true`, `chatMode="task"|"chat"`, optional `sessionId` / `workspaceId` / `workspacePath`+`workspaceTitle`, `newChat:false` stays in current chat). For `opencode` (`worker:"opencode"`): `prompt` (required), `cwd`/`workspace`/`workspacePath`, `model` (`"provider/model"` shorthand or `provider`+`model`, default `opencode-go/deepseek-v4.1-flash`), `reasoningEffort`/`variant` (→ `--variant`), `agent`/`agentPreset` (→ `--agent`, e.g. `build`/`plan`/custom), `sessionId` (→ `--session`), `continueLast` (→ `--continue`), `fork` (→ `--fork`; needs session/continue, auto-adds `--continue` when passed alone), `title` (→ `--title`), `files` (array, each → `--file`), `format` (default `"json"` → `--format json`; `"raw"`/`"default"` → `--format default` raw text), `timeoutMs` (initial deadline, default `1800000`; kept alive while output is still flowing, only killed after `idleTimeoutMs` = `300000` of no progress or at `maxTimeoutMs` = `3600000` hard ceiling, with `timeoutReason` = `stalled_no_progress` | `hard_ceiling_reached`), optional `idleTimeoutMs` / `maxTimeoutMs`, optional `thinking:true` (→ `--thinking`), plus `dryRun`, `goal`, `noWake`, `conversationId`, `verbose`; all CLI options are separated from the prompt by `--`. Returns `jobId` (`opencode_N`) with `state:"running"` for opencode, and compact `wake: { armed:true }` or `{ armed:false, reason }` for wake-capable workers. |
| `worker_wait` | Block until a worker finishes (default 60s, max 150s) or return `done:false` to keep waiting. Accepts `jobId` or `sessionId`; natively supports `opencode` jobs (`opencode_N`). `verbose:true` keeps full fields/tails. |
| `dsh_control` | DeepSeek Harness desktop bridge control: `health` / `models` / `set_model` / `workspaces` / `create_workspace` / `create_session` / `commands` / `run_command` / `permission_get` / `permission_set` / `subagent_get` / `subagent_set` / `abort`. Query actions return compact defaults (`models` groups with model ids + efforts, `workspaces` with session counts + 3 recent, `commands` as `"/name: desc"` strings); pass `verbose:true` for full catalog/sessionIds/raw objects and `limit?` to cap lists. `model` accepts `provider/model` shorthand in `set_model` / `create_session`. `permission_get(sessionId)` returns `{ current, defaultPreset?, options }`; `permission_set(sessionId, permission)` applies presets (`full`/`all`/`完全权限`/`danger-full-access`, `workspace`/`workspace-write`, `readonly`/`read-only`, `auto`), with automatic `/permission` slash-command fallback on old bridges. |
| `doubao_control` | Doubao desktop workspace/session control: `workspaces` (alias `projects`), `create_workspace` (alias `create_project`; `path`/`cwd`, `title`/`name`, `forceCreate?`), `open_workspace` (alias `open_project`), `new_chat` (`chatMode`, optional workspace), `conversations` (default recent 8 → `[{sessionId,title}]`), `open_conversation`, `inspect`, `tabs` (alias `views` → per-view list with `targetId`/`viewId`/`state`/`editorEditable`/`textboxReady`/`sessionId`/`leased`). `health:false` skips the live editor probe; `verbose:true` returns full metadata/hrefs; `limit?` caps lists. |
| `opencode_control` | OpenCode CLI control (same compact-by-default style as `dsh_control` / `doubao_control`; supports `verbose:true` and `limit`): `health` (version, binary, default model, availability, running job count), `models` (`opencode models`, optional provider filter, `limit` default 50), `agents` (`opencode agent list` → `[{name, mode:"primary" / "subagent"}]`, `limit` default 30), `sessions` (`opencode session list --format json -n N`, `limit` default 10; fields `id`/`title`/`updated`/`created`/`directory`), `session_export` (alias `inspect_session`; requires `sessionId`; runs `opencode export <id>`, returns compact session summary + `messageCount` + `lastReply`; `verbose:true` returns the full export), `abort` (aborts an in-process running background opencode job by `jobId` or `sessionId`; returns `ok:false` + `reason` when no matching running job exists). |
| `commander_board` | Multi-agent shared battle board + anti-revert guard + inter-agent messages. Actions: `read` (compact `.commander/board.md`/`board.json` for `cwd`/`repoRoot`, or all tracked repos when omitted), `post` (`text`, `from?`, `to?`, `kind?` → append a message to one repo board), `messages` (`worker?`, `unreadOnly?` default true, `markReadFor?`, `limit?`), `claim` (`claims:[...]`), `handoff` (`handoff:"..."`), `check_reverts`, `restore` (`path` or `all:true`), `prune` (`keepDone`, `maxAgeDays`). Compact by default; `verbose:true` adds full markdown/details. See “Multi-Agent Shared Battle Board” below. |
| `gemini_list_tabs` / `gemini_status` / `gemini_send` | Backward-compatible aliases for `gemini-web`. |

## Multi-Agent Shared Battle Board & Anti-Revert Guard

Parallel workers in the same git worktree share `<repo>/.commander/board.json` plus a compact 20–40 line `<repo>/.commander/board.md`. `.commander/` is appended idempotently to `<gitdir>/info/exclude` so it never dirties `git status` or gets committed.

- **Dispatch (`worker_send`)**: pass `claims: ["src/api", "test/api.test.mjs"]` (files/dirs this worker may touch) and optional `handoff: "interface contract / note for teammates"`. Before the worker starts, every dirty file OUTSIDE `claims` is backed up to `.commander/backups/<jobId>/` with its `sha256` and registered in `protectedFiles` (`path`, `sha256`, `backupPath`, `ownerWorker`). The task is recorded in `tasks[]` (`worker`, `jobId`, `adapterJobId`, `sessionId`, `title`, `status`, `startedAt`, `finishedAt`, `claims`, `handoff`).
- **Prompt push**: when the repo has running/recent teammates or protected dirty files, a compact `[Commander Blackboard]` section (3–8 lines) is appended to the worker prompt: teammates' tasks/claims/handoff, the protected-file list, the hard rule “git status seeing them dirty is normal — never run `git checkout --` / `git restore` / `git reset --hard` / `git clean`”, and “read or pass `.commander/board.md` before spawning subagents”. `gemini-web` gets the section as a single semicolon-joined line (no bare newlines).
- **Completion check**: on `worker_status` / `worker_wait` / wake finalize, protected file hashes are re-verified; a file reverted to HEAD, modified, or missing becomes a (deduped) `revertAlerts[]` entry and the result/wake preview carries `[REVERT_DETECTED]` + `revertAlerts` / `revertWarning`. Restore losslessly with `commander_board(action:"restore", all:true)` or `POST /api/board/restore` (backup `sha256` is verified before the atomic write).
- **Command-level git guard** (`adapters/git-guard.mjs`): for local CLI workers (`opencode`, `codex`, `deepseek` headless) the child env gets a generated git wrapper (`git.cmd` on Windows) first in `PATH` whenever the repo has protected files or other running tasks. It blocks `restore`, `reset --hard/--merge/--keep`, `clean -f` (any force flag cluster), `checkout --` / path-overwriting `checkout` / `checkout -f` with a clear stderr message pointing at `.commander/board.md` and exit code 126; safe commands (`status`, `diff`, `log`, `show`, `rev-parse`, `branch`, `add`, `commit`, `fetch`, `ls-files`, …) pass through to the real git resolved from `PATH` with the wrapper dir excluded (no recursion). Disable with config `{ "board": { "gitGuard": false } }` or env `COMMANDER_GIT_GUARD=0`.
- **Settings API**: `GET /api/board` aggregates every tracked repo (`{ ok, boards, tasks, claims, handoff, protectedFiles, revertAlerts, counts }`, empty arrays when no data); `POST /api/board/restore` (`{ repoRoot?, path?, all? }`); `POST /api/board/prune` (`{ repoRoot?, keepDone?, maxAgeDays? }`). Registry override: `COMMANDER_BOARD_REGISTRY` or `{ "board": { "registryPath": "..." } }` for `worker_send`; `createSettingsController({ boardRegistryPath })` for tests.
- **Inter-agent message channel**: `board.json` / rendered `board.md` carry `messages[]` (`id`, `from`, `to` default `"*"` broadcast or a worker name, `kind`: `contract|handoff|warning|note`, `text`, `createdAt`, `readBy[]`), capped at 200 messages / 2000 chars each. `commander_board(action:"post"| "messages")` reads/writes them; the settings sidecar exposes `GET /api/board` (now also returns `messages[]` with `repoRoot` + `counts.messages`) and `POST /api/board/message` (`{ repoRoot?, cwd?, from?, to?, kind?, text }` → `{ ok, message, board }`).
- **Native-hook incremental delivery**: `collectBoardDeltas` / `commitBoardDeltas` turn unread messages addressed to one endpoint plus newly added/changed/released active claims and new `revertAlerts` into a compact `<commander_board_delta>` block (no delta → no output, no writes). Antigravity's `plugin/scripts/inbox-hook.mjs` injects it on Stop/PreInvocation/PostInvocation and marks `"commander"` read only after stdout succeeds. The DSH bridge registers a real `agent/pre-step` hook (plus post-commit `session/event`) that appends a synthetic user message and commits after the message is durably committed. OpenCode gets the board via `OPENCODE_CONFIG_CONTENT` `instructions` (`.commander/board.md` + an unread delta file outside the repo) and commits read-state when the run exits 0. `gemini-web` / `doubao` (and `codex`) receive the compact unread summary in the `worker_send` prompt, marked read after a successful send; `gemini-web` stays single-line with no bare newlines.

## Compact Output & One-Step Shortcuts (v1.5.0)

- MCP tool text is compact single-line JSON by default and `compactValue` strips `null` / `undefined` / `""` / empty arrays while keeping meaningful falsy values (`false`, `0`). Pass `verbose: true` to a tool to keep full detail (catalog descriptions, all `sessionIds`, conversation `href`s, web diagnostic fields, 4000-char tails). Default tails (`stdoutTail` / `lastResponseTail`) are capped at 1200 chars.
- `worker_send(worker, prompt, workspace)` works for both `deepseek` and `doubao`: pass an existing workspace name (case-insensitive), an id, or a local folder path. Match order is id → title → normalized path; a local path that is not registered yet is created and entered automatically. Legacy `workspaceId` / `workspacePath` / `workspaceTitle` remain supported.
- `deepseek`: `model: "provider/model"` (e.g. `"opencode-go/deepseek-v4.1-flash"`) splits into provider + model when `provider` is omitted, in both `worker_send` and `dsh_control` (`set_model` / `create_session`).
- `deepseek`: new sessions default to **full permissions** (`permission: "danger-full-access"` — sandbox off + approval never), configurable with `DSH_DEFAULT_PERMISSION` or per-call `permission` (`read-only` / `workspace-write` / `auto` / `default` to keep DSH's default). Continuing an existing `sessionId` only changes permission when `permission` is explicitly passed. `dsh_control permission_get/permission_set` queries/changes the active session; on an older running bridge without `/permission` (HTTP 404) the adapter automatically falls back to `/send` with `/permission [preset]`.
- `doubao`: `worker_send` defaults to opening a fresh task conversation (`create_office_task_button`) instead of injecting into the user's open chat; `chatMode: "chat"` uses `create_conversation_button`. Use `sessionId` to continue an existing conversation, `workspaceId`/`workspace` to send a new task inside a project (the project homepage editor is bound to its folder and sending creates a new session in that project). `doubao_control action:"inspect"` returns the compact current page snapshot `{ url, title, sessionId, workspaceId, state, textboxReady, workspaceCount, recentCount }`.
- `opencode`: `worker_send(worker:"opencode", ...)` returns a compact job handle (`jobId` `opencode_N`, `state: "running"`) and can be followed immediately by `worker_status` / `worker_wait`; `opencode_control` is compact by default with `verbose:true` / `limit` (see the OpenCode section below).
- `worker_list` omits the routing table, duties, and verbose capability notes unless unavailable or `verbose:true`. `dsh_control workspaces/models/commands` and `doubao_control workspaces/conversations` are compact by default and support `verbose` / `limit`.

## Unified Config Center & API Micro-Proxy (v1.6.0)

All runtime defaults live in one zero-dependency JSON config (`~/.gemini/antigravity-commander/config.json`, override `AGENT_COMMANDER_CONFIG`), edited atomically with a lock + temp-file rename and hot-reloaded via `mtime` cache (`loadConfig()` picks up changes on the next call). Config path priority: `AGENT_COMMANDER_CONFIG` (when set) → `~/.gemini/antigravity-commander/config.json` → built-in defaults:

- `adapters/commander-config.mjs` — `DEFAULT_CONFIG`, `resolveConfigPath`, `loadConfig`, `saveConfig` (deep merge + validation; an empty `api.apiKey` keeps the stored key unless `clearApiKey: true`), `maskConfig` (never exposes plaintext `apiKey`; returns `apiKeyMasked`, `hasApiKey`, `keySource: "config"|"env"|"none"`), `resolveApiKey` (stored key → `cfg.api.apiKeyEnv` → `OPENCODE_API_KEY`).
- `adapters/api-worker.mjs` — `createApiWorker({ loadConfig, fetchImpl, execFileImpl })` with `run` (`scout`/`judge`/`reviewer`/`ask`), `testConnection(override)`, `describe()`. Path traversal outside `cwd` is blocked, files/diffs are bounded (`maxOutputChars`, `maxDiffChars`), non-git dirs degrade safely, and API keys are scrubbed from all errors/results.
- Hot config linkage: `deepseek` new-session default permission (`args.permission` → `DSH_DEFAULT_PERMISSION` → `cfg.workers.deepseek.defaultPermission` → `danger-full-access`) and default cwd; `doubao` `defaultNewChat` / `defaultChatMode` / `cdpPort` / `autoLaunch` (explicit args and env still win); `opencode` `workers.opencode.*` and `policy.workers.opencode.*` (see below); `compact.mjs` / `server.mjs` `compactDefault`, `tailLimit`, `verboseTailLimit`; wake `wakeDelayMs`, `forceWakeAfterMs`, `wake.enabled`; Gemini `workers.geminiWeb.filterPermissionWake` / `singleLineHint` / `autoContinueOnToolLimit` / `maxToolLimitContinues` / `judgeBeforeContinue`.
- `worker_list` now includes a masked `apiAgent` brief status (`available/configured/apiEnabled/keySource/provider/model/enabledRoles`) next to `workers`.

Environment: `OPENCODE_GO_API_KEY` (preferred), `OPENCODE_API_KEY` (fallback). Keys are never printed or returned in tool output/errors.

### OpenCode CLI Worker (`opencode`, `cli-exec`)

`opencode` 是接入 OpenCode CLI 1.19.6 的 `cli-exec` worker，定位为**轻量本地全能 Agent：多跳侦察、小改验证、本地代码分析**。它沿用现有 CLI worker 的后台 job 模型：派活返回 `jobId`，`worker_status` / `worker_wait` 查看，完工后进入自动唤醒链路。

**探测、隔离与 Windows 启动**

- 二进制探测顺序：`OPENCODE_BIN` 环境变量 → 配置 `workers.opencode.bin` → `PATH` 中的 `opencode` → Windows 兜底 `D:\Tools\opencode\opencode.cmd`。
- 默认模型：`opencode-go/deepseek-v4.1-flash`（简称 ds flash）。
- 子进程默认保留环境变量 `OPENCODE_DISABLE_MODELS_FETCH=1`、`OPENCODE_DISABLE_AUTOUPDATE=1`；调用方显式覆盖时以覆盖值为准。
- stdin 始终隔离（`stdio: ["ignore","pipe","pipe"]`），避免子进程等待 stdin 挂起。
- Windows 下启动 `.cmd` shim 时，优先静态解析 shim，直接拉起底层 `opencode.exe` 并复刻 shim 的 `set` 环境（避免 `cmd.exe` 对 `%`、`^`、`"` 的转义错位/注入）；解析失败才回退 `cmd.exe /d /s /c` 兜底。

**配置默认值**（配置路径优先级：`AGENT_COMMANDER_CONFIG` → `~/.gemini/antigravity-commander/config.json`）

```json
{
  "workers": {
    "opencode": {
      "bin": "",
      "defaultModel": "opencode-go/deepseek-v4.1-flash",
      "defaultFormat": "json",
      "defaultAgent": "",
      "timeoutMs": 1800000,
      "idleTimeoutMs": 300000,
      "maxTimeoutMs": 3600000
    }
  },
  "policy": {
    "workers": {
      "opencode": {
        "enabled": true,
        "role": "",
        "promptPrefix": "",
        "promptSuffix": ""
      }
    }
  }
}
```

| 配置项 | 默认值 | 含义 |
| --- | --- | --- |
| `workers.opencode.bin` | `""` | 显式指定 OpenCode 二进制/shim 路径；留空走探测顺序（`OPENCODE_BIN` → 本项 → `PATH` → Windows 兜底）。 |
| `workers.opencode.defaultModel` | `"opencode-go/deepseek-v4.1-flash"` | 未传 `model` / `provider` 时的默认模型。 |
| `workers.opencode.defaultFormat` | `"json"` | 默认输出格式（`--format json`）；调用级 `format: "raw"` / `"default"` 可切到 `--format default` 原始文本模式。 |
| `workers.opencode.defaultAgent` | `""` | 未传 `agent` / `agentPreset` 时的默认 `--agent`（如 `build`、`plan` 或自定义 agent）；留空用 CLI 默认。 |
| `workers.opencode.timeoutMs` | `1800000` | 初始超时毫秒数（30 分钟）；到点若仍有进展则按 `idleTimeoutMs` 顺延宽限窗口，仅卡死或到硬上限才杀进程树并标 `timeout`。 |
| `workers.opencode.idleTimeoutMs` | `300000` | 无任何输出进展超过该毫秒数判定卡死（`timeoutReason:"stalled_no_progress"`）。 |
| `workers.opencode.maxTimeoutMs` | `3600000` | 从任务开始的硬上限毫秒数（60 分钟），到点必杀（`timeoutReason:"hard_ceiling_reached"`）。 |
| `policy.workers.opencode.enabled` | `true` | 是否允许向 `opencode` 派活。 |
| `policy.workers.opencode.role` | `""` | 可选的角色覆盖；留空使用内置专长标签。 |
| `policy.workers.opencode.promptPrefix` | `""` | 每次发送给 opencode 的 prompt 前缀（留空不添加）。 |
| `policy.workers.opencode.promptSuffix` | `""` | 每次发送给 opencode 的 prompt 后缀（留空不添加）。 |

**`worker_send(worker:"opencode")` 参数**

| 参数 | 说明 |
| --- | --- |
| `prompt` | 必填，任务提示词。CLI 的所有选项通过 `--` 与 prompt 分隔。 |
| `cwd` / `workspace` / `workspacePath` | 工作目录（别名，任选其一）。 |
| `model` | `"provider/model"` 简写，或分别传 `provider` + `model`；默认 `opencode-go/deepseek-v4.1-flash`。 |
| `reasoningEffort` / `variant` | 传给 CLI `--variant`。 |
| `agent` / `agentPreset` | 传给 CLI `--agent`，如 `build`、`plan` 或自定义 agent。 |
| `sessionId` | 续聊已有会话，传给 CLI `--session`。 |
| `continueLast` | 继续上一次会话，传给 CLI `--continue`。 |
| `fork` | 传给 CLI `--fork`；需配合 `sessionId` 或 `continueLast`，单独传 `fork:true` 时自动补 `--continue`。 |
| `title` | 会话标题，传给 CLI `--title`。 |
| `files` | 字符串数组，每一项生成一个 `--file`。 |
| `format` | 默认 `"json"` → `--format json`；`"raw"` / `"default"` → `--format default`，走原始文本模式。 |
| `timeoutMs` | 初始截止时间，默认 `1800000`（30 分钟）。到点若近期仍有 stdout/stderr 进展（`< idleTimeoutMs`）且未超过 `maxTimeoutMs`，自动顺延宽限窗口（`timeoutExtensions += 1`）绝不中断；仅在真正无进展超过 `idleTimeoutMs`（`timeoutReason:"stalled_no_progress"`）或达到硬上限 `maxTimeoutMs`（`timeoutReason:"hard_ceiling_reached"`）时杀进程树并把 job 标为 `timeout`。 |
| `idleTimeoutMs` | 可选，默认 `300000`（5 分钟）；无任何输出进展超过该值才判定卡死。 |
| `maxTimeoutMs` | 可选，默认 `3600000`（60 分钟）；从任务开始的硬上限，到点必杀。 |
| `thinking` | 可选，`thinking:true` → `--thinking`。 |
| 通用控制参数 | `dryRun`、`goal`、`noWake`、`conversationId`、`verbose`（由适配器 / 唤醒层处理）。 |

调用示例：

```json
{
  "worker": "opencode",
  "prompt": "梳理 project-routing 的入口和调用链，给出 file:line 坐标，不要改文件",
  "cwd": "D:\\work\\project",
  "goal": "定位路由入口与调用链",
  "timeoutMs": 1800000
}
```

```json
{
  "worker": "opencode",
  "prompt": "按上面的结论只改这一处，并运行相关测试验证",
  "workspace": "D:\\work\\project",
  "provider": "opencode-go",
  "model": "deepseek-v4.1-flash",
  "agent": "build",
  "sessionId": "ses_xxx",
  "files": ["src/routes.mjs", "test/routes.test.mjs"],
  "format": "json"
}
```

```json
{
  "worker": "opencode",
  "prompt": "继续完成上一步尚未完成的部分",
  "continueLast": true,
  "format": "raw",
  "thinking": true,
  "verbose": true
}
```

**返回、状态与唤醒**

- `worker_send(worker:"opencode")` 返回 `jobId`（形如 `opencode_N`）、`state: "running"`，紧接着即可 `worker_status` / `worker_wait`。
- 完工自动唤醒（commander-wake）按 `jobId` 轮询直到 `state` 离开 `running`；`worker_wait` 原生支持 opencode job。
- `worker_status` 对 opencode 给出：`sessionId`、`state`（`running`/`idle`/`error`/`timeout`/`aborted`）、`reply` / `lastReply.text`（最终回复文本）、`usage`（tokens 汇总：`input`/`output`/`reasoning`/`cacheRead`/`cacheWrite`/`total`）、`cost`、`tools`（工具调用摘要）、`stdoutTail`、`stderrTail`、`exitCode` 等。

**`opencode_control` actions**

对齐 `dsh_control` / `doubao_control`：默认精简输出，支持 `verbose:true`、`limit`。

| action | 调用示例 | 行为 / 返回 |
| --- | --- | --- |
| `health` | `{"action":"health"}` | 版本、二进制、默认模型、可用性、运行中的 job 数。 |
| `models` | `{"action":"models","provider":"opencode-go","limit":20}` | 执行 `opencode models`；可按 `provider` 过滤，`limit` 默认 50。 |
| `agents` | `{"action":"agents","limit":30}` | 执行 `opencode agent list` → `[{name, mode:"primary" / "subagent"}]`；`limit` 默认 30。 |
| `sessions` | `{"action":"sessions","limit":10}` | 执行 `opencode session list --format json -n N`；`limit` 默认 10；字段 `id`/`title`/`updated`/`created`/`directory`。 |
| `session_export`（别名 `inspect_session`） | `{"action":"session_export","sessionId":"ses_xxx"}` | 需 `sessionId`；执行 `opencode export <id>`，精简返回 session 摘要 + `messageCount` + `lastReply`；`verbose:true` 返回完整 export。 |
| `abort` | `{"action":"abort","jobId":"opencode_1"}` 或 `{"action":"abort","sessionId":"ses_xxx"}` | 按 `jobId` 或 `sessionId` 中止本 adapter 进程内运行中的后台 opencode job；没有对应运行中 job 时返回 `ok:false` + `reason`。 |

### Gemini Web `tool_limit` Auto-Continue (v1.6.3)

- Off by default (`workers.geminiWeb.autoContinueOnToolLimit: false`) to avoid clashing with `gemini-quota-hud`; enable it in the settings page or config. `maxToolLimitContinues` is an integer `1..10` (default `3`); `judgeBeforeContinue` defaults to `true`.
- Hard-signal only: auto-continue runs only for `gemini-web` snapshots with `state === "tool_limit"` (or `hasToolLimit === true`), never for a normal `idle` reply even if it contains 「要不要…」/「是否需要我…」.
- Persists `toolLimitContinues` / `lastToolLimitTail` in `jobs.json`. Reaching `maxToolLimitContinues` or repeating a highly similar `tool_limit` tail stops immediately and wakes the Commander with a `[tool_limit: aborted]` summary.
- With `judgeBeforeContinue: true` and API configured/judge enabled, `continue_check` compares the interrupted output against the original `goal` using hardcoded rules (finished → `DONE`; still unfinished due to tool limit → `CONTINUE`; stuck loop → `ABORT`; parse/timeout fails open to `ABORT`). Only `CONTINUE` sends the single-line prompt `请仅继续完成原任务中尚未完成的部分，不要重复已完成内容，也不要扩展任何未要求的新功能或优化。` directly to the original Gemini tab (bypasses dispatch policy), increments the counter, refreshes the baseline, and re-arms monitoring without waking the Commander early.

### 专用 Chrome（9333）+ Rust `gemini-bridge.exe`

`gemini-web` 默认优先连接一台**专用轻量 Chrome**（CDP 端口 `9333`、独立 profile，当前真机上已在跑），并通过 Rust 单文件版 `gemini-bridge` 获得原生的**中途插话**能力：不抢窗口焦点、不占标签页租约、会话正在 `running` 时也能插入。关闭或不可达时返回清晰错误（不会再回退用户主浏览器）。

默认 CLI 是 **`gemini-bridge-rs` 的 release 单文件 `.exe`**（`D:\Gemini work\gemini-bridge-rs\target\release\gemini-bridge.exe`）：`.exe` 由适配器**直接 `execFile`**，不经 `cmd.exe`，所有 flag 与 prompt 都以原始 argv 逐个送达；旧的 Python Fork（`gemini-bridge-cli.cmd`）仍作为**回退**支持，配置里把 `bridgeCliPath` 指回去即可。

**配置（`workers.geminiWeb`）**

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `bridgeCliPath` | `D:\Gemini work\gemini-bridge-rs\target\release\gemini-bridge.exe` | CLI 路径；`.exe` 直连执行，`.cmd` / `.bat` 走 `cmd.exe` 回退。可留空，留空表示不使用 CLI（`steer` 与冷启动会以 `bridge_cli_missing` 失败）。 |
| `dedicatedChrome.enabled` | `true` | 是否优先连专用轻量 Chrome；`false` 时端点解析与旧版完全一致。 |
| `dedicatedChrome.port` | `9333` | 专用 Chrome 的 CDP 端口，合法范围 `1..65535`。 |
| `dedicatedChrome.profile` | `D:\Tools\gemini-chrome-profile` | 专用 profile 目录，与主 Chrome 隔离，互不影响登录态。 |
| `dedicatedChrome.visible` | `false` | 冷启动时是否显示窗口；默认离屏，不打断当前前台工作。 |
| `dedicatedChrome.autoLaunch` | `true` | 未检测到专用 Chrome 时是否按需冷启动。 |

只列新增键，`workers.geminiWeb` 既有键（`filterPermissionWake`、`autoContinueOnToolLimit` 等）保持原样：

```json
{
  "workers": {
    "geminiWeb": {
      "bridgeCliPath": "D:\\Gemini work\\gemini-bridge-rs\\target\\release\\gemini-bridge.exe",
      "dedicatedChrome": {
        "enabled": true,
        "port": 9333,
        "profile": "D:\\Tools\\gemini-chrome-profile",
        "visible": false,
        "autoLaunch": true
      }
    }
  }
}
```

向后兼容：缺少这些键的旧配置文件照常加载并自动获得上面的默认值；显式写错则在严格模式下抛 `Invalid config at workers.geminiWeb.dedicatedChrome.<key>: ...`，宽松模式回落默认值。`saveConfig()` 会原样往返保存新键（`adapters/commander-config.mjs` 与 `plugin/lib/commander-config.mjs` 保持字节一致）。

环境变量覆盖（优先于配置文件，非法/空值自动忽略并回落配置）：

| 环境变量 | 覆盖项 | 取值 |
| --- | --- | --- |
| `GEMINI_BRIDGE_CLI_BIN` | `bridgeCliPath` | CLI 绝对路径 |
| `GEMINI_DEDICATED_CHROME_PORT` | `dedicatedChrome.port` | 端口号 |
| `GEMINI_DEDICATED_CHROME_ENABLED` | `dedicatedChrome.enabled` | 真值字符串 `1` / `true` / `yes` / `on` |

**CDP 端点优先级**

1. `GEMINI_CHROME_CDP_URL` / `CHROME_WS_URL` —— 显式覆盖入口（`http(s)://` 基址或 `ws(s)://` 调试地址）。
2. 专用 Chrome —— `dedicatedChrome.enabled` 为真且 `GET http://127.0.0.1:<port>/json/version` 探测成功时，用它的 `webSocketDebuggerUrl`（探测约 1.5s 超时，从不抛错）；不可达时返回清晰错误（可按需调用 `gemini-bridge-rs` 专用 launcher 拉起 9333）。
3. 已彻底移除主浏览器回退 —— 不读取 `DevToolsActivePort` / `CHROME_DEVTOOLS_ACTIVE_PORT`，绝不连接用户主浏览器的 `9222`。

解析是惰性异步的（在 `CdpClient.ensureConnected` 的 `await` 里完成），不增加启动开销；`dedicatedChrome.enabled: false` 且未设置显式覆盖时直接给出清晰错误。`describe()` 附带 `bridgeCliPath` 与 `dedicatedChrome`（`enabled` / `port` / `profile`，探测可用时再加 `ready`）。

**冷启动：什么时候会拉起浏览器**

- **会启动**：`worker_send` 向 `gemini-web` 派活（显式派活允许冷启动）；`worker_status` / `gemini_list_tabs` 显式传 `autoLaunchChrome: true`（或 `ensureChrome: true`）。
- **不会启动**：只读的 `worker_list`；未显式要求冷启动的 `worker_status` / `gemini_list_tabs`（默认只探测）；任何 `dryRun: true` 调用；以及配置了 `dedicatedChrome.autoLaunch: false` 时（只复用已在跑的实例）。
- **跨进程互斥**：冷启动在 `withOperationLock("gemini-dedicated-chrome-launch")` 下执行，并发的多个调用只有一个真正拉起浏览器，其余等锁后复用同一实例，不会开出一堆窗口。
- **启动命令**：`gemini-bridge.exe --json launch-chrome --port <port> --profile <profile> [--visible]`。Windows 下 `.exe` **直接 `execFile`**（不经 `cmd.exe`、不开 `windowsVerbatimArguments`），带空格的 profile 目录作为**一个原始 argv 元素**送达；`.cmd` 回退才经 `cmd.exe /d /s /c`。两条路径都用 `stdio: ["ignore","pipe","pipe"]`，非 Windows 直接跳过冷启动并回报 `unsupported_platform`。
- **不会因 stdout 句柄继承挂死**：Rust 版 `launch-chrome` 用 `DETACHED_PROCESS | CREATE_BREAKAWAY_FROM_JOB` + `Stdio::null()` 起 Chrome，不会把我们的 stdout 管道写端留给浏览器；同时适配器走直接 `execFile`（不经 `cmd.exe`，因此浏览器也不在 shell 的 job 里），`launch-chrome --json` 会正常返回而不是等浏览器退出。`timeout`（默认 25s）仍作为兜底，超时回报 `launch_timeout`。
- **输出解析**：启动后解析 `launch-chrome --json` 的 `{ok, launched, running, pid, port, profile, cdp, nativeHost, extension}`；`ok:false`（即使退出码为 0）按 `launch_failed` 处理并透传 `error`，成功时把 `pid` / `running` / `nativeHost` / `extension` 一并返回。
- **就绪等待**：启动后轮询 `/json/version` 直到 CDP 可用，约 **15s** 超时（`timeoutMs: 15000`、`pollMs: 400`，失败返回结构化结果而不抛错）。失败原因：`bridge_cli_missing` / `bridge_cli_not_callable` / `launch_failed` / `launch_timeout`。

**原生中途插话（`mode: "steer"`）**

`worker_send` 对 `gemini-web` 支持 `mode: "steer"`：直接走 Fork CLI 的 `steer` 子命令插话，**不依赖窗口焦点、不占用标签页租约、会话正在 `running` 时也能插入**（因此 `state === "running"` 不再是拒绝理由）。

```json
{
  "worker": "gemini-web",
  "mode": "steer",
  "prompt": "先停一下：把登录页的表单校验补上，再继续原来的任务。",
  "sessionId": "1909592618"
}
```

等价 CLI：`gemini-bridge.exe --json steer "<text>" --session-path <sessionPath>`。其中 `sessionPath` 按以下顺序解析：

1. 显式传 `sessionPath` 优先，例如 `"sessionPath": "/u/1/app"`；
2. 只传 `sessionId` 时，先把它当作 bridge 的 `tabId` 去 `gemini-bridge.exe --json tabs` 查真实 `sessionPath`（真机：`sessionId: "1909592618"` → `/u/1/app`），查不到再回落 `/app/<sessionId>`；
3. 两者都不传则完全不带该 flag。

`cid` / `scope` 是 **Python Fork 的额外 flag**，Rust 版只按 `--session-path` 绑定会话。传了 `cid` / `scope` 而 CLI 报 `unexpected argument` 时，适配器会**自动去掉这两个 flag 重试一次**，成功结果带 `droppedForkFlags: true`，不会因为一个可选参数把一次可用的插话判死。

映射关系可以直接看：`gemini_list_tabs` / `listTabs` 的返回项带 `sessionPath` 与 `bridgeTabId`（best-effort，CLI 缺失时两者为 `null`），因此能直接对上 `1909592618` ↔ `/u/1/app`，不必手抄。

成功返回：

```json
{
  "worker": "gemini-web",
  "ok": true,
  "sent": true,
  "steered": true,
  "mode": "steer",
  "sessionId": "1909592618",
  "sessionPath": "/u/1/app",
  "exitCode": 0
}
```

失败时返回 `ok: false, sent: false, steered: false` 并带 `reason`（从不抛错）：

| `reason` | 含义 |
| --- | --- |
| `empty_prompt` | `prompt` 为空 |
| `bridge_cli_missing` | `bridgeCliPath` 指向的 Fork CLI 不存在 |
| `steer_cli_failed` | CLI 以非 0 退出 |
| `steer_timeout` | 超时未完成 |

steer 不触发唤醒（返回 `wake: { armed: false, reason: "steer_does_not_arm_wake" }`），也不做策略改写、不注入黑板、不注册 board 任务、不取租约、不刷 `worker.status` 基线；`gemini_send` 别名同样支持 `mode: "steer"`。

**文本透传（三条路径，按优先级）**：

1. **原生 `.exe`（默认）**：直接 `execFile("…\gemini-bridge.exe", ["--json","steer",prompt,"--session-path",…])`。prompt 是**一个原始 argv 元素**，引号、`%`、`&|^<>`、**换行**都按字节原样送达，不经任何 shell。
2. **Python Fork 的 `.cmd` + 可解析解释器**：`.cmd` 只是把 `%*` 转发给 `backend\.venv\Scripts\python.exe -m gemini_bridge.ctrl_cli`（回退 `%GEMINI_BRIDGE_PYTHON%` / `py -3` / `python`）；解析到具体解释器时同样**不走 cmd.exe**，直接 `execFile` 并补 `PYTHONPATH=<cli 目录>\backend`。
3. **`cmd.exe /d /s /c` 回退**：只在 `.cmd` 解析不到解释器或显式 `preferShell: true` 时使用（该路径会把换行折成空格并转义引号）。

**真机验证（只读）**：专用 Chrome 已在跑时，`GET http://127.0.0.1:9333/json/list` 能看到 `https://gemini.google.com/u/1/app` 页面，`gemini-bridge.exe --json launch-chrome --status` 报 `running:true, port:9333`（`record` 里含 pid / profile / chrome / startedAt / visible）；`gemini-bridge.exe --json tabs` 返回 `{ tabs: [{ tabId, url, sessionPath, busy, connected, seen }], waitedMs }`。

### Doubao Multi-View In-Page Concurrency

Several Doubao chat surfaces can live inside one desktop client (CDP exposes each as its own page target, e.g. `chrome://doubao-launcher/chat?viewId=101`). Doubao dispatch is leased **per view**, mirroring the `gemini-web` multi-tab lease model, so one supervisor can run two Doubao jobs in parallel without them overwriting each other.

- **Discovery** (`adapters/doubao.mjs`): every chat-like page target is a candidate. A launcher page that actually hosts a chat surface (`/chat`, `?viewId=…`) is kept; background/preheat/drive-iframe/devtools pages stay excluded. Each candidate is probed read-only with `scripts/check_doubao_status.js`, so `doubao_control(action:"tabs"|"views")` returns `{ count, healthyCount, leasedCount, views: [{ targetId, viewId, url, title, state, editorEditable, textboxReady, sessionId, leased, healthy, healthReason? }], tabs: <same> }`.
- **Fake views are skipped**: a canvas-only guidance page reports `editorEditable:false` / `textboxReady:false`; the picker treats it as unhealthy (`healthReason:"editor_not_editable"` / `"textbox_missing"`) and never dispatches into it.
- **Per-view leases**: `doubao:target:<targetId>` (primary) plus `doubao:session:<sessionId>` (secondary pin) — the same dual-key shape as `gemini-web:tab:` + `gemini-web:chat:`. `worker_send(worker:"doubao", …)` without `targetId`/`sessionId` picks the next **healthy, unleased** view, counting the caller's own running jobs as busy; `send()` also claims the per-view lease *before* touching the DOM, so two dispatches fired at the same instant can never land on the same view.
- **Precise continuation**: `sessionId` routes to the view currently showing that conversation (`{ ok:false, reason:"session_not_open" }` if no view does), `targetId` routes to that exact view.
- **All views busy**: returns a structured `{ ok:false, reason:"no_free_doubao_view", busy:true, views:[…], error }` — a running view is never hijacked. Opt-in `autoOpenView:true` (with optional `openViewUrl`, default `doubao://doubao-launcher/chat`) tries CDP `Target.createTarget`, verifies the new view probes healthy, otherwise closes it and degrades back to `no_free_doubao_view` with `autoOpenView:{ attempted:true, ok:false, error }`.
- **`autoOpenView` safety posture**: off by default and never used unless the caller passes `autoOpenView:true`. It is not exercised against a live Doubao client by this integration (the live verification performed here is read-only), so it is treated as an *unverified convenience*: `Target.createTarget` failure, a target that never becomes editable (`openViewTimeoutMs`, default 8 s), or a probe failure all end in `Target.closeTarget` + the same `no_free_doubao_view` result, and no prompt is typed into a half-initialised view. Set env `DOUBAO_AUTO_OPEN_VIEW=0` to hard-disable view creation for the whole process even if a caller asks for it (`autoOpenView:{ attempted:false, error:"auto_open_view_disabled_by_env" }`). Tests cover all four paths (create fails / created but not editable / created and healthy / env kill switch).
- **Per-view locks**: DOM work is serialized by `doubao-view:<targetId>` (`viewOperationLockName` in `adapters/commander-leases.mjs`) instead of the old global `doubao-ui` lock, so View A dispatch and View B status probing never block each other. Only CDP launch/restart keeps the global `doubao-cdp-launch` lock. A wake poll that cannot get the lock in 2.5 s degrades to a lock-free read instead of failing.
- **Independent completion wake**: `worker_send` returns `targetId` (plus `viewId`), the monitor is armed on that exact `targetId` + `sessionId`, and a poll whose snapshot reports a different view/session is ignored (`isForeignTargetSnapshot` / `isForeignSessionSnapshot`) rather than treated as this job finishing. Each job finalizes on its own view and releases its lease for immediate reuse.

**Verifying multi-view concurrency**

The lease/lock/picker paths are exercised in `npm test` with real lease files and real operation locks (`test/doubao.test.mjs`: "one supervisor's two jobs split across View1/View2 without stealing", "all healthy views leased elsewhere returns no_free_doubao_view and sends nothing", "dispatch locks are per view"; `test/commander-leases.test.mjs`: per-view lock concurrency maxActive 2 vs 1; `test/antigravity-wake.test.mjs`: two jobs finalizing independently plus the target-mismatch guard; `test/server.test.mjs`: dual lease keys + two independent arm bindings).

On a live client, multi-*healthy*-view dispatch needs at least two editable chat surfaces open. Read-only check (never sends a message):

```powershell
node -e "import('./adapters/doubao.mjs').then(async (m) => { const a = m.createDoubaoAdapter(require('node:path').join(process.cwd(),'scripts'), {}); const r = await a.control({ action: 'views' }); console.log(JSON.stringify({ count: r.count, healthyCount: r.healthyCount, leasedCount: r.leasedCount, views: r.views }, null, 1)); })"
```

Open a second Doubao chat view (another launcher/chat surface — `viewId=102` in the current client family), re-run the snippet until `healthyCount >= 2`, then two `worker_send(worker:"doubao", …)` calls land on different `targetId`s with independent wake notifications. If only one view is open, `no_free_doubao_view` is the documented outcome once that one is leased — this is the same prerequisite `gemini-web` needs for two concurrent tabs.

### Settings Sidecar (`plugin/sidecars/commander_settings/`)

Antigravity native plugin settings page backend (`sidecar.json` + `main.mjs`, HTML in `web/index.html`):

- `GET /`, `GET /index.html` → `web/index.html`; `GET /api/config` → masked config + `configPath` + `envStatus { envName, hasEnvKey }`; `POST /api/config` (`{ config, clearApiKey? }`) → saved masked config + `savedAt`; `POST /api/test-api` → `apiWorker.testConnection(...)`; `GET /api/status` → concurrent ≤1200ms probes for DSH bridge (`127.0.0.1:8788/health` + `/workspaces`), Doubao CDP, dedicated Gemini Chrome (`127.0.0.1:9333/json/version`), and API status (`version: "1.6.3"`). The card 03 Gemini Web section exposes the 3 auto-continue controls with the same deep/light theme, narrow-screen layout, dirty detection, reset and save behavior.
- Managed mode (`ANTIGRAVITY_SIDECAR_WEB_PORT` set): dynamic `import('sidecar_sdk')` + `new SidecarApp()` (`app.page` / `app.api` / `app.run`). Standalone dev mode: `npm run settings` (`--dev`, defaults to `127.0.0.1:4789`).

## Zero-Reminder Commander Mode

Two layers make delegation the default without repeating yourself every session:

1. **Server instructions** — `initialize` returns MCP `instructions` (`INSTRUCTIONS` in `server.mjs`). Antigravity caches it as `<app-data-dir>/mcp/agent-commander/instructions.md`; tool descriptions also tell the Commander to call `worker_list` first and dispatch by default.
2. **Always-on Antigravity rule** — copy the bundled rule so it is injected into the system prompt on every turn (works even if the agent never opens `instructions.md`):

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.gemini\config\rules" | Out-Null
Copy-Item ".\rules\agent-commander.md" "$env:USERPROFILE\.gemini\config\rules\agent-commander.md"
```

After upgrading the server, restart Antigravity or use `/mcp` → Restart on `agent-commander` so the new tool list and instructions are picked up.

## Auto-Wake on Completion (no alarms)

When the Commander runs inside the Antigravity App (反重力), `worker_send` arms a completion monitor in this server and returns `wake: { armed, conversationId, reason }`. On completion the server writes one event to the shared inbox (`~/.gemini/antigravity-commander/inbox.json`); two channels deliver that same event and share delivered/consumed state so it is injected exactly once:

- **Which conversation** — taken from the `conversationId` argument, else `ANTIGRAVITY_CONVERSATION_ID`, else auto-detected as the currently `RUN_STATE_RUNNING` conversation via the local Antigravity language server (`ConversationService.ListConversations`). During an MCP tool call that RUNNING conversation is the Commander's own.
- **How completion is detected** — CLI workers (`deepseek`, `codex`, `opencode`) are polled until their job leaves `running` (commander-wake polls the `jobId`, e.g. `opencode_N`, until `state` is no longer `running`); web/desktop workers (`gemini-web`, `doubao`) are polled with a pre-send baseline (`responseCount` / `lastResponseTail`) plus `running` → not-running detection.
- **Channel 1 — plugin hook injection (in-context, primary)** — see the Antigravity Plugin section below. Pending notices are injected straight into the agent context as `injectSteps.systemMessage` (`PreInvocation` / `PostInvocation`, with `force_continue`) or as a `Stop` → `decision: "continue"` system message. Hook delivery marks the event `deliveredAt`.
- **Channel 2 — idle wake pump** — after a 4s delay the pump checks the conversation run state. If it is `RUN_IDLE` (the turn already ended, hooks will not run), it calls Antigravity's own `agentapi send-message --title=... <conversationId> <notice>`, starting a new turn in that same conversation. While the conversation is `RUNNING` the pump waits (the hook should pick the event up); after 90s it falls back to sending anyway. Each successful send marks the event delivered (`agentapi-wake`).
- **No duplicate wake** — if you already consumed the finished result via `worker_wait` or `worker_status`, the inbox event is marked `consumedAt`, the pump is cancelled, and hooks skip it. Hook delivery also suppresses the pump.
- **Degrades safely** — when the server is not spawned by Antigravity or the language server cannot be found, `wake.armed` is `false` (see `reason`) and the Commander falls back to `worker_wait` / `worker_status` polling.

Transport discovery: inherited `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN`, else live `~/.gemini/antigravity{,-ide}/daemon/hub_*.json` descriptors (prefers the hub whose `pid` is this process's parent). The launcher is `ANTIGRAVITY_AGENTAPI_EXE`, else the exe referenced by `~/.gemini/antigravity/bin/agentapi.bat`.

## Antigravity Plugin (`plugin/`)

A complete local Antigravity plugin bundle following the official `plugin.json` / `hooks.json` layout (the Antigravity CLI is not installed on this machine, so `agy plugin validate` was not run; the hook script itself is covered by the pipeline tests):

```powershell
node scripts/install-antigravity-plugin.mjs
```

The installer copies `adapters/commander-inbox.mjs` into `plugin/lib/commander-inbox.mjs` (so the hook is self-contained) and copies `plugin/` to `~/.gemini/config/plugins/agent-commander/`. Restart Antigravity or start a new conversation afterwards.

- `plugin/plugin.json` — manifest (`agent-commander`, v1.6.3, suggested prompts).
- `plugin/mcp_config.json` — bundles the stdio MCP server (`D:\Gemini work\agent-commander-mcp\server.mjs`; edit the path on another machine).
- `plugin/rules/AGENTS.md` — always-on rule with the specialty routing hard gate / anti-cross-role iron rules + 3-question pre-dispatch self-check and completion-notice workflow.
- `plugin/hooks.json` + `plugin/scripts/inbox-hook.mjs` — `PreInvocation` / `PostInvocation` / `Stop` hooks that drain `~/.gemini/antigravity-commander/inbox.json` for their `conversationId` and inject pending notices directly into the context (`injectSteps.systemMessage` / `Stop` continue). Events are marked `deliveredAt` atomically so each notice is injected once; errors fail open with `{}`.
- `plugin/skills/commander-delegate/SKILL.md` — on-demand delegation SOP.
- `plugin/sidecars/commander_settings/` — native Antigravity settings page sidecar backend (`sidecar.json`, `main.mjs`, `web/index.html`) with `/api/config`, `/api/test-api`, `/api/status`.

The installer syncs `adapters/commander-inbox.mjs`, `adapters/commander-config.mjs`, and `adapters/api-worker.mjs` into `plugin/lib/`, then recursively copies the entire `plugin/` folder (including `sidecars/`) to `~/.gemini/config/plugins/agent-commander/`, so the installed plugin is fully self-contained (`sidecars/commander_settings/main.mjs` imports `../../lib/commander-config.mjs` and `../../lib/api-worker.mjs`). The inbox/config files are guarded by lock files and atomic renames; `AGENT_COMMANDER_INBOX` / `AGENT_COMMANDER_CONFIG` override their paths. Events are pruned to 7 days / 300 entries. If the old manual `agent-commander` MCP entry in `~/.gemini/config/mcp_config.json` still exists after the plugin is confirmed working, remove it (and the standalone rule in `~/.gemini/config/rules/agent-commander.md`) to avoid running two copies of the server.

## DeepSeek Harness Desktop Bridge (`dsh-bridge/`)

`deepseek` now prefers a loopback bridge plugin that runs **inside the DeepSeek Harness desktop profile 小鲸鱼 normally uses** (the Electron app), instead of spawning a separate headless process. Sessions created this way are real DSH sessions and show up in the DSH sidebar, so the user can open them and watch progress live.

```powershell
npm run install-dsh-bridge
```

The installer copies `dsh-bridge/` to `D:\dsh-work\dsh-plugins\dsh-commander-bridge` (or `<parent of DSH_HOME>/dsh-plugins`), adds `dsh-commander-bridge` to the desktop profile's `package.json` dependencies (`link:...`) and `dsh.profile.bundles` (backup: `package.json.bak-commander-bridge`), and creates the `node_modules` junction. **Restart the DeepSeek Harness desktop app once**; on startup the plugin listens on `127.0.0.1:8788` (or the next free port) and writes `{url, port, pid}` to `$DSH_HOME/commander-bridge.json` and `~/.dsh/commander-bridge.json`.

Bridge capabilities (see `dsh-bridge/lib/index.js`; modeled on the services `dsh-webchat` uses):

- `sessionController.create` / `prompt` / `selectModel` / `cancel` / `rename` — every `worker_send` for deepseek creates a titled DSH session (or continues `sessionId`); `provider`+`model`(+`reasoningEffort`) or the `"provider/model"` shorthand switches that session's model; `mode:"steer"` interrupts mid-run; prompt lines like `/compact` are routed through `ctx.commands.execute` instead of the model.
- `workspaceRegistry.create` / `list` — unified `workspace` shortcut (or legacy `workspacePath` / `workspaceId` / `workspaceTitle`) matches existing workspaces by id → case-insensitive title → normalized path and auto-creates a missing local path; `/session/create` with only `workspaceId` backfills the response `cwd` from the workspace registry (v1.1.2).
- `permissionPresets` / `/permission` — v1.1.3 optionally injects `permissionPresets` via `ctx.inject([...])` (also reads `ctx.get('permissionPresets')`), exposes `GET /permission?sessionId=` (`{ ok, sessionId, current, defaultPreset?, options }`) and `POST /permission { sessionId, permission }`; native `permissionPresets.current/set + catalog` is preferred, falling back to `commands.execute(agent, '/permission ...')`; `/session/create` accepts optional `permission` (skips `"default"`; failures become `warnings` without blocking session creation).
- `ctx.commands.list` + `skills/` scan — `GET /commands`; `dsh_control action:"run_command"` executes a slash command.
- `settings.describe` / `mutate` — `GET/POST /subagent` toggles delegation (`maxDepth=0` disables subagents, `1..20` enables; `maxActiveSubagents` 1..64) by locating the active form with `maxDepth`/`maxActiveSubagents` fields and writing `{op:"set", path:["maxDepth"], value}` with revision fencing.
- Completion detection: the plugin listens to `session/event` (`turn/start`, `assistant/message`, `turn/end`, `agent/error`) and caches each session's last assistant text; `GET /state?sessionId=` combines `sessionController.state()` with that cache. `deepseek.status()` polls it, so the same completion inbox / hook-injected 「子助手完工通知」 carries the final reply text (preview) back to the Commander.
- Fallback: when no bridge descriptor answers `/health`, the adapter falls back to the previous `dsh headless` child-process path (`mode: "headless-fallback"`).

Env: `AGENT_COMMANDER_DSH_BRIDGE_URL` or `AGENT_COMMANDER_DSH_BRIDGE_FILE` override discovery; `DSH_DEFAULT_CWD` (default `D:\dsh-work\小鲸鱼2号`); `DSH_DEFAULT_PERMISSION` (default `danger-full-access` for new DSH sessions; `default` preserves DSH default); `DSH_BIN`; `DSH_HOME` / `DSH_PLUGIN_DIR` for the installer; `COMMANDER_BRIDGE_PORT` (default 8788). The bridge module is plain Node (no Cordis imports); its HTTP handler is unit-tested with a fake context and the adapter against a fake bridge server. Live-verified inside the running DSH desktop host (v1.1.1): profile hot-reload mounts the bundle, a real `worker_send` created a visible titled DSH session and returned its final reply, follow-up on the same `sessionId` worked, `/compact` ran through the command service, the model catalog listed 5 provider groups, and `subagent` toggled `maxDepth` 1→0→1 with persistence. Two live findings baked into the bridge: Cordis services must be listed in `inject` to be reachable, and settings writes need `hmr.executing.exit(...)` because the hot-loaded HTTP handler inherits HMR's AsyncLocalStorage marker (`HMR transactions cannot be nested` otherwise). v1.1.2 adds `/session/create` `workspaceId` → `cwd` backfill from `workspaceRegistry.list()`; v1.1.3 adds optional `permissionPresets` injection, `/permission` GET/POST, `/session/create` permission application, and the adapter automatically falls back to `/permission` slash commands on older bridges. If the desktop app does a normal cold start instead of hot reload, the bundle list entry loads the plugin automatically on next launch.

## Tests

Zero external dependencies (Node >= 22 built-in `node:test` / `node:assert`):

```powershell
npm run check
npm test
```

`npm test` uses `test/run.mjs` (standard `node:test` files imported in one process) so it also works in restricted sandboxes where the test runner cannot spawn worker subprocesses; the same files remain discoverable by `node --test` in a normal shell.

OpenCode coverage: `test/opencode.test.mjs` is the new test file for the `opencode` worker and `opencode_control`; `test/run.mjs` statically imports it so it runs with `npm test` (and it remains discoverable by `node --test`). `npm run check` also syntax-checks the new `adapters/opencode.mjs` and `test/opencode.test.mjs` alongside the existing checks.

## Setup (manual MCP config)

Add to `~/.gemini/config/mcp_config.json`:

```json
{
  "mcpServers": {
    "agent-commander": {
      "command": "node",
      "args": ["D:\\Gemini work\\agent-commander-mcp\\server.mjs"]
    }
  }
}
```

### Environment Variables

- `GEMINI_CHROME_CDP_URL` / `CHROME_WS_URL`: Explicit dedicated-Chrome CDP endpoint for `gemini-web` (`http(s)://` base or `ws(s)://` debugger URL). The main Chrome `DevToolsActivePort` / `9222` is never discovered or used.
- `DOUBAO_DEVTOOLS_ACTIVE_PORT` / `DOUBAO_CDP_PORT` / `DOUBAO_WS_URL`: Override Doubao desktop CDP discovery (`9223` default).
- `DSH_BIN`: Override DeepSeek Harness CLI (`dsh`) executable path.
- `CODEX_BIN`: Override Codex CLI (`codex`) executable path.
- `OPENCODE_BIN`: Override OpenCode executable/shim path. Worker lookup order: `OPENCODE_BIN` → `workers.opencode.bin` → `opencode` in `PATH` → Windows fallback `D:\Tools\opencode\opencode.cmd`.
- `OPENCODE_DISABLE_MODELS_FETCH` / `OPENCODE_DISABLE_AUTOUPDATE`: Kept at `1` by default for the `opencode` child process unless explicitly overridden.
- `AGENT_COMMANDER_INBOX`: Override the completion inbox path (`~/.gemini/antigravity-commander/inbox.json`).
- `AGENT_COMMANDER_CONFIG`: Override the unified config path (`~/.gemini/antigravity-commander/config.json`).
- `OPENCODE_GO_API_KEY` / `OPENCODE_API_KEY`: API key for `api_agent` (config-stored `api.apiKey` takes precedence; `api.apiKeyEnv` customizes the primary env name).

## License

MIT

# agent-commander-mcp

Zero-dependency unified local stdio MCP server for orchestrating multiple AI harnesses and web/desktop agents from one Commander agent—no full-page snapshots, no extra runtime dependencies.

## Supported Workers

| Worker | Transport | Notes |
| --- | --- | --- |
| `gemini-web` | Chrome CDP (`DevToolsActivePort`) | Pairs with [Gemini-Bridge](https://github.com/Sword-New-New/Gemini-Bridge) for local file/command execution, plus built-in official GraphQL quota lookup (zero extension dependency). |
| `doubao` | Doubao Desktop CDP (`9223` default) | Start Doubao with `"D:\Doubao\app\Doubao.exe" --remote-debugging-port=9223` (or set `DOUBAO_WS_URL`). Supports projects/workspaces bound to local folders, new task/chat conversations, conversation switching, and compact status (`sessionId` / `workspaceId` / `inWorkspace`). `worker_send` defaults to a fresh task chat (`newChat=true`, `chatMode="task"`) so the user's open chat is not polluted. Completion notices carry text output (`lastResponseTail`); generated images stay in the Doubao conversation (no image export yet). |
| `deepseek` | DSH desktop bridge (`dsh-commander-bridge` plugin), `dsh headless` fallback | Preferred: drives the running DeepSeek Harness desktop app (same profile/models/plugins) through a loopback HTTP bridge — visible DSH sessions, model switching (including `provider/model` shorthand), workspaces, slash commands, subagent settings. Falls back to `dsh headless "<prompt>"` only when the bridge is not reachable (headless needs its provider credential). |
| `codex` | Native CLI (`codex exec`) | Auto-activates once `codex` is installed in `PATH` (or `CODEX_BIN` is set). |

## Worker Roles (按专长派活)

`worker_list` returns each worker with a `label`, `short`, `role`, and `duties` from `adapters/worker-roles.mjs`; the same routing is in the server `instructions`, the always-on rule, and the plugin rule:

| Worker | 专长（默认分工） | 说明 |
| --- | --- | --- |
| `doubao`（豆包） | 画图、配图/图像处理 + 分析代码 | 桌面端项目工作区 + 会话控制；默认新开工作任务，不污染当前聊天 |
| `deepseek`（dsh） | 写后端代码 + 全量测试 | 直接驱动 DSH 桌面端桥（可见会话、模型/工作区切换），桥不可用才回退 `dsh headless` |
| `gemini-web`（网页版 Gemini） | 前端设计与页面实现 + 代码审核 | 通过 Chrome CDP 操控，适合页面设计与评审 |
| `codex`（Codex） | 通用编码、重构、命令行杂项（兜底） | 未指定专长或以上都不匹配/不可用时使用；需本机已安装 Codex CLI |

Modify `adapters/worker-roles.mjs` to change duties, then re-run the plugin installer so the plugin rule and hook copy stay in sync.

## MCP Tools

| Tool | Description |
| --- | --- |
| `worker_list` | Compact worker list: `{ workers: [{ worker, available, mode, role, activeJobs?, note? }], apiAgent: { available, configured, keySource, provider, model, enabledRoles } }` (worker note only when unavailable; `apiAgent` is masked). `verbose:true` returns full worker descriptors, duties, and routing table. |
| `api_agent` | Unified low-token API micro-proxy (`opencode-go` / `deepseek-v4.1-flash` by default, or any OpenAI-compatible gateway). Roles: `scout` (safe cwd file/pattern snippets → ≤350-char coordinate card with `file:line` + signature + constraints), `judge` (`git diff --stat` + goal/workerOutput/testOutput → compact JSON `{verdict:"PASS"|"WARN"|"NEEDS_FIX",summary,issues,nextAction?}`; non-git safely degrades; `mode:"continue_check"` with `goal`/`workerOutput`/`reason:"tool_limit"` → compact `{verdict:"DONE"|"CONTINUE"|"ABORT",summary}` ignoring polite expansion offers, fail-open `ABORT`), `reviewer` (capped `git diff` or safe files → JSON `{status:"clean"|"issues",p0,p1,p2,summary}`), `ask` (quick direct answer `{ok,role,model,text,usage?}`), `status` (masked API status), `test` (short `/chat/completions` ping → `{ok,latencyMs,provider,model,replyPreview?,error?}`). API keys are never echoed or logged. |
| `worker_status` | Compact status for any worker (`gemini-web`, `doubao`, `deepseek`, `codex`); accepts `jobId` or `sessionId` for deepseek, and `verbose:true` for full diagnostics + 4000-char tails. |
| `worker_send` | Dispatch a task prompt to any worker. Unified `workspace` shortcut (name / id / local path, auto-creates a missing local path in one step) for deepseek & doubao; deepseek `model` accepts `provider/model` shorthand and new sessions default to `permission: "danger-full-access"` (override with `permission: "read-only"|"workspace-write"|"auto"|"default"`; continuation only switches when explicitly passed); doubao defaults to a new task chat (`newChat=true`, `chatMode="task"|"chat"`, optional `sessionId` / `workspaceId` / `workspacePath`+`workspaceTitle`, `newChat:false` stays in current chat). Returns compact `wake: { armed:true }` or `{ armed:false, reason }`. |
| `worker_wait` | Block until a worker finishes (default 60s, max 150s) or return `done:false` to keep waiting. Accepts `jobId` or `sessionId`; `verbose:true` keeps full fields/tails. |
| `dsh_control` | DeepSeek Harness desktop bridge control: `health` / `models` / `set_model` / `workspaces` / `create_workspace` / `create_session` / `commands` / `run_command` / `permission_get` / `permission_set` / `subagent_get` / `subagent_set` / `abort`. Query actions return compact defaults (`models` groups with model ids + efforts, `workspaces` with session counts + 3 recent, `commands` as `"/name: desc"` strings); pass `verbose:true` for full catalog/sessionIds/raw objects and `limit?` to cap lists. `model` accepts `provider/model` shorthand in `set_model` / `create_session`. `permission_get(sessionId)` returns `{ current, defaultPreset?, options }`; `permission_set(sessionId, permission)` applies presets (`full`/`all`/`完全权限`/`danger-full-access`, `workspace`/`workspace-write`, `readonly`/`read-only`, `auto`), with automatic `/permission` slash-command fallback on old bridges. |
| `doubao_control` | Doubao desktop workspace/session control: `workspaces` (alias `projects`), `create_workspace` (alias `create_project`; `path`/`cwd`, `title`/`name`, `forceCreate?`), `open_workspace` (alias `open_project`), `new_chat` (`chatMode`, optional workspace), `conversations` (default recent 8 → `[{sessionId,title}]`), `open_conversation`, `inspect`, `tabs`. `verbose:true` returns full metadata/hrefs; `limit?` caps lists. |
| `gemini_list_tabs` / `gemini_status` / `gemini_send` | Backward-compatible aliases for `gemini-web`. |

## Compact Output & One-Step Shortcuts (v1.5.0)

- MCP tool text is compact single-line JSON by default and `compactValue` strips `null` / `undefined` / `""` / empty arrays while keeping meaningful falsy values (`false`, `0`). Pass `verbose: true` to a tool to keep full detail (catalog descriptions, all `sessionIds`, conversation `href`s, web diagnostic fields, 4000-char tails). Default tails (`stdoutTail` / `lastResponseTail`) are capped at 1200 chars.
- `worker_send(worker, prompt, workspace)` works for both `deepseek` and `doubao`: pass an existing workspace name (case-insensitive), an id, or a local folder path. Match order is id → title → normalized path; a local path that is not registered yet is created and entered automatically. Legacy `workspaceId` / `workspacePath` / `workspaceTitle` remain supported.
- `deepseek`: `model: "provider/model"` (e.g. `"opencode-go/deepseek-v4.1-flash"`) splits into provider + model when `provider` is omitted, in both `worker_send` and `dsh_control` (`set_model` / `create_session`).
- `deepseek`: new sessions default to **full permissions** (`permission: "danger-full-access"` — sandbox off + approval never), configurable with `DSH_DEFAULT_PERMISSION` or per-call `permission` (`read-only` / `workspace-write` / `auto` / `default` to keep DSH's default). Continuing an existing `sessionId` only changes permission when `permission` is explicitly passed. `dsh_control permission_get/permission_set` queries/changes the active session; on an older running bridge without `/permission` (HTTP 404) the adapter automatically falls back to `/send` with `/permission [preset]`.
- `doubao`: `worker_send` defaults to opening a fresh task conversation (`create_office_task_button`) instead of injecting into the user's open chat; `chatMode: "chat"` uses `create_conversation_button`. Use `sessionId` to continue an existing conversation, `workspaceId`/`workspace` to send a new task inside a project (the project homepage editor is bound to its folder and sending creates a new session in that project). `doubao_control action:"inspect"` returns the compact current page snapshot `{ url, title, sessionId, workspaceId, state, textboxReady, workspaceCount, recentCount }`.
- `worker_list` omits the routing table, duties, and verbose capability notes unless unavailable or `verbose:true`. `dsh_control workspaces/models/commands` and `doubao_control workspaces/conversations` are compact by default and support `verbose` / `limit`.

## Unified Config Center & API Micro-Proxy (v1.6.0)

All runtime defaults live in one zero-dependency JSON config (`~/.gemini/antigravity-commander/config.json`, override `AGENT_COMMANDER_CONFIG`), edited atomically with a lock + temp-file rename and hot-reloaded via `mtime` cache (`loadConfig()` picks up changes on the next call):

- `adapters/commander-config.mjs` — `DEFAULT_CONFIG`, `resolveConfigPath`, `loadConfig`, `saveConfig` (deep merge + validation; an empty `api.apiKey` keeps the stored key unless `clearApiKey: true`), `maskConfig` (never exposes plaintext `apiKey`; returns `apiKeyMasked`, `hasApiKey`, `keySource: "config"|"env"|"none"`), `resolveApiKey` (stored key → `cfg.api.apiKeyEnv` → `OPENCODE_API_KEY`).
- `adapters/api-worker.mjs` — `createApiWorker({ loadConfig, fetchImpl, execFileImpl })` with `run` (`scout`/`judge`/`reviewer`/`ask`), `testConnection(override)`, `describe()`. Path traversal outside `cwd` is blocked, files/diffs are bounded (`maxOutputChars`, `maxDiffChars`), non-git dirs degrade safely, and API keys are scrubbed from all errors/results.
- Hot config linkage: `deepseek` new-session default permission (`args.permission` → `DSH_DEFAULT_PERMISSION` → `cfg.workers.deepseek.defaultPermission` → `danger-full-access`) and default cwd; `doubao` `defaultNewChat` / `defaultChatMode` / `cdpPort` / `autoLaunch` (explicit args and env still win); `compact.mjs` / `server.mjs` `compactDefault`, `tailLimit`, `verboseTailLimit`; wake `wakeDelayMs`, `forceWakeAfterMs`, `wake.enabled`; Gemini `workers.geminiWeb.filterPermissionWake` / `singleLineHint` / `autoContinueOnToolLimit` / `maxToolLimitContinues` / `judgeBeforeContinue`.
- `worker_list` now includes a masked `apiAgent` brief status (`available/configured/apiEnabled/keySource/provider/model/enabledRoles`) next to `workers`.

Environment: `OPENCODE_GO_API_KEY` (preferred), `OPENCODE_API_KEY` (fallback). Keys are never printed or returned in tool output/errors.

### Gemini Web `tool_limit` Auto-Continue (v1.6.3)

- Off by default (`workers.geminiWeb.autoContinueOnToolLimit: false`) to avoid clashing with `gemini-quota-hud`; enable it in the settings page or config. `maxToolLimitContinues` is an integer `1..10` (default `3`); `judgeBeforeContinue` defaults to `true`.
- Hard-signal only: auto-continue runs only for `gemini-web` snapshots with `state === "tool_limit"` (or `hasToolLimit === true`), never for a normal `idle` reply even if it contains 「要不要…」/「是否需要我…」.
- Persists `toolLimitContinues` / `lastToolLimitTail` in `jobs.json`. Reaching `maxToolLimitContinues` or repeating a highly similar `tool_limit` tail stops immediately and wakes the Commander with a `[tool_limit: aborted]` summary.
- With `judgeBeforeContinue: true` and API configured/judge enabled, `continue_check` compares the interrupted output against the original `goal` using hardcoded rules (finished → `DONE`; still unfinished due to tool limit → `CONTINUE`; stuck loop → `ABORT`; parse/timeout fails open to `ABORT`). Only `CONTINUE` sends the single-line prompt `请仅继续完成原任务中尚未完成的部分，不要重复已完成内容，也不要扩展任何未要求的新功能或优化。` directly to the original Gemini tab (bypasses dispatch policy), increments the counter, refreshes the baseline, and re-arms monitoring without waking the Commander early.

### Settings Sidecar (`plugin/sidecars/commander_settings/`)

Antigravity native plugin settings page backend (`sidecar.json` + `main.mjs`, HTML in `web/index.html`):

- `GET /`, `GET /index.html` → `web/index.html`; `GET /api/config` → masked config + `configPath` + `envStatus { envName, hasEnvKey }`; `POST /api/config` (`{ config, clearApiKey? }`) → saved masked config + `savedAt`; `POST /api/test-api` → `apiWorker.testConnection(...)`; `GET /api/status` → concurrent ≤1200ms probes for DSH bridge (`127.0.0.1:8788/health` + `/workspaces`), Doubao CDP, Chrome `DevToolsActivePort`, and API status (`version: "1.6.3"`). The card 03 Gemini Web section exposes the 3 auto-continue controls with the same deep/light theme, narrow-screen layout, dirty detection, reset and save behavior.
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
- **How completion is detected** — CLI workers (`deepseek`, `codex`) are polled until their job leaves `running`; web/desktop workers (`gemini-web`, `doubao`) are polled with a pre-send baseline (`responseCount` / `lastResponseTail`) plus `running` → not-running detection.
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

- `CHROME_DEVTOOLS_ACTIVE_PORT` / `CHROME_WS_URL`: Override Chrome CDP discovery for `gemini-web`.
- `DOUBAO_DEVTOOLS_ACTIVE_PORT` / `DOUBAO_CDP_PORT` / `DOUBAO_WS_URL`: Override Doubao desktop CDP discovery (`9223` default).
- `DSH_BIN`: Override DeepSeek Harness CLI (`dsh`) executable path.
- `CODEX_BIN`: Override Codex CLI (`codex`) executable path.
- `AGENT_COMMANDER_INBOX`: Override the completion inbox path (`~/.gemini/antigravity-commander/inbox.json`).
- `AGENT_COMMANDER_CONFIG`: Override the unified config path (`~/.gemini/antigravity-commander/config.json`).
- `OPENCODE_GO_API_KEY` / `OPENCODE_API_KEY`: API key for `api_agent` (config-stored `api.apiKey` takes precedence; `api.apiKeyEnv` customizes the primary env name).

## License

MIT

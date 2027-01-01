# Agent Commander（Antigravity 插件）

把反重力（Antigravity）变成总指挥，把其他 AI 助手当子代理用。

## 打包内容

- `mcp_config.json` — 接入 `agent-commander` MCP（`worker_list` / `worker_status` / `worker_send` / `worker_wait` / `dsh_control` / `doubao_control` / `api_agent`）。
- `sidecars/commander_settings/` — Antigravity 原生插件设置页后端（`sidecar.json`、`main.mjs`、`web/index.html`）：统一配置读写（Key 脱敏/保留/清空）、API 连通性测试、DSH 桥/豆包/Chrome/API 状态探测。独立开发：`npm run settings`（默认 `127.0.0.1:4789`）。
- `rules/AGENTS.md` — 常驻规则：按专长直接派活（OpenCode = 日常本地开发/后端/全量测试主力；Gemini = 前端 UI 视觉设计/复杂架构攻坚/代码终审；豆包 = 画图 + 外部大代码库分析/联网调研；DeepSeek/dsh = B 站视频联动与 DSH 专属插件；Codex = 通用兜底）。
- `hooks.json` + `scripts/inbox-hook.mjs` — 完工通知直接注入上下文：
  - `PreInvocation` / `PostInvocation`：通过 `injectSteps.systemMessage` 注入；`PostInvocation` 带 `force_continue`。
  - `Stop`：返回 `decision: "continue"` + `reason`，把通知作为系统消息继续这一轮。
- `skills/commander-delegate/SKILL.md` — 派活 SOP，按需加载。

## 通知怎么走

MCP 服务在 worker 结束时把事件写进 `~/.gemini/antigravity-commander/inbox.json`；
Hook 按 `conversationId` 取走未送达事件并标记已送达；若会话当时已经空闲，
服务端的唤醒泵会通过反重力自带的本地通道把同一条通知发进去。两条通道共用
送达 / 已读状态，不会重复打扰；总指挥自己用 `worker_wait` / `worker_status`
取走结果时，事件标记为已读，两边都不再发。

## 本地安装

```powershell
node scripts/install-antigravity-plugin.mjs
```

脚本会把 `adapters/commander-inbox.mjs`、`adapters/commander-config.mjs`、`adapters/api-worker.mjs` 同步到 `plugin/lib/`，
再把整个目录（含 `sidecars/`）递归复制到 `~/.gemini/config/plugins/agent-commander/`。装好后重启
Antigravity（或等新会话）让插件、Hook 与新 MCP 服务器生效。

> `mcp_config.json` 里的服务器路径指向本机项目目录；换机器时改成对应绝对路径。

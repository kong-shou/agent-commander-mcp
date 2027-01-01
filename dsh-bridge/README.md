# dsh-commander-bridge（DSH 桌面端插件）

让 `agent-commander-mcp` 的 `deepseek` 助手直接调用你**平时用的 DeepSeek Harness 桌面端**（desktop profile：同一套模型、插件、记忆与权限），而不是另起一个 headless 进程。

## 为什么像子代理一样方便

- 每次派活在该桌面端里**新建/续用真实的 DSH 会话**：它会出现在 DSH 的会话列表里，你可以点进去实时看它在干什么。
- 复用鲸语（dsh-webchat）验证过的宿主服务：`sessionController`（create / prompt / selectModel / cancel / state / rename）、`workspaceRegistry`、`commands`、`settings`。
- 支持：切换模型（provider / model / reasoningEffort）、创建工作区并建会话、列出并执行斜杠命令（`/compact`、`/goal`、`/permission` 等）、权限预设控制（`read-only` / `workspace-write` / `danger-full-access` / `auto`；新会话默认完全权限）、列出 skills、读/改子代理设置（`maxDepth` = 0 即关闭委派、`maxActiveSubagents`）、中途 steer、取消。
- 通知带回最终回复文本（来自 `assistant/message` 事件），与反重力 Hook 注入链路无缝衔接。

## 接口（仅监听 127.0.0.1）

`GET /health`、`GET /state?sessionId=`、`POST /send`、`POST /abort`、`GET /models`、`POST /model`、`GET /workspaces`、`POST /workspace/create`、`POST /session/create`、`GET /permission?sessionId=`、`POST /permission`、`GET /commands`、`GET /subagent`、`POST /subagent`。

插件启动时把 `{url, port, pid}` 写到 `$DSH_HOME/commander-bridge.json` 和 `~/.dsh/commander-bridge.json`，`agent-commander` 的 deepseek 适配器读到后自动优先走它；读不到时回退旧的 `dsh headless`。

## 实现注意（实机踩过的坑）

- Cordis 服务是按插件作用域注入的：`inject` 必须列出 `settings`、`llm`、`agentDefaultModel`、`subagents`、`sessionTitle`、`agentPresets`、`hmr` 等才拿得到对应服务（漏了就是 `ctx.get(...) === null`，模型目录会空、子代理设置返回 501）。
- `permissionPresets` 是可选服务：不放进顶层 `inject` 必需数组，而在 `apply(ctx)` 里用 `ctx.inject(['permissionPresets'], (sub) => ...)` 子注入；`svc` 同时保留 `ctx.get('permissionPresets')` 兼容。没有该服务时 `/permission` 自动回退 `commands.execute(agent, '/permission ...')`。
- 这个插件在运行中的 DSH 里是通过 profile 热加载挂载的，HTTP 请求回调会继承 HMR 的 `AsyncLocalStorage` 标记；直接调 `settings.mutate()` 会触发 `configEditor → hmr.runExclusive` 报 `HMR transactions cannot be nested`。写入子代理设置前用 `hmr.executing.exit(fn)` 跳出继承的 HMR 上下文即可（和 dsh-hmr 自己 `watchConfig` 的做法一致）。
- 实测通过：真实桌面端里派活新建可见会话并拿到最终回复、同一会话续聊、`/compact` 斜杠命令、模型目录 5 组、子代理 `maxDepth` 1→0→1 往返并持久化。

## 板上消息「读不掉」的成因与修法（PATCH 级改动）

症状：commander 广播一条板消息后，`deepseek` 每回合都能看到 delta（`agent/pre-step` 注入成功），但 `.commander/board.json` 里该消息的 `readBy` 永远是空的，于是每回合重复投递。

成因：`agent/pre-step`（注入侧）与 `session/event`（提交侧）之间**只靠一个字符串 id + 一种事件形状**串起来，任一处不一致就整条提交链断掉：

- 注入侧 key 用 `agent` 派生的 id，提交侧用 `session` 派生的 id；两侧对会话身份的看法一旦不同就是 key miss。
- `session/event` 只按 `(session, event)` 一种顺序解析。
- 提交消息 id 只认 `event.data.id`。
- 提交落空后 pending 会被 `turn/end` 清掉（不提交），下一回合重新 collect → 重新注入，循环不止。

现在：pending 先按**会话对象本身**关联（DSH 自己的 agent loop 就是这么做的：`if (subject !== session) return`），再按 agent/session 暴露的**所有 id** 兜底；事件 id 接受 `data.id` / `data.message.id` / `data.messageId` 等位置；`(session, event)` 与 `(event, session)` 都能解析；每次 `agent/pre-step` 先拿**会话日志**核对上一个 pending 是否其实已经落地（漏事件也能补提交），`turn/end` 也只在日志确认落地时才提交、否则保留重试。全部路径仍然 fail-open：内部异常只 warn，不影响 agent 回合。

> 版本：属 PATCH 级修复（对应 `1.1.4`）。本提交未改 `package.json` / `/health` 的 `1.1.3`（测试断言二者一致），发版时一起升。

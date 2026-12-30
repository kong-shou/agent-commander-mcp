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

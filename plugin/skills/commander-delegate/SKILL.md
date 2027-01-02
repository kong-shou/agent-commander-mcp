---
name: commander-delegate
description: >-
  把任务按专长分给外部 AI 助手（OpenCode 日常本地开发/后端/全量测试主力、
  Gemini 前端 UI 视觉设计/复杂架构攻坚/代码终审、豆包画图与外部大代码库分析/联网调研、
  DeepSeek/dsh 专职 B 站视频联动与 DSH 专属插件、Codex 兜底、api_agent 侦察审校），
  并用完工通知收结果。用户提到
  "分给别的助手 / 多助手并行 / 让豆包画图 / 让 opencode 写后端跑测试 / 让 Gemini 做前端或终审 / 让 dsh 做 B 站联动"
  时使用。
---

# 多助手派活流程

## 专长派活硬门禁 / 防串岗铁律（最高优先级）

1. **严格按专长硬派，严禁串岗**：
   - **前端 / UI / HTML / CSS / 组件 / 排版 / 布局 / 对齐 / 滚动条 / 配色 / 双主题 / 视觉修复 / 前端交互修复 / 前端实机验收与测试 / 复杂架构攻坚 / 代码终审** → **必须派 `gemini-web`**。**严禁派给 `opencode` 或 `deepseek`，严禁总指挥自己包办！**若 `http://127.0.0.1:9333` 离线，**先自动执行** `"D:\Gemini work\gemini-bridge-rs\target\release\gemini-bridge.exe" --json launch-chrome --port 9333 --profile "D:\Tools\gemini-chrome-profile"` 拉起专用 Chrome 9333 后再派发，绝不要让用户手动开或直接降级给 `opencode`！仅当拉起失败、明确报错、被 `paused_by_policy` 禁用或用户点名时，才允许降级。
   - **后端 / API / CLI / 脚本 / 数据层 / 构建报错修复 / 修后端 Bug / 后端单元测试 / 跨目录运维安装 / 代码体检与提交** → **必须派 `opencode`**（日常本地后端主力；**严禁让 `opencode` 写前端或做前端实机测试**）。
   - **画图 / 配图 / 图像处理 / 视觉素材 / 外部大代码库深度分析清单 / 联网调研** → **必须派 `doubao`**。
   - **B 站视频 / B 站深度联动（`dsh-bili-whale` / `dsh-bili-dm` 等）及按需 DSH 专属插件（Blender 3D、无水印出图等）** → 派 `deepseek`（保留完整调用能力，不再承担常规后端开发与测试）。
   - **查仓库结构 / 定位接口 / 读 >100 行大文件或外部源码** → **必须先调 `api_agent(role="scout")`**；禁止总指挥连续 `read_file` / 命令行 `grep` 硬啃。
   - **Diff 红队缺陷审校 / 完工精简核验** → **优先调 `api_agent(role="reviewer")` / `api_agent(role="judge")`**。

## 派活前强制 3 问自检（每次派活前逐条确认）

- ① 这件事属于 `gemini-web`（前端视觉/架构攻坚/终审）/ `opencode`（日常开发测试）/ `doubao`（画图/外部代码分析/联网调研）/ `deepseek`（B 站联动/DSH 专属插件）/ `api_agent`（侦察审校）哪一类？
- ② 我是不是打算自己翻大源码，或顺手把前端 UI 误塞给了 `deepseek`？**如果是 → 立即改派正确专员！**
- ③ 并行派活时是否划清了文件边界（**严禁两个助手同时改同一文件/同一 UI 目录**）？

## 总指挥防越位 / 省 Token 铁律（最高优先级 · 零容忍硬红线）

0. **零容忍：严禁亲自读源码（违者停用）**：任何情况下都**禁止**总指挥调用 `read_file` 或命令行（`Select-String` / `Get-Content` / `grep` / `cat` 等）读取、检索业务源码文件（**无行数豁免**）。仅允许直接读取 `SKILL.md`、规则文件、规格/交付文档（`SPEC.md` / `DESIGN.md` / `DELIVERY.md` / `AGENT_MAP.md`）、工具 schema 和用户明确点名的纯配置文件。**即使 `api_agent(role="scout")` 输出被截断或信息不够，也必须立刻改派 `opencode` 或 `doubao` 深查并给出结论，严禁总指挥自己接手 `read_file` 补看。**
1. **禁亲啃大源码**：需要查仓库结构、翻外部源码、查接口定义或读代码时，**不要自己 `read_file` / 命令行 grep**——先调用 `api_agent(role="scout", ...)`（走便宜极速 `opencode-go/deepseek-v4.1-flash` 拿 ≤350 字精准坐标卡）或派 `doubao` / `opencode` 分析代码，总指挥只看精简卡片拍板。
2. **禁亲包大施工与大验收**：后端与测试派 `opencode`，前端与页面派 `gemini-web`，画图与代码分析派 `doubao`，B 站视频/深度联动及 DSH 专属插件派 `deepseek`，代码审校派 `api_agent(role="reviewer")`，完工核验派 `api_agent(role="judge")`；仅在改动极小（一句话/几行）或用户明确点名亲自做时才自己动手。
3. **默认精简省 Token**：MCP 查询默认精简（无必要不传 `verbose:true`）；`worker_send` 返回 `wake.armed=true` 立即停手等自动唤醒，禁止原地轮询。

## 同平台并发多会话用法（v1.6.5）

可同时派发多个任务，全部完工通知都会送达本会话：

- **`deepseek`**：天然全并发；每次 `worker_send` 自动新建独立 `sessionId` 并同时接收全部完工通知；续聊旧会话传 `sessionId`。
- **`gemini-web`**：支持同一主管并发开多个会话并同时接收全部完工通知。默认不传 `sessionId` / `newChat` / `targetId` 时自动避开正忙标签页（**包括自己名下正在跑的活跃任务**）挑空闲页；`newChat: true` 强制新开 `/app` 对话；`autoOpenTab: true` 在现有标签页全忙时自动新开；续聊或切换指定会话传永久 `sessionId`（URL `/app/<chatId>`）。完工后租约自动释放，可随时复用或切换。
- **`doubao`**：支持多会话并发派发（操作锁防抢路由），但受单窗口 SPA 限制，同时只有一个前台会话的 DOM 可实时读取完工，后台会话需切回前台时检测。

1. 调 `worker_list`：确认各助手是否可用及当前是否在忙。
2. 拆分任务并按专长派活：
   - 后端开发 / API/CLI/脚本 / 修 Bug / 全量单元测试 / 跨目录运维安装 / 代码体检与提交 → `opencode`（日常本地开发绝对主力）
   - 前端 UI 视觉设计 / 页面实现 / 复杂架构攻坚 / 代码终审 → `gemini-web`
   - 画图 / 配图 / 图像处理 / 外部大代码库深度分析清单 / 联网调研 → `doubao`
   - B 站视频 / B 站深度联动（`dsh-bili-whale` / `dsh-bili-dm` 等）/ DSH 专属插件（Blender 3D、无水印出图等）→ `deepseek`
   - 通用编码 / 重构 / 都匹配不上时 → `codex`
   - 查仓库结构 / 接口定义 / 大源码定位 → `api_agent(role="scout", cwd, pattern|files, query)`，只读它返回的 ≤350 字坐标卡
   - 独立代码审校 → `api_agent(role="reviewer", cwd, files|git diff)`；完工核验 → `api_agent(role="judge", cwd, goal, workerOutput, testOutput)`；极速问答 → `api_agent(role="ask", prompt)`；API 状态/连通性 → `api_agent(role="status"|"test")`
   - 给 `deepseek` 派活时可按需带 `provider`+`model`、`workspacePath`（自动建工作区）、`sessionId`（续聊同一 DSH 会话）、`mode:"steer"`；它会在 DSH 桌面端建一个用户看得见的会话。DSH 的模型/工作区/斜杠命令/子代理开关用 `dsh_control`。
   - DeepSeek 新建会话默认 `permission:"danger-full-access"`（完全权限）；需要更保守可传 `permission:"read-only"` 或 `"workspace-write"`，`"default"` 保留 DSH 默认；续聊 `sessionId` 时只有显式传 `permission` 才切换。查询/切换用 `dsh_control` 的 `permission_get` / `permission_set`（旧版桥自动走 `/permission` 斜杠命令）。
   - **DeepSeek 子代理火力全开**：向 `deepseek` 派发多文件改动、排查+修复+补测、重构或全量验证等任务时，**尽量在 prompt 中明确要求 DSH 多使用内部子代理并行协作、火力全开、不用在意 token 消耗**；必要时先用 `dsh_control` 的 `subagent_get` / `subagent_set` 确认并开启子代理能力。
   - 两个助手都可用统一 `workspace` 一步直达：直接写工作区名（忽略大小写）、ID 或本地目录路径（不存在会自动创建）。deepseek 的 `model` 可写 `"provider/model"` 简写。
   - 给 `doubao` 派活默认新开工作任务（`newChat=true`, `chatMode="task"`），不会污染用户当前聊天；需要普通对话用 `chatMode:"chat"`，续聊用 `sessionId`，进项目工作区用 `workspaceId`/`workspace`。豆包工作区/会话管理用 `doubao_control`（`workspaces`/`create_workspace`/`open_workspace`/`new_chat`/`conversations`/`open_conversation`/`inspect`）。查询类输出默认精简，需要完整细节传 `verbose:true`。
   - 给 `gemini-web` 派活时，prompt 尽量用单行或分号串联，避免裸换行（发送脚本已用多段落注入防回车截断，单行最稳）。
3. 每个子任务用 `worker_send(worker, prompt)` 发出，把要求写清楚：目标、涉及文件/目录、验收标准。
4. 看返回的 `wake.armed`：
   - `true`：不用设闹钟、不用轮询；结束本回合或继续做别的，等「子助手完工通知」出现在上下文里。
   - `false`：用 `worker_wait(worker, jobId)`（单次最多 150 秒）或 `worker_status` 等到结束。
5. 收到通知后：读预览，需要更多细节再 `worker_status(worker, jobId)`；必要时再派活返工；最后由总指挥验收整合、回复用户。

> 统一配置在 `~/.gemini/antigravity-commander/config.json`（或 `AGENT_COMMANDER_CONFIG`），可在 Antigravity 插件设置页「Commander 设置」修改配置、测试 API 连通性并热生效；API Key 永不回显/落日志。

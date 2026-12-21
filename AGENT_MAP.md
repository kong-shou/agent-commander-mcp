# agent-commander-mcp — Agent Map

> AI onboarding quick-start map (**NOT** a bug changelog). Update incrementally when features, files, or key entry points change.

## Quick Lookup Table

| Feature / Module | File Path | Key Function / Entry | One-Line Summary |
| :--- | :--- | :--- | :--- |
| Unified MCP Server | `server.mjs` | `handleToolCall`, `getWorker` | Zero-dependency stdio JSON-RPC 2.0 MCP server exposing `worker_list`, `worker_status`, `worker_send`, and `gemini_*` aliases |
| Web Gemini Adapter | `adapters/gemini-web.mjs` | `createGeminiWebAdapter`, `CdpClient`, `evalInTarget` | Shared CDP client + Chrome `DevToolsActivePort` discovery for Web Gemini and official GraphQL quota lookup |
| Doubao Desktop Adapter | `adapters/doubao.mjs` | `createDoubaoAdapter` | Connects to Doubao Desktop via CDP (`9223` / `DOUBAO_WS_URL`) for compact status polling and prompt dispatch |
| DeepSeek Harness Adapter | `adapters/deepseek.mjs` | `createDeepSeekAdapter` | Runs `dsh headless "<prompt>"` in tracked background jobs (no UI scraping) |
| Codex CLI Adapter | `adapters/codex.mjs` | `createCodexAdapter` | Auto-detects `codex` in PATH and runs `codex exec` as background jobs |
| Web Gemini Scripts | `scripts/check_gemini_status.js`, `scripts/send_gemini_prompt.js` | `async (options) => ...` | Compact status + GraphQL quota probe and safe prompt sender for Web Gemini |
| Doubao Desktop Scripts | `scripts/check_doubao_status.js`, `scripts/send_doubao_prompt.js` | `() => ...`, `async (prompt, options) => ...` | Compact status probe and prompt sender for Doubao's ProseMirror/Tiptap chat UI |
| Package Manifest | `package.json` | `bin.agent-commander-mcp` | Node `>= 22` ESM metadata and syntax check scripts (zero dependencies) |
| Timeline Event Log | `.project-log/events.jsonl` | append-only JSONL | Immutable branching development history |

## Module Dependencies

- `server.mjs` wires the 4 adapters in `adapters/` behind one uniform `{ worker, status, send, describe, close }` contract.
- `adapters/doubao.mjs` reuses `CdpClient`, `evalInTarget`, and `readScript` from `adapters/gemini-web.mjs`.
- Runtime relies strictly on Node `>= 22` built-in modules (`node:fs`, `node:os`, `node:path`, `node:readline`, `node:child_process`, global `WebSocket`, global `fetch`).

## Engineering Constraints

- Never edit or delete historical lines in `.project-log/events.jsonl`; append a `correction` node referencing `ref_node_id` instead.
- Keep `AGENT_MAP.md` as a Quick Lookup Table; never turn it into a chronological changelog.
- Never rename or push GitHub repositories without explicit user confirmation.

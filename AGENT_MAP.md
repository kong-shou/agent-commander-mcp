# web-gemini-mcp — Agent Map

> AI onboarding quick-start map (**NOT** a bug changelog). Update incrementally when features, files, or key entry points change.

## Quick Lookup Table

| Feature / Module | File Path | Key Function / Entry | One-Line Summary |
| :--- | :--- | :--- | :--- |
| MCP Server & CDP Client | `server.mjs` | `handleToolCall`, `CdpClient`, `evalInTarget` | Zero-dependency stdio JSON-RPC 2.0 MCP server connecting to Chrome via `DevToolsActivePort` and exposing `gemini_list_tabs`, `gemini_status`, and `gemini_send` |
| Compact Status & Quota Probe | `scripts/check_gemini_status.js` | `async (options) => { ... }` | Reads Gemini tab run state, model, Bridge op, last response tail, and queries official GraphQL usage endpoint for 5h/weekly quota |
| Prompt Sender | `scripts/send_gemini_prompt.js` | `async (prompt, options) => { ... }` | Refuses to send while busy, inserts prompt text into `contenteditable` editor, waits for Send button, clicks Send, supports `dryRun` |
| Package Manifest | `package.json` | `bin.web-gemini-mcp` | Node `>= 22` ESM metadata and `start` / `check` scripts (zero dependencies) |
| Documentation | `README.md` | — | Setup, MCP client config, tool table, env overrides, and pairing link to `Gemini-Bridge` |
| Timeline Event Log | `.project-log/events.jsonl` | append-only JSONL | Immutable branching development history for `web-gemini-mcp` |
| Metadata Snapshot | `.project-log/meta.json` | JSON snapshot | Synced local mirror of project status and latest maintainer |

## Module Dependencies

- `server.mjs` loads `scripts/check_gemini_status.js` and `scripts/send_gemini_prompt.js` dynamically from disk on every tool call (single source of truth).
- Runtime relies solely on Node `>= 22` built-in modules (`node:fs`, `node:os`, `node:path`, `node:readline`, global `WebSocket`).
- Quota lookup executes inside the authenticated `gemini.google.com` tab context (`credentials: "include"`) with zero dependency on external browser extensions.
- Local file/command execution inside web Gemini is handled externally by [Gemini-Bridge](https://github.com/Sword-New-New/Gemini-Bridge).

## Engineering Constraints

- Never edit or delete historical lines in `.project-log/events.jsonl`; append a `correction` node referencing `ref_node_id` instead.
- Keep `AGENT_MAP.md` focused on architecture and quick lookup; never turn it into a chronological changelog.
- Never create or push to a GitHub repository without explicit user confirmation (default to private).

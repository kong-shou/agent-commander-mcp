# agent-commander-mcp

Zero-dependency unified local stdio MCP server for orchestrating multiple AI harnesses and web/desktop agents from one Commander agent—no full-page snapshots, no extra runtime dependencies.

## Supported Workers

| Worker | Transport | Notes |
| --- | --- | --- |
| `gemini-web` | Chrome CDP (`DevToolsActivePort`) | Pairs with [Gemini-Bridge](https://github.com/Sword-New-New/Gemini-Bridge) for local file/command execution, plus built-in official GraphQL quota lookup (zero extension dependency). |
| `doubao` | Doubao Desktop CDP (`9223` default) | Start Doubao with `"D:\Doubao\app\Doubao.exe" --remote-debugging-port=9223` (or set `DOUBAO_WS_URL`). |
| `deepseek` | Native CLI (`dsh headless`) | Spawns `dsh headless "<prompt>"` in background jobs with live `stdoutTail`/`stderrTail` tracking—no UI scraping needed. |
| `codex` | Native CLI (`codex exec`) | Auto-activates once `codex` is installed in `PATH` (or `CODEX_BIN` is set). |

## MCP Tools

| Tool | Description |
| --- | --- |
| `worker_list` | List all workers with live availability and connection notes. |
| `worker_status` | Read compact JSON status for any worker (`gemini-web`, `doubao`, `deepseek`, `codex`). |
| `worker_send` | Safely dispatch a task prompt to any worker (refuses CDP sends while busy; runs CLI workers in background jobs). |
| `gemini_list_tabs` / `gemini_status` / `gemini_send` | Backward-compatible aliases for `gemini-web`. |

## Setup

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

## License

MIT

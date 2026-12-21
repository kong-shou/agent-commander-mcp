# web-gemini-mcp

Zero-dependency local stdio MCP server for delegating engineering tasks to an open **Google Gemini** web tab over Chrome DevTools Protocol (CDP), without dumping full-page accessibility snapshots or relying on any quota-HUD browser extension.

For local file/command agent capabilities inside web Gemini, pair it with **[Gemini-Bridge](https://github.com/Sword-New-New/Gemini-Bridge)**.

## Requirements

- Node.js `>= 22` (uses native `WebSocket`)
- Google Chrome with remote debugging enabled (`chrome://inspect/#remote-debugging`, exposing `DevToolsActivePort`) and an open, signed-in `https://gemini.google.com/app/...` tab
- Optional (recommended for local coding tasks): [Gemini-Bridge](https://github.com/Sword-New-New/Gemini-Bridge) authorized for your workspace

## Tools

| Tool | Description |
| --- | --- |
| `gemini_list_tabs` | List open `gemini.google.com` tabs (`targetId`, `title`, `url`). |
| `gemini_status` | Return compact JSON status (`state`, `model`, `quotaPercent`, `lowQuota`, `quotaReset`, `weeklyPercent`, `weeklyReset`, `tier`, `lastBridgeOp`, `textboxReady`, `hasDraft`, `canSend`, `responseCount`, `lastResponseTail`). Official quota is queried directly via Gemini's authenticated GraphQL usage endpoint inside the tab. |
| `gemini_send` | Safely send a prompt when Gemini is idle (refuses while running). Supports `dryRun: true` and submitting an existing draft with `prompt: ""`. |

## Setup

Add to your MCP client configuration (e.g. `~/.gemini/config/mcp_config.json`):

```json
{
  "mcpServers": {
    "web-gemini": {
      "command": "node",
      "args": ["D:\\Gemini work\\web-gemini-mcp\\server.mjs"]
    }
  }
}
```

### Environment Overrides

- `CHROME_DEVTOOLS_ACTIVE_PORT`: Custom path to Chrome's `DevToolsActivePort` file.
- `CHROME_WS_URL`: Explicit browser WebSocket endpoint (e.g. `ws://127.0.0.1:9222/devtools/browser/...`).

## License

MIT

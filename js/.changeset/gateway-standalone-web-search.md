---
'agent-commander': minor
---

Let Codex use web search through a gateway (#74). With `gateway.router`, the
Codex provider `agent_commander_gateway` now also declares
`supports_standalone_web_search = true`, because link-assistant/router serves
`POST /api/services/codex/v1/alpha/search`. Codex 0.172 sends no hosted
`web_search` tool to a Responses Lite model and installs the standalone
`web.run` tool only for a provider with that flag, so a Lite model behind the
gateway had no web search tool at all. The new `gateway.standaloneWebSearch`
option (`--gateway-standalone-web-search` / `--no-gateway-standalone-web-search`)
overrides the default: `true` with `router`, `false` with `baseUrl`.

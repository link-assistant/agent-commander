---
bump: minor
---

### Added
- `GatewayOptions::standalone_web_search` (`with_standalone_web_search`, `serves_standalone_web_search`) and the `--gateway-standalone-web-search` / `--no-gateway-standalone-web-search` flags: whether the gateway serves Codex's standalone search route `POST <base_url>/alpha/search`. `None` means `true` with `router` and `false` with `base_url` (issue #74).

### Fixed
- A Codex Responses Lite model routed through link-assistant/router had no web search tool: Codex 0.172 sends no hosted `web_search` tool to such a model and installs the standalone `web.run` tool only for a provider with `supports_standalone_web_search = true`. The `agent_commander_gateway` provider now declares it for `router` gateways (issue #74).

### Changed
- `codex_gateway_overrides` takes a third `standalone_web_search: bool` argument, and `GatewayOptions` has a new public field (build it with `with_base_url` / `with_router` or `..Default::default()`).

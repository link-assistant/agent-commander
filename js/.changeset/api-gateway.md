---
'agent-commander': minor
---

Add a `gateway` launch option (`--gateway-base-url` / `--gateway-router` with `--gateway-token-env`) that routes Claude Code (`ANTHROPIC_BASE_URL` + `apiKeyHelper`) and Codex (a `model_providers` entry with `env_key`) through an API gateway such as link-assistant/router. The token is read from the named environment variable and never placed on the command line; other tools reject the option.

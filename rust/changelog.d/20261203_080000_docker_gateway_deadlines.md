---
bump: minor
---

### Added

- Configure Docker images, networking and resource limits for unattended runs.
- Route Agent and OpenCode through OpenAI-compatible gateways.
- Set overall deadlines for attached runs and collect partial output and usage on timeout.

### Changed

- Attached Docker runs collect output through `Agent::stop`. Containers are removed automatically by default.
- `AgentResult::exit_code` and `ResultMetadata::exit_code` are optional. A deadline expiry returns no exit code.

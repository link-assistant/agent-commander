# Changelog

All notable changes to the Rust package will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

<!-- changelog-insert-here -->
## [0.22.0] - 2026-12-31

### Added
- Read targeted Codex history from large WAL stores, explain coverage per source and show shared client connections, recorded attachments and service shutdown evidence.

## [0.21.0] - 2026-12-31

### Added
- Collect visible reasoning separately from final answers in single-response mode and expose it through `AgentResult::reasoning_content()`. Document per-tool support and limitations.

## [0.20.0] - 2026-12-30

### Added

- Inspect native session and turn records separately from live processes and distinguish self sockets, peer connections and endpoints. Preserve strict diagnostic exit status.

## [0.19.0] - 2026-12-30

### Fixed
- Report unknown start-agent options and print the crate version with --version or -v.

### Added
- Show controlling terminals and distinguish live parents outside enumeration. Preview or explicitly signal one revalidated Linux process by PID or detected features.

## [0.18.0] - 2026-12-30

### Added
- Add generation-bound process timelines, readable terminal diagnostics and more precise execution and usage evidence.

## [0.17.0] - 2026-12-29

### Added
- Report passive process forests, socket topology, coverage and native evidence with monitor-agent.

### Fixed
- Check provider IDs and boot generations before cleanup, verify Codex rollout headers and distinguish thread and turn IDs from sessions.

## [0.16.0] - 2026-12-29

### Added

- Add read-only macOS diagnostics, Pi discovery, and process-bound session and turn evidence to monitor-agent. Protect shared services and unresolved agents during Linux cleanup.

## [0.15.4] - 2026-12-29

### Fixed
- Retry unallocated macOS checks on a different image and architecture first, and report stalled Rust test steps before the job expires.

## [0.15.3] - 2026-12-29

### Fixed

- Allow for registry propagation and verify the public crate before announcing a release.

## [0.15.2] - 2026-12-28

### Fixed
- Try a different macOS image on the final automatic retry and audit the lockfile for changelog-only releases.

## [0.15.1] - 2026-12-28

### Fixed
- Use Conversation 0.2.1 to replace the unmaintained YAML dependency and keep the package lockfile synchronized on release.

## [0.15.0] - 2026-12-28

### Added

- Configure agents with layered Links Notation files, profiles and inline overrides. Inspect redacted settings and their sources, reuse a configuration scope and select Codex App Server or Pi RPC over stdio. Accept nested LiNo objects and argument documents. Default structured reports, connector records and frame captures to LiNo with explicit JSON compatibility.

## [0.14.0] - 2026-12-28

### Added
- Select and probe agent connectors from Rust or start-agent. Exchange events and live controls with the shared agent-connector host.

## [0.13.0] - 2026-12-22

### Added
- Support Pi interactive launches, print and JSON output, and isolated gateway credentials.

## [0.12.0] - 2026-12-19

### Added
- Add `start-agent --result-json` for one final response with assistant text, tool calls, matched outputs and run status.

## [0.11.0] - 2026-12-19

### Added
- Export, replay, continue and back up portable agent conversations through the Rust library and conversation-agent CLI.

### Changed
- Sync Hive Mind model aliases and Antigravity session metadata. The bundled defaults for Codex and Agent are now `gpt-6.3-astra` and `kilo/nemotron-3.5-lightning-free`.
- Use Conversation 0.2.0 for shared codecs and store readers, and upgrade command-stream to 3.0.

## [0.10.0] - 2026-12-16

### Added
- Trace agent ancestry and spawning activity, rank sampled processes and preview limited idle cleanup.

## [0.9.0] - 2026-12-16

### Added

- Add monitor-agent and Antigravity support. Close lingering attached runs after one minute and clean up surviving process group members.

## [0.8.1] - 2026-12-13

### Fixed
- Automatically compact oversized Claude JSON Schemas by sharing repeated subschemas with `$defs` and `$ref`.
- Allow `web_access` to compose with Claude's native tool lists and deny rules, including tool-less runs with `--tools ""`.

## [0.8.0] - 2026-12-06

### Added

- Per-run staged input files, including extracted PDF text where available.
- Built-in web tool controls and caller-supplied Codex token pricing.

### Fixed

- Reject oversized Claude structured-output schemas before the process starts.
- Update Tokio to 1.54.1 and refresh the lockfile to use the patched Rustix release.

## [0.7.0] - 2026-12-03

### Added

- Configure Docker images, networking and resource limits for unattended runs.
- Route Agent and OpenCode through OpenAI-compatible gateways.
- Set overall deadlines for attached runs and collect partial output and usage on timeout.

### Changed

- Attached Docker runs collect output through `Agent::stop`. Containers are removed automatically by default.
- `AgentResult::exit_code` and `ResultMetadata::exit_code` are optional. A deadline expiry returns no exit code.

## [0.6.0] - 2026-12-01

### Added
- `AgentOptions::fail_fast_on_auth_error`: stop the run on the first Claude `api_retry` event with status 401 or 403 and report `error_type: "auth_refused"` with `api_error_status` set, instead of retrying until the caller's timeout. `None` enables it for `gateway` runs (issue #69).
- `ResultMetadata::api_retry_status` (`apiRetryStatus`): the status of the last `api_retry` event; a run stopped during retries also reports it as `api_error_status` (issue #69).
- `watch_process_exit` / `ResultCloseOutcome` and the `api_status` helpers (`http_status_from_error_text`, `codex_api_error_status`, `auth_refusal_status`, ...).

### Fixed
- `api_error_status` is now set for Codex, parsed from the `unexpected status NNN` text of its `turn.failed` / `error` events (issue #67).
- `json_schema_arg` drops the top-level `$schema` dialect declaration, so Claude Code accepts schemas generated by zod 4 (draft 2020-12) instead of failing with "no schema with key or ref" (issue #68).

### Added
- `GatewayOptions::standalone_web_search` (`with_standalone_web_search`, `serves_standalone_web_search`) and the `--gateway-standalone-web-search` / `--no-gateway-standalone-web-search` flags: whether the gateway serves Codex's standalone search route `POST <base_url>/alpha/search`. `None` means `true` with `router` and `false` with `base_url` (issue #74).

### Fixed
- A Codex Responses Lite model routed through link-assistant/router had no web search tool: Codex 0.172 sends no hosted `web_search` tool to such a model and installs the standalone `web.run` tool only for a provider with `supports_standalone_web_search = true`. The `agent_commander_gateway` provider now declares it for `router` gateways (issue #74).

### Changed
- `codex_gateway_overrides` takes a third `standalone_web_search: bool` argument, and `GatewayOptions` has a new public field (build it with `with_base_url` / `with_router` or `..Default::default()`).

## [0.5.3] - 2026-11-29

### Added

- Launch options for upcomputer and Hive Mind (issue #57), mapped to native flags and rejected by tools without them:
  - `reasoning_effort`
  - `mcp_config` and `strict_mcp_config`
  - `additional_directories`
  - `attachments`
  - `json_schema`

  `launch_capabilities` and `check_launch_options_supported` report and enforce support.

- `usage_windows`, `context_usage` and `structured_output` in result metadata, with Codex rollout helpers (`apply_codex_rollout_usage_windows`, `codex_rollout_context_usage`).
- Live input for claude, qwen and agent: `send_message`, `interrupt`, `end_input`, and the frame builders.
- CLI version probe: `get_tool_version`, `parse_tool_version`, `compare_versions`, `build_version_command`.
- `ToolOverrides` replaces a tool's command builder, parser, session-id or usage extractor, executable or launch capabilities for one run, or drives an unregistered tool. `escape_arg` and `build_base_command` are exported for override builders.

### Fixed

- Prompt files over 2 MiB are now fully written before the agent starts. tokio writes a file at most 2 MiB at a time, and `write_all` returned before the last write finished, so a tool could read a cut-off prompt.

### Security

- `extra_env` values are passed through the child environment (`Command::envs`) instead of `env KEY=value` on the command line, which other local users can read with `ps` or `/proc/<pid>/cmdline` (issue #60). `unset_env` is applied the same way. Docker isolation forwards the variables by name with `-e NAME`.
- The Claude `system_prompt` and `append_system_prompt` are written to owner-only (0600) temporary files and passed with `--system-prompt-file` and `--append-system-prompt-file`. The TUI driver does the same for `--append-system-prompt-file`.
- `launch.json_schema` is written to a temporary file:
  - Codex reads it with `--output-schema <file>`.
  - Qwen reads it with `--json-schema @<file>`.
  - Claude receives it as `--json-schema "$(cat <file>)"`. It is still one argument, so it must stay under Linux's 128 KiB per-argument limit.

### Added

- `AgentOptions::inherit_env`: `InheritEnv::All` (default), `None` or `Only(names)`, an allowlist of host variables the tool inherits.
- `AgentOptions::env`: an explicit environment that replaces the inherited one.
- `build_child_environment`, `file_content_arg`, `start_command_with_env` and `execute_detached_with_env`.

### Added

- Add `max_output_tokens` and `temperature` launch options and capability metadata. Claude Code and OpenCode receive their native output budget, and `@link-assistant/agent` receives its native sampling temperature. Unsupported options fail before launch.

### Added

- `LaunchOptions::gateway` (`GatewayOptions`) and the `--gateway-base-url` / `--gateway-router` / `--gateway-token-env` CLI flags route Claude Code (`ANTHROPIC_BASE_URL` + `apiKeyHelper`) and Codex (a `model_providers` entry with `env_key`) through an API gateway such as link-assistant/router. The token is read from the named environment variable and never placed on the command line; other tools reject the option. `build_child_environment_passing` always passes named variables to the child.

## [0.4.0] - 2026-10-22

### Added

- Hive Mind v2.39.5 usage-limit and agent error classification: `limit_resets_at`, `limit_window`, the `rate_limited` error type for server throttles, and recoverable agent tool errors.
- Usage-limit cross-check of failed runs from the Codex rollout (`apply_codex_rollout_usage_limit`, `can_resume_codex_session`) and the Claude transcript (`apply_claude_transcript_usage_limit`), reported in `limit_source`.
- Background tasks, post-result close (`close_timeout`, `background_wait`), signals and observed models in result metadata.
- `unset_env` removes inherited environment variables (`env -u`).
- `AgentTuiOptions::frames_on_write` and `recording` forward command-stream 1.9.0's terminal capture modes.

### Changed

- Update command-stream to 1.9.0 and refresh the minimum versions of the other crates.
- Use command-stream's `quote` helpers for `bash -c` and printf quoting.
- Sync the bundled model catalogue with Hive Mind v2.39.5; keep rolling Claude aliases and match model aliases case-insensitively; drop the withdrawn openai/formal-ai Codex aliases.

### Fixed

- Parse pretty-printed and concatenated JSON records.
- Explain a failed exit with a JSON error record on stderr when stdout has none (Agent prints its fatal errors there).
- Signal-aware exits, process-group termination and bounded pipe drain.
- Quote generic tool prompts like `escapeArg`.
- `execute_detached` starts the command in its own process group, like the JavaScript detached spawn, so Ctrl+C to the caller does not stop it.
- Prompt temp directories get a per-process sequence number, so controllers started in the same clock tick no longer fail with "File exists" (seen on macOS).

## [0.3.2] - 2026-10-16

### Added

- Controller cancellation and native session resume for Gemini and Agent.
- Native cache and reasoning usage fields and usage results for Qwen and Gemini.

### Changed

- Synchronize bundled model aliases and defaults with Hive Mind; preserve Claude's rolling Opus alias when executing.
- Report Codex input tokens excluding cached reads, exposed separately in `cacheReadTokens`.

### Fixed

- Drain stdout and stderr concurrently from process start, preserving output and streaming attached runs.
- Parse session, usage, and protocol errors from stdout independently of stderr diagnostics.
- Honor native final usage totals and incomplete or failed turn events; isolate parent metadata from subagent results.
- Use OpenCode's native `--session` resume flag and Agent's `--no-fork` mode.
- Quote shell arguments and working directories, use Claude's native print mode, and stop invoking cleanup when unregistering a signal handler.

### Changed
- Publish to crates.io through GitHub Actions trusted publishing (OIDC), falling back to the `CARGO_REGISTRY_TOKEN`/`CARGO_TOKEN` secrets when a trusted publishing token is unavailable.


## [0.2.7] - 2026-07-24

### Added

- Added enforceable read-only planning mode for supported tools and clear rejection for unsupported tools.

### Fixed

- Removed JavaScript command execution's dependency on runtime CDN imports, avoiding Deno CI failures when `esm.sh` is unavailable.

### Changed

- Synced model maps from hive-mind v1.57.2 (issue #22): Claude `opus` -> `claude-opus-4-7`; Codex default `gpt-5` -> `gpt-5.5` and added the `gpt-5.5/5.4/5.3/5.2/5.1` family; Agent default `minimax-m2.5-free` -> `nemotron-3-super-free` with `qwen3.6-plus-free` retained as deprecated.

### Added

- Added Rust package README metadata and language-specific GitHub Release tags.

### Fixed

- Fixed Rust CLI pass-through for Claude fallback, session, prompt append, verbose, and replay options.

### Fixed

- Pipe prompts for stdin-based tools through temporary prompt files during execution so large generated prompts are not embedded in nested shell commands.

### Added

- Added `--prompt-file` / `prompt_file` support for callers that already have prompt content on disk.

### Added

- Added native execution passthrough controls for Claude, Codex, OpenCode, and @link-assistant/agent, including custom executables, raw tool environment variables, raw tool arguments, and suppressible default safety bypass flags.

### Added

- Expose normalized result metadata on `AgentResult`, including success classification, session IDs, usage-limit details, summaries, cost estimates, stream token usage, sub-agent calls, and execution error information for `claude`, `codex`, `opencode`, and `agent`.
- Add `AgentResult::usage` for Rust parity with the JavaScript result shape.

### Fixed

- Fixed Rust release recovery when a GitHub release tag exists without a matching crates.io publication, and made Rust GitHub releases explicitly become the repository latest release.

### Fixed

- Added Qwen and Gemini prompt-file stdin handling plus native executable, environment, and raw argument passthrough parity.

### Added

- Map `--read-only` and `--plan-only` for the `agent` tool to its native `--permission-mode` (agent v0.24.0): `--read-only` → `readonly` and `--plan-only` → `plan`. The `agent` tool now supports enforceable read-only/planning mode instead of being rejected, and exposes typed `permission_mode` and `permission` (OpenCode-compatible JSON policy) passthrough options.

### Added

- Add a uniform per-command approval relay ("ask" mode). The new `--approve-each` flag (alias `--permission-mode ask`, `AgentOptions.approve_each`) maps to each backend's native per-command approval mechanism and relays native permission prompts as normalized `permission_request` events (carrying an opaque `id`, `tool`, `command`/`pattern`, `title`, and a `scope`), forwarding the consumer's normalized decision (`once` | `always` | `reject`) back in the native wire format. Supported (relayable) for `agent` (`--permission-mode ask` + `--input-format stream-json`, scope `session`) and `claude` (stream-json `can_use_tool`, scope `tool-input`); rejected with a clear error for `codex`, `qwen`, `gemini`, and `opencode`. Adds a `permissions` module (`normalize_permission_request`, `build_permission_response`, `PermissionRelay`, `permission_parity`, `supports_ask`, `ASK_DECISIONS`, `ask_scope`).

### Added

- Add real PTY-backed interactive agent capture with input, control-key, resize, unrolled transcripts, semantic events, and replay artifacts for Claude, Codex, OpenCode, Agent, Gemini, and Qwen.

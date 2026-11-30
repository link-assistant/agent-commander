# agent-commander

## 0.15.0

### Minor Changes

- Report the HTTP status of a failed API request the same way for every tool, and stop a run whose credential is refused:
  
  - `metadata.apiErrorStatus` is now set for Codex too, parsed from the `unexpected status NNN` text of its `turn.failed` / `error` events (issue #67).
  - The structured-output schema is passed to every tool without its top-level `$schema` dialect declaration, so Claude Code accepts zod 4 output (draft 2020-12) instead of failing with "no schema with key or ref" (issue #68).
  - New `failFastOnAuthError` option: on the first Claude `api_retry` event with status 401 or 403 the run is stopped and reported as `errorType: 'auth_refused'` with `apiErrorStatus` set, instead of retrying until the caller's timeout. It defaults to on for `gateway` runs. The new `metadata.apiRetryStatus` field records the status of the last `api_retry` event, and a run stopped during retries reports it as `apiErrorStatus` (issue #69).
  - On macOS, a process group whose last members are zombies answers `kill(-pgid)` with EPERM; the pipe-drain and SIGKILL-escalation timers no longer rethrow it as an uncaught error that crashed the host process.
  
  Add a `gateway` launch option (`--gateway-base-url` / `--gateway-router` with `--gateway-token-env`) that routes Claude Code (`ANTHROPIC_BASE_URL` + `apiKeyHelper`) and Codex (a `model_providers` entry with `env_key`) through an API gateway such as link-assistant/router. The token is read from the named environment variable and never placed on the command line; other tools reject the option.
  
  Library-mode safety (issues #59, #60):
  
  - `agent({ handleSignals: false })` and `start({ signalHandlers: false })` skip the SIGINT/SIGTERM handler, so a host service owns shutdown and calls `cancel()`. When the handler is on, concurrent runs share one listener per signal, and after cleanup the signal is handed back to the host: if the host listens for it, the host decides; otherwise the signal is re-raised so the process ends with 128 + N instead of `process.exit(0)`.
  - `toolOptions.extraEnv` values reach the child through the `spawn` environment and are no longer rendered as `env KEY=value` on the `bash -c` command line (docker isolation forwards them with `-e NAME`). New `toolOptions.env` (explicit replacement map) and `toolOptions.inheritEnv` (`true`, `false` or an allowlist of names) restrict what the child inherits; `buildChildEnvironment()` is exported.
  - Claude `systemPrompt` / `appendSystemPrompt` are written to 0600 temp files and passed as `--system-prompt-file` / `--append-system-prompt-file` (also in the Claude TUI capture). The `jsonSchema` of claude, qwen and codex is written to a temp file too (`--output-schema <file>` for codex).
  
  Sync with Hive Mind v2.39.5 (issue #55). Port Hive Mind's usage-limit and agent error classification: `limitResetsAt` and `limitWindow`; server throttles reported as the `rate_limited` error type; recoverable agent tool errors. When a failed Codex or Claude run did not report a usage limit in its output, the limit is now read from the Codex rollout or the Claude transcript, and `limitSource` says which (`canResumeCodexSession`, `applyCodexRolloutUsageLimit`, `applyClaudeTranscriptUsageLimit`). Exits are signal-aware and kill the whole process group. `stop({ closeTimeoutMs, backgroundWaitMs })` closes a process that lingers after its result. New metadata: background tasks, observed models and Claude API error details. `extraEnv` values of `null` unset inherited variables. Rolling Claude aliases are kept, and model aliases match case-insensitively. Pretty-printed and concatenated JSON records are parsed, and a failed run's error comes from a JSON error record on stderr when stdout has none (Agent prints its fatal errors there). `captureAgentTui` forwards command-stream 2.4's `frameMode` and `recording` options, and command quoting uses command-stream's `quoteForContext`. The model catalogue is synced, and the dev dependencies move to their latest majors. The rollout and transcript checks read the home directory only when `CODEX_HOME` or `CLAUDE_CONFIG_DIR` does not already say where to look, and fall back to `HOME` when Deno denies `os.homedir()`.
  
  Agent-control features that upcomputer and Hive Mind need (issue #57). New launch options, each mapped to the tool's native flag and rejected by tools without one:
  
  - `reasoningEffort`: Claude `--effort`, Codex `model_reasoning_effort`, OpenCode `--variant`.
  - `mcpConfig` and `strictMcpConfig`: Claude and Qwen `--mcp-config`, Codex `-c mcp_servers={…}`.
  - `additionalDirectories`: `--add-dir` / `--include-directories`.
  - `attachments`: Codex `--image`, OpenCode `--file`.
  - `jsonSchema`: Claude and Qwen `--json-schema`, Codex `--output-schema`.
  
  The matching CLI flags are `--reasoning-effort`, `--mcp-config`, `--strict-mcp-config`, `--add-dir`, `--attach` and `--json-schema`.
  
  New result metadata:
  
  - `usageWindows`: session, weekly and other subscription windows from Claude `rate_limit_event` and Codex `rate_limits`, or from the Codex rollout.
  - `contextUsage`: the context-window gauge.
  - `structuredOutput`: the schema-shaped answer.
  
  `liveInput: true` keeps stdin open for claude, qwen and agent, so `sendMessage(text, { images })`, `interrupt()` and `endInput()` can steer a running turn. `getToolVersion`, `parseToolVersion` and `compareVersions` probe CLI versions.
  
  Per-run `toolOverrides` replace a tool's command builder, parser, session-id, usage or error extractors, executable or capability flags, or drive a tool that is not registered. `escapeArg` is exported for override builders.
  
  Add `maxOutputTokens` and `temperature` launch options and capability metadata. Claude Code and OpenCode receive their native output budget, and `@link-assistant/agent` receives its native sampling temperature. Unsupported options fail before launch.

## 0.14.0

### Minor Changes

- Library-mode safety (issues #59, #60):

  - `agent({ handleSignals: false })` and `start({ signalHandlers: false })` skip the SIGINT/SIGTERM handler, so a host service owns shutdown and calls `cancel()`. When the handler is on, concurrent runs share one listener per signal, and after cleanup the signal is handed back to the host: if the host listens for it, the host decides; otherwise the signal is re-raised so the process ends with 128 + N instead of `process.exit(0)`.
  - `toolOptions.extraEnv` values reach the child through the `spawn` environment and are no longer rendered as `env KEY=value` on the `bash -c` command line (docker isolation forwards them with `-e NAME`). New `toolOptions.env` (explicit replacement map) and `toolOptions.inheritEnv` (`true`, `false` or an allowlist of names) restrict what the child inherits; `buildChildEnvironment()` is exported.
  - Claude `systemPrompt` / `appendSystemPrompt` are written to 0600 temp files and passed as `--system-prompt-file` / `--append-system-prompt-file` (also in the Claude TUI capture). The `jsonSchema` of claude, qwen and codex is written to a temp file too (`--output-schema <file>` for codex).

  Sync with Hive Mind v2.39.5 (issue #55). Port Hive Mind's usage-limit and agent error classification: `limitResetsAt` and `limitWindow`; server throttles reported as the `rate_limited` error type; recoverable agent tool errors. When a failed Codex or Claude run did not report a usage limit in its output, the limit is now read from the Codex rollout or the Claude transcript, and `limitSource` says which (`canResumeCodexSession`, `applyCodexRolloutUsageLimit`, `applyClaudeTranscriptUsageLimit`). Exits are signal-aware and kill the whole process group. `stop({ closeTimeoutMs, backgroundWaitMs })` closes a process that lingers after its result. New metadata: background tasks, observed models and Claude API error details. `extraEnv` values of `null` unset inherited variables. Rolling Claude aliases are kept, and model aliases match case-insensitively. Pretty-printed and concatenated JSON records are parsed, and a failed run's error comes from a JSON error record on stderr when stdout has none (Agent prints its fatal errors there). `captureAgentTui` forwards command-stream 2.4's `frameMode` and `recording` options, and command quoting uses command-stream's `quoteForContext`. The model catalogue is synced, and the dev dependencies move to their latest majors. The rollout and transcript checks read the home directory only when `CODEX_HOME` or `CLAUDE_CONFIG_DIR` does not already say where to look, and fall back to `HOME` when Deno denies `os.homedir()`.

  Agent-control features that upcomputer and Hive Mind need (issue #57). New launch options, each mapped to the tool's native flag and rejected by tools without one:

  - `reasoningEffort`: Claude `--effort`, Codex `model_reasoning_effort`, OpenCode `--variant`.
  - `mcpConfig` and `strictMcpConfig`: Claude and Qwen `--mcp-config`, Codex `-c mcp_servers={…}`.
  - `additionalDirectories`: `--add-dir` / `--include-directories`.
  - `attachments`: Codex `--image`, OpenCode `--file`.
  - `jsonSchema`: Claude and Qwen `--json-schema`, Codex `--output-schema`.

  The matching CLI flags are `--reasoning-effort`, `--mcp-config`, `--strict-mcp-config`, `--add-dir`, `--attach` and `--json-schema`.

  New result metadata:

  - `usageWindows`: session, weekly and other subscription windows from Claude `rate_limit_event` and Codex `rate_limits`, or from the Codex rollout.
  - `contextUsage`: the context-window gauge.
  - `structuredOutput`: the schema-shaped answer.

  `liveInput: true` keeps stdin open for claude, qwen and agent, so `sendMessage(text, { images })`, `interrupt()` and `endInput()` can steer a running turn. `getToolVersion`, `parseToolVersion` and `compareVersions` probe CLI versions.

  Per-run `toolOverrides` replace a tool's command builder, parser, session-id, usage or error extractors, executable or capability flags, or drive a tool that is not registered. `escapeArg` is exported for override builders.

  Add `maxOutputTokens` and `temperature` launch options and capability metadata. Claude Code and OpenCode receive their native output budget, and `@link-assistant/agent` receives its native sampling temperature. Unsupported options fail before launch.

## 0.13.0

### Minor Changes

- Library-mode safety (issues #59, #60):

  - `agent({ handleSignals: false })` and `start({ signalHandlers: false })` skip the SIGINT/SIGTERM handler, so a host service owns shutdown and calls `cancel()`. When the handler is on, concurrent runs share one listener per signal, and after cleanup the signal is handed back to the host: if the host listens for it, the host decides; otherwise the signal is re-raised so the process ends with 128 + N instead of `process.exit(0)`.
  - `toolOptions.extraEnv` values reach the child through the `spawn` environment and are no longer rendered as `env KEY=value` on the `bash -c` command line (docker isolation forwards them with `-e NAME`). New `toolOptions.env` (explicit replacement map) and `toolOptions.inheritEnv` (`true`, `false` or an allowlist of names) restrict what the child inherits; `buildChildEnvironment()` is exported.
  - Claude `systemPrompt` / `appendSystemPrompt` are written to 0600 temp files and passed as `--system-prompt-file` / `--append-system-prompt-file` (also in the Claude TUI capture). The `jsonSchema` of claude, qwen and codex is written to a temp file too (`--output-schema <file>` for codex).

  Sync with Hive Mind v2.39.5 (issue #55). Port Hive Mind's usage-limit and agent error classification: `limitResetsAt` and `limitWindow`; server throttles reported as the `rate_limited` error type; recoverable agent tool errors. When a failed Codex or Claude run did not report a usage limit in its output, the limit is now read from the Codex rollout or the Claude transcript, and `limitSource` says which (`canResumeCodexSession`, `applyCodexRolloutUsageLimit`, `applyClaudeTranscriptUsageLimit`). Exits are signal-aware and kill the whole process group. `stop({ closeTimeoutMs, backgroundWaitMs })` closes a process that lingers after its result. New metadata: background tasks, observed models and Claude API error details. `extraEnv` values of `null` unset inherited variables. Rolling Claude aliases are kept, and model aliases match case-insensitively. Pretty-printed and concatenated JSON records are parsed, and a failed run's error comes from a JSON error record on stderr when stdout has none (Agent prints its fatal errors there). `captureAgentTui` forwards command-stream 2.4's `frameMode` and `recording` options, and command quoting uses command-stream's `quoteForContext`. The model catalogue is synced, and the dev dependencies move to their latest majors. The rollout and transcript checks read the home directory only when `CODEX_HOME` or `CLAUDE_CONFIG_DIR` does not already say where to look, and fall back to `HOME` when Deno denies `os.homedir()`.

  Agent-control features that upcomputer and Hive Mind need (issue #57). New launch options, each mapped to the tool's native flag and rejected by tools without one:

  - `reasoningEffort`: Claude `--effort`, Codex `model_reasoning_effort`, OpenCode `--variant`.
  - `mcpConfig` and `strictMcpConfig`: Claude and Qwen `--mcp-config`, Codex `-c mcp_servers={…}`.
  - `additionalDirectories`: `--add-dir` / `--include-directories`.
  - `attachments`: Codex `--image`, OpenCode `--file`.
  - `jsonSchema`: Claude and Qwen `--json-schema`, Codex `--output-schema`.

  The matching CLI flags are `--reasoning-effort`, `--mcp-config`, `--strict-mcp-config`, `--add-dir`, `--attach` and `--json-schema`.

  New result metadata:

  - `usageWindows`: session, weekly and other subscription windows from Claude `rate_limit_event` and Codex `rate_limits`, or from the Codex rollout.
  - `contextUsage`: the context-window gauge.
  - `structuredOutput`: the schema-shaped answer.

  `liveInput: true` keeps stdin open for claude, qwen and agent, so `sendMessage(text, { images })`, `interrupt()` and `endInput()` can steer a running turn. `getToolVersion`, `parseToolVersion` and `compareVersions` probe CLI versions.

  Per-run `toolOverrides` replace a tool's command builder, parser, session-id, usage or error extractors, executable or capability flags, or drive a tool that is not registered. `escapeArg` is exported for override builders.

## 0.12.0

### Minor Changes

- Sync with Hive Mind v2.39.5 (issue #55). Port Hive Mind's usage-limit and agent error classification: `limitResetsAt` and `limitWindow`; server throttles reported as the `rate_limited` error type; recoverable agent tool errors. When a failed Codex or Claude run did not report a usage limit in its output, the limit is now read from the Codex rollout or the Claude transcript, and `limitSource` says which (`canResumeCodexSession`, `applyCodexRolloutUsageLimit`, `applyClaudeTranscriptUsageLimit`). Exits are signal-aware and kill the whole process group. `stop({ closeTimeoutMs, backgroundWaitMs })` closes a process that lingers after its result. New metadata: background tasks, observed models and Claude API error details. `extraEnv` values of `null` unset inherited variables. Rolling Claude aliases are kept, and model aliases match case-insensitively. Pretty-printed and concatenated JSON records are parsed, and a failed run's error comes from a JSON error record on stderr when stdout has none (Agent prints its fatal errors there). `captureAgentTui` forwards command-stream 2.4's `frameMode` and `recording` options, and command quoting uses command-stream's `quoteForContext`. The model catalogue is synced, and the dev dependencies move to their latest majors. The rollout and transcript checks read the home directory only when `CODEX_HOME` or `CLAUDE_CONFIG_DIR` does not already say where to look, and fall back to `HOME` when Deno denies `os.homedir()`.

  Agent-control features that upcomputer and Hive Mind need (issue #57). New launch options, each mapped to the tool's native flag and rejected by tools without one:

  - `reasoningEffort`: Claude `--effort`, Codex `model_reasoning_effort`, OpenCode `--variant`.
  - `mcpConfig` and `strictMcpConfig`: Claude and Qwen `--mcp-config`, Codex `-c mcp_servers={…}`.
  - `additionalDirectories`: `--add-dir` / `--include-directories`.
  - `attachments`: Codex `--image`, OpenCode `--file`.
  - `jsonSchema`: Claude and Qwen `--json-schema`, Codex `--output-schema`.

  The matching CLI flags are `--reasoning-effort`, `--mcp-config`, `--strict-mcp-config`, `--add-dir`, `--attach` and `--json-schema`.

  New result metadata:

  - `usageWindows`: session, weekly and other subscription windows from Claude `rate_limit_event` and Codex `rate_limits`, or from the Codex rollout.
  - `contextUsage`: the context-window gauge.
  - `structuredOutput`: the schema-shaped answer.

  `liveInput: true` keeps stdin open for claude, qwen and agent, so `sendMessage(text, { images })`, `interrupt()` and `endInput()` can steer a running turn. `getToolVersion`, `parseToolVersion` and `compareVersions` probe CLI versions.

  Per-run `toolOverrides` replace a tool's command builder, parser, session-id, usage or error extractors, executable or capability flags, or drive a tool that is not registered. `escapeArg` is exported for override builders.

## 0.11.1

### Patch Changes

- 2dc76cd: Update the installed command-stream dependency to ^2.4.0 so apostrophes and pipe characters in quoted arguments are preserved instead of being interpreted as pipeline commands.

  Node.js 22 or later is now required, matching command-stream 2.4.0's runtime requirement.

  Deno on Windows needs `--allow-sys=osRelease` for terminal color detection; the test commands and CI workflow now include this scoped permission.

## 0.11.0

### Minor Changes

- e18b4c6: Sync the six tool catalogues with Hive Mind, preserve Claude's rolling Opus execution alias, and correct native resume for Gemini, OpenCode and Agent, and add controller cancellation. Fix native usage totals, cached Codex input accounting, stdout-only protocol parsing, incomplete-turn detection, scoped subagent metadata, shell quoting, and UTF-8 streaming. Cached input is now reported separately from fresh Codex input in `cacheReadTokens`.

## 0.10.1

### Patch Changes

- f1238e7: Remove the obsolete development-only patch lifecycle from published packages so clean consumer installs succeed, and require the released command-stream renderer fixes.

## 0.10.0

### Minor Changes

- d44d5e6: Expose terminal artifact rendering and format options, default agent captures
  to publishable 4:3 geometry, and include GIF replay fallbacks.

## 0.9.1

### Patch Changes

- b19e3f9: Add pre-prompt TUI interactions for first-run and workspace-trust dialogs, and
  default interactive launches to `TERM=xterm-256color` while preserving explicit
  caller overrides.

## 0.9.0

### Minor Changes

- c9623a8: Add cross-client real-TUI launch, input and resize control, semantic transcript
  normalization, and terminal artifact capture backed by command-stream.

## 0.8.0

### Minor Changes

- 5dbc0a3: Add a uniform per-command approval relay ("ask" mode). The new `--approve-each` flag (alias `--permission-mode ask`, library `approveEach`) maps to each backend's native per-command approval mechanism and relays native permission prompts to the consumer as normalized `permission_request` NDJSON events (carrying an opaque `id`, `tool`, `command`/`pattern`, `title`, and a `scope`), forwarding the consumer's normalized decision (`once` | `always` | `reject`) back to the native CLI in its own wire format. Supported (relayable) for `agent` (`--permission-mode ask` + `--input-format stream-json`, scope `session`) and `claude` (stream-json `can_use_tool`, scope `tool-input`); rejected with a clear error for `codex`, `qwen`, `gemini`, and `opencode`, which have no drivable JSON handshake. Exposes a `permissions` module (`normalizePermissionRequest`, `buildPermissionResponse`, `PermissionRelay`, `PERMISSION_PARITY`, `supportsAsk`, `ASK_DECISIONS`, `ASK_SCOPE`).

## 0.7.0

### Minor Changes

- de0cfbf: Map `--read-only` and `--plan-only` for the `agent` tool to its native `--permission-mode` (agent v0.24.0): `--read-only` → `readonly` and `--plan-only` → `plan`. The `agent` tool now supports enforceable read-only/planning mode instead of being rejected, and exposes typed `permissionMode` and `permission` (OpenCode-compatible JSON policy) passthrough options.

## 0.6.2

### Patch Changes

- 118fb3f: Fix `metadata.success=false` / `metadata.limitReached=true` false positives on successful Claude runs. The usage-limit detector no longer matches the bare `ratelimit` substring inside Anthropic HTTP header names (e.g. `anthropic-ratelimit-unified-5h-reset`) emitted in `--output-format stream-json`, and now trusts an explicit structured `result` success message over the raw-text scan.

## 0.6.1

### Patch Changes

- ac30054: Add Qwen and Gemini prompt-file stdin handling plus native executable, environment, and raw argument passthrough parity.

## 0.6.0

### Minor Changes

- f3c9ebc: Expose native execution passthrough controls for Claude, Codex, OpenCode, and @link-assistant/agent, including custom executables, raw tool environment variables, raw tool arguments, and suppressible default safety bypass flags.

## 0.5.0

### Minor Changes

- 80f26b4: Expose normalized `metadata` on agent results with success classification, session IDs, usage-limit details, summaries, cost estimates, token usage, sub-agent calls, and execution error information for `claude`, `codex`, `opencode`, and `agent`.

## 0.4.3

### Patch Changes

- f914440: ### Fixed
  - Pipe prompts for stdin-based tools through temporary prompt files during execution so large generated prompts are not embedded in nested shell commands.

  ### Added
  - Added `--prompt-file` / `promptFile` support for callers that already have prompt content on disk.

## 0.4.2

### Patch Changes

- 5ca235f: Add JavaScript package README metadata, language-specific GitHub Release tags, and cross-language release documentation.

## 0.4.1

### Patch Changes

- a310e7d: Expose a repository-root npm package manifest for GitHub dependency installs and align JavaScript release publishing with the dedicated js.yml workflow.

## 0.4.0

### Minor Changes

- 6d5f7fe: Sync model maps from hive-mind v1.57.2 (issue #22):
  - Claude: `opus` now resolves to `claude-opus-4-7` (was `claude-opus-4-6`); add `opus-4-7` and `claude-opus-4-7` aliases. `opus-4-6` retained for backward compatibility.
  - Codex: add `gpt-5.5` family (and `gpt-5.4`, `gpt-5.3-codex`, `gpt-5.3-codex-spark`, `gpt-5.2`, `gpt-5.2-codex`, `gpt-5.1-codex-max`); default model changed from `gpt-5` to `gpt-5.5`.
  - Agent: add `nemotron-3-super-free` (NVIDIA hybrid Mamba-Transformer); default model changed from `minimax-m2.5-free` to `nemotron-3-super-free`; mark `qwen3.6-plus-free` as deprecated (kept for backward compatibility).

## 0.3.0

### Minor Changes

- 921bcd6: Add enforceable read-only planning mode for supported tools and reject unsupported tools.

## 0.2.0

### Minor Changes

- cca4668: Add Qwen Code CLI support
  - Added new `qwen` tool configuration for Qwen Code CLI (Alibaba's AI coding agent)
  - Supports stream-json output format for real-time NDJSON streaming
  - Supports auto-approval mode with `--yolo` flag (enabled by default)
  - Supports session management with `--resume` and `--continue` options
  - Supports context options like `--all-files` and `--include-directories`
  - Supports `--include-partial-messages` for real-time UI updates
  - Added model aliases: `qwen3-coder`, `coder`, `gpt-4o`
  - Added comprehensive tests for the new Qwen tool

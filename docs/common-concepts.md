# Shared Concepts

`agent-commander` has JavaScript and Rust implementations. The packages should keep the same user-facing behavior for common agent orchestration concepts, even when language-specific APIs differ.

## Tools

Both packages support these tool names:

| Tool       | Purpose                   | Read-only mode                                        |
| ---------- | ------------------------- | ----------------------------------------------------- |
| `claude`   | Anthropic Claude Code CLI | `--permission-mode plan`                              |
| `codex`    | OpenAI Codex CLI          | `--sandbox read-only`                                 |
| `opencode` | OpenCode CLI              | permission deny rules                                 |
| `qwen`     | Qwen Code CLI             | `--approval-mode plan`                                |
| `gemini`   | Gemini CLI                | `--approval-mode plan`                                |
| `agent`    | @link-assistant/agent     | `--permission-mode readonly` (`--plan-only` → `plan`) |

Unsupported tools can still be executed through the generic command builder, but read-only planning mode is rejected unless the tool has an enforceable native restriction.

## Per-command approval (ask mode)

Both packages support a uniform `--approve-each` flag (alias: `--permission-mode ask`) that asks the consumer to approve each command the agent wants to run, mapping to the backend's native per-command approval mechanism. When the backend exposes a drivable JSON handshake, each native permission request is relayed to the consumer as a normalized `permission_request` NDJSON event (with an opaque `id`, the `tool`, the resolved `command`/`pattern`, a `title`, and a `scope`); the consumer answers with a normalized `permission_response` carrying a decision of `once`, `always`, or `reject`, which is forwarded back to the native CLI in its own wire format.

`scope` documents what an `always`/allow decision attaches to — it deliberately differs per backend, so consumers should not assume a session-wide grant everywhere.

| Tool       | Native mechanism                                         | Scope              | Relay | Notes                                                                                                                  |
| ---------- | -------------------------------------------------------- | ------------------ | ----- | ---------------------------------------------------------------------------------------------------------------------- |
| `agent`    | `--permission-mode ask` (+ `--input-format stream-json`) | `session`          | ✅    | Native JSON `permission_request`/`permission_response` protocol; `once` \| `always` \| `reject` map 1:1.               |
| `claude`   | `--permission-mode default` (stream-json `can_use_tool`) | `tool-input`       | ✅    | `control_request`/`control_response` handshake; no session-wide `always`, so `once` and `always` both allow this call. |
| `codex`    | `--ask-for-approval` (coupled with `--sandbox`)          | `sandbox-coupled`  | ❌    | Approval is coupled with the sandbox policy and not exposed as a tool-agnostic JSON request/response stream.           |
| `qwen`     | `--approval-mode default`                                | `interactive-only` | ❌    | Headless mode has no relayable per-command JSON approval handshake.                                                    |
| `gemini`   | `--approval-mode default`                                | `interactive-only` | ❌    | No JSON stdin channel (prompt is passed via `-p`), so approvals cannot be relayed.                                     |
| `opencode` | `OPENCODE_PERMISSION` (static `{edit,bash,task}` policy) | `static-policy`    | ❌    | Only a static up-front policy is available; there is no per-command request/response relay.                            |
| `agy` / `antigravity` | No approval relay | — | ❌ | Use plan mode to restrict changes. |

Only `agent` and `claude` can drive the handshake (`relay = ✅`). For every other tool, `--approve-each` is rejected up front with a clear error — the same pattern `--read-only` uses for tools without an enforceable native restriction.

## Launch options

Both packages map launch options to native per-run controls. Unsupported options fail before the tool starts, and the error names the requested tool. `getLaunchCapabilities(toolConfig)` / `launch_capabilities(tool)` report the matrix below.

| Option (JS / Rust / CLI)                                                                       | `claude`                                                 | `codex`                                 | `opencode`                               | `qwen`                  | `gemini`                | `agent`         | `agy` / `antigravity` |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------- | --------------------------------------- | ---------------------------------------- | ----------------------- | ----------------------- | --------------- | --- |
| `reasoningEffort` / `launch.reasoning_effort` / `--reasoning-effort`                           | `--effort`                                               | `--effort` (legacy `-c` fallback)            | `--variant`                              | ❌                      | ❌                      | ❌              | `--effort` |
| `maxOutputTokens` / `launch.max_output_tokens` / `--max-output-tokens`                         | `CLAUDE_CODE_MAX_OUTPUT_TOKENS`                          | ❌                                      | `OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX` | ❌                      | ❌                      | ❌              | ❌ |
| `temperature` / `launch.temperature` / `--temperature`                                         | ❌                                                       | ❌                                      | ❌                                       | ❌                      | ❌                      | `--temperature` | ❌ |
| `mcpConfig` / `launch.mcp_config` / `--mcp-config`                                             | `--mcp-config`                                           | `-c mcp_servers={...}` (inline JSON)    | ❌                                       | `--mcp-config`          | ❌                      | ❌              | ❌ |
| `strictMcpConfig` / `launch.strict_mcp_config` / `--strict-mcp-config`                         | `--strict-mcp-config`                                    | ❌ (overrides merge with `config.toml`) | ❌                                       | ❌                      | ❌                      | ❌              | ❌ |
| `additionalDirectories` / `launch.additional_directories` / `--add-dir`                        | `--add-dir`                                              | `exec --add-dir`                        | ❌                                       | `--include-directories` | `--include-directories` | ❌              | `--add-dir` |
| `attachments` / `launch.attachments` / `--attach`                                              | ❌ (live-input images)                                   | `--image` (`exec` and `exec resume`)    | `run --file`                             | ❌ (live-input images)  | ❌                      | ❌              | ❌ |
| `jsonSchema` / `launch.json_schema` / `--json-schema`                                          | `--json-schema`                                          | `--output-schema <(printf ...)`         | ❌                                       | `--json-schema`         | ❌                      | ❌              | ❌ |
| `gateway` / `launch.gateway` / `--gateway-base-url`, `--gateway-router`, `--gateway-token-env` | `ANTHROPIC_BASE_URL` + `--settings {"apiKeyHelper":...}` | `-c model_provider=...` (5–6 overrides) | `OPENCODE_CONFIG_CONTENT` | ❌ | ❌ | `LINK_ASSISTANT_AGENT_CONFIG_CONTENT` | ❌ |
| `timeoutMs` / `timeout` / `--timeout-ms` | Yes | Yes | Yes | Yes | Yes | Yes | Yes |

The output-token budget is a positive integer up to `9,007,199,254,740,991`. Claude Code and OpenCode receive it in their child environment. The typed option takes precedence over an inherited or caller-supplied value for the same variable. The bound applies to individual model responses. The native CLI and model can impose lower limits. Temperature accepts finite non-negative numbers, including zero, and the model provider determines its supported range.

Codex's context-window and compaction settings control input accounting. Its current model request has neither an output-token cap nor a temperature field. Qwen and Gemini expose sampling settings through their own configuration files, so the launch options are rejected for those tools. OpenCode samples using its selected agent's configuration. [Codex request construction](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/core/src/client.rs#L1377), [Qwen model configuration](https://github.com/QwenLM/qwen-code/blob/v0.28.7/packages/cli/src/utils/modelConfigUtils.ts), [Gemini generation settings](https://github.com/google-gemini/gemini-cli/blob/v0.71.1/docs/cli/generation-settings.md), [OpenCode request construction](https://github.com/anomalyco/opencode/blob/v1.19.6/packages/opencode/src/session/llm/request.ts#L123).

`mcpConfig` takes a file path, inline JSON or (JavaScript) a `{mcpServers}` object. Codex receives the servers as one TOML `-c mcp_servers={...}` override: `headers` becomes `http_headers` and the transport `type` is implied by `command` or `url`. The TOML encoder in Rust writes keys in sorted order. Attachment paths that are relative resolve against the working directory; each path gets its own flag, because both native flags take several values.

### Read-only inputs

Pass `inputFiles` / `launch.input_files` or repeat `--input-file` for JSON, text, PDFs, or images. Paths resolve against the working directory. The controller copies each file into a private directory for the run, disambiguates matching basenames, and adds a manifest to the initial prompt. OpenCode also receives `--file`, Codex receives `--image` for image files, and Claude receives `--add-dir`. An unregistered tool needs to declare file support before it can receive this option.

The original PDF is available as staged bytes. For PDFs up to 16 MiB and 100 pages, the controller also tries to extract up to 2 MiB of selectable text. Scanned pages require a PDF-capable tool or text supplied by the caller. The controller removes the copies when it collects an attached run.

Combining `readOnly` / `read_only` with staged inputs requires Docker isolation. The controller applies the native tool policy, mounts the inputs and any prompt or schema files as read-only, and omits the workspace mount. Docker images and explicit additional mounts can contain other files. Direct and Screen launches reject the combination before starting the tool.

### Built-in web tools

`webAccess` / `launch.web_access` or `--web-access` / `--no-web-access` switches native web search and fetch on or off. An omitted setting preserves native defaults. Claude uses WebSearch and WebFetch tool controls. Codex sets `web_search` to `live` or `disabled` and advertises standalone search when enabled with a gateway. OpenCode and Agent receive permission rules for their built-in web tools, with explicit tool removal for Agent when disabled. Gemini, Qwen and unknown tools reject the switch. The setting governs built-in web tools. Use `dockerNetwork` / `--docker-network` for container network isolation.

Claude accepts `--tools ""` when web access is disabled. Other tool lists and the default set receive `WebSearch` and `WebFetch` deny rules alongside any existing `--disallowedTools` rules. Enabling web access requires an explicit tool list to contain both web tools or use `default`, and deny rules must permit both.

The controller checks OpenCode's resolved permissions before sending the prompt and rejects conflicting agent policies. The switch requires a new local OpenCode session with its workspace selected through the launcher's working directory.

### Codex pricing estimates

Set `pricing` on the JS or Rust controller with exact, case-sensitive Codex model IDs and rates for uncached input, cached input, and output. Rates are USD per million tokens. Agent Commander applies the rates to normalized stream counters and stores the result in `pricingInfo` / `pricing_info` with source `token-estimate`. Prices are caller-supplied. With an unknown model, missing usage, or invalid rates, the field is empty.

### API gateway

`gateway` (`{ baseUrl, tokenEnv }` or `{ router, tokenEnv }`, optionally with `standaloneWebSearch`; `GatewayOptions { base_url, router, token_env, standalone_web_search }` in Rust; `--gateway-base-url URL` or `--gateway-router ORIGIN` with `--gateway-token-env NAME` and `--[no-]gateway-standalone-web-search` on the CLI) sends a tool's model traffic to an API gateway such as [link-assistant/router](https://github.com/link-assistant/router). `tokenEnv` names the environment variable that holds the gateway token. The token value never appears on the command line:

- Claude Code gets `ANTHROPIC_BASE_URL=<url>` and `--settings '{"apiKeyHelper":"printenv <TOKEN_ENV>"}'`. Its credential variables (`ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY`) are unset with `env -u` so they cannot outrank the helper, unless one of them is the token variable itself. A caller's own `--settings` would replace this one, and `printenv` needs a Unix shell.
- Codex gets five `-c` overrides: `model_provider="agent_commander_gateway"` and, for that provider, `name`, `base_url`, `env_key="<TOKEN_ENV>"` and `wire_api="responses"`. Codex reads the token from the named variable. When the gateway serves Codex's standalone search route (`POST <base_url>/alpha/search`), a sixth override `supports_standalone_web_search=true` is added. This is the default for `router`, because link-assistant/router serves that route; for `baseUrl` it is off unless `standaloneWebSearch: true` (`--gateway-standalone-web-search`) is set, and `standaloneWebSearch: false` (`--no-gateway-standalone-web-search`) turns it off for `router` (issue #74). Codex 0.172 sends no hosted `web_search` tool to a Responses Lite model. It installs the standalone `web.run` tool instead, but only for the built-in OpenAI provider or a provider with this flag, so without it a Lite model behind the gateway has no web search tool at all. Non-Lite models still get the hosted `web_search` tool unless the caller also enables Codex's `standalone_web_search` feature. Claude Code ignores the option.
- Agent and OpenCode get an `@ai-sdk/openai-compatible` provider named `agent_commander_gateway`. The library merges it into the child's `LINK_ASSISTANT_AGENT_CONFIG_CONTENT` or `OPENCODE_CONFIG_CONTENT` JSON. Set `model` or `--model` to the gateway's model ID. An existing `model` in the inline config also works. The native CLI receives `agent_commander_gateway/<model>` and the gateway receives the original ID, including any slashes. Agent gets the key in its child environment config. OpenCode resolves an environment reference in its config.
- The `router` preset appends `/api/services/anthropic` for Claude Code, `/api/services/codex/v1` for Codex and `/api/services/openai/v1` for Agent and OpenCode. `baseUrl` and `router` are mutually exclusive.

The base URL must be an `http(s)` URL with a host and without credentials, a query or a fragment; trailing slashes are removed. `tokenEnv` must be a valid variable name. The token variable is always passed to the child, even when `inheritEnv` restricts the inherited environment, and Docker isolation forwards it with `-e NAME`. A real run fails before the tool starts when the variable is unset or empty; `--dry-run` only prints the command. Qwen Code and Gemini CLI reject the gateway option. `getLaunchCapabilities` / `launch_capabilities` report `gateway`. The interactive TUI path does not apply launch options, including `gateway`.

### Structured output

`jsonSchema` (a JSON Schema object or its JSON text; JSON text in Rust and on the CLI) asks the tool to shape its final answer to the schema. The answer is reported as `metadata.structuredOutput` / `metadata.structured_output`:

- Claude Code reads the schema from `--json-schema` and reports the answer as `structured_output` on the `result` message. Its schema argument is limited to 131,071 UTF-8 bytes after compact serialization. Agent-commander shares repeated subschemas using root `$defs` and `$ref` when that saves bytes and preserves existing references. Schemas that still exceed the limit fail before launch with `json_schema_too_large` and both byte counts.
- Qwen Code takes the same flag and reports `structured_result`. A value starting with `@` would be read as a file path, so the schema is always passed as a JSON literal.
- Codex `--output-schema` takes a file. The schema is passed as a bash process substitution, `--output-schema <(printf '%s' '<schema>')`, so no temporary file is left behind; codex 0.163 reads `/dev/fd/N` in `exec` and `exec resume`. Codex has no structured field: when a schema was requested, the final `agent_message` (or, without `--json`, the printed final message) is parsed as JSON.

The value is `null` / `None` when no structured answer was found or the Codex answer is not JSON. Gemini 0.64, OpenCode 1.19 and agent 0.26 have no schema flag, so they reject the option. `extractStructuredOutput` / `extract_structured_output` are exported for callers that read the streams themselves. Rust compacts the schema with `serde_json`, which writes object keys in sorted order.

A top-level `$schema` dialect declaration is dropped before the schema reaches any tool (issue #68). Claude Code validates the schema with Ajv's default draft-07 instance, so the draft 2020-12 URI that zod 4's `z.toJSONSchema()` writes fails with `no schema with key or ref "https://json-schema.org/draft/2020-12/schema"`. The declaration carries no constraint; nested `$schema` keys are kept.

## Docker isolation

Use an image containing Bash and the selected agent CLI. The working directory is mounted at the same path inside the container. Temporary files prepared for the tool and a supplied prompt file are mounted read-only. Docker receives the names of explicitly supplied child variables and any gateway variables. The Docker client reads their values from its environment.

```bash
start-agent --tool claude --working-directory /tmp/project --prompt "Summarize this project" \
  --isolation docker --container-name summarize --docker-image my-claude-image \
  --docker-network model-egress --docker-memory 512m --docker-cpus 1.5 \
  --docker-arg=--label --docker-arg='job=summarize project'
```

JavaScript uses `dockerImage`, `dockerNetwork`, `dockerMemory`, `dockerCpus`, `dockerArgs` and `dockerKeepContainer`. Rust takes `docker: DockerOptions` with `image`, `network`, `memory`, `cpus`, `args` and `keep_container`. Each extra argument is one Docker argv entry. Use `--docker-network none` for offline work. Select a network that can reach the gateway for model calls.

Attached runs collect output via `stop()`. Docker opens stdin for live input and allocates a TTY for plain terminal output when the controller is not piping input. Docker removes the container after it exits. Use `--docker-keep-container` to retain it, or `--detached` to let it run independently. Use `stop-agent --isolation docker --container-name summarize` to stop a detached container.

## Run deadlines

Set `timeoutMs` on `agent()` or `start()` in JavaScript, or `timeout: Some(Duration::from_millis(...))` on `AgentOptions` or `AgentStartOptions` in Rust. The CLI accepts `--timeout-ms`. The deadline starts when the child launches. It applies to attached runs, including those with output streaming disabled. `getLaunchCapabilities` reports `timeoutMs` and `launch_capabilities` reports `timeout`.

On expiry the controller signals the process group on Unix, the immediate child on Windows, or the container under Docker isolation. It allows up to `closeTimeoutMs` / `close_timeout` / `--close-timeout-ms` (5 seconds by default) for graceful exit before forcing termination. Set the grace at start if you might defer calling `stop()`. The result includes captured output and partial usage, with `exitCode: null` / `exit_code: None` and an error type of `timeout`. The CLI uses exit status `124`.

## API errors

`metadata.apiErrorStatus` / `api_error_status` is the HTTP status of the request that failed the run, whatever the tool:

- Claude: `result.api_error_status`.
- Codex has no structured field; the status is parsed from the `unexpected status NNN` text of its `turn.failed` event, or of its last `error` event when the turn did not complete (issue #67). A reconnect that recovered does not set it.
- A Claude run stopped while it was retrying (no `result` event) reports the status of the last `system/api_retry` event.

`metadata.apiRetryStatus` / `api_retry_status` is the status of the last Claude `api_retry` event, also after a retry that recovered (issue #69).

Claude retries a 401/403 up to its `max_retries` with back-off, which can outlast the caller's timeout although the credential cannot become valid. With `failFastOnAuthError: true` (`AgentOptions::fail_fast_on_auth_error = Some(true)`), the first `api_retry` event with status 401 or 403 ends stdin and stops the process; the run reports `errorType: 'auth_refused'`, `apiErrorStatus` set to that status, and the message `API request refused with status 401 (...); stopped at retry 1/10 by failFastOnAuthError`. It defaults to on for `gateway` runs, whose token is fixed for the run, and off otherwise. The helpers `httpStatusFromErrorText`, `codexApiErrorStatus`, `apiRetryStatus`, `authRefusalStatus` and `resolveApiErrorStatus` (snake_case in Rust) are exported.

## Tool version probe

`getToolVersion({ tool, executable, minimumVersion })` / `get_tool_version(tool, executable, minimum_version)` run `<tool> --version` (`buildVersionCommand` / `build_version_command`) and return `{ tool, installed, version, raw, meetsMinimum }`. `installed` is false when the shell cannot find or run the executable (exit 126 or 127). `version` is the first `x.y.z` in the output without a leading `v`. `meetsMinimum` is `null` / `None` when no minimum was asked for. `compareVersions` / `compare_versions` order versions, with a pre-release lower than its release.

## Usage windows and context usage

Result metadata carries two normalized views next to the token totals:

- `usageWindows` / `usage_windows`: subscription windows as `{ id, kind, label, usedPercent, resetsAt, windowDurationMins }`, where `kind` is `session`, `weekly`, `monthly` or `other`, `usedPercent` is 0-100 and `resetsAt` is in epoch seconds. Claude streams them as `rate_limit_event` messages (`five_hour` is the session window, every `seven_day*` type is weekly). Codex writes `rate_limits.primary` / `secondary` to its rollout `token_count` events, which `stop()` reads after the run because `codex exec --json` does not print them. App-server `account/rateLimits/*` notifications are recognized too.
- `contextUsage` / `context_usage`: how full the context window is, as `{ usedTokens, peakTokens, maxTokens, usedPercent, model, compactions }`. For Claude and Qwen a request fills input + cache writes + cache reads + output tokens. Sub-agent messages (`parent_tool_use_id`) are skipped, and `maxTokens` comes from the result's `modelUsage[model].contextWindow`. For Codex, `stop()` reads `last_token_usage.total_tokens` and `model_context_window` from the rollout. `compactions` counts `compact_boundary` messages. The value is `null` / `None` when the run reported no token usage.

The extractors are public for callers that read the streams themselves: `extractUsageWindows`, `usageWindowsFromMessage`, `mergeUsageWindows`, `extractContextUsage` and `contextReadingFromMessage` (snake_case in Rust).

## Live input

`liveInput: true` / `live_input: true` keeps the tool's stdin open as a stream-json channel for an attached run using direct execution or Docker. The prompt becomes the first frame and JSON output is forced.

| Tool     | `sendMessage` / `send_message`       | `interrupt`                   | Notes                                                                        |
| -------- | ------------------------------------ | ----------------------------- | ---------------------------------------------------------------------------- |
| `claude` | text or content blocks (text, image) | `control_request` `interrupt` | Claude can read a queued message during the running turn.                    |
| `qwen`   | text or content blocks               | `control_request` `interrupt` | Qwen turns non-text blocks into JSON text.                                   |
| `agent`  | text                                 | ❌ (stop the agent instead)   | The message runs after the current turn.                                     |
| `agy` or `antigravity` | text | ❌ | Requires a version with `--input-format stream-json`. |
| others   | ❌                                   | ❌                            | `codex`, `opencode` and `gemini` read a plain prompt, so `liveInput` throws. |

`endInput()` / `end_input()` closes stdin so the tool finishes the queued input and exits; `stop()` and `cancel()` also close it. In JavaScript, a run that also relays permission requests keeps stdin open until the last turn reports its result.

## Isolation

The shared isolation modes are:

- `none`: run the command directly in the working directory.
- `screen`: wrap the command in a named GNU Screen session.
- `docker`: run the command in a container with the working directory mounted.

`--dry-run` should print the command that would be executed without starting a process.

## Prompt Input

Both packages accept `--prompt <text>` / `prompt` for short prompts and `--prompt-file <path>` / `promptFile` / `prompt_file` for prompt content already stored on disk.

For `claude`, `codex`, `opencode`, `agent`, `qwen`, and `gemini`, the controllers also write in-memory prompts to temporary files at execution time and pipe those files into stdin. This keeps large generated prompts out of nested shell command strings while preserving the public API used by hive-mind and similar orchestrators.

For `codex`, `opencode`, `agent`, `qwen`, and `gemini`, the temporary file contains the system prompt followed by a blank line and then the user prompt. For `claude`, the temporary file contains the user prompt and the system prompt remains a Claude CLI system-prompt argument.

## Native Tool Passthrough

Both packages expose raw passthrough controls for the native commands for all six tools. These controls cover fast-moving upstream features without forcing every native CLI option into agent-commander's typed API:

- JavaScript `toolOptions.executable` / Rust `AgentOptions.executable` / CLI `--tool-executable`
- JavaScript `toolOptions.extraEnv` / Rust `AgentOptions.extra_env` / CLI `--tool-env KEY=VALUE`
- JavaScript `toolOptions.extraArgs` / Rust `AgentOptions.extra_args` / CLI `--tool-arg`
- JavaScript `toolOptions.skipDefaultSafetyFlags` / Rust `AgentOptions.skip_default_safety_flags` / CLI `--skip-default-safety-flags`

Passthrough environment variables are attached to the native tool side of prompt pipelines, so `cat prompt.txt | env KEY=value codex exec ...` applies `KEY` to `codex` without altering prompt-file reads. Raw arguments are appended after typed arguments, allowing callers to override or extend native CLI behavior such as MCP config, reasoning config, permission modes, sandbox modes, approval modes, and custom config paths.

Claude and Codex builders also expose typed `permissionMode` / `permission_mode`, `sandboxMode` / `sandbox_mode`, and `approvalMode` / `approval_mode` fields for callers that build commands directly. The `agent` builder exposes typed `permissionMode` / `permission_mode` (`auto` | `plan` | `readonly` | `ask`) and an OpenCode-compatible `permission` / `permission` JSON policy. `--read-only` maps to `readonly` and `--plan-only` maps to `plan` for `agent`.

## Tool overrides

When a built-in part of a tool breaks or is missing, a caller can replace it for one run without waiting for a release (issue #57). JavaScript takes `toolOverrides` and Rust takes `AgentOptions.tool_overrides` / `AgentCommandOptions.overrides` (`ToolOverrides`).

| Part                 | JavaScript (`toolOverrides`)                                                                                                                                             | Rust (`ToolOverrides`)                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| Command builder      | `buildCommand(options)`                                                                                                                                                  | `build_command: Arc<dyn Fn(&AgentCommandOptions) -> String>` |
| Output parser        | `parseOutput({ output })`                                                                                                                                                | `parse_output: Arc<dyn Fn(&str) -> Vec<Value>>`              |
| Session ID extractor | `extractSessionId({ output })`                                                                                                                                           | `extract_session_id: Arc<dyn Fn(&str) -> Option<String>>`    |
| Usage extractor      | `extractUsage({ output })`                                                                                                                                               | `extract_usage: Arc<dyn Fn(&str) -> Option<Value>>`          |
| Launch capabilities  | `supportsReasoningEffort`, `supportsMcpConfig`, `supportsStrictMcpConfig`, `supportsAdditionalDirectories`, `supportsAttachments`, `supportsGateway`, `reasoningEfforts` | `launch_capabilities: Option<LaunchCapabilities>`            |
| Anything else        | any other tool configuration field, such as `detectErrors`                                                                                                               | -                                                            |

- A builder returns the native command. The `cd` into the working directory and the isolation wrapper still apply. To extend a built-in, call it first: `tools.claude.buildCommand(options)` in JavaScript, or `build_base_command(&options)` in Rust.
- `escapeArg` / `escape_arg` quote values for the shell command a builder returns.
- A parser override also replaces the messages streamed during the run.
- With a builder, the override drives a tool that is not registered. The result metadata still uses the generic rules for such a tool.
- `resolveToolConfig({ toolName, toolOverrides })` returns the merged JavaScript configuration. The registered `tools` stay unchanged.
- Overrides do not relax read-only, plan-only or per-command approval. Those modes stay limited to tools with a native, enforceable switch.

The overrides complement the [native tool passthrough](#native-tool-passthrough) controls.

## Claude Options

Both packages expose Claude-specific options for model fallback, session management, prompt appending, verbose mode, and replaying user messages:

- `appendSystemPrompt` / `append_system_prompt`
- `fallbackModel` / `fallback_model`
- `sessionId` / `session_id`
- `forkSession` / `fork_session`
- `verbose`
- `replayUserMessages` / `replay_user_messages`

The CLI spellings are kebab-case: `--append-system-prompt`, `--fallback-model`, `--session-id`, `--fork-session`, `--verbose`, and `--replay-user-messages`.

## Releases

The repository publishes separate language packages from one codebase:

- JavaScript releases use Changesets, npm, `js_` tags, and `[JavaScript] vX.Y.Z` release names.
- Rust releases use changelog fragments, crates.io, `rust_` tags, and `[Rust] vX.Y.Z` release names.

Root documentation should link to the language README files. Package README files should include registry version badges so npm and crates.io package pages show the current package status.

## Dependency result contract

All six tools expose session IDs, usage and normalized metadata. Protocol messages and usage come from stdout; stderr remains raw diagnostics. Direct JSON runs require a native terminal event, including Agent's default NDJSON mode. A successful OS exit after an unfinished turn returns `success: false` and `errorType: incomplete_stream`. Plain text and generic commands retain exit-code-based behavior when no native lifecycle is observed.

`stop()` waits and collects for direct execution; `cancel()` signals the process and then collects. Unix executors signal the process group. Screen/Docker stop operations return wrapper-command status, so consumers needing the agent's final verdict should collect that inside their own isolation runner.

Common resume maps to `--resume` for Claude, Qwen and Gemini; `codex exec resume`; `opencode run --session`; Agent's `--resume ... --no-fork` and Antigravity's `--conversation`.

Claude and Qwen final result usage supersedes assistant snapshots. Codex fresh input excludes cached reads, exposed separately; output may include reasoning, so do not add reasoning tokens again. Agent and OpenCode sum step-finish usage. Gemini uses native result statistics. Native model usage and cost remain available without inventing provider prices.

The [issue #57 case study](case-studies/issue-57/README.md) covers the launch options, version probe, usage windows, context usage and live input added for hive-mind and upcomputer. The [issue #50 audit](case-studies/issue-50/README.md) records the source revision, complete feature inventory, alternatives and consumer migration plan.

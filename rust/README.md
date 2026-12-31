# agent-commander

[![crates.io version](https://img.shields.io/crates/v/agent-commander?label=crates.io&style=flat)](https://crates.io/crates/agent-commander)
[![Rust CI/CD](https://github.com/link-assistant/agent-commander/actions/workflows/rust.yml/badge.svg)](https://github.com/link-assistant/agent-commander/actions/workflows/rust.yml)

Rust bindings and CLI tools for controlling AI coding agents through their native command-line interfaces.

This crate provides the same core behavior as the JavaScript package: command building, process control, isolation wrappers, JSON streaming helpers, model aliasing, and read-only planning mode.

Run `start-agent --version` or `start-agent -v` for the installed package version. Unknown launcher options are errors. Use `--tool-arg` or `--docker-arg` for a forwarded option.

Use `monitor-agent --tree --human` to see controlling terminals. The [monitor guide](https://github.com/link-assistant/agent-commander/blob/main/docs/monitor.md#selecting-one-process-on-linux) explains how to preview and signal one Linux process by PID, tty or other fields.

## Links Notation configuration

Commander reads ordered relations and nested LiNo objects at every configuration layer. Use `--args-lino` for a command argument document. Structured reports default to LiNo. For example, `--result` collects one LiNo response, `--result-json` collects JSON and `--show-config --format json` prints JSON for existing scripts. Native agent protocols retain their own formats.

Use `agent_commander::config::ConfigScope` for grouped calls and per-call overrides, or `check_config` to validate a single file. Inspect the settings and their sources without starting an agent.

```sh
start-agent --tool claude --no-config --show-config --config-lino 'defaults timeout-ms 1m'
```

The [configuration guide](https://github.com/link-assistant/agent-commander/blob/main/docs/configuration.md) covers precedence, trust, native settings, supported connectors and examples for every tool.

## Agent connectors

Use `agent_commander::connectors::ConnectorRegistry` with the npm `agent-connector` host on PATH. The default Rust launch APIs work without this host. Run `start-agent --list-connectors` to compare one-shot, persistent and remote interfaces. The [versioned matrix and examples](https://github.com/link-assistant/agent-commander/blob/main/docs/connectors.md) cover configuration, queueing, steering, replies, runtime requirements and migration.

## Portable conversations

Use `conversation-agent` or the async `conversation` library function to export, replay and continue sessions across tools, or back up and synchronize private archives. See the [conversation and backup guide](https://github.com/link-assistant/agent-commander/blob/main/docs/conversations.md) for LiNo, JSON, YAML and XML examples. Requires Python 3.9+ with SQLite.

## Install

```bash
cargo add agent-commander
```

Install the CLI binaries:

```bash
cargo install agent-commander
```

## CLI

```bash
start-agent --tool claude --working-directory "/tmp/project" --prompt "Inspect this project"
```

```bash
start-agent --tool claude --working-directory "/tmp/project" \
  --prompt "Plan the change" --read-only --model opus --fallback-model sonnet
```

```bash
start-agent --tool codex --working-directory "/tmp/project" \
  --prompt "Run a focused review" --isolation screen --screen-name review-agent --detached
```

To collect a run in one JSON response, use `start-agent --tool opencode --working-directory . --prompt "Read example.txt" --result-json`. Parse stdout directly. Check `success` and `status` (`settled`, `no_work` or `failed`) even when `choices[0].message.tool_calls` is empty. The calls are historical. Match each call ID to `tool_results[].tool_call_id` for its status and output. Use `--json` alone for native events. See the [response format](https://github.com/link-assistant/agent-commander#final-response-with-tool-activity).

Read `choices[0].message.reasoning_content` for optional thinking text or summaries. OpenCode needs `--tool-arg --thinking` to include it. A reasoning token count alone does not guarantee text. See the [support matrix, configuration and limits](https://github.com/link-assistant/agent-commander/blob/main/docs/reasoning.md).

Common options:

- `--tool <name>`: `claude`, `codex`, `opencode`, `qwen`, `gemini`, `agent`, `pi`, or `agy` (alias `antigravity`)
- `--working-directory <path>`: directory where the agent command runs
- `--prompt <text>` and `--system-prompt <text>`: user and system prompts
- `--prompt-file <path>`: read prompt input from a file for stdin-based tools
- `--model <name>`: tool-specific model alias or full model name
- `--read-only` or `--plan-only`: enforce native planning/no-write mode when supported
- `--approve-each` (alias `--permission-mode ask`): approve each command, relaying native permission prompts as normalized NDJSON (supported for `agent` and `claude`)
- `--tool-executable <path>`: override the native executable for any supported tool
- `--tool-env <KEY=VALUE>`: add an environment variable to the native tool process, repeatable
- `--tool-arg <arg>`: append a raw native tool argument, repeatable
- `--skip-default-safety-flags`: suppress default autonomous safety bypass flags, including Qwen/Gemini `--yolo`
- `--reasoning-effort <level>`: native reasoning effort (claude `--effort`, codex `--effort` with legacy configuration fallback, opencode `--variant`)
- `--max-output-tokens <count>` for Claude Code and OpenCode
- `--temperature <number>` for `@link-assistant/agent`
- `--mcp-config <path|lino|json>` and `--strict-mcp-config`: MCP servers (claude, codex, qwen; strict for claude)
- `--add-dir <dir>`: extra directory the agent may access, repeatable (claude, codex, gemini, qwen)
- `--attach <file>`: attach a file to the prompt, repeatable (codex `--image`, opencode `--file`)
- `--json-schema <json>`: JSON Schema the final answer must match (claude and qwen `--json-schema`, codex `--output-schema`)
- `--input-file <path>`: stage a read-only input for this run, repeat for each file
- `--web-access` or `--no-web-access`: enable or disable built-in web tools for Claude, Codex, OpenCode or Agent
- `--gateway-base-url <url>` or `--gateway-router <origin>` with `--gateway-token-env <name>`: route Claude, Codex, Agent or OpenCode through an API gateway such as link-assistant/router; the token is read from the named variable
- `--docker-image <image>`, `--docker-network <network>`, `--docker-memory <limit>`, `--docker-cpus <cpus>`, `--docker-arg <arg>` (repeatable), `--docker-keep-container` configure [Docker isolation](../docs/common-concepts.md#docker-isolation).
- `--timeout-ms <ms>` and `--close-timeout-ms <ms>` configure the [attached run deadline](../docs/common-concepts.md#run-deadlines).
- `--isolation <mode>`: `none`, `screen`, or `docker`
- `--dry-run`: print the command without executing it

Claude-specific options include `--append-system-prompt`, `--fallback-model`, `--session-id`, `--fork-session`, `--verbose`, and `--replay-user-messages`.

## Library

```rust
use agent_commander::{agent, AgentOptions, AgentStartOptions, AgentStopOptions};

#[tokio::main]
async fn main() -> Result<(), String> {
    let mut controller = agent(AgentOptions {
        tool: "claude".to_string(),
        working_directory: "/tmp/project".to_string(),
        prompt: Some("Return a short implementation plan".to_string()),
        model: Some("sonnet".to_string()),
        read_only: true,
        isolation: "none".to_string(),
        ..Default::default()
    })?;

    controller
        .start(AgentStartOptions {
            attached: false,
            ..Default::default()
        })
        .await?;

    let result = controller.stop(AgentStopOptions::default()).await?;
    println!("{}", result.plain_output);
    println!("{:?}", result.metadata);
    Ok(())
}
```

`result.metadata` is a normalized summary for all six supported tools. It includes success and error classification, session ID, usage-limit reset details, result summary, cost estimates, stream token usage, optional model usage, and sub-agent call summaries. `result.usage` exposes the aggregated stream token usage as JSON for parity with the JavaScript package.

For large generated prompts, set `prompt_file` or let the controller create a temporary prompt file automatically for `claude`, `codex`, `opencode`, `agent`, `qwen`, and `gemini`.

For parity with fast-moving native CLIs, set raw executable, environment, and argument overrides for any supported tool on `AgentOptions`:

```rust
let mut controller = agent(AgentOptions {
    tool: "claude".to_string(),
    working_directory: "/tmp/project".to_string(),
    prompt_file: Some("/tmp/agent-prompt.txt".to_string()),
    executable: Some("/opt/claude-code/bin/claude".to_string()),
    extra_env: vec![("MCP_TIMEOUT".to_string(), "10000".to_string())],
    // Inherited variables removed from the tool's environment
    unset_env: vec!["ANTHROPIC_API_KEY".to_string()],
    extra_args: vec![
        "--mcp-config".to_string(),
        "/tmp/mcp.json".to_string(),
        "--permission-mode".to_string(),
        "default".to_string(),
    ],
    skip_default_safety_flags: true,
    ..Default::default()
})?;
```

Environment values and private input never appear on the command line, which other local users can read with `ps` and `/proc/<pid>/cmdline` (issue #60):
- `extra_env` is applied through the child environment, as is `unset_env`.
- `inherit_env: InheritEnv::Only(vec!["PATH".into(), "HOME".into()])` (or `InheritEnv::None`) limits what the tool inherits.
- `env: Some(...)` replaces the inherited environment.
- Docker isolation forwards `extra_env` names with `-e NAME`.
- Claude system prompts are passed with `--system-prompt-file` and `--append-system-prompt-file` (0600 temporary files).
- `launch.json_schema` is written to a file: Codex uses `--output-schema <file>`, Qwen uses `--json-schema @<file>`, and Claude uses `--json-schema "$(cat <file>)"`. The Claude form is still one argument, limited to 128 KiB on Linux.

The Rust controller never installs a process-exiting signal handler. A host owns SIGINT and SIGTERM and stops runs with `cancel()`.

## Completion, usage and cancellation

For direct JSON runs, `metadata.success` requires native completion and a successful process exit. Empty or unfinished streams return `incomplete_stream`; Agent's default NDJSON mode uses the same check. Protocol parsing and usage use stdout, while `plain_output` retains stderr diagnostics. Parent session metadata excludes Claude subagent-scoped results.

`AgentStartOptions { timeout, close_timeout, .. }` sets an overall deadline and its termination grace. On expiry, `stop()` returns `exit_code: None`, `error_type: Some("timeout")`, captured output and partial usage. Other exit codes are returned as `Some(code)`.

`stop()` waits for an attached process to finish. `AgentStopOptions { close_timeout, background_wait, .. }` ends a process that stays alive after its final result (the Claude print-mode hang, hive-mind#1280), allowing `background_wait` more while the result reports running background tasks. Such a run keeps `success` with `terminated_after_result`. `controller.cancel().await?` interrupts it and collects the final result. Unix cancellation signals the process group; Windows cancellation signals the immediate child. A native CLI that ignores SIGTERM needs a caller-managed termination policy. Process pipes drain concurrently from start, including when attached output is disabled. Set `AGENT_COMMANDER_DEBUG=1` for cancellation diagnostics.

When a failed Codex or Claude run did not print its usage limit, `stop()` reads the last turn of the Codex rollout or the last entry of the Claude transcript and sets `limit_source` to `codex-rollout` or `claude-transcript` (hive-mind#3570). A `CODEX_HOME` or `CLAUDE_CONFIG_DIR` in `extra_env` is honoured. The checks are public: `apply_codex_rollout_usage_limit`, `detect_codex_rollout_usage_limit`, `can_resume_codex_session` (hive-mind#2888), `apply_claude_transcript_usage_limit` and `read_claude_transcript_api_error`, with `CodexRolloutOptions` and `ClaudeTranscriptOptions`. `detect_usage_limit_sources` and `is_recoverable_tool_error` are Hive Mind's classifiers.

Usage preserves native final totals without adding repeated assistant snapshots. Codex `input_tokens` now counts fresh input; add `cache_read_tokens` to recover inclusive input. Serializable usage structs expose cache and reasoning fields, and Qwen/Gemini results now include `usage` too.

Bundled aliases track a recorded Hive Mind catalogue (v2.39.5: `sonnet` is `claude-sonnet-5-5`, `opus` is `claude-opus-5-5`); exact model IDs pass through for caller-managed live discovery. Omitting `model` leaves selection to the native CLI. Claude's `opus` execution alias stays rolling. Common `resume` works for all six tools; Agent adds `--no-fork`, and OpenCode uses `--session`.

See the [parity audit](../docs/case-studies/issue-50/README.md) for the feature matrix and regression evidence.

## Launch options, live input and run telemetry

```rust
use agent_commander::{agent, get_tool_version, AgentOptions, AgentStartOptions, AgentStopOptions, LaunchOptions};

# async fn run() -> Result<(), String> {
let probe = get_tool_version("claude", None, Some("2.0.0")).await.map_err(|e| e.to_string())?;
assert_eq!(probe.meets_minimum, Some(true));

let mut controller = agent(AgentOptions {
    tool: "claude".to_string(),
    working_directory: "/tmp/project".to_string(),
    prompt: Some("Refactor the parser".to_string()),
    launch: LaunchOptions {
        reasoning_effort: Some("high".to_string()),
        max_output_tokens: Some(4096),
        mcp_config: Some("/tmp/mcp.json".to_string()),
        strict_mcp_config: true,
        additional_directories: vec!["../shared".to_string()],
        ..Default::default()
    },
    live_input: true,
    ..Default::default()
})?;
controller.start(AgentStartOptions::default()).await?;
controller.send_message("Keep the public API unchanged").await?;
let result = controller.stop(AgentStopOptions::default()).await?;
println!("{:?} {:?}", result.metadata.usage_windows, result.metadata.context_usage);
# Ok(())
# }
```

A tool without a native flag for a launch option is rejected before it starts; `launch_capabilities(tool)` reports what each tool supports. `attachments` works for Codex (`--image`) and OpenCode (`--file`). `launch.json_schema` (JSON text) asks Claude, Codex or Qwen for an answer that matches the schema and reports it as `metadata.structured_output`. `launch.gateway` (`GatewayOptions { base_url | router, token_env, standalone_web_search }`) routes Claude, Codex, Agent or OpenCode through an API gateway without putting the token on the command line; `standalone_web_search` (`None` = on with `router`) lets Codex Responses Lite models use the gateway's standalone web search. `AgentOptions::fail_fast_on_auth_error` (`None` = on with a gateway) stops Claude on its first 401/403 retry with `error_type: "auth_refused"`; `metadata.api_error_status` (for Codex too) and `metadata.api_retry_status` report the HTTP status. `interrupt().await` ends the running turn for Claude and Qwen; `end_input()` closes stdin. `metadata.usage_windows` comes from Claude `rate_limit_event` messages and Codex `rate_limits`; `metadata.context_usage` reports the last and peak context fill against the model's window. For Codex, `stop()` reads both from the thread's rollout file. See [launch options](../docs/common-concepts.md#launch-options) and the [upcomputer case study](../docs/case-studies/issue-57/README.md).

Set `LaunchOptions::max_output_tokens` for Claude Code or OpenCode and `LaunchOptions::temperature` for `@link-assistant/agent`. Check the corresponding booleans on `launch_capabilities(tool)` before starting a run.

Use `launch.input_files` with any built-in tool to stage private copies and include their paths in the prompt. PDFs with selectable text also get a text copy for agents with text-only file readers. Combining `input_files` with `read_only: true` requires Docker isolation. The container applies the native read-only policy and can read the staged copies without a host workspace mount.

Set `launch.web_access` to `Some(false)` to disable the built-in web tools or `Some(true)` to enable them. Codex uses standalone search with a gateway. Leaving it as `None` preserves the tool's existing configuration. The switch controls built-in web tools. Network isolation uses Docker's network settings.

For Claude, pass `--tools` and an empty string in `AgentOptions::extra_args` with `launch.web_access: Some(false)` to run with no built-in tools. With a nonempty tool list or the default tool set, the switch adds `WebSearch` and `WebFetch` to any existing `--disallowedTools` or `--disallowed-tools` rules. With `Some(true)`, an explicit `--tools` list must contain both web tools or be `default`, and native deny rules must permit both tools.

OpenCode applies the switch as a global permission. Before sending the prompt, the controller checks the resolved OpenCode permissions and rejects conflicting agent policies, session resumption and remote attachment. Use `working_directory` to select the workspace for a run with the switch.

For Codex, set `AgentOptions::pricing` to a map of model IDs to `CodexTokenPrice { input, cached_input, output }` using your own USD rates per million tokens. A priced run puts the estimate in `metadata.pricing_info` with source `"token-estimate"`. An unpriced model returns `None`.

Claude's `launch.json_schema` limit is 131,071 UTF-8 bytes after compact serialization. Above the limit, agent-commander uses root `$defs` and `$ref` to share repeated subschemas where references can be preserved and sharing saves bytes. Real launches also compact oversized schemas supplied through `launch.json_schema_file` into a private copy. If the result still exceeds the limit, launch fails with a `json_schema_too_large` diagnostic and reports the sizes before and after compaction.

## Tool overrides

`AgentOptions.tool_overrides` (`ToolOverrides`) replaces a failing or missing part of a tool for one run: `build_command`, `parse_output`, `extract_session_id`, `extract_usage` or `launch_capabilities`. With a `build_command` it also drives a CLI that is not registered. `build_base_command` returns the built-in native command for the builder to extend.

```rust
use agent_commander::{
    agent, build_base_command, escape_arg, launch_capabilities, AgentCommandOptions, AgentOptions,
    LaunchCapabilities, LaunchOptions, ToolOverrides,
};
use std::sync::Arc;

# fn run() -> Result<(), String> {
let controller = agent(AgentOptions {
    tool: "claude".to_string(),
    working_directory: "/tmp/project".to_string(),
    prompt: Some("Describe the screenshot".to_string()),
    launch: LaunchOptions {
        attachments: vec!["shot.png".to_string()],
        ..Default::default()
    },
    tool_overrides: ToolOverrides {
        build_command: Some(Arc::new(|options: &AgentCommandOptions| {
            let mut inner = options.clone();
            let images = std::mem::take(&mut inner.launch.attachments);
            format!(
                "{} --image {}",
                build_base_command(&inner),
                images.iter().map(|image| escape_arg(image)).collect::<Vec<_>>().join(" ")
            )
        })),
        launch_capabilities: Some(LaunchCapabilities {
            attachments: true,
            ..launch_capabilities("claude")
        }),
        ..Default::default()
    },
    ..Default::default()
})?;
# drop(controller);
# Ok(())
# }
```

`cargo run --example tool_overrides` prints the resulting dry-run command. See [tool overrides](../docs/common-concepts.md#tool-overrides).

## Shared Behavior

JavaScript and Rust expose the same core concepts:

- Tool selection and model alias mapping
- `none`, `screen`, and `docker` isolation modes
- Dry-run command preview
- JSON/NDJSON output parsing for tools that support it
- Read-only planning mode for tools with enforceable native restrictions
- Per-command approval (ask mode) with a normalized `permission_request`/`permission_response` relay for tools with a drivable native handshake
- Launch options, live input, usage windows, context usage and the tool version probe
- Per-run tool overrides for the command builder, output parser, session ID and usage extractors, and launch capabilities

See [shared concepts](../docs/common-concepts.md) for behavior that should stay aligned across both packages, including the [per-command approval parity table](../docs/common-concepts.md#per-command-approval-ask-mode).

## Release Flow

Rust releases use changelog fragments in `rust/changelog.d/`:

```markdown
---
bump: patch
---

### Fixed

- Describe the user-facing fix.
```

The GitHub Release workflow publishes language-specific releases with `rust_` tags and `[Rust] vX.Y.Z` release names.

## Test

```bash
cargo fmt --all -- --check
cargo clippy --all-targets --all-features
cargo test --all-features
```

## Interactive Terminal Capture

Use `tui::capture_agent_tui` when a test needs the client's real terminal
interface rather than its headless JSON mode. The capture drives text, control
keys, and resizes through a PTY, then returns an unrolled transcript, normalized
message/tool-call events, settled frames, and asciicast-compatible replay data.
When `artifact_directory` is set it also writes a transcript, frame data, a
static snapshot, a cast, and an animated SVG suitable for CI artifacts.
`frames_on_write: true` records a frame after every PTY write instead of after
each settle, and `recording: false` keeps only the latest frame and the last
1 MB of output for long sessions (command-stream 3.0.0).

```rust,no_run
use agent_commander::tui::{capture_agent_tui, AgentTuiOptions};

let capture = capture_agent_tui(AgentTuiOptions {
    tool: "codex".into(),
    working_directory: std::env::current_dir()?,
    prompt: Some("Summarize this repository".into()),
    artifact_directory: Some("artifacts/codex".into()),
    ..AgentTuiOptions::default()
})?;
println!("{}", capture.terminal.transcript);
# Ok::<(), Box<dyn std::error::Error>>(())
```

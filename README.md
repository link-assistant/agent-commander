# agent-commander

[![npm version](https://img.shields.io/npm/v/agent-commander?label=npm&style=flat)](https://www.npmjs.com/package/agent-commander)
[![crates.io version](https://img.shields.io/crates/v/agent-commander?label=crates.io&style=flat)](https://crates.io/crates/agent-commander)
[![JavaScript CI/CD](https://github.com/link-assistant/agent-commander/actions/workflows/js.yml/badge.svg)](https://github.com/link-assistant/agent-commander/actions/workflows/js.yml)
[![Rust CI/CD](https://github.com/link-assistant/agent-commander/actions/workflows/rust.yml/badge.svg)](https://github.com/link-assistant/agent-commander/actions/workflows/rust.yml)

A JavaScript and Rust library for Claude Code, Codex, OpenCode, Qwen Code, Gemini CLI, Pi, Antigravity (agy), and @link-assistant/agent.

Built on the success of [hive-mind](https://github.com/link-assistant/hive-mind), `agent-commander` provides flexible language bindings and CLI tools for managing agent processes with various isolation levels.

Language-specific package documentation:

- [JavaScript package README](js/README.md)
- [Rust crate README](rust/README.md)
- [Shared concepts](docs/common-concepts.md)
- [Hive Mind parity audit and evidence](docs/case-studies/issue-50/README.md)
- [upcomputer and Hive Mind case study (launch options, usage windows, context usage, live input)](docs/case-studies/issue-57/README.md)
- [Dependency integration example](examples/hive-mind-dependency.mjs)

## Features

- **Universal Runtime Support**: Works with Node.js 22.13 or later, Bun, and Deno
- **Multiple CLI Agents**:
  - `claude` - Anthropic Claude Code CLI
  - `codex` - OpenAI Codex CLI
  - `opencode` - OpenCode CLI
  - `qwen` - Qwen Code CLI (Alibaba's AI coding agent)
  - `agy` or `antigravity` - Google Antigravity CLI
  - `pi` - Pi coding agent
  - `gemini` - Gemini CLI (Google's AI coding agent)
  - `agent` - @link-assistant/agent (OpenCode fork with native permission modes)
- **Multiple Isolation Modes**:
  - No isolation (direct execution)
  - Screen sessions (detached terminal sessions)
  - Docker containers (full containerization)
- **JSON Streaming Support**: NDJSON input/output for real-time message processing
- **Model Mapping**: Automatic mapping of model aliases to full model IDs
- **CLI & JavaScript Interface**: Use as a library or command-line tool
- **Graceful Shutdown**: CTRL+C handling with proper cleanup
- **Dry Run Mode**: Preview commands before execution
- **Attached/Detached Modes**: Monitor output in real-time or run in background
- **Read-only Planning Mode**: Enforce native no-shell/no-write restrictions for supported tools
- **Prompt File Input**: Pipe large prompts through files for stdin-based tools instead of embedding them in shell commands
- **Launch Options**: Reasoning effort, MCP servers, strict MCP config, extra directories, file attachments and a JSON Schema for structured output mapped onto each tool's native flag, plus an API gateway (base URL + token variable) for Claude Code, Codex, Agent and OpenCode
- **Usage and Context Reporting**: Normalized subscription usage windows and context-window fill in the result metadata
- **Live Input**: Send follow-ups to Claude, Qwen, Agent and compatible Antigravity versions. Interrupt Claude or Qwen turns.
- **Version Probe**: Check the installed CLI version against a minimum
- **Tool Overrides**: Replace a tool's command builder, output parser, session-ID or usage extractor, or capability flags for one run, or drive an unregistered CLI

## Links Notation configuration

Commander reads ordered relations and nested LiNo objects at every configuration layer. Use `--args-lino` for a command argument document. Structured reports default to LiNo. For example, `--result` collects one LiNo response, `--result-json` collects JSON and `--show-config --format json` prints JSON for existing scripts. Native agent protocols retain their own formats.

Set user defaults, opt into a trusted project file, select a profile or override one invocation. Inspect the settings and their sources without starting an agent.

```sh
start-agent --tool claude --no-config --show-config --config-lino 'defaults timeout-ms 1m'
```

The [configuration guide](docs/configuration.md) covers precedence, trust, native settings, supported connectors and examples for every tool.

## Portable conversations

Use `conversation-agent` or the async `conversation` library function to export, replay and continue sessions across tools, or back up and synchronize private archives. See the [conversation and backup guide](docs/conversations.md) for LiNo, JSON, YAML and XML examples. Requires Python 3.9+ with SQLite.

## Installation

### As a global CLI tool

```bash
npm install -g agent-commander
```

### As a library

```bash
npm install agent-commander
```

### From the GitHub repository

```bash
npm install github:link-assistant/agent-commander
```

### For Deno

For Deno, install the package with npm and import `agent-commander` from your script. Use the installed dependency tree when running it.

```bash
npm install agent-commander
deno run --node-modules-dir=manual --allow-read --allow-run --allow-env --allow-sys=osRelease main.mjs
```

### For Bun

```bash
bun add agent-commander
```

## Supported Tools

The table below describes the default CLI launches. JSON output can still mean a single prompt through EOF, as with Codex exec. To send a second prompt, steer a turn or connect to a running server, see the [versioned connector matrix and examples](docs/connectors.md). Try `start-agent --list-connectors --tool codex` and `start-agent --tool codex --connector app-server --probe-connector`. Omitting the connector keeps the current behavior.

| Tool       | Description               | JSON Output      | JSON Input       | Read-only Mode                       | Model Aliases                                                   |
| ---------- | ------------------------- | ---------------- | ---------------- | ------------------------------------ | --------------------------------------------------------------- |
| `claude`   | Anthropic Claude Code CLI | ✅ (stream-json) | ✅ (stream-json) | ✅ `--permission-mode plan`          | `sonnet`, `opus`, `haiku`                                       |
| `codex`    | OpenAI Codex CLI          | ✅               | ❌               | ✅ `--sandbox read-only`             | `gpt-6.3-astra` (bundled default), `gpt-5.4`, `gpt5`, `o3`, `gpt4o` |
| `opencode` | OpenCode CLI              | ✅               | ❌               | ✅ `OPENCODE_PERMISSION` deny rules  | `grok`, `gemini`, `sonnet`                                      |
| `qwen`     | Qwen Code CLI             | ✅ (stream-json) | ✅ (stream-json) | ✅ `--approval-mode plan`            | `qwen3-coder`, `coder`, `gpt-4o`                                |
| `gemini`   | Gemini CLI                | ✅ (stream-json) | ❌               | ✅ `--approval-mode plan`            | `flash`, `pro`, `lite`                                          |
| `agent`    | @link-assistant/agent     | ✅               | ✅               | ✅ `--permission-mode readonly/plan` | `kilo/nemotron-3.5-lightning-free` (default), `grok`, `sonnet`, `haiku`    |
| `agy` or `antigravity` | Antigravity CLI | ✅ (stream-json) | ✅ on versions with `--input-format` | `--mode plan` | `auto`, `pro`, `flash`, `neon` |
| `pi` | Pi coding agent | ✅ (`--mode json`) | ❌ | ❌ | Native model IDs |

### Claude-specific Features

The Claude Code CLI supports additional features:

- **Stream JSON format**: Uses `--output-format stream-json` and `--input-format stream-json` for real-time streaming
- **Permission bypass**: Automatically includes `--dangerously-skip-permissions` by default for unrestricted operation; use read-only mode or `--skip-default-safety-flags` to supply a stricter native policy
- **Fallback model**: Use `--fallback-model` for automatic fallback when the primary model is overloaded
- **Session management**: Full support for `--session-id`, `--fork-session`, and `--resume`
- **System prompt appending**: Use `--append-system-prompt` to add to the default system prompt
- **Verbose mode**: Enable with `--verbose` for detailed output
- **User message replay**: Use `--replay-user-messages` for streaming acknowledgment

### Qwen-specific Features

The [Qwen Code CLI](https://github.com/QwenLM/qwen-code) supports additional features:

- **Stream JSON format**: Uses `--output-format stream-json` for real-time NDJSON streaming
- **Auto-approval mode**: Use `--yolo` flag for automatic action approval (enabled by default)
- **Session management**: Support for `--resume <sessionId>` and `--continue` for most recent session
- **Context options**: Use `--all-files` to include all files, `--include-directories` for specific dirs
- **Partial messages**: Use `--include-partial-messages` with stream-json for real-time UI updates
- **Model flexibility**: Supports Qwen3-Coder models plus OpenAI-compatible models via API

### Gemini-specific Features

The [Gemini CLI](https://github.com/google-gemini/gemini-cli) supports additional features:

- **Stream JSON format**: Uses `--output-format stream-json` for real-time NDJSON streaming
- **Auto-approval mode**: Use `--yolo` flag for automatic action approval (enabled by default)
- **Sandbox mode**: Use `--sandbox` flag for secure tool execution in isolated environment
- **Checkpointing**: Use `--checkpointing` to save project snapshots before file modifications
- **Debug output**: Use `-d` flag for detailed debug output
- **Model selection**: Use `-m` flag to select model (e.g., `gemini-2.5-flash`, `gemini-2.5-pro`)
- **Interactive mode**: Use `-i` flag with prompt to start interactive session

### Agent-specific Features

The [@link-assistant/agent](https://github.com/link-assistant/agent) supports additional features:

- **JSON Input/Output**: Accepts JSON via stdin, outputs JSON event streams (OpenCode-compatible)
- **Native permission system**: Enforceable `--permission-mode` (`auto` | `plan` | `readonly` | `ask`) plus an OpenCode-compatible `--permission` JSON policy (agent v0.24.0); `--read-only`/`--plan-only` map to it directly
- **Autonomous by default**: Runs with `--permission-mode auto` (full auto, never asks) unless a read-only/planning restriction is requested
- **13 built-in tools**: Including websearch, codesearch, batch - all enabled by default
- **MCP support**: Model Context Protocol for extending functionality with MCP servers
- **OpenCode compatibility**: 100% compatible with OpenCode's JSON event streaming format

### Read-only Planning Mode

Use `--read-only` or `--plan-only` when the selected agent should inspect and plan without shell execution or file mutation. The command builder maps the request to the safest native restriction available for each supported tool:

- `claude`: `--permission-mode plan`
- `codex`: `--ask-for-approval never exec --sandbox read-only`
- `opencode`: `OPENCODE_PERMISSION='{"edit":"deny","bash":"deny","task":"deny"}'`
- `qwen`: `--approval-mode plan`
- `gemini`: `--approval-mode plan`
- `agent`: `--permission-mode readonly` for `--read-only`, `--permission-mode plan` for `--plan-only`

Most tools treat `--plan-only` as an alias for `--read-only`. The `agent` tool honors its own distinction: `--read-only` selects the hard `readonly` mode (deny every edit and any non read-only shell command, never asks) while `--plan-only` selects `plan` (deny edits, allow read-only shell, ask before anything else). For fine-grained OpenCode-style policies, pass `agent`'s native `--permission '<json>'` through `--tool-arg`.

If a tool cannot enforce the requested restrictions, `start-agent` fails before starting the agent.

## CLI Usage

### start-agent

Start an agent with specified configuration:

```bash
start-agent --tool claude --working-directory "/tmp/dir" --prompt "Solve the issue"
```

#### Final response with tool activity

Read `choices[0].message.reasoning_content` for optional thinking text or summaries. OpenCode needs `--tool-arg --thinking` to include it. A reasoning token count alone does not guarantee text. See the [support matrix, configuration and limits](docs/reasoning.md).

Use `--result-json` when a wrapper needs a single JSON object on stdout. Parse it directly and pass it through to your caller. Wrapping stdout in another assistant message would hide the calls inside a string.

```bash
start-agent --tool opencode --working-directory . --result-json \
  --prompt "Read example.txt and summarize it"
```

A completed run can return the following response.

```json
{
  "success": true,
  "status": "settled",
  "session_id": "ses_example",
  "error_type": null,
  "choices": [{
    "index": 0,
    "finish_reason": "stop",
    "message": {
      "role": "assistant",
      "content": "The file contains a greeting.",
      "tool_calls": [{
        "id": "call_read",
        "type": "function",
        "function": { "name": "read", "arguments": "{\"path\":\"example.txt\"}" }
      }]
    }
  }],
  "tool_results": [
    { "tool_call_id": "call_read", "status": "completed", "output": "Hello!" }
  ]
}
```

These OpenAI-shaped calls record actions the inner agent already attempted. **Do not execute them again.** Parse each `function.arguments` as JSON and match its `id` to `tool_results[].tool_call_id`. Results follow call order. Each carries the native output or error value and a status of `completed`, `error` or `unavailable` (no matching result). The native CLI controls what it reports and may truncate output. Inputs and outputs can contain private data.

Use `success` and `status` to decide whether to retry. Check individual results if a particular action must succeed. See the [example reader](examples/read-run-result.mjs).

| Status | Meaning | Exit |
| --- | --- | --- |
| `settled` | Native completion succeeded and the agent returned a nonblank answer or completed a tool. A text-only answer has an empty `tool_calls` array. | 0 |
| `no_work` | The turn completed without a nonblank answer or a completed tool. | 1 |
| `failed` | The run failed, timed out or lacked native completion. Partial activity can still be present. | Nonzero, 124 on timeout |

Only `settled` sets `success` to true. A recovered tool error can appear in a settled run. For example, an agent can retry a failed read and then finish successfully.

Use a foreground run without screen isolation or per-command approval. Validation and launch errors can exit with a diagnostic on stderr before a response exists. A dry run still prints the command. Use `--json` alone for the original native event stream. Without either flag, output stays unchanged.

#### Options

- `--tool <name>` - CLI tool to use (e.g., 'claude', 'codex', 'opencode', 'qwen', 'gemini', 'agent', 'pi', 'agy' or 'antigravity') [required]
- `--working-directory <path>` - Working directory for the agent [required]
- `--prompt <text>` - Prompt for the agent
- `--prompt-file <path>` - Read prompt input from a file
- `--system-prompt <text>` - System prompt for the agent
- `--append-system-prompt <text>` - Append to the default system prompt (Claude only)
- `--model <name>` - Model to use (e.g., 'sonnet', 'opus', 'grok')
- `--fallback-model <name>` - Fallback model when default is overloaded (Claude only)
- `--reasoning-effort <level>` - Native reasoning effort (claude `--effort`, codex `--effort` with legacy configuration fallback, opencode `--variant`)
- `--max-output-tokens <count>` - Native output token budget (claude, opencode)
- `--temperature <number>` - Native sampling temperature (agent)
- `--mcp-config <path|lino|json>` - MCP servers config (claude, codex, qwen)
- `--strict-mcp-config` - Use only the `--mcp-config` servers (claude)
- `--add-dir <dir>` - Extra directory the agent may access (repeatable; claude, codex, gemini, qwen)
- `--attach <file>` - Attach a file to the prompt (repeatable; codex `--image`, opencode `--file`)
- `--json-schema <json>` - JSON Schema the final answer must match (claude and qwen `--json-schema`, codex `--output-schema`)
- `--gateway-base-url <url>` - Route the tool through an API gateway (claude, codex, agent, opencode); requires `--gateway-token-env`
- `--gateway-router <origin>` - Like `--gateway-base-url`, with the [link-assistant/router](https://github.com/link-assistant/router) service path appended
- `--gateway-token-env <name>` - Environment variable holding the gateway token (the value never appears on the command line)
- `--gateway-standalone-web-search` / `--no-gateway-standalone-web-search` - Whether the gateway serves Codex's standalone web search route (`alpha/search`); on by default with `--gateway-router`, off with `--gateway-base-url`
- `--verbose` - Enable verbose mode (Claude only)
- `--read-only` - Enforce native read-only/planning mode for supported tools
- `--plan-only` - Alias for `--read-only` for most tools; the `agent` tool maps it to its softer `--permission-mode plan`
- `--resume <sessionId>` - Resume a previous session by ID
- `--session-id <uuid>` - Use a specific session ID (Claude only, must be valid UUID)
- `--fork-session` - Create new session ID when resuming (Claude only)
- `--replay-user-messages` - Re-emit user messages on stdout (Claude only, streaming mode)
- `--tool-executable <path>` - Override the native tool executable for any supported tool
- `--tool-env <KEY=VALUE>` - Add an environment variable to the native tool process (repeatable)
- `--tool-arg <arg>` - Append a raw native tool argument after agent-commander's typed arguments (repeatable)
- `--skip-default-safety-flags` - Suppress default autonomous bypass flags, including Qwen/Gemini `--yolo`, so callers can provide their own permission, sandbox, or approval flags
- `--isolation <mode>` - Isolation mode: none, screen, docker (default: none)
- `--screen-name <name>` - Screen session name (required for screen isolation)
- `--container-name <name>` - Container name (required for docker isolation)
- `--docker-image <image>` - Image containing Bash and the selected tool
- `--docker-network <network>`, `--docker-memory <limit>`, `--docker-cpus <cpus>` - Docker network and resource limits
- `--docker-arg <arg>` - Extra Docker argument (repeatable)
- `--docker-keep-container` - Keep the container after exit
- `--timeout-ms <ms>` - Overall deadline for an attached run
- `--close-timeout-ms <ms>` - Wait after a final result or recognized input prompt (default 60000 ms, 0 for immediate shutdown). Also sets termination grace at the deadline.
- `--detached` - Run in detached mode
- `--dry-run` - Show command without executing
- `--help, -h` - Show help message

#### Examples

**Basic usage with Claude**

```bash
start-agent --tool claude --working-directory "/tmp/dir" --prompt "Hello" --model sonnet
```

**Using Codex**

```bash
start-agent --tool codex --working-directory "/tmp/dir" --prompt "Fix the bug" --model gpt5
```

**Using a prompt file for large prompts**

```bash
start-agent --tool codex --working-directory "/tmp/dir" \
  --prompt-file /tmp/agent-prompt.txt --model gpt-5.5
```

**Using @link-assistant/agent with Grok**

```bash
start-agent --tool agent --working-directory "/tmp/dir" --prompt "Analyze code" --model grok
```

**Using Qwen Code**

```bash
start-agent --tool qwen --working-directory "/tmp/dir" --prompt "Review this code" --model qwen3-coder
```

**Using Gemini**

```bash
start-agent --tool gemini --working-directory "/tmp/dir" --prompt "Explain this code" --model flash
```

**With model fallback (Claude)**

```bash
start-agent --tool claude --working-directory "/tmp/dir" \
  --prompt "Complex task" --model opus --fallback-model sonnet
```

**Native tool passthrough**

```bash
start-agent --tool claude --working-directory "/tmp/dir" \
  --prompt-file /tmp/agent-prompt.txt \
  --tool-executable /opt/claude-code/bin/claude \
  --tool-env MCP_TIMEOUT=10000 \
  --skip-default-safety-flags \
  --tool-arg --mcp-config --tool-arg /tmp/mcp.json \
  --tool-arg --permission-mode --tool-arg default
```

**Resume a session with fork (Claude)**

```bash
start-agent --tool claude --working-directory "/tmp/dir" \
  --resume abc123 --fork-session
```

**Read-only planning mode**

```bash
start-agent --tool claude --working-directory "/tmp/dir" \
  --prompt "Return a JSON implementation plan" --read-only
```

**Read-only planning mode with screen isolation**

```bash
start-agent --tool codex --working-directory "/tmp/dir" \
  --prompt "Inspect and plan only" --read-only \
  --isolation screen --screen-name planning-agent --detached
```

**With screen isolation (detached)**

```bash
start-agent --tool claude --working-directory "/tmp/dir" \
  --isolation screen --screen-name my-agent --detached
```

**With docker isolation (attached)**

```bash
start-agent --tool claude --working-directory "/tmp/dir" \
  --isolation docker --container-name my-agent --docker-image my-claude-image
```

**Dry run**

```bash
start-agent --tool claude --working-directory "/tmp/dir" --dry-run
```

### stop-agent

Stop a detached agent:

```bash
stop-agent --isolation screen --screen-name my-agent
```

#### Options

- `--isolation <mode>` - Isolation mode: screen, docker [required]
- `--screen-name <name>` - Screen session name (required for screen isolation)
- `--container-name <name>` - Container name (required for docker isolation)
- `--dry-run` - Show command without executing
- `--help, -h` - Show help message

#### Examples

**Stop screen session**

```bash
stop-agent --isolation screen --screen-name my-agent
```

**Stop docker container**

```bash
stop-agent --isolation docker --container-name my-agent
```

## JavaScript API

### Basic Usage

```javascript
import { agent } from "agent-commander";

// Create an agent controller
const myAgent = agent({
  tool: "claude",
  workingDirectory: "/tmp/project",
  prompt: "Analyze this code",
  systemPrompt: "You are a helpful assistant",
  model: "sonnet", // Optional: use model alias
});

// Start the agent (non-blocking, returns immediately)
await myAgent.start();

// Do other work while agent runs...

// Stop the agent and collect output
const result = await myAgent.stop();
console.log("Exit code:", result.exitCode);
console.log("Plain output:", result.output.plain);
console.log("Parsed output:", result.output.parsed); // JSON messages if supported
console.log("Session ID:", result.sessionId); // For resuming later
console.log("Usage:", result.usage); // Token usage statistics
console.log("Metadata:", result.metadata); // Normalized cross-tool summary
```

### Normalized Result Metadata

`stop()` returns `result.metadata` for all six supported tools. The metadata object gives callers a stable summary without tool-specific output parsing:

- `success`, `exitCode`, `signal`, `terminatedAfterResult`, `errorDuringExecution`, `errorType`, and `errorMessage`. `errorType` includes `rate_limited` (a transient server throttle: retry it), `auth_refused` (a 401/403 stopped by `failFastOnAuthError`), `incomplete_stream` (the process exited before the native completion event) and `background_tasks_stopped`. A process that `stop()` ends after its completed result is not a failure.
- `sessionId`
- `limitReached`, `limitResetTime`, `limitTimezone`, `limitResetsAt` (epoch seconds, from structured sources) and `limitWindow` (`5-hour`, `weekly`, ...)
- `limitSource`: set when the limit was found outside the output, as `codex-rollout` or `claude-transcript` (see below)
- `apiError`, `apiErrorStatus`, `apiRetryStatus`, `terminalReason`, and `requestId` (API failure details). `apiErrorStatus` is the HTTP status of the failed request for every tool: Claude's `result.api_error_status`, the `unexpected status NNN` in Codex's `turn.failed` text, or, for a run stopped during retries, the status of the last Claude `api_retry` event, which `apiRetryStatus` always reports. See [API errors](docs/common-concepts.md#api-errors)
- `resultSummary`
- `anthropicTotalCostUSD`, `publicPricingEstimate`, and `pricingInfo`
- `resultModelUsage`, `streamTokenUsage`, `subAgentCalls`, `observedModels`, and `observedModel` (the models that actually answered)
- `runningBackgroundTasks`, `backgroundTasksStopped`, `stoppedBackgroundTasks`, and `printWaitCeilingSeconds`
- `usageWindows`: subscription windows (`{ id, kind, label, usedPercent, resetsAt, windowDurationMins }`) from Claude `rate_limit_event` messages and Codex `rate_limits`
- `contextUsage`: context-window fill (`{ usedTokens, peakTokens, maxTokens, usedPercent, model, compactions }`)
- `structuredOutput`: the final answer shaped by `jsonSchema` (Claude `structured_output`, Qwen `structured_result`, the Codex final message parsed as JSON), or `null`

See [usage windows and context usage](docs/common-concepts.md#usage-windows-and-context-usage) for the sources of each field.

#### Usage limits that only the session files report

`codex exec --json` and `claude -p` do not always print a usage limit when they fail on one. For a failed run that ended on its own, without a signal and without a limit in its output, `stop()` checks the session file the CLI wrote:

- **Codex**: the last turn of `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*-<thread id>.jsonl`. It uses a `token_count` `rate_limits` window at 100% with a `resets_at`, or an `error` event with `usage_limit_exceeded`.
- **Claude**: `${CLAUDE_CONFIG_DIR:-~/.claude}/projects/<working-directory slug>/<session id>.jsonl`, when its last conversation entry is an `isApiErrorMessage` usage-limit message.

A `CODEX_HOME` or `CLAUDE_CONFIG_DIR` passed in `toolOptions.extraEnv` is honoured. Only the last turn or entry is read, so a limit the session recovered from is not reported. The same checks are exported for callers that run the CLIs themselves: `applyCodexRolloutUsageLimit`, `detectCodexRolloutUsageLimit`, `canResumeCodexSession` (a missing rollout means `codex exec resume` cannot work, so start a new session), `applyClaudeTranscriptUsageLimit` and `readClaudeTranscriptApiError`. Hive Mind's text classifiers are exported too: `detectUsageLimitSources`, `isUsageLimitText`, `extractResetTime` and `isRecoverableToolError`.

### Launch Options

Use `maxOutputTokens` for Claude Code or OpenCode and `temperature` for `@link-assistant/agent`. Check `getLaunchCapabilities(tools[toolName])` before requesting either option. Unsupported requests fail before the tool starts. See the [launch capability matrix](docs/common-concepts.md#launch-options).

```javascript
const controller = agent({
  tool: "codex",
  workingDirectory: "/tmp/project",
  prompt: "Compare the screenshot with the design",
  reasoningEffort: "high",
  mcpConfig: {
    mcpServers: { docs: { type: "http", url: "http://127.0.0.1:4100/mcp" } },
  },
  additionalDirectories: ["../shared"],
  attachments: ["screenshot.png"],
});
```

Ask for an answer that matches a JSON Schema with `jsonSchema` (claude, codex, qwen) and read it from `result.metadata.structuredOutput`:

```javascript
const controller = agent({
  tool: "claude",
  workingDirectory: "/tmp/project",
  prompt: "Name this change",
  jsonSchema: {
    type: "object",
    properties: { title: { type: "string" } },
    required: ["title"],
  },
});
await controller.start({ attached: false });
const { metadata } = await controller.stop();
console.log(metadata.structuredOutput.title);
```

Route Claude Code, Codex, Agent or OpenCode through an API gateway such as [link-assistant/router](https://github.com/link-assistant/router) with `gateway`. `tokenEnv` names the variable that holds the token; only the name reaches the command line:

```javascript
const controller = agent({
  tool: "codex",
  workingDirectory: "/tmp/project",
  prompt: "Fix the failing test",
  gateway: { router: "https://router.example.com", tokenEnv: "ROUTER_TOKEN" },
  // or: gateway: { baseUrl: "https://gateway.example.com/v1", tokenEnv: "ROUTER_TOKEN" }
});
```

A tool without a native flag for an option throws before it starts. See the [launch option matrix](docs/common-concepts.md#launch-options), [structured output](docs/common-concepts.md#structured-output) and [API gateway](docs/common-concepts.md#api-gateway).

### Live Input

```javascript
const controller = agent({
  tool: "claude",
  workingDirectory: "/tmp/project",
  prompt: "Refactor the parser",
  liveInput: true,
});
await controller.start();
controller.sendMessage("Also keep the public API unchanged");
controller.interrupt(); // end the running turn (claude, qwen)
// stop() closes stdin after the last turn; endInput() closes it right away.
const result = await controller.stop();
```

### Tool Version Probe

```javascript
import { getToolVersion } from "agent-commander";

const { installed, version, meetsMinimum } = await getToolVersion({
  tool: "codex",
  minimumVersion: "0.163.0",
});
```

### Tool Overrides

Replace a failing or missing part of a tool for one run, or drive a CLI that agent-commander does not know:

```javascript
import { agent, escapeArg, tools } from "agent-commander";

// Add a flag the built-in Claude builder lacks.
const claude = agent({
  tool: "claude",
  workingDirectory: "/tmp/project",
  prompt: "Describe the screenshot",
  attachments: ["shot.png"],
  toolOverrides: {
    supportsAttachments: true,
    buildCommand: ({ attachments, ...options }) =>
      `${tools.claude.buildCommand(options)} --image ${attachments.map(escapeArg).join(" ")}`,
  },
});

// Drive an unregistered CLI with your own parser and extractors.
const custom = agent({
  tool: "my-agent",
  workingDirectory: "/tmp/project",
  prompt: "Fix the tests",
  toolOverrides: {
    buildCommand: ({ prompt }) => `my-agent --json ${escapeArg(prompt)}`,
    parseOutput: ({ output }) =>
      output
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    extractSessionId: ({ output }) => /"session":"([^"]+)"/.exec(output)?.[1],
    extractUsage: ({ output }) => null,
  },
});
```

See [tool overrides](docs/common-concepts.md#tool-overrides).

### Using Different Tools

```javascript
import { agent } from "agent-commander";

// Using Codex
const codexAgent = agent({
  tool: "codex",
  workingDirectory: "/tmp/project",
  prompt: "Fix this bug",
  model: "gpt5",
});

// Using OpenCode
const opencodeAgent = agent({
  tool: "opencode",
  workingDirectory: "/tmp/project",
  prompt: "Refactor this code",
  model: "grok",
});

// Using @link-assistant/agent
const linkAgent = agent({
  tool: "agent",
  workingDirectory: "/tmp/project",
  prompt: "Implement feature",
  model: "grok",
});

// Using Qwen Code
const qwenAgent = agent({
  tool: "qwen",
  workingDirectory: "/tmp/project",
  prompt: "Review this code",
  model: "qwen3-coder",
});

// Using Gemini CLI
const geminiAgent = agent({
  tool: "gemini",
  workingDirectory: "/tmp/project",
  prompt: "Explain this code",
  model: "flash",
});
```

### Read-only Planning

```javascript
import { agent } from "agent-commander";

const planner = agent({
  tool: "claude",
  workingDirectory: "/tmp/project",
  prompt: "Inspect the codebase and return a task split plan",
  readOnly: true,
});

await planner.start({ dryRun: true });
```

### Streaming JSON Messages

```javascript
import { agent } from "agent-commander";

const myAgent = agent({
  tool: "claude",
  workingDirectory: "/tmp/project",
  prompt: "Process this",
  json: true, // Enable JSON output mode
});

// Stream messages as they arrive
await myAgent.start({
  onMessage: (message) => {
    console.log("Received:", message);
  },
  onOutput: (chunk) => {
    // Raw output chunks
    console.log(chunk.type, chunk.data);
  },
});

const result = await myAgent.stop();
// result.output.parsed contains all JSON messages
```

### Using JSON Input/Output Streams

```javascript
import { createJsonInputStream, createJsonOutputStream } from "agent-commander";

// Create input stream for sending messages
const input = createJsonInputStream();
input.addSystemMessage({ content: "You are helpful" });
input.addPrompt({ content: "Analyze this code" });
console.log(input.toString()); // NDJSON format

// Parse streaming output
const output = createJsonOutputStream({
  onMessage: ({ message }) => console.log("Received:", message),
});

// Process chunks as they arrive
output.process({ chunk: '{"type":"hello"}\n' });
output.process({ chunk: '{"type":"done"}\n' });

// Get all messages
const messages = output.getMessages();
```

### With Screen Isolation

```javascript
import { agent } from "agent-commander";

const myAgent = agent({
  tool: "claude",
  workingDirectory: "/tmp/project",
  prompt: "Run tests",
  isolation: "screen",
  screenName: "my-agent-session",
});

// Start in detached mode
await myAgent.start({ detached: true });

// Later, stop the agent
const result = await myAgent.stop();
console.log("Exit code:", result.exitCode);
```

### With Docker Isolation

```javascript
import { agent } from "agent-commander";

const myAgent = agent({
  tool: "claude",
  workingDirectory: "/tmp/project",
  prompt: "Build the project",
  isolation: "docker",
  containerName: "my-agent-container",
  dockerImage: "my-claude-image", // An image containing Bash and Claude Code
  dockerNetwork: "model-egress",
  dockerMemory: "512m",
  dockerCpus: 1.5,
});

// Start attached (stream output to console)
await myAgent.start({ attached: true });

// Wait for the container and collect results
const result = await myAgent.stop();
console.log("Exit code:", result.exitCode);
```

Configure [Docker isolation](docs/common-concepts.md#docker-isolation) and [run deadlines](docs/common-concepts.md#run-deadlines) for unattended runs.

### Dry Run Mode

```javascript
const myAgent = agent({
  tool: "claude",
  workingDirectory: "/tmp/project",
  prompt: "Test command",
});

// Preview the command without executing (prints to console)
await myAgent.start({ dryRun: true });
```

### Tool Configuration API

```javascript
import {
  getTool,
  listTools,
  isToolSupported,
  resolveToolConfig,
} from "agent-commander";

// List all available tools
console.log(listTools()); // ['claude', 'codex', 'opencode', 'agent', 'gemini', 'qwen']

// Check if a tool is supported
console.log(isToolSupported({ toolName: "claude" })); // true

// Get tool configuration
const claudeTool = getTool({ toolName: "claude" });
console.log(claudeTool.modelMap); // { sonnet: 'claude-sonnet-5-5', opus: 'claude-opus-5-5', ... }

// Map model alias to full ID
const fullId = claudeTool.mapModelToId({ model: "opus" });
console.log(fullId); // 'claude-opus-5-5'

// The configuration a run with overrides uses (the registry is unchanged)
const patched = resolveToolConfig({
  toolName: "claude",
  toolOverrides: { supportsAttachments: true },
});
```

## API Reference

### `agent(options)`

Creates an agent controller.

**Parameters:**

- `options.tool` (string, required) - CLI tool to use ('claude', 'codex', 'opencode', 'qwen', 'gemini', 'agent', 'pi', 'agy' or 'antigravity')
- `options.workingDirectory` (string, required) - Working directory
- `options.prompt` (string, optional) - Prompt for the agent
- `options.systemPrompt` (string, optional) - System prompt
- `options.promptFile` (string, optional) - File containing prompt input for stdin-based tools
- `options.model` (string, optional) - Model alias or full ID
- `options.json` (boolean, optional) - Enable JSON output mode
- `options.resume` (string, optional) - Resume session ID (tool-specific)
- `options.readOnly` (boolean, optional) - Enforce native read-only/planning mode
- `options.planOnly` (boolean, optional) - Enforce native planning mode; the `agent` tool maps it to `--permission-mode plan` while other tools treat it like `readOnly`
- `options.reasoningEffort` (string, optional) - Native reasoning effort / variant level
- `options.maxOutputTokens` (positive safe integer, optional) - Native output token budget (claude, opencode)
- `options.temperature` (finite non-negative number, optional) - Native sampling temperature (agent)
- `options.mcpConfig` (string or object, optional) - MCP servers: config path, inline LiNo, JSON or `{mcpServers}` object
- `options.strictMcpConfig` (boolean, optional) - Use only the servers from `mcpConfig`
- `options.additionalDirectories` (string or string array, optional) - Extra directories the agent may access
- `options.attachments` (string or string array, optional) - Files attached to the prompt (codex images, opencode files)
- `options.webAccess` (boolean, optional) - Toggle native web tools. Claude accepts `toolOptions.extraArgs: ['--tools', '']` with `webAccess: false` and merges its web-tool denials with `--disallowedTools`. With `webAccess: true`, an explicit Claude tool list must include both `WebSearch` and `WebFetch` or use `default`.
- `options.jsonSchema` (object, LiNo or JSON string, optional) - JSON Schema the final answer must match; the answer is `result.metadata.structuredOutput` (claude, codex, qwen). A top-level `$schema` declaration (zod 4 emits draft 2020-12) is dropped before the schema reaches the tool
- `options.gateway` (object, optional) - Route Claude, Codex, Agent or OpenCode through an API gateway: `{ baseUrl, tokenEnv }` or `{ router, tokenEnv }` (link-assistant/router preset). The token is read from the `tokenEnv` variable and never placed on the command line. `standaloneWebSearch` (boolean, optional; default `true` with `router`, `false` with `baseUrl`) declares that the gateway serves Codex's standalone web search route, so Codex Responses Lite models get the `web.run` tool
- `options.failFastOnAuthError` (boolean, optional) - Stop the run on the first Claude `api_retry` event with status 401 or 403 instead of letting it retry until your timeout; the result has `errorType: 'auth_refused'` and `apiErrorStatus`. Defaults to `true` with `gateway`, `false` otherwise
- `options.liveInput` (boolean, optional) - Keep stdin open as a stream-json channel for `sendMessage()`, `interrupt()` and `endInput()` (Claude, Qwen, Agent and compatible Antigravity versions). Only Claude and Qwen accept interrupts.
- `options.toolOverrides` (object, optional) - Replace parts of the tool configuration for this run: `buildCommand`, `parseOutput`, `extractSessionId`, `extractUsage`, `detectErrors` or the `supports*` capability flags. A `buildCommand` also drives an unregistered tool. See [tool overrides](docs/common-concepts.md#tool-overrides)
- `options.isolation` (string, optional) - 'none', 'screen', or 'docker' (default: 'none')
- `options.screenName` (string, optional) - Screen session name (required for screen isolation)
- `options.containerName` (string, optional) - Container name (required for docker isolation)
- `options.dockerImage` (string) - Image with Bash and the selected CLI, required with Docker isolation
- `options.dockerNetwork`, `options.dockerMemory`, `options.dockerCpus`, `options.dockerArgs`, `options.dockerKeepContainer` - [Docker launch settings](docs/common-concepts.md#docker-isolation)
- `options.timeoutMs` (number, optional) - Overall deadline for an attached run
- `options.toolOptions` (object, optional) - Additional tool-specific options
  - `toolOptions.extraEnv` - Variables added to the child environment through `spawn` (never placed on the command line; `null` unsets)
  - `toolOptions.inheritEnv` - `true` (default), `false`, or an allowlist of variable names to inherit from the host
  - `toolOptions.env` - Explicit environment that replaces the inherited one
- `options.handleSignals` (boolean, optional) - Install the shared SIGINT/SIGTERM handler for direct runs (default: true)
  - `executable` (string, optional) - Override the native executable path/name for any supported tool
  - `extraEnv` (object or `KEY=VALUE` / `[key, value]` array, optional) - Environment variables applied to the native tool process. A `null` value unsets an inherited variable (`env -u`), for example `{ ANTHROPIC_API_KEY: null }`.
  - `extraArgs` (string array, optional) - Raw native tool arguments appended after typed agent-commander arguments
  - `skipDefaultSafetyFlags` (boolean, optional) - Do not add default autonomous safety bypass flags such as Claude/Codex bypass flags or Qwen/Gemini `--yolo`
  - `permissionMode` (string, optional) - Explicit permission mode for Claude or `agent` (agent: `auto` | `plan` | `readonly` | `ask`)
  - `permission` (string, optional) - OpenCode-compatible `--permission` JSON policy for the `agent` tool
  - `sandboxMode` (string, optional) - Explicit Codex sandbox mode
  - `approvalMode` (string, optional) - Explicit Codex approval mode

**Returns:** Agent controller object with `start()`, `stop()`, `cancel()`, `sendMessage()`, `interrupt()`, `endInput()`, `getSessionId()`, `getMessages()`, and `getToolConfig()` methods

### `controller.start(startOptions)`

Starts the agent (non-blocking - returns immediately after starting the process).

**Parameters:**

- `startOptions.dryRun` (boolean, optional) - Preview command without executing
- `startOptions.timeoutMs` (number, optional) - Override the controller deadline for this attached run
- `startOptions.closeTimeoutMs` (number, optional) - Termination grace at the deadline and post-result close interval
- `startOptions.detached` (boolean, optional) - Run in detached mode
- `startOptions.attached` (boolean, optional) - Stream output to this process's stdout/stderr (default: true; library hosts usually pass `false`)
- `startOptions.signalHandlers` (boolean, optional) - Stop the run on SIGINT/SIGTERM of the host (default: `options.handleSignals`, which defaults to true). After cleanup the signal is handed back to the host, or re-raised so the process exits with 128 + N
- `startOptions.onMessage` (function, optional) - Callback for JSON messages
- `startOptions.onOutput` (function, optional) - Callback for raw output chunks

**Returns:** Promise resolving to `void` (or prints command in dry-run mode)

### `controller.stop(stopOptions)`

Stops the agent and collects output.

For `isolation: 'none'`: Waits for process to exit and collects all output.
For `isolation: 'screen'` or `'docker'`: Sends stop command to the isolated environment.

**Parameters:**

- `stopOptions.dryRun` (boolean, optional) - Preview command without executing
- `stopOptions.closeTimeoutMs` (number, optional) - Stop a process that stays alive this long after its final result (the Claude print-mode hang). The whole process group is stopped.
- `stopOptions.backgroundWaitMs` (number, optional) - Extra time allowed while the result reports background tasks that are still running

**Returns:** Promise resolving to:

```javascript
{
  exitCode: number,
  output: {
    plain: string,      // Raw text output (stdout + stderr)
    parsed: Array|null  // JSON-parsed messages (if tool supports it)
  },
  sessionId: string|null,  // Session ID for resuming
  usage: Object|null,      // Token usage statistics
  metadata: Object         // Normalized result metadata (see above)
}
```

### `createInputStream(options)` and `createOutputStream(options)`

Build or parse one Links Notation value per line. Use `parseNotation(text)` and `stringifyNotation(value)` for individual records. The JSON factories below retain native NDJSON support.

### `createJsonInputStream(options)`

Creates a JSON input stream for building NDJSON input.

**Parameters:**

- `options.compact` (boolean, optional) - Use compact JSON (default: true)

**Returns:** JsonInputStream with `add()`, `addPrompt()`, `addSystemMessage()`, `toString()`, `toBuffer()` methods

### `createJsonOutputStream(options)`

Creates a JSON output stream for parsing NDJSON output.

**Parameters:**

- `options.onMessage` (function, optional) - Callback for each parsed message
- `options.onError` (function, optional) - Callback for parse errors

**Returns:** JsonOutputStream with `process()`, `flush()`, `getMessages()`, `filterByType()` methods

## Isolation Modes

### None (Default)

Direct execution without isolation. Agent runs as a child process.

**Use case:** Simple, quick execution with full system access

**CTRL+C:** Stops the agent gracefully

### Screen

Runs agent in a GNU Screen session.

**Use case:** Detached long-running tasks that can be reattached

**Requirements:** `screen` must be installed

**Management:**

```bash
# List sessions
screen -ls

# Reattach
screen -r my-agent-session

# Detach
Ctrl+A, then D
```

### Docker

Runs agent in a Docker container with working directory mounted.

**Use case:** Isolated, reproducible environments

**Requirements:** Docker must be installed and running

**Management:**

```bash
# List containers
docker ps -a

# View logs
docker logs my-agent-container

# Stop
stop-agent --isolation docker --container-name my-agent-container
```

## Development

### Running Tests

```bash
# Node.js
npm test

# Bun
bun run test:bun

# Deno
deno test --allow-read --allow-write --allow-run --allow-env --allow-net --allow-sys=osRelease test/
```

### Running Examples

```bash
npm run example
```

### Linting

```bash
npm run lint
```

## Architecture

The library is built using patterns from [hive-mind](https://github.com/link-assistant/hive-mind) and uses:

- **use-m**: Dynamic module loading from CDN
- **command-stream**: Asynchronous command execution with streaming output

### Project Structure

```
agent-commander/
├── package.json               # Root manifest for GitHub npm installs
├── js/
│   ├── src/                   # JavaScript library source
│   ├── bin/                   # start-agent and stop-agent CLIs
│   ├── test/                  # JavaScript tests
│   ├── examples/              # JavaScript usage examples
│   └── package.json           # Published npm package manifest
├── rust/
│   ├── src/                   # Rust library and CLI source
│   ├── tests/                 # Rust tests
│   └── Cargo.toml             # Published crate manifest
├── scripts/                   # Release, changelog, and CI helpers
└── .github/workflows/         # js.yml, rust.yml, and e2e workflows
```

## Contributing

Contributions are welcome! Please ensure:

1. All tests pass: `npm test`
2. Code is linted: `npm run lint`
3. Tests work on Node.js, Bun, and Deno

## License

This is free and unencumbered software released into the public domain. See [LICENSE](LICENSE) for details.

## Acknowledgments

- Inspired by [hive-mind](https://github.com/link-assistant/hive-mind) - Distributed AI orchestration platform
- Testing infrastructure based on [test-anywhere](https://github.com/link-foundation/test-anywhere)
- Based on best experience from [@link-assistant/agent](https://github.com/link-assistant/agent)

## Related Projects

- [hive-mind](https://github.com/link-assistant/hive-mind) - Multi-agent GitHub issue solver
- [@link-assistant/agent](https://github.com/link-assistant/agent) - OpenCode fork for autonomous agents with a native permission system
- [test-anywhere](https://github.com/link-foundation/test-anywhere) - Universal JavaScript testing

## Monitoring and maintenance

Run `monitor-agent` for the passive parent forest, socket peers and causal timeline. Focus on a process with `monitor-agent --human --pid 1234`. Use `--diagnose --json` for the same evidence as structured data. Scripts that read the original row array can select `--lino` or `--json` explicitly.

Both distributions install `monitor-agent`. Read-only diagnostics support Linux (procfs and procps) and macOS (ps, libproc and lsof). Both need Python 3.9+ with SQLite. Use `--help` for the complete option list. It reports the current user's native and Node/Bun/Deno agent processes, including Pi and agy, with parent PID, controlling tty, CPU and memory percentages, uptime in seconds, process state, session and health. Zombies, confirmed orphans and suspects appear first. Unknown means there is insufficient evidence. A zombie needs its parent to reap it.

```sh
monitor-agent --json
monitor-agent --tool pi --tool codex --tree --json
monitor-agent --forest --sockets --sources --native --json
monitor-agent --tool codex --home-evidence --coverage --text
monitor-agent --pid 1234 --verbose
monitor-agent --db ~/.local/share/opencode/opencode.db --port 4096
monitor-agent --sessions sessions.json --kill-orphaned-agents
monitor-agent --prune-snapshots
monitor-agent --repair-claude /path/to/session.jsonl
monitor-agent --update agy --update codex
```

Read the [session evidence guide](docs/monitor.md) for supported launch modes, roles, associations, freshness and limitations. A resume argument describes a request. A fork source, an open transcript or a recent OpenCode database event only gives historical context. Use `--port` to explicitly query a known local OpenCode server. Use `--details` only in private to include title and message excerpts. Missing evidence stays unknown. `--verbose` reports lookup errors on stderr.

Maintenance is Linux-only and previews changes by default. Review the report before adding `--apply`. Use a trusted, current LiNo or JSON array such as `[{"tool":"opencode","pid":1234,"start":"87654","sessionId":"ses_123456789abcABCDEFGHIJKLMN","status":"completed","live":false}]` for orphan cleanup. Record the PID and creation identity at launch and check them against the report. Cleanup sends SIGTERM to a revalidated tree only for a reparented agent with a matching terminal session and no active evidence. Linux pidfd support is required. Narrow the selection with `--pid` and choose a different signal with `--signal`. Snapshot pruning retains stores modified within 15 minutes, existing worktrees and stores with unreadable records. Stop agents before applying maintenance. Claude repair backs up the transcript to a new `.bak` file before removing empty thinking blocks. Explicit updates use the installed Claude or agy updater and Bun global installs for other tools.

To close one connected TUI on Linux, preview `monitor-agent --tool opencode --tty tty1 --kill --json` or `monitor-agent --kill-pid 86444 --json`. Review the single match before adding `--apply`. This explicit override can interrupt active work. See [targeting by role, session and other process fields](docs/monitor.md#selecting-one-process-on-linux) for identity checks and examples. Idle and orphan cleanup keep their existing protections.

### Finding a recurring launcher

```sh
monitor-agent --tool opencode --tree --sources --watch 2 --json
monitor-agent --root 1234 --tree --sessions sessions.json --details
monitor-agent --tool opencode --sample 10 --sort deadest
monitor-agent --tool opencode --name bun --protect-pid 2446 --protect-pid 2276 --kill-idle 3 --max-cpu 0.1 --min-age 600
```

Each tree row includes its visible ancestors from the root to its immediate parent, including shells and other executors. Use `--root` to focus on one subtree. Repeat `--tool` or `--name` to select a union of agents and exact command names. Repeated `--pid` restricts the result further. Linux may truncate names. For a trusted launch record, add `"prompt"` to the session JSON alongside `tool`, `sessionId`, `pid` and `start`. Private details can include this excerpt or the latest available OpenCode user text and assistant activity. A session prompt is context, not proof of which instruction triggered a fork.

Watch prints one JSON array per poll with `--json`. The optional `--coverage`, `--forest`, `--sockets` and `--strict` views use a snapshot object instead. Stop with Ctrl-C or set `--count 30`. A changed path includes `firstAncestors`. Source rows (`source=true`) rank surviving launchers by cumulative first sightings (`observed`), with current `direct` children, total matching `descendants`, and newly seen matches (`spawned`, including the initial baseline). Check the deepest common ancestor when counts tie. A chain can stop at an inaccessible parent. Polling can miss short-lived processes and cannot recover ancestry lost before observation.

Sort by `deadest` (zombie, orphan, suspect, unknown, active, then lower CPU and greater age), `liveliest` (reverse), `cpu` or `age`. The first sample uses lifetime CPU unless you supply `--sample SECONDS`. Subsequent polls measure CPU across the watch interval. One fully occupied core is 100%.

Idle cleanup is separate from orphan cleanup. It requires an explicit tool, name or PID and samples for ten seconds by default. It selects at most N idle leaves in deadest order (defaults ≤0.1% CPU and ≥60 seconds old). Each decision includes a reason. It skips unsampled, active, zombie and protected processes, including shared services, connected clients, unresolved agents, incomplete socket observations and descendants of active or protected PIDs. Review the preview before repeating with `--apply`, which samples again and rechecks identity, tasks, socket peers, CPU ticks and children before signalling. A waiting process can still be useful. Protect CI runners and services explicitly. Watch mode never applies changes.

### Attached runs

```sh
start-agent --tool agy --working-directory . --prompt "Summarize this project" --plan-only --json --close-timeout-ms 0
```

Use `agy` or `antigravity` for a current CLI with headless print support. It accepts model, reasoning effort, additional directories and conversation resume. Use planning mode or `--skip-default-safety-flags` to avoid automatic permission bypass. The native print argument can be visible in the process list.

`--json` requests native events for reliable completion detection. During attached collection, the default wait after a terminal event or recognized input request is 60 seconds. Set `--close-timeout-ms 0` to signal on the next poll. The library settings are `closeTimeoutMs` and `close_timeout`. Extra background wait defaults to zero. A successful native result survives commander-initiated termination. Prompts like “Waiting for user input” and “Press enter to continue” can be detected in plain output. Silence alone does not establish an input wait. Use `--timeout-ms` for an absolute deadline. Detached runs have their own lifecycle. Unix group cleanup cannot reach a descendant that creates a separate session.

### Pi coding agent

Install `pi` on PATH. With a prompt, the command builder selects `--print` for text or `--mode json` for a JSON event stream. The TUI launch builder leaves both flags off. An attached launch without a prompt or JSON inherits the terminal descriptors. On Unix the Rust launcher uses `setsid` or Python 3 to create a session.

```sh
start-agent --tool pi --working-directory . --prompt "Summarize this project" --json \
  --model vendor/model --gateway-router https://router.example --gateway-token-env ROUTER_TOKEN
```

Set `ROUTER_TOKEN` in the environment first. A gateway requires a model ID. Pi uses the router's OpenAI-compatible endpoint or an explicit `--gateway-base-url`. The command creates a private `PI_CODING_AGENT_DIR`, writes a `models.json` with an environment reference, and removes the directory on exit. Without a gateway Pi uses its normal configuration.

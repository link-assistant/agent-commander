# agent-commander

[![npm version](https://img.shields.io/npm/v/agent-commander?label=npm&style=flat)](https://www.npmjs.com/package/agent-commander)
[![JavaScript CI/CD](https://github.com/link-assistant/agent-commander/actions/workflows/js.yml/badge.svg)](https://github.com/link-assistant/agent-commander/actions/workflows/js.yml)

JavaScript bindings and CLI tools for controlling AI coding agents through their native command-line interfaces.

This package supports Node.js 22.13 or later, Bun, and Deno. It provides `start-agent`, `stop-agent`, `monitor-agent` and `conversation-agent` binaries plus a library API for process management, isolation, JSON streaming, model aliasing, and read-only planning mode.

On Windows, Deno also needs `--allow-sys=osRelease` for terminal color detection in command-stream's dependencies.

Run `start-agent --version` or `start-agent -v` for the installed package version. Unknown launcher options are errors. Use `--tool-arg` or `--docker-arg` for a forwarded option.

Use `monitor-agent --tree --human` to see controlling terminals. The [monitor guide](https://github.com/link-assistant/agent-commander/blob/main/docs/monitor.md#selecting-one-process-on-linux) explains how to preview and signal one Linux process by PID, tty or other fields.

## Links Notation configuration

Commander reads ordered relations and nested LiNo objects at every configuration layer. Use `--args-lino` for a command argument document. Structured reports default to LiNo. For example, `--result` collects one LiNo response, `--result-json` collects JSON and `--show-config --format json` prints JSON for existing scripts. Native agent protocols retain their own formats.

Use `agent-commander/config` for typed `agent`, `createConfigScope`, `checkConfig` and `inspectConfig` functions. Inspect the settings and their sources without starting an agent.

```sh
start-agent --tool claude --no-config --show-config --config-lino 'defaults timeout-ms 1m'
```

The [configuration guide](https://github.com/link-assistant/agent-commander/blob/main/docs/configuration.md) covers precedence, trust, native settings, supported connectors and examples for every tool.

## Agent connectors

Import `connectAgent`, `listConnectors`, `probeConnector` and `registerConnector` from `agent-commander/connectors`. Run `start-agent --list-connectors` to compare one-shot, persistent and remote interfaces. The [versioned matrix and examples](https://github.com/link-assistant/agent-commander/blob/main/docs/connectors.md) cover configuration, queueing, steering, replies, runtime requirements and migration.

## Portable conversations

Use `conversation-agent` or the async `conversation` library function to export, replay and continue sessions across tools, or back up and synchronize private archives. See the [conversation and backup guide](https://github.com/link-assistant/agent-commander/blob/main/docs/conversations.md) for LiNo, JSON, YAML and XML examples. Requires Python 3.9+ with SQLite.

## Install

```bash
npm install agent-commander
```

```bash
npm install -g agent-commander
```

```bash
bun add agent-commander
```

For Deno, install the package with npm and import `agent-commander` from your script. Use the installed dependency tree when running it.

```bash
npm install agent-commander
deno run --node-modules-dir=manual --allow-read --allow-run --allow-env --allow-sys=osRelease main.mjs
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
- `--[no-]gateway-standalone-web-search`: whether the gateway serves Codex's standalone web search route (`alpha/search`); on by default with `--gateway-router`
- `--isolation <mode>`: `none`, `screen`, or `docker`
- `--dry-run`: print the command without executing it

Claude-specific options include `--append-system-prompt`, `--fallback-model`, `--session-id`, `--fork-session`, `--verbose`, and `--replay-user-messages`.

## Library

```javascript
import { agent } from 'agent-commander';

const controller = agent({
  tool: 'claude',
  workingDirectory: '/tmp/project',
  prompt: 'Return a short implementation plan',
  model: 'sonnet',
  readOnly: true,
});

await controller.start({ attached: false });
const result = await controller.stop();

console.log(result.exitCode);
console.log(result.output.plain);
console.log(result.metadata);
```

`result.metadata` is a normalized summary for Codex, Claude Code, OpenCode, Qwen Code, Gemini CLI, Agent, Pi and Antigravity (agy). It includes success and error classification, session ID, usage-limit reset details, result summary, cost estimates, stream token usage, optional model usage, and sub-agent call summaries.

### Completion, usage and cancellation

For direct JSON runs, `metadata.success` requires a native terminal event and a successful process exit. Empty or unfinished streams report `incomplete_stream`; stderr stays in `output.plain` while parsed events, session IDs and usage come from stdout. Agent's default NDJSON mode uses the same check. Parent session metadata excludes Claude subagent-scoped results.

`stop()` waits for a direct process to finish. Use `await controller.cancel()` to interrupt it and collect the final result. Unix cancellation signals the process group; Windows cancellation signals the immediate child. A native CLI that ignores SIGTERM needs a caller-managed termination policy.

`start({ timeoutMs, closeTimeoutMs })` sets an overall deadline and its termination grace. On expiry, `stop()` returns `exitCode: null`, `errorType: "timeout"`, captured output and partial usage.

`stop({ closeTimeoutMs, backgroundWaitMs })` ends a process that stays alive after its final result (the Claude print-mode hang, hive-mind#1280). It allows `backgroundWaitMs` more while the result reports running background tasks. Such a run keeps `success: true` with `terminatedAfterResult: true`. `metadata` also reports `signal`, `limitResetsAt`, `limitWindow`, `apiError`, `apiErrorStatus` (for Codex too), `apiRetryStatus`, `terminalReason`, `requestId`, `observedModels`, and the background-task fields.

When a failed Codex or Claude run did not print its usage limit, `stop()` reads the last turn of the Codex rollout or the last entry of the Claude transcript and sets `limitSource` to `codex-rollout` or `claude-transcript` (hive-mind#3570). `canResumeCodexSession({ threadId, codexHome })` tells whether `codex exec resume` can find a thread (hive-mind#2888). `detectUsageLimitSources` and `isRecoverableToolError` are Hive Mind's classifiers.

Usage preserves native final totals without adding repeated assistant snapshots. Codex `inputTokens` means fresh input; inclusive input is `inputTokens + cacheReadTokens`. Cache and reasoning fields are reported when supplied. Gemini and Qwen expose token usage and native model usage through the same result contract.

Bundled aliases track a recorded Hive Mind catalogue (v2.39.5: `sonnet` is `claude-sonnet-5-5`, `opus` is `claude-opus-5-5`); exact model IDs pass through for caller-managed live discovery. Omitting `model` leaves selection to the native CLI. Claude's `opus` execution alias stays rolling. Common `resume` works for all eight tools; Agent adds `--no-fork`, and OpenCode uses `--session`.

See the [parity audit](../docs/case-studies/issue-50/README.md) and [dependency example](../examples/hive-mind-dependency.mjs), which can run against a credential-free fixture for any tool.

### Running inside a service

`start()` defaults to `attached: true`, which streams the tool's output to this process's stdout and stderr. A library host usually passes `attached: false` and reads `result.output` or `onOutput` instead.

A direct run (`isolation: 'none'`, not detached) stops its tool when the host process receives SIGINT or SIGTERM. All concurrent runs share one listener per signal. After cleanup, the signal goes back to the host: if the host has its own listener for it, the host decides what happens next; otherwise the signal is re-raised, and the process exits with 128 + N, never with 0. A host that owns shutdown turns the handler off and cancels runs itself:

```javascript
const controller = agent({
  tool: 'claude',
  workingDirectory,
  prompt,
  handleSignals: false,
});
await controller.start({ attached: false }); // or start({ signalHandlers: false })
abortSignal.addEventListener('abort', () => controller.cancel());
```

Secrets and private input stay off the command line, which other local users can read in `ps` and `/proc/<pid>/cmdline`. `toolOptions.extraEnv` values go through the `spawn` environment (docker isolation forwards them by name with `-e NAME`). `toolOptions.inheritEnv` limits what the child inherits: `true` (default), `false`, or an allowlist such as `['PATH', 'HOME', 'LANG']`. `toolOptions.env` replaces the inherited environment with an explicit map. `extraEnv` is applied on top in both cases. Claude `systemPrompt` and `appendSystemPrompt` are written to 0600 temporary files and passed with `--system-prompt-file` and `--append-system-prompt-file`. `jsonSchema` is also written to a file for Claude, Codex and Qwen. Claude and Qwen still receive the schema as one argument, so it must stay under Linux's 128 KiB per-argument limit (`MAX_ARG_STRLEN`). Codex reads the file directly. A dry run prints the inline form.

### Launch options, live input and run telemetry

```javascript
import { agent, getToolVersion } from 'agent-commander';

const { meetsMinimum } = await getToolVersion({
  tool: 'claude',
  minimumVersion: '2.0.0',
});

const controller = agent({
  tool: 'claude',
  workingDirectory: '/tmp/project',
  prompt: 'Refactor the parser',
  reasoningEffort: 'high',
  maxOutputTokens: 4096,
  mcpConfig: {
    mcpServers: { docs: { type: 'http', url: 'http://127.0.0.1:4100/mcp' } },
  },
  strictMcpConfig: true,
  additionalDirectories: ['../shared'],
  liveInput: true,
});
await controller.start();
controller.sendMessage('Keep the public API unchanged');
const result = await controller.stop();
console.log(result.metadata.usageWindows, result.metadata.contextUsage);
```

A tool without a native flag for a launch option throws before it starts; `getLaunchCapabilities(tools.codex)` reports what a tool supports. `attachments` works for Codex (`--image`) and OpenCode (`--file`). `jsonSchema` (an object, LiNo or JSON text) asks Claude, Codex or Qwen for an answer that matches the schema and reports it as `metadata.structuredOutput`. `gateway: { baseUrl | router, tokenEnv, standaloneWebSearch? }` routes Claude, Codex, Agent or OpenCode through an API gateway without putting the token on the command line; `standaloneWebSearch` (default `true` with `router`) lets Codex Responses Lite models use the gateway's standalone web search. `failFastOnAuthError` (on by default with `gateway`) stops Claude on its first 401/403 retry with `errorType: 'auth_refused'`. `interrupt()` ends the running turn for Claude and Qwen; `endInput()` closes stdin. `metadata.usageWindows` comes from Claude `rate_limit_event` messages and Codex `rate_limits`; `metadata.contextUsage` reports the last and peak context fill against the model's window. For Codex, `stop()` reads both from the thread's rollout file. See [launch options](../docs/common-concepts.md#launch-options) and the [upcomputer case study](../docs/case-studies/issue-57/README.md).

Pass a positive safe integer as `maxOutputTokens` or a finite non-negative number as `temperature`. The `maxOutputTokens` and `temperature` booleans returned by `getLaunchCapabilities(tools[toolName])` indicate which controls the tool can apply at launch.

Use `inputFiles: ['resume.pdf', 'criteria.json']` with any built-in tool to stage private copies and include their paths in the prompt. PDFs with selectable text also get a text copy for agents with text-only file readers. Combining `inputFiles` with `readOnly: true` requires Docker isolation. The container applies the native read-only policy and can read the staged copies without a host workspace mount.

Set `webAccess: false` to disable the built-in web tools or `webAccess: true` to enable them. Codex uses standalone search with a gateway. Leaving the option unset preserves the tool's existing configuration. The switch controls built-in web tools. Network isolation uses Docker's network settings.

For Claude, set `toolOptions.extraArgs: ['--tools', '']` with `webAccess: false` to run with no built-in tools. With a nonempty tool list or the default tool set, the switch adds `WebSearch` and `WebFetch` to any existing `--disallowedTools` or `--disallowed-tools` rules. With `webAccess: true`, an explicit `--tools` list must contain both web tools or be `default`, and native deny rules must permit both tools.

OpenCode applies the switch as a global permission. Before sending the prompt, the controller checks the resolved OpenCode permissions and rejects conflicting agent policies, session resumption and remote attachment. Use `workingDirectory` to select the workspace for a run with the switch.

For Codex, pass `pricing: { 'gateway-model': { input: 4, cachedInput: 1, output: 12 } }` with your own USD rates per million tokens. A priced run puts the estimate in `metadata.pricingInfo` with `source: 'token-estimate'`. An unpriced model returns `null`.

Claude's `jsonSchema` limit is 131,071 UTF-8 bytes after compact serialization. Above the limit, agent-commander uses root `$defs` and `$ref` to share repeated subschemas where references can be preserved and sharing saves bytes. Real launches also compact oversized schemas supplied through `toolOptions.jsonSchemaFile` into a private copy. If the result still exceeds the limit, launch fails with `error.code === 'json_schema_too_large'` and reports the sizes before and after compaction.

### Tool overrides

`toolOverrides` replaces a failing or missing part of a tool for one run: `buildCommand`, `parseOutput`, `extractSessionId`, `extractUsage`, `detectErrors` or a `supports*` capability flag. With a `buildCommand` it also drives a CLI that is not registered. `resolveToolConfig({ toolName, toolOverrides })` returns the merged configuration.

```javascript
import { agent, escapeArg, tools } from 'agent-commander';

const controller = agent({
  tool: 'claude',
  workingDirectory: '/tmp/project',
  prompt: 'Describe the screenshot',
  attachments: ['shot.png'],
  toolOverrides: {
    supportsAttachments: true,
    buildCommand: ({ attachments, ...options }) =>
      `${tools.claude.buildCommand(options)} --image ${attachments.map(escapeArg).join(' ')}`,
  },
});
```

See [tool overrides](../docs/common-concepts.md#tool-overrides).

### Real TUI capture

Use `captureAgentTui()` when a test must exercise the same interactive terminal
interface a person sees. It supports `claude`, `codex`, `opencode`, `agent`,
`gemini`, and `qwen` without switching them to their JSON/headless modes:

```javascript
import { captureAgentTui } from 'agent-commander';

const capture = await captureAgentTui({
  tool: 'codex',
  workingDirectory: '/tmp/project',
  prompt: 'Inspect the failing test',
  promptAfter: 'What do you want to work on?',
  startupInteractions: [
    { after: 'Do you trust the contents of this directory?', key: 'ENTER' },
  ],
  // Defaults to an 80×30 terminal whose rendered content is 4:3.
  aspectRatio: 4 / 3,
  interactions: [
    { after: 'Choose an option', key: 'DOWN' },
    { after: 'Second option', key: 'ENTER' },
    { after: 'Working', resize: { cols: 120, rows: 40 } },
  ],
  stopMarker: 'Finished',
  artifactDirectory: 'artifacts/codex',
  artifactOptions: {
    borderRadius: 0,
    cellWidth: 9,
    cellHeight: 18,
    fontSize: 14,
    padding: 12,
    background: '#111827',
    foreground: '#e5e7eb',
  },
  artifacts: ['svg', 'gif', 'cast', 'frames', 'transcript'],
});

console.log(capture.transcript);
console.log(capture.events); // normalized message and tool_call events
```

The result includes command-stream's unrolled transcript, settled frames, raw
asciicast event stream, and normalized semantic events. The artifact directory
contains `transcript.txt`, `frames.lino` (or `frames.json` with `frameFormat: 'json'`), `session.cast`, `snapshot.svg`, and
the self-contained animated `recording.svg`, plus `recording.gif` for consumers
that cannot animate SVG. Use `artifacts` to select bundle formats and
`artifactOptions` to customize renderer geometry and theme. Explicit `cols` and
`rows` override the default geometry. `frameMode: 'writes'` records a frame
after every PTY write instead of after each settle, and `recording: false`
keeps only the latest frame and the last 1 MB of output for long sessions
(command-stream 4.0.1). Partial artifacts are also written when the terminal
command times out.

For large generated prompts, pass `promptFile` or let the controller create a temporary prompt file automatically for `claude`, `codex`, `opencode`, `agent`, `qwen`, and `gemini`:

```javascript
const controller = agent({
  tool: 'codex',
  workingDirectory: '/tmp/project',
  promptFile: '/tmp/agent-prompt.txt',
  model: 'gpt-5.5',
});
```

Pass tool-specific options through `toolOptions`:

```javascript
const controller = agent({
  tool: 'claude',
  workingDirectory: '/tmp/project',
  prompt: 'Continue the previous investigation',
  resume: 'abc123',
  toolOptions: {
    fallbackModel: 'sonnet',
    appendSystemPrompt: 'Prefer concise findings.',
    replayUserMessages: true,
  },
});
```

For parity with fast-moving native CLIs, pass raw executable, environment, and argument overrides for any supported tool through `toolOptions`:

```javascript
const controller = agent({
  tool: 'codex',
  workingDirectory: '/tmp/project',
  promptFile: '/tmp/agent-prompt.txt',
  toolOptions: {
    executable: '/opt/codex/bin/codex',
    // `null` unsets an inherited variable
    extraEnv: { CODEX_HOME: '/tmp/codex-home', OPENAI_API_KEY: null },
    reasoningEffort: 'high',
    skipDefaultSafetyFlags: true,
    sandboxMode: 'workspace-write',
    approvalMode: 'never',
  },
});
```

## Shared Behavior

JavaScript and Rust expose the same core concepts:

- Tool selection and model alias mapping
- `none`, `screen`, and `docker` isolation modes
- Dry-run command preview
- JSON/NDJSON output parsing for tools that support it
- Read-only planning mode for tools with enforceable native restrictions
- Per-command approval (ask mode) with a normalized `permission_request`/`permission_response` relay for tools with a drivable native handshake
- Launch options, live input, usage windows, context usage and the tool version probe
- Per-run tool overrides for the command builder, output parser, session ID and usage extractors, and capability flags

See [shared concepts](../docs/common-concepts.md) for behavior that should stay aligned across both packages, including the [per-command approval parity table](../docs/common-concepts.md#per-command-approval-ask-mode).

## Release Flow

JavaScript releases use Changesets:

```bash
npm run changeset
npm run changeset:version
npm run changeset:publish
```

The GitHub Release workflow publishes language-specific releases with `js_` tags and `[JavaScript] vX.Y.Z` release names.

## Test

```bash
npm test
npm run lint
npm run format:check
```

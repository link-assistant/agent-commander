# Configure an agent run

Both `start-agent` binaries and the libraries accept [Links Notation](https://github.com/link-foundation/links-notation) (LiNo). Try the [example global file](../examples/config/global.lino) without changing your home directory. These two commands only check and inspect settings.

```sh
start-agent --check-config examples/config/global.lino
start-agent --no-config --config examples/config/global.lino --tool claude \
  --profile review --show-config
```

The second command selects Sonnet, Claude's plan permission mode, JSON output and a 300000 ms deadline. To run it, replace `--show-config` with `--working-directory . --prompt "Review this diff"`. A profile requiring read-only protection fails before startup on Pi and Antigravity.

## Choose a lifetime

- **User defaults.** Put [global.lino](../examples/config/global.lino) in `agent-commander/config.lino` under an absolute `XDG_CONFIG_HOME`. Otherwise the base is `~/.config` on Unix, `~/Library/Application Support` on macOS or `%APPDATA%` on Windows. Missing optional files are skipped.
- **One project.** Opt in with `--trust-project-config` to read exactly `.agent-commander/config.lino` in the agent's working directory. There is no parent search. Inspect a repository's file before trusting it. A file can select executables, arguments, containers and environment variables. Supplying an explicit path or setting the environment overlay also grants trust to that file.
- **Several commands.** Set `AGENT_COMMANDER_CONFIG` to one file for a shell or use a library scope. Each invocation reads its own snapshot.
- **One command.** Pass `--config PATH` or `--config-lino TEXT` as often as necessary. File names are relative to the invoking process. Use a real path for files. Configuration never needs prompt stdin and `-` is rejected.

With the global example installed, try the [overlay](../examples/config/trial.lino) on two separate connections. The subshell leaves the caller's environment unchanged.

```sh
(
  export AGENT_COMMANDER_CONFIG="$PWD/examples/config/trial.lino"
  start-agent --tool codex --working-directory . --prompt "Explain the build"
  start-agent --tool pi --working-directory . --prompt "Explain the tests"
)
start-agent --tool codex --working-directory . --config examples/config/trial.lino \
  --config-lino 'defaults timeout-ms 60000' --prompt "Summarize the changes"
```

Both subshell calls have two minutes. Codex retains high effort and its concurrency limit. The [one-shot override](../examples/config/inline.lino) allows one minute. Add `--timeout-ms 30000` to allow 30 seconds. The next ordinary invocation has 15 minutes again.

### Merge order

Later layers win. The order is built-in defaults, global file, trusted project file, environment overlay, explicit files in argument order, the selected profile, inline documents in argument order, then explicitly supplied CLI or API options. `--no-config` skips global, project and environment discovery. Explicit files, profiles and inline text still apply.

Profile rows from all documents, including inline, form one layer in document order. Ordinary inline settings apply after this layer. Within each layer, process common settings first, then matching tool settings. Later assignments to the same key in the same scope replace earlier ones. Unset options keep their previous value. Explicit `false` and `0` count as assignments. For example, use `--no-json` or `--json=false` to disable inherited JSON. An enabled `result-lino` or `result-json` selects the response format and requests native JSON events. The higher-priority format wins, and `plan-only true` requests the corresponding native planning restriction. Clear the stronger option as well to disable an implied setting.

## Object documents and command arguments

Every file and inline layer also accepts the [object form](../examples/config/object.lino) of [lino-objects-codec](https://github.com/link-foundation/lino-objects-codec). This is a complete document.

```lino
(
  defaults (
    timeout-ms 15m
  )
  tool (
    claude (
      model sonnet
    )
  )
  profile (
    review (
      timeout-ms 5m
      read-only true
    )
  )
)
```

Common settings can also go at the root. Nest a tool inside a profile for a tool-specific policy. Use a list for repeated values, `null` or an empty list to reset, and quotes for strings that look like numbers or booleans. A tool's `native` object accepts `arg`, an `env` map and, for Codex, dotted keys. Use the ordered relation form below for named policies. Documents can use different forms in the same invocation. Legacy JSON objects remain valid.

The CLIs expand a leading LiNo argument document. Pass it as the first argument or after `--args-lino`. The object maps CLI option names to values, with camelCase and snake_case normalized by [lino-arguments](https://github.com/link-foundation/lino-arguments). Use an array of strings for positional subcommands or exact argv ordering. No implicit project environment files are loaded. A prompt or a native argument containing parentheses stays literal.

```sh
start-agent --args-lino '(o: (tool "claude") (noConfig true) (showConfig true))' \
  --config examples/config/object.lino --profile review
```

### Structured input and output

| Interface | Default and compatibility |
| --- | --- |
| Inspection | `--show-config` and `--check-config` emit a LiNo record. Use `--format json` to change serialization without changing the agent settings being inspected. |
| Runs | Ordinary launches keep their native console behavior. `--result` or `--result-lino` collects one LiNo response. `--result-json` selects the JSON response. `--json` requests native JSON events. Approval requests use LiNo lines by default and accept either reply format. |
| Tool settings | `--mcp-config` reads inline LiNo or a .lino file relative to the tool directory. `--schema`, `--lino-schema` and `--json-schema` accept inline LiNo or JSON. The adapter translates these values before calling the tool. |
| [Connectors](connectors.md) | Supply a LiNo object or path to `--connector-config`. Inventory, probes and control records use one LiNo value per line. Use `--json` or `--format json` for JSON Lines. |
| Monitoring | Supply a LiNo or JSON array to `--sessions` inline or by file. Reports use LiNo. Use `--json` for JSON or `--text` for the text table. |
| [Conversations](conversations.md) | Reports, replay, handoff history and backup manifests use LiNo. Select `--json` for compatibility. Archive file extensions select the archive codec. |
| TUI and streams | Frame capture writes `frames.lino`. Choose JS `frameFormat: 'json'` or Rust `FrameFormat::Json` for the legacy file. Generic stream factories process LiNo lines. Explicit JSON stream constructors retain their native framing. |

For structured data use JS `parseNotation` and `stringifyNotation(value, true)` or Rust `agent_commander::notation::{parse, stringify}`. Omit the JS pretty flag or call Rust `stringify_line` for a single record. Numeric values must fit the target runtime. Use strings for large identifiers. The native tools' own configuration files, HTTP bodies, JSON-RPC and SDK traffic still use their specified formats.

## Schema 1

Each statement is an anonymous link with ordered references. An optional single `schema 1` declares the version. Files without a declaration use version 1. Other versions are rejected. Repeated words such as `tool`, model names and option names are ordinary references.

```lino
schema 1
defaults timeout-ms 15m
defaults json true
tool codex native agents.max_concurrent_threads_per_session 256
tool claude add-dir 'docs and examples' src
profile review read-only true
profile review tool claude model sonnet
profile review tool claude reset add-dir
```

- Use `defaults SETTING`, `tool TOOL SETTING`, `profile NAME SETTING` or `profile NAME tool TOOL SETTING`. Quote a reference containing whitespace or LiNo punctuation. A list is one statement with multiple ordered values. Assigning a list replaces the whole list.
- Use `reset KEY` in place of a setting to remove the accumulated value, restoring the built-in or native default. A reset can target a nested setting, for example `tool pi reset native env PI_CODING_AGENT_DIR`. A later layer may supply it again.
- Use a named definition only to give a policy its own identity. The colon introduces the body. `defaults: (json true)` is invalid as a settings statement. Keep settings inside a policy unscoped. They inherit the scope of each `uses` link.

The [shared policy](../examples/config/shared.lino) supplies the same two settings to two profiles.

```lino
review-policy:
  read-only true
  timeout-ms 300000
profile review uses review-policy
profile audit uses review-policy
```

A policy body may also contain `uses OTHER`. The parser resolves references independently in each document before the merge. Only `uses` requires a local definition. Forward references work. Missing targets, duplicate, reserved or unused definitions, expansion cycles, excessive expansion and nested anonymous expressions in scalar positions are errors. A selected profile must exist. Profile names can span files, policy definitions cannot.

### Settings

Keys use the same spelling as launch flags, without the leading dashes. Choose the tool and working directory on the invocation so discovery and adapter selection are unambiguous. Keep callbacks, process handles and environment inheritance controls in the host API.

| Group | Keys and accepted values |
| --- | --- |
| Generation | `model`, `fallback-model`, `reasoning-effort` are strings. `max-output-tokens` is a positive safe integer. `temperature` is a finite nonnegative number. |
| Input | `prompt`, `prompt-file`, `system-prompt`, `append-system-prompt`, `mcp-config` are strings. `input-file`, `attach`, `add-dir` are lists. `live-input` and `strict-mcp-config` are booleans. |
| Output and logging | `json`, `result-lino`, `result-json`, `verbose`, `replay-user-messages` are booleans. `json-schema` takes a LiNo or JSON object, quoted when used in an ordered relation. |
| Permissions | `read-only`, `plan-only`, `approve-each`, `web-access`, `skip-default-safety-flags` are booleans. `permission-mode ask` selects `approve-each`. `sandbox` takes a Codex mode or Gemini boolean. Codex `approval-mode` accepts `never`, `on-request`, `on-failure` or `untrusted`. |
| Timing | `timeout-ms`, `close-timeout-ms`, `background-wait-ms` take unsigned integers in milliseconds or with `ms`, `s`, `m`, `h` suffixes, through 2147483647 ms. The overall timeout must be positive. The other two accept zero. Use milliseconds for numeric CLI flags. |
| Session | `resume` and `session-id` take identifiers. `fork-session`, `dry-run`, `attached`, `detached`, `fail-fast-on-auth-error` take booleans. The JS host also exposes `handle-signals`. |
| Isolation | `isolation` is `none`, `screen` or `docker`. `screen-name`, `container-name`, `docker-image`, `docker-network`, `docker-memory`, `docker-cpus` are strings. `docker-arg` is a list and `docker-keep-container` is boolean. |
| Provider | Set one of `gateway-base-url` or `gateway-router`, plus `gateway-token-env` naming the token variable. `gateway-standalone-web-search` is boolean. Use a model for Pi, OpenCode and agent. The latter two can inherit a model from their native inline JSON. |
| Transport | `connector`, `protocol`, `transport` and `endpoint` select the combinations below. A provider gateway URL and an agent endpoint serve different purposes. |
| Native | `tool-executable` selects a program. `tool-arg`, `tool-env` (each entry is `NAME=value`) and `native arg` take lists. `native env NAME` takes one string. Codex also accepts dotted native keys. |

Booleans use lowercase `true` or `false`. Nested native settings require a tool scope. Each `native arg` element is one literal argv entry. For Codex a dotted key generates a process-local `-c key=value` TOML override. Numeric and boolean references are typed, other values are strings. The example concurrency key requires a positive safe integer. For another adapter use its native argument or child environment interface.

```lino
tool pi native arg --no-session
tool pi native env PI_CODING_AGENT_DIR '/private/path/for/this/run'
tool codex native agents.max_concurrent_threads_per_session 256
tool opencode endpoint 'http://localhost:4096'
```

## Adapter mappings and limits

The default connection runs the local CLI with `connector cli`, `protocol stdio`, `transport stdio`. Model aliases use the existing catalog. All adapters accept a model and JSON output. The reference versions below describe the [CLI inventory](https://github.com/link-assistant/agent-commander/issues/101). Check native help for older installations and provider-specific model or effort availability. Commander does no version probe when inspecting files. The automated examples use deterministic substitute executables.

| Tool and reference | Translation and limits |
| --- | --- |
| Codex 0.180.0 | `exec --model --json`, `--effort`, `--reasoning-summary`, `--service-tier`, MCP servers, web policy, images, output schema and gateway overrides. Read-only uses `--ask-for-approval never` with `--sandbox read-only`. Other sandbox modes are `workspace-write` and `danger-full-access`. Approval or sandbox selection suppresses the default bypass. Native keys require support in the installed Codex. No per-command relay. |
| Claude Code 2.1.337 | `--model`, `--effort`, `--output-format stream-json`, `--permission-mode plan` for review. Supports approval relay, web policy, output budget, strict MCP, schema, gateway, added directories, live input, fallback model, appended system prompt, verbose logs, replay, session ID and fork. No Codex sandbox flags. |
| OpenCode 1.19.5 | `run --model --variant --format json`, files via `--file`. Local restrictions use `OPENCODE_PERMISSION`, budgets use `OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX` and gateway providers use `OPENCODE_CONFIG_CONTENT`. No live input, relay, schema or MCP override. Web policy with resume is restricted. |
| Qwen Code 0.29.6 | `--model`, `--approval-mode plan`, stream JSON with live input, schema, MCP and extra directories. No native reasoning-effort, gateway or approval relay. |
| Gemini CLI 0.51.0 | `-m`, `--approval-mode plan`, stream JSON output, extra directories and boolean `sandbox` to request `--sandbox`. No live input, effort, gateway or relay. |
| @link-assistant/agent 0.26 | `--model`, `--temperature`, JSON events, live input, web policy and `LINK_ASSISTANT_AGENT_CONFIG_CONTENT` gateway. Native `--permission-mode readonly`, `plan` or `ask` requires 0.24.0 or newer. Plan may ask about actions that readonly would deny. No effort or schema flag. |
| Antigravity 1.6.1 | Both `agy` and `antigravity` select the same settings. Uses `--model`, `--effort`, `--conversation`, `--add-dir` and stream JSON. Live input requires a build with `--input-format`. `plan-only` uses `--mode plan`. Hard read-only, gateway and approval relay are unsupported. |
| Pi | Requires a CLI supporting `--mode json` or `--print`, `--model` and `--system-prompt`. The gateway uses a private provider directory. No commander resume, read-only, plan, relay, live input, staged files or effort setting. |

### Other connections

Use the [connector registry](connectors.md) for explicit non-CLI connector flags and additional scoped connector IDs. The scoped Codex App Server and Pi RPC settings below use dedicated one-turn processes. Protocol and transport are inferred when omitted. Incompatible combinations fail before launch.

- For Codex use `connector app-server`, `protocol json-rpc`, `transport stdio`. Requires [App Server](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md) with `--listen stdio://`, initialization, `thread/start` or `thread/resume` and `turn/start`. Native configuration travels on the private subprocess. Thread parameters carry the working directory, model, developer instructions and requested permissions. The turn carries effort, input and output schema. Requested sandbox and approval must be confirmed.
- For Pi use `connector rpc`, `protocol rpc`, `transport stdio`. Requires [Pi RPC](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md) supporting `--mode rpc --no-session`, a prompt response, `agent_settled` and orderly shutdown on EOF. Command acceptance alone does not establish turn completion.
- Both private connections own the child's stdin for one turn. They require foreground execution with `isolation none`. They reject interactive approval, plan-only, live input, staged files, extra directories and gateway overrides. Unexpected server requests fail closed. Supply a prompt or prompt file. Use `--json` for native protocol events or `--result` for the final response.
- For a running OpenCode server, set `endpoint 'https://server.example'` with `connector cli`, `protocol http` and `transport http`. This requires [run --attach](https://github.com/anomalyco/opencode/blob/v1.19.5/packages/opencode/src/cli/cmd/run.ts#L191-L207). Supply a trusted HTTP(S) URL without credentials, query or fragment. Only the native client connects. Commander rejects local permission or web restrictions, a gateway override and an output budget on a shared endpoint.

Enforced permissions take priority over native flags. For agent and Antigravity, a separate read-only request cannot be downgraded by selecting plan-only. Read-only conflicts with approval relay, a writable Codex sandbox or a different approval policy. Staging files under read-only requires Docker. Raw arguments, environment overrides, configuration-selected executables and arbitrary Codex keys are rejected with enforced restrictions or a shared endpoint. The typed concurrency limit is safe to combine with these controls. An explicit executable supplied by the caller is trusted. Only use raw settings with trusted inputs.

## Library calls

This shell loop inspects every supported agent. The [TypeScript example](../js/examples/config.mts) and [Rust example](../rust/examples/config.rs) exercise the same set.

```sh
for tool in codex claude opencode qwen gemini agent agy antigravity pi; do
  start-agent --no-config --tool "$tool" --show-config \
    --config-lino 'defaults timeout-ms 1m'
done
```

### JavaScript and TypeScript

Use the typed `agent-commander/config` entry point or import the functions from the main JavaScript package. A standalone `agent(options)` accepts the same file and inline options. Scope files and inline documents precede invocation documents in their respective layers. Explicit options use camelCase and retain priority over LiNo.

```js
import { checkConfig, createConfigScope } from 'agent-commander/config';

checkConfig('examples/config/global.lino');
const scope = createConfigScope({
  discoverConfig: false,
  configFiles: ['examples/config/global.lino'],
  profile: 'review',
});
const options = {
  tool: 'claude',
  workingDirectory: '.',
  configLino: 'defaults timeout-ms 1m',
  prompt: 'Review this diff',
};
console.log(scope.inspectConfig(options));
const controller = scope.agent(options);
await controller.start();
const result = await controller.stop();
```

### Rust

Use `agent_commander::config::check_config` for a standalone file. A `ConfigScope` can be cloned to add a single call's documents. Explicit options use schema keys in a JSON object. `null` resets a key. `resolve` returns a snapshot for inspection and launch. The existing low-level `agent(AgentOptions)` API still takes its settings directly.

```rust
use agent_commander::config::ConfigScope;
use serde_json::json;
use std::path::Path;

#[tokio::main]
async fn main() -> Result<(), String> {
    let scope = ConfigScope {
        no_config: true,
        files: vec!["examples/config/global.lino".into()],
        profile: Some("review".into()),
        ..Default::default()
    };
    let mut call = scope.clone();
    call.inline.push("defaults timeout-ms 1m".into());
    let explicit = json!({"prompt": "Review this diff"});
    let settings = call.resolve("claude", Path::new("."), &explicit)?;
    println!("{}", settings.inspect());
    let (mut controller, start) = settings.agent()?;
    controller.start(start).await?;
    let _result = controller.stop(Default::default()).await?;
    Ok(())
}
```

For future adapters the tool name can appear in files before installation. To select one, register the adapter or supply its builder and capabilities through JS `toolOverrides` or Rust `ConfigScope.tool_overrides`. The same scope, merge, type and safety checks run before its builder. A new transport needs explicit protocol handling.

## Diagnostics, privacy and cleanup

`--check-config PATH` checks one graph and its typed settings without consulting any other layer. `--show-config --tool TOOL` additionally validates the effective adapter combination, defaulting the working directory to `.`. Both avoid launching processes. The latter emits `values` and `sources` keyed by normalized setting. A file or numbered inline document has a one-based line. Line zero identifies a built-in, API or CLI value. Diagnostics retain parser or adapter reasons and identify the setting when available.

Inspection masks prompts, native secrets, raw options, schema and MCP payloads, provider and endpoint fields. It never needs to print the token value. Put credentials in inherited environment variables and reference their names with `gateway-token-env`. Avoid secrets in paths, model names, command arguments or identifiers. Native output, library launch objects and the host's shell history may contain private data.

Configuration files are read only. Commander applies changes to a child command, child environment or private thread and turn requests. It never writes these settings into native user configuration or shared server configuration. Agent history and agent-initiated work still follow native behavior. On resume, reapply the desired configuration. The previous command's one-shot overrides are not stored by Commander.

For foreground runs, allow the controller to finish with `stop()` or cancel it. Normal completion, cancellation, errors and deadlines use the existing process cleanup. Prompt and schema files live in private `agent-commander-*` temporary directories. Staged inputs use a private `.agent-commander-*` directory in the work tree. Pi CLI gateway sessions create `/tmp/agent-commander-pi.*` and remove it on shell exit. Detached screen or container sessions have their own lifetimes. Stop them explicitly before cleanup. A host crash or hard kill can prevent cleanup. After confirming the process, container and session have stopped, inspect ownership and remove only that run's abandoned directories. Keep personal and project configuration files intact.

## Codex version compatibility

Use `reasoning-effort`, `reasoning-summary` (auto, concise, detailed or none) and `service-tier` (default, fast, flex or ultrafast). API names are camelCase in JS and snake_case under Rust launch options. For local exec and resume the selected executable is probed with the run environment. A stable `codex-cli` version from 0.180.0 selects the corresponding native flags. Older, unknown, unprobed Docker and dry-run launches retain process-local `-c` overrides for `model_reasoning_effort`, `model_reasoning_summary` and `service_tier`. Avoid supplying the same setting via raw arguments. Explicit CLI connectors additionally check advertised help. App Server sends structured parameters. Successful argument generation alone cannot confirm which tier or model a provider served.

Use the native typed reference mechanism above for provider-specific settings. For example, a Codex profile can supply `model_context_window`, `model_auto_compact_token_limit`, `plan_mode_reasoning_effort`, `memories.generate_memories` or a provider-specific auxiliary model key if the selected binary accepts it. A native reference is passed through with its type. Its availability and meaning belong to that version of the external tool. No profile, subagent concurrency, memory or provider policy from Hive Mind is enabled by default.

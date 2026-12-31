# Agent connectors

**Contract version 1 · 2026-12-27** · [Verification by release](../dev/log/issues/101/pulls/102/README.md) · [Examples](../examples/connectors/)

For one Codex task use `print` or `pipe`. For a second message on the same connection, use `app-server` and wait for the first turn to complete. To change an active turn, steer with its ID. To schedule distinct work, request `queue`. These operations depend on the connector and negotiated capabilities.

Commander uses Links Notation for connector options, inventory, diagnostics, receipts, and live control records. Use `--json` or `--format json` for JSON Lines output. The matrix describes **agent-side** encodings. The host translates between commander records and the native APIs, including mandatory JSON-RPC, SSE and JSONL messages.

## Versioned matrix

Versions identify the locally inspected binaries. The [native](../dev/log/issues/101/pulls/102/native.md), [RPC](../dev/log/issues/101/pulls/102/rpc.md) and [server and SDK](../dev/log/issues/101/pulls/102/http-sdk.md) reports distinguish real turns, simulated providers, protocol fixtures, missing releases, account requirements and unsupported routes. The earlier inventory used Claude 2.1.337, OpenCode 1.19.5, Qwen 0.29.6, Gemini 0.51.0, agent 0.26.0 and Antigravity 1.6.1. Always probe the installed release.

`print` sends an argument. `pipe` sends text through EOF. `file` reads a UTF-8 `promptFile` locally and uses the tool's single-prompt path. Each of those connections accepts **one** prompt. A second process may resume a saved session. JSONL means one JSON object per line. In the control column, “next” means another prompt after completion, “reply” means responding by request ID and “interrupt” targets a turn. All owned clients support close. In the platform column, CLI requires a runnable local executable and OS support for its arguments. Network clients need the specified server. SDK requires the package listed below. Local real-agent checks used Linux. The same connectors are available to both CLIs and libraries through the JS host.

| Tool and version | Connector | Input | Output | Live control | Session | Server and ownership | Platform |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Codex 0.180.0 | `print`, `pipe`, `file` | text, images | JSONL or text | one | exec, resume or continue | owned client | CLI |
| Codex | `attach`, `cloud` | text through EOF | JSONL or text | one | remote exec or cloud task | shared `--remote` endpoint or signed-in cloud | CLI |
| Codex | `app-server` | JSONL blocks, images | JSONL events | next, steer, negotiated queue, reply, interrupt | new or resumed thread | owned stdio | CLI |
| Codex | `app-server-unix`, `app-server-ws` | JSON blocks | WebSocket events | same as stdio | new or resumed thread | shared App Server | Unix socket or WS(S) |
| Codex | `queue` | one text message | admission | queue | existing thread ID or exact name | native local or remote client | CLI |
| Codex | `mcp` | text | tool results | next, reply | codex and codex-reply | owned historical MCP server, absent in 0.180.0 | older CLI |
| Codex | `sdk` | blocks, local images | events | next, interrupt | new or resumed thread | owned | SDK |
| Claude Code 2.1.358 | `print`, `pipe`, `file` | text | text, JSON or stream-json | one, optional partials | resume, continue, fork | owned | CLI |
| Claude | `stream-json` | text or content blocks | JSONL, partials | next, local queue, reply, interrupt | resume, continue, fork | owned | CLI |
| Claude | `background` | text | launch result | launch only | attach separately via terminal | shared background session | CLI |
| Claude | `mcp` | text | Agent result or SendMessage admission | next, reply | agent ID or supplied recipient | owned `mcp serve` | CLI |
| Claude, Qwen | `sdk` | streaming user messages | partials, results | next, queue, reply, interrupt | resume | owned | SDK |
| OpenCode 2.6.7 | `print`, `pipe`, `file`, `attach` | text, files | JSONL or text | one | resume, continue, fork when advertised | local or shared HTTP(S) | CLI |
| OpenCode 1.x | `http`, `http-async`, `sdk` | parts, files | sync result or admission and SSE | next, reply, interrupt | create or resume | shared serve or web API | HTTP(S), optional SDK |
| OpenCode 2.6.7 | `http-v2`, `sdk-v2` | text, files | inbox ID and events | next, queue, steer, reply, interrupt | create or resume | shared serve or owned embedded SDK | HTTP(S) or SDK |
| Qwen 0.31.1 | `print`, `pipe`, `file` | text | text, JSON or stream-json | one, optional partials | resume, continue, fork | owned | CLI |
| Qwen | `stream-json` | text or content blocks | JSONL, partials | next, local queue, reply, interrupt | resume, continue, fork | owned | CLI |
| Qwen | `qwen-io`, `qwen-io-attach` | append JSONL submissions | JSON file or FD | next, reply | new or existing TUI | owned PTY or shared file pair | regular files, FD 3 on POSIX |
| Qwen | `http` | prompt or mid-turn update | admission and SSE | next, queue, negotiated steer, reply, interrupt | thread or resume | shared experimental bridge | HTTP(S) |
| Gemini 0.74.1 | `print`, `pipe`, `file` | text | text, JSON or stream-json | one | resume or latest | owned | CLI |
| Gemini | `a2a` | JSON-RPC message | SSE | next, reply, cancel task | context and task IDs | shared streaming 0.3.x A2A server | HTTP(S) |
| Gemini | `sdk` | text | stream | next, interrupt | new or resumed | owned | built SDK source |
| @link-assistant/agent 0.30.0 | `print`, `pipe`, `file`, `json` | text or JSON stdin | OpenCode or Claude events | one | resume or continue, optional fork | owned | CLI |
| agent | `stream-json` | JSONL | OpenCode or Claude events | next, local queue, interrupt, reply in OpenCode format | resume or continue, optional fork | owned | CLI |
| agent | `http` | parts, files | message result | next | create or resume | shared session API | HTTP(S), Bun source host |
| Antigravity 1.6.4, `agy` or `antigravity` | `print`, `file`, `attach`, `remote-agent` | text via print argument | text, JSON or stream-json where advertised | one | conversation or continue | local, shared CLI server or remote project | CLI |
| Antigravity | `stream-json` | JSONL where advertised | JSONL | next, local queue | conversation or continue | owned client | compatible CLI only |
| Pi 1.12.0 | `print`, `pipe`, `file` | text, files | text or JSON events | one | select, continue or fork session | owned | CLI |
| Pi | `rpc` | commands, text and images | IDs and JSONL events | next, steer, follow-up, extension UI reply, abort | session ID or path | owned | CLI |
| Pi | `sdk` | text | subscribed events | next, steer, follow-up, abort | ID within working directory | owned | SDK |
| Gemini, Qwen, OpenCode, Antigravity, Codex, Claude | `acp` | JSON-RPC content blocks | session updates | next, reply, cancel | resume or load if advertised | owned, optional bridge for Codex and Claude | CLI or bridge |
| All eight | `pty` | terminal keystrokes | terminal bytes as text | successive input, exit only | interactive, resume, tool-specific attach | owned terminal client | Bun Terminal or command-stream Node PTY helper |

`antigravity` defaults to the `agy` executable. Override `executable` or `--tool-executable` for other names. `standalone` selects OpenCode's standalone mode or Antigravity's embedded server. Codex cloud accepts `cloudEnvironment` for a new thread. Antigravity `remote-agent` accepts `project`. These routes require the native account and any remote workspace configuration. They do not use invented cloud URLs.

## Select and inspect

```sh
start-agent --list-connectors --tool codex
start-agent --tool codex --connector app-server --probe-connector
start-agent --tool codex --connector auto --require steer --probe-connector
start-agent --tool codex --connector print --read-only --prompt 'Summarize this directory'
start-agent --tool codex --connector file --prompt-file task.txt --read-only
start-agent --tool codex --connector app-server --connector-stdio
start-agent --tool codex --connector app-server-ws --endpoint ws://127.0.0.1:4500 --read-only --prompt 'List files'
```

In a source checkout use `node js/bin/start-agent.mjs`. A Rust `start-agent` installation delegates these same explicit flags to the host. `--list-connectors` is static and side-effect free. `--probe-connector` checks help and version output, package resolution or an explicit endpoint without sending a prompt. It can verify a server handshake or health response, never provider billing eligibility. Some optional bridges start a session even for help, so their probe only checks executable availability. The connected `info` includes negotiated capabilities and available server/version information.

Use the [shared configuration layers](configuration.md) for common settings such as a model, timeout, endpoint or policy. `--no-config` disables discovery, and `--trust-project-config` enables trusted project settings. For an explicit connector, use `--connector-config FILE` for camelCase connector fields. The library's `connectorConfig` accepts a path, a LiNo object string or an object. JSON remains valid input. Connector-specific settings take precedence over the shared layers. Explicit flags and defined API options win over both.

For example, save this as `client.lino` and run `start-agent --connector-config client.lino --prompt 'Read the README'`.

```lino
(
  tool "codex"
  connector "app-server"
  readOnly true
  timeoutMs 90000
)
```

Use `--show-config` to inspect redacted shared settings without executing the connector, and `--check-config FILE` to validate an independent commander document. Protocol and transport values must match the selected adapter. Private Codex app-server sessions support the scoped reasoning effort and concurrency settings. Shared connections reject these private overrides. The same scope options (`configFiles`, `configLino`, `profile`, `discoverConfig`, `trustProjectConfig`) work with `connectAgent`, `probeConnector` and the Rust bridge. Adapter-specific inputs such as `required` belong in the connector object or explicit flags. For example, a leading `--args-lino '(o: (tool "codex") (connector "app-server") (probeConnector true))'` supplies CLI arguments without consuming stdin.

Require capabilities explicitly with repeated `--require` flags. Forced adapters reject missing capabilities before sending. `auto` is opt-in. Without an endpoint it checks `print`, `stream-json`, `app-server`, `rpc`, then `acp`. HTTP(S) tries `http`, `http-v2`, then `a2a`. WS(S) and Unix endpoints select their matching App Server adapters. `attempts` records skipped choices. Only missing software, absent dependencies and unsupported features allow another probe. There is one open and no automatic submission retry. Select an SDK, PTY or special operation explicitly.

Use an explicit configured endpoint, HTTPS/WSS outside loopback, or an absolute Unix socket path. Use `tokenEnv` (`--token-env NAME`) for bearer auth, and add `username` for HTTP Basic. Do not put credentials in URLs, argv, example files or prompts. Configuration may execute programs and must be trusted. Avoid passing unrelated environment secrets. HTTP and WS clients decline redirects. A provider URL configures inference for a tool and cannot select an agent endpoint. The transport preserves the native login and TLS defaults. A remote server must enforce its own permissions. The adapter rejects a requested local policy it cannot enforce.

## Lifecycle and messages

For OpenCode JSON connectors, pass `--thinking` to request visible reasoning. See the [reasoning support matrix and live event fields](reasoning.md#live-connectors).

```js
import { connectAgent } from 'agent-commander/connectors';

const session = await connectAgent({
  tool: 'codex',
  connector: 'app-server',
  required: ['successive', 'reply'],
  readOnly: true,
  async onEvent(event) {
    if (event.type === 'request') await session.reply(event.requestId, 'reject');
    if (event.type === 'result') console.log(event.text);
  },
});
try {
  for (const text of ['Remember iris.', 'Which word did I say?']) {
    const receipt = await session.sendMessage(text);
    const done = await session.waitForCompletion();
    console.log(session.sessionId, receipt.status, done.status);
  }
} finally {
  await session.close();
}
```

`connectAgent` opens or resumes without sending. A receipt reports `unconfirmed` for a write without an acknowledgement, `accepted` for admission, `queued` for delayed input or `delivered` when the protocol confirms handling. None alone guarantees a successful turn. Inspect `complete.status`, `error` and process `exitCode`. Per-turn defaults are 120 seconds. `timeoutMs` also bounds discovery, open and control requests. When an error leaves delivery uncertain, retain the session ID, reopen explicitly with `resume`, and inspect agent history before deciding whether to send more work.

- Await completion before a successive prompt. For a running Codex turn use `session.sendMessage('Narrow the scope', {mode:'steer', turnId: receipt.turnId})`. A stale ID fails. Use `{mode:'queue'}` for a distinct follow-up. Native stream queues wait locally until a terminal frame. App Server queue admission is experimental and checked on the connected thread. Use `connector:'queue', resume:threadId` for the CLI queue command. Its completion records admission. Watch subsequent App Server notifications for the queued turn.
- `onEvent` receives `session`, `turn`, `partial`, `tool`, `request`, `result`, `usage`, `error`, `complete` and other `native` events. IDs are included when exposed. `native` carries the original envelope when available. Process native data as sensitive input. Keep callbacks short. The JS session retains no transcript. CLI controls are capped at 64 outstanding requests. Rust buffers up to 4096 interleaved events. Drain them with `next_event()`.
- `session.reply(id, 'reject')` denies a request. Inspect the native request before responding. App Server, ACP, Pi and MCP also accept protocol-specific replies. Native permissions use `once`, `always` where supported, or `reject`. The SDK and HTTP adapters validate the decision or question payload. For Claude, explicit `approveEach` needs an installed CLI with manual permission mode. The Claude and Qwen SDKs only ask about operations their own policies flag, so they reject `approveEach`. Read-only Codex SDK runs disable approval escalation.
- Supply `attachments` on each send, or repeated CLI `--attach` for paths. Codex accepts image paths, Pi RPC takes image blocks containing `type`, `data` and `mimeType`, ACP checks negotiated block formats, and HTTP file parts refer to server-visible URIs. Use native structured content only where supported. A local path is meaningful only on the filesystem that reads it.
- `interrupt()` asks to end the active turn and keeps the connection. `endInput()` ends new submissions. `stop()` drains pending work then closes. `cancel()` interrupts when supported and closes. `close()` terminates owned resources and disconnects shared transports. `detach()` requires shared ownership. No shared server shutdown is issued. Protocol failures arrive via `onDisconnect` and reject pending waits. A CLI timeout exits 124, other connector failures exit nonzero.


## CLI protocol v1

With `--prompt`, the CLI prints one LiNo object per line for events and the receipt and exits after completion. The line codec escapes embedded newlines so each frame is unambiguous. Legacy JSON controls remain accepted on the same input stream. Use `--connector-stdio` when replies or multiple submissions are possible. Start `start-agent --tool codex --connector app-server --read-only --connector-stdio`. After the `ready` frame with `protocolVersion: 1`, enter these lines interactively. Wait for the first `complete` event before line two and the second before line three. Closing stdin immediately closes the connection.

```lino
(o: (id 1) (op "prompt") (content "Remember iris."))
(o: (id 2) (op "prompt") (content "What was the word?"))
(o: (id 3) (op "close"))
```

Each command gets a `response` with its `id` and a `result` or `error`. Events can arrive before the response and carry a `type` of `event` and the payload in `event`. A `failure` is fatal. Distinguish the command ID, the native `requestId` and the `turnId`. The other operations are `queue` and `steer` (same fields as `prompt`, plus `turnId` for steering), `reply` with `requestId` and `response`, `interrupt`, `endInput`, `wait`, `stop`, `cancel` and `detach`. You can reply while another command is pending. For example, send `(o: (id 4) (op "reply") (requestId 7) (response "reject"))` for request 7. Do not rely on the order of responses. The Rust host `agent-connector --bridge` accepts an additional first line containing a LiNo or JSON connection object. An initial JSON frame selects JSON replies for existing clients. Set `json: true` in the options when calling a legacy JSON Lines bridge from Rust.

## Servers, terminals and optional packages

For a local test in an isolated environment, run `codex app-server --listen ws://127.0.0.1:4500` and use the WS example above. For a private Unix socket use `--listen unix:///absolute/path.sock` and pass the same URI as `--endpoint` with `app-server-unix`. Keep unauthenticated listeners private. Supply `--resume THREAD_ID` to reattach. The server outlives the client.

Gemini A2A keeps the same task alive between prompts. Save the completion event's `sessionId` and `turnId`. Reconnect using `--resume CONTEXT_ID --task-id TASK_ID` (library keys `resume` and `taskId`). A bare final Gemini state change to `input-required` ends a turn. Pending permission requests still require a reply.

The [server setup guide](../dev/log/issues/101/pulls/102/http-sdk.md#server-discovery-and-launch) includes authenticated `opencode serve`, Qwen's experimental `serve --http-bridge`, the [Bun host for agent](../examples/connectors/http-agent-server.mjs) and Gemini A2A. Check the endpoint with `--probe-connector` first. An agent's `--server` switch alone need not expose a usable listener.

- To use the interactive client, choose `--connector pty --connector-stdio`. A prompt submits terminal text and Enter. Use `--prompt-after` with a known readiness marker. Check what is on screen before sending anything, especially when a human approval may be pending. Only process exit establishes completion. Use `close` to dispose of the terminal.
- Use `--terminal-mode attach --resume ID` for Claude background sessions or a running Qwen daemon. Qwen accepts `--daemon-port` and `--server-directory`. Claude also supports `cloud`, `teleport` and `remote-control` where advertised. Antigravity offers shared server attach, `remote-control` and `hub`. Pairing and browser setup require a person. Hub accepts no prompt. Managing a daemon, pairing devices, configuring an MCP client and selecting a provider are separate from sending agent messages.
- For Qwen's owned dual-output terminal, choose `qwen-io` with a private file pair or `--json-fd 3` on POSIX. For `qwen-io-attach`, start the TUI with `--input-file` and `--json-file`, then give both paths to the connector. It observes new records from EOF. Use private files in a trusted directory. The attached client never deletes them.
- For `agent` stream-json choose `--output-format opencode` for permission replies or `--output-format claude` for the alternate event dialect. Resume and continue pass `--no-fork` unless `--fork-session` was selected.
- Install optional SDK packages alongside the JS host. The [SDK table](../dev/log/issues/101/pulls/102/http-sdk.md#optional-sdk-selection) names the exact versions of `@openai/codex-sdk`, `@anthropic-ai/claude-agent-sdk`, `@qwen-code/sdk`, `@earendil-works/pi-coding-agent`, `@opencode-ai/sdk` and `@opencode/sdk`. Gemini's `@google/gemini-cli-sdk` requires a compatible source build. For ACP, Codex and Claude require the separate [bridges](../dev/log/issues/101/pulls/102/rpc.md) `@zed-industries/codex-acp@0.16.0` and `@agentclientprotocol/claude-agent-acp@0.120.1` respectively. Install a trusted executable on PATH or specify `executable`.

## Examples and runtime differences

The [JavaScript](../examples/connectors/client.mjs), [TypeScript](../examples/connectors/client.ts) and [Rust](../rust/examples/connectors.rs) clients accept `print`, `app-server` or `app-server-ws`. Each sends one or two prompts, denies approval requests and closes its connection. From a checkout with the JS dependencies installed and a configured Codex CLI, try the following. Override `CODEX_BIN` for a local executable. For WS, set `CODEX_URL` and optionally `CODEX_TOKEN`.

```sh
node examples/connectors/client.mjs print
node --experimental-strip-types examples/connectors/client.ts app-server
CODEX_URL=ws://127.0.0.1:4500 cargo run --manifest-path rust/Cargo.toml --example connectors -- app-server-ws
```

In Rust use `agent_commander::connectors::ConnectorRegistry::default()`. Its async `list()`, `probe(options)` and `connect(options)` use in-memory `serde_json::Value` objects. Use `agent_commander::notation::parse` to read a LiNo document or build values with `serde_json::json!`. The bridge uses one LiNo record per line by default. Call `send_message(text, "prompt")`, drain `next_event()` through completion and answer requests with `reply`. For steering or attachments, `request(json!({"op":"steer","turnId":id,"content":"Focus on tests"}))` assigns the command ID. Finish with `close().await`. Dropping a connection closes its input.

- Explicit Rust connections and CLI flags require the npm `agent-commander` host on PATH, or set `AGENT_COMMANDER_CONNECTOR` to a trusted `agent-connector` executable. Debug builds in a checkout use Node and the adjacent JS package. Use an executable wrapper on platforms where npm only provides shell scripts. Existing Rust launch and live input paths have no JS dependency.
- Node 22.13+ is the reference host. Bun and Deno can also run the JS client. PTY depends on Bun Terminal or the optional native helper in command-stream. Deno needs permissions for the selected file, process, environment and network operations. SDK compatibility depends on the provider package. Unix sockets and inherited file descriptors require OS support. Windows needs a spawnable binary for each native tool. POSIX-only test peers skip there.

## Migration and extensions

Omit `connector` and `connectorConfig` to retain the existing launch API, `liveInput`, logs, replay, PTY capture and exit codes. In JS, `agent({tool:'claude', connector:'stream-json', prompt:'Hello'}).start()` returns the explicit connection and submits the configured prompt. The controller exposes `sendMessage`, `interrupt`, `endInput`, `stop` and `cancel`. Use `connectAgent` for direct streaming without a retained event list. Explicit connectors use their own structured events and policy checks. Unsupported legacy launch options produce diagnostics. Review each tool's policy options before migrating.

Use `registerConnector(adapter)` from `agent-commander/connectors` and call the returned function to unregister. Provide an ID, tools, protocol, transport, encodings, ownership and capabilities. Implement a safe `probe(options)` and `open(options, emit, fail)`. Observe `options.signal`, reject unenforceable policies, return negotiated capabilities and a driver with `send` and `close`. Implement advertised controls, correlate replies, emit `complete` only at the actual terminal boundary and call `fail` on disconnect. See the [types](../js/src/connectors/index.d.mts) and [minimal adapter](../examples/connectors/echo.mjs).

```sh
start-agent --tool demo --connector echo --connector-module ./examples/connectors/echo.mjs --prompt hello
```

The explicit module must default-export the adapter. The host does not search the agent workspace for plugins. Rust can pass `connectorModule` or use `registry.register(tool, connector, program)` to route that pair to another executable implementing the bridge.

## Verification

Run `node --test js/test/connectors*.test.mjs` for the protocol fixtures. For installed agents, `node experiments/connectors/integration.mjs --list` lists all registered pairs. Put the desired connection objects in a LiNo array file, then use `RUN_AGENT_CONNECTORS=1 node experiments/connectors/integration.mjs /path/to/cases.lino`. Legacy JSON arrays are accepted. Append `--json` for JSON Lines results. These tests **can incur charges and modify files**. Use an isolated test account, disposable workspace and trusted endpoints. See [example cases](../dev/log/issues/101/pulls/102/http-sdk.md#optional-sdk-selection).

Use `during` set to `queue` or `steer` for supported in-flight controls. Configure `promptFile` for file cases. PTY cases need `promptAfter`, `prompt`, `expect`, `second` and `secondExpect` markers that distinguish replies from terminal echo. The runner checks successive turns and stable IDs where available, then probes shared endpoints after detach. The [case study](../dev/log/issues/101/pulls/102/README.md) lists isolated real-client checks and the routes that still require external setup.

## Migration checks

The [contract inventory](../js/test/fixtures/connector-contracts.txt) enumerates the tool, connector, protocol, transport, ownership and required capabilities for every registered route. [Route checks](../js/test/connector-contracts.test.mjs) compare it to the runtime registry and reject incompatible transports before launch. Use `privateInput: true` with native clients to reject routes requiring a prompt in argv, including Antigravity's print-based file route. Choose an advertised stdin or stream-json route for confidential data. Never put credentials in raw arguments or endpoint URLs. Keep native output and any private captures within the account boundary.

A completion carries `outcome`. An admission or background launch leaves completion unknown. After an uncertain acknowledgement, reconcile the existing session before attempting another submission. See the [migration and verification guide](../dev/log/issues/144/pulls/145/README.md) for offline replay, external evidence and recovery.

# RPC evidence for [PR 102](https://github.com/link-assistant/agent-commander/pull/102)

## Installed routes and observations

All local model runs below used the named, real agent processes against test providers on loopback. They used temporary working directories, isolated home directories and synthetic responses. No hosted inference or personal account was needed. Runs used Linux and Node 26.15.1. The Codex checks and the nine deterministic protocol tests also passed with Bun 1.5.0.

| Agent | Connector and prerequisite | Observation |
| --- | --- | --- |
| Codex CLI 0.180.0 | `app-server`, `app-server-unix`, `app-server-ws` | All three passed two completed turns on one thread, sandbox confirmation, disconnect, resume, active-turn steering, queue admission and interruption. Both shared servers remained reachable. |
| Codex CLI 0.180.0 | `attach` and `queue` with explicit Unix and WS endpoints | Both transports passed `codex exec --remote` with exit code 0 and a thread ID. Both passed `codex queue --remote` to an existing thread. Queue success establishes admission only. |
| Gemini 0.74.1 | `acp`, requires a configured key or login | Missing-key diagnostic in a fresh home. With local Gemini responses, two successful prompts shared history, streamed a reply and passed resume. |
| Qwen 0.31.1 | `acp`, requires configured authentication | Fresh home reported authentication required. With a local OpenAI-compatible provider, two prompts, history, partial text and resume passed. |
| OpenCode 2.6.7 | `acp` subcommand | Session setup passed in a fresh home. Two prompts, history, partial text and resume passed with a local provider. |
| Antigravity 1.6.4 | `agy acp`, also used for the `antigravity` alias | Reached ACP. The agent rejected unauthenticated session setup with “Authentication required”. No signed-in account test. |
| Codex and Claude | `acp` via [codex-acp 0.16.0](https://www.npmjs.com/package/@zed-industries/codex-acp/v/0.16.0) and [claude-agent-acp 0.120.1](https://www.npmjs.com/package/@agentclientprotocol/claude-agent-acp/v/0.120.1) | npm bin metadata identified the executable names. Both binaries were absent. Install the bridge separately, add it to PATH or supply `executable`, and configure credentials. The adapter skips CLI help because a bridge can start a protocol stream instead. |
| Pi 1.12.0 | `rpc` via `pi --mode rpc` | Three ordered user inputs reached the local model in a single run. Observed `agent_start`, `agent_end`, then one `agent_settled`. Successive prompt, resume by ID and abort also passed. |
| Claude Code 2.1.358 | `mcp` via `claude mcp serve` | Discovery returned Agent and SendMessage. Agent produced a reply, usage and agent ID. A follow-up to that ID reached the model again and returned a routing acknowledgement. |
| Codex CLI 0.180.0 | Historical `mcp` via `codex mcp-server` | The installed CLI rejected that subcommand. The historical `codex` and `codex-reply` contract was tested with a mock. Use App Server on this version. |

## Protocol decisions

- [Codex App Server](https://developers.openai.com/codex/app-server/) uses JSONL for stdio. The [Unix transport](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-transport/src/transport/unix_socket.rs) upgrades a local socket to WebSocket. A raw newline socket client cannot speak that transport. The client uses [ws](https://github.com/websockets/ws) with redirects disabled, normal TLS verification and a bearer header when configured. Closing the client never sends a shared-server shutdown command.
- Comparing `codex app-server generate-json-schema --out DIR` with the `--experimental` output showed that thread queue methods are experimental. The client requests experimental access and probes `thread/queue/list` on the selected thread before allowing `thread/queue/add`. Queue admission returns a submission ID. Steering requires a matching active turn ID. The two operations have different timing and failure semantics. A failed submission is never repeated by another transport.
- A start response establishes the turn ID. Notifications can arrive first, especially when stdout contains several frames per read. Buffer a limited number while the response is pending and complete only the matching turn. Ignore other threads. Preserve unrelated turn notifications as native events. In the real test a held model response establishes when work is in progress before steering and interrupting.
- [ACP session setup](https://agentclientprotocol.com/protocol/v1/session-setup) and the [prompt lifecycle](https://agentclientprotocol.com/protocol/v1/prompt-turn) determine resume and completion. Negotiate protocol v1, use `session/resume` or `session/load` only when advertised and match the prompt response by request ID. Deny pending permission requests on cancellation. Resource links are standard ACP inputs. Image, audio and embedded context require the corresponding negotiated capability. A client that needs file delegation or terminal operations can use the [ACP SDK](https://github.com/agentclientprotocol/typescript-sdk) separately. This adapter advertises neither operation.
- [Pi commands](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc-commands.md), [extension UI](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc-extension-ui.md) and [event framing](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/json.md) use typed JSON records. A command response acknowledges admission. A session can continue after a low-level run ends, so the adapter waits for settlement or a directly handled prompt. The mock includes an extra low-level run and out-of-order acknowledgements. Pi also distributes a typed [RpcClient](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md). Direct framing lets a CLI-only installation share process management with the other adapters.
- The [MCP tools protocol](https://modelcontextprotocol.io/specification/2025-06-18/server/tools) lets servers offer arbitrary tools. Only the named agent messaging tools are selected. The historic [Codex server](https://github.com/openai/codex/blob/rust-v0.110.0/codex-rs/mcp-server/src/codex_tool_runner.rs) returns a structured thread ID for follow-ups. With Claude, `Agent` starts a subagent and subsequent prompts target that ID. Explicit `mcpTool: 'SendMessage'` requires a recipient. A send receipt cannot guarantee the recipient's final report. Claude's MCP tools provide no sandbox confirmation, so requested sandbox or approval modes fail before launch. Managing MCP servers or consuming provider tools alone does not establish an inbound message route.

## Reproduce

Install the JS dependencies and place the relevant CLI executables on PATH. Each integration command is independent. The discovery script opens sessions without sending model prompts.

```sh
node --test js/test/connectors-rpc.test.mjs
bun test js/test/connectors-rpc.test.mjs
node experiments/connectors/rpc-discover.mjs
node experiments/connectors/rpc-live.mjs
bun experiments/connectors/rpc-live.mjs
node experiments/connectors/rpc-acp-live.mjs gemini
node experiments/connectors/rpc-acp-live.mjs qwen
node experiments/connectors/rpc-acp-live.mjs opencode
node experiments/connectors/rpc-claude-live.mjs
PI_EXECUTABLE=/path/to/pi node experiments/connectors/pi-live.mjs
```

For authenticated ACP bridges, Antigravity, or a historical Codex MCP binary, the following optional checks use the caller's account and can incur model charges. Run only in a trusted environment with appropriate tool policies. The example requests text-only answers in a temporary directory and rejects permission requests.

```sh
node examples/connectors/rpc-account.mjs agy acp
node examples/connectors/rpc-account.mjs antigravity acp
node examples/connectors/rpc-account.mjs codex acp
node examples/connectors/rpc-account.mjs claude acp
node examples/connectors/rpc-account.mjs codex mcp
```

Real external WSS, account-specific policies, Windows and older installed releases were untested here. The mock checks bearer headers, malformed or split records, deadlines, EOF, version gates, stale turns, interleaved requests, denied permissions and reconnect without replay. The POSIX shebang and Unix socket cases are skipped on Windows. TCP WebSocket fixtures remain portable.

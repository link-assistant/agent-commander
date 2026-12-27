# Connector investigation for issue 101 and PR 102

The [source request](issue.json) is a snapshot of [#101](https://github.com/link-assistant/agent-commander/issues/101). At intake on 2026-12-27, the issue comments, sub-issue endpoint and all three [PR #102](https://github.com/link-assistant/agent-commander/pull/102) comment and review lists were empty. The seven [related issues](related.jsonl) were closed context. No dependent issues were listed. The base was 70dd340. The initial PR commit only added a placeholder.

## Why one flag cannot describe these interfaces

The existing JSON input column describes how a command reads stdin. It says little about the point of acceptance. With Codex exec, closing the input pipe delimits a single prompt. A JSONL output stream can contain many items for that one turn. In App Server a start acknowledgement gives an ID, subsequent events identify the turn and a separate completed event ends it. A new prompt while a turn runs can mean a change to that turn or a distinct queued request. Substituting one for the other changes the user's instruction. Reissuing the request after a broken connection can do the work twice.

The prior work in [#100](https://github.com/link-assistant/agent-commander/pull/100), [#98](https://github.com/link-assistant/agent-commander/pull/98) and [#96](https://github.com/link-assistant/agent-commander/pull/96) makes the legacy command builders, result schema and replay paths compatibility constraints. The [hive-mind thread investigation](https://github.com/link-assistant/hive-mind/tree/main/docs/case-studies/issue-2057) also distinguishes a subsequent turn on an existing thread from restarting a process.

## Decisions and alternatives

1. Extending the legacy JSON input boolean with a second boolean would still collapse control, delivery and session lifetime. Keep the existing default call path and introduce a registry keyed by tool and explicit adapter. Carry protocol, transport, encoding and ownership separately. Use a static inventory, an installed-version probe, then a negotiated connection.
2. Duplicating every SDK, HTTP route and wire codec in two languages would allow event and permission behavior to diverge. Use one JS host with a versioned JSONL contract for both CLIs and the Rust connection client. This adds a runtime dependency to explicit Rust connections. Native Rust command building, live input and terminal capture remain available without that host.
3. Use the existing command-stream terminal implementation and live frame builders where applicable. PTY screen content cannot establish acceptance. Native SDK clients remain optional, loaded only for a forced SDK route. A remote connection uses an explicit endpoint, verified TLS off loopback, no inferred provider base URL and no redirects carrying tokens.
4. Model admission, streamed output and completion separately. The [Codex App Server documentation](https://developers.openai.com/codex/app-server/) describes the Unix WebSocket upgrade and the difference between turn/start and turn/steer. The [ACP prompt lifecycle](https://agentclientprotocol.com/protocol/v1/prompt-turn) permits many updates before the prompt response. The [Pi RPC reference](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md) distinguishes low-level execution from session settlement. Test the terminal event for each protocol, including work admitted during a turn.
5. Prefer public, supported clients. An MCP configuration, provider gateway, management command or browser pairing screen alone does not provide an agent message API. Reuse client libraries where they provide it. Keep a named adapter for the historical Codex MCP server and capability-gate it. Do not infer private web routes.

## Requirements and verification plan

| Requirement | Implementation and evidence to collect |
| --- | --- |
| Codex exec, file/pipe, resume, remote clients, queue | Native argv and saved-thread queue. Verify flag inventory, exact IDs and delivery with the CLI peer and installed CLI. |
| App Server stdio, Unix, WS, initialize, resume, steer, interrupt, server replies, notifications | Shared RPC engine. Test split frames, interleaved requests, terminal state, read-only negotiation and a listening server surviving detach. Exercise independent queue and steering calls. |
| Claude print, output formats, partial/live input, reply, interrupt, continue, background, attach and remote control | Native process, streamed frames and PTY clients. Inspect the installed flags and test a denied request and two turns. |
| OpenCode run, attach, ACP, serve/web, API, events, permissions, abort and resume | Probe v1 and v2 separately. Exercise sync and async prompts, SSE and a dropped connection with no duplicate POST. |
| Qwen print, partial/control, JSONL, file/FD, ACP, daemon/attach, HTTP bridge | Separate native stdin, TUI dual output, ACP and negotiated HTTP. Verify exposed capabilities before operations. |
| Gemini prompt/stdin, formats, interactive resume, current and legacy ACP, A2A | Native, PTY, ACP and separately configured A2A agent. Test old help, stream updates and authentication. |
| Link Assistant agent stdin, stream, two event dialects, permission replies, fork/continue, distribution-specific server | Use native flags and probe a real health route before session creation. Test same-session messages and attach. |
| Antigravity aliases, print, gated stream, conversations, ACP, server, remote agent, control and hub | Check both aliases and old versions. Separate interactive launch from programmatic messaging. |
| Pi print, JSON events, RPC, session choice, IDs, follow-up, steering, abort, extension UI and final settlement | Test out-of-order responses and queued work past agent_end. Check installed or isolated provider when available. |
| SDKs, bridges, MCP, A2A, dependency versions and boundaries | Keep optional packages lazy. Inventory installed versions, missing packages and control surfaces. Verify native SDK-shaped mocks independently from external integrations. |
| Library and CLI selection, configuration precedence, deterministic auto, custom tools | Session registry, explicit CLI flags and Rust host registry. Test missing binaries, unsupported features, version gates and custom overrides. |
| Compatibility, cancellation, detach, termination, timeouts, EOF, malformed traffic, secrets, attachments, usage | Preserve the old launch paths and run their regression coverage. Split streams and reject misrouted replies. Exercise fatal errors, cleanup and redacted diagnostics. |
| Matrix, migration, JS/TS, Rust and CLI usage, adapter authoring | Publish separate versioned input, output, control, session, server and platform columns. Use the same examples with local fixtures and configured real agents. |
| CI and manual integrations | Reuse the existing Node, Bun and Cargo workflow matrices, share mock server and executable fixtures with both CLIs, and include opt-in real runs. Distinguish live providers, real clients with local providers, mocks, probes and untested paths. |

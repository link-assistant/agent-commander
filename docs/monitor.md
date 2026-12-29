# Reading a monitor-agent report

Use `monitor-agent --tool codex --tool pi --tree --watch 2 --count 3 --json` for three read-only snapshots. Omit `--json` for Links Notation. Use `--pid` to inspect a specific process, including a protected process whose executable could not be identified. On macOS the monitor refuses maintenance operations.

## Reading the evidence

- Match a process by `pid` and `start` within one boot. Linux reports creation ticks. macOS reports `macos:seconds.microseconds` from libproc. Missing identity prevents attribution and CPU comparisons. Tree history keeps the first visible ancestors across reparenting.
- `role` distinguishes a CLI, an attached client, a connector host, a server, a managed daemon, a supervisor and other processes. `instance` is a truncated hash of the observed configuration or data home. Treat this as a grouping hint. A matching directory, CPU usage or modification time cannot establish ownership.
- `request` distinguishes fresh, resume and fork. `requestedId` is a CLI choice, `selector` indicates a choice like latest and `sourceId` identifies a fork parent. `session` is a single resolved ID. Read `associations` for shared processes. Each entry gives a session ID, source, activity and Unix timestamp in seconds. The timestamp is the source modification time for files, the supplied observation time for dated records and the time of inspection otherwise.
- `activity` distinguishes active, idle, connected-idle, historical, ambiguous and unavailable. A socket connection alone leaves the turn unknown. `observed` in an association means an ID was seen without a fresh turn state. `health` is a separate conservative cleanup classification. For example, an open task can keep a waiting process protected between turns.
- Check `inferred`, `ambiguous`, `missing`, `unavailable`, `storage` and `unresolvedSockets`. A parent launcher can suggest a relationship. A denied descriptor, inaccessible home, exited peer or missing session event can limit the result. The monitor never joins by time alone. Paths, argv, environment, credentials and transcript bodies stay out of normal reports. Session IDs and process names can themselves be sensitive.

## Coverage by tool

For [supported connectors](connectors.md), fresh and resumed IDs become observable when an owned child emits a structured ID or a connector receives a session event or newly created ID. In-process SDKs and shared transports identify the local client host. A fork needs its own emitted ID. Unsupported or text-only modes, inherited terminals, detached processes without a reader and programs that exit before a poll can all leave the session unknown. A queued request alone cannot prove an active turn.

| Tool | Fresh launch and resume | Fork | Attachments, shared services and external evidence |
| --- | --- | --- | --- |
| Codex | Exec JSON, SDK and app-server thread IDs. Resume and `--last` are requests. | Source stays separate until the new thread is observed. | Stdio, Unix and WebSocket app-server events can report active turns. Remote exec and cloud need an emitted ID. Local peers and verified server and updater records are described below. Rollout files are history. |
| Claude Code | Print JSON, stream-json, SDK or ACP session events. Resume and continue require confirmation. | `--fork-session` needs a new ID. | Background launch receipts cannot identify all later clients. MCP and remote control processes remain services. Open project JSONL files give history. |
| @link-assistant/agent | OpenCode or Claude events from JSON, print or stream-json. | Resume can fork by default. `--no-fork` requests reuse. | HTTP events belong to the client host. Session JSON or LiNo filenames give history. |
| Gemini | Print JSON, stream-json, SDK or ACP IDs. Latest and numeric indices are selectors. | No dedicated fork mapping. | A2A context events identify the local client when exposed. An open chat header may provide a full historical ID. |
| Qwen | Print JSON, stream-json, SDK, ACP or Qwen IO events. | `--fork-session` needs a new ID. | IO attachment and HTTP bridge events identify the client. Open chat filenames give history. |
| OpenCode | Run JSON, ACP, HTTP and SDK events. `--session` and continue request reuse. | `--fork` identifies the source. | Attach, serve and web can share sessions. An exact database match gives history. Only explicit `--port` requests loopback status. Select the correct server and database for the instance. |
| Antigravity (`agy` or `antigravity`) | Print or stream-json conversation IDs where supported, or ACP session events. | No dedicated fork mapping. | Attach and remote-agent operations identify the local client. Conversation protobuf filenames give history without decoding the body. |
| Pi | Native and packaged Node/Bun CLI JSON, RPC or SDK session IDs. A session file supplies a header ID, a requested path stays private. | `--fork` accepts a path or ID. The header describes the source. | RPC processes are protected. Open session headers give history. Pi discovery does not enable updates. |

Agent Commander writes an owner-only record in `~/.agent-commander/monitor/` when a structured ID or turn state changes. It stores only tool, PID, boot ID, creation identity, session ID and activity. The launcher removes it on close. The monitor checks the boot and process generation and stops using turn states older than five minutes. A read-only home disables publication. For external launches, use a trusted current `--sessions` snapshot if native evidence is insufficient. Never infer a live mapping from an open database or the most recently edited transcript.

## Shared Codex services

Compare `instance`, `daemonMetadata`, `metadataAt`, `relatedServices`, `controlSocket` and `peers`. The monitor checks the separate server and updater PID records under the process's CODEX_HOME or HOME/.codex. A legacy PID without a verifiable generation stays unverified. A supervisor may have parent PID 1. Socket inspection is passive and never starts a daemon or sends it a request. For a uniquely connected same-tool peer, a `socket-peer` association carries the client PID and the time of its session evidence. Multiple servers on the same client can make attribution ambiguous. Zero visible clients gives no assurance that a service can be stopped.

## Cleanup on Linux

Use the [maintenance examples](../README.md#monitoring-and-maintenance) to preview. Only supply records from a trusted source for the current boot. Include numeric `pid`, string `start`, `tool`, `sessionId` and `status`. Include `instance` when available. Optional `observedAt` is Unix time in seconds and expires after five minutes. An undated snapshot must be refreshed by its producer. A bare ID, alias, inferred relationship, stale generation, conflicting record or fork parent cannot authorize orphan cleanup. Use `--details` privately for a matching prompt or OpenCode excerpt.

Review the `action` and `reason` for each idle candidate. Protect important trees explicitly with `--protect-pid`. Only a sampled idle leaf can qualify. Agents need confirmed evidence and shared services stay protected. Application pins Linux pidfds, reads the tasks and sockets again and checks the process tree before signalling. Observation and signalling cannot be atomic across processes.

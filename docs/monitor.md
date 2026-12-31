# Reading a monitor-agent report

Run **`monitor-agent`** with no arguments for a read-only inspection. The first columns show the parent forest and socket counts by PID. The second pair expands each entry with evidence, peer names, transport and direction. The causes and timeline below use boot, PID and start identities. Use `--width 80` with `--human` to force wrapping when piping through a pager.

```sh
monitor-agent
monitor-agent --human --pid 1234 --local-detail
monitor-agent --diagnose --json
monitor-agent --diagnose --lino
```

A terminal or multiplexer provides context for adjacent tabs, helpers and sibling shells. An unreadable login boundary breaks the verified parent chain. A current parent of PID 1 does not identify the first launcher. Brackets delimit reconstructed arguments. Only selected options, command names and basenames are visible. `[omitted]` covers untrusted arguments including shell payloads and option values. Original quoting cannot be recovered. Local details may contain personal paths. Keep them private.

Read `tty` as the controlling terminal reported by `ps`, such as `tty1`, `pts/3` or `ttys002`. A dash in the terminal view or `null` in JSON means no terminal was reported. A parent marked `outside enumeration` existed at the time of a separate existence check, possibly under another user. The monitor does not inspect its command or assume a verified parent generation. Only a failed lookup reporting no such process yields `missing or vanished`. Other lookup failures leave the identity unavailable.

## Recording and replay

```sh
mkdir -m 700 "$HOME/.commander-events"
export AGENT_COMMANDER_HISTORY="$HOME/.commander-events/history"
monitor-agent --record "$AGENT_COMMANDER_HISTORY" --watch 2 --count 10
monitor-agent --history "$AGENT_COMMANDER_HISTORY" --pid 1234 --json
```

Only explicit recording writes a journal. Set the environment variable on Commander launchers to capture short-lived launches, ID changes and exits between polls. For external programs the monitor uses passive observations. An exit between samples, descriptor handoff, failed stop, socket activation or reuse may need an independent producer record. A missing sample alone establishes neither an exit nor a restart. A peer, listener or historical session cannot establish that a request used a connection. No survivor classification authorizes cleanup.

The journal requires a private owner directory and uses locked, atomic replacement with mode 0600. It retains the newest 2,048 events. `timeline` reports the oldest retained observation, gaps, dropped records, denied reads, conflicting origins, restart links, survivors and the oldest unexplained survivor. A cold start leaves earlier causes unknown. A history is bounded evidence, so copy it privately before it rolls over if longer retention is needed.

A provider adapter can supply `--events FILE`, an owner-only JSON document with an `events` array (8 MiB input limit). Each entry needs a Unix time in seconds, an event kind and a generation copied from the monitor. This synthetic example links a replacement to a manager and prior generation.

```json
{"events":[{"kind":"restart","at":1780000000,"node":"0123456789abcdef0123:421:950","previous":"0123456789abcdef0123:420:500","manager":"0123456789abcdef0123:419:400","trigger":"upgrade","policy":"shared","route":"daemon"}]}
```

See [the accepted event vocabulary](../js/src/monitor_timeline.py) for lifecycle, signal, request, lease, socket, inheritance and handoff fields. Supply full request, session, thread or turn IDs only from launch or protocol evidence. Adapter records are marked reported. Only allowlisted values survive validation. Inspect `timeline.links` for all parents of each event. Inferred links, observations, unverified origins and contradictions have distinct labels. The default view does not contact a running service.

Use `monitor-agent --tool codex --tool pi --tree --watch 2 --count 3 --json` for three read-only snapshots. Omit `--json` for Links Notation. Use `--pid` to inspect a specific process, including a protected process whose executable could not be identified. On macOS the monitor refuses maintenance operations.

## Reading the evidence

- Match a process by `hostBoot`, `pid` and `start`. The opaque host/boot token hashes the OS boot UUID. It changes across boots and exposes no stable machine identifier. Linux reports creation ticks. macOS reports `macos:seconds.microseconds` from libproc. Missing identity prevents attribution and CPU comparisons. Tree history keeps the first visible ancestors across reparenting.
- `role` distinguishes a CLI, an attached client, a connector host, a server, a managed daemon, a supervisor and other processes. `instance` is a truncated hash of the observed configuration or data home. Treat this as a grouping hint. A matching directory, CPU usage or modification time cannot establish ownership.
- `request` distinguishes fresh, resume, attach and fork. `requestedId` is a CLI choice, `selector` indicates a choice like latest and `sourceId` identifies a fork parent. `session` is a single resolved ID. Read `associations` for shared processes. Entries carry source, activity and Unix time in seconds. A thread can be known even when its canonical session is unknown. The timestamp is the source modification time for files, the supplied observation time for dated records and the time of inspection otherwise.
- `activity` distinguishes active, idle, connected-idle, historical, ambiguous and unavailable. A socket connection alone leaves the turn unknown. `observed` in an association means an ID was seen without a fresh turn state. `health` is a separate conservative cleanup classification. For example, an open task can keep a waiting process protected between turns.
- Check `inferred`, `ambiguous`, `missing`, `unavailable`, `storage` and `unresolvedSockets`. A parent launcher can suggest a relationship. A denied descriptor, inaccessible home, exited peer or missing session event can limit the result. The monitor never joins by time alone. Full paths, raw argv, environment, credentials and transcript bodies stay out of normal reports. Session IDs and process names can themselves be sensitive.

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

Agent Commander writes an owner-only record in `~/.agent-commander/monitor/` when a structured ID or turn state changes. Schema 2 stores tool, PID, boot ID, creation identity, session, thread and active turn identifiers when known, and activity. Older Codex records contain only a resume token and are interpreted as thread evidence. The launcher removes it on close. The monitor checks the boot and process generation and stops using turn states older than five minutes. A read-only home disables publication. For external launches, use a trusted current `--sessions` snapshot if native evidence is insufficient. Never infer a live mapping from an open database or the most recently edited transcript.

## Shared Codex services

Compare `instance`, `daemonMetadata`, `metadataAt`, `relatedServices`, `controlSocket` and `peers`. The monitor checks the separate server and updater PID records under the process's CODEX_HOME or HOME/.codex. A legacy PID without a verifiable generation stays unverified. A supervisor may have parent PID 1. Socket inspection is passive and never starts a daemon or sends it a request. A same-tool peer appears in `channels` as a candidate. A session-channel association needs an established connection and an independently bound live client with a matching explicit Unix remote. A trusted client task can also name the exact `service` object containing the server’s `pid`, `start` and `hostBoot`. This supports explicit cross-home attachments. A shared database, process order and matching homes never select a client. Zero visible clients gives no assurance that a service can be stopped.

Use `--home-evidence` for isolated Codex services. The ownership check requires the same normalized owner home, matching native executables, parent edge, verified updater and daemon records and observed control sockets. An unverified or restarted service can still have retained history. The original launcher stays unknown without launch evidence. The Formal AI integration check uses Python 3.11+ tomllib, generated provider settings and matching rollout provider metadata. It reports no configuration values. On older Python the integration stays unverified.

The monitor examines at most 2,048 directory entries and 128 retained headers under sessions and archived_sessions per service, at depth up to five. Each read stops at the first JSONL line or 256 KiB. Only `session_meta.payload.session_id` identifies the session. The separate `id` identifies the thread. A legacy header can establish only a thread. Check `filename`, `header`, `threadSource`, `writerLock` and `evidenceWarnings` for conflicts or missing data. A matching open writer lock corroborates the thread. Neither open files nor `retained` metadata establishes a current turn. Timestamps are file modification times.

## Passive diagnostics

```sh
monitor-agent --forest --sources --sockets --watch 2 --count 3 --json
monitor-agent --root 1234 --forest --text
monitor-agent --tool codex --home-evidence --native --coverage
monitor-agent --pid 1234 --native --coverage --verbose --json
```

- Add `--coverage`, `--strict`, `--forest` or `--sockets` for a snapshot object in JSON or Links Notation. Use an explicit standalone `--json` or `--lino` for the original row array. These views, `--native` and `--home-evidence` are passive and cannot be combined with maintenance or a status port.
- `--forest` gives one node per visible generation with a parent reference, boundary or sampling gap. It includes selected roots, their ordinary descendants and visible ancestors. An explicit root limits the subtree. Socket peers stay separate. A reparented process can only be identified after an earlier observation.
- `--sockets` gives descriptor counts per local endpoint. Both visible ends can appear. A listener, reciprocal Unix reference or reverse established TCP tuple is evidence for the reported relation. Direction remains unknown without supporting evidence. External endpoints are opaque. `--local-detail` adds loopback ports and, in diagnostics, normalized working directory, executable, script and home paths when visible. Watch changes compare endpoint and peer generations. A detach can mean loss of visibility.
- `coverage.evidence` counts unique affected nodes per reason in the selection. Compare `missingBinding`, `missingProvider`, `unverifiableIdentity` and `conflictingIdentities` with `coverage.host.evidence`. A verified package executable, including a manifest-matched `opencode.exe`, still needs an independent session binding.
- `coverage` separates races and departed rows from denied observations, parser errors, conflicts and missing sources. Check socket visibility before interpreting zero confirmed peers. `--verbose` writes counts to stderr. `--strict` exits unsuccessfully after emitting incomplete snapshots. Ordinary collection keeps partial results.
- `--native` checks the owner’s Claude sessions PID registry when its PID and generation or creation timestamp can be checked. OpenCode reads up to 128 full IDs from a visible session table as stored history only. Other tools expose the available file, launcher and service observations in the matrix above. `binding` explains the missing source, unsupported registry or denial and how to supply a verified mapping. No passive lookup contacts a live server.
- `processHealth`, `lifecycle`, `turnActivity`, `transport` and `maintenance` explain protection even on read-only macOS. Legacy `health=active` includes live tasks waiting between turns. Check `turnActivity=running` for a running turn. `maintenance.eligible` describes idle-leaf selection before the count limit. The explicit orphan-tree check is separate.

## Identity formats

Use an owner-verified array with numeric PID, string start, tool, full session ID, status and preferably the snapshot's `hostBoot`. Raw local `boot` or `bootId` is accepted as input only. All supplied generations must agree. Undated records without a boot token assert the current boot. Optional `threadId` and `turnId` use the same full-ID validation. Any explicit provider must agree with the registry tool. Unsupported evidence schemas stay unresolved.

OpenCode sessions use `ses_` followed by 12 lowercase hexadecimal digits and 14 alphanumeric characters. Agent also accepts this format. Other native IDs use full nonzero UUIDs. Named sessions, shortened IDs, paths, indices and latest selectors never establish identity. Safe command selectors appear as `requestedSelector` and `selectorKind`. Paths stay private. An independently verified full ID can disambiguate a request. Conflicting identities prevent cleanup. Explicit `--name` or `--pid` can expose a name-only script, unknown wrapper or unreadable launcher for diagnosis.

## Selecting one process on Linux

Start with a passive report. The first command includes the parent shell and other context. The others preview exactly one signal. Replace the example values with the ones in your report.

```sh
monitor-agent --tool opencode --tree --human
monitor-agent --kill-pid 86444 --json
monitor-agent --tool opencode --tty tty1 --role cli --kill --json
monitor-agent --kill --session ses_123456789abcABCDEFGHIJKLMN --match transport=connected
monitor-agent --kill-pid 86444 --match start=87654 --match hostBoot=0123456789abcdef0123
```

Check the target and repeat the preview command with **`--apply`** to send SIGTERM. Each invocation takes a new snapshot. To guard against PID reuse between commands, include the PID, start and hostBoot from your preview as in the last example. Use `--signal SIGINT` or `--signal SIGKILL` only if appropriate. The applied `action` lists the one PID signalled. It does not confirm exit.

- `--kill-pid` names a single PID. `--pid` remains a report filter and cannot be used for this override. `--kill` requires at least one selector. Without either explicit action, `--tty`, `--role`, `--session` and `--match` filter reports only.
- Feature filters search same-user processes, including non-agent helpers. Combine them to narrow the match. Tool and name must both match when supplied together in this mode. Repeated tools or names are alternatives within that field. Each `--match FIELD=VALUE` adds another requirement. Zero or multiple matches stop the action. Use `--kill-pid` to disambiguate a shared tty.
- Use public process fields from the current snapshot. Strings match exactly. Other values use JSON. For example, try `--match lifecycle=live`, `--match binding.status=bound`, `--match listening=true`, `--match peers.0=123` or `--match 'peers=[123,456]'`. A missing field never matches. `--session` uses the resolved ID. Supply the same `--sessions` data when needed. Use stable fields because CPU, peers, state and other observations may change. Diagnostics-only data, journal history and private worker fields are outside the ordinary row snapshot.
- Explicit termination overrides idle, service and connected-client protections. It can interrupt work, including on a shared server. Only the chosen process receives a signal. The monitor never signals its group, descendants or peers as part of this action. PID 1, the monitor and its calling chain, zombies, unverifiable identities and `--protect-pid` subtrees stay protected.
- Linux pidfds are required. After pinning, the monitor checks identity, protection and the entire selection again. Watch mode is preview only. Keep passive diagnostic modes and other maintenance actions separate.

## Cleanup on Linux

Use the [maintenance examples](../README.md#monitoring-and-maintenance) to preview. Only supply records from a trusted source for the current boot. Include numeric `pid`, string `start`, `tool`, `sessionId` and `status`. Include `instance` when available. Optional `observedAt` is Unix time in seconds and expires after five minutes. An undated snapshot must be refreshed by its producer. A bare ID, alias, inferred relationship, stale generation, conflicting record or fork parent cannot authorize orphan cleanup. Use `--details` privately for a matching prompt or OpenCode excerpt.

Review the `action` and `reason` for each idle candidate. Protect important trees explicitly with `--protect-pid`. Only a sampled idle leaf can qualify. Agents need confirmed evidence and shared services stay protected. Application pins Linux pidfds, reads the tasks and sockets again and checks the process tree before signalling. Observation and signalling cannot be atomic across processes.

## Native session inventory

Use `--inventory` to add independently enumerated history to the passive diagnostic graph. With no explicit stores the worker checks the current account and visible provider homes. Repeat `--store TOOL=PATH` to restrict inspection to particular stores, including offline homes, workspaces and authorized container mounts. Run the monitor inside the same isolation boundary to correlate live processes. A mount alone supplies no PID evidence.

```sh
monitor-agent --inventory --tool codex --human
monitor-agent --store "opencode=$HOME/.local/share/opencode/opencode.db" --limit 50 --offset 100 --json
monitor-agent --store "codex=$HOME/.codex" --store "pi=$HOME/.pi/agent/sessions" --search 1234 --lino
```

The explicit path is a Codex home, OpenCode database or its directory, or a record directory for other tools. JSON and LiNo expose `inventory[]`. Each store has an opaque ID, observation time, discovered schemas, warnings, matching total, page, truncation flag and nullable `nextOffset`. Use that offset with the same filters. Pages are ordered by full thread ID for Codex and full session ID elsewhere. The literal search is case sensitive. Each invocation takes a new sample. Concurrent changes can shift offsets. Recheck totals when paging. Treat totals with warnings as incomplete. The default page has 50 entries, with up to 500 per store. Diagnostics reject maintenance and private excerpts. Keep reports local because full IDs may be sensitive.

- Codex reads versioned state, history and queue databases and bounded rollout headers under sessions and archived_sessions. The highest numeric file version for each role wins. A failed read discards only that database’s contribution and marks the result incomplete. Absolute CODEX_SQLITE_HOME and CODEX_ROLLOUT_HOME overrides are discovered separately. Split roots do not establish a binding or merge records by ID. A row represents one thread and its latest recorded turn by rollout ordinal. Shared session IDs, fork parents, subagents and root or client turn IDs remain separate. A missing root is unknown. A single rollout longer than the projection checkpoint or an ordinal ahead of the checkpoint flags possible lag. Multiple rollouts leave byte freshness unknown. No cross-database atomicity is implied.
- OpenCode reads session_v2 or session, plus available input, message, part and event metadata. For a trusted local server only, add `--status-port PORT` to one explicit OpenCode store. This opts into a read-only loopback GET of /session/status. The operator must verify the server belongs to the store. Unreported IDs remain unknown. Without this option inventory makes no network requests.
- Claude projects, Gemini and Qwen chats, Pi sessions and Agent storage use bounded metadata from files. Agent discovers both api-cache/sessions/session (LiNo v1) and storage/session (legacy JSON) under the link-assistant-agent data directory. It validates LiNo record identity and optional parent links without decoding payload fields. Coexisting roots remain separate and cannot establish ownership by ID alone. Antigravity conversation protobufs expose filename identity and modification time only. Unsupported fields stay unavailable. The agy and antigravity names share a provider.
- `recordedStatus` never drives `currentActivity`, `processHealth` or `binding`. Compare generation-bound events with native records. A missing client can mean offline, detached, inaccessible or uninstrumented. Even a matching home and writer lock cannot choose among concurrent clients. Conflicts and stale projections make strict coverage incomplete. No inventory observation is passed to maintenance.
- Observation and file times use Unix seconds. Store timestamps retain native units, including OpenCode milliseconds and Codex millisecond fields where available. Inspection limits each SQLite query group to a one-second progress budget, skips hot rollback journals and checks file identity and modification before and after inspection. For a nonempty WAL it isolates SQLite recovery in a private directory as described below. No migration, exclusive lock or checkpoint runs on the source. The worker bounds discovery to 32 stores, 20,000 directory entries per tree and 10,000 rows per Codex scan. For a limit or access warning, narrow the directory or inspect a consistent owner-only snapshot.

## Reading socket units

`coverage.sockets.peerConnections` counts distinct cross-process connections. `selfConnections` counts distinct internal pairs. Legacy `timeline.connections` sums both. The endpoint partition comprises `peerEndpoints` (legacy `confirmed`), `selfEndpoints`, `externalEndpoints`, `listeners` and `unresolvedEndpoints`. Repeated descriptors on an endpoint appear in `descriptors`. Inbound, outbound and unknown direction refer to the selected endpoint. `selectedEnds` on each verified edge and the aggregate `oneEnd` and `bothEnds` refer to selection after filtering. Even with one selected end, verification requires peer evidence. Lost peers become unresolved. Self pairs never enter the live peer set.

Warning counts overlap. For example, an endpoint outside local visibility can be external and increment `unresolvedPeer`. An unknown type and a missing peer can describe the same observation. Do not sum warnings to estimate missing sessions or processes. See the [provider audit](monitor-audit.md) for coverage and evidence limits.

### Large Codex stores

Run `monitor-agent --inventory --store codex="$HOME/.codex" --search FULL_THREAD_ID --json` for an individual thread. Check `inventory[].sources` before interpreting an empty page. Each versioned database and rollout tree reports its own status. A missing optional tree appears as absent. Check the version, databaseBytes, walBytes, copyLimitBytes, querySeconds, recordLimit and reason when present. A changed snapshot discards that database’s contribution. Retry after writes settle. A malformed record increments rejected and the first 64 diagnostics include a reason and an opaque locator. To match a file locally, compute the first 20 hex characters of SHA-256 over its store-relative path in filesystem encoding. For an invalid database ID hash its string representation. No record text is printed.

The copy budget is 256 MiB. For a larger database with a nonempty WAL, put TMPDIR on the same clone-capable filesystem as the store (APFS or Linux with reflink support). Otherwise install [APSW](https://rogerbinns.github.io/apsw/vfs.html) in the Python environment used by both monitors. For example, activate a virtual environment and run `python3 -m pip install 'apsw>=3.51.3'`. Without either capability the reason is cloneUnavailableInstallAPSW. The page reader uses read-only file descriptors and up to 256 MiB of main-file reads. SQLite opens a private shadow with its own locks and replays a private WAL. A WAL alone larger than the budget reports walLimit. [SQLite WAL behavior](https://sqlite.org/wal.html) makes opening a live source in read-only mode insufficient to guarantee unchanged sidecars.

Large histories use targeted coverage. The monitor looks up the requested full thread ID, known matching page and observed writer threads for the same home, up to 1,024 targets. History-only threads outside those targets can be absent from totals. A targeted result is partial for --strict. The latest recorded status does not establish current activity.

### Which terminal has this session?

Run `monitor-agent --diagnose --human` or inspect `serviceGroups` in JSON. Each server groups client PID, PPID, TTY, connection IDs and transports with evidence per connection. Header and writer-lock pairs identify server-side threads. A client may have several connections and subscriptions. An unresolved group cannot be matched by counting clients, sorting IDs or comparing directories. Retained files and original launchers appear separately.

Before opening a Commander Codex WebSocket or Unix connection, set the same AGENT_COMMANDER_HISTORY in the connector and observer shells using the private directory example above. Run `monitor-agent --diagnose --record "$AGENT_COMMANDER_HISTORY" --watch 2`. The JavaScript connector records successful thread start and resume replies when the local socket descriptor has a verified peer. Closing the socket records a detach. Missing descriptors, remote hosts and uninstrumented clients can leave the group unresolved. Polling alone cannot reconstruct earlier subscriptions.

A trusted client adapter can add `--events FILE` with entries like the following in its events array. Use the actual client generation as node, server generation as peer, matching connection ID and Unix seconds. Send a detach for the same thread when unsubscribing. The monitor also accepts a paired [Codex app-server](https://developers.openai.com/codex/app-server/) method and successful result for thread/start, thread/resume, thread/fork or thread/unsubscribe (include the requested threadId on unsubscribe). Supply only the necessary ID fields. The reader drops other payloads.

```json
{"kind":"attach","tool":"codex","at":1780000000,"node":"0123456789abcdef0123:421:950","peer":"0123456789abcdef0123:419:810","connectionId":"aaaaaaaaaaaaaaaaaaaa","threadId":"12345678-1234-4123-8123-123456789abc"}
```

For other multiplexed providers use the same attach and detach kinds with their tool and full sessionId. Evidence is reported by the producer and requires the same currently observed connection and both process generations. A disconnect ends that connection’s evidence. A timeline gap can hide intervening changes.

### After a stop

Use --record before stopping a service and --history on later samples. A zombie is awaiting reap by its current parent. A recorded verified service generation can supply historicalIdentity even when its executable disappears. A parent alone supplies no provider identity. An adapter reap event can confirm reaping. Disappearance alone leaves it unknown. A residual updater means a previously paired server exited while its updater was still observed. A replacement child requires fresh verification. Neither outbound traffic nor a retained integration hint proves a live service or an indefinite leak.

Read `coverage.diagnostics.units`, `affected` and `checks` for overlapping units, selected PIDs and targeted checks. Host evidence includes helpers outside the selection. Exits and generation changes can race sampling. Permission failures limit visibility. No launch records means launch history is unknown. Compare uncertain socket observations, including external peers, with unique endpoints of unknown relation and the independent direction counts. These categories overlap and include non-agent processes.

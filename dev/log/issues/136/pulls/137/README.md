# Monitor evidence investigation

The JavaScript CLI and Rust binary load the same Python worker. The Rust binary concatenates the worker at compile time. Both launchers publish their own records, so changes to their wire format need tests on both sides. The previous tests used synthetic short IDs as authoritative input and treated peer proximity as a channel. The updated tests retain these as negative cases and use full identities for positive cases.

## Requirements and regression plan

Run `python3 -I experiments/issue-136-monitor.py` and `python3 -I experiments/issue-120-monitor.py`. The Node, Bun and Deno monitor tests invoke both. All fixtures use synthetic identifiers. No fixture sends a maintenance signal or starts a provider.

| Issue | Reproduction and requirement | Solution and verification |
| --- | --- | --- |
| #122 | User and guardian rollouts share a session. A filename or emitted thread previously counted as a session. | Read a bounded header, retain both thread roles and separate session and turn fields. Check `test_rollouts`, JavaScript launcher lifetime and Rust record tests. |
| #123 | Supply lowercase and uppercase Unix device fields, duplicates, self pairs and partial access without TCP. | Map unique owners before excluding self. Check accepted, unknown and ambiguous endpoints in `test_mac_unix` and a live Linux Unix pair in `test_live_peers`. |
| #124 | Connect one pair over two transports and add a listener, IPv6, UDP and external TLS-port traffic. PID sets lose edges. | Keep observations per endpoint with state, direction evidence, generation, multiplicity, redaction and watch changes. Check `test_topology_and_channel` and both codec tests. |
| #125 | Supply a completed task with a prefix, alias, stale date or colliding IDs. | Validate provider formats and independent full identities across reporting and maintenance. Check `test_identity`, `test_arguments` and `test_conflicts`. |
| #126 | Restart a daemon with closed transcripts and identical filenames in two homes. | Prove the process pair with records, parent and sockets. Check configuration and provider separately from retained headers. Exercise mismatch, stale PID, skipped links and inaccessible data in `test_home_proof` and `test_daemon`. |
| #127 | Add an ordinary helper below a launcher and independent clients of a daemon. | Walk visible descendants and deduplicate nodes separately from counters and peers. Check `test_forest`, `test_mac` and the CLI watch tests. |
| #128 | Append another UUID or rotate or rename the rollout. | Check the header and open writer identity, report conflicts and preserve verified threads. Check `test_rollouts` and the JS and Rust suffixed lookup tests. |
| #129 | Feed PTY attach and native builder argv to the parser with option-like prompts. | Parse positions, arities, endpoints, proxy, status and supervisor roles. Check the builder round trips and `test_wrappers`. |
| #130 | Compare generic scripts with runtime arguments, aliases and scoped packages. | Identify executable and package evidence, protect unverified candidates and retain explicit diagnostics. Check `test_wrappers` and `test_pi`. |
| #131 | Give a same-tool peer an active record on an unrelated connection. | Keep transport candidates separate. Verify explicit service generations or a matching Unix remote. Check `test_topology_and_channel`, `test_daemon`, `test_multiple_servers` and `test_live_peers`. |
| #132 | Parse malformed ps and partial lsof output and compare with an empty scan. | Count failures, conflicts, races and coverage per snapshot. Check `test_coverage`, `test_mac` and `test_mac_unix` including strict exit and stderr. |
| #133 | Start two clients in one directory with a shared database, attach externally or switch sessions. | Expose per-tool sources, passive PID observations, stored history, missing reasons and the external binding contract. Check `test_external`, `test_live_peers` and the launcher tests. |
| #134 | Repeat a generation on a different boot with the same PID and ticks. | Bind watch, CPU and final pidfd checks to the boot fingerprint. Reject contradictory records and include start in text. Check `test_identity`, `test_task_recheck` and text output. |
| #135 | Compare idle and running live tasks, terminal tasks, old history and an idle connected service. | Report the process, lifecycle, turn, transport and maintenance decision separately. Check `test_lifecycle`, `test_native_history` and `test_idle`. |

## Research and design choices

- [lsof field output](https://man7.org/linux/man-pages/man8/lsof.8.html) distinguishes device character and numeric fields and provides protocol and TCP state. [Linux socket diagnostics](https://man7.org/linux/man-pages/man7/sock_diag.7.html) supplies Unix peer inodes. Retaining those sources preserves information unavailable from a simple process tree or a [psutil connection list](https://github.com/giampaolo/psutil). This also avoids installing a Python extension for each package.
- The [Codex app-server protocol](https://learn.chatgpt.com/docs/app-server) uses separate thread and turn identifiers. Keep the connector resume token for protocol compatibility and normalize monitor evidence independently. [Formal AI's integration template](https://github.com/link-assistant/formal-ai/blob/main/rust/embedded/data/seed/client-integrations.lino) supplies the provider marker. [Hive Mind's runtime](https://github.com/link-assistant/hive-mind/blob/main/src/lib/agents/codex/runtime/formal-ai.mjs) can copy configuration into a different home, so a directory name cannot prove provenance.
- [OpenCode's identifier generator](https://github.com/anomalyco/opencode/blob/dev/packages/schema/src/identifier.ts) uses a 26-character body. A SQL prefix lookup could select a different session. The worker uses exact equality for enrichment and leaves stored inventory separate from client ownership.
- The [tool and launch-mode matrix](../../../../../docs/monitor.md) describes supported observations and what remains unknowable without an owner-verified source.

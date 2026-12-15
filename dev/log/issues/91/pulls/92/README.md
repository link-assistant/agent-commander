# Issue 91 investigation

## Timeline and evidence

- On December 13 the default branch reached Rust 0.8.1 and JS 0.18.1. The base for this investigation is 00ab979.
- On December 15 at 21:54 UTC the reporter supplied a tentative Bash sketch for OpenCode. It contains no affected host trace, PID sample, database or linked session log. No external incident can be attributed to an individual agent from that example.
- PR 92 opened at 23:43 UTC. The issue, draft, initial comment and review snapshots, empty sub-issue inventory and baseline workflow metadata are alongside this note. The only initial workflow was a secret scan on 3688e56. It did not exercise the executors.
- A bounded local reproduction ran a shell with a five-second child and redirected all three descriptors. Waiting for the wrapper on the base commit returned success while the group could still be signalled. The probe then stopped the child. See reproduction.txt and the executable regression in js/test/executor.test.mjs. The simulated agy print run is in headless.log and can be repeated with bash experiments/issue-91-headless.sh.

## Requirements, causes and checks

| Request | Finding and implementation | Evidence |
| --- | --- | --- |
| Diagnose dead and leaked processes across supported CLIs | The previous stop command needed a known isolation target. The shared monitor reads same-user procps and procfs records, ranks zombies and orphans first, recognizes wrappers and correlates explicit session IDs. It avoids printing command lines. | js/test/monitor.test.mjs exercises every registered name, ambiguous matches and zombie classification. |
| OpenCode resource, status, activity and stop data | The proposed timestamp join can cross concurrent tasks. A server may also be unrelated to the oldest process. Use exact IDs, bound SQL values and optional loopback status. Excerpts require explicit consent. | In-memory session, message and event fixtures. The API path is also used in [OpenCode's client fixture](https://github.com/anomalyco/opencode/blob/dev/packages/tui/test/fixture/tui-client.ts). Missing status remains unknown. |
| Default one-minute wait, configurable immediate shutdown | Both result watchers previously skipped monitoring without a supplied timeout. Native completion, explicit input requests and recognized terminal prompts start a bounded wait. A live permission callback can block before the normal JS collector, so that wait is bounded too. A separate absolute timeout handles silence. | js/test/result-close.test.mjs and rust/tests/result_close_tests.rs exercise immediate shutdown, native completion, cancellation and pending work. |
| Release resources after completion | Pipe EOF used to resolve the handle and cancel escalation even when descendants survived. Both Unix executors now check the owned group after pipe closure and signal survivors. Detached sessions retain explicit stop semantics. | Executor regression, existing deadline, input, isolation and prompt cleanup tests. |
| Sync Hive Mind maintenance | Reimplement the CLI-specific parts of the upstream process report, terminal orphan cleanup, snapshot pruning, empty thinking-block repair and idle-only tool updates. Session records are supplied as JSON so the monitor needs no Hive Mind service. Unrelated host package cleanup, bot scheduling, repository and PR operations stay with Hive Mind. | Monitor fixtures verify active protection, snapshot age, backup and updater selection. No real user transcript or installed tool was modified. |
| Current agy support | Neither registry recognized Antigravity. Use the modern print, conversation and stream result protocol with planning, effort, model and directory flags. | Both CLI launchers run against a bounded stand-in. No provider credentials or real agent session were used. |
| Preserve evidence, debug and check upstream | The supplied example is a proposal. No independent third-party defect was reproduced to report. Use monitor-agent --verbose for failed status or SQLite lookups and --json for repeatable snapshots. | Initial API snapshots and local logs in this folder. |

## Upstream comparison

Compared [Hive Mind at 5b1f7fb](https://github.com/link-assistant/hive-mind/tree/5b1f7fb657d4f195b0528745cf1ccc9276f31537/src), including process-debug, cleanup, agent-snapshot-store, claude.session-transcript-repair, agentic-cli-updater, antigravity and antigravity-runtime. The agent snapshot rules address the already reported [agent issue 298](https://github.com/link-assistant/agent/issues/298). Reused the existing command-stream quoting, balanced record parsers, native completion state and Tokio process handles. Python's standard SQLite, HTTP and Linux pidfd interfaces allow both packages to ship the same maintenance code without a native Node SQLite module or a new Rust database dependency.

The Linux monitor sees processes visible to its user. It cannot infer an opaque session ID from a fresh run without a launch identifier. Detached sessions, independent service managers and processes that create a new group require separate ownership evidence. Low CPU, old age and missing API data alone never authorize a signal.

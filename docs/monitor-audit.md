# Process and session diagnostics audit

[Scope and original observations](https://github.com/link-assistant/agent-commander/issues/153) · [Native history](https://github.com/link-assistant/agent-commander/issues/154) · [Socket units](https://github.com/link-assistant/agent-commander/issues/155) · [Change and CI evidence](https://github.com/link-assistant/agent-commander/pull/157)

## Registry and live matrix

The [tool registry](../js/src/tools/index.mjs), [Rust tools](../rust/src/tools/mod.rs), [launcher packages](../js/src/monitor_args.py) and [connector inventory](../js/src/connectors/registry.mjs) define the rows. Each listed route is a separate applicable cell. Omitted connectors are unsupported for that provider. See the [contract fixture](../js/test/fixtures/connector-contracts.txt) for protocol, transport and ownership. The [drift test](../js/test/monitor.test.mjs) compares every provider, package and sorted route list. The Rust integration test checks its provider list too.

| Provider | Registered connectors | Linux live connector result | macOS live connector result |
| --- | --- | --- | --- |
| agent | file, http, json, pipe, print, pty, stream-json | print, pipe, file, json and stream-json pass (dry run), remaining untested | unavailable |
| agy | acp, attach, file, print, pty, remote-agent, stream-json | untested | unavailable |
| antigravity | acp, attach, file, print, pty, remote-agent, stream-json | untested | unavailable |
| claude | acp, background, file, mcp, pipe, print, pty, sdk, stream-json | untested | unavailable |
| codex | acp, app-server, app-server-unix, app-server-ws, attach, cloud, file, mcp, pipe, print, pty, queue, sdk | app-server pass (offline RPC), remaining untested | unavailable |
| gemini | a2a, acp, file, pipe, print, pty, sdk | untested | unavailable |
| opencode | acp, attach, file, http, http-async, http-v2, pipe, print, pty, sdk, sdk-v2 | untested | unavailable |
| pi | file, pipe, print, pty, rpc, sdk | untested | unavailable |
| qwen | acp, file, http, pipe, print, pty, qwen-io, qwen-io-attach, sdk, stream-json | untested | unavailable |

Packages include @openai/codex, @anthropic-ai/claude-code, @link-assistant/agent, @google/gemini-cli, @qwen-code/qwen-code, opencode-ai, @opencode/cli, @mariozechner/pi-coding-agent and @earendil-works/pi-coding-agent. Antigravity is an alias of agy. The local @opencode/cli manifest maps opencode and opencode2 to bin/opencode.exe. Shell scripts and aliases can disappear on exec. A generic runtime or a script name without verified package metadata cannot establish identity.

[Linux startup probe](../experiments/issue-153-live.py) with Python 3 and installed providers, isolated temporary homes and no model requests. Run `python3 -I experiments/issue-153-live.py`. Numbers are counts of observations with a matching provider, revalidated start identity and an independent ps parent match. Each launch uses up to three samples. P means pass for startup only, U means untested because the process exited before verification, X means unavailable and F means failed. The PTY column redirects output to a real PTY. It does not exercise an interactive turn.

| Provider | Linux direct CLI | Linux shell | Linux PTY output | Linux interactive TUI | macOS direct / shell / PTY / TUI |
| --- | --- | --- | --- | --- | --- |
| agent | P 3 | P 3 | P 3 | U | X / X / X / X |
| agy | P 3 | P 3 | P 2 | U | X / X / X / X |
| antigravity | P 3 | P 3 | P 3 | U | X / X / X / X |
| claude | P 3 | U | U | U | X / X / X / X |
| codex | P 3 | P 1 | P 1 | U | X / X / X / X |
| gemini | P 3 | P 3 | P 3 | U | X / X / X / X |
| opencode | P 3 | P 3 | P 3 | U | X / X / X / X |
| pi | P 3 | P 3 | P 3 | U | X / X / X / X |
| qwen | P 2 | P 1 | P 1 | U | X / X / X / X |

For each sampled provider the startup probe reported zero missed eligible samples, ambiguous identities, access warnings or nonzero exits. It cannot measure false positives outside the known launch subtree or false negatives between samples. Claude's two short launches are indeterminate. The host initially lacked pi and antigravity commands. I installed @earendil-works/pi-coding-agent 1.12.0 in a temporary prefix and used an isolated antigravity symlink to agy. Before same-image alias verification all nine alias samples were ambiguous with identity warnings. All nine passed on rerun. A mismatched image remains unverified. There was no usable Docker daemon or local macOS host. All provider rows above have these additional live cells unless overridden below.

| Mode | Linux | macOS |
| --- | --- | --- |
| Cold start, isolated home, headless version command | As above | X |
| External terminal, multiple tabs, multiplexer, nested agent | U | X |
| Background service, shared daemon, simultaneous clients, reconnect | U | X |
| Package wrapper | P for the sampled installed launch chain only | X |
| Container | X | X |
| Recorded launch, fresh turn, offline replay | Codex RPC below, others U | X |
| Resume, attach, fork, idle, stale history, client exit | U | X |

### Connector evidence

With a temporary empty home, `AGENT_COMMANDER_NATIVE_DRY_RUN=1 node --test js/test/connectors-native-real.test.mjs` passed six cases against the installed Agent 0.30.0 CLI including both stream output formats. This verifies real parser and streaming behavior without model access. The native, RPC, HTTP, SDK and general connector suites passed all 56 local cases including PTY input and Qwen terminal file exchange after building node-pty. Those tests use controlled peers or simulated provider responses. They do not verify authenticated endpoints.

### Controlled Codex session

Run `python3 -I experiments/issue-153-codex.py`. The installed app-server ran in a fresh private home with a loopback-only unavailable model. The script initialized RPC, started a thread and a turn, recorded a cold observation, requested interruption of its own test turn, read history and closed stdin. No process signal was sent. Both samples had two Codex process rows, zero verified client bindings, one exact stored thread match and one exact stored turn match against the independent RPC replies. No store warning occurred. The session was absent from history before the first turn in a separate thread-only probe. This establishes neither terminal ownership nor provider inference success. No private database, native identifier, home path or transcript is published.

### Simulated evidence and defect checklist

- All providers share [argument, identity and stale generation controls](../experiments/issue-120-monitor.py), [wrapper, lock, conflict and topology cases](../experiments/issue-136-monitor.py) and [TTY and parent controls](../experiments/issue-151-monitor.py). Check full IDs, source, observation time, confidence and uncertainty on associations. For an unresolved client capture a generation-bound launcher event or use trusted --sessions evidence. A wrapper or daemon needs evidence from its client. Never infer a leak from PID 1, a socket, a matching home or a timestamp.
- [Causal replay](../experiments/issue-144-monitor.py) covers terminal branches, multiple clients, replacements and missing history. Compare live OS parent edges with socket direction and reported spawn, exec, detach, disconnect, reparent, restart and owner events. For a missing launcher, record before startup. For teardown, compare the last disconnect with a reported service policy and explicit exit or reap. Absence alone is inconclusive.
- [Store and socket fixtures](../experiments/issue-156-monitor.py) cover offline files, duplicate homes, shared services, recorded and current states, WAL, projection lag, queues and selected endpoint units. [Monitor entry points](../js/test/monitor.test.mjs) check human, JSON, LiNo and strict status. The [connector tests](../js/test/connector-contracts.test.mjs) check declared routes. Simulated results do not certify real provider sessions.
- Codex needed recorded turn evidence and wrapper classification. OpenCode needed deterministic pagination and recognition of @opencode/cli. Qwen needed cli-entry.js detection. Agent, Claude, Gemini, Pi and agy needed independent offline metadata. These paths are covered by the linked tests. Remaining live verification is open under the linked issues. No result authorizes cleanup.

### Design sources

The [Codex migrations](https://github.com/openai/codex/tree/main/codex-rs/state) separate threads, spawn links, history and queue databases. [OpenCode's API](https://opencode.ai/docs/build/api) offers a separate live status interface. [SQLite WAL documentation](https://sqlite.org/wal.html) explains sidecars and read access. Python sqlite3 provides query budgets and schema checks. [psutil](https://psutil.readthedocs.io/en/latest/) is a possible additional process sampler, but the existing procfs, libproc and lsof backends already preserve the generation and endpoint evidence needed here.

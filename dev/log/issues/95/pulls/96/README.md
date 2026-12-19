# Case study for [issue 95](https://github.com/link-assistant/agent-commander/issues/95) and [PR 96](https://github.com/link-assistant/agent-commander/pull/96)

## Starting evidence and failure mode

The [issue snapshot](issue.json) and [draft PR](original-pr.json) record the request and starting SHAs. The paginated [issue discussion](issues-95-comments.json), [sub-issues](issues-95-sub_issues.json), [PR conversation](issues-96-comments.json), [inline comments](pulls-96-comments.json) and [reviews](pulls-96-reviews.json) were empty at intake. No user transcripts or credentials were collected.

At base 310d610, start-agent accepts a native resume ID. Giving Codex an OpenCode ID asks Codex to find an unrelated local rollout. A copied transcript alone also lacks a portable interpretation of message order, tool effects, replies and provider metadata. The existing Claude and Codex session readers look for particular usage errors. They cannot reconstruct a complete dialogue. The [previous parity study](../../../../../../docs/case-studies/issue-50/README.md) and [monitor work](../../../93/pulls/94/README.md) provide the launch and process-management baseline.

We considered installing translated records into each vendor store. This requires compatible schemas, valid identifiers, provider-specific state and, for SQLite, safe writes alongside live clients. Upstream explicitly describes the uncertainty of loading translated sessions. A single portable graph plus a text handoff avoids that dependency. Keep the precise native records for investigations, preserve the linked history across each run, and use native resume when an operator knows the appropriate local session. Filesystem snapshots provide the separate byte-exact recovery path.

## Requirements, implementation plan and evidence

| Request | Implementation and verification |
| --- | --- |
| Use Conversation and make Links Notation primary | Both hosts validate the v1 graph through their published libraries. Default backups to LiNo. The JS and Rust tests open Commander output with upstream decoders. |
| Consider meta-ontology and meta-language | Preserve the published vocabulary instead of adding private graph fields. Map entity identity to node IDs, membership to contains, sequence to precedes and parentage to reply_to. The [working example](../../../../../../examples/conversation-ontology) reconstructs the projection with Meta-Language and proves five facts using the Meta-Ontology kernel. |
| OpenCode → Codex → Claude and arbitrary tool switches | Import old and current OpenCode records. Append each user request, run provenance, result and native events to a fresh revision. The JS mock chain and the installed CLI experiment assert received history, session IDs and final replay. The Rust executable fixture checks Agent → Codex. |
| Replay or resume across supported CLIs | Normalize text, tool calls/results and native blocks while retaining unknown events. Traverse the chain independently of node order. Test fork ancestry, all seven input adapters, explicit native IDs and actual controller launch with stand-ins. |
| Read and write LiNo, JSON, YAML and XML through CLIs and libraries | Each host implements the same async operation API. Import transcodes the graph, and optionally writes Claude, Codex or original JSONL. The interoperability experiment compares decoded graphs for eight writer/reader combinations. Upstream has its own release boundary. |
| Study session processing, T3 Code, Reemoat and device migration | Add offline inspection, ancestry selection, whole-message byte budgeting, private recording and idempotent transfer between trusted mounted directories. Sync preserves competing manifests. Verify the receipt at the destination before restore. |
| Back up original files, converted sessions and generated artifacts, or both | Explicit roots, home discovery and stopped deployment selection feed a recursive walker. Native DB projections and Agent records produce session graphs. Encode arbitrary files as chunked artifact events. JS tests restore a binary, both OpenCode schema generations and an Agent record tree. |
| Debug and audit workflows | Keep originals private, create separately redacted exports for review, preview selection, verify hashes and refuse overlapping roots. Tests check redaction in original and normalized fields, bulk audit exclusion of artifacts, tampering, duplicate sync, overlap and cleanup of failed restores. |
| Check current Hive Mind parity | Compare tool registry, controller, session recovery, private archive policy and stopped state selection against the pinned revisions below. Existing launch/isolation, permission, monitoring, context, usage and completion controls remain available. Distinguish application orchestration from the agent transport. |
| Report upstream gaps and implement local workarounds in one PR | [Conversation issue 7](https://github.com/link-assistant/conversation/issues/7) tracks upstream work. The wrappers, adapter layer, commands, tests and instructions ship together in Commander. |

## Online source audit

| Source and revision | Finding and design consequence |
| --- | --- |
| [Conversation v1](https://github.com/link-assistant/conversation/blob/5acb27072daf04cba9dbdad66be715aba3a92e3b/docs/CONVERSATION-FORMAT.md), [PR 2](https://github.com/link-assistant/conversation/pull/2), [PR 4](https://github.com/link-assistant/conversation/pull/4) | Native adapters cover Claude and Codex. JSON, LiNo and a binary graph are specified. Commander adds YAML and XML around those same nodes and links. Unknown native content stays in the archive. |
| [Meta-ontology](https://github.com/link-foundation/meta-ontology/tree/a4db5bbb25b8817536e41b63ec81f58fab8018c6) and [meta-language](https://github.com/link-foundation/meta-language/tree/1510a75117a7ae634a431a72387ed21718bb7c4d) | A self-describing knowledge graph and grammar/translation machinery offer ways to express mappings. Neither supplies vendor session loaders. Conversation currently uses lino-objects-codec. A separate LiNo projection keeps Conversation v1 compatible. Meta-Language 0.46.0 expects numeric IDs in its own LiNo loader, so the example uses its lossless text network to preserve named references. The [v0.21.0 kernel release](https://github.com/link-foundation/meta-ontology/releases/tag/v0.21.0) provides the WebAssembly package. Adopting either engine inside Conversation requires an upstream change. |
| [T3 context handoff](https://github.com/pingdotgg/t3code/blob/1a8be56ba3d5cb8b713d54cb1b23892556174be2/apps/server/src/orchestration-v2/ContextHandoffService.ts) and [peer handoff](https://github.com/pingdotgg/t3code/tree/1a8be56ba3d5cb8b713d54cb1b23892556174be2/apps/server/src/peer/handoff) | Provider context selection, byte/token budgets and peer workspace transfer are separate concerns. Commander explicitly selects history and keeps omitted messages in the source revision. |
| [Reemoat product and FAQ](https://reemoat.com/) | Devices supervise sessions kept on the user's server via a relay. For a CLI library, an operator-controlled mounted private destination supports offline migration without requiring a hosted relay. It does not provide live remote control. |
| [OpenCode transfer](https://github.com/anomalyco/opencode/blob/8d164324a1c6db268ae77eede1137b3f82aa4692/packages/schema/src/session-transfer.ts) and [tables](https://github.com/anomalyco/opencode/blob/8d164324a1c6db268ae77eede1137b3f82aa4692/packages/core/src/session/sql.ts) | Current messages carry typed content. Session sequence and part ordinal determine order. The older message/part layout remains in the fixture. |
| [Agent export](https://github.com/link-assistant/agent/blob/d47dd6c057491f6178e3afba309f018c7b85e376/js/src/cli/cmd/export.ts) and [native records](https://github.com/link-assistant/agent/blob/d47dd6c057491f6178e3afba309f018c7b85e376/js/src/storage/session-record.ts) | The export groups info and parts. The stored form separates ordered duplets for sessions, messages and parts. Preserve store files as well as their session view. |
| [Gemini recording](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/services/chatRecordingService.ts) and [Qwen recording](https://github.com/QwenLM/qwen-code/blob/70193acd5036941840a1ad9dccdb0a6bdcd359df/packages/core/src/services/chatRecordingService.ts) | Account for message replacement and rewinds, model/user roles, parts, function calls and UUID parentage. |
| [Hive Mind controller](https://github.com/link-assistant/hive-mind/blob/040db38cbc0053d05e202cb4370f2c01cf094dbe/src/agent-commander.lib.mjs), [Antigravity events](https://github.com/link-assistant/hive-mind/blob/040db38cbc0053d05e202cb4370f2c01cf094dbe/src/interactive-antigravity-events.lib.mjs), [PR 4244](https://github.com/link-assistant/hive-mind/pull/4244) | The Commander adapter covers Claude, Codex, OpenCode, Agent, Qwen and Gemini. Hive Mind also supports Antigravity. Keep the agy alias, step updates, tool details and final conversation ID. |
| [Hive Mind recovery](https://github.com/link-assistant/hive-mind/blob/040db38cbc0053d05e202cb4370f2c01cf094dbe/src/session-resume.lib.mjs), [PR 4352](https://github.com/link-assistant/hive-mind/pull/4352), [PR 4369](https://github.com/link-assistant/hive-mind/pull/4369) | A killed worker can leave stale IDs or a missing rollout. Inspect recorded IDs, check local availability and allow fresh continuation. Never automatically assume another device can resume the same ID. |
| [Hive Manager private archive](https://github.com/link-assistant/hive-mind/blob/040db38cbc0053d05e202cb4370f2c01cf094dbe/src/hive-manager/archive/sessions.mjs), [PR 4113](https://github.com/link-assistant/hive-mind/pull/4113), [PR 4140](https://github.com/link-assistant/hive-mind/pull/4140) | Age filtering, known literals, tool results, private staging, incremental revisions and chunking motivate the export and snapshot controls. |
| [Deployment selection](https://github.com/link-assistant/hive-mind/blob/040db38cbc0053d05e202cb4370f2c01cf094dbe/src/hive-manager/backup/selection.py), [PR 4141](https://github.com/link-assistant/hive-mind/pull/4141) and [Control Center backup](https://github.com/link-assistant/hive-mind-control-center/blob/cc8679bd4ec88a7ea507f289de99f25812c2dfbf/src/hive-control-center/backup-ai-data.mjs) | Support stopped deployment roots, provider config, claude.json, common state and additional paths. Existing deployment managers retain responsibility for stopping containers, SSH access, encrypted transport and remote publication. |

## Hive Mind execution parity

The [catalogue](data/model-catalog.json) records [Hive Mind's bundled maps](https://github.com/link-assistant/hive-mind/blob/040db38cbc0053d05e202cb4370f2c01cf094dbe/src/models/catalog.mjs), including Codex variants and Antigravity family selectors. The previous snapshot in issue 55 covered six tools. Comparing it with the current source found 58 new keys across those tools, 15 changed mappings, no removed keys, 61 Antigravity entries and two changed defaults. The old JS implementation failed six of the seven catalogue checks. The bindings now check 409 aliases and seven defaults against the same snapshot. Exact historical IDs remain usable. Use an explicit model to avoid relying on an evolving default.

| Tool | Entries | Effect on a resumed session |
| --- | ---: | --- |
| Claude | 72 | Update Fable and best aliases. Preserve Claude Code's rolling launch aliases. |
| Codex | 116 | Refresh Astra, Sol and Terra, including provider-qualified keys. The bundled default is `gpt-6.3-astra`. |
| Agent | 53 | Refresh provider keys and Fable. The bundled default is `kilo/nemotron-3.5-lightning-free`. |
| OpenCode | 32 | Include current free models and Fable. |
| Qwen | 41 | Refresh Max and provider model keys. |
| Gemini | 34 | Existing mappings agree. |
| Antigravity | 61 | Resolve aliases before applying the effort setting. Keep `auto` and pass unknown literal IDs through. |

The [native Antigravity execution path](https://github.com/link-assistant/hive-mind/blob/040db38cbc0053d05e202cb4370f2c01cf094dbe/src/antigravity.lib.mjs#L283-L365) updates session identity on completion, uses the last result's usage and reports child sessions. Tests exposed missing usage and stale IDs in Commander. The shared fixture checks input, output, thinking, cache reads, observed model, child session, response and final ID. The archive test joins streamed text by step index and preserves every original event. The live input test checks [the user frame](https://github.com/link-assistant/hive-mind/blob/040db38cbc0053d05e202cb4370f2c01cf094dbe/src/antigravity.lib.mjs#L36) and verifies that the handoff stays off the command line. These checks cover CLI contracts. They cannot establish account-specific model availability.

To compare another checkout, run `node experiments/collect-hive-mind-parity.mjs CHECKOUT DATA_DIRECTORY` with an existing private output directory. Review the generated model catalogue before updating the snapshot and regenerating the bindings with `python3 experiments/sync-model-catalog.py`.

## Reproduce the checks

Use disposable inputs only. See the [usage guide](../../../../../../docs/conversations.md) for all operations. Run the tests from the repository root with dependencies installed.

```sh
node --test js/test/conversation.test.mjs js/test/hive-mind-parity.test.mjs
cargo test --manifest-path rust/Cargo.toml -j 1 --test conversation --test hive_mind_parity_tests
python3 experiments/issue-95-interop.py
```

The interoperability probe uses the debug binary built by Cargo. The JS and Rust checks exercise local stand-ins, offline transcripts, SQLite and filesystem transfers. No vendor account, remote deployment or personal session is required. They do not certify every vendor version, opaque vendor databases or live model responses.

### Installed CLI experiment

Run `python3 experiments/issue-95-native.py` after the Cargo test with Node and stock OpenCode, Codex and Claude on PATH. Set `OPENCODE_BIN` to an absolute executable path if a wrapper changes OpenCode configuration. The [experiment](../../../../../../experiments/issue-95-native.py) starts a loopback server, uses disposable homes and dummy tokens, and serves synthetic Chat Completions, Responses and Messages streams. It does not need a paid account.

| Check | Observation |
| --- | --- |
| OpenCode 2.6.4 | Created a session and exported it with `session export`. The JS CLI encoded the native data as LiNo. |
| Codex 0.179.0 | Rust resumed the LiNo graph. The Responses request included the initial question, answer and follow-up. Rust saved YAML. |
| Claude Code 2.1.352 | JS resumed the YAML. The Messages request contained the five expected inputs in the dialogue. Rust replayed the XML with exactly six alternating messages. |
| Backup and recovery | JS backed up the OpenCode SQLite database, Codex sessions and Claude projects together. Rust restored the snapshot. Each LiNo session had the original native ID and replayed the corresponding prompt and reply. |

### Validation findings

- The original deployment selector accepted lookalikes such as `codex.json`, `gh-config` and `hive.json`. The selection test now checks all 17 exact [Hive Manager state entries](https://github.com/link-assistant/hive-mind/blob/040db38cbc0053d05e202cb4370f2c01cf094dbe/src/hive-manager/backup/selection.py#L13-L22) and rejects those extra files.
- The default audit counted a JSONL tool result as a second Claude conversation. As in [Hive Manager](https://github.com/link-assistant/hive-mind/blob/040db38cbc0053d05e202cb4370f2c01cf094dbe/src/hive-manager/archive/sessions.mjs#L177-L204), text attachments now require explicit selection and per-session limits. A regression checks redaction, binary exclusion and absence from replay. Another reproduced a password surviving in a duplicate controller output string. Audit copies now drop that stream while retaining redacted structured records.
- Both CLI wrappers supplied an empty string when reading a pipeline, causing `Expected native JSON records`. The worker now requests input only for a stream argument. Each CLI test pipes native JSON through LiNo export and replay.
- With no executable override, JS launched `null` and exited 127 during the Claude turn. Explicit JSON nulls had disabled the controller defaults. Omitting unset options fixed the PATH lookup regression. Separate failed-process tests check that plain diagnostics and structured error results remain in the archive and stay out of subsequent prompts.

- The Conversation Rust dependency enables JSON insertion order. Existing launch tests exposed changed Codex MCP and schema arguments. Sorting those objects restores their previous representation. The local Cargo suite passed after the change.
- The [first JS matrix](https://github.com/link-assistant/agent-commander/actions/runs/50416526966) failed across all three runtimes on each OS. Lines 2136–2147 of the downloaded workflow log and lines 2137–2148 of [the smaller run](https://github.com/link-assistant/agent-commander/actions/runs/50416523219) show that the GitHub install manifest lacked both dependencies at `root-package.test.mjs:25`. The updated manifest also exposes the CLI. The focused test reproduced the failure and passed after the correction.
- Corrupting the second file in an original snapshot previously left the first file visible at the destination. The staged restore test now checks the output remains absent. A separate mock check exercises portable continuation and explicit native IDs for every target.
- A JS export and Rust replay of the [Qwen contract fixture](https://github.com/QwenLM/qwen-code/blob/70193acd5036941840a1ad9dccdb0a6bdcd359df/integration-tests/fixtures/chat-transcript-contract/v1/cases/representative/chat-records.jsonl) retained four ordered messages and the matching call/result IDs. It exposed a privacy issue with opaque provider blocks. A mock handoff reproduced the leak before filtering. The test now checks that offline replay retains the block while neither receiving agent sees its value.

### Scope boundaries

The independent Conversation packages still need their own upstream implementation and releases for native YAML, XML and ontology integration. This PR supplies those interchange operations to consumers through Commander. A single Commander PR cannot update the other repositories. The comparison covers Hive Mind's agent and archive interfaces. Its bot, GitHub orchestration, credential management, recovery scheduling and remote publication services remain separate applications. No exhaustive equivalence claim is made for those services.

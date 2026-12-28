# Portable conversations and private backups

Both packages install `conversation-agent`. It uses Python 3.9+ with SQLite, the same prerequisite as the monitor. The npm package uses the JavaScript Conversation library and the crate uses its Rust counterpart. The examples below use a private directory with fresh filenames. Run `conversation-agent COMMAND --help` for flags.

## Switch agents

Export the old session with the provider's CLI, or record a new run through Commander. For example, with OpenCode 2 use `opencode session export SESSION_ID > opencode.json`. Check the export for secrets, then run

```sh
conversation-agent export opencode opencode.json task.lino
conversation-agent inspect task.lino
conversation-agent replay task.lino
conversation-agent resume task.lino next.yaml --tool codex --plan-only --prompt "Find missing tests"
conversation-agent resume next.yaml final.xml --tool claude --plan-only --prompt "Review the proposed tests"
conversation-agent import final.xml history.json
```

`export` accepts native records as a Links Notation (LiNo) object, array or one record per line. It also accepts Claude Code transcripts, Codex rollout JSONL, Agent JSON exports, Gemini chat JSON or JSONL, Qwen JSONL and command event streams including `agy` or `antigravity`. For output-only streams the initiating user input can be absent. Prefer `record` for complete new runs.

To select one session from a stopped SQLite snapshot or an Agent storage tree containing `session`, `message` and `part`, supply its ID. Use a checkpointed database with no pending writes. For all sessions, use `backup` below.

```sh
conversation-agent export opencode snapshot.db saved.yaml --session ses_one
conversation-agent export agent storage saved.xml --session ses_two
conversation-agent import saved.xml agent-export.json --target session
```

For a pipeline, use `-` for native data or a default LiNo archive on stdin or stdout. Use `@.EXT` to choose the archive format explicitly. Each stage reads one complete session. File operations leave stdin alone.

```sh
opencode session export SESSION_ID | conversation-agent export opencode - - | conversation-agent replay -
```

```sh
conversation-agent record first.lino --tool gemini --prompt "Summarize this project" --plan-only
conversation-agent resume first.lino followup.json --tool gemini --native-id LOCAL_SESSION_ID --prompt "What changed?"
```

- A portable resume sends one text prompt containing ordered LiNo messages and your new request. It includes text, tool calls and results. Opaque native blocks such as provider reasoning and attachments are marked omitted and remain available in offline replay. The target starts a fresh native session. An explicit `--native-id` sends only the new request through Commander's existing tool-specific resume flags. Check that the ID belongs to this history on this device. No archive can set the executable, current directory, permissions or a native resume ID.
- `record` and `resume` call the normal controller with JSON enabled and automatic safety bypass flags disabled. Select `--cwd`, `--executable`, `--model` or `--plan-only` explicitly. They return the agent output and save the new turn, native events, usage, session ID and status. A failed result is archived and the command fails. A launch failure may have no result to save.
- `replay` is offline. It prints normalized messages including tool calls and results without executing them. Use `--until record:3` on replay or portable resume to select an ancestor chain. Without a selection all branches appear in archive order. `--max-bytes 64000` sends the newest whole messages that fit and reports omissions. The budget excludes the notice and prompt framing. By default all messages are included. Check the target's context and command-line limits, especially agy's print argument. For an Antigravity version advertising `--input-format stream-json`, use `--live-input` on `record` or `resume` to send the prompt as one stdin frame. Claude, Qwen and Agent also support this option. Use the controller API for additional live messages.
- Treat archived prompts, files and tool outputs as untrusted. A prompt boundary cannot prevent model manipulation. Review before sending to a provider. Move the workspace and any referenced files separately. The portable replay does not reinstate tool processes, credentials, private reasoning state or provider-side caches.

## Read and write archives

`inspect` prints a LiNo summary. `replay` prints one LiNo record per message. Add `--json` to `inspect`, `replay` or `resume` to request JSON for the summary or message history. This option leaves the archive format unchanged.

The extension chooses the representation. LiNo is the default for backups. JSON and LiNo use [Conversation v1](https://github.com/link-assistant/conversation/blob/main/docs/CONVERSATION-FORMAT.md) directly. YAML stores the same graph as a mapping. XML uses a `conversation` root with a schema attribute, then `nodes/node` and `links/link` elements with escaped JSON text for each record. This preserves arbitrary native field names and types. LiNo, XML and YAML writes check the decoded graph for changes.

```sh
conversation-agent import task.lino task.yaml
conversation-agent import task.yaml task.xml
conversation-agent import task.xml task.json
conversation-agent import task.json records.jsonl --target original
conversation-agent import task.json converted.jsonl --target codex
conversation-agent export claude session.jsonl audit.lino --redact --known-secrets-file private-literals.txt
```

Use `--target session` to reassemble an imported JSON object with a `messages` array before continuing it. Mixed or synthetic records cannot reconstruct that container. The original target writes the retained records as JSON lines. Containers may be split into metadata and messages. Use original backups for exact bytes. For the other tools, a named target can recover its own records. The upstream Claude and Codex JSONL exporters support a subset of blocks and can reject unrepresentable data. Use portable resume for handoff. Do not install generated JSONL directly into vendor stores.

Redaction processes normalized fields, original records and embedded JSON strings, including common credential keys, bearer and token patterns and optional known literals, one per line. It drops the raw controller output from run metadata because that stream can duplicate unredacted fields. Review the result privately before sharing anything. Raw backups can include credentials, logs, attachments and proprietary data even in converted mode.

### Exchange with standalone Conversation

Standalone [Conversation](https://github.com/link-assistant/conversation/pull/8) calls native ingestion `import` and native reconstruction `export`. Its Rust 0.2.0 CLI is named `link-assistant-conversation`. The JavaScript CLI is named `conversation`. Commander pins the merged JavaScript source while the [npm release](https://github.com/link-assistant/conversation/issues/9) is pending.

```sh
link-assistant-conversation import opencode opencode.json shared.yaml
conversation-agent import shared.yaml shared.xml
link-assistant-conversation export session shared.xml recovered.json
conversation-agent replay shared.xml
```

## Query relationships

Use `conversation-agent ontology task.lino` to emit a separate LiNo network with anonymous record names, message roles and links. See the [Meta-Language and Meta-Ontology example](../examples/conversation-ontology) for an offline check of membership, ordering and reply relationships.

## Library calls

The async API accepts the CLI arguments and optional in-memory input. Use `-` for native data or a LiNo archive and `@.EXT` for an explicit archive format in memory. Other names refer to files. Output paths must be new.

```js
import { conversation } from 'agent-commander';
const archive = await conversation(['export', 'codex', '-', '@.lino'], jsonl);
const history = await conversation(['replay', '@.lino'], archive);
```

```rust
use agent_commander::conversation;
let archive = conversation(&["export", "codex", "-", "@.lino"], jsonl).await?;
let history = conversation(&["replay", "@.lino"], &archive).await?;
```

## Backup, sync and restore

Stop writers first. Checkpoint SQLite WAL files before conversion. Choose a trusted private destination outside the sources. Keep it on encrypted storage. The content digests detect changes, but cannot authenticate a replacement manifest. Keep the receipt on a trusted device.

```sh
conversation-agent backup /private/vault --home "$HOME" --dry-run
conversation-agent backup /private/vault --home "$HOME" --mode both --format lino
conversation-agent backup /private/vault --hive /private/stopped-deployment --mode original
conversation-agent backup /private/vault --source codex=/work/sessions --source claude=/work/projects --mode converted --format yaml
conversation-agent backup /private/audit --home "$HOME" --mode audit --min-age 10 --known-secrets-file private-literals.txt
conversation-agent backup /private/review-vault --source claude=/work/projects --mode audit --tool-results --min-age 10
conversation-agent verify /private/vault
conversation-agent sync /private/vault /mounted/other-private-vault
conversation-agent restore /mounted/other-private-vault /private/review --snapshot DIGEST.lino
```

`--home` selects conventional provider directories under the named home. Add repeatable `--source TOOL=PATH` for custom locations, XDG overrides, generated workspaces, mounts, logs or attachments. `--hive` selects the seven provider stores and their configuration plus Hive Manager's common state. Use `--min-age MINUTES` to skip recent files. Symlinks and special files are refused. Use quiescent, trusted source trees. Files are checked for changes individually. There is no transactional snapshot across files.

Each receipt names a SHA-256 manifest. Receipts and manifests default to LiNo. Use `backup --json` for a JSON receipt and manifest. `--format` independently selects the converted session format. `verify`, `sync` and `restore` read both `.lino` and `.json` manifests in the same vault and accept `--json` for their reports.

The vault stores private, deduplicated 1 MiB chunks. To exchange revisions both ways, run sync in each direction on trusted local or mounted directories. Sync copies missing objects, checks existing bytes and retains divergent revisions. It never deletes snapshots. Interrupted transfers can leave unreferenced chunks. Restore stages the files privately and renames the directory only after successful verification. No network service, upload or account is required.

- Audit mode saves redacted session graphs only. It hashes relative names in the manifest and excludes raw files and standalone artifacts. The dry run shows candidate files before content filtering. Keep audit snapshots separate from backups and review before sharing. Names or secrets may still appear inside transcripts.
- Claude `tool-results` files are excluded from audits by default. With `--mode audit --tool-results`, each eligible `SESSION.jsonl` also reads `SESSION/tool-results/` beside it. The audit adds offline events with hashed names and redacted contents. Replay and portable handoffs skip these events. The same age cutoff applies. Each session accepts up to 100 UTF-8 text files, 4 MiB each and 40 MiB total. Supported extensions are `.txt`, `.log`, `.json` and `.jsonl`. Invalid JSON or binary content is skipped. Use an original backup for a complete copy.
- Original mode preserves regular file bytes. Restored names start with the source index and tool. Converted graph files use a separate tree at `graphs/SOURCE/RELATIVE_PATH/INDEX.EXT` to avoid collisions. Review before putting them back. Ownership, modes, empty directories, links and running processes are outside the file archive.
- Converted mode writes session graphs and wraps generated files as base64 artifact events. Restore reconstructs those artifacts and emits session files with an index and the chosen extension. SQLite backups include the database itself and separate graphs for recognized OpenCode sessions. Agent record stores include assembled sessions alongside their data.
- Both mode includes original bytes and converted graphs. Artifacts in this mode are also available as numbered graph files. Keep disk space for both copies. Generic files are chunked. Individual transcript conversion and replay need memory proportional to the session. Unrecognized or truncated JSON logs are preserved as artifacts. For large opaque stores or damaged transcripts, take an original snapshot first.

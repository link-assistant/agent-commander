# Receiving reasoning from agent runs

A model can spend reasoning tokens without returning any readable text. The provider decides which summaries or thinking blocks to share. The agent then chooses what to emit on the selected connection. Commander can collect only what reaches that connection. A positive `usage.reasoningTokens` or native `tokens.reasoning` count cannot tell you what the model considered.

## Try OpenCode

First check `opencode run --help` for `--thinking`. Choose a model and provider that return visible reasoning. On OpenCode 2.6.7 the same local model response produced only answer and tool events plus step metadata by default. Adding `--thinking` also produced `reasoning` events.

```sh
start-agent --tool opencode --working-directory . --prompt 'Summarize README.md' \
  --tool-arg --thinking --result-json
```

Read `choices[0].message.content` for the answer and **`choices[0].message.reasoning_content`** for the optional trace. For example, the [local provider experiment](../experiments/issue-97-opencode.py) returns these two fields along with the tool calls.

```json
{
  "content": "Read the file.",
  "reasoning_content": "Inspect.\nChecked."
}
```

Replace `--result-json` with `--result` for the same fields in LiNo, or with `--json` to inspect native events as they arrive. Look for `{"type":"reasoning","part":{"type":"reasoning","text":"Inspect."}}`. The native flag is opt-in so existing logs and older OpenCode installations keep their defaults. An unrecognized flag means the installed CLI cannot use that switch. Try a compatible version or a session API that returns reasoning parts.

## Support by tool

These are the [inspected tool versions and connection types](connectors.md#versioned-matrix). “Conditional” means Commander reads the indicated records when present. Availability can change with the agent version, model, provider, account, settings and transport.

| Tool | Direct JSON run | How to receive text and what can be missing |
| --- | --- | --- |
| OpenCode | Conditional | Use `--tool-arg --thinking` with `--json`, `--result` or `--result-json`. The collector reads `reasoning.part.text` across steps. HTTP and SDK sessions may return reasoning parts or `session.reasoning.*` events. |
| @link-assistant/agent | Unavailable in the 0.30.0 CLI | Its CLI forwards text, tools and step events but skips reasoning parts. Changing JSON dialect or requesting more effort cannot restore them. Try the `http` connector if the server returns reasoning parts. The direct collector also accepts OpenCode-style reasoning events from versions that emit them. |
| Claude Code | Conditional | Stream JSON can contain assistant `thinking` blocks. Use `--tool-arg --include-partial-messages` on releases supporting that flag for live `thinking_delta` events. A summary, redacted block or signature can be all the provider supplies. |
| Qwen Code | Conditional | Stream JSON can carry assistant `thinking` blocks and optional partials as in Claude. Check the model's thinking settings. The HTTP bridge can also send `agent_thought_chunk`. |
| Codex | Conditional | Use `--reasoning-summary auto`, `concise` or `detailed` on supported local runs. `none` disables summaries. Exec and SDK reasoning items expose `item.text`. [App Server](https://developers.openai.com/codex/app-server/) separates summary and content sections and may stream deltas. A summary may be the only visible text. Shared servers control their own settings. |
| Pi | Conditional | JSON, RPC and SDK can carry assistant `message_end` thinking blocks and `message_update` thinking deltas. The direct collector also checks the final `agent_end` snapshot when it lacks completed thinking blocks. Redacted blocks carry no usable text. |
| Gemini CLI | Unavailable in the 0.74.1 headless stream | The [headless formats](https://geminicli.com/docs/cli/headless/) expose answer text and statistics. Try ACP for `agent_thought_chunk` or the SDK for `thought` events when supported. These can be progress updates or summaries. |
| Antigravity (`agy`, `antigravity`) | No verified trace in the 1.6.4 print protocol | `agent_response` text, the final response and thinking-token counts do not establish a trace. Inspect native stream events or try ACP if the server sends thought chunks. |

`--reasoning-effort` changes the requested generation effort or variant on compatible tools. It does not request disclosure. There is no universal environment variable, prompt, output format or Commander switch that reveals withheld text. Asking the agent to explain an answer generates a new explanation.

## Reading the result

- Both direct CLIs join visible main-turn blocks with newlines in emission order, including steps before tool calls. They omit `reasoning_content` if no readable text was captured. A reasoning-only turn still needs an answer or a completed tool for `settled`. Check `status` even when a trace is present.
- In JavaScript, import `reasoningContent` from `agent-commander` and call `reasoningContent(result)` after `stop()`. Set `json: true` and, for OpenCode, `toolOptions: { extraArgs: ['--thinking'] }`. The helper returns a string or `undefined`. Use `onMessage` or `result.output.parsed` for native records.
- In Rust, set `AgentOptions.json` to `true` and for OpenCode add `"--thinking".into()` to `extra_args`. Call `result.reasoning_content()` for an `Option<String>` or inspect `result.parsed_output`.
- Use native records to distinguish summaries from other blocks, inspect per-step boundaries, or handle partial output. Completed blocks take precedence over corresponding deltas. An interrupted or truncated stream may have only fragments. Check capture metadata for dropped records and consume the live stream for long runs.
- Treat traces as sensitive output. They can contain prompts, paths and tool data. Avoid logging or forwarding them by default. [Conversation archives](conversations.md) may preserve native blocks for offline replay. Portable resume omits opaque reasoning.

## Live connectors

Explicit connectors stream events through `onEvent`, the Rust bridge or the [connector CLI](connectors.md). They have their own options. For OpenCode `print`, `pipe`, `file` or `attach`, use `thinking: true` or the connector flag `--thinking` with native JSON output. The connector checks the installed CLI's help before launching.

```sh
start-agent --tool opencode --connector pipe --thinking --json --prompt 'Summarize README.md'
```

Read `event.text` on `type: "reasoning"` events. A fragment has `delta: true`. A completed snapshot can repeat earlier fragments, so avoid concatenating both. A message with answer text or tool activity can also have a separate `event.reasoning` field. Keep `event.native` for the exact original record, including protocol IDs and additional fields. ACP servers may use thought chunks for status updates. A plain terminal, launch receipt, queue admission or result-only endpoint has no separate trace channel.

## Roadmap

Capture is available now for the events above. There is no scheduled support for extracting text that upstream omits, encrypts or redacts. Additional formats require a readable upstream event and a corresponding adapter. Token accounting, credentials and session IDs cannot reconstruct missing text.

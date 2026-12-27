# HTTP and SDK evidence for [issue 101](https://github.com/link-assistant/agent-commander/issues/101)

This part of the [PR 102](https://github.com/link-assistant/agent-commander/pull/102) investigation separates transport availability, an accepted prompt and a completed model turn. Tests ran on 2026-12-27 with Node 26.15.1, Bun 1.5.0 and Deno 2.9.8.

## What ran

| Client and target | Verified here | Limits |
| --- | --- | --- |
| Node → OpenCode 2.6.7 `serve`, `http-v2` | Basic auth including a rejected token, session creation, two completed turns, history at the provider, queue during generation, interrupt during generation, detach, resume, server still reachable | Local test provider. Steering, permission decisions and file use require separate coverage. |
| Node → Qwen Code 0.31.1 HTTP bridge protocol v1, `http` | Same sequence using bearer auth. Cancellation produced `turn_complete` with `stopReason: cancelled`. | Local test provider. Advertised features vary between releases. |
| Node → Bun hosting @link-assistant/agent 0.30.0, `http` | Bearer auth including rejection, two turns sharing history, detach, resume and server liveness | This API provides a synchronous message response. Live controls use a different protocol. |
| OpenCode 1.x, `http` and `http-async` | Protocol fixtures for SSE, split UTF-8, sync results, async admission, unrelated session traffic, denial, abort and explicit resume | The installed server is v2. A 1.19.5 server was unavailable. |
| @opencode-ai/sdk 1.19.6 `v2/client` | The published generated client sent one prompt when the HTTP peer accepted the request then dropped the response. Passed on all three runtimes. | Extracted client module with a local v1 peer. No real 1.x model call. |
| Gemini A2A, SDK callbacks and streams | Local A2A and injected SDK fixtures. 18 tests in `connectors-http.test.mjs` and `connectors-sdk.test.mjs` passed on each of the three runtimes. | The initial environment lacked the Gemini server executable and optional SDK packages. See the isolated runs below. All seven SDK probes returned `dependency` before loading code. No hosted models or account-specific access tested. |

The [smoke script](../../../../../../experiments/connectors/http-smoke.mjs) starts the actual installed CLI server in a temporary home on loopback, configures a local OpenAI-compatible provider, withholds one reply until a queued message arrives, then holds another request for cancellation. It checks that the second request carries the first prompt in its history. It closes its own process group after checking that client detach leaves the server available. Run the following separately from the repository root with the appropriate tools on PATH. Use an isolated environment. `OPENCODE_BIN` can point directly to the package executable when a wrapper overrides provider settings.

```sh
node experiments/connectors/http-smoke.mjs opencode
node experiments/connectors/http-smoke.mjs qwen
AGENT_SOURCE_DIR="$(dirname "$(readlink -f "$(command -v agent)")")" node experiments/connectors/http-smoke.mjs agent
```

The last command assumes an npm `agent` symlink to `src/index.js`. For a checkout, set `AGENT_SOURCE_DIR` to its absolute `js/src` directory with Bun dependencies available. Set `TRACE_HTTP_SMOKE=1` to inspect the local test events. For the generated SDK test set `OPENCODE_SDK_CLIENT` to the absolute path of a trusted `@opencode-ai/sdk/dist/v2/client.js` and run `node --test --test-name-pattern='OpenCode SDK' js/test/connectors-http.test.mjs`. The default test uses an injected client and needs no packages.

## Server discovery and launch

Configure credentials in the server environment and pass the matching variable name as `tokenEnv` on the client. A `username` selects Basic authentication. Otherwise the connector uses Bearer. The connector requires an explicit endpoint, keeps TLS verification enabled, declines redirects and never follows a different URL from an agent card. A probe makes a read request. Session creation and model usage happen only after selecting and opening the connector and sending messages.

### OpenCode

The [server documentation](https://opencode.ai/docs/server/) and [v2 OpenAPI schema](https://opencode.ai/docs/openapi.json) describe a different protocol from the [1.19.6 generated SDK](https://www.npmjs.com/package/@opencode-ai/sdk/v/1.19.6). Start `opencode serve --hostname 127.0.0.1 --port 4096` with `OPENCODE_SERVER_PASSWORD` set, then use `endpoint` `http://127.0.0.1:4096`, `username` `opencode` and `tokenEnv` `OPENCODE_SERVER_PASSWORD`. A web-backed endpoint also needs to pass the same protocol checks. A web page alone provides no evidence of API support.

* `http` and `http-async` require v1 `/global/health`, `/session` and `/event`. The synchronous `message` response carries parts and usage. The asynchronous `prompt_async` response only admits work. `session.idle` ends a turn. An earlier implementation treated every idle notification as successful and emitted only text deltas. A v1 fixture based on the published client types reproduced a provider failure reported as idle. The `OpenCode async idle` regression verifies that the turn retains `session.error` or the assistant message error, distinguishes `MessageAbortedError` and emits only the latest assistant text per part. The next prompt starts with fresh state. Permission and question responses use the server request ID. `abort` targets the selected session. Supply `serverDirectory` for a server-side project directory.
* `http-v2` checks `/api/info`, unwraps `data` responses, subscribes to `/api/event`, then calls `/api/session/{id}/prompt` with `delivery` set to `queue` or `steer`. Each submitted message has an inbox ID. One observed execution delivered **two** inbox IDs and ended with a single `session.execution.succeeded`. Counting a separate completion for every POST timed out. The connector tracks delivered inbox IDs and waits for the execution terminal. Interrupting an active turn produced `session.execution.interrupted`. The v2 model belongs to session creation. Supply `provider/model` on a new session.
* `sdk` uses the v1 server above. The package's `/v2` export names a client generation. `sdk-v2` embeds the [2.6.7 SDK host](https://www.npmjs.com/package/@opencode/sdk/v/2.6.7) and needs no pre-existing listener. Closing the latter disposes its own host. The v1 generated SSE client reconnects automatically, so that route uses the same explicit single subscription as HTTP. An ambiguous disconnect terminates the connection. Reopen with `resume` and inspect the session before deciding what to send. A one-use request stream also prevents a runtime from automatically repeating a POST on a stale keep-alive socket.

### Qwen Code

The [REST guide](https://github.com/QwenLM/qwen-code/blob/main/docs/developers/rest-api-integration.md) and [serve protocol](https://github.com/QwenLM/qwen-code/blob/main/docs/developers/qwen-serve-protocol.md) describe a daemon with negotiated features. Set `QWEN_SERVER_TOKEN` and provider credentials, then run `qwen serve --http-bridge --no-web --hostname 127.0.0.1 --port 4170 --require-auth`. Use `connector` `http`, `endpoint` `http://127.0.0.1:4170` and `tokenEnv` `QWEN_SERVER_TOKEN`. The daemon token and model provider credential serve different roles. A real session failed before model configuration even when the daemon accepted our token.

A new connection requires `session_scope_override` so `sessionScope: thread` cannot silently attach to another workspace session. A resume requires `session_resume`. The server advertises optional cancel, permission vote, mid-turn mutation and model service selection features through `/capabilities`. Subscription precedes admission. The 202 reply identifies a prompt, and the corresponding terminal event may race that reply. Real 0.31.1 text arrived inside `session_update.data.update`. Queueing uses another prompt ID. Mid-turn steering uses `mid-turn-message` with a separate ID, where acceptance only establishes that the update was queued. No automatic retries occur.

### @link-assistant/agent

The [two distributions](https://github.com/link-assistant/agent#readme) both mention server mode. The JavaScript [entry point](https://github.com/link-assistant/agent/blob/HEAD/js/src/index.js) in the 0.26.0 npm archive and installed 0.30.0 starts a process-local loopback listener on port zero. The [Rust CLI](https://github.com/link-assistant/agent/blob/HEAD/rust/src/cli.rs#L506-L526) labels the status `server` then reads stdin. Neither flag supplies a stable public URL. The JS [route implementation](https://github.com/link-assistant/agent/blob/HEAD/js/src/server/server.ts) exports the app, so the [Bun example](../../../../../../examples/connectors/http-agent-server.mjs) hosts that implementation under explicit authentication and a request-scoped project context. It enables native read-only mode and listens only on loopback. Start it from a disposable project with `AGENT_SERVER_TOKEN` and provider configuration set.

```sh
PORT=4180 bun --no-install examples/connectors/http-agent-server.mjs
```

Use `connector` `http`, `endpoint` `http://127.0.0.1:4180` and `tokenEnv` `AGENT_SERVER_TOKEN`. The example imports source modules from an installed package or the trusted `AGENT_SOURCE_DIR` described above. Check those exports after upgrading. A standalone Rust executable cannot supply these modules. `GET /health` must return JSON status `ok`. Then `POST /session` or `GET /session/{id}` selects a session, and `POST /session/{id}/message` returns assistant parts. There is no HTTP event stream or approval mechanism in this route set. The client cannot enforce a policy on a separately operated server and rejects explicit local policy requirements.

### Gemini

The [A2A application](https://github.com/google-gemini/gemini-cli/blob/main/packages/a2a-server/src/http/app.ts) is separately distributed as [@google/gemini-cli-a2a-server 0.74.1](https://www.npmjs.com/package/@google/gemini-cli-a2a-server/v/0.74.1). Set `CODER_AGENT_AUTH_TOKEN` before starting `CODER_AGENT_PORT=41242 gemini-cli-a2a-server` from a trusted workspace. `GEMINI_IPC_SECRET` takes precedence if present. Use `connector` `a2a` with `http://localhost:41242` and the effective token variable. The server checks loopback Host and Origin. It also needs its normal model authentication. The connector requires a streaming 0.3.x card under `/.well-known/agent-card.json`, uses `message/stream`, carries `contextId` into the next turn, and uses `tasks/cancel` after a task ID arrives. A paused permission reply uses [the server's data-part format](https://github.com/google-gemini/gemini-cli/blob/main/packages/a2a-server/src/agent/task.ts) with `callId` and `outcome`. An installed `gemini` CLI alone cannot establish A2A availability.

### Real Gemini A2A regression

Tested the published server package 0.74.1 (agent card version 0.0.2, protocol 0.3.0) on Node 26.15.1. The first run timed out after receiving the model reply. The server's terminal SSE event had `final: true`, `status.state: "input-required"`, `metadata.coderAgent.kind: "state-change"` and no message. The [executor](https://github.com/google-gemini/gemini-cli/tree/main/packages/a2a-server/src/agent) keeps the task alive to accept the next user prompt. The original client incorrectly emitted a request and left the turn active. The new `Gemini final state change` regression test failed on that extra request before the fix. It now passes alongside the denied-permission and endpoint tests.

An actual permission still pauses the turn when a preceding tool update awaits confirmation. The adapter also exposes usage and retains the task ID. Two prompts, detach, a successful server probe and a third prompt after explicit reconnect passed. The fixture verified that the model received all three prompts in its history. Use the complete package, including its `dist/policies` files, and an absolute path to its entry point.

```sh
A2A_ENTRY=/absolute/path/to/gemini-cli-a2a-server/dist/a2a-server.mjs node experiments/connectors/rpc-acp-live.mjs gemini
```

The script uses a disposable workspace, random bearer token, loopback provider and ephemeral localhost listener. It starts Node with IPv4 first to align the server binding with the client. Set `TRACE_A2A=1` only for this isolated fixture.

## Optional SDK selection

Use `connector: "sdk"` unless noted. Install the selected package where the JS connector host can resolve it. An unrelated agent workspace is never searched for executable imports. A probe checks package metadata. Opening a connection imports it. Provider login, compatible runtime and any package-specific binaries are still required. The versions below identify the API surfaces checked, without imposing new mandatory package dependencies.

| Tool | Reference package or source | Session and control surface |
| --- | --- | --- |
| Codex | [@openai/codex-sdk 0.180.0](https://developers.openai.com/codex/sdk/) | `startThread`, `resumeThread`, `runStreamed`, local images, read-only sandbox and per-turn abort. App Server supplies steering. |
| Claude | [@anthropic-ai/claude-agent-sdk 0.3.358](https://platform.claude.com/docs/en/agent-sdk/streaming-vs-single-mode) | Open async user input, partial messages, `canUseTool`, resume ID, follow-up and interrupt. |
| Qwen | [@qwen-code/sdk 0.1.62](https://github.com/QwenLM/qwen-code/blob/main/docs/developers/sdk-typescript.md) | Node 22+, bundled Qwen CLI by default or configured executable. Streaming `query` and permission callbacks. |
| Pi | [@earendil-works/pi-coding-agent 1.12.0](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md) | Resolve session ID against the working directory, subscribe before `prompt`, use `steer`, `followUp` and `abort`, then wait for `agent_settled`. Extension UI replies are on the RPC route. |
| Gemini | [@google/gemini-cli-sdk source 0.76.0-nightly.20261215.ga637190d5](https://github.com/google-gemini/gemini-cli/tree/main/packages/sdk) | The npm package lookup returned 404. Requires a compatible built source workspace. Uses `GeminiCliAgent.session()`, `resumeSession`, `sendStream` and abort signal. No tools added by the adapter. |
| OpenCode | [@opencode-ai/sdk 1.19.6](https://www.npmjs.com/package/@opencode-ai/sdk/v/1.19.6) or [@opencode/sdk 2.6.7](https://www.npmjs.com/package/@opencode/sdk/v/2.6.7) | `sdk` for v1 HTTP, `sdk-v2` for the owned embedded host. |

The [Qwen Python SDK](https://github.com/QwenLM/qwen-code/blob/main/docs/developers/sdk-python.md) in the issue is `qwen-code-sdk`, imported as `qwen_code_sdk`. Its v1 API requires Python 3.10+ and a working external `qwen` executable. It wraps the same process-only `stream-json` protocol covered by the native connector. It supplies no additional transport. The JS host uses the official TypeScript binding for `sdk`. The Python binding was inspected and was not executed. Claude and Qwen callback decisions apply to tools the SDK sends for confirmation. Native plan mode is distinct from an operating system sandbox.

For an opt-in model run, provide an array such as the one below to `RUN_AGENT_CONNECTORS=1 node experiments/connectors/integration.mjs /path/to/cases.json`. Use only configured rows, a disposable working directory and a provider account authorized to run the tests. Substitute any package route from the table and omit `during` for clients without queue or steer. These runs may incur costs.

```json
[
  { "tool": "claude", "connector": "sdk", "during": "queue" },
  { "tool": "opencode", "connector": "http-v2", "endpoint": "http://127.0.0.1:4096", "username": "opencode", "tokenEnv": "OPENCODE_SERVER_PASSWORD", "during": "steer" },
  { "tool": "qwen", "connector": "http", "endpoint": "http://127.0.0.1:4170", "tokenEnv": "QWEN_SERVER_TOKEN", "during": "queue" }
]
```

## Isolated published SDK verification

After the clean-install dependency probes, installed four packages outside the project in disposable directories and supplied their absolute entry points to the experiments. This exercises real SDK implementations with isolated local model responses. It leaves the optional packages out of the distribution and the dependency tests.

| Published SDK | Agent or entry point | Observed result |
| --- | --- | --- |
| @openai/codex-sdk 0.180.0 | Codex CLI 0.180.0, `dist/index.js` | Two completed prompts in the same session, close, resume by ID and complete a third prompt. Three provider responses. |
| @anthropic-ai/claude-agent-sdk 0.3.358 | Claude Code 2.1.358, `sdk.mjs` | First prompt, queued follow-up, successive prompt and resume. Four provider responses. |
| @qwen-code/sdk 0.1.62 | Qwen Code 0.31.1, `dist/index.mjs` | First prompt, queued follow-up, successive prompt and resume. Eight provider responses, including auxiliary calls. |
| @earendil-works/pi-coding-agent 1.12.0 | `dist/index.js` | In-flight steering and queued work reached the provider before `agent_settled`. A successive prompt, resume and abort also passed. |

To reproduce with a trusted installation, substitute the absolute package entry and CLI path. Use `claude` or `qwen` in place of `codex` with the matching package.

```sh
AGENT_BIN="$(command -v codex)" SDK_ENTRY=/absolute/path/to/codex-sdk/dist/index.js RESUME_NATIVE=1 node experiments/connectors/native-local.mjs codex sdk
PI_SDK=/absolute/path/to/pi-coding-agent/dist/index.js node experiments/connectors/pi-live.mjs sdk
```

These checks used Node 26.15.1 on Linux. No live provider credentials, remote TLS service or production account was used. Embedded OpenCode v2 and the Gemini source SDK have fixture coverage only.

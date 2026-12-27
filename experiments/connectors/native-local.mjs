// Test the real binary and protocol without a provider account. Run from the
// checkout with node experiments/connectors/native-local.mjs claude stream-json.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { answer } from "./rpc-provider.mjs";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectAgent } from "../../js/src/connectors/session.mjs";

const [tool, connector = "print", outputFormat] = process.argv.slice(2);
assert.ok(
  ["claude", "codex", "qwen", "gemini", "opencode", "pi"].includes(tool),
);
assert.ok(
  ["print", "file", "pipe", "stream-json", "qwen-io", "sdk"].includes(
    connector,
  ),
);

function sendStream(res, records) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
  });
  for (const record of records) {
    if (record.type) res.write(`event: ${record.type}\n`);
    res.write(`data: ${JSON.stringify(record)}\n\n`);
  }
  res.end();
}

function claudeResponse(res) {
  const message = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-4-6",
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  sendStream(res, [
    { type: "message_start", message },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "OK" },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ]);
}

function codexResponse(res) {
  const item = {
    type: "message",
    id: "msg_1",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "OK", annotations: [] }],
  };
  const response = {
    id: "resp_1",
    object: "response",
    model: "gpt-5.4",
    status: "completed",
    output: [item],
    usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
  };
  sendStream(res, [
    {
      type: "response.created",
      response: { ...response, status: "in_progress", output: [] },
    },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, status: "in_progress", content: [] },
    },
    {
      type: "response.output_text.delta",
      item_id: item.id,
      delta: "OK",
      content_index: 0,
      output_index: 0,
    },
    { type: "response.output_item.done", item, output_index: 0 },
    { type: "response.completed", response },
  ]);
}

function geminiResponse(res) {
  const data = {
    candidates: [
      {
        content: { parts: [{ text: "OK" }], role: "model" },
        finishReason: "STOP",
        index: 0,
      },
    ],
    usageMetadata: {
      promptTokenCount: 1,
      candidatesTokenCount: 1,
      totalTokenCount: 2,
    },
    modelVersion: "gemini-2.5-flash",
  };
  sendStream(res, [data]);
}

let requests = 0;
const server = createServer((req, res) => {
  req.resume();
  const path = req.url.split("?")[0];
  if (path.endsWith("/messages")) claudeResponse(res);
  else if (path.endsWith("/responses")) codexResponse(res);
  else if (path.endsWith("/chat/completions")) answer(res);
  else if (path.endsWith(":streamGenerateContent")) geminiResponse(res);
  else {
    res.writeHead(404).end();
    return;
  }
  requests++;
});

async function setup(dir, base) {
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    HTTPS_PROXY: "http://127.0.0.1:1",
    HTTP_PROXY: "http://127.0.0.1:1",
    NO_PROXY: "localhost,127.0.0.1",
    DISABLE_TELEMETRY: "1",
    DISABLE_AUTOUPDATER: "1",
  };
  if (tool === "pi") {
    const fixture = {
      baseUrl: `${base}/v1`,
      api: "openai-completions",
      apiKey: "fixture",
      models: [{ id: "echo" }],
    };
    await writeFile(
      join(dir, "models.json"),
      JSON.stringify({ providers: { fixture } }),
    );
    return { ...env, PI_CODING_AGENT_DIR: dir, PI_SKIP_VERSION_CHECK: "1" };
  }
  if (tool === "opencode") {
    const provider = {
      npm: "@ai-sdk/openai-compatible",
      name: "loopback",
      options: { baseURL: `${base}/v1`, apiKey: "fixture" },
      models: { local: { name: "local" } },
    };
    const model = "loopback/local";
    const config = {
      model,
      small_model: model,
      enabled_providers: ["loopback"],
      provider: { loopback: provider },
    };
    return {
      ...env,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
    };
  }
  if (tool === "claude") {
    return {
      ...env,
      ANTHROPIC_API_KEY: "fixture",
      ANTHROPIC_BASE_URL: base,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
  }
  if (tool === "codex") {
    await writeFile(
      join(dir, "config.toml"),
      `model = "gpt-5.4"
model_provider = "fixture"
[model_providers.fixture]
name = "Fixture"
base_url = "${base}/v1"
wire_api = "responses"
`,
    );
    return { ...env, CODEX_HOME: dir };
  }
  if (tool === "qwen") {
    await mkdir(join(dir, ".qwen"));
    await writeFile(
      join(dir, ".qwen", "settings.json"),
      JSON.stringify({
        security: { auth: { selectedType: "openai" } },
        model: { name: "qwen3-coder-plus" },
        telemetry: { enabled: false },
      }),
    );
    await writeFile(
      join(dir, ".qwen", "trustedFolders.json"),
      JSON.stringify({ [dir]: "TRUST_FOLDER" }),
    );
    return {
      ...env,
      OPENAI_API_KEY: "fixture",
      OPENAI_BASE_URL: `${base}/v1`,
      OPENAI_MODEL: "qwen3-coder-plus",
    };
  }
  await mkdir(join(dir, ".gemini"));
  await writeFile(
    join(dir, ".gemini", "settings.json"),
    JSON.stringify({
      security: { auth: { selectedType: "gemini-api-key" } },
      telemetry: { enabled: false },
    }),
  );
  await writeFile(
    join(dir, ".gemini", "trustedFolders.json"),
    JSON.stringify({ [dir]: "TRUST_FOLDER" }),
  );
  return {
    ...env,
    GEMINI_API_KEY: "fixture",
    GOOGLE_GEMINI_BASE_URL: base,
    GEMINI_MODEL: "gemini-2.5-flash",
  };
}

const dir = await mkdtemp(join(tmpdir(), "native-local-"));
let session;
try {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const env = await setup(dir, `http://127.0.0.1:${server.address().port}`);
  const seen = [];
  let results = 0;
  const prompt = "Reply with OK.";
  const model = { pi: "fixture/echo", opencode: "loopback/local" }[tool];
  const executable = {
    pi: process.env.PI_EXECUTABLE,
    opencode: process.env.OPENCODE_BIN,
  }[tool];
  const options = {
    tool,
    model,
    executable,
    connector,
    workingDirectory: dir,
    env,
    readOnly: !model,
    outputFormat,
    timeoutMs: 20000,
    onEvent(event) {
      seen.push(event.type);
      if (process.env.TRACE_NATIVE)
        console.log(
          event.type,
          event.native?.type,
          Object.keys(event.native || {}).join(","),
          /OK|Fixture reply/.test(event.text),
        );
      if (event.type === "result" && /OK|Fixture reply/.test(event.text))
        results++;
    },
  };
  if (connector === "sdk") {
    assert(["codex", "claude", "qwen"].includes(tool));
    if (tool === "codex") execFileSync("git", ["init", "-q", dir]);
    if (process.env.SDK_ENTRY)
      options.sdk = await import(process.env.SDK_ENTRY);
    if (process.env.AGENT_BIN) options.executable = process.env.AGENT_BIN;
  }
  if (connector === "file") {
    options.promptFile = "prompt.txt";
    await writeFile(join(dir, options.promptFile), prompt);
  }
  if (connector === "stream-json") options.includePartialMessages = true;
  if (tool === "opencode") options.standalone = true;
  if (connector === "qwen-io") {
    options.readOnly = false;
    if (process.env.USE_FD) options.jsonFd = 3;
  }
  session = await connectAgent(options);
  console.log(tool, session.info.version, connector, session.info.output);
  await session.sendMessage(connector === "file" ? "" : prompt);
  const queue = session.info.capabilities.includes("queue");
  if (queue) {
    assert.equal(
      (await session.sendMessage(prompt, { mode: "queue" })).status,
      "queued",
    );
  }
  assert.ok(!(await session.waitForCompletion()).error);
  if (session.info.capabilities.includes("successive")) {
    const id = session.sessionId;
    assert.ok(id);
    await session.sendMessage(prompt);
    assert.ok(!(await session.waitForCompletion()).error);
    assert.equal(session.sessionId, id);
    if (connector !== "sdk") assert.ok(seen.includes("partial"));
  }
  let expected = queue
    ? 3
    : session.info.capabilities.includes("successive")
      ? 2
      : 1;
  if (process.env.RESUME_NATIVE) {
    const resume = session.sessionId;
    assert.ok(resume);
    await session.close();
    session = await connectAgent({ ...options, resume });
    await session.sendMessage(connector === "file" ? "" : prompt);
    assert.ok(!(await session.waitForCompletion()).error);
    assert.equal(session.sessionId, resume);
    expected++;
    console.log("Resumed the same session");
  }
  assert.equal(seen.filter((kind) => kind === "complete").length, expected);
  assert.ok(requests >= expected);
  assert.ok(results >= expected);
} finally {
  await session?.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { force: true, recursive: true });
  console.log("Local responses", requests);
}

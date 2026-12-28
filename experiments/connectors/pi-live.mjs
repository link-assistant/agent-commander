// Real Pi RPC, isolated from saved credentials. The OpenAI-compatible model
// listens only on loopback and holds its first reply until controls arrive.
// Run with PI_EXECUTABLE=/path/to/pi node experiments/connectors/pi-live.mjs
import assert from "node:assert/strict";
import { answer } from "./rpc-provider.mjs";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectAgent } from "../../js/src/connectors/session.mjs";

const home = await mkdtemp(join(tmpdir(), "pi-rpc-"));
const env = {
  PATH: process.env.PATH,
  HOME: home,
  PI_CODING_AGENT_DIR: home,
  PI_SKIP_VERSION_CHECK: "1",
};
const options = {
  tool: "pi",
  connector: "rpc",
  workingDirectory: home,
  env,
  executable: process.env.PI_EXECUTABLE || "pi",
  model: "fixture/echo",
  timeoutMs: 15000,
};
// SDKs run in-process. Launch this fixture with a clean environment.
if (process.argv[2] === "sdk") {
  Object.assign(process.env, env);
  options.connector = "sdk";
  options.sdk = await import(
    process.env.PI_SDK || "@earendil-works/pi-coding-agent"
  );
  delete options.model;
  await writeFile(
    join(home, "settings.json"),
    JSON.stringify({
      defaultProvider: "fixture",
      defaultModel: "echo",
    }),
  );
}
const requests = [];
let gate = Promise.withResolvers();
const model = createServer(async (req, res) => {
  if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) {
    res.writeHead(404).end();
    return;
  }
  let body = "";
  for await (const chunk of req) {
    body += chunk;
  }
  const { messages } = JSON.parse(body);
  requests.push(messages.filter((m) => m.role === "user").at(-1)?.content);
  if (gate) {
    gate.resolve(res);
  } else {
    answer(res);
  }
});

async function heldTurn(session, text) {
  gate = Promise.withResolvers();
  const { status } = await session.sendMessage(text);
  assert.equal(status, options.sdk ? "unconfirmed" : "accepted");
  const response = await Promise.race([
    gate.promise,
    session.waitForCompletion().then((event) => {
      throw new Error(`Pi finished before provider request: ${event.error}`);
    }),
  ]);
  gate = null;
  return response;
}

async function verify() {
  const events = [];
  const client = await connectAgent({
    ...options,
    onEvent: (e) => events.push(e.native?.type),
  });
  console.log("Pi", options.connector, client.info.version);
  const resume = client.sessionId;
  try {
    const response = await heldTurn(client, "First request.");
    for (const mode of ["steer", "queue"]) {
      const receipt = await client.sendMessage(`${mode} request.`, { mode });
      assert.equal(receipt.status, "queued");
    }
    answer(response);
    const event = await client.waitForCompletion();
    console.log(
      "Queued run",
      event.status,
      events.filter((t) => t?.startsWith("agent_")),
    );
    assert.equal(event.native.type, "agent_settled");
    assert.equal(event.status, "completed", event.error);
    assert.equal(events.filter((t) => t === "agent_settled").length, 1);
    assert.equal(requests.length, 3, JSON.stringify(requests));
    for (const [i, text] of ["First", "steer", "queue"].entries()) {
      assert.ok(JSON.stringify(requests[i]).includes(text));
    }
    await client.sendMessage("Second prompt.");
    assert.equal((await client.waitForCompletion()).status, "completed");
    assert.equal(client.sessionId, resume);
  } finally {
    await client.close();
  }
  const restored = await connectAgent({ ...options, resume });
  try {
    assert.equal(restored.sessionId, resume);
    await heldTurn(restored, "Waiting for abort.");
    await restored.interrupt();
    assert.equal((await restored.waitForCompletion()).status, "interrupted");
    console.log("Successive prompt, resume and abort passed");
  } finally {
    await restored.close();
  }
}

try {
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const fixture = {
    baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
    api: "openai-completions",
    apiKey: "test",
    models: [{ id: "echo" }],
  };
  await writeFile(
    join(home, "models.json"),
    JSON.stringify({ providers: { fixture } }),
  );
  await verify();
} finally {
  model.closeAllConnections();
  model.close();
  await rm(home, { recursive: true, force: true });
}

// Real Codex App Server with a private home and local Responses fixture.
// Run manually with "node experiments/connectors/rpc-live.mjs" after npm ci.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectAgent } from '../../js/src/connectors/session.mjs';
import { probeConnector } from '../../js/src/connectors/registry.mjs';

const home = await mkdtemp(join(tmpdir(), 'ac-rpc-'));
const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: home };
let hold = false;
const model = createServer((req, res) => {
  req.resume();
  if (req.method !== 'POST' || !req.url.endsWith('/responses')) {
    res.writeHead(404).end();
    return;
  }
  if (hold) {
    hold.resolve();
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const item = {
    type: 'message',
    role: 'assistant',
    id: 'msg_1',
    status: 'completed',
    content: [{ type: 'output_text', text: 'Fixture reply.', annotations: [] }],
  };
  const response = {
    id: 'resp_1',
    status: 'completed',
    output: [item],
    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
  };
  for (const record of [
    { type: 'response.created', response: { id: 'resp_1' } },
    { type: 'response.output_item.done', item, output_index: 0 },
    { type: 'response.completed', response },
  ]) {
    res.write(`event: ${record.type}\ndata: ${JSON.stringify(record)}\n\n`);
  }
  res.end();
});

async function run(connector, endpoint) {
  const options = {
    tool: 'codex',
    connector,
    endpoint,
    workingDirectory: home,
    env,
    timeoutMs: 15000,
    readOnly: true,
  };
  const events = [];
  const driver = await connectAgent({
    ...options,
    onEvent: (event) => events.push(event),
  });
  try {
    assert.ok(driver.info.server);
    console.log(connector, 'session opened', driver.info.version || 'shared');
    for (const prompt of ['Reply once.', 'Reply again.']) {
      const receipt = await driver.sendMessage(prompt);
      assert.ok(receipt.turnId);
      const event = await driver.waitForCompletion();
      assert.equal(event.status, 'completed', JSON.stringify(event.error));
      console.log(connector, event.status);
    }
    assert.equal(
      events.filter((e) => e.type === 'result' && e.text === 'Fixture reply.')
        .length,
      2
    );
  } finally {
    await driver.close();
  }
  const resumed = await connectAgent({ ...options, resume: driver.sessionId });
  try {
    assert.equal(resumed.sessionId, driver.sessionId);
    hold = Promise.withResolvers();
    const { turnId } = await resumed.sendMessage('Wait here.');
    await Promise.race([
      hold.promise,
      resumed.waitForCompletion().then(() => {
        throw new Error('Turn ended before fixture received input');
      }),
    ]);
    const action = await resumed.sendMessage('Adjust the answer.', {
      mode: 'steer',
      turnId,
    });
    assert.equal(action.status, 'accepted');
    const queue = await resumed.sendMessage('Answer later.', { mode: 'queue' });
    assert.ok(queue.queueId);
    assert.equal(queue.status, 'queued');
    await resumed.interrupt();
    const stopped = await resumed.waitForCompletion();
    assert.equal(stopped.status, 'interrupted');
    console.log(connector, 'resume, steer, queue and interrupt passed');
    if (endpoint) {
      const queued = await connectAgent({
        tool: 'codex',
        connector: 'queue',
        endpoint,
        workingDirectory: home,
        env,
        timeoutMs: 15000,
        resume: driver.sessionId,
      });
      try {
        assert.equal(
          (await queued.sendMessage('Native queued follow-up.')).status,
          'queued'
        );
        console.log(connector, 'native codex queue --remote passed');
      } finally {
        await queued.close();
      }
    }
  } finally {
    hold = false;
    await resumed.close();
  }
}

async function probe(connector, endpoint) {
  const report = await probeConnector({
    tool: 'codex',
    connector,
    endpoint,
    timeoutMs: 2000,
  });
  if (!report.available) {
    throw Object.assign(new Error(report.message), { code: report.code });
  }
}

async function attach(connector, endpoint) {
  const child = spawn('codex', ['app-server', '--listen', endpoint], {
    cwd: home,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-2000);
  });
  const done = once(child, 'close');
  try {
    for (let i = 0; i < 50; i++) {
      if (child.exitCode !== null) {
        throw new Error(stderr);
      }
      try {
        await probe(connector, endpoint);
        break;
      } catch (error) {
        if (error.code !== 'unreachable' || i === 49) {
          throw error;
        }
        await sleep(100);
      }
    }
    const client = await connectAgent({
      tool: 'codex',
      connector: 'attach',
      endpoint,
      workingDirectory: home,
      env,
      timeoutMs: 15000,
    });
    try {
      await client.sendMessage('Hello.');
      const turn = await client.waitForCompletion();
      assert.equal(turn.exitCode, 0, JSON.stringify(turn));
      assert.ok(client.sessionId);
      console.log(connector, 'native codex exec --remote passed');
    } finally {
      await client.detach();
    }
    await run(connector, endpoint);
    assert.equal(child.exitCode, null);
    await probe(connector, endpoint);
    console.log(connector, 'server still listening after disconnect');
  } finally {
    child.kill();
    await done;
  }
}

try {
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  await writeFile(
    join(home, 'config.toml'),
    `
model = "gpt-5"
model_provider = "fixture"
[model_providers.fixture]
name = "fixture"
base_url = "http://127.0.0.1:${model.address().port}/v1"
wire_api = "responses"
[analytics]
enabled = false
`
  );
  await run('app-server');
  if (process.platform !== 'win32') {
    await attach('app-server-unix', `unix://${join(home, 'codex.sock')}`);
  }
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  reservation.close();
  await once(reservation, 'close');
  await attach('app-server-ws', `ws://127.0.0.1:${port}`);
} finally {
  model.closeAllConnections();
  model.close();
  await rm(home, { recursive: true, force: true });
}

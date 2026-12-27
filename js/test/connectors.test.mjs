import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { serve } from '../../experiments/connectors/server.mjs';
import {
  agent,
  connectAgent,
  listConnectors,
  probeConnector,
  registerConnector,
} from '../src/index.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const executable = join(root, 'experiments/connectors/rpc-peer.mjs');
const cli = join(root, 'js/bin/start-agent.mjs');
const invoke = promisify(execFile);
const mock = {
  tool: 'codex',
  connector: 'app-server',
  executable,
  timeoutMs: 5000,
};
const unix = { skip: process.platform === 'win32', timeout: 20000 };

test('explicit routing preserves the legacy controller and rejects silent downgrades', async () => {
  const legacy = agent({ tool: 'codex', workingDirectory: '.' });
  assert.equal(legacy.getToolConfig().name, 'codex');
  const rows = listConnectors();
  for (const tool of [
    'codex',
    'claude',
    'pi',
    'agent',
    'gemini',
    'agy',
    'antigravity',
    'opencode',
    'qwen',
  ]) {
    assert(rows.some((row) => row.tool === tool && row.id === 'print'));
    assert(rows.some((row) => row.tool === tool && row.id === 'pty'));
  }
  for (const [options, code] of [
    [{ connector: 'rpc' }, 'unsupported'],
    [{ connector: 'app-server', executable: 'absent-test-cli-101' }, 'missing'],
    [{ connector: 'print', required: ['steer'] }, 'unsupported'],
    [{ connector: 'print', endpoint: 'https://example.com' }, 'unsupported'],
    [{ connector: 'app-server-ws', endpoint: 'ws://example.com' }, 'endpoint'],
    [
      {
        connector: 'app-server-ws',
        endpoint: 'wss://user:private@example.com',
      },
      'endpoint',
    ],
    [
      { connector: 'app-server-ws', tokenEnv: 'CONNECTOR_TEST_MISSING' },
      'auth',
    ],
    [{ connector: 'app-server', gateway: {} }, 'unsupported'],
  ]) {
    const result = await probeConnector({ tool: 'codex', ...options });
    assert.equal(result.code, code, result.message);
    assert(!result.message.includes('private'));
  }
});

test('connector registry scopes tool identity, selection precedence, completion and cleanup', async (t) => {
  let closed = 0;
  const metadata = {
    id: 'test',
    tools: ['future'],
    protocol: 'test',
    input: 'text',
    output: 'text',
    transport: 'memory',
    ownership: 'shared',
    capabilities: ['prompt'],
  };
  const unregister = registerConnector({
    ...metadata,
    open(options, emit) {
      assert.equal(options.model, 'chosen');
      return {
        send(text) {
          emit({ type: 'complete', text });
          return { status: 'delivered' };
        },
        close() {
          closed++;
        },
      };
    },
  });
  t.after(unregister);
  assert.throws(
    () => registerConnector({ ...metadata, open() {} }),
    /already registered/
  );
  const session = await connectAgent({
    connectorConfig: { tool: 'future', model: 'default', connector: 'invalid' },
    connector: 'test',
    model: 'chosen',
  });
  await assert.rejects(
    session.sendMessage('hello', { attachments: { type: 'image' } }),
    /attachments/
  );
  assert.equal((await session.sendMessage('hello')).status, 'delivered');
  assert.equal((await session.waitForCompletion()).text, 'hello');
  await assert.rejects(session.sendMessage('again'), /successive/);
  await session.detach();
  await session.close();
  assert.equal(closed, 1);
  unregister();
  assert.deepEqual(listConnectors('future'), []);
});

test(
  'auto resolves before a prompt, and rechecks negotiated features',
  unix,
  async () => {
    const result = await probeConnector({
      ...mock,
      connector: 'auto',
      required: ['steer'],
    });
    for (const settings of [
      { connector: 'queue' },
      { connector: 'queue', resume: 'thread', readOnly: true },
      { readOnly: true, sandboxMode: 'workspace-write' },
      { planOnly: true },
    ]) {
      const probe = await probeConnector({ ...mock, ...settings });
      assert.equal(probe.code, 'unsupported', JSON.stringify(settings));
    }
    assert.equal(result.id, 'app-server');
    assert.ok(result.attempts.length);
    assert.equal(result.version, '0.180.0');
    await assert.rejects(
      connectAgent({
        ...mock,
        extraEnv: { RPC_SCENARIO: 'old' },
        required: ['queue'],
      }),
      /queue/
    );
  }
);

test('controller and CLI run the same split-frame peer', unix, async () => {
  const controller = agent({ ...mock, prompt: 'one' });
  const session = await controller.start();
  await session.waitForCompletion();
  assert.equal(controller.getSessionId(), 'mock-thread');
  await controller.sendMessage('two');
  assert.equal((await controller.stop()).status, 'completed');
  assert.deepEqual(
    controller
      .getMessages()
      .filter((e) => e.type === 'result')
      .map((e) => e.text),
    ['one', 'two']
  );
  const { stdout, stderr } = await invoke('node', [
    cli,
    '--tool',
    'codex',
    '--connector',
    'app-server',
    '--tool-executable',
    executable,
    '--prompt',
    'héllo',
  ]);
  assert.equal(stderr, '');
  const frames = stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert(
    frames.some(
      (frame) => frame.type === 'receipt' && frame.status === 'accepted'
    )
  );
  assert(
    frames.some(
      (frame) => frame.event?.type === 'result' && frame.event.text === 'héllo'
    )
  );
  assert.equal(
    frames.filter((frame) => frame.event?.type === 'complete').length,
    1
  );
});

test(
  'HTTP failure stays unconfirmed and explicit resume never reposts',
  { timeout: 15000 },
  async (t) => {
    const fixture = await serve();
    t.after(fixture.close);
    const options = {
      tool: 'agent',
      connector: 'http',
      endpoint: fixture.endpoint,
      token: 'integration-test',
      timeoutMs: 5000,
    };
    const failed = await probeConnector({ ...options, token: 'secret-value' });
    assert.equal(failed.code, 'auth');
    assert.doesNotMatch(failed.message, /secret-value/);
    const session = await connectAgent(options);
    t.after(() => session.close());
    await session.sendMessage('drop');
    await assert.rejects(
      session.waitForCompletion(),
      (error) => error.code === 'unreachable'
    );
    const resumed = await connectAgent({
      ...options,
      resume: session.sessionId,
    });
    t.after(() => resumed.close());
    await resumed.sendMessage('second');
    assert.equal((await resumed.waitForCompletion()).turnId, '2');
    await resumed.detach();
    assert.deepEqual(fixture.prompts, ['drop', 'second']);
    assert.equal((await probeConnector(options)).available, true);
  }
);

test(
  'PTY forwards multiple submissions and only completes on process exit',
  unix,
  async (t) => {
    let output = '';
    const session = await connectAgent({
      tool: 'pi',
      connector: 'pty',
      executable: join(root, 'experiments/connectors/terminal.mjs'),
      timeoutMs: 5000,
      promptAfter: 'Enter a message',
      onEvent(event) {
        output += event.text ?? '';
      },
    }).catch((error) => {
      if (error.code === 'dependency') {
        t.skip(error.message);
        return;
      }
      throw error;
    });
    if (!session) {
      return;
    }
    t.after(() => session.close());
    assert.equal((await session.sendMessage('first')).status, 'unconfirmed');
    await session.sendMessage('second');
    const result = await session.waitForCompletion();
    assert.equal(result.exitCode, 0);
    assert.match(output, /Received first[\s\S]*Received second/);
  }
);

test('CLI replies and waits on the same open input stream', unix, async (t) => {
  const child = spawn('node', [
    cli,
    '--connector-stdio',
    '--connector=app-server',
    '--tool=codex',
    '--timeout-ms=5000',
    '--tool-executable',
    executable,
  ]);
  t.after(() => child.kill());
  const done = once(child, 'exit');
  const send = (frame) => child.stdin.write(`${JSON.stringify(frame)}\n`);
  const receipts = [];
  let completed = 0;
  for await (const line of createInterface({ input: child.stdout })) {
    const { type, event, error, id, protocolVersion } = JSON.parse(line);
    assert.equal(error, undefined);
    if (type === 'ready') {
      assert.equal(protocolVersion, 1);
      send({ op: 'prompt', content: 'ask', id: 1 });
    }
    if (type === 'response') {
      receipts.push(id);
    }
    if (event?.type === 'request') {
      send({
        op: 'reply',
        requestId: event.requestId,
        response: 'reject',
        id: 2,
      });
    }
    if (event?.type === 'complete') {
      completed++;
      send(
        completed === 1
          ? { op: 'prompt', content: 'two', id: 3 }
          : { op: 'close', id: 4 }
      );
    }
  }
  assert.equal((await done)[0], 0);
  assert.equal(completed, 2);
  assert.deepEqual(receipts.sort(), [1, 2, 3, 4]);
});

test('CLI loads a trusted custom adapter only when explicitly named', async () => {
  const { stdout } = await invoke('node', [
    cli,
    '--tool',
    'demo',
    '--connector',
    'echo',
    '--connector-module',
    join(root, 'examples/connectors/echo.mjs'),
    '--prompt',
    'hello',
  ]);
  const frames = stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(
    frames.find((frame) => frame.type === 'receipt').status,
    'delivered'
  );
  assert.equal(
    frames.find((frame) => frame.event?.type === 'result').event.text,
    'hello'
  );
});

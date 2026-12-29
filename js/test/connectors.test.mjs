import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { parseNotation, stringifyNotation } from '../src/notation.mjs';
import { serve } from '../../experiments/connectors/server.mjs';
import {
  agent,
  inspectConfig,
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

test('a failure during startup survives the resulting abort of a pending send', async (t) => {
  const connector = 'early-failure';
  const tool = 'future';
  t.after(
    registerConnector({
      id: connector,
      tools: [tool],
      transport: 'memory',
      capabilities: ['prompt'],
      open({ signal }, emit, fail) {
        return {
          async send() {
            // Native stderr can reject the policy before spawn has resolved.
            fail(
              Object.assign(new Error('approval override'), {
                code: 'unsupported',
              })
            );
            await Promise.resolve();
            signal.throwIfAborted();
          },
          close() {},
        };
      },
    })
  );
  const session = await connectAgent({ tool, connector, timeoutMs: 5000 });
  t.after(() => session.close());
  await assert.rejects(session.sendMessage('hello'), {
    code: 'unsupported',
    message: 'approval override',
  });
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
  const frames = stdout.trim().split('\n').map(parseNotation);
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
  const send = (frame) =>
    child.stdin.write(
      `${frame.id === 2 ? JSON.stringify(frame) : stringifyNotation(frame)}\n`
    );
  const receipts = [];
  let completed = 0;
  for await (const line of createInterface({ input: child.stdout })) {
    assert.match(line, /^\(o:/);
    const { type, event, error, id, protocolVersion } = parseNotation(line);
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
    '--json',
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

test('connector files, scoped settings and object arguments share the same precedence', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'connector-lino-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const module = join(root, 'examples/connectors/echo.mjs');
  const config = join(dir, 'client.lino');
  const client = { tool: 'demo', connector: 'echo', required: ['successive'] };
  for (const text of [
    stringifyNotation(client, true),
    JSON.stringify(client),
  ]) {
    await writeFile(config, text);
    const { stdout } = await invoke('node', [
      cli,
      '--args-lino',
      stringifyNotation({ connectorConfig: config, connectorModule: module }),
      '--no-config',
      '--config-lino',
      'defaults prompt "héllo world"',
    ]);
    assert.match(stdout, /^\(o:/);
    assert.equal(
      parseNotation(stdout.split('\n')[0]).event.text,
      'héllo world'
    );
  }
  const { stdout } = await invoke('node', [
    cli,
    '--connector-config',
    config,
    '--no-config',
    '--profile',
    'review',
    '--config-lino',
    'profile review read-only true\ndefaults timeout-ms 5m\ndefaults prompt hidden',
    '--no-read-only',
    '--show-config',
  ]);
  assert.doesNotMatch(stdout, /hidden/);
  const { values, sources } = parseNotation(stdout);
  assert.equal(values['timeout-ms'], 300000);
  assert.equal(sources['timeout-ms'].line, 2);
  assert.equal(values['read-only'], false);
  assert.equal(sources['read-only'].source, 'cli');
  assert.equal(sources.connector.source, 'connectorConfig');
});

test('protocol mismatches fail before a configured connector opens', async () => {
  const info = await probeConnector({
    tool: 'codex',
    connector: 'app-server',
    executable: 'never-execute-this',
    discoverConfig: false,
    configLino: 'tool codex transport http',
  });
  assert.equal(info.code, 'unsupported');
  assert.match(info.message, /transport/);
});

test('inventory output defaults to LiNo and round-trips the JSON compatibility view', async () => {
  const results = [];
  for (const flags of [[], ['--format', 'json']]) {
    const { stdout } = await invoke('node', [
      cli,
      '--list-connectors',
      ...flags,
    ]);
    assert.match(stdout, flags.length ? /^\[/ : /^\(/);
    results.push(parseNotation(stdout));
  }
  assert.deepEqual(results[0], results[1]);
});

test('scoped settings can select a registered connector and supply its prompt', async (t) => {
  const unregister = registerConnector({
    id: 'example',
    tools: ['future'],
    capabilities: ['prompt'],
    protocol: 'demo',
    transport: 'memory',
    open(options, emit) {
      assert.equal(options.timeoutMs, 30000);
      assert.equal(options.model, 'explicit');
      return {
        send(text) {
          emit({ type: 'complete', status: 'completed', text });
          return { status: 'delivered' };
        },
        close() {},
      };
    },
  });
  t.after(unregister);
  const controller = agent({
    tool: 'future',
    discoverConfig: false,
    model: 'explicit',
    configLino:
      'tool future connector example\ndefaults prompt hello\ndefaults model fallback\ndefaults timeout-ms 30s',
  });
  const session = await controller.start();
  t.after(() => session.close());
  assert.equal((await session.waitForCompletion()).text, 'hello');
});

test('inspection validates connector routes without a probe or changing the selected format', async () => {
  const args = [
    cli,
    '--no-config',
    '--tool',
    'codex',
    '--connector',
    'app-server',
    '--tool-executable',
    'never-execute-this',
    '--show-config',
  ];
  for (const [extra, message] of [
    [['--config-lino', 'tool codex transport http'], /inline:1:1: transport/],
    [['--connector', 'missing-adapter'], /Unknown connector/],
  ]) {
    await assert.rejects(invoke('node', [...args, ...extra]), (error) => {
      assert.match(parseNotation(error.stderr).message, message);
      return true;
    });
  }
  const { stdout } = await invoke('node', [...args, '--format', 'json']);
  const { values } = JSON.parse(stdout);
  assert.equal(values.json, false);
  const inspected = inspectConfig({
    tool: 'codex',
    connectorConfig: stringifyNotation({ connector: 'app-server' }),
    discoverConfig: false,
    toolOptions: { executable: 'never-execute-this' },
  });
  assert.deepEqual(inspected.values, values);
});

import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { launchArgs } from '../src/connectors/native-args.mjs';
import { eventsFor, outputReader } from '../src/connectors/native-events.mjs';
import { connectAgent } from '../src/connectors/session.mjs';
import { probeConnector } from '../src/connectors/registry.mjs';

const executable = fileURLToPath(
  new globalThis.URL('../../experiments/connectors/native.mjs', import.meta.url)
);
const fixture = { executable, timeoutMs: 5000 };
const posix = { skip: process.platform === 'win32', timeout: 15000 };

test('Gemini partial content survives boolean delta markers and status-only results', () => {
  const events = [];
  const { frame } = eventsFor({ tool: 'gemini' }, (event) =>
    events.push(event)
  );
  frame({ type: 'message', role: 'user', content: 'secret prompt' });
  frame({ type: 'message', role: 'assistant', delta: true, content: 'first' });
  frame({
    type: 'message',
    role: 'assistant',
    delta: true,
    content: ' second',
  });
  frame({ type: 'result', status: 'success' });
  assert.deepEqual(
    events.map((item) => item.text),
    [undefined, 'first', ' second', 'first second']
  );
});

test('a native approval override invalidates the session', posix, async () => {
  await assert.rejects(
    once(
      {
        tool: 'gemini',
        connector: 'pipe',
        readOnly: true,
        extraEnv: { FIXTURE_UNTRUSTED: '1' },
      },
      'hello'
    ),
    { code: 'unsupported' }
  );
});

test(
  'private server and explicit Codex Cloud flags are capability gated',
  posix,
  async () => {
    const cloud = await once(
      { tool: 'codex', connector: 'cloud', cloudEnvironment: 'chosen' },
      'hello'
    );
    assert.deepEqual(cloud.native.args.slice(0, 4), [
      'exec',
      '--cloud',
      '--env',
      'chosen',
    ]);
    const agy = await once(
      { tool: 'agy', connector: 'print', standalone: true },
      'hello'
    );
    assert.ok(agy.native.args.includes('--no-server'));
    const opencode = await once(
      { tool: 'opencode', connector: 'pipe', standalone: true },
      'hello'
    );
    assert.ok(opencode.native.args.includes('--standalone'));
    await assert.rejects(
      connectAgent({
        ...fixture,
        tool: 'codex',
        connector: 'print',
        standalone: true,
      }),
      { code: 'unsupported' }
    );
    await assert.rejects(
      connectAgent({
        ...fixture,
        tool: 'codex',
        connector: 'pipe',
        cloudEnvironment: 'wrong',
      }),
      { code: 'unsupported' }
    );
  }
);

async function run(options, action) {
  const events = [];
  const request = Promise.withResolvers();
  const session = await connectAgent({
    ...fixture,
    ...options,
    onEvent(event) {
      events.push(event);
      if (event.type === 'request') {
        request.resolve(event);
      }
    },
  });
  try {
    await action(session, events, request.promise);
  } finally {
    await session.close();
  }
}

async function once(options, content, attachments) {
  let result;
  await run(options, async (session, events) => {
    const receipt = await session.sendMessage(content, { attachments });
    assert.equal(receipt.status, 'unconfirmed');
    const done = await session.waitForCompletion();
    assert.equal(done.exitCode, 0);
    const record = events.find(({ type }) => type === 'result');
    assert.ok(record);
    result = { native: record.native, sessionId: session.sessionId, done };
    await assert.rejects(session.sendMessage('duplicate'), {
      code: 'unsupported',
    });
  });
  return result;
}

test('CLI routes preserve session and format flags even for option-like prompts', () => {
  const prompt = '--dangerously-skip-permissions';
  const argv = (tool, options, format = 'json') =>
    launchArgs({ tool, connector: 'print', ...options }, format, prompt, []);
  assert.deepEqual(argv('pi', { resume: 'original', forkSession: true }), [
    '--fork',
    'original',
    '--mode',
    'json',
    '--',
    prompt,
  ]);
  assert.deepEqual(
    argv('opencode', { continueSession: true, forkSession: true }),
    ['run', '--continue', '--fork', '--format', 'json', '--', prompt]
  );
  assert.deepEqual(argv('gemini', { continueSession: true, readOnly: true }), [
    '--resume',
    'latest',
    '--approval-mode',
    'plan',
    '--output-format',
    'json',
    `--prompt=${prompt}`,
  ]);
  assert.deepEqual(
    argv('qwen', {
      resume: 'a',
      forkSession: true,
      model: 'm',
      sandboxMode: 'docker',
    }),
    [
      '--resume',
      'a',
      '--fork-session',
      '--sandbox',
      'docker',
      '--model',
      'm',
      '--output-format',
      'json',
      `--prompt=${prompt}`,
    ]
  );
  assert.deepEqual(
    argv('antigravity', {
      connector: 'remote-agent',
      project: 'p',
      resume: 'a',
      planOnly: true,
    }),
    [
      '--conversation',
      'a',
      '--mode',
      'plan',
      '--output-format',
      'json',
      '--remote-agent',
      '--project',
      'p',
      `--print=${prompt}`,
    ]
  );
  assert.deepEqual(argv('agent', { resume: 'a' }, 'claude'), [
    '--resume',
    'a',
    '--no-fork',
    '--compact-json',
    '--json-standard',
    'claude',
    `--prompt=${prompt}`,
  ]);
  assert.ok(
    !argv('agent', { resume: 'a', forkSession: true }, 'opencode').includes(
      '--no-fork'
    )
  );
  assert.ok(
    argv('opencode', {
      connector: 'attach',
      endpoint: 'https://example.org',
      subHelp: '--attach',
    }).includes('--attach')
  );
});

test('JSONL normalizes different native event shapes while preserving original records', () => {
  const events = [];
  const options = { tool: 'codex', connector: 'pipe' };
  const emit = (event) => events.push(event);
  const consume = outputReader(options, 'json', eventsFor(options, emit), emit);
  const frames = [
    { type: 'thread.started', thread_id: 't1' },
    { type: 'turn.started', turn_id: 'turn-1' },
    { type: 'item.started', item: { type: 'command_execution' } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'ok' } },
    { type: 'turn.completed', usage: { input_tokens: 2, output_tokens: 1 } },
  ];
  const raw = frames.map((frame) => JSON.stringify(frame)).join('\r\n');
  consume(raw.slice(0, 29));
  consume(raw.slice(29), true);
  assert.equal(events[0].sessionId, 't1');
  assert.equal(events.find(({ type }) => type === 'turn').turnId, 'turn-1');
  assert.deepEqual(
    events.find(({ type }) => type === 'tool').native,
    frames[2]
  );
  assert.equal(events.find(({ type }) => type === 'result').text, 'ok');
  assert.ok(events.some(({ type }) => type === 'usage'));
  assert.throws(() => consume('bad\n'), { code: 'protocol' });
});

test(
  'print, pipe, JSON and file use exactly one native input channel',
  posix,
  async () => {
    const message = '--quiet\n“ok”';
    const print = await once(
      { tool: 'claude', connector: 'print', outputFormat: 'json' },
      message
    );
    assert.deepEqual(print.native.args, [
      '--output-format',
      'json',
      '-p',
      '--',
      message,
    ]);
    assert.equal(print.native.stdin, '');
    const pipe = await once(
      { tool: 'codex', connector: 'pipe', resume: 't', readOnly: true },
      message,
      ['./one.png']
    );
    assert.deepEqual(pipe.native.args, [
      'exec',
      '--sandbox',
      'read-only',
      'resume',
      't',
      '--skip-git-repo-check',
      '--image',
      './one.png',
      '--json',
    ]);
    assert.equal(pipe.native.stdin, message);
    const file = await once(
      { tool: 'gemini', connector: 'file', promptFile: executable },
      ''
    );
    assert.equal(file.native.stdin, await readFile(executable, 'utf8'));
    const json = await once({ tool: 'agent', connector: 'json' }, message);
    assert.deepEqual(JSON.parse(json.native.stdin), { message });
    assert.ok(json.native.args.includes('--no-interactive'));
  }
);

test(
  'one-shot attach and background acknowledge only what the process reports',
  posix,
  async () => {
    const endpoint = 'ws://127.0.0.1:9210';
    const attached = await once(
      {
        tool: 'codex',
        connector: 'attach',
        endpoint,
        tokenEnv: 'TEST_TOKEN',
        extraEnv: { TEST_TOKEN: 'test-token' },
      },
      'hello'
    );
    assert.deepEqual(attached.native.args.slice(0, 5), [
      'exec',
      '--remote',
      endpoint,
      '--remote-auth-token-env',
      'AGENT_COMMANDER_CODEX_AUTH',
    ]);
    assert.equal(attached.native.stdin, 'hello');
    assert.ok(!attached.native.args.includes('test-token'));
    const started = await once(
      { tool: 'claude', connector: 'background' },
      'hello'
    );
    assert.equal(started.sessionId, 'bg-1');
    assert.equal(started.done.launchOnly, true);
  }
);

test(
  'probes reject unsupported input, policy, auth and session options before spawning a turn',
  posix,
  async () => {
    for (const options of [
      { tool: 'agy', connector: 'stream-json', extraEnv: { OLD_CLI: '1' } },
      {
        tool: 'claude',
        connector: 'stream-json',
        approveEach: true,
        extraEnv: { OLD_CLI: '1' },
      },
      {
        tool: 'agent',
        connector: 'stream-json',
        approveEach: true,
        outputFormat: 'claude',
      },
      { tool: 'pi', connector: 'print', readOnly: true },
      {
        tool: 'codex',
        connector: 'attach',
        endpoint: 'ws://127.0.0.1:9210',
        readOnly: true,
      },
      {
        tool: 'codex',
        connector: 'print',
        sandboxMode: 'workspace-write',
        readOnly: true,
      },
      {
        tool: 'opencode',
        connector: 'attach',
        endpoint: 'https://example.org',
        token: 'unusable',
      },
      { tool: 'gemini', connector: 'file', forkSession: true, resume: 'a' },
      {
        tool: 'qwen',
        connector: 'stream-json',
        resume: 'a',
        continueSession: true,
      },
      {
        tool: 'claude',
        connector: 'print',
        includePartialMessages: true,
        outputFormat: 'text',
      },
    ]) {
      const report = await probeConnector({ ...fixture, ...options });
      assert.equal(report.available, false, JSON.stringify(options));
      assert.equal(report.code, 'unsupported');
    }
  }
);

for (const tool of ['claude', 'qwen', 'agent']) {
  test(
    `${tool} relays denial, queues locally, interrupts, and accepts another turn`,
    posix,
    async () => {
      const streaming = tool !== 'agent';
      await run(
        {
          tool,
          connector: 'stream-json',
          includePartialMessages: streaming,
          approveEach: tool !== 'qwen',
        },
        async (session, events, request) => {
          await session.sendMessage('ask');
          const { requestId } = await request;
          assert.equal(requestId, 'ask-1');
          await assert.rejects(session.sendMessage('no merge'), {
            code: 'unsupported',
          });
          await assert.rejects(
            session.sendMessage('no steer', { mode: 'steer' }),
            { code: 'unsupported' }
          );
          assert.equal(
            (await session.sendMessage('next', { mode: 'queue' })).status,
            'queued'
          );
          await session.reply(requestId, 'reject');
          await session.waitForCompletion();
          await assert.rejects(session.reply(requestId, 'always'), {
            code: 'protocol',
          });
          assert.deepEqual(
            events
              .filter((event) => event.type === 'complete')
              .map((event) => event.queued),
            [1, 0]
          );
          assert.deepEqual(
            events
              .filter((event) => event.type === 'result')
              .map((event) => event.text),
            [streaming ? 'deny' : 'reject', 'next']
          );
          if (streaming) {
            assert.equal(
              events.find((event) => event.type === 'partial').text,
              '📦'
            );
          }
          await session.sendMessage('hold');
          const receipt = await session.interrupt();
          await session.waitForCompletion();
          const interrupted = events
            .filter(({ type }) => type === 'result')
            .at(-1);
          assert.equal(interrupted.text, 'interrupt');
          assert.equal(interrupted.native.frame.request_id, receipt.requestId);
          assert.equal(session.sessionId, 's1');
          await session.sendMessage('final');
          await session.stop();
        }
      );
    }
  );
}

test('Antigravity stream-json uses event envelopes', posix, async () => {
  await run(
    { tool: 'antigravity', connector: 'stream-json' },
    async (session, events) => {
      await session.sendMessage('first');
      await session.waitForCompletion();
      await session.sendMessage('last');
      await session.stop();
      assert.deepEqual(
        events
          .filter((event) => event.type === 'result')
          .map((event) => event.native.frame.event),
        ['user', 'user']
      );
    }
  );
});

test(
  'JSONL failures keep diagnostics separate and never replay the prompt',
  posix,
  async () => {
    for (const [input, code] of [
      ['malformed', 'protocol'],
      ['disconnect', 'auth'],
    ]) {
      await run(
        { tool: 'claude', connector: 'stream-json' },
        async (session, events) => {
          await session.sendMessage(input);
          await assert.rejects(
            session.waitForCompletion(),
            (error) =>
              error.code === code && !error.message.includes('synthetic-secret')
          );
          assert.ok(!events.some(({ type }) => type === 'complete'));
          await assert.rejects(session.sendMessage('retry'), { code });
        }
      );
    }
  }
);

test(
  'Qwen shared file mode skips history, relays confirmations and leaves existing files intact',
  { timeout: 15000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'native-qwen-'));
    const inputFile = join(dir, 'input');
    const jsonFile = join(dir, 'output');
    const history = '{"type":"result","result":"past"}\n';
    try {
      await writeFile(inputFile, '');
      await writeFile(jsonFile, history);
      await run(
        { tool: 'qwen', connector: 'qwen-io-attach', inputFile, jsonFile },
        async (session, events, request) => {
          await session.sendMessage('hello');
          await appendFile(
            jsonFile,
            '{"type":"control_request","request_id":"r","request":{"subtype":"can_use_tool"}}\n'
          );
          await session.reply((await request).requestId, 'reject');
          await appendFile(jsonFile, '{"type":"result","result":"ok"}\n');
          await session.waitForCompletion();
          assert.ok(!events.some((event) => event.text === 'past'));
          await session.detach();
        }
      );
      assert.ok((await readFile(jsonFile, 'utf8')).startsWith(history));
      assert.deepEqual(
        (await readFile(inputFile, 'utf8'))
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line)),
        [
          { type: 'submit', text: 'hello' },
          { type: 'confirmation_response', request_id: 'r', allowed: false },
        ]
      );
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  }
);

test(
  'Qwen owned terminal exchanges JSON over files and a dedicated descriptor',
  posix,
  async (t) => {
    try {
      await import('node-pty');
    } catch {
      t.skip('Native terminal dependency missing');
      return;
    }
    for (const jsonFd of [undefined, 3]) {
      await run(
        { tool: 'qwen', connector: 'qwen-io', jsonFd },
        async (session, events) => {
          assert.equal(session.sessionId, 's1');
          await session.sendMessage('remote input');
          await session.waitForCompletion();
          assert.equal(
            events.find(({ type }) => type === 'result').text,
            'remote input'
          );
        }
      );
    }
  }
);

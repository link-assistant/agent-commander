import { URL } from 'node:url';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import { listConnectors, probeConnector } from '../src/index.mjs';
import { connectorOutcome } from '../src/completion.mjs';
import { eventsFor } from '../src/connectors/native-events.mjs';
import { configure, launchArgs } from '../src/connectors/native-args.mjs';

test('each registered route has a reviewed contract and rejects mismatched transport before launch', async () => {
  const expected = await readFile(
    new URL('./fixtures/connector-contracts.txt', import.meta.url),
    'utf8'
  );
  const routes = listConnectors();
  const actual = routes
    .map(({ tool, id, protocol, transport, capabilities, ownership }) =>
      [
        tool,
        id,
        protocol,
        transport,
        ownership,
        capabilities.sort().join(','),
      ].join(' ')
    )
    .sort();
  for (const newline of ['\n', '\r\n']) {
    const fixture = expected.replace(/\r?\n/g, newline);
    assert.deepEqual(actual, fixture.trim().split(/\r?\n/));
  }
  for (const { tool, id } of routes) {
    const result = await probeConnector({
      tool,
      connector: id,
      transport: 'nonexistent',
      executable: 'must-not-run',
    });
    assert.equal(result.available, false, `${tool}/${id}`);
    assert.equal(result.code, 'unsupported', `${tool}/${id} ${result.message}`);
    for (const [status, expectedOutcome] of [
      ['cancelled', 'cancelled'],
      ['end_turn', 'completed'],
      ['interrupted', 'interrupted'],
      ['failed', 'failed'],
      ['no_work', 'no-work'],
      ['input_required', 'waiting'],
      ['unconfirmed', 'unknown'],
    ]) {
      assert.equal(connectorOutcome(tool, { status }), expectedOutcome);
    }
  }
});

test('native EOF retains main-turn failure across old and nested notifications', () => {
  const events = eventsFor({ tool: 'codex' }, () => {});
  for (const event of [
    { type: 'turn.started', turn_id: 'a' },
    { type: 'turn.failed', turn_id: 'a' },
    { type: 'turn.completed', turn_id: 'b' },
    { type: 'turn.completed', subagentId: 'c' },
  ]) {
    events.frame(event);
  }
  assert.equal(events.status().outcome, 'failed');
});
test('nested and stale turns cannot replace the parent session or its verdict', () => {
  const emitted = [];
  const events = eventsFor({ tool: 'codex' }, (event) => emitted.push(event));
  for (const event of [
    {
      type: 'turn.started',
      attemptId: 'current',
      turn_id: 'a',
      thread_id: 'parent',
    },
    {
      type: 'turn.started',
      subagentId: 'nested',
      turn_id: 'b',
      thread_id: 'child',
    },
    { type: 'turn.failed', subagentId: 'nested', turn_id: 'b' },
    { type: 'turn.completed', turn_id: 'a' },
    { type: 'turn.failed', attemptId: 'old', thread_id: 'old' },
    { type: 'error', parentSessionID: 'parent', message: 'child error' },
  ]) {
    events.frame(event);
  }
  assert.equal(events.status().outcome, 'completed');
  assert.equal(events.status().sessionId, 'parent');
  assert.equal(events.status().error, undefined);
  assert.ok(emitted.some((event) => event.native?.subagentId === 'nested'));
});

test('Codex CLI connectors verify installed flags for fresh and resumed turns', () => {
  for (const connector of ['print', 'pipe', 'file']) {
    for (const resume of [undefined, 'thread']) {
      const options = {
        tool: 'codex',
        connector,
        help: '',
        subHelp: '--json --effort --service-tier --reasoning-summary',
        resume,
        nativeCodexFlags: true,
        reasoningEffort: 'high',
        serviceTier: 'fast',
        reasoningSummary: 'auto',
      };
      configure(options);
      const args = launchArgs(options, 'json', 'hello', []);
      assert.equal(args.filter((a) => a === '--effort').length, 1);
      assert.throws(
        () => configure({ ...options, subHelp: '--json' }),
        /advertise/
      );
    }
  }
});
test('private input fails before launching an argv-only route', () => {
  for (const [tool, connector] of [
    ['claude', 'print'],
    ['claude', 'background'],
    ['agy', 'file'],
  ]) {
    assert.throws(
      () => configure({ tool, connector, privateInput: true }),
      /argv/
    );
  }
});

test(
  'every adapter contract preserves uncertain delivery without replay',
  { timeout: 15000 },
  async () => {
    const { registerConnector, connectAgent } =
      await import('../src/index.mjs');
    const routes = listConnectors();
    let tested = 0;
    for (const route of routes) {
      const connector = `replay-${route.id}`;
      let deliveries = 0;
      const unregister = registerConnector({
        id: connector,
        tools: [route.tool],
        ownership: route.ownership,
        capabilities: route.capabilities,
        protocol: route.protocol,
        transport: 'memory',
        open: () => ({
          send() {
            deliveries++;
            throw new Error('lost acknowledgement');
          },
          close() {},
        }),
      });
      try {
        const session = await connectAgent({ tool: route.tool, connector });
        const mode = route.capabilities.includes('prompt') ? 'prompt' : 'queue';
        try {
          await assert.rejects(
            session.sendMessage('synthetic', { mode }),
            /lost acknowledgement/
          );
          await assert.rejects(
            session.sendMessage('synthetic', { mode }),
            /closed/
          );
          assert.equal(deliveries, 1);
          tested++;
        } finally {
          await session.close();
        }
      } finally {
        unregister();
      }
    }
    assert.equal(tested, 77);
  }
);

test('OpenCode thinking is opt-in and requires native support', () => {
  const options = {
    tool: 'opencode',
    connector: 'pipe',
    help: '',
    subHelp: '--format',
    thinking: true,
  };
  assert.throws(() => configure(options), /--thinking/);
  options.subHelp += ' --thinking';
  assert.deepEqual(launchArgs(options, configure(options), '', []), [
    'run',
    '--format',
    'json',
    '--thinking',
  ]);
});

test('native reasoning stays separate from answers and tool payloads', () => {
  for (const [tool, record] of [
    [
      'opencode',
      { type: 'reasoning', part: { type: 'reasoning', text: 'Plan' } },
    ],
    [
      'codex',
      { type: 'item.completed', item: { type: 'reasoning', text: 'Plan' } },
    ],
    [
      'claude',
      {
        type: 'assistant',
        message: { content: [{ type: 'thinking', thinking: 'Plan' }] },
      },
    ],
    [
      'qwen',
      {
        type: 'stream_event',
        event: { delta: { type: 'thinking_delta', thinking: 'Plan' } },
      },
    ],
    [
      'pi',
      {
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_delta', delta: 'Plan' },
      },
    ],
  ]) {
    const emitted = [];
    const events = eventsFor({ tool }, (e) => emitted.push(e));
    events.frame(record);
    events.frame({ type: 'tool_result', output: record });
    assert.equal(emitted[0].type, 'reasoning', tool);
    assert.equal(emitted[0].text, 'Plan');
    assert.equal(emitted[0].native, record);
    assert.equal(emitted[1].type, 'tool');
  }
});

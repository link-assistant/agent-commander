import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { connectAgent } from '../src/connectors/session.mjs';
import { probeConnector } from '../src/connectors/registry.mjs';

const small = { timeout: 15000 };

async function fixture(handle, run) {
  const requests = [];
  let stream;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const bytes of req) {
      raw += bytes;
    }
    const { url, headers } = req;
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({ url, headers, body });
    if (url.endsWith('/event') || url.endsWith('/events')) {
      stream = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': connected\r\n\r\n');
      return;
    }
    const result = handle(url, body, res, requests);
    if (!res.headersSent) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  function emit(frame) {
    const wire = Buffer.from(`data: ${JSON.stringify(frame)}\r\n\r\n`);
    const split = wire.indexOf('🌵') + 2;
    stream.write(wire.subarray(0, split));
    stream.write(wire.subarray(split));
  }
  const seen = [];
  const options = {
    endpoint,
    timeoutMs: 5000,
    onEvent: (event) => seen.push(event),
  };
  try {
    await run({
      options,
      requests,
      emit,
      seen,
      breakStream: () => stream.end('data: {malformed}\n\n'),
    });
  } finally {
    stream?.end();
    server.closeAllConnections?.();
    server.close();
  }
}

function opencode(url, body) {
  if (url === '/global/health') {
    return { healthy: true, version: '1.19.5' };
  }
  if (url === '/api/info') {
    return { version: '2.6.7' };
  }
  if (url === '/api/session') {
    return { data: { id: 'session' } };
  }
  if (url.endsWith('/prompt')) {
    return { data: { id: 'msg' } };
  }
  if (url.endsWith('/message')) {
    return {
      info: { tokens: { input: 1 } },
      parts: [{ type: 'reasoning', text: 'Plan' }, ...body.parts],
    };
  }
  return { id: 'session' };
}

test(
  'OpenCode HTTP sync reuses a server session and credentials after disconnect',
  small,
  async () => {
    await fixture(opencode, async ({ options, requests, seen }) => {
      const config = {
        ...options,
        tool: 'opencode',
        connector: 'http',
        username: 'opencode',
        token: 'secret',
      };
      const session = await connectAgent(config);
      const { sessionId } = session;
      try {
        for (const text of ['hello', 'again']) {
          await session.sendMessage(text);
          const done = await session.waitForCompletion();
          assert.equal(done.sessionId, sessionId);
        }
      } finally {
        await session.detach();
      }
      const resumed = await connectAgent({ ...config, resume: sessionId });
      await resumed.detach();
      assert.equal(
        requests.filter((item) => item.url === '/session').length,
        1
      );
      assert.equal(
        requests.filter((item) => item.url.endsWith('/message')).length,
        2
      );
      assert.ok(
        requests.every(
          ({ headers }) =>
            headers.authorization ===
            `Basic ${Buffer.from('opencode:secret').toString('base64')}`
        )
      );
      assert.equal(
        seen.filter((e) => e.type === 'reasoning' && e.text === 'Plan').length,
        2
      );
      assert.deepEqual(
        seen
          .filter((event) => event.type === 'result')
          .map((event) => event.text),
        ['hello', 'again']
      );
    });
  }
);

test(
  'OpenCode async prompts filter sessions, deny permissions and abort before idle',
  small,
  async () => {
    await fixture(opencode, async ({ options, emit, requests, seen }) => {
      const session = await connectAgent({
        ...options,
        tool: 'opencode',
        connector: 'http-async',
      });
      try {
        const receipt = await session.sendMessage('hi');
        assert.equal(receipt.status, 'accepted');
        assert.ok(requests.some((item) => item.url.endsWith('/prompt_async')));
        const properties = { sessionID: 'session' };
        emit({ type: 'session.idle', properties: { sessionID: 'other' } });
        emit({
          type: 'message.part.delta',
          properties: { ...properties, delta: '🌵' },
        });
        emit({
          type: 'permission.asked',
          properties: { ...properties, id: 'request' },
        });
        emit({ type: 'session.idle', properties });
        await session.waitForCompletion();
        assert.equal(seen.find((event) => event.type === 'partial').text, '🌵');
        assert.equal(
          seen.filter((event) => event.type === 'complete').length,
          1
        );
        await session.reply('request', 'reject');
        assert.deepEqual(requests.at(-1).body, { reply: 'reject' });
        await session.interrupt();
        assert.equal(requests.at(-1).url, '/session/session/abort');
      } finally {
        await session.close();
      }
    });
  }
);

test(
  'OpenCode async idle preserves failure, interruption and final assistant text',
  small,
  async () => {
    await fixture(opencode, async ({ options, emit, seen }) => {
      const session = await connectAgent({
        ...options,
        tool: 'opencode',
        connector: 'http-async',
      });
      const update = (type, data) =>
        emit({ type, properties: { sessionID: 'session', ...data } });
      try {
        await session.sendMessage('first');
        const error = {
          name: 'ProviderAuthError',
          data: { message: 'denied' },
        };
        update('session.error', { error });
        update('session.idle');
        assert.equal((await session.waitForCompletion()).status, 'failed');

        await session.sendMessage('second');
        const info = { id: 'a', role: 'assistant' };
        update('message.updated', {
          info: { ...info, error: { name: 'MessageAbortedError' } },
        });
        update('session.idle');
        assert.equal((await session.waitForCompletion()).status, 'interrupted');

        await session.sendMessage('third');
        update('message.updated', { info: { id: 'u', role: 'user' } });
        const part = { id: 'p', messageID: 'u', type: 'text', text: 'third' };
        update('message.part.updated', { part });
        update('message.updated', { info });
        update('message.part.updated', {
          part: { id: 'r', messageID: 'a', type: 'reasoning', text: 'Plan' },
        });
        update('message.part.delta', { partID: 'r', delta: '!' });
        update('message.part.updated', {
          part: { id: 'r', messageID: 'a', type: 'reasoning', text: 'Plan!' },
        });
        for (const text of ['an', 'answer']) {
          update('message.part.updated', {
            part: { ...part, id: 'q', messageID: 'a', text },
          });
        }
        update('session.idle');
        assert.equal((await session.waitForCompletion()).status, 'idle');
        const results = seen.filter((event) => event.type === 'result');
        assert.deepEqual(
          results.map((event) => event.text),
          ['answer']
        );
        assert.deepEqual(
          seen.filter((e) => e.type === 'reasoning').map((e) => e.text),
          ['!', 'Plan!']
        );
        assert.ok(!seen.some((e) => e.type === 'partial' && e.text === '!'));
        assert.equal(results[0].turnId, 'a');
        assert.equal(results[0].native.type, 'message.part.updated');
      } finally {
        await session.close();
      }
    });
  }
);

test(
  'OpenCode v2 distinguishes steering and follow-ups and retains terminal events',
  small,
  async () => {
    await fixture(opencode, async ({ options, requests, emit, seen }) => {
      const session = await connectAgent({
        ...options,
        tool: 'opencode',
        connector: 'http-v2',
      });
      try {
        await session.sendMessage('one');
        await session.sendMessage('adjust', { mode: 'steer' });
        await session.sendMessage('two', { mode: 'queue' });
        assert.deepEqual(
          requests
            .filter((item) => item.url.endsWith('/prompt'))
            .map((item) => item.body.delivery),
          ['queue', 'steer', 'queue']
        );
        const data = { sessionID: 'session' };
        for (const { body } of requests.filter((item) =>
          item.url.endsWith('/prompt')
        )) {
          emit({
            type: 'session.inbox.delivered',
            data: { ...data, inboxID: body.id },
          });
        }
        emit({
          type: 'session.reasoning.ended',
          data: { ...data, text: 'Plan' },
        });
        emit({
          type: 'session.text.ended',
          data: { ...data, text: 'success' },
        });
        emit({ type: 'session.execution.succeeded', data });
        assert.equal((await session.waitForCompletion()).status, 'succeeded');
        assert.equal(seen.find((e) => e.type === 'reasoning').text, 'Plan');
        assert.equal(
          seen.find((item) => item.type === 'result').text,
          'success'
        );
      } finally {
        await session.close();
      }
    });
  }
);

function bridge(url, body, res, requests) {
  if (url === '/capabilities') {
    return {
      features: [
        'session_events',
        'session_prompt',
        'session_create',
        'session_scope_override',
        'session_cancel',
        'session_permission_vote',
        'session_resume',
        'session_mid_turn_message_mutation',
      ],
    };
  }
  if (url.endsWith('/prompt')) {
    res.statusCode = 202;
    return {
      promptId: `p${requests.filter((item) => item.url.endsWith('/prompt')).length}`,
    };
  }
  if (url.endsWith('/mid-turn-message')) {
    return { accepted: true, messageId: body.messageId };
  }
  return { sessionId: 'session', attached: false };
}

test(
  'Qwen tracks admitted prompt IDs, rejects vote and cancels only active work',
  small,
  async () => {
    await fixture(bridge, async ({ options, emit, requests, seen }) => {
      const config = { ...options, tool: 'qwen', connector: 'http' };
      const session = await connectAgent(config);
      try {
        await session.sendMessage('first');
        const receipt = await session.sendMessage('second', { mode: 'queue' });
        assert.equal(receipt.turnId, 'p2');
        assert.equal(receipt.status, 'queued');
        await session.sendMessage('steer', { mode: 'steer' });
        assert.equal(requests.at(-1).body.message, 'steer');
        emit({ type: 'turn_complete', data: { promptId: 'foreign' } });
        emit({
          type: 'session_update',
          data: {
            sessionId: 'session',
            update: {
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: 'Plan' },
            },
          },
        });
        emit({
          type: 'session_update',
          data: {
            sessionId: 'session',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '🌵' },
            },
          },
        });
        emit({ type: 'permission_request', data: { requestId: 'permit' } });
        await session.interrupt();
        emit({
          type: 'turn_complete',
          data: { promptId: 'p1', stopReason: 'cancelled' },
        });
        emit({
          type: 'turn_complete',
          data: { promptId: 'p2', stopReason: 'end_turn' },
        });
        const done = await session.waitForCompletion();
        assert.equal(done.turnId, 'p2');
        assert.equal(seen.find((e) => e.type === 'reasoning').text, 'Plan');
        assert.equal(seen.find((item) => item.type === 'partial').text, '🌵');
        assert.equal(
          seen.filter((event) => event.type === 'complete').length,
          2
        );
        await session.reply('permit', 'reject');
        assert.deepEqual(requests.at(-1).body, {
          outcome: { outcome: 'cancelled' },
        });
      } finally {
        await session.detach();
      }
      const resumed = await connectAgent({ ...config, resume: 'session' });
      await resumed.detach();
      assert.ok(
        requests.some((item) => item.url === '/session/session/resume')
      );
      assert.equal(
        requests.filter((item) => item.url.endsWith('/prompt')).length,
        2
      );
    });
  }
);

test(
  'Qwen fails closed against old bridges and invalid SSE',
  small,
  async () => {
    await fixture(
      () => ({ features: [] }),
      async ({ options, requests }) => {
        const report = await probeConnector({
          ...options,
          tool: 'qwen',
          connector: 'http',
        });
        assert.equal(report.code, 'unsupported');
        assert.equal(requests.length, 1);
      }
    );
    await fixture(bridge, async ({ options, breakStream }) => {
      const session = await connectAgent({
        ...options,
        tool: 'qwen',
        connector: 'http',
      });
      try {
        await session.sendMessage('first');
        breakStream();
        await assert.rejects(session.waitForCompletion(), { code: 'protocol' });
      } finally {
        await session.detach();
      }
    });
  }
);

test(
  'A2A pins the requested endpoint and carries context across streams',
  small,
  async () => {
    await fixture(
      (url, body, res) => {
        if (url.endsWith('agent-card.json')) {
          return {
            protocolVersion: '0.3.0',
            capabilities: { streaming: true },
            url: 'https://ignored.invalid/',
          };
        }
        const result = {
          kind: 'message',
          contextId: 'ctx',
          parts: [{ kind: 'text', text: 'yes' }],
        };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          `data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result })}\n\n`
        );
      },
      async ({ options, requests }) => {
        const session = await connectAgent({
          ...options,
          tool: 'gemini',
          connector: 'a2a',
        });
        try {
          for (const text of ['first', 'again']) {
            await session.sendMessage(text);
            await session.waitForCompletion();
          }
          assert.equal(requests.at(-1).body.params.message.contextId, 'ctx');
        } finally {
          await session.detach();
        }
      }
    );
  }
);

test(
  'HTTP probe never follows a redirect or leaks bearer credentials',
  small,
  async () => {
    await fixture(
      (url, body, res) => {
        res.writeHead(302, { location: '/trap' });
        res.end('Bearer sample-secret');
      },
      async ({ options, requests }) => {
        const report = await probeConnector({
          ...options,
          tool: 'agent',
          connector: 'http',
          token: 'sample-secret',
        });
        assert.equal(report.available, false);
        assert.equal(requests.length, 1);
        assert.doesNotMatch(report.message, /sample-secret/);
      }
    );
  }
);

test(
  'OpenCode SDK does not replay a prompt if the response is lost',
  small,
  async () => {
    await fixture(
      (url, body, res) => {
        if (url.endsWith('/message')) {
          res.destroy();
          return;
        }
        return opencode(url, body);
      },
      async ({ options, requests }) => {
        const sdk = process.env.OPENCODE_SDK_CLIENT
          ? await import(process.env.OPENCODE_SDK_CLIENT)
          : {
              createOpencodeClient({ baseUrl, fetch }) {
                return {
                  session: {
                    create: () => ({ data: { id: 'session' } }),
                    prompt: (body) =>
                      fetch(
                        new globalThis.Request(
                          `${baseUrl}/session/session/message`,
                          { method: 'POST', body: JSON.stringify(body) }
                        )
                      ),
                  },
                };
              },
            };
        const session = await connectAgent({
          ...options,
          tool: 'opencode',
          connector: 'sdk',
          sdk,
        });
        try {
          await session.sendMessage('hi');
          await assert.rejects(session.waitForCompletion());
          assert.equal(
            requests.filter((item) => item.url.endsWith('/message')).length,
            1
          );
        } finally {
          await session.close();
        }
      }
    );
  }
);

test(
  'Gemini A2A resumes a paused task with a negative permission decision',
  small,
  async () => {
    await fixture(
      (url, body, res, requests) => {
        if (url.endsWith('agent-card.json')) {
          return {
            protocolVersion: '0.3.0',
            capabilities: { streaming: true },
          };
        }
        const status =
          requests.length === 2
            ? {
                state: 'input-required',
                message: {
                  parts: [
                    {
                      kind: 'data',
                      data: {
                        status: 'awaiting_approval',
                        request: { callId: 'tool' },
                      },
                    },
                  ],
                },
              }
            : { state: 'completed' };
        return {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            kind: 'status-update',
            taskId: 'task',
            contextId: 'context',
            status,
          },
        };
      },
      async ({ options, requests, seen }) => {
        const session = await connectAgent({
          ...options,
          tool: 'gemini',
          connector: 'a2a',
        });
        try {
          await session.sendMessage('question');
          const request = seen.find((event) => event.type === 'request');
          assert.equal(request.requestId, 'tool');
          await session.reply(request.requestId, 'reject');
          const message = requests.at(-1).body.params.message;
          assert.equal(message.taskId, 'task');
          assert.deepEqual(message.parts, [
            { kind: 'data', data: { callId: 'tool', outcome: 'cancel' } },
          ]);
          assert.equal(
            (await session.waitForCompletion()).sessionId,
            'context'
          );
        } finally {
          await session.detach();
        }
      }
    );
  }
);

test(
  'Gemini final state change ends a turn and preserves the task across reconnect',
  small,
  async () => {
    await fixture(
      (url, body) => {
        if (url.endsWith('agent-card.json')) {
          return {
            protocolVersion: '0.3.0',
            capabilities: { streaming: true },
          };
        }
        return {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            kind: 'status-update',
            taskId: 'task',
            contextId: 'ctx',
            final: true,
            status: { state: 'input-required' },
            metadata: {
              coderAgent: { kind: 'state-change' },
              usageMetadata: { totalTokenCount: 3 },
            },
          },
        };
      },
      async ({ options, requests, seen }) => {
        const config = { ...options, tool: 'gemini', connector: 'a2a' };
        const session = await connectAgent(config);
        try {
          for (const text of ['first', 'second']) {
            await session.sendMessage(text);
            assert(!seen.some((e) => e.type === 'request'));
            const done = await session.waitForCompletion();
            assert.equal(done.turnId, 'task');
            assert.equal(done.status, 'completed');
          }
          assert(seen.some((e) => e.usage?.totalTokenCount === 3));
          assert.equal(requests.at(-1).body.params.message.taskId, 'task');
        } finally {
          await session.detach();
        }
        const next = await connectAgent({
          ...config,
          resume: session.sessionId,
          taskId: 'task',
        });
        try {
          await next.sendMessage('third');
          assert.equal(requests.at(-1).body.params.message.taskId, 'task');
        } finally {
          await next.detach();
        }
      }
    );
  }
);

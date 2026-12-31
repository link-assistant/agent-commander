import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { connectAgent } from '../src/connectors/session.mjs';
import { probeConnector } from '../src/connectors/registry.mjs';
import { makePeer } from '../../experiments/connectors/rpc-peer.mjs';

const executable = fileURLToPath(
  new globalThis.URL(
    '../../experiments/connectors/rpc-peer.mjs',
    import.meta.url
  )
);
// The mock stdio executable uses a POSIX shebang. The WebSocket tests also
// exercise RPC framing and the Codex protocol on Windows.
const posix = { skip: process.platform === 'win32', timeout: 20000 };
const options = (connector, tool = 'codex', scenario = '') => ({
  tool,
  connector,
  executable,
  timeoutMs: 5000,
  extraEnv: { RPC_SCENARIO: scenario },
});

async function withSession(input, run) {
  const events = [];
  const request = Promise.withResolvers();
  const session = await connectAgent({
    ...input,
    onEvent: (event) => {
      events.push(event);
      if (event.type === 'request') {
        request.resolve(event);
      }
    },
  });
  try {
    await run(session, events, request.promise);
  } finally {
    await session.close();
  }
}

async function twoTurns(session, events) {
  const sessionId = session.sessionId;
  assert.equal(session.info.server, 'mock/0.180.0');
  for (const text of ['Café ☃️', 'Second message']) {
    const ack = await session.sendMessage(text);
    assert.equal(ack.status, 'accepted');
    const done = await session.waitForCompletion();
    assert.equal(done.status, 'completed');
    assert.equal(done.turnId, ack.turnId);
    assert.equal(session.sessionId, sessionId);
    assert.ok(events.some((e) => e.type === 'reasoning' && e.text === 'Plan'));
    assert.ok(events.some((e) => e.type === 'partial' && e.text === text));
    assert.ok(events.some((e) => e.type === 'result' && e.text === text));
  }
  assert.equal(events.filter((e) => e.type === 'complete').length, 2);
}

test(
  'Codex App Server separates prompt, steering, server queue, interruption and denial',
  posix,
  async () => {
    await withSession(
      { ...options('app-server'), readOnly: true },
      async (session, events, requested) => {
        await twoTurns(session, events);
        const { turnId } = await session.sendMessage('hold');
        await assert.rejects(
          session.sendMessage('stale', { mode: 'steer', turnId: 'wrong' }),
          /active turn/
        );
        const steer = await session.sendMessage('adjust', {
          mode: 'steer',
          turnId,
        });
        assert.equal(steer.turnId, turnId);
        const queued = await session.sendMessage('later', { mode: 'queue' });
        assert.equal(queued.status, 'queued');
        assert.equal(queued.queueId, 'follow-up');
        await session.interrupt();
        assert.equal((await session.waitForCompletion()).status, 'interrupted');
        await session.sendMessage('ask');
        const request = await requested;
        assert.equal(request.requestId, 17);
        await session.reply(request.requestId, 'reject');
        await assert.rejects(
          session.reply(17, 'reject'),
          /Unknown server request/
        );
        await session.waitForCompletion();
      }
    );
  }
);

test(
  'Codex queue supports a saved thread without introducing a turn',
  posix,
  async () => {
    await withSession(
      { ...options('queue'), resume: 'old-thread' },
      async (session) => {
        assert.equal((await session.sendMessage('later')).status, 'queued');
        assert.equal((await session.waitForCompletion()).status, 'queued');
      }
    );
  }
);

test(
  'RPC negotiation rejects unsupported queue, sandbox mismatch, malformed input, auth and EOF',
  posix,
  async () => {
    const input = (scenario, overrides) => ({
      ...options('app-server', 'codex', scenario),
      ...overrides,
    });
    for (const [scenario, code, overrides] of [
      ['old', 'unsupported', { required: ['queue'] }],
      ['unsafe', 'unsupported', { readOnly: true }],
      ['malformed', 'protocol'],
      ['eof', 'disconnected'],
      ['auth', 'auth'],
      ['stall', 'timeout', { timeoutMs: 500 }],
    ]) {
      await assert.rejects(connectAgent(input(scenario, overrides)), { code });
    }
  }
);

test(
  'Pi matches out-of-order commands, replies to extension UI and waits for agent_settled',
  posix,
  async () => {
    await withSession(
      options('rpc', 'pi'),
      async (session, events, requested) => {
        assert.equal(session.sessionId, 'pi-session');
        await session.sendMessage('hold');
        const [steer, follow] = await Promise.all([
          session.sendMessage('adjust', { mode: 'steer' }),
          session.sendMessage('when done', { mode: 'queue' }),
        ]);
        assert.equal(steer.status, 'queued');
        assert.equal(follow.status, 'queued');
        assert.notEqual(steer.requestId, follow.requestId);
        assert.equal(
          (await session.waitForCompletion()).native.type,
          'agent_settled'
        );
        assert.equal(events.filter((e) => e.type === 'complete').length, 1);
        assert.ok(events.some((e) => e.usage?.output === 2));
        await session.sendMessage('ask');
        await session.reply((await requested).requestId, 'reject');
        await session.waitForCompletion();
        await session.sendMessage('handled');
        assert.equal((await session.waitForCompletion()).status, 'handled');
        await session.sendMessage('hold');
        await session.interrupt();
        assert.equal((await session.waitForCompletion()).status, 'interrupted');
      }
    );
  }
);

test(
  'ACP applies negotiated resume, legacy Gemini flags, and interrupt during approval',
  posix,
  async () => {
    const legacy = options('acp', 'gemini', 'old');
    await assert.rejects(
      connectAgent({ ...legacy, resume: 'missing' }),
      /loadSession/
    );
    await withSession(legacy, async (session, events) => {
      assert.ok(!session.info.capabilities.includes('resume'));
      await session.sendMessage('hello');
      assert.equal((await session.waitForCompletion()).status, 'end_turn');
      assert.ok(
        events.some((e) => e.type === 'reasoning' && e.text === 'Plan')
      );
    });
    let request;
    const requested = new Promise((resolve) => {
      request = resolve;
    });
    const session = await connectAgent({
      ...options('acp', 'qwen'),
      resume: 'loaded',
      onEvent: (event) => {
        if (event.type === 'request') {
          request(event);
        }
      },
    });
    try {
      assert.equal(session.sessionId, 'loaded');
      const receipt = await session.sendMessage('ask');
      assert.equal(receipt.status, 'unconfirmed');
      // The mock uses identical client and server request IDs.
      assert.equal((await requested).requestId, receipt.requestId);
      await session.interrupt();
      assert.equal((await session.waitForCompletion()).status, 'interrupted');
    } finally {
      await session.close();
    }
  }
);

test(
  'Codex MCP calls codex then codex-reply with the returned thread ID',
  posix,
  async () => {
    await withSession(options('mcp'), async (session, events) => {
      for (const text of ['first', 'second']) {
        await session.sendMessage(text);
        assert.equal((await session.waitForCompletion()).status, 'completed');
        assert.equal(session.sessionId, 'mock-thread');
        assert.ok(events.some((e) => e.type === 'result' && e.text === text));
      }
    });
  }
);

async function serve(unix, handle) {
  const directory = await mkdtemp(join(tmpdir(), 'rpc-test-'));
  const server = createServer();
  const websocket = new WebSocketServer({ server });
  const socket = join(directory, 'rpc.sock');
  websocket.on('connection', handle);
  if (unix) {
    server.listen(socket);
  } else {
    server.listen(0, '127.0.0.1');
  }
  await once(server, 'listening');
  return {
    options: {
      tool: 'codex',
      connector: unix ? 'app-server-unix' : 'app-server-ws',
      endpoint: unix ? socket : `ws://127.0.0.1:${server.address().port}`,
      timeoutMs: 4000,
      tokenEnv: 'MOCK_RPC_TOKEN',
      extraEnv: { MOCK_RPC_TOKEN: 'test-only' },
    },
    async close() {
      for (const client of websocket.clients) {
        client.terminate();
      }
      websocket.close();
      await new Promise((resolve) => server.close(resolve));
      await rm(directory, { recursive: true, force: true });
    },
  };
}

for (const unix of [false, true]) {
  test(
    `Codex ${unix ? 'Unix' : 'WebSocket'} authenticated reconnect, no replay or server shutdown`,
    { skip: unix && process.platform === 'win32', timeout: 15000 },
    async () => {
      let prompts = 0;
      const service = await serve(unix, (socket, req) => {
        assert.equal(req.headers.authorization, 'Bearer test-only');
        const peer = makePeer((frame) => socket.send(JSON.stringify(frame)));
        socket.on('message', (chunk) => {
          const frame = JSON.parse(chunk.toString());
          if (frame.method === 'turn/start') {
            prompts++;
          }
          peer(frame);
        });
      });
      try {
        assert.equal((await probeConnector(service.options)).available, true);
        await withSession(service.options, async (session, events) => {
          await twoTurns(session, events);
          await session.detach();
        });
        await withSession(
          { ...service.options, resume: 'mock-thread' },
          async (session) => {
            assert.equal(session.sessionId, 'mock-thread');
            assert.equal(prompts, 2);
          }
        );
      } finally {
        await service.close();
      }
    }
  );
}

test(
  'Claude MCP restricts tool choice and reports SendMessage acceptance separately',
  posix,
  async () => {
    const input = options('mcp', 'claude');
    await assert.rejects(
      connectAgent({ ...input, mcpTool: 'Bash' }),
      /Choose Agent/
    );
    await assert.rejects(
      connectAgent({ ...input, mcpTool: 'SendMessage' }),
      /explicit recipient/
    );
    await assert.rejects(
      connectAgent({ ...input, readOnly: true }),
      /cannot enforce/
    );
    await withSession(input, async (session) => {
      await session.sendMessage('first');
      assert.equal((await session.waitForCompletion()).status, 'completed');
      assert.equal(session.sessionId, 'agent-1');
      await session.sendMessage('follow');
      assert.equal((await session.waitForCompletion()).status, 'accepted');
    });
  }
);

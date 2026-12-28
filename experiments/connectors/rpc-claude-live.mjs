// Claude MCP Agent routing with an isolated Claude home and a local
// Anthropic Messages fixture. Never ask a model to execute tools.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectAgent } from '../../js/src/connectors/session.mjs';

const home = await mkdtemp(join(tmpdir(), 'ac-claude-'));
const model = createServer(async (req, res) => {
  if (req.method !== 'POST' || !req.url.startsWith('/v1/messages')) {
    res.writeHead(404).end();
    return;
  }
  let body = '';
  for await (const chunk of req) {
    body += chunk;
  }
  const { messages, model, stream } = JSON.parse(body);
  console.log(
    'Provider request',
    model,
    stream,
    JSON.stringify(messages).includes('Test agent')
  );
  const message = {
    id: 'msg_fixture',
    type: 'message',
    role: 'assistant',
    content: [],
    model,
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 2 },
  };
  if (!stream) {
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        ...message,
        content: [{ type: 'text', text: 'Fixture reply.' }],
        stop_reason: 'end_turn',
      })
    );
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const frame of [
    { type: 'message_start', message },
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'Fixture reply.' },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 2 },
    },
    { type: 'message_stop' },
  ]) {
    res.write(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`);
  }
  res.end();
});

try {
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    CLAUDE_CONFIG_DIR: home,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    ANTHROPIC_API_KEY: 'test-only',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.address().port}`,
  };
  const events = [];
  const client = await connectAgent({
    tool: 'claude',
    connector: 'mcp',
    workingDirectory: home,
    env,
    timeoutMs: 15000,
    onEvent: (event) => events.push(event),
  });
  try {
    await client.sendMessage('Test agent. Reply briefly.');
    const turn = await client.waitForCompletion();
    assert.equal(turn.status, 'completed');
    assert.ok(
      events.some((e) => e.type === 'result' && e.text === 'Fixture reply.')
    );
    assert.ok(client.sessionId);
    await client.sendMessage('Test agent. Follow-up request.');
    assert.equal((await client.waitForCompletion()).status, 'accepted');
    console.log(
      'Claude',
      client.info.version,
      'MCP Agent and SendMessage passed'
    );
  } finally {
    await client.close();
  }
} finally {
  model.closeAllConnections();
  model.close();
  await rm(home, { recursive: true, force: true });
}

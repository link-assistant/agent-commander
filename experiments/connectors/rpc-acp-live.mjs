// Opt-in ACP smoke check with isolated config and a loopback-only provider.
// node experiments/connectors/rpc-acp-live.mjs qwen|opencode|gemini
import { launch } from './gemini-a2a.mjs';
import { probeConnector } from '../../js/src/connectors/registry.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answer } from './rpc-provider.mjs';
import { connectAgent } from '../../js/src/connectors/session.mjs';

const tool = process.argv[2];
assert.ok(['opencode', 'gemini', 'qwen'].includes(tool));
const home = await mkdtemp(join(tmpdir(), 'acp-test-'));
const calls = [];
let a2a;
const fixture = createServer(async (req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(404).end();
    return;
  }
  let body = '';
  for await (const chunk of req) {
    body += chunk;
  }
  const input = JSON.parse(body);
  calls.push(input.messages ?? input.contents);
  if (req.url.endsWith('/chat/completions')) {
    if (input.stream) {
      answer(res);
    } else {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          id: 'chatcmpl-1',
          created: 1,
          model: 'echo',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'Fixture reply.' },
              finish_reason: 'stop',
            },
          ],
        })
      );
    }
    return;
  }
  if (
    req.url.includes('GenerateContent') ||
    req.url.includes('generateContent')
  ) {
    const result = {
      candidates: [
        {
          index: 0,
          content: { role: 'model', parts: [{ text: 'Fixture reply.' }] },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: {
        promptTokenCount: 1,
        candidatesTokenCount: 2,
        totalTokenCount: 3,
      },
    };
    if (req.url.includes('streamGenerateContent')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify(result)}\n\n`);
    } else {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(result));
    }
    return;
  }
  res.writeHead(404).end();
});
try {
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const base = `http://127.0.0.1:${fixture.address().port}`;
  const baseURL = `${base}/v1`;
  const models = join(home, 'models.json');
  await writeFile(
    models,
    JSON.stringify({
      opencode: { id: 'opencode', name: 'opencode', env: [], models: {} },
    })
  );
  const config = JSON.stringify({
    model: 'fixture/echo',
    small_model: 'fixture/echo',
    enabled_providers: ['fixture'],
    provider: {
      fixture: {
        npm: '@ai-sdk/openai-compatible',
        name: 'fixture',
        options: { baseURL, apiKey: 'test' },
        models: { echo: { name: 'echo' } },
      },
    },
  });
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: 'localhost,127.0.0.1',
    MODELS_DEV_API_JSON: models,
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_CONFIG_CONTENT: config,
    OPENAI_API_KEY: 'test',
    OPENAI_BASE_URL: baseURL,
    OPENAI_MODEL: 'echo',
    QWEN_AUTH_TYPE: 'openai',
    GEMINI_API_KEY: 'test',
    GOOGLE_GEMINI_BASE_URL: base,
    NODE_OPTIONS: '--max-old-space-size=384',
  };
  if (tool === 'gemini' && process.env.A2A_ENTRY) {
    a2a = await launch(home, env);
  }
  const events = [];
  const options = {
    tool,
    connector: 'acp',
    ...a2a?.options,
    workingDirectory: home,
    env,
    timeoutMs: 20000,
    onEvent(event) {
      if (process.env.TRACE_A2A)
        console.log(event.type, event.status, event.native?.result?.kind);
      events.push(event);
    },
  };
  const session = await connectAgent(options);
  try {
    console.log(tool, session.info.version, 'connected');
    for (const prompt of ['Initial request.', 'Second request.']) {
      await session.sendMessage(prompt);
      const turn = await session.waitForCompletion();
      assert.equal(turn.status, a2a ? 'completed' : 'end_turn');
    }
    assert.ok(
      calls.some(
        (messages) =>
          messages &&
          JSON.stringify(messages).includes('Initial request.') &&
          JSON.stringify(messages).includes('Second request.')
      ),
      'Missing provider history'
    );
    assert.ok(
      events.some(
        (e) => e.type === 'partial' && e.text?.includes('Fixture reply.')
      ),
      'Missing streamed reply'
    );
    console.log(tool, 'two prompts in one history and partial text passed');
  } finally {
    await session.close();
  }
  if (a2a) assert.ok((await probeConnector(options)).available);
  if (session.info.capabilities.includes('resume')) {
    const restored = await connectAgent({
      ...options,
      resume: session.sessionId,
      taskId: a2a
        ? events.find((event) => event.type === 'complete').turnId
        : undefined,
    });
    try {
      assert.equal(restored.sessionId, session.sessionId);
      if (a2a) {
        await restored.sendMessage('Third request.');
        assert.equal((await restored.waitForCompletion()).status, 'completed');
        assert(
          calls.some((messages) =>
            ['Initial', 'Second', 'Third'].every((word) =>
              JSON.stringify(messages)?.includes(word + ' request.')
            )
          )
        );
      }
    } finally {
      await restored.close();
    }
    console.log(tool, 'resume passed');
  }
} finally {
  await a2a?.close();
  fixture.closeAllConnections();
  fixture.close();
  await rm(home, { recursive: true, force: true, maxRetries: 2 });
}

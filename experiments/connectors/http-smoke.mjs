// Opt-in smoke check. Launch an isolated loopback server and resume a fresh
// session against a local model fixture without using saved credentials.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectAgent } from '../../js/src/connectors/session.mjs';
import { probeConnector } from '../../js/src/connectors/registry.mjs';

const tool = process.argv[2];
assert.ok(['opencode', 'agent', 'qwen'].includes(tool));
const directory = await mkdtemp(join(tmpdir(), 'http-smoke-'));
const socket = createServer();
socket.listen(0, '127.0.0.1');
await once(socket, 'listening');
const { port } = socket.address();
await new Promise((resolve) => socket.close(resolve));
const endpoint = `http://127.0.0.1:${port}`;
const token = randomUUID();
const connector = tool === 'opencode' ? 'http-v2' : 'http';
const username = tool === 'opencode' ? 'opencode' : undefined;
const options = {
  tool,
  connector,
  token,
  username,
  endpoint,
  timeoutMs: 15000,
};
const calls = [];
let gate;
const modelServer = createHttpServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
  }
  if (!req.url.endsWith('/chat/completions')) {
    res.writeHead(404).end();
    return;
  }
  calls.push(JSON.parse(body).messages);
  if (gate && JSON.stringify(calls.at(-1).at(-1)).includes(gate.prompt)) {
    gate.seen.resolve();
    await gate.release.promise;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const choice of [
    {
      delta: { role: 'assistant', content: 'Fixture reply.' },
      finish_reason: null,
    },
    { delta: {}, finish_reason: 'stop' },
  ]) {
    const frame = {
      id: 'chatcmpl-fixture',
      created: 1,
      model: 'local',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, ...choice }],
    };
    res.write(`data: ${JSON.stringify(frame)}\n\n`);
  }
  res.end('data: [DONE]\n\n');
});
modelServer.listen(0, '127.0.0.1');
await once(modelServer, 'listening');
const baseURL = `http://127.0.0.1:${modelServer.address().port}/v1`;
const model = 'loopback/local';
const config = JSON.stringify({
  model,
  small_model: model,
  enabled_providers: ['loopback'],
  provider: {
    loopback: {
      npm: '@ai-sdk/openai-compatible',
      name: 'loopback',
      options: { baseURL, apiKey: 'test' },
      models: { local: { name: 'local' } },
    },
  },
});

if (tool !== 'qwen') {
  options.model = model;
}
const replies = [];
options.onEvent = (e) => {
  if (e.text === 'Fixture reply.') {
    replies.push(e.type);
  }
  if (e.type === 'error' || process.env.TRACE_HTTP_SMOKE) {
    console.log(
      e.type,
      e.native?.type,
      e.status,
      e.message,
      e.text,
      JSON.stringify(e.native?.data)?.slice(0, 340)
    );
  }
};
const models = join(directory, 'models.json');
await writeFile(
  models,
  JSON.stringify({
    opencode: { id: 'opencode', name: 'opencode', env: [], models: {} },
  })
);
const env = {
  MODELS_DEV_API_JSON: models,
  HTTP_PROXY: 'http://127.0.0.1:1',
  HTTPS_PROXY: 'http://127.0.0.1:1',
  NO_PROXY: 'localhost,127.0.0.1',
  OPENCODE_CONFIG_CONTENT: config,
  LINK_ASSISTANT_AGENT_CONFIG_CONTENT: config,
  LINK_ASSISTANT_AGENT_DISABLE_AUTOUPDATE: 'true',
  LINK_ASSISTANT_AGENT_READ_ONLY: 'true',
  OPENAI_API_KEY: 'test',
  OPENAI_BASE_URL: baseURL,
  OPENAI_MODEL: 'local',
  QWEN_AUTH_TYPE: 'openai',

  PATH: process.env.PATH,
  HOME: directory,
  PORT: String(port),
  AGENT_SOURCE_DIR: process.env.AGENT_SOURCE_DIR,
  [{
    agent: 'AGENT_SERVER_TOKEN',
    opencode: 'OPENCODE_SERVER_PASSWORD',
    qwen: 'QWEN_SERVER_TOKEN',
  }[tool]]: token,
  OPENCODE_DISABLE_MODELS_FETCH: '1',
  OPENCODE_DISABLE_AUTOUPDATE: '1',
  NODE_OPTIONS: '--max-old-space-size=288',
};
const program =
  tool === 'agent'
    ? 'bun'
    : tool === 'opencode'
      ? (process.env.OPENCODE_BIN ?? tool)
      : tool;
const args =
  tool === 'agent'
    ? [
        '--no-install',
        fileURLToPath(
          new URL(
            '../../examples/connectors/http-agent-server.mjs',
            import.meta.url
          )
        ),
      ]
    : [
        'serve',
        '--hostname',
        '127.0.0.1',
        '--port',
        String(port),
        ...(tool === 'qwen'
          ? ['--http-bridge', '--no-web', '--max-sessions', '1']
          : []),
      ];
const group = process.platform !== 'win32';
const child = spawn(program, args, {
  env,
  cwd: directory,
  stdio: ['ignore', 'pipe', 'pipe'],
  detached: group,
});
const exit = once(child, 'exit');
let diagnostics = '';
for (const output of [child.stdout, child.stderr]) {
  output.on('data', (chunk) => {
    diagnostics = (diagnostics + chunk).slice(-1000);
  });
}
try {
  let info;
  for (let i = 0; i < 60; i++) {
    if (child.exitCode !== null) {
      break;
    }
    await sleep(200);
    info = await probeConnector(options);
    if (
      info.available ||
      (info.code !== 'unreachable' && !info.message?.includes('HTTP 503'))
    ) {
      break;
    }
  }
  if (!info?.available) {
    throw new Error(
      `${info?.message} ${diagnostics.replaceAll(token, '[redacted]')}`
    );
  }
  const rejected = await probeConnector({ ...options, token: 'invalid' });
  assert.equal(rejected.code, 'auth');
  console.log(tool, info.version ?? '', 'credential check', rejected.code);
  const first = await connectAgent(options);
  const { sessionId } = first;
  for (const prompt of ['First turn', 'Second turn']) {
    await first.sendMessage(prompt);
    const done = await first.waitForCompletion();
    assert.notEqual(done.status, 'failed');
    assert.equal(first.sessionId, sessionId);
  }
  assert.equal(
    replies.filter((type) => type === (tool === 'qwen' ? 'partial' : 'result'))
      .length,
    2
  );
  assert.ok(
    calls.some(
      (messages) =>
        JSON.stringify(messages).includes('First turn') &&
        JSON.stringify(messages).includes('Second turn')
    ),
    'Provider did not receive both turns in one history'
  );
  async function whileRunning(prompt, operation) {
    gate = {
      prompt,
      seen: Promise.withResolvers(),
      release: Promise.withResolvers(),
    };
    await first.sendMessage(prompt);
    const done = first.waitForCompletion();
    try {
      await Promise.race([
        gate.seen.promise,
        done.then(() => {
          throw new Error('Did not reach provider');
        }),
      ]);
      await operation();
    } finally {
      gate.release.resolve();
      gate = undefined;
    }
    return done;
  }
  if (tool !== 'agent') {
    const queued = await whileRunning('Hold turn', async () => {
      const receipt = await first.sendMessage('Queued turn', { mode: 'queue' });
      assert.equal(receipt.status, 'queued');
    });
    assert.notEqual(queued.status, 'failed');
    assert.ok(
      calls.some((messages) =>
        JSON.stringify(messages.at(-1)).includes('Queued turn')
      )
    );
    console.log('In-flight follow-up passed');
    const interrupted = await whileRunning('Interrupt turn', () =>
      first.interrupt()
    );
    assert.ok(
      ['cancelled', 'interrupted'].includes(interrupted.status),
      interrupted.status
    );
    console.log('In-flight interruption passed');
  }
  await first.detach();
  assert.ok(sessionId);
  const resumed = await connectAgent({
    ...options,
    model: undefined,
    resume: sessionId,
  });
  assert.equal(resumed.sessionId, sessionId);
  await resumed.detach();
  assert.equal((await probeConnector(options)).available, true);
  console.log(
    'Session creation, two turns, detach, resume and liveness passed'
  );
  if (tool === 'opencode' && process.env.NATIVE_ATTACH === '1') {
    const client = await connectAgent({
      tool,
      connector: 'attach',
      executable: program,
      endpoint,
      env,
      workingDirectory: directory,
      timeoutMs: 15000,
      model,
    });
    try {
      await client.sendMessage('Native CLI attach');
      const terminal = await client.waitForCompletion();
      assert.equal(terminal.exitCode, 0);
      assert.ok(!terminal.error);
      assert.ok(client.sessionId);
      assert.ok(
        calls.some((messages) =>
          JSON.stringify(messages).includes('Native CLI attach')
        )
      );
    } finally {
      await client.detach();
    }
    assert.equal((await probeConnector(options)).available, true);
    console.log('Native CLI attach, reply, detach and liveness passed');
  }
} finally {
  const stop = (signal) => {
    if (child.pid && child.exitCode === null && !child.signalCode) {
      if (group) {
        process.kill(-child.pid, signal);
      } else {
        child.kill(signal);
      }
    }
  };
  if (process.env.TRACE_HTTP_SMOKE) {
    console.log(
      'requests',
      calls.length,
      diagnostics.replaceAll(token, '[redacted]')
    );
  }
  gate?.release.resolve();
  modelServer.closeAllConnections();
  modelServer.close();
  stop('SIGTERM');
  const kill = setTimeout(() => stop('SIGKILL'), 3000);
  try {
    await exit;
  } finally {
    clearTimeout(kill);
    await rm(directory, { recursive: true, force: true, maxRetries: 2 });
  }
}

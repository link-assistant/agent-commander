// Run with Node.js after npm ci --prefix js. Uses the local Claude CLI and
// an HTTP gateway on loopback with a dummy token and an intentional 401.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agent } from '../js/src/index.mjs';

const limit = 131_071;
const property = { type: 'string', enum: ['a'.repeat(9040), 'b'] };
const jsonSchema = {
  type: 'object',
  properties: Object.fromEntries(
    Array.from({ length: 19 }, (_, index) => [`field${index}`, property])
  ),
  additionalProperties: false,
};
const originalBytes = Buffer.byteLength(JSON.stringify(jsonSchema));
assert.ok(originalBytes > limit);

const requests = [];
const server = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (data) => {
    body += data;
  });
  request.on('end', () => {
    if (request.url?.includes('/v1/messages') && body) {
      requests.push(JSON.parse(body));
    }
    response.writeHead(401, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        type: 'error',
        error: {
          type: 'authentication_error',
          message: 'Intentional loopback probe response',
        },
      })
    );
  });
});
const workingDirectory = await mkdtemp(
  join(tmpdir(), 'commander-claude-probe-')
);
try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  for (const extraArgs of [
    ['--tools', ''],
    ['--tools='],
    ['--disallowed-tools', 'Bash'],
  ]) {
    requests.length = 0;
    const run = agent({
      tool: 'claude',
      model: 'haiku',
      workingDirectory,
      prompt: 'Return a result.',
      json: true,
      jsonSchema,
      webAccess: false,
      timeoutMs: 20_000,
      handleSignals: false,
      gateway: {
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        tokenEnv: 'CLAUDE_LOOPBACK_TOKEN',
      },
      toolOptions: {
        executable: process.argv[2] ?? 'claude',
        env: {
          PATH: process.env.PATH,
          CLAUDE_CONFIG_DIR: join(workingDirectory, 'config'),
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          CLAUDE_LOOPBACK_TOKEN: 'loopback-only',
        },
        extraArgs,
      },
    });
    await run.start({ attached: false, signalHandlers: false });
    await run.stop();
    const { tools } = requests.find((request) =>
      request.tools?.some(({ name }) => name === 'StructuredOutput')
    ) ?? { tools: [] };
    const names = tools.map(({ name }) => name);
    const structured = tools.find(
      ({ name }) => name === 'StructuredOutput'
    )?.input_schema;
    assert.ok(
      structured?.$defs,
      'Claude sent generated definitions to the gateway'
    );
    const compactedBytes = Buffer.byteLength(JSON.stringify(structured));
    assert.ok(compactedBytes <= limit);
    for (const denied of ['WebSearch', 'WebFetch', 'Bash']) {
      assert.ok(!names.includes(denied), `${denied} was offered to the model`);
    }
    if (extraArgs[0].startsWith('--tools')) {
      // Some Claude versions also send a server-side placeholder.
      assert.deepEqual(
        names.filter((name) => name !== 'DeferredToolPlaceholder'),
        ['StructuredOutput']
      );
    }
    console.log(
      JSON.stringify({ extraArgs, names, originalBytes, compactedBytes })
    );
  }
} finally {
  await new Promise((resolve) => server.close(resolve));
  await rm(workingDirectory, { recursive: true, force: true });
}

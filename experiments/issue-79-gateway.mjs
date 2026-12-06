/**
 * Verify the actual Agent and OpenCode CLIs against a loopback mock gateway.
 * Usage: node experiments/issue-79-gateway.mjs [js|rust] [--web-access=true|false]
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const runtime = process.argv[2] ?? 'js';
assert.ok(['js', 'rust'].includes(runtime));
const webAccess = process.argv[3];
assert.ok(webAccess === undefined || /^--web-access=(true|false)$/.test(webAccess));
const [command, ...prefix] =
  runtime === 'rust'
    ? [join(root, 'rust/target/debug/start-agent')]
    : [process.execPath, join(root, 'js/bin/start-agent.mjs')];
const scratch = await mkdtemp(join(tmpdir(), 'ac-issue-79-gateway-'));
const work = join(scratch, 'work');
const model = 'vendor/probe-model';
const requests = [];

const gateway = createServer(async (request, response) => {
  const buffers = [];
  for await (const chunk of request) buffers.push(chunk);
  const body = JSON.parse(Buffer.concat(buffers).toString() || '{}');
  requests.push({
    path: request.url,
    authenticated: request.headers.authorization === 'Bearer synthetic-token',
    model: body.model,
    tools: (body.tools ?? []).map(({ function: tool }) => tool?.name),
  });
  if (!requests.at(-1).authenticated) {
    response.writeHead(401, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'Unexpected bearer token' } }));
    return;
  }
  const result = 'Gateway probe succeeded';
  const base = { id: 'chatcmpl-probe', model, created: 1 };
  if (!body.stream) {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({
      ...base,
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: result }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 17, completion_tokens: 3, total_tokens: 20 },
    }));
    return;
  }
  response.setHeader('content-type', 'text/event-stream');
  const chunks = [
    { choices: [{ index: 0, delta: { role: 'assistant', content: result }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 17, completion_tokens: 3, total_tokens: 20 } },
  ];
  for (const chunk of chunks) {
    response.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', ...chunk })}\n\n`);
  }
  response.end('data: [DONE]\n\n');
});

try {
  await mkdir(work);
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  const port = gateway.address().port;
  for (const [tool, configVariable] of [
    ['agent', 'LINK_ASSISTANT_AGENT_CONFIG_CONTENT'],
    ['opencode', 'OPENCODE_CONFIG_CONTENT'],
  ]) {
    requests.length = 0;
    try {
      const { stdout } = await promisify(execFile)(command, [
        ...prefix, '--tool', tool, '--working-directory', work, '--prompt', 'Say hi',
        '--model', model, '--gateway-base-url', `http://127.0.0.1:${port}/v1`,
        '--gateway-token-env', 'AC_PROBE_TOKEN', '--timeout-ms', '20000',
        ...(webAccess === undefined ? [] : [webAccess]),
      ], {
        env: {
          ...process.env,
          AC_PROBE_TOKEN: 'synthetic-token',
          XDG_CONFIG_HOME: join(scratch, tool, 'config'),
          XDG_CACHE_HOME: join(scratch, tool, 'cache'),
          XDG_DATA_HOME: join(scratch, tool, 'data'),
          XDG_STATE_HOME: join(scratch, tool, 'state'),
          OPENCODE_DISABLE_MODELS_DEV: 'true',
          OPENCODE_DISABLE_MODELS_FETCH: 'true',
          OPENCODE_DISABLE_AUTOUPDATE: 'true',
          LINK_ASSISTANT_AGENT_DISABLE_AUTOUPDATE: 'true',
          ...(tool === 'agent' && webAccess !== undefined && {
            LINK_ASSISTANT_AGENT_DISABLE_TOOLS: 'WebFetch,WebSearch',
          }),
          [configVariable]: JSON.stringify({
            permission: webAccess === undefined ? 'deny' : { 'web*': 'deny' },
            enabled_providers: [],
          }),
        },
      });
      assert.match(stdout, /Gateway probe succeeded/);
    } catch (error) {
      console.error(tool, error.stdout, error.stderr);
      throw new Error(`${tool} gateway probe failed`, { cause: error });
    }
    assert.ok(requests.length, `${tool} reached the gateway`);
    for (const request of requests) {
      const { tools: _tools, ...route } = request;
      assert.deepEqual(route, { path: '/v1/chat/completions', authenticated: true, model });
    }
    if (webAccess !== undefined) {
      const enabled = webAccess.endsWith('=true');
      const tools = new Set(requests.flatMap((request) => request.tools));
      assert.ok(tools.has('read'), `${tool} sent the agent tool list`);
      for (const name of ['webfetch', 'websearch']) {
        assert.equal(tools.has(name), enabled, `${tool} registers ${name}: ${enabled}`);
      }
    }
    console.log(`${runtime} ${tool} sent the expected model and bearer header to the gateway`);
  }
} finally {
  gateway.close();
  await rm(scratch, { recursive: true, force: true });
}

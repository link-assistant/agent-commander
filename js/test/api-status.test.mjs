/**
 * Tests for the HTTP status of failed API requests (issues #67, #68, #69):
 * Codex's status parsed from its failure text, Claude's `$schema`-declaring
 * structured-output schemas, and stopping Claude on a 401/403 retry.
 */

import { test } from 'node:test';
import assert from 'node:assert';
import {
  agent,
  authRefusalStatus,
  buildNormalizedResultMetadata,
  codexApiErrorStatus,
  getTool,
  httpStatusFromErrorText,
  jsonSchemaArg,
  lastApiRetryStatus,
} from '../src/index.mjs';

const lines = (events) =>
  events.map((event) => JSON.stringify(event)).join('\n');

const codexFailure = (message) => [
  { type: 'thread.started', thread_id: 'thread-1' },
  { type: 'turn.started' },
  { type: 'error', message: `Reconnecting... 1/5 (${message})` },
  { type: 'error', message },
  { type: 'turn.failed', error: { message } },
];

const codexMetadata = (events, exitCode = 1) =>
  buildNormalizedResultMetadata({
    tool: 'codex',
    exitCode,
    plainOutput: lines(events),
    toolConfig: getTool({ toolName: 'codex' }),
  });

// Issue #67 ------------------------------------------------------------------

test('httpStatusFromErrorText reads the codex "unexpected status" text', () => {
  assert.strictEqual(
    httpStatusFromErrorText(
      'unexpected status 401 Unauthorized: {"error":"bad token"}'
    ),
    401
  );
  assert.strictEqual(
    httpStatusFromErrorText('Reconnecting... 2/5 (unexpected status 503)'),
    503
  );
  assert.strictEqual(httpStatusFromErrorText('stream disconnected'), null);
  assert.strictEqual(httpStatusFromErrorText(undefined), null);
});

test('codex - apiErrorStatus comes from turn.failed (issue #67)', () => {
  for (const [text, status] of [
    ['unexpected status 401 Unauthorized: {"error":"bad token"}', 401],
    ['unexpected status 403 Forbidden: denied', 403],
    ['unexpected status 429 Too Many Requests: slow down', 429],
    ['unexpected status 502 Bad Gateway: upstream', 502],
  ]) {
    const metadata = codexMetadata(codexFailure(text));
    assert.strictEqual(metadata.success, false);
    assert.strictEqual(metadata.apiErrorStatus, status, text);
    assert.match(metadata.errorMessage, /^unexpected status/);
  }
});

test('codex - a turn failed without a status keeps apiErrorStatus null', () => {
  const metadata = codexMetadata([
    { type: 'turn.started' },
    { type: 'turn.failed', error: { message: 'stream disconnected' } },
  ]);
  assert.strictEqual(metadata.apiErrorStatus, null);
});

test('codex - a retry that recovered does not set apiErrorStatus', () => {
  const metadata = codexMetadata(
    [
      { type: 'turn.started' },
      { type: 'error', message: 'Reconnecting... 1/5 (unexpected status 503)' },
      {
        type: 'item.completed',
        item: { type: 'agent_message', text: 'Done' },
      },
      { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
    ],
    0
  );
  assert.strictEqual(metadata.success, true);
  assert.strictEqual(metadata.apiErrorStatus, null);
});

test('codex - a run stopped while reconnecting reports the retried status', () => {
  assert.strictEqual(
    codexApiErrorStatus([
      { type: 'turn.started' },
      { type: 'error', message: 'Reconnecting... 3/5 (unexpected status 401)' },
    ]),
    401
  );
});

// Issue #68 ------------------------------------------------------------------

test('jsonSchemaArg drops a top-level $schema dialect (issue #68)', () => {
  const zod4 = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: {
      answer: { type: 'string' },
      nested: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
      },
    },
    required: ['answer'],
    additionalProperties: false,
  };
  const expected = JSON.stringify({
    type: 'object',
    properties: zod4.properties,
    required: ['answer'],
    additionalProperties: false,
  });
  assert.strictEqual(jsonSchemaArg(zod4), expected);
  assert.strictEqual(jsonSchemaArg(JSON.stringify(zod4)), expected);
  // The caller's object is not changed.
  assert.ok('$schema' in zod4);
});

test('every tool receives the schema without its $schema (issue #68)', () => {
  const schema = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
  };
  for (const tool of ['claude', 'qwen', 'codex']) {
    const command = getTool({ toolName: tool }).buildCommand({
      workingDirectory: '/tmp',
      prompt: 'hi',
      json: true,
      jsonSchema: schema,
    });
    assert.ok(!command.includes('draft/2020-12'), `${tool}: ${command}`);
    assert.match(command, /type\\?"\s*:\s*\\?"object/, `${tool}: ${command}`);
  }
});

// Issue #69 ------------------------------------------------------------------

const init = { type: 'system', subtype: 'init', session_id: 'sess-1' };
const retry = (status, attempt = 1) => ({
  type: 'system',
  subtype: 'api_retry',
  error_status: status,
  attempt,
  max_retries: 10,
  retry_delay_ms: 500,
  error: 'authentication_failed',
});

test('authRefusalStatus accepts only 401/403 api_retry events', () => {
  assert.strictEqual(authRefusalStatus(retry(401)), 401);
  assert.strictEqual(authRefusalStatus(retry(403)), 403);
  assert.strictEqual(authRefusalStatus(retry(429)), null);
  assert.strictEqual(authRefusalStatus(retry(529)), null);
  assert.strictEqual(authRefusalStatus({ ...retry(401), subtype: 'x' }), null);
  assert.strictEqual(authRefusalStatus(null), null);
  assert.strictEqual(lastApiRetryStatus([retry(529), retry(401, 2)]), 401);
});

test('claude - a run stopped during retries records the retried status', () => {
  const metadata = buildNormalizedResultMetadata({
    tool: 'claude',
    exitCode: 143,
    signal: 'SIGTERM',
    plainOutput: lines([init, retry(401), retry(401, 2)]),
  });
  assert.strictEqual(metadata.success, false);
  assert.strictEqual(metadata.apiRetryStatus, 401);
  assert.strictEqual(metadata.apiErrorStatus, 401);
});

test('claude - a retry that recovered keeps apiErrorStatus null', () => {
  const metadata = buildNormalizedResultMetadata({
    tool: 'claude',
    exitCode: 0,
    plainOutput: lines([
      init,
      retry(529),
      { type: 'result', subtype: 'success', is_error: false, result: 'ok' },
    ]),
  });
  assert.strictEqual(metadata.success, true);
  assert.strictEqual(metadata.apiRetryStatus, 529);
  assert.strictEqual(metadata.apiErrorStatus, null);
});

test('metadata - an auth refusal stop is reported as auth_refused', () => {
  const metadata = buildNormalizedResultMetadata({
    tool: 'claude',
    exitCode: 143,
    signal: 'SIGTERM',
    plainOutput: lines([init, retry(403)]),
    authRefusal: retry(403),
  });
  assert.strictEqual(metadata.success, false);
  assert.strictEqual(metadata.errorType, 'auth_refused');
  assert.strictEqual(metadata.apiErrorStatus, 403);
  assert.strictEqual(
    metadata.errorMessage,
    'API request refused with status 403 (authentication_failed); stopped at retry 1/10 by failFastOnAuthError'
  );
});

// A fake claude that reports a 401 retry and then keeps retrying for 30 s.
// It is a POSIX shell script, like the other fake tools in this suite.
const unix = { skip: process.platform === 'win32', timeout: 15000 };
const retryingClaude = (status) =>
  `printf '%s\\n' '${JSON.stringify(init)}' '${JSON.stringify(retry(status))}'; sleep 30`;

const runRetryingClaude = async (options) => {
  const seen = [];
  const controller = agent({
    tool: 'claude',
    workingDirectory: '/tmp',
    prompt: 'hi',
    json: true,
    handleSignals: false,
    toolOverrides: { buildCommand: () => retryingClaude(options.status) },
    ...options.agent,
  });
  const started = Date.now();
  await controller.start({
    attached: false,
    onMessage: (message) => seen.push(message),
  });
  const result = await Promise.race([
    controller.stop(),
    new Promise((resolve) => {
      setTimeout(() => resolve(null), options.waitMs).unref();
    }),
  ]);
  return { controller, result, elapsed: Date.now() - started, seen };
};

test(
  'failFastOnAuthError stops claude on the first 401 retry (issue #69)',
  unix,
  async () => {
    const { result, elapsed, seen } = await runRetryingClaude({
      status: 401,
      agent: { failFastOnAuthError: true },
      waitMs: 10000,
    });
    assert.ok(result, 'the run ended before the caller timeout');
    assert.ok(elapsed < 10000, `stopped after ${elapsed} ms`);
    assert.ok(seen.some((message) => message.subtype === 'api_retry'));
    assert.strictEqual(result.metadata.success, false);
    assert.strictEqual(result.metadata.errorType, 'auth_refused');
    assert.strictEqual(result.metadata.apiErrorStatus, 401);
    assert.strictEqual(result.metadata.apiRetryStatus, 401);
  }
);

test('a gateway run fails fast by default (issue #69)', unix, async () => {
  process.env.AGENT_COMMANDER_TEST_GATEWAY_TOKEN = 'expired';
  try {
    const { result } = await runRetryingClaude({
      status: 403,
      agent: {
        gateway: {
          baseUrl: 'http://127.0.0.1:9',
          tokenEnv: 'AGENT_COMMANDER_TEST_GATEWAY_TOKEN',
        },
      },
      waitMs: 10000,
    });
    assert.ok(result, 'the run ended before the caller timeout');
    assert.strictEqual(result.metadata.errorType, 'auth_refused');
    assert.strictEqual(result.metadata.apiErrorStatus, 403);
  } finally {
    delete process.env.AGENT_COMMANDER_TEST_GATEWAY_TOKEN;
  }
});

test(
  'without failFastOnAuthError the retry status explains a cancel',
  unix,
  async () => {
    const { controller, result } = await runRetryingClaude({
      status: 401,
      agent: {},
      waitMs: 1500,
    });
    assert.strictEqual(result, null, 'claude keeps retrying');
    const cancelled = await controller.cancel();
    assert.strictEqual(cancelled.metadata.success, false);
    assert.notStrictEqual(cancelled.metadata.errorType, 'auth_refused');
    assert.strictEqual(cancelled.metadata.apiRetryStatus, 401);
    assert.strictEqual(cancelled.metadata.apiErrorStatus, 401);
  }
);

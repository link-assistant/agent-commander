import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkNpmPublisher } from '../../scripts/js/check-publish-credentials.mjs';

const oidcEnv = {
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example.test/token?job=release',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'runner-token',
};

test('npm release preflight exchanges a GitHub OIDC token for the package', async () => {
  const requests = [];
  await checkNpmPublisher('@example/package', oidcEnv, async (url, options) => {
    requests.push([url.href, options.method, options.headers.Authorization]);
    return globalThis.Response.json(
      options.method === 'GET'
        ? { value: 'oidc-token' }
        : { token: 'npm-token' }
    );
  });
  assert.deepEqual(requests, [
    [
      'https://oidc.example.test/token?job=release&audience=npm%3Aregistry.npmjs.org',
      'GET',
      'Bearer runner-token',
    ],
    [
      'https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/@example%2Fpackage',
      'POST',
      'Bearer oidc-token',
    ],
  ]);
});

test('npm release preflight detects unavailable permissions and distinguishes rejection from an outage', async () => {
  await assert.rejects(
    checkNpmPublisher('agent-commander', {}),
    /id-token: write/
  );
  for (const [status, message] of [
    [403, /HTTP 403.*Check the trusted publisher configuration/],
    [503, /HTTP 503.*credentials are unverified/],
  ]) {
    const fetchJson = async (_url, { method }) =>
      method === 'GET'
        ? globalThis.Response.json({ value: 'oidc-token' })
        : globalThis.Response.json({}, { status });
    await assert.rejects(
      checkNpmPublisher('agent-commander', oidcEnv, fetchJson),
      message
    );
  }
});

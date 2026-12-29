import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publishToNpm } from './publish-to-npm.mjs';

const pkg = { name: 'pkg', version: '1.0.0' };
const listed = {
  ...pkg,
  dist: {
    tarball: 'https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz',
    integrity: 'sha512-' + 'A'.repeat(86) + '==',
  },
};
const absent = () => new Response(null, { status: 404 });
const pause = async () => {};

test('only a confirmed 404 authorizes an npm upload', async () => {
  let writes = 0;
  const run = (request) =>
    publishToNpm(pkg, {
      request,
      pause,
      publish: () => ({ status: 0, stdout: String(++writes) }),
    });
  await run(() => Response.json(listed));
  await assert.rejects(
    run(() => Response.json({ ...listed, name: 'another' })),
    /metadata/
  );
  for (const status of [401, 403, 429, 503]) {
    await assert.rejects(
      run(() => new Response(null, { status })),
      new RegExp('HTTP ' + status)
    );
  }
  assert.equal(writes, 0);
  await run(absent);
  assert.equal(writes, 1);
});

test('lost responses and conflicts fall through to verification without republishing', async () => {
  for (const stderr of [
    'EPUBLISHCONFLICT',
    'ECONNRESET',
    'ETIMEDOUT',
    'E409 Cannot publish over previously staged version',
    'Cannot publish over the previously published versions',
  ]) {
    let writes = 0;
    await publishToNpm(pkg, {
      request: absent,
      pause,
      publish: () => ({ status: ++writes, stderr }),
    });
    assert.equal(writes, 1);
  }
});

test('a permanent publish failure is not replayed', async () => {
  for (const [status, stderr] of [
    [1, 'E413'],
    [1, 'E403'],
    [0, 'npm error code E403'],
  ]) {
    let writes = 0;
    await assert.rejects(
      publishToNpm(pkg, {
        request: absent,
        pause,
        publish() {
          writes++;
          return { status, stderr };
        },
      }),
      /Upload of pkg@1.0.0 failed/
    );
    assert.equal(writes, 1);
  }
});

test('connection failures require a new registry check before another write', async () => {
  let reads = 0;
  let writes = 0;
  await publishToNpm(pkg, {
    request: () => (++reads === 1 ? absent() : Response.json(listed)),
    pause,
    publish: () => ({ status: ++writes, stderr: 'EAI_AGAIN' }),
  });
  assert.equal(writes, 1);
  assert.equal(reads, 2);
});

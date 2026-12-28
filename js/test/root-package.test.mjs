/**
 * Tests for the root package manifest used by GitHub dependency installs.
 */

import { test } from 'node:test';
import assert from 'node:assert';
import { readFile } from 'node:fs/promises';
import { URL } from 'node:url';

async function readJson(url) {
  return JSON.parse(await readFile(url, 'utf8'));
}

test('root package manifest exposes the JavaScript package for GitHub installs', async () => {
  const rootPackage = await readJson(
    new URL('../../package.json', import.meta.url)
  );
  const jsPackage = await readJson(new URL('../package.json', import.meta.url));

  assert.strictEqual(rootPackage.name, jsPackage.name);
  assert.strictEqual(rootPackage.version, jsPackage.version);
  assert.strictEqual(rootPackage.type, jsPackage.type);
  assert.strictEqual(rootPackage.license, jsPackage.license);
  assert.deepStrictEqual(rootPackage.engines, jsPackage.engines);
  assert.deepStrictEqual(rootPackage.dependencies, jsPackage.dependencies);

  assert.strictEqual(rootPackage.main, './js/src/index.mjs');
  assert.deepStrictEqual(rootPackage.exports, {
    '.': './js/src/index.mjs',
    './config': './js/src/config/public.mjs',
    './connectors': './js/src/connectors/index.mjs',
  });
  assert.deepStrictEqual(rootPackage.bin, {
    'start-agent': './js/bin/start-agent.mjs',
    'agent-connector': './js/bin/agent-connector.mjs',
    'stop-agent': './js/bin/stop-agent.mjs',
    'conversation-agent': './js/bin/conversation-agent.mjs',
    'monitor-agent': './js/bin/monitor-agent.mjs',
  });

  for (const field of ['exports', 'bin']) {
    for (const [key, path] of Object.entries(rootPackage[field])) {
      assert.strictEqual(jsPackage[field][key], path.replace('./js/', './'));
    }
  }

  assert.ok(rootPackage.files.includes('js/src'));
  assert.ok(rootPackage.files.includes('js/bin'));
});

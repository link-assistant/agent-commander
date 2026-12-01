import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { URL } from 'node:url';

const readJson = (path) =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));

// npm 11 warns "install scripts not yet covered by allowScripts" for every
// dependency with an install script that the manifest does not decide on
// (issue #72), and later npm versions block such scripts.
test('every dependency with an install script has an allowScripts decision', () => {
  const manifest = readJson('../package.json');
  const lock = readJson('../package-lock.json');
  const decisions = manifest.allowScripts ?? {};
  const undecided = Object.entries(lock.packages)
    .filter(([, entry]) => entry.hasInstallScript)
    .map(([path, entry]) => {
      const name = path.slice(path.lastIndexOf('node_modules/') + 13);
      return { name, spec: `${name}@${entry.version}` };
    })
    .filter(({ name, spec }) => !(spec in decisions) && !(name in decisions))
    .map(({ spec }) => spec);
  assert.deepEqual(undecided, []);
});

test('the PTY build that captureAgentTui needs stays approved', () => {
  const manifest = readJson('../package.json');
  const lock = readJson('../package-lock.json');
  const version = lock.packages['node_modules/node-pty'].version;
  assert.equal(manifest.allowScripts[`node-pty@${version}`], true);
});

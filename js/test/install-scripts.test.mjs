import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { URL } from 'node:url';

const readJson = (path) =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));

const manifest = readJson('../package.json');
const deno = readJson('../deno.json');
const lock = readJson('../package-lock.json');

// Locked packages that declare an install (or pre/postinstall) script.
const withInstallScripts = Object.entries(lock.packages)
  .filter(([, entry]) => entry.hasInstallScript)
  .map(([path, entry]) => {
    const name = path.slice(path.lastIndexOf('node_modules/') + 13);
    return { name, spec: `${name}@${entry.version}` };
  });

// npm 11 warns "install scripts not yet covered by allowScripts" for every
// dependency with an install script that the manifest does not decide on
// (issue #72), and later npm versions block such scripts.
test('package.json decides on every install script in the lock', () => {
  const decisions = manifest.allowScripts ?? {};
  const undecided = withInstallScripts
    .filter(({ name, spec }) => !(spec in decisions) && !(name in decisions))
    .map(({ spec }) => spec);
  assert.deepEqual(undecided, []);
});

test('the PTY build that captureAgentTui needs stays approved for npm', () => {
  const { version } = lock.packages['node_modules/node-pty'];
  assert.equal(manifest.allowScripts[`node-pty@${version}`], true);
});

// Deno ignores npm's allowScripts and, with "nodeModulesDir": "none", cannot
// run lifecycle scripts at all. Without its own decision it printed an
// "Ignored build scripts for packages: npm:node-pty@1.1.0" warning box in every
// Deno test job (issue #72).
test('deno.json decides on every install script in the lock', () => {
  const { allow = [], deny = [] } = deno.allowScripts ?? {};
  const decided = new Set([...allow, ...deny]);
  const undecided = withInstallScripts
    .map(({ spec }) => `npm:${spec}`)
    .filter((spec) => !decided.has(spec));
  assert.deepEqual(undecided, []);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import { parseStartAgentArgs } from '../src/cli-parser.mjs';

const pkg = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url))
);
const command = (path, ...args) =>
  spawnSync(
    'node',
    [...args, fileURLToPath(new URL(`../${path}`, import.meta.url))],
    {
      encoding: 'utf8',
    }
  );

test('every installed CLI checks the engine before loading its dependencies', () => {
  for (const [name, path] of Object.entries(pkg.bin)) {
    const result = command(
      path,
      '--input-type=module',
      '-e',
      "Object.defineProperty(process, 'version', {value: 'v20.15.1'}); await import('node:url').then(({pathToFileURL}) => import(pathToFileURL(process.argv[1])))",
      '--'
    );
    assert.equal(result.status, 1, name);
    assert.equal(
      result.stderr.trim(),
      `agent-commander requires Node ${pkg.engines.node} (found v20.15.1). Please upgrade Node.`,
      name
    );
  }
});

test('start-agent rejects typos before required arguments and prints its package version', () => {
  const cli = fileURLToPath(new URL('../bin/start-agent.mjs', import.meta.url));
  for (const flag of ['--version', '-v', '--bogus-flag-xyz', '-z']) {
    const result = spawnSync('node', [cli, flag], { encoding: 'utf8' });
    if (flag === '-v' || flag === '--version') {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), pkg.version);
    } else {
      assert.equal(result.status, 1);
      assert.ok(
        result.stderr.includes(`unknown option '${flag}'`),
        result.stderr
      );
      assert.doesNotMatch(result.stderr, /required/);
    }
  }
  assert.throws(
    () =>
      parseStartAgentArgs([
        '--tool=claude',
        '--working-directory=.',
        '--bogus=secret',
      ]),
    /unknown option '--bogus'/
  );
  const parsed = parseStartAgentArgs([
    '--tool-arg',
    '--version',
    '--docker-arg',
    '-v',
  ]);
  assert.deepEqual(parsed.toolArgs, ['--version']);
  assert.deepEqual(parsed.dockerArgs, ['-v']);
});

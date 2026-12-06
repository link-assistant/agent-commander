import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  assertReleaseMetadata,
  commitRelease,
  prepareReleaseGit,
  resumePushedRelease,
} from '../../scripts/shared/release-git.mjs';
import { hasStagedChanges } from '../../scripts/rust/staged-changes.mjs';

function commandStreamResult(exitCode, stderr = '') {
  return () => ({
    run: async () => ({ exitCode, stderr }),
  });
}

test('Rust release recognizes git diff exit 1 as staged changes', async () => {
  assert.equal(await hasStagedChanges(commandStreamResult(1)), true);
});

test('Rust release recognizes git diff exit 0 as a clean index', async () => {
  assert.equal(await hasStagedChanges(commandStreamResult(0)), false);
});

test('Rust release preserves unexpected git failures', async () => {
  await assert.rejects(
    hasStagedChanges(commandStreamResult(128, 'fatal: corrupt index')),
    /exit code 128: fatal: corrupt index/u
  );
});

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function commitFile(cwd, filename, content) {
  writeFileSync(join(cwd, filename), content);
  git(cwd, 'add', '--', filename);
  git(cwd, 'commit', '-m', filename);
}

function releaseRepositories(t) {
  const root = mkdtempSync(join(tmpdir(), 'commander-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git');
  const writer = join(root, 'writer');
  const release = join(root, 'release');
  git(root, 'init', '--bare', '--initial-branch=main', remote);
  git(root, 'clone', remote, writer);
  git(writer, 'config', 'user.name', 'Release Test');
  git(writer, 'config', 'user.email', 'release@example.test');
  mkdirSync(join(writer, 'js'));
  mkdirSync(join(writer, 'rust'));
  commitFile(writer, 'js/package.json', '{"version":"1.0.0"}\n');
  commitFile(writer, 'rust/Cargo.toml', '[package]\nversion = "1.0.0"\n');
  git(writer, 'push', 'origin', 'main');
  git(root, 'clone', remote, release);
  git(release, 'config', 'user.name', 'Release Test');
  git(release, 'config', 'user.email', 'release@example.test');
  return { remote, writer, release };
}

test('Rust releases recover when the JavaScript writer advances main', (t) => {
  const { remote, writer, release } = releaseRepositories(t);
  commitFile(writer, 'js/package.json', '{"version":"1.0.1"}\n');
  git(writer, 'push', 'origin', 'main');

  const publish = prepareReleaseGit('rust', join(release, 'rust'));
  assert.equal(
    git(release, 'rev-parse', 'HEAD'),
    git(writer, 'rev-parse', 'HEAD')
  );
  commitFile(release, 'rust/Cargo.toml', '[package]\nversion = "1.0.1"\n');
  commitFile(writer, 'js/package.json', '{"version":"1.0.2"}\n');
  git(writer, 'push', 'origin', 'main');

  publish('rust_1.0.1', 'Rust release');

  assert.equal(
    git(remote, 'show', 'main:js/package.json'),
    '{"version":"1.0.2"}'
  );
  assert.match(git(remote, 'show', 'main:rust/Cargo.toml'), /1\.0\.1/u);
  assert.equal(
    git(remote, 'rev-parse', 'main^'),
    git(writer, 'rev-parse', 'HEAD')
  );
  assert.equal(
    git(remote, 'rev-parse', 'rust_1.0.1^{}'),
    git(remote, 'rev-parse', 'main')
  );
});

test('Rust releases stop when the upstream Rust tree needs validation', (t) => {
  const { remote, writer, release } = releaseRepositories(t);
  const publish = prepareReleaseGit('rust', join(release, 'rust'));
  commitFile(release, 'rust/Cargo.toml', '[package]\nversion = "1.0.1"\n');
  commitFile(writer, 'rust/Cargo.toml', '[package]\nversion = "1.1.0"\n');
  git(writer, 'push', 'origin', 'main');

  assert.throws(
    () => publish('rust_1.0.1', 'Rust release'),
    /rust release inputs changed/u
  );
  assert.equal(git(remote, 'tag', '--list'), '');
  assert.equal(
    git(remote, 'rev-parse', 'main'),
    git(writer, 'rev-parse', 'HEAD')
  );
});

test('JavaScript releases recover when the Rust writer advances main', (t) => {
  const { remote, writer, release } = releaseRepositories(t);
  const publish = prepareReleaseGit('js', join(release, 'js'));
  commitFile(release, 'js/package.json', '{"version":"1.0.1"}\n');
  commitFile(writer, 'rust/Cargo.toml', '[package]\nversion = "1.0.1"\n');
  git(writer, 'push', 'origin', 'main');

  publish();

  assert.equal(
    git(remote, 'show', 'main:js/package.json'),
    '{"version":"1.0.1"}'
  );
  assert.match(git(remote, 'show', 'main:rust/Cargo.toml'), /1\.0\.1/u);
  assert.equal(
    git(remote, 'rev-parse', 'main^'),
    git(writer, 'rev-parse', 'HEAD')
  );
});

test('JavaScript releases refuse an unvalidated starting tree', (t) => {
  const { writer, release } = releaseRepositories(t);
  commitFile(writer, 'js/source.mjs', 'export const unvalidated = true;\n');
  git(writer, 'push', 'origin', 'main');

  const validatedCommit = git(release, 'rev-parse', 'HEAD');
  assert.throws(
    () => prepareReleaseGit('js', join(release, 'js')),
    /js release inputs changed/u
  );
  assert.equal(git(release, 'rev-parse', 'HEAD'), validatedCommit);
});

for (const project of ['js', 'rust']) {
  test(`${project} retries resume the exact release commit from the same run`, (t) => {
    const { writer, release } = releaseRepositories(t);
    const env = { GITHUB_RUN_ID: '12345', GITHUB_RUN_ATTEMPT: '2' };
    const filename = project === 'js' ? 'js/package.json' : 'rust/Cargo.toml';
    const original = git(release, 'rev-parse', 'HEAD');
    writeFileSync(join(writer, filename), 'Version metadata');
    git(writer, 'add', '--', filename);
    commitRelease(project, '1.0.1', writer, env);
    const pushedRelease = git(writer, 'rev-parse', 'HEAD');
    commitFile(writer, `${project}/later.mjs`, 'export const later = true;\n');
    git(writer, 'push', 'origin', 'main');

    assert.equal(
      resumePushedRelease(project, release, { ...env, GITHUB_RUN_ID: '67890' }),
      false
    );
    assert.equal(
      resumePushedRelease(project, release, {
        ...env,
        GITHUB_RUN_ATTEMPT: '1',
      }),
      false
    );
    assert.equal(git(release, 'rev-parse', 'HEAD'), original);
    assert.equal(resumePushedRelease(project, release, env), true);
    assert.equal(git(release, 'rev-parse', 'HEAD'), pushedRelease);
  });
}

test('release commits reject staged source changes', (t) => {
  const { release } = releaseRepositories(t);
  writeFileSync(join(release, 'js', 'package.json'), '{"version":"1.0.1"}\n');
  git(release, 'add', '--', 'js/package.json');
  assert.doesNotThrow(() => assertReleaseMetadata('js', join(release, 'js')));
  writeFileSync(
    join(release, 'js', 'unexpected.mjs'),
    'export const invalid = true;\n'
  );
  git(release, 'add', '--', 'js/unexpected.mjs');
  assert.throws(
    () => assertReleaseMetadata('js', join(release, 'js')),
    /js\/unexpected\.mjs/u
  );
});

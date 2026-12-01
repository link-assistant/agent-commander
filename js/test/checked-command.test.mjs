import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  assertCommandSucceeded,
  checked,
  CommandFailedError,
  exitCodeOf,
} from '../../scripts/shared/checked-command.mjs';

test('checked command passes a zero exit status through', async () => {
  const result = { code: 0, stdout: 'ok\n' };
  assert.equal(await checked(Promise.resolve(result), 'echo ok'), result);
});

test('checked command rejects a non-zero exit status (issue #72)', async () => {
  // Shape of the command-stream result of `changeset version` in run 46487138748.
  const result = { code: 1, stderr: 'Error: spawn deno ENOENT\n' };
  await assert.rejects(checked(Promise.resolve(result), 'changeset version'), {
    name: 'CommandFailedError',
    message:
      'changeset version failed with exit code 1: Error: spawn deno ENOENT',
  });
});

test('checked command reads exitCode when code is absent', () => {
  assert.equal(exitCodeOf({ exitCode: 0 }), 0);
  assert.throws(
    () => assertCommandSucceeded({ exitCode: 128 }, 'git push'),
    CommandFailedError
  );
});

test('checked command treats a result without an exit status as a failure', () => {
  assert.equal(exitCodeOf(undefined), null);
  assert.throws(() => assertCommandSucceeded({}, 'git push'), {
    message: 'git push failed with exit code null',
  });
});

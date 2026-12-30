import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { durableRun } from '../src/run-handle.mjs';

test('separate callers can control one owned generation without replay or stale PID control', async (t) => {
  if (process.platform === 'win32') {
    await assert.rejects(durableRun({}), /Requires macOS/);
    return;
  }
  const directory = await mkdtemp('/tmp/ac-run-');
  const command = {
    directory,
    tool: 'codex',
    executable: '/bin/sleep',
    args: ['20'],
    workingDirectory: '/tmp',
  };
  const run = await durableRun({
    ...command,
    action: 'start',
    input: 'private-marker',
  });
  const ref = { directory, requestId: run.requestId, attemptId: run.attemptId };
  t.after(async () => {
    await durableRun({ ...ref, action: 'kill' }).catch(() => {});
    await rm(directory, { recursive: true, force: true });
  });
  assert.equal(run.liveness, 'live');
  assert.ok(run.generation);
  await assert.rejects(
    durableRun({ ...command, requestId: run.requestId, action: 'start' })
  );
  const recovered = await durableRun({
    directory,
    requestId: run.requestId,
    action: 'attach',
  });
  assert.equal(recovered.attemptId, run.attemptId);
  await assert.rejects(durableRun({ ...ref, action: 'cleanup' }));
  assert.equal(
    (await durableRun({ ...ref, action: 'pause' })).status,
    'paused'
  );
  await assert.rejects(
    durableRun({ ...ref, requestId: 'stale', action: 'stop' })
  );
  assert.equal(
    (await durableRun({ ...ref, action: 'resume' })).status,
    'running'
  );
  await durableRun({ ...ref, action: 'stop' });
  let stopped;
  for (let n = 0; n < 10; n++) {
    await delay(20);
    stopped = await durableRun({ ...ref, action: 'attach' });
    if (stopped.liveness === 'exited') {
      break;
    }
  }
  assert.equal(stopped.signal, 'SIGTERM');
  assert.equal(
    (await readFile(join(directory, run.attemptId, 'state'), 'utf8')).includes(
      'private-marker'
    ),
    false
  );
  await assert.rejects(
    durableRun({
      ...command,
      ...ref,
      action: 'restart',
      input: 'private-marker',
    })
  );
  await durableRun({ ...ref, action: 'cleanup' });
  await assert.rejects(durableRun({ ...ref, action: 'stop' }));
});

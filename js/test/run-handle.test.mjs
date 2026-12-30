import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  const path = join(directory, run.attemptId, 'state');
  const saved = await readFile(path, 'utf8');
  try {
    for (const field of ['boot', 'generation']) {
      await writeFile(
        path,
        JSON.stringify({ ...JSON.parse(saved), [field]: 'stale' })
      );
      await assert.rejects(durableRun({ ...ref, action: 'kill' }));
    }
  } finally {
    await writeFile(path, saved);
  }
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

test(
  'recover activity, reject conflicting sessions and preserve a detached descendant',
  { timeout: 15000 },
  async (t) => {
    if (process.platform === 'win32') {
      await assert.rejects(durableRun({}), /Requires macOS/);
      return;
    }
    const directory = await mkdtemp('/tmp/ac-owners-');
    t.after(() => rm(directory, { recursive: true, force: true }));
    const session = '11111111-1111-4111-8111-111111111111';
    const other = '22222222-2222-4222-8222-222222222222';
    const events = [
      { type: 'thread.started', thread_id: session },
      { type: 'turn.completed', thread_id: session, turn_id: other },
      { type: 'thread.started', thread_id: other },
    ];
    const options = {
      tool: 'codex',
      workingDirectory: directory,
      executable: '/bin/sh',
      directory,
      args: ['-c', '(sleep 1; echo done > finished) & cat'],
    };
    const run = await durableRun({
      ...options,
      action: 'start',
      input: `${events.map(JSON.stringify).join('\n')}\n`,
    });
    const ref = {
      directory,
      requestId: run.requestId,
      attemptId: run.attemptId,
    };
    let result = run;
    for (let i = 0; i < 20 && result.liveness !== 'exited'; i++) {
      await delay(30);
      result = await durableRun({ ...ref, action: 'attach' });
    }
    assert.equal(result.liveness, 'exited');
    assert.ok(result.activityAt && result.progressAt);
    assert.equal(result.threadId, session);
    assert.equal(result.turnId, other);
    assert.equal(result.ambiguous, true);
    await assert.rejects(durableRun({ ...options, ...ref, action: 'restart' }));
    await durableRun({ ...ref, action: 'cleanup' });
    for (let i = 0; i < 100; i++) {
      if (await readFile(join(directory, 'finished'), 'utf8').catch(() => '')) {
        return;
      }
      await delay(25);
    }
    assert.fail('owned CLI cleanup affected independent background work');
  }
);

test(
  'a new attempt supersedes only the exited generation',
  { timeout: 15000 },
  async (t) => {
    if (process.platform === 'win32') {
      await assert.rejects(durableRun({}), /Requires macOS/);
      return;
    }
    const directory = await mkdtemp('/tmp/ac-restart-');
    t.after(() => rm(directory, { recursive: true, force: true }));
    const command = {
      directory,
      workingDirectory: directory,
      tool: 'codex',
      executable: '/bin/sleep',
      args: ['0.1'],
    };
    const run = await durableRun({ ...command, action: 'start' });
    const old = {
      directory,
      attemptId: run.attemptId,
      requestId: run.requestId,
    };
    await delay(300);
    const live = await durableRun({
      ...command,
      ...old,
      action: 'restart',
      args: ['5'],
    });
    const current = {
      directory,
      requestId: live.requestId,
      attemptId: live.attemptId,
    };
    t.after(() => durableRun({ ...current, action: 'kill' }).catch(() => {}));
    assert.notEqual(live.attemptId, old.attemptId);
    assert.notEqual(live.generation, run.generation);
    await assert.rejects(durableRun({ ...old, action: 'kill' }));
    await assert.rejects(durableRun({ ...command, ...old, action: 'restart' }));
    await durableRun({ ...old, action: 'cleanup' });
    assert.equal(
      (
        await durableRun({
          directory,
          requestId: run.requestId,
          action: 'attach',
        })
      ).attemptId,
      live.attemptId
    );
    await durableRun({ ...current, action: 'kill' });
  }
);

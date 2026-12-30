import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URL } from 'node:url';
import {
  assessEvidence,
  verifiedSessionFacts,
  applySessionEvidence,
} from '../src/run-evidence.mjs';

test('diagnose wrapper, OOM, unknown kill, HTTP 200 errors and uncertain input separately', async () => {
  const fixture = JSON.parse(
    await readFile(new URL('./fixtures/run-evidence.json', import.meta.url))
  );
  assert.equal(fixture.length, 13);
  for (const [input, stop, provider, retrySafe] of fixture) {
    const result = assessEvidence(
      { errorMessage: 'Bearer secret-value' },
      input
    );
    assert.deepEqual(
      [result.stop, result.provider, result.retrySafe],
      [stop, provider, retrySafe]
    );
    assert.ok(!result.error.includes('secret-value'));
  }
  const quota = assessEvidence({ limitReached: true });
  assert.deepEqual(quota.missing, ['reset-deadline']);
  assert.equal(
    assessEvidence({ limitReached: true }, { resetEpochSeconds: 1772953200 })
      .resetAt,
    1772953200
  );
});

test('session producer envelope must match attempt, writer, account, session and schema', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ac-evidence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'facts');
  const expected = {
    accountId: 'owner',
    attemptId: 'new',
    writerId: 'launch',
    sessionId: 'thread',
  };
  const save = (schema) =>
    writeFile(
      file,
      JSON.stringify({
        ...expected,
        schema,
        limitReached: true,
        auth: 'private',
      }),
      { mode: 0o600 }
    );
  await save(1);
  if (process.platform === 'win32') {
    await assert.rejects(verifiedSessionFacts(file, expected));
    return;
  }
  assert.deepEqual(await verifiedSessionFacts(file, expected), {
    limitReached: true,
    resetAt: null,
  });
  for (const key of Object.keys(expected)) {
    assert.equal(
      await verifiedSessionFacts(file, { ...expected, [key]: 'other' }),
      null
    );
  }
  const metadata = {
    sessionId: expected.sessionId,
    attemptId: 'old',
    success: false,
  };
  await applySessionEvidence(metadata, { ...expected, file });
  assert.equal(metadata.limitReached, undefined);
  metadata.attemptId = expected.attemptId;
  await applySessionEvidence(metadata, { ...expected, file });
  assert.equal(metadata.limitSource, 'verified-session');
  await save(2);
  assert.equal(await verifiedSessionFacts(file, expected), null);
});

test('exported metadata keeps safe text and redacts prompts and credentials', async () => {
  const { buildNormalizedResultMetadata } = await import('../src/index.mjs');
  const metadata = buildNormalizedResultMetadata({
    tool: 'codex',
    exitCode: 0,
    parsedOutput: [
      {
        type: 'turn.failed',
        error: { message: 'failed for private-marker with Bearer hidden' },
      },
    ],
    diagnostics: { diagnosticPrompt: 'private-marker' },
  });
  assert.match(metadata.errorMessage, /failed for/);
  assert.doesNotMatch(metadata.errorMessage, /hidden|private-marker/);
});

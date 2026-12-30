import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildArgs } from '../src/tools/codex.mjs';
import {
  negotiateCodexFlags,
  supportsCodexFlags,
} from '../src/codex-flags.mjs';

test('probe the selected Codex wrapper for each fresh and resumed invocation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-probe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, 'test wrapper');
  await writeFile(
    executable,
    '#!/bin/sh\n[ "$1" = --version ] && echo "$VERSION"\n',
    { mode: 0o700 }
  );
  for (const [VERSION, native] of [
    ['codex-cli 0.180.0', true],
    ['codex-cli 0.179.9', false],
    ['wrapper 1.2.3', false],
    ['codex-cli 0.180.0-beta', false],
  ]) {
    for (const resume of [undefined, 't']) {
      const launch = {
        reasoningEffort: 'high',
        reasoningSummary: 'auto',
        serviceTier: 'fast',
        resume,
      };
      if (process.platform === 'win32') {
        launch.nativeCodexFlags = supportsCodexFlags(VERSION);
      } else {
        await negotiateCodexFlags(
          { tool: 'codex', toolOptions: { executable }, workingDirectory: dir },
          launch,
          { VERSION },
          false
        );
      }
      const args = buildArgs(launch);
      assert.equal(args.includes('--effort'), native);
      assert.equal(args.includes('model_reasoning_effort=high'), !native);
      assert.equal(args.includes('--service-tier'), native);
      assert.equal(args.includes('--reasoning-summary'), native);
      assert.equal(args.includes('service_tier=fast'), !native);
      assert.equal(args.includes('model_reasoning_summary=auto'), !native);
    }
  }
  assert.throws(
    () => buildArgs({ reasoningEffort: 'high', extraArgs: ['--effort=low'] }),
    /Conflicting/
  );
  assert.throws(() => buildArgs({ serviceTier: 'unsupported' }), /Invalid/);
});

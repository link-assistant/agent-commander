import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { agent } from '../src/index.mjs';

const unix = process.platform !== 'win32';
const isDeno = typeof globalThis.Deno !== 'undefined';

async function fakeTool(t, body) {
  const workingDirectory = await mkdtemp(join(tmpdir(), 'ac-deadline-'));
  t.after(() => rm(workingDirectory, { recursive: true, force: true }));
  const executable = join(workingDirectory, 'claude');
  await writeFile(executable, `#!/bin/bash\n${body}\n`, { mode: 0o700 });
  const options = { tool: 'claude', workingDirectory, prompt: 'hi' };
  const controller = agent({
    ...options,
    json: true,
    toolOptions: { executable },
  });
  return { controller, executable, workingDirectory };
}

test(
  'the run deadline collects partial usage and stops a group before stop() is called',
  { skip: !unix, timeout: 5000 },
  async (t) => {
    const { controller, workingDirectory } = await fakeTool(
      t,
      `
trap 'printf term > received; exit 0' TERM
printf '%s\\n' '{"type":"assistant","message":{"usage":{"input_tokens":17,"output_tokens":3}}}'
sleep 8 & wait
`
    );
    await controller.start({
      attached: false,
      timeoutMs: 350,
      closeTimeoutMs: 100,
    });
    await delay(800);
    const marker = await readFile(join(workingDirectory, 'received'), 'utf8');
    const result = await controller.stop();
    assert.equal(marker, 'term');
    assert.equal(result.exitCode, null);
    assert.equal(result.errorType, 'timeout');
    assert.equal(result.metadata.errorType, 'timeout');
    assert.equal(result.metadata.success, false);
    assert.equal(result.usage.inputTokens, 17);
    assert.equal(result.usage.outputTokens, 3);
    assert.equal(result.output.parsed[0].type, 'assistant');
  }
);

test(
  'the run deadline kills a descendant that ignores SIGTERM',
  { skip: !unix, timeout: 5000 },
  async (t) => {
    const { controller } = await fakeTool(
      t,
      `
(trap '' TERM; sleep 8; printf late) &
printf ready
exit 0
`
    );
    await controller.start({
      attached: false,
      timeoutMs: 350,
      closeTimeoutMs: 150,
    });
    const result = await controller.stop();
    assert.equal(result.errorType, 'timeout');
    assert.equal(result.output.plain, 'ready');
  }
);

test(
  'normal exit before the deadline is preserved when stop() is called later',
  { skip: !unix },
  async (t) => {
    const { controller } = await fakeTool(t, 'printf finished; exit 7');
    await controller.start({ attached: false, timeoutMs: 350 });
    await delay(450);
    assert.equal((await controller.stop()).exitCode, 7);
  }
);

test(
  'the CLI reports timeout exit status 124 and preserves partial output',
  { skip: !unix, timeout: 5000 },
  async (t) => {
    const { executable, workingDirectory } = await fakeTool(
      t,
      'printf started; sleep 8'
    );
    const cli = fileURLToPath(
      new URL('../bin/start-agent.mjs', import.meta.url)
    );
    const result = spawnSync(
      process.execPath,
      [
        ...(isDeno ? ['run', '--allow-all'] : []),
        cli,
        '--tool',
        'claude',
        '--tool-executable',
        executable,
        '--working-directory',
        workingDirectory,
        '--prompt',
        'hi',
        '--timeout-ms',
        '350',
        '--close-timeout-ms',
        '100',
      ],
      { encoding: 'utf8', timeout: 4500 }
    );
    assert.equal(result.status, 124, result.stderr);
    assert.match(result.stdout, /started/);
    assert.match(result.stderr, /exceeded its run deadline/);
  }
);

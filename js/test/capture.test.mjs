import { capturePipe } from '../src/capture.mjs';
import { constants } from 'node:buffer';
import { setImmediate } from 'node:timers';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeCommand } from '../src/executor.mjs';
import { JsonOutputStream } from '../src/streaming/output-stream.mjs';

test('bounded raw tails rotate by bytes and await slow consumers', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'rotation-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let text = '';
  const result = await executeCommand(
    "printf 'a🍐🍐b'; printf 'stderr' >&2; exit 17",
    {
      attached: false,
      capture: { directory, maxBytes: 6, fileBytes: 4, files: 2 },
      async onStdout(chunk) {
        await new Promise((resolve) => setImmediate(resolve));
        text += chunk;
      },
    }
  );
  const { stdout, stderr } = result.capture;
  assert.equal(result.exitCode, 17);
  assert.equal(text, 'a🍐🍐b');
  assert.equal(stdout.bytes, 10);
  assert.equal(stdout.offset, 5);
  assert.equal(result.stdout, '🍐b');
  assert.equal(stderr.truncated, false);
  assert.deepEqual(
    stdout.files.map((f) => f.offset),
    [4, 8]
  );
  for (const file of stdout.files) {
    if (process.platform !== 'win32') {
      assert.equal((await stat(file.path)).mode & 0o077, 0);
    }
    assert.deepEqual(
      await readFile(file.path),
      Buffer.from(text).subarray(file.offset, file.offset + 4)
    );
  }
});

test('rejected callback and storage failure preserve child exit and continue draining', async () => {
  const result = await executeCommand('head -c 262144 /dev/zero; exit 23', {
    attached: false,
    capture: {
      maxBytes: 128,
      directory: join(tmpdir(), 'absent-capture-dir', 'missing'),
    },
    async onStdout() {
      throw Object.assign(new Error('private'), { code: 'ENOSPC' });
    },
  });
  assert.equal(result.exitCode, 23);
  assert.equal(result.capture.stdout.bytes, 262144);
  assert.equal(result.stdout.length, 128);
  assert.deepEqual(result.capture.stdout.errors, ['storage', 'callback']);
});

test('oversize line and long replay retain a bounded window and the terminal event', () => {
  const stream = new JsonOutputStream();
  for (let n = 0; n < 70; n++) {
    stream.process({ chunk: 'x'.repeat(65536) });
  }
  const chunk = `${'{"type":"delta"}\n'.repeat(5000)}{"type":"turn.failed"}\n`;
  stream.process({ chunk: `\n${chunk}` });
  assert.equal(stream.getMessages().at(-1).type, 'turn.failed');
  assert.equal(stream.getMessages().length, 4096);
  assert.ok(stream.records.dropped > 0);
});

test('count more bytes than a JS string without allocating the stream', () => {
  const pipe = capturePipe('stdout', { maxBytes: 128 });
  const chunk = Buffer.alloc(65536, 65);
  const limit = Math.min(constants.MAX_STRING_LENGTH || 536870888, 536870888);
  for (let i = 0; i <= Math.floor(limit / chunk.length); i++) {
    pipe.append(chunk);
  }
  assert.ok(pipe.stats.bytes > limit);
  assert.equal(pipe.tail().length, 128);
  assert.equal(pipe.stats.offset, pipe.stats.bytes - 128);
});

test('ENOSPC during a write and rejected callback leave later native evidence readable', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fault-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stream = new JsonOutputStream({
    onMessage: async ({ message }) => {
      if (message.type === 'delta') {
        throw new Error('reject');
      }
    },
  });
  const capture = capturePipe(
    'stdout',
    {
      directory,
      openFile: () => ({
        writeFile() {
          throw Object.assign(new Error('full'), { code: 'ENOSPC' });
        },
        close() {},
      }),
    },
    async (chunk) => {
      stream.process({ chunk });
      await stream.drain();
    }
  );
  await capture.read([
    Buffer.from('{"type":"delta"}\n'),
    Buffer.from('{"type":"turn.failed"}\n'),
  ]);
  assert.deepEqual(capture.stats.errors, ['storage', 'callback']);
  assert.equal(stream.getMessages().at(-1).type, 'turn.failed');
  await stream.drain();
});

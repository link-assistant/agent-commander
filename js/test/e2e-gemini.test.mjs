import test from 'node:test';
import assert from 'node:assert/strict';
import { runGemini } from '../../scripts/js/e2e-gemini.mjs';

const success = '{"type":"result","status":"success"}\n';

test('Gemini live check requires a successful process and complete stream', () => {
  for (const response of [
    { error: new Error('ENOENT') },
    { error: new Error('ETIMEDOUT'), stdout: success },
    { status: 1, stdout: success },
    { status: 0, stdout: '' },
    { status: 0, stdout: '{"type":"message"}' },
    { status: 0, stdout: '{"type":"result","status":"error"}' },
    { status: 0, stdout: `{"type":"error"}\n${success}` },
  ]) {
    assert.throws(() => runGemini({}, () => response));
  }
});

test('Gemini live check uses the adapter with safe arguments', () => {
  runGemini(
    { TEST_MODEL: '3-flash', TEST_PROMPT: 'hi there' },
    (cmd, args, options) => {
      assert.equal(cmd, 'gemini');
      assert.ok(args.includes('gemini-3-flash-preview'));
      assert.ok(args.includes('hi there'));
      assert.ok(args.includes('stream-json'));
      assert.ok(!args.includes('--yolo'));
      assert.equal(options.timeout, 60000);
      return { status: 0, stdout: success };
    }
  );
});

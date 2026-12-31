import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URL, fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/start-agent.mjs', import.meta.url));
const fixtures = JSON.parse(
  readFileSync(
    new URL('../../rust/tests/fixtures/run-result.json', import.meta.url),
    'utf8'
  )
);

function run(fixture, ...flags) {
  const dir = mkdtempSync(join(tmpdir(), 'result-'));
  try {
    const tool = join(dir, 'tool');
    writeFileSync(
      tool,
      `#!/bin/sh
echo diagnostic >&2
cat <<'END'
${fixture.events.map(JSON.stringify).join('\n')}
END
`,
      { mode: 0o755 }
    );
    return spawnSync(
      'node',
      [
        cli,
        '--tool',
        fixture.tool,
        '--working-directory',
        dir,
        '--tool-executable',
        tool,
        '--prompt',
        'test',
        ...flags,
      ],
      { encoding: 'utf8', timeout: 15000 }
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const unix = { skip: process.platform === 'win32' };
for (const [i, fixture] of fixtures.entries()) {
  test(
    `start-agent --result-json ${i} ${fixture.tool} ${fixture.status}`,
    unix,
    () => {
      const { stdout, stderr, status } = run(fixture, '--result-json');
      const result = JSON.parse(stdout);
      const success = fixture.status === 'settled';
      assert.equal(status, success ? 0 : 1, stderr || stdout);
      assert.equal(result.status, fixture.status);
      assert.equal(result.success, success);
      assert.equal(result.tool, fixture.tool);
      assert.equal(result.exit_code, 0);
      if (fixture.outcome) {
        assert.equal(result.outcome, fixture.outcome);
      }
      const [{ message, finish_reason }] = result.choices;
      assert.equal(finish_reason, success ? 'stop' : null);
      assert.equal(message.role, 'assistant');
      assert.equal(message.content, fixture.content);
      assert.equal(message.reasoning_content, fixture.reasoning);
      assert.equal(result.tool_results.length, fixture.calls.length);
      assert.deepEqual(
        message.tool_calls.map(({ id, type, function: fn }, index) => {
          assert.equal(type, 'function');
          const receipt = result.tool_results[index];
          assert.equal(receipt.tool_call_id, id);
          return [
            id,
            fn.name,
            JSON.parse(fn.arguments),
            receipt.status,
            receipt.output,
          ];
        }),
        fixture.calls
      );
    }
  );
}

test('start-agent --json still streams native events', unix, () => {
  const { stdout, stderr } = run(fixtures[0], '--json');
  assert.match(stderr, /diagnostic/);
  assert.deepEqual(
    stdout.trim().split('\n').map(JSON.parse),
    fixtures[0].events
  );
});

test(
  'start-agent --result emits the normalized response as LiNo',
  unix,
  async () => {
    const { parseNotation } = await import('../src/notation.mjs');
    const { stdout, stderr, status } = run(fixtures[0], '--result');
    assert.equal(status, 0, stderr);
    assert.match(stdout, /^\(/);
    const result = parseNotation(stdout);
    assert.equal(result.status, fixtures[0].status);
    assert.equal(result.choices[0].message.content, fixtures[0].content);
    assert.equal(
      result.choices[0].message.reasoning_content,
      fixtures[0].reasoning
    );
  }
);

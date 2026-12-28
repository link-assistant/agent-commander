import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseNotation } from '../src/notation.mjs';
import { adapters } from '../src/connectors/native.mjs';
import { connectAgent } from '../src/connectors/session.mjs';

const prompt = 'Reply with OK. Do not use any tools.';
const dryRun = fileURLToPath(
  new globalThis.URL(
    '../../experiments/connectors/native-agent-dry-run.sh',
    import.meta.url
  )
);

async function submit(session, text) {
  await session.sendMessage(text);
  const complete = await session.waitForCompletion();
  assert.ok(!complete.error, 'Unexpected native error event');
}

async function exercise(options) {
  const { connector, tool, outputFormat } = options;
  const observed = new Set();
  const session = await connectAgent({
    timeoutMs: 60000,
    ...options,
    onEvent(event) {
      observed.add(event.type);
    },
  });
  try {
    console.log(
      tool,
      session.info.version,
      connector,
      outputFormat ?? session.info.output
    );
    if (session.info.capabilities.includes('queue')) {
      await session.sendMessage(prompt);
      assert.equal(
        (await session.sendMessage(prompt, { mode: 'queue' })).status,
        'queued'
      );
      assert.ok(!(await session.waitForCompletion()).error);
    } else {
      await submit(session, connector === 'file' ? '' : prompt);
    }
    if (session.info.capabilities.includes('successive')) {
      const id = session.sessionId;
      assert.ok(id, 'No session ID');
      await submit(session, prompt);
      assert.equal(session.sessionId, id);
    }
    assert.ok(observed.has('complete'));
    assert.ok(observed.has('result'), 'No result event');
  } finally {
    await session.close();
  }
}

const enabled =
  process.env.AGENT_COMMANDER_NATIVE_DRY_RUN === '1' &&
  process.platform !== 'win32';
for (const connector of ['print', 'pipe', 'file', 'json', 'stream-json']) {
  for (const outputFormat of connector === 'stream-json'
    ? ['opencode', 'claude']
    : ['opencode']) {
    test(
      `agent --dry-run ${connector} ${outputFormat}`,
      { skip: !enabled, timeout: 90000 },
      async () => {
        const workingDirectory = await mkdtemp(join(tmpdir(), 'native-dry-'));
        try {
          const options = {
            tool: 'agent',
            executable: dryRun,
            connector,
            outputFormat,
            readOnly: true,
            workingDirectory,
          };
          if (connector === 'file') {
            await writeFile(join(workingDirectory, 'prompt.txt'), prompt);
            options.promptFile = 'prompt.txt';
          }
          await exercise(options);
        } finally {
          await rm(workingDirectory, { recursive: true, force: true });
        }
      }
    );
  }
}

// Explicit opt-in configuration contains only the routes the operator owns
// and wishes to invoke. A real invocation can use provider credits.
const configured = process.env.AGENT_COMMANDER_NATIVE_ROUTES
  ? parseNotation(process.env.AGENT_COMMANDER_NATIVE_ROUTES)
  : [];
for (const { id, tools } of adapters) {
  for (const tool of tools) {
    const cases = configured.filter(
      (item) => item.tool === tool && item.connector === id
    );
    if (cases.length) {
      test(`configured native ${tool}/${id}`, { timeout: 300000 }, async () => {
        for (const options of cases) {
          await exercise(options);
        }
      });
    }
  }
}

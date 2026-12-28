// Opt-in with installed, authenticated clients. Each run can incur model charges.
// node examples/connectors/rpc-account.mjs agy acp
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectAgent } from '../../js/src/connectors/session.mjs';

const [tool, connector] = process.argv.slice(2);
assert.ok(tool && ['acp', 'mcp'].includes(connector), 'Expected TOOL acp|mcp');
const workingDirectory = await mkdtemp(join(tmpdir(), 'agent-test-'));
let session;
try {
  session = await connectAgent({
    tool,
    connector,
    workingDirectory,
    required: ['successive'],
    onEvent(event) {
      if (event.type === 'request') {
        return session.reply(event.requestId, 'reject');
      }
    },
  });
  console.log(tool, connector, session.info.version, session.info.server);
  let id;
  for (const prompt of [
    'Remember iris. Reply OK.',
    'Repeat the remembered word.',
  ]) {
    await session.sendMessage('Use no tools. ' + prompt);
    const done = await session.waitForCompletion();
    assert.ok(
      ['end_turn', 'completed', 'accepted'].includes(done.status),
      done.status
    );
    id ??= session.sessionId;
    assert.ok(id);
    assert.equal(session.sessionId, id);
    console.log(done.status);
  }
} finally {
  await session?.close();
  await rm(workingDirectory, { recursive: true, force: true });
}

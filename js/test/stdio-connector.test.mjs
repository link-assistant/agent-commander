import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmod,
  copyFile,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, URL } from 'node:url';
import { agent, reasoningContent } from '../src/index.mjs';
import { runResult } from '../src/run-result.mjs';

const prompt = 'line one\n"quoted" $HOME ü\u2028end\n';
const unix = { skip: process.platform === 'win32' };

async function launch(t, tool, scenario = 'success') {
  const workingDirectory = await mkdtemp(join(tmpdir(), 'stdio-test-'));
  t.after(() => rm(workingDirectory, { recursive: true, force: true }));
  const executable = join(workingDirectory, tool);
  await copyFile(
    new URL('../../rust/tests/fixtures/stdio-peer.py', import.meta.url),
    executable
  );
  await chmod(executable, 0o700);
  await writeFile(join(workingDirectory, 'prompt'), prompt);
  await writeFile(join(workingDirectory, 'scenario'), scenario);
  const configFiles = ['global', 'trial'].map((name) =>
    fileURLToPath(
      new URL(`../../examples/config/${name}.lino`, import.meta.url)
    )
  );
  const controller = agent({
    tool,
    workingDirectory,
    configFiles,
    discoverConfig: false,
    ...(tool === 'codex'
      ? { promptFile: 'prompt', readOnly: true, jsonSchema: { type: 'object' } }
      : { prompt }),
    model: 'vendor/model',
    systemPrompt: 'guidance',
    ...(scenario === 'stall' ? { timeoutMs: 250 } : {}),
    toolOptions: { executable },
  });
  const events = [];
  await controller.start({
    attached: false,
    onMessage: (event) => events.push(event),
  });
  const result =
    scenario === 'cancel' ? await controller.cancel() : await controller.stop();
  const read = (name) => readFile(join(workingDirectory, name), 'utf8');
  return { result, read, events };
}

test(
  'Codex app-server checks policy before sending private turn data',
  unix,
  async (t) => {
    const { result, read, events } = await launch(t, 'codex');
    assert.equal(result.metadata.success, true, result.output.plain);
    assert.equal(result.sessionId, 'thread');
    assert.deepEqual(result.metadata.structuredOutput, { ok: true });
    assert.deepEqual(JSON.parse(await read('argv')), [
      'app-server',
      '--listen',
      'stdio://',
      '-c',
      'agents.max_concurrent_threads_per_session=256',
    ]);
    const requests = (await read('requests'))
      .trim()
      .split('\n')
      .map(JSON.parse);
    assert.equal(requests[2].params.sandbox, 'read-only');
    assert.equal(requests[2].params.approvalPolicy, 'never');
    assert.equal(requests[2].params.model, 'vendor/model');
    assert.equal(requests[2].params.developerInstructions, 'guidance');
    assert.deepEqual(requests[3].params, {
      threadId: 'thread',
      input: [{ type: 'text', text: prompt }],
      effort: 'high',
      outputSchema: { type: 'object' },
    });
    assert.equal(await read('prompt'), prompt);
    assert.deepEqual(events, result.output.parsed);
    const response = runResult(result);
    assert.equal(response.choices[0].message.content, '{"ok":true}');
    assert.equal(reasoningContent(result), 'Check.\nReady.\nSummary.\nDetail.');
    assert.equal(response.tool_results[0].output, 'ok');
    const unsafe = await launch(t, 'codex', 'unsafe');
    assert.equal(unsafe.result.metadata.success, false);
    assert.doesNotMatch(await unsafe.read('requests'), /turn\/start/);
  }
);

test(
  'Pi RPC keeps stdin open across retries and streams through settlement',
  unix,
  async (t) => {
    const { result, read, events } = await launch(t, 'pi');
    assert.equal(result.metadata.success, true, result.output.plain);
    assert.deepEqual(JSON.parse(await read('argv')), [
      '--mode',
      'rpc',
      '--no-session',
      '--model',
      'vendor/model',
      '--system-prompt',
      'guidance',
    ]);
    assert.equal(
      JSON.parse((await read('requests')).split('\n')[0]).message,
      prompt
    );
    assert.equal(events.at(-1).type, 'agent_settled');
    const response = runResult(result);
    assert.equal(response.choices[0].message.content, 'answer');
    assert.equal(reasoningContent(result), 'Check.');
    assert.equal(response.tool_results[0].output, 'ok');
    assert.equal(
      events.find((e) => e.type === 'message_update').text,
      'first\u2028second'
    );
  }
);

test(
  'Stdio rejects premature EOF and aborted turns and respects deadlines',
  unix,
  async (t) => {
    for (const scenario of [
      'eof',
      'malformed',
      'reject',
      'aborted',
      'cancel',
      'stall',
    ]) {
      const { result, events } = await launch(t, 'pi', scenario);
      if (scenario === 'reject') {
        assert.equal(events[0].error, 'rejected');
      }
      assert.equal(result.metadata.success, false, scenario);
      if (scenario === 'stall') {
        assert.equal(result.metadata.errorType, 'timeout');
      }
    }
  }
);

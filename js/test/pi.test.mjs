import { URL } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agent, buildAgentCommand } from '../src/index.mjs';
import { getTool, isToolSupported } from '../src/tools/index.mjs';
import { buildAgentTuiLaunch } from '../src/tui.mjs';

test('Pi keeps interactive, print and JSON launches separate', () => {
  const options = { tool: 'pi', workingDirectory: '.', model: 'vendor/model' };
  assert.ok(isToolSupported({ toolName: 'pi' }));
  const pi = getTool({ toolName: 'pi' });
  assert.deepEqual(pi.buildArgs({ prompt: 'hi' }), ['--print', 'hi']);
  assert.deepEqual(pi.buildArgs({ prompt: 'hi', json: true }), [
    '--mode',
    'json',
    'hi',
  ]);
  assert.deepEqual(buildAgentTuiLaunch(options).args, [
    '--model',
    options.model,
  ]);
  assert.doesNotMatch(buildAgentCommand(options), /--print|--mode\b/);
});

test(
  'Pi gateway isolates credentials and requires a complete JSON stream',
  { skip: process.platform === 'win32', timeout: 15000 },
  async (t) => {
    const workingDirectory = await mkdtemp(join(tmpdir(), 'pi-test-'));
    t.after(() => rm(workingDirectory, { recursive: true, force: true }));
    const executable = join(workingDirectory, 'pi');
    await copyFile(
      new URL('../../rust/tests/fixtures/pi.sh', import.meta.url),
      executable
    );
    await chmod(executable, 0o700);
    for (const scenario of ['success', 'retry', 'error', 'exit']) {
      const controller = agent({
        tool: 'pi',
        workingDirectory,
        model: 'vendor/model',
        prompt: 'hi',
        json: true,
        gateway: { router: 'https://router.example', tokenEnv: 'ROUTER_TOKEN' },
        toolOptions: {
          executable,
          env: {
            ROUTER_TOKEN: 'synthetic-secret',
            SCENARIO: scenario,
            PI_CODING_AGENT_DIR: workingDirectory,
          },
        },
      });
      await controller.start({ attached: false });
      const result = await controller.stop();
      assert.equal(result.sessionId, 'pi-session', result.output.plain);
      assert.equal(result.metadata.success, scenario === 'success', scenario);
      const dir = await readFile(join(workingDirectory, 'directory'), 'utf8');
      assert.ok(!existsSync(dir));
      const config = JSON.parse(
        await readFile(join(workingDirectory, 'observed.json'), 'utf8')
      );
      assert.deepEqual(config.providers.agent_commander_gateway, {
        baseUrl: 'https://router.example/api/services/openai/v1',
        api: 'openai-completions',
        apiKey: '$ROUTER_TOKEN',
        models: [{ id: 'vendor/model' }],
      });
    }
  }
);

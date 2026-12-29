import {
  parseNotation,
  stringifyNotation,
  normalizeArguments,
} from '../src/notation.mjs';
import { inspectConfig } from '../src/config/index.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { Parser, resolveReferences } from 'links-notation';

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const config = (name) => path(`../../examples/config/${name}`);
const read = (file) => readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
const document = (name) => read(config(`${name}.lino`));
const graph = (name) => resolveReferences(new Parser().parse(document(name)));

test('check the exact issue examples, including the inline shell argument', () => {
  const { body } = JSON.parse(
    read(path('../../dev/log/issues/103/pulls/104/issue.json'))
  );
  const [global, trial] = [...body.matchAll(/```lino\n([\s\S]*?)```/g)].map(
    (m) => m[1]
  );
  assert.equal(document('global'), global);
  assert.equal(document('trial'), trial);
  assert.equal(
    document('inline').trim(),
    body.match(/--config-lino '([^']+)'/)[1]
  );
  const files = ['global', 'trial', 'inline', 'shared'].map((name) =>
    config(`${name}.lino`)
  );
  const output = execFileSync(
    'node',
    [
      path('../node_modules/links-notation/bin/lino-check.js'),
      '--json',
      ...files,
    ],
    { encoding: 'utf8', timeout: 15000 }
  );
  assert.deepEqual(
    JSON.parse(output).map((item) => item.diagnostics),
    [[], [], [], []]
  );
});

test('ordinary statements have ordered references and no named definitions', () => {
  const expected = JSON.parse(read(config('graph.json')));
  assert.deepEqual(
    Object.values(expected).map((rows) => rows.length),
    [9, 5, 1]
  );
  for (const [name, rows] of Object.entries(expected)) {
    const { nodes, roots } = graph(name);
    assert.deepEqual(
      nodes.filter((node) => node.defined && node.id !== null),
      []
    );
    const actual = roots.map((handle) => {
      const node = nodes[handle];
      assert.equal(node.id, null);
      return node.values.map((child) => nodes[child].id);
    });
    assert.deepEqual(actual, rows);
  }
});

test('both uses resolve to the same policy by identity', () => {
  const { nodes, roots, byId } = graph('shared');
  const policy = byId.get('review-policy');
  assert.equal(roots[0], policy);
  assert.equal(nodes[policy].defined, true);
  assert.deepEqual(
    roots.slice(1).map((handle) => nodes[handle].values[3]),
    [policy, policy]
  );
});

for (const [tool, spec] of Object.entries(
  JSON.parse(read(config('adapters.json')))
)) {
  test(
    `${tool} receives the inspected settings and only its own overrides`,
    {
      skip: process.platform === 'win32',
      timeout: 30000,
    },
    (t) => {
      const cwd = mkdtempSync(join(tmpdir(), 'ac-config-'));
      t.after(() => rmSync(cwd, { recursive: true, force: true }));
      const executable = join(cwd, 'probe');
      writeFileSync(
        executable,
        read(path('../../rust/tests/fixtures/config-probe.sh')),
        { mode: 0o700 }
      );
      const cli = path('../bin/start-agent.mjs');
      const env = { ...process.env };
      delete env.AC_CONFIG_PROBE;
      const run = (args) =>
        execFileSync('node', [cli, ...args], {
          cwd,
          env,
          encoding: 'utf8',
          timeout: 15000,
        });
      const args = [
        '--no-config',
        '--tool',
        tool,
        '--working-directory',
        cwd,
        '--config',
        config('global.lino'),
        '--config',
        config('adapters.lino'),
        '--prompt',
        'literal config-free prompt',
        '--tool-executable',
        executable,
      ];
      if (tool === 'claude') {
        args.push('--profile', 'review');
      }
      const { values, sources } = parseNotation(
        run([...args, '--show-config'])
      );
      assert.equal(values.model, spec.model, tool);
      assert.equal(values.json, true);
      assert.equal(values['timeout-ms'], tool === 'claude' ? 300000 : 900000);
      assert.equal(sources['timeout-ms'].line, tool === 'claude' ? 9 : 2);
      run(args);
      const argv = read(join(cwd, 'argv')).trimEnd().split('\n');
      assert.equal(
        argv[argv.indexOf(tool === 'gemini' ? '-m' : '--model') + 1],
        spec.model
      );
      for (const arg of spec.args) {
        assert.ok(argv.includes(arg), `${tool}: ${argv}`);
      }
      assert.equal(argv.includes('--no-session'), tool === 'pi');
      assert.equal(
        read(join(cwd, 'environment')),
        tool === 'pi' ? 'private-pi' : ''
      );
      assert.equal(
        argv.some((arg) => arg.includes('max_concurrent_threads')),
        tool === 'codex'
      );
      if (tool === 'codex') {
        assert.equal(
          read(join(cwd, 'stdin')).trimEnd(),
          'literal config-free prompt'
        );
      }
      if (tool === 'claude') {
        assert.ok(!argv.includes('--dangerously-skip-permissions'));
      }
    }
  );
}

for (const [index, { args, overlay, values }] of JSON.parse(
  read(config('scenarios.json'))
).entries()) {
  test(`configuration layers example ${index + 1}`, { timeout: 20000 }, (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'ac-layers-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    for (const folder of ['agent-commander', '.agent-commander']) {
      mkdirSync(join(cwd, folder));
    }
    const global = join(cwd, 'agent-commander', 'config.lino');
    writeFileSync(global, document('global'));
    writeFileSync(
      join(cwd, '.agent-commander', 'config.lino'),
      'tool claude timeout-ms 42s\ndefaults json false'
    );
    for (const name of ['global', 'trial', 'shared']) {
      writeFileSync(join(cwd, `${name}.lino`), document(name));
    }
    const env = {
      ...process.env,
      XDG_CONFIG_HOME: cwd,
      AGENT_COMMANDER_CONFIG: overlay ? 'trial.lino' : '',
    };
    const result = parseNotation(
      execFileSync(
        'node',
        [
          path('../bin/start-agent.mjs'),
          '--show-config',
          '--working-directory',
          '.',
          ...args,
        ],
        { cwd, env, encoding: 'utf8', timeout: 15000 }
      )
    );
    for (const [name, value] of Object.entries(values)) {
      assert.equal(result.values[name], value, `${name}: ${args}`);
      assert.ok(result.sources[name]?.source);
    }
    assert.equal(read(global), document('global'));
    assert.equal(read(join(cwd, 'trial.lino')), document('trial'));
  });
}

test('nested codec settings use the same schema, scope, source lines and resets', () => {
  const options = {
    tool: 'claude',
    configFiles: config('object.lino'),
    discoverConfig: false,
    profile: 'review',
  };
  const { values, sources } = inspectConfig(options);
  assert.equal(values['timeout-ms'], 300000);
  assert.equal(sources['timeout-ms'].line, 26);
  assert.equal(values['close-timeout-ms'], 0);
  assert.equal(values.model, 'sonnet');
  assert.deepEqual(values['add-dir'], ['docs and examples', 'src']);
  const override = { defaults: { json: false, model: null } };
  for (const configLino of [
    stringifyNotation(override),
    JSON.stringify(override),
  ]) {
    const reset = inspectConfig({ ...options, configLino });
    assert.equal(reset.values.json, false);
    assert.equal(reset.values.model, undefined);
  }
  assert.equal(
    inspectConfig({ ...options, tool: 'codex' }).values[
      'native.agents.max_concurrent_threads_per_session'
    ],
    256
  );
  assert.throws(
    () =>
      inspectConfig({
        ...options,
        configLino: '(\n defaults (\n  timeout-ms bad\n )\n)',
      }),
    /inline:1:3: timeout-ms/
  );
  assert.throws(
    () =>
      inspectConfig({
        ...options,
        configLino: '(\n json false\n json true\n)',
      }),
    /duplicate/
  );
});

test('argument objects preserve prompt boundaries and default to LiNo with explicit JSON compatibility', () => {
  const args = stringifyNotation(
    {
      tool: 'claude',
      noConfig: true,
      showConfig: true,
      prompt: '--connector',
      configLino: { defaults: { timeoutMs: '2m' } },
    },
    true
  );
  const run = (...flags) =>
    execFileSync(
      'node',
      [path('../bin/start-agent.mjs'), '--args-lino', args, ...flags],
      { encoding: 'utf8', timeout: 15000 }
    );
  const output = run();
  assert.ok(output.startsWith('('));
  const result = parseNotation(output);
  assert.equal(result.values['timeout-ms'], 120000);
  assert.equal(result.values.prompt, '[REDACTED]');
  assert.deepEqual(JSON.parse(run('--format', 'json')), result);
  assert.deepEqual(normalizeArguments(['--prompt', '(a b)']), [
    '--prompt',
    '(a b)',
  ]);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { performance } from 'node:perf_hooks';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import {
  agent,
  checkConfig,
  createConfigScope,
  inspectConfig,
} from '../src/index.mjs';
import { parseStartAgentArgs } from '../src/cli-parser.mjs';

const cli = fileURLToPath(new URL('../bin/start-agent.mjs', import.meta.url));
const base = { tool: 'claude', discoverConfig: false };
function inspect(configLino, options = {}) {
  return inspectConfig({ ...base, configLino, ...options });
}
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-lino-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function file(dir, name, text) {
  const path = join(dir, name);
  writeFileSync(path, text, { mode: 0o600 });
  return path;
}

test('a scoped call merges independent documents by profile, tool and explicit API precedence', (t) => {
  const dir = directory(t);
  const first = file(
    dir,
    'first.lino',
    [
      'p: (timeout-ms 2m)',
      'profile review uses p',
      'tool claude model low',
      'defaults add-dir one two',
      'defaults json true',
      'defaults close-timeout-ms 10',
    ].join('\n')
  );
  const second = file(
    dir,
    'second.lino',
    [
      'p: (timeout-ms 8s)',
      'defaults uses p',
      'tool claude model high',
      'defaults model common',
      'profile review tool claude add-dir three four',
      'profile review add-dir lower',
      'defaults strict-mcp-config true',
    ].join('\n')
  );
  const scope = createConfigScope({
    ...base,
    profile: 'review',
    configFiles: [first, second],
  });
  const before = scope.inspectConfig();
  assert.deepEqual(before.values['add-dir'], ['three', 'four']);
  assert.equal(before.values.model, 'high');
  assert.equal(before.values['timeout-ms'], 120000);
  assert.deepEqual(before.sources['timeout-ms'], { source: first, line: 1 });
  const during = scope.inspectConfig({
    configLino: [
      'defaults timeout-ms 1h\ndefaults reset add-dir',
      'defaults model inline',
    ],
    strictMcpConfig: false,
    model: 'explicit',
    json: false,
    closeTimeoutMs: 0,
  });
  assert.equal(during.values['timeout-ms'], 3600000);
  assert.equal(during.values.json, false);
  assert.equal(during.values['strict-mcp-config'], false);
  assert.equal(during.values['close-timeout-ms'], 0);
  assert.equal(during.values.model, 'explicit');
  assert.equal(during.values['add-dir'], undefined);
  assert.deepEqual(during.sources.model, { source: 'api', line: 0 });
  assert.deepEqual(scope.inspectConfig(), before);
  assert.deepEqual(checkConfig(first), { valid: true });
});

test('profile uses resolve by decoded identity, including forward references', () => {
  const docs = [
    'profile review uses "p"',
    'profile audit uses p',
    '# comment',
    'p:',
    '  uses shared',
    'shared:',
    '  read-only true',
    '  model ordinary',
  ].join('\r\n');
  for (const profile of ['review', 'audit']) {
    const { values, sources } = inspect(docs, { profile });
    assert.equal(values['read-only'], true);
    assert.equal(values.model, 'ordinary');
    assert.equal(sources.model.line, 8);
  }
  assert.throws(
    () => inspect(['defaults uses p', 'p: (json true)\ndefaults uses p']),
    /inline:1:1: uses/
  );
});

test('malformed relations and unreachable, conflicting, or cyclic definitions identify the source', () => {
  for (const [doc, reason] of [
    ['defaults: (timeout-ms 2s)', /anonymous/],
    ['unused: (model a)', /unused/],
    ['p: (json true)\np: (json false)', /:2: duplicate/],
    ['a: (uses b)\nb: (uses a)\ndefaults uses a', /:2: cycle/],
    ['defaults uses missing', /defined policy/],
    ['schema 2', /schema 1/],
    ['defaults timeout-ms 0', /timeout-ms/],
    ['defaults json 0', /true or false/],
    ['defaults model a b', /one value/],
    ['defaults temperature NaN', /temperature/],
    [
      'tool codex native agents.max_concurrent_threads_per_session bad',
      /positive/,
    ],
    ['defaults native arg --verbose', /require a tool/],
    ['defaults json-schema bad', /JSON Schema/],
    ['defaults reasoning-effort "invalid effort"', /reasoning-effort/],
    ['defaults mcp-config (nested value)', /nested/],
    ['defaults not-a-setting x', /unknown setting/],
  ]) {
    assert.throws(() => inspect(doc), reason, doc);
  }
});

test('inspection validates tool protections, connectors, and unsupported settings without a launch', () => {
  for (const [tool, configLino, reason] of [
    ['pi', 'defaults read-only true', /inline:1:1: read-only/],
    [
      'gemini',
      'defaults reasoning-effort high',
      /inline:1:1: reasoning-effort/,
    ],
    ['claude', 'defaults connector rpc', /connector/],
    ['codex', 'defaults protocol http', /protocol/],
    [
      'codex',
      'defaults sandbox danger-full-access\ndefaults read-only true',
      /read-only sandbox/,
    ],
    ['codex', 'defaults timeout-ms 10s\ndefaults detached true', /timeout-ms/],
    [
      'opencode',
      'defaults endpoint "https://example.org"\ndefaults read-only true',
      /shared server/,
    ],
    ['undefined-adapter', 'defaults json true', /Unknown tool/],
  ]) {
    assert.throws(() => inspect(configLino, { tool }), reason);
  }
  for (const setting of [
    'tool-executable bad',
    'native arg --sandbox danger-full-access',
    'native env PATH bad',
    'native agents.override value',
  ]) {
    assert.throws(
      () => inspect(`tool codex ${setting}`, { tool: 'codex', readOnly: true }),
      /raw options/
    );
  }
  assert.equal(
    inspect('tool gemini sandbox true', { tool: 'gemini' }).values.sandbox,
    true
  );
  assert.equal(
    inspect('tool opencode endpoint "https://example.org"', {
      tool: 'opencode',
    }).values.transport,
    'http'
  );
});

test('inspection, parser errors and dry runs exclude sensitive values', () => {
  const secret = 'do-not-print-this';
  const configLino = `tool claude native env API_TOKEN ${secret}\ntool claude native arg --key ${secret}`;
  const report = inspect(configLino);
  assert.doesNotThrow(() =>
    inspect('defaults prompt ""\ntool claude native env EMPTY ""')
  );
  assert.equal(report.values['native.env.API_TOKEN'], '[REDACTED]');
  assert(!JSON.stringify(report).includes(secret));
  for (const invalid of [
    `defaults model (${secret}`,
    `defaults endpoint "https://user:${secret}@example.org"`,
  ]) {
    assert.throws(
      () => inspect(invalid),
      (e) => e.message.includes('inline:1:1') && !String(e).includes(secret)
    );
  }
  const output = execFileSync(
    'node',
    [
      cli,
      '--no-config',
      '--tool',
      'claude',
      '--working-directory',
      '.',
      '--config-lino',
      configLino,
      '--dry-run',
    ],
    { encoding: 'utf8', timeout: 15000 }
  );
  assert(!output.includes(secret));
  assert(output.includes('[REDACTED]'));
});

// Each case gets a fresh environment and a separate test deadline. Six cold
// Node starts used to share Bun's five-second default on hosted Macs.
for (const { scenario, model, trust, overlay, disable, files, inline } of [
  { scenario: 'XDG without project trust', model: 'global' },
  { scenario: 'project trust', trust: true, model: 'project' },
  {
    scenario: 'environment overlay',
    trust: true,
    overlay: true,
    model: 'overlay',
  },
  {
    scenario: '--no-config',
    trust: true,
    overlay: true,
    disable: true,
    model: undefined,
  },
  {
    scenario: 'repeated files',
    trust: true,
    overlay: true,
    files: true,
    model: 'b',
  },
  {
    scenario: 'inline text and explicit flags',
    trust: true,
    overlay: true,
    files: true,
    inline: true,
    model: 'inline',
  },
]) {
  test(`discovery honors ${scenario}`, (t) => {
    const dir = directory(t);
    const global = join(dir, 'agent-commander');
    const project = join(dir, '.agent-commander');
    mkdirSync(global);
    mkdirSync(project);
    file(global, 'config.lino', 'defaults model global\ndefaults json true');
    file(project, 'config.lino', 'defaults model project');
    const env = { ...process.env, XDG_CONFIG_HOME: dir };
    delete env.AGENT_COMMANDER_CONFIG;
    if (overlay) {
      env.AGENT_COMMANDER_CONFIG = file(
        dir,
        'env.lino',
        'defaults model overlay'
      );
    }
    const args = [
      cli,
      '--show-config',
      '--format',
      'json',
      '--tool',
      'claude',
      '--working-directory',
      dir,
    ];
    if (trust) {
      args.push('--trust-project-config');
    }
    if (disable) {
      args.push('--no-config');
    }
    if (files) {
      for (const name of ['a', 'b']) {
        args.push(
          '--config',
          file(dir, `${name}.lino`, `defaults model ${name}`)
        );
      }
    }
    if (inline) {
      args.push(
        '--config-lino',
        'defaults model inline',
        '--no-json',
        '--close-timeout-ms',
        '0'
      );
    }
    const started = performance.now();
    const { values } = JSON.parse(
      execFileSync('node', args, { env, encoding: 'utf8', timeout: 15000 })
    );
    if (process.env.CLI_TEST_DEBUG === '1') {
      console.error(
        `[show-config] ${scenario} took ${Math.round(performance.now() - started)}ms`
      );
    }
    assert.equal(values.model, model);
    if (inline) {
      assert.equal(values.json, false);
      assert.equal(values['close-timeout-ms'], 0);
    }
    if (overlay) {
      assert.equal(
        readFileSync(env.AGENT_COMMANDER_CONFIG, 'utf8'),
        'defaults model overlay'
      );
    }
  });
}

test('repeated config flags still require a value', () => {
  for (const key of ['--config', '--config-lino']) {
    assert.throws(
      () => parseStartAgentArgs([key, 'first', key]),
      /requires a value/
    );
  }
});

test(
  'concurrent scoped live input sessions retain distinct settings and protocol stdin',
  {
    skip:
      process.platform === 'win32' || typeof globalThis.Deno !== 'undefined',
  },
  async (t) => {
    const dir = directory(t);
    const executable = join(dir, 'stream');
    writeFileSync(
      executable,
      `#!/bin/bash
while IFS= read -r frame; do
  printf '{"type":"echo","tag":"%s","frame":%s}\\n' "$TAG" "$frame"
  printf '{"type":"result","subtype":"success","result":"sent"}\\n'
done
`,
      { mode: 0o700 }
    );
    const scope = createConfigScope({
      ...base,
      workingDirectory: dir,
      toolOptions: { executable },
      configLino:
        'defaults live-input true\ndefaults json true\ndefaults attached false',
    });
    await Promise.all(
      ['alpha', 'beta'].map(async (tag) => {
        const controller = scope.agent({
          prompt: tag,
          configLino: `tool claude native env TAG ${tag}`,
        });
        await controller.start();
        controller.sendMessage(`${tag}-second`);
        controller.endInput();
        const { output } = await controller.stop();
        const frames = output.parsed.filter((item) => item.type === 'echo');
        assert.deepEqual(
          frames.map((item) => item.tag),
          [tag, tag]
        );
        assert.deepEqual(
          frames.map((item) => item.frame.message.content),
          [tag, `${tag}-second`]
        );
      })
    );
    assert.equal(scope.inspectConfig().values['native.env.TAG'], undefined);
    assert.throws(
      () =>
        agent({
          ...base,
          workingDirectory: dir,
          configLino: 'defaults timeout-ms bad',
        }),
      /timeout-ms/
    );
  }
);

test('gateway model can come from the existing child configuration', () => {
  const native = JSON.stringify({
    model: 'local-model',
    private: 'secret text',
  });
  const configLino =
    "defaults gateway-token-env TEST_TOKEN\ndefaults gateway-base-url 'https://example.invalid/v1'";
  for (const [tool, name] of [
    ['agent', 'LINK_ASSISTANT_AGENT_CONFIG_CONTENT'],
    ['opencode', 'OPENCODE_CONFIG_CONTENT'],
  ]) {
    const report = inspect(configLino, {
      tool,
      toolOptions: { env: { [name]: native } },
    });
    assert.ok(!JSON.stringify(report).includes('secret text'));
    assert.throws(
      () => inspect(configLino, { tool, toolOptions: { env: {} } }),
      /model/
    );
  }
});

test('planning cannot downgrade an independent read-only policy', () => {
  for (const tool of ['agy', 'antigravity', 'agent']) {
    const call = { tool, planOnly: true };
    assert.doesNotThrow(() => inspect('defaults json true', call));
    assert.throws(
      () => inspect('defaults read-only true', call),
      /inline:1:1: read-only/
    );
  }
});

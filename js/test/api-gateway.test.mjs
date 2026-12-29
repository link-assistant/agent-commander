/**
 * Tests for the API gateway launch option (issue #65): route claude or codex
 * through a gateway such as link-assistant/router by base URL and the name of
 * the variable holding the token; the token value never reaches argv.
 */

import { test } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import {
  agent,
  buildAgentCommand,
  buildChildEnvironment,
  claudeGatewaySettings,
  codexGatewayOverrides,
  getLaunchCapabilities,
  getTool,
  normalizeGateway,
  resolveGateway,
  ROUTER_SERVICE_PATHS,
} from '../src/index.mjs';
import { tools } from '../src/tools/index.mjs';
import { prepareCompatibleGateway } from '../src/openai-compatible-gateway.mjs';
import {
  parseStartAgentArgs,
  validateStartAgentOptions,
} from '../src/cli-parser.mjs';

const isDeno = typeof globalThis.Deno !== 'undefined';
const onLinux = process.platform === 'linux' && !isDeno;
const ROUTER = { router: 'https://router.example/', tokenEnv: 'ROUTER_TOKEN' };
const base = { workingDirectory: '/tmp', prompt: 'hi' };
const cliPath = fileURLToPath(
  new URL('../bin/start-agent.mjs', import.meta.url)
);

const CODEX_ROUTER_OVERRIDES = [
  'model_provider="agent_commander_gateway"',
  'model_providers.agent_commander_gateway.name="agent-commander gateway"',
  'model_providers.agent_commander_gateway.base_url="https://router.example/api/services/codex/v1"',
  'model_providers.agent_commander_gateway.env_key="ROUTER_TOKEN"',
  'model_providers.agent_commander_gateway.wire_api="responses"',
  // link-assistant/router serves POST <base_url>/alpha/search (issue #74).
  'model_providers.agent_commander_gateway.supports_standalone_web_search=true',
];

test('gateway translates LiNo child settings to native JSON', () => {
  const env = {
    OPENCODE_CONFIG_CONTENT:
      '(\n model "vendor/model"\n permission (\n  edit "deny"\n )\n)',
  };
  assert.equal(
    prepareCompatibleGateway({ tool: 'opencode', gateway: ROUTER, env }),
    'agent_commander_gateway/vendor/model'
  );
  assert.deepEqual(JSON.parse(env.OPENCODE_CONFIG_CONTENT).permission, {
    edit: 'deny',
  });
});

test('gateway capability is reported for Claude, Codex, Agent, OpenCode and Pi', () => {
  const supported = Object.values(tools)
    .filter((tool) => getLaunchCapabilities(tool).gateway)
    .map((tool) => tool.name)
    .sort();
  assert.deepStrictEqual(supported, [
    'agent',
    'claude',
    'codex',
    'opencode',
    'pi',
  ]);
});

test('claude maps the gateway to ANTHROPIC_BASE_URL and an apiKeyHelper', () => {
  const command = buildAgentCommand({
    ...base,
    tool: 'claude',
    gateway: ROUTER,
  });
  assert.ok(
    command.includes(
      'env -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_API_KEY -u CLAUDE_CODE_USE_BEDROCK -u CLAUDE_CODE_USE_VERTEX -u CLAUDE_CODE_USE_FOUNDRY ANTHROPIC_BASE_URL=https://router.example/api/services/anthropic claude --settings '
    ),
    command
  );
  assert.strictEqual(
    claudeGatewaySettings('ROUTER_TOKEN'),
    '{"apiKeyHelper":"printenv ROUTER_TOKEN"}'
  );
  // The token variable itself is never unset, even if it shadows a
  // higher-precedence Claude credential name.
  const own = buildAgentCommand({
    ...base,
    tool: 'claude',
    gateway: {
      baseUrl: 'http://127.0.0.1:8080',
      tokenEnv: 'ANTHROPIC_API_KEY',
    },
  });
  assert.doesNotMatch(own, /-u ANTHROPIC_API_KEY/);
  assert.match(own, /-u ANTHROPIC_AUTH_TOKEN/);
  assert.match(own, /ANTHROPIC_BASE_URL=http:\/\/127\.0\.0\.1:8080 claude/);
});

test('codex maps the gateway to a custom model provider', () => {
  const args = getTool({ toolName: 'codex' }).buildArgs({
    prompt: 'hi',
    gateway: ROUTER,
  });
  const overrides = [];
  args.forEach((arg, index) => {
    if (arg === '-c') {
      overrides.push(args[index + 1]);
    }
  });
  assert.deepStrictEqual(overrides, CODEX_ROUTER_OVERRIDES);
  assert.deepStrictEqual(
    codexGatewayOverrides({
      baseUrl: 'http://127.0.0.1:8080/v1',
      tokenEnv: 'GW_TOKEN',
    })[2],
    'model_providers.agent_commander_gateway.base_url="http://127.0.0.1:8080/v1"'
  );
});

test('router preset derives each tool path and strips trailing slashes', () => {
  assert.deepStrictEqual(ROUTER_SERVICE_PATHS, {
    claude: '/api/services/anthropic',
    codex: '/api/services/codex/v1',
    agent: '/api/services/openai/v1',
    opencode: '/api/services/openai/v1',
    pi: '/api/services/openai/v1',
  });
  assert.deepStrictEqual(resolveGateway(ROUTER, 'claude'), {
    baseUrl: 'https://router.example/api/services/anthropic',
    tokenEnv: 'ROUTER_TOKEN',
    standaloneWebSearch: true,
  });
  assert.deepStrictEqual(
    resolveGateway({ baseUrl: 'http://gw:8080/v1//', tokenEnv: 'T' }, 'codex'),
    { baseUrl: 'http://gw:8080/v1', tokenEnv: 'T', standaloneWebSearch: false }
  );
  assert.throws(
    () => resolveGateway(ROUTER, 'gemini'),
    /Tool "gemini" has no link-assistant\/router service path/
  );
});

test('tools without a gateway mapping reject the option by name', () => {
  for (const tool of ['gemini', 'qwen']) {
    assert.throws(
      () => buildAgentCommand({ ...base, tool, gateway: ROUTER }),
      new RegExp(
        `Tool "${tool}" does not support an API gateway \\(--gateway-base-url / --gateway-router\\)\\. Choose one of: claude, codex, opencode, agent, pi; or omit the option\\.`
      )
    );
  }
});

test('gateway validation rejects malformed options', () => {
  for (const [gateway, pattern] of [
    ['https://x', /must be an object/],
    [{ tokenEnv: 'T' }, /exactly one of baseUrl/],
    [
      { baseUrl: 'https://a', router: 'https://b', tokenEnv: 'T' },
      /exactly one of baseUrl/,
    ],
    [{ baseUrl: 'https://a' }, /tokenEnv.*must name an environment variable/],
    [
      { baseUrl: 'https://a', tokenEnv: 'BAD-NAME' },
      /must name an environment variable/,
    ],
    [{ baseUrl: 'ftp://a', tokenEnv: 'T' }, /baseUrl.*http\(s\) URL/],
    [{ baseUrl: 'https://u:p@a', tokenEnv: 'T' }, /without credentials/],
    [{ baseUrl: 'https://a/?key=s', tokenEnv: 'T' }, /query/],
    [{ router: 'https://a/#x', tokenEnv: 'T' }, /router.*fragment/],
    [{ baseUrl: 'https://a b', tokenEnv: 'T' }, /http\(s\) URL/],
    [{ baseUrl: 'https:///path', tokenEnv: 'T' }, /http\(s\) URL/],
    [
      { ...ROUTER, standaloneWebSearch: 'yes' },
      /standaloneWebSearch.*must be a boolean/,
    ],
  ]) {
    assert.throws(() => normalizeGateway(gateway), pattern);
    assert.throws(
      () => buildAgentCommand({ ...base, tool: 'claude', gateway }),
      pattern
    );
  }
  assert.deepStrictEqual(normalizeGateway(ROUTER), {
    baseUrl: null,
    router: 'https://router.example',
    tokenEnv: 'ROUTER_TOKEN',
    standaloneWebSearch: true,
  });
});

/**
 * The `-c` override values of a codex command.
 * @param {Object} gateway - Gateway option
 * @returns {string[]} Override values
 */
function codexOverrides(gateway) {
  const args = getTool({ toolName: 'codex' }).buildArgs({
    prompt: 'hi',
    gateway,
  });
  return args.filter((_, index) => args[index - 1] === '-c');
}

const STANDALONE_SEARCH =
  'model_providers.agent_commander_gateway.supports_standalone_web_search=true';

test('codex gateway declares standalone web search for the router (issue #74)', () => {
  // Codex 0.172 sends no hosted web_search tool to a Responses Lite model and
  // installs web.run only for a provider declaring standalone search.
  assert.ok(codexOverrides(ROUTER).includes(STANDALONE_SEARCH));
  // A plain base URL may not serve alpha/search, so it is opt-in there.
  const baseUrl = { baseUrl: 'https://gw.example/v1', tokenEnv: 'T' };
  assert.ok(
    !codexOverrides(baseUrl).some((value) =>
      value.includes('supports_standalone_web_search')
    )
  );
  assert.ok(
    codexOverrides({ ...baseUrl, standaloneWebSearch: true }).includes(
      STANDALONE_SEARCH
    )
  );
  assert.ok(
    !codexOverrides({ ...ROUTER, standaloneWebSearch: false }).includes(
      STANDALONE_SEARCH
    )
  );
  assert.ok(
    !codexGatewayOverrides({ baseUrl: 'https://gw', tokenEnv: 'T' }).includes(
      STANDALONE_SEARCH
    )
  );
  // Claude has no such provider setting; the option changes nothing there.
  assert.strictEqual(
    buildAgentCommand({
      ...base,
      tool: 'claude',
      gateway: { ...ROUTER, standaloneWebSearch: false },
    }),
    buildAgentCommand({ ...base, tool: 'claude', gateway: ROUTER })
  );
});

test('docker isolation forwards only the token variable name', () => {
  const command = buildAgentCommand({
    ...base,
    tool: 'codex',
    gateway: ROUTER,
    isolation: 'docker',
    dockerImage: 'example/tool:1',
    containerName: 'c1',
  });
  assert.match(command, / -e ROUTER_TOKEN /);
  assert.doesNotMatch(command, /ROUTER_TOKEN=/);
});

test('the token variable is inherited even when inheritance is restricted', () => {
  const parentEnv = { PATH: '/bin', ROUTER_TOKEN: 'tok', OTHER: 'x' };
  assert.deepStrictEqual(
    buildChildEnvironment({
      parentEnv,
      inheritEnv: false,
      passEnv: ['ROUTER_TOKEN'],
    }),
    { ROUTER_TOKEN: 'tok' }
  );
  assert.deepStrictEqual(
    buildChildEnvironment({
      parentEnv,
      env: { PATH: '/usr/bin', ROUTER_TOKEN: 'own' },
      passEnv: ['ROUTER_TOKEN'],
    }),
    { PATH: '/usr/bin', ROUTER_TOKEN: 'own' }
  );
  // An explicit extraEnv still wins.
  assert.deepStrictEqual(
    buildChildEnvironment({
      parentEnv,
      inheritEnv: ['PATH'],
      passEnv: ['ROUTER_TOKEN'],
      extraEnv: { ROUTER_TOKEN: 'override' },
    }),
    { PATH: '/bin', ROUTER_TOKEN: 'override' }
  );
  assert.throws(
    () => buildChildEnvironment({ parentEnv, passEnv: ['bad-name'] }),
    /Invalid environment variable name/
  );
});

test('start-agent parses and validates the gateway flags', () => {
  const parsed = parseStartAgentArgs([
    '--tool',
    'codex',
    '--working-directory',
    '/tmp',
    '--gateway-router',
    'https://router.example',
    '--gateway-token-env',
    'ROUTER_TOKEN',
  ]);
  assert.deepStrictEqual(parsed.gateway, {
    baseUrl: undefined,
    router: 'https://router.example',
    tokenEnv: 'ROUTER_TOKEN',
  });
  assert.strictEqual(validateStartAgentOptions(parsed).valid, true);
  assert.strictEqual(
    parseStartAgentArgs(['--tool', 'codex']).gateway,
    undefined
  );
  const missingToken = parseStartAgentArgs([
    '--tool',
    'codex',
    '--working-directory',
    '/tmp',
    '--gateway-base-url',
    'https://gw.example/v1',
  ]);
  assert.match(
    validateStartAgentOptions(missingToken).errors.join('\n'),
    /--gateway-token-env/
  );
  const gatewayArgs = [
    '--gateway-base-url',
    'https://gw.example/v1',
    '--gateway-token-env',
    'T',
  ];
  assert.strictEqual(
    parseStartAgentArgs([
      '--gateway-standalone-web-search',
      'positional',
      ...gatewayArgs,
    ]).gateway.standaloneWebSearch,
    true
  );
  assert.strictEqual(
    parseStartAgentArgs([
      ...gatewayArgs,
      '--gateway-standalone-web-search',
      '--no-gateway-standalone-web-search',
    ]).gateway.standaloneWebSearch,
    false
  );
  assert.ok(
    !('standaloneWebSearch' in parseStartAgentArgs(gatewayArgs).gateway)
  );
  assert.match(
    validateStartAgentOptions(
      parseStartAgentArgs([
        '--tool',
        'codex',
        '--working-directory',
        '/tmp',
        '--gateway-standalone-web-search',
      ])
    ).errors.join('\n'),
    /exactly one of baseUrl/
  );
});

for (const [tool, flags, expected] of [
  ['codex', [], /agent_commander_gateway\.env_key/],
  [
    'codex',
    ['--no-gateway-standalone-web-search'],
    /agent_commander_gateway\.env_key/,
  ],
  [
    'claude',
    [],
    /ANTHROPIC_BASE_URL=https:\/\/router\.example\/api\/services\/anthropic/,
  ],
  ['gemini', [], /Tool "gemini" does not support an API gateway/],
]) {
  test(`start-agent --dry-run gateway mapping for ${[tool, ...flags].join(' ')}`, () => {
    const denoArgs = isDeno
      ? [
          'run',
          '--no-lock',
          '--allow-read',
          '--allow-env',
          '--allow-sys=osRelease',
        ]
      : [];
    const result = spawnSync(
      process.execPath,
      [
        ...denoArgs,
        cliPath,
        '--working-directory',
        process.cwd(),
        '--prompt',
        'hi',
        '--dry-run',
        '--gateway-router',
        'https://router.example',
        '--gateway-token-env',
        'ROUTER_TOKEN',
        '--tool',
        tool,
        ...flags,
      ],
      {
        encoding: 'utf8',
        timeout: 15000,
        env: { ...process.env, ROUTER_TOKEN: 'sk-cli' },
      }
    );
    assert.ifError(result.error);
    assert.strictEqual(result.status, tool === 'gemini' ? 1 : 0, result.stderr);
    assert.match(result.status === 0 ? result.stdout : result.stderr, expected);
    assert.doesNotMatch(result.stdout, /sk-cli/);
    if (tool === 'codex') {
      assert.match(result.stdout, /router\.example\/api\/services\/codex\/v1/);
      if (flags.length) {
        assert.doesNotMatch(result.stdout, /supports_standalone_web_search/);
      } else {
        assert.match(result.stdout, /supports_standalone_web_search=true/);
      }
    }
  });
}

/**
 * Install fake `claude` and `codex` executables that record their argv and
 * environment; the fake claude also runs the configured apiKeyHelper like
 * the real one does.
 * @param {Object} t - Test context
 * @returns {Promise<string>} Directory holding the recordings
 */
async function installRecordingTools(t) {
  const binDir = await mkdtemp(join(tmpdir(), 'agent-commander-gateway-'));
  const script = (name) => `#!/bin/bash
out=${JSON.stringify(binDir)}
tr '\\0' ' ' < /proc/$PPID/cmdline > "$out/${name}-shell-cmdline"
printf '%s\\n' "$@" > "$out/${name}-argv"
env > "$out/${name}-env"
if [ "$1" = "--settings" ]; then
  helper=$(printf '%s' "$2" | sed -n 's/.*"apiKeyHelper":"\\([^"]*\\)".*/\\1/p')
  $helper > "$out/${name}-helper-token"
fi
printf '%s\\n' '{"type":"result","subtype":"success","session_id":"s","result":"ok"}'
`;
  for (const name of ['claude', 'codex']) {
    await writeFile(join(binDir, name), script(name));
    await chmod(join(binDir, name), 0o755);
  }
  const previousPath = process.env.PATH || '';
  process.env.PATH = `${binDir}:${previousPath}`;
  t.after(async () => {
    process.env.PATH = previousPath;
    await rm(binDir, { recursive: true, force: true });
  });
  return binDir;
}

test(
  'agent - the gateway token reaches the tool only through its environment',
  { skip: !onLinux },
  async (t) => {
    const out = await installRecordingTools(t);
    process.env.AGENT_COMMANDER_TEST_GATEWAY_TOKEN = 'sk-gateway-secret';
    process.env.ANTHROPIC_API_KEY_BACKUP = process.env.ANTHROPIC_API_KEY ?? '';
    process.env.ANTHROPIC_API_KEY = 'sk-direct-key';
    t.after(() => {
      delete process.env.AGENT_COMMANDER_TEST_GATEWAY_TOKEN;
      if (process.env.ANTHROPIC_API_KEY_BACKUP) {
        process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY_BACKUP;
      } else {
        delete process.env.ANTHROPIC_API_KEY;
      }
      delete process.env.ANTHROPIC_API_KEY_BACKUP;
    });
    const gateway = {
      router: 'https://router.example',
      tokenEnv: 'AGENT_COMMANDER_TEST_GATEWAY_TOKEN',
    };
    for (const tool of ['claude', 'codex']) {
      // Even an allowlist that omits the token variable passes it through.
      const controller = agent({
        tool,
        workingDirectory: '/tmp',
        prompt: 'hi',
        json: true,
        gateway,
        toolOptions: { inheritEnv: ['PATH', 'ANTHROPIC_API_KEY'] },
      });
      await controller.start({ attached: false });
      await controller.stop();
      const cmdline = await readFile(
        join(out, `${tool}-shell-cmdline`),
        'utf8'
      );
      const argv = await readFile(join(out, `${tool}-argv`), 'utf8');
      const env = await readFile(join(out, `${tool}-env`), 'utf8');
      assert.ok(!cmdline.includes('sk-gateway-secret'), cmdline);
      assert.ok(!argv.includes('sk-gateway-secret'), argv);
      assert.match(
        env,
        /^AGENT_COMMANDER_TEST_GATEWAY_TOKEN=sk-gateway-secret$/m
      );
    }
    const claudeEnv = await readFile(join(out, 'claude-env'), 'utf8');
    assert.match(
      claudeEnv,
      /^ANTHROPIC_BASE_URL=https:\/\/router\.example\/api\/services\/anthropic$/m
    );
    // The direct key would take precedence over apiKeyHelper, so it is unset.
    assert.doesNotMatch(claudeEnv, /^ANTHROPIC_API_KEY=/m);
    assert.strictEqual(
      (await readFile(join(out, 'claude-helper-token'), 'utf8')).trim(),
      'sk-gateway-secret'
    );
    const codexArgv = await readFile(join(out, 'codex-argv'), 'utf8');
    for (const override of CODEX_ROUTER_OVERRIDES) {
      assert.ok(
        codexArgv
          .split('\n')
          .includes(override.replace('ROUTER_TOKEN', gateway.tokenEnv)),
        codexArgv
      );
    }
  }
);

test('agent - a missing gateway token fails before the tool starts', async () => {
  delete process.env.AGENT_COMMANDER_TEST_MISSING_TOKEN;
  const controller = agent({
    tool: 'codex',
    workingDirectory: '/tmp',
    prompt: 'hi',
    gateway: {
      router: 'https://router.example',
      tokenEnv: 'AGENT_COMMANDER_TEST_MISSING_TOKEN',
    },
  });
  await assert.rejects(
    controller.start({ attached: false }),
    /gateway\.tokenEnv: environment variable AGENT_COMMANDER_TEST_MISSING_TOKEN is not set or empty/
  );
  assert.throws(
    () =>
      agent({
        tool: 'claude',
        workingDirectory: '/tmp',
        gateway: { tokenEnv: 'T' },
      }),
    /exactly one of baseUrl/
  );
});

test(
  'Agent and OpenCode receive a merged gateway provider in their child environment',
  { skip: !onLinux },
  async (t) => {
    const workingDirectory = await mkdtemp(
      join(tmpdir(), 'ac-gateway-provider-')
    );
    t.after(() => rm(workingDirectory, { recursive: true, force: true }));
    const executable = join(workingDirectory, 'tool');
    const providerId = 'agent_commander_gateway';
    const model = 'vendor/model';
    const inputConfig = {
      model,
      permission: { edit: 'deny' },
      enabled_providers: ['existing'],
      disabled_providers: [providerId, 'disabled'],
      provider: {
        existing: { name: 'Existing provider' },
        [providerId]: {
          options: { timeout: 2000 },
          models: { [model]: { name: 'My model' } },
        },
      },
    };
    for (const [tool, variable] of [
      ['agent', 'LINK_ASSISTANT_AGENT_CONFIG_CONTENT'],
      ['opencode', 'OPENCODE_CONFIG_CONTENT'],
    ]) {
      await writeFile(
        executable,
        `#!/bin/bash
[ "$ROUTER_TOKEN" = "synthetic-token" ] || exit 6
printf '%s\\n' "$*"
printenv ${variable}
`,
        { mode: 0o700 }
      );
      const controller = agent({
        tool,
        workingDirectory,
        prompt: 'hi',
        gateway: ROUTER,
        inheritEnv: false,
        toolOptions: {
          executable,
          env: {
            [variable]: JSON.stringify(inputConfig),
            ROUTER_TOKEN: 'synthetic-token',
          },
        },
      });
      await controller.start({ attached: false });
      const { output, exitCode } = await controller.stop();
      assert.equal(exitCode, 0, output.plain);
      const [argv, serialized] = output.plain.trim().split('\n');
      assert.match(argv, /--model agent_commander_gateway\/vendor\/model/);
      assert.doesNotMatch(argv, /synthetic-token/);
      const config = JSON.parse(serialized);
      assert.deepEqual(config.permission, inputConfig.permission);
      assert.deepEqual(config.provider.existing, inputConfig.provider.existing);
      assert.deepEqual(config.enabled_providers, ['existing', providerId]);
      assert.deepEqual(config.disabled_providers, ['disabled']);
      assert.deepEqual(config.provider[providerId], {
        npm: '@ai-sdk/openai-compatible',
        options: {
          timeout: 2000,
          baseURL: 'https://router.example/api/services/openai/v1',
          apiKey: tool === 'agent' ? 'synthetic-token' : '{env:ROUTER_TOKEN}',
        },
        models: inputConfig.provider[providerId].models,
      });
      const dockerCommand = buildAgentCommand({
        ...base,
        tool,
        model,
        gateway: ROUTER,
        isolation: 'docker',
        dockerImage: 'example/tool:1',
      });
      assert.match(dockerCommand, new RegExp(`-e ${variable} `));
      assert.match(dockerCommand, /-e ROUTER_TOKEN /);
    }
  }
);

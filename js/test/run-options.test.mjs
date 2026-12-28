import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URL } from 'node:url';
import {
  agent,
  buildAgentCommand,
  getLaunchCapabilities,
  getTool,
} from '../src/index.mjs';
import { parseStartAgentArgs } from '../src/cli-parser.mjs';
import { escapeArg } from '../src/tools/shell.mjs';
import { opencodeWebEnvironment } from '../src/web-access.mjs';

const tools = ['agent', 'claude', 'codex', 'gemini', 'opencode', 'qwen'];
const supportsWeb = ['agent', 'claude', 'codex', 'opencode'];
const processTest = {
  skip: process.platform === 'win32' || typeof globalThis.Deno !== 'undefined',
};

async function workspace(t) {
  const path = await mkdtemp(join(tmpdir(), 'commander-run-options-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function fakeTool(dir, name, script) {
  const file = join(dir, name);
  await writeFile(file, `#!/bin/bash\nset -eu\n${script}`);
  await chmod(file, 0o700);
  return { extraEnv: { PATH: `${dir}:${process.env.PATH}`, RECORD_DIR: dir } };
}

test(
  'Codex estimates exact-model costs from a real result stream',
  processTest,
  async (t) => {
    const dir = await workspace(t);
    const toolOptions = await fakeTool(
      dir,
      'codex',
      `
printf '%s\n' '{"type":"thread.started","thread_id":"thread-options"}'
if [[ -n "${'$'}{MOCK_USAGE:-}" ]]; then
  printf '%s\n' "$MOCK_USAGE"
fi
`
    );
    const model = 'gateway/example';
    const pricing = { [model]: { input: 4, cachedInput: 1, output: 12 } };
    const run = async (configured, priceTable, usage) => {
      const controller = agent({
        tool: 'codex',
        workingDirectory: dir,
        model: configured,
        prompt: 'go',
        pricing: priceTable,
        json: true,
        toolOptions: {
          extraEnv: {
            ...toolOptions.extraEnv,
            MOCK_USAGE:
              usage && JSON.stringify({ type: 'turn.completed', usage }),
          },
        },
      });
      await controller.start({ attached: false });
      return (await controller.stop()).metadata;
    };
    const usage = {
      input_tokens: 1_000_000,
      cached_input_tokens: 250_000,
      output_tokens: 100_000,
      reasoning_output_tokens: 20_000,
    };
    const metadata = await run(model, pricing, usage);
    assert.equal(metadata.streamTokenUsage.inputTokens, 750_000);
    assert.equal(metadata.streamTokenUsage.cacheReadTokens, 250_000);
    assert.deepEqual(metadata.pricingInfo, {
      totalCostUSD: 4.45,
      source: 'token-estimate',
    });
    assert.equal(metadata.publicPricingEstimate, 4.45);
    assert.equal((await run('other', pricing, usage)).pricingInfo, null);
    assert.equal((await run(model, undefined, usage)).pricingInfo, null);
    assert.equal((await run(model, pricing, null)).pricingInfo, null);
    assert.equal(
      (await run(model, pricing, { input_tokens: 0, output_tokens: 0 }))
        .pricingInfo.totalCostUSD,
      0
    );
  }
);

test(
  'each built-in launches with private copies and a manifest',
  processTest,
  async (t) => {
    const dir = await workspace(t);
    await mkdir(join(dir, 'other'));
    const pdf = await readFile(
      new URL('../../rust/tests/fixtures/input-document.pdf', import.meta.url)
    );
    const files = [
      'sample résumé.json',
      'other/sample résumé.json',
      'scan.png',
      'notes.txt',
      'document.pdf',
    ];
    const contents = [
      '{"candidate":1}',
      '{"candidate":2}',
      'image data',
      'some text\n',
      pdf,
    ];
    await Promise.all(
      files.map((file, i) => writeFile(join(dir, file), contents[i]))
    );
    const callerPrompt = join(dir, 'caller-prompt');
    await writeFile(callerPrompt, 'Review the inputs', { mode: 0o400 });
    for (const tool of tools) {
      const toolOptions = await fakeTool(
        dir,
        tool,
        `
printf '%s\\0' "$@" > "$RECORD_DIR/argv"
cat > "$RECORD_DIR/prompt"
printf '%s\\n' '{"type":"result","subtype":"success","result":"ok"}'
`
      );
      const controller = agent({
        tool,
        workingDirectory: dir,
        promptFile: 'caller-prompt',
        inputFiles: files,
        json: true,
        toolOptions,
      });
      await controller.start({ attached: false });
      const staging = (await readdir(dir)).find((name) =>
        name.startsWith('.agent-commander-')
      );
      assert.ok(staging, tool);
      const inputDirectory = join(dir, staging, 'inputs');
      const originals = [
        'sample résumé.json',
        '2-sample résumé.json',
        'scan.png',
        'notes.txt',
        'document.pdf',
      ];
      assert.equal((await stat(inputDirectory)).mode & 0o777, 0o500);
      for (const [i, file] of originals.entries()) {
        const copy = join(inputDirectory, file);
        assert.equal((await stat(copy)).mode & 0o777, 0o400, tool);
        assert.deepEqual(await readFile(copy), Buffer.from(contents[i]), tool);
      }
      const pdfText = join(inputDirectory, 'document.pdf.txt');
      assert.match(await readFile(pdfText, 'utf8'), /Portable PDF text/);
      assert.equal((await stat(pdfText)).mode & 0o777, 0o400);
      await controller.stop();
      const argv = (await readFile(join(dir, 'argv'), 'utf8')).split('\0');
      const prompt = await readFile(join(dir, 'prompt'), 'utf8');
      assert.equal((await stat(callerPrompt)).mode & 0o777, 0o400);
      assert.match(prompt, /Review the inputs[\s\S]*Read-only input files/);
      assert.ok(prompt.includes(`PDF text: ${JSON.stringify(pdfText)}`), tool);
      for (const name of originals) {
        assert.ok(
          prompt.includes(JSON.stringify(join(inputDirectory, name))),
          tool
        );
      }
      if (tool === 'opencode') {
        assert.equal(
          argv.filter((arg) => arg === '--file').length,
          files.length
        );
      } else if (tool === 'codex') {
        assert.equal(argv.filter((arg) => arg === '--image').length, 1);
        assert.equal(
          argv[argv.indexOf('--image') + 1],
          join(inputDirectory, 'scan.png')
        );
      } else if (tool === 'claude') {
        assert.equal(argv[argv.indexOf('--add-dir') + 1], inputDirectory);
      }
      await assert.rejects(stat(inputDirectory), { code: 'ENOENT' });
    }
    assert.equal(
      await readFile(join(dir, 'caller-prompt'), 'utf8'),
      'Review the inputs'
    );
    assert.equal(await readFile(join(dir, files[0]), 'utf8'), contents[0]);
  }
);

test('input and web options are typed and unsupported values fail before launch', async () => {
  const parsed = parseStartAgentArgs([
    '--input-file',
    'a',
    '--input-file=b',
    '--no-web-access',
  ]);
  assert.deepEqual(parsed.inputFiles, ['a', 'b']);
  assert.equal(parsed.webAccess, false);
  assert.equal(parseStartAgentArgs(['--web-access']).webAccess, true);
  assert.equal(parseStartAgentArgs([]).webAccess, undefined);
  for (const toolName of tools) {
    const capabilities = getLaunchCapabilities(getTool({ toolName }));
    assert.equal(capabilities.inputFiles, true, toolName);
    assert.equal(
      capabilities.webAccess,
      supportsWeb.includes(toolName),
      toolName
    );
  }
  const opts = { workingDirectory: process.cwd(), prompt: 'go' };
  await assert.rejects(
    agent({ ...opts, tool: 'custom-tool', inputFiles: ['a'] }).start(),
    /does not support inputFiles/
  );
  await assert.rejects(
    agent({ ...opts, tool: 'claude', inputFiles: ['.'] }).start(),
    /regular files/
  );
  await assert.rejects(
    agent({ ...opts, tool: 'claude', inputFiles: 'a' }).start(),
    /array/
  );
  for (const isolation of ['none', 'screen']) {
    await assert.rejects(
      agent({
        ...opts,
        tool: 'claude',
        isolation,
        screenName: 'input-test',
        inputFiles: ['a'],
        readOnly: true,
      }).start(),
      /inputFiles with readOnly requires Docker isolation/
    );
  }
  for (const tool of ['qwen', 'gemini', 'custom-tool']) {
    for (const webAccess of [false, true]) {
      await assert.rejects(
        agent({ ...opts, tool, webAccess }).start(),
        /does not support.*webAccess/i
      );
    }
  }
  for (const extraArgs of [
    ['--dir', '/other'],
    ['--attach=http://localhost:4096'],
    ['--session', 'session-id'],
  ]) {
    await assert.rejects(
      agent({
        ...opts,
        tool: 'opencode',
        webAccess: false,
        toolOptions: { extraArgs },
      }).start(),
      /webAccess conflicts with the native argument --(dir|attach|session)/
    );
  }
  await assert.rejects(
    agent({
      ...opts,
      tool: 'opencode',
      resume: 'session-id',
      webAccess: true,
    }).start(),
    /OpenCode cannot enforce webAccess when resuming/
  );
});

test(
  'OpenCode verifies the effective web policy before sending the prompt',
  processTest,
  async (t) => {
    const dir = await workspace(t);
    const toolOptions = await fakeTool(
      dir,
      'opencode',
      `
if [[ "$1" == debug && "$2" == config ]]; then
  printf '{"permission":%s,"agent":%s}' "$OPENCODE_PERMISSION" "$MOCK_AGENTS"
  exit
fi
cat > "$RECORD_DIR/prompt"
`
    );
    const run = (agents) =>
      agent({
        tool: 'opencode',
        workingDirectory: dir,
        prompt: 'Review the inputs',
        webAccess: false,
        toolOptions: {
          extraEnv: { ...toolOptions.extraEnv, MOCK_AGENTS: agents },
        },
      });
    await assert.rejects(
      run('{"build":{"permission":{"web*":"allow"}}}').start(),
      /OpenCode agent "build" overrides webAccess/
    );
    await assert.rejects(stat(join(dir, 'prompt')), { code: 'ENOENT' });
    const allowed = run(
      '{"build":{"permission":{"web*":"deny","edit":"allow"}}}'
    );
    await allowed.start({ attached: false });
    assert.equal((await allowed.stop()).exitCode, 0);
    assert.equal(
      await readFile(join(dir, 'prompt'), 'utf8'),
      'Review the inputs'
    );
  }
);

test('typed web switch uses each native control without changing the omitted command', () => {
  const command = (tool, options) =>
    buildAgentCommand({
      tool,
      workingDirectory: process.cwd(),
      prompt: 'go',
      ...options,
    });
  assert.doesNotMatch(command('codex'), /web_search/);
  assert.doesNotMatch(command('claude'), /WebSearch/);
  const gateway = {
    baseUrl: 'http://127.0.0.1:8080/v1',
    tokenEnv: 'TEST_GATEWAY',
  };
  assert.match(
    command('codex', { webAccess: true, gateway }),
    /supports_standalone_web_search=true[\s\S]*web_search=.{1,5}live/
  );
  assert.match(
    command('codex', { webAccess: false, gateway }),
    /web_search=.{1,5}disabled/
  );
  assert.match(
    command('claude', { webAccess: false }),
    /--disallowedTools WebSearch,WebFetch/
  );
  assert.match(
    command('claude', { webAccess: true }),
    /--allowedTools WebSearch,WebFetch/
  );
  assert.match(
    command('agent', { webAccess: false }),
    /--disable-tools webfetch,websearch/
  );
  assert.match(
    command('opencode', { webAccess: true, readOnly: true }),
    /OPENCODE_ENABLE_EXA=true/
  );
  const readonly = command('opencode', { webAccess: false, readOnly: true });
  assert.ok(
    readonly.includes('webfetch') &&
      readonly.includes('websearch') &&
      readonly.includes('edit')
  );
  assert.equal(
    opencodeWebEnvironment(
      {
        OPENCODE_PERMISSION:
          '{"read":{"src/*":"allow","*":"deny"},"webfetch":"allow","*":"ask"}',
      },
      false,
      false
    ).OPENCODE_PERMISSION,
    '{"read":{"src/*":"allow","*":"deny"},"*":"ask","webfetch":"deny","websearch":"deny"}'
  );
  assert.equal(
    opencodeWebEnvironment(
      { OPENCODE_PERMISSION: '(o: (read "ask") (webfetch "allow"))' },
      false,
      false
    ).OPENCODE_PERMISSION,
    '{"read":"ask","webfetch":"deny","websearch":"deny"}'
  );
});

test('Docker read-only input runs mount only the inputs, with a read-only bind', async (t) => {
  const dir = await workspace(t);
  const inputDirectory = join(dir, '.private', 'inputs');
  const command = buildAgentCommand({
    tool: 'claude',
    workingDirectory: dir,
    prompt: 'go',
    isolation: 'docker',
    dockerImage: 'example/tool:1',
    readOnly: true,
    inputDirectory,
  });
  assert.ok(
    command.includes(
      ` -v ${escapeArg(`${inputDirectory}:${inputDirectory}:ro`)} `
    ),
    command
  );
  assert.ok(!command.includes(` -v ${escapeArg(`${dir}:${dir}`)} `), command);
});

test(
  'Claude rejects oversized UTF-8 schemas before exec and accepts the argv limit',
  processTest,
  async (t) => {
    const dir = await workspace(t);
    const schemaForBytes = (size) => {
      const prefix = '{"type":"object","description":"';
      const suffix = '"}';
      const padding = size - prefix.length - suffix.length;
      return (
        prefix +
        'é'.repeat(Math.floor(padding / 2)) +
        'x'.repeat(padding % 2) +
        suffix
      );
    };
    const limit = 131_071;
    const toolOptions = await fakeTool(
      dir,
      'claude',
      `
while [ $# -gt 0 ]; do
  if [[ "$1" == "--json-schema" ]]; then
    printf '%s' "$2" | wc -c > "$RECORD_DIR/schema-bytes"
    shift
  fi
  shift
done
`
    );
    const options = {
      tool: 'claude',
      prompt: 'go',
      workingDirectory: dir,
      toolOptions,
      json: true,
    };
    const oversized = schemaForBytes(limit + 1);
    assert.equal(Buffer.byteLength(oversized), limit + 1);
    await assert.rejects(agent({ ...options, jsonSchema: oversized }).start(), {
      code: 'json_schema_too_large',
      message:
        /131072 bytes before compaction.*131072 bytes after compaction.*\$defs\/\$ref/,
    });
    const repeated = { type: 'string', description: 'repeat'.repeat(1_000) };
    const reducible = {
      ...JSON.parse(oversized),
      properties: { first: repeated, second: repeated },
    };
    await assert.rejects(
      agent({ ...options, jsonSchema: reducible }).start(),
      (error) => {
        const sizes = error.message.match(
          /(\d+) bytes before compaction and (\d+) bytes after compaction/
        );
        assert.equal(error.code, 'json_schema_too_large');
        assert.equal(
          Number(sizes?.[1]),
          Buffer.byteLength(JSON.stringify(reducible))
        );
        assert.ok(
          Number(sizes?.[2]) > limit && Number(sizes?.[2]) < Number(sizes?.[1])
        );
        return true;
      }
    );
    await assert.rejects(stat(join(dir, 'schema-bytes')), { code: 'ENOENT' });
    const below = schemaForBytes(limit);
    const schemaPath = join(dir, 'schema.json');
    await writeFile(schemaPath, `${below}\n\n`);
    const accepted = agent({
      ...options,
      toolOptions: { ...toolOptions, jsonSchemaFile: schemaPath },
    });
    await accepted.start({ attached: false });
    assert.equal((await accepted.stop()).exitCode, 0);
    assert.equal(
      Number(await readFile(join(dir, 'schema-bytes'), 'utf8')),
      limit
    );
    assert.match(
      buildAgentCommand({
        ...options,
        tool: 'codex',
        jsonSchemaFile: schemaPath,
      }),
      /--output-schema/
    );
  }
);

test('Claude composes its web switch with native tool lists and permission flags', () => {
  const args = (webAccess, extraArgs) =>
    getTool({ toolName: 'claude' }).buildArgs({ webAccess, extraArgs });
  for (const emptyList of [['--tools', ''], ['--tools=']]) {
    assert.deepEqual(args(false, emptyList).slice(1), emptyList);
    assert.throws(() => args(true, emptyList), /webAccess conflicts.*--tools/);
  }
  assert.deepEqual(
    args(false, [
      '--disallowed-tools=Bash(git log *)',
      'Edit',
      '--verbose',
      '--disallowedTools',
      'Read',
      '--tools',
      'WebFetch,Bash',
    ]).slice(1),
    [
      '--verbose',
      '--tools',
      'WebFetch,Bash',
      '--disallowedTools',
      'Bash(git log *)',
      'Edit',
      'Read',
      'WebSearch,WebFetch',
    ]
  );
  assert.deepEqual(
    args(true, [
      '--tools=Read,WebFetch',
      'WebSearch',
      '--disallowed-tools',
      'Bash(git *)',
      '--allowed-tools=Read',
    ]).slice(1),
    [
      '--tools=Read,WebFetch',
      'WebSearch',
      '--allowedTools',
      'Read',
      'WebSearch,WebFetch',
      '--disallowedTools',
      'Bash(git *)',
    ]
  );
  assert.doesNotThrow(() => args(true, ['--tools', 'default']));
  assert.deepEqual(
    args(false, ['--disallowedTools', 'Bash', '--', '--tools']).slice(1),
    ['--disallowedTools', 'Bash', 'WebSearch,WebFetch', '--', '--tools']
  );
  for (const extra of [
    ['--tools', 'Read,WebSearch'],
    ['--tools', ''],
    ['--disallowedTools', 'Bash,WebFetch(domain:example.com)'],
    ['--disallowed-tools=Web*'],
  ]) {
    assert.throws(() => args(true, extra), /webAccess conflicts/);
  }
  assert.deepEqual(args(undefined, ['--tools', '']).slice(1), ['--tools', '']);
});

test(
  'Claude starts a tool-less offline run with the empty tool argument',
  processTest,
  async (t) => {
    const dir = await workspace(t);
    const toolOptions = await fakeTool(
      dir,
      'claude',
      `printf '%s\\0' "$@" > "$RECORD_DIR/argv"`
    );
    const options = {
      tool: 'claude',
      workingDirectory: dir,
      prompt: 'go',
      handleSignals: false,
      toolOptions: { ...toolOptions, extraArgs: ['--tools', ''] },
    };
    await assert.rejects(
      agent({ ...options, webAccess: true }).start(),
      /webAccess conflicts.*--tools/
    );
    await assert.rejects(stat(join(dir, 'argv')), { code: 'ENOENT' });
    const offline = agent({ ...options, webAccess: false });
    await offline.start({ attached: false });
    assert.equal((await offline.stop()).exitCode, 0);
    const args = (await readFile(join(dir, 'argv'), 'utf8'))
      .split('\0')
      .slice(0, -1);
    assert.deepEqual(args.slice(-2), ['--tools', '']);
    assert.ok(!args.some((arg) => /WebSearch|WebFetch/.test(arg)));
  }
);

test(
  'Claude launches with losslessly compacted schemas',
  processTest,
  async (t) => {
    const dir = await workspace(t);
    const toolOptions = await fakeTool(
      dir,
      'claude',
      `
while [ $# -gt 0 ]; do
  if [[ "$1" == "--json-schema" ]]; then
    printf '%s' "$2" > "$RECORD_DIR/argv-schema.json"
    exit
  fi
  shift
done
`
    );
    const leaf = { enum: [`東京${'é'.repeat(9100)}`, 'second'] };
    const repeated = {
      type: 'object',
      additionalProperties: false,
      properties: {
        'a/b~c': leaf,
        second: leaf,
        third: { $ref: '#/$defs/shared1' },
      },
    };
    const original = {
      type: 'object',
      $defs: { shared1: { type: 'boolean' } },
      properties: {
        pinned: repeated,
        referencesPinned: { $ref: '#/properties/pinned/properties/a~1b~0%63' },
        ...Object.fromEntries(
          Array.from({ length: 5 }, (_, i) => [`copy${i}`, repeated])
        ),
        instance: { const: { properties: { embedded: repeated } } },
      },
    };
    const input = JSON.stringify(original);
    assert.ok(Buffer.byteLength(input) > 131_071);
    const options = {
      tool: 'claude',
      workingDirectory: dir,
      prompt: 'go',
      toolOptions,
    };
    const path = join(dir, 'input-schema.json');
    await writeFile(path, input);
    for (const configured of [
      { ...options, jsonSchema: original },
      { ...options, toolOptions: { ...toolOptions, jsonSchemaFile: path } },
    ]) {
      const run = agent(configured);
      await run.start({ attached: false });
      assert.equal((await run.stop()).exitCode, 0);
      const text = await readFile(join(dir, 'argv-schema.json'), 'utf8');
      assert.ok(Buffer.byteLength(text) <= 131_071);
      const output = JSON.parse(text);
      assert.deepEqual(output.$defs.shared1, original.$defs.shared1);
      assert.deepEqual(output.properties.pinned.properties['a/b~c'], leaf);
      assert.deepEqual(
        output.properties.instance,
        original.properties.instance
      );
      const expand = (value) => {
        if (Array.isArray(value)) {
          return value.map(expand);
        }
        if (value && typeof value === 'object') {
          const name = value.$ref?.match(/^#\/\$defs\/(.+)$/)?.[1];
          if (name && !Object.hasOwn(original.$defs, name)) {
            return expand(output.$defs[name]);
          }
          return Object.fromEntries(
            Object.entries(value).map(([key, child]) => [key, expand(child)])
          );
        }
        return value;
      };
      assert.deepEqual(
        expand({ ...output, $defs: { shared1: output.$defs.shared1 } }),
        original
      );
    }
    assert.equal(await readFile(path, 'utf8'), input);
  }
);

test(
  'LiNo MCP and schema documents are converted privately at the native boundary',
  processTest,
  async (t) => {
    const dir = await workspace(t);
    const toolOptions = await fakeTool(
      dir,
      'claude',
      `
while [[ $# -gt 1 ]]; do
  case "$1" in
    --mcp-config) printf '%s' "$2" > mcp-path; cat "$2" > mcp-data ;;
    --json-schema) printf '%s' "$2" > schema-data ;;
  esac
  shift
done
`
    );
    const config =
      '(\n  mcpServers (\n    local (\n      command "run"\n    )\n  )\n)';
    await writeFile(join(dir, 'private.lino'), config);
    const controller = agent({
      tool: 'claude',
      workingDirectory: dir,
      prompt: 'run',
      mcpConfig: 'private.lino',
      jsonSchema: '(\n type "object"\n)',
      toolOptions,
    });
    await controller.start({ attached: false });
    assert.equal((await controller.stop()).exitCode, 0);
    const read = (name) => readFile(join(dir, name), 'utf8');
    assert.deepEqual(JSON.parse(await read('mcp-data')), {
      mcpServers: { local: { command: 'run' } },
    });
    assert.deepEqual(JSON.parse(await read('schema-data')), { type: 'object' });
    await assert.rejects(stat(await read('mcp-path')), { code: 'ENOENT' });
    assert.equal(await read('private.lino'), config);
    assert.ok(
      getTool({ toolName: 'codex' })
        .buildArgs({ mcpConfig: config })
        .includes('mcp_servers={local = {command = "run"}}')
    );
  }
);

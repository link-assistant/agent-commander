/**
 * Tests for tool configurations
 */

import { test } from 'node:test';
import assert from 'node:assert';
import {
  getTool,
  listTools,
  isToolSupported,
  claudeTool,
  codexTool,
  opencodeTool,
  agentTool,
  geminiTool,
  qwenTool,
} from '../src/tools/index.mjs';

test('listTools - returns all available tools', () => {
  const toolList = listTools();
  assert.ok(Array.isArray(toolList));
  assert.ok(toolList.includes('claude'));
  assert.ok(toolList.includes('codex'));
  assert.ok(toolList.includes('opencode'));
  assert.ok(toolList.includes('agent'));
  assert.ok(toolList.includes('qwen'));
});

test('isToolSupported - returns true for supported tools', () => {
  assert.strictEqual(isToolSupported({ toolName: 'claude' }), true);
  assert.strictEqual(isToolSupported({ toolName: 'codex' }), true);
  assert.strictEqual(isToolSupported({ toolName: 'opencode' }), true);
  assert.strictEqual(isToolSupported({ toolName: 'agent' }), true);
  assert.strictEqual(isToolSupported({ toolName: 'qwen' }), true);
});

test('isToolSupported - returns false for unsupported tools', () => {
  assert.strictEqual(isToolSupported({ toolName: 'unknown' }), false);
  assert.strictEqual(isToolSupported({ toolName: '' }), false);
});

test('getTool - returns tool configuration', () => {
  const claude = getTool({ toolName: 'claude' });
  assert.strictEqual(claude.name, 'claude');
  assert.strictEqual(claude.executable, 'claude');
  assert.ok(claude.supportsJsonOutput);
});

test('getTool - throws for unknown tool', () => {
  assert.throws(() => {
    getTool({ toolName: 'unknown' });
  }, /Unknown tool: unknown/);
});

// Claude tool tests
test('claudeTool - mapModelToId with alias', () => {
  assert.strictEqual(
    claudeTool.mapModelToId({ model: 'sonnet' }),
    'claude-sonnet-5-5'
  );
  assert.strictEqual(
    claudeTool.mapModelToId({ model: 'opus' }),
    'claude-opus-5-5'
  );
  assert.strictEqual(
    claudeTool.mapModelToId({ model: 'haiku' }),
    'claude-haiku-5-5'
  );
});

test('claudeTool - mapModelToId with new opus 4.7 alias', () => {
  assert.strictEqual(
    claudeTool.mapModelToId({ model: 'opus-4-7' }),
    'claude-opus-4-7'
  );
  assert.strictEqual(
    claudeTool.mapModelToId({ model: 'claude-opus-4-7' }),
    'claude-opus-4-7'
  );
  // Backward compatibility - opus-4-6 still maps explicitly
  assert.strictEqual(
    claudeTool.mapModelToId({ model: 'opus-4-6' }),
    'claude-opus-4-6'
  );
});

test('claudeTool - mapModelToId with full ID', () => {
  assert.strictEqual(
    claudeTool.mapModelToId({ model: 'claude-3-opus-20240229' }),
    'claude-3-opus-20240229'
  );
});

test('claudeTool - buildArgs with prompt', () => {
  const args = claudeTool.buildArgs({ prompt: 'Hello' });
  assert.ok(args.includes('-p'));
  assert.ok(args.includes('Hello'));
});

test('claudeTool - buildArgs with model', () => {
  const args = claudeTool.buildArgs({ model: 'sonnet-5.5' });
  assert.ok(args.includes('--model'));
  assert.ok(args.includes('claude-sonnet-5-5'));
});

test('claudeTool - rolling aliases reach Claude Code unpinned (hive-mind#2290)', () => {
  for (const [model, expected] of [
    ['opus', 'opus'],
    ['Sonnet', 'sonnet'],
    ['HAIKU', 'haiku'],
    ['opus[1m]', 'opus[1m]'],
    ['fable', claudeTool.modelMap.fable],
    ['sonnet-5.5[1m]', 'claude-sonnet-5-5[1m]'],
  ]) {
    const args = claudeTool.buildArgs({ model, fallbackModel: model });
    assert.strictEqual(args[args.indexOf('--model') + 1], expected, model);
    assert.strictEqual(
      args[args.indexOf('--fallback-model') + 1],
      expected,
      model
    );
  }
  assert.strictEqual(
    claudeTool.mapModelToId({ model: 'sonnet' }),
    'claude-sonnet-5-5'
  );
});

test('claudeTool - aliases match case-insensitively and versions expand (hive-mind#2591)', () => {
  assert.strictEqual(
    claudeTool.mapModelToId({ model: 'Opus-4.7' }),
    'claude-opus-4-7'
  );
  assert.strictEqual(
    claudeTool.mapModelToId({ model: 'opus-6.1' }),
    'claude-opus-6-1'
  );
  assert.strictEqual(
    claudeTool.mapModelToId({ model: 'claude-sonnet-7' }),
    'claude-sonnet-7'
  );
  assert.strictEqual(
    claudeTool.mapModelToId({ model: 'unknown-6' }),
    'unknown-6'
  );
});

test('claudeTool - parseOutput with NDJSON', () => {
  const output = '{"type":"message","content":"Hello"}\n{"type":"done"}';
  const messages = claudeTool.parseOutput({ output });
  assert.strictEqual(messages.length, 2);
  assert.strictEqual(messages[0].type, 'message');
  assert.strictEqual(messages[1].type, 'done');
});

test('claudeTool - extractSessionId', () => {
  const output = '{"session_id":"abc123"}\n{"type":"done"}';
  const sessionId = claudeTool.extractSessionId({ output });
  assert.strictEqual(sessionId, 'abc123');
});

// Claude tool - new capability tests (issue #3)
test('claudeTool - buildArgs includes --dangerously-skip-permissions by default', () => {
  const args = claudeTool.buildArgs({});
  assert.ok(args.includes('--dangerously-skip-permissions'));
});

test('claudeTool - buildArgs uses stream-json output format', () => {
  const args = claudeTool.buildArgs({ json: true });
  assert.ok(args.includes('--output-format'));
  assert.ok(args.includes('stream-json'));
  assert.ok(!args.includes('json')); // Should not include plain 'json'
});

test('claudeTool - buildArgs with fallback model', () => {
  const args = claudeTool.buildArgs({
    model: 'opus',
    fallbackModel: 'sonnet-5.5',
  });
  assert.ok(args.includes('--model'));
  assert.ok(args.includes('opus'));
  assert.ok(args.includes('--fallback-model'));
  assert.ok(args.includes('claude-sonnet-5-5'));
});

test('claudeTool - buildArgs with append-system-prompt', () => {
  const args = claudeTool.buildArgs({
    appendSystemPrompt: 'Extra instructions',
  });
  assert.ok(args.includes('--append-system-prompt'));
  assert.ok(args.includes('Extra instructions'));
});

test('claudeTool - buildArgs with session management', () => {
  const args = claudeTool.buildArgs({
    sessionId: '123e4567-e89b-12d3-a456-426614174000',
    resume: 'abc123',
    forkSession: true,
  });
  assert.ok(args.includes('--session-id'));
  assert.ok(args.includes('123e4567-e89b-12d3-a456-426614174000'));
  assert.ok(args.includes('--resume'));
  assert.ok(args.includes('abc123'));
  assert.ok(args.includes('--fork-session'));
});

test('claudeTool - buildArgs with verbose mode', () => {
  const args = claudeTool.buildArgs({ verbose: true });
  assert.ok(args.includes('--verbose'));
});

test('claudeTool - buildArgs with input format stream-json', () => {
  const args = claudeTool.buildArgs({ jsonInput: true });
  assert.ok(args.includes('--input-format'));
  assert.ok(args.includes('stream-json'));
});

test('claudeTool - buildArgs with replay-user-messages', () => {
  const args = claudeTool.buildArgs({ replayUserMessages: true });
  assert.ok(args.includes('--replay-user-messages'));
});

test('claudeTool - buildArgs includes dangerously-skip-permissions by default', () => {
  const args = claudeTool.buildArgs({});
  assert.ok(args.includes('--dangerously-skip-permissions'));

  const argsWithAnyOption = claudeTool.buildArgs({ someUnknownOption: false });
  assert.ok(argsWithAnyOption.includes('--dangerously-skip-permissions'));
});

test('claudeTool - read-only uses plan mode without permission bypass', () => {
  const args = claudeTool.buildArgs({ readOnly: true });

  assert.ok(args.includes('--permission-mode'));
  assert.ok(args.includes('plan'));
  assert.ok(!args.includes('--dangerously-skip-permissions'));
});

test('claudeTool - supportsJsonInput is true', () => {
  assert.strictEqual(claudeTool.supportsJsonInput, true);
});

test('claudeTool - supports all new capability flags', () => {
  assert.strictEqual(claudeTool.supportsAppendSystemPrompt, true);
  assert.strictEqual(claudeTool.supportsForkSession, true);
  assert.strictEqual(claudeTool.supportsSessionId, true);
  assert.strictEqual(claudeTool.supportsFallbackModel, true);
  assert.strictEqual(claudeTool.supportsVerbose, true);
  assert.strictEqual(claudeTool.supportsReplayUserMessages, true);
});

// Codex tool tests
test('codexTool - mapModelToId with alias', () => {
  assert.strictEqual(codexTool.mapModelToId({ model: 'gpt5' }), 'gpt-5');
  assert.strictEqual(codexTool.mapModelToId({ model: 'o3' }), 'o3');
});

test('codexTool - buildArgs includes exec mode', () => {
  const args = codexTool.buildArgs({});
  assert.ok(args.includes('exec'));
  assert.ok(args.includes('--json'));
});

test('codexTool - read-only uses sandbox without bypass', () => {
  const args = codexTool.buildArgs({ readOnly: true });

  assert.ok(args.includes('--sandbox'));
  assert.ok(args.includes('read-only'));
  assert.ok(!args.includes('--dangerously-bypass-approvals-and-sandbox'));
});

test('codexTool - extractSessionId with thread_id', () => {
  const output = '{"thread_id":"thread-123"}\n{"type":"done"}';
  const sessionId = codexTool.extractSessionId({ output });
  assert.strictEqual(sessionId, 'thread-123');
});

test('codexTool - mapModelToId with gpt-5.5 family aliases', () => {
  assert.strictEqual(codexTool.mapModelToId({ model: 'gpt-5.5' }), 'gpt-5.5');
  assert.strictEqual(
    codexTool.mapModelToId({ model: 'gpt-5.5-mini' }),
    'gpt-5.5-mini'
  );
  assert.strictEqual(codexTool.mapModelToId({ model: 'gpt-5.4' }), 'gpt-5.4');
  assert.strictEqual(
    codexTool.mapModelToId({ model: 'gpt-5.3-codex' }),
    'gpt-5.3-codex'
  );
});

test('codexTool - default model is gpt-6.3-astra', () => {
  assert.strictEqual(codexTool.defaultModel, 'gpt-6.3-astra');
});

// OpenCode tool tests
test('opencodeTool - mapModelToId with alias', () => {
  assert.strictEqual(
    opencodeTool.mapModelToId({ model: 'grok' }),
    'opencode/grok-code'
  );
  assert.strictEqual(
    opencodeTool.mapModelToId({ model: 'gemini' }),
    'google/gemini-3.1-pro-preview'
  );
});

test('opencodeTool - buildArgs includes run mode', () => {
  const args = opencodeTool.buildArgs({});
  assert.ok(args.includes('run'));
  assert.ok(args.includes('--format'));
  assert.ok(args.includes('json'));
});

// Agent tool tests
test('agentTool - mapModelToId with alias', () => {
  assert.strictEqual(
    agentTool.mapModelToId({ model: 'grok' }),
    'opencode/grok-code'
  );
  assert.strictEqual(
    agentTool.mapModelToId({ model: 'sonnet' }),
    'anthropic/claude-sonnet-5-5'
  );
});

test('agentTool - buildArgs with model', () => {
  const args = agentTool.buildArgs({ model: 'grok' });
  assert.ok(args.includes('--model'));
  assert.ok(args.includes('opencode/grok-code'));
});

test('agentTool - supportsReadOnly is true', () => {
  assert.strictEqual(agentTool.supportsReadOnly, true);
});

test('agentTool - buildArgs read-only uses readonly permission mode', () => {
  const args = agentTool.buildArgs({ readOnly: true });
  const idx = args.indexOf('--permission-mode');
  assert.ok(idx !== -1);
  assert.strictEqual(args[idx + 1], 'readonly');
});

test('agentTool - buildArgs plan-only uses plan permission mode', () => {
  const args = agentTool.buildArgs({ planOnly: true });
  const idx = args.indexOf('--permission-mode');
  assert.ok(idx !== -1);
  assert.strictEqual(args[idx + 1], 'plan');
});

test('agentTool - buildArgs explicit permissionMode overrides read-only', () => {
  const args = agentTool.buildArgs({ readOnly: true, permissionMode: 'ask' });
  const idx = args.indexOf('--permission-mode');
  assert.ok(idx !== -1);
  assert.strictEqual(args[idx + 1], 'ask');
});

test('agentTool - buildArgs passes through permission JSON policy', () => {
  const policy = '{"edit":"deny"}';
  const args = agentTool.buildArgs({ permission: policy });
  const idx = args.indexOf('--permission');
  assert.ok(idx !== -1);
  assert.strictEqual(args[idx + 1], policy);
});

test('agentTool - buildArgs without read-only omits permission mode', () => {
  const args = agentTool.buildArgs({ model: 'grok' });
  assert.ok(!args.includes('--permission-mode'));
});

test('agentTool - supportsAsk is true', () => {
  assert.strictEqual(agentTool.supportsAsk, true);
});

test('agentTool - buildArgs approve-each uses ask mode and stream-json input', () => {
  const args = agentTool.buildArgs({ approveEach: true });
  const idx = args.indexOf('--permission-mode');
  assert.ok(idx !== -1);
  assert.strictEqual(args[idx + 1], 'ask');
  assert.ok(args.includes('--input-format'));
  assert.ok(args.includes('stream-json'));
});

test('claudeTool - supportsAsk is true', () => {
  assert.strictEqual(claudeTool.supportsAsk, true);
});

test('claudeTool - buildArgs approve-each keeps default permission mode', () => {
  const args = claudeTool.buildArgs({ approveEach: true });
  const idx = args.indexOf('--permission-mode');
  assert.ok(idx !== -1);
  assert.strictEqual(args[idx + 1], 'default');
  assert.ok(!args.includes('--dangerously-skip-permissions'));
});

test('non-relayable tools do not advertise supportsAsk', () => {
  assert.notStrictEqual(codexTool.supportsAsk, true);
  assert.notStrictEqual(qwenTool.supportsAsk, true);
  assert.notStrictEqual(geminiTool.supportsAsk, true);
  assert.notStrictEqual(opencodeTool.supportsAsk, true);
});

test('agentTool - extractUsage from step_finish events', () => {
  const output = `{"type":"step_finish","part":{"tokens":{"input":100,"output":50},"cost":0}}
{"type":"step_finish","part":{"tokens":{"input":200,"output":75},"cost":0}}`;
  const usage = agentTool.extractUsage({ output });
  assert.strictEqual(usage.inputTokens, 300);
  assert.strictEqual(usage.outputTokens, 125);
  assert.strictEqual(usage.stepCount, 2);
});

test('agentTool - detectErrors finds error messages', () => {
  const output = '{"type":"error","message":"Something went wrong"}';
  const result = agentTool.detectErrors({ output });
  assert.ok(result.hasError);
  assert.strictEqual(result.errorType, 'error');
});

test('agentTool - detectErrors returns false for normal output', () => {
  const output = '{"type":"step_finish","part":{}}';
  const result = agentTool.detectErrors({ output });
  assert.strictEqual(result.hasError, false);
});

test('agentTool - mapModelToId with nemotron-3-super-free (legacy)', () => {
  assert.strictEqual(
    agentTool.mapModelToId({ model: 'nemotron-3-super-free' }),
    'kilo/nemotron-3-super-free'
  );
});

test('agentTool - default model is kilo/nemotron-3.5-lightning-free', () => {
  assert.strictEqual(
    agentTool.defaultModel,
    'kilo/nemotron-3.5-lightning-free'
  );
});

test('agentTool - mapModelToId keeps deprecated qwen3.6-plus-free for backward compatibility', () => {
  assert.strictEqual(
    agentTool.mapModelToId({ model: 'qwen3.6-plus-free' }),
    'opencode/qwen3.6-plus-free'
  );
});

// Qwen tool tests
test('qwenTool - mapModelToId with alias', () => {
  assert.strictEqual(
    qwenTool.mapModelToId({ model: 'qwen3-coder' }),
    'qwen3-coder'
  );
  assert.strictEqual(
    qwenTool.mapModelToId({ model: 'coder' }),
    'qwen3-coder-480a35'
  );
  assert.strictEqual(qwenTool.mapModelToId({ model: 'gpt-4o' }), 'gpt-4o');
});

test('qwenTool - mapModelToId with full ID', () => {
  assert.strictEqual(
    qwenTool.mapModelToId({ model: 'custom-model' }),
    'custom-model'
  );
});

test('qwenTool - buildArgs with prompt', () => {
  const args = qwenTool.buildArgs({ prompt: 'Hello' });
  assert.ok(args.includes('-p'));
  assert.ok(args.includes('Hello'));
});

test('qwenTool - buildArgs with model', () => {
  const args = qwenTool.buildArgs({ model: 'qwen3-coder' });
  assert.ok(args.includes('--model'));
  assert.ok(args.includes('qwen3-coder'));
});

test('qwenTool - buildArgs uses stream-json output format by default', () => {
  const args = qwenTool.buildArgs({});
  assert.ok(args.includes('--output-format'));
  assert.ok(args.includes('stream-json'));
});

test('qwenTool - buildArgs with json output format', () => {
  const args = qwenTool.buildArgs({ streamJson: false, json: true });
  assert.ok(args.includes('--output-format'));
  assert.ok(args.includes('json'));
  assert.ok(!args.includes('stream-json'));
});

test('qwenTool - buildArgs includes --yolo by default', () => {
  const args = qwenTool.buildArgs({});
  assert.ok(args.includes('--yolo'));
});

test('qwenTool - buildArgs with --resume', () => {
  const args = qwenTool.buildArgs({ resume: 'session123' });
  assert.ok(args.includes('--resume'));
  assert.ok(args.includes('session123'));
});

test('qwenTool - buildArgs with --continue', () => {
  const args = qwenTool.buildArgs({ continueSession: true });
  assert.ok(args.includes('--continue'));
});

test('qwenTool - buildArgs with --all-files', () => {
  const args = qwenTool.buildArgs({ allFiles: true });
  assert.ok(args.includes('--all-files'));
});

test('qwenTool - buildArgs with --include-directories', () => {
  const args = qwenTool.buildArgs({ includeDirectories: ['src', 'lib'] });
  const dirIndex = args.indexOf('--include-directories');
  assert.ok(dirIndex !== -1);
  assert.ok(args.includes('src'));
  assert.ok(args.includes('lib'));
});

test('qwenTool - buildArgs with --include-partial-messages', () => {
  const args = qwenTool.buildArgs({
    streamJson: true,
    includePartialMessages: true,
  });
  assert.ok(args.includes('--include-partial-messages'));
});

test('qwenTool - buildArgs appends extra raw args', () => {
  const args = qwenTool.buildArgs({
    extraArgs: ['--checkpointing', '--approval-mode', 'default'],
  });
  assert.ok(args.includes('--checkpointing'));
  assert.ok(args.includes('--approval-mode'));
  assert.ok(args.includes('default'));
});

test('qwenTool - parseOutput with NDJSON', () => {
  const output = '{"type":"message","content":"Hello"}\n{"type":"done"}';
  const messages = qwenTool.parseOutput({ output });
  assert.strictEqual(messages.length, 2);
  assert.strictEqual(messages[0].type, 'message');
  assert.strictEqual(messages[1].type, 'done');
});

test('qwenTool - extractSessionId', () => {
  const output = '{"session_id":"abc123"}\n{"type":"done"}';
  const sessionId = qwenTool.extractSessionId({ output });
  assert.strictEqual(sessionId, 'abc123');
});

test('qwenTool - extractSessionId with sessionId format', () => {
  const output = '{"sessionId":"xyz789"}\n{"type":"done"}';
  const sessionId = qwenTool.extractSessionId({ output });
  assert.strictEqual(sessionId, 'xyz789');
});

test('qwenTool - extractUsage from output', () => {
  const output = `{"usage":{"input_tokens":100,"output_tokens":50,"total_tokens":150}}
{"usage":{"input_tokens":200,"output_tokens":75}}`;
  const usage = qwenTool.extractUsage({ output });
  assert.strictEqual(usage.inputTokens, 300);
  assert.strictEqual(usage.outputTokens, 125);
  assert.strictEqual(usage.totalTokens, 150); // First message had explicit total
});

test('qwenTool - extractUsage calculates total if not provided', () => {
  const output = '{"usage":{"input_tokens":100,"output_tokens":50}}';
  const usage = qwenTool.extractUsage({ output });
  assert.strictEqual(usage.inputTokens, 100);
  assert.strictEqual(usage.outputTokens, 50);
  assert.strictEqual(usage.totalTokens, 150); // Calculated from input + output
});

test('qwenTool - detectErrors finds error messages', () => {
  const output = '{"type":"error","message":"Something went wrong"}';
  const result = qwenTool.detectErrors({ output });
  assert.ok(result.hasError);
  assert.strictEqual(result.errorType, 'error');
  assert.strictEqual(result.message, 'Something went wrong');
});

test('qwenTool - detectErrors with error field', () => {
  const output = '{"error":"API rate limit exceeded"}';
  const result = qwenTool.detectErrors({ output });
  assert.ok(result.hasError);
  assert.strictEqual(result.message, 'API rate limit exceeded');
});

test('qwenTool - detectErrors returns false for normal output', () => {
  const output = '{"type":"message","content":"Hello"}';
  const result = qwenTool.detectErrors({ output });
  assert.strictEqual(result.hasError, false);
});

test('qwenTool - capability flags are correct', () => {
  assert.strictEqual(qwenTool.supportsJsonOutput, true);
  assert.strictEqual(qwenTool.supportsJsonInput, true);
  assert.strictEqual(qwenTool.supportsResume, true);
  assert.strictEqual(qwenTool.supportsContinueSession, true);
  assert.strictEqual(qwenTool.supportsYolo, true);
  assert.strictEqual(qwenTool.supportsAllFiles, true);
  assert.strictEqual(qwenTool.supportsIncludeDirectories, true);
  assert.strictEqual(qwenTool.supportsIncludePartialMessages, true);
});

test('qwenTool - buildCommand constructs correct command', () => {
  const cmd = qwenTool.buildCommand({
    workingDirectory: '/tmp/project',
    prompt: 'Review code',
    model: 'qwen3-coder',
  });
  assert.ok(cmd.includes('qwen'));
  assert.ok(cmd.includes('-p'));
  assert.ok(cmd.includes('Review code'));
  assert.ok(cmd.includes('--model'));
  assert.ok(cmd.includes('qwen3-coder'));
});

test('qwenTool - buildCommand combines system and user prompt', () => {
  const cmd = qwenTool.buildCommand({
    workingDirectory: '/tmp/project',
    prompt: 'Review code',
    systemPrompt: 'You are helpful',
  });
  assert.ok(cmd.includes('You are helpful'));
  assert.ok(cmd.includes('Review code'));
});

test('qwenTool - buildCommand reads prompt file with passthrough options', () => {
  const cmd = qwenTool.buildCommand({
    workingDirectory: '/tmp/project',
    prompt: 'inline prompt',
    systemPrompt: 'system prompt',
    promptFile: '/tmp/qwen prompt.txt',
    executable: '/opt/qwen code/qwen',
    extraEnv: [['QWEN_HOME', '/tmp/qwen home']],
    extraArgs: ['--approval-mode', 'default'],
    skipDefaultSafetyFlags: true,
  });

  assert.ok(cmd.startsWith('cat '));
  assert.ok(cmd.includes('/tmp/qwen prompt.txt'));
  // extraEnv travels in the spawn env, not on argv (issue #60)
  assert.ok(!cmd.includes('QWEN_HOME'));
  assert.ok(!cmd.includes('/tmp/qwen home'));
  assert.ok(cmd.includes('/opt/qwen code/qwen'));
  assert.ok(cmd.includes('--approval-mode'));
  assert.ok(cmd.includes('default'));
  assert.ok(!cmd.includes('inline prompt'));
  assert.ok(!cmd.includes('system prompt'));
  assert.ok(!cmd.includes('--yolo'));
});
// Gemini tool tests
test('geminiTool - mapModelToId with alias', () => {
  assert.strictEqual(geminiTool.mapModelToId({ model: 'flash' }), 'flash');
  assert.strictEqual(geminiTool.mapModelToId({ model: 'pro' }), 'pro');
  assert.strictEqual(
    geminiTool.mapModelToId({ model: '3-flash' }),
    'gemini-3-flash-preview'
  );
  assert.strictEqual(geminiTool.mapModelToId({ model: 'lite' }), 'flash-lite');
  assert.strictEqual(
    geminiTool.mapModelToId({ model: '3-pro' }),
    'gemini-3-pro-preview'
  );
});

test('geminiTool - mapModelToId with full ID', () => {
  assert.strictEqual(
    geminiTool.mapModelToId({ model: 'gemini-2.0-flash' }),
    'gemini-2.0-flash'
  );
});

test('geminiTool - buildArgs with prompt', () => {
  const args = geminiTool.buildArgs({ prompt: 'Hello', yolo: false });
  assert.ok(args.includes('-p'));
  assert.ok(args.includes('Hello'));
});

test('geminiTool - buildArgs with model', () => {
  const args = geminiTool.buildArgs({ model: 'flash', yolo: false });
  assert.ok(args.includes('-m'));
  assert.ok(args.includes('flash'));
});

test('geminiTool - buildArgs with yolo mode', () => {
  const args = geminiTool.buildArgs({ yolo: true });
  assert.ok(args.includes('--yolo'));
});

test('geminiTool - buildArgs with sandbox mode', () => {
  const args = geminiTool.buildArgs({ sandbox: true, yolo: false });
  assert.ok(args.includes('--sandbox'));
});

test('geminiTool - buildArgs with json output', () => {
  const args = geminiTool.buildArgs({ json: true, yolo: false });
  assert.ok(args.includes('--output-format'));
  assert.ok(args.includes('stream-json'));
});

test('geminiTool - buildArgs with debug mode', () => {
  const args = geminiTool.buildArgs({ debug: true, yolo: false });
  assert.ok(args.includes('-d'));
});

test('geminiTool - buildArgs with checkpointing', () => {
  const args = geminiTool.buildArgs({ checkpointing: true, yolo: false });
  assert.ok(args.includes('--checkpointing'));
});

test('geminiTool - buildArgs with interactive mode', () => {
  const args = geminiTool.buildArgs({
    prompt: 'Hello',
    interactive: true,
    yolo: false,
  });
  assert.ok(args.includes('-i'));
  assert.ok(args.includes('Hello'));
  assert.ok(!args.includes('-p'));
});

test('geminiTool - buildArgs appends extra raw args', () => {
  const args = geminiTool.buildArgs({
    extraArgs: ['--telemetry', 'false'],
    yolo: false,
  });
  assert.ok(args.includes('--telemetry'));
  assert.ok(args.includes('false'));
});

test('geminiTool - parseOutput with NDJSON', () => {
  const output = '{"type":"message","content":"Hello"}\n{"type":"done"}';
  const messages = geminiTool.parseOutput({ output });
  assert.strictEqual(messages.length, 2);
  assert.strictEqual(messages[0].type, 'message');
  assert.strictEqual(messages[1].type, 'done');
});

test('geminiTool - extractSessionId', () => {
  const output = '{"session_id":"abc123"}\n{"type":"done"}';
  const sessionId = geminiTool.extractSessionId({ output });
  assert.strictEqual(sessionId, 'abc123');
});

test('geminiTool - extractSessionId with conversation_id', () => {
  const output = '{"conversation_id":"conv456"}\n{"type":"done"}';
  const sessionId = geminiTool.extractSessionId({ output });
  assert.strictEqual(sessionId, 'conv456');
});

test('geminiTool - extractUsage with standard format', () => {
  const output = '{"usage":{"input_tokens":100,"output_tokens":50}}';
  const usage = geminiTool.extractUsage({ output });
  assert.strictEqual(usage.inputTokens, 100);
  assert.strictEqual(usage.outputTokens, 50);
  assert.strictEqual(usage.totalTokens, 150);
});

test('geminiTool - extractUsage with Gemini format', () => {
  const output =
    '{"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":50,"totalTokenCount":150}}';
  const usage = geminiTool.extractUsage({ output });
  assert.strictEqual(usage.inputTokens, 100);
  assert.strictEqual(usage.outputTokens, 50);
  assert.strictEqual(usage.totalTokens, 150);
});

test('geminiTool - detectErrors with error', () => {
  const output = '{"type":"error","message":"Something went wrong"}';
  const result = geminiTool.detectErrors({ output });
  assert.ok(result.hasError);
  assert.strictEqual(result.errorType, 'error');
  assert.strictEqual(result.message, 'Something went wrong');
});

test('geminiTool - detectErrors returns false for normal output', () => {
  const output = '{"type":"message","content":"Hello"}';
  const result = geminiTool.detectErrors({ output });
  assert.strictEqual(result.hasError, false);
});

test('geminiTool - supportsYolo is true', () => {
  assert.strictEqual(geminiTool.supportsYolo, true);
});

test('geminiTool - supportsSandbox is true', () => {
  assert.strictEqual(geminiTool.supportsSandbox, true);
});

test('geminiTool - supportsCheckpointing is true', () => {
  assert.strictEqual(geminiTool.supportsCheckpointing, true);
});

test('geminiTool - supportsDebug is true', () => {
  assert.strictEqual(geminiTool.supportsDebug, true);
});

test('geminiTool - default model is flash', () => {
  assert.strictEqual(geminiTool.defaultModel, 'flash');
});

test('geminiTool - buildCommand reads prompt file with passthrough options', () => {
  const cmd = geminiTool.buildCommand({
    workingDirectory: '/tmp/project',
    prompt: 'inline prompt',
    systemPrompt: 'system prompt',
    promptFile: '/tmp/gemini prompt.txt',
    executable: '/opt/gemini cli/gemini',
    extraEnv: [['GEMINI_HOME', '/tmp/gemini home']],
    extraArgs: ['--telemetry', 'false'],
    skipDefaultSafetyFlags: true,
  });

  assert.ok(cmd.startsWith('cat '));
  assert.ok(cmd.includes('/tmp/gemini prompt.txt'));
  // extraEnv travels in the spawn env, not on argv (issue #60)
  assert.ok(!cmd.includes('GEMINI_HOME'));
  assert.ok(!cmd.includes('/tmp/gemini home'));
  assert.ok(cmd.includes('/opt/gemini cli/gemini'));
  assert.ok(cmd.includes('--telemetry'));
  assert.ok(cmd.includes('false'));
  assert.ok(!cmd.includes('inline prompt'));
  assert.ok(!cmd.includes('system prompt'));
  assert.ok(!cmd.includes('--yolo'));
});

test('codex - withdrawn openai/formal-ai aliases pass through unmapped', () => {
  const codex = getTool({ toolName: 'codex' });
  assert.strictEqual(codex.modelMap['openai/formal-ai'], undefined);
  assert.strictEqual(codex.modelMap['openai.formal-ai'], undefined);
});

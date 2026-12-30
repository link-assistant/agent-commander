import { validateStartAgentOptions } from '../cli-parser.mjs';
import { assertPermissionModesSupported } from '../command-builder.mjs';
import { prepareCompatibleGateway } from '../openai-compatible-gateway.mjs';
import { buildChildEnvironment } from '../tools/shell.mjs';
import { connectorArgs } from '../stdio-connector.mjs';
import { resolveToolConfig, tools } from '../tools/index.mjs';
import {
  assertLaunchOptionsSupported,
  codexMcpServersOverride,
} from '../tools/launch-options.mjs';
import { validateChoice, concurrencyKey } from './settings.mjs';

function checkConnection(options, fail) {
  const { connector, tool, transport, protocol, endpoint } = options;
  if (endpoint !== undefined) {
    if (
      tool !== 'opencode' ||
      connector !== 'cli' ||
      !/^https?:\/\//i.test(endpoint)
    ) {
      fail(
        'endpoint',
        'expected an OpenCode CLI HTTP(S) URL without credentials, query or fragment'
      );
    }
    if (options.gateway || options.maxOutputTokens) {
      fail(
        'endpoint',
        'cannot apply gateway or output budget to a shared server'
      );
    }
  }
  if (transport !== (endpoint ? 'http' : 'stdio')) {
    fail('transport', 'unsupported transport for this connection');
  }
  const expected = { cli: transport, 'app-server': 'json-rpc', rpc: 'rpc' }[
    connector
  ];
  if (protocol !== expected) {
    fail('protocol', `expected ${expected} for this connector`);
  }
  if (connector !== 'cli') {
    try {
      connectorArgs({ ...options, ...options.toolOptions });
    } catch (error) {
      fail('connector', error.message);
    }
  }
}

function checkSafety(options, settings, fail) {
  const {
    readOnly,
    approveEach,
    webAccess,
    endpoint,
    toolOptions: o,
  } = options;
  if (readOnly && approveEach) {
    fail('approve-each', 'conflicts with read-only or plan-only');
  }
  if (
    readOnly &&
    ((o.sandboxMode && o.sandboxMode !== 'read-only') ||
      (o.approvalMode && o.approvalMode !== 'never'))
  ) {
    fail('read-only', 'requires read-only sandbox and never approval');
  }
  if (endpoint && (readOnly || approveEach || webAccess !== undefined)) {
    fail('endpoint', 'cannot enforce local restrictions on a shared server');
  }
  if (
    [
      readOnly,
      approveEach,
      webAccess !== undefined,
      o.sandboxMode,
      o.sandbox,
      o.approvalMode,
      endpoint,
    ].some(Boolean)
  ) {
    checkNative(settings, fail);
    checkPermissions(o, fail);
  }
}

function checkPermissions(o, fail) {
  if (
    o.permissionMode ||
    o.permission ||
    o.readOnly === false ||
    o.planOnly === false ||
    o.approveEach === false
  ) {
    fail('toolOptions', 'cannot override enforced permission settings');
  }
}

function checkNative(settings, fail) {
  for (const [key, { line }] of settings) {
    const raw = key.startsWith('native.') && key !== concurrencyKey;
    const executable = key === 'tool-executable' && line !== 0;
    if (
      raw ||
      executable ||
      ['tool-arg', 'tool-env', 'docker-arg'].includes(key)
    ) {
      fail(
        key,
        'raw options cannot be combined with enforced restrictions or a shared endpoint'
      );
    }
  }
}

function checkCapabilities(options, config, settings, fail) {
  for (const key of [
    'append-system-prompt',
    'fallback-model',
    'reasoning-summary',
    'service-tier',
    'verbose',
    'fork-session',
    'session-id',
    'replay-user-messages',
    'resume',
    'input-file',
    'live-input',
  ]) {
    const capability =
      { 'input-file': 'InputFiles', 'live-input': 'JsonInput' }[key] ??
      key.replace(/(^|-)([a-z])/g, (_, prefix, c) => c.toUpperCase());
    if (settings.get(key)?.value && !config?.[`supports${capability}`]) {
      fail(key, `unsupported for ${options.tool}`);
    }
  }
  const { sandbox, sandboxMode, approvalMode } = options.toolOptions;
  if (
    sandboxMode !== undefined &&
    (options.tool !== 'codex' || typeof sandboxMode !== 'string')
  ) {
    fail('sandbox', 'expected a Codex sandbox mode');
  }
  if (
    sandbox !== undefined &&
    (options.tool !== 'gemini' || typeof sandbox !== 'boolean')
  ) {
    fail('sandbox', 'expected a Gemini boolean sandbox setting');
  }
  if (approvalMode !== undefined && options.tool !== 'codex') {
    fail('approval-mode', 'supported only for Codex');
  }
}

function adapterKey(settings, error) {
  const keys = [...settings.keys()];
  return (
    keys
      .filter((key) => error.includes(`--${key}`))
      .sort((a, b) => b.length - a.length)[0] ??
    keys.find(
      (key) =>
        (error.includes('gateway') && key.startsWith('gateway-')) ||
        (error.includes('webAccess') && key === 'web-access')
    ) ??
    'isolation'
  );
}

function checkAdapter(options, settings, fail) {
  const { tool, toolOverrides, readOnly, planOnly, approveEach, resume } =
    options;
  const toolConfig = resolveToolConfig({ toolName: tool, toolOverrides });
  if (
    !toolConfig ||
    (!Object.hasOwn(tools, tool) && !toolOverrides?.buildCommand)
  ) {
    throw new Error(
      'Unknown tool, select a registered adapter or supply toolOverrides.buildCommand'
    );
  }
  checkCapabilities(options, toolConfig, settings, fail);
  try {
    assertPermissionModesSupported({
      tool,
      toolConfig,
      readOnly,
      planOnly,
      approveEach,
    });
  } catch (error) {
    fail(
      planOnly ? 'plan-only' : readOnly ? 'read-only' : 'approve-each',
      error.message
    );
  }
  try {
    assertLaunchOptionsSupported({
      tool,
      toolConfig,
      tools,
      resume,
      requested: { ...options, ...options.toolOptions },
    });
  } catch (error) {
    fail(adapterKey(settings, error.message), error.message);
  }
  checkProvider(options, fail);
}

function checkProvider(options, fail) {
  const { tool } = options;
  if (
    options.gateway &&
    tool === 'pi' &&
    (typeof options.model !== 'string' || !options.model.trim())
  ) {
    fail('gateway-token-env', 'gateway requires a model (--model)');
  }
  if (options.gateway && ['agent', 'opencode'].includes(tool)) {
    // Check the native model fallback using a copy of the child's environment.
    const env = buildChildEnvironment(options.toolOptions);
    try {
      prepareCompatibleGateway({
        tool,
        gateway: options.gateway,
        model: options.model,
        env,
      });
    } catch (error) {
      fail('gateway-token-env', error.message);
    }
  }
  if (tool === 'codex' && options.mcpConfig) {
    try {
      codexMcpServersOverride(options.mcpConfig, options.workingDirectory);
    } catch {
      fail('mcp-config', 'expected an object containing mcpServers');
    }
  }
}

export function validateConfig(options, settings) {
  const fail = (key, message) => {
    const { source, line } = settings.get(key) ?? { source: 'api', line: 0 };
    throw new Error(`${source}:${line}: ${key}: ${message}`);
  };
  for (const [key, { value, source, line }] of settings) {
    validateChoice(key, value, `${source}:${line}: ${key}`);
  }
  checkSafety(options, settings, fail);
  checkAdapter(options, settings, fail);
  checkConnection(options, fail);
  const { errors } = validateStartAgentOptions({
    workingDirectory: '.',
    ...options,
  });
  if (errors.length) {
    const [error] = errors;
    fail(adapterKey(settings, error), error);
  }
  if (
    options.inputFiles?.length &&
    options.readOnly &&
    options.isolation !== 'docker'
  ) {
    fail('input-file', 'read-only staged input requires Docker isolation');
  }
}

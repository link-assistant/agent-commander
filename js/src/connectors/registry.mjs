import { describeSettings } from '../config/options.mjs';
import { connectorOptions } from './config.mjs';
import { resolve } from 'node:path';
import { buildChildEnvironment } from '../tools/shell.mjs';
import {
  ConnectorError,
  deadline,
  diagnostic,
  inspectBinary,
  validateEndpoint,
} from './diagnostics.mjs';
import { adapters as native } from './native.mjs';
import { adapters as rpc } from './rpc.mjs';
import { adapters as http } from './http.mjs';
import { adapters as sdk } from './sdk.mjs';
import { adapters as pty } from './pty.mjs';

const registry = new Map();
const key = (tool, id) => JSON.stringify([tool, id]);

/** Install an adapter for one or more tools. Returns an unregister function. */
export function registerConnector(adapter) {
  const { id, tools, open, capabilities } = adapter;
  if (
    !id ||
    id === 'auto' ||
    !tools?.length ||
    typeof open !== 'function' ||
    !Array.isArray(capabilities)
  ) {
    throw new TypeError(
      'Connector requires id, tools, capabilities and open()'
    );
  }
  const entries = tools.map((tool) => key(tool, id));
  if (entries.some((name) => registry.has(name))) {
    throw new TypeError(`Connector already registered: ${id}`);
  }
  for (const name of entries) {
    registry.set(name, adapter);
  }
  return () => {
    for (const name of entries) {
      if (registry.get(name) === adapter) {
        registry.delete(name);
      }
    }
  };
}

for (const adapter of [...native, ...rpc, ...http, ...sdk, ...pty]) {
  registerConnector(adapter);
}

function describe(adapter, tool) {
  const metadata = { ...adapter };
  delete metadata.open;
  delete metadata.probe;
  delete metadata.tools;
  return { ...metadata, tool, capabilities: [...adapter.capabilities] };
}

/** Static inventory. Does not spawn processes or contact endpoints. */
export function listConnectors(tool) {
  const rows = [];
  for (const [name, adapter] of registry) {
    const [agent] = JSON.parse(name);
    if (!tool || agent === tool) {
      rows.push(describe(adapter, agent));
    }
  }
  return rows;
}

const configured = Symbol('configured');

function validateOptions(options) {
  const { tool, endpoint, timeoutMs = 120000, required = [] } = options;
  if (
    !tool ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > 2147483647 ||
    !Array.isArray(required)
  ) {
    throw new ConnectorError(
      'config',
      'Expected tool, positive timeoutMs and an array of required capabilities'
    );
  }
  if (!options.connector) {
    throw new ConnectorError('config', 'Choose an explicit connector or auto');
  }
  validateArguments(options);
  if (endpoint !== undefined) {
    validateEndpoint(endpoint);
  }
  checkLegacy(options);
  return { ...options, required, timeoutMs };
}

/** Check static adapter constraints without loading modules, reading secrets or probing. */
export function inspectConnectorConfig(input, source = 'api') {
  const { options, settings } = connectorOptions(input, source);
  const validated = validateOptions(options);
  const { tool, connector } = validated;
  const adapter = registry.get(key(tool, connector));
  // Allow standalone inspection of custom tools without importing their code.
  if (
    connector !== 'auto' &&
    (adapter || (!input.connectorModule && listConnectors(tool).length))
  ) {
    try {
      checkRoute(adapter, { ...validated, token: Boolean(validated.tokenEnv) });
    } catch (error) {
      const name = routeSetting(validated, adapter);
      const at = settings.get(name) ?? settings.get('connector');
      throw new ConnectorError(
        error.code,
        `${at.source}:${at.line}: ${name}: ${error.message}`
      );
    }
  }
  for (const [name, value] of [
    ['timeout-ms', validated.timeoutMs],
    ['json', false],
  ]) {
    if (!settings.has(name)) {
      settings.set(name, { value, source: 'default', line: 0 });
    }
  }
  return describeSettings(settings);
}

function routeSetting(options, adapter) {
  if (adapter && options.transport && options.transport !== adapter.transport) {
    return 'transport';
  }
  return adapter && options.protocol ? 'protocol' : 'connector';
}

export function configure(input) {
  if (input[configured]) {
    return input;
  }
  const options = validateOptions(connectorOptions(input).options);
  const { tokenEnv } = options;
  const env = buildChildEnvironment(options);
  if (tokenEnv && !env[tokenEnv]) {
    throw new ConnectorError(
      'auth',
      'The configured tokenEnv variable is empty or missing'
    );
  }
  return {
    ...options,
    [configured]: true,
    env,
    token: tokenEnv ? env[tokenEnv] : options.token,
    workingDirectory: resolve(options.workingDirectory ?? '.'),
  };
}

function validateArguments(options) {
  for (const name of ['resume', 'model', 'tokenEnv', 'sessionId', 'taskId']) {
    const value = options[name];
    if (
      value !== undefined &&
      (typeof value !== 'string' || !value || value.startsWith('-'))
    ) {
      throw new ConnectorError(
        'config',
        `Expected a nonempty ${name} that does not begin with a dash`
      );
    }
  }
}

function checkLegacy(options) {
  const unsupported = [
    'sandbox',
    'permissionMode',
    'approvalMode',
    'permission',
    'gateway',
    'mcpConfig',
    'strictMcpConfig',
    'webAccess',
    'additionalDirectories',
    'inputFiles',
    'jsonSchema',
    'toolOverrides',
    'toolOptions',
    'isolation',
    'detached',
    'dryRun',
    'temperature',
    'maxOutputTokens',
    'onPermissionRequest',
    'appendSystemPrompt',
    'appendSystemPromptFile',
    'extraArgs',
    'prefixArgs',
    'skipDefaultSafetyFlags',
    'failFastOnAuthError',
  ].find((name) => options[name] !== undefined);
  if (unsupported) {
    throw new ConnectorError(
      'unsupported',
      `Explicit connectors cannot apply ${unsupported}. Use connector-specific options or omit connector for a legacy launch.`
    );
  }
}

function alternatives(tool) {
  return (
    listConnectors(tool)
      .map((row) => row.id)
      .join(', ') || 'register an adapter for this tool'
  );
}

export function requireFeatures(options, capabilities) {
  const missing = options.required.filter(
    (item) => !capabilities.includes(item)
  );
  if (missing.length) {
    throw new ConnectorError(
      'unsupported',
      `Missing required capabilities: ${missing.join(', ')}`
    );
  }
}

function checkRoute(adapter, options) {
  const { endpoint, tool, connector } = options;
  if (!adapter) {
    throw new ConnectorError(
      'unsupported',
      `Unknown connector ${connector} for ${tool}`
    );
  }
  checkProtocol(adapter, options);
  const remote =
    adapter.requiresEndpoint ??
    ['http', 'websocket', 'unix'].includes(adapter.transport);
  if (remote && !endpoint) {
    throw new ConnectorError(
      'endpoint',
      `${connector} requires an explicit endpoint`
    );
  }
  if (
    endpoint &&
    !remote &&
    !['attach', 'queue', 'pty'].includes(connector) &&
    !adapter.acceptsEndpoint
  ) {
    throw new ConnectorError(
      'unsupported',
      `${connector} cannot use this endpoint`
    );
  }
  checkFeatures(adapter, options);
  requireFeatures(options, adapter.capabilities);
}

function checkProtocol(adapter, options) {
  const { connector, tool } = options;
  const protocol = { 'app-server': 'json-rpc', rpc: 'rpc' }[connector];
  if (
    (options.transport && options.transport !== adapter.transport) ||
    (options.protocol &&
      ![protocol, adapter.protocol].includes(options.protocol))
  ) {
    throw new ConnectorError(
      'unsupported',
      'Protocol or transport does not match the selected connector'
    );
  }
  if (
    (options.reasoningEffort !== undefined ||
      options.reasoningSummary !== undefined ||
      options.serviceTier !== undefined ||
      options.maxConcurrentThreads !== undefined) &&
    (tool !== 'codex' ||
      (connector !== 'app-server' &&
        (options.maxConcurrentThreads !== undefined ||
          !['print', 'pipe', 'file'].includes(connector))))
  ) {
    throw new ConnectorError(
      'unsupported',
      'Use a private app-server for concurrency or a local Codex CLI for reasoning'
    );
  }
}

function checkFeatures(adapter, options) {
  checkCredentials(adapter, options);
  checkExtraFlags(adapter, options);
  checkLaunchFlags(adapter, options);
  if (options.liveInput && !adapter.capabilities.includes('successive')) {
    throw new ConnectorError(
      'unsupported',
      'liveInput needs a successive-turn connection'
    );
  }
  if (options.resume && !adapter.capabilities.includes('resume')) {
    throw new ConnectorError(
      'unsupported',
      'This route cannot resume a session'
    );
  }
  if (options.systemPrompt && adapter.protocol !== 'sdk') {
    throw new ConnectorError(
      'unsupported',
      'This route cannot apply systemPrompt'
    );
  }
  if (
    !native.includes(adapter) &&
    [
      options.continueSession,
      options.forkSession,
      options.sessionId,
      options.promptFile,
      options.outputFormat,
      options.includePartialMessages,
      options.thinking,
    ].some(Boolean)
  ) {
    throw new ConnectorError(
      'unsupported',
      'This route cannot apply native CLI session, file or encoding flags'
    );
  }
}

function checkLaunchFlags(adapter, options) {
  if (
    options.daemonPort !== undefined &&
    (adapter.id !== 'pty' ||
      options.tool !== 'qwen' ||
      options.terminalMode !== 'attach' ||
      !/^\d+$/.test(options.daemonPort) ||
      Number(options.daemonPort) < 1 ||
      Number(options.daemonPort) > 65535)
  ) {
    throw new ConnectorError(
      'unsupported',
      'Use daemonPort with a Qwen terminal attachment and a valid port'
    );
  }
  if (
    (options.standalone || options.cloudEnvironment) &&
    !native.includes(adapter)
  ) {
    throw new ConnectorError(
      'unsupported',
      'Use the corresponding native CLI route for standalone or cloudEnvironment'
    );
  }
  if ((options.mcpTool || options.recipient) && adapter.protocol !== 'mcp') {
    throw new ConnectorError(
      'unsupported',
      'Only MCP clients can select an MCP tool or recipient'
    );
  }
}

function checkExtraFlags(adapter, options) {
  if (options.taskId && (adapter.id !== 'a2a' || !options.resume)) {
    throw new ConnectorError(
      'unsupported',
      'Use taskId with an A2A resume context'
    );
  }
  if (options.terminalMode && options.connector !== 'pty') {
    throw new ConnectorError('unsupported', 'terminalMode requires pty');
  }
  if (
    (options.jsonFd !== undefined || options.inputFile || options.jsonFile) &&
    adapter.protocol !== 'dual-output'
  ) {
    throw new ConnectorError(
      'unsupported',
      'Use qwen-io or qwen-io-attach for file and descriptor options'
    );
  }
  if (
    options.username &&
    (!options.token || !['http', 'sdk'].includes(adapter.transport))
  ) {
    throw new ConnectorError(
      'unsupported',
      'Basic authentication requires an HTTP endpoint and tokenEnv'
    );
  }
}

function checkCredentials(adapter, options) {
  const { connector, tool, token, tokenEnv } = options;
  if (
    token &&
    !adapter.requiresEndpoint &&
    !['websocket', 'unix', 'http'].includes(adapter.transport) &&
    !['attach', 'pty', 'queue'].includes(connector)
  ) {
    throw new ConnectorError(
      'unsupported',
      'This adapter cannot use endpoint credentials'
    );
  }
  if (
    token &&
    ['queue', 'pty'].includes(connector) &&
    (!tokenEnv || !options.endpoint || tool !== 'codex')
  ) {
    throw new ConnectorError(
      'unsupported',
      'This client requires Codex --remote and tokenEnv'
    );
  }
}

async function inspectRoute(options, adapter) {
  checkRoute(adapter, options);
  options.executable ??= adapter.executables?.[options.tool] ?? options.tool;
  await inspectBinary(options, adapter);
  const report = (await adapter.probe?.(options)) ?? {};
  if (report.available === false) {
    throw new ConnectorError(
      report.code || 'unsupported',
      report.message || 'Probe failed'
    );
  }
  const info = {
    ...describe(adapter, options.tool),
    version: options.version,
    ...report,
    available: true,
  };
  requireFeatures(options, info.capabilities);
  return info;
}

// Automatic selection never retries a send, opens a session or changes the
// trust boundary while considering candidates.
function candidates(options) {
  if (options.connector !== 'auto') {
    return [options.connector];
  }
  if (options.endpoint) {
    if (/^https?:/i.test(options.endpoint)) {
      return ['http', 'http-v2', 'a2a'];
    }
    return [
      /^wss?:/i.test(options.endpoint) ? 'app-server-ws' : 'app-server-unix',
    ];
  }
  return ['print', 'stream-json', 'app-server', 'rpc', 'acp'];
}

export async function selectConnector(input) {
  const base = configure(input);
  const attempts = [];
  for (const connector of candidates(base)) {
    const adapter = registry.get(key(base.tool, connector));
    const abort = new AbortController();
    const options = { ...base, connector, signal: abort.signal };
    try {
      const info = await deadline(
        () => inspectRoute(options, adapter),
        options.timeoutMs,
        () => abort.abort()
      );
      return { adapter, options, abort, info: { ...info, attempts } };
    } catch (error) {
      abort.abort();
      const { code, message } = diagnostic(error, options);
      attempts.push({ connector, code, message });
      if (
        base.connector !== 'auto' ||
        !['missing', 'unsupported', 'dependency'].includes(code)
      ) {
        break;
      }
    }
  }
  const detail = attempts.map((a) => `${a.connector}: ${a.message}`).join('. ');
  throw new ConnectorError(
    attempts.at(-1).code,
    `${detail}. Available for ${base.tool}: ${alternatives(base.tool)}`
  );
}

/** Probe only the selected route. Returns a serializable diagnostic on failure. */
export async function probeConnector(options) {
  try {
    const { info, abort } = await selectConnector({
      ...options,
      probeOnly: true,
    });
    abort.abort();
    return info;
  } catch (error) {
    const { code, message } = diagnostic(error, options);
    return {
      tool: options.tool,
      id: options.connector,
      available: false,
      code,
      message,
    };
  }
}

import { readFileSync } from 'node:fs';
import { mergeLayers } from '../config/layers.mjs';
import { describeSettings } from '../config/options.mjs';
import { concurrencyKey } from '../config/settings.mjs';
import { parseNotation } from '../notation.mjs';
import { ConnectorError } from './diagnostics.mjs';

// The connector host has independent launch defaults. In particular planOnly
// and readOnly are distinct policies, and outputFormat belongs to the agent.
const fields = {
  attach: 'attachments',
  require: 'required',
  'tool-executable': 'executable',
  sandbox: 'sandboxMode',
  [concurrencyKey]: 'maxConcurrentThreads',
};
const supported = new Set([
  'tool',
  'working-directory',
  'connector',
  'protocol',
  'transport',
  'endpoint',
  'timeout-ms',
  'model',
  'prompt',
  'prompt-file',
  'system-prompt',
  'resume',
  'session-id',
  'read-only',
  'approve-each',
  'plan-only',
  'live-input',
  'fork-session',
  'json',
  'reasoning-effort',
  'standalone',
  'continue-session',
  'include-partial-messages',
  'task-id',
  'output-format',
  'server-directory',
  'terminal-mode',
  'daemon-port',
  'cloud-environment',
  'project',
  'mcp-tool',
  'recipient',
  'json-file',
  'json-fd',
  ...Object.keys(fields),
]);

function field(key) {
  return fields[key] ?? key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

function load(value) {
  let config = value ?? {};
  if (typeof config === 'string') {
    const inline = /^\s*[({]/.test(config);
    try {
      if (config === '-') {
        throw new Error('Stdin is reserved for controls');
      }
      config = parseNotation(inline ? config : readFileSync(config, 'utf8'));
    } catch {
      throw new ConnectorError(
        'config',
        `${inline ? 'connectorConfig' : config}: expected a LiNo or JSON connector object`
      );
    }
  }
  if (
    !config ||
    typeof config !== 'object' ||
    Array.isArray(config) ||
    'token' in config
  ) {
    throw new ConnectorError(
      'config',
      'Expected a connector options object. Use tokenEnv for credentials.'
    );
  }
  return config;
}

function resolve(input, source) {
  const config = load(input.connectorConfig);
  if (
    input.toolOptions &&
    Object.keys(input.toolOptions).every((key) =>
      ['executable', 'sandboxMode', 'sessionId', 'forkSession'].includes(key)
    )
  ) {
    input = { ...input.toolOptions, ...input, toolOptions: undefined };
  }
  const options = {
    ...config,
    ...Object.fromEntries(
      Object.entries(input).filter(([, v]) => v !== undefined)
    ),
  };
  const explicit = new Map();
  for (const key of supported) {
    const name = field(key);
    if (options[name] !== undefined) {
      explicit.set(key, {
        value: options[name],
        source: input[name] === undefined ? 'connectorConfig' : source,
        line: 0,
      });
    }
  }
  const settings = mergeLayers(options, explicit, true, false);
  for (const [key, record] of settings) {
    if (!supported.has(key)) {
      throw new ConnectorError(
        'unsupported',
        `${record.source}:${record.line}: ${key} is unsupported for explicit connectors`
      );
    }
    options[field(key)] = record.value;
  }
  checkSettings(options, settings);
  return { options, settings };
}

function checkSettings(options, settings) {
  const executable = settings.get('tool-executable');
  if (
    executable?.line &&
    (options.endpoint ||
      options.readOnly ||
      options.approveEach ||
      options.planOnly ||
      options.sandboxMode)
  ) {
    throw new ConnectorError(
      'unsupported',
      `${executable.source}:${executable.line}: tool-executable cannot override an enforced restriction or a shared endpoint`
    );
  }
  if (
    options.maxConcurrentThreads !== undefined &&
    (!Number.isSafeInteger(options.maxConcurrentThreads) ||
      options.maxConcurrentThreads < 1)
  ) {
    throw new ConnectorError(
      'config',
      'Expected a positive Codex concurrency limit'
    );
  }
}

export function connectorOptions(input) {
  return resolve(input, 'api').options;
}

/** Inspect common scoped settings without starting a probe or reading credentials. */
export function inspectConnectorConfig(input, source = 'api') {
  const { options, settings } = resolve(input, source);
  for (const [key, value] of [
    ['timeout-ms', 120000],
    ['json', false],
  ]) {
    if (!settings.has(key)) {
      settings.set(key, { value, source: 'default', line: 0 });
    }
  }
  if (!options.connector) {
    throw new ConnectorError('config', 'Choose an explicit connector or auto');
  }
  return describeSettings(settings);
}

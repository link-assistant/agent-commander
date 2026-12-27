import { toTomlValue } from '../tools/launch-options.mjs';
import { optionKeys, concurrencyKey } from './settings.mjs';

const names = {
  'add-dir': 'additionalDirectories',
  attach: 'attachments',
  'input-file': 'inputFiles',
  'docker-arg': 'dockerArgs',
  'tool-env': 'extraEnv',
  'tool-arg': 'extraArgs',
  'tool-executable': 'executable',
};
const toolKeys = new Set([
  'append-system-prompt',
  'fallback-model',
  'verbose',
  'replay-user-messages',
  'session-id',
  'fork-session',
  'tool-executable',
  'tool-arg',
  'tool-env',
  'skip-default-safety-flags',
  'approval-mode',
]);

function camel(key) {
  return key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}
function field(key, tool) {
  if (key === 'sandbox' && tool === 'codex') {
    return 'sandboxMode';
  }
  return names[key] ?? camel(key);
}

/** Collect only supplied values so false and zero survive defaulting. */
export function explicitOptions(options, source) {
  const values = new Map();
  for (const key of optionKeys) {
    if (key.startsWith('native.')) {
      continue;
    }
    const name = field(key, options.tool);
    const explicit = options.toolOptions?.[name];
    let value = explicit === undefined ? options[camel(key)] : explicit;
    if (key.startsWith('gateway-')) {
      value = options.gateway?.[camel(key.slice(8))];
    } else if (value === undefined && !toolKeys.has(key)) {
      value = options[name];
    }
    if (value !== undefined) {
      values.set(key, { value, source, line: 0 });
    }
  }
  return values;
}

function nativeOptions(settings, toolOptions) {
  const args = [];
  const env = [];
  for (const [key, { value }] of settings) {
    if (key === 'native.arg') {
      args.push(...value);
    } else if (key.startsWith('native.env.')) {
      env.push([key.slice(11), value]);
    } else if (key.startsWith('native.')) {
      args.push('-c', `${key.slice(7)}=${toTomlValue(value)}`);
    }
  }
  if (args.length) {
    toolOptions.extraArgs = [...args, ...(toolOptions.extraArgs ?? [])];
  }
  if (env.length) {
    const explicit = toolOptions.extraEnv ?? {};
    toolOptions.extraEnv = [
      ...env,
      ...(Array.isArray(explicit) ? explicit : Object.entries(explicit)),
    ];
  }
}

export function privateSetting(key, value) {
  if (key.startsWith('native.')) {
    return key !== concurrencyKey;
  }
  return (
    [
      'tool-env',
      'tool-arg',
      'docker-arg',
      'prompt',
      'system-prompt',
      'append-system-prompt',
      'json-schema',
      'mcp-config',
      'gateway-token-env',
      'endpoint',
      'gateway-base-url',
      'gateway-router',
    ].includes(key) ||
    (typeof value === 'string' &&
      /(?:https?:\/\/|secret|password|token|bearer |api[-_]?key)/i.test(value))
  );
}

export function effectiveOptions(options, settings) {
  const result = { ...options, toolOptions: { ...options.toolOptions } };
  for (const [key, { value }] of settings) {
    if (key.startsWith('native.')) {
      continue;
    }
    if (key.startsWith('gateway-')) {
      result.gateway = { ...result.gateway, [camel(key.slice(8))]: value };
    } else {
      const target =
        toolKeys.has(key) || key === 'sandbox' ? result.toolOptions : result;
      target[field(key, options.tool)] = value;
    }
  }
  nativeOptions(settings, result.toolOptions);
  if (result.endpoint) {
    result.toolOptions.extraArgs = [
      '--attach',
      result.endpoint,
      ...(result.toolOptions.extraArgs ?? []),
    ];
  }
  result.redactCommand = [...settings].some(
    ([key, { value, line }]) =>
      privateSetting(key, value) &&
      (line !== 0 ||
        ['tool-arg', 'docker-arg', 'mcp-config', 'json-schema'].includes(
          key
        )) &&
      !key.startsWith('native.env.') &&
      !['tool-env', 'gateway-token-env'].includes(key)
  );
  return result;
}

export function describeSettings(settings) {
  const values = {};
  const sources = {};
  for (const [key, { value, source, line }] of settings) {
    values[key] = privateSetting(key, value) ? '[REDACTED]' : value;
    sources[key] = { source, line };
  }
  return { values, sources };
}

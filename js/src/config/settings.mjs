import { URL } from 'node:url';
import { jsonSchemaArg } from '../tools/launch-options.mjs';
import { validateTimeout } from '../run-deadline.mjs';

// Both flags select the same response envelope, in different encodings.
export function otherResultFormat(key) {
  if (key === 'result-json') {
    return 'result-lino';
  }
  if (key === 'result-lino') {
    return 'result-json';
  }
}

export const booleans = new Set([
  'json',
  'result-json',
  'result-lino',
  'strict-mcp-config',
  'web-access',
  'gateway-standalone-web-search',
  'verbose',
  'replay-user-messages',
  'read-only',
  'plan-only',
  'approve-each',
  'fork-session',
  'skip-default-safety-flags',
  'docker-keep-container',
  'dry-run',
  'detached',
  'attached',
  'live-input',
  'handle-signals',
  'fail-fast-on-auth-error',
]);
const lists = new Set([
  'input-file',
  'attach',
  'add-dir',
  'tool-arg',
  'tool-env',
  'docker-arg',
  'native.arg',
]);
const durations = new Set([
  'timeout-ms',
  'close-timeout-ms',
  'background-wait-ms',
]);
const choices = {
  'reasoning-summary': ['auto', 'none', 'concise', 'detailed'],
  'service-tier': ['default', 'flex', 'fast', 'ultrafast'],
  isolation: ['none', 'screen', 'docker'],
  'approval-mode': ['never', 'on-request', 'on-failure', 'untrusted'],
};
const strings = [
  'prompt',
  'prompt-file',
  'system-prompt',
  'append-system-prompt',
  'model',
  'fallback-model',
  'reasoning-effort',
  'reasoning-summary',
  'service-tier',
  'mcp-config',
  'json-schema',
  'gateway-base-url',
  'gateway-router',
  'gateway-token-env',
  'resume',
  'session-id',
  'tool-executable',
  'docker-image',
  'docker-network',
  'docker-memory',
  'docker-cpus',
  'screen-name',
  'container-name',
  'endpoint',
  'connector',
  'protocol',
  'transport',
];
export const optionKeys = [
  ...booleans,
  ...lists,
  ...durations,
  ...Object.keys(choices),
  ...strings,
  'max-output-tokens',
  'temperature',
  'sandbox',
];

export const concurrencyKey =
  'native.agents.max_concurrent_threads_per_session';

function duration(key, value, at) {
  const match = /^(\d+)(ms|s|m|h)?$/.exec(value);
  if (!match) {
    throw new Error(
      `${at}: expected milliseconds or an integer with ms, s, m or h`
    );
  }
  const result =
    Number(match[1]) *
    { ms: 1, s: 1000, m: 60000, h: 3600000 }[match[2] ?? 'ms'];
  validateTimeout(result, at, key === 'timeout-ms' ? 1 : 0);
  return result;
}

function positiveInt(value, at) {
  if (
    !/^\+?\d+$/.test(value) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) < 1
  ) {
    throw new Error(`${at}: expected a positive safe integer`);
  }
  return Number(value);
}

function numeric(value) {
  return (
    /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) &&
    Number.isFinite(Number(value))
  );
}

function typedValue(key, value, at) {
  if (booleans.has(key)) {
    if (!['true', 'false'].includes(value)) {
      throw new Error(`${at}: expected true or false`);
    }
    return value === 'true';
  }
  if (durations.has(key)) {
    return duration(key, value, at);
  }
  if (key === 'max-output-tokens' || key === concurrencyKey) {
    return positiveInt(value, at);
  }
  if (key === 'temperature') {
    if (!numeric(value) || Number(value) < 0) {
      throw new Error(`${at}: expected a non-negative number`);
    }
    return Number(value);
  }
  if (key.startsWith('native.') && !key.startsWith('native.env.')) {
    try {
      const scalar = JSON.parse(value);
      if (typeof scalar === 'boolean' || Number.isFinite(scalar)) {
        return scalar;
      }
    } catch {
      // An ordinary reference remains a TOML string.
    }
  }
  return value;
}

function checkUrl(value, at) {
  const parsed = typeof value === 'string' && URL.parse(value);
  if (!parsed || !/^https?:\/\/[^/]/i.test(value) || /[?#@\\\s]/.test(value)) {
    throw new Error(
      `${at}: expected an HTTP(S) URL without credentials, query or fragment`
    );
  }
}

function checkText(key, value, at) {
  if (
    ['connector', 'protocol', 'transport'].includes(key) &&
    !/^[a-z0-9][a-z0-9_.-]*$/i.test(value)
  ) {
    throw new Error(`${at}: invalid identifier`);
  }
  if (
    key === 'endpoint' &&
    /^(?:unix:\/\/|\/|wss?:\/\/)/.test(value) &&
    !/[?#@\\\s]/.test(value)
  ) {
    return;
  }
  if (['gateway-base-url', 'gateway-router', 'endpoint'].includes(key)) {
    checkUrl(value, at);
  }
  if (key === 'gateway-token-env' && !/^[a-z_][a-z0-9_]*$/i.test(value)) {
    throw new Error(`${at}: expected an environment variable name`);
  }
  if (key === 'json-schema') {
    try {
      jsonSchemaArg(value);
    } catch {
      throw new Error(`${at}: expected a JSON Schema object`);
    }
  }
}

export function validateChoice(key, value, at) {
  checkText(key, value, at);
  if (Object.hasOwn(choices, key) && !choices[key].includes(value)) {
    throw new Error(`${at}: expected one of ${choices[key].join(', ')}`);
  }
  if (
    key === 'sandbox' &&
    ![
      'true',
      'false',
      'read-only',
      'workspace-write',
      'danger-full-access',
    ].includes(String(value))
  ) {
    throw new Error(`${at}: invalid sandbox mode`);
  }
  if (key === 'screen-name' && !/^[a-z0-9._-]+$/i.test(value)) {
    throw new Error(`${at}: invalid screen name`);
  }
  if (key === 'reasoning-effort' && !/^[a-z0-9_-]+$/i.test(value)) {
    throw new Error(`${at}: invalid reasoning effort`);
  }
}

function nativeKey(parts, tool, at) {
  const name = parts.shift();
  if (!tool) {
    throw new Error(`${at}: native settings require a tool`);
  }
  if (name === 'arg') {
    return 'native.arg';
  }
  if (name === 'env') {
    const variable = parts.shift();
    if (!variable || !/^[A-Za-z_][A-Za-z_0-9]*$/.test(variable)) {
      throw new Error(`${at}: native env requires a variable name`);
    }
    return `native.env.${variable}`;
  }
  if (
    tool !== 'codex' ||
    !name ||
    !/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/i.test(name) ||
    name.startsWith('env.')
  ) {
    throw new Error(`${at}: expected native arg, native env or a Codex key`);
  }
  return `native.${name}`;
}

function settingKey(parts, tool, at) {
  const key = parts.shift();
  if (key === 'native') {
    return nativeKey(parts, tool, at);
  }
  if (key === 'permission-mode') {
    if (parts.length === 1 && parts[0] === 'ask') {
      parts[0] = 'true';
    } else if (parts.length) {
      throw new Error(`${at}: permission-mode supports ask`);
    }
    return 'approve-each';
  }
  if (!optionKeys.includes(key) || key === 'native.arg') {
    const label = /^[a-z][a-z0-9-]{0,63}$/.test(key ?? '') ? key : '[invalid]';
    throw new Error(`${at}: unknown setting ${label}`);
  }
  return key;
}

export function parseSetting(parts, tool, location) {
  const reset = parts[0] === 'reset';
  if (reset) {
    parts.shift();
  }
  const key = settingKey(parts, tool, location);
  const at = `${location}: ${key}`;
  if (reset) {
    if (parts.length) {
      throw new Error(`${at}: reset takes no value`);
    }
    return { key, value: undefined };
  }
  const allowEmpty = key.endsWith('prompt') || key.startsWith('native.env.');
  if (
    !parts.length ||
    parts.some((value) => (!allowEmpty && !value) || value.includes('\0'))
  ) {
    throw new Error(`${at}: expected a nonempty value`);
  }
  if (lists.has(key)) {
    if (
      key === 'tool-env' &&
      !parts.every((item) => /^[A-Za-z_][A-Za-z_0-9]*=/.test(item))
    ) {
      throw new Error(`${at}: expected NAME=value`);
    }
    return { key, value: parts };
  }
  if (parts.length !== 1) {
    throw new Error(`${at}: expected one value`);
  }
  validateChoice(key, parts[0], at);
  if (key === 'sandbox' && ['true', 'false'].includes(parts[0])) {
    return { key, value: parts[0] === 'true' };
  }
  return { key, value: typedValue(key, parts[0], at) };
}

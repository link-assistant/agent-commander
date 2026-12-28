import { createConfigContext } from 'lino-arguments/pure';
import { readFileSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { userHomeDir } from '../utils/home-dir.mjs';
import { otherResultFormat } from './settings.mjs';
import { canonicalTool, parseConfigDocument } from './document.mjs';

const defaults = {
  json: false,
  'read-only': false,
  'approve-each': false,
  'plan-only': false,
  isolation: 'none',
  connector: 'cli',
};

function userDirectory() {
  const { APPDATA, XDG_CONFIG_HOME } = process.env;
  if (XDG_CONFIG_HOME && isAbsolute(XDG_CONFIG_HOME)) {
    return XDG_CONFIG_HOME;
  }
  if (process.platform === 'win32' && APPDATA && isAbsolute(APPDATA)) {
    return APPDATA;
  }
  const home = userHomeDir();
  if (!home || !isAbsolute(home)) {
    return null;
  }
  return join(
    home,
    process.platform === 'darwin' ? 'Library/Application Support' : '.config'
  );
}

function readDocument(path, optional = false) {
  if (typeof path !== 'string' || !path || path === '-') {
    throw new Error(
      'Configuration requires a file path, stdin is reserved for the agent'
    );
  }
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (optional && error.code === 'ENOENT') {
      return [];
    }
    throw new Error(`${path}: ${error.message}`, { cause: error });
  }
  return parseConfigDocument(text, path);
}

/** Validate a single document independently of discovery or launch. */
export function checkConfig(path) {
  readDocument(path);
  return { valid: true };
}

function files(options) {
  const layers = [];
  if (options.discoverConfig !== false) {
    const user = userDirectory();
    if (user) {
      layers.push(
        readDocument(join(user, 'agent-commander', 'config.lino'), true)
      );
    }
    if (options.trustProjectConfig === true) {
      layers.push(
        readDocument(
          join(
            options.workingDirectory ?? '.',
            '.agent-commander',
            'config.lino'
          ),
          true
        )
      );
    }
    const overlay = createConfigContext({ env: process.env }).getenv(
      'AGENT_COMMANDER_CONFIG'
    );
    if (overlay) {
      layers.push(readDocument(overlay));
    }
  }
  for (const file of [options.configFiles ?? []].flat()) {
    layers.push(readDocument(file));
  }
  return layers;
}

function assign(result, key, record) {
  const other = otherResultFormat(key);
  if (other && record.value === true) {
    result.set(other, { ...record, value: false });
  }
  result.set(key, record);
}

function applyLayer(result, records, tool) {
  for (const scope of [undefined, canonicalTool(tool)]) {
    for (const { key, value, source, line, tool: target } of records) {
      if (target !== scope) {
        continue;
      }
      if (value === undefined) {
        result.delete(key);
      } else {
        assign(result, key, { value, source, line });
      }
    }
  }
}

function checkPlanPolicy(result, tool) {
  const restriction = result.get('read-only');
  if (
    ['agent', 'agy'].includes(canonicalTool(tool)) &&
    restriction?.value &&
    result.get('plan-only')?.value
  ) {
    throw new Error(
      `${restriction.source}:${restriction.line}: read-only cannot be weakened by plan-only`
    );
  }
}

function withDefaults(result, tool) {
  checkPlanPolicy(result, tool);
  const endpoint = result.has('endpoint');
  const connector = result.get('connector')?.value;
  const transport = endpoint ? 'http' : 'stdio';
  const protocol =
    { 'app-server': 'json-rpc', rpc: 'rpc' }[connector] ?? transport;
  for (const [key, value] of Object.entries({
    ...defaults,
    transport,
    protocol,
  })) {
    if (!result.has(key)) {
      result.set(key, { value, source: 'default', line: 0 });
    }
  }
  for (const [key, required] of [
    ['plan-only', 'read-only'],
    ['result-json', 'json'],
    ['result-lino', 'json'],
  ]) {
    if (result.get(key)?.value && !result.get(required)?.value) {
      result.set(required, result.get(key));
    }
  }
  return result;
}

/** Tool scope wins within a layer, file/argument order wins between layers. */
export function mergeLayers(options, explicit, inspect, useDefaults = true) {
  const { tool, profile } = options;
  const documents = files(options);
  const inline = [options.configLino ?? []]
    .flat()
    .map((text, i) => parseConfigDocument(text, `inline:${i + 1}`));
  const result = new Map();
  for (const doc of documents) {
    applyLayer(
      result,
      doc.filter((row) => !row.profile),
      tool
    );
  }
  if (profile !== undefined) {
    const selected = [...documents, ...inline]
      .flat()
      .filter((row) => row.profile === profile);
    if (!selected.length) {
      throw new Error('Unknown configuration profile');
    }
    applyLayer(result, selected, tool);
  }
  for (const doc of inline) {
    applyLayer(
      result,
      doc.filter((row) => !row.profile),
      tool
    );
  }
  if (
    !inspect &&
    !result.size &&
    ![
      'connector',
      'transport',
      'protocol',
      'endpoint',
      'sandbox',
      'approval-mode',
    ].some((key) => explicit.has(key))
  ) {
    return null;
  }
  for (const [key, record] of explicit) {
    assign(result, key, record);
  }
  return useDefaults ? withDefaults(result, tool) : result;
}

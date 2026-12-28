import { toKebabCase } from 'lino-arguments/pure';
import { parseNotation, stringifyNotation } from '../notation.mjs';
import { parseSetting } from './settings.mjs';

// The codec decodes types. Keep the source path of each indented property for
// diagnostics, including repeated property names under different tools.
function propertyLines(text) {
  const lines = new Map();
  const parents = [];
  for (const [i, line] of text.split(/\r\n?|\n/).entries()) {
    const match = /^(\s*)"?([\w.-]+)"?\s+/.exec(line);
    if (match) {
      const [, space, key] = match;
      while (parents.length && parents.at(-1).indent >= space.length) {
        parents.pop();
      }
      const path = [...(parents.at(-1)?.path ?? []), key];
      lines.set(path.join('\0'), i + 1);
      parents.push({ indent: space.length, path });
    }
  }
  return lines;
}

function fields(keys, value, at) {
  if (value === null || (Array.isArray(value) && !value.length)) {
    return ['reset', ...keys];
  }
  if (
    ['json-schema', 'mcp-config'].includes(keys[0]) &&
    typeof value === 'object'
  ) {
    return [...keys, stringifyNotation(value)];
  }
  const items = Array.isArray(value) ? value : [value];
  if (items.some((v) => !['number', 'boolean', 'string'].includes(typeof v))) {
    throw new Error(`${at}: ${keys[0]} expects scalar values`);
  }
  return [...keys, ...items.map(String)];
}

function objectEntries(value, at) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${at}: expected a settings object`);
  }
  return Object.entries(value);
}

function childGroup(group, key, scope) {
  if (group === 'root') {
    if (['profile', 'profiles'].includes(key)) {
      return 'profile';
    }
    if (key === 'defaults') {
      return 'settings';
    }
  }
  if (['root', 'settings'].includes(group)) {
    if (['tool', 'tools'].includes(key) && !scope.tool) {
      return 'tool';
    }
    if (key === 'native') {
      return 'native';
    }
  }
  if (group === 'native' && key === 'env') {
    return 'env';
  }
}

export function objectRecords(text, source, canonicalTool) {
  let document;
  try {
    document = parseNotation(text);
  } catch {
    throw new Error(
      `${source}:1: invalid configuration object or duplicate property`
    );
  }
  const records = [];
  const lines = propertyLines(text);
  function visit(value, path, scope, group) {
    for (const [name, item] of objectEntries(
      value,
      `${source}:${lines.get(path.join('\0')) ?? 1}`
    )) {
      const next = [...path, name];
      const line = lines.get(next.join('\0')) ?? 1;
      const at = `${source}:${line}`;
      const descend = (child, kind) => visit(item, next, child, kind);
      if (group === 'tool' || group === 'profile') {
        if (!name) {
          throw new Error(`${at}: empty scope name`);
        }
        descend(
          { ...scope, [group]: group === 'tool' ? canonicalTool(name) : name },
          'settings'
        );
        continue;
      }
      const key = toKebabCase(name);
      const kind = childGroup(group, key, scope);
      if (group === 'root' && key === 'schema') {
        if (String(item) !== '1') {
          throw new Error(`${at}: expected schema 1`);
        }
      } else if (kind) {
        descend(scope, kind);
      } else {
        const keys =
          group === 'native'
            ? ['native', name]
            : group === 'env'
              ? ['native', 'env', name]
              : [key];
        const setting = parseSetting(fields(keys, item, at), scope.tool, at);
        records.push({ ...scope, ...setting, source, line });
      }
    }
  }
  visit(document, [], {}, 'root');
  return records;
}

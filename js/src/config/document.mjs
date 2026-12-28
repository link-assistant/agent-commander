import { objectRecords } from './object.mjs';
import { Parser, resolveReferences } from 'links-notation';
import { parseSetting } from './settings.mjs';

export function canonicalTool(name) {
  return name === 'antigravity' ? 'agy' : name;
}

// The AST keeps decoded identities but has no positions. Its references and
// the lossless concrete tree's reference tokens occur in the same order.
function positions(parser, text, roots) {
  const lines = [];
  let line = 1;
  for (const token of parser.parseCst(text).tokens()) {
    if (token.kind === 'reference') {
      lines.push(line);
    }
    line += token.text.split(/\r\n?|\n/).length - 1;
  }
  const result = new Map();
  let cursor = 0;
  function visit(link) {
    result.set(link, lines[cursor] ?? line);
    if (link.id !== null) {
      cursor++;
    }
    link.values.forEach(visit);
  }
  roots.forEach(visit);
  return result;
}

function parse(text, source) {
  const parser = new Parser();
  let message;
  try {
    const roots = parser.parse(text);
    return { roots, lines: positions(parser, text, roots) };
  } catch (error) {
    // LiNo includes a complete source excerpt in ParseError.message.
    const reason = error.message.split('\n')[0];
    message = `${source}:${error.line ?? 1}: ${reason}`;
  }
  throw new Error(message);
}

function references(link, at) {
  return link.values.map((child) => {
    if (child.id === null || child.values.length) {
      throw new Error(
        `${at}: expected ordered references, not a nested definition or link`
      );
    }
    return child.id;
  });
}

function readScope(parts, at) {
  let profile, tool;
  if (parts[0] === 'profile') {
    parts.shift();
    profile = parts.shift();
    if (!profile) {
      throw new Error(`${at}: profile requires a name`);
    }
  }
  if (parts[0] === 'tool') {
    parts.shift();
    tool = canonicalTool(parts.shift());
    if (!tool) {
      throw new Error(`${at}: tool requires a name`);
    }
  } else if (!profile && parts.shift() !== 'defaults') {
    throw new Error(`${at}: expected schema, defaults, tool or profile`);
  }
  return { profile, tool };
}

function collectDefinitions(roots, lines, source) {
  const definitions = new Map();
  for (const root of roots) {
    if (root.id === null) {
      continue;
    }
    const at = `${source}:${lines.get(root)}`;
    if (
      !root.values.length ||
      ['schema', 'defaults', 'tool', 'profile'].includes(root.id)
    ) {
      throw new Error(
        `${at}: expected an anonymous statement or named policy with a body`
      );
    }
    if (definitions.has(root.id)) {
      throw new Error(
        `${at}: duplicate policy definition (first defined on line ${lines.get(definitions.get(root.id))})`
      );
    }
    for (const child of root.values) {
      if (child.id !== null) {
        throw new Error(`${at}: policy body requires anonymous setting links`);
      }
      references(child, at);
    }
    definitions.set(root.id, root);
  }
  return definitions;
}

/** Parse one independent LiNo graph. Only 'uses' requires a local target. */
export function parseConfigDocument(text, source) {
  if (typeof text !== 'string') {
    throw new Error(`${source}: expected LiNo text`);
  }
  if (/^\s*(?:\{|\(o:|\([ \t]*[\r\n])/.test(text)) {
    return objectRecords(text, source, canonicalTool);
  }
  const { roots, lines } = parse(text, source);
  const definitions = collectDefinitions(roots, lines, source);
  for (const root of roots) {
    if (root.id === null) {
      references(root, `${source}:${lines.get(root)}`);
    }
  }
  const graph = resolveReferences(roots);
  const used = new Set();
  const records = [];
  const active = new Set();
  let remaining = 100000;
  function expand(parts, scope, line) {
    const at = `${source}:${line}`;
    if (--remaining < 0 || active.size > 64) {
      throw new Error(`${at}: policy expansion limit exceeded`);
    }
    if (parts[0] !== 'uses') {
      records.push({
        ...scope,
        ...parseSetting(parts, scope.tool, at),
        source,
        line,
      });
      return;
    }
    const target = graph.nodes[graph.byId.get(parts[1])];
    if (parts.length !== 2 || !target?.defined) {
      throw new Error(`${at}: uses requires one defined policy target`);
    }
    if (active.has(target)) {
      throw new Error(`${at}: cycle in policy uses`);
    }
    active.add(target);
    const policy = definitions.get(target.id);
    used.add(policy);
    for (const link of policy.values) {
      expand(references(link, at), scope, lines.get(link));
    }
    active.delete(target);
  }
  let versionSeen = false;
  for (const root of roots) {
    if (root.id !== null) {
      continue;
    }
    const line = lines.get(root);
    const at = `${source}:${line}`;
    const parts = references(root, at);
    if (parts[0] === 'schema') {
      if (versionSeen || parts.length !== 2 || parts[1] !== '1') {
        throw new Error(`${at}: expected one schema 1 declaration`);
      }
      versionSeen = true;
      continue;
    }
    const scope = readScope(parts, at);
    expand(parts, scope, line);
  }
  for (const policy of definitions.values()) {
    if (!used.has(policy)) {
      throw new Error(
        `${source}:${lines.get(policy)}: unused named definition, refer to policies with uses`
      );
    }
  }
  return records;
}

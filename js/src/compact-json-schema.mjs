import { Buffer } from 'node:buffer';

// Walk only JSON Schema positions. In particular, enum, const and examples
// can contain arbitrary JSON objects that happen to look like schemas.
const MAPS = [
  '$defs',
  'definitions',
  'properties',
  'patternProperties',
  'dependentSchemas',
  'dependencies',
];
const LISTS = ['allOf', 'anyOf', 'oneOf', 'prefixItems'];
const SINGLE = [
  'additionalItems',
  'additionalProperties',
  'contains',
  'contentSchema',
  'if',
  'then',
  'else',
  'not',
  'propertyNames',
  'unevaluatedItems',
  'unevaluatedProperties',
];

const isObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const pointerKey = (key) => key.replaceAll('~', '~0').replaceAll('/', '~1');

function schemaChildren(schema) {
  const children = [];
  for (const key of MAPS) {
    if (isObject(schema[key])) {
      for (const name of Object.keys(schema[key])) {
        children.push([key, name]);
      }
    }
  }
  for (const key of [...LISTS, 'items']) {
    if (Array.isArray(schema[key])) {
      for (let index = 0; index < schema[key].length; index++) {
        children.push([key, String(index)]);
      }
    }
  }
  for (const key of [...SINGLE, 'items']) {
    if (isObject(schema[key])) {
      children.push([key]);
    }
  }
  return children;
}

function* pointerPrefixes(path) {
  while (path) {
    yield path;
    path = path.slice(0, path.lastIndexOf('/'));
  }
}

function protectReferences(schema, protectedPaths) {
  for (const key of ['$ref', '$dynamicRef', '$recursiveRef']) {
    const ref = schema[key];
    if (typeof ref !== 'string' || !ref.includes('#')) {
      continue;
    }
    try {
      // A URI-qualified pointer can also refer into this document.
      const target = decodeURIComponent(ref.slice(ref.indexOf('#') + 1));
      if (target.startsWith('/')) {
        for (const prefix of pointerPrefixes(target)) {
          protectedPaths.add(prefix);
        }
      }
    } catch {
      // An invalid URI fragment cannot resolve to a JSON Pointer.
    }
  }
}

function protectScope({ node, path, scoped }, protectedPaths) {
  const embedded =
    scoped ||
    Boolean(path && ['$id', 'id', '$schema'].some((key) => key in node));
  if (
    embedded ||
    ['$anchor', '$dynamicAnchor', '$recursiveAnchor'].some((key) => key in node)
  ) {
    // Keep anchors in place, and leave embedded schema resources intact.
    for (const prefix of pointerPrefixes(path)) {
      if (protectedPaths.has(prefix)) {
        break;
      }
      protectedPaths.add(prefix);
    }
  }
  return embedded;
}

function hasDiscardedAncestor(path, discarded) {
  for (const prefix of pointerPrefixes(path)) {
    if (discarded.has(prefix)) {
      return true;
    }
  }
  return false;
}

function scan(schema, protectedPaths) {
  const groups = new Map();
  const pending = [{ node: schema, path: '', scoped: false }];
  for (let site = pending.pop(); site; site = pending.pop()) {
    const { node, path } = site;
    if (!isObject(node)) {
      continue;
    }
    const scoped = protectScope(site, protectedPaths);
    protectReferences(node, protectedPaths);
    if (path && !scoped) {
      const encoded = JSON.stringify(node);
      // Even the shortest generated reference must use fewer bytes.
      if (Buffer.byteLength(encoded) > '{"$ref":"#/$defs/shared1"}'.length) {
        if (!groups.has(encoded)) {
          groups.set(encoded, []);
        }
        groups.get(encoded).push(site);
      }
    }
    for (const parts of schemaChildren(node)) {
      const key = parts.at(-1);
      const parent = parts.length === 1 ? node : node[parts[0]];
      pending.push({
        node: parent[key],
        parent,
        key,
        scoped,
        path: `${path}/${parts.map(pointerKey).join('/')}`,
      });
    }
  }
  return Array.from(groups, ([encoded, sites]) => ({
    size: Buffer.byteLength(encoded),
    sites,
  }))
    .filter(({ sites }) => sites.length > 1)
    .sort((a, b) => b.size - a.size);
}

export function compactJsonSchema(schema) {
  if (!isObject(schema) || ('$defs' in schema && !isObject(schema.$defs))) {
    return schema;
  }
  const defs = schema.$defs ?? {};
  const protectedPaths = new Set();
  const discarded = new Set();
  const edits = [];
  let serial = 1;
  let hasDefinitions = Object.keys(defs).length > 0;
  // Process parents before children, retaining one copy of each parent for
  // further compaction. Children in discarded copies no longer count.
  for (const { size, sites } of scan(schema, protectedPaths)) {
    const copies = sites.filter(
      ({ path }) =>
        !protectedPaths.has(path) && !hasDiscardedAncestor(path, discarded)
    );
    if (copies.length < 2) {
      continue;
    }
    let name = `shared${serial}`;
    while (Object.hasOwn(defs, name) || protectedPaths.has(`/$defs/${name}`)) {
      name = `shared${++serial}`;
    }
    const replacement = { $ref: `#/$defs/${name}` };
    const refSize = JSON.stringify(replacement).length;
    const overhead =
      name.length +
      3 +
      Number(hasDefinitions) +
      (edits.length === 0 && !Object.hasOwn(schema, '$defs') ? 11 : 0);
    if ((copies.length - 1) * size <= copies.length * refSize + overhead) {
      continue;
    }
    copies.forEach((site, index) => {
      if (index > 0) {
        discarded.add(site.path);
      }
      edits.push({
        ...site,
        replacement,
        name: index === 0 ? name : undefined,
      });
    });
    serial++;
    hasDefinitions = true;
  }
  // Apply descendants first so the retained parent includes their changes.
  for (const { node, parent, key, replacement, name } of edits.sort(
    (a, b) => b.path.length - a.path.length
  )) {
    if (name) {
      defs[name] = node;
    }
    parent[key] = replacement;
  }
  if (edits.length) {
    schema.$defs = defs;
  }
  return schema;
}

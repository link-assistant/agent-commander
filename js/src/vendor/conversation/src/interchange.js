import { DOMParser } from '@xmldom/xmldom';
import { parseDocument, stringify } from 'yaml';
import { validateConversation } from './conversation.js';

export function encodeYaml(graph) {
  validateConversation(graph);
  // libyaml normalizes a literal NEL even inside quoted strings.
  return stringify(graph, {
    aliasDuplicateObjects: false,
    lineWidth: 0,
    defaultStringType: 'QUOTE_DOUBLE',
    blockQuote: false,
  })
    .replaceAll('\u0085', '\\u0085')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

export function decodeYaml(text) {
  const doc = parseDocument(text);
  const error = doc.errors[0] ?? doc.warnings[0];
  if (error) {
    throw error;
  }
  const graph = doc.toJS({ maxAliasCount: 0 });
  validateConversation(graph);
  return graph;
}

// Commander embeds one JSON object per element. Unknown provider keys never
// become XML names, and JSON escapes controls that XML cannot represent.
function element(name, value) {
  const text = JSON.stringify(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\ufffe', '\\ufffe')
    .replaceAll('\uffff', '\\uffff');
  return `    <${name}>${text}</${name}>`;
}

export function encodeXml(graph) {
  validateConversation(graph);
  return [
    `<conversation schema="${graph.schema}">`,
    '  <nodes>',
    ...graph.nodes.map((node) => element('node', node)),
    '  </nodes>',
    '  <links>',
    ...graph.links.map((link) => element('link', link)),
    '  </links>',
    '</conversation>',
    '',
  ].join('\n');
}

function children(parent) {
  return Array.from(parent.childNodes).filter((child) => {
    if (child.nodeType === 1) {
      return true;
    }
    if (child.nodeType !== 3 || child.nodeValue.trim()) {
      throw new Error('Unexpected XML content');
    }
    return false;
  });
}

function readGroup(group, name) {
  if (group?.tagName !== `${name}s` || group.attributes.length) {
    throw new Error(`Expected XML ${name}s`);
  }
  return children(group).map((child) => {
    if (
      child.tagName !== name ||
      child.attributes.length ||
      child.childNodes.length !== 1 ||
      child.firstChild.nodeType !== 3
    ) {
      throw new Error(`Invalid XML ${name}`);
    }
    return JSON.parse(child.textContent);
  });
}

export function decodeXml(text) {
  if (text.includes('<!')) {
    throw new Error('XML declarations and entities are not supported');
  }
  const parser = new DOMParser({
    // XML 1.0 does not treat U+0085 or U+2028 inside JSON as line breaks.
    normalizeLineEndings: (input) => input.replace(/\r\n?/g, '\n'),
    onError: (_, message) => {
      throw new Error(message);
    },
  });
  const root = parser.parseFromString(text, 'application/xml').documentElement;
  const groups = children(root);
  if (
    root.tagName !== 'conversation' ||
    root.attributes.length !== 1 ||
    groups.length !== 2
  ) {
    throw new Error('Expected conversation XML');
  }
  const graph = {
    schema: root.getAttribute('schema'),
    nodes: readGroup(groups[0], 'node'),
    links: readGroup(groups[1], 'link'),
  };
  validateConversation(graph);
  return graph;
}

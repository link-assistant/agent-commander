import { records } from './conversation.js';
import { roles } from './sessions.js';

function ordered(graph) {
  const nodes = records(graph);
  for (const node of nodes) {
    if (
      node.type === 'message' &&
      (!roles.includes(node.role) || !Array.isArray(node.content))
    ) {
      throw new Error('Invalid portable message');
    }
  }
  return nodes;
}

function portable(block) {
  switch (block?.type) {
    case 'text':
      if (typeof block.text !== 'string') {
        throw new Error('Invalid text block');
      }
      return { type: 'text', text: block.text };
    case 'tool_call':
      return {
        type: 'tool_call',
        name: block.name,
        callId: block.callId,
        arguments: block.arguments,
      };
    case 'tool_result':
      return {
        type: 'tool_result',
        callId: block.callId,
        content: block.content,
      };
    default:
      return { type: 'native', omitted: true };
  }
}

export function replay(graph, until) {
  let messages = ordered(graph).filter((node) => node.type === 'message');
  if (until !== undefined) {
    if (!messages.some((node) => node.id === until)) {
      throw new Error('Unknown replay message');
    }
    const parents = new Map(
      graph.links
        .filter((link) => link.type === 'reply_to')
        .map((link) => [link.target, link.source])
    );
    const branch = new Set();
    for (let id = until; id; id = parents.get(id)) {
      branch.add(id);
    }
    messages = messages.filter((node) => branch.has(node.id));
  }
  if (!messages.length) {
    throw new Error('No replayable messages');
  }
  return messages
    .map(
      ({ id, role, content }) =>
        `${JSON.stringify({ id, role, content: content.map(portable) })}\n`
    )
    .join('');
}

export function ontology(graph) {
  const nodes = ordered(graph);
  const root = graph.nodes.find((node) => node.type === 'conversation');
  const ids = new Map();
  const facts = [
    'type: type type',
    'conversation: type conversation',
    'message: type message',
    'event: type event',
  ];
  for (const node of [root, ...nodes]) {
    const name = `record${ids.size}`;
    ids.set(node.id, name);
    facts.push(`${name}: ${node.type} ${name}`);
    if (node.type === 'message') {
      facts.push(`  role ${node.role}`);
    }
  }
  for (const link of graph.links) {
    facts.push(ids.get(link.source), `  ${link.type} ${ids.get(link.target)}`);
  }
  return `${facts.join('\n')}\n`;
}

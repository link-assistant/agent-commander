import { createConversation, validateConversation } from './conversation.js';

export const sources = [
  'opencode',
  'agent',
  'gemini',
  'qwen',
  'antigravity',
  'agy',
];
export const roles = ['system', 'developer', 'user', 'assistant', 'tool'];
const calls = ['tool_use', 'tool_call', 'function_call', 'tool'];
const results = ['tool_result', 'function_call_output'];
const object = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const first = (row, keys) =>
  keys.map((key) => row[key]).find((x) => x !== null && x !== undefined);
const identifier = (row, keys) =>
  keys.map((key) => row[key]).find((x) => typeof x === 'string' && x.length);
const list = (value) => (Array.isArray(value) ? value : [value]);

function tool(part, type) {
  const callId =
    first(part, [
      'callID',
      'callId',
      'call_id',
      'tool_use_id',
      'tool_id',
      'id',
    ]) ?? null;
  const state = object(part.state) ? part.state : part;
  const output = ['output', 'result', 'content', 'response', 'error'].find(
    (key) => Object.hasOwn(state, key)
  );
  const blocks = [];
  if (calls.includes(type)) {
    blocks.push({
      type: 'tool_call',
      name: part.name ?? part.tool ?? null,
      arguments:
        first(state, ['input', 'arguments', 'args', 'parameters']) ?? null,
      callId,
    });
  }
  if (output || results.includes(type)) {
    blocks.push({
      type: 'tool_result',
      callId,
      content: state[output] ?? null,
    });
  }
  return blocks;
}

function blocks(part) {
  if (typeof part === 'string') {
    return [{ type: 'text', text: part }];
  }
  if (object(part)) {
    if (object(part.functionCall)) {
      return tool(part.functionCall, 'function_call');
    }
    if (object(part.functionResponse)) {
      return tool(part.functionResponse, 'tool_result');
    }
    if (calls.includes(part.type) || results.includes(part.type)) {
      return tool(part, part.type);
    }
    if (
      !part.thought &&
      typeof part.text === 'string' &&
      [undefined, 'text', 'input_text', 'output_text'].includes(part.type)
    ) {
      return [{ type: 'text', text: part.text }];
    }
  }
  return [{ type: 'native', value: part }];
}

function messageContent(row, msg, kind) {
  if (calls.includes(msg.type) || results.includes(msg.type)) {
    return tool(msg, kind);
  }
  let value = row.parts ?? first(msg, ['parts', 'content', 'text']);
  if (typeof row.message === 'string') {
    value = row.message;
  }
  const content = list(value?.parts ?? value ?? []).flatMap(blocks);
  for (const files of [msg.files, msg.attachments].filter(Array.isArray)) {
    content.push(...files.map((value) => ({ type: 'native', value })));
  }
  if (Array.isArray(msg.toolCalls)) {
    for (const call of msg.toolCalls.filter(object)) {
      content.push(...tool(call, 'tool_call'));
    }
  }
  return content;
}

function roleFor(role, content) {
  if (content.every((block) => block.type === 'tool_result')) {
    return 'tool';
  }
  if (['model', 'gemini', 'text', ...calls].includes(role)) {
    return 'assistant';
  }
  return role;
}

function resultMessage(row) {
  if (row.is_error || String(row.subtype).startsWith('error')) {
    return null;
  }
  const result = row.result ?? row;
  if (
    result.status &&
    result.status !== 'SUCCESS' &&
    result.status !== 'success'
  ) {
    return null;
  }
  const text =
    typeof result === 'string'
      ? result
      : first(result, ['response', 'text', 'message']);
  return typeof text === 'string'
    ? { role: 'assistant', content: blocks(text) }
    : null;
}

function stepMessage(step, fragments) {
  if (!object(step)) {
    return null;
  }
  const done = ['DONE', 'ERROR'].includes(step.state);
  if (step.step_type === 'agent_response') {
    const key = step.step_index;
    const text = (fragments.get(key) ?? '') + (step.text_delta ?? '');
    if (key !== null && key !== undefined && !done) {
      fragments.set(key, text);
      return null;
    }
    fragments.delete(key);
    return text ? { role: 'assistant', content: blocks(text) } : null;
  }
  return done && object(step.tool_info)
    ? { role: 'assistant', content: tool(step.tool_info, 'tool') }
    : null;
}

function normalize(row, fragments) {
  const event = row.type ?? row.event;
  if (event === 'step_update') {
    return stepMessage(row.step_update, fragments);
  }
  if (
    event === 'result' ||
    (row.response && (row.stats || row.status === 'SUCCESS'))
  ) {
    return resultMessage(row);
  }
  const msg = [row.message, row.info, row.part, row].find(object);
  const kind = msg.type ?? event;
  const content =
    msg.thought || ['reasoning', 'thinking', 'thought'].includes(kind)
      ? [{ type: 'native', value: msg }]
      : messageContent(row, msg, kind);
  const role = roleFor(msg.role ?? row.role ?? kind, content);
  return content.length && roles.includes(role) ? { role, content } : null;
}

function sessionId(rows, format, envelope) {
  if (['agy', 'antigravity'].includes(format)) {
    const final = rows.findLast(
      (r) => typeof r.result?.conversation_id === 'string'
    );
    if (final?.result.conversation_id) {
      return final.result.conversation_id;
    }
  }
  const keys = [
    'sessionId',
    'sessionID',
    'session_id',
    'conversation_id',
    'thread_id',
  ];
  for (const row of rows) {
    for (const item of [
      row,
      row.$set,
      row.info,
      row.session,
      row.message,
      row.part,
    ].filter(object)) {
      const id = identifier(item, keys);
      if (id) {
        return id;
      }
    }
    if (envelope && row === rows[0]) {
      const id = identifier(row.info ?? row.session ?? row, ['id']);
      if (id) {
        return id;
      }
    }
  }
  return 'conversation';
}

function parseSession(text, parseJsonl) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    doc = parseJsonl(text);
  }
  const envelope = Array.isArray(doc?.messages);
  let rows = list(doc);
  if (envelope) {
    const { messages, ...metadata } = doc;
    rows = [metadata, ...messages];
  }
  if (!rows.length || !rows.every(object)) {
    throw new Error('Expected native JSON records');
  }
  return { rows, envelope };
}

// Gemini's journal replaces messages by ID. A rewind replaces the active set.
function activeMessages(rows) {
  const active = new Map();
  for (const row of rows) {
    if (Array.isArray(row.$set?.messages)) {
      active.clear();
      for (const message of row.$set.messages) {
        if (!object(message)) {
          throw new Error('Invalid Gemini message');
        }
        active.set(message.id ?? message, message);
      }
    } else if (
      ['user', 'gemini', 'model', 'assistant'].includes(row.type ?? row.role)
    ) {
      active.set(row.id ?? row, row);
    }
  }
  return [...active.values()];
}

function reply(row, ids, previous) {
  const info = [row.info, row].find(object);
  const key = [
    'parentID',
    'parentId',
    'parentUuid',
    'parent_id',
    'parentMessageId',
  ].find((k) => Object.hasOwn(info, k));
  const parent = key ? ids.get(info[key]) : previous;
  const id = identifier(info, ['id', 'uuid', 'messageID', 'messageId']);
  return { parent, id };
}

function distinctMessage(row, fragments, previous) {
  const msg = normalize(row, fragments);
  if (
    (row.type ?? row.event) === 'result' &&
    msg &&
    previous?.role === msg.role &&
    JSON.stringify(previous.content) === JSON.stringify(msg.content)
  ) {
    return null;
  }
  return msg;
}

function isJournal(format, rows) {
  return format === 'gemini' && rows.some((row) => object(row.$set));
}

export function recordIds(graph) {
  const used = new Set(graph.nodes.map((node) => node.id));
  let index = graph.nodes.length;
  return () => {
    while (used.has(`record:${index}`)) {
      index++;
    }
    return `record:${index++}`;
  };
}

export function importSession(text, format, parseJsonl) {
  const { rows, envelope } = parseSession(text, parseJsonl);
  const graph = createConversation(sessionId(rows, format, envelope), format);
  const root = graph.nodes[0];
  if (envelope) {
    root.original = { container: 'messages' };
  }
  const journal = isJournal(format, rows);
  const input = journal ? [...rows, ...activeMessages(rows)] : rows;
  const firstMessage = journal ? rows.length : Number(envelope);
  const ids = new Map();
  const fragments = new Map();
  let previous;
  const nextId = recordIds(graph);
  for (const [i, row] of input.entries()) {
    const id = nextId();
    const metadata = i < firstMessage;
    const msg = metadata ? null : distinctMessage(row, fragments, previous);
    const node = {
      id,
      type: msg ? 'message' : 'event',
      ...msg,
      nativeFormat: format,
    };
    if (i < rows.length) {
      node.original = row;
    }
    graph.links.push({ source: root.id, type: 'contains', target: id });
    if (i) {
      graph.links.push({
        source: graph.nodes.at(-1).id,
        type: 'precedes',
        target: id,
      });
    }
    if (msg) {
      const native = reply(row, ids, previous?.id);
      if (native.parent) {
        graph.links.push({
          source: native.parent,
          type: 'reply_to',
          target: id,
        });
      }
      if (native.id) {
        ids.set(native.id, id);
      }
      previous = node;
    }
    graph.nodes.push(node);
  }
  validateConversation(graph);
  return graph;
}

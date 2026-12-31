import { mainEvents } from './completion.mjs';

// Only inspect assistant envelopes. Tool results may themselves contain transcripts.
function strings(values) {
  return values.filter((s) => typeof s === 'string' && s.trim());
}

export function itemReasoning(item) {
  if (item?.type !== 'reasoning') {
    return [];
  }
  return strings([item.text, ...[item.summary, item.content].flat()]);
}

export function thinkingBlocks(message) {
  if (message?.role === 'user' || !Array.isArray(message?.content)) {
    return [];
  }
  return strings(
    message.content.map((b) =>
      b?.type === 'thinking' && !b.redacted ? b.thinking : undefined
    )
  );
}

export function thinkingDelta(event) {
  const delta = event.type === 'stream_event' && event.event?.delta;
  if (delta?.type === 'thinking_delta') {
    return delta.thinking;
  }
  const update = event.type === 'message_update' && event.assistantMessageEvent;
  if (update?.type === 'thinking_delta') {
    return update.delta;
  }
}

function startsMessage(event, pi) {
  return pi
    ? event.type === 'message_start'
    : event.type === 'stream_event' && event.event?.type === 'message_start';
}

// Replace streamed fragments with their authoritative completed block. Retain
// partial text if a stream terminates early or supplies only deltas.
function blockTrace(events, pi) {
  const parts = [];
  let pending = '';
  for (const event of events) {
    if (startsMessage(event, pi) && pending.trim()) {
      parts.push(pending);
      pending = '';
    }
    const delta =
      event.type === (pi ? 'message_update' : 'stream_event')
        ? thinkingDelta(event)
        : undefined;
    if (typeof delta === 'string') {
      pending += delta;
    }
    if (
      pi
        ? event.type === 'message_end' && event.message?.role === 'assistant'
        : event.type === 'assistant'
    ) {
      const blocks = thinkingBlocks(event.message);
      if (blocks.length) {
        parts.push(...blocks);
        pending = '';
      }
    }
  }
  if (pi && !parts.length) {
    parts.push(...piSnapshot(events));
    if (parts.length) {
      return parts;
    }
  }
  return [...parts, pending];
}

function piSnapshot(events) {
  const end = events.findLast((e) => e.type === 'agent_end');
  return Array.isArray(end?.messages)
    ? end.messages
        .filter((m) => m?.role === 'assistant')
        .flatMap(thinkingBlocks)
    : [];
}

// App Server can complete a summary without repeating streamed content.
// Replace only the matching section and index, keeping their original order.
function snapshot(items, item) {
  if (item?.type !== 'reasoning') {
    return;
  }
  const id = item.id ?? items.size;
  const blocks = items.get(id) ?? new Map();
  for (const key of ['text', 'summary', 'content']) {
    const values = Array.isArray(item[key]) ? item[key] : [item[key]];
    for (const [index, value] of values.entries()) {
      if (typeof value === 'string' && value.trim()) {
        blocks.set(key + index, value);
      }
    }
  }
  items.set(id, blocks);
}

function appServerItem(items, method, params) {
  if (method === 'item/completed') {
    snapshot(items, params.item);
    return;
  }
  const summary = method === 'item/reasoning/summaryTextDelta';
  if (
    (summary || method === 'item/reasoning/textDelta') &&
    typeof params.delta === 'string'
  ) {
    const blocks = items.get(params.itemId) ?? new Map();
    const key = summary
      ? `summary${params.summaryIndex ?? 0}`
      : `content${params.contentIndex ?? 0}`;
    blocks.set(key, (blocks.get(key) ?? '') + params.delta);
    items.set(params.itemId, blocks);
  }
}

function codexTrace(events, sessionId) {
  const turnId = events.findLast((e) => e.id === 3 && e.result?.turn)?.result
    .turn.id;
  const items = new Map();
  for (const { type, item, params, method } of events) {
    if (
      type === 'item.completed' ||
      (item?.id && ['item.started', 'item.updated'].includes(type))
    ) {
      snapshot(items, item);
    } else if (
      sessionId &&
      params?.threadId === sessionId &&
      (!turnId || params.turnId === turnId)
    ) {
      appServerItem(items, method, params);
    }
  }
  return [...items.values()].flatMap((blocks) => [...blocks.values()]);
}

/** Read the main turn's provider-visible reasoning and summaries from a direct agent result. */
export function reasoningContent({ output, metadata }) {
  const events = mainEvents(output.parsed ?? []);
  const { tool, sessionId } = metadata;
  let parts = [];
  if (tool === 'agent' || tool === 'opencode') {
    parts = events
      .filter((e) => e.type === 'reasoning')
      .map((e) => (e.part ?? e).text);
  } else if (tool === 'codex') {
    parts = codexTrace(events, sessionId);
  } else if (['claude', 'qwen', 'pi'].includes(tool)) {
    parts = blockTrace(events, tool === 'pi');
  }
  return strings(parts).join('\n') || undefined;
}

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

// Replace streamed fragments with their authoritative completed block. Retain
// partial text if a stream terminates early or supplies only deltas.
function blockTrace(events, pi) {
  const parts = [];
  let pending = '';
  for (const event of events) {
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
  return [...parts, pending];
}

function appServerItem(items, method, params) {
  if (method === 'item/completed' && params.item?.type === 'reasoning') {
    const blocks = itemReasoning(params.item);
    if (blocks.length) {
      items.set(params.item.id ?? items.size, blocks);
    }
  } else if (
    ['item/reasoning/summaryTextDelta', 'item/reasoning/textDelta'].includes(
      method
    ) &&
    typeof params.delta === 'string'
  ) {
    const blocks = items.get(params.itemId) ?? new Map();
    if (blocks instanceof Map) {
      const key = [method, params.summaryIndex ?? params.contentIndex].join(
        '/'
      );
      blocks.set(key, (blocks.get(key) ?? '') + params.delta);
      items.set(params.itemId, blocks);
    }
  }
}

function codexTrace(events, sessionId) {
  const turnId = events.findLast((e) => e.id === 3 && e.result?.turn)?.result
    .turn.id;
  const items = new Map();
  for (const { type, item, params, method } of events) {
    if (type === 'item.completed' && item?.type === 'reasoning') {
      items.set(item.id ?? items.size, itemReasoning(item));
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

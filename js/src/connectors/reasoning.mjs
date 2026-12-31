import { itemReasoning, thinkingBlocks, thinkingDelta } from '../reasoning.mjs';

// Preserve the native frame and existing result/tool classification for
// mixed messages. A dedicated thinking frame is never an answer delta.
export function withReasoning(record, event) {
  if (record.type === 'reasoning') {
    return { type: 'reasoning', text: (record.part ?? record).text };
  }
  if (
    ['item.started', 'item.updated', 'item.completed'].includes(record.type) &&
    record.item?.type === 'reasoning'
  ) {
    return { type: 'reasoning', text: itemReasoning(record.item).join('\n') };
  }
  const delta = thinkingDelta(record);
  if (typeof delta === 'string') {
    return { type: 'reasoning', text: delta, delta: true };
  }
  if (
    record.type === 'assistant' ||
    (record.type === 'message_end' && record.message?.role === 'assistant')
  ) {
    const reasoning = thinkingBlocks(record.message).join('\n');
    if (reasoning) {
      return event.text || ['error', 'tool'].includes(event.type)
        ? { ...event, reasoning }
        : { ...event, type: 'reasoning', text: reasoning };
    }
  }
  return event;
}

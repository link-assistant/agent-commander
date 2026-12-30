/** Native usage records are snapshots, step deltas, or final totals. */
// IDs are local to the producer. Counters, timestamps and token equality
// cannot distinguish a replay from another identical billable call.
function scopedId(event, id) {
  return (typeof id === 'string' && id.length) || Number.isSafeInteger(id)
    ? JSON.stringify([
        event.sessionID ??
          event.session_id ??
          event.sessionId ??
          event.part?.sessionID,
        event.thread_id,
        event.turn_id,
        event.attemptId,
        event.phase,
        event.subagentId,
        event.parent_tool_use_id,
        id,
      ])
    : null;
}

function stepRecords(messages) {
  const steps = new Map();
  const anonymous = [];
  for (const event of messages) {
    if (event.type !== 'step_finish' || !event.part) {
      if (event.usage) {
        anonymous.push(event.usage);
      }
      continue;
    }
    const id = scopedId(
      event,
      event.part.id ?? event.stepId ?? event.eventId ?? event.id
    );
    const record = { ...event.part.tokens, cost: event.part.cost, step: true };
    if (id) {
      steps.set(id, record);
    } else {
      anonymous.push(record);
    }
  }
  return [...anonymous, ...steps.values()];
}

function latestSnapshots(messages) {
  const snapshots = new Map();
  const anonymous = [];
  for (const event of messages) {
    if (event.parent_tool_use_id) {
      continue;
    }
    const record =
      event.usage ||
      event.message?.usage ||
      event.result?.usage ||
      event.usageMetadata;
    if (!record) {
      continue;
    }
    const id = scopedId(
      event,
      event.usageType === 'delta'
        ? event.eventId
        : (event.message?.id ?? event.eventId)
    );
    if (id) {
      snapshots.set(id, record);
    } else {
      anonymous.push(record);
    }
  }
  return [...anonymous, ...snapshots.values()];
}

function recordsFor(tool, messages) {
  if (tool === 'opencode' || tool === 'agent') {
    return stepRecords(messages);
  }
  if (tool === 'gemini') {
    const stats = [...messages]
      .reverse()
      .find(
        (event) =>
          (event.type === 'result' || event.response !== undefined) &&
          event.stats
      )?.stats;
    if (stats) {
      return stats.models
        ? Object.values(stats.models).map((model) => model.tokens || {})
        : [stats];
    }
  }
  if (tool === 'claude' || tool === 'qwen') {
    const result = [...messages]
      .reverse()
      .find(
        (event) =>
          !event.parent_tool_use_id &&
          event.type === 'result' &&
          (event.usage || event.result?.usage)
      );
    if (result) {
      return [result.usage || result.result.usage];
    }
  }
  return latestSnapshots(messages);
}

function number(record, paths) {
  for (const path of paths) {
    const value = path
      .split('.')
      .reduce((object, key) => object?.[key], record);
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      return value;
    }
  }
  return 0;
}

const FIELDS = {
  inputTokens: [
    'input_tokens',
    'promptTokens',

    'inputTokens',
    'input',
    'prompt_tokens',
    'prompt',
    'promptTokenCount',
  ],
  outputTokens: [
    'output_tokens',
    'completionTokens',

    'outputTokens',
    'output',
    'completion_tokens',
    'completion',
    'candidates',
    'candidatesTokenCount',
  ],
  cacheReadTokens: [
    'cached_input_tokens',
    'cachedInputTokens',
    'cache_read_tokens',
    'input_tokens_details.cached_tokens',
    'input_tokens_details.cache_read_tokens',

    'cache_read_input_tokens',
    'cacheReadTokens',
    'cacheRead',
    'cache_read',
    'cached',
    'cachedContentTokenCount',
    'prompt_tokens_details.cached_tokens',
    'cache.read',
  ],
  cacheCreationTokens: [
    'cache_creation_input_tokens',
    'cacheCreationTokens',
    'cacheCreationInputTokens',
    'cache_write_tokens',
    'input_tokens_details.cache_write_tokens',
    'input_tokens_details.cache_creation_tokens',
    'input_tokens_details.cache_creation_input_tokens',

    'cacheWriteTokens',
    'cacheWrite',
    'cache_write',
    'cache.write',
  ],
  reasoningTokens: [
    'reasoning_output_tokens',
    'thoughtsTokens',
    'thoughts_tokens',
    'thinking_tokens',
    'output_tokens_details.reasoning_tokens',

    'reasoning_tokens',
    'reasoningTokens',
    'reasoning',
    'thoughts',
    'thoughtsTokenCount',
  ],
  totalTokens: ['total_tokens', 'totalTokens', 'total', 'totalTokenCount'],
};

const reportsTotalTokens = (tool) => tool === 'qwen' || tool === 'gemini';

function emptyUsage(tool) {
  const usage = { inputTokens: 0, outputTokens: 0 };
  if (tool === 'agent' || tool === 'opencode') {
    Object.assign(usage, { stepCount: 0, pricedSteps: 0, reportedCost: null });
  }
  if (tool === 'agent') {
    Object.assign(usage, {
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    });
  }
  if (tool === 'claude') {
    Object.assign(usage, { cacheCreationTokens: 0, cacheReadTokens: 0 });
  }
  if (reportsTotalTokens(tool)) {
    usage.totalTokens = 0;
  }
  return usage;
}

function addRecordUsage(usage, tool, record) {
  for (const [field, paths] of Object.entries(FIELDS)) {
    const count = number(record, paths);
    if (count || Object.hasOwn(usage, field)) {
      usage[field] = (usage[field] || 0) + count;
    }
  }
  // Codex reports inclusive input; Hive Mind's normalized input excludes reads.
  if (tool === 'codex') {
    usage.inputTokens -= Math.min(
      number(record, FIELDS.inputTokens),
      number(record, FIELDS.cacheReadTokens)
    );
  }
  if (record.step) {
    usage.stepCount = (usage.stepCount || 0) + 1;
    if (Number.isFinite(record.cost) && record.cost >= 0) {
      usage.pricedSteps++;
      usage.reportedCost = (usage.reportedCost ?? 0) + record.cost;
    }
  }
}

function finishUsage(usage, tool) {
  if (reportsTotalTokens(tool) && !usage.totalTokens) {
    usage.totalTokens =
      usage.inputTokens +
      usage.outputTokens +
      (tool === 'qwen'
        ? (usage.cacheReadTokens || 0) + (usage.cacheCreationTokens || 0)
        : 0);
  }
  if (usage.pricedSteps !== undefined) {
    usage.costCoverage = !usage.pricedSteps
      ? 'unknown'
      : usage.pricedSteps === usage.stepCount
        ? 'complete'
        : 'partial';
    usage.totalCost =
      usage.costCoverage === 'complete' ? usage.reportedCost : null;
  }
  if (
    ['agent', 'opencode'].includes(tool) &&
    usage.cacheCreationTokens !== undefined
  ) {
    usage.cacheWriteTokens = usage.cacheCreationTokens;
    delete usage.cacheCreationTokens;
  }
  return usage;
}

export function hasCodexUsage(messages) {
  return recordsFor(
    'codex',
    messages.filter((event) => event && typeof event === 'object')
  ).some(
    (record) =>
      FIELDS.inputTokens.some((key) => typeof record[key] === 'number') ||
      FIELDS.outputTokens.some((key) => typeof record[key] === 'number')
  );
}

export function nativeUsage(tool, messages) {
  const usage = emptyUsage(tool);
  for (const record of recordsFor(
    tool,
    messages.filter((event) => event && typeof event === 'object')
  )) {
    addRecordUsage(usage, tool, record);
  }
  return finishUsage(usage, tool);
}

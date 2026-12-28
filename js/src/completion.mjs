function geminiTurnState(event, type) {
  if (!type && event?.stats && (event.response !== undefined || event.error)) {
    return event.error ? 'failed' : 'completed';
  }
  return null;
}

function codexTurnState(type) {
  if (type === 'thread.started' || type === 'turn.started') {
    return 'incomplete';
  }
  if (type === 'turn.completed') {
    return 'completed';
  }
  if (type === 'turn.failed') {
    return 'failed';
  }
  return null;
}

function stepTurnState(event, type) {
  if (type === 'step_start') {
    return 'incomplete';
  }
  if (type !== 'step_finish') {
    return null;
  }
  // A step that ended on a provider error is not a completed turn (hive-mind#3570).
  if (event.part?.reason === 'tool-calls') {
    return 'incomplete';
  }
  return event.part?.reason === 'error' ? 'failed' : 'completed';
}

function resultTurnState(event, type) {
  if (
    type === 'init' ||
    (type === 'system' && event.subtype === 'init') ||
    type === 'assistant'
  ) {
    return 'incomplete';
  }
  if (type !== 'result') {
    return null;
  }
  return event.is_error === true ||
    event.status === 'error' ||
    event.subtype?.startsWith('error')
    ? 'failed'
    : 'completed';
}

function piTurnState(event, type) {
  if (
    ['session', 'agent_start', 'turn_start', 'auto_retry_start'].includes(type)
  ) {
    return 'incomplete';
  }
  if (type !== 'agent_end') {
    return type === 'agent_settled' && event.aborted ? 'failed' : null;
  }
  if (event.willRetry) {
    return 'incomplete';
  }
  const last = event.messages?.findLast?.(
    (message) => message?.role === 'assistant'
  );
  return ['error', 'aborted'].includes(last?.stopReason)
    ? 'failed'
    : 'completed';
}

function toolTurnState(tool, event, type) {
  if (tool === 'pi') {
    return piTurnState(event, type);
  }
  if (tool === 'agy' || tool === 'antigravity') {
    const status =
      event?.event === 'result' ? event.result?.status : event?.status;
    return status
      ? status === 'SUCCESS'
        ? 'completed'
        : 'failed'
      : event?.event === 'init'
        ? 'incomplete'
        : null;
  }
  if (tool === 'codex') {
    return codexTurnState(type);
  }
  if (tool === 'opencode' || tool === 'agent') {
    return stepTurnState(event, type);
  }
  return resultTurnState(event, type);
}

// Only the acknowledged main turn ends an app-server run. Notifications
// for subagent threads and completions before the acknowledgement are legal.
function protocolCompletion(tool, messages) {
  if (tool === 'codex') {
    const turnId = messages.find((m) => m?.id === 3 && m.result?.turn)?.result
      .turn.id;
    if (turnId) {
      const threadId = messages.find((m) => m?.id === 2 && m.result?.thread)
        ?.result.thread.id;
      const done = messages.find(
        (m) =>
          m?.method === 'turn/completed' &&
          m.params?.threadId === threadId &&
          m.params?.turn?.id === turnId
      );
      return done
        ? done.params.turn.status === 'completed'
          ? 'completed'
          : 'failed'
        : 'incomplete';
    }
  }
  if (tool === 'pi') {
    const ack = messages.find(
      (m) => m?.type === 'response' && m.id === 'prompt'
    );
    if (ack) {
      return piCompletion(ack, messages);
    }
  }
  return null;
}

function piCompletion(ack, messages) {
  if (!ack.success) {
    return 'failed';
  }
  if (ack.data?.disposition === 'handled') {
    return 'completed';
  }
  const settled = messages.find((m) => m?.type === 'agent_settled');
  if (!settled) {
    return 'incomplete';
  }
  const end = messages.findLast((m) => m?.type === 'agent_end');
  return settled.aborted || piTurnState(end, end?.type) === 'failed'
    ? 'failed'
    : 'completed';
}

/** Track the last native turn; an OS exit code alone cannot prove completion. */
export function completionState(tool, messages) {
  const protocol = protocolCompletion(tool, messages);
  if (protocol) {
    return protocol;
  }
  let state = null;
  for (const event of messages) {
    if (event?.parent_tool_use_id) {
      continue;
    }
    const type = event?.type;
    if (tool === 'gemini') {
      state = geminiTurnState(event, type) ?? state;
    }
    state = toolTurnState(tool, event, type) ?? state;
  }
  return state;
}

/** Earlier recoverable errors do not override the last completed turn. */
export function outcomeMessages(tool, messages) {
  const main = messages.filter((event) => !event?.parent_tool_use_id);
  if (completionState(tool, main) !== 'completed') {
    return main;
  }
  const terminal = main.findLastIndex(
    (event) => completionState(tool, [event]) === 'completed'
  );
  return main.slice(terminal);
}

/** JSON controllers require native evidence even when the CLI prints nothing. */
export function requireCompletedResult(metadata, tool, messages) {
  if (metadata.success && completionState(tool, messages) !== 'completed') {
    Object.assign(metadata, {
      success: false,
      errorDuringExecution: true,
      errorType: 'incomplete_stream',
      errorMessage: 'Process exited before the native completion event',
    });
  }
  return metadata;
}

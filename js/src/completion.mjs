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
    return type === 'agent_settled' && event.aborted ? 'cancelled' : null;
  }
  if (event.willRetry) {
    return 'incomplete';
  }
  const last = event.messages?.findLast?.(
    (message) => message?.role === 'assistant'
  );
  return last?.stopReason === 'aborted'
    ? 'cancelled'
    : last?.stopReason === 'error'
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
    const turnId = messages.findLast((m) => m?.id === 3 && m.result?.turn)
      ?.result.turn.id;
    if (turnId) {
      const threadId = messages.findLast((m) => m?.id === 2 && m.result?.thread)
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
          : (specialState(done.params.turn.status) ?? 'failed')
        : 'incomplete';
    }
  }
  if (tool === 'pi') {
    const ack = messages.findLast(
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
  const settled = messages.findLast((m) => m?.type === 'agent_settled');
  if (!settled) {
    return 'incomplete';
  }
  const end = messages.findLast((m) => m?.type === 'agent_end');
  return settled.aborted
    ? 'cancelled'
    : (piTurnState(end, end?.type) ?? 'completed');
}

const specialStates = new Map([
  ['aborted', 'cancelled'],
  ['cancelled', 'cancelled'],
  ['canceled', 'cancelled'],
  ['turn.cancelled', 'cancelled'],
  ['turn.interrupted', 'interrupted'],
  ['interrupted', 'interrupted'],
  ['input_required', 'waiting'],
  ['waiting_for_input', 'waiting'],
  ['permission_request', 'waiting'],
  ['control_request', 'waiting'],
  ['no_work', 'no-work'],
  ['no-work', 'no-work'],
]);
function specialState(value) {
  return specialStates.get(String(value).toLowerCase());
}

function eventState(tool, event) {
  const type = event?.type;
  const reason = event.part?.reason ?? event.result?.status ?? event.status;
  const explicit = ['result', 'step_finish', 'turn.failed'].includes(
    type ?? event?.event
  )
    ? specialState(reason)
    : null;
  return (
    explicit ??
    specialState(type) ??
    (tool === 'gemini' ? geminiTurnState(event, type) : null) ??
    toolTurnState(tool, event, type)
  );
}

export function childEvent(event) {
  return Boolean(
    event.parent_tool_use_id || event.parentSessionID || event.subagentId
  );
}

const startsAttempt = (event) =>
  ['turn.started', 'step_start', 'init', 'agent_start'].includes(event.type);

// Incremental equivalent of mainEvents for connectors and live monitor records.
export function mainTurnFilter() {
  let attempt, turn;
  return (event) => {
    if (childEvent(event)) {
      return false;
    }
    if (
      event.attemptId &&
      startsAttempt(event) &&
      attempt !== event.attemptId
    ) {
      attempt = event.attemptId;
      turn = undefined;
    }
    if (attempt && event.attemptId && event.attemptId !== attempt) {
      return false;
    }
    if (event.type === 'turn.started') {
      turn = event.turn_id;
    }
    return !turn || !event.turn_id || event.turn_id === turn;
  };
}

export function mainEvents(messages) {
  const main = messages.filter((event) => event && !childEvent(event));
  const attempt =
    main.findLast((event) => event.attemptId && startsAttempt(event))
      ?.attemptId ?? main.findLast((event) => event.attemptId)?.attemptId;
  const turn = main.findLast(
    (event) =>
      event.type === 'turn.started' &&
      event.turn_id &&
      (!attempt || !event.attemptId || event.attemptId === attempt)
  )?.turn_id;
  return main.filter(
    (event) =>
      (!attempt || !event.attemptId || event.attemptId === attempt) &&
      (!turn || !event.turn_id || event.turn_id === turn)
  );
}

/** The last relevant main-turn event is the causal evidence, never a child failure. */
export function terminalEvidence(tool, messages) {
  const main = mainEvents(messages);
  const protocol = protocolCompletion(tool, main);
  const event = main.findLast((item) => eventState(tool, item) !== null);
  const state = protocol ?? (event ? eventState(tool, event) : null);
  const kind =
    protocol && tool === 'codex' && protocol !== 'incomplete'
      ? 'turn/completed'
      : (event?.type ?? event?.event);
  return {
    state,
    event:
      typeof kind === 'string' && /^[a-z_./-]{1,48}$/i.test(kind) ? kind : null,
  };
}

export function completionState(tool, messages) {
  return terminalEvidence(tool, messages).state;
}

export function terminalError(state) {
  if (state === 'incomplete' || !state) {
    return {
      errorType: 'incomplete_stream',
      message: 'Process exited before the native completion event',
    };
  }
  return {
    errorType: state === 'failed' ? 'terminal_failure' : state,
    message: `Native turn ${state}`,
  };
}

/** Earlier recoverable errors do not override the last completed turn. */
export function outcomeMessages(tool, messages) {
  const main = mainEvents(messages);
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
  const state = completionState(tool, messages);
  if (metadata.success && state !== 'completed') {
    const reason = terminalError(state);
    Object.assign(metadata, {
      success: false,
      errorDuringExecution: true,
      outcome: state ?? 'incomplete',
      errorType: reason.errorType,
      errorMessage: reason.message,
    });
  }
  return metadata;
}

// Protocol acknowledgements, process exits and terminal native records carry
// different evidence. Keep an unrecognised status unknown.
export function connectorOutcome(tool, event) {
  if (event.launchOnly || event.queued) {
    return 'unknown';
  }
  const status = String(event.status ?? '').toLowerCase();
  const state = event.outcome ?? completionState(tool, [event.native]);
  const special = specialState(status);
  if (
    special ||
    ['cancelled', 'interrupted', 'waiting', 'no-work'].includes(state)
  ) {
    return special ?? state;
  }
  if (
    event.error ||
    ['failed', 'error', 'rejected'].includes(status) ||
    state === 'failed'
  ) {
    return 'failed';
  }
  return exitOutcome(event, status, state);
}
function exitOutcome(event, status, state) {
  if (event.signal) {
    return 'interrupted';
  }
  if (Number.isInteger(event.exitCode) && event.exitCode !== 0) {
    return 'failed';
  }
  if (
    ['handled', 'completed', 'success', 'end_turn', 'stop'].includes(status)
  ) {
    return 'completed';
  }
  return state ?? 'unknown';
}

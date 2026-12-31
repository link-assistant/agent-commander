import { withReasoning } from './reasoning.mjs';
import { problem } from './http-client.mjs';

// The SDK owns one async iterable per turn. Reuse the underlying agent session,
// create a fresh cancellation signal for each request and never replay input.
function turns(session, emit, fail, run) {
  let active,
    closed = false;
  async function execute(content, options, signal) {
    let terminal;
    try {
      terminal = await run(content, options, signal);
    } catch (error) {
      if (!signal.aborted) {
        throw error;
      }
    }
    active = undefined;
    if (!closed) {
      emit({
        type: 'complete',
        sessionId: session.id,
        ...terminal,
        ...(signal.aborted ? { status: 'interrupted' } : {}),
      });
    }
  }
  return {
    sessionId: session.id,
    send(content, options) {
      if (active) {
        throw problem('SDK turn still running', 'unsupported');
      }
      active = new AbortController();
      execute(content, options, active.signal).catch(fail);
      return { status: 'unconfirmed', sessionId: session.id };
    },
    interrupt() {
      active?.abort();
    },
    close() {
      closed = true;
      active?.abort();
    },
  };
}

function codexEvent(native) {
  switch (native.type) {
    case 'thread.started':
      return { type: 'session' };
    case 'turn.started':
      return { type: 'turn' };
    case 'turn.completed':
      return { type: 'usage', usage: native.usage };
    case 'error':
    case 'turn.failed':
      return {
        type: 'error',
        message: native.error?.message ?? native.message,
      };
    default: {
      if (native.item?.type === 'agent_message') {
        return {
          type: native.type === 'item.completed' ? 'result' : 'partial',
          text: native.item.text,
        };
      }
      return { type: native.item ? 'tool' : 'native' };
    }
  }
}

export function openCodex(
  { env, model, workingDirectory, executable, resume, readOnly },
  emit,
  fail,
  { Codex }
) {
  const sdk = new Codex({
    env,
    ...(executable === 'codex' ? {} : { codexPathOverride: executable }),
  });
  const settings = {
    model,
    workingDirectory,
    ...(readOnly ? { sandboxMode: 'read-only', approvalPolicy: 'never' } : {}),
  };
  const thread = resume
    ? sdk.resumeThread(resume, settings)
    : sdk.startThread(settings);
  return turns(
    thread,
    emit,
    fail,
    async (content, { attachments = [] }, signal) => {
      const input = Array.isArray(content)
        ? [...content]
        : [{ type: 'text', text: content }];
      input.push(...attachments.map((path) => ({ type: 'local_image', path })));
      const { events } = await thread.runStreamed(input, { signal });
      let terminal;
      for await (const native of events) {
        emit({
          native,
          sessionId: native.thread_id ?? thread.id,
          ...withReasoning(native, codexEvent(native)),
        });
        if (native.type === 'turn.completed' || native.type === 'turn.failed') {
          terminal = native;
        }
      }
      if (!terminal) {
        throw problem('Codex SDK ended without a terminal turn event');
      }
      return {
        native: terminal,
        status: terminal.type === 'turn.failed' ? 'failed' : 'completed',
      };
    }
  );
}

function geminiEvent({ type, value }) {
  if (type === 'thought') {
    const text =
      typeof value === 'string'
        ? value
        : [value?.subject, value?.description ?? value?.text]
            .filter(Boolean)
            .join('\n');
    return { type: 'reasoning', text };
  }
  if (type === 'content') {
    return { type: 'partial', text: value?.text ?? value };
  }
  if (type === 'error') {
    return { type: 'error', message: value?.message };
  }
  if (type.startsWith('tool')) {
    return { type: 'tool' };
  }
  if (value?.usageMetadata) {
    return { type: 'usage', usage: value.usageMetadata };
  }
  return { type: 'native' };
}

export async function openGemini(
  { model, workingDirectory: cwd, resume, systemPrompt },
  emit,
  fail,
  { GeminiCliAgent }
) {
  const agent = new GeminiCliAgent({
    cwd,
    model,
    instructions: systemPrompt ?? '',
  });
  const session = resume ? await agent.resumeSession(resume) : agent.session();
  return turns(session, emit, fail, async (content, _, signal) => {
    if (typeof content !== 'string') {
      throw problem('Gemini SDK expects text', 'unsupported');
    }
    let native;
    for await (const chunk of session.sendStream(content, signal)) {
      native = chunk;
      emit({ sessionId: session.id, native, ...geminiEvent(native) });
    }
    return {
      native,
      status: native?.type === 'error' ? 'failed' : 'completed',
    };
  });
}

function piEvent(native) {
  if (native.type === 'agent_settled') {
    return {
      type: 'complete',
      status: native.aborted ? 'interrupted' : 'completed',
    };
  }
  if (native.type.startsWith('tool_execution_')) {
    return { type: 'tool' };
  }
  if (native.assistantMessageEvent?.type === 'text_delta') {
    return { type: 'partial', text: native.assistantMessageEvent.delta };
  }
  if (native.type === 'message_end' && native.message?.role === 'assistant') {
    const { usage, content, errorMessage } = native.message;
    if (errorMessage) {
      return { type: 'error', message: errorMessage };
    }
    return {
      type: 'result',
      usage,
      text: content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join(''),
    };
  }
  return { type: 'native' };
}

export async function openPi(
  options,
  emit,
  fail,
  { SessionManager, createAgentSession }
) {
  const { workingDirectory: cwd, resume } = options;
  const file = resume && SessionManager.findById(cwd, resume);
  if (resume && !file) {
    throw problem('Pi session not found in this working directory');
  }
  const sessionManager = file
    ? SessionManager.open(file)
    : SessionManager.create(cwd);
  const { session } = await createAgentSession({ cwd, sessionManager });
  const sessionId = session.sessionId;
  let closed = false;
  let failure;
  const unsubscribe = session.subscribe((native) => {
    const event = withReasoning(native, piEvent(native));
    if (event.type === 'error') {
      failure = event.message;
    }
    if (event.type === 'complete' && failure && !native.aborted) {
      event.status = 'failed';
      event.error = failure;
    }
    emit({ native, sessionId, ...event });
  });
  return {
    sessionId,
    async send(content, { mode } = {}) {
      if (typeof content !== 'string') {
        throw problem('Pi SDK expects text', 'unsupported');
      }
      if (mode === 'steer' || mode === 'queue') {
        const result = await (mode === 'steer'
          ? session.steer(content)
          : session.followUp(content));
        return {
          sessionId,
          status: result === 'handled' ? 'delivered' : 'queued',
        };
      }
      failure = undefined;
      session.prompt(content).catch((error) => {
        if (!closed) {
          fail(error);
        }
      });
      return { sessionId, status: 'unconfirmed' };
    },
    interrupt: () => session.abort(),
    close() {
      closed = true;
      unsubscribe();
      return session.dispose();
    },
  };
}

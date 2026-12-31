import { randomUUID } from 'node:crypto';
import { client, consume, events, problem, segment } from './http-client.mjs';

export const qwenCapabilities = [
  'prompt',
  'successive',
  'queue',
  'partial',
  'resume',
  'reply',
  'interrupt',
  'steer',
];

export function negotiated(features) {
  const requires = {
    resume: 'session_resume',
    reply: 'session_permission_vote',
    interrupt: 'session_cancel',
    steer: 'session_mid_turn_message_mutation',
  };
  return qwenCapabilities.filter(
    (key) => !requires[key] || features.includes(requires[key])
  );
}

function classify({ type, data }) {
  switch (type) {
    case 'permission_request':
      return { type: 'request', requestId: data.requestId };
    case 'turn_error':
      return { type: 'error', message: data.message };
    case 'turn_complete':
      return { type: 'complete', status: data.stopReason };
    case 'session_died':
    case 'client_evicted':
    case 'state_resync_required':
    case 'stream_error':
      throw problem(
        `Qwen ${type}: ${data.reason ?? 'reconnect explicitly'}`,
        'unreachable'
      );
    case 'session_update': {
      return classifyUpdate(data.update ?? data);
    }
  }
  return { type: 'native' };
}

function classifyUpdate(update) {
  const kind = update.sessionUpdate;
  if (kind === 'agent_thought_chunk') {
    return { type: 'reasoning', text: update.content?.text, delta: true };
  }
  if (kind === 'agent_message_chunk') {
    return { type: 'partial', text: update.content?.text };
  }
  if (kind === 'usage_update') {
    return { type: 'usage', usage: update };
  }
  if (kind?.startsWith('tool_call')) {
    return { type: 'tool' };
  }
  return { type: 'native' };
}

async function create(http, options) {
  const { resume, serverDirectory: cwd, model } = options;
  if (resume) {
    return http.json(`/session/${segment(resume)}/resume`, { cwd });
  }
  const result = await http.json('/session', {
    cwd,
    sessionScope: 'thread',
    startupConfig: model ? { modelServiceId: model } : undefined,
  });
  if (result?.attached || result?.modelApplied === false) {
    throw problem(
      'Qwen refused a fresh session or the requested model service'
    );
  }
  return result;
}

function outcome(answer, request) {
  const optionId = answer?.optionId ?? answer;
  if (answer === 'reject' || answer === 'cancelled') {
    return { outcome: 'cancelled' };
  }
  if (!request?.options?.some((item) => item.optionId === optionId)) {
    throw problem('Expected an offered Qwen optionId or reject');
  }
  return { outcome: 'selected', optionId };
}

async function steer(http, path, content, sessionId) {
  if (typeof content !== 'string') {
    throw problem('Qwen steering expects text', 'unsupported');
  }
  const messageId = randomUUID();
  const result = await http.json(`${path}/mid-turn-message`, {
    message: content,
    messageId,
  });
  if (!result?.accepted) {
    throw problem(
      `Steering declined: ${result?.reason ?? 'no active turn'}`,
      'unsupported'
    );
  }
  return { sessionId, status: 'queued', requestId: messageId };
}

export async function openQwen(options, emit, fail) {
  const http = client(options);
  let sessionId, path;
  const requests = new Map();
  const active = new Set();
  let pending = 0;
  const early = new Map();
  let admitting = 0;
  function handle(native) {
    const { data, type } = native;
    if (data?.sessionId && data.sessionId !== sessionId) {
      return;
    }
    if (type === 'permission_request') {
      requests.set(data.requestId, data);
    }
    if (type === 'permission_resolved') {
      requests.delete(data.requestId);
    }
    const turnId = data?.promptId;
    const event = classify(native);
    if (type === 'turn_complete' || type === 'turn_error') {
      // Fast turns can complete while the 202 response is still in flight.
      if (!active.delete(turnId)) {
        if (admitting && early.size < 64) {
          early.set(turnId, native);
        } else {
          emit({ type: 'native', native, sessionId, turnId });
        }
        return;
      }
      pending--;
      event.queued = pending;
    }
    emit({ ...event, native, sessionId, turnId });
    if (type === 'turn_error') {
      emit({
        type: 'complete',
        native,
        sessionId,
        turnId,
        status: 'failed',
        queued: pending,
      });
    }
  }
  try {
    const result = await create(http, options);
    sessionId = result?.sessionId;
    path = `/session/${segment(sessionId)}`;
    if (options.resume && options.resume !== sessionId) {
      throw problem('Qwen resumed a different session');
    }
    const response = await http.request(`${path}/events`, undefined, true);
    consume(events(response), handle).catch((error) => {
      if (!http.signal.aborted) {
        fail(error);
      }
    });
  } catch (error) {
    http.close();
    throw error;
  }
  return {
    sessionId,
    capabilities: negotiated(options.features),
    close: http.close,
    async send(content, { mode = 'prompt' } = {}) {
      if (mode === 'steer') {
        return steer(http, path, content, sessionId);
      }
      const prompt =
        typeof content === 'string'
          ? [{ type: 'text', text: content }]
          : content;
      admitting++;
      pending++;
      try {
        const ack = await http.json(`${path}/prompt`, { prompt });
        const turnId = ack?.promptId;
        segment(turnId);
        active.add(turnId);
        if (early.has(turnId)) {
          handle(early.get(turnId));
          early.delete(turnId);
        }
        return {
          status: mode === 'queue' ? 'queued' : 'accepted',
          sessionId,
          turnId,
        };
      } catch (error) {
        fail(error);
        throw error;
      } finally {
        admitting--;
        if (!admitting) {
          early.clear();
        }
      }
    },
    interrupt: () => http.json(`${path}/cancel`, {}),
    async reply(id, answer) {
      if (!requests.has(id)) {
        throw problem('Unknown Qwen request ID');
      }
      const body = { outcome: outcome(answer, requests.get(id)) };
      const result = await http.json(`${path}/permission/${segment(id)}`, body);
      requests.delete(id);
      return result;
    },
  };
}

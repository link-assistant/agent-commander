import { randomUUID } from 'node:crypto';
import { client, consume, events, problem, segment } from './http-client.mjs';

export function modelRef(model, v2) {
  if (!model) {
    return undefined;
  }
  const match = /^([^/]+)\/(.+)$/.exec(model);
  if (!match) {
    throw problem('Use provider/model for this connection', 'unsupported');
  }
  return { providerID: match[1], [v2 ? 'id' : 'modelID']: match[2] };
}

function prompt(content, attachments, model, v2) {
  if (v2) {
    if (typeof content !== 'string') {
      throw problem(
        'OpenCode v2 expects text and separate files',
        'unsupported'
      );
    }
    return {
      text: content,
      files: attachments?.map((file) =>
        typeof file === 'string' ? { uri: file } : file
      ),
    };
  }
  const parts = Array.isArray(content)
    ? [...content]
    : [{ type: 'text', text: content }];
  for (const file of attachments ?? []) {
    if (typeof file === 'string') {
      parts.push({ type: 'file', mime: 'application/octet-stream', url: file });
    } else {
      parts.push({ ...file, type: 'file' });
    }
  }
  return { parts, model };
}

function classify(native, data) {
  const kind = native.type;
  if (['permission.asked', 'question.asked', 'form.created'].includes(kind)) {
    return { type: 'request', requestId: data.id };
  }
  if (
    kind === 'session.error' ||
    kind === 'session.execution.failed' ||
    (kind === 'message.updated' && data.info?.error)
  ) {
    const error = data.error ?? data.info?.error;
    return {
      type: 'error',
      message: error?.data?.message ?? error?.message ?? 'Session error',
    };
  }
  return output(kind, data);
}

function output(kind, data) {
  if (kind === 'session.text.ended') {
    return { type: 'result', text: data.text };
  }
  if (kind.startsWith('session.tool.') || data.part?.type === 'tool') {
    return { type: 'tool' };
  }
  if (
    data.delta &&
    (kind === 'message.part.delta' ||
      kind === 'session.text.delta' ||
      kind === 'message.part.updated')
  ) {
    return { type: 'partial', text: data.delta };
  }
  const tokens = data.tokens ?? data.info?.tokens;
  return tokens ? { type: 'usage', usage: tokens } : { type: 'native' };
}

function requestReply(kind, response, v2) {
  if (kind === 'question.asked') {
    return response === 'reject'
      ? ['question', 'reject', {}]
      : ['question', 'reply', { answers: response.answers ?? response }];
  }
  if (kind === 'form.created') {
    return ['form', 'reply', { answer: response.answer ?? response }];
  }
  const decision = response?.decision ?? response?.reply ?? response;
  if (!['reject', 'always', 'once'].includes(decision)) {
    throw problem('Reply must be reject, once or always');
  }
  return [
    'permission',
    'reply',
    { [v2 ? 'decision' : 'reply']: decision, message: response?.message },
  ];
}

// The two generations use different routes, envelopes and terminal events.
// Subscriptions are established before admission. Never POST again after EOF.
export function openCodeHttp(options, v2) {
  const http = client(options);
  const prefix = v2 ? '/api' : '';
  const path = (id) => `${prefix}/session/${segment(id)}`;
  const unwrap = (record) => (v2 ? record?.data : record);
  const suffix =
    options.connector === 'http-async' ? 'prompt_async' : 'message';
  return {
    async session(id, settings) {
      const record = id
        ? await http.json(path(id))
        : await http.json(`${prefix}/session`, settings);
      return unwrap(record);
    },
    async subscribe() {
      return events(await http.request(`${prefix}/event`, undefined, true));
    },
    async send(id, body) {
      return unwrap(
        await http.json(`${path(id)}/${v2 ? 'prompt' : suffix}`, body)
      );
    },
    reply(id, requestId, kind, method, body) {
      const base = v2 ? path(id) : '';
      return http.json(`${base}/${kind}/${segment(requestId)}/${method}`, body);
    },
    interrupt: (id) =>
      http.json(`${path(id)}/${v2 ? 'interrupt' : 'abort'}`, {}),
    close: http.close,
  };
}

function partEvent(kind) {
  if (kind === 'reasoning') {
    return 'reasoning';
  }
  return kind === 'text' ? 'result' : undefined;
}

function syncResult(native, emit, sessionId) {
  const info = native?.info ?? {};
  const result = { sessionId, native, turnId: info.id };
  if (!Array.isArray(native?.parts) && !info.error) {
    throw problem('Expected an assistant message');
  }
  if (info.error) {
    emit({
      ...result,
      type: 'error',
      message: info.error.data?.message ?? 'Session failed',
    });
  }
  for (const part of native.parts ?? []) {
    if (part.type === 'tool') {
      emit({ ...result, type: 'tool', native: part });
    }
    const type = partEvent(part.type);
    if (type) {
      emit({ ...result, type, text: part.text });
    }
  }
  if (info.tokens) {
    emit({ ...result, type: 'usage', usage: info.tokens });
  }
  emit({
    ...result,
    type: 'complete',
    status: info.error ? 'failed' : 'completed',
  });
}

function sessionOf(data) {
  return data.sessionID ?? data.info?.sessionID ?? data.part?.sessionID;
}

function eventData(native) {
  return native.properties ?? native.data?.form ?? native.data ?? {};
}

function terminalEvent(type, v2) {
  return v2
    ? [
        'session.execution.succeeded',
        'session.execution.failed',
        'session.execution.interrupted',
      ].includes(type)
    : type === 'session.idle';
}

// OpenCode v1 sends idle after every outcome, including an aborted prompt.
// Keep only the latest snapshot of each text part until its role is known.
function asyncTurn() {
  const assistants = new Set();
  const parts = new Map();
  let status = 'idle';
  return {
    update(native, { info, part, error, partID }, event) {
      if (event.type === 'error') {
        status =
          (error ?? info?.error)?.name === 'MessageAbortedError'
            ? 'interrupted'
            : 'failed';
      }
      if (info?.role === 'assistant') {
        assistants.add(info.id);
      }
      if (
        native.type === 'message.part.updated' &&
        ['text', 'reasoning'].includes(part?.type)
      ) {
        parts.set(part.id, native);
      }
      if (native.type === 'message.part.removed') {
        parts.delete(partID);
      }
    },
    finish(emit, sessionId) {
      for (const native of parts.values()) {
        const { messageID, text, type } = eventData(native).part;
        if (assistants.has(messageID)) {
          emit({
            type: partEvent(type),
            sessionId,
            turnId: messageID,
            text,
            native,
          });
        }
      }
      return status;
    },
  };
}

const inboxUpdates = new Set([
  'session.inbox.delivered',
  'session.inbox.cancelled',
]);

export async function openSession(
  options,
  emit,
  fail,
  api = openCodeHttp(options, options.connector === 'http-v2')
) {
  const { connector, tool, resume, serverDirectory } = options;
  const v2 = connector.endsWith('-v2');
  const synchronous = !v2 && connector !== 'http-async';
  const requests = new Map();
  const outstanding = new Set();
  let closed = false,
    pending = 0;
  const close = () => {
    closed = true;
    return api.close();
  };
  const onFailure = (error) => {
    if (!closed) {
      fail(error);
    }
  };
  let sessionId, model, turn;
  const classifyFrame = sessionClassifier();
  function handle(native) {
    const data = eventData(native);
    if (closed || sessionOf(data) !== sessionId) {
      return;
    }
    const event = classifyFrame(native, data);
    turn?.update(native, data, event);
    if (inboxUpdates.has(native.type)) {
      outstanding.delete(data.inboxID);
    }
    if (event.type === 'request') {
      requests.set(event.requestId, native.type);
    }
    const metadata = {
      sessionId,
      native,
      turnId: data.assistantMessageID ?? data.messageID,
    };
    emit({ ...metadata, ...event });
    if (!synchronous && pending && terminalEvent(native.type, v2)) {
      // v2 can drain several inbox entries in one execution. Its terminal
      // event applies to every delivered item, including queued follow-ups.
      if (native.type !== 'session.execution.succeeded') {
        outstanding.clear();
      }
      pending = outstanding.size;
      const status =
        turn?.finish(emit, sessionId) ?? native.type.split('.').at(-1);
      turn = undefined;
      emit({
        ...metadata,
        type: 'complete',
        status,
        queued: pending,
      });
    }
  }
  try {
    model = modelRef(options.model, v2);
    const session = await api.session(
      resume,
      v2
        ? {
            location: serverDirectory
              ? { directory: serverDirectory }
              : undefined,
            model,
          }
        : {}
    );
    sessionId = session?.id;
    segment(sessionId);
    if (resume && resume !== sessionId) {
      throw problem('Different session returned by server');
    }
    if (tool !== 'agent') {
      const stream = await api.subscribe();
      consume(stream, handle).catch(onFailure);
    }
  } catch (error) {
    await close();
    throw error;
  }
  return {
    sessionId,
    close,
    async send(content, { mode = 'prompt', attachments } = {}) {
      if (!v2 && pending) {
        throw problem(
          'Wait for completion before starting the next prompt',
          'unsupported'
        );
      }
      const body = prompt(content, attachments, model, v2);
      if (connector === 'http-async') {
        turn = asyncTurn();
      }
      if (v2) {
        body.delivery = mode === 'steer' ? 'steer' : 'queue';
        body.id = `msg_${randomUUID().replaceAll('-', '')}`;
        if (mode !== 'steer') {
          outstanding.add(body.id);
        }
      }
      if (mode !== 'steer') {
        pending++;
      }
      const response = Promise.resolve(api.send(sessionId, body));
      if (synchronous) {
        response
          .then((native) => {
            pending--;
            if (!closed) {
              syncResult(native, emit, sessionId);
            }
          })
          .catch(onFailure);
        return { status: 'unconfirmed', sessionId };
      }
      const ack = await response.catch((error) => {
        onFailure(error);
        throw error;
      });
      return {
        status: mode === 'queue' ? 'queued' : 'accepted',
        sessionId,
        requestId: ack?.id ?? body.id,
      };
    },
    interrupt: () => api.interrupt(sessionId),
    async reply(requestId, response) {
      const kind = requests.get(requestId);
      if (!kind) {
        throw problem('Unknown permission or question ID');
      }
      const result = await api.reply(
        sessionId,
        requestId,
        ...requestReply(kind, response, v2)
      );
      requests.delete(requestId);
      return result;
    },
  };
}

function sessionClassifier() {
  // V1 deltas name the part but omit its type.
  const reasoningParts = new Set();
  return (native, data) => {
    const kind = native.type;
    if (kind === 'message.part.updated' && data.part?.type === 'reasoning') {
      if (data.part.id) {
        reasoningParts.add(data.part.id);
      }
      if (data.delta) {
        return { type: 'reasoning', text: data.delta, delta: true };
      }
    } else if (kind === 'message.part.removed') {
      reasoningParts.delete(data.partID);
    } else if (kind === 'session.idle') {
      reasoningParts.clear();
    }
    if (kind === 'session.reasoning.ended') {
      return { type: 'reasoning', text: data.text };
    }
    if (
      kind === 'session.reasoning.delta' ||
      (kind === 'message.part.delta' && reasoningParts.has(data.partID))
    ) {
      return { type: 'reasoning', text: data.delta, delta: true };
    }
    return classify(native, data);
  };
}

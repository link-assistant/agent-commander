import { randomUUID } from 'node:crypto';
import { client, events, problem } from './http-client.mjs';

function validate(frame, id) {
  if (frame?.jsonrpc !== '2.0' || frame.id !== id) {
    throw problem('Unexpected A2A response ID or JSON-RPC version');
  }
  if (frame.error) {
    throw problem(`A2A ${frame.error.code}: ${frame.error.message}`);
  }
  if (!frame.result?.kind) {
    throw problem('Missing A2A result');
  }
  return frame.result;
}

function messageParts(result) {
  return (
    result.parts ??
    result.status?.message?.parts ??
    result.artifact?.parts ??
    []
  );
}

function classify(result, requests) {
  const parts = messageParts(result);
  const text = parts
    .filter((p) => p.kind === 'text')
    .map((p) => p.text)
    .join('');
  for (const { data } of parts) {
    if (data?.status === 'awaiting_approval' && data.request?.callId) {
      requests.add(data.request.callId);
    }
  }
  if (result.status?.state === 'failed') {
    return { type: 'error', message: text || 'A2A task failed' };
  }
  if (text) {
    return { type: result.kind === 'message' ? 'result' : 'partial', text };
  }
  return { type: parts.some((p) => p.kind === 'data') ? 'tool' : 'native' };
}

function confirmation(id, response) {
  const outcome = new Map([
    ['once', 'proceed_once'],
    ['always', 'proceed_always'],
    ['reject', 'cancel'],
  ]).get(response);
  if (!outcome) {
    throw problem('Use once, always or reject');
  }
  return [{ kind: 'data', data: { callId: id, outcome } }];
}

function awaitsNextPrompt(result, requests) {
  return (
    result.final &&
    result.metadata?.coderAgent?.kind === 'state-change' &&
    !result.status.message &&
    !requests.size
  );
}

// Only the explicitly configured origin is used. Never forward credentials
// to a different address from the agent card.
export function openA2a(options, emit, fail) {
  const http = client(options);
  let sessionId = options.resume,
    taskId = options.taskId;
  const requests = new Set();
  function handle(native, id) {
    const result = validate(native, id);
    sessionId = result.contextId ?? sessionId;
    taskId = result.taskId ?? (result.kind === 'task' ? result.id : taskId);
    const event = { sessionId, native, turnId: taskId, requestId: id };
    emit({ ...event, ...classify(result, requests) });
    const state = result.status?.state;
    if (result.metadata?.usageMetadata) {
      emit({ ...event, type: 'usage', usage: result.metadata.usageMetadata });
    }
    if (state === 'input-required') {
      // Gemini keeps its task open between turns. A bare final state change
      // invites another prompt, unless a preceding tool update needs a vote.
      if (awaitsNextPrompt(result, requests)) {
        emit({ ...event, type: 'complete', status: 'completed' });
        return true;
      }
      if (!requests.size) {
        requests.add(taskId);
      }
      for (const requestId of requests) {
        emit({ ...event, type: 'request', requestId });
      }
      return true;
    }
    if (
      result.kind === 'message' ||
      ['canceled', 'completed', 'failed', 'rejected', 'auth-required'].includes(
        state
      )
    ) {
      taskId = undefined;
      requests.clear();
      emit({ ...event, type: 'complete', status: state ?? 'completed' });
      return true;
    }
    return false;
  }
  async function listen(nativeStream, id) {
    for await (const native of nativeStream) {
      if (handle(native, id)) {
        return;
      }
    }
    throw problem('A2A stream ended before task completion', 'unreachable');
  }
  async function send(parts) {
    const id = randomUUID();
    const message = {
      kind: 'message',
      messageId: id,
      role: 'user',
      contextId: sessionId,
      taskId,
      parts,
    };
    const response = await http.request(
      '',
      { jsonrpc: '2.0', id, method: 'message/stream', params: { message } },
      true
    );
    if (response.headers.get('content-type')?.includes('application/json')) {
      if (!handle(await response.json(), id)) {
        throw problem('Expected streaming A2A task');
      }
    } else {
      listen(events(response), id).catch((error) => {
        if (!http.signal.aborted) {
          fail(error);
        }
      });
    }
    return { status: 'unconfirmed', requestId: id, sessionId };
  }
  return {
    sessionId,
    close: http.close,
    send: (content) =>
      send(
        typeof content === 'string'
          ? [{ kind: 'text', text: content }]
          : content
      ),
    async interrupt() {
      if (!taskId) {
        throw problem('A2A task ID not yet received', 'unsupported');
      }
      const id = randomUUID();
      return validate(
        await http.json('', {
          jsonrpc: '2.0',
          id,
          method: 'tasks/cancel',
          params: { id: taskId },
        }),
        id
      );
    },
    reply(requestId, response) {
      if (!requests.has(requestId)) {
        throw problem('Unknown A2A request ID');
      }
      const parts =
        requestId === taskId
          ? [{ kind: 'text', text: response }]
          : confirmation(requestId, response);
      requests.delete(requestId);
      return send(parts);
    },
  };
}

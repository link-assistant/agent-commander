import { withReasoning } from './reasoning.mjs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { problem } from './http-client.mjs';

function classify(native, pending) {
  if (native.type === 'result') {
    return {
      type: 'complete',
      status: native.is_error ? 'failed' : 'completed',
      queued: pending,
      usage: native.usage,
      text: native.result,
    };
  }
  if (native.type === 'stream_event') {
    return { type: 'partial', text: native.event?.delta?.text };
  }
  if (native.type === 'system' && native.subtype === 'init') {
    return { type: 'session' };
  }
  const block = native.message?.content?.find?.((b) =>
    ['tool_use', 'tool_result', 'text'].includes(b?.type)
  );
  if (['tool_use', 'tool_result'].includes(block?.type)) {
    return { type: 'tool' };
  }
  if (block?.type === 'text') {
    return { type: 'result', text: block.text };
  }
  return { type: 'native' };
}

function approvals(emit) {
  const waiting = new Map();
  function reply(id, response) {
    const settle = waiting.get(id);
    if (!settle) {
      throw problem('Unknown SDK permission request ID');
    }
    if (
      !['reject', 'once', 'allow', 'deny'].includes(
        response?.behavior ?? response
      )
    ) {
      throw problem('Use once, reject or an SDK permission decision');
    }
    settle(response);
    waiting.delete(id);
    return { status: 'delivered', requestId: id };
  }
  function canUseTool(toolName, input, context = {}) {
    const requestId = context.toolUseID ?? randomUUID();
    return new Promise((resolve) => {
      const abort = () => {
        waiting.delete(requestId);
        resolve({ behavior: 'deny', message: 'Permission denied' });
      };
      if (context.signal?.aborted) {
        abort();
        return;
      }
      context.signal?.addEventListener('abort', abort, { once: true });
      waiting.set(requestId, (response) => {
        context.signal?.removeEventListener('abort', abort);
        if (['once', 'allow'].includes(response?.behavior ?? response)) {
          resolve({
            behavior: 'allow',
            updatedInput: response.updatedInput ?? input,
          });
        } else {
          abort();
        }
      });
      emit({ type: 'request', requestId, native: { toolName, input } });
    });
  }
  function denyAll() {
    for (const id of waiting.keys()) {
      reply(id, 'reject');
    }
  }
  return { canUseTool, reply, denyAll };
}

function queryOptions(options, canUseTool, abortController) {
  const {
    tool,
    workingDirectory: cwd,
    executable,
    model,
    env,
    resume,
    systemPrompt,
  } = options;
  const path =
    tool === 'claude' ? 'pathToClaudeCodeExecutable' : 'pathToQwenExecutable';
  return {
    cwd,
    model,
    env,
    resume,
    systemPrompt,
    canUseTool,
    abortController,
    ...(executable === tool ? {} : { [path]: executable }),
    permissionMode: options.readOnly || options.planOnly ? 'plan' : 'default',
    includePartialMessages: true,
  };
}

export function openQuery(options, emit, fail, sdk) {
  const input = new PassThrough({ objectMode: true });
  const abort = new AbortController();
  const { canUseTool, reply, denyAll } = approvals(emit);
  let sessionId = options.resume;
  const stream = sdk.query({
    prompt: input,
    options: queryOptions(options, canUseTool, abort),
  });
  let pending = 0;
  async function listen() {
    for await (const native of stream) {
      sessionId = native.session_id ?? sessionId;
      if (native.type === 'result') {
        pending = Math.max(0, pending - 1);
        if (native.is_error) {
          emit({
            type: 'error',
            native,
            sessionId,
            message: native.result ?? native.subtype,
          });
        }
        if (native.usage) {
          emit({ type: 'usage', native, sessionId, usage: native.usage });
        }
      }
      emit({
        sessionId,
        native,
        ...withReasoning(native, classify(native, pending)),
      });
    }
    if (pending || !input.writableEnded) {
      throw problem('SDK stream ended before endInput', 'unreachable');
    }
  }
  listen().catch((error) => {
    if (!abort.signal.aborted) {
      fail(error);
    }
  });
  return {
    reply,
    sessionId,
    async send(content, { mode } = {}) {
      pending++;
      const frame = {
        type: 'user',
        session_id: sessionId ?? '',
        parent_tool_use_id: null,
        message: { role: 'user', content },
      };
      if (!input.write(frame)) {
        await once(input, 'drain', { signal: abort.signal });
      }
      return { status: mode === 'queue' ? 'queued' : 'unconfirmed', sessionId };
    },
    interrupt: () => stream.interrupt(),
    endInput() {
      input.end();
    },
    async close() {
      denyAll();
      abort.abort();
      input.end();
      await stream.close?.();
    },
  };
}

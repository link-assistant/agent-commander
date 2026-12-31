import { withReasoning } from './reasoning.mjs';
import { rpcError, serverRequests, unsupported } from './rpc-client.mjs';

const dialogs = new Set(['confirm', 'select', 'input', 'editor']);
const commands = { prompt: 'prompt', steer: 'steer', queue: 'follow_up' };

function piEvent(native) {
  if (
    native.type === 'message_update' &&
    native.assistantMessageEvent?.type === 'text_delta'
  ) {
    return { type: 'partial', text: native.assistantMessageEvent.delta };
  }
  if (native.type.startsWith('tool_execution_')) {
    return { type: 'tool' };
  }
  if (native.type === 'agent_start') {
    return { type: 'turn' };
  }
  if (native.type === 'message_end' && native.message?.role === 'assistant') {
    const text = native.message.content
      ?.filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('');
    return native.message.errorMessage
      ? { type: 'error', error: native.message.errorMessage }
      : { type: 'result', text };
  }
  return { type: 'native' };
}

function piImages(attachments) {
  if (!attachments) {
    return undefined;
  }
  const blocks = [attachments].flat();
  if (blocks.some((b) => b.type !== 'image' || !b.data || !b.mimeType)) {
    unsupported(
      'Pi RPC attachments require native {type:"image", data, mimeType} blocks'
    );
  }
  return blocks;
}

export async function pi({ peer, emit }) {
  const requests = serverRequests(peer, emit, () => ({ cancelled: true }));
  let active = false;
  let failure;
  peer.listen((native) => {
    if (native.type === 'extension_ui_request' && dialogs.has(native.method)) {
      requests.request(native);
      return;
    }
    if (native.type === 'message_end' && native.message?.role === 'assistant') {
      failure = native.message.errorMessage;
      if (native.message.usage) {
        emit({ type: 'usage', native, usage: native.message.usage });
      }
    }
    // agent_end is *not* terminal. Retry, compaction or a queued follow-up
    // can start another low-level run before this session settles.
    if (native.type === 'agent_settled') {
      active = false;
      const status = native.aborted
        ? 'interrupted'
        : failure
          ? 'failed'
          : 'completed';
      emit({ type: 'complete', status, native, error: failure });
      return;
    }
    emit({ ...withReasoning(native, piEvent(native)), native });
  });

  const { result, native } = await peer.submit('get_state');
  const sessionId = result?.sessionId;
  if (!sessionId) {
    throw rpcError('Pi get_state missing session ID');
  }
  active = Boolean(result.isStreaming);
  emit({ type: 'session', sessionId, native });
  return {
    sessionId,
    reply: requests.reply,
    async send(content, { mode = 'prompt', attachments } = {}) {
      if (typeof content !== 'string') {
        unsupported('Pi RPC expects text with optional images');
      }
      if ((mode === 'prompt') === active) {
        unsupported(
          active
            ? 'Use queue or steer during a Pi run'
            : 'No active Pi run. Use prompt.'
        );
      }
      const images = piImages(attachments);
      if (mode === 'prompt') {
        failure = undefined;
        active = true;
      }
      try {
        const ack = await peer.submit(commands[mode], {
          message: content,
          images,
        });
        const disposition = ack.result?.disposition;
        if (disposition === 'handled' && mode === 'prompt') {
          active = false;
          emit({ type: 'complete', status: 'handled', native: ack.native });
        }
        return {
          requestId: ack.requestId,
          status: disposition === 'queued' ? 'queued' : 'accepted',
          disposition,
        };
      } catch (error) {
        if (mode === 'prompt') {
          active = false;
        }
        throw error;
      }
    },
    async interrupt() {
      const { requestId } = await peer.submit('abort');
      return { status: 'accepted', requestId };
    },
  };
}

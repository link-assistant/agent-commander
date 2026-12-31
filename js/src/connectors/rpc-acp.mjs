import { rpcError, serverRequests, unsupported } from './rpc-client.mjs';

function acpEvent(update) {
  switch (update?.sessionUpdate) {
    case 'agent_thought_chunk':
      return { type: 'reasoning', text: update.content?.text, delta: true };
    case 'agent_message_chunk':
      return { type: 'partial', text: update.content?.text };
    case 'tool_call':
    case 'tool_call_update':
      return { type: 'tool' };
    case 'usage_update':
      return { type: 'usage', usage: update };
    default:
      return { type: 'native' };
  }
}

function blocks(content, attachments, promptCapabilities = {}) {
  const prompt = Array.isArray(content)
    ? [...content]
    : [{ type: 'text', text: content }];
  if (attachments) {
    prompt.push(...[attachments].flat());
  }
  for (const block of prompt) {
    const { type } = block;
    if (type === 'text' || type === 'resource_link') {
      continue;
    }
    if (
      !['audio', 'image', 'resource'].includes(type) ||
      !promptCapabilities[type === 'resource' ? 'embeddedContext' : type]
    ) {
      unsupported(
        `Unsupported ACP input block: ${type ?? 'provide a native content object'}`
      );
    }
  }
  return prompt;
}

function setupMethod(resume, supported) {
  if (!resume) {
    return 'session/new';
  }
  if (supported.sessionCapabilities?.resume) {
    return 'session/resume';
  }
  if (supported.loadSession) {
    return 'session/load';
  }
  unsupported(
    'ACP server does not advertise resume or loadSession. Open a new session.'
  );
}

function deny({ method }) {
  if (method === 'session/request_permission') {
    return { outcome: { outcome: 'cancelled' } };
  }
  return { error: { code: -32601, message: 'Unsupported ACP request' } };
}

async function selectModel(peer, sessionId, result, model) {
  if (model) {
    const option = result?.configOptions?.find((o) => o.category === 'model');
    if (option) {
      await peer.submit('session/set_config_option', {
        sessionId,
        configId: option.id,
        value: model,
      });
    } else if (
      result?.models?.availableModels?.some((m) => m.modelId === model)
    ) {
      await peer.submit('session/set_model', {
        sessionId,
        modelId: model,
      });
    } else {
      unsupported('No matching ACP model advertised for this session');
    }
  }
}

export async function acp({ peer, emit, options, capabilities }) {
  let sessionId = options.resume;
  const requests = serverRequests(peer, emit, deny);
  peer.listen((native) => {
    if (
      sessionId &&
      native.params?.sessionId &&
      native.params.sessionId !== sessionId
    ) {
      return;
    }
    if (native.id !== undefined) {
      requests.request(native);
      return;
    }
    emit({
      ...acpEvent(native.params?.update),
      sessionId: native.params?.sessionId,
      native,
    });
  });
  const hello = await peer.submit('initialize', {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: 'agent-commander', version: '1.0.0' },
  });
  if (hello.result?.protocolVersion !== 1) {
    unsupported('Expected ACP protocol version 1');
  }
  const supported = hello.result.agentCapabilities ?? {};
  const method = setupMethod(sessionId, supported);
  const { result, native } = await peer.submit(method, {
    cwd: options.workingDirectory,
    sessionId,
    mcpServers: [],
  });
  sessionId ??= result?.sessionId;
  if (!sessionId || (result?.sessionId && result.sessionId !== sessionId)) {
    throw rpcError('ACP session setup returned an unexpected session ID');
  }
  await selectModel(peer, sessionId, result, options.model);
  emit({ type: 'session', sessionId, native });
  let active = false;

  function complete(response) {
    active = false;
    const { result: turn, native: frame, requestId } = response;
    if (!turn?.stopReason) {
      throw rpcError('ACP session/prompt missing stopReason');
    }
    if (turn.usage) {
      emit({ type: 'usage', usage: turn.usage, native: frame });
    }
    const status =
      turn.stopReason === 'cancelled' ? 'interrupted' : turn.stopReason;
    emit({ type: 'complete', requestId, sessionId, status, native: frame });
  }

  return {
    sessionId,
    server: hello.result.agentInfo,
    capabilities:
      supported.loadSession || supported.sessionCapabilities?.resume
        ? capabilities
        : capabilities.filter((c) => c !== 'resume'),
    reply: requests.reply,
    send(content, { attachments } = {}) {
      if (active) {
        unsupported('ACP expects one prompt at a time');
      }
      const prompt = blocks(content, attachments, supported.promptCapabilities);
      active = true;
      return peer.submit('session/prompt', { sessionId, prompt }, complete);
    },
    async interrupt() {
      await peer.write({ method: 'session/cancel', params: { sessionId } });
      await requests.rejectAll();
      return { status: 'unconfirmed' };
    },
  };
}

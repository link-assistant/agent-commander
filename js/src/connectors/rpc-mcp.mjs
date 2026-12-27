// Only advertised agent messaging tools are callable. Other MCP tools are
// never inferred to be a prompt channel from their name or description.
import { rpcError, serverRequests, unsupported } from './rpc-client.mjs';

async function discover(peer) {
  const hello = await peer.submit('initialize', {
    protocolVersion: '2025-06-18',
    clientInfo: { name: 'agent-commander', version: '1.0.0' },
    capabilities: { elicitation: {} },
  });
  if (!hello.result?.capabilities?.tools) {
    unsupported('Missing MCP tools capability');
  }
  await peer.write({ method: 'notifications/initialized' });
  const tools = new Set();
  const seen = new Set();
  let cursor;
  do {
    if (seen.has(cursor)) {
      throw rpcError('Repeated MCP pagination cursor');
    }
    seen.add(cursor);
    const { result } = await peer.submit('tools/list', { cursor });
    for (const { name } of result.tools) {
      tools.add(name);
    }
    cursor = result.nextCursor;
  } while (cursor);
  return { tools, server: hello.result.serverInfo };
}

function call(options, sessionId, prompt) {
  if (options.tool === 'claude') {
    return sessionId
      ? {
          name: 'SendMessage',
          arguments: { to: sessionId, message: prompt },
        }
      : {
          name: 'Agent',
          arguments: {
            description: 'Handle the requested task',
            prompt,
            model: options.model,
          },
        };
  }
  return sessionId
    ? {
        name: 'codex-reply',
        arguments: { prompt, threadId: sessionId },
      }
    : {
        name: 'codex',
        arguments: {
          prompt,
          cwd: options.workingDirectory,
          model: options.model,
          sandbox: options.readOnly ? 'read-only' : options.sandboxMode,
          'approval-policy': options.readOnly ? 'never' : undefined,
        },
      };
}

function claudeResult(text, recipient) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw rpcError('Expected JSON from Claude MCP Agent or SendMessage');
  }
  if (recipient) {
    // SendMessage acknowledges routing. Its reply need not include the
    // recipient's eventual report, even when resuming a local subagent.
    return { status: data.success ? 'accepted' : 'failed', text: data.message };
  }
  if (!data.agentId) {
    throw rpcError('Missing Claude MCP agent ID');
  }
  return {
    status: data.status,
    sessionId: data.agentId,
    usage: data.usage,
    text: data.content?.map((block) => block.text).join(''),
  };
}

function parseOutput(tool, output, sessionId) {
  const text = output.content?.[0]?.text;
  if (output.isError) {
    return { status: 'failed', text };
  }
  if (tool === 'claude') {
    return claudeResult(text, sessionId);
  }
  const thread = output.structuredContent;
  if (!thread?.threadId || (sessionId && sessionId !== thread.threadId)) {
    throw rpcError('Missing or unexpected Codex MCP thread ID');
  }
  return {
    status: 'completed',
    sessionId: thread.threadId,
    text: thread.content ?? text,
  };
}

export async function mcp({ peer, options, emit, fail, capabilities }) {
  const requests = serverRequests(peer, emit, () => ({ action: 'decline' }));
  let sessionId = options.resume ?? options.recipient;
  let active = false;
  peer.listen((native) => {
    if (native.id !== undefined) {
      if (native.method === 'ping') {
        peer.write({ id: native.id, result: {} }).catch(fail);
      } else {
        requests.request(native);
      }
      return;
    }
    emit({ type: 'native', native });
  });
  const { tools, server } = await discover(peer);
  const initial = call(options, sessionId, '').name;
  if (!tools.has(initial)) {
    unsupported(`This MCP server does not offer ${initial}`);
  }
  const follow = options.tool === 'claude' ? 'SendMessage' : 'codex-reply';

  function complete({ native, requestId, result }) {
    active = false;
    const output = parseOutput(options.tool, result, sessionId);
    const { status, text, usage } = output;
    if (!sessionId && output.sessionId) {
      sessionId = output.sessionId;
      emit({ type: 'session', native, sessionId });
    }
    if (usage) {
      emit({ type: 'usage', usage, native });
    }
    emit({ type: status === 'failed' ? 'error' : 'result', text, native });
    emit({ type: 'complete', status, native, requestId, sessionId });
  }

  return {
    sessionId,
    server,
    capabilities: tools.has(follow)
      ? capabilities
      : capabilities.filter((c) => !['successive', 'resume'].includes(c)),
    reply: requests.reply,
    send(prompt) {
      if (active || typeof prompt !== 'string') {
        unsupported('MCP takes one text prompt at a time');
      }
      active = true;
      return peer.submit(
        'tools/call',
        call(options, sessionId, prompt),
        complete
      );
    },
  };
}

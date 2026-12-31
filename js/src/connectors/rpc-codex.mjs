// Public App Server v2. Queue is an experimental, server-side operation.
// A failed or ambiguous request is never replayed as a new turn.
import { itemReasoning } from '../reasoning.mjs';
import { randomUUID } from 'node:crypto';
import { openProcess } from './native-process.mjs';
import {
  guardOptions,
  rpcError,
  serverRequests,
  unsupported,
} from './rpc-client.mjs';

function deny({ method }) {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { decision: 'decline' };
    case 'item/permissions/requestApproval':
      return { permissions: {}, scope: 'turn' };
    case 'item/tool/requestUserInput':
      return { answers: {} };
    case 'mcpServer/elicitation/request':
      return { action: 'decline' };
    case 'execCommandApproval':
    case 'applyPatchApproval':
      return { decision: 'abort' };
    default:
      return { error: { code: -32601, message: 'Client request declined' } };
  }
}

function translate({ method, params }) {
  switch (method) {
    case 'turn/started':
      return { type: 'turn' };
    case 'turn/completed':
      return {
        type: 'complete',
        status: params.turn.status,
        error: params.turn.error,
      };
    case 'item/reasoning/summaryTextDelta':
    case 'item/reasoning/textDelta':
      return { type: 'reasoning', text: params.delta, delta: true };
    case 'item/agentMessage/delta':
      return { type: 'partial', text: params.delta };
    case 'thread/tokenUsage/updated':
      return { type: 'usage', usage: params.tokenUsage };
    case 'item/started':
    case 'item/completed':
      if (method === 'item/completed' && params.item.type === 'reasoning') {
        return {
          type: 'reasoning',
          text: itemReasoning(params.item).join('\n'),
        };
      }
      if (params.item.type === 'agentMessage') {
        return method === 'item/completed'
          ? { type: 'result', text: params.item.text }
          : { type: 'native' };
      }
      return /ToolCall|commandExecution|fileChange|webSearch/.test(
        params.item.type
      )
        ? { type: 'tool' }
        : { type: 'native' };
    case 'error':
      return { type: 'error', error: params.error };
    default:
      return { type: 'native' };
  }
}

function notify(state, emit, native) {
  const { method, params = {} } = native;
  const turnId = params.turn?.id ?? params.turnId;
  // A shared server can stream another client's turn. Identify our own
  // turn from the response even if a notification arrives before it.
  if (turnId && state.starting) {
    if (state.starting.length >= 128) {
      throw rpcError('Too many notifications before turn/start response');
    }
    state.starting.push(native);
    return;
  }
  if (method === 'turn/started' && !state.active) {
    state.active = turnId;
  }
  if (
    (turnId && turnId !== state.active) ||
    (method === 'turn/completed' && !turnId)
  ) {
    emit({ type: 'native', native });
    return;
  }
  if (method === 'turn/completed') {
    state.active = null;
  }
  emit({ ...translate(native), sessionId: params.threadId, turnId, native });
}

function listenCodex(peer, state, emit, requests) {
  peer.listen((native) => {
    const { id, method, params = {} } = native;
    if (
      params.threadId &&
      state.sessionId &&
      params.threadId !== state.sessionId
    ) {
      return;
    }
    if (id !== undefined) {
      requests.request(native);
      return;
    }
    if (method === 'serverRequest/resolved') {
      requests.forget(params.requestId);
    }
    notify(state, emit, native);
  });
}

const sandboxTypes = new Map([
  ['read-only', 'readOnly'],
  ['workspace-write', 'workspaceWrite'],
  ['danger-full-access', 'dangerFullAccess'],
]);

export function threadOptions(options) {
  guardOptions(options, ['planOnly']);
  const { readOnly, sandboxMode, approveEach } = options;
  const sandbox = readOnly ? 'read-only' : sandboxMode;
  if (sandbox && !sandboxTypes.has(sandbox)) {
    unsupported('Invalid Codex sandbox mode');
  }
  if (readOnly && (approveEach || (sandboxMode && sandboxMode !== sandbox))) {
    unsupported('readOnly cannot allow approval escalation or another sandbox');
  }
  return {
    threadId: options.resume,
    model: options.model,
    cwd: options.workingDirectory,
    sandbox,
    approvalPolicy: approveEach ? 'untrusted' : readOnly ? 'never' : undefined,
    approvalsReviewer: approveEach ? 'user' : undefined,
  };
}

function checkThread(params, result) {
  if (
    !result?.thread?.id ||
    (params.threadId && result.thread.id !== params.threadId)
  ) {
    throw rpcError('Codex returned an unexpected thread ID');
  }
  if (
    params.sandbox &&
    result.sandbox?.type !== sandboxTypes.get(params.sandbox)
  ) {
    unsupported('Codex did not confirm the requested sandbox');
  }
  if (
    params.approvalPolicy &&
    result.approvalPolicy !== params.approvalPolicy
  ) {
    unsupported('Codex did not confirm the requested approval policy');
  }
  if (
    params.approvalsReviewer &&
    result.approvalsReviewer !== params.approvalsReviewer
  ) {
    unsupported('Codex did not confirm manual approval routing');
  }
}

async function negotiateQueue(peer, threadId) {
  try {
    await peer.submit('thread/queue/list', { threadId, limit: 1 });
    return true;
  } catch (error) {
    if (
      error.code === 'unsupported' ||
      /experimental|not supported|unknown method/i.test(error.message)
    ) {
      return false;
    }
    throw error;
  }
}

function inputBlocks(content, attachments = []) {
  const input = Array.isArray(content)
    ? [...content]
    : [{ type: 'text', text: content }];
  for (const image of [attachments].flat()) {
    input.push(
      typeof image === 'string' ? { type: 'localImage', path: image } : image
    );
  }
  return input;
}

function requireTurn(state, turnId = state.active) {
  if (!turnId || turnId !== state.active) {
    throw rpcError('No matching active turn');
  }
  return turnId;
}

async function startTurn(peer, state, emit, params) {
  if (state.starting || state.active) {
    unsupported('A turn is in progress. Use queue or steer explicitly.');
  }
  state.starting = [];
  try {
    const { requestId, result } = await peer.submit('turn/start', params);
    const turnId = result?.turn?.id;
    if (!turnId) {
      throw rpcError('Codex turn/start response missing turn ID');
    }
    state.active = turnId;
    const early = state.starting;
    state.starting = null;
    for (const native of early) {
      notify(state, emit, native);
    }
    return { status: 'accepted', requestId, turnId };
  } finally {
    state.starting = null;
  }
}

export async function codex({ peer, options, emit, capabilities }) {
  const params = threadOptions(options);
  const state = { sessionId: options.resume };
  const requests = serverRequests(peer, emit, deny);
  listenCodex(peer, state, emit, requests);
  const hello = await peer.submit('initialize', {
    clientInfo: { name: 'agent_commander', version: '1.0.0' },
    capabilities: { experimentalApi: true },
  });
  await peer.write({ method: 'initialized' });
  const { result, native } = await peer.submit(
    options.resume ? 'thread/resume' : 'thread/start',
    params
  );
  checkThread(params, result);
  peer.attached?.(result.thread);
  const threadId = result.thread.id;
  state.sessionId = threadId;
  state.active ??= result.thread.turns?.findLast(
    (turn) => turn.status === 'inProgress'
  )?.id;
  const queue = await negotiateQueue(peer, threadId);
  emit({ type: 'session', sessionId: threadId, turnId: state.active, native });

  return {
    sessionId: threadId,
    server: hello.result?.userAgent,
    capabilities: queue
      ? capabilities
      : capabilities.filter((c) => c !== 'queue'),
    reply: requests.reply,
    async send(content, { mode = 'prompt', attachments, turnId } = {}) {
      const input = inputBlocks(content, attachments);
      if (mode === 'steer') {
        const expectedTurnId = requireTurn(state, turnId);
        const { requestId, result: ack } = await peer.submit('turn/steer', {
          threadId,
          expectedTurnId,
          input,
        });
        if (ack?.turnId !== expectedTurnId) {
          throw rpcError('Codex acknowledged a different turn ID');
        }
        return { status: 'accepted', turnId: expectedTurnId, requestId };
      }
      if (mode === 'queue') {
        if (!queue) {
          unsupported(
            'Codex server does not advertise thread/queue. Use a successive prompt.'
          );
        }
        const { requestId, result: ack } = await peer.submit(
          'thread/queue/add',
          {
            threadId,
            clientUserMessageId: randomUUID(),
            input,
          }
        );
        return {
          status: 'queued',
          requestId,
          queueId: ack?.queuedSubmission?.id,
        };
      }
      return startTurn(peer, state, emit, {
        threadId,
        input,
        effort: options.reasoningEffort,
        summary: options.reasoningSummary,
        serviceTier: options.serviceTier,
      });
    },
    async interrupt() {
      const turnId = requireTurn(state);
      const { requestId } = await peer.submit('turn/interrupt', {
        threadId,
        turnId,
      });
      return { status: 'accepted', turnId, requestId };
    },
  };
}

export function queueArgs(options) {
  guardOptions(options, [
    'readOnly',
    'approveEach',
    'planOnly',
    'sandboxMode',
    'model',
  ]);
  if (!options.resume) {
    unsupported(
      'codex queue requires resume with an existing thread ID or exact name'
    );
  }
  const args = ['queue', '--thread', options.resume];
  if (options.endpoint) {
    const endpoint = options.endpoint.startsWith('/')
      ? `unix://${options.endpoint}`
      : options.endpoint;
    if (!/^(?:wss?|unix):\/\//.test(endpoint)) {
      unsupported('codex queue requires a WebSocket or Unix endpoint');
    }
    args.push('--remote', endpoint);
    if (options.tokenEnv) {
      if (endpoint.startsWith('unix:')) {
        unsupported('codex queue accepts bearer tokens only over WebSocket');
      }
      args.push('--remote-auth-token-env', options.tokenEnv);
    }
  }
  return args;
}

export function openQueue(options, emit, fail) {
  const args = queueArgs(options);
  let process;
  let rejectPending;
  return {
    sessionId: options.resume,
    async send(content) {
      if (typeof content !== 'string') {
        unsupported('codex queue takes one text message');
      }
      if (rejectPending) {
        unsupported('Open another queue connection for a new submission');
      }
      const done = new Promise((resolve, reject) => {
        rejectPending = reject;
        openProcess(options, [...args, '--message', content], {
          onLine: (text) => emit({ type: 'native', native: text }),
          fail: reject,
          onEnd: (code, signal, stderr) => {
            if (code !== 0) {
              reject(
                rpcError(`codex queue failed (${signal || code}): ${stderr}`)
              );
              return;
            }
            resolve({ status: 'queued', sessionId: options.resume });
          },
        })
          .then((child) => {
            process = child;
          })
          .catch(reject);
      });
      try {
        const receipt = await done;
        emit({ ...receipt, type: 'complete', native: receipt });
        return receipt;
      } catch (error) {
        fail(error);
        throw error;
      }
    },
    async close() {
      rejectPending?.(rpcError('codex queue closed', 'disconnected'));
      await process?.close();
    },
  };
}

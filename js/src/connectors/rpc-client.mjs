// JSON-RPC peers can issue requests while a client request is still in flight.
// Keep the two ID spaces separate and install waiters before writing any bytes.
import { recordSocket } from '../monitor-record.mjs';
import { once } from 'node:events';
import { openProcess } from './native-process.mjs';

export function rpcError(message, code = 'protocol') {
  return Object.assign(new Error(message), { code });
}

export function unsupported(message) {
  throw rpcError(message, 'unsupported');
}

export function guardOptions(options, names) {
  const key = names.find((name) => options[name]);
  if (key) {
    unsupported(
      `${options.connector} cannot enforce ${key} for ${options.tool}`
    );
  }
}

function socketAddress({ endpoint, connector }) {
  if (connector === 'app-server-unix') {
    const path = endpoint?.replace(/^unix:\/\//, '');
    if (!path?.startsWith('/') || /[:?#%\s]/.test(path)) {
      unsupported(
        'Provide an absolute Unix socket path without URL delimiters or spaces'
      );
    }
    // Codex uses WebSocket framing even over its local control socket.
    return `ws+unix://${path}:/`;
  }
  if (!/^wss?:\/\//i.test(endpoint)) {
    unsupported('Provide a ws:// or wss:// endpoint');
  }
  return endpoint;
}

async function openSocket(options, receive, fail) {
  const { default: WebSocket } = await import('ws');
  const socket = new WebSocket(socketAddress(options), {
    headers: options.token ? { Authorization: `Bearer ${options.token}` } : {},
    perMessageDeflate: false,
    followRedirects: false,
    maxPayload: 16 * 1024 * 1024,
    handshakeTimeout: options.timeoutMs || 15000,
  });
  const abort = () => socket.terminate();
  socket.on('message', (message) => receive(message.toString()));
  socket.on('error', (error) => {
    const code = /\b40[13]\b/.test(error.message) ? 'auth' : 'unreachable';
    fail(rpcError(error.message, code));
  });
  socket.once('close', (status) => {
    options.signal?.removeEventListener('abort', abort);
    fail(rpcError(`WebSocket closed (${status})`, 'disconnected'));
  });
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) {
    abort();
    options.signal.throwIfAborted();
  }
  await once(socket, 'open');
  return {
    attached(thread) {
      const detach = recordSocket(socket._socket?._handle?.fd, thread);
      if (detach) {
        socket.once('close', detach);
      }
    },
    write: (text) =>
      new Promise((resolve, reject) => {
        socket.send(text, (error) => (error ? reject(error) : resolve()));
      }),
    close: async () => {
      if (socket.readyState !== WebSocket.CLOSED) {
        const closing = once(socket, 'close');
        socket.terminate();
        await closing;
      }
    },
  };
}

function decode(frame, pi) {
  let data;
  try {
    data = JSON.parse(frame);
  } catch {
    // JSON.parse diagnostics may include the offending bytes and secrets.
    throw rpcError('Malformed JSON in RPC frame');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw rpcError('Expected an RPC object');
  }
  if (pi && typeof data.type !== 'string') {
    throw rpcError('Missing Pi record type');
  }
  return data;
}

function responseError(error, connector) {
  const message = error.message || String(error);
  if (
    (connector === 'acp' && error.code === -32000) ||
    /auth(?:entication)?[ _-]required|\b40[13]\b|unauthorized/i.test(message)
  ) {
    return rpcError(message, 'auth');
  }
  return rpcError(message, error.code === -32601 ? 'unsupported' : 'protocol');
}

function parseResponse(native, connector) {
  const pi = connector === 'rpc';
  if (native.error) {
    throw responseError(native.error, connector);
  }
  if (pi ? native.success !== true : !Object.hasOwn(native, 'result')) {
    throw rpcError('Missing or invalid RPC result');
  }
  return {
    requestId: native.id,
    native,
    result: pi ? native.data : native.result,
  };
}

// For protocols whose prompt response is itself the terminal event (ACP,
// MCP), submit returns after the write. Clients can answer questions before
// the long-running prompt returns, including from an interactive CLI.
export async function openPeer(options, args, fail) {
  const pi = options.connector === 'rpc';
  const remote = args === null;
  const pending = new Map();
  let sequence = 0;
  let failure;
  let transport;
  let onEvent = () => {};

  function rejectAll(error) {
    failure = error;
    for (const job of pending.values()) {
      job.reject(error);
    }
    pending.clear();
  }

  function disconnect(error) {
    if (!failure) {
      rejectAll(error);
      fail(error);
    }
  }

  function receive(line) {
    if (failure) {
      return;
    }
    try {
      const frame = decode(line, pi);
      if (pi ? frame.type !== 'response' : typeof frame.method === 'string') {
        onEvent(frame);
        return;
      }
      const job = pending.get(frame.id);
      if (!job) {
        throw rpcError('Unknown RPC response id');
      }
      pending.delete(frame.id);
      try {
        job.resolve(parseResponse(frame, options.connector));
      } catch (error) {
        job.reject(error);
      }
    } catch (error) {
      disconnect(error);
    }
  }

  const abort = () => rejectAll(rpcError('RPC aborted', 'disconnected'));
  options.signal?.throwIfAborted();
  try {
    transport = remote
      ? await openSocket(options, receive, disconnect)
      : await openProcess(options, args, {
          onLine: receive,
          fail: disconnect,
          onEof: (stderr) =>
            disconnect(
              rpcError(`Unexpected RPC EOF: ${stderr}`, 'disconnected')
            ),
          onEnd: (code, signal, stderr) =>
            disconnect(
              rpcError(
                `RPC process exited (${signal || code}): ${stderr}`,
                'disconnected'
              )
            ),
        });
  } catch (error) {
    throw failure || error;
  }
  options.signal?.addEventListener('abort', abort, { once: true });

  async function write(message) {
    if (failure) {
      throw failure;
    }
    const data = JSON.stringify(pi ? message : { jsonrpc: '2.0', ...message });
    await transport.write(remote ? data : `${data}\n`);
  }

  function submit(method, params, onResponse) {
    if (failure) {
      return Promise.reject(failure);
    }
    const id = String(++sequence);
    const message = pi
      ? { id, type: method, ...params }
      : { id, method, params };
    const response = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
    });
    const written = write(message).catch((error) => {
      disconnect(error);
      throw error;
    });
    if (onResponse) {
      response.then(onResponse).catch(disconnect);
      return written.then(() => ({ status: 'unconfirmed', requestId: id }));
    }
    return Promise.all([written, response]).then(([, reply]) => reply);
  }

  async function close() {
    options.signal?.removeEventListener('abort', abort);
    rejectAll(rpcError('RPC connection closed', 'disconnected'));
    await transport.close();
  }

  return {
    submit,
    attached: transport.attached,
    write,
    close,
    listen(handler) {
      onEvent = handler;
    },
  };
}

export function serverRequests(peer, emit, deny) {
  const requests = new Map();
  return {
    request(native) {
      if (native.id === undefined || requests.has(native.id)) {
        throw rpcError('Missing or duplicate server request ID');
      }
      requests.set(native.id, native);
      emit({
        type: 'request',
        requestId: native.id,
        native,
        turnId: native.params?.turnId,
      });
    },
    forget: (id) => requests.delete(id),
    async reply(id, response) {
      const request = requests.get(id);
      if (!request) {
        throw rpcError('Unknown server request ID');
      }
      const result = response === 'reject' ? deny(request) : response;
      if (!result || typeof result !== 'object' || Array.isArray(result)) {
        throw rpcError('Supply the native response object or "reject"');
      }
      requests.delete(id);
      if (request.type === 'extension_ui_request') {
        await peer.write({ ...result, type: 'extension_ui_response', id });
      } else if (response === 'reject' && result.error) {
        await peer.write({ id, error: result.error });
      } else {
        await peer.write({ id, result });
      }
      return { status: 'unconfirmed', requestId: id };
    },
    async rejectAll() {
      for (const id of requests.keys()) {
        await this.reply(id, 'reject');
      }
    },
  };
}

/** Shared protocol primitives. Never follow redirects with a caller's credentials. */
export function problem(message, code = 'protocol') {
  return Object.assign(new Error(message), { code });
}

export function segment(id) {
  if (typeof id !== 'string' || !id || id === '.' || id === '..') {
    throw problem('Expected a nonempty session or request ID');
  }
  return encodeURIComponent(id);
}

export function ensurePolicy(
  options,
  { model = false, planning = false, approvals = false } = {}
) {
  if (
    (!planning && (options.readOnly || options.planOnly)) ||
    (!approvals && options.approveEach) ||
    options.sandbox ||
    options.sandboxMode
  ) {
    throw problem(
      `${options.tool} ${options.connector} cannot enforce this permission policy. Use a native connector.`,
      'unsupported'
    );
  }
  if (options.model && !model) {
    throw problem(
      `${options.tool} ${options.connector} does not select a model on this connection`,
      'unsupported'
    );
  }
}

export function credentials({ username, token }) {
  if (!token) {
    return {};
  }
  return {
    authorization: username
      ? `Basic ${Buffer.from(`${username}:${token}`).toString('base64')}`
      : `Bearer ${token}`,
  };
}

export function decodeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw problem('Expected a JSON response from the selected agent protocol');
  }
}

// SSE frames are delimited by blank lines, independent of UTF-8 chunk boundaries.
// Bound partial frames so a stalled or incompatible server cannot fill memory.
export async function* events(response) {
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    await response.body?.cancel();
    throw problem('Expected a text/event-stream subscription');
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  for await (const bytes of response.body) {
    const frames = (pending + decoder.decode(bytes, { stream: true })).split(
      /\r?\n\r?\n/
    );
    pending = frames.pop();
    if (pending.length > 16 * 1024 * 1024) {
      throw problem('SSE frame exceeds 16 MiB');
    }
    for (const frame of frames) {
      const lines = frame
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'));
      if (lines.length) {
        yield decodeJson(
          lines.map((line) => line.slice(5).trimStart()).join('\n')
        );
      }
    }
  }
  if (pending.trim()) {
    throw problem('Truncated SSE frame');
  }
}

export async function consume(stream, handle) {
  for await (const event of stream) {
    if (!event || typeof event.type !== 'string') {
      throw problem('Missing event type');
    }
    handle(event);
  }
  throw problem(
    'Event stream disconnected. Resume explicitly without resending the prompt.',
    'unreachable'
  );
}

async function checked(response) {
  if (response.ok) {
    return response;
  }
  const { status } = response;
  const details = (await response.text()).slice(0, 512);
  const code = [401, 403].includes(status) ? 'auth' : 'protocol';
  throw problem(`HTTP ${status}: ${details}`, code);
}

export function client(options) {
  if (!/^https?:\/\//i.test(options.endpoint)) {
    throw problem('An explicit HTTP endpoint is required', 'unsupported');
  }
  const base = String(options.endpoint).replace(/\/+$/, '');
  const controller = new AbortController();
  const signal = options.signal
    ? globalThis.AbortSignal.any([controller.signal, options.signal])
    : controller.signal;
  const headers = credentials(options);
  if (
    options.tool === 'opencode' &&
    options.serverDirectory &&
    !options.connector.endsWith('-v2')
  ) {
    headers['x-opencode-directory'] = encodeURIComponent(
      options.serverDirectory
    );
  }
  async function request(path, body, stream = false) {
    let response;
    try {
      response = await fetch(base + path, {
        signal,
        redirect: 'manual',
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          ...headers,
          accept: stream ? 'text/event-stream' : 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        // A repeatable string body may be retransmitted automatically after
        // a stale keep-alive socket fails (observed with Deno fetch). A
        // one-use stream cannot be replayed after an ambiguous disconnect.
        ...(body === undefined
          ? {}
          : {
              body: new globalThis.ReadableStream({
                start(controller) {
                  controller.enqueue(
                    new TextEncoder().encode(JSON.stringify(body))
                  );
                  controller.close();
                },
              }),
              duplex: 'half',
            }),
      });
    } catch (error) {
      if (signal.aborted) {
        throw signal.reason;
      }
      throw problem(
        `HTTP transport: ${error.cause?.message ?? error.message}`,
        'unreachable'
      );
    }
    return checked(response);
  }
  async function json(path, body) {
    const text = await (await request(path, body)).text();
    return text ? decodeJson(text) : undefined;
  }
  return { json, request, signal, close: () => controller.abort() };
}

export async function validateServer(http, options) {
  const { tool, connector, resume } = options;
  if (tool === 'qwen') {
    return checkQwen(http, resume);
  }
  if (tool === 'agent') {
    if ((await http.json('/health'))?.status !== 'ok') {
      throw problem('Expected agent /health');
    }
    return {};
  }
  if (connector === 'a2a') {
    const card = await http.json('/.well-known/agent-card.json');
    if (
      !card?.protocolVersion?.startsWith('0.3.') ||
      !card.capabilities?.streaming
    ) {
      throw problem('Expected an A2A 0.3 streaming agent card', 'unsupported');
    }
    return { version: card.version, protocolVersion: card.protocolVersion };
  }
  return checkOpenCode(http, connector);
}

async function checkOpenCode(http, connector) {
  const v2 = connector === 'http-v2';
  const info = await http
    .json(v2 ? '/api/info' : '/global/health')
    .catch((error) => {
      if (
        error.code === 'protocol' &&
        /^(HTTP 404|Expected a JSON)/.test(error.message)
      ) {
        return undefined;
      }
      throw error;
    });
  if (!(v2 ? info?.version : info?.healthy)) {
    throw problem(
      `Expected OpenCode ${v2 ? 'v2 /api/info' : 'v1 /global/health'}. Check the server version and use http-v2 for v2.`,
      'unsupported'
    );
  }
  return { version: info.version };
}

export async function probeHttp(options) {
  const http = client(options);
  try {
    return { available: true, ...(await validateServer(http, options)) };
  } finally {
    http.close();
  }
}

async function checkQwen(http, resume) {
  const caps = await http.json('/capabilities');
  const needed = [
    'session_events',
    'session_prompt',
    ...(resume
      ? ['session_resume']
      : ['session_create', 'session_scope_override']),
  ];
  for (const feature of needed) {
    if (!caps?.features?.includes(feature)) {
      throw problem(`Qwen server missing ${feature}`, 'unsupported');
    }
  }
  return { version: caps.protocolVersions?.current, features: caps.features };
}

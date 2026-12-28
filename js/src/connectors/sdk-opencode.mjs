import { credentials } from './http-client.mjs';
import { openCodeHttp, openSession } from './http-session.mjs';

// The generated v1 SDK auto-reconnects SSE. Use the same abortable,
// non-retrying subscription as HTTP so gaps are reported to the caller.
function v1(options, sdk) {
  const api = openCodeHttp(options, false);
  const client = sdk.createOpencodeClient({
    baseUrl: options.endpoint,
    headers: credentials(options),
    fetch: (request) =>
      fetch(request, {
        redirect: 'error',
        signal: options.signal,
        // A one-use body prevents automatic POST retries on a broken socket.
        ...(request.body ? { body: request.body, duplex: 'half' } : {}),
      }),
  });
  const opts = { signal: options.signal, throwOnError: true };
  const directory = options.serverDirectory;
  return {
    ...api,
    async session(sessionID) {
      const reply = sessionID
        ? await client.session.get({ sessionID, directory }, opts)
        : await client.session.create({ directory }, opts);
      return reply.data;
    },
    async send(sessionID, body) {
      return (
        await client.session.prompt({ sessionID, directory, ...body }, opts)
      ).data;
    },
  };
}

async function v2(options, sdk) {
  const host = await sdk.OpenCode.create();
  const opts = { signal: options.signal };
  return {
    session: (sessionID, settings) =>
      sessionID
        ? host.sessions.get({ sessionID }, opts)
        : host.sessions.create(settings, opts),
    subscribe: () => host.events.subscribe({}, opts),
    send: (sessionID, body) =>
      host.sessions.prompt({ sessionID, ...body }, opts),
    interrupt: (sessionID) => host.sessions.interrupt({ sessionID }, opts),
    reply(sessionID, id, kind, method, body) {
      return kind === 'form'
        ? host.sessions.form[method]({ sessionID, formID: id, ...body }, opts)
        : host.permission[method]({ sessionID, requestID: id, ...body }, opts);
    },
    close: () => host.close(),
  };
}

export async function openOpenCode(options, emit, fail, sdk) {
  const embedded = options.connector === 'sdk-v2';
  const api = embedded ? await v2(options, sdk) : v1(options, sdk);
  const serverDirectory =
    options.serverDirectory ??
    (embedded ? options.workingDirectory : undefined);
  return openSession({ ...options, serverDirectory }, emit, fail, api);
}

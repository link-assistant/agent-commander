// Bun-only example for the npm source distribution @link-assistant/agent 0.30.0.
// The CLI's --server runs an internal, short-lived server. This example
// explicitly hosts the same routes on authenticated loopback until Ctrl-C.
import { timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const token = process.env.AGENT_SERVER_TOKEN;
if (!token) {
  throw new Error('Set AGENT_SERVER_TOKEN before starting the HTTP server');
}
delete process.env.AGENT_SERVER_TOKEN;
// This example runs the source distribution in its native read-only mode.
process.env.LINK_ASSISTANT_AGENT_READ_ONLY = 'true';
const source = process.env.AGENT_SOURCE_DIR;
const modulePath = (name) =>
  source
    ? pathToFileURL(join(source, name)).href
    : `@link-assistant/agent/src/${name}`;
const { Server } = await import(modulePath('server/server.ts'));
const { Instance } = await import(modulePath('project/instance.ts'));
const { initConfig } = await import(modulePath('config/config.ts'));
initConfig([]);
const app = Server.App();
const expected = Buffer.from(`Bearer ${token}`);
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: Number(process.env.PORT || 0),
  idleTimeout: 255,
  fetch(request, listener) {
    const actual = Buffer.from(request.headers.get('authorization') || '');
    if (
      actual.length !== expected.length ||
      !timingSafeEqual(actual, expected)
    ) {
      return new Response('Unauthorized', { status: 401 });
    }
    return Instance.provide({
      directory: process.cwd(),
      fn: () => app.fetch(request, { server: listener }),
    });
  },
});
console.log(`http://127.0.0.1:${server.port}`);
async function shutdown() {
  await server.stop(true);
  await Instance.disposeAll();
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

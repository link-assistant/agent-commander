// Launch only the separately installed official HTTP server, in the disposable
// ACP fixture's home. Its startup announcement reports its ephemeral port.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

export async function launch(home, env) {
  const token = randomUUID();
  const child = spawn(
    process.execPath,
    ['--dns-result-order=ipv4first', process.env.A2A_ENTRY],
    {
      env: {
        ...env,
        CODER_AGENT_WORKSPACE_PATH: home,
        CODER_AGENT_AUTH_TOKEN: token,
      },
      cwd: home,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  const done = once(child, 'close');
  let endpoint;
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      const match = /Server started on (http:\/\/localhost:\d+)/i.exec(
        chunk.toString()
      );
      if (match) endpoint = match[1];
      if (process.env.TRACE_A2A)
        process.stderr.write(chunk.toString().replaceAll(token, '[redacted]'));
    });
  }
  async function close() {
    if (child.exitCode === null) child.kill();
    await done;
  }
  for (let i = 0; i < 200 && child.exitCode === null; i++) {
    if (endpoint)
      return { options: { connector: 'a2a', endpoint, token }, close };
    await sleep(100);
  }
  await close();
  throw new Error('Missing Gemini A2A startup announcement');
}

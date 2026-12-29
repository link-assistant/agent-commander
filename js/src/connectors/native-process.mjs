// Shared by CLI and stdio RPC drivers. Diagnostic output is never parsed as
// protocol traffic. Wait for each write callback to honor pipe backpressure.
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const frameLimit = 16 * 1024 * 1024;
const group = process.platform !== 'win32';

function terminate(child, signal) {
  try {
    if (group && child.pid) {
      process.kill(-child.pid, signal);
    } else {
      child.kill(signal);
    }
  } catch (error) {
    if (error.code !== 'ESRCH') {
      throw error;
    }
    if (child.exitCode === null && child.signalCode === null) {
      child.kill(signal);
    }
  }
}

export function lineReader(onLine) {
  let pending = '';
  return (chunk, eof = false) => {
    const lines = (pending + chunk).split('\n');
    pending = eof ? '' : lines.pop();
    if (pending.length > frameLimit) {
      throw Object.assign(
        new Error('Incomplete protocol frame exceeds 16 MiB'),
        {
          code: 'protocol',
        }
      );
    }
    for (const line of lines) {
      if (line.trim()) {
        onLine(line.replace(/\r$/, ''));
      }
    }
  };
}

export async function openProcess(options, args, handlers) {
  const { executable, workingDirectory: cwd, env, signal } = options;
  signal?.throwIfAborted();
  const child = spawn(executable, args, {
    env,
    cwd,
    shell: false,
    detached: group,
    windowsHide: true,
    stdio: 'pipe',
  });

  let closing = false;
  let closed = false;
  let stderr = '';
  const fail = (error) => {
    if (!closing) {
      handlers.fail(error);
    }
  };
  const output = handlers.onData || lineReader(handlers.onLine);
  const consume = (text, eof) => {
    if (!closing) {
      try {
        output(text, eof);
        if (eof) {
          handlers.onEof?.(stderr);
        }
      } catch (error) {
        fail(error);
      }
    }
  };
  child.stdin.on('error', fail);
  child.stderr
    .setEncoding('utf8')
    .on('error', fail)
    .on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-8192);
      if (
        options.tool === 'gemini' &&
        (options.readOnly || options.planOnly) &&
        stderr.includes('Approval mode overridden')
      ) {
        fail(Object.assign(new Error(stderr.trim()), { code: 'unsupported' }));
      }
    });
  child.stdout
    .setEncoding('utf8')
    .on('error', fail)
    .on('data', (chunk) => consume(chunk, false))
    .once('end', () => consume('', true));

  const done = new Promise((resolve) => {
    child.once('close', (code, exitSignal) => {
      closed = true;
      resolve();
      if (!closing) {
        handlers.onEnd(code, exitSignal, stderr);
      }
    });
  });
  const spawned = once(child, 'spawn');
  options.observeProcess?.(child.pid);
  await spawned;
  child.on('error', fail);

  async function close() {
    signal?.removeEventListener('abort', abort);
    if (!closing && !closed) {
      closing = true;
      child.stdin.destroy();
      terminate(child, 'SIGTERM');
      const timer = setTimeout(() => {
        terminate(child, 'SIGKILL');
        // A detached grandchild can inherit a pipe past the parent's exit.
        child.stdout.destroy();
        child.stderr.destroy();
      }, 1000);
      try {
        await done;
      } finally {
        clearTimeout(timer);
      }
    }
    await done;
  }
  const abort = () => close().catch(handlers.fail);
  if (signal?.aborted) {
    await close();
    signal.throwIfAborted();
  }
  signal?.addEventListener('abort', abort, { once: true });

  function send(method, text) {
    if (closed || closing || !child.stdin.writable) {
      throw Object.assign(new Error('Agent stdin is closed'), {
        code: 'disconnected',
      });
    }
    return new Promise((resolve, reject) => {
      child.stdin[method](text, (error) => (error ? reject(error) : resolve()));
    });
  }
  return {
    write: (text) => send('write', text),
    end: (text = '') => send('end', text),
    close,
  };
}

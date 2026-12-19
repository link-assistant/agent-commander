import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { URL, fileURLToPath } from 'node:url';
import { AgentController } from './agent-controller.mjs';

async function run(options) {
  const agent = new AgentController({
    ...options,
    json: true,
    toolOptions: {
      executable: options.executable,
      skipDefaultSafetyFlags: true,
    },
  });
  await agent.start({ attached: false });
  const result = await agent.stop();
  return {
    sessionId: result.sessionId,
    success: result.metadata.success,
    output: result.output.plain,
    events: result.output.parsed,
    usage: result.usage,
    exitCode: result.exitCode,
  };
}

async function dispatch({ op, data, format }) {
  if (op === 'run') {
    return run(data);
  }
  const codec = await import('@link-assistant/conversation/conversation');
  if (op === 'native') {
    return codec.exportJsonl(data, format);
  }
  if (op === 'decode') {
    if (format === 'lino') {
      return codec.decodeLino(data);
    }
    const yaml = await import('yaml');
    return yaml.parse(data, { maxAliasCount: 0 });
  }
  codec.validateConversation(data);
  if (format === 'lino') {
    return codec.encodeLino(data);
  }
  if (format === 'yaml') {
    const yaml = await import('yaml');
    return yaml.stringify(data, { lineWidth: 0 });
  }
  return true;
}

/**
 * Run a conversation-agent operation. Use "-" for in-memory input/output.
 * @param {string[]} args Operation and arguments, e.g. ['export','codex','-','@.lino']
 * @param {string|function():Promise<string>} [input] Native transcript, portable archive or lazy input reader
 * @returns {Promise<string>} Archive, replay, agent output or JSON receipt
 */
export async function conversation(args, input = '') {
  const script = fileURLToPath(new URL('./conversation.py', import.meta.url));
  const child = spawn('python3', ['-I', script, ...args], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exit = new Promise((resolve) => {
    child.once('error', resolve);
    child.once('close', resolve);
  });
  const lines = createInterface({ input: child.stdout });
  // An argument error can close the reader before the initial write.
  child.stdin.on('error', () => child.stdin.destroy());
  const send = (value) => child.stdin.write(`${JSON.stringify(value)}\n`);
  let result;
  try {
    for await (const line of lines) {
      const request = JSON.parse(line);
      if (request.op === 'result') {
        result = request.data;
      } else if (request.op === 'input') {
        send(typeof input === 'function' ? await input() : input);
      } else if (request.op === 'error') {
        throw new Error(request.data);
      } else {
        send(await dispatch(request));
      }
    }
  } finally {
    child.stdin.end();
    lines.close();
    await exit;
  }
  const status = await exit;
  if (status !== 0 || result === undefined) {
    throw new Error(`Conversation worker failed (${status})`);
  }
  return result;
}

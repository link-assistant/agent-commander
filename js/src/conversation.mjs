import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { URL, fileURLToPath } from 'node:url';
import { parseNotation, stringifyNotation } from './notation.mjs';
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
  if (op === 'parse') {
    return parseNotation(data);
  }
  if (op === 'stringify') {
    return stringifyNotation(data);
  }
  if (op === 'run') {
    return run(data);
  }
  const codec = await import('./vendor/conversation/src/conversation.js');
  switch (op) {
    case 'session':
      return codec.importJsonl(data, format);
    case 'store':
      return codec.importStore(data.path, format, data.session ?? '');
    case 'native':
      return format === 'session'
        ? codec.exportSession(data)
        : codec.exportJsonl(data, format);
    case 'ontology':
      return codec.ontology(data);
    case 'handoff':
      return codec.replay(data, format ?? undefined);
    case 'decode':
      return {
        lino: codec.decodeLino,
        yaml: codec.decodeYaml,
        xml: codec.decodeXml,
      }[format](data);
    case 'encode':
      return {
        lino: codec.encodeLino,
        yaml: codec.encodeYaml,
        xml: codec.encodeXml,
      }[format](data);
    default:
      return codec.validateConversation(data);
  }
}

/**
 * Run a conversation-agent operation. Use "-" for in-memory input/output.
 * @param {string[]} args Operation and arguments, e.g. ['export','codex','-','@.lino']
 * @param {string|function():Promise<string>} [input] Native transcript, portable archive or lazy input reader
 * @returns {Promise<string>} Archive, replay, agent output or LiNo receipt (--json for JSON)
 */
export async function conversation(args, input = '') {
  const script = fileURLToPath(new URL('./conversation.py', import.meta.url));
  const child = spawn(
    process.platform === 'win32' ? 'python' : 'python3',
    ['-I', script, ...args],
    {
      stdio: ['pipe', 'pipe', 'inherit'],
    }
  );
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
        try {
          send({ value: await dispatch(request) });
        } catch (error) {
          send({ error: error.message });
        }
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

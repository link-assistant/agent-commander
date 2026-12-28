import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline';
import { connectAgent } from './session.mjs';
import {
  listConnectors,
  probeConnector,
  registerConnector,
  configure,
} from './registry.mjs';
import { ConnectorError, diagnostic, redact } from './diagnostics.mjs';

const flags = {
  string: [
    'tool',
    'working-directory',
    'connector',
    'connector-config',
    'connector-module',
    'endpoint',
    'token-env',
    'username',
    'server-directory',
    'output-format',
    'model',
    'resume',
    'session-id',
    'task-id',
    'prompt',
    'prompt-file',
    'tool-executable',
    'timeout-ms',
    'input-file',
    'json-file',
    'json-fd',
    'terminal-mode',
    'daemon-port',
    'cloud-environment',
    'prompt-after',
    'project',
    'sandbox-mode',
    'mcp-tool',
    'recipient',
    'system-prompt',
  ],
  boolean: [
    'list-connectors',
    'probe-connector',
    'connector-stdio',
    'read-only',
    'standalone',
    'plan-only',
    'approve-each',
    'fork-session',
    'continue-session',
    'include-partial-messages',
    'help',
  ],
};

function parse(args) {
  const schema = {};
  for (const [type, names] of Object.entries(flags)) {
    for (const name of names) {
      schema[name] = { type };
    }
  }
  schema.attach = schema.require = { type: 'string', multiple: true };
  const { values } = parseArgs({ args, options: schema });
  const options = {};
  const names = {
    'tool-executable': 'executable',
    attach: 'attachments',
    require: 'required',
  };
  for (const [key, value] of Object.entries(values)) {
    const name =
      names[key] ??
      key.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    options[name] = ['timeoutMs', 'jsonFd'].includes(name)
      ? Number(value)
      : value;
  }
  if (options.sandboxMode === 'true') {
    options.sandboxMode = true;
  }
  return options;
}

function output(options) {
  // Avoid logging request headers or tokens echoed by an upstream error.
  return (record) => {
    const line = JSON.stringify(record, function sanitize(key, value) {
      // A short credential must never corrupt control words or protocol IDs.
      if (
        (this === record && ['type', 'status', 'id', 'code'].includes(key)) ||
        (this === record.event && ['type', 'status'].includes(key))
      ) {
        return value;
      }
      if (/^(?:authorization|token|password|secret|api[_-]?key)$/i.test(key)) {
        return '[redacted]';
      }
      return typeof value === 'string' ? redact(value, options) : value;
    });
    if (process.stdout.writableLength > 16 * 1024 * 1024) {
      throw new ConnectorError(
        'backpressure',
        'Connector output consumer stalled'
      );
    }
    process.stdout.write(`${line}\n`);
  };
}

async function dispatch(session, frame) {
  switch (frame.op) {
    case 'prompt':
    case 'queue':
    case 'steer':
      return await session.sendMessage(frame.content, {
        mode: frame.op,
        turnId: frame.turnId,
        attachments: frame.attachments,
      });
    case 'reply':
      return await session.reply(frame.requestId, frame.response);
    case 'interrupt':
      return await session.interrupt();
    case 'endInput':
      return await session.endInput();
    case 'wait':
      return await session.waitForCompletion();
    case 'cancel':
      return await session.cancel();
    case 'detach':
      return await session.detach();
    case 'stop':
      return await session.stop();
    case 'close':
      return await session.close();
    default:
      throw new ConnectorError('protocol', 'Unknown connector operation');
  }
}

function parseControl(line) {
  try {
    const frame = JSON.parse(line);
    if (typeof frame === 'object' && frame) {
      return frame;
    }
  } catch {
    // Do not reflect malformed input (which could include credentials).
  }
  throw new ConnectorError(
    'protocol',
    'Expected a JSON object per control line'
  );
}

async function controls(session, input, write, options) {
  write({
    type: 'ready',
    protocolVersion: 1,
    info: session.info,
    sessionId: session.sessionId,
  });
  // A permission reply or interrupt may race a send awaiting acknowledgment.
  const pending = new Set();
  for await (const line of input) {
    const frame = parseControl(line);
    if (pending.size >= 64) {
      throw new ConnectorError('backpressure', 'Too many outstanding commands');
    }
    const task = dispatch(session, frame).then(
      (result) =>
        write({ type: 'response', id: frame.id, result: result ?? null }),
      (error) => {
        const { code, message } = diagnostic(error, options);
        write({ type: 'response', id: frame.id, error: { code, message } });
      }
    );
    pending.add(task);
    task.finally(() => pending.delete(task)).catch(() => {});
    if (['close', 'detach', 'cancel', 'stop'].includes(frame.op)) {
      await task;
      return;
    }
  }
  // EOF from a host dropping the bridge must not leave its child running.
  await session.close();
  await Promise.allSettled(pending);
}

async function run(options, input, write) {
  let connection;
  let stopping = false;
  const shutdown = () => {
    input?.close();
    process.stdin.pause();
    return connection?.close();
  };
  const signal = () => {
    stopping = true;
    process.exitCode = 130;
    shutdown()?.catch(() => {});
  };
  process.once('SIGINT', signal);
  process.once('SIGTERM', signal);
  try {
    connection = await connectAgent({
      ...options,
      connectorConfig: undefined,
      onEvent: (event) => write({ type: 'event', event }),
      onDisconnect(error) {
        process.exitCode = error.code === 'timeout' ? 124 : 1;
        write({ type: 'failure', code: error.code, message: error.message });
        input?.close();
      },
    });
    if (stopping) {
      return;
    }
    if (input) {
      await controls(connection, input, write, options);
      return;
    }
    const content = options.prompt ?? '';
    if (!content && !options.promptFile) {
      throw new ConnectorError(
        'config',
        'Provide --prompt, --prompt-file or --connector-stdio'
      );
    }
    const receipt = await connection.sendMessage(content, {
      attachments: options.attachments,
    });
    write({ type: 'receipt', ...receipt });
    const result = await connection.waitForCompletion();
    if (
      result.error ||
      result.exitCode ||
      [
        'failed',
        'error',
        'interrupted',
        'aborted',
        'cancelled',
        'canceled',
        'auth-required',
        'rejected',
      ].includes(result.status)
    ) {
      process.exitCode = result.exitCode || 1;
    }
  } finally {
    process.removeListener('SIGINT', signal);
    process.removeListener('SIGTERM', signal);
    await shutdown();
  }
}

async function command(inputOptions, input) {
  if (inputOptions.help) {
    console.log(
      'start-agent --tool TOOL --connector ID [--endpoint URL] [--token-env NAME] [--prompt TEXT | --connector-stdio]\n--list-connectors | --probe-connector | --connector-config FILE | --require CAPABILITY'
    );
    return;
  }
  if (inputOptions.listConnectors) {
    output({})(listConnectors(inputOptions.tool));
    return;
  }
  if (inputOptions.probeConnector) {
    const info = await probeConnector(inputOptions);
    output({})(info);
    if (!info.available) {
      process.exitCode = 1;
    }
    return;
  }
  const options = await configure(inputOptions);
  await run(options, input, output(options));
}

/** JSONL control mode also serves the Rust client. Its first frame contains
 * options so that prompts and connection details need never enter argv. */
export async function connectorMain(args) {
  let input;
  try {
    const bridge = args.length === 1 && args[0] === '--bridge';
    let options = bridge ? {} : parse(args);
    if (bridge || options.connectorStdio) {
      const lines = createInterface({
        input: process.stdin,
        crlfDelay: Infinity,
        terminal: false,
      });
      const iterator = lines[Symbol.asyncIterator]();
      input = {
        close: () => lines.close(),
        [Symbol.asyncIterator]: () => iterator,
      };
      if (bridge) {
        options = parseControl((await iterator.next()).value);
      }
    }
    // Only an explicit host flag or bridge field can load executable code.
    // Never discover adapters in an agent-controlled working directory.
    const unregister = options.connectorModule
      ? registerConnector(
          (await import(pathToFileURL(options.connectorModule).href)).default
        )
      : undefined;
    try {
      await command(options, input);
    } finally {
      unregister?.();
    }
  } catch (error) {
    const { code, message } = diagnostic(error);
    const record = { type: 'failure', code, message };
    if (input) {
      output({})(record);
    } else {
      console.error(JSON.stringify(record));
    }
    process.exitCode = code === 'timeout' ? 124 : 1;
  } finally {
    input?.close();
    process.stdin.pause();
  }
}

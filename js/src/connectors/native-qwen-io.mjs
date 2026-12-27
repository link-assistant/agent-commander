// Qwen's dual-output protocol belongs to a terminal session. Keep the TUI out
// of the JSON reader. Attach starts at EOF, never replaying old prompts.
import { constants } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openTerminal } from 'command-stream';
import { eventsFor, outputReader, protocol } from './native-events.mjs';
import { unsupported } from './native-args.mjs';

function validate(options) {
  const { connector, help, inputFile, jsonFile, jsonFd, model, resume } =
    options;
  if (connector === 'qwen-io-attach') {
    if (!inputFile || !jsonFile || [jsonFd, model, resume].some(Boolean)) {
      unsupported(
        'Attach requires inputFile and jsonFile of a running Qwen TUI; its session and model are fixed'
      );
    }
  } else {
    if (
      inputFile ||
      jsonFile ||
      !help.includes('--input-file') ||
      !help.includes(jsonFd ? '--json-fd' : '--json-file')
    ) {
      unsupported(
        'qwen-io manages fresh files and needs --input-file and --json-file or --json-fd'
      );
    }
    if (jsonFd && (jsonFd !== 3 || process.platform === 'win32')) {
      unsupported('Use jsonFd 3 on POSIX, or omit for --json-file');
    }
    if (
      [model, resume].some(
        (arg) =>
          arg !== undefined &&
          (typeof arg !== 'string' || !arg || arg.startsWith('-'))
      )
    ) {
      unsupported('Invalid Qwen model or resume ID');
    }
  }
  if (
    [
      'readOnly',
      'approveEach',
      'planOnly',
      'sandboxMode',
      'continueSession',
      'forkSession',
      'sessionId',
      'token',
      'approvalMode',
      'permissionMode',
      'standalone',
      'cloudEnvironment',
      'promptFile',
      'outputFormat',
      'includePartialMessages',
    ].some((key) => options[key])
  ) {
    unsupported(
      'Use stream-json to set Qwen launch policies or fork a session'
    );
  }
  return { available: true };
}

async function launch(options, inputFile, jsonFile) {
  const { env, executable, model, resume, jsonFd } = options;
  const args = ['--input-file', inputFile];
  if (model) {
    args.push('--model', model);
  }
  if (resume) {
    args.push('--resume', resume);
  }
  // PTYs do not pass extra descriptors. Use fixed redirection and positional
  // arguments on POSIX; no caller-controlled values enter the shell program.
  const command = jsonFd
    ? {
        file: '/bin/sh',
        args: [
          '-c',
          'out=$1; shift; exec "$@" 3>"$out"',
          'qwen-io',
          jsonFile,
          executable,
          ...args,
          '--json-fd',
          '3',
        ],
      }
    : { file: executable, args: [...args, '--json-file', jsonFile] };
  try {
    return await openTerminal({
      ...command,
      cwd: options.workingDirectory,
      env: {
        ...env,
        TERM: 'xterm-256color',
        // Qwen 0.31 relaunches the TUI with IPC on descriptor 3. Keep
        // the original process and its redirection for --json-fd.
        ...(jsonFd ? { QWEN_CODE_NO_RELAUNCH: 'true' } : {}),
      },
      recording: false,
    });
  } catch (error) {
    if (error.message.includes('PTY support is unavailable')) {
      error.code = 'dependency';
    }
    throw error;
  }
}

async function follow(file, position, consume, signal) {
  const bytes = Buffer.alloc(65536);
  const decoder = new TextDecoder();
  let offset = position;
  while (true) {
    signal.throwIfAborted();
    const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
    if (bytesRead) {
      offset += bytesRead;
      consume(decoder.decode(bytes.subarray(0, bytesRead), { stream: true }));
    } else {
      if ((await file.stat()).size < offset) {
        throw protocol('Qwen event file was truncated. Reattach explicitly.');
      }
      await delay(100, undefined, { signal });
    }
  }
}

async function connect(options, emit, fail) {
  const { workingDirectory } = options;
  const controller = new AbortController();
  const signal = globalThis.AbortSignal.any([
    options.signal,
    controller.signal,
  ]);
  const owned = options.connector === 'qwen-io';
  const dir = owned
    ? await mkdtemp(join(tmpdir(), 'qwen-io-'))
    : workingDirectory;
  const inputFile = resolve(dir, owned ? 'in.jsonl' : options.inputFile);
  const jsonFile = resolve(dir, owned ? 'out.jsonl' : options.jsonFile);
  let input, output, terminal, reader;
  let closed = false;
  const close = async () => {
    if (closed) {
      return;
    }
    closed = true;
    controller.abort();
    await terminal?.dispose();
    await reader;
    await input?.close();
    await output?.close();
    if (owned) {
      await rm(dir, { force: true, recursive: true });
    }
  };
  try {
    const extra = (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK;
    input = await open(
      inputFile,
      owned ? 'ax' : constants.O_APPEND | constants.O_WRONLY | extra,
      0o600
    );
    output = await open(
      jsonFile,
      owned ? 'wx+' : constants.O_RDONLY | extra,
      0o600
    );
    const a = await input.stat();
    const b = await output.stat();
    if (!a.isFile() || !b.isFile() || (a.dev === b.dev && a.ino === b.ino)) {
      unsupported('Use distinct regular files for Qwen input and events');
    }
    const ready = Promise.withResolvers();
    if (owned) {
      terminal = await launch(options, inputFile, jsonFile);
      terminal
        .finished()
        .then(
          () => ready.reject(protocol('Qwen TUI exited before session_start')),
          ready.reject
        );
    }
    const events = eventsFor(
      options,
      (event) => {
        if (event.native?.subtype === 'session_start') {
          ready.resolve();
        }
        if (event.native?.subtype === 'session_end') {
          fail(protocol('Qwen TUI session ended'));
        }
        emit(event);
      },
      emit
    );
    const consume = outputReader(options, 'stream-json', events, emit);
    reader = follow(output, b.size, consume, signal).catch((error) => {
      if (!signal.aborted) {
        fail(error);
      }
      if (owned) {
        ready.reject(error);
      }
    });
    if (owned) {
      await ready.promise;
      terminal.finished().then(() => {
        if (!closed) {
          fail(protocol('Qwen TUI exited'));
        }
      }, fail);
    }
    const append = async (frame) => {
      await input.appendFile(`${JSON.stringify(frame)}\n`);
      return { status: 'unconfirmed' };
    };
    return {
      send(text) {
        if (typeof text !== 'string') {
          unsupported('Qwen remote input takes text');
        }
        return append({ type: 'submit', text });
      },
      reply(requestId, response) {
        if (response?.updatedInput) {
          unsupported('Qwen file mode only relays allow or deny');
        }
        const reply = events.respond(requestId, response);
        return append({
          type: 'confirmation_response',
          request_id: requestId,
          allowed: reply.response.response.behavior === 'allow',
        });
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export const qwenIo = ['qwen-io', 'qwen-io-attach'].map((id) => ({
  id,
  tools: ['qwen'],
  protocol: 'dual-output',
  transport: 'file',
  input: 'jsonl',
  output: 'stream-json',
  ownership: id === 'qwen-io' ? 'owned' : 'shared',
  needsBinary: id === 'qwen-io',
  capabilities: [
    'prompt',
    'successive',
    'reply',
    'partial',
    ...(id === 'qwen-io' ? ['resume'] : []),
  ],
  probe: validate,
  open: connect,
}));

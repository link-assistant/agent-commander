import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { buildInterruptFrame, buildUserInputFrame } from '../live-input.mjs';
import {
  agyTools,
  allTools,
  configure,
  formats,
  launchArgs,
  streamTools,
  unsupported,
} from './native-args.mjs';
import { eventsFor, outputReader, protocol } from './native-events.mjs';
import { openProcess } from './native-process.mjs';
import { qwenIo } from './native-qwen-io.mjs';

function environment(options) {
  const { tool, env, token } = options;
  if (agyTools.includes(tool)) {
    return { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
  }
  if (tool === 'codex' && token) {
    return { ...env, AGENT_COMMANDER_CODEX_AUTH: token };
  }
  return env;
}

function exited(code, signal, stderr) {
  const detail = stderr ? `: ${stderr.trim()}` : '';
  const unreachable =
    /connection refused|failed to connect|server is not running/i.test(stderr);
  const auth =
    /invalid auth|not authenticated|please (?:log|sign) in|api key is required/i.test(
      stderr
    );
  return Object.assign(
    new Error(`Native agent exited (${signal || code})${detail}`),
    {
      code: auth ? 'auth' : unreachable ? 'unreachable' : 'disconnected',
    }
  );
}

async function oneShotText(content, options) {
  const { connector, workingDirectory, promptFile } = options;
  if (typeof content !== 'string') {
    unsupported(
      'Use a text prompt, or stream-json for Claude and Qwen content blocks'
    );
  }
  if (connector === 'file') {
    if (content || !promptFile) {
      unsupported('Use promptFile with an empty prompt for the file connector');
    }
    return await readFile(resolve(workingDirectory, promptFile), {
      encoding: 'utf8',
      signal: options.signal,
    });
  }
  return content;
}

function stdinText({ tool, connector }, text) {
  if (connector === 'json') {
    return `${JSON.stringify({ message: text })}\n`;
  }
  if (agyTools.includes(tool) || ['print', 'background'].includes(connector)) {
    return '';
  }
  return text;
}

function files(attachments) {
  if (attachments === undefined) {
    return [];
  }
  const paths = Array.isArray(attachments) ? attachments : [attachments];
  if (
    paths.some(
      (path) => typeof path !== 'string' || !path || path.startsWith('-')
    )
  ) {
    unsupported(
      'Use file paths for attachments. Prefix option-like paths with ./'
    );
  }
  return paths;
}

function openOnce(options, emit, fail) {
  const format = configure(options);
  const events = eventsFor(options, emit);
  let child;
  function onEnd(code, signal, stderr) {
    if (code !== 0) {
      fail(exited(code, signal, stderr));
      return;
    }
    const { count, sessionId, error, outcome } = events.status();
    if (format !== 'text' && !count) {
      fail(protocol('No native JSON output before EOF'));
      return;
    }
    // A zero exit from --bg acknowledges the launch only.
    emit({
      type: 'complete',
      sessionId,
      exitCode: code,
      outcome: format === 'text' ? 'unknown' : (outcome ?? 'incomplete'),
      error,
      launchOnly: options.connector === 'background',
    });
  }

  return {
    async send(content, { attachments } = {}) {
      if (child) {
        unsupported(
          'One prompt per connection; resume the session in a new connection'
        );
      }
      const text = await oneShotText(content, options);
      const args = launchArgs(options, format, text, files(attachments));
      child = await openProcess(
        { ...options, env: environment(options) },
        args,
        {
          onData: outputReader(options, format, events, emit),
          onEnd,
          fail,
        }
      );
      await child.end(stdinText(options, text));
      return { status: 'unconfirmed' };
    },
    close: () => child?.close(),
  };
}

async function openStream(options, emit, fail) {
  const { tool } = options;
  const format = configure(options);
  const waiting = [];
  let active = false;
  let ended = false;
  const events = eventsFor(options, emit, finish);
  const child = await openProcess(
    { ...options, env: environment(options) },
    launchArgs(options, format, '', []),
    {
      onData: outputReader(options, format, events, emit),
      fail,
      onEnd(code, signal, stderr) {
        if (active || !ended || code !== 0) {
          fail(exited(code, signal, stderr));
        }
      },
    }
  );

  const write = (frame) => child.write(`${JSON.stringify(frame)}\n`);

  // Keep queued turns local until the terminal event. Some agents would
  // otherwise merge the prompt into the active turn instead of queuing it.
  function finish(event) {
    if (!active) {
      return;
    }
    const queued = waiting.length;
    const next = waiting.shift();
    active = Boolean(next);
    emit({ ...event, queued });
    if (next) {
      write(next).catch(fail);
    } else if (ended) {
      child.end().catch(fail);
    }
  }

  return {
    async send(content, { mode } = {}) {
      const frame = buildUserInputFrame({ tool, content });
      if (mode === 'queue' && active) {
        waiting.push(frame);
        return { status: 'queued' };
      }
      active = true;
      await write(frame);
      return { status: 'unconfirmed' };
    },
    async interrupt() {
      const frame =
        tool === 'agent'
          ? { type: 'interrupt' }
          : buildInterruptFrame({ tool });
      await write(frame);
      return { status: 'unconfirmed', requestId: frame.request_id };
    },
    async reply(requestId, response) {
      await write(events.respond(requestId, response));
      return { status: 'unconfirmed', requestId };
    },
    endInput() {
      ended = true;
      if (!active) {
        return child.end();
      }
    },
    close: child.close,
  };
}

function features(tool, connector) {
  const list = ['prompt', 'resume'];
  if (['opencode', 'codex', 'pi'].includes(tool)) {
    list.push('attachments');
  }
  if (
    ['claude', 'gemini', 'pi', 'qwen'].includes(tool) &&
    connector !== 'background'
  ) {
    list.push('partial');
  }
  if (connector === 'stream-json') {
    list.push('successive', 'queue');
    if (['agent', 'claude', 'qwen'].includes(tool)) {
      list.push('interrupt', 'reply');
    }
    if (['claude', 'qwen'].includes(tool)) {
      list.push('structured');
    }
  }
  return list;
}

function client(id, tools, input) {
  return tools.map((tool) => ({
    id,
    tools: [tool],
    protocol: id === 'stream-json' ? id : 'cli',
    transport: 'stdio',
    input,
    output: formats({ tool, connector: id }),
    executables: { antigravity: 'agy' },
    ownership: ['attach', 'background', 'remote-agent', 'cloud'].includes(id)
      ? 'shared'
      : 'owned',
    capabilities: features(tool, id),
    probe(options) {
      if (options.required?.includes('partial')) {
        options.includePartialMessages = true;
      }
      const format = configure(options);
      const capabilities = this.capabilities.filter((capability) => {
        if (capability === 'partial') {
          if (tool === 'pi') {
            return format === 'json';
          }
          return (
            format === 'stream-json' &&
            (tool === 'gemini' ||
              options.help.includes('--include-partial-messages'))
          );
        }
        return capability !== 'reply' || format !== 'claude';
      });
      return { available: true, capabilities, output: format };
    },
    open: id === 'stream-json' ? openStream : openOnce,
  }));
}

export const adapters = [
  ...client('print', allTools, 'text'),
  ...client(
    'pipe',
    allTools.filter((tool) => !agyTools.includes(tool)),
    'text'
  ),
  ...client('file', allTools, 'file'),
  ...client('json', ['agent'], 'json'),
  ...client('stream-json', streamTools, 'stream-json'),
  ...client('attach', ['codex', 'opencode', ...agyTools], 'text'),
  ...client('background', ['claude'], 'text'),
  ...client('cloud', ['codex'], 'text'),
  ...client('remote-agent', agyTools, 'text'),
  ...qwenIo,
];

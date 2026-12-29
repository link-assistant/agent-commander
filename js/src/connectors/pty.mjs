// A terminal has no trustworthy turn boundary. Never infer delivery, approval
// or cancellation from screen text.
import { openTerminal } from 'command-stream';
import { ConnectorError } from './diagnostics.mjs';
import { buildAgentTuiLaunch } from '../tui.mjs';

function reject(message) {
  throw new ConnectorError('unsupported', message);
}

function attach(options) {
  const { tool, endpoint, resume, help } = options;
  if (endpoint) {
    return remoteAttach(options);
  }
  if (tool === 'claude' && resume && !endpoint && help.includes('attach')) {
    return ['attach', resume];
  }
  if (tool === 'qwen' && resume && !endpoint && help.includes('attach')) {
    const args = ['attach', '--session', resume];
    if (options.daemonPort) {
      args.push('--port', String(options.daemonPort));
    }
    if (options.serverDirectory) {
      args.push('--workspace', options.serverDirectory);
    }
    return args;
  }
  if (['agy', 'antigravity'].includes(tool) && help.includes('--server')) {
    return ['--server', ...(resume ? ['--conversation', resume] : [])];
  }
  reject('No such terminal attach mode. Check the endpoint or resume ID.');
}

function remoteAttach({ tool, endpoint, resume, help, tokenEnv }) {
  if (tool === 'opencode' && /^https?:/.test(endpoint)) {
    return [
      ...(help.includes('--server') ? ['--server'] : ['attach']),
      endpoint,
      ...(resume ? ['--session', resume] : []),
    ];
  }
  if (
    tool === 'codex' &&
    /^(wss?|unix):/.test(endpoint) &&
    help.includes('--remote')
  ) {
    return [
      '--remote',
      endpoint,
      ...(tokenEnv ? ['--remote-auth-token-env', tokenEnv] : []),
      ...(resume ? ['resume', resume] : []),
    ];
  }
  reject('No such terminal attach mode. Check the endpoint or resume ID.');
}

export function terminalArgs(options) {
  const {
    tool,
    help,
    model,
    terminalMode = 'interactive',
    endpoint,
    tokenEnv,
  } = options;
  if (
    [
      options.readOnly,
      options.approveEach,
      options.planOnly,
      options.sandboxMode,
    ].some(Boolean)
  ) {
    reject('Use a policy-aware headless connector for enforced permissions');
  }
  if (tokenEnv && !(tool === 'codex' && endpoint)) {
    reject('This terminal client uses its native login');
  }
  if (endpoint && options.terminalMode && terminalMode !== 'attach') {
    reject('An endpoint needs terminalMode attach');
  }
  if (endpoint || terminalMode === 'attach') {
    if (model) {
      reject('The attached session controls the model');
    }
    return attach(options);
  }
  if (model && !help.includes('--model')) {
    reject('Installed TUI lacks --model');
  }
  if (terminalMode !== 'interactive') {
    return remoteControl(options);
  }
  return interactive(options);
}

function interactive(options) {
  const { tool, resume, model } = options;
  if (['agy', 'antigravity', 'pi', 'opencode', 'agent'].includes(tool)) {
    const sessionFlag =
      { pi: '--session', opencode: '--session', agent: '--resume' }[tool] ??
      '--conversation';
    return [
      ...(model ? ['--model', model] : []),
      ...(resume ? [sessionFlag, resume] : []),
    ];
  }
  return buildAgentTuiLaunch({
    ...options,
    skipDefaultSafetyFlags: true,
    extraArgs: [],
    prefixArgs: [],
  }).args;
}

function remoteControl({ tool, terminalMode, help, model, resume }) {
  const flag = `--${terminalMode}`;
  if (
    tool === 'claude' &&
    ['cloud', 'teleport'].includes(terminalMode) &&
    help.includes(flag) &&
    !model
  ) {
    return resume ? [flag, resume] : [flag];
  }
  if (
    !['claude', 'agy', 'antigravity'].includes(tool) ||
    !['remote-control', 'hub'].includes(terminalMode) ||
    !help.includes(flag) ||
    resume ||
    model
  ) {
    reject('No matching remote-control or hub launch');
  }
  return [flag];
}

async function open(options, emit, fail) {
  const decoder = new TextDecoder();
  const terminal = await openTerminal({
    file: options.executable,
    args: terminalArgs(options),
    cwd: options.workingDirectory,
    env: { ...options.env, TERM: 'xterm-256color' },
    recording: false,
    onOutputBytes: (bytes) =>
      emit({ type: 'partial', text: decoder.decode(bytes, { stream: true }) }),
  });
  terminal
    .finished()
    .then(
      ({ exitCode, signal }) => emit({ type: 'complete', exitCode, signal }),
      fail
    );
  return {
    async send(content) {
      if (options.terminalMode === 'hub') {
        reject('Hub is a web UI. No terminal messaging is available.');
      }
      if (typeof content !== 'string') {
        reject('Use text or an explicit terminal interaction');
      }
      await terminal.send({
        text: content,
        key: 'ENTER',
        after: options.promptAfter,
      });
      return { status: 'unconfirmed' };
    },
    close: () => terminal.dispose(),
  };
}

export const adapters = [
  {
    id: 'pty',
    tools: [
      'codex',
      'qwen',
      'claude',
      'gemini',
      'pi',
      'opencode',
      'agent',
      'agy',
      'antigravity',
    ],
    executables: { antigravity: 'agy' },
    protocol: 'terminal',
    transport: 'pty',
    needsBinary: true,
    ownership: 'owned',
    input: 'keystrokes',
    output: 'terminal',
    capabilities: ['prompt', 'successive', 'resume'],
    probe(options) {
      terminalArgs(options);
      return {
        available: true,
        capabilities: options.terminalMode === 'hub' ? [] : this.capabilities,
      };
    },
    open,
  },
];

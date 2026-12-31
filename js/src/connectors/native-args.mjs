// One-shot and continuous native clients use argv arrays, never shell strings.
// The existing autonomous-launch defaults do not apply to an explicit connector.
import { codexFlags } from '../codex-flags.mjs';
export const agyTools = ['agy', 'antigravity'];
export const allTools = [
  'claude',
  'codex',
  'qwen',
  'gemini',
  'opencode',
  'agent',
  'pi',
  ...agyTools,
];
export const streamTools = ['claude', 'qwen', 'agent', ...agyTools];

export function unsupported(message) {
  throw Object.assign(new Error(message), { code: 'unsupported' });
}

export function formats({ tool, connector }) {
  if (connector === 'background') {
    return ['text'];
  }
  if (tool === 'agent') {
    return ['opencode', 'claude'];
  }
  if (connector === 'stream-json' || connector === 'qwen-io') {
    return ['stream-json'];
  }
  return ['codex', 'opencode', 'pi'].includes(tool)
    ? ['json', 'text']
    : ['stream-json', 'json', 'text'];
}

function requiredFlag(help, flag) {
  const pattern = new RegExp(`(?:^|[\\s,])${flag}(?:$|[\\s,=])`, 'm');
  if (!pattern.test(help)) {
    unsupported(`Installed CLI does not advertise ${flag}`);
  }
}

function requireStream(help, flag) {
  requiredFlag(help, flag);
  // Check only this flag's description. Some releases support JSONL
  // output but consume a single text prompt on stdin.
  const line = help
    .split('\n')
    .findIndex((row) =>
      new RegExp(`^\\s*(?:-[a-z],\\s*)?${flag}\\s`, 'u').test(row)
    );
  const description = help
    .split('\n')
    .slice(line)
    .join('\n')
    .split(/\n\s*-/u, 1)[0];
  if (!description.includes('stream-json')) {
    unsupported(`Installed CLI does not advertise ${flag} stream-json`);
  }
}

function checkFormats(options, format) {
  const { tool, connector, help, subHelp } = options;
  if (!formats(options).includes(format)) {
    unsupported(
      `${tool}/${connector} supports outputFormat ${formats(options).join(', ')}`
    );
  }
  if (connector === 'stream-json') {
    requireStream(help, '--input-format');
  }
  if (format === 'stream-json') {
    requireStream(help, '--output-format');
  } else if (
    format === 'json' &&
    ['claude', 'qwen', 'gemini', ...agyTools].includes(tool)
  ) {
    requiredFlag(help, '--output-format');
  }
  if (tool === 'agent') {
    requiredFlag(help, '--json-standard');
    requiredFlag(help, '--compact-json');
  }
  checkInvocation(options, format);
  if (format === 'json' && tool === 'codex') {
    requiredFlag(subHelp, '--json');
  }
  if (format === 'json' && tool === 'opencode') {
    requiredFlag(subHelp, '--format');
  }
  if (options.includePartialMessages) {
    checkPartial(tool, format, help);
  }
}

function checkThinking({ thinking, tool, subHelp }, format) {
  if (!thinking) {
    return;
  }
  if (tool !== 'opencode' || format !== 'json' || thinking !== true) {
    unsupported('thinking requires OpenCode JSON output');
  }
  requiredFlag(subHelp, '--thinking');
}

function checkPartial(tool, format, help) {
  if (tool === 'pi' && format === 'json') {
    return;
  }
  if (format !== 'stream-json') {
    unsupported('Partial messages require stream-json output, or Pi JSON');
  }
  if (tool !== 'gemini') {
    requiredFlag(help, '--include-partial-messages');
  }
}

function checkInvocation(options, format) {
  const { tool, connector, help, subHelp, model } = options;
  if (model) {
    requiredFlag(subHelp || help, '--model');
  }
  if (tool === 'pi') {
    requiredFlag(help, format === 'json' ? '--mode' : '--print');
  }
  if (connector === 'json') {
    requiredFlag(help, '--interactive');
  }
  if (connector === 'print' && ['gemini', 'agent', 'qwen'].includes(tool)) {
    requiredFlag(help, '--prompt');
  }
  if (
    agyTools.includes(tool) ||
    (tool === 'claude' && connector !== 'background')
  ) {
    requiredFlag(help, '--print');
  }
}

function checkPolicy(options, format) {
  const { tool, connector, readOnly, approveEach, planOnly } = options;
  if ([readOnly, approveEach, planOnly].filter(Boolean).length > 1) {
    unsupported('Specify only one of readOnly, approveEach and planOnly');
  }
  if (readOnly && ['opencode', 'pi', ...agyTools].includes(tool)) {
    unsupported(`${tool} cannot guarantee native readOnly on this route`);
  }
  if (
    planOnly &&
    !['claude', 'agent', 'qwen', 'gemini', ...agyTools].includes(tool)
  ) {
    unsupported(`${tool} cannot guarantee planOnly`);
  }
  if (
    approveEach &&
    (connector !== 'stream-json' || !['claude', 'agent'].includes(tool))
  ) {
    unsupported('approveEach needs claude or agent with stream-json input');
  }
  if (tool === 'agent' && format === 'claude' && (approveEach || planOnly)) {
    unsupported(
      'agent requires outputFormat opencode to relay permission_request'
    );
  }
  checkSandbox(options);
  checkPermissions(options);
}

function checkSandbox({ sandboxMode, tool, readOnly }) {
  if (!sandboxMode) {
    return;
  }
  if (!['codex', 'qwen', 'gemini', ...agyTools].includes(tool)) {
    unsupported(`${tool} cannot set sandboxMode`);
  }
  if (tool === 'codex' && readOnly && sandboxMode !== 'read-only') {
    unsupported('readOnly conflicts with the supplied sandboxMode');
  }
  if (['gemini', ...agyTools].includes(tool) && sandboxMode !== true) {
    unsupported(`${tool} only supports sandboxMode: true`);
  }
  if (
    tool === 'codex' &&
    !['read-only', 'workspace-write', 'danger-full-access'].includes(
      sandboxMode
    )
  ) {
    unsupported('Invalid Codex sandboxMode');
  }
  if (
    tool === 'qwen' &&
    ![true, 'docker', 'podman', 'sandbox-exec'].includes(sandboxMode)
  ) {
    unsupported('Invalid Qwen sandboxMode');
  }
}

function checkPermissions(options) {
  const { tool, connector, sandboxMode, readOnly, planOnly } = options;
  if (
    ['attach', 'cloud'].includes(connector) &&
    (sandboxMode || readOnly || planOnly)
  ) {
    unsupported('An existing server controls permissions and sandbox settings');
  }
  checkPermissionFlags(options);
  if (tool === 'agent' && planOnly && connector !== 'stream-json') {
    unsupported('agent plan mode requires a live permission channel');
  }
}

function checkPermissionFlags(options) {
  const { tool, sandboxMode, readOnly, planOnly, approveEach, help } = options;
  if (tool === 'claude' && approveEach && !help.includes('"manual"')) {
    unsupported('Claude approveEach requires manual permission mode');
  }
  const cliHelp = options.subHelp || help;
  if (sandboxMode || (tool === 'codex' && readOnly)) {
    requiredFlag(cliHelp, '--sandbox');
  }
  if (tool !== 'codex' && (approveEach || readOnly || planOnly)) {
    const flag = ['claude', 'agent'].includes(tool)
      ? '--permission-mode'
      : agyTools.includes(tool)
        ? '--mode'
        : '--approval-mode';
    requiredFlag(help, flag);
  }
}

function checkSession(options) {
  const { tool, connector, resume, continueSession, forkSession, sessionId } =
    options;
  if ([resume, continueSession, sessionId].filter(Boolean).length > 1) {
    unsupported('Choose one of resume, continueSession or sessionId');
  }
  if (sessionId && !['claude', 'qwen', 'gemini', 'pi'].includes(tool)) {
    unsupported(`${tool} does not support a new sessionId; use resume`);
  }
  checkSessionFlags(options);
  if (forkSession && !(resume || continueSession)) {
    unsupported('forkSession requires resume or continueSession');
  }
  if (
    forkSession &&
    !['agent', 'claude', 'opencode', 'qwen', 'pi'].includes(tool)
  ) {
    unsupported(`${tool} does not support forkSession`);
  }
  if (tool === 'pi' && forkSession && !resume) {
    unsupported('Pi --fork requires an explicit resume ID or path');
  }
  if (forkSession && connector === 'background') {
    unsupported('Use print or stream-json to fork a session');
  }
}

function checkSessionFlags(options) {
  if (options.tool === 'codex') {
    const flags = codexFlags(options);
    for (let i = 0; i < flags.length; i += 2) {
      requiredFlag(`${options.subHelp}\n${options.help}`, flags[i]);
    }
    return;
  }
  const flags = [];
  addSession(flags, options);
  for (const flag of flags.filter((item) => item.startsWith('--'))) {
    requiredFlag(options.subHelp || options.help, flag);
  }
}

function checkServer({ tool, connector, endpoint, token, subHelp, help }) {
  if (connector === 'background') {
    requiredFlag(help, '--bg');
  }
  if (connector === 'remote-agent') {
    requiredFlag(help, '--remote-agent');
  }
  if (connector !== 'attach' || agyTools.includes(tool)) {
    if (endpoint || token) {
      unsupported(`${tool}/${connector} does not accept a remote URL or token`);
    }
    if (connector === 'attach') {
      requiredFlag(help, '--server');
    }
    return;
  }
  if (tool === 'codex') {
    requiredFlag(subHelp, '--remote');
    if (!/^(?:wss?|unix):\/\//u.test(endpoint)) {
      unsupported('codex attach requires a ws://, wss:// or unix:// endpoint');
    }
    if (token) {
      requiredFlag(subHelp, '--remote-auth-token-env');
    }
  } else {
    requiredFlag(
      subHelp,
      subHelp.includes('--attach') ? '--attach' : '--server'
    );
    if (!/^https?:\/\//u.test(endpoint) || token) {
      unsupported(
        'opencode attach requires an HTTP(S) endpoint and native CLI credentials; use HTTP for token auth'
      );
    }
  }
}

function checkHosting(options) {
  const {
    connector,
    tool,
    standalone,
    cloudEnvironment,
    resume,
    continueSession,
    help,
    subHelp,
  } = options;
  if (standalone) {
    if (
      !['opencode', ...agyTools].includes(tool) ||
      ['attach', 'remote-agent'].includes(connector)
    ) {
      unsupported(
        'standalone requires OpenCode or Antigravity with a local client'
      );
    }
    requiredFlag(
      subHelp || help,
      tool === 'opencode' ? '--standalone' : '--no-server'
    );
  }
  if (connector === 'cloud') {
    requiredFlag(subHelp, '--cloud');
    if (cloudEnvironment) {
      if (resume || continueSession) {
        unsupported(
          'cloudEnvironment only selects the environment for a new Codex thread'
        );
      }
      requiredFlag(subHelp, '--env');
    }
  } else if (cloudEnvironment) {
    unsupported('Use cloudEnvironment with Codex cloud');
  }
}

export function configure(options) {
  if (
    options.privateInput &&
    (['background', 'print'].includes(options.connector) ||
      (agyTools.includes(options.tool) && options.connector !== 'stream-json'))
  ) {
    unsupported(
      'This route sends input in argv. Choose an advertised stdin or stream-json connector for private input.'
    );
  }
  for (const key of [
    'sessionId',
    'resume',
    'model',
    'project',
    'cloudEnvironment',
  ]) {
    const value = options[key];
    if (
      value !== undefined &&
      (typeof value !== 'string' || !value || value.startsWith('-'))
    ) {
      unsupported(
        `Invalid ${key}; use a nonempty value that does not begin with '-'`
      );
    }
  }
  if (options.project && options.connector !== 'remote-agent') {
    unsupported('Use project with remote-agent');
  }
  const format = options.outputFormat ?? formats(options)[0];
  checkFormats(options, format);
  checkThinking(options, format);
  checkPolicy(options, format);
  checkSession(options);
  checkServer(options);
  checkHosting(options);
  if (options.promptFile && options.connector !== 'file') {
    unsupported('Choose the file connector to read promptFile');
  }
  return format;
}

function forkFlag(tool) {
  return tool === 'opencode' ? '--fork' : '--fork-session';
}

function addSession(args, options) {
  const { tool, resume, continueSession, sessionId, forkSession } = options;
  if (tool === 'pi' && forkSession) {
    args.push('--fork', resume);
    return;
  }
  if (resume) {
    const flag = agyTools.includes(tool) ? '--conversation' : '--resume';
    args.push(['pi', 'opencode'].includes(tool) ? '--session' : flag, resume);
  }
  if (continueSession) {
    args.push(...(tool === 'gemini' ? ['--resume', 'latest'] : ['--continue']));
  }
  if (sessionId) {
    args.push('--session-id', sessionId);
  }
  if ((resume || continueSession) && tool === 'agent' && !forkSession) {
    args.push('--no-fork');
  }
  if (forkSession && tool !== 'agent') {
    args.push(forkFlag(tool));
  }
}

function addClaudePolicy(args, { readOnly, planOnly, approveEach, help }) {
  if (readOnly || planOnly) {
    args.push('--permission-mode', 'plan');
  } else if (approveEach) {
    args.push('--permission-mode', 'manual');
    if (help.includes('--permission-prompts')) {
      args.push('--permission-prompts', 'host');
    }
  }
}

function addPolicy(args, options) {
  const { tool, readOnly, planOnly, approveEach, sandboxMode } = options;
  if (tool === 'agent') {
    if (readOnly || planOnly || approveEach) {
      args.push(
        '--permission-mode',
        readOnly ? 'readonly' : planOnly ? 'plan' : 'ask'
      );
    }
    return;
  }
  if (tool === 'claude') {
    addClaudePolicy(args, options);
    return;
  }
  if (planOnly || readOnly) {
    args.push(agyTools.includes(tool) ? '--mode' : '--approval-mode', 'plan');
  }
  if (sandboxMode) {
    args.push('--sandbox');
    if (tool === 'qwen') {
      args.push(String(sandboxMode));
    }
  }
}

function addCodex(args, options) {
  const { readOnly, sandboxMode, resume, continueSession, endpoint, token } =
    options;
  if (readOnly || sandboxMode) {
    args.push('--sandbox', readOnly ? 'read-only' : sandboxMode);
  }
  if (resume || continueSession) {
    args.push('resume', resume || '--last');
  }
  if (options.connector === 'cloud') {
    args.push('--cloud');
    if (options.cloudEnvironment) {
      args.push('--env', options.cloudEnvironment);
    }
  }
  if (endpoint) {
    args.push('--remote', endpoint);
    if (token) {
      args.push('--remote-auth-token-env', 'AGENT_COMMANDER_CODEX_AUTH');
    }
  }
  args.push('--skip-git-repo-check');
}

function addNativeFormat(args, options, format) {
  const { tool, connector, includePartialMessages } = options;
  if (tool === 'codex') {
    if (format === 'json') {
      args.push('--json');
    }
  } else if (tool === 'pi') {
    args.push(...(format === 'json' ? ['--mode', 'json'] : ['--print']));
  } else if (tool === 'opencode') {
    if (format === 'json') {
      args.push('--format', 'json');
      if (options.thinking) {
        args.push('--thinking');
      }
    }
  } else if (tool === 'agent') {
    args.push('--compact-json', '--json-standard', format);
    if (connector === 'json') {
      args.push('--no-interactive');
    }
  } else if (connector !== 'background') {
    addPrintFormat(args, options, format);
  }
  if (connector === 'stream-json') {
    args.push('--input-format', 'stream-json');
  }
  if (includePartialMessages && !['pi', 'gemini'].includes(tool)) {
    args.push('--include-partial-messages');
  }
}

function addPrintFormat(args, { tool, help }, format) {
  if (format !== 'text' || help?.includes('--output-format')) {
    args.push('--output-format', format);
  }
  if (tool === 'claude') {
    args.push('-p');
    if (format === 'stream-json') {
      args.push('--verbose');
    }
  }
}

function addPrompt(args, options, text) {
  const { tool, connector, project } = options;
  if (agyTools.includes(tool)) {
    if (connector === 'attach') {
      args.push('--server');
    }
    if (connector === 'remote-agent') {
      args.push('--remote-agent');
      if (project) {
        args.push('--project', project);
      }
    }
    if (connector !== 'stream-json') {
      args.push(`--print=${text}`);
    }
  } else if (connector === 'background') {
    args.push('--bg', '--', text);
  } else if (connector === 'print') {
    if (['agent', 'qwen', 'gemini'].includes(tool)) {
      args.push(`--prompt=${text}`);
    } else {
      args.push('--', text);
    }
  }
}

export function launchArgs(options, format, text, attachments) {
  const { tool, model, endpoint, subHelp } = options;
  const args = [];
  if (tool === 'codex') {
    args.push('exec', ...codexFlags(options));
    addCodex(args, options);
  } else {
    if (tool === 'opencode') {
      args.push('run');
      if (endpoint) {
        args.push(
          subHelp.includes('--attach') ? '--attach' : '--server',
          endpoint
        );
      }
    }
    if (options.standalone) {
      args.push(tool === 'opencode' ? '--standalone' : '--no-server');
    }
    addSession(args, options);
    addPolicy(args, options);
  }
  for (const path of attachments) {
    if (tool === 'pi') {
      args.push(`@${path}`);
    } else {
      args.push(tool === 'codex' ? '--image' : '--file', path);
    }
  }
  if (model) {
    args.push('--model', model);
  }
  addNativeFormat(args, options, format);
  addPrompt(args, options, text);
  return args;
}

import { parseNotation } from './notation.mjs';
import { buildChildEnvironment, normalizeExtraArgs } from './tools/shell.mjs';

const WEB_TOOLS = ['webfetch', 'websearch'];
const CONFLICTS = {
  agent: ['--disable-tools', '--permission'],
  codex: ['--search'],
  opencode: ['--attach', '--continue', '--dir', '--session', '-c', '-s'],
};

export function validateWebAccess(tool, enabled, extraArgs, resume) {
  if (enabled === undefined) {
    return;
  }
  if (typeof enabled !== 'boolean') {
    throw new TypeError('webAccess must be a boolean');
  }
  if (tool === 'claude') {
    claudeWebArgs(enabled, extraArgs);
    return;
  }
  if (tool === 'opencode' && resume) {
    throw new Error(
      'OpenCode cannot enforce webAccess when resuming a session'
    );
  }
  const conflicts = CONFLICTS[tool] ?? [];
  for (const arg of normalizeExtraArgs(extraArgs)) {
    const [flag] = arg.split('=', 1);
    if (flag === '--' || conflicts.includes(flag)) {
      throw new Error(`webAccess conflicts with the native argument ${flag}`);
    }
  }
}

const CLAUDE_WEB_TOOLS = ['WebSearch', 'WebFetch'];
const CLAUDE_ALLOW = ['--allowedTools', '--allowed-tools'];
const CLAUDE_DENY = ['--disallowedTools', '--disallowed-tools'];

// Permission rules can contain spaces and commas inside Tool(specifier).
function* permissionToolNames(value) {
  let start = 0;
  let depth = 0;
  for (let end = 0; end <= value.length; end++) {
    const char = value[end];
    if (depth === 0 && (char === undefined || /[\s,]/.test(char))) {
      yield value.slice(start, end).split('(', 1)[0].toLowerCase();
      start = end + 1;
    }
    if (char === '(') {
      depth++;
    } else if (char === ')' && depth > 0) {
      depth--;
    }
  }
}

function deniesClaudeWebTool(rule) {
  for (const name of permissionToolNames(rule)) {
    if (!/^[a-z0-9_*-]+$/.test(name)) {
      continue;
    }
    const glob = new RegExp(`^${name.replaceAll('*', '.*')}$`);
    if (CLAUDE_WEB_TOOLS.some((tool) => glob.test(tool.toLowerCase()))) {
      return true;
    }
  }
  return false;
}

function claudeWebConflict(flag) {
  return new Error(`webAccess conflicts with the native argument ${flag}`);
}

function claudeToolOptions(args, enabled) {
  const passthrough = [];
  const tools = [];
  const allowed = [];
  const denied = [];
  const permissionFlags = new Map(CLAUDE_DENY.map((flag) => [flag, denied]));
  if (enabled) {
    for (const flag of CLAUDE_ALLOW) {
      permissionFlags.set(flag, allowed);
    }
  }
  for (let index = 0; index < args.length;) {
    const start = index++;
    const argument = args[start];
    const [flag] = argument.split('=', 1);
    if (flag === '--restricted') {
      throw claudeWebConflict(flag);
    }
    const permissionList = permissionFlags.get(flag);
    if (!permissionList && flag !== '--tools') {
      passthrough.push(argument);
      continue;
    }
    const values = flag === argument ? [] : [argument.slice(flag.length + 1)];
    while (index < args.length && !args[index].startsWith('-')) {
      values.push(args[index++]);
    }
    if (
      values.length === 0 ||
      (enabled && permissionList === denied && values.some(deniesClaudeWebTool))
    ) {
      throw claudeWebConflict(flag);
    }
    if (permissionList) {
      permissionList.push(...values);
    } else {
      tools.push(values);
      passthrough.push(...args.slice(start, index));
    }
  }
  return { passthrough, tools, allowed, denied };
}

function includesClaudeWebTools(values) {
  const tools = values
    .flatMap((value) => value.split(/[\s,]+/))
    .filter(Boolean);
  return (
    (tools.length === 1 && tools[0] === 'default') ||
    CLAUDE_WEB_TOOLS.every((tool) => tools.includes(tool))
  );
}

export function claudeWebArgs(enabled, extraArgs) {
  const args = normalizeExtraArgs(extraArgs);
  if (enabled === undefined) {
    return args;
  }
  if (typeof enabled !== 'boolean') {
    throw new TypeError('webAccess must be a boolean');
  }
  const marker = args.indexOf('--');
  const options = marker === -1 ? args : args.slice(0, marker);
  const { passthrough, tools, allowed, denied } = claudeToolOptions(
    options,
    enabled
  );
  const webTools = CLAUDE_WEB_TOOLS.join(',');
  if (enabled) {
    if (!tools.every(includesClaudeWebTools)) {
      throw claudeWebConflict('--tools');
    }
    passthrough.push(CLAUDE_ALLOW[0], ...allowed, webTools);
  } else if (
    tools.length === 0 ||
    !tools.every((list) => list.length === 1 && list[0] === '')
  ) {
    // Keep a deny rule unless every list is explicitly empty, regardless of
    // how Claude combines repeated options.
    denied.push(webTools);
  }
  if (denied.length) {
    passthrough.push(CLAUDE_DENY[0], ...denied);
  }
  if (marker !== -1) {
    passthrough.push(...args.slice(marker));
  }
  return passthrough;
}

function permissionPolicy(value, rules) {
  const policy = value?.trimStart().startsWith('(')
    ? parseNotation(value)
    : JSON.parse(value || '{}');
  const base = typeof policy === 'string' ? { '*': policy } : policy;
  if (!base || typeof base !== 'object' || Array.isArray(base)) {
    throw new TypeError(
      'Web permission configuration must be a LiNo or JSON object or a permission action'
    );
  }
  // OpenCode matches the last applicable rule, including wildcard tool names.
  for (const key of Object.keys(rules)) {
    delete base[key];
  }
  return JSON.stringify({ ...base, ...rules });
}

export function agentWebArgs(options) {
  const env = agentWebEnvironment(
    buildChildEnvironment(options),
    options.webAccess,
    options.permission
  );
  return [
    '--permission',
    env.LINK_ASSISTANT_AGENT_PERMISSION,
    '--disable-tools',
    env.LINK_ASSISTANT_AGENT_DISABLE_TOOLS,
  ];
}

export function agentWebEnvironment(env, enabled, permission) {
  const disabled = (env.LINK_ASSISTANT_AGENT_DISABLE_TOOLS || '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id && !WEB_TOOLS.includes(id.toLowerCase()));
  if (!enabled) {
    // Agent's WebSearch has no permission check. Remove it (and WebFetch)
    // from the native registry as well as setting the WebFetch permission.
    disabled.push(...WEB_TOOLS);
  }
  return {
    LINK_ASSISTANT_AGENT_PERMISSION: permissionPolicy(
      permission ?? env.LINK_ASSISTANT_AGENT_PERMISSION,
      {
        webfetch: enabled ? 'allow' : 'deny',
      }
    ),
    LINK_ASSISTANT_AGENT_DISABLE_TOOLS: disabled.join(','),
  };
}

export const OPENCODE_READ_ONLY_RULES = {
  edit: 'deny',
  bash: 'deny',
  task: 'deny',
};

export function opencodeWebEnvironment(env, enabled, readOnly) {
  const action = enabled ? 'allow' : 'deny';
  return {
    OPENCODE_PERMISSION: permissionPolicy(env.OPENCODE_PERMISSION, {
      ...(readOnly && OPENCODE_READ_ONLY_RULES),
      webfetch: action,
      websearch: action,
    }),
    ...(enabled && { OPENCODE_ENABLE_EXA: 'true' }),
  };
}

export function webEnvironment(tool, env, options, readOnly) {
  if (options.webAccess === undefined) {
    return {};
  }
  if (tool === 'opencode') {
    return opencodeWebEnvironment(env, options.webAccess, readOnly);
  }
  if (tool === 'agent') {
    return agentWebEnvironment(env, options.webAccess, options.permission);
  }
  return {};
}

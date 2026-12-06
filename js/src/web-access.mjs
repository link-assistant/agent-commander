import { buildChildEnvironment, normalizeExtraArgs } from './tools/shell.mjs';

const WEB_TOOLS = ['webfetch', 'websearch'];
const CONFLICTS = {
  agent: ['--disable-tools', '--permission'],
  claude: [
    '--tools',
    '--disallowedTools',
    '--disallowed-tools',
    '--restricted',
  ],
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

function permissionPolicy(value, rules) {
  const policy = value ? JSON.parse(value) : {};
  const base = typeof policy === 'string' ? { '*': policy } : policy;
  if (!base || typeof base !== 'object' || Array.isArray(base)) {
    throw new TypeError(
      'Web permission configuration must be a JSON object or a permission action'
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

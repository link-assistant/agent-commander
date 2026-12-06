import { randomUUID } from 'node:crypto';
import { buildAgentCommand } from './command-builder.mjs';
import { startCommand } from './executor.mjs';
import { watchRunDeadline } from './run-deadline.mjs';
import { escapeArg } from './tools/shell.mjs';

function matchesTool(pattern, name) {
  const regex = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*+/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${regex}$`, process.platform === 'win32' ? 'i' : '').test(
    name
  );
}

function allowsPolicy(policy, name, action, fallback) {
  if (typeof policy === 'string') {
    return policy === action;
  }
  for (const [pattern, rule] of Object.entries(policy ?? {}).reverse()) {
    if (!matchesTool(pattern, name)) {
      continue;
    }
    if (typeof rule === 'string') {
      return rule === action;
    }
    for (const [target, value] of Object.entries(rule ?? {}).reverse()) {
      if (value !== action) {
        return false;
      }
      if (target === '*') {
        return true;
      }
    }
  }
  return fallback;
}

function verifyConfig(config, enabled) {
  const action = enabled ? 'allow' : 'deny';
  for (const name of ['webfetch', 'websearch']) {
    if (!allowsPolicy(config.permission, name, action, false)) {
      throw new Error(
        `OpenCode's resolved permissions override webAccess for ${name}`
      );
    }
    for (const [agent, options] of Object.entries(config.agent ?? {})) {
      if (
        !options.disable &&
        !allowsPolicy(options.permission, name, action, true)
      ) {
        throw new Error(
          `OpenCode agent "${agent}" overrides webAccess for ${name}`
        );
      }
    }
  }
}

export async function verifyOpenCodeWebPolicy(options, env, timeoutMs) {
  if (
    options.tool !== 'opencode' ||
    options.webAccess === undefined ||
    options.toolOverrides?.buildCommand
  ) {
    return;
  }
  // OpenCode merges per-agent permissions after OPENCODE_PERMISSION. Inspect
  // its resolved config in the same workspace and image before sending a prompt.
  const docker = options.isolation === 'docker';
  const command = buildAgentCommand({
    ...options,
    isolation: docker ? 'docker' : 'none',
    containerName: docker ? `commander-policy-${randomUUID()}` : undefined,
    detached: false,
    dockerKeepContainer: false,
    dockerTty: false,
    toolOverrides: {
      buildCommand: ({ executable = 'opencode' }) =>
        `${escapeArg(executable)} debug config`,
    },
  });
  const handle = await startCommand(command, { env, attached: false });
  const deadline = watchRunDeadline(
    handle,
    Math.min(timeoutMs ?? 15_000, 15_000),
    () => 1_000,
    { env }
  );
  const status = await handle.waitForExit();
  const timedOut = await deadline();
  let config;
  try {
    config =
      status === 0 && !timedOut ? JSON.parse(handle.getOutput().stdout) : null;
  } catch {
    // The configuration may contain secrets. Report the failure without it.
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(
      'OpenCode could not verify webAccess with opencode debug config'
    );
  }
  verifyConfig(config, options.webAccess);
}

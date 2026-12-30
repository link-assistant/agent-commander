import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { normalizeReasoningEffort } from './tools/launch-options.mjs';

const settings = [
  ['reasoningEffort', '--effort', 'model_reasoning_effort'],
  [
    'reasoningSummary',
    '--reasoning-summary',
    'model_reasoning_summary',
    ['auto', 'concise', 'detailed', 'none'],
  ],
  [
    'serviceTier',
    '--service-tier',
    'service_tier',
    ['default', 'flex', 'fast', 'ultrafast'],
  ],
];

export function supportsCodexFlags(version) {
  const match = /^codex-cli (\d+)\.(\d+)\.\d+$/.exec(String(version).trim());
  return Boolean(match && (+match[1] > 0 || +match[2] >= 180));
}

export function codexFlags(options) {
  const flags = [];
  for (const [key, flag, config, choices] of settings) {
    const value = options[key];
    if (value === undefined || value === null) {
      continue;
    }
    if (choices && !choices.includes(value)) {
      throw new Error(`Invalid ${key}`);
    }
    const duplicate = (options.extraArgs ?? []).some(
      (arg) =>
        arg === flag ||
        arg.startsWith(`${flag}=`) ||
        arg.replace(/^(?:-c|--config=)/, '').startsWith(`${config}=`)
    );
    if (duplicate) {
      throw new Error(`Conflicting Codex setting for ${flag}`);
    }
    if (!choices) {
      normalizeReasoningEffort(value);
    }
    if (options.nativeCodexFlags) {
      flags.push(flag, value);
    } else {
      flags.push('-c', `${config}=${value}`);
    }
  }
  return flags;
}

export async function negotiateCodexFlags(config, launch, env, dryRun) {
  if (config.tool !== 'codex') {
    if (launch.reasoningSummary || launch.serviceTier) {
      throw new Error('Reasoning summary and service tier require Codex');
    }
    return;
  }
  if (
    !codexFlags(launch).length ||
    dryRun ||
    config.isolation === 'docker' ||
    (config.connector && config.connector !== 'cli') ||
    config.toolOverrides?.buildCommand
  ) {
    return;
  }
  try {
    const { stdout } = await promisify(execFile)(
      config.toolOptions.executable ?? 'codex',
      ['--version'],
      { env, cwd: config.workingDirectory, timeout: 5000, maxBuffer: 8192 }
    );
    launch.nativeCodexFlags = supportsCodexFlags(stdout);
  } catch {
    launch.nativeCodexFlags = false;
  }
}

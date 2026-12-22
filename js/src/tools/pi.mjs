import { resolveGateway } from './launch-options.mjs';
import { buildCommandHead, escapeArg, normalizeExtraArgs } from './shell.mjs';
import { parseJsonLines } from './json-lines.mjs';

const provider = 'agent_commander_gateway';

export function isPiInteractive({ json, prompt, promptFile, systemPrompt }) {
  return !json && typeof prompt !== 'string' && !promptFile && !systemPrompt;
}

function buildArgs(options) {
  const { gateway, model, prompt, promptFile, systemPrompt, json } = options;
  const args = [];
  if (json) {
    args.push('--mode', 'json');
  } else if (!isPiInteractive(options)) {
    args.push('--print');
  }
  if (gateway) {
    if (!model?.trim()) {
      throw new Error('The API gateway for "pi" needs a model (--model).');
    }
    args.push('--provider', provider);
  }
  if (model) {
    args.push('--model', model);
  }
  if (systemPrompt) {
    args.push('--system-prompt', systemPrompt);
  }
  args.push(...normalizeExtraArgs(options.extraArgs));
  if (!promptFile && typeof prompt === 'string') {
    args.push(prompt);
  }
  return args;
}

function buildCommand(options) {
  const head = buildCommandHead({ executable: options.executable || 'pi' });
  let command = [head, ...buildArgs(options).map(escapeArg)].join(' ');
  if (options.promptFile) {
    command += ` < ${escapeArg(options.promptFile)}`;
  }
  if (!options.gateway) {
    return command;
  }
  const { baseUrl, tokenEnv } = resolveGateway(options.gateway, 'pi');
  const config = JSON.stringify({
    providers: {
      [provider]: {
        baseUrl,
        api: 'openai-completions',
        apiKey: `$${tokenEnv}`,
        models: [{ id: options.model }],
      },
    },
  });
  // Create the directory inside the execution environment, including Docker
  // and detached runs. Only the name of the credential appears in the config.
  return [
    '(PI_CODING_AGENT_DIR=$(mktemp -d /tmp/agent-commander-pi.XXXXXXXX) || exit 1',
    'export PI_CODING_AGENT_DIR',
    `trap 'rm -rf -- "$PI_CODING_AGENT_DIR"' EXIT`,
    `(umask 077 && printf '%s' ${escapeArg(config)} > "$PI_CODING_AGENT_DIR/models.json") || exit 1`,
    `${command})`,
  ].join('; ');
}

export const piTool = {
  name: 'pi',
  displayName: 'Pi coding agent',
  executable: 'pi',
  supportsJsonOutput: true,
  supportsSystemPrompt: true,
  supportsGateway: true,
  buildArgs,
  buildCommand,
  parseOutput: parseJsonLines,
  extractSessionId(options) {
    return (
      parseJsonLines(options).find((event) => event.type === 'session')?.id ??
      null
    );
  },
};

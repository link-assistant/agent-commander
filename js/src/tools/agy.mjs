import { normalizeAdditionalDirectories } from './launch-options.mjs';
import { buildCommandHead, escapeArg, normalizeExtraArgs } from './shell.mjs';
import { parseJsonLines } from './json-lines.mjs';

function buildArgs(options) {
  const args = [];
  if (options.planOnly) {
    args.push('--mode', 'plan');
  } else if (!options.skipDefaultSafetyFlags) {
    args.push('--dangerously-skip-permissions');
  }
  if (options.model && options.model !== 'auto') {
    args.push('--model', options.model);
  }
  if (options.reasoningEffort) {
    args.push(
      '--effort',
      options.reasoningEffort === 'max' && /^gemini-/i.test(options.model)
        ? 'xhigh'
        : options.reasoningEffort
    );
  }
  if (options.resume) {
    args.push('--conversation', options.resume);
  }
  for (const dir of normalizeAdditionalDirectories(
    options.additionalDirectories
  )) {
    args.push('--add-dir', dir);
  }
  if (options.json) {
    args.push('--output-format', 'stream-json');
  }
  args.push(...normalizeExtraArgs(options.extraArgs));
  if (!options.promptFile) {
    args.push(
      `--print=${[options.systemPrompt, options.prompt]
        .filter(Boolean)
        .join('\n\n')}`
    );
  }
  return args;
}
function buildCommand(options) {
  const head = buildCommandHead({
    executable: options.executable || 'agy',
    fixedEnv: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
  });
  const command = [head, ...buildArgs(options).map(escapeArg)].join(' ');
  if (!options.promptFile) {
    return command;
  }
  const prefix = options.systemPrompt
    ? escapeArg(`${options.systemPrompt}\n\n`)
    : '';
  return `${command} --print=${prefix}"$(cat -- ${escapeArg(
    options.promptFile
  )})"`;
}
export const agyTool = {
  name: 'agy',
  displayName: 'Antigravity CLI',
  executable: 'agy',
  defaultModel: 'auto',
  supportsJsonOutput: true,
  supportsJsonInput: false,
  supportsInputFiles: true,
  supportsPlanOnly: true,
  supportsResume: true,
  supportsReasoningEffort: true,
  supportsAdditionalDirectories: true,
  buildArgs,
  buildCommand,
  parseOutput: parseJsonLines,
  extractSessionId(options) {
    for (const event of parseJsonLines(options)) {
      const id = event.conversation_id ?? event.result?.conversation_id;
      if (id) {
        return id;
      }
    }
    return null;
  },
};

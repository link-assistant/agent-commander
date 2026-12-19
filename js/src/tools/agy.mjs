import { normalizeAdditionalDirectories } from './launch-options.mjs';
import { buildCommandHead, escapeArg, normalizeExtraArgs } from './shell.mjs';
import { createModelMapper, parseJsonLines } from './json-lines.mjs';
import { nativeUsage } from './usage.mjs';
import { syncedModels, syncedDefaults } from './model-catalog.mjs';

export const modelMap = {
  ...syncedModels.antigravity,
};
export const mapModelToId = createModelMapper(modelMap);

function buildArgs(options) {
  const args = [];
  if (options.planOnly) {
    args.push('--mode', 'plan');
  } else if (!options.skipDefaultSafetyFlags) {
    args.push('--dangerously-skip-permissions');
  }
  const model = mapModelToId(options);
  if (model && model !== 'auto') {
    args.push('--model', model);
  }
  if (options.reasoningEffort) {
    args.push(
      '--effort',
      options.reasoningEffort === 'max' && /^gemini-/i.test(model)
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
  if (options.streamInput) {
    args.push('--input-format', 'stream-json');
  }
  if (options.json || options.streamInput) {
    args.push('--output-format', 'stream-json');
  }
  args.push(...normalizeExtraArgs(options.extraArgs));
  if (!options.promptFile && !options.streamInput) {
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
  if (!options.promptFile || options.streamInput) {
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
  defaultModel: syncedDefaults.antigravity,
  modelMap,
  mapModelToId,
  supportsJsonOutput: true,
  supportsJsonInput: true,
  supportsInputFiles: true,
  supportsPlanOnly: true,
  supportsResume: true,
  supportsReasoningEffort: true,
  supportsAdditionalDirectories: true,
  buildArgs,
  buildCommand,
  parseOutput: parseJsonLines,
  extractUsage(options) {
    const event = parseJsonLines(options)
      .reverse()
      .find((e) => e.event === 'result' || e.status);
    const result = event?.result ?? event;
    return result?.usage ? nativeUsage('agy', [result]) : null;
  },
  extractSessionId(options) {
    for (const event of parseJsonLines(options).reverse()) {
      const id = event.conversation_id ?? event.result?.conversation_id;
      if (id) {
        return id;
      }
    }
    return null;
  },
};

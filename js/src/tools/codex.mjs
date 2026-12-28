import { nativeUsage } from './usage.mjs';
import { validateWebAccess } from '../web-access.mjs';
/**
 * Codex CLI tool configuration
 * Based on hive-mind's codex.lib.mjs implementation
 */

import { syncedModels, syncedDefaults } from './model-catalog.mjs';
import { createModelMapper, parseJsonLines } from './json-lines.mjs';

import {
  buildCommandHead,
  escapeArg,
  escapeSingleQuotes,
  normalizeExtraArgs,
} from './shell.mjs';
import {
  codexGatewayOverrides,
  codexMcpServersOverride,
  jsonSchemaArg,
  normalizeAdditionalDirectories,
  normalizeAttachments,
  normalizeReasoningEffort,
  resolveGateway,
} from './launch-options.mjs';
import { pushRepeatedFlag } from './cli-args.mjs';

/**
 * Documented `model_reasoning_effort` values (Codex config reference).
 * The model decides which of them it accepts.
 */
export const reasoningEfforts = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
];

/**
 * Available Codex model configurations
 * Maps aliases to full model IDs
 */
export const modelMap = {
  'gpt5-codex': 'gpt-5-codex',
  o3: 'o3',
  claude: 'claude-3-5-sonnet',
  sonnet: 'claude-3-5-sonnet',
  opus: 'claude-3-opus',
  ...syncedModels.codex,
};

/**
 * Map model alias to full model ID
 * @param {Object} options - Options
 * @param {string} options.model - Model alias or full ID
 * @returns {string} Full model ID
 */
export const mapModelToId = createModelMapper(modelMap);

function pushWebAccessOverrides(args, { gateway, webAccess }) {
  if (webAccess !== undefined) {
    pushRepeatedFlag(args, '-c', [
      `web_search="${webAccess ? 'live' : 'disabled'}"`,
      ...(webAccess && gateway ? ['features.standalone_web_search=true'] : []),
    ]);
  }
}

/**
 * Build command line arguments for Codex
 * @param {Object} options - Options
 * @param {string} [options.prompt] - User prompt (combined with system prompt)
 * @param {string} [options.systemPrompt] - System prompt (prepended to prompt)
 * @param {string} [options.model] - Model to use
 * @param {boolean} [options.json] - JSON output mode
 * @param {string} [options.resume] - Resume session/thread ID
 * @param {boolean} [options.readOnly] - Use Codex read-only sandbox
 * @param {string} [options.sandboxMode] - Explicit Codex sandbox mode
 * @param {string} [options.approvalMode] - Explicit Codex approval mode
 * @param {string[]} [options.extraArgs] - Extra raw CLI args appended after typed args
 * @param {boolean} [options.skipDefaultSafetyFlags] - Do not add default bypass flags
 * @param {string} [options.reasoningEffort] - `-c model_reasoning_effort=<level>`
 * @param {string|Object} [options.mcpConfig] - `{mcpServers}` object or inline JSON, sent as `-c mcp_servers={...}`
 * @param {string[]} [options.additionalDirectories] - Extra writable directories (`--add-dir`)
 * @param {string[]} [options.attachments] - Images attached to the prompt (`--image`)
 * @param {{baseUrl?: string, router?: string, tokenEnv: string, standaloneWebSearch?: boolean}} [options.gateway] -
 *   API gateway: `-c` overrides selecting a custom provider whose bearer
 *   token Codex reads from `tokenEnv` (`env_key`); with `standaloneWebSearch`
 *   (default for `router`) the provider declares
 *   `supports_standalone_web_search`
 * @returns {string[]} Array of CLI arguments (`jsonSchema` is added by `buildCommand`)
 */
export function buildArgs(options) {
  const {
    model,
    json = true,
    resume,
    readOnly = false,
    sandboxMode,
    approvalMode,
    skipDefaultSafetyFlags = false,
    additionalDirectories,
    attachments,
  } = options;

  const args = ['exec'];
  validateWebAccess('codex', options.webAccess, options.extraArgs);

  // `--sandbox` and `--add-dir` belong to `codex exec` only: `codex exec
  // resume` rejects them, so they go before the `resume` subcommand.
  if (readOnly) {
    args.push('--sandbox', 'read-only');
  } else if (sandboxMode) {
    args.push('--sandbox', sandboxMode);
  }

  pushRepeatedFlag(
    args,
    '--add-dir',
    normalizeAdditionalDirectories(additionalDirectories)
  );

  if (resume) {
    args.push('resume', resume);
  }

  // `exec` and `exec resume` both take `--image <FILE>`; the flag is
  // variadic, so each path gets its own flag and a flag always follows.
  pushRepeatedFlag(args, '--image', normalizeAttachments(attachments));

  pushRepeatedFlag(args, '-c', configOverrides(options));

  if (model) {
    const mappedModel = mapModelToId({ model });
    args.push('--model', mappedModel);
  }

  if (json) {
    args.push('--json');
  }

  // Codex-specific flags for autonomous execution
  args.push('--skip-git-repo-check');

  if (!readOnly && !sandboxMode && !approvalMode && !skipDefaultSafetyFlags) {
    args.push('--dangerously-bypass-approvals-and-sandbox');
  }

  args.push(...normalizeExtraArgs(options.extraArgs));
  pushWebAccessOverrides(args, options);

  return args;
}

/**
 * `-c key=value` overrides for reasoning effort, MCP servers and the gateway.
 * @param {Object} options - buildArgs options
 * @returns {string[]} Override values, in flag order
 */
function configOverrides({
  reasoningEffort,
  mcpConfig,
  gateway,
  webAccess,
  workingDirectory,
}) {
  const overrides = [];
  if (reasoningEffort) {
    overrides.push(
      `model_reasoning_effort=${normalizeReasoningEffort(reasoningEffort)}`
    );
  }

  if (mcpConfig !== undefined && mcpConfig !== null) {
    overrides.push(codexMcpServersOverride(mcpConfig, workingDirectory));
  }

  if (gateway) {
    const resolved = resolveGateway(gateway, 'codex');
    overrides.push(
      ...codexGatewayOverrides({
        ...resolved,
        standaloneWebSearch: webAccess ?? resolved.standaloneWebSearch,
      })
    );
  }
  return overrides;
}

/**
 * Build complete command string for Codex
 * Codex uses stdin for prompt input
 * @param {Object} options - Options
 * @param {string} options.workingDirectory - Working directory
 * @param {string} [options.prompt] - User prompt
 * @param {string} [options.promptFile] - File containing combined prompt input
 * @param {string} [options.systemPrompt] - System prompt
 * @param {string} [options.model] - Model to use
 * @param {boolean} [options.json] - JSON output mode
 * @param {string} [options.resume] - Resume session ID
 * @param {boolean} [options.readOnly] - Use Codex read-only sandbox
 * @param {string} [options.executable='codex'] - Executable path/name
 * @param {Object|Array} [options.extraEnv] - Environment variables for the tool
 * @param {string[]} [options.extraArgs] - Extra raw CLI args appended after typed args
 * @param {string} [options.sandboxMode] - Explicit Codex sandbox mode
 * @param {string} [options.approvalMode] - Explicit Codex approval mode
 * @param {boolean} [options.skipDefaultSafetyFlags] - Do not add default bypass flags
 * @param {string|Object} [options.jsonSchema] - Structured-output schema (`--output-schema`)
 * @param {string} [options.jsonSchemaFile] - Schema file; replaces the inline `jsonSchema`
 * @returns {string} Complete command string
 */
export function buildCommand(options) {
  const {
    prompt,
    promptFile,
    systemPrompt,
    executable = 'codex',
    extraEnv,
    jsonSchema,
    jsonSchemaFile,
    ...argOptions
  } = options;
  const args = buildArgs(argOptions);

  // Codex expects prompt via stdin, combine system and user prompts
  const combinedPrompt = systemPrompt
    ? `${systemPrompt}\n\n${prompt || ''}`
    : prompt || '';

  // Build command with stdin piping
  const inputCommand = promptFile
    ? `cat ${escapeArg(promptFile)}`
    : `printf '%s' '${escapeSingleQuotes(combinedPrompt)}'`;
  const prefixArgs = [];
  if (argOptions.readOnly) {
    prefixArgs.push('--ask-for-approval', 'never');
  } else if (argOptions.approvalMode) {
    prefixArgs.push('--ask-for-approval', argOptions.approvalMode);
  }

  // `--output-schema` takes a file; bash process substitution supplies one
  // without a temporary file (codex 0.163 reads and validates /dev/fd/N).
  // A `jsonSchemaFile` (written by `agent()` for real runs) is passed as is.
  const schemaArg = jsonSchemaFile
    ? ` --output-schema ${escapeArg(jsonSchemaFile)}`
    : jsonSchema === undefined || jsonSchema === null
      ? ''
      : ` --output-schema <(printf '%s' ${escapeArg(jsonSchemaArg(jsonSchema))})`;

  return `${inputCommand} | ${buildCommandHead({
    executable,
    extraEnv,
    prefixArgs,
  })} ${args.map(escapeArg).join(' ')}${schemaArg}`.trim();
}

/**
 * Parse JSON messages from Codex output
 * Codex outputs NDJSON format
 * @param {Object} options - Options
 * @param {string} options.output - Raw output string
 * @returns {Object[]} Array of parsed JSON messages
 */
export function parseOutput(options) {
  return parseJsonLines(options);
}

/**
 * Extract session/thread ID from Codex output
 * Codex uses thread_id instead of session_id
 * @param {Object} options - Options
 * @param {string} options.output - Raw output string
 * @returns {string|null} Session ID or null
 */
export function extractSessionId(options) {
  const { output } = options;
  const messages = parseOutput({ output });

  for (const msg of messages) {
    if (msg.id === 2 && msg.result?.thread?.id) {
      return msg.result.thread.id;
    }
    if (msg.thread_id) {
      return msg.thread_id;
    }
    if (msg.session_id) {
      return msg.session_id;
    }
  }

  return null;
}

/**
 * Extract usage statistics from Codex output
 * @param {Object} options - Options
 * @param {string} options.output - Raw output string
 * @returns {Object} Usage statistics
 */
export function extractUsage({ output }) {
  return nativeUsage('codex', parseOutput({ output }));
}

/**
 * Codex tool configuration
 */
export const codexTool = {
  name: 'codex',
  displayName: 'Codex CLI',
  executable: 'codex',
  supportsJsonOutput: true,
  supportsJsonInput: false, // stdin carries plain prompt text
  supportsSystemPrompt: false, // System prompt is combined with user prompt
  supportsResume: true,
  supportsReadOnly: true, // Supports --sandbox read-only
  supportsAsk: false, // --ask-for-approval is coupled with the sandbox; not a relayable JSON handshake
  supportsReasoningEffort: true, // -c model_reasoning_effort=<level>
  reasoningEfforts,
  supportsMcpConfig: true, // -c mcp_servers={...}
  supportsStrictMcpConfig: false, // -c overrides merge into the user's servers
  supportsAdditionalDirectories: true, // codex exec --add-dir <dir>
  supportsInputFiles: true,
  supportsWebAccess: true,
  supportsAttachments: true, // --image <file> (exec and exec resume)
  supportsJsonSchema: true, // --output-schema <(printf ...) (exec and exec resume)
  supportsGateway: true, // -c model_provider + model_providers.<id> (env_key)
  defaultModel: syncedDefaults.codex,
  modelMap,
  mapModelToId,
  buildArgs,
  buildCommand,
  parseOutput,
  extractSessionId,
  extractUsage,
};

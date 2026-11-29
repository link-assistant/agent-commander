import { nativeUsage } from './usage.mjs';
/**
 * Qwen Code CLI tool configuration
 * Based on https://github.com/QwenLM/qwen-code
 * Qwen Code is an open-source AI agent optimized for Qwen3-Coder models
 */

import { syncedModels, syncedDefaults } from './model-catalog.mjs';
import { createModelMapper, parseJsonLines } from './json-lines.mjs';

import {
  buildCommandHead,
  escapeArg,
  fileContentArg,
  normalizeExtraArgs,
} from './shell.mjs';
import {
  jsonSchemaArg,
  mcpConfigArg,
  normalizeAdditionalDirectories,
} from './launch-options.mjs';

/**
 * Available Qwen Code model configurations
 * Maps aliases to full model IDs
 */
export const modelMap = {
  'qwen3-coder-480a35': 'qwen3-coder-480a35',
  'qwen3-coder-30ba3': 'qwen3-coder-30ba3',
  coder: 'qwen3-coder-480a35',
  'gpt-4o': 'gpt-4o',
  'gpt-4': 'gpt-4',
  sonnet: 'claude-sonnet-4',
  opus: 'claude-opus-4',
  ...syncedModels.qwen,
};

/**
 * Map model alias to full model ID
 * @param {Object} options - Options
 * @param {string} options.model - Model alias or full ID
 * @returns {string} Full model ID
 */
export const mapModelToId = createModelMapper(modelMap);

/**
 * Build command line arguments for Qwen Code
 * @param {Object} options - Options
 * @param {string} [options.prompt] - User prompt
 * @param {string} [options.systemPrompt] - System prompt (combined with user prompt)
 * @param {string} [options.model] - Model to use
 * @param {boolean} [options.json] - JSON output mode
 * @param {boolean} [options.streamJson] - Stream JSON output mode (NDJSON)
 * @param {boolean} [options.includePartialMessages] - Include partial messages in stream-json
 * @param {boolean} [options.yolo] - Auto-approve all actions
 * @param {boolean} [options.readOnly] - Use Qwen plan approval mode
 * @param {string} [options.resume] - Resume session ID
 * @param {boolean} [options.continueSession] - Continue most recent session
 * @param {boolean} [options.allFiles] - Include all files in context
 * @param {string[]} [options.includeDirectories] - Directories to include
 * @param {string[]} [options.extraArgs] - Extra raw CLI args appended after typed args
 * @param {boolean} [options.skipDefaultSafetyFlags] - Do not add default bypass flags
 * @param {string[]} [options.additionalDirectories] - Same as includeDirectories (shared option name)
 * @param {string|Object} [options.mcpConfig] - MCP config path, inline JSON or object (`--mcp-config`)
 * @param {boolean} [options.jsonInput] - Read stream-json user frames from stdin (live input)
 * @param {string|Object} [options.jsonSchema] - Structured-output schema (`--json-schema`, headless only)
 * @returns {string[]} Array of CLI arguments
 */
export function buildArgs(options) {
  const {
    prompt,
    model,
    json = false,
    streamJson = true,
    includePartialMessages = false,
    yolo = true,
    readOnly = false,
    resume,
    continueSession = false,
    allFiles = false,
    includeDirectories,
    extraArgs = [],
    skipDefaultSafetyFlags = false,
    additionalDirectories,
    mcpConfig,
    jsonInput = false,
    jsonSchema,
  } = options;

  const args = [];

  // Prompt (triggers headless mode)
  if (prompt) {
    args.push('-p', prompt);
  }

  // Model configuration
  if (model) {
    const mappedModel = mapModelToId({ model });
    args.push('--model', mappedModel);
  }

  // Output format - prefer stream-json for real-time streaming
  if (streamJson) {
    args.push('--output-format', 'stream-json');
  } else if (json) {
    args.push('--output-format', 'json');
  }

  // Live input: qwen keeps reading Claude-shaped user frames and control
  // requests from stdin (requires stream-json output).
  if (jsonInput) {
    args.push('--input-format', 'stream-json');
  }

  // Include partial messages for real-time UI updates
  if (includePartialMessages && streamJson) {
    args.push('--include-partial-messages');
  }

  if (readOnly) {
    args.push('--approval-mode', 'plan');
  } else if (yolo && !skipDefaultSafetyFlags) {
    // Auto-approve all actions for autonomous execution
    args.push('--yolo');
  }

  // Session management
  if (resume) {
    args.push('--resume', resume);
  } else if (continueSession) {
    args.push('--continue');
  }

  // Context options
  if (allFiles) {
    args.push('--all-files');
  }

  for (const dir of [
    ...normalizeAdditionalDirectories(includeDirectories),
    ...normalizeAdditionalDirectories(additionalDirectories),
  ]) {
    args.push('--include-directories', dir);
  }

  if (mcpConfig !== undefined && mcpConfig !== null) {
    args.push('--mcp-config', mcpConfigArg(mcpConfig));
  }

  // A JSON literal; qwen reads a value starting with `@` as a file path.
  if (jsonSchema !== undefined && jsonSchema !== null) {
    args.push('--json-schema', jsonSchemaArg(jsonSchema));
  }

  args.push(...normalizeExtraArgs(extraArgs));

  return args;
}

/**
 * Build complete command string for Qwen Code
 * @param {Object} options - Options
 * @param {string} options.workingDirectory - Working directory
 * @param {string} [options.prompt] - User prompt
 * @param {string} [options.systemPrompt] - System prompt
 * @param {string} [options.model] - Model to use
 * @param {boolean} [options.json] - JSON output mode
 * @param {boolean} [options.streamJson] - Stream JSON output mode (NDJSON)
 * @param {boolean} [options.includePartialMessages] - Include partial messages
 * @param {boolean} [options.yolo] - Auto-approve all actions
 * @param {boolean} [options.readOnly] - Use Qwen plan approval mode
 * @param {string} [options.resume] - Resume session ID
 * @param {boolean} [options.continueSession] - Continue most recent session
 * @param {boolean} [options.allFiles] - Include all files in context
 * @param {string[]} [options.includeDirectories] - Directories to include
 * @param {string} [options.promptFile] - File containing combined prompt input
 * @param {string} [options.executable='qwen'] - Executable path/name
 * @param {Object|Array} [options.extraEnv] - Environment variables for the tool
 * @param {string[]} [options.extraArgs] - Extra raw CLI args appended after typed args
 * @param {boolean} [options.skipDefaultSafetyFlags] - Do not add default bypass flags
 * @param {boolean} [options.streamInput] - Prompt and follow-ups arrive as stdin frames
 * @param {string} [options.jsonSchemaFile] - File holding the structured-output schema
 * @returns {string} Complete command string
 */
export function buildCommand(options) {
  const {
    prompt,
    promptFile,
    streamInput = false,
    systemPrompt,
    executable = 'qwen',
    extraEnv,
    jsonSchemaFile,
    // eslint-disable-next-line no-unused-vars
    workingDirectory,
    ...argOptions
  } = options;

  // Combine system prompt with user prompt if provided
  const combinedPrompt = systemPrompt
    ? `${systemPrompt}\n\n${prompt || ''}`
    : prompt || '';
  const args = buildArgs({
    ...argOptions,
    prompt: promptFile || streamInput ? undefined : combinedPrompt,
  });
  const command =
    `${buildCommandHead({ executable, extraEnv })} ${args.map(escapeArg).join(' ')}`.trim() +
    (jsonSchemaFile ? fileContentArg('--json-schema', jsonSchemaFile) : '');

  if (promptFile && !streamInput) {
    return `cat ${escapeArg(promptFile)} | ${command}`;
  }

  return command;
}

/**
 * Parse JSON messages from Qwen Code output
 * Qwen Code outputs NDJSON (newline-delimited JSON) in stream-json mode
 * @param {Object} options - Options
 * @param {string} options.output - Raw output string
 * @returns {Object[]} Array of parsed JSON messages
 */
export function parseOutput(options) {
  return parseJsonLines(options);
}

/**
 * Extract session ID from Qwen Code output
 * @param {Object} options - Options
 * @param {string} options.output - Raw output string
 * @returns {string|null} Session ID or null
 */
export function extractSessionId(options) {
  const { output } = options;
  const messages = parseOutput({ output });

  for (const msg of messages) {
    if (msg.session_id) {
      return msg.session_id;
    }
    // Also check for sessionId format
    if (msg.sessionId) {
      return msg.sessionId;
    }
  }

  return null;
}

/**
 * Extract usage statistics from Qwen Code output
 * @param {Object} options - Options
 * @param {string} options.output - Raw output string
 * @returns {Object} Usage statistics
 */
export function extractUsage({ output }) {
  return nativeUsage('qwen', parseOutput({ output }));
}

/**
 * Detect errors in Qwen Code output
 * @param {Object} options - Options
 * @param {string} options.output - Raw output string
 * @returns {Object} Error detection result
 */
export function detectErrors(options) {
  const { output } = options;
  const messages = parseOutput({ output });

  for (const msg of messages) {
    if (msg.type === 'error' || msg.error) {
      return {
        hasError: true,
        errorType: msg.type || 'error',
        message: msg.error || msg.message || 'Unknown error',
      };
    }
  }

  return { hasError: false };
}

/**
 * Qwen Code tool configuration
 */
export const qwenTool = {
  name: 'qwen',
  displayName: 'Qwen Code CLI',
  executable: 'qwen',
  supportsJsonOutput: true,
  supportsJsonInput: true, // Qwen Code supports stream-json input format
  supportsSystemPrompt: false, // System prompt is combined with user prompt
  supportsResume: true, // Supports --resume and --continue
  supportsContinueSession: true, // Supports --continue for most recent session
  supportsYolo: true, // Supports --yolo for auto-approval
  supportsAllFiles: true, // Supports --all-files
  supportsIncludeDirectories: true, // Supports --include-directories
  supportsIncludePartialMessages: true, // Supports --include-partial-messages
  supportsReadOnly: true, // Supports --approval-mode plan
  supportsAsk: false, // No relayable per-command JSON approval handshake in headless mode
  supportsReasoningEffort: false, // No effort flag; reasoning is model configuration
  reasoningEfforts: null,
  supportsMcpConfig: true, // --mcp-config <path|json>
  supportsStrictMcpConfig: false, // No flag that drops settings.json servers
  supportsAdditionalDirectories: true, // --include-directories <dir>
  supportsAttachments: false, // Images go through liveInput content blocks
  supportsJsonSchema: true, // --json-schema <json>; result.structured_result
  supportsGateway: false, // No per-run base URL with an env-name token
  defaultModel: syncedDefaults.qwen,
  modelMap,
  mapModelToId,
  buildArgs,
  buildCommand,
  parseOutput,
  extractSessionId,
  extractUsage,
  detectErrors,
};

/**
 * Build command strings for different agent tools
 */

import { connectorArgs } from './stdio-connector.mjs';
import { resolve } from 'node:path';
import { quoteForContext } from 'command-stream';
import { buildDockerCommand } from './docker.mjs';
import { resolveToolConfig, tools } from './tools/index.mjs';
import { assertLaunchOptionsSupported } from './tools/launch-options.mjs';
import { buildChildEnvironment, escapeArg } from './tools/shell.mjs';
import { askUnsupportedError } from './permissions/index.mjs';
import {
  compatibleGatewayConfigVariable,
  compatibleGatewayModel,
} from './openai-compatible-gateway.mjs';

/**
 * Build the command for executing an agent
 * @param {Object} options - Command options
 * @param {string} options.tool - The CLI tool to use (e.g., 'claude', 'codex', 'opencode', 'agent', 'qwen', 'gemini')
 * @param {string} options.workingDirectory - Working directory path
 * @param {string} [options.prompt] - Prompt for the agent
 * @param {string} [options.promptFile] - File containing prompt input for stdin-based tools
 * @param {string} [options.systemPrompt] - System prompt for the agent
 * @param {string} [options.model] - Model to use (tool-specific)
 * @param {boolean} [options.json] - Enable JSON output mode
 * @param {string} [options.resume] - Resume session ID (tool-specific)
 * @param {string} [options.isolation] - Isolation mode: 'none', 'screen', 'docker'
 * @param {string} [options.screenName] - Screen session name (for screen isolation)
 * @param {string} [options.containerName] - Container name (for docker isolation)
 * @param {boolean} [options.detached] - Run in detached mode
 * @param {boolean} [options.readOnly] - Enforce native read-only/planning mode
 * @param {boolean} [options.planOnly] - Enforce native planning mode (where the tool distinguishes it)
 * @param {boolean} [options.approveEach] - Enforce per-command approval (ask mode)
 * @param {string} [options.reasoningEffort] - Native reasoning effort level
 * @param {number} [options.maxOutputTokens] - Native output token budget
 * @param {number} [options.temperature] - Native sampling temperature
 * @param {string|Object} [options.mcpConfig] - MCP servers (`{mcpServers}`, inline JSON or path)
 * @param {boolean} [options.strictMcpConfig] - Use only the `mcpConfig` servers
 * @param {string[]} [options.additionalDirectories] - Extra workspace directories
 * @param {string[]} [options.attachments] - Files attached to the prompt
 * @param {string|Object} [options.jsonSchema] - Structured-output JSON Schema
 * @param {{baseUrl?: string, router?: string, tokenEnv: string}} [options.gateway] - API gateway
 * @param {Object} [options.toolOverrides] - Tool configuration fields that
 *   replace the registered ones (see `resolveToolConfig`)
 * @returns {string} The command string
 */
export function buildAgentCommand(options) {
  const {
    tool,
    workingDirectory: directory,
    prompt,
    promptFile,
    systemPrompt,
    model,
    json,
    resume,
    isolation = 'none',
    screenName,
    containerName,
    detached = false,
    dockerImage,
    dockerNetwork,
    dockerMemory,
    dockerCpus,
    dockerArgs,
    dockerKeepContainer,
    dockerTty = process.stdout.isTTY === true && !json,
    dockerCidFile,
    readOnly = false,
    planOnly = false,
    approveEach = false,
    toolOverrides,
    ...toolOptions
  } = options;

  const workingDirectory =
    isolation === 'docker' ? resolve(directory) : directory;

  // A planning request implies a read-only restriction for tools that do not
  // distinguish the two modes.
  const readOnlyRequested = readOnly || planOnly;
  // Build base command using tool-specific builder if available
  let baseCommand;
  const toolConfig = resolveToolConfig({ toolName: tool, toolOverrides });
  assertLaunchOptionsSupported({
    tool,
    toolConfig,
    tools,
    requested: toolOptions,
    resume,
  });

  assertPermissionModesSupported({
    tool,
    toolConfig,
    readOnly: readOnlyRequested,
    planOnly,
    approveEach,
  });
  assertStagedInputFiles(toolOptions);

  const protocolArgs = connectorArgs(options);
  if (protocolArgs) {
    baseCommand = [
      connectorExecutable(toolOptions, toolConfig),
      ...protocolArgs,
    ]
      .map(escapeArg)
      .join(' ');
  } else if (toolConfig?.buildCommand) {
    // Use tool-specific command builder
    baseCommand = toolConfig.buildCommand({
      workingDirectory,
      prompt,
      promptFile,
      systemPrompt,
      model: compatibleGatewayModel(tool, toolOptions.gateway, model),
      json,
      resume,
      readOnly: readOnlyRequested,
      planOnly,
      approveEach,
      ...toolOptions,
    });
  } else {
    // Unknown tool or no tool-specific builder: use generic command builder
    baseCommand = buildToolCommand({
      tool,
      workingDirectory,
      prompt,
      systemPrompt,
    });
  }

  // Wrap in bash -c with working directory change
  const fullCommand = `bash -c "cd ${escapeForBashC(escapeArg(workingDirectory))} && ${escapeForBashC(baseCommand)}"`;

  if (isolation === 'docker') {
    return buildDockerCommand(fullCommand, {
      containerName,
      workingDirectory,
      detached,
      dockerImage,
      dockerNetwork,
      dockerMemory,
      dockerCpus,
      dockerArgs,
      dockerKeepContainer,
      dockerTty,
      dockerCidFile,
      readOnly: readOnlyRequested,
      inputDirectory: toolOptions.inputDirectory,
      streamInput: toolOptions.streamInput,
      envNames: dockerEnvNames(tool, toolOptions),
      files: [
        promptFile,
        toolOptions.jsonSchemaFile,
        toolOptions.stagedMcpFile,
        toolOptions.systemPromptFile,
        toolOptions.appendSystemPromptFile,
        toolOptions.inputDirectory,
      ],
    });
  }
  if (isolation === 'screen') {
    return buildScreenCommand({
      baseCommand: fullCommand,
      screenName,
      detached,
    });
  }
  return fullCommand;
}

function connectorExecutable(options, toolConfig) {
  return options.executable || toolConfig.executable;
}

function assertStagedInputFiles({ inputFiles }) {
  if (inputFiles?.length) {
    throw new Error('Use agent().start() to stage inputFiles');
  }
}

/**
 * Reject read-only or ask mode for tools that cannot enforce it.
 * @param {Object} options - Options
 * @param {string} options.tool - Tool name
 * @param {Object|null} options.toolConfig - Resolved tool configuration
 * @param {boolean} options.readOnly - Read-only (or planning) requested
 * @param {boolean} options.approveEach - Ask mode requested
 */
export function assertPermissionModesSupported({
  tool,
  toolConfig,
  readOnly,
  planOnly,
  approveEach,
}) {
  if (
    readOnly &&
    !toolConfig?.supportsReadOnly &&
    !(planOnly && toolConfig?.supportsPlanOnly)
  ) {
    throw new Error(readOnlyUnsupportedError(tool));
  }
  if (approveEach && !toolConfig?.supportsAsk) {
    throw new Error(askUnsupportedError({ tool }));
  }
}

/**
 * Build the standard error for tools without enforceable read-only mode.
 * @param {string} tool - Tool name
 * @returns {string} Error message
 */
function readOnlyUnsupportedError(tool) {
  return `Tool "${tool}" does not support enforceable read-only mode. Choose one of: claude, codex, opencode, gemini, qwen, agent; or run without --read-only.`;
}

/**
 * Build the base tool command (generic)
 * @param {Object} options - Options
 * @param {string} options.tool - Tool name
 * @param {string} options.workingDirectory - Working directory
 * @param {string} [options.prompt] - Prompt
 * @param {string} [options.systemPrompt] - System prompt
 * @returns {string} Base command
 */
function buildToolCommand(options) {
  const { tool, prompt, systemPrompt } = options;
  let toolCommand = tool;

  if (prompt) {
    toolCommand += ` --prompt ${escapeArg(prompt)}`;
  }

  if (systemPrompt) {
    toolCommand += ` --system-prompt ${escapeArg(systemPrompt)}`;
  }

  return toolCommand;
}

/**
 * Build screen isolation command
 * @param {Object} options - Options
 * @param {string} options.baseCommand - Base command to wrap
 * @param {string} [options.screenName] - Screen session name
 * @param {boolean} [options.detached] - Detached mode
 * @returns {string} Screen command
 */
function buildScreenCommand(options) {
  const { baseCommand, screenName, detached = false } = options;
  const sessionName = screenName || `agent-${Date.now()}`;

  if (detached) {
    // Start detached screen session
    return `screen -dmS "${sessionName}" bash -c '${escapeQuotes(baseCommand)}'`;
  } else {
    // Start attached screen session
    return `screen -S "${sessionName}" bash -c '${escapeQuotes(baseCommand)}'`;
  }
}

/**
 * Names of the variables a docker run forwards from the spawn environment:
 * everything set through `extraEnv` or an explicit `env` map, plus the
 * gateway token variable.
 * @param {Object} toolOptions - Tool options
 * @returns {string[]} Variable names
 */
function dockerEnvNames(tool, toolOptions) {
  const names = Object.keys(
    buildChildEnvironment({
      extraEnv: toolOptions.extraEnv,
      env: toolOptions.env,
      inheritEnv: false,
    })
  );
  const tokenEnv = toolOptions.gateway?.tokenEnv;
  const configVariable = compatibleGatewayConfigVariable(
    tool,
    toolOptions.gateway
  );
  for (const name of [
    tokenEnv,
    configVariable,
    ...(toolOptions.webEnvironmentNames ?? []),
  ]) {
    if (name && !names.includes(name)) {
      names.push(name);
    }
  }
  return names;
}

/**
 * Build stop command for screen sessions
 * @param {string} screenName - Screen session name
 * @returns {string} Stop command
 */
export function buildScreenStopCommand(screenName) {
  return `screen -S "${screenName}" -X quit`;
}

/**
 * Build stop command for docker containers
 * @param {string} containerName - Container name
 * @returns {string} Stop command
 */
export function buildDockerStopCommand(containerName) {
  return `docker stop -- ${escapeArg(containerName)}`;
}

// The same quoting rules command-stream audits for `bash -c` strings.

/**
 * Escape quotes in strings for shell commands (single quotes)
 * @param {string} str - String to escape
 * @returns {string} Escaped string
 */
function escapeQuotes(str) {
  return str ? quoteForContext(str, 'single') : '';
}

/**
 * Escape strings for use inside bash -c "..."
 * @param {string} str - String to escape
 * @returns {string} Escaped string
 */
function escapeForBashC(str) {
  return str ? quoteForContext(str, 'double') : '';
}

/**
 * Build stdin piping command for tools that accept input via stdin
 * @param {Object} options - Options
 * @param {string} options.input - Input to pipe
 * @param {string} options.command - Command to pipe to
 * @returns {string} Piped command
 */
export function buildPipedCommand(options) {
  const { input, command } = options;
  const escapedInput = escapeQuotes(input);
  return `printf '%s' '${escapedInput}' | ${command}`;
}

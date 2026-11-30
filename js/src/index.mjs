/**
 * Agent Commander - Main library interface
 * A JavaScript library to control agents enclosed in CLI commands
 *
 * Supports multiple CLI agents:
 * - claude: Anthropic Claude Code CLI
 * - codex: OpenAI Codex CLI
 * - opencode: OpenCode CLI
 * - agent: @link-assistant/agent (OpenCode fork with native permission modes)
 * - qwen: Qwen Code CLI
 * - gemini: Gemini CLI
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildAgentCommand,
  buildScreenStopCommand,
  buildDockerStopCommand,
} from './command-builder.mjs';
import {
  executeCommand,
  executeDetached,
  setupSignalHandler,
  startCommand,
} from './executor.mjs';
import { isToolSupported, resolveToolConfig, tools } from './tools/index.mjs';
import { buildChildEnvironment } from './tools/shell.mjs';
import {
  assertLaunchOptionsSupported,
  definedLaunchOptions,
  jsonSchemaArg,
  normalizeGateway,
} from './tools/launch-options.mjs';
import { createOutputStream, createInputStream } from './streaming/index.mjs';
import { stringifyNdjsonLine } from './streaming/ndjson.mjs';
import { parseJsonRecords } from './streaming/json-records.mjs';
import { buildNormalizedResultMetadata } from './result-metadata.mjs';
import {
  applyCodexRolloutUsageLimit,
  applyCodexRolloutContextUsage,
  applyCodexRolloutUsageWindows,
} from './codex-rollout.mjs';
import { applyClaudeTranscriptUsageLimit } from './claude-transcript.mjs';
import { requireCompletedResult } from './completion.mjs';
import { authRefusalStatus } from './api-status.mjs';
import {
  createStdoutMessageReader,
  hasFinalResult,
  waitForExitAfterResult,
} from './result-close.mjs';
import { PermissionRelay, askUnsupportedError } from './permissions/index.mjs';
import {
  buildInterruptFrame,
  buildUserInputFrame,
  liveInputUnsupportedError,
  supportsLiveInput,
} from './live-input.mjs';

const PROMPT_FILE_TOOLS = new Set([
  'claude',
  'codex',
  'opencode',
  'agent',
  'qwen',
  'gemini',
]);

/** Tools whose structured-output schema `agent()` passes through a file. */
const SCHEMA_FILE_TOOLS = new Set(['claude', 'codex', 'qwen']);

/**
 * Determine whether the tool can read prompt input from stdin.
 * @param {string} toolName - Tool name
 * @returns {boolean} True when prompt files can be piped into the tool
 */
function supportsPromptFileInput(toolName) {
  return PROMPT_FILE_TOOLS.has(toolName);
}

/**
 * Build the prompt content to write to a temporary stdin file.
 * @param {Object} options - Options
 * @param {string} options.toolName - Tool name
 * @param {string} [options.prompt] - User prompt
 * @param {string} [options.systemPrompt] - System prompt
 * @returns {string} Prompt file content
 */
function buildPromptFileContent(options) {
  const { toolName, prompt, systemPrompt } = options;

  if (toolName === 'claude') {
    return prompt || '';
  }

  return systemPrompt ? `${systemPrompt}\n\n${prompt || ''}` : prompt || '';
}

/**
 * Return true when a temporary prompt file should replace inline shell input.
 * @param {Object} options - Options
 * @param {string} options.toolName - Tool name
 * @param {string} [options.prompt] - User prompt
 * @param {string} [options.systemPrompt] - System prompt
 * @param {string} [options.promptFile] - Existing prompt file
 * @param {boolean} [options.dryRun] - Dry-run mode
 * @returns {boolean} True when a temporary prompt file should be created
 */
function shouldCreatePromptFile(options) {
  const { toolName, prompt, systemPrompt, promptFile, dryRun } = options;

  if (dryRun || promptFile || !supportsPromptFileInput(toolName)) {
    return false;
  }

  if (toolName === 'claude') {
    return Boolean(prompt);
  }

  return Boolean(prompt || systemPrompt);
}

/**
 * Parse JSON messages from output if the tool supports it
 * @param {Object} options - Options
 * @param {string} options.output - Raw output to parse
 * @param {Object} [options.toolConfig] - Tool configuration with an optional parser
 * @returns {Array|null} Array of parsed JSON messages or null if parsing fails
 */
function parseJsonMessages(options) {
  const { output, toolConfig } = options;

  // If we have a tool-specific parser, use it
  if (toolConfig?.parseOutput) {
    return toolConfig.parseOutput({ output });
  }

  // Default parsing logic: NDJSON, pretty-printed, or concatenated records
  const messages = parseJsonRecords(output).flatMap((value) =>
    Array.isArray(value) ? value : [value]
  );
  return messages.length > 0 ? messages : null;
}

/**
 * Create an agent controller
 * @param {Object} options - Agent configuration
 * @param {string} options.tool - CLI tool to use (e.g., 'claude', 'codex', 'opencode', 'agent', 'qwen', 'gemini')
 * @param {string} options.workingDirectory - Working directory for the agent
 * @param {string} [options.prompt] - Prompt for the agent
 * @param {string} [options.promptFile] - File containing prompt input for stdin-based tools
 * @param {string} [options.systemPrompt] - System prompt for the agent
 * @param {string} [options.model] - Model to use (tool-specific)
 * @param {string} [options.isolation='none'] - Isolation mode: 'none', 'screen', 'docker'
 * @param {string} [options.screenName] - Screen session name (for screen isolation)
 * @param {string} [options.containerName] - Container name (for docker isolation)
 * @param {boolean} [options.json=false] - Enable JSON output mode
 * @param {string} [options.resume] - Resume a previous session (tool-specific)
 * @param {boolean} [options.readOnly=false] - Enforce native read-only/planning mode
 * @param {boolean} [options.planOnly=false] - Enforce native planning mode (where the tool distinguishes it)
 * @param {boolean} [options.approveEach=false] - Enforce per-command approval (ask mode)
 * @param {Function} [options.onPermissionRequest] - async (normalizedRequest) => 'once'|'always'|'reject';
 *   when provided together with approveEach for a relay-capable tool, native permission requests are
 *   normalized, relayed to this callback, and the decision is forwarded to the tool's stdin
 * @param {string} [options.reasoningEffort] - Native reasoning effort / variant level
 * @param {number} [options.maxOutputTokens] - Native output token budget
 * @param {number} [options.temperature] - Native sampling temperature
 * @param {string|Object} [options.mcpConfig] - MCP servers: config path, inline JSON or `{mcpServers}` object
 * @param {boolean} [options.strictMcpConfig=false] - Use only the servers from `mcpConfig`
 * @param {string|string[]} [options.additionalDirectories] - Extra directories the agent may access
 * @param {string|string[]} [options.attachments] - Files attached to the prompt (codex images, opencode files)
 * @param {string|Object} [options.jsonSchema] - JSON Schema the final answer must match (claude, qwen `--json-schema`; codex `--output-schema`); read it from `metadata.structuredOutput`
 * @param {{baseUrl?: string, router?: string, tokenEnv: string}} [options.gateway] - Route the tool
 *   through an API gateway (claude, codex): `baseUrl` as is, or the link-assistant/router
 *   origin `router` plus the tool's service path. `tokenEnv` names the variable holding the
 *   token; it is inherited even with `inheritEnv`/`env` and its value never reaches argv
 * @param {boolean} [options.failFastOnAuthError] - Stop the run as soon as the tool reports
 *   a retry of an API request refused with 401 or 403 (Claude `api_retry` events) and
 *   report `errorType: 'auth_refused'` with the status in `metadata.apiErrorStatus`
 *   instead of retrying until the caller's timeout. Defaults to `true` with a `gateway`
 *   (its token cannot change during the run), `false` otherwise
 * @param {boolean} [options.liveInput=false] - Keep stdin open as a stream-json channel so
 *   `sendMessage()` / `interrupt()` can reach the running session (claude, qwen, agent)
 * @param {boolean} [options.handleSignals=true] - Stop the run on SIGINT/SIGTERM of the
 *   host process (non-detached runs without isolation). Library hosts that own shutdown
 *   pass `false` and call `cancel()` themselves; `start({ signalHandlers })` overrides it per run
 * @param {Object} [options.toolOptions] - Additional tool-specific options. Child
 *   environment: `extraEnv` (add / `null` removes), `env` (explicit replacement map) and
 *   `inheritEnv` (`true` default, `false`, or an allowlist of names). Values are passed
 *   through the spawn environment, never on the command line
 * @param {Object} [options.toolOverrides] - Replace parts of the tool configuration for this run:
 *   `buildCommand`, `parseOutput`, `extractSessionId`, `extractUsage`, `detectErrors`, `executable`
 *   or any `supports*` capability flag. A `buildCommand` also drives a tool that is not registered.
 * @returns {Object} Agent controller with start, stop, and utility methods
 */
export function agent(options) {
  const {
    tool,
    workingDirectory,
    prompt,
    promptFile,
    systemPrompt,
    model,
    isolation = 'none',
    screenName,
    containerName,
    json = false,
    resume,
    readOnly = false,
    planOnly = false,
    approveEach = false,
    onPermissionRequest,
    reasoningEffort,
    maxOutputTokens,
    temperature,
    mcpConfig,
    strictMcpConfig = false,
    additionalDirectories,
    attachments,
    jsonSchema,
    gateway: gatewayOption,
    failFastOnAuthError: failFastOption,
    liveInput = false,
    handleSignals = true,
    toolOptions = {},
    toolOverrides,
  } = options;

  // Validate required options
  if (!tool) {
    throw new Error('tool is required');
  }
  if (!workingDirectory) {
    throw new Error('workingDirectory is required');
  }
  if (isolation === 'screen' && !screenName) {
    throw new Error('screenName is required for screen isolation');
  }
  if (isolation === 'docker' && !containerName) {
    throw new Error('containerName is required for docker isolation');
  }

  // Get tool configuration if available
  const toolConfig =
    resolveToolConfig({ toolName: tool, toolOverrides }) ?? null;

  // Live per-command approval relay is active only when ask mode is requested,
  // a decision callback is supplied, and the tool exposes a relayable protocol.
  const relayActive = Boolean(
    approveEach &&
    typeof onPermissionRequest === 'function' &&
    toolConfig &&
    toolConfig.supportsAsk
  );

  // Both the relay and live input write NDJSON frames to the child's stdin.
  const streamingInput = relayActive || liveInput;

  let processHandle = null;
  let inputOpen = false;
  let messagesAtLastInput = 0;
  let removeSignalHandler = null;
  let command = null;
  let outputStream = null;
  let permissionRelay = null;
  let sessionId = null;
  let promptTempDir = null;
  // Child environment: `extraEnv`, `env` and `inheritEnv` configure the
  // spawn, not the tool's command line.
  // The gateway token variable is always inherited (issue #65), so a host
  // that narrows `inheritEnv` does not have to list it again.
  const gateway = toolOptions.gateway ?? gatewayOption;
  const gatewayTokenEnv =
    gateway !== undefined && gateway !== null && gateway !== false
      ? normalizeGateway(gateway, tool).tokenEnv
      : null;
  // A gateway token is fixed for the run, so a 401/403 cannot recover
  // (issue #69).
  const failFastOnAuthError =
    typeof failFastOption === 'boolean'
      ? failFastOption
      : gatewayTokenEnv !== null;
  // The `api_retry` event on which the run was stopped
  let authRefusal = null;
  const structuredOutputRequested =
    (jsonSchema ?? toolOptions.jsonSchema ?? null) !== null;
  const childEnvOptions = {
    extraEnv: toolOptions.extraEnv,
    env: toolOptions.env,
    inheritEnv: toolOptions.inheritEnv,
    passEnv: gatewayTokenEnv ? [gatewayTokenEnv] : [],
  };
  // Validate early: a bad env option fails before anything is spawned.
  buildChildEnvironment(childEnvOptions);

  const ensurePromptTempDir = async () => {
    if (!promptTempDir) {
      promptTempDir = await mkdtemp(join(tmpdir(), 'agent-commander-'));
    }
    return promptTempDir;
  };

  const writePrivateFile = async (name, content) => {
    const file = join(await ensurePromptTempDir(), name);
    await writeFile(file, content, { mode: 0o600 });
    return file;
  };

  /**
   * Move private or large values off the `bash -c` command line into 0600
   * files in the run's temporary directory (issue #60): the Claude system
   * prompts become `--system-prompt-file` / `--append-system-prompt-file`,
   * and the structured-output schema is read from a file. Custom
   * `toolOverrides.buildCommand` builders keep the inline values.
   * @param {Object} commandOptions - Options for `buildAgentCommand`
   */
  const moveInlineValuesToFiles = async (commandOptions) => {
    if (toolOverrides?.buildCommand) {
      return;
    }
    if (tool === 'claude') {
      if (commandOptions.systemPrompt && !commandOptions.systemPromptFile) {
        commandOptions.systemPromptFile = await writePrivateFile(
          'system-prompt.txt',
          commandOptions.systemPrompt
        );
        delete commandOptions.systemPrompt;
      }
      if (
        commandOptions.appendSystemPrompt &&
        !commandOptions.appendSystemPromptFile
      ) {
        commandOptions.appendSystemPromptFile = await writePrivateFile(
          'append-system-prompt.txt',
          commandOptions.appendSystemPrompt
        );
        delete commandOptions.appendSystemPrompt;
      }
    }
    if (
      SCHEMA_FILE_TOOLS.has(tool) &&
      commandOptions.jsonSchema !== undefined &&
      commandOptions.jsonSchema !== null
    ) {
      commandOptions.jsonSchemaFile = await writePrivateFile(
        'schema.json',
        jsonSchemaArg(commandOptions.jsonSchema)
      );
      delete commandOptions.jsonSchema;
    }
  };

  const cleanupPromptTempDir = async () => {
    if (!promptTempDir) {
      return;
    }

    const dir = promptTempDir;
    promptTempDir = null;
    await rm(dir, { recursive: true, force: true });
  };

  const preparePromptFile = async (startOptions) => {
    if (
      !shouldCreatePromptFile({
        toolName: tool,
        prompt,
        systemPrompt,
        promptFile,
        dryRun: startOptions.dryRun,
      })
    ) {
      return promptFile;
    }

    return writePrivateFile(
      'prompt.txt',
      buildPromptFileContent({ toolName: tool, prompt, systemPrompt })
    );
  };

  /**
   * Start the agent (non-blocking)
   * @param {Object} [startOptions] - Start options
   * @param {boolean} [startOptions.dryRun] - If true, just show the command
   * @param {boolean} [startOptions.detached] - Run in detached mode
   * @param {boolean} [startOptions.attached=true] - Stream the tool's output to
   *   this process's stdout/stderr; library callers usually pass `false`
   * @param {boolean} [startOptions.signalHandlers] - Install the shared
   *   SIGINT/SIGTERM handler for this run (defaults to `handleSignals`)
   * @param {Function} [startOptions.onMessage] - Callback for JSON messages (streaming)
   * @param {Function} [startOptions.onOutput] - Callback for raw output chunks
   * @returns {Promise<void>} Resolves when process is started (not when it exits)
   */
  const start = async (startOptions = {}) => {
    const {
      dryRun = false,
      detached = false,
      attached = true,
      signalHandlers = handleSignals,
      onMessage,
      onOutput,
    } = startOptions;

    const launchOptions = {
      ...definedLaunchOptions({
        reasoningEffort,
        mcpConfig,
        strictMcpConfig,
        additionalDirectories,
        attachments,
        jsonSchema,
        gateway,
      }),
      maxOutputTokens,
      temperature,
      ...toolOptions,
    };
    assertLaunchOptionsSupported({
      tool,
      toolConfig,
      tools,
      requested: {
        maxOutputTokens: launchOptions.maxOutputTokens,
        temperature: launchOptions.temperature,
        gateway: launchOptions.gateway,
      },
    });
    // The token is read by the tool from its environment; fail before any
    // side effect when the host did not provide it.
    if (
      gatewayTokenEnv &&
      !dryRun &&
      !buildChildEnvironment(childEnvOptions)[gatewayTokenEnv]
    ) {
      throw new Error(
        `gateway.tokenEnv: environment variable ${gatewayTokenEnv} is not set or empty`
      );
    }

    // Fail clearly (before any filesystem side effects such as writing the
    // temporary prompt file) when ask mode is requested for a tool that has no
    // drivable per-command approval protocol — same pattern as `--read-only`.
    if (approveEach && !(toolConfig && toolConfig.supportsAsk)) {
      throw new Error(askUnsupportedError({ tool }));
    }
    if (liveInput && !supportsLiveInput(toolConfig)) {
      throw new Error(liveInputUnsupportedError({ tool }));
    }
    if (liveInput && !dryRun && (detached || isolation !== 'none')) {
      throw new Error(
        'liveInput needs an attached run without isolation (stdin is piped to the tool).'
      );
    }

    // Create output stream for JSON parsing if in JSON mode, callbacks are
    // provided, or a live permission relay is active (the relay inspects every
    // parsed message looking for native permission requests).
    if (json || onMessage || streamingInput) {
      outputStream = createOutputStream({
        onMessage: (data) => {
          if (onMessage) {
            onMessage(data.message);
          }
          watchAuthRefusal(data.message);
          if (permissionRelay) {
            // Relay native permission requests to the consumer and forward the
            // decision to the tool's stdin. Errors must not break the stream.
            Promise.resolve(
              permissionRelay.handleMessage({ message: data.message })
            ).catch(() => {});
          }
        },
      });
    }

    try {
      // In relay mode the prompt is delivered as the initial NDJSON user frame
      // over stdin, so no temporary prompt file is created or piped.
      const preparedPromptFile = streamingInput
        ? undefined
        : await preparePromptFile({ dryRun });
      const promptHandledByTempFile = preparedPromptFile && !promptFile;

      // Build the command with tool-specific options
      const commandOptions = {
        tool,
        workingDirectory,
        prompt: promptHandledByTempFile ? undefined : prompt,
        promptFile: preparedPromptFile,
        systemPrompt:
          promptHandledByTempFile && tool !== 'claude'
            ? undefined
            : systemPrompt,
        isolation,
        screenName,
        containerName,
        detached,
        readOnly,
        planOnly,
        approveEach,
        toolOverrides,
      };

      // Add tool-specific options if tool is known
      if (toolConfig) {
        commandOptions.model = model;
        commandOptions.json = json;
        commandOptions.resume = resume;
        Object.assign(commandOptions, launchOptions);
      }

      // When relaying per-command approvals or accepting live input, force a
      // streaming JSON channel in both directions: the tool emits events (and
      // permission requests) on stdout and reads the prompt, follow-up
      // messages and decisions as NDJSON frames on stdin.
      if (streamingInput) {
        commandOptions.json = true;
        commandOptions.jsonInput = true;
        commandOptions.streamInput = true;
      }

      if (!dryRun) {
        await moveInlineValuesToFiles(commandOptions);
      }

      command = buildAgentCommand(commandOptions);
      // Variable values reach the child through the spawn environment, never
      // through the command line (issue #60).
      const env = buildChildEnvironment(childEnvOptions);

      if (dryRun) {
        console.log('Dry run - command that would be executed:');
        console.log(command);
        return;
      }

      // Setup signal handler for graceful shutdown
      if (signalHandlers && !detached && isolation === 'none') {
        removeSignalHandler = setupSignalHandler(async () => {
          processHandle?.terminate();
          if (processHandle?.waitForExit) {
            await processHandle.waitForExit();
          }
          await cleanupPromptTempDir();
        });
      }

      if (detached) {
        // For detached mode, use executeDetached
        processHandle = await executeDetached(command, { env });
        console.log(`Agent started in detached mode`);
        if (isolation === 'screen') {
          console.log(`Screen session: ${screenName}`);
        } else if (isolation === 'docker') {
          console.log(`Container: ${containerName}`);
        }
      } else {
        // For attached mode, start command without waiting
        const commandOptions = {
          attached,
          pipeStdin: streamingInput,
          env,
        };

        // Add output handling for streaming
        if (onOutput) {
          commandOptions.onStdout = (chunk) => {
            onOutput({ type: 'stdout', data: chunk });
            if (outputStream) {
              outputStream.process({ chunk });
            }
          };
          commandOptions.onStderr = (chunk) => {
            onOutput({ type: 'stderr', data: chunk });
          };
        } else if (outputStream) {
          commandOptions.onStdout = (chunk) => {
            outputStream.process({ chunk });
          };
        }

        processHandle = await startCommand(command, commandOptions);
        // A refusal parsed before the handle was assigned stops it now.
        authRefusal && processHandle.terminate?.();

        // Establish the live permission relay: it writes normalized decisions
        // to the child's stdin as NDJSON frames.
        if (relayActive) {
          permissionRelay = new PermissionRelay({
            tool,
            onRequest: onPermissionRequest,
            write: (line) => processHandle.writeStdin(line),
          });
        }

        // Kick off the turn by sending the user prompt as the first frame.
        if (streamingInput) {
          inputOpen = true;
          writeInputFrame(
            buildUserInputFrame({ tool, content: prompt, systemPrompt })
          );
        }
      }
    } catch (error) {
      await cleanupPromptTempDir();
      throw error;
    }
  };

  /**
   * Stop a run whose credential the endpoint refuses (issue #69): the tool
   * would retry the same 401/403 until the caller's own timeout.
   * @param {Object} event - The `api_retry` event carrying the status
   */
  const watchAuthRefusal = (event) => {
    if (failFastOnAuthError && !authRefusal && authRefusalStatus(event)) {
      authRefusal = event;
      endInput();
      processHandle?.terminate?.();
    }
  };

  const writeInputFrame = (frame) => {
    if (!inputOpen || !processHandle?.writeStdin) {
      throw new Error(
        liveInput || relayActive
          ? 'Agent input is closed (not started, ended, or stopped)'
          : 'Agent was not started with liveInput'
      );
    }
    messagesAtLastInput = currentMessages().length;
    return processHandle.writeStdin(stringifyNdjsonLine({ value: frame }));
  };

  /**
   * Queue a follow-up user message into the running session. The tool reads
   * it after (or, for Claude, alongside) the current turn.
   * @param {string|Object[]} content - Text, or content blocks for Claude and Qwen
   * @returns {boolean} True when the frame was written
   */
  const sendMessage = (content) =>
    writeInputFrame(buildUserInputFrame({ tool, content }));

  /**
   * Ask Claude or Qwen to end the running turn; queued messages still run.
   * @returns {boolean} True when the frame was written
   */
  const interrupt = () => writeInputFrame(buildInterruptFrame({ tool }));

  /**
   * Close stdin: the tool finishes the queued input and exits.
   */
  const endInput = () => {
    if (inputOpen) {
      inputOpen = false;
      processHandle?.endStdin?.();
    }
  };

  // A relay still has to answer permission requests of the last turn, so it
  // keeps stdin open until that turn reports its final result.
  const endInputAfterLastTurn = async () => {
    if (!inputOpen) {
      return;
    }
    if (relayActive) {
      while (
        processHandle.getOutput?.().hasExited !== true &&
        !hasFinalResult(tool, currentMessages().slice(messagesAtLastInput))
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    endInput();
  };

  /**
   * Stop the agent and collect output
   * @param {Object} [stopOptions] - Stop options
   * @param {boolean} [stopOptions.dryRun] - If true, just show the command
   * @param {number} [stopOptions.closeTimeoutMs] - Stop a process that stays
   *   this long after its final result (no isolation only); waits forever
   *   when omitted
   * @param {number} [stopOptions.backgroundWaitMs] - Extra time granted while
   *   Claude background tasks still run; leaves them to Claude's own print
   *   wait ceiling when omitted
   * @returns {Promise<Object>} Result with exitCode, output, session info, usage, and metadata
   */
  const stop = async (stopOptions = {}) => {
    const { dryRun = false, closeTimeoutMs, backgroundWaitMs } = stopOptions;

    // For isolation modes, send stop command
    if (isolation === 'screen' || isolation === 'docker') {
      let stopCommand;
      if (isolation === 'screen') {
        if (!screenName) {
          throw new Error('screenName is required to stop screen session');
        }
        stopCommand = buildScreenStopCommand(screenName);
      } else if (isolation === 'docker') {
        if (!containerName) {
          throw new Error('containerName is required to stop docker container');
        }
        stopCommand = buildDockerStopCommand(containerName);
      }

      if (dryRun) {
        console.log('Dry run - command that would be executed:');
        console.log(stopCommand);
        return {
          exitCode: 0,
          output: { plain: '', parsed: null },
          metadata: buildNormalizedResultMetadata({
            tool,
            exitCode: 0,
            plainOutput: '',
            parsedOutput: null,
            sessionId: null,
            usage: null,
            toolConfig,
          }),
        };
      }

      try {
        const result = await executeCommand(stopCommand, {
          dryRun,
          attached: true,
        });
        const metadata = buildNormalizedResultMetadata({
          tool,
          exitCode: result.exitCode,
          plainOutput: result.stdout,
          parsedOutput: null,
          sessionId: null,
          usage: null,
          toolConfig,
        });
        return {
          exitCode: result.exitCode,
          output: {
            plain: result.stdout,
            parsed: null, // Stop commands don't produce parsed output
          },
          metadata,
        };
      } finally {
        await cleanupPromptTempDir();
      }
    }

    // For no isolation, wait for process to complete and collect output
    if (isolation === 'none') {
      if (!processHandle) {
        throw new Error('Agent not started or already stopped');
      }

      try {
        await endInputAfterLastTurn();
        // Wait for the process to exit, closing it when it outlives its result
        const waited = await waitForExitAfterResult({
          tool,
          waitForExit: () => processHandle.waitForExit(),
          terminate: () => processHandle.terminate(),
          readMessages: currentMessages,
          closeTimeoutMs,
          backgroundWaitMs,
        });
        const exitCode = waited.exitCode;
        const terminatedAfterResult =
          stopOptions.terminatedAfterResult === true ||
          waited.terminatedAfterResult;
        const { stdout, stderr, signal } = processHandle.getOutput();

        // Combine stdout and stderr for plain output
        const plainOutput = stdout + (stderr ? `\n${stderr}` : '');

        // Flush output stream if we have one
        if (outputStream) {
          outputStream.flush();
        }

        // Try to parse JSON messages (use output stream messages if available, otherwise parse)
        // A caller's parser replaces the streamed messages too.
        let parsedOutput;
        if (toolOverrides?.parseOutput) {
          parsedOutput = toolOverrides.parseOutput({ output: stdout });
        } else if (outputStream && outputStream.getMessages().length > 0) {
          parsedOutput = outputStream.getMessages();
        } else {
          parsedOutput = parseJsonMessages({ output: stdout, toolConfig });
        }

        // Extract session ID if tool supports it
        if (toolConfig && toolConfig.extractSessionId) {
          sessionId = toolConfig.extractSessionId({ output: stdout });
        }

        // Extract usage if tool supports it
        let usage = null;
        if (toolConfig && toolConfig.extractUsage) {
          usage = toolConfig.extractUsage({ output: stdout });
        }

        // Clean up signal handler
        if (removeSignalHandler) {
          removeSignalHandler();
          removeSignalHandler = null;
        }

        const metadata = buildNormalizedResultMetadata({
          tool,
          exitCode,
          signal,
          plainOutput,
          parsedOutput,
          sessionId,
          usage,
          toolConfig,
          terminatedAfterResult,
          structuredOutputRequested,
          authRefusal,
        });
        // Codex and Claude can leave a usage limit only in their session files
        // (hive-mind#3570); only variables set via env / extraEnv count.
        const runEnv = buildChildEnvironment({
          ...childEnvOptions,
          inheritEnv: false,
        });
        const rolloutOptions = runEnv.CODEX_HOME
          ? { codexHome: runEnv.CODEX_HOME }
          : {};
        await applyCodexRolloutUsageLimit(metadata, rolloutOptions);
        await applyCodexRolloutUsageWindows(metadata, rolloutOptions);
        await applyCodexRolloutContextUsage(metadata, rolloutOptions);
        if ((json || tool === 'agent') && isToolSupported({ toolName: tool })) {
          requireCompletedResult(metadata, tool, parsedOutput || []);
        }
        await applyClaudeTranscriptUsageLimit(metadata, {
          workingDirectory,
          ...(runEnv.CLAUDE_CONFIG_DIR
            ? { claudeConfigDir: runEnv.CLAUDE_CONFIG_DIR }
            : {}),
        });

        return {
          exitCode,
          output: {
            plain: plainOutput,
            parsed: parsedOutput,
          },
          sessionId,
          usage,
          metadata,
        };
      } finally {
        removeSignalHandler?.();
        removeSignalHandler = null;
        await cleanupPromptTempDir();
      }
    }

    throw new Error(`Unsupported isolation mode: ${isolation}`);
  };

  /**
   * Get the current session ID (if available)
   * @returns {string|null} Session ID or null
   */
  const getSessionId = () => sessionId;

  let readStdoutMessages = null;
  // Events seen so far, from the output stream or from the raw stdout
  const currentMessages = () => {
    if (outputStream) {
      return outputStream.getMessages();
    }
    if (!processHandle?.getOutput) {
      return [];
    }
    readStdoutMessages ??= createStdoutMessageReader(
      () => processHandle.getOutput().stdout
    );
    return readStdoutMessages();
  };

  /**
   * Get all collected messages from the output stream
   * @returns {Object[]} Array of parsed messages
   */
  const getMessages = () => {
    if (outputStream) {
      return outputStream.getMessages();
    }
    return [];
  };

  /**
   * Get tool configuration
   * @returns {Object|null} Tool configuration or null
   */
  const getToolConfig = () => toolConfig;

  /**
   * Stop the agent now and collect output. A process stopped after its final
   * result is still judged by that result.
   * @returns {Promise<Object>} Same result as stop()
   */
  const cancel = async () => {
    let terminatedAfterResult = false;
    if (isolation === 'none' && processHandle) {
      terminatedAfterResult =
        processHandle.getOutput?.().hasExited !== true &&
        hasFinalResult(tool, currentMessages());
      endInput();
      processHandle.terminate?.();
    }
    return stop({ terminatedAfterResult });
  };

  return {
    start,
    stop,
    cancel,
    sendMessage,
    interrupt,
    endInput,
    getSessionId,
    getMessages,
    getToolConfig,
  };
}

/**
 * Create a new JSON input stream for sending messages to an agent
 * @param {Object} [options] - Options
 * @param {boolean} [options.compact=true] - Use compact JSON
 * @returns {JsonInputStream} Input stream
 */
export function createJsonInputStream(options = {}) {
  return createInputStream(options);
}

/**
 * Create a new JSON output stream for parsing agent output
 * @param {Object} [options] - Options
 * @param {Function} [options.onMessage] - Callback for each message
 * @param {Function} [options.onError] - Callback for parse errors
 * @returns {JsonOutputStream} Output stream
 */
export function createJsonOutputStream(options = {}) {
  return createOutputStream(options);
}

// Export other utilities
export {
  buildAgentCommand,
  buildScreenStopCommand,
  buildDockerStopCommand,
} from './command-builder.mjs';
export {
  DEFAULT_KILL_AFTER_MS,
  DEFAULT_PIPE_DRAIN_MS,
  executeCommand,
  executeDetached,
  isProcessGroupAlive,
  normalizeExit,
  setupSignalHandler,
  signalExitCode,
  signalFromExitCode,
  startCommand,
} from './executor.mjs';
export {
  PRINT_BG_CEILING_PATTERN,
  assessBackgroundTasks,
  printWaitCeilingSeconds,
  trackBackgroundTasks,
} from './background-tasks.mjs';
export { extractObservedModels, isRealModelId } from './observed-models.mjs';
export {
  CODEX_SESSIONS_DIRNAME,
  ROLLOUT_TAIL_BYTES,
  applyCodexRolloutUsageLimit,
  applyCodexRolloutContextUsage,
  applyCodexRolloutUsageWindows,
  canResumeCodexSession,
  classifyCodexRateLimitSnapshot,
  codexRolloutContextUsage,
  codexRolloutLimitFacts,
  codexSessionsDir,
  detectCodexRolloutUsageLimit,
  findCodexRolloutFile,
  isCodexRolloutFileName,
  readCodexRolloutLimitFacts,
} from './codex-rollout.mjs';
export {
  TRANSCRIPT_TAIL_BYTES,
  applyClaudeTranscriptUsageLimit,
  claudeProjectSlugs,
  claudeTranscriptApiError,
  claudeTranscriptCandidates,
  readClaudeTranscriptApiError,
} from './claude-transcript.mjs';
export {
  DEFAULT_RESULT_POLL_MS,
  createStdoutMessageReader,
  hasFinalResult,
  waitForExitAfterResult,
} from './result-close.mjs';
export {
  tools,
  getTool,
  listTools,
  isToolSupported,
  resolveToolConfig,
} from './tools/index.mjs';
export { JsonOutputStream, JsonInputStream } from './streaming/index.mjs';
export { parseNdjsonLine, stringifyNdjsonLine } from './streaming/ndjson.mjs';
export {
  createJsonRecordScanner,
  parseJsonRecords,
} from './streaming/json-records.mjs';
export { buildNormalizedResultMetadata } from './result-metadata.mjs';
export {
  USAGE_WINDOW_KINDS,
  claudeRateLimitWindows,
  codexRateLimitWindows,
  extractUsageWindows,
  mergeUsageWindows,
  usageWindowsFromMessage,
} from './usage-windows.mjs';
export {
  claudeRequestContextTokens,
  contextReadingFromMessage,
  extractContextUsage,
} from './context-usage.mjs';
export { extractStructuredOutput } from './structured-output.mjs';
export {
  buildInterruptFrame,
  buildUserInputFrame,
  liveInputUnsupportedError,
  supportsLiveInput,
} from './live-input.mjs';
export {
  USAGE_LIMIT_PATTERNS,
  classifyDebugLines,
  classifyRateLimitEvent,
  detectUsageLimitSources,
  extractResetTime,
  extractTimezone,
  formatEpochResetTimeUtc,
  isRecoverableToolError,
  isUsageLimitText,
  limitScanText,
} from './usage-limit.mjs';
export { firstErrorText, stringifyErrorValue } from './error-text.mjs';
export {
  AUTH_REFUSAL_STATUSES,
  apiRetryStatus,
  authRefusalMessage,
  authRefusalStatus,
  codexApiErrorStatus,
  httpStatusFromErrorText,
  lastApiRetryStatus,
  resolveApiErrorStatus,
} from './api-status.mjs';
export {
  buildVersionCommand,
  compareVersions,
  getToolVersion,
  parseToolVersion,
  toolVersionFromOutput,
} from './tool-version.mjs';
// Shell quoting for `toolOverrides.buildCommand` implementations.
export {
  buildChildEnvironment,
  escapeArg,
  normalizeInheritEnv,
} from './tools/shell.mjs';
export {
  assertLaunchOptionsSupported,
  claudeGatewaySettings,
  codexGatewayOverrides,
  codexMcpServersOverride,
  definedLaunchOptions,
  getLaunchCapabilities,
  jsonSchemaArg,
  mcpConfigArg,
  mcpServersFromConfig,
  normalizeAdditionalDirectories,
  normalizeAttachments,
  normalizeGateway,
  normalizeReasoningEffort,
  resolveGateway,
  ROUTER_SERVICE_PATHS,
  toTomlValue,
} from './tools/launch-options.mjs';
export {
  buildAgentTuiLaunch,
  captureAgentTui,
  normalizeTuiTranscript,
} from './tui.mjs';
export {
  ASK_SUPPORTED_TOOLS,
  ASK_DECISIONS,
  ASK_SCOPE,
  PERMISSION_PARITY,
  supportsAsk,
  askUnsupportedError,
  normalizePermissionRequest,
  buildPermissionResponse,
  PermissionRelay,
  createPermissionRelay,
} from './permissions/index.mjs';

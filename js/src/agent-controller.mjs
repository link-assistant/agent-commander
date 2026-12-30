import { applySessionEvidence } from './run-evidence.mjs';
import { negotiateCodexFlags } from './codex-flags.mjs';
/**
 * The run state and operations behind the controller returned by `agent()`.
 */

import {
  appendFile,
  chmod,
  copyFile,
  mkdtemp,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { validateDockerOptions } from './docker.mjs';
import { validateTimeout, watchRunDeadline } from './run-deadline.mjs';
import {
  buildAgentCommand,
  buildScreenStopCommand,
  buildDockerStopCommand,
} from './command-builder.mjs';
import {
  DEFAULT_KILL_AFTER_MS,
  executeCommand,
  executeDetached,
  setupSignalHandler,
  startCommand,
} from './executor.mjs';
import { startConnector } from './stdio-connector.mjs';
import { isPiInteractive } from './tools/pi.mjs';
import { isToolSupported, resolveToolConfig, tools } from './tools/index.mjs';
import { buildChildEnvironment, escapeArg } from './tools/shell.mjs';
import {
  assertLaunchOptionsSupported,
  definedLaunchOptions,
  isLinoSetting,
  jsonSchemaArg,
  mcpConfigArg,
  readLinoSetting,
  normalizeGateway,
} from './tools/launch-options.mjs';
import { createOutputStream } from './streaming/index.mjs';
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
import { prepareCompatibleGateway } from './openai-compatible-gateway.mjs';
import { authRefusalStatus } from './api-status.mjs';
import {
  checkClaudeSchemaArg,
  compactClaudeSchemaFile,
} from './claude-schema.mjs';
import { webEnvironment } from './web-access.mjs';
import { verifyOpenCodeWebPolicy } from './opencode-web-policy.mjs';
import {
  inputFileOptions,
  normalizeInputFiles,
  planInputFiles,
  removeInputFiles,
  stageInputFiles,
} from './input-files.mjs';
import {
  createStdoutMessageReader,
  hasFinalResult,
  waitForExitAfterResult,
  DEFAULT_RESULT_CLOSE_MS,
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
  'agy',
  'pi',
  'antigravity',
  'gemini',
]);

/** Tools whose structured-output schema `agent()` passes through a file. */
const SCHEMA_FILE_TOOLS = new Set(['claude', 'codex', 'qwen']);

/**
 * Copy `values`, filling in a default for every key that is `undefined`
 * (the semantics of destructuring defaults).
 * @param {Object} values - Values
 * @param {Object} defaults - Default values
 * @returns {Object} Values with defaults applied
 */
function withDefaults(values, defaults) {
  const result = { ...values };
  for (const [key, value] of Object.entries(defaults)) {
    if (result[key] === undefined) {
      result[key] = value;
    }
  }
  return result;
}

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

  if (toolName === 'claude' || toolName === 'pi') {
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

  if (toolName === 'claude' || toolName === 'pi') {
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
 * Throw when required `agent()` options are missing.
 * @param {Object} options - Agent options
 */
function validateAgentOptions(options) {
  const { tool, workingDirectory, isolation = 'none' } = options;
  if (!tool) {
    throw new Error('tool is required');
  }
  if (!workingDirectory) {
    throw new Error('workingDirectory is required');
  }
  if (isolation === 'screen' && !options.screenName) {
    throw new Error('screenName is required for screen isolation');
  }
  if (isolation === 'docker' && !options.containerName) {
    throw new Error('containerName is required for docker isolation');
  }
  validateTimeout(options.timeoutMs);
}

/**
 * The variable holding the gateway token, or null without a gateway.
 * @param {*} gateway - Gateway option
 * @param {string} tool - Tool name
 * @returns {string|null} Token variable name
 */
function gatewayTokenEnvFor(gateway, tool) {
  return gateway !== undefined && gateway !== null && gateway !== false
    ? normalizeGateway(gateway, tool).tokenEnv
    : null;
}

/**
 * The command that stops a screen session or docker container.
 * @param {Object} options - Agent options
 * @returns {string} Stop command
 */
function buildIsolationStopCommand({ isolation, screenName, containerName }) {
  if (isolation === 'screen') {
    if (!screenName) {
      throw new Error('screenName is required to stop screen session');
    }
    return buildScreenStopCommand(screenName);
  }
  if (!containerName) {
    throw new Error('containerName is required to stop docker container');
  }
  return buildDockerStopCommand(containerName);
}

/**
 * The result of an isolation stop command (it produces no parsed output).
 * @param {Object} options - Options
 * @returns {Object} Result with exitCode, output, and metadata
 */
function stopCommandResult({ tool, toolConfig, exitCode, stdout }) {
  const metadata = buildNormalizedResultMetadata({
    tool,
    exitCode,
    plainOutput: stdout,
    parsedOutput: null,
    sessionId: null,
    usage: null,
    toolConfig,
  });
  return {
    exitCode,
    output: {
      plain: stdout,
      parsed: null, // Stop commands don't produce parsed output
    },
    metadata,
  };
}

function privateOptions({ mcpConfig, jsonSchema }) {
  return isLinoSetting(mcpConfig) || isLinoSetting(jsonSchema);
}

/**
 * Log the dry-run command.
 * @param {string} command - Command that would be executed
 */
function logDryRun(command, redact = false) {
  console.log('Dry run - command that would be executed:');
  console.log(redact ? '[REDACTED]' : command);
}

/**
 * Run state and operations of one `agent()` controller.
 */
export class AgentController {
  /**
   * @param {Object} options - Agent configuration (see `agent()`)
   */
  constructor(options) {
    validateAgentOptions(options);
    const config = withDefaults(options, {
      isolation: 'none',
      json: false,
      readOnly: false,
      planOnly: false,
      approveEach: false,
      strictMcpConfig: false,
      liveInput: false,
      handleSignals: true,
      dryRun: false,
      detached: false,
      attached: true,
      toolOptions: {},
    });
    this.config = config;
    this.protocolRun = config.connector && config.connector !== 'cli';
    const { tool, toolOptions } = config;

    // Get tool configuration if available
    this.toolConfig =
      resolveToolConfig({
        toolName: tool,
        toolOverrides: config.toolOverrides,
      }) ?? null;

    // Live per-command approval relay is active only when ask mode is
    // requested, a decision callback is supplied, and the tool exposes a
    // relayable protocol.
    this.relayActive = Boolean(
      config.approveEach &&
      typeof config.onPermissionRequest === 'function' &&
      this.toolConfig &&
      this.toolConfig.supportsAsk
    );

    // Both the relay and live input write NDJSON frames to the child's stdin.
    this.streamingInput = this.relayActive || config.liveInput;

    this.processHandle = null;
    this.inputOpen = false;
    this.messagesAtLastInput = 0;
    this.removeSignalHandler = null;
    this.command = null;
    this.outputStream = null;
    this.permissionRelay = null;
    this.sessionId = null;
    this.promptTempDir = null;
    this.inputParent = null;
    this.inputFileNotice = '';
    this.readStdoutMessages = null;
    // Child environment: `extraEnv`, `env` and `inheritEnv` configure the
    // spawn, not the tool's command line.
    // The gateway token variable is always inherited (issue #65), so a host
    // that narrows `inheritEnv` does not have to list it again.
    this.gateway = toolOptions.gateway ?? config.gateway;
    this.gatewayTokenEnv = gatewayTokenEnvFor(this.gateway, tool);
    // A gateway token is fixed for the run, so a 401/403 cannot recover
    // (issue #69).
    this.failFastOnAuthError =
      typeof config.failFastOnAuthError === 'boolean'
        ? config.failFastOnAuthError
        : this.gatewayTokenEnv !== null;
    // The `api_retry` event on which the run was stopped
    this.authRefusal = null;
    this.structuredOutputRequested =
      (config.jsonSchema ?? toolOptions.jsonSchema ?? null) !== null;
    this.childEnvOptions = {
      extraEnv: toolOptions.extraEnv,
      env: toolOptions.env,
      inheritEnv: toolOptions.inheritEnv,
      passEnv: this.gatewayTokenEnv ? [this.gatewayTokenEnv] : [],
    };
    // Validate early: a bad env option fails before anything is spawned.
    buildChildEnvironment(this.childEnvOptions);
  }

  async ensurePromptTempDir() {
    if (!this.promptTempDir) {
      this.promptTempDir = await mkdtemp(join(tmpdir(), 'agent-commander-'));
    }
    return this.promptTempDir;
  }

  async writePrivateFile(name, content) {
    const file = join(await this.ensurePromptTempDir(), name);
    await writeFile(file, content, { mode: 0o600 });
    return file;
  }

  /**
   * Move a Claude system prompt option into a private file option.
   * @param {Object} commandOptions - Options for `buildAgentCommand`
   * @param {string} key - Inline option name
   * @param {string} fileName - Name of the private file
   */
  async moveSystemPromptToFile(commandOptions, key, fileName) {
    const fileKey = `${key}File`;
    if (commandOptions[key] && !commandOptions[fileKey]) {
      commandOptions[fileKey] = await this.writePrivateFile(
        fileName,
        commandOptions[key]
      );
      delete commandOptions[key];
    }
  }

  // Keep converted permissions and credentials private to the child. Native
  // CLIs that require JSON can read the temporary copy until cleanup.
  async stageLinoFiles(commandOptions) {
    const { tool, workingDirectory, mcpConfig, jsonSchemaFile } =
      commandOptions;
    if (['claude', 'qwen'].includes(tool) && isLinoSetting(mcpConfig)) {
      commandOptions.stagedMcpFile = await this.writePrivateFile(
        'mcp.json',
        mcpConfigArg(mcpConfig, workingDirectory)
      );
      commandOptions.mcpConfig = commandOptions.stagedMcpFile;
    }
    if (SCHEMA_FILE_TOOLS.has(tool) && isLinoSetting(jsonSchemaFile)) {
      commandOptions.jsonSchema = readLinoSetting(
        jsonSchemaFile,
        workingDirectory
      );
      delete commandOptions.jsonSchemaFile;
    }
  }

  /**
   * Move private or large values off the `bash -c` command line into 0600
   * files in the run's temporary directory (issue #60): the Claude system
   * prompts become `--system-prompt-file` / `--append-system-prompt-file`,
   * and the structured-output schema is read from a file. Custom
   * `toolOverrides.buildCommand` builders keep the inline values.
   * @param {Object} commandOptions - Options for `buildAgentCommand`
   */
  async moveInlineValuesToFiles(commandOptions) {
    const { tool, toolOverrides } = this.config;
    if (this.protocolRun || toolOverrides?.buildCommand) {
      return;
    }
    await this.stageLinoFiles(commandOptions);
    if (tool === 'claude') {
      if (commandOptions.jsonSchemaFile !== undefined) {
        const compacted = compactClaudeSchemaFile(
          resolve(
            commandOptions.workingDirectory,
            commandOptions.jsonSchemaFile
          )
        );
        if (compacted !== undefined) {
          commandOptions.jsonSchemaFile = await this.writePrivateFile(
            'schema.json',
            compacted
          );
        }
      }
      await this.moveSystemPromptToFile(
        commandOptions,
        'systemPrompt',
        'system-prompt.txt'
      );
      await this.moveSystemPromptToFile(
        commandOptions,
        'appendSystemPrompt',
        'append-system-prompt.txt'
      );
    }
    if (
      SCHEMA_FILE_TOOLS.has(tool) &&
      commandOptions.jsonSchemaFile === undefined &&
      commandOptions.jsonSchema !== undefined &&
      commandOptions.jsonSchema !== null
    ) {
      const schema = jsonSchemaArg(commandOptions.jsonSchema);
      commandOptions.jsonSchemaFile = await this.writePrivateFile(
        'schema.json',
        tool === 'claude' ? checkClaudeSchemaArg(schema) : schema
      );
      delete commandOptions.jsonSchema;
    }
  }

  async cleanupPromptTempDir() {
    if (this.inputParent) {
      await removeInputFiles(this.inputParent);
      this.inputParent = null;
    }
    if (!this.promptTempDir) {
      return;
    }

    const dir = this.promptTempDir;
    this.promptTempDir = null;
    await rm(dir, { recursive: true, force: true });
  }

  /**
   * The prompt file to pipe to the tool: the caller's, a new private file,
   * or none.
   * @param {boolean} dryRun - Dry-run mode
   * @returns {string|undefined|Promise<string>} Prompt file path
   */
  async preparePromptFile(dryRun, prompt) {
    const { tool, systemPrompt, promptFile, workingDirectory } = this.config;
    if (!dryRun && promptFile && this.inputFileNotice) {
      const file = await this.writePrivateFile('prompt.txt', '');
      await copyFile(resolve(workingDirectory, promptFile), file);
      await chmod(file, 0o600);
      await appendFile(file, `\n\n${this.inputFileNotice}\n`);
      return file;
    }
    if (
      !shouldCreatePromptFile({
        toolName: tool,
        prompt,
        systemPrompt,
        promptFile,
        dryRun,
      })
    ) {
      return promptFile;
    }

    return this.writePrivateFile(
      'prompt.txt',
      buildPromptFileContent({ toolName: tool, prompt, systemPrompt })
    );
  }

  /**
   * First-class launch options merged with the tool-specific `toolOptions`.
   * @returns {Object} Launch options
   */
  launchOptions() {
    const { config } = this;
    return {
      ...definedLaunchOptions({
        reasoningEffort: config.reasoningEffort,
        reasoningSummary: config.reasoningSummary,
        serviceTier: config.serviceTier,
        mcpConfig: config.mcpConfig,
        strictMcpConfig: config.strictMcpConfig,
        additionalDirectories: config.additionalDirectories,
        attachments: config.attachments,
        jsonSchema: config.jsonSchema,
        gateway: this.gateway,
      }),
      maxOutputTokens: config.maxOutputTokens,
      temperature: config.temperature,
      ...config.toolOptions,
      webAccess:
        config.webAccess !== undefined
          ? config.webAccess
          : config.toolOptions.webAccess,
    };
  }

  /**
   * Fail before any side effect when the run cannot be started as requested.
   * @param {Object} launchOptions - Launch options
   * @param {Object} run - Start options with defaults applied
   */
  assertStartSupported(
    launchOptions,
    { dryRun, detached, timeoutMs, closeTimeoutMs },
    env
  ) {
    const { tool, approveEach, liveInput, isolation } = this.config;
    const { toolConfig, gatewayTokenEnv } = this;
    assertLaunchOptionsSupported({
      tool,
      toolConfig,
      tools,
      resume: this.config.resume,
      requested: {
        maxOutputTokens: launchOptions.maxOutputTokens,
        temperature: launchOptions.temperature,
        gateway: launchOptions.gateway,
        webAccess: launchOptions.webAccess,
        extraArgs: launchOptions.extraArgs,
      },
    });
    // The token is read by the tool from its environment; fail before any
    // side effect when the host did not provide it.
    if (gatewayTokenEnv && !dryRun && !env[gatewayTokenEnv]) {
      throw new Error(
        `gateway.tokenEnv: environment variable ${gatewayTokenEnv} is not set or empty`
      );
    }

    // Fail clearly (before any filesystem side effects such as writing the
    // temporary prompt file) when ask mode is requested for a tool that has
    // no drivable per-command approval protocol — same pattern as
    // `--read-only`.
    if (approveEach && !(toolConfig && toolConfig.supportsAsk)) {
      throw new Error(askUnsupportedError({ tool }));
    }
    if (liveInput && !supportsLiveInput(toolConfig)) {
      throw new Error(liveInputUnsupportedError({ tool }));
    }
    if (
      this.streamingInput &&
      !dryRun &&
      (detached || isolation === 'screen')
    ) {
      throw new Error(
        'liveInput and permission relaying need an attached run without screen isolation.'
      );
    }
    validateTimeout(timeoutMs);
    validateTimeout(closeTimeoutMs, 'closeTimeoutMs', 0);
    if (timeoutMs !== undefined && detached) {
      throw new Error('timeoutMs requires an attached run.');
    }
  }

  /**
   * Create the output stream for JSON parsing in JSON mode, when callbacks
   * are provided, or when a live permission relay is active (the relay
   * inspects every parsed message looking for native permission requests).
   * @param {Function} [onMessage] - Callback for JSON messages
   */
  createOutputStream(onMessage) {
    if (!(this.config.json || onMessage || this.streamingInput)) {
      return;
    }
    this.outputStream = createOutputStream({
      format: 'json',
      onMessage: (data) => {
        const result = onMessage?.(data.message);
        this.watchAuthRefusal(data.message);
        if (this.permissionRelay) {
          // Relay native permission requests to the consumer and forward the
          // decision to the tool's stdin. Errors must not break the stream.
          Promise.resolve(
            this.permissionRelay.handleMessage({ message: data.message })
          ).catch(() => {});
        }
        return result;
      },
    });
  }

  /**
   * Options for `buildAgentCommand`, with the prompt file prepared.
   * @param {Object} launchOptions - Launch options
   * @param {Object} run - Start options with defaults applied
   * @returns {Promise<Object>} Command options
   */
  async buildCommandOptions(launchOptions, { dryRun, detached, attached }) {
    const { config, toolConfig } = this;
    const { tool, systemPrompt } = config;
    const prompt = this.inputFileNotice
      ? [config.prompt, this.inputFileNotice].filter(Boolean).join('\n\n')
      : config.prompt;
    // In relay mode the prompt is delivered as the initial NDJSON user frame
    // over stdin, so no temporary prompt file is created or piped.
    const preparedPromptFile = this.protocolRun
      ? config.promptFile
      : this.streamingInput
        ? undefined
        : await this.preparePromptFile(dryRun, prompt);
    const promptHandledByTempFile =
      preparedPromptFile && preparedPromptFile !== config.promptFile;

    // Build the command with tool-specific options
    const commandOptions = {
      tool,
      connector: config.connector,
      transport: config.transport,
      protocol: config.protocol,
      endpoint: config.endpoint,
      workingDirectory: config.workingDirectory,
      prompt: promptHandledByTempFile ? undefined : prompt,
      promptFile: preparedPromptFile,
      systemPrompt:
        promptHandledByTempFile && tool !== 'claude' && tool !== 'pi'
          ? undefined
          : systemPrompt,
      isolation: config.isolation,
      screenName: config.screenName,
      containerName: config.containerName,
      dockerImage: config.dockerImage,
      dockerNetwork: config.dockerNetwork,
      dockerMemory: config.dockerMemory,
      dockerCpus: config.dockerCpus,
      dockerArgs: config.dockerArgs,
      dockerKeepContainer: config.dockerKeepContainer,
      dockerTty: attached && !config.json && process.stdout.isTTY === true,
      detached,
      readOnly: config.readOnly,
      planOnly: config.planOnly,
      approveEach: config.approveEach,
      toolOverrides: config.toolOverrides,
    };

    // Add tool-specific options if tool is known
    if (toolConfig) {
      commandOptions.model = config.model;
      commandOptions.json = config.json;
      commandOptions.resume = config.resume;
      Object.assign(commandOptions, launchOptions);
    }

    // When relaying per-command approvals or accepting live input, force a
    // streaming JSON channel in both directions: the tool emits events (and
    // permission requests) on stdout and reads the prompt, follow-up
    // messages and decisions as NDJSON frames on stdin.
    if (this.streamingInput) {
      commandOptions.json = true;
      commandOptions.jsonInput = true;
      commandOptions.streamInput = true;
    }
    return commandOptions;
  }

  async stageRunInputFiles(launchOptions, dryRun) {
    const {
      tool,
      workingDirectory,
      inputFiles,
      readOnly,
      planOnly,
      isolation,
    } = this.config;
    this.inputFileNotice = '';
    const inputs = normalizeInputFiles(inputFiles);
    if (!inputs.length) {
      return;
    }
    if (!this.toolConfig?.supportsInputFiles) {
      throw new Error(
        `Tool "${tool}" does not support inputFiles (--input-file).`
      );
    }
    if ((readOnly || planOnly) && isolation !== 'docker') {
      throw new Error(
        'inputFiles with readOnly requires Docker isolation to restrict filesystem access'
      );
    }
    const plan = await planInputFiles(workingDirectory, inputs);
    const parent = dryRun
      ? resolve(workingDirectory, '.agent-commander-preview')
      : await stageInputFiles(workingDirectory, plan);
    this.inputParent = dryRun ? null : parent;
    this.inputFileNotice = inputFileOptions(
      tool,
      launchOptions,
      join(parent, 'inputs'),
      plan
    );
  }

  /**
   * Start the agent (non-blocking); see `agent().start`.
   * @param {Object} [startOptions] - Start options
   * @returns {Promise<void>} Resolves when process is started (not when it exits)
   */
  async start(startOptions = {}) {
    const run = withDefaults(startOptions, {
      dryRun: this.config.dryRun,
      detached: this.config.detached,
      attached: this.config.attached,
      signalHandlers: this.config.handleSignals,
      timeoutMs: this.config.timeoutMs,
      closeTimeoutMs: this.config.closeTimeoutMs,
    });

    const launchOptions = this.launchOptions();
    const env = buildChildEnvironment(this.childEnvOptions);
    if (this.config.isolation === 'docker') {
      validateDockerOptions(this.config);
    }
    this.assertStartSupported(launchOptions, run, env);
    await negotiateCodexFlags(this.config, launchOptions, env, run.dryRun);
    const webEnv = webEnvironment(
      this.config.tool,
      env,
      launchOptions,
      this.config.readOnly || this.config.planOnly
    );
    Object.assign(env, webEnv);
    if (!run.dryRun) {
      launchOptions.webEnvironmentNames = Object.keys(webEnv);
    }
    const model = prepareCompatibleGateway({
      tool: this.config.tool,
      gateway: launchOptions.gateway,
      model: this.config.model,
      env,
    });
    this.createOutputStream(run.onMessage);

    try {
      await this.stageRunInputFiles(launchOptions, run.dryRun);
      const commandOptions = await this.buildCommandOptions(launchOptions, run);
      commandOptions.model = model;
      if (!run.dryRun) {
        await this.moveInlineValuesToFiles(commandOptions);
        await verifyOpenCodeWebPolicy(commandOptions, env, run.timeoutMs);
      }

      if (!run.dryRun && !run.detached && this.config.isolation === 'docker') {
        commandOptions.dockerCidFile = join(
          await this.ensurePromptTempDir(),
          'container.cid'
        );
        this.dockerCidFile = commandOptions.dockerCidFile;
      }
      this.command = buildAgentCommand(commandOptions);
      if (run.dryRun) {
        logDryRun(
          this.command,
          this.config.redactCommand || privateOptions(commandOptions)
        );
        return;
      }

      this.closeTimeoutMs = run.closeTimeoutMs;
      this.installSignalHandler(run);
      if (run.detached) {
        await this.startDetached(env);
      } else {
        const inheritStdio =
          run.attached &&
          commandOptions.tool === 'pi' &&
          isPiInteractive(commandOptions);
        await this.startAttached(env, { ...run, inheritStdio }, commandOptions);
      }
    } catch (error) {
      this.clearSignalHandler();
      await this.cleanupPromptTempDir();
      throw error;
    }
  }

  /**
   * Setup signal handler for graceful shutdown
   * @param {Object} run - Start options with defaults applied
   */
  installSignalHandler({ signalHandlers, detached }) {
    if (signalHandlers && !detached) {
      this.removeSignalHandler = setupSignalHandler(async () => {
        this.processHandle?.terminate();
        if (this.processHandle?.waitForExit) {
          await this.processHandle.waitForExit();
        }
        await this.cleanupPromptTempDir();
      });
    }
  }

  /**
   * Start in detached mode.
   * @param {Object} env - Child environment
   */
  async startDetached(env) {
    const { isolation, screenName, containerName } = this.config;
    if (isolation === 'docker') {
      const handle = await startCommand(this.command, { env, attached: false });
      if ((await handle.waitForExit()) !== 0) {
        throw new Error(
          handle.getOutput().stderr.trim() || 'docker run failed'
        );
      }
    } else {
      this.processHandle = await executeDetached(this.command, { env });
    }
    console.log(`Agent started in detached mode`);
    if (isolation === 'screen') {
      console.log(`Screen session: ${screenName}`);
    } else if (isolation === 'docker') {
      console.log(`Container: ${containerName}`);
    }
  }

  /**
   * Output handlers of an attached run.
   * @param {Function} [onOutput] - Callback for raw output chunks
   * @returns {Object} `onStdout` / `onStderr` options
   */
  outputHandlers(onOutput) {
    const { outputStream } = this;
    return {
      onStdout: async (chunk) => {
        outputStream?.process({ chunk });
        await outputStream?.drain();
        await onOutput?.({ type: 'stdout', data: chunk });
      },
      onStderr: (chunk) => onOutput?.({ type: 'stderr', data: chunk }),
    };
  }

  /**
   * Start an attached run without waiting for it to exit.
   * @param {Object} env - Child environment
   * @param {Object} run - Start options with defaults applied
   */
  async startAttached(
    env,
    { attached, onOutput, timeoutMs, inheritStdio },
    commandOptions
  ) {
    const { tool, prompt, systemPrompt } = this.config;
    this.deadlineFinished = undefined;
    const launch = this.protocolRun ? startConnector : startCommand;
    this.processHandle = await launch(
      this.command,
      {
        attached,
        monitorTool: tool,
        capture: this.config.capture,
        inheritStdio: inheritStdio && !this.protocolRun,
        pipeStdin: this.streamingInput,
        env,
        ...this.outputHandlers(onOutput),
      },
      commandOptions
    );
    if (timeoutMs !== undefined) {
      this.deadlineFinished = watchRunDeadline(
        this.processHandle,
        timeoutMs,
        () => this.closeTimeoutMs ?? DEFAULT_KILL_AFTER_MS,
        {
          dockerCidFile: this.dockerCidFile,
          screenName:
            this.config.isolation === 'screen'
              ? escapeArg(this.config.screenName)
              : undefined,
          env,
        }
      );
    }

    // A refusal parsed before the handle was assigned stops it now.
    this.authRefusal && this.processHandle.terminate?.();

    // Establish the live permission relay: it writes normalized decisions
    // to the child's stdin as NDJSON frames.
    if (this.relayActive) {
      this.permissionRelay = new PermissionRelay({
        tool,
        onRequest: async (request) => {
          this.permissionPendingSince ??= Date.now();
          this.pendingPermissions = (this.pendingPermissions ?? 0) + 1;
          try {
            return await this.config.onPermissionRequest(request);
          } finally {
            this.pendingPermissions -= 1;
            if (this.pendingPermissions === 0) {
              this.permissionPendingSince = null;
            }
          }
        },
        write: (line) => this.processHandle.writeStdin(line),
      });
    }

    // Kick off the turn by sending the user prompt as the first frame.
    if (this.streamingInput) {
      this.inputOpen = true;
      this.writeInputFrame(
        buildUserInputFrame({
          tool,
          content: this.inputFileNotice
            ? [prompt, this.inputFileNotice].filter(Boolean).join('\n\n')
            : prompt,
          systemPrompt,
        })
      );
    }
  }

  /**
   * Stop a run whose credential the endpoint refuses (issue #69): the tool
   * would retry the same 401/403 until the caller's own timeout.
   * @param {Object} event - The `api_retry` event carrying the status
   */
  watchAuthRefusal(event) {
    if (
      this.failFastOnAuthError &&
      !this.authRefusal &&
      authRefusalStatus(event)
    ) {
      this.authRefusal = event;
      this.endInput();
      this.processHandle?.terminate?.();
    }
  }

  writeInputFrame(frame) {
    if (!this.inputOpen || !this.processHandle?.writeStdin) {
      throw new Error(
        this.config.liveInput || this.relayActive
          ? 'Agent input is closed (not started, ended, or stopped)'
          : 'Agent was not started with liveInput'
      );
    }
    this.messagesAtLastInput =
      this.currentMessages().length + (this.outputStream?.records.dropped ?? 0);
    return this.processHandle.writeStdin(stringifyNdjsonLine({ value: frame }));
  }

  sendMessage(content) {
    return this.writeInputFrame(
      buildUserInputFrame({ tool: this.config.tool, content })
    );
  }

  interrupt() {
    return this.writeInputFrame(
      buildInterruptFrame({ tool: this.config.tool })
    );
  }

  endInput() {
    if (this.inputOpen) {
      this.inputOpen = false;
      this.processHandle?.endStdin?.();
    }
  }

  // A relay still has to answer permission requests of the last turn, so it
  // keeps stdin open until that turn reports its final result.
  async endInputAfterLastTurn() {
    if (!this.inputOpen) {
      return;
    }
    if (this.relayActive) {
      while (
        this.processHandle.getOutput?.().hasExited !== true &&
        !hasFinalResult(
          this.config.tool,
          this.currentMessages().slice(
            Math.max(
              0,
              this.messagesAtLastInput -
                (this.outputStream?.records.dropped ?? 0)
            )
          )
        )
      ) {
        if (
          Number.isFinite(this.permissionPendingSince) &&
          Date.now() - this.permissionPendingSince >=
            (this.closeTimeoutMs ?? DEFAULT_RESULT_CLOSE_MS)
        ) {
          this.processHandle.terminate();
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    this.endInput();
  }

  /**
   * Stop the agent and collect output; see `agent().stop`.
   * @param {Object} [stopOptions] - Stop options
   * @returns {Promise<Object>} Result with exitCode, output, session info, usage, and metadata
   */
  async stop(stopOptions = {}) {
    const { isolation } = this.config;
    if (this.deadlineFinished) {
      validateTimeout(stopOptions.closeTimeoutMs, 'closeTimeoutMs', 0);
    }

    // For isolation modes, send stop command
    if (
      (isolation === 'screen' || isolation === 'docker') &&
      (stopOptions.dryRun ||
        !this.processHandle?.waitForExit ||
        (isolation === 'screen' && !this.deadlineFinished))
    ) {
      return await this.stopIsolated(stopOptions);
    }

    // For no isolation, wait for process to complete and collect output
    if (['none', 'docker', 'screen'].includes(isolation)) {
      return await this.collectResult(stopOptions);
    }

    throw new Error(`Unsupported isolation mode: ${isolation}`);
  }

  /**
   * Stop a screen session or docker container.
   * @param {Object} stopOptions - Stop options
   * @returns {Promise<Object>} Result of the stop command
   */
  async stopIsolated({ dryRun = false }) {
    const { tool } = this.config;
    const { toolConfig } = this;
    const stopCommand = buildIsolationStopCommand(this.config);

    if (dryRun) {
      logDryRun(stopCommand);
      return stopCommandResult({ tool, toolConfig, exitCode: 0, stdout: '' });
    }

    try {
      const result = await executeCommand(stopCommand, {
        dryRun,
        attached: true,
        env: buildChildEnvironment(this.childEnvOptions),
      });
      return stopCommandResult({
        tool,
        toolConfig,
        exitCode: result.exitCode,
        stdout: result.stdout,
      });
    } finally {
      await this.cleanupPromptTempDir();
    }
  }

  /**
   * Parse JSON messages (use output stream messages if available, otherwise
   * parse). A caller's parser replaces the streamed messages too.
   * @param {string} stdout - Standard output
   * @returns {Array|null} Parsed output
   */
  parsedOutput(stdout) {
    const { toolOverrides } = this.config;
    const { outputStream, toolConfig } = this;
    if (toolOverrides?.parseOutput) {
      return toolOverrides.parseOutput({ output: stdout });
    }
    if (outputStream && outputStream.getMessages().length > 0) {
      return outputStream.getMessages();
    }
    return parseJsonMessages({ output: stdout, toolConfig });
  }

  clearSignalHandler() {
    this.removeSignalHandler?.();
    this.removeSignalHandler = null;
  }

  /**
   * Wait for the process to exit, closing it when it outlives its result.
   * @param {Object} stopOptions - Stop options
   * @returns {Promise<Object>} Exit code and whether it was closed after its result
   */
  async waitForExit({
    closeTimeoutMs,
    backgroundWaitMs = this.config.backgroundWaitMs,
    terminatedAfterResult,
  }) {
    const { processHandle } = this;
    const waited = await waitForExitAfterResult({
      tool: this.config.tool,
      waitForExit: () => processHandle.waitForExit(),
      terminate: () => processHandle.terminate(),
      readMessages: () => this.currentMessages(),
      readOutput: () => {
        const { stdout, stderr } = processHandle.getOutput();
        return stderr?.trimEnd() || stdout || '';
      },
      closeTimeoutMs,
      backgroundWaitMs,
    });
    return {
      exitCode: waited.exitCode,
      terminatedAfterResult:
        terminatedAfterResult === true || waited.terminatedAfterResult,
    };
  }

  applyCapture(metadata, capture, usage) {
    metadata.capture = capture;
    if (
      capture?.droppedRecords ||
      (capture?.stdout.truncated && !this.outputStream)
    ) {
      metadata.accounting.coverage = 'partial';
      metadata.accounting.estimated = null;
      metadata.publicPricingEstimate = null;
      metadata.pricingInfo = null;
      if (usage && typeof usage === 'object') {
        usage.costCoverage = 'partial';
        usage.totalCost = null;
      }
    }
  }

  async flushCapture(capture) {
    // Flush output stream if we have one
    this.outputStream?.flush();
    await this.outputStream?.drain().catch(() => {
      if (capture && !capture.stdout.errors.includes('callback')) {
        capture.stdout.errors.push('callback');
      }
    });
    if (capture) {
      capture.droppedRecords = this.outputStream?.records.dropped ?? 0;
    }
  }

  /**
   * Wait for an unisolated run to complete and collect its output.
   * @param {Object} stopOptions - Stop options
   * @returns {Promise<Object>} Result with exitCode, output, session info, usage, and metadata
   */
  async collectResult(stopOptions) {
    if (!this.processHandle) {
      throw new Error('Agent not started or already stopped');
    }
    const { tool } = this.config;
    const { toolConfig } = this;

    this.closeTimeoutMs = stopOptions.closeTimeoutMs ?? this.closeTimeoutMs;
    try {
      await this.endInputAfterLastTurn();
      const { exitCode, terminatedAfterResult } = await this.waitForExit({
        ...stopOptions,
        closeTimeoutMs: this.closeTimeoutMs,
      });
      const timedOut = await this.deadlineFinished?.();
      const { stdout, stderr, signal, capture } =
        this.processHandle.getOutput();

      // Combine stdout and stderr for plain output
      const plainOutput = stdout + (stderr ? `\n${stderr}` : '');

      await this.flushCapture(capture);
      const parsedOutput = this.parsedOutput(stdout);
      const output =
        capture?.stdout.truncated && parsedOutput
          ? parsedOutput.map((m) => JSON.stringify(m)).join('\n')
          : stdout;

      // Extract session ID if tool supports it
      if (toolConfig?.extractSessionId) {
        this.sessionId = toolConfig.extractSessionId({ output });
      }

      // Extract usage if tool supports it
      const usage = toolConfig?.extractUsage
        ? toolConfig.extractUsage({ output })
        : null;

      this.clearSignalHandler();

      const metadata = buildNormalizedResultMetadata({
        tool,
        exitCode,
        signal,
        plainOutput,
        parsedOutput,
        sessionId: this.sessionId,
        usage,
        model: this.config.model,
        pricing: this.config.pricing,
        pricingVersion: this.config.pricingVersion,
        billedCostUSD: this.config.billedCostUSD,
        attemptId: this.config.attemptId,
        diagnostics: {
          diagnosticPrompt: this.config.prompt,
          diagnosticSystemPrompt: this.config.systemPrompt,
          env: buildChildEnvironment(this.childEnvOptions),
        },
        toolConfig,
        terminatedAfterResult,
        structuredOutputRequested: this.structuredOutputRequested,
        authRefusal: this.authRefusal,
      });
      this.applyCapture(metadata, capture, usage);
      await this.applySessionFileFacts(metadata, parsedOutput);
      if (timedOut) {
        Object.assign(metadata, {
          exitCode: null,
          success: false,
          errorDuringExecution: true,
          outcome: 'interrupted',
          errorType: 'timeout',
          errorMessage: 'The agent exceeded its run deadline.',
        });
      }

      return {
        exitCode: timedOut ? null : exitCode,
        ...(timedOut ? { errorType: 'timeout' } : {}),
        capture,
        output: {
          plain: plainOutput,
          parsed: parsedOutput,
        },
        sessionId: this.sessionId,
        usage,
        metadata,
      };
    } finally {
      this.clearSignalHandler();
      await this.cleanupPromptTempDir();
    }
  }

  /**
   * Codex and Claude can leave a usage limit only in their session files
   * (hive-mind#3570); only variables set via env / extraEnv count.
   * @param {Object} metadata - Result metadata to update
   * @param {Array|null} parsedOutput - Parsed output
   */
  async applySessionFileFacts(metadata, parsedOutput) {
    const { tool, json, workingDirectory } = this.config;
    if (this.config.sessionEvidence !== undefined) {
      if ((json || tool === 'agent') && isToolSupported({ toolName: tool })) {
        requireCompletedResult(metadata, tool, parsedOutput || []);
      }
      await applySessionEvidence(metadata, this.config.sessionEvidence);
      return;
    }
    const runEnv = buildChildEnvironment({
      ...this.childEnvOptions,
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
  }

  // Events seen so far, from the output stream or from the raw stdout
  currentMessages() {
    if (this.outputStream) {
      return this.outputStream.getMessages();
    }
    if (!this.processHandle?.getOutput) {
      return [];
    }
    this.readStdoutMessages ??= createStdoutMessageReader(
      () => this.processHandle.getOutput().stdout
    );
    return this.readStdoutMessages();
  }

  getMessages() {
    if (this.outputStream) {
      return this.outputStream.getMessages();
    }
    return [];
  }

  /**
   * Stop the agent now and collect output; see `agent().cancel`.
   * @returns {Promise<Object>} Same result as stop()
   */
  async cancel() {
    let terminatedAfterResult = false;
    const { processHandle } = this;
    if (this.config.isolation !== 'none') {
      return await this.stopIsolated({});
    }
    if (processHandle) {
      terminatedAfterResult =
        processHandle.getOutput?.().hasExited !== true &&
        hasFinalResult(this.config.tool, this.currentMessages());
      this.endInput();
      processHandle.terminate?.();
    }
    return await this.stop({ terminatedAfterResult });
  }
}

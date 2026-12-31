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

import {
  usesConnectorHost,
  resolveConfig,
  inspectConfig,
  scopedOptions,
} from './config/index.mjs';
import { connectorController } from './connectors/controller.mjs';
export {
  parseNotation,
  stringifyNotation,
  normalizeArguments,
} from './notation.mjs';
export * from './connectors/index.mjs';
export { durableRun } from './run-handle.mjs';
export { reasoningContent } from './reasoning.mjs';
export { assessEvidence, verifiedSessionFacts } from './run-evidence.mjs';
import { AgentController } from './agent-controller.mjs';
import { createOutputStream, createInputStream } from './streaming/index.mjs';

/**
 * Create an agent controller
 * @param {Object} options - Agent configuration
 * @param {string} options.tool - CLI tool to use (e.g., 'claude', 'codex', 'opencode', 'agent', 'qwen', 'gemini')
 * @param {string} options.workingDirectory - Working directory for the agent
 * @param {string|string[]} [options.configLino] - Independent inline Links Notation documents
 * @param {string|string[]} [options.configFiles] - Explicit LiNo files, in order
 * @param {boolean} [options.discoverConfig=true] - Discover user and environment configuration
 * @param {boolean} [options.trustProjectConfig=false] - Also read the working directory's project file
 * @param {string} [options.profile] - Named configuration profile
 * @param {'cli'|'app-server'|'rpc'} [options.connector] - Agent connection
 * @param {'stdio'|'http'|'json-rpc'|'rpc'} [options.protocol] - Connector protocol
 * @param {'stdio'|'http'} [options.transport] - Connection transport
 * @param {string} [options.endpoint] - OpenCode server URL
 * @param {boolean|string} [options.sandbox] - Gemini boolean or Codex mode
 * @param {string} [options.approvalMode] - Codex approval mode
 * @param {string} [options.prompt] - Prompt for the agent
 * @param {string} [options.promptFile] - File containing prompt input for stdin-based tools
 * @param {string} [options.systemPrompt] - System prompt for the agent
 * @param {string} [options.model] - Model to use (tool-specific)
 * @param {string} [options.isolation='none'] - Isolation mode: 'none', 'screen', 'docker'
 * @param {string} [options.screenName] - Screen session name (for screen isolation)
 * @param {string} [options.containerName] - Container name (for docker isolation)
 * @param {string} [options.dockerImage] - Image containing Bash and the tool (required with Docker)
 * @param {string} [options.dockerNetwork] - Docker network or mode
 * @param {string} [options.dockerMemory] - Docker memory limit
 * @param {string|number} [options.dockerCpus] - Docker CPU allocation
 * @param {string[]} [options.dockerArgs] - Extra docker run arguments, one per element
 * @param {boolean} [options.dockerKeepContainer=false] - Keep an exited container
 * @param {number} [options.timeoutMs] - Overall deadline for an attached run
 * @param {boolean} [options.json=false] - Enable JSON output mode
 * @param {string} [options.resume] - Resume a previous session (tool-specific)
 * @param {boolean} [options.readOnly=false] - Enforce native read-only/planning mode
 * @param {Object<string, {input: number, cachedInput: number, output: number}>} [options.pricing] - Codex model rates in USD per million tokens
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
 * @param {string[]} [options.inputFiles] - Files copied to a private per-run read-only input directory
 * @param {boolean} [options.webAccess] - Enable or disable native web search and fetch tools
 * @param {string|Object} [options.jsonSchema] - JSON Schema the final answer must match (claude, qwen `--json-schema`; codex `--output-schema`); read it from `metadata.structuredOutput`
 * @param {{baseUrl?: string, router?: string, tokenEnv: string, standaloneWebSearch?: boolean}} [options.gateway] - Route the tool
 *   through an API gateway (claude, codex, agent, opencode): `baseUrl` as is, or the link-assistant/router
 *   origin `router` plus the tool's service path. `tokenEnv` names the variable holding the
 *   token; it is inherited even with `inheritEnv`/`env` and its value never reaches argv.
 *   `standaloneWebSearch` (default `true` with `router`, `false` with `baseUrl`) tells Codex
 *   the gateway serves its standalone web search route, so Responses Lite models get `web.run`
 * @param {boolean} [options.failFastOnAuthError] - Stop the run as soon as the tool reports
 *   a retry of an API request refused with 401 or 403 (Claude `api_retry` events) and
 *   report `errorType: 'auth_refused'` with the status in `metadata.apiErrorStatus`
 *   instead of retrying until the caller's timeout. Defaults to `true` with a `gateway`
 *   (its token cannot change during the run), `false` otherwise
 * @param {boolean} [options.liveInput=false] - Keep stdin open as a stream-json channel so
 *   `sendMessage()` / `interrupt()` can reach the running session (interrupt only on Claude and Qwen)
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
  if (usesConnectorHost(options)) {
    return connectorController(options);
  }
  const resolved = resolveConfig(options);
  if (resolved.useConnectorHost) {
    return connectorController(options);
  }
  const controller = new AgentController(resolved);
  return {
    /**
     * Start the agent (non-blocking)
     * @param {Object} [startOptions] - Start options
     * @param {boolean} [startOptions.dryRun] - If true, just show the command
     * @param {boolean} [startOptions.detached] - Run in detached mode
     * @param {boolean} [startOptions.attached=true] - Stream the tool's output to
     *   this process's stdout/stderr; library callers usually pass `false`
     * @param {number} [startOptions.timeoutMs] - Override the overall deadline
     * @param {number} [startOptions.closeTimeoutMs] - Termination grace at the deadline
     *   and time allowed for the process to exit after its final result
     * @param {boolean} [startOptions.signalHandlers] - Install the shared
     *   SIGINT/SIGTERM handler for this run (defaults to `handleSignals`)
     * @param {Function} [startOptions.onMessage] - Callback for JSON messages (streaming)
     * @param {Function} [startOptions.onOutput] - Callback for raw output chunks
     * @returns {Promise<void>} Resolves when process is started (not when it exits)
     */
    start: (startOptions) => controller.start(startOptions),
    /**
     * Wait for an attached run and collect output, or stop a detached container or screen
     * @param {Object} [stopOptions] - Stop options
     * @param {boolean} [stopOptions.dryRun] - If true, just show the command
     * @param {number} [stopOptions.closeTimeoutMs] - Stop a process that stays
     *   this long after its final result (default 60000 ms). This also overrides the deadline
     *   termination grace when collection begins before expiry
     * @param {number} [stopOptions.backgroundWaitMs] - Extra time granted while
     *   Claude background tasks still run (default 0)
     * @returns {Promise<Object>} Result with exitCode, output, session info, usage, and metadata
     */
    stop: (stopOptions) => controller.stop(stopOptions),
    /**
     * Stop the agent now and collect output. A process stopped after its final
     * result is still judged by that result.
     * @returns {Promise<Object>} Same result as stop()
     */
    cancel: () => controller.cancel(),
    /**
     * Queue a follow-up user message into the running session. The tool reads
     * it after (or, for Claude, alongside) the current turn.
     * @param {string|Object[]} content - Text, or content blocks for Claude and Qwen
     * @returns {boolean} True when the frame was written
     */
    sendMessage: (content) => controller.sendMessage(content),
    /**
     * Ask Claude or Qwen to end the running turn; queued messages still run.
     * @returns {boolean} True when the frame was written
     */
    interrupt: () => controller.interrupt(),
    /**
     * Close stdin: the tool finishes the queued input and exits.
     */
    endInput: () => controller.endInput(),
    /**
     * Get the current session ID (if available)
     * @returns {string|null} Session ID or null
     */
    getSessionId: () => controller.sessionId,
    /**
     * Get all collected messages from the output stream
     * @returns {Object[]} Array of parsed messages
     */
    getMessages: () => controller.getMessages(),
    /**
     * Get tool configuration
     * @returns {Object|null} Tool configuration or null
     */
    getToolConfig: () => controller.toolConfig,
  };
}

/**
 * Create a new JSON input stream for sending messages to an agent
 * @param {Object} [options] - Options
 * @param {boolean} [options.compact=true] - Use compact JSON
 * @returns {JsonInputStream} Input stream
 */
export function createJsonInputStream(options = {}) {
  return createInputStream({ ...options, format: 'json' });
}

/**
 * Create a new JSON output stream for parsing agent output
 * @param {Object} [options] - Options
 * @param {Function} [options.onMessage] - Callback for each message
 * @param {Function} [options.onError] - Callback for parse errors
 * @returns {JsonOutputStream} Output stream
 */
export function createJsonOutputStream(options = {}) {
  return createOutputStream({ ...options, format: 'json' });
}

export { inspectConfig, createInputStream, createOutputStream };
export { checkConfig } from './config/index.mjs';

/** Create a reusable configuration scope without modifying process state. */
export function createConfigScope(options = {}) {
  const scope = scopedOptions({}, options);
  return {
    agent: (call = {}) => agent(scopedOptions(scope, call)),
    inspectConfig: (call = {}) => inspectConfig(scopedOptions(scope, call)),
  };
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
export { conversation } from './conversation.mjs';

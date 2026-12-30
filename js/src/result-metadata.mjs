import {
  completionState,
  outcomeMessages,
  mainEvents,
  terminalError,
  terminalEvidence,
} from './completion.mjs';
import { redact } from './connectors/diagnostics.mjs';
import { estimateCodexCost } from './codex-pricing.mjs';
import { assessBackgroundTasks } from './background-tasks.mjs';
import { firstErrorText } from './error-text.mjs';
import {
  apiRetryStatus,
  authRefusalMessage,
  lastApiRetryStatus,
  resolveApiErrorStatus,
} from './api-status.mjs';
import { signalFromExitCode } from './executor.mjs';
import { extractObservedModels, isRealModelId } from './observed-models.mjs';
import { extractUsageWindows } from './usage-windows.mjs';
import { extractContextUsage } from './context-usage.mjs';
import { extractStructuredOutput } from './structured-output.mjs';
import { parseJsonRecords } from './streaming/json-records.mjs';
import {
  classifyDebugLines,
  detectUsageLimitSources,
  isRecoverableToolError,
  splitOutput,
} from './usage-limit.mjs';

function parseJsonMessages(output) {
  return parseJsonRecords(output || '').flatMap((value) =>
    Array.isArray(value) ? value : [value]
  );
}

function normalizeMessages({ parsedOutput, plainOutput, toolConfig }) {
  if (Array.isArray(parsedOutput)) {
    return parsedOutput;
  }

  if (toolConfig?.parseOutput) {
    return toolConfig.parseOutput({ output: plainOutput || '' });
  }

  return parseJsonMessages(plainOutput || '');
}

// A structured result message that reports an explicit success is authoritative.
// The raw stream-json output contains HTTP header names (e.g.
// "anthropic-ratelimit-unified-5h-reset") that can match usage-limit patterns
// even on a fully successful run, so trust this signal over the text scan when
// it is available. See issue #37.
function hasStructuredSuccess(messages, tool) {
  return completionState(tool, messages) === 'completed';
}

const NO_USAGE_LIMIT = {
  reached: false,
  throttled: false,
  resetTime: null,
  timezone: null,
  resetsAt: null,
  window: null,
};

function detectUsageLimit({ plainOutput, messages = [], tool }) {
  if (hasStructuredSuccess(messages, tool)) {
    return NO_USAGE_LIMIT;
  }
  return detectUsageLimitSources({ plainOutput: plainOutput || '', messages });
}

function textFromValue(value) {
  if (typeof value === 'string') {
    return value.trim() || null;
  }

  if (Array.isArray(value)) {
    const parts = value.map((item) => textFromValue(item)).filter(Boolean);
    return parts.length > 0 ? parts.join('\n').trim() : null;
  }

  if (value && typeof value === 'object') {
    for (const key of [
      'text',
      'content',
      'result',
      'response',
      'summary',
      'message',
    ]) {
      const text = textFromValue(value[key]);
      if (text) {
        return text;
      }
    }
  }

  return null;
}

const RESULT_SUMMARY_KEYS = [
  'result',
  'response',
  'summary',
  'result_summary',
  'resultSummary',
  'final_answer',
  'finalAnswer',
  'text',
  'content',
  'message',
];

function messageSummaryText(message) {
  if (
    message.method === 'item/completed' &&
    message.params?.item?.type === 'agentMessage'
  ) {
    return textFromValue(message.params.item.text);
  }
  for (const key of RESULT_SUMMARY_KEYS) {
    const text = textFromValue(message[key]);
    if (text) {
      return text;
    }
  }
  return (
    textFromValue(message.part?.text) ||
    textFromValue(message.item?.content) ||
    textFromValue(message.item?.text) ||
    textFromValue(message.delta?.text)
  );
}

function extractResultSummary({ messages, plainOutput }) {
  for (const message of [...messages].reverse()) {
    if (!message || typeof message !== 'object') {
      continue;
    }
    const text = messageSummaryText(message);
    if (text) {
      return text;
    }
  }

  const plainText = (plainOutput || '').trim();
  return plainText ? plainText.slice(-4000) : null;
}

function firstNumber(messages, keys) {
  for (const message of [...messages].reverse()) {
    if (!message || typeof message !== 'object') {
      continue;
    }

    for (const key of keys) {
      const value = message[key];
      if (typeof value === 'number') {
        return value;
      }
    }
  }

  return null;
}

function directModelUsage(message) {
  return (
    message.resultModelUsage ||
    message.result_model_usage ||
    message.modelUsage ||
    message.model_usage ||
    message.usage_by_model ||
    message.stats?.models
  );
}

function addMessageUsage(usageByModel, message) {
  const model = message.model || message.message?.model || message.part?.model;
  const usage = message.usage || message.message?.usage || message.part?.tokens;
  if (isRealModelId(model) && usage && typeof usage === 'object') {
    usageByModel[model] = usageByModel[model] || [];
    usageByModel[model].push(usage);
  }
}

function extractResultModelUsage(messages) {
  for (const message of [...messages].reverse()) {
    if (!message || typeof message !== 'object') {
      continue;
    }
    const direct = directModelUsage(message);
    if (direct && typeof direct === 'object') {
      return direct;
    }
  }

  const usageByModel = {};
  for (const message of messages) {
    if (message && typeof message === 'object') {
      addMessageUsage(usageByModel, message);
    }
  }

  return Object.keys(usageByModel).length > 0 ? usageByModel : null;
}

function directSubAgentCalls(message) {
  const step = message.step_update;
  const agents = step?.subagent_info?.subagents;
  if (
    Array.isArray(agents) &&
    (step.state === 'DONE' ||
      (step.state === 'ERROR' && step.step_type === 'tool'))
  ) {
    return agents.map((agent) => ({
      type: agent.type_name || agent.role,
      description: agent.role || agent.type_name,
      sessionId: agent.conversation_id,
    }));
  }
  return (
    message.subAgentCalls ||
    message.sub_agent_calls ||
    message.subAgents ||
    message.sub_agents
  );
}

// Claude `Task`/`Agent` tool_use blocks that start a sub-agent.
function taskToolCalls(message) {
  const content = Array.isArray(message.message?.content)
    ? message.message.content
    : [];
  return content
    .filter(
      (block) =>
        block.type === 'tool_use' && ['Task', 'Agent'].includes(block.name)
    )
    .map((block) => ({
      type: 'tool_use',
      id: block.id || null,
      name: block.name,
      status: 'started',
      summary: block.input?.description || null,
    }));
}

// The first truthy value, or null.
function firstTruthy(...values) {
  return values.find(Boolean) || null;
}

// A sub-agent or collab item event, or null.
function subAgentItemCall(message) {
  const type = message.item?.type || message.item_type || message.type;
  if (typeof type !== 'string' || !/(?:sub[_-]?agent|collab)/i.test(type)) {
    return null;
  }
  return {
    type,
    id: firstTruthy(message.id, message.call_id, message.item?.id),
    name: firstTruthy(message.name, message.tool, message.item?.name),
    status: firstTruthy(message.item?.status, message.status, message.state),
    summary: extractResultSummary({ messages: [message], plainOutput: '' }),
  };
}

function extractSubAgentCalls(messages) {
  const calls = [];

  for (const message of messages) {
    if (!message || typeof message !== 'object') {
      continue;
    }

    const direct = directSubAgentCalls(message);
    if (Array.isArray(direct)) {
      calls.push(...direct);
      continue;
    }

    calls.push(...taskToolCalls(message));
    const itemCall = subAgentItemCall(message);
    if (itemCall) {
      calls.push(itemCall);
    }
  }

  return calls.length > 0 ? calls : null;
}

// Claude's synthetic API error message carries the error code as a string
// (`"error":"rate_limit"`) and the readable text in its content.
function apiErrorCode(messages) {
  const message = [...messages]
    .reverse()
    .find(
      (event) =>
        event?.type === 'assistant' &&
        event.is_api_error_message === true &&
        typeof event.error === 'string'
    );
  return message?.error || null;
}

const ERROR_MESSAGE_TYPES = new Set(['error', 'step_error', 'turn.failed']);

function isErrorMessage(message, messageType) {
  return Boolean(
    message.is_error === true ||
    message.error ||
    ERROR_MESSAGE_TYPES.has(messageType) ||
    message.status === 'error' ||
    message.subtype?.startsWith('error')
  );
}

function objectErrorOf(message) {
  const error = message.error;
  return error && typeof error === 'object' ? error : null;
}

function stringErrorOf(message) {
  return typeof message.error === 'string' && message.error;
}

function messageErrorType(message, messageType, code) {
  const objectError = objectErrorOf(message);
  return (
    (objectError &&
      (objectError.type || objectError.code || objectError.name)) ||
    stringErrorOf(message) ||
    message.errorType ||
    message.error_type ||
    (messageType === 'result' && (message.api_error || code)) ||
    messageType ||
    'execution_error'
  );
}

function messageErrorText(message) {
  const objectError = objectErrorOf(message);
  return (
    (objectError && firstErrorText([objectError])) ||
    textFromValue(message.message) ||
    textFromValue(message.result) ||
    stringErrorOf(message) ||
    'Execution failed'
  );
}

function extractErrorFromMessages(messages) {
  const code = apiErrorCode(messages);
  for (const message of [...messages].reverse()) {
    if (!message || typeof message !== 'object') {
      continue;
    }
    // A failed tool call is returned to the model; it does not decide the run.
    if (isRecoverableToolError(message)) {
      continue;
    }

    const messageType = message.type || message.subtype || message.item?.type;
    if (isErrorMessage(message, messageType)) {
      return {
        hasError: true,
        errorType: messageErrorType(message, messageType, code),
        message: messageErrorText(message),
      };
    }
  }

  return { hasError: false, errorType: null, message: null };
}

const PREFERRED_EXIT_LINE = /^(?:error\b|fatal:|(?:\/\S*\/)?(?:ba|z)?sh:\s)/i;
// `2026-05-01T10:00:00.123Z DEBUG codex_core::...` tracing telemetry is not an
// exit reason (hive-mind codex.process-exit).
const TRACING_LINE =
  /^\S*?\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+(?:TRACE|DEBUG|INFO|WARN|ERROR)\s/;

// The reason a process exited is a plain text line: JSON records, the
// ANTHROPIC_LOG=debug dump and its base64 bodies are not (hive-mind#3570).
function exitReasonLine(plainOutput) {
  const { lines } = splitOutput(plainOutput);
  const { debugLines } = classifyDebugLines(lines);
  const candidates = lines
    .filter((_, index) => !debugLines.has(index))
    .map((line) => line.trim())
    .filter((line) => line && !TRACING_LINE.test(line));
  return (
    candidates.findLast((line) => PREFERRED_EXIT_LINE.test(line)) ||
    candidates.at(-1) ||
    null
  );
}

function exitCodeError({ exitCode, signal, plainOutput }) {
  const reason = exitReasonLine(plainOutput || '');
  if (!signal) {
    return {
      hasError: true,
      errorType: 'exit_code',
      message: reason || `Process exited with code ${exitCode}`,
    };
  }
  // A signal is the cause; a preferred error line may still say why it came.
  const preferred = reason && PREFERRED_EXIT_LINE.test(reason) ? reason : null;
  return {
    hasError: true,
    errorType: 'signal',
    message: `Process exited with code ${exitCode} (${signal})${preferred ? `: ${preferred}` : ''}`,
  };
}

function detectExecutionError({
  exitCode,
  signal,
  plainOutput,
  messages,
  toolConfig,
}) {
  if (toolConfig?.detectErrors) {
    const detected = toolConfig.detectErrors({
      output: messages.map((message) => JSON.stringify(message)).join('\n'),
    });
    if (detected?.hasError) {
      return {
        hasError: true,
        errorType: detected.errorType || 'execution_error',
        message: detected.message || 'Execution failed',
      };
    }
  }

  const messageError = extractErrorFromMessages(messages);
  if (messageError.hasError) {
    return messageError;
  }

  if (exitCode !== 0) {
    return (
      (!signal && errorRecordInOutput(plainOutput)) ||
      exitCodeError({ exitCode, signal, plainOutput })
    );
  }

  return { hasError: false, errorType: null, message: null };
}

// A process that failed without an error event on stdout may have written it
// to stderr: Agent prints its fatal errors there (agent src/cli/output.ts
// outputError; hive-mind agent.lib.mjs scans both streams). Only explains a
// failed exit, so diagnostics cannot fail a successful run.
function errorRecordInOutput(plainOutput) {
  const records = parseJsonMessages(plainOutput).filter(
    (record) => record?.type === 'error'
  );
  const error = extractErrorFromMessages(records);
  return error.hasError ? error : null;
}

// Claude's API failure details, passed through for callers that log or
// classify them (hive-mind feca4bcfb: errorCode, api_error_status, terminal_reason).
// The HTTP status also comes from Codex's failure text (issue #67) and from
// Claude's `api_retry` events of a run that never reached its result (#69).
function extractApiErrorDetails(messages, authRefusal = null) {
  const result = [...messages]
    .reverse()
    .find((event) => event?.type === 'result');
  const apiMessage = [...messages]
    .reverse()
    .find(
      (event) =>
        event?.type === 'assistant' && event.is_api_error_message === true
    );
  const stringError = (event) =>
    typeof event?.error === 'string' ? event.error : null;
  return {
    apiError:
      result?.api_error ??
      stringError(result) ??
      stringError(apiMessage) ??
      null,
    apiErrorStatus: authRefusal
      ? apiRetryStatus(authRefusal)
      : resolveApiErrorStatus(messages),
    apiRetryStatus: lastApiRetryStatus(messages),
    terminalReason: result?.terminal_reason ?? null,
    requestId: result?.request_id ?? apiMessage?.request_id ?? null,
  };
}

// The run was stopped because the endpoint refused the credential; that
// refusal, not the stop signal, is why it failed (issue #69).
function applyAuthRefusal(error, authRefusal) {
  if (authRefusal) {
    Object.assign(error, {
      hasError: true,
      errorType: 'auth_refused',
      message: authRefusalMessage(authRefusal),
    });
  }
}

function extractSessionId({ explicitSessionId, messages }) {
  if (explicitSessionId) {
    return explicitSessionId;
  }
  const lastResult = [...messages]
    .reverse()
    .find((m) => m?.event === 'result' && m.result?.conversation_id);
  if (lastResult) {
    return lastResult.result.conversation_id;
  }

  for (const message of messages) {
    if (!message || typeof message !== 'object') {
      continue;
    }

    const sessionId =
      message.session_id ||
      message.sessionId ||
      message.sessionID ||
      message.thread_id ||
      message.threadId ||
      message.conversation_id ||
      message.conversationId;
    if (sessionId) {
      return sessionId;
    }
  }

  return null;
}

function publicPricingEstimate({ tool, usage, ...codexOptions }) {
  if (tool === 'codex') {
    return estimateCodexCost({ ...codexOptions, usage });
  }
  if (!usage || typeof usage !== 'object') {
    return null;
  }

  if (usage.costCoverage) {
    return null;
  }
  const cost =
    typeof usage.totalCost === 'number'
      ? usage.totalCost
      : typeof usage.totalCostUSD === 'number'
        ? usage.totalCostUSD
        : null;
  if (cost === null) {
    return null;
  }

  return tool === 'agent' || tool === 'opencode' ? cost : null;
}

function pricingInfoFor(tool, estimate) {
  return estimate === null
    ? null
    : {
        totalCostUSD: estimate,
        source: tool === 'codex' ? 'token-estimate' : `${tool}-stream-usage`,
      };
}

// Explain a run that exited cleanly but did not finish, and classify the
// error once every source has been considered.
function refineRunError(
  error,
  { streamIncomplete, background, authRefusal, throttled }
) {
  if (!error.hasError && streamIncomplete) {
    Object.assign(error, {
      hasError: true,
      errorType: 'incomplete_stream',
      message: 'Process exited before the native completion event',
    });
  }
  if (!error.hasError && background.incomplete) {
    Object.assign(error, {
      hasError: true,
      errorType: 'background_tasks_stopped',
      message: background.cause,
    });
  }
  applyAuthRefusal(error, authRefusal);
  // A server-side throttle is transient: callers retry instead of waiting for a reset.
  if (error.hasError && throttled) {
    error.errorType = 'rate_limited';
  }
}

function applyTerminalError(error, terminal, parsedOutput, plainOutput) {
  if (
    !error.hasError &&
    terminal.state !== 'completed' &&
    (terminal.state ||
      (Array.isArray(parsedOutput) &&
        parsedOutput.length === 0 &&
        !plainOutput.trim()))
  ) {
    Object.assign(error, { hasError: true, ...terminalError(terminal.state) });
  }
}
function safeError(message, diagnostics) {
  return message ? redact(message, diagnostics).slice(0, 512) : message;
}
function outcomeFields(options, terminal, error, messages) {
  const failedAfterResult = error.hasError && terminal.state === 'completed';
  return {
    outcome:
      (failedAfterResult ? 'failed' : terminal.state) ??
      (error.hasError
        ? error.errorType === 'incomplete_stream'
          ? 'incomplete'
          : 'failed'
        : 'unknown'),
    errorMessage: safeError(error.message, options.diagnostics),
    terminalEvent:
      failedAfterResult && messages.at(-1)?.type === 'error'
        ? 'error'
        : terminal.event,
    stage: options.stage ?? 'execution',
    attemptId:
      messages.findLast((m) => m.attemptId)?.attemptId ??
      options.attemptId ??
      null,
  };
}
function validBilledCost(cost) {
  return Number.isFinite(cost) && cost >= 0 ? cost : null;
}
function accountingFields(options, observed, estimate, anthropicTotalCostUSD) {
  const { tool, pricing, model, usage = {} } = options;
  const reported =
    usage?.reportedCost ?? usage?.totalCost ?? anthropicTotalCostUSD;
  return {
    currency: 'USD',
    coverage:
      usage?.costCoverage ??
      (Number.isFinite(reported) ? 'complete' : 'unknown'),
    reported,
    billed: validBilledCost(options.billedCostUSD),
    estimated: tool === 'codex' ? estimate : null,
    model: observed.observedModel,
    pricingVersion: options.pricingVersion ?? null,
    warnings:
      pricing && !pricing[observed.observedModel ?? model]
        ? ['unknown-model']
        : [],
  };
}

/**
 * Build stable, caller-facing metadata from tool-specific agent output.
 * @param {Object} options - Metadata inputs
 * @param {string} options.tool - Tool name
 * @param {number} options.exitCode - Process exit code
 * @param {string} [options.plainOutput] - Raw process output
 * @param {Object[]|null} [options.parsedOutput] - Parsed stream messages
 * @param {string|null} [options.sessionId] - Extracted session ID
 * @param {Object|null} [options.usage] - Aggregated stream token usage
 * @param {Object|null} [options.toolConfig] - Tool parser configuration
 * @param {string|null} [options.signal] - Signal that ended the process;
 *   inferred from an exit code above 128 when omitted
 * @param {boolean} [options.terminatedAfterResult] - The caller stopped the
 *   process after its result arrived
 * @param {boolean} [options.structuredOutputRequested] - A `jsonSchema` was
 *   passed, so Codex's final message is read as JSON
 * @param {Object|null} [options.authRefusal] - The `api_retry` event (401/403)
 *   on which the run was stopped by `failFastOnAuthError` (issue #69)
 * @returns {Object} Normalized result metadata
 */
export function buildNormalizedResultMetadata(options) {
  const {
    tool,
    exitCode,
    plainOutput = '',
    parsedOutput = null,
    sessionId = null,
    usage = null,
    model,
    pricing,
    toolConfig = null,
    terminatedAfterResult = false,
    structuredOutputRequested = false,
    authRefusal = null,
  } = options;
  const signal = options.signal ?? signalFromExitCode(exitCode);
  const allMessages = normalizeMessages({
    parsedOutput,
    plainOutput,
    toolConfig,
  });
  const messages = mainEvents(allMessages);
  const usageLimit = detectUsageLimit({ plainOutput, messages, tool });
  const terminal = terminalEvidence(tool, messages);
  const completed = terminal.state === 'completed';
  // Stopping a process after its completed result is the caller's own
  // signal, not the tool's verdict (hive-mind#3015 interpretClaudeExitCode).
  const exitForgiven = terminatedAfterResult && completed;
  const error = detectExecutionError({
    exitCode: exitForgiven ? 0 : exitCode,
    signal,
    plainOutput,
    messages: outcomeMessages(tool, messages),
    toolConfig,
  });
  applyTerminalError(error, terminal, parsedOutput, plainOutput);
  const background = assessBackgroundTasks({
    messages: allMessages,
    output: plainOutput,
    terminatedAfterResult,
  });
  refineRunError(error, {
    streamIncomplete: completionState(tool, messages) === 'incomplete',
    background,
    authRefusal,
    throttled: usageLimit.throttled,
  });
  const anthropicTotalCostUSD = firstNumber(messages, [
    'total_cost_usd',
    'totalCostUsd',
    'anthropicTotalCostUSD',
  ]);
  const observed = extractObservedModels(allMessages);
  const estimate = publicPricingEstimate({
    tool,
    usage,
    pricing,
    model,
    observedModel: observed.observedModel,
    messages,
  });

  return {
    tool,
    exitCode,
    signal,
    ...outcomeFields(options, terminal, error, messages),
    success:
      (exitCode === 0 || exitForgiven) &&
      !usageLimit.reached &&
      !error.hasError,
    terminatedAfterResult: Boolean(terminatedAfterResult),
    sessionId: extractSessionId({
      explicitSessionId: sessionId,
      messages,
    }),
    limitReached: usageLimit.reached,
    limitResetTime: usageLimit.resetTime,
    limitTimezone: usageLimit.timezone,
    limitResetsAt: usageLimit.resetsAt,
    limitWindow: usageLimit.window,
    usageWindows: extractUsageWindows(messages),
    contextUsage: extractContextUsage(allMessages),
    anthropicTotalCostUSD,
    accounting: accountingFields(
      options,
      observed,
      estimate,
      anthropicTotalCostUSD
    ),
    publicPricingEstimate: estimate,
    pricingInfo: pricingInfoFor(tool, estimate),
    resultSummary: extractResultSummary({ messages, plainOutput }),
    structuredOutput: extractStructuredOutput({
      tool,
      messages,
      plainOutput,
      requested: structuredOutputRequested,
    }),
    resultModelUsage: extractResultModelUsage(messages),
    ...observed,
    streamTokenUsage: usage,
    subAgentCalls: extractSubAgentCalls(allMessages),
    errorDuringExecution: error.hasError,
    errorType: error.errorType,
    ...extractApiErrorDetails(messages, authRefusal),
    runningBackgroundTasks: background.runningBackgroundTasks,
    backgroundTasksStopped: background.backgroundTasksStopped,
    stoppedBackgroundTasks: background.stoppedBackgroundTasks,
    printWaitCeilingSeconds: background.printWaitCeilingSeconds,
  };
}

import { withReasoning } from './reasoning.mjs';
import { completionState, childEvent, mainTurnFilter } from '../completion.mjs';
import { emitted as sessionId } from '../monitor-record.mjs';
import {
  buildPermissionResponse,
  normalizePermissionRequest,
} from '../permissions/normalize.mjs';
import { nativeUsage } from '../tools/usage.mjs';
import { lineReader } from './native-process.mjs';
import { unsupported } from './native-args.mjs';

export function protocol(message) {
  return Object.assign(new Error(message), { code: 'protocol' });
}

function blocksText(content) {
  if (typeof content === 'string') {
    return content;
  }
  return Array.isArray(content)
    ? content
        .filter((item) => item.type === 'text')
        .map((item) => item.text)
        .join('')
    : undefined;
}

function deltaOf(record) {
  return (
    record.event?.delta?.text ??
    record.assistantMessageEvent?.delta ??
    record.item?.text ??
    record.part?.text
  );
}

function contentOf(record) {
  if (
    record.message?.role === 'user' ||
    ['message_start', 'turn_end'].includes(record.type)
  ) {
    return undefined;
  }
  const text =
    deltaOf(record) ??
    record.text ??
    (typeof record.delta === 'string' ? record.delta : undefined) ??
    blocksText(record.message?.content) ??
    blocksText(record.content);
  if (
    typeof text === 'string' &&
    record.role !== 'user' &&
    record.type !== 'user'
  ) {
    return text;
  }
  return resultText(record);
}

function resultText(record) {
  const result =
    record.result?.text ??
    record.result?.response ??
    record.result ??
    record.response;
  return typeof result === 'string' ? result : undefined;
}

function isTool(record) {
  const item = record.item?.type;
  return (
    /^(?:tool_|tool\.)/.test(record.type) ||
    [
      'command_execution',
      'file_change',
      'mcp_tool_call',
      'web_search',
    ].includes(item) ||
    record.message?.content?.some?.((block) =>
      ['tool_use', 'tool_result'].includes(block?.type)
    )
  );
}

function failureMessage(record, text) {
  return (
    record.message ?? record.error?.message ?? text ?? 'Agent returned an error'
  );
}

function failed(record) {
  return (
    record.type === 'error' ||
    record.type === 'turn.failed' ||
    record.is_error === true ||
    (record.event === 'result' &&
      ['ERROR', 'FAILED', 'FAILURE'].includes(record.result?.status)) ||
    (record.type === 'result' && record.status === 'error')
  );
}

function usageFor(tool, record) {
  if (
    record.usage ||
    record.message?.usage ||
    record.stats ||
    record.result?.usage ||
    record.part?.tokens
  ) {
    return nativeUsage(tool, [record]);
  }
  return undefined;
}

function kindOf(record, text) {
  if (failed(record)) {
    return 'error';
  }
  if (isTool(record)) {
    return 'tool';
  }
  if (
    record.type === 'stream_event' ||
    record.type === 'message_update' ||
    record.delta ||
    record.event === 'delta'
  ) {
    return 'partial';
  }
  if (text || record.type === 'result' || record.event === 'result') {
    return 'result';
  }
  if (record.type === 'turn.started') {
    return 'turn';
  }
  return 'native';
}

function liveTerminal(tool, record) {
  if (tool === 'agent') {
    // In agent's Claude dialect every step_finish becomes result.
    return ['idle', 'session_idle'].includes(record.type);
  }
  return (
    !record.parent_tool_use_id &&
    (record.type === 'result' || record.event === 'result')
  );
}

function handleRequest(record, event, tool, relay, pending, emit) {
  const request = normalizePermissionRequest({
    tool: relay,
    message: record,
  });
  if (request) {
    if (!request.id || pending.has(request.id)) {
      throw protocol('Missing or duplicate permission request id');
    }
    pending.set(request.id, request);
    emit({
      ...event,
      type: 'request',
      requestId: request.id,
      request: { ...request, tool },
    });
    return true;
  }
  if (
    record.type === 'control_cancel_request' ||
    record.type === 'control_response'
  ) {
    pending.delete(record.request_id ?? record.response?.request_id);
  }
  return false;
}

function requestIdOf(record) {
  return record.request_id ?? record.response?.request_id;
}

function terminalDetector({ tool, connector }) {
  if (!['qwen-io', 'qwen-io-attach'].includes(connector)) {
    return (record) => liveTerminal(tool, record);
  }
  // Qwen's TUI finalizes the main assistant message without a top-level
  // result. Ignore tool calls and nested messages until a final answer.
  let final = false;
  return (record) => {
    if (record.parent_tool_use_id) {
      return false;
    }
    if (record.type === 'assistant') {
      final = !isTool(record) && record.message?.stop_reason !== 'tool_use';
    }
    if (
      record.type === 'result' ||
      (final && record.event?.type === 'message_stop')
    ) {
      final = false;
      return true;
    }
    return false;
  };
}

export function eventsFor(options, emit, complete) {
  const { tool } = options;
  const pending = new Map();
  let session;
  let count = 0;
  let failure, outcome;
  const current = mainTurnFilter();
  let partial = '';
  const terminal = terminalDetector(options);
  const relay = tool === 'qwen' ? 'claude' : tool;
  function messageText(record) {
    const text = contentOf(record);
    // Gemini marks a content chunk with delta:true then emits only status
    // and usage on the terminal result.
    if (tool === 'gemini' && record.delta && text) {
      partial = (partial + text).slice(-4194304);
    } else if (tool === 'gemini' && record.type === 'result') {
      return text ?? partial;
    }
    return text;
  }
  function accepts(record) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw protocol(`Expected a JSON object from ${tool}`);
    }
    count++;
    if (!current(record)) {
      if (childEvent(record)) {
        // Keep subagent data available to consumers, including permission requests,
        // without adopting the child's IDs or completing the enclosing turn.
        const nested = { native: record, sessionId: session };
        if (!handleRequest(record, nested, tool, relay, pending, emit)) {
          const text = contentOf(record);
          const usage = usageFor(tool, record);
          if (usage) {
            emit({ ...nested, type: 'usage', usage });
          }
          emit({
            ...nested,
            ...withReasoning(record, { type: kindOf(record, text), text }),
          });
        }
      }
      return false;
    }
    return true;
  }
  function frame(record) {
    if (!accepts(record)) {
      return;
    }
    const id = sessionId(record);
    if (id && id !== session) {
      session = id;
      emit({ type: 'session', sessionId: session, native: record });
    }
    const event = {
      native: record,
      sessionId: session,
      turnId: record.turn_id,
    };
    if (handleRequest(record, event, tool, relay, pending, emit)) {
      return;
    }
    const text = messageText(record);
    const usage = usageFor(tool, record);
    if (usage) {
      emit({ ...event, type: 'usage', usage });
    }
    const state = completionState(tool, [record]);
    outcome = state ?? outcome;
    const type = ['failed', 'cancelled', 'interrupted', 'no-work'].includes(
      state
    )
      ? 'error'
      : kindOf(record, text);
    if (state === 'completed') {
      failure = undefined;
    }
    if (type === 'error' && !record.parent_tool_use_id) {
      failure = failureMessage(record, text);
    }
    emit({
      ...event,
      ...withReasoning(record, { type, text }),
      outcome: state,
      requestId: requestIdOf(record),
    });
    if (complete && terminal(record)) {
      pending.clear();
      complete({ ...event, type: 'complete', error: failure, outcome });
      outcome = undefined;
      failure = undefined;
    }
  }

  function respond(requestId, response) {
    const request = pending.get(requestId);
    if (!request) {
      throw protocol('Unknown or completed permission request');
    }
    const decision =
      typeof response === 'string' ? response : response?.decision;
    if (!['once', 'always', 'reject'].includes(decision)) {
      unsupported('Expected permission decision once, always or reject');
    }
    const updated = response?.updatedInput;
    if (updated && (relay !== 'claude' || decision === 'reject')) {
      unsupported('updatedInput requires a Claude or Qwen allow decision');
    }
    const reply = buildPermissionResponse({
      tool: relay,
      request: updated ? { ...request, input: updated } : request,
      decision,
    });
    pending.delete(requestId);
    return reply;
  }

  return {
    frame,
    respond,
    status: () => ({ sessionId: session, error: failure, count, outcome }),
  };
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw protocol('Malformed native JSON output');
  }
}

// --output-format json is one document (possibly a multiline array), unlike
// codex exec --json, opencode run --format json, and pi --mode json.
export function outputReader(options, format, events, emit) {
  const { tool, connector } = options;
  const document =
    format === 'json' && !['opencode', 'codex', 'pi'].includes(tool);
  if (format !== 'text' && !document) {
    return lineReader((line) => events.frame(parse(line)));
  }
  let data = '';
  return (chunk, eof) => {
    data += chunk;
    if (data.length > 16 * 1024 * 1024) {
      throw protocol('Native output document exceeds 16 MiB');
    }
    if (!eof) {
      return;
    }
    if (document) {
      if (!data.trim()) {
        return;
      }
      const value = parse(data);
      for (const item of Array.isArray(value) ? value : [value]) {
        events.frame(item);
      }
    } else {
      const id = connector === 'background' ? data.trim() : undefined;
      emit({ type: 'result', text: data, native: data, sessionId: id });
    }
  };
}

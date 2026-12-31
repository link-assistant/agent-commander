import { reasoningContent } from './reasoning.mjs';
import { mainEvents } from './completion.mjs';
function shellInput(item) {
  return item.command === undefined ? undefined : { command: item.command };
}

function codexInput(item) {
  if (item.type === 'file_change') {
    return item.changes;
  }
  return item.type === 'web_search'
    ? (item.action ?? { query: item.query })
    : { prompt: item.prompt };
}

// Only inspect native event envelopes. A tool's output can itself contain
// arbitrary messages, including strings that look like calls or final answers.
class Activity {
  calls = new Map();
  results = new Map();
  content = '';

  call(id, name, input) {
    if (typeof name !== 'string' || !name) {
      return;
    }
    if (typeof id !== 'string' || !id) {
      id = `call_${this.calls.size + 1}`;
    }
    if (input === undefined && this.calls.has(id)) {
      return id;
    }
    this.calls.set(id, {
      id,
      type: 'function',
      function: { name, arguments: JSON.stringify(input ?? {}) },
    });
    return id;
  }

  result(id, output, failed = false) {
    if (id) {
      this.results.set(id, {
        tool_call_id: id,
        status: failed ? 'error' : 'completed',
        output: output ?? null,
      });
    }
  }

  step(event) {
    const part = event.part ?? event;
    if (event.type === 'step_start') {
      this.content = '';
    } else if (event.type === 'text') {
      this.content += part.text ?? '';
    } else if (event.type === 'tool_use') {
      const state = part.state ?? part;
      const id = this.call(
        part.callID ?? part.id,
        part.tool ?? part.name,
        state.input
      );
      if (state.status === 'error' || Boolean(state.error)) {
        this.result(id, state.error ?? state.output, true);
      } else if (state.status === 'completed' || state.output !== undefined) {
        this.result(id, state.output);
      }
    }
  }

  codex({ type, item = {} }) {
    if (!['item.started', 'item.completed'].includes(type)) {
      return;
    }
    const { id, type: kind } = item;
    if (kind === 'agent_message') {
      this.content = item.text ?? '';
      return;
    }
    const failed = item.status === 'failed' || Boolean(item.error);
    const complete = type === 'item.completed';
    if (kind === 'command_execution') {
      this.call(id, 'shell', shellInput(item));
      if (complete) {
        this.result(
          id,
          item.aggregated_output,
          failed || Boolean(item.exit_code)
        );
      }
    } else if (kind === 'mcp_tool_call') {
      this.call(id, item.tool, item.arguments);
      if (complete) {
        this.result(id, item.error ?? item.result, failed);
      }
    } else if (
      ['file_change', 'web_search', 'collab_tool_call'].includes(kind)
    ) {
      this.call(id, item.tool ?? kind, codexInput(item));
      if (complete) {
        this.result(id, item, failed);
      }
    }
  }

  // App-server v2 uses camelCase items under params, while exec uses
  // snake_case items under the top-level event.
  appServer({ method, params }, sessionId) {
    if (
      params?.threadId !== sessionId ||
      !['item/started', 'item/completed'].includes(method)
    ) {
      return;
    }
    const item = params.item;
    if (!item?.type) {
      return;
    }
    this.codex({
      type: method.replace('/', '.'),
      item: {
        ...item,
        type: item.type.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`),
        aggregated_output: item.aggregatedOutput,
        exit_code: item.exitCode,
      },
    });
  }

  pi(event) {
    if (event.type === 'message_end' && event.message?.role === 'assistant') {
      this.blocks({ type: 'assistant', message: event.message });
    } else if (event.type === 'tool_execution_start') {
      this.call(event.toolCallId, event.toolName, event.args);
    } else if (event.type === 'tool_execution_end') {
      this.result(event.toolCallId, event.result, event.isError);
    } else {
      this.chat(event);
    }
  }

  chat(event) {
    if (event.type === 'tool_use') {
      this.call(event.tool_id, event.tool_name, event.parameters);
    } else if (event.type === 'tool_result') {
      this.result(
        event.tool_id,
        event.output ?? event.error,
        event.status === 'error'
      );
    } else if (event.type === 'message' && event.role === 'assistant') {
      this.content += event.content ?? '';
    } else if (event.type === 'result' || event.stats) {
      const answer = event.result ?? event.response;
      if (!event.parent_tool_use_id && typeof answer === 'string') {
        this.content = answer;
      }
    } else if (['assistant', 'user'].includes(event.type)) {
      this.blocks(event);
    }
  }

  blocks(event) {
    const blocks = event.message?.content;
    if (!Array.isArray(blocks)) {
      return;
    }
    let text = '';
    for (const block of blocks) {
      if (block.type === 'tool_use' && event.type === 'assistant') {
        this.call(block.id, block.name, block.input);
      } else if (block.type === 'tool_result') {
        this.result(block.tool_use_id, block.content, block.is_error);
      } else if (block.type === 'text') {
        text += block.text;
      }
    }
    if (event.type === 'assistant' && !event.parent_tool_use_id) {
      this.content = text;
    }
  }

  antigravity(event) {
    const step = event.step_update;
    const tool = step?.tool_info;
    if (tool && ['DONE', 'ERROR'].includes(step.state)) {
      const id = this.call(tool.id, tool.name, tool.input ?? tool.arguments);
      this.result(
        id,
        tool.output ?? tool.result ?? tool.error,
        step.state === 'ERROR'
      );
    } else if (step?.step_type === 'agent_response') {
      this.content += step.text_delta ?? '';
    }
    this.content = event.result?.response ?? event.response ?? this.content;
  }

  collect(tool, event, sessionId) {
    switch (tool) {
      case 'agent':
      case 'opencode':
        return this.step(event);
      case 'codex':
        return event.method
          ? this.appServer(event, sessionId)
          : this.codex(event);
      case 'pi':
        return this.pi(event);
      case 'agy':
      case 'antigravity':
        return this.antigravity(event);
      default:
        return this.chat(event);
    }
  }
}

/** Build the single response for start-agent --result-json. */
export function runResult({ output, metadata }) {
  const activity = new Activity();
  for (const event of mainEvents(output.parsed ?? [])) {
    if (event) {
      activity.collect(metadata.tool, event, metadata.sessionId);
    }
  }
  const toolCalls = [...activity.calls.values()];
  const results = toolCalls.map(
    ({ id }) =>
      activity.results.get(id) ?? {
        tool_call_id: id,
        status: 'unavailable',
        output: null,
      }
  );
  const content = typeof activity.content === 'string' ? activity.content : '';
  const work = content.trim() || results.some((r) => r.status === 'completed');
  const success = metadata.success && Boolean(work);
  return {
    success,
    status: !metadata.success ? 'failed' : success ? 'settled' : 'no_work',
    outcome: metadata.success && !work ? 'no-work' : metadata.outcome,
    tool: metadata.tool,
    stage: metadata.stage,
    attempt_id: metadata.attemptId,
    terminal_event: metadata.terminalEvent,
    exit_code: metadata.exitCode,
    signal: metadata.signal,
    error_message: metadata.errorMessage,
    usage: metadata.streamTokenUsage,
    accounting: metadata.accounting,
    session_id: metadata.sessionId,
    error_type: metadata.errorType,
    choices: [
      {
        index: 0,
        finish_reason: success ? 'stop' : null,
        message: {
          role: 'assistant',
          content,
          reasoning_content: reasoningContent({ output, metadata }),
          tool_calls: toolCalls,
        },
      },
    ],
    tool_results: results,
  };
}

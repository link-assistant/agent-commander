// One child and one turn per call. The runner keeps ownership of process
// groups, deadlines, signals and output. Only this module owns protocol stdin.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { mapModelToId } from './tools/codex.mjs';
import { normalizeExtraArgs } from './tools/shell.mjs';
import {
  codexMcpServersOverride,
  jsonSchemaArg,
  normalizeAttachments,
} from './tools/launch-options.mjs';
import { startCommand } from './executor.mjs';

const sandboxTypes = new Map([
  ['read-only', 'readOnly'],
  ['workspace-write', 'workspaceWrite'],
  ['danger-full-access', 'dangerFullAccess'],
]);

function checkOptions(o) {
  if (o.detached || (o.isolation && o.isolation !== 'none')) {
    throw new Error(
      'Stdio connectors require an attached run without isolation'
    );
  }
  if (
    o.gateway ||
    o.liveInput ||
    o.additionalDirectories?.length ||
    o.inputFiles?.length ||
    o.approveEach ||
    o.planOnly
  ) {
    throw new Error(
      'Stdio connectors do not support gateway, live-input, additional directories, input files, approve-each or plan-only'
    );
  }
  checkSandbox(o);
}

function checkSandbox(o) {
  if (o.sandboxMode && !sandboxTypes.has(o.sandboxMode)) {
    throw new Error('Unsupported sandbox mode for Codex app-server');
  }
  if (
    o.readOnly &&
    ((o.sandboxMode && o.sandboxMode !== 'read-only') ||
      (o.approvalMode && o.approvalMode !== 'never'))
  ) {
    throw new Error('Read-only requires read-only sandbox and never approval');
  }
}

/** Return raw argv for a protocol child, or null for ordinary CLI runs. */
export function connectorArgs(o) {
  if (!o.connector || o.connector === 'cli') {
    return null;
  }
  checkOptions(o);
  const extra = normalizeExtraArgs(o.extraArgs);
  if (extra.some((arg) => /^--(?:mode|listen)(?:=|$)/.test(arg))) {
    throw new Error('Native flags cannot override the connector transport');
  }
  if (o.connector === 'rpc' && o.tool === 'pi') {
    const args = ['--mode', 'rpc', '--no-session'];
    if (o.model) {
      args.push('--model', o.model);
    }
    if (o.systemPrompt) {
      args.push('--system-prompt', o.systemPrompt);
    }
    return args.concat(extra);
  }
  if (o.connector === 'app-server' && o.tool === 'codex') {
    const args = ['app-server', '--listen', 'stdio://', ...extra];
    if (o.mcpConfig !== undefined && o.mcpConfig !== null) {
      args.push('-c', codexMcpServersOverride(o.mcpConfig, o.workingDirectory));
    }
    if (o.webAccess !== undefined) {
      args.push('-c', `web_search="${o.webAccess ? 'live' : 'disabled'}"`);
    }
    return args;
  }
  throw new Error('Unsupported tool and connector combination');
}

function codexThread(o) {
  return {
    cwd: resolve(o.workingDirectory),
    threadId: o.resume || undefined,
    model: o.model ? mapModelToId({ model: o.model }) : undefined,
    sandbox: o.readOnly ? 'read-only' : o.sandboxMode,
    approvalPolicy: o.readOnly ? 'never' : o.approvalMode,
    developerInstructions: o.systemPrompt || undefined,
  };
}

function validThread(request, result) {
  const { sandbox, approvalPolicy, threadId } = request;
  return Boolean(
    result?.thread?.id &&
    (!threadId || result.thread.id === threadId) &&
    (!sandbox || result.sandbox?.type === sandboxTypes.get(sandbox)) &&
    (!approvalPolicy || result.approvalPolicy === approvalPolicy)
  );
}

function decline({ id, method }) {
  if (
    [
      'item/commandExecution/requestApproval',
      'item/fileChange/requestApproval',
    ].includes(method)
  ) {
    return { id, result: { decision: 'decline' } };
  }
  if (method === 'item/permissions/requestApproval') {
    return { id, result: { permissions: {}, scope: 'turn' } };
  }
  return { id, error: { code: -32601, message: 'Client request declined' } };
}

function codexProtocol(o, prompt, outputSchema) {
  const thread = codexThread(o);
  const input = [
    { type: 'text', text: prompt },
    ...normalizeAttachments(o.attachments).map((path) => ({
      type: 'localImage',
      path: resolve(o.workingDirectory, path),
    })),
  ];
  let pending = 1;
  let threadId;
  let turnId;
  const early = new Map();
  function response({ id, error, result }, send) {
    if (error || !result) {
      return false;
    }
    pending++;
    if (id === 1) {
      send({ method: 'initialized' });
      send({
        id: 2,
        method: o.resume ? 'thread/resume' : 'thread/start',
        params: thread,
      });
    } else if (id === 2) {
      if (!validThread(thread, result)) {
        return false;
      }
      threadId = result.thread.id;
      send({
        id: 3,
        method: 'turn/start',
        params: {
          threadId,
          input,
          effort: o.reasoningEffort,
          summary: o.reasoningSummary,
          serviceTier: o.serviceTier,
          outputSchema,
        },
      });
    } else if (id === 3) {
      turnId = result.turn?.id;
      return turnId ? early.get(turnId) : false;
    }
    return undefined;
  }
  return {
    first: {
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'agent_commander', version: '1.0.0' } },
    },
    receive({ id, method, params, result, error }, send) {
      if (method && id !== undefined) {
        send(decline({ id, method }));
      } else if (
        method === 'turn/completed' &&
        threadId &&
        params?.threadId === threadId &&
        params.turn?.id
      ) {
        if (turnId === params.turn.id) {
          return params.turn.status === 'completed';
        }
        // A fast turn can complete before its turn/start response.
        if (!turnId) {
          early.set(params.turn.id, params.turn.status === 'completed');
        }
      } else if (id === pending) {
        return response({ id, error, result }, send);
      }
      return undefined;
    },
  };
}

function lastAssistant(event) {
  if (event.type === 'message_end' && event.message?.role === 'assistant') {
    return event.message;
  }
  if (event.type === 'agent_end') {
    return event.messages?.findLast((m) => m.role === 'assistant');
  }
  return undefined;
}

function piProtocol(prompt) {
  let accepted = false;
  let settled = false;
  let failed = false;
  return {
    first: { id: 'prompt', type: 'prompt', message: prompt },
    receive(event, send) {
      if (
        event.type === 'extension_ui_request' &&
        ['confirm', 'select', 'input', 'editor'].includes(event.method)
      ) {
        send({ type: 'extension_ui_response', id: event.id, cancelled: true });
      }
      if (
        event.type === 'response' &&
        (event.id === 'prompt' || event.command === 'parse')
      ) {
        if (!event.success) {
          return false;
        }
        if (event.data?.disposition === 'handled') {
          return true;
        }
        accepted = true;
      }
      const assistant = lastAssistant(event);
      if (assistant) {
        failed =
          Boolean(assistant.errorMessage) ||
          ['aborted', 'error'].includes(assistant.stopReason);
      }
      if (event.type === 'agent_settled') {
        settled = true;
        failed ||= event.aborted;
      }
      return accepted && settled ? !failed : undefined;
    },
  };
}

async function prepareProtocol(o) {
  const read = (file) => readFile(resolve(o.workingDirectory, file), 'utf8');
  const prompt = o.promptFile ? await read(o.promptFile) : (o.prompt ?? '');
  if (o.tool === 'pi') {
    return piProtocol(prompt);
  }
  const schema = o.jsonSchemaFile ? await read(o.jsonSchemaFile) : o.jsonSchema;
  return codexProtocol(
    o,
    prompt,
    schema === undefined || schema === null
      ? undefined
      : JSON.parse(jsonSchemaArg(schema))
  );
}

export async function startConnector(command, options, o) {
  const protocol = await prepareProtocol(o);
  let pending = '';
  let success;
  const send = (frame) => handle.writeStdin(`${JSON.stringify(frame)}\n`);
  const handle = await startCommand(command, {
    ...options,
    pipeStdin: true,
    onStdout(chunk) {
      const processed = options.onStdout?.(chunk);
      if (success !== undefined) {
        return processed;
      }
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      if (pending.length > 4 * 1024 * 1024) {
        success = false;
        handle.endStdin();
        return processed;
      }
      for (const line of lines) {
        if (!line.trim()) {
          continue;
        }
        try {
          success = protocol.receive(JSON.parse(line), send);
        } catch {
          success = false;
        }
        if (success !== undefined) {
          handle.endStdin();
          break;
        }
      }
      return processed;
    },
  });
  send(protocol.first);
  // EOF before the terminal notification is a failed run even on exit 0.
  const exit = handle.waitForExit().then((code) => code || (success ? 0 : 1));
  return { ...handle, waitForExit: () => exit };
}

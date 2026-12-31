#!/usr/bin/env node
// Deterministic protocol peer used by JS, CLI and Rust connector tests.
// Entrypoint doubles as the fixture executable for stdio transports.
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

export function makePeer(send, scenario = '') {
  let turn = 0;
  let threadId = 'mock-thread';
  let permission;
  let awaiting;
  const ok = (id, result) => send({ id, result });
  const notify = (method, params) =>
    send({ method, params: { threadId, ...params } });
  const finish = (status = 'completed') =>
    notify('turn/completed', { turn: { id: String(turn), status } });

  function pi({ type, id, message, cancelled }) {
    const ack = (data) =>
      send({ id, type: 'response', command: type, success: true, data });
    if (type === 'get_state') {
      ack({ sessionId: 'pi-session' });
    } else if (type === 'prompt') {
      ack({ disposition: message === 'handled' ? 'handled' : 'started' });
      if (message === 'handled') {
        return;
      }
      send({ type: 'agent_start' });
      send({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: message },
      });
      send({ type: 'agent_end' });
      if (message === 'ask') {
        send({
          type: 'extension_ui_request',
          id: 'ui',
          method: 'confirm',
          title: 'Proceed?',
        });
      }
    } else if (type === 'extension_ui_response') {
      assert.equal(cancelled, true);
      assert.equal(id, 'ui');
      send({ type: 'agent_settled', aborted: false });
    } else if (type === 'steer') {
      awaiting = ack;
    } else if (type === 'follow_up') {
      ack({ disposition: 'queued' });
      awaiting?.({ disposition: 'queued' }); // Deliberately out of order.
      send({ type: 'agent_start' });
      send({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: message }],
          usage: { output: 2 },
        },
      });
      send({ type: 'agent_end' });
      send({ type: 'agent_settled', aborted: false });
    } else if (type === 'abort') {
      ack();
      send({ type: 'agent_settled', aborted: true });
    }
  }

  function start(id, params) {
    const text = params.input[0].text;
    turn++;
    const current = { id: String(turn), status: 'inProgress' };
    const stale = { id: 'stale', status: 'completed' };
    notify('turn/completed', { turn: stale });
    notify('turn/started', { turn: current });
    if (text !== 'Second message') {
      ok(id, { turn: current });
    }
    notify('turn/completed', { threadId: 'wrong', turn: current });
    notify('turn/completed', { turn: stale });
    notify('item/reasoning/summaryTextDelta', { turnId: current.id, delta: 'Plan' });
    notify('item/agentMessage/delta', { turnId: current.id, delta: text });
    if (text === 'hold') {
      return;
    }
    if (text === 'ask') {
      permission = (result) => {
        assert.equal(result.decision, 'decline');
        finish();
      };
      send({
        method: 'item/commandExecution/requestApproval',
        id: 17,
        params: { threadId, turnId: current.id },
      });
      return;
    }
    notify('item/completed', {
      turnId: current.id,
      item: { type: 'agentMessage', text },
    });
    finish();
    if (text === 'Second message') {
      ok(id, { turn: current });
    }
  }

  return (frame) => {
    const { id, method, params } = frame;
    if (frame.type) {
      pi(frame);
      return;
    }
    if (frame.result) {
      permission(frame.result);
      return;
    }
    switch (method) {
      case 'initialize':
        if (scenario === 'auth') {
          send({
            id,
            error: { code: -32000, message: 'Authentication required' },
          });
          break;
        }
        ok(id, {
          protocolVersion: params.protocolVersion,
          agentCapabilities: { loadSession: scenario !== 'old' },
          capabilities: { tools: {} },
          userAgent: 'mock/0.180.0',
        });
        break;
      case 'initialized':
      case 'notifications/initialized':
        break;
      case 'thread/resume':
      case 'thread/start':
        threadId = params.threadId ?? threadId;
        ok(id, {
          thread: { id: threadId, turns: [] },
          sandbox: {
            type: scenario === 'unsafe' ? 'dangerFullAccess' : 'readOnly',
          },
          approvalPolicy: params.approvalPolicy,
          approvalsReviewer: params.approvalsReviewer,
        });
        break;
      case 'thread/queue/list':
        if (scenario === 'old') {
          send({ id, error: { code: -32601, message: 'Method not found' } });
        } else {
          ok(id, { data: [] });
        }
        break;
      case 'turn/start':
        start(id, params);
        break;
      case 'turn/steer':
        assert.equal(params.expectedTurnId, String(turn));
        ok(id, { turnId: String(turn) });
        break;
      case 'thread/queue/add':
        assert.ok(params.clientUserMessageId);
        assert.equal(params.expectedTurnId, undefined);
        ok(id, { queuedSubmission: { id: 'follow-up' } });
        break;
      case 'turn/interrupt':
        assert.equal(params.turnId, String(turn));
        ok(id, {});
        finish('interrupted');
        break;
      case 'session/new':
      case 'session/load':
        ok(id, { sessionId: params.sessionId ?? 'acp-session' });
        break;
      case 'session/prompt':
        send({
          method: 'session/update',
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_thought_chunk',
              content: {type:'text', text:'Plan'},
            },
          },
        });
        send({
          method: 'session/update',
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: params.prompt[0],
            },
          },
        });
        if (params.prompt[0].text === 'ask') {
          permission = (result) => {
            assert.equal(result.outcome.outcome, 'cancelled');
            ok(id, { stopReason: 'cancelled' });
          };
          send({
            id,
            method: 'session/request_permission',
            params: { sessionId: params.sessionId },
          });
        } else {
          ok(id, { stopReason: 'end_turn' });
        }
        break;
      case 'session/cancel':
        break;
      case 'tools/list':
        ok(id, {
          tools: [
            { name: 'codex' },
            { name: 'codex-reply' },
            { name: 'Agent' },
            { name: 'SendMessage' },
          ],
        });
        break;
      case 'tools/call':
        if (params.name === 'Agent') {
          ok(id, {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  status: 'completed',
                  agentId: 'agent-1',
                  content: [{ type: 'text', text: 'reply' }],
                }),
              },
            ],
          });
          break;
        }
        if (params.name === 'SendMessage') {
          assert.equal(params.arguments.to, 'agent-1');
          ok(id, {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ success: true, message: 'Accepted' }),
              },
            ],
          });
          break;
        }
        assert.equal(params.name, turn++ ? 'codex-reply' : 'codex');
        if (turn > 1) {
          assert.equal(params.arguments.threadId, threadId);
        }
        ok(id, {
          structuredContent: { content: params.arguments.prompt, threadId },
        });
        break;
      default:
        throw new Error(`unexpected method: ${method}`);
    }
  };
}

function main(args) {
  const scenario = process.env.RPC_SCENARIO;
  if (args.includes('--help')) {
    console.log(
      '  app-server  mock\n  queue  mock\n  mcp-server  mock\n  mcp  mock\n  acp  mock\n  --mode rpc\n',
      scenario === 'old' ? '--experimental-acp' : '--acp'
    );
    return;
  }
  if (args.includes('--version')) {
    console.log('0.180.0');
    return;
  }
  if (args[0] === 'queue') {
    assert.ok(args.includes('--thread') && args.includes('--message'));
    console.log('Queued');
    return;
  }
  if (scenario === 'old' && args[0]?.includes('acp')) {
    assert.equal(args[0], '--experimental-acp');
  }
  const peer = makePeer((record) => {
    const frame = Buffer.from(`${JSON.stringify(record)}\r\n`);
    // Split a multibyte sequence where possible.
    const index = Math.max(1, frame.findIndex((byte) => byte > 127) + 1);
    process.stdout.write(frame.subarray(0, index));
    process.stdout.write(frame.subarray(index));
  }, scenario);
  console.error('not a protocol record');
  createInterface({ input: process.stdin }).on('line', (line) => {
    if (scenario === 'malformed') {
      console.log('invalid');
      return;
    }
    if (scenario === 'eof') {
      process.exit(1);
    }
    if (scenario === 'stall') {
      return;
    }
    peer(JSON.parse(line));
  });
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  main(process.argv.slice(2));
}

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectAgent } from '../src/connectors/session.mjs';
import { probeConnector } from '../src/connectors/registry.mjs';

const small = { timeout: 15000 };
const options = { connector: 'sdk', timeoutMs: 5000 };

test(
  'Codex SDK reuses the resumed read-only thread with structured content',
  small,
  async () => {
    const calls = [],
      seen = [];
    const thread = {
      id: 'thread',
      async runStreamed(input, { signal }) {
        calls.push({ input, signal });
        return {
          events: [
            { type: 'thread.started', thread_id: 'thread' },
            {
              type: 'item.completed',
              item: { type: 'reasoning', text: 'Plan' },
            },
            {
              type: 'item.completed',
              item: { type: 'agent_message', text: 'reply' },
            },
            { type: 'turn.completed', usage: { output_tokens: 2 } },
          ],
        };
      },
    };
    const sdk = {
      Codex: class {
        resumeThread(id, config) {
          assert.equal(id, 'thread');
          assert.equal(config.sandboxMode, 'read-only');
          assert.equal(config.approvalPolicy, 'never');
          return thread;
        }
      },
    };
    const session = await connectAgent({
      ...options,
      tool: 'codex',
      sdk,
      resume: 'thread',
      readOnly: true,
      onEvent: (event) => seen.push(event),
    });
    try {
      await session.sendMessage('one', { attachments: ['test.png'] });
      await session.waitForCompletion();
      await session.sendMessage([{ type: 'text', text: 'two' }]);
      await session.waitForCompletion();
      assert.equal(
        seen.filter((e) => e.type === 'reasoning' && e.text === 'Plan').length,
        2
      );
      assert.equal(calls[0].input[1].type, 'local_image');
      assert.notEqual(calls[0].signal, calls[1].signal);
      assert.equal(seen.filter((record) => record.type === 'usage').length, 2);
    } finally {
      await session.close();
    }
  }
);

for (const tool of ['claude', 'qwen']) {
  test(
    `${tool} SDK accepts a follow-up and handles rejected permissions without granting access`,
    small,
    async () => {
      const probe = await probeConnector({
        ...options,
        tool,
        sdk: {},
        approveEach: true,
      });
      assert.equal(probe.code, 'unsupported');
      const mixed = [],
        frames = [],
        decisions = [];
      let interrupted = false;
      const sdk = {
        query({ prompt, options: settings }) {
          assert.equal(settings.permissionMode, 'default');
          assert.equal(settings.includePartialMessages, true);
          return {
            interrupt() {
              interrupted = true;
            },
            async *[Symbol.asyncIterator]() {
              yield { type: 'system', subtype: 'init', session_id: 'session' };
              for await (const message of prompt) {
                frames.push(message.message.content);
                decisions.push(
                  await settings.canUseTool('write', { path: 'file' })
                );
                yield {
                  type: 'assistant',
                  message: {
                    content: [
                      { type: 'thinking', thinking: 'Plan' },
                      { type: 'redacted_thinking', data: 'opaque' },
                      { type: 'text', text: 'Answer' },
                    ],
                  },
                };
                yield { type: 'result', result: 'ok', session_id: 'session' };
              }
            },
          };
        },
      };
      const session = await connectAgent({
        ...options,
        tool,
        sdk,

        onEvent: async (event) => {
          if (event.reasoning) {
            mixed.push([event.text, event.reasoning]);
          }
          if (event.type === 'request') {
            await session.reply(event.requestId, 'reject');
          }
        },
      });
      try {
        await session.sendMessage('one');
        await session.sendMessage('two', { mode: 'queue' });
        await session.waitForCompletion();
        assert.deepEqual(mixed, [
          ['Answer', 'Plan'],
          ['Answer', 'Plan'],
        ]);
        assert.deepEqual(frames, ['one', 'two']);
        assert.deepEqual(
          decisions.map((item) => item.behavior),
          ['deny', 'deny']
        );
        await session.interrupt();
        assert.ok(interrupted);
      } finally {
        await session.stop();
      }
    }
  );
}

test(
  'Pi SDK waits past agent_end for agent_settled after queued work and disposes',
  small,
  async () => {
    const calls = [];
    let notify;
    const session = {
      sessionId: 'session',
      subscribe(listener) {
        notify = listener;
        return () => calls.push('unsubscribe');
      },
      async prompt(text) {
        calls.push(text);
        notify({ type: 'agent_end' });
      },
      steer(text) {
        calls.push(text);
      },
      followUp(text) {
        calls.push(text);
      },
      dispose() {
        calls.push('dispose');
      },
    };
    const sdk = {
      SessionManager: { create: () => ({}) },
      createAgentSession: () => ({ session }),
    };
    const seen = [];
    const connection = await connectAgent({
      ...options,
      tool: 'pi',
      sdk,
      onEvent: (e) => seen.push(e),
    });
    try {
      await connection.sendMessage('one');
      await connection.sendMessage('adjust', { mode: 'steer' });
      await connection.sendMessage('two', { mode: 'queue' });
      notify({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'thinking', thinking: 'Plan' }],
          usage: { output: 3 },
        },
      });
      notify({ type: 'agent_settled' });
      const done = await connection.waitForCompletion();
      assert.equal(done.native.type, 'agent_settled');
      const thought = seen.find((e) => e.type === 'reasoning');
      assert.equal(thought.text, 'Plan');
      assert.equal(thought.usage.output, 3);
    } finally {
      await connection.close();
    }
    assert.deepEqual(calls, ['one', 'adjust', 'two', 'unsubscribe', 'dispose']);
  }
);

test(
  'Gemini SDK reuses the source distribution session without enabling tools',
  small,
  async () => {
    const seen = [];
    let runs = 0;
    const sdk = {
      GeminiCliAgent: class {
        resumeSession(id) {
          return {
            id,
            async *sendStream(text) {
              runs++;
              yield {
                type: 'thought',
                value: { subject: 'Plan', description: 'Read' },
              };
              yield { type: 'content', value: text };
            },
          };
        }
      },
    };
    const connection = await connectAgent({
      ...options,
      tool: 'gemini',
      sdk,
      resume: 'saved',
      onEvent: (e) => seen.push(e),
    });
    try {
      for (const text of ['first', 'second']) {
        await connection.sendMessage(text);
        const done = await connection.waitForCompletion();
        assert.equal(done.sessionId, 'saved');
      }
      assert.equal(runs, 2);
      assert.equal(seen.find((e) => e.type === 'reasoning').text, 'Plan\nRead');
    } finally {
      await connection.close();
    }
  }
);

test(
  'SDK probes expose missing dependencies and reject unsupported policies',
  small,
  async () => {
    const missing = await probeConnector({ ...options, tool: 'gemini' });
    if (!missing.available) {
      assert.equal(missing.code, 'dependency');
      assert.match(missing.message, /@google\/gemini-cli-sdk/);
    }
    const unsafe = await probeConnector({
      ...options,
      tool: 'pi',
      readOnly: true,
      sdk: {},
    });
    assert.equal(unsafe.code, 'unsupported');
  }
);

test(
  'OpenCode embedded host streams SDK events and is closed on disconnect',
  small,
  async () => {
    let notify,
      closed = false;
    const host = {
      sessions: {
        create: () => ({ id: 'embedded' }),
        prompt: ({ text, sessionID, id }) => {
          notify({
            id,
            type: 'session.text.delta',
            data: { sessionID, delta: text },
          });
          return { id: 'one' };
        },
      },
      events: {
        async *subscribe() {
          const data = await new Promise((resolve) => {
            notify = resolve;
          });
          yield {
            type: 'session.inbox.delivered',
            data: { sessionID: data.data.sessionID, inboxID: data.id },
          };
          yield data;
          yield { type: 'session.execution.succeeded', data: data.data };
        },
      },
      close() {
        closed = true;
      },
    };
    const sdk = { OpenCode: { create: () => host } };
    const session = await connectAgent({
      ...options,
      tool: 'opencode',
      connector: 'sdk-v2',
      sdk,
    });
    try {
      await session.sendMessage('hi');
      assert.equal((await session.waitForCompletion()).sessionId, 'embedded');
    } finally {
      await session.close();
    }
    assert.ok(closed);
  }
);

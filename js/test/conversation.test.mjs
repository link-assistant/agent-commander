import { parseNotation, stringifyNotation } from '../src/notation.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { conversation } from '../src/index.mjs';
import {
  decodeLino,
  records,
  importJsonl,
  encodeYaml,
  exportSession,
  decodeXml,
} from '../src/vendor/conversation/src/conversation.js';

const unix = { skip: process.platform === 'win32', timeout: 30000 };
const source = JSON.stringify({
  info: { id: 'ses_one', directory: '/old', title: '移行' },
  messages: [
    { type: 'user', text: 'review <a> & "b"\nplease' },
    {
      type: 'assistant',
      content: [
        { type: 'text', text: 'first answer' },
        {
          type: 'tool',
          name: 'read',
          id: 'c1',
          state: {
            input: { file: 'a' },
            content: [{ type: 'text', text: 'ok' }],
          },
        },
        { type: 'reasoning', text: 'provider private data' },
      ],
    },
  ],
});

async function temporary(callback) {
  const dir = await mkdtemp(join(tmpdir(), 'conversation-'));
  try {
    await callback(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test(
  'portable formats preserve upstream graphs, native records and order',
  unix,
  async () => {
    const input = await conversation(
      ['export', 'opencode', '-', '@.lino'],
      source
    );
    const graph = decodeLino(input);
    const last = records(graph).at(-1);
    assert.equal(last.content[2].type, 'tool_result');
    assert.equal(last.content[1].callId, 'c1');
    assert.deepEqual(last.original, JSON.parse(source).messages[1]);
    graph.nodes.reverse();
    for (const format of ['lino', 'xml', 'yaml', 'json']) {
      const name = `@.${format}`;
      const archive = await conversation(
        ['import', '@.json', name],
        JSON.stringify(graph)
      );
      const restored = await conversation(['import', name, '@.json'], archive);
      assert.deepEqual(JSON.parse(restored), graph);
      const replay = await conversation(['replay', name], archive);
      assert.match(replay, /review <a>.*first answer/s);
    }
    const facts = await conversation(
      ['ontology', '@.json'],
      JSON.stringify(graph)
    );
    assert.match(facts, /record2\n {2}reply_to record3/);
    assert.match(facts, /record2: message record2\n {2}role user/);
    assert.doesNotMatch(facts, /ses_one|first answer|review/);
    graph.links.shift();
    await assert.rejects(
      conversation(['replay', '@.json'], JSON.stringify(graph))
    );
    await assert.rejects(conversation(['replay', '@.xml'], '<!DOCTYPE x><x/>'));
  }
);

test('native imports, branching and original JSONL export', unix, async () => {
  for (const [tool, event] of Object.entries({
    claude: { type: 'user', message: { role: 'user', content: 'hi' } },
    codex: {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'hi' }],
      },
    },
    qwen: {
      type: 'assistant',
      message: { role: 'model', parts: [{ text: 'hi' }] },
    },
    gemini: { type: 'gemini', content: [{ text: 'hi' }] },
    agent: {
      info: { role: 'assistant' },
      parts: [{ type: 'text', text: 'hi' }],
    },
    agy: {
      event: 'result',
      result: { conversation_id: 'conv', status: 'SUCCESS', response: 'hi' },
    },
    opencode: { type: 'text', part: { type: 'text', text: 'hi' } },
  })) {
    const text = JSON.stringify(event);
    const archive = await conversation(['export', tool, '-', '@.json'], text);
    assert.match(await conversation(['replay', '@.json'], archive), /hi/);
    assert.deepEqual(
      JSON.parse(
        await conversation(
          ['import', '@.json', '-', '--target', 'original'],
          archive
        )
      ),
      event
    );
  }
  const lines = ['a', 'b', 'c']
    .map((uuid, i) =>
      JSON.stringify({
        type: 'assistant',
        uuid,
        parentUuid: i ? 'a' : null,
        message: { role: 'assistant', content: uuid },
      })
    )
    .join('\n');
  const graph = await conversation(['export', 'claude', '-', '@.json'], lines);
  const branch = await conversation(
    ['replay', '@.json', '--until', 'record:3'],
    graph
  );
  assert.doesNotMatch(branch, /record:2/);
  assert.match(branch, /record:1/);
  assert.match(
    await conversation(['import', '@.json', '-', '--target', 'codex'], graph),
    /response_item/
  );
});

test(
  'OpenCode → Codex → Claude sends history and appends real run results',
  unix,
  async () => {
    await temporary(async (dir) => {
      const first = join(dir, 'first.lino');
      const second = join(dir, 'second.yaml');
      const third = join(dir, 'third.xml');
      await conversation(['export', 'opencode', '-', first], source);
      for (const [tool, input, output, expected, events] of [
        [
          'codex',
          first,
          second,
          'first answer',
          [
            { type: 'thread.started', thread_id: 'tid' },
            {
              type: 'item.completed',
              item: { type: 'agent_message', text: 'second answer' },
            },
            { type: 'turn.completed' },
          ],
        ],
        [
          'claude',
          second,
          third,
          'second answer',
          [{ type: 'result', session_id: 'cid', result: 'third answer' }],
        ],
      ]) {
        const executable = join(dir, `mock-${tool}`);
        await writeFile(
          executable,
          `#!/bin/sh
echo "$@" > "${dir}/args"
cat > "${dir}/prompt"
cat <<'END'
${events.map((e) => JSON.stringify(e)).join('\n')}
END
`,
          { mode: 0o700 }
        );
        await conversation([
          'resume',
          input,
          output,
          '--tool',
          tool,
          '--prompt',
          'continue',
          '--executable',
          executable,
          '--cwd',
          dir,
        ]);
        const sent =
          (await readFile(join(dir, 'args'), 'utf8')) +
          (await readFile(join(dir, 'prompt'), 'utf8'));
        assert.ok(sent.includes(expected));
        assert.ok(sent.includes('continue'));
        assert.doesNotMatch(
          sent,
          /--dangerously|--resume|provider private data/
        );
      }
      const replay = await conversation(['replay', third]);
      assert.match(replay, /first answer.*second answer.*third answer/s);
      assert.match(replay, /provider private data/);
      assert.deepEqual(
        parseNotation(await conversation(['inspect', third])).sessions,
        ['tid', 'cid']
      );
    });
  }
);

test(
  'private snapshots cover both OpenCode stores, generated files, incremental sync and corruption',
  unix,
  async () => {
    await temporary(async (dir) => {
      const db = join(dir, 'opencode.db');
      execFileSync('python3', [
        '-I',
        '-c',
        `
import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    db.executescript("""
    CREATE TABLE session_v2(id); INSERT INTO session_v2 VALUES('new');
    CREATE TABLE session_message(id,session_id,seq,type,data);
    INSERT INTO session_message VALUES('msg','new',1,'assistant','{}');
    CREATE TABLE session_part(message_id,ordinal,type,data);
    INSERT INTO session_part VALUES('msg',0,'text','{"text":"new answer"}');
    CREATE TABLE session(id); INSERT INTO session VALUES('old');
    CREATE TABLE message(id,session_id,data);
    INSERT INTO message VALUES('m','old','{"role":"user","parts":[{"type":"text","text":"old question"}]}');
    """)
`,
        db,
      ]);
      await assert.rejects(
        conversation(['export', 'opencode', db, '@.xml']),
        /Select one session/
      );
      const selected = await conversation([
        'export',
        'opencode',
        db,
        '@.xml',
        '--session',
        'new',
      ]);
      assert.match(
        await conversation(['replay', '@.xml'], selected),
        /new answer/
      );
      assert.doesNotMatch(selected, /old question/);
      const artifact = join(dir, 'a.bin');
      const vault = join(dir, 'vault');
      const copy = join(dir, 'copy');
      const restore = join(dir, 'restored');
      await writeFile(artifact, Buffer.from([0, 255]));
      const args = [
        'backup',
        vault,
        '--source',
        `opencode=${db}`,
        '--source',
        `claude=${artifact}`,
        '--format',
        'xml',
      ];
      const { snapshot } = parseNotation(await conversation(args));
      assert.equal(parseNotation(await conversation(args)).snapshot, snapshot);
      await conversation(['sync', vault, copy]);
      await conversation(['sync', vault, copy]);
      await conversation(['restore', copy, restore, '--snapshot', snapshot]);
      const dbPath = join(restore, 'graphs', '0-opencode', 'opencode.db');
      assert.deepEqual(
        decodeXml(await readFile(join(dbPath, '0.xml'), 'utf8')),
        decodeXml(selected),
        'bulk conversion must retain the same native database rows as single-session export'
      );
      assert.match(
        await conversation(['replay', join(dbPath, '0.xml')]),
        /new answer/
      );
      assert.match(
        await conversation(['replay', join(dbPath, '1.xml')]),
        /old question/
      );
      assert.deepEqual(
        await readFile(join(restore, '1-claude', 'a.bin')),
        Buffer.from([0, 255])
      );
      const manifest = parseNotation(
        await readFile(join(copy, snapshot), 'utf8')
      );
      await writeFile(join(copy, manifest.entries[0].original[0]), 'changed');
      await assert.rejects(conversation(['verify', copy]), /Checksum/);
    });
  }
);

test(
  'record and resume use explicit native IDs for every target only on request',
  unix,
  async () => {
    await temporary(async (dir) => {
      const executable = join(dir, 'mock');
      const events = {
        claude: { type: 'result', result: 'ok' },
        qwen: { type: 'result', result: 'ok' },
        gemini: { type: 'result', result: 'ok' },
        codex: { type: 'turn.completed' },
        agent: { type: 'step_finish' },
        opencode: { type: 'step_finish' },
        agy: { event: 'result', result: { status: 'SUCCESS', response: 'ok' } },
      };
      for (const [tool, event] of Object.entries(events)) {
        const output = join(dir, `${tool}.json`);
        await writeFile(
          executable,
          `#!/bin/sh
echo "$@" > "${dir}/args"
cat >> "${dir}/args"
echo '${JSON.stringify(event)}'
`,
          { mode: 0o700 }
        );
        await conversation([
          'record',
          output,
          '--tool',
          tool,
          '--native-id',
          'session123',
          '--prompt',
          'new turn',
          '--executable',
          executable,
        ]);
        assert.match(await readFile(join(dir, 'args'), 'utf8'), /session123/);
        assert.match(await conversation(['replay', output]), /new turn/);
        const continued = join(dir, `${tool}.lino`);
        await conversation([
          'resume',
          output,
          continued,
          '--tool',
          tool,
          '--prompt',
          'follow up',
          '--executable',
          executable,
        ]);
        const request = await readFile(join(dir, 'args'), 'utf8');
        assert.match(request, /new turn/);
        assert.match(request, /follow up/);
        assert.doesNotMatch(request, /session123|--dangerously/);
        assert.match(
          await conversation(['replay', continued]),
          /new turn.*follow up/s
        );
      }
    });
  }
);

test(
  'audit copies redact original records and Antigravity step messages',
  unix,
  async () => {
    await temporary(async (dir) => {
      const list = join(dir, 'literals');
      await writeFile(list, 'private value\n');
      const row = {
        event: 'step_update',
        step_update: {
          step_type: 'agent_response',
          text_delta: 'done private value',
        },
        password: 'secret value',
      };
      const archive = await conversation(
        ['export', 'antigravity', '-', '@.json', '--known-secrets-file', list],
        JSON.stringify(row)
      );
      assert.doesNotMatch(archive, /private value|secret value/);
      assert.match(
        await conversation(['replay', '@.json'], archive),
        /done \[REDACTED\]/
      );
    });
  }
);

test(
  'backup converts Agent session records and reconstructs binary artifacts',
  unix,
  async () => {
    await temporary(async (dir) => {
      const root = join(dir, 'agent');
      const vault = join(dir, 'vault');
      const restore = join(dir, 'restore');
      for (const [kind, id, owner, key, value] of [
        ['session', 'sid', 'project', 'title', 'test'],
        ['message', 'mid', 'sid', 'role', 'user'],
        ['part', 'pid', 'mid', 'text', 'first question'],
      ]) {
        const folder = join(root, kind, owner);
        await mkdir(folder, { recursive: true });
        await writeFile(
          join(folder, `${id}.lino`),
          `${id}: agent.${kind} ${owner}
${id}.record: agent.session-record.v1 ${id}
${id}.order: agent.order 1
${id}.fields: agent.value.object entry
entry: property agent.end
property: '"${key}"' child
child: agent.value.string '"${value}"'
`
        );
      }
      const selected = await conversation([
        'export',
        'agent',
        root,
        '@.json',
        '--session',
        'sid',
      ]);
      assert.match(
        await conversation(['replay', '@.json'], selected),
        /first question/
      );
      const asset = Buffer.from([0, 5, 255]);
      await writeFile(join(root, 'file'), asset);
      await writeFile(join(root, '12:00.jsonl'), '{"role":');
      await writeFile(join(root, 'metadata.db'), asset);
      const args = [
        'backup',
        vault,
        '--source',
        `agent=${root}`,
        '--mode',
        'converted',
      ];
      const { snapshot } = parseNotation(await conversation(args));
      await conversation(['restore', vault, restore, '--snapshot', snapshot]);
      const base = join(restore, '0-agent', 'agent');
      assert.match(
        await conversation([
          'replay',
          join(
            restore,
            'graphs',
            '0-agent',
            'agent',
            'session',
            'project',
            'sid.lino',
            '0.lino'
          ),
        ]),
        /first question/
      );
      assert.deepEqual(await readFile(join(base, 'file')), asset);
      assert.deepEqual(await readFile(join(base, 'metadata.db')), asset);
      assert.equal(
        await readFile(join(base, '12:00.jsonl'), 'utf8'),
        '{"role":'
      );
      await assert.rejects(
        conversation([
          'backup',
          join(root, 'nested'),
          '--source',
          `agent=${root}`,
        ]),
        /overlap/
      );
    });
  }
);

test(
  'original snapshots restore revisions independently and never publish partial restores',
  unix,
  async () => {
    await temporary(async (dir) => {
      const home = join(dir, 'home');
      const deployment = join(dir, 'deployment');
      const vault = join(dir, 'vault');
      const target = join(dir, 'target');
      await mkdir(join(home, '.codex'), { recursive: true });
      await mkdir(deployment);
      const file = join(home, '.codex', 'data');
      await writeFile(file, 'previous revision');
      await writeFile(join(deployment, 'claude.json'), 'config');
      const args = [
        'backup',
        vault,
        '--home',
        home,
        '--hive',
        deployment,
        '--mode',
        'original',
      ];
      const first = parseNotation(await conversation(args));
      assert.equal(first.files, 2);
      await writeFile(file, 'next revision');
      const next = parseNotation(await conversation(args));
      assert.notEqual(first.snapshot, next.snapshot);
      await conversation([
        'restore',
        vault,
        target,
        '--snapshot',
        first.snapshot,
      ]);
      assert.equal(
        await readFile(join(target, '0-codex', '.codex', 'data'), 'utf8'),
        'previous revision'
      );
      const manifest = parseNotation(
        await readFile(join(vault, next.snapshot), 'utf8')
      );
      await writeFile(join(vault, manifest.entries[1].original[0]), 'broken');
      const failed = join(dir, 'failed');
      await assert.rejects(
        conversation(['restore', vault, failed, '--snapshot', next.snapshot]),
        /Checksum/
      );
      await assert.rejects(
        readFile(join(failed, '0-codex', '.codex', 'data')),
        { code: 'ENOENT' }
      );
    });
  }
);

test(
  'bulk audit archives exclude artifacts and redact paths and messages',
  unix,
  async () => {
    await temporary(async (dir) => {
      const sourceDir = join(dir, 'private');
      const vault = join(dir, 'vault');
      const literals = join(dir, 'literals');
      await mkdir(sourceDir);
      await writeFile(literals, 'hidden-name\n');
      await writeFile(join(sourceDir, 'auth.json'), '{"token":"credentials"}');
      await writeFile(
        join(sourceDir, 'hidden-name.jsonl'),
        JSON.stringify({
          role: 'user',
          content: 'read hidden-name',
          password: 'credentials',
        })
      );
      const { snapshot, files } = parseNotation(
        await conversation([
          'backup',
          vault,
          '--source',
          `codex=${sourceDir}`,
          '--mode',
          'audit',
          '--known-secrets-file',
          literals,
          '--format',
          'json',
        ])
      );
      assert.equal(files, 1);
      const manifest = await readFile(join(vault, snapshot), 'utf8');
      assert.doesNotMatch(manifest, /hidden-name|auth.json/);
      const [entry] = parseNotation(manifest).entries;
      assert.equal(entry.original, undefined);
      const text = await readFile(
        join(vault, entry.converted[0].objects[0]),
        'utf8'
      );
      assert.doesNotMatch(text, /credentials|hidden-name/);
      assert.match(text, /read \[REDACTED\]/);
    });
  }
);

test(
  'original filenames cannot collide with converted sessions',
  unix,
  async () => {
    await temporary(async (dir) => {
      const root = join(dir, 'root');
      await mkdir(root);
      await writeFile(join(root, 'session.json'), source);
      await writeFile(join(root, 'session.json.0.lino'), 'generated file');
      const vault = join(dir, 'vault');
      const target = join(dir, 'restore');
      const receipt = parseNotation(
        await conversation(['backup', vault, '--source', `opencode=${root}`])
      );
      await conversation([
        'restore',
        vault,
        target,
        '--snapshot',
        receipt.snapshot,
      ]);
      assert.equal(
        await readFile(
          join(target, '0-opencode', 'root', 'session.json.0.lino'),
          'utf8'
        ),
        'generated file'
      );
      const graph = join(
        target,
        'graphs',
        '0-opencode',
        'root',
        'session.json',
        '0.lino'
      );
      assert.match(await conversation(['replay', graph]), /first answer/);
    });
  }
);

test(
  'the CLI finds the default agent on PATH without --executable',
  unix,
  async () => {
    await temporary(async (dir) => {
      await writeFile(
        join(dir, 'claude'),
        `#!/bin/sh
echo '{"type":"result","session_id":"local","result":"path answer"}'
`,
        { mode: 0o700 }
      );
      const output = join(dir, 'record.json');
      const cli = fileURLToPath(
        new URL('../bin/conversation-agent.mjs', import.meta.url)
      );
      execFileSync(
        'node',
        [cli, 'record', output, '--tool', 'claude', '--prompt', 'first turn'],
        {
          env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
        }
      );
      assert.match(await conversation(['replay', output]), /path answer/);
    });
  }
);

test(
  'failed runs preserve diagnostics without replaying them as answers',
  unix,
  async () => {
    await temporary(async (dir) => {
      const executable = join(dir, 'mock');
      for (const [name, diagnostic] of [
        ['plain', 'offline'],
        ['structured', '{"type":"result","is_error":true,"result":"offline"}'],
      ]) {
        const output = join(dir, `${name}.json`);
        await writeFile(
          executable,
          `#!/bin/sh
echo '${diagnostic}'
exit 1
`,
          { mode: 0o700 }
        );
        await assert.rejects(
          conversation([
            'record',
            output,
            '--tool',
            'claude',
            '--executable',
            executable,
            '--prompt',
            'test',
          ]),
          /Run failed/
        );
        assert.match(await readFile(output, 'utf8'), /offline/);
        assert.doesNotMatch(await conversation(['replay', output]), /offline/);
      }
    });
  }
);

test('Antigravity keeps native steps and replays one complete reply under the final ID', async () => {
  const events = [
    { event: 'init', conversation_id: 'initial' },
    { event: 'user', message: { content: 'question' } },
    ...['hello ', 'there'].map((text_delta, i) => ({
      event: 'step_update',
      step_update: {
        step_type: 'agent_response',
        step_index: 1,
        state: i ? 'DONE' : 'RUNNING',
        text_delta,
      },
    })),
    {
      event: 'result',
      result: {
        conversation_id: 'final',
        status: 'SUCCESS',
        response: 'hello there',
      },
    },
  ];
  const archive = await conversation(
    ['export', 'agy', '-', '@.json'],
    events.map((e) => JSON.stringify(e)).join('\n')
  );
  const info = parseNotation(
    await conversation(['inspect', '@.json'], archive)
  );
  assert.equal(info.root.id, 'final');
  assert.equal(info.messages, 2);
  assert.deepEqual(
    JSON.parse(archive)
      .nodes.slice(1)
      .map((n) => n.original),
    events
  );
  const history = await conversation(['replay', '@.json'], archive);
  assert.match(history, /question.*hello there/s);
});

test(
  'portable Antigravity handoff uses a single NDJSON frame with --live-input',
  unix,
  async () => {
    await temporary(async (dir) => {
      const mock = join(dir, 'agy');
      await writeFile(
        mock,
        `#!/bin/sh
echo "$@" > "${dir}/args"
cat > "${dir}/stdin"
echo '{"event":"result","result":{"status":"SUCCESS","conversation_id":"ag","response":"done"}}'
`,
        { mode: 0o700 }
      );
      const archive = await conversation(
        ['export', 'opencode', '-', '@.json'],
        source
      );
      const output = join(dir, 'new.lino');
      await conversation(
        [
          'resume',
          '@.json',
          output,
          '--tool',
          'agy',
          '--executable',
          mock,
          '--live-input',
          '--prompt',
          'more',
        ],
        archive
      );
      const args = await readFile(join(dir, 'args'), 'utf8');
      assert.match(args, /--input-format stream-json/);
      assert.doesNotMatch(args, /--print|first answer|more/);
      const frame = JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'));
      assert.equal(frame.event, 'user');
      assert.match(frame.message.content, /first answer.*more/s);
      assert.match(
        await conversation(['replay', output]),
        /first answer.*more.*done/s
      );
    });
  }
);

test('the CLI reads piped transcripts and portable archives', unix, () => {
  const cli = fileURLToPath(
    new URL('../bin/conversation-agent.mjs', import.meta.url)
  );
  const pipe = (input, ...args) =>
    execFileSync('node', [cli, ...args], { input, encoding: 'utf8' });
  const archive = pipe(source, 'export', 'opencode', '-', '@.lino');
  assert.match(pipe(archive, 'replay', '@.lino'), /review <a>.*first answer/s);
});

test(
  'Hive state selection includes only declared provider and common paths',
  unix,
  async () => {
    await temporary(async (dir) => {
      const hive = join(dir, 'deployment');
      await mkdir(hive);
      const selected = [
        'agent',
        'agent-config',
        'agents',
        'antigravity',
        'antigravity-config',
        'claude',
        'claude.json',
        'codex',
        'gemini',
        'gh',
        'git',
        'hive',
        'opencode',
        'opencode-config',
        'qwen',
        'start-command',
        'start-logs',
      ];
      for (const name of [
        ...selected,
        'codex.json',
        'gh-config',
        'hive.json',
        'agent-config.json',
      ]) {
        await writeFile(join(hive, name), 'state');
      }
      const plan = parseNotation(
        await conversation([
          'backup',
          join(dir, 'vault'),
          '--hive',
          hive,
          '--dry-run',
        ])
      );
      assert.deepEqual(
        plan.entries.map((entry) => entry.path.split('/')[1]),
        selected
      );
    });
  }
);

test(
  'Claude audit excludes tool-results by default and includes only approved redacted attachments on request',
  unix,
  async () => {
    await temporary(async (dir) => {
      const root = join(dir, 'claude');
      const results = join(root, 'session', 'tool-results');
      await mkdir(results, { recursive: true });
      await writeFile(
        join(root, 'session.jsonl'),
        '{"role":"user","content":"read file"}'
      );
      await writeFile(
        join(results, 'private-name.jsonl'),
        '{"role":"user","content":"attachment","password":"hidden"}'
      );
      await writeFile(join(results, 'notes.txt'), 'notes for private-name');
      await writeFile(join(results, 'raw.log'), Buffer.from([255, 0]));
      await writeFile(join(results, 'raw.bin'), 'out of scope');
      const secrets = join(dir, 'literals');
      await writeFile(secrets, 'private-name\n');
      const vault = join(dir, 'audit');
      const run = async (...flags) => {
        const receipt = parseNotation(
          await conversation([
            'backup',
            vault,
            '--source',
            `claude=${root}`,
            '--mode',
            'audit',
            '--known-secrets-file',
            secrets,
            '--format',
            'json',
            ...flags,
          ])
        );
        assert.equal(receipt.files, 1);
        const manifest = parseNotation(
          await readFile(join(vault, receipt.snapshot), 'utf8')
        );
        return readFile(
          join(vault, manifest.entries[0].converted[0].objects[0]),
          'utf8'
        );
      };
      assert.doesNotMatch(await run(), /attachment|notes/);
      const graph = await run('--tool-results');
      assert.doesNotMatch(graph, /private-name|hidden|out of scope/);
      assert.match(graph, /notes for \[REDACTED\]/);
      assert.equal(
        JSON.parse(graph).nodes.filter(
          (n) => n.original?.kind === 'tool_result_attachment'
        ).length,
        2
      );
      const replay = await conversation(['replay', '@.json'], graph);
      assert.match(replay, /read file/);
      assert.doesNotMatch(replay, /attachment|notes/);
    });
  }
);

test(
  'audit copies omit unstructured controller output containing unredacted event duplicates',
  unix,
  async () => {
    const row = {
      role: 'assistant',
      content: 'answer',
      password: 'private-password',
    };
    const archive = await conversation(
      ['export', 'agent', '-', '@.json', '--redact'],
      JSON.stringify([{ kind: 'run', output: JSON.stringify(row) }, row])
    );
    assert.doesNotMatch(archive, /private-password/);
    assert.match(archive, /answer/);
  }
);

test(
  'standalone archives restore session containers, journals and reply forks',
  unix,
  async () => {
    const input = JSON.stringify({
      info: { id: 'session' },
      messages: [
        { role: 'user', id: 'a', text: 'question' },
        { role: 'assistant', id: 'b', text: 'other' },
        {
          role: 'assistant',
          parentId: 'a',
          id: 'c',
          text: 'answer',
          attachments: [{ path: 'private' }],
        },
      ],
    });
    const yaml = encodeYaml(importJsonl(input, 'opencode'));
    const session = await conversation(
      ['import', '@.yaml', '-', '--target', 'session'],
      yaml
    );
    assert.deepEqual(JSON.parse(session), JSON.parse(input));
    const xml = await conversation(['export', 'opencode', '-', '@.xml'], input);
    assert.deepEqual(
      JSON.parse(exportSession(decodeXml(xml))),
      JSON.parse(input)
    );
    const fork = await conversation(
      ['replay', '@.xml', '--until', 'record:4'],
      xml
    );
    assert.match(fork, /question.*answer/s);
    assert.doesNotMatch(fork, /other/);
    const journal = `${[
      { $set: { sessionId: 'g' } },
      { id: 'm', type: 'gemini', text: 'old' },
      { id: 'm', type: 'gemini', text: 'updated' },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n')}\n`;
    const archive = encodeYaml(importJsonl(journal, 'gemini'));
    assert.equal(
      await conversation(
        ['import', '@.yaml', '-', '--target', 'original'],
        archive
      ),
      journal
    );
    assert.doesNotMatch(
      await conversation(['replay', '@.yaml'], archive),
      /old/
    );
  }
);

test(
  'bulk conversion assembles legacy Agent records once and preserves their files',
  unix,
  async () => {
    await temporary(async (dir) => {
      const root = join(dir, 'storage');
      for (const [kind, owner, id, data] of [
        ['session', 'project', 'sid', { title: 'chat' }],
        ['message', 'sid', 'mid', { role: 'user' }],
        ['part', 'mid', 'pid', { type: 'text', text: 'legacy' }],
      ]) {
        await mkdir(join(root, kind, owner), { recursive: true });
        await writeFile(
          join(root, kind, owner, `${id}.json`),
          JSON.stringify({ id, ...data })
        );
      }
      const vault = join(dir, 'vault');
      const target = join(dir, 'target');
      const { snapshot } = parseNotation(
        await conversation([
          'backup',
          vault,
          '--mode',
          'converted',
          '--source',
          `agent=${root}`,
        ])
      );
      await conversation(['restore', vault, target, '--snapshot', snapshot]);
      const graph = join(
        target,
        'graphs',
        '0-agent',
        'storage',
        'session',
        'project',
        'sid.json',
        '0.lino'
      );
      assert.match(await conversation(['replay', graph]), /legacy/);
      assert.match(
        await readFile(
          join(target, '0-agent', 'storage', 'part', 'mid', 'pid.json'),
          'utf8'
        ),
        /legacy/
      );
      const audit = parseNotation(
        await conversation([
          'backup',
          vault,
          '--mode',
          'audit',
          '--source',
          `agent=${root}`,
        ])
      );
      assert.equal(audit.files, 1);
    });
  }
);

test(
  'audit removes serialized copies of secrets from tool arguments and database rows',
  unix,
  async () => {
    const text = JSON.stringify({
      role: 'assistant',
      content: [
        {
          type: 'tool_call',
          arguments: JSON.stringify({ password: 'tool-value' }),
        },
      ],
      database: { message: { data: '{"api_key":"row-value"}' } },
    });
    const archive = await conversation(
      ['export', 'opencode', '-', '@.json', '--redact'],
      text
    );
    assert.doesNotMatch(archive, /tool-value|row-value/);
    assert.match(archive, /REDACTED/);
  }
);

test(
  'LiNo native input, reports, history and manifests retain explicit JSON support',
  unix,
  async () => {
    const native = { role: 'user', content: 'line one\nline two' };
    await assert.rejects(
      conversation(['record', '-', '--tool', 'codex', '--prompt', 'hello']),
      /requires a new output file/
    );
    const archive = await conversation(
      ['export', 'codex', '-', '-'],
      stringifyNotation(native)
    );
    const inspect = await conversation(['inspect', '-'], archive);
    assert.match(inspect, /^\(/);
    assert.deepEqual(
      parseNotation(inspect),
      JSON.parse(await conversation(['inspect', '-', '--json'], archive))
    );
    const replay = await conversation(['replay', '-'], archive);
    assert.match(replay, /^\(/);
    assert.deepEqual(
      parseNotation(replay),
      JSON.parse(await conversation(['replay', '-', '--json'], archive))
    );
    await temporary(async (dir) => {
      const root = join(dir, 'source');
      await mkdir(root);
      await writeFile(join(root, 'data'), 'keep this');
      const vault = join(dir, 'vault');
      const args = [
        'backup',
        vault,
        '--source',
        `codex=${root}`,
        '--mode',
        'original',
      ];
      const current = parseNotation(await conversation(args));
      const legacy = JSON.parse(await conversation([...args, '--json']));
      assert.match(current.snapshot, /\.lino$/);
      assert.match(legacy.snapshot, /\.json$/);
      assert.deepEqual(
        parseNotation(await conversation(['verify', vault])).verified,
        [current.snapshot, legacy.snapshot].sort()
      );
    });
  }
);

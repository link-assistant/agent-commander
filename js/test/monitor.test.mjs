import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { URL, fileURLToPath } from 'node:url';

test(
  'monitor correlates sessions, preserves active snapshots and requires evidence for cleanup',
  { skip: process.platform !== 'linux', timeout: 10000 },
  () => {
    const module = fileURLToPath(new URL('../src/monitor.py', import.meta.url));
    const result = execFileSync(
      'python3',
      [
        '-I',
        '-c',
        `
import os,runpy,sqlite3,sys,tempfile,time
from pathlib import Path
m=runpy.run_path(sys.argv[1])
for tool in m['TOOLS']:
    assert m['identify'](tool,['/bin/'+tool])==(tool,None)
assert m['identify']('bash',['bash','-c','echo claude'])==(None,None)
row=dict(pid=123,start='22',ppid=1,state='S',session='ses_123456789abcABCDEFGHIJKLMN',tool='opencode')
session=dict(sessionId='ses_123456789abcABCDEFGHIJKLMN',status='completed',tool='opencode',pid=123,start='22')
assert m['classify'](row,[])=='suspect'
assert m['classify'](row,[session])=='orphan'
for status in ('executed','error'):
    assert m['classify'](row,[dict(session,status=status)])=='orphan'
row['associations']=[dict(source='sessions',activity='historical',sessionId='ses_123456789abcABCDEFGHIJKLMN')]
child=dict(row,pid=456,ppid=123,health='active')
tree={123:row,456:child}
assert not m['safe_tree'](row,tree)
child.update(health='unknown',session='other-session')
assert not m['safe_tree'](row,tree)
child.update(tool=None)
assert m['safe_tree'](row,tree)==[row,child]
child.update(health='active')
assert not m['safe_tree'](row,tree)
assert m['classify'](row,[session,dict(session,live=True)])=='active'
assert m['classify'](dict(row,state='Z'),[session])=='zombie'
with sqlite3.connect(':memory:') as db:
    db.executescript("""
    CREATE TABLE session(id,title);
    INSERT INTO session VALUES('ses_123456789abcABCDEFGHIJKLMN','private');
    CREATE TABLE message(id,sessionId,data);
    INSERT INTO message VALUES('u','ses_123456789abcABCDEFGHIJKLMN','{"role":"user","parts":[{"type":"text","text":"input"}]}');
    INSERT INTO message VALUES('m','ses_123456789abcABCDEFGHIJKLMN','{"role":"assistant","error":{"name":"Abort"}}');
    CREATE TABLE event(aggregate_id);
    INSERT INTO event VALUES('ses_123456789abcABCDEFGHIJKLMN');
    """)
    m['enrich'](db,row,False)
    assert 'title' not in row and row['stop']=='Abort'
    assert 'prompt' not in row
    m['enrich'](db,row,True)
    assert row['prompt']=='input'
    assert row['db']=='historical' and m['classify'](row,[session])!='active'
with tempfile.TemporaryDirectory() as temp:
    home=Path(temp)
    transcript=home/'test.jsonl'
    transcript.write_text('{"message":{"content":[{"type":"thinking","thinking":""},{"type":"text","text":"keep"}]}}')
    original=transcript.read_bytes()
    assert m['repair'](transcript,False)['wouldRemoveBlocks']==1
    assert m['repair'](transcript,True)['removedBlocks']==1
    assert (home/'test.jsonl.bak').read_bytes()==original and 'keep' in transcript.read_text()
    assert m['update_command']('opencode','1.2.3')[-1]=='opencode-ai@latest'
    assert m['update_command']('agy','1.2.3')==['agy','update']
    old=home/'snapshot/old'
    old.mkdir(parents=True)
    (home/'snapshot/new').mkdir()
    (home/'snapshot/link').symlink_to(old)
    os.utime(old,(0,0))
    assert len(list(m['snapshots'](home,False)))==1 and old.exists()
    assert len(list(m['snapshots'](home,True)))==1 and not old.exists()
print('ok')
`,
        module,
      ],
      { encoding: 'utf8' }
    );
    assert.equal(result.trim(), 'ok');
  }
);

test(
  'monitor tracks nested agents, samples CPU and protects live trees',
  { skip: process.platform !== 'linux', timeout: 10000 },
  () => {
    const module = fileURLToPath(new URL('../src/monitor.py', import.meta.url));
    execFileSync('python3', [
      '-I',
      '-c',
      `
import contextlib,io,json,runpy,sys
from unittest.mock import patch
m=runpy.run_path(sys.argv[1])
def process(pid, parent, tool=None):
    return dict(pid=pid,ppid=parent,tool=tool,name=tool or 's',session=None,
                start=str(pid),cpu=9,uptime=100,state='S',_ticks=10,_time=2)
rows={2:process(2,1),3:process(3,2,'opencode'),4:process(4,3),5:process(5,4,'opencode')}
rows[3]['session']='outer'
out=io.StringIO()
with patch.dict(m['main'].__globals__,processes=lambda:rows), contextlib.redirect_stdout(out):
    sys.argv=['monitor','--tree','--sources','--json','--db','/nonexistent','--root','4']
    m['main']()
*launchers,child=json.loads(out.getvalue())
assert child['session'] is None and child['pid']==5
assert [r['name'] for r in child['ancestors']]==['s','opencode','s']
assert launchers[0]['pid']==4 and launchers[0]['direct']==1
history={}
m['trace']([rows[5]],rows,history)
assert m['trace']([rows[5]],rows,history)[0]['observed']==1
rows[5]['ppid']=1
m['trace']([rows[5]],rows,history)
assert rows[5]['firstAncestors'][-1]['pid']==4
rows[5]=process(5,4,'opencode')
rows[5].update(start='6',health='unknown')
assert m['trace']([rows[5]],rows,history)[0]['observed']==2
m['measure'](rows,{5:dict(rows[5],start='5',_time=1)})
assert 'recentCpu' not in rows[5]
m['measure'](rows,{pid:dict(r,_time=1) for pid,r in rows.items()})
assert rows[5]['recentCpu']==0
from argparse import Namespace
args=Namespace(kill_idle=1,min_age=60,max_cpu=0.1,apply=False)
report=[rows[3],rows[5]]
m['idle_actions'](args,report,rows,{4})
assert all(r['action']=='protected' for r in report)
m['idle_actions'](args,report,rows,set())
assert rows[5]['action']=='protected'
rows[3]['health']='active'
m['idle_actions'](args,report,rows,set())
assert rows[5]['action']=='protected'
assert m['deadness'](rows[5]) < m['deadness'](rows[3])
# A trusted live record on an arbitrary executor protects descendants even
# without --tree or --sources. The protected executor itself stays hidden.
import tempfile
with tempfile.NamedTemporaryFile(mode='w') as records:
    json.dump([dict(pid=4,start='4',sessionId='busy',live=True)],records)
    records.flush()
    out=io.StringIO()
    def fixture():
        result={4:process(4,1),5:process(5,4,'opencode')}
        import time
        result[5]['_time']=time.monotonic()
        return result
    with patch.dict(m['main'].__globals__,processes=fixture), contextlib.redirect_stdout(out):
        sys.argv=['monitor','--pid','5','--sessions',records.name,'--kill-idle','1',
                  '--sample','0.001','--json','--db','/nonexistent']
        m['main']()
    leaf,=json.loads(out.getvalue())
    assert leaf['action']=='protected'
`,
      module,
    ]);
  }
);

test(
  'monitor reads LiNo sessions, streams LiNo snapshots and preserves --json',
  { skip: process.platform === 'win32', timeout: 30000 },
  async (t) => {
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { stringifyNotation, parseNotation } =
      await import('../src/notation.mjs');
    const root = await mkdtemp(join(tmpdir(), 'monitor-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const sessions = join(root, 'sessions.lino');
    await writeFile(sessions, stringifyNotation([{ id: 'task', live: false }]));
    const cli = fileURLToPath(
      new URL('../bin/monitor-agent.mjs', import.meta.url)
    );
    const run = (...flags) =>
      execFileSync(
        'node',
        [
          cli,
          '--sessions',
          sessions,
          '--db',
          join(root, 'unused.db'),
          '--root',
          '2147483647',
          ...flags,
        ],
        { encoding: 'utf8' }
      );
    const snapshots = run('--watch', '0.01', '--count', '2').trim().split('\n');
    assert.equal(snapshots.length, 2);
    for (const line of snapshots) {
      assert.match(line, /^\(/);
      assert.deepEqual(parseNotation(line), []);
    }
    assert.deepEqual(JSON.parse(run('--json')), []);
  }
);

const unix = {
  skip: !['linux', 'darwin'].includes(process.platform),
  timeout: 30000,
};
const worker = fileURLToPath(new URL('../src/monitor.py', import.meta.url));

test('monitor protects services and verifies platform identities', unix, () => {
  const fixtures = fileURLToPath(
    new URL('../../experiments/issue-120-monitor.py', import.meta.url)
  );
  execFileSync('python3', ['-I', fixtures]);
});

test(
  'monitor understands real launch arguments without returning prompts',
  unix,
  async () => {
    const { launchArgs, allTools } =
      await import('../src/connectors/native-args.mjs');
    const { buildArgs: claude } = await import('../src/tools/claude.mjs');
    const { buildArgs: qwen } = await import('../src/tools/qwen.mjs');
    const prompt = '--resume=private';
    const resume = '12345678-1234-4234-9234-123456789abc';
    const { terminalArgs } = await import('../src/connectors/pty.mjs');
    const attached = [
      'claude',
      'qwen',
      'opencode',
      'codex',
      'agy',
      'antigravity',
    ].map((tool) => [
      tool,
      ...terminalArgs({
        tool,
        terminalMode: 'attach',
        help: tool === 'opencode' ? 'attach' : 'attach --remote --server',
        endpoint: { opencode: 'http://localhost:9876', codex: 'unix://' }[tool],
        resume,
      }),
    ]);
    const cases = [
      ...attached,
      ['claude', ...claude({ prompt, resume })],
      ['qwen', ...qwen({ prompt, resume })],
      ...allTools.map((tool) => [
        tool,
        ...launchArgs({ tool, connector: 'print', resume }, 'json', prompt, []),
      ]),
    ];
    const result = execFileSync(
      'python3',
      [
        '-I',
        '-c',
        `
import json,runpy,sys
m=runpy.run_path(sys.argv[1])
print(json.dumps([m['invocation'](args[0],args) for args in json.load(sys.stdin)]))
`,
        worker,
      ],
      { input: JSON.stringify(cases), encoding: 'utf8' }
    );
    assert.ok(!result.includes('private'));
    for (const [index, row] of JSON.parse(result).entries()) {
      if (index < attached.length) {
        assert.equal(row.request, 'attach');
        assert.equal(row.role, 'client');
      }
      assert.equal(row.requestedId, resume, row.tool);
      assert.equal(row.session, null);
    }
  }
);

test(
  'launcher captures fresh sessions in the same directory and releases the records',
  unix,
  async () => {
    const { startCommand } = await import('../src/executor.mjs');
    const { parseNotation } = await import('../src/notation.mjs');
    const cli = fileURLToPath(
      new URL('../bin/monitor-agent.mjs', import.meta.url)
    );
    const children = [];
    try {
      const ids = [
        '12345678-1234-4234-9234-123456789abc',
        '12345678-1234-4234-9234-123456789abd',
      ];
      for (const id of ids) {
        let ready;
        const output = new Promise((resolve) => {
          ready = resolve;
        });
        const pending = id === ids[1] ? '{"type":"complete","queued":1}' : '';
        const child = await startCommand(
          `echo '{"type":"thread.started","thread_id":"${id}","prompt":"private"}{"type":"turn.started"}${pending}'; read -t 20 line`,
          {
            monitorTool: 'codex',
            attached: false,
            pipeStdin: true,
            onStdout: ready,
          }
        );
        children.push(child);
        await output;
      }
      const flags = children.flatMap((child) => [
        '--pid',
        String(child.process.pid),
      ]);
      for (const format of [[], ['--json']]) {
        const text = execFileSync(
          'node',
          [cli, ...flags, '--tree', '--sample', '0.01', ...format],
          { encoding: 'utf8' }
        );
        assert.ok(!text.includes('private'));
        const rows = parseNotation(text);
        assert.deepEqual(rows.map((r) => r.threadId).sort(), ids);
        for (const row of rows) {
          assert.equal(
            row.activity,
            row.threadId === ids[0] ? 'active' : 'unavailable'
          );
          assert.equal(row.session, null);
          assert.equal(row.associations[0].source, 'launcher');
          assert.ok(row.start);
        }
      }
    } finally {
      for (const child of children) {
        child.endStdin();
        await child.waitForExit();
      }
    }
  }
);

test('monitor recognizes session events from each native CLI', async () => {
  const { emitted } = await import('../src/monitor-record.mjs');
  const frames = [
    { type: 'thread.started', thread_id: 'codex' },
    { type: 'system', session_id: 'claude' },
    { type: 'init', session_id: 'gemini' },
    { type: 'result', session_id: 'qwen' },
    { type: 'step_start', sessionID: 'opencode' },
    { type: 'session_start', sessionId: 'agent' },
    { event: 'result', result: { conversation_id: 'agy' } },
    { type: 'session', id: 'pi' },
  ];
  assert.deepEqual(frames.map(emitted), [
    'codex',
    'claude',
    'gemini',
    'qwen',
    'opencode',
    'agent',
    'agy',
    'pi',
  ]);
  assert.equal(emitted({ type: 'message', id: 'private' }), undefined);
});

test('packaged agents, scoped coverage and causal diagnostics', unix, () => {
  const fixtures = fileURLToPath(
    new URL('../../experiments/issue-144-monitor.py', import.meta.url)
  );
  execFileSync('python3', ['-I', fixtures]);
});

test('monitor validates passive evidence and topology', unix, () => {
  const fixtures = fileURLToPath(
    new URL('../../experiments/issue-136-monitor.py', import.meta.url)
  );
  execFileSync('python3', ['-I', fixtures]);
});

test(
  'forest and coverage round-trip in both codecs and text includes generation',
  unix,
  async () => {
    const { parseNotation } = await import('../src/notation.mjs');
    const cli = fileURLToPath(
      new URL('../bin/monitor-agent.mjs', import.meta.url)
    );
    const run = (...args) =>
      execFileSync('node', [cli, '--pid', String(process.pid), ...args], {
        encoding: 'utf8',
      });
    for (const flags of [[], ['--json']]) {
      const graph = parseNotation(
        run('--forest', '--sources', '--sockets', '--native', ...flags)
      );
      assert.equal(
        graph.nodes.filter((row) => row.pid === process.pid).length,
        1
      );
      assert.ok(graph.coverage.processes.enumerated > 0);
      assert.ok(Array.isArray(graph.edges));
    }
    assert.match(run('--text'), /\bstart=/);
  }
);

test(
  'monitor reports tty and parent scope and signals only a pinned match',
  unix,
  () => {
    const fixtures = fileURLToPath(
      new URL('../../experiments/issue-151-monitor.py', import.meta.url)
    );
    execFileSync('python3', ['-I', fixtures]);
  }
);

test(
  'native inventory, socket units and provider audit stay in sync',
  unix,
  async () => {
    const { listTools } = await import('../src/tools/index.mjs');
    const { listConnectors } = await import('../src/connectors/registry.mjs');
    const { parseNotation } = await import('../src/notation.mjs');
    const { readFile, mkdtemp, writeFile, rm } =
      await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const fixtures = fileURLToPath(
      new URL('../../experiments/issue-156-monitor.py', import.meta.url)
    );
    execFileSync('python3', ['-I', fixtures]);
    const tools = listTools().sort();
    const registry = JSON.parse(
      execFileSync(
        'python3',
        [
          '-I',
          '-c',
          "import runpy,json,sys;m=runpy.run_path(sys.argv[1]);print(json.dumps([sorted(m['TOOLS']),m['LAUNCH_PACKAGES']]))",
          worker,
        ],
        { encoding: 'utf8' }
      )
    );
    assert.deepEqual(registry[0], tools);
    assert.deepEqual(
      [...new Set(listConnectors().map(({ tool }) => tool))].sort(),
      tools
    );
    const audit = await readFile(
      new URL('../../docs/monitor-audit.md', import.meta.url),
      'utf8'
    );
    for (const tool of tools) {
      const ids = listConnectors(tool)
        .map(({ id }) => id)
        .sort();
      assert.ok(audit.includes(`| ${tool} | ${ids.join(', ')} |`), tool);
    }
    for (const name of Object.keys(registry[1])) {
      assert.ok(audit.includes(name), name);
    }
    const root = await mkdtemp(join(tmpdir(), 'inventory-'));
    try {
      const id = '11111111-2222-3333-4444-555555555555';
      await writeFile(
        join(root, 'session.jsonl'),
        JSON.stringify({
          type: 'session',
          id,
          status: 'completed',
          prompt: 'PRIVATE',
        })
      );
      const cli = fileURLToPath(
        new URL('../bin/monitor-agent.mjs', import.meta.url)
      );
      const run = (...flags) =>
        execFileSync(
          'node',
          [cli, '--pid', '2147483647', '--store', `pi=${root}`, ...flags],
          { encoding: 'utf8' }
        );
      for (const flag of ['--json', '--lino']) {
        const result = run(flag);
        assert.ok(!result.includes('PRIVATE'));
        const graph = parseNotation(result);
        assert.equal(graph.inventory[0].items[0].sessionId, id);
        assert.equal(graph.inventory[0].items[0].currentActivity, 'unknown');
        assert.equal(graph.coverage.sockets.peerConnections, 0);
      }
      assert.match(run('--human', '--width', '240'), /completed/);
      assert.throws(() => run('--strict', '--json'), { status: 2 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

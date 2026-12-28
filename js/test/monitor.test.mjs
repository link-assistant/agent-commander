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
    assert m['identify']('node',['node','/bin/'+tool,'--resume','ses_123'])==(tool,'ses_123')
assert m['identify']('bash',['bash','-c','echo claude'])==(None,None)
row=dict(pid=123,ppid=1,state='S',session='ses_123',tool='opencode')
session=dict(id='ses_123',status='completed')
assert m['classify'](row,[])=='suspect'
assert m['classify'](row,[session])=='orphan'
for status in ('executed','error'):
    assert m['classify'](row,[dict(session,status=status)])=='orphan'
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
    INSERT INTO session VALUES('ses_123','private');
    CREATE TABLE message(id,sessionId,data);
    INSERT INTO message VALUES('u','ses_123','{"role":"user","parts":[{"type":"text","text":"input"}]}');
    INSERT INTO message VALUES('m','ses_123','{"role":"assistant","error":{"name":"Abort"}}');
    CREATE TABLE event(aggregate_id);
    INSERT INTO event VALUES('ses_123');
    """)
    m['enrich'](db,row,False)
    assert 'title' not in row and row['stop']=='Abort'
    assert 'prompt' not in row
    m['enrich'](db,row,True)
    assert row['prompt']=='input'
    assert m['classify'](row,[session])=='active'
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
assert rows[5]['action']=='would signal'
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
  { skip: process.platform !== 'linux', timeout: 10000 },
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

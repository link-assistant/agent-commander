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
assert m['classify'](row,[session,dict(session,live=True)])=='active'
assert m['classify'](dict(row,state='Z'),[session])=='zombie'
with sqlite3.connect(':memory:') as db:
    db.executescript("""
    CREATE TABLE session(id,title);
    INSERT INTO session VALUES('ses_123','private');
    CREATE TABLE message(id,sessionId,data);
    INSERT INTO message VALUES('m','ses_123','{"role":"assistant","error":{"name":"Abort"}}');
    CREATE TABLE event(aggregate_id);
    INSERT INTO event VALUES('ses_123');
    """)
    m['enrich'](db,row,False)
    assert 'title' not in row and row['stop']=='Abort'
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

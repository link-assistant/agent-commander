"""Synthetic native stores, shared services and selected endpoint counts."""
import json
from pathlib import Path
import runpy
import sqlite3
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

api = SimpleNamespace(**runpy.run_path(str(Path(__file__).resolve().parents[1] / 'js/src/monitor.py')))
A, B, C, D = [str(i) * 8 + '-1234-1234-1234-123456789abc' for i in range(1, 5)]


def sid(i):
    return f'ses_{i:012x}ABCDEFGHIJKLMN'


class Monitor(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)

    def inventory(self, provider, rows=None, **kw):
        options = dict(store=[(provider, self.home)] * 2, search='', limit=128, offset=0, status_port=None, verbose=False)
        options.update(kw)
        stores = api.inventory(SimpleNamespace(**options), rows or {}, {'coverage': {'complete': True}})
        self.assertNotIn('PRIVATE', json.dumps(stores))
        self.assertNotIn(str(self.home), json.dumps(stores))
        return stores

    def test_opencode(self):
        path = self.home / 'opencode.db'
        db = sqlite3.connect(path)
        self.addCleanup(db.close)
        db.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE session(id PRIMARY KEY,parent_id,time_created,time_updated,time_archived,title);
            CREATE TABLE message(id PRIMARY KEY,session_id,data);
            CREATE TABLE part(id PRIMARY KEY,session_id,data);
            CREATE TABLE event(seq,aggregate_id,status);
            CREATE TABLE input(id,session_id,status);
        """)
        db.executemany("INSERT INTO session VALUES(?,?,1,2,3,'PRIVATE')",
                       [(sid(i), sid(0)) for i in reversed(range(316))])
        db.execute('INSERT INTO message VALUES(1,?,?)',(sid(1), '{"finish":"stop","error":"PRIVATE"}'))
        db.execute('INSERT INTO part VALUES(1,?,?)',(sid(1), '{"state":{"status":"running"}}'))
        db.execute("INSERT INTO event VALUES(1,?,'retry')",(sid(1),))
        db.execute("INSERT INTO input VALUES(1,?,'queued')",(sid(1),))
        db.commit()
        def snapshot():
            return {p.name: (p.stat().st_mtime_ns, p.read_bytes()) for p in self.home.iterdir()}
        before = snapshot()
        store, = self.inventory('opencode')
        self.assertEqual((store['nextOffset'],store['total']), (128,316))
        item = store['items'][1]
        self.assertTrue(item['archived'] and item['message']['errorPresent'])
        self.assertEqual(item['part']['status'], 'running')
        self.assertEqual(item['input']['status'], 'queued')
        self.assertEqual(item['event']['status'], 'retry')
        self.assertEqual(item['currentActivity'], 'unknown')
        self.assertEqual(self.inventory('opencode', offset=128)[0]['items'][0]['sessionId'],sid(128))
        with patch.dict(api.inventory.__globals__, status=lambda _: {sid(1): {'type':'busy'}}):
            found, = self.inventory('opencode', search=sid(1), status_port=1)
            self.assertEqual(found['items'][0]['currentActivity'], 'busy')
        self.assertEqual(before, snapshot())

    def test_inbox_is_not_liveness(self):
        db = sqlite3.connect(self.home / 'opencode.db')
        db.executescript("""
            CREATE TABLE session_v2(id PRIMARY KEY, time_busy, time_idle, fork_session_id);
            CREATE TABLE session_inbox(session_id, delivery, payload, enqueued_seq);
        """)
        db.execute('INSERT INTO session_v2 VALUES(?,2,1,?)', (sid(0), sid(1)))
        db.execute("INSERT INTO session_inbox VALUES(?,'deferred','PRIVATE',123)", (sid(0),))
        db.commit()
        db.close()
        item, = self.inventory('opencode')[0]['items']
        self.assertEqual(item['queueCount'], 1)
        self.assertEqual(item['inbox']['status'], 'deferred')
        self.assertEqual(item['forkSessionId'], sid(1))
        self.assertEqual(item['currentActivity'], 'unknown')

    def test_codex(self):
        logs = self.home / 'sessions'
        logs.mkdir()
        for n, tid in enumerate([A, B, B]):
            (logs / f'rollout-{n}.jsonl').write_text(json.dumps(
                dict(type='session_meta', payload=dict(id=tid,session_id=C))) + '\nPRIVATE')
        for name, query in [
            ('state_5', f"""CREATE TABLE threads(id,archived,updated_at);
                INSERT INTO threads VALUES('{A}',0,42),('{B}',1,43);
                CREATE TABLE thread_spawn_edges(parent_thread_id,child_thread_id,status);
                INSERT INTO thread_spawn_edges VALUES('{A}','{B}','completed');"""),
            ('thread_history_1', f"""CREATE TABLE thread_turns(thread_id,turn_id,client_turn_id,rollout_ordinal,status,error_json);
                INSERT INTO thread_turns VALUES('{A}','{C}',NULL,1,'interrupted',NULL),
                    ('{A}','{D}','{B}',2,'inProgress',NULL),('{B}','{C}',NULL,1,'completed','PRIVATE');
                CREATE TABLE thread_history_projection_state(thread_id,next_rollout_byte_offset,next_rollout_ordinal);
                INSERT INTO thread_history_projection_state VALUES('{A}',1,3);"""),
            ('queue_1', f"""CREATE TABLE queued_items(thread_id,payload_json);
                INSERT INTO queued_items VALUES('{A}','PRIVATE');""")]:
            db = sqlite3.connect(self.home / (name + '.sqlite'))
            db.executescript(query)
            db.close()
        row = dict(tool='codex', role='daemon', _env=dict(HOME='/', CODEX_HOME=str(self.home)),
                   session=C, threadId=A, binding=dict(status='bound',source='sessions'), pid=4, processHealth='live', turnActivity='running')
        store, = self.inventory('codex', {4:row})
        first, child = store['items']
        self.assertEqual(first['currentActivity'], 'unknown')
        self.assertEqual(first['recordedStatus'], 'inProgress')
        self.assertTrue(first['staleProjection'])
        self.assertEqual((first['turnId'],first['clientTurnId'],first['queueCount']), (D,B,1))
        self.assertEqual((child['rolloutCount'],child['rootThreadId'],child['sessionId']), (2,A,C))
        self.assertTrue(child['archived'] and child['errorPresent'])
        row['role'] = 'client'
        first, child = self.inventory('codex', {4:row})[0]['items']
        self.assertEqual((first['currentActivity'],child['currentActivity']), ('running','unknown'))
        self.assertEqual(child['recordedStatus'], 'completed')
        self.assertTrue(self.inventory('codex', {4:row,5:dict(row,pid=5)})[0]['items'][0]['conflict'])

    def test_split_and_damaged_codex_store(self):
        root = self.home / 'sqlite'
        root.mkdir()
        db = sqlite3.connect(root / 'state_5.sqlite')
        db.executescript(f"CREATE TABLE threads(id,archived); INSERT INTO threads VALUES('{A}',1);")
        db.close()
        (root / 'thread_history_1.sqlite').write_bytes(b'corrupt')
        env = dict(HOME=str(self.home), CODEX_HOME=str(self.home), CODEX_SQLITE_HOME=str(root))
        with patch.dict(api.os.environ, env, clear=True):
            stores = self.inventory('codex', store=[], tool=['codex'], db=None)
        self.assertEqual(len(stores), 2)
        store = next(s for s in stores if s['schemas'])
        self.assertTrue(store['warnings'])
        self.assertEqual(store['items'][0]['threadId'], A)
        self.assertTrue(store['items'][0]['archived'])
        self.assertIsNone(store['items'][0]['recordedStatus'])

    def test_files(self):
        for tool in ('claude','gemini','qwen','pi','agent','agy','antigravity'):
            folder = self.home / tool / 'chats'
            folder.mkdir(parents=True)
            name = A + ('.pb' if api.canonical(tool) == 'agy' else '.jsonl')
            (folder / name).write_text(json.dumps(dict(sessionId=A,id=A,prompt='PRIVATE',status='completed')))
            result, = self.inventory(tool, store=[(tool,folder)])
            self.assertEqual(result['items'][0]['sessionId'],A)
        self.assertEqual(len(self.inventory('pi',store=[('pi',self.home / t) for t in ('pi','claude')])),2)

    def test_agent_current_and_legacy_stores(self):
        data = self.home / 'xdg'
        app = data / 'link-assistant-agent'
        current = app / 'api-cache/sessions/session/global'
        current.mkdir(parents=True)
        key = sid(9)
        (current / (key + '.lino')).write_text(
            f'{key}.order: agent.order 1-123\n{key}: agent.session global\n'
            f'{key}.record: agent.session-record.v1 {key}\n'
            f'{key}.order-link: {key} {key}.order\n{key}.payload: {key} {key}.fields\n'
            f'{key}.parentID: agent.parent-session {sid(1)}\n'
            f'{key}.parentID-link: {key} {key}.parentID\n'
            f'{key}.fields.1: agent.value.string PRIVATE\n')
        env = dict(HOME=str(self.home), XDG_DATA_HOME=str(data))
        rows = {1:dict(tool='agent', role='server', _env=env)}
        with patch.dict(api.os.environ, env, clear=True):
            store, = self.inventory('agent', rows, store=[], tool=['agent'], db=None)
            self.assertEqual(store['total'], 1)
            item, = store['items']
            self.assertEqual((item['sessionId'], item['parentSessionId']), (key, sid(1)))
            self.assertEqual(item['binding'], 'unmatched')
            legacy = app / 'storage/session/global'
            legacy.mkdir(parents=True)
            (legacy / (key + '.json')).write_text(json.dumps(dict(id=key)))
            stores = self.inventory('agent', rows, store=[], tool=['agent'], db=None)
            self.assertEqual(sorted(s['total'] for s in stores), [1, 1])
            self.assertEqual(len({s['storeId'] for s in stores}), 2)
            self.assertFalse(any(s['warnings'] for s in stores))
            (current / (key + '.lino')).write_text('PRIVATE')
            unreadable, = self.inventory('agent', store=[('agent', current)])
            self.assertTrue(unreadable['warnings'])
            self.assertEqual(unreadable['items'], [])

    def test_file_writer_metadata(self):
        folder = self.home / 'chats'
        folder.mkdir()
        transcript = folder / (A + '.jsonl')
        transcript.write_text(json.dumps(dict(sessionId=A,message=dict(parts=['PRIVATE']))))
        (folder / (A + '.recency.json')).write_text(json.dumps(dict(turnId=B, version=1)))
        (folder / (A + '.telemetry.json')).write_text('PRIVATE\nPRIVATE')
        store, = self.inventory('qwen')
        self.assertFalse(store['warnings'])
        self.assertEqual(store['items'][0]['turnId'], B)
        transcript.write_text(json.dumps(dict(sessionId=A,isApiErrorMessage=True,error='PRIVATE')))
        item, = self.inventory('claude')[0]['items']
        self.assertTrue(item['errorPresent'])
        self.assertEqual(item['recordedStatus'], 'error')
        self.assertEqual(item['currentActivity'], 'unknown')

    def test_bad_store(self):
        path = self.home / 'opencode.db'
        for data in [None,b'corrupt',b'']:
            if data is not None:
                path.write_bytes(data)
            self.assertTrue(self.inventory('opencode')[0]['warnings'])
        db = sqlite3.connect(path)
        db.execute('CREATE TABLE session(id)')
        db.execute('BEGIN EXCLUSIVE')
        db.execute("INSERT INTO session VALUES('PRIVATE')")
        self.assertTrue(self.inventory('opencode')[0]['warnings'])
        db.close()

    def test_alias_requires_same_image(self):
        image = self.home / 'agy'
        image.touch()
        (self.home / 'exe').symlink_to(image)
        alias = self.home / 'antigravity'
        alias.symlink_to(image)
        for expected in ('executable', 'unverified'):
            row = api.invocation('agy', [str(alias)])
            api.check_executable(row, [str(alias)], False, self.home)
            self.assertEqual(row['executableEvidence'], expected)
            alias.unlink()
            alias.touch()

    def test_units(self):
        def sample(valid):
            rows = {i:dict(pid=i,start=str(i),_edges=[],_peers=set(),_observations=[],_warnings=set(),
                           _peerNames={},_socketNames=set()) for i in (1,2)}
            a,b = ('127.0.0.1',80), ('127.0.0.1',90)
            for key in (3,4,4):
                api.observation(rows[1],'unix',key,peer=7-key)
            api.observation(rows[1],'tcp',5,'listener',local=a)
            api.observation(rows[1],'tcp',6,'established',local=a,remote=b)
            api.observation(rows[2],'tcp',7,'established',local=b,remote=a)
            api.observation(rows[1],'unix',8)
            api.observation(rows[1],'tcp',9,'established',local=a,remote=('192.0.2.1',80))
            with patch.dict(api.socket_edges.__globals__, current_start=lambda i: str(i) if i in valid else None):
                api.socket_edges(rows,{1,2})
            return rows
        rows = sample({1,2})
        left = rows[1]['_edges']
        self.assertEqual(left[1]['descriptors'],2)
        full = api.socket_summary(left + rows[2]['_edges'])
        self.assertEqual(full,dict(peerConnections=1,selfConnections=1,peerEndpoints=2,selfEndpoints=2,
                                   externalEndpoints=1,listeners=1,unresolvedEndpoints=1,oneEnd=0,bothEnds=2,
                                   inbound=2,outbound=1,unknownDirection=4))
        self.assertEqual(api.socket_summary(left)['oneEnd'],1)
        gone = sample({1})
        self.assertEqual(api.socket_summary(gone[1]['_edges'])['peerConnections'],0)
        self.assertEqual(gone[1]['peers'],[])


if __name__ == '__main__':
    unittest.main()

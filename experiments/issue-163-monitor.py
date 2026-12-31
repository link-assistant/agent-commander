"""Regression tests for shared diagnostic workers."""
import json
from pathlib import Path
import runpy
import sqlite3
import re
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

api = SimpleNamespace(**runpy.run_path(str(Path(__file__).resolve().parents[1] / 'js/src/monitor.py')))
A, B, C = [str(i) * 8 + '-1234-1234-1234-123456789abc' for i in range(1, 4)]


class Diagnostics(unittest.TestCase):
    def test_large_store_both_workers(self):
        root = Path(__file__).resolve().parents[1]
        rust = root / 'rust/src/bin/monitor_agent.rs'
        modules = re.findall(r'include_str!\("(.+?\.py)"\)', rust.read_text())
        embedded = '\n'.join((rust.parent / name).read_text() for name in modules)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'thread_history_1.sqlite'
            writer = sqlite3.connect(path)
            try:
                writer.executescript(f"""PRAGMA journal_mode=WAL;
                    CREATE TABLE thread_turns(thread_id,turn_id,status,rollout_ordinal,PRIMARY KEY(thread_id,rollout_ordinal));
                    PRAGMA wal_checkpoint(TRUNCATE);
                    INSERT INTO thread_turns VALUES('{A}','{B}','interrupted',1);""")
                with path.open('r+b') as f:
                    f.truncate(300 * 1024**2)
                for worker in ([str(root / 'js/src/monitor.py')], ['-']):
                    result = subprocess.run([sys.executable, '-I', *worker, '--inventory', '--store',
                                             'codex=' + tmp, '--json', '--search', A],
                                            input=embedded, text=True, capture_output=True, check=True)
                    store, = json.loads(result.stdout)['inventory']
                    self.assertEqual(store['items'][0]['recordedStatus'], 'interrupted')
                    self.assertEqual(store['sources']['thread_history']['targetCount'], 1)
            finally:
                writer.close()

    @unittest.skipUnless(sys.platform.startswith('linux'), 'procfs socket fixture')
    def test_live_connector_record(self):
        import os
        import socket
        with tempfile.TemporaryDirectory() as tmp, socket.socket() as listener:
            history = Path(tmp) / 'journal'
            listener.bind(('127.0.0.1', 0))
            listener.listen()
            code = """
              import { connect } from 'node:net';
              import { recordSocket } from './js/src/monitor-record.mjs';
              const socket = connect(Number(process.argv[1]), '127.0.0.1', () => {
                const close = recordSocket(socket._handle.fd, {id:process.argv[2], prompt:'PRIVATE'});
                socket.once('close', () => close?.());
                socket.destroy();
              });
            """
            with subprocess.Popen(['node', '--input-type=module', '-e', code, str(listener.getsockname()[1]), A],
                           env=dict(os.environ, AGENT_COMMANDER_HISTORY=str(history)),
                           cwd=Path(__file__).resolve().parents[1]) as client:
                listener.settimeout(5)
                with listener.accept()[0]:
                    self.assertEqual(client.wait(), 0)
            data = api.read_history(history)
            self.assertEqual([e['kind'] for e in data['events']], ['attach', 'detach'])
            first, last = data['events']
            self.assertEqual(first['connectionId'], last['connectionId'])
            self.assertEqual(first['threadId'], A)
            self.assertNotIn('PRIVATE', history.read_text())

    def test_shared_connections(self):
        def node(pid):
            return dict(pid=pid, ppid=pid+10, start=str(pid), hostBoot='a'*20, role='client', tty='tty'+str(pid))
        x, y, server = map(node, (1, 2, 3))
        server.update(role='daemon', tool='codex', channels=[dict(client=c, evidence='candidate') for c in (x, y)],
                      associations=[dict(sessionId=A, threadId=t, header='verified', writerLock=True)
                                    for t in (B, C)])
        edges = [dict(node=c, peer=server, transport='unix', evidence='unix-device', connectionId=str(c['pid'])*20)
                 for c in (x, y)]
        graph = dict(sampledAt=10, nodes=[server, x, y], edges=edges)
        def group(events):
            return api.service_groups(graph, events)[0]
        cold = group([])
        view = ' '.join(api.group_lines(cold))
        for token in ('tty1', 'tty2', 'PPID=11', 'PID=3', A, B, C, 'unresolved', '--record', 'unknown'):
            self.assertIn(token, view)
        self.assertEqual(len(cold['writerSessions']), 1)
        base = dict(node=api.generation(x), peer=api.generation(server), connectionId='1'*20, at=3)
        event = api.clean_event(dict(base, method='thread/resume', result=dict(thread=dict(id=B, sessionId=A,
                                                                                         prompt='PRIVATE'))), True)
        self.assertNotIn('PRIVATE', json.dumps(event))
        self.assertEqual([c['status'] for c in group([event])['clients']], ['reported', 'unresolved'])
        detach = api.clean_event(dict(base, method='thread/unsubscribe', result={}, threadId=B), True)
        self.assertEqual(group([event, detach])['clients'][0]['status'], 'unresolved')
        edges[0]['connectionId'] = '9'*20
        self.assertEqual(group([event])['clients'][0]['status'], 'unresolved')
        edges[0]['connectionId'] = '1'*20
        server['start'] = '4'
        self.assertEqual(group([event])['clients'][0]['status'], 'unresolved')
        server['tool'] = 'opencode'
        other = api.clean_event(dict(base, peer=api.generation(server), tool='opencode', kind='attach',
                                     sessionId='ses_'+'a'*26), True)
        self.assertEqual(group([other])['clients'][0]['status'], 'reported')

    def test_wal(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            (home / 'sessions').mkdir()
            (home / 'sessions/rollout-PRIVATE.jsonl').write_text('PRIVATE')
            for name, query in [('state', f"CREATE TABLE threads(id); INSERT INTO threads VALUES('{A}'),('PRIVATE')"),
                                ('queue', f"CREATE TABLE queued_items(thread_id); INSERT INTO queued_items VALUES('{A}')")]:
                db = sqlite3.connect(home / (name + '_1.sqlite'))
                db.executescript(query)
                db.close()
            path = home / 'thread_history_1.sqlite'
            db = sqlite3.connect(path)
            try:
                db.executescript(f"""PRAGMA journal_mode=WAL;
                    CREATE TABLE thread_turns(thread_id,turn_id,status,rollout_ordinal,PRIMARY KEY(thread_id,rollout_ordinal));
                    INSERT INTO thread_turns VALUES('{A}','{B}','running',1);
                    PRAGMA wal_checkpoint(TRUNCATE);
                    INSERT INTO thread_turns VALUES('{A}','{C}','completed',2);""")
                args = SimpleNamespace(store=[('codex', tmp)], search=A, offset=0, limit=1, status_port=None, verbose=False)
                def read():
                    return api.inventory(args, {}, {'coverage': {}})[0]
                before = {p.name: (p.stat().st_mtime_ns, p.read_bytes()) for p in home.iterdir() if p.is_file()}
                with patch.dict(api.inventory.__globals__, COPY_LIMIT=path.stat().st_size):
                    store = read()
                    self.assertNotIn('PRIVATE', json.dumps(store))
                    item, = store['items']
                    self.assertEqual(item['recordedStatus'], 'completed', store)
                    self.assertEqual(item['currentActivity'], 'unknown')
                    self.assertEqual(store['sources']['thread_history']['status'], 'targeted')
                    self.assertEqual(store['sources']['sessions']['rejected'], 1)
                    self.assertEqual(store['sources']['state']['rejected'], 1)
                self.assertEqual(before, {p.name: (p.stat().st_mtime_ns, p.read_bytes()) for p in home.iterdir() if p.is_file()})
                def race(*args):
                    api.codex_history(*args)
                    db.execute("UPDATE thread_turns SET status='failed'")
                    db.commit()
                with patch.dict(api.inventory.__globals__, codex_history=race):
                    store = read()
                    self.assertEqual(store['sources']['thread_history']['reason'], 'snapshotChanged')
                    self.assertEqual(store['items'][0]['queueCount'], 1)
                    self.assertIsNone(store['items'][0]['recordedStatus'])
            finally:
                db.close()


if __name__ == '__main__':
    unittest.main()

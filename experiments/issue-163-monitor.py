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
                for search in ('', B):
                    args = SimpleNamespace(store=[('codex', tmp)], search=search, offset=0,
                                           limit=1, status_port=None, verbose=False)
                    store = api.inventory(args, {}, {'coverage': {}})[0]
                    self.assertEqual(store['items'][0]['threadId'], A)
                    self.assertEqual(store['sources']['thread_history']['matchedThreads'], 1)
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

    def test_shutdown_and_restart(self):
        def row(pid, role, tool):
            return dict(pid=pid, ppid=pid-1, hostBoot='b'*20, start='20', tool=tool, role=role,
                        executableEvidence='executable', processHealth='live')
        def sample(nodes, args, at):
            graph = dict(nodes=nodes, edges=[], sampledAt=at, coverage=dict(processes={}))
            api.timeline(graph, {n['pid']: n for n in nodes}, args, None)
            return graph['timeline']
        for tool in sorted(api.TOOLS):
            with self.subTest(tool=tool), tempfile.TemporaryDirectory() as tmp:
                args = SimpleNamespace(events=None, record=None, history=None, pid=None, root=None, tool=None, name=None)
                owner = row(2, 'supervisor', tool)
                child = row(3, 'daemon' if tool == 'codex' else 'server', tool)
                child['parent'] = api.endpoint_identity(owner)
                zombie = dict(child, tool=None, role='helper', processHealth='zombie')
                sample([owner, zombie], args, 1)
                self.assertNotIn('historicalIdentity', zombie)
                if tool == 'codex':
                    owner['homeEvidence'] = child['homeEvidence'] = dict(ownership='verified',
                        supervisor=api.endpoint_identity(owner), daemon=api.endpoint_identity(child))
                args.record = Path(tmp) / 'history'
                sample([owner, child], args, 2)
                owner.pop('homeEvidence', None)
                args.history, args.record = args.record, None
                sample([owner, zombie], args, 3)
                self.assertEqual(zombie['historicalIdentity']['tool'], tool)
                self.assertEqual(zombie['reaping'], 'exited, awaiting reap')
                if tool == 'codex':
                    self.assertIn('residual updater', owner['serviceState'])
                replacement = dict(child, start='30')
                replacement.pop('homeEvidence', None)
                sample([owner, replacement], args, 4)
                self.assertIn('replacement', owner['serviceState'])
                reused = dict(zombie, start='40')
                reused.pop('historicalIdentity')
                sample([owner, reused], args, 5)
                self.assertNotIn('historicalIdentity', reused)
                api.record_events(args.history, [dict(node=api.generation(child), kind='reap', at=6)])
                self.assertEqual(sample([owner], args, 7)['reaping'][0]['state'], 'reported reaped')

    def test_coverage(self):
        rows = api.ProcessTable()
        rows.counts.update(denied=1, exited=1)
        rows[1] = dict(pid=1, _warnings={'generationChanged', 'partialLsof'},
                       missing='no binding', evidenceWarnings=['historyLimit', 'unverifiableIdentity'])
        rows[2] = dict(pid=2, executableEvidence='unknown-wrapper')
        edges = [dict(node=dict(pid=1), relation=relation, socketId=str(i), transport='tcp',
                      direction='unknown', uncertainty='peer unavailable')
                 for i, relation in enumerate(('external', 'unknown'))]
        view = api.coverage(rows, [rows[1]], edges)
        self.assertFalse(view['complete'])
        self.assertEqual(view['host']['evidence']['unverifiableIdentity'], 2)
        self.assertEqual(view['evidence']['unverifiableIdentity'], 1)
        self.assertEqual(view['sockets']['unresolvedPeer'], 2)
        self.assertEqual(view['sockets']['unresolvedEndpoints'], 1)
        detail = view['diagnostics']
        self.assertIn('partialLsof', detail['affected'][0]['reasons'])
        self.assertTrue({'race', 'access', 'limit', 'binding'} <= {c['category'] for c in detail['checks']})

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
        # Connector hosts can be generic runtimes without a provider launcher.
        server['channels'] = []
        self.assertEqual(group([event])['clients'][0]['status'], 'reported')
        self.assertEqual(api.service_groups(graph, [event, detach]), [])
        server['channels'] = [dict(client=x, evidence='candidate')]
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
                with patch.dict(api.inventory.__globals__, COPY_LIMIT=100):
                    limited = read()['sources']['thread_history']
                    self.assertEqual((limited['reason'], limited['copyLimitBytes']), ('walLimit', 100))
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

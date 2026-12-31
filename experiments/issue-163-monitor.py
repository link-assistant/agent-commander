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

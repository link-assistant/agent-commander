"""Synthetic and real passive monitor contracts. No agent installation required."""
import contextlib
import io
import os
import socket
import subprocess
import sys
from unittest.mock import patch
import json
from pathlib import Path
import runpy
import tempfile
from types import SimpleNamespace
import unittest

api = SimpleNamespace(**runpy.run_path(str(Path(__file__).resolve().parents[1] / 'js/src/monitor.py')))


class Monitor(unittest.TestCase):
    def test_packaged_native(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            target = root / 'opencode-ai/bin/opencode.exe'
            target.parent.mkdir(parents=True)
            target.touch(mode=0o755)
            alias = root / 'opencode'
            alias.symlink_to(target)
            (root / 'exe').symlink_to(target)
            manifest = target.parents[1] / 'package.json'
            for package, entry, verified in [('opencode-ai', './bin/opencode.exe', True),
                                             ('@opencode/cli', './bin/opencode.exe', True),
                                             ('unrelated', './bin/opencode.exe', False),
                                             ('opencode-ai', './bin/another.exe', False)]:
                manifest.write_text(json.dumps(dict(name=package, bin=dict(opencode=entry))))
                for path in (alias, target):
                    argv = [str(path), 'run']
                    row = api.invocation('opencode.exe', argv)
                    self.assertEqual(row['tool'], 'opencode')
                    row.update(pid=31, ppid=1, start='11', state='S')
                    api.check_executable(row, argv, False, root)
                    self.assertEqual(row['executableEvidence'], 'package' if verified else 'unverified')
                    api.prepare(row, [], [], 'boot', False)
                    api.diagnostics(row, [])
                    self.assertIsNone(row['session'])
                    self.assertNotEqual(row['binding']['status'], 'conflict')

    def test_selected_coverage(self):
        selected = dict(pid=8, missing='no identity-bound session evidence')
        other = dict(pid=9, ambiguous=True, evidenceWarnings=['missingProvider'] * 2)
        unknown = dict(pid=10, ambiguous=True, evidenceWarnings=['unverifiableIdentity'])
        rows = {x['pid']: x for x in (selected, other, unknown)}
        view = api.coverage(rows, [selected], [])
        self.assertEqual(view['evidence']['missingBinding'], 1)
        self.assertEqual(view['evidence']['missingProvider'], 0)
        self.assertEqual(view['evidence']['conflictingIdentities'], 0)
        self.assertFalse(view['complete'])
        all_rows = api.coverage(rows, list(rows.values()), [])
        self.assertEqual(all_rows['evidence']['conflictingIdentities'], 1)
        self.assertEqual(all_rows['evidence']['missingProvider'], 1)
        self.assertEqual(all_rows['evidence']['unverifiableIdentity'], 1)
        self.assertEqual(view['host']['evidence'], all_rows['evidence'])


    def test_diagnostic_context(self):
        rows = api.ProcessTable()
        for pid, parent, name, *argv in [
                (2, 1, 'Warp'), (3, 2, 'login'), (4, 3, 'bash', '-c', 'private'),
                (5, 4, 'node', '/opt/@openai/codex/bin/codex.js', 'exec', '-c', 'private'),
                (6, 2, 'Warp Helper'), (7, 2, 'zsh'), (8, 7, 'vim', 'private'),
                (9, 1, 'SCREEN'), (10, 9, 'sh'), (11, 1, 'codex', 'app-server', 'daemon', 'pid-update-loop'),
                (12, 11, 'codex', 'app-server', '--listen', 'unix://', '--managed-daemon')]:
            argv = [name, *argv]
            row = dict(pid=pid, ppid=parent, name=name, start=str(pid), cpu=0,
                       uptime=120, state='S', **api.invocation(name, argv))
            api.safe_invocation(row, argv)
            rows[pid] = row
        rows[3].update(start=None, unavailable='identity denied')
        rows[5].update(_env=dict(CODEX_HOME='/private/one'))
        rows[11].update(_env=dict(CODEX_HOME='/private/two'))
        rows.counts['enumerated'] = len(rows)
        def sockets(table, _):
            for pid, peer, direction in [(5, 12, 'outbound'), (12, 5, 'inbound')]:
                table[pid].update(peers=[peer], _edges=[dict(node=api.endpoint_identity(table[pid]),
                    peer=api.endpoint_identity(table[peer]), relation='peer', socketId=str(pid).zfill(20),
                    direction=direction, transport='unix', evidence='unix-device', connectionId='1'*20)])
        ns = api.main.__globals__
        for width in [80, 120]:
            with patch.dict(ns, processes=lambda: rows, launches=lambda *_: {}, boot_id=lambda:'boot',
                            observe_files=sockets), patch.object(sys,'argv',['monitor']), \
                    patch.dict(os.environ, COLUMNS=str(width)), contextlib.redirect_stdout(io.StringIO()) as out:
                api.main()
            view = out.getvalue()
            if os.getenv('MONITOR_PREVIEW') and width == 120:
                # The legacy single-line renderer remains available in print_graph.
                with patch.dict(ns, processes=lambda: rows, launches=lambda *_: {}, boot_id=lambda:'boot',
                                observe_files=sockets), patch.object(sys,'argv',['monitor','--diagnose','--json']), \
                        contextlib.redirect_stdout(io.StringIO()) as snapshot:
                    api.main()
                baseline = json.loads(snapshot.getvalue())
                for row in baseline['nodes']:
                    for key in ('argv', 'executable', 'package', 'originalLauncher','parentName','startedAt'):
                        row.pop(key, None)
                with contextlib.redirect_stdout(io.StringIO()) as old:
                    api.print_graph(baseline)
                for name, content in [('before', old.getvalue()), ('after', view)]:
                    Path(os.environ['MONITOR_PREVIEW'], name + '.txt').write_text(content)

            for text in ('Warp Helper', 'login', 'vim', 'SCREEN', 'updater', 'managed server',
                         'Network / sockets', 'Cross-process connections 1', 'outbound unix', 'Cold start', 'original launcher unknown', 'identity denied'):
                self.assertIn(text, view)
            self.assertNotIn('private', view.replace('private directory', ''))
            self.assertLessEqual(max(map(len, view.splitlines())), width)

    def test_live_peers_and_arbitrary_wrapper(self):
        # Independent TCP inventory from live descriptors and process handles.
        with contextlib.ExitStack() as stack:
            servers = [stack.enter_context(socket.socket()) for _ in range(2)]
            for server in servers:
                server.bind(('127.0.0.1', 0))
                server.listen()
                server.settimeout(5)
            clients = []
            for detached, listeners in [(False, servers), (True, servers[:1])]:
                child = stack.enter_context(subprocess.Popen([
                    sys.executable, '-I', '-c',
                    'import socket,sys; peers=[socket.create_connection(("127.0.0.1",int(p))) '
                    'for p in sys.argv[1:]];sys.stdin.read()',
                    *[str(server.getsockname()[1]) for server in listeners]],
                    stdin=subprocess.PIPE, start_new_session=detached))
                stack.callback(child.stdin.close)
                clients.append(child.pid)
                for server in listeners:
                    stack.enter_context(server.accept()[0])
                self.assertEqual(os.getsid(child.pid) == child.pid, detached)
            owner = os.getpid()
            rows = api.processes()
            selected = {owner, *clients}
            api.observe_files(rows, selected)
            self.assertTrue(rows[owner]['listening'])
            for pid in clients:
                self.assertEqual(rows[pid]['ppid'], owner)
                self.assertIn(pid, rows[owner]['peers'])
                self.assertIn(owner, rows[pid]['peers'])
            keys = [edge['connectionId'] for pid in selected
                    for edge in rows[pid]['_edges'] if edge['relation'] == 'peer' and
                    edge['peer']['pid'] in selected]
            self.assertEqual(len(keys), 6)
            self.assertEqual(len(set(keys)), 3)

    def test_between_polls(self):
        # A child and launcher may both exit before the first monitor sample.
        with tempfile.TemporaryDirectory() as directory:
            journal = Path(directory) / 'history'
            root = Path(__file__).resolve().parents[1]
            script = r"""
                import {startCommand} from './js/src/executor.mjs';
                const child=await startCommand('printf \'{"type":"thread.started","thread_id":"12345678-1234-4123-8123-123456789abc","text":"secret"}\\n\'; sleep 0.4',
                  {monitorTool:'codex',attached:false});
                await child.waitForExit();
            """
            subprocess.run(['node','--input-type=module','-e',script], cwd=root, check=True,
                           env=dict(os.environ, AGENT_COMMANDER_HISTORY=str(journal), HOME=directory))
            events = api.read_history(journal)['events']
            self.assertTrue({'spawn','turn','exit'} <= {e['kind'] for e in events})
            self.assertEqual(len({e['node'] for e in events}), 1)
            self.assertNotIn('secret', journal.read_text())
            self.assertIn('parent', events[0])
            self.assertEqual(events[-1]['exitCode'], 0)

    def test_restart_boundaries(self):
        one, two, three = [f'{"d"*20}:8:{start}' for start in range(3)]
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / 'events'
            api.record_events(path, [dict(kind='observed', at=1, node=one)])
            saved = api.record_events(path, [dict(kind='observed', at=2, node=two)])
            reused = [e for e in saved['events'] if e['kind'] == 'pid-reuse']
            self.assertEqual([e['previous'] for e in reused], [one])
            adapter = Path(work) / 'adapter'
            api.record_events(adapter, [
                dict(kind='restart', previous=one, node=two, at=2),
                dict(kind='restart', previous=two, node=three, at=3)])
            graph = dict(nodes=[dict(pid=8, start='2', ppid=1, hostBoot='d'*20)], edges=[],
                         coverage=dict(processes={}), sampledAt=4)
            args = SimpleNamespace(events=adapter, record=None, history=path, pid=[8], root=None,
                                   tool=None, name=None)
            api.timeline(graph, {8:{}}, args, None)
            current = graph['timeline']['survivors'][0]
            self.assertEqual(current['reason'], 'repeated respawn')
            self.assertEqual(current['originalLauncher'], 'unknown')
            self.assertTrue(any(e['kind']=='restart' and e['confidence']=='reported'
                                for e in graph['timeline']['links']))
            graph['nodes'] = []
            api.timeline(graph, {}, args, None)
            self.assertEqual({e['node'] for e in graph['timeline']['events']}, {one, two, three})
            self.assertEqual(graph['timeline']['survivors'], [])
            origins = [dict(node=three, kind='spawn', parent=p) for p in (one, two)]
            self.assertTrue(api.explain({}, origins, set(), False)['conflict'])

    def test_replay(self):
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / 'history'
            a, b, c, d, client = [f'{"a"*20}:{pid}:{start}' for pid, start in
                                  [(2, 1), (3, 2), (3, 3), (3, 4), (4, 5)]]
            events = [
                dict(kind='spawn', node=b, parent=a), dict(kind='exit', node=a),
                dict(kind='restart', node=c, previous=b, manager=a, trigger='upgrade'),
                dict(kind='restart', node=d, previous=c, manager=a, trigger='socket'),
                dict(kind='connect', node=client, peer=b), dict(kind='connect', node=client, peer=d),
                dict(kind='reuse', node=d, client=client, policy='shared'),
                dict(kind='disconnect', node=client, peer=d), dict(kind='connect', node=client, peer=d),
                dict(kind='accept', node=d, peer=c), dict(kind='handoff', node=d, previous=c)]
            for at, event in enumerate(events):
                api.record_events(path, [dict(event, at=at, payload='private', source='adapter')])
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertNotIn('private', path.read_text())
            saved = api.read_history(path)
            self.assertEqual(len(saved['events']), len(events))
            self.assertEqual(api.explain({}, saved['events'][:1], {a}, False)['originalLauncher'], a)
            self.assertEqual(api.explain({}, saved['events'][2:], {a}, False)['originalLauncher'], 'unknown')
            self.assertIn('shared', api.explain({}, saved['events'], {a}, True)['reason'])
            with patch.dict(api.main.__globals__, EVENT_LIMIT=3):
                self.assertEqual(api.record_events(path, [])['dropped'], len(events)-3)
            path.write_text('{"events":')
            self.assertEqual(api.read_history(path)['gaps'], 1)
            path.chmod(0o644)
            with self.assertRaises(PermissionError):
                api.read_history(path)


if __name__ == '__main__':
    unittest.main()

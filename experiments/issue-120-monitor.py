"""Deterministic monitor fixtures. No live maintenance, agent or daemon calls."""
import contextlib
import io
import json
import os
from pathlib import Path
import runpy
import signal
import socket
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

worker = Path(__file__).resolve().parents[1] / 'js/src/monitor.py'
m = runpy.run_path(str(worker))
api = SimpleNamespace(**m)
globals_ = api.main.__globals__


def process(pid=3456, parent=1, args=('codex', 'exec')):
    return dict(pid=pid, ppid=parent, state='S', start='100', name=args[0],
                cpu=0, recentCpu=0, uptime=600, _time=1, _ticks=0,
                **api.invocation(args[0], list(args)))


def task(**changes):
    return dict(dict(tool='codex', pid=3456, start='100', sessionId='12345678-1234-4234-9234-123456789abc',
                     status='completed', prompt='private'), **changes)


def snapshot(rows, sessions=(), details=False):
    def files(observed, selected):
        for row in observed.values():
            row.setdefault('peers', [])
    args = SimpleNamespace(sessions=json.dumps(sessions), host_notation=False, tool=None,
                           pid=list(rows), name=None, port=None, details=details,
                           kill_orphaned_agents=False, verbose=False, db=None)
    with patch.dict(globals_, observe_files=files, launches=lambda *_: {}, boot_id=lambda: 'boot'):
        api.inspect_rows(args, None, rows)


class Monitor(unittest.TestCase):
    def test_conflicts(self):
        for conflict in (dict(pid=9999), dict(start='88'), dict(tool='claude'),
                         dict(observedAt=1), dict(source='argv'), dict(inferred=True),
                         dict(instance='different'), dict(pid=9999, start='88', tool='claude')):
            row = process()
            row['session'] = '12345678-1234-4234-9234-123456789abc'
            self.assertNotEqual(api.classify(row, [task(**conflict)]), 'orphan')
            snapshot({3456: row}, [task(**conflict)], True)
            self.assertNotIn('prompt', row)
            self.assertNotEqual(row['health'], 'orphan')
        for record in (dict(id='12345678-1234-4234-9234-123456789abc', pid=3456, start='100', status='completed', tool='codex'),
                       dict(sessionId='12345678-1234-4234-9234-123456789abc', status='completed')):
            self.assertNotEqual(api.classify(dict(process(), session='12345678-1234-4234-9234-123456789abc'), [record]), 'orphan')
        for records in ([task(), task()], [task(), task(sessionId='12345678-1234-4234-9234-123456789abd')],
                        [task(), task(tool='claude')], [task(), task(live=True)]):
            row = process()
            snapshot({3456: row}, records, True)
            self.assertTrue(row['ambiguous'])
            self.assertNotIn('prompt', row)
            self.assertNotEqual(row['health'], 'orphan')
        for live in (True, False):
            row = process()
            snapshot({3456: row}, [task(live=live)], True)
            self.assertEqual(row['health'], 'active' if live else 'orphan')
            self.assertEqual(row['prompt'], 'private')

    def test_arguments(self):
        for args in (['codex', 'exec', '--model', 'resume', 'example'],
                     ['codex', 'exec', 'resume', '--last', 'private'],
                     ['gemini', '--resume', 'latest'], ['gemini', '--resume', '1'],
                     ['claude', '--', '--resume', 'private'],
                     ['claude', '-p', '--resume', 'private'],
                     ['opencode', 'run', '--session', '12345678-1234-4234-9234-123456789abc', '--fork'],
                     ['agent', '--resume', '12345678-1234-4234-9234-123456789abc']):
            self.assertIsNone(api.identify(args[0], args)[1], args)
        row = process(args=['claude', '--resume', '12345678-1234-4234-9234-123456789abc', '--fork-session'])
        snapshot({3456: row}, [task(tool='claude')], True)
        self.assertIsNone(row['session'])
        self.assertNotIn('prompt', row)
        self.assertNotEqual(row['health'], 'orphan')
        self.assertEqual(api.identify('codex', ['codex', '-p', 'work', 'exec', 'resume', '12345678-1234-4234-9234-123456789abc']),
                         ('codex', '12345678-1234-4234-9234-123456789abc'))

    def test_pi(self):
        for runtime in ('node', 'bun'):
            for package in ('@mariozechner', '@earendil-works'):
                script = f'/global/{package}/pi-coding-agent/dist/cli.js'
                self.assertEqual(api.identify(runtime, [runtime, script, '--session', 'abcd']), ('pi', 'abcd'))
            self.assertEqual(api.identify(runtime, [runtime, '/tmp/pi/index.js']), (None, None))
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / 'private.jsonl'
            path.write_text('{"type":"session","id":"12345678-1234-4234-9234-123456789abc"}\n{"prompt":"private"}')
            for option in ('--session', '--fork'):
                row = process(args=['pi', option, str(path)])
                snapshot({3456: row})
                self.assertEqual(row['sourceId' if option == '--fork' else 'requestedId'], '12345678-1234-4234-9234-123456789abc')
                self.assertIsNone(row['session'])
                self.assertNotIn('private', json.dumps({k:v for k,v in row.items() if not k.startswith('_')}))
            path.unlink()
            row = process(args=['pi', '--session', str(path)])
            snapshot({3456: row})
            self.assertEqual(row['storage'], 'unavailable')
        with patch.object(sys, 'argv', ['monitor', '--update', 'pi']), contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit):
                api.main()

    def test_daemon(self):
        server = process(args=['codex', 'app-server', '--remote-control', '--listen',
                               'unix://', '--analytics-default-enabled', '--managed-daemon'])
        updater = process(3457, args=['codex', 'app-server', 'daemon', 'pid-update-loop'])
        other = process(3458, args=['codex', 'app-server', '--managed-daemon'])
        rows = {r['pid']:r for r in (server, updater, other)}
        with tempfile.TemporaryDirectory() as root:
            for row, name in ((server, 'one'), (other, 'two'), (updater, 'one')):
                home = Path(root) / name
                row['_env'] = dict(CODEX_HOME=str(home))
                directory = home / 'app-server-daemon'
                directory.mkdir(parents=True, exist_ok=True)
                path = directory / ('daemon-updater.pid' if row is updater else
                                    'app-server.pid' if row is other else 'daemon.pid')
                path.write_text(json.dumps(dict(pid=row['pid'], processIdentity=dict(
                    bootId='boot', startTicks=99 if row is other else 100))))
            for pid in (50, 51):
                rows[pid] = process(pid, 12, ['codex', 'exec', '--remote', 'unix://'])
            server['peers'] = [50, 51]
            control = Path(root) / 'one/app-server-control/app-server-control.sock'
            server['_socketNames'] = {'/private/' + api.hashlib.sha256(os.fsencode(control.resolve())).hexdigest()}
            other['_socketNames'] = {'/private/unrelated.sock'}
            snapshot(rows, [task(pid=50, status='running'), task(pid=51, status='idle', sessionId='12345678-1234-4234-9234-123456789abd')])
            self.assertEqual(server['role'], 'daemon')
            self.assertEqual(server['daemonMetadata'], 'verified')
            self.assertEqual(server['activity'], 'unavailable')
            self.assertFalse(server['associations'])
            self.assertEqual(len(server['channels']), 2)
            self.assertIsNone(server['session'])
            self.assertEqual(rows[51]['activity'], 'connected-idle')
            self.assertEqual(updater['role'], 'supervisor')
            self.assertEqual(updater['daemonMetadata'], 'verified')
            self.assertNotEqual(updater['health'], 'orphan')
            self.assertNotEqual(other['instance'], server['instance'])
            self.assertEqual(server['relatedServices'], [3457])
            self.assertEqual(other['daemonMetadata'], 'stale')
            self.assertEqual(other['controlSocket'], 'not observed')
            self.assertEqual(other['activity'], 'unavailable')
            self.assertEqual(server['controlSocket'], 'observed')
            with patch.dict(globals_, read_metadata=unittest.mock.Mock(side_effect=PermissionError)):
                self.assertEqual(api.daemon_record(server, Path(root), 'boot'), 'unavailable')

    def test_multiple_servers(self):
        rows = {pid:process(pid, args=['codex', 'app-server']) for pid in (12, 13)}
        for server in rows.values():
            server['peers'] = [3456]
        rows[3456] = process()
        snapshot(rows, [task(status='running')])
        for pid in (12, 13):
            self.assertEqual(rows[pid]['activity'], 'unavailable')
            self.assertEqual(rows[pid]['channels'][0]['evidence'], 'candidate')
            self.assertFalse(rows[pid]['associations'])
        self.assertEqual(rows[3456]['role'], 'cli')

    def test_native_history(self):
        with tempfile.TemporaryDirectory() as root:
            for tool, filename in [('claude','projects/project/12345678-1234-4234-9234-123456789abc.jsonl'),
                                   ('agent','session/project/12345678-1234-4234-9234-123456789abc.lino'),
                                   ('opencode','session/project/ses_123456789abcABCDEFGHIJKLMN.json'),
                                   ('gemini','chats/session-short.jsonl'),
                                   ('qwen','chats/12345678-1234-4234-9234-123456789abc.jsonl'),
                                   ('antigravity','conversations/12345678-1234-4234-9234-123456789abc.pb'),
                                   ('agy','conversations/12345678-1234-4234-9234-123456789abc.pb'),
                                   ('codex','rollout-test-12345678-1234-1234-1234-123456789abc.jsonl')]:
                path = Path(root) / filename
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text('{"sessionId":"12345678-1234-4234-9234-123456789abc"}\n{"prompt":"private"}')
                if tool == 'codex':
                    path.write_text(json.dumps(dict(type='session_meta', payload=dict(
                        id='12345678-1234-1234-1234-123456789abc', session_id='12345678-1234-1234-1234-123456789abc'))))
                os.utime(path, (1,1))
                row = process(args=[tool])
                row['_files'] = {path}
                snapshot({3456:row})
                self.assertIsNone(row['session'])
                self.assertEqual(row['activity'], 'historical', tool)
                self.assertNotEqual(row['health'], 'active')
                self.assertNotIn('private', str(row['associations']))
                self.assertEqual(row['associations'][0]['observedAt'], 1)

    @unittest.skipUnless(sys.platform == 'linux', 'Linux socket diagnostics')
    def test_socket_pair(self):
        # Use kernel-assigned socket identities, with no application traffic.
        left, right = socket.socketpair()
        with left, right:
            try:
                links = api.unix_sockets()
            except OSError:
                self.skipTest('socket diagnostics unavailable on this kernel')
            self.assertEqual(links[os.fstat(left.fileno()).st_ino][0],
                             os.fstat(right.fileno()).st_ino)

    @unittest.skipUnless(sys.platform == 'linux', 'Linux peer ownership')
    def test_live_peers(self):
        try:
            api.unix_sockets()
        except OSError:
            self.skipTest('socket diagnostics unavailable on this kernel')
        with tempfile.TemporaryDirectory() as root, contextlib.ExitStack() as stack:
            home = Path(root)
            path = home / 'app-server-control/app-server-control.sock'
            path.parent.mkdir()
            import shutil
            binary = shutil.copy2(sys.executable, home / 'codex')
            def spawn(args, *files):
                child = stack.enter_context(subprocess.Popen(
                    ['codex', '-c', 'import sys; sys.stdin.read()', *args],
                    env=dict(os.environ, CODEX_HOME=root), executable=binary,
                    stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    pass_fds=[f.fileno() for f in files]))
                return child.pid
            with socket.socket(socket.AF_UNIX) as listener, socket.socket(socket.AF_UNIX) as client:
                listener.bind(str(path))
                listener.listen()
                client.connect(str(path))
                with listener.accept()[0] as accepted:
                    server = spawn(['app-server', '--listen', 'unix://', '--managed-daemon'], listener, accepted)
                    peer = spawn(['exec', '--remote', 'unix://'], client)
            record = task(pid=peer, start=api.current_start(peer), status='running')
            result = subprocess.check_output([sys.executable, '-I', str(worker), '--tool', 'codex',
                '--pid', str(server), '--sessions', json.dumps([record]), '--json'], text=True)
            self.assertNotIn(root, result)
            self.assertNotIn('private', result)
            row, = json.loads(result)
            self.assertEqual(row['controlSocket'], 'observed')
            self.assertEqual(row['peers'], [peer])
            self.assertEqual(row['activity'], 'active')
            self.assertEqual(row['associations'][0]['peerPid'], peer)

    def test_mac_peers(self):
        rows = {12: process(12), 13:process(13)}
        output = (b'p12\0\nf1\0tunix\0D0x123\0n->0x456\0\n'
                  b'p13\0\nf2\0tunix\0D0x456\0n->0x123\0\n')
        with patch.object(sys, 'platform', 'darwin'), patch.dict(api.observe_files.__globals__, current_start=lambda _: '100'), \
                patch.object(subprocess, 'run', return_value=SimpleNamespace(stdout=output, returncode=0)):
            api.observe_files(rows, set(rows))
            self.assertEqual(rows[12]['peers'], [13])
            self.assertEqual(rows[13]['peers'], [12])

    def test_idle(self):
        args = SimpleNamespace(kill_idle=1, min_age=60, max_cpu=0.1, apply=False)
        for role in ('daemon', 'supervisor', 'server', 'client', 'cli'):
            row = dict(process(), role=role, health='unknown', peers=[7] if role == 'server' else [])
            api.idle_actions(args, [row], {3456:row}, set())
            self.assertEqual(row['action'], 'protected')
            self.assertTrue(row['reason'])
        for record in (None, dict(sessionId='alias', pid=3456, start='100', status='completed')):
            agent = dict(process(), session='alias', health='unknown')
            if record:
                snapshot({3456:agent}, [record])
            api.idle_actions(args, [agent], {3456:agent}, set())
            self.assertEqual(agent['action'], 'protected')
        leaf = dict(process(args=['sleep']), health='unknown', role='process')
        api.idle_actions(args, [leaf], {3456:leaf}, set())
        self.assertEqual(leaf['action'], 'would signal')
        for change in (dict(peers=[7]), dict(unavailable='denied'), dict(health='active'), dict(hostBoot='new'),
                       dict(start='101'), dict(_ticks=1), dict(unresolvedSockets=True)):
            fresh = {3456:dict(leaf, **change)}
            with patch.dict(globals_, processes=lambda:fresh), patch.object(os, 'pidfd_open', create=True, return_value=55), \
                    patch.object(signal, 'pidfd_send_signal', create=True) as send, patch.object(os,'close'):
                self.assertFalse(api.signal_tree(leaf, [leaf], 15, lambda _:None, idle=True))
                send.assert_not_called()

    def test_task_recheck(self):
        row = process()
        snapshot({3456: row}, [task()])
        self.assertEqual(row['health'], 'orphan')
        fresh = {3456:process()}
        def refresh(observed):
            snapshot(observed, [task(status='running')])
        with patch.dict(globals_, processes=lambda:fresh), patch.object(os, 'pidfd_open', create=True, return_value=55), \
                patch.object(signal, 'pidfd_send_signal', create=True) as send, patch.object(os,'close'):
            self.assertFalse(api.signal_tree(row, [row], 15, refresh))
            self.assertEqual(fresh[3456]['health'], 'active')
            send.assert_not_called()

    def test_mac(self):
        lines = ('12 1 0.1 0.2 01:05 0:01.20 S ttys002 /bin/codex\n'
                 '13 12 0.1 0.2 00:06 0:00.20 S ?? /bin/claude\n')
        namespace = api.process_table.__globals__
        with patch.object(sys, 'platform', 'darwin'), patch.object(subprocess, 'check_output', return_value=lines), \
                patch.dict(namespace, current_start=lambda pid, **_: 'macos:123.000001' if pid == 12 else None,
                           mac_args=lambda pid: (['codex','exec'], [])):
            rows = api.processes()
            self.assertIsNone(rows[13]['start'])
            self.assertIn('denied', rows[13]['unavailable'])
            self.assertEqual(rows[12]['uptime'], 65)
            old = dict(rows[12], _time=rows[12]['_time']-1, _ticks=1)
            api.measure(rows, {12:dict(old,start='macos:123.000000')})
            self.assertNotIn('recentCpu', rows[12])
            api.measure(rows, {12:old})
            self.assertAlmostEqual(rows[12]['recentCpu'], 20)
            rows[13].update(start='macos:124.000000')
            history = {}
            api.trace([rows[13]], rows, history)
            rows[13]['ppid'] = 1
            api.trace([rows[13]], rows, history)
            self.assertEqual(rows[13]['firstAncestors'][0]['pid'],12)
            with patch.object(subprocess, 'run', side_effect=PermissionError):
                api.observe_files(rows, {12})
                self.assertIn('unavailable',rows[12])
            with patch.object(sys, 'argv', ['monitor','--kill-idle','1','--pid','12']), contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit):
                    api.main()


if __name__ == '__main__':
    unittest.main()

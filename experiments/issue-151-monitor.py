"""Reproduce a user-scoped login boundary and exercise targeted Linux signals."""
import contextlib
import io
import json
import os
from pathlib import Path
import runpy
import signal
import subprocess
import sys
import unittest
from unittest.mock import patch

worker = Path(__file__).resolve().parents[1] / 'js/src/monitor.py'
api = runpy.run_path(str(worker))
ns = api['main'].__globals__


def fixture():
    rows = api['ProcessTable']()
    for pid, parent, name in [(42, 1007, 'bash'), (43, 42, 'opencode'), (44, 42, 'opencode')]:
        rows[pid] = dict(pid=pid, ppid=parent, name=name, state='S', tty='tty1',
                         start=str(pid), cpu=0.1, mem=1.0, uptime=80, _ticks=1, _time=1,
                         _image=Path('/bin') / name, **api['invocation'](name, [name]))
    rows.counts['enumerated'] = len(rows)
    return rows


def sockets(rows, selected):
    for pid in selected:
        rows[pid].update(peers=[44] if pid == 43 else [], listening=False)


def run(*args, processes=fixture, parent_error=None):
    with patch.dict(ns, processes=processes, observe_files=sockets,
                    launches=lambda *_: {}, boot_id=lambda: 'boot'), \
            patch.object(sys, 'argv', ['monitor-agent', *args]), \
            patch.object(os, 'kill', side_effect=parent_error) as probe, \
            contextlib.redirect_stdout(io.StringIO()) as out:
        api['main']()
        for call in probe.call_args_list:
            assert call.args == (1007, 0), call
    return out.getvalue()


class Monitor(unittest.TestCase):
    def test_boundary(self):
        for error, state in [(None, 'outside enumeration'), (PermissionError, 'outside enumeration'),
                             (ProcessLookupError, 'missing or vanished'), (OSError, 'identity unavailable')]:
            result = json.loads(run('--tool', 'opencode', '--forest', '--json', parent_error=error))
            shell = result['nodes'][0]
            self.assertEqual(shell['parentState'], state)
            self.assertIsNone(shell['parent'])
        text = run('--tool', 'opencode', '--tree', '--human', '--width', '120')
        self.assertIn('[1007] outside enumeration', text)
        self.assertIn('tty1', text)

    def test_views(self):
        row, = json.loads(run('--pid', '43', '--tree', '--json'))
        self.assertEqual(row['ancestors'][0]['tty'], 'tty1')
        self.assertEqual(row['tty'], 'tty1')
        self.assertNotIn('action', row)
        with contextlib.redirect_stderr(io.StringIO()) as err:
            run('--pid', '43', '--verbose', '--json')
        self.assertIn('tty=tty1', err.getvalue())


    @unittest.skipUnless(sys.platform == 'linux', 'Linux maintenance only')
    def test_explicit_signals(self):
        selectors = ['--tool', 'opencode', '--tty', 'tty1', '--role', 'cli',
                     '--match', 'transport=connected', '--match', 'peers.0=44',
                     '--match', 'binding.mode=fresh', '--match', 'listening=false',
                     '--match', 'cpu=0.1', '--match', 'maintenance.eligible=false']
        with patch.object(os, 'pidfd_open', create=True, return_value=101) as pin, \
                patch.object(signal, 'pidfd_send_signal', create=True) as send, patch.object(os, 'close') as close:
            viewed, = json.loads(run(*selectors, '--json'))
            self.assertNotIn('action', viewed)
            self.assertFalse(viewed['maintenance']['eligible'])
            for flags in [selectors + ['--kill'], ['--kill-pid', '43']]:
                row, = json.loads(run(*flags, '--json'))
                self.assertEqual((row['pid'], row['action']), (43, 'would signal'))
            sid = 'ses_123456789abcABCDEFGHIJKLMN'
            records = json.dumps([dict(pid=43, start='43', tool='opencode', sessionId=sid, status='active')])
            row, = json.loads(run('--kill', '--sessions', records, '--session', sid, '--json'))
            self.assertEqual((row['pid'], row['health'], row['action']), (43, 'active', 'would signal'))
            pin.assert_not_called()
            send.assert_not_called()
            row, = json.loads(run(*selectors, '--kill', '--apply', '--json', '--signal', 'SIGINT'))
            self.assertEqual(row['action'], [43])
            pin.assert_called_once_with(43)
            send.assert_called_once_with(101, signal.SIGINT)
            close.assert_called_once_with(101)
            send.reset_mock()
            # An ordinary non-agent listed in the forest can be selected too.
            row, = json.loads(run('--kill-pid', '42', '--role', 'executor', '--apply', '--json'))
            self.assertEqual(row['action'], [42])
            send.assert_called_once_with(101, signal.SIGTERM)

    @unittest.skipUnless(sys.platform == 'linux', 'Linux maintenance only')
    def test_refusals(self):
        with patch.object(os, 'pidfd_open', create=True, return_value=101), \
                patch.object(signal, 'pidfd_send_signal', create=True) as send, patch.object(os, 'close'):
            for flags in [['--kill'], ['--kill-pid', '-1'], ['--kill-pid', '1'],
                          ['--kill-pid', '43', '--kill-pid', '44'], ['--pid', '43', '--kill'],
                          ['--tty', 'tty1'], ['--tty', 'tty1', '--kill'],
                          ['--kill-pid', '43', '--tool', 'claude'],
                          ['--kill-pid', '43', '--name', 'bash', '--tool', 'opencode'],
                          ['--kill-pid', '43', '--protect-pid', '42'],
                          ['--kill-pid', '43', '--kill-idle', '1'],
                          ['--kill-pid', '43', '--forest'], ['--kill-pid', '43', '--watch', '1'],
                          ['--kill', '--match', '_image=x'], ['--kill', '--match', 'bad']]:
                with self.subTest(flags=flags), contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                    run(*flags, '--apply')
            for update in [dict(start='90'), dict(start=None), dict(tty='tty3'), dict(ppid=1), dict(_image=None),
                           dict(cpu=0.2), dict(role='server'), dict(state='Z')]:
                fresh = fixture()
                fresh[43].update(update)
                samples = iter([fixture(), fresh])
                with self.subTest(update=update), contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                    run('--kill-pid', '43', '--match', 'cpu=0.1', '--apply', processes=lambda: next(samples))
            fresh = fixture()
            fresh[44]['cpu'] = 0.3
            samples = iter([fresh, fixture()])
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                run('--kill', '--tool', 'opencode', '--match', 'cpu=0.1', '--apply', processes=lambda: next(samples))
            send.assert_not_called()

    def test_terminal_columns(self):
        for platform, age, tty in [('linux', '60', 'tty1'), ('linux', '60', '?'),
                                   ('darwin', '01:00 0:00.01', 'ttys002'), ('darwin', '01:00 0:00.01', '??')]:
            line = f'43 42 0 0 {age} S {tty} Tool Helper\n'
            with patch.object(sys, 'platform', platform), patch.object(subprocess, 'check_output', return_value=line), \
                    patch.dict(ns, current_start=lambda *a, **kw: None), patch.object(Path, 'exists', return_value=True):
                row = api['process_table'](api['invocation'])[43]
                self.assertEqual(row['name'], 'Tool Helper')
                self.assertEqual(row['tty'], None if tty.startswith('?') else tty)


def live(command):
    """Only the test's own disposable child is eligible for the live signal."""
    import fcntl
    import pty
    import socket
    import termios
    with contextlib.ExitStack() as stack:
        master, slave = pty.openpty()
        stack.callback(os.close, master)
        stack.callback(os.close, slave)
        tty = os.ttyname(slave).removeprefix('/dev/')
        server, client = socket.socketpair()
        stack.enter_context(server)
        stack.enter_context(client)

        def terminal():
            os.setsid()
            fcntl.ioctl(0, termios.TIOCSCTTY, 0)

        child = subprocess.Popen(['sleep', '30'], stdin=slave, pass_fds=(client.fileno(),), preexec_fn=terminal)
        stack.callback(child.wait)
        stack.callback(child.kill)
        client.close()
        args = [*command, '--kill-pid', str(child.pid), '--name', 'sleep', '--tty', tty, '--json']
        row, = json.loads(subprocess.check_output(args))
        assert row['tty'] == tty and row['action'] == 'would signal' and child.poll() is None, row
        row, = json.loads(subprocess.check_output([*args, '--match', 'start=' + row['start'], '--apply']))
        assert row['action'] == [child.pid] and child.wait() == -signal.SIGTERM
        assert server.recv(1) == b''
        print('Controlling tty, preview and pinned SIGTERM passed')


if __name__ == '__main__':
    if '--live' in sys.argv:
        live(sys.argv[2:])
        sys.exit()
    if '--preview' in sys.argv:
        print(run('--tool', 'opencode', '--tree', '--human', '--width', '120'), end='')
    else:
        unittest.main()

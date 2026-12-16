"""Bounded smoke check. Only signal the two sleep fixtures started here."""
import json
import signal
import subprocess

for command in (['node', 'js/bin/monitor-agent.mjs'], ['rust/target/debug/monitor-agent']):
    with subprocess.Popen(['sleep', '12']) as keep, subprocess.Popen(['sleep', '12']) as idle:
        try:
            flags = [*command, '--pid', str(keep.pid), '--pid', str(idle.pid),
                     '--name', 'sleep', '--sample', '0.1', '--min-age', '0',
                     '--protect-pid', str(keep.pid), '--kill-idle', '1', '--json']
            frames = subprocess.check_output(flags + ['--watch', '0.1', '--count', '2',
                                                      '--sources']).splitlines()
            assert len(frames) == 2
            for index, frame in enumerate(frames):
                report = json.loads(frame)
                assert report[0]['source'] and report[0]['observed'] == 2
                leaves = {r['pid']: r for r in report if not r.get('source')}
                assert leaves[keep.pid]['action'] == 'protected'
                assert leaves[idle.pid]['action'] == 'would signal'
                assert leaves[idle.pid]['new'] == (index == 0)
            assert idle.poll() is None
            result = json.loads(subprocess.check_output(flags + ['--apply']))
            assert any(row.get('action') == [idle.pid] for row in result)
            assert idle.wait() == -signal.SIGTERM and keep.poll() is None
            print(command[-1], 'watch, preview, PID protection and leaf SIGTERM passed')
        finally:
            keep.terminate()
            idle.terminate()

"""Optional offline startup audit. Emit counts only. Never send signals or model requests."""
import os
from pathlib import Path
import pty
import runpy
import shutil
import subprocess
import tempfile
import time
import sys

m = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'js/src/monitor.py'))


def descendants(rows, pid):
    return [r for r in rows.values() if any(a['pid'] == pid for a in m['ancestors'](r, rows))]


def observe(tool, executable, mode):
    with tempfile.TemporaryDirectory() as home:
        env = dict(PATH=os.environ['PATH'], HOME=home, TERM='xterm', NO_COLOR='1',
                   DISABLE_AUTOUPDATER='1', DO_NOT_TRACK='1', CI='1')
        command = [executable, '--version']
        if mode == 'shell':
            command = ['sh', '-c', '"$@" ; exit $?', 'sh', *command]
        if mode == 'screen':
            env['SCREENDIR'] = home
            command = ['screen', '-D', '-m', *command]
        master, slave = pty.openpty()
        try:
            out = slave if mode == 'pty' else subprocess.DEVNULL
            with subprocess.Popen(command, cwd=home, env=env, stdin=subprocess.DEVNULL,
                                  stdout=out, stderr=out, start_new_session=True) as child:
                hits = misses = warnings = ambiguous = 0
                for delay in (0.008, 0.025, 0.08):
                    time.sleep(delay)
                    if child.poll() is not None:
                        break
                    rows = m['processes']()
                    branch = descendants(rows, child.pid)
                    if not branch or child.poll() is not None:
                        continue
                    sample_hits = 0
                    for r in branch:
                        if r['tool'] != tool:
                            continue
                        if r['start'] != m['current_start'](r['pid']):
                            continue
                        parent = subprocess.run(['ps','-p',str(r['pid']),'-o','ppid='],
                                                text=True, capture_output=True).stdout.strip()
                        if parent != str(r['ppid']):
                            continue
                        if mode == 'screen' and (not r['tty'] or not r['foreground']):
                            continue
                        hits += 1
                        sample_hits += 1
                        ambiguous += int(m['identity_unknown'](r))
                        warnings += int(bool(r.get('unavailable')))
                    if not sample_hits and child.poll() is None:
                        misses += 1
                code = child.wait()
                print(tool, mode, 'exit', code, 'verified samples', hits-ambiguous,
                      'misses', misses, 'ambiguous', ambiguous, 'warnings', warnings, flush=True)
        finally:
            os.close(slave)
            os.close(master)


for tool in sorted(m['TOOLS'].intersection(sys.argv[1:]) if sys.argv[1:] else m['TOOLS']):
    path = shutil.which(tool)
    if path:
        for mode in ('direct','shell','pty','screen'):
            if mode == 'screen' and not shutil.which('screen'):
                continue
            observe(tool, path, mode)
    else:
        print(tool, 'unavailable')

"""Offline real Codex RPC smoke test. Report aggregates, never provider IDs."""
import json
import os
from pathlib import Path
import runpy
import subprocess
import tempfile

api = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'js/src/monitor.py'))


def send(child, method, params, index=None):
    data = dict(method=method, params=params)
    if index is not None:
        data['id'] = index
    print(json.dumps(data), file=child.stdin, flush=True)
    if index is not None:
        for line in child.stdout:
            result = json.loads(line)
            if result.get('id') == index:
                return result.get('result', {})
        raise RuntimeError('unexpected EOF')


with tempfile.TemporaryDirectory() as home:
    env = dict(HOME=home, CODEX_HOME=home, PATH=os.environ['PATH'], DO_NOT_TRACK='1')
    # Exercise a controlled turn against a deliberately unavailable loopback provider.
    Path(home, 'config.toml').write_text('''model_provider = "audit"
model = "audit-model"
[model_providers.audit]
name = "Offline"
base_url = "http://127.0.0.1:0/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
''')
    with subprocess.Popen(['codex', 'app-server'], cwd=home, env=env, text=True,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
        send(child, 'initialize', dict(clientInfo=dict(name='monitor_audit',version='1')), 1)
        send(child, 'initialized', {})
        thread = send(child, 'thread/start', dict(cwd=home, sandbox='read-only', approvalPolicy='never'), 2)
        tid = thread.get('thread', {}).get('id')
        print('RPC full thread ID', bool(api['full_id']('codex', tid)), flush=True)
        turn = send(child, 'turn/start', dict(threadId=tid, input=[dict(type='text',text='test')]), 3)
        turn_id = turn.get('turn', {}).get('id')
        print('RPC full turn ID', bool(api['full_id']('codex', turn_id)), flush=True)
        journal = str(Path(home) / 'audit.json')
        for flag in ['--record','--history']:
            command = ['python3','-I',str(Path(__file__).resolve().parents[1] / 'js/src/monitor.py'),
                       '--json','--pid',str(child.pid),'--store','codex='+home,flag,journal]
            result = json.loads(subprocess.check_output(command,env=env))
            rows = [r for r in result['nodes'] if r['tool'] == 'codex']
            print(flag, 'rows',len(rows),'unknown',sum(not r.get('session') for r in rows),
                  'confirmed threads',sum(bool(tid and r.get('threadId') == tid) for r in rows),
                  'stored threads',sum(bool(tid and r.get('threadId') == tid) for r in result['inventory'][0]['items']),
                  'matching turns',sum(bool(turn_id and r.get('turnId') == turn_id) for r in result['inventory'][0]['items']),
                  'store warnings',len(result['inventory'][0]['warnings']),flush=True)
            if flag == '--record' and turn_id:
                send(child, 'turn/interrupt', dict(threadId=tid, turnId=turn_id), 4)
        if tid:
            resumed = send(child, 'thread/resume', dict(threadId=tid), 5).get('thread', {})
            fork = send(child, 'thread/fork', dict(threadId=tid), 6).get('thread', {})
            print('resume same thread', resumed.get('id') == tid,
                  'fork distinct thread', bool(fork.get('id') and fork['id'] != tid), flush=True)
        child.stdin.close()
        for line in child.stdout:
            pass

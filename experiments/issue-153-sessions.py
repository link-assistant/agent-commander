"""Compare native setup replies with isolated local stores. No prompts or signals."""
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace

api = SimpleNamespace(**runpy.run_path(str(Path(__file__).resolve().parents[1] / 'js/src/monitor.py')))


def request(child, tool, index, mode, **params):
    frame = dict(jsonrpc='2.0', id=index, method=mode, params=params)
    if tool == 'pi':
        frame = dict(type=mode, id=str(index), **params)
    if tool == 'claude':
        frame = dict(type='control_request', request_id=str(index), request=dict(subtype=mode))
    print(json.dumps(frame), file=child.stdin, flush=True)
    for line in child.stdout:
        try:
            reply = json.loads(line)
        except ValueError:
            continue
        if tool == 'claude':
            response = reply.get('response', {})
            if response.get('request_id') == str(index):
                print(tool, 'initialize success', response.get('subtype') == 'success', flush=True)
                return response.get('response')
            continue
        if reply.get('id') == frame['id']:
            if 'error' in reply or reply.get('success') is False:
                print(tool, mode, 'rejected', flush=True)
                return None
            return reply.get('result', reply.get('data', {}))
    return None


def observe(tool, home):
    env = dict(PATH=os.environ['PATH'], HOME=home, CI='1', DO_NOT_TRACK='1', PI_OFFLINE='1',
               OPENCODE_DISABLE_AUTOUPDATE='1', OPENCODE_DISABLE_MODELS_FETCH='1')
    args = ['--mode','rpc'] if tool == 'pi' else ['--acp'] if tool in ('gemini','qwen') else ['acp']
    if tool == 'claude':
        env.update(DISABLE_AUTOUPDATER='1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1',
                   ANTHROPIC_BASE_URL='http://127.0.0.1:1')
        args = ['-p','--input-format','stream-json','--output-format','stream-json','--verbose']
    with subprocess.Popen([shutil.which(tool), *args], cwd=home, env=env, text=True, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
        try:
            if tool == 'claude':
                reply = request(child, tool, 1, 'initialize')
            elif tool == 'pi':
                reply = request(child, tool, 1, 'get_state')
            else:
                hello = request(child, tool, 1, 'initialize', protocolVersion=1, clientCapabilities={})
                if not hello or hello.get('protocolVersion') != 1:
                    print(tool, 'no handshake', flush=True)
                    return
                reply = request(child, tool, 2, 'session/new', cwd=home, mcpServers=[])
            sid = (reply or {}).get('sessionId')
            print(tool, 'handshake', 'valid session', api.full_id(tool, sid), flush=True)
            rows = api.processes()
            observed = [r for r in rows.values() if api.canonical(r['tool']) == api.canonical(tool) and
                        any(a['pid'] == child.pid for a in api.ancestors(r, rows))]
            print(tool, 'candidate rows', len(observed), 'verified', sum(not api.identity_unknown(r) for r in observed), flush=True)
            path = api.store_path(api.canonical(tool), env)
            options = SimpleNamespace(store=[(tool,path)], search='', limit=128, offset=0, status_port=None, verbose=False)
            store, = api.inventory(options, {}, {'coverage': {'complete':True}})
            print(tool, 'store exists', path.exists(), 'warnings', len(store['warnings']), 'records', store['total'],
                  'matches', sum(bool(sid and sid == i.get('sessionId')) for i in store['items']), flush=True)
        finally:
            child.stdin.close()
            for _ in child.stdout:
                pass


for provider in sys.argv[1:]:
    if shutil.which(provider):
        with tempfile.TemporaryDirectory() as directory:
            observe(provider, directory)
    else:
        print(provider, 'unavailable')

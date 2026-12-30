"""Exercise real file writers with a synthetic loopback-only model error."""
import http.server
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile
import threading
from types import SimpleNamespace

api = SimpleNamespace(**runpy.run_path(str(Path(__file__).resolve().parents[1] / 'js/src/monitor.py')))


class Reject(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        self.server.calls += 1
        self.rfile.read(min(1048576, int(self.headers.get('Content-Length', 0))))
        self.send_response(400)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(b'{"error":{"message":"audit","type":"invalid_request_error","code":400}}')


def probe(tool, home, server):
    base = f'http://127.0.0.1:{server.server_port}'
    env = dict(PATH=os.environ['PATH'], HOME=home, CI='1', DO_NOT_TRACK='1',
               HTTPS_PROXY=base, HTTP_PROXY=base, NO_PROXY='127.0.0.1',
               DISABLE_AUTOUPDATER='1', PI_OFFLINE='1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1')
    args = ['-p','test','--output-format','json']
    if tool == 'pi':
        config = Path(home) / '.pi/agent'
        config.mkdir(parents=True)
        model = dict(baseUrl=base+'/v1', api='openai-completions', apiKey='dummy', models=[dict(id='audit')])
        (config / 'models.json').write_text(json.dumps(dict(providers=dict(audit=model))))
        args = ['--provider','audit','--model','audit','--no-tools','--mode','json','-p','test']
    elif tool == 'claude':
        env.update(ANTHROPIC_BASE_URL=base, ANTHROPIC_API_KEY='dummy')
    elif tool == 'qwen':
        env.update(OPENAI_BASE_URL=base+'/v1', OPENAI_API_KEY='dummy', OPENAI_MODEL='audit')
    elif tool == 'gemini':
        config = Path(home) / '.gemini'
        config.mkdir()
        (config / 'settings.json').write_text(json.dumps({'security':{'auth':{'selectedType':'gemini-api-key'}}}))
        env.update(GEMINI_CLI_TRUST_WORKSPACE='true', GOOGLE_GEMINI_BASE_URL=base, GEMINI_API_KEY='dummy')
    else:
        raise ValueError('unsupported tool')
    server.calls = 0
    workspace = Path(home) / 'workspace'
    workspace.mkdir()
    proc = subprocess.run([shutil.which(tool), *args], cwd=workspace, env=env, text=True, capture_output=True)
    ids = set()
    for line in [proc.stdout, *proc.stdout.splitlines()]:
        try:
            result = json.loads(line)
        except ValueError:
            continue
        if isinstance(result, dict):
            sid = result.get('session_id') or result.get('sessionId')
            if result.get('type') == 'session':
                sid = result.get('id')
            if api.full_id(tool, sid):
                ids.add(sid)
    path = api.store_path(tool, env)
    options = SimpleNamespace(store=[(tool,path)], search='', limit=128, offset=0, status_port=None, verbose=False)
    store, = api.inventory(options, {}, {'coverage': {'complete':True}})
    print(tool, 'exit', proc.returncode, 'loopback calls', server.calls, 'full IDs', len(ids),
          'records', store['total'], 'matches', sum(i.get('sessionId') in ids for i in store['items']),
          'warnings', len(store['warnings']), 'recorded', [i['recordedStatus'] for i in store['items']], flush=True)


with http.server.HTTPServer(('127.0.0.1',0), Reject) as server:
    worker = threading.Thread(target=server.serve_forever)
    worker.start()
    try:
        for tool in sys.argv[1:]:
            with tempfile.TemporaryDirectory() as home:
                probe(tool, home, server)
    finally:
        server.shutdown()
        worker.join()

"""Exercise real OpenCode, Codex and Claude CLIs with synthetic loopback replies."""
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading

ROOT = Path(__file__).resolve().parents[1]
JS = ['node', ROOT / 'js/bin/conversation-agent.mjs']
RUST = [ROOT / 'rust/target/debug/conversation-agent']
REQUESTS = []


class Provider(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send_events(self, *events):
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        for event in events:
            if 'type' in event:
                self.wfile.write(f"event: {event['type']}\n".encode())
            self.wfile.write(f"data: {json.dumps(event)}\n\n".encode())

    def do_POST(self):
        path = self.path.split('?')[0]
        body = self.rfile.read(int(self.headers['Content-Length']))
        REQUESTS.append((path, body))
        if path.endswith('/chat/completions'):
            def chunk(text, finish=None):
                return dict(id='chatcmpl-test', object='chat.completion.chunk', created=1,
                            model='local', choices=[dict(index=0, finish_reason=finish,
                            delta=dict(role='assistant', content=text))])
            self.send_events(chunk('OPENCODE_REPLY_95'), chunk('', 'stop'))
            self.wfile.write(b'data: [DONE]\n\n')
        elif path.endswith('/responses'):
            message = dict(id='msg_test', role='assistant', type='message', status='completed',
                           content=[dict(type='output_text', text='CODEX_REPLY_95', annotations=[])])
            self.send_events(
                dict(type='response.created', response=dict(id='resp_test')),
                dict(type='response.output_item.done', output_index=0, item=message),
                dict(type='response.completed', response=dict(id='resp_test', output=[message],
                     usage=dict(input_tokens=2, output_tokens=3, total_tokens=5))))
        elif path.endswith('/messages'):
            self.send_events(
                dict(type='message_start', message=dict(id='msg_test', type='message',
                     role='assistant', model='claude-sonnet-4-6', content=[],
                     stop_reason=None, stop_sequence=None, usage=dict(input_tokens=2, output_tokens=0))),
                dict(type='content_block_start', index=0, content_block=dict(type='text', text='')),
                dict(type='content_block_delta', index=0, delta=dict(type='text_delta', text='CLAUDE_REPLY_95')),
                dict(type='content_block_stop', index=0),
                dict(type='message_delta', delta=dict(stop_reason='end_turn', stop_sequence=None),
                     usage=dict(output_tokens=3)),
                dict(type='message_stop'))
        else:
            self.send_error(404)


def check(home, base):
    codex = home / 'codex-home'
    codex.mkdir()
    (codex / 'config.toml').write_text(f"""
model_provider = "loopback"
[model_providers.loopback]
name = "loopback"
base_url = "{base}/v1"
wire_api = "responses"
env_key = "LOCAL_TEST_TOKEN"
""")
    config = dict(model='loopback/local', small_model='loopback/local', enabled_providers=['loopback'],
                  provider=dict(loopback=dict(npm='@ai-sdk/openai-compatible', name='loopback',
                                options=dict(baseURL=f'{base}/v1', apiKey='test'),
                                models=dict(local=dict(name='local')))))
    env = dict(PATH=os.environ['PATH'], HOME=str(home), CODEX_HOME=str(codex), LOCAL_TEST_TOKEN='test',
               ANTHROPIC_BASE_URL=base, ANTHROPIC_AUTH_TOKEN='test', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1',
               DISABLE_AUTOUPDATER='1', OPENCODE_CONFIG_CONTENT=json.dumps(config),
               OPENCODE_DISABLE_MODELS_FETCH='true', OPENCODE_DISABLE_AUTOUPDATE='true',
               HTTP_PROXY='http://127.0.0.1:1', HTTPS_PROXY='http://127.0.0.1:1', NO_PROXY='localhost,127.0.0.1')

    def run(*cmd, prompt=''):
        result = subprocess.run(cmd, env=env, cwd=home, input=prompt, text=True, capture_output=True)
        if result.returncode:
            print(result.stderr[-1200:], result.stdout[-800:])
            print('Requests', [path for path, _ in REQUESTS])
            result.check_returncode()
        return result.stdout

    oc = [os.environ.get('OPENCODE_BIN', 'opencode'), '--standalone']
    raw = run(*oc, 'run', '--format', 'json', '--model', 'loopback/local', prompt='INITIAL_QUESTION_95')
    events = [json.loads(line) for line in raw.splitlines() if line.strip()]
    sid = next(e['sessionID'] for e in events if 'sessionID' in e)
    (home / 'session.json').write_text(run(*oc, 'session', 'export', sid))
    run(*JS, 'export', 'opencode', 'session.json', 'first.lino')
    print('OpenCode session exported', flush=True)
    run(*RUST, 'resume', 'first.lino', 'second.yaml', '--tool', 'codex', '--model', 'gpt-5.4',
        '--prompt', 'SECOND_QUESTION_95')
    print('Codex continued', flush=True)
    run(*JS, 'resume', 'second.yaml', 'third.xml', '--tool', 'claude', '--model', 'sonnet',
        '--prompt', 'THIRD_QUESTION_95')
    print('Claude continued', flush=True)
    marks = ['INITIAL_QUESTION_95', 'OPENCODE_REPLY_95', 'SECOND_QUESTION_95',
             'CODEX_REPLY_95', 'THIRD_QUESTION_95', 'CLAUDE_REPLY_95']
    for endpoint, count in [('/responses', 3), ('/messages', 5)]:
        assert any(p.endswith(endpoint) and all(t.encode() in body for t in marks[:count])
                   for p, body in REQUESTS), endpoint
    replay = run(*RUST, 'replay', 'third.xml')
    messages = [json.loads(line) for line in replay.splitlines()]
    assert [m['role'] for m in messages] == ['user', 'assistant'] * 3
    assert [m['content'][0]['text'] for m in messages] == marks
    info = json.loads(run(*JS, 'inspect', 'third.xml'))
    assert info['root']['id'] == sid and len(info['sessions']) == 2 and all(info['sessions'])
    print('Verified both request bodies, all six messages and three native session IDs')
    db = home / '.local/share/opencode/opencode.db'
    stores = [db, codex / 'sessions', home / '.claude/projects']
    args = []
    for tool, store in zip(['opencode', 'codex', 'claude'], stores):
        args.extend(['--source', f'{tool}={store}'])
    receipt = json.loads(run(*JS, 'backup', 'vault', '--mode', 'both', *args))
    run(*RUST, 'restore', 'vault', 'restored', '--snapshot', receipt['snapshot'])
    session_ids = [sid, *info['sessions']]
    for index, tool in enumerate(['opencode', 'codex', 'claude']):
        graphs = (home / 'restored/graphs' / f'{index}-{tool}').rglob('0.lino')
        for graph in graphs:
            info = json.loads(run(*JS, 'inspect', graph))
            if info['root']['id'] == session_ids[index] and info['messages']:
                history = run(*JS, 'replay', graph)
                assert all(t in history for t in marks[2*index:2*index+2]), tool
                break
        else:
            raise AssertionError(tool)
    print('Replayed all three native stores after restore')


with tempfile.TemporaryDirectory() as work, HTTPServer(('127.0.0.1', 0), Provider) as server:
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    try:
        check(Path(work), f'http://127.0.0.1:{server.server_port}')
    finally:
        server.shutdown()
        thread.join()

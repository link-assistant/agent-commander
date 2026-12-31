"""Exercise start-agent with a real OpenCode read, optional reasoning and a local model stub."""
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading

ROOT = Path(__file__).resolve().parents[1]


class Provider(BaseHTTPRequestHandler):
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        results = [m for m in request['messages'] if m['role'] == 'tool']
        if results:
            delta, finish = dict(content='Read the file.'), 'stop'
        else:
            call = dict(index=0, type='function', id='call_read',
                        function=dict(name='read', arguments=json.dumps(dict(path='example.txt'))))
            delta, finish = dict(tool_calls=[call]), 'tool_calls'
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        thought = 'Checked.' if results else 'Inspect.'
        start = dict(role='assistant', reasoning_content=thought)
        for change, reason in [(start, None), (delta, None), ({}, finish)]:
            chunk = dict(id='chatcmpl-test', object='chat.completion.chunk', created=1,
                         model='local', choices=[dict(index=0, finish_reason=reason, delta=change)])
            self.wfile.write(f'data: {json.dumps(chunk)}\n\n'.encode())
        self.wfile.write(b'data: [DONE]\n\n')


def check(home, base, cli):
    (home / 'example.txt').write_text('example contents')
    config = dict(model='loopback/local', small_model='loopback/local', enabled_providers=['loopback'],
                  provider=dict(loopback=dict(npm='@ai-sdk/openai-compatible', name='loopback',
                                options=dict(baseURL=f'{base}/v1', apiKey='test'),
                                models=dict(local=dict(name='local', reasoning=True)))))
    env = dict(PATH=os.environ['PATH'], HOME=str(home), OPENCODE_CONFIG_CONTENT=json.dumps(config),
               OPENCODE_DISABLE_MODELS_FETCH='true', OPENCODE_DISABLE_AUTOUPDATE='true',
               HTTP_PROXY='http://127.0.0.1:1', HTTPS_PROXY='http://127.0.0.1:1', NO_PROXY='localhost,127.0.0.1')
    command = [*cli, '--working-directory', str(home), '--tool', 'opencode',
               '--model', 'loopback/local', '--prompt', 'Read example.txt',
               '--result-json']
    for flags in ([], ['--tool-arg', '--thinking']):
        output = subprocess.check_output([*command, *flags], env=env, text=True)
        check_result(output, bool(flags))


def check_result(output, thinking):
    print(output)
    result = json.loads(output)
    message = result['choices'][0]['message']
    assert result['status'] == 'settled' and message['content'] == 'Read the file.'
    if thinking:
        assert message['reasoning_content'] == 'Inspect.\nChecked.'
    else:
        assert 'reasoning_content' not in message
    call, = message['tool_calls']
    assert call['function']['name'] == 'read'
    assert json.loads(call['function']['arguments']) == dict(path='example.txt')
    receipt, = result['tool_results']
    assert receipt['tool_call_id'] == call['id'] and 'example contents' in receipt['output']


with tempfile.TemporaryDirectory() as work, HTTPServer(('127.0.0.1', 0), Provider) as server:
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    try:
        check(Path(work), f'http://127.0.0.1:{server.server_port}',
              sys.argv[1:] or ['node', ROOT / 'js/bin/start-agent.mjs'])
    finally:
        server.shutdown()
        thread.join()

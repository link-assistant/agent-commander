"""Exercise both monitor binaries on Linux with a local OpenCode stand-in."""
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
from threading import Thread


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        assert self.path == '/session/status'
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"ses_91":{"type":"busy"}}')


with tempfile.TemporaryDirectory() as work, HTTPServer(('127.0.0.1', 0), Handler) as server:
    db = Path(work) / 'opencode.db'
    with sqlite3.connect(db) as connection:
        connection.executescript("""
        CREATE TABLE session_v2(id, title);
        INSERT INTO session_v2 VALUES('ses_91','private title');
        CREATE TABLE session_message(id,session_id,data);
        INSERT INTO session_message VALUES('msg','ses_91','{"role":"assistant","finish":"stop"}');
        """)
    connection.close()
    thread = Thread(target=server.serve_forever)
    thread.start()
    try:
        with subprocess.Popen(['opencode', '-c', 'import time; time.sleep(10)',
                               '--session', 'ses_91'], executable=sys.executable) as child:
            try:
                start = Path(f'/proc/{child.pid}/stat').read_text().rsplit(')', 1)[1].split()[19]
                sessions = json.dumps([dict(tool='opencode', pid=child.pid, start=start,
                                            sessionId='ses_91', status='running')])
                for command in (['node', 'js/bin/monitor-agent.mjs'], ['rust/target/debug/monitor-agent']):
                    rows = json.loads(subprocess.check_output([
                        *command, '--pid', str(child.pid), '--db', str(db),
                        '--sessions', sessions, '--port', str(server.server_port), '--json']))
                    row, = rows
                    assert row['tool'] == 'opencode' and row['session'] == 'ses_91'
                    assert row['health'] == 'active' and row['api'] == 'busy'
                    assert row['stop'] == 'stop' and 'title' not in row
                    print(command[-1], 'passed')
            finally:
                child.terminate()
    finally:
        server.shutdown()
        thread.join()

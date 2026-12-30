"""Optional Agent 0.30.0 HTTP writer test. Use only a disposable local home."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
SERVER = """
const {Server} = await import(process.env.SRC + "/server/server.ts");
const {Instance} = await import(process.env.SRC + "/project/instance.ts");
await Instance.provide({ directory: process.cwd(), fn: async () => {
    const server = Server.listen({port: 0, hostname: "127.0.0.1"});
    console.log("PORT", server.port);
    for await (const chunk of Bun.stdin.stream()) break;
    await server.stop();
    await Instance.dispose();
}});
"""
CLIENT = """
import {openSession} from './js/src/connectors/http-session.mjs';
const connection = await openSession({
    tool: 'agent', connector: 'http', endpoint: process.env.URL, resume: process.env.RESUME
}, () => {}, () => {});
console.log(connection.sessionId);
for await (const chunk of process.stdin) break;
await connection.close();
"""


@contextmanager
def launch(cmd, env, cwd):
    with subprocess.Popen(cmd, env=env, cwd=cwd, text=True, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
        try:
            yield proc
        finally:
            proc.stdin.close()
            for _ in proc.stdout:
                pass
            if proc.wait():
                raise RuntimeError('probe child failed')


@contextmanager
def connect(env, resume=None):
    options = dict(env, RESUME=resume) if resume else env
    with launch(['node', '--input-type=module', '-e', CLIENT], options, ROOT) as client:
        sid = client.stdout.readline().strip()
        if not sid or (resume and sid != resume):
            raise RuntimeError('missing or mismatched Agent HTTP session')
        yield sid


def check(env, ids):
    cmd = ['python3', '-I', 'js/src/monitor.py', '--tool', 'agent', '--inventory', '--json']
    graph = json.loads(subprocess.check_output(cmd, env=env, cwd=ROOT))
    items = [item for store in graph['inventory'] for item in store['items'] if item['sessionId'] in ids]
    assert len(ids) == len(items) == 2
    assert all(i['binding'] == 'unmatched' and i['currentActivity'] == 'unknown' for i in items)
    print('two full IDs matched, no inferred owner or activity', flush=True)


with tempfile.TemporaryDirectory() as home:
    src = Path(shutil.which('agent')).resolve().parent
    env = dict(PATH=os.environ['PATH'], HOME=home, SRC=str(src), DO_NOT_TRACK='1',
               HTTPS_PROXY='http://127.0.0.1:1', NO_PROXY='127.0.0.1')
    with launch(['bun', '-e', SERVER], env, home) as server:
        port = next(int(line.split()[1]) for line in server.stdout if line.startswith('PORT '))
        env['URL'] = f'http://127.0.0.1:{port}'
        with connect(env) as first:
            with connect(env) as second:
                ids = {first, second}
                check(env, ids)
            check(env, ids)
            with connect(env, second):
                check(env, ids)
        check(env, ids)
    check(env, ids)

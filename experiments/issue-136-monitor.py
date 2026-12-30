"""Deterministic passive diagnostics for #122–135. No provider or signal calls."""
import contextlib
import io
import json
import os
from pathlib import Path
import runpy
import socket
import sqlite3
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

m = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'js/src/monitor.py'))
api = SimpleNamespace(**m)
namespace = api.main.__globals__
A = '12345678-1234-4234-9234-123456789abc'
B = '12345678-1234-4234-9234-123456789abd'
T = '87654321-1234-4234-9234-123456789abc'
OC = 'ses_123456789abcABCDEFGHIJKLMN'


def process(pid=10, parent=1, *args):
    args = args or ('codex',)
    return dict(pid=pid, ppid=parent, start=str(pid), name=args[0], state='S',
                cpu=0, recentCpu=0, uptime=120, _ticks=0, _time=1,
                **api.invocation(args[0], args))


def task(**extra):
    return dict(dict(pid=10, start='10', tool='codex', sessionId=A, status='completed'), **extra)


def inspect(rows, tasks=(), **options):
    args = SimpleNamespace(pid=list(rows), name=None, sessions=json.dumps(tasks), host_notation=False,
                           kill_orphaned_agents=False, port=None, details=False, verbose=False,
                           db=None, **options)
    with patch.dict(namespace, boot_id=lambda:'boot', launches=lambda *_: {},
                    observe_files=lambda *_: None):
        api.inspect_rows(args, None, rows)


def header(path, thread=A, **data):
    payload = dict(dict(id=thread, session_id=A, instructions='private'), **data)
    path.write_text(json.dumps(dict(type='session_meta', payload=payload)) + '\nprivate')


def mac(rows, data, partial=False, changed=0):
    result = SimpleNamespace(stdout=data, returncode=int(partial))
    with patch.object(sys, 'platform', 'darwin'), patch.object(subprocess, 'run', return_value=result) as run, \
            patch.dict(namespace, current_start=lambda pid: 'changed' if changed == pid else str(pid)):
        api.observe_files(rows, set(rows))
        assert 'dD' in run.call_args[0][0][-1]


class Monitor(unittest.TestCase):
    def test_rollouts(self):
        with tempfile.TemporaryDirectory() as root:
            home = Path(root)
            folder = home / 'sessions'
            folder.mkdir()
            files = [folder / name for name in (f'rollout-now-{A}_{B}.jsonl',
                     f'rollout-now-{B}.jsonl.1', 'renamed.jsonl', f'rollout-old-{T}.jsonl')]
            for path in files:
                header(path)
            header(files[1], B, thread_source='guardian_review')
            row = process(10, 1, 'codex', 'app-server')
            row['_files'] = set(files) | {home / 'thread-writer-locks' / (A + '.lock')}
            inspect({10:row})
            entries = row['associations']
            self.assertEqual({a['sessionId'] for a in entries}, {A})
            self.assertEqual({a['threadId'] for a in entries}, {A, B})
            self.assertTrue(any(a['writerLock'] and a['filename']=='match' for a in entries))
            self.assertTrue(any(a['threadSource']=='guardian_review' for a in entries))
            self.assertIn('filenameConflict', row['evidenceWarnings'])
            self.assertEqual(row['lifecycle'], 'historical')
            self.assertIsNone(row['session'])
            self.assertNotIn('private', str(entries))
            for content, warning in [('{}', 'missingHeader'), ('{' * 270000, 'malformedHeader'),
                                     (json.dumps(dict(type='session_meta',payload=dict(id=B))), 'legacyHeader')]:
                files[0].write_text(content)
                api.rollout(row, files[0])
                self.assertIn(warning, row['evidenceWarnings'])
            self.assertIsNone(entries[-1]['sessionId'])
            with patch.dict(namespace, read_metadata=unittest.mock.Mock(side_effect=PermissionError)):
                api.rollout(row, files[0])
                self.assertIn('unreadable', row['evidenceWarnings'])

    def test_home_proof(self):
        with tempfile.TemporaryDirectory() as root:
            for i, provider in enumerate(('formalai', 'other')):
                home = Path(root).resolve() / str(i)
                directory = home / 'app-server-daemon'
                directory.mkdir(parents=True)
                (home / 'sessions').mkdir()
                (home / 'config.toml').write_text('''model_provider="formalai"
model="formal-ai"
[model_providers.formalai]
name="formal-ai server"
wire_api="responses"
env_key="FORMAL_AI_API_KEY"
base_url="http://localhost/api/openai/v1"
''')
                header(home / 'sessions' / 'rollout-same.jsonl', model_provider=provider)
                header(home / 'sessions' / 'other.jsonl', B, model_provider=provider)
                (home / 'sessions' / 'link').symlink_to(home)
                supervisor = process(10, 1, 'codex', 'app-server', 'daemon', 'pid-update-loop')
                daemon = process(11, 10, 'codex', 'app-server', '--managed-daemon')
                for row, stem, sock in [(supervisor, 'daemon-updater', directory / 'daemon-updater.sock'),
                                       (daemon, 'daemon', home / 'app-server-control/app-server-control.sock')]:
                    row.update(_env=dict(CODEX_HOME=str(home)), _socketNames={str(sock)},
                               _executable=Path('/bin/codex'))
                    (directory / (stem+'.pid')).write_text(json.dumps(dict(pid=row['pid'],
                      processIdentity=dict(startTicks=int(row['start']), bootId='boot'))))
                rows = {10:supervisor, 11:daemon}
                inspect(rows, home_evidence=True)
                self.assertEqual(daemon['homeEvidence']['ownership'], 'verified')
                verified = not i and sys.version_info >= (3, 11)
                self.assertEqual(daemon['homeEvidence']['integration'], 'formal-ai' if verified else 'unverified')
                self.assertEqual(len(daemon['retained']), 2)
                self.assertFalse(daemon['associations'])
                self.assertIn('symlinkSkipped',daemon['evidenceWarnings'])
                self.assertNotIn(root, str(daemon['homeEvidence']))
                daemon['start'] = '12'
                inspect(rows, home_evidence=True)
                self.assertEqual(daemon['homeEvidence']['ownership'], 'unverified')
                self.assertEqual(daemon['turnActivity'], 'unknown')

    def test_identity(self):
        for record in [task(sessionId=x) for x in (A[:8], 'unknown', 'named', 'x', OC, '0'*8+'-0000-0000-0000-'+'0'*12)] + [
                task(provider='qwen'), task(observedAt=0), task(schema=5), task(boot='older'),
                task(hostBoot='different'), task(turnId='short'), task(start='12')]:
            row = process()
            inspect({10:row}, [record])
            self.assertIsNone(row['session'])
            self.assertNotEqual(row['health'], 'orphan')
            self.assertTrue(api.blocked(row))
        row = process(10, 1, 'codex', 'resume', A[:8])
        inspect({10:row}, [task(), task(sessionId=B)])
        self.assertTrue(row['ambiguous'])
        self.assertEqual(row['requestedSelector'], A[:8])
        row = process(10, 1, 'codex', 'resume', A[:8])
        inspect({10:row}, [task(boot='boot', threadId=A, turnId=T, status='running')])
        self.assertEqual((row['session'], row['threadId'], row['turnId']), (A,A,T))
        old = dict(row)
        api.stamp({10:row},'other')
        self.assertNotEqual(api.identity(row), api.identity(old))
        self.assertFalse(api.matching(row,[task(hostBoot=old['hostBoot'])]))
        self.assertTrue(api.full_id('opencode', OC))
        self.assertFalse(api.full_id('opencode', 'ses_' + 'Z'*26))
        self.assertFalse(api.full_id('opencode', A))
        self.assertTrue(api.full_id('agent', OC))

    def test_lifecycle(self):
        for status, life, turn, reason in [('idle','live','idle','between turns'),
                ('running','live','running','running turn'), ('completed','terminal','unknown','idle leaf')]:
            row = process()
            inspect({10:row}, [task(status=status)])
            self.assertEqual((row['lifecycle'],row['turnActivity']), (life,turn))
            with patch.object(sys,'platform','linux'):
                api.maintenance([row],{10:row},SimpleNamespace(protect_pid=None,max_cpu=.1,min_age=60))
            self.assertIn(reason,row['maintenance']['reason'])
        row = process(10,1,'codex','app-server')
        row['peers'] = [11]
        inspect({10:row,11:process(11)}, [task(status='idle')])
        self.assertEqual((row['transport'], row['activity']), ('connected','connected-idle'))
        with patch.object(sys,'platform','darwin'):
            api.maintenance([row], {10:row}, SimpleNamespace(protect_pid=None,max_cpu=.1,min_age=60))
            self.assertFalse(row['maintenance']['eligible'])

    def test_external(self):
        with tempfile.TemporaryDirectory() as root:
            home = Path(root)
            (home/'sessions').mkdir()
            for sid in (A,B):
                (home/'sessions/10.json').write_text(json.dumps(task(tool='claude',sessionId=sid)))
                row = process(10,1,'claude')
                row['_env'] = dict(HOME=root,CLAUDE_CONFIG_DIR=root)
                inspect({10:row}, native=True)
                self.assertEqual(row['session'],sid)
                self.assertEqual(row['turnActivity'],'unknown')
            rows = {pid:process(pid,1,'opencode') for pid in (10,11)}
            directory = home/'opencode'
            directory.mkdir()
            with contextlib.closing(sqlite3.connect(directory/'opencode.db')) as db:
                db.execute('CREATE TABLE session(id)')
                db.execute('INSERT INTO session VALUES (?)', (OC,))
                db.commit()
            for row in rows.values():
                row.update(_cwd=home, _files={directory/'opencode.db'}, _env=dict(XDG_DATA_HOME=root))
            inspect(rows,native=True)
            for row in rows.values():
                self.assertIsNone(row['session'])
                self.assertEqual(row['storedSessions'], [OC])
                self.assertIn('no verified PID binding',row['binding']['native'])
                self.assertTrue(api.blocked(row))
        for tool in api.TOOLS:
            row = process(10,1,tool)
            inspect({10:row},native=True)
            self.assertTrue(row['binding']['source'])
            self.assertIn('--sessions',row['binding']['supply'])

    def test_wrappers(self):
        for script in ('/tmp/demo/agent.js','/tmp/agent/index.js','/tmp/pi.js','/tmp/codex.js'):
            row = process(10,1,'node',script)
            inspect({10:row},[task()])
            self.assertIsNone(row['tool'])
            self.assertTrue(api.blocked(row))
        for package, tool in api.LAUNCH_PACKAGES.items():
            for runtime in (['node','--no-deprecation','--require','file'],
                            ['bun','--preload=file','run'],['deno','run','--allow-env']):
                self.assertEqual(api.invocation(runtime[0],runtime+[f'/lib/{package}/bin/cli.js'])['tool'],tool)
        with tempfile.TemporaryDirectory() as root:
            path = Path(root)/'@openai/codex/bin/codex.js'
            path.parent.mkdir(parents=True)
            path.touch()
            link = Path(root)/'alias'
            link.symlink_to(path)
            self.assertEqual(process(10,1,'node',str(link),'exec','resume',A)['requestedId'],A)
            binary = Path(root)/'codex'
            binary.touch()
            alias = Path(root)/'native-alias'
            alias.symlink_to(binary)
            self.assertEqual(api.identify('native-alias',[str(alias),'resume',A]), ('codex',A))
        for args, role in [(('proxy',),'proxy'),(('daemon','version'),'status'),
                           (('daemon','pid-update-loop'),'supervisor')]:
            self.assertEqual(process(10,1,'codex','app-server',*args)['role'],role)
        self.assertEqual(process(10,1,'qwen','attach','--session='+A)['requestedId'],A)
        self.assertNotIn('requestedId',process(10,1,'opencode','attach','http://localhost','--','--session='+A))

    @unittest.skipUnless(sys.platform == 'darwin', 'macOS lsof field comparison')
    def test_live_mac_unix(self):
        # Keep all device references and other lsof output private.
        left, right = socket.socketpair()
        internal, other = socket.socketpair()
        with left, right, left.dup() as duplicate, internal, other, subprocess.Popen(
                [sys.executable, '-I', '-c', 'import sys; sys.stdin.read()'],
                stdin=subprocess.PIPE, pass_fds=[right.fileno()]) as child:
            right.close()
            pid = os.getpid()
            rows = {k:dict(process(k), start=api.current_start(k)) for k in (pid, child.pid)}
            def devices(fields):
                data = subprocess.check_output(['/usr/sbin/lsof','-nP','-a','-p',f'{pid},{child.pid}',
                                                '-U', fields])
                return sum(part[:1] in (b'd', b'D') for part in data.split(b'\0'))
            before = devices('-F0pftDn')
            after = devices('-F0pftdDn')
            self.assertGreaterEqual(after, max(1, before))
            api.observe_files(rows, set(rows))
            self.assertIn(child.pid, rows[pid]['peers'])
            self.assertIn(pid, rows[child.pid]['peers'])
            edges = rows[pid]['_edges']
            self.assertTrue(any(e['relation']=='self' for e in edges))
            self.assertTrue(any(e['relation']=='peer' and e['descriptors']==2 for e in edges))
            self.assertNotEqual(left.fileno(), duplicate.fileno())

    def test_mac_unix(self):
        data = (b'p10\0\nf1\0tunix\0d0x001\0n->0x2\0\nf2\0tunix\0D0x1\0n->0x2\0\n'
                b'f3\0tunix\0d0x3\0n->0x4\0\nf4\0tunix\0d0x4\0n->0x3\0\n'
                b'p11\0\nf1\0tunix\0d0x2\0n/private/socket\0\n')
        rows = {10:process(),11:process(11)}
        mac(rows,data)
        self.assertEqual(rows[10]['peers'],[11])
        self.assertEqual(rows[11]['peers'],[10])
        self.assertFalse(rows[10].get('unresolvedSockets'))
        self.assertFalse(rows[11].get('listening'))
        self.assertEqual(rows[11]['_edges'][0]['state'],'accepted')
        self.assertEqual(rows[10]['_edges'][0]['descriptors'],2)
        self.assertEqual(rows[10]['_edges'][1]['relation'],'self')
        rows[12] = process(12)
        mac(rows,data+b'p12\0\nf1\0tunix\0d0x2\0n->0x1\0\n',True)
        self.assertFalse(rows[10]['peers'])
        self.assertIn('partialLsof', rows[10]['_warnings'])
        mac(rows,data,changed=11)
        self.assertFalse(rows[10]['peers'])

    def test_topology_and_channel(self):
        data = (b'p10\0\nf1\0tunix\0d0x1\0n->0x2\0\n'
                b'f2\0tIPv6\0PTCP\0n[::1]:9876->[::1]:1234\0TST=ESTABLISHED\0\n'
                b'f3\0tIPv6\0PTCP\0n[::1]:9876\0TST=LISTEN\0\n'
                b'f4\0tIPv4\0PUDP\0n*:1234\0\n'
                b'f5\0tIPv4\0PTCP\0n127.0.0.1:1234->192.0.2.1:443\0TST=ESTABLISHED\0\n'
                b'p11\0\nf1\0tunix\0d0x2\0n->0x1\0\n'
                b'f2\0tIPv6\0PTCP\0n[::1]:1234->[::1]:9876\0TST=ESTABLISHED\0\n')
        for explicit in (True,False):
            server, client = process(10,1,'codex','app-server'), process(11)
            rows = {10:server,11:client}
            api.stamp(rows,'boot')
            mac(rows,data)
            binding = task(pid=11,start='11',status='running')
            if explicit:
                binding['service'] = api.endpoint_identity(server)
            inspect(rows,[binding])
            self.assertEqual(server['turnActivity'],'running' if explicit else 'unknown')
            edges = server['_edges']
            self.assertEqual([e['transport'] for e in edges if e['peer']],['unix','tcp'])
            self.assertEqual(edges[1]['direction'],'inbound')
            self.assertEqual(edges[3]['state'],'datagram')
            self.assertEqual(edges[4]['relation'],'external')
            self.assertNotIn('192.0.2.1',json.dumps(edges))
            server['_reported'] = True
            args = SimpleNamespace(sockets=True,forest=False,sources=False,verbose=False)
            graph = api.graph_report(args,{},[],[],rows)
            self.assertEqual(len(graph['changes']),5)

    def test_forest(self):
        rows = {10:process(10,1,'sh'),11:process(11,10,'launcher'),12:process(12,11),
                13:process(13,12,'mcp-helper'),14:process(14,1,'codex','app-server'),
                15:process(15,10)}
        rows[14]['peers'] = [12,15]
        inspect(rows)
        nodes = api.forest([rows[k] for k in (12,14,15)],rows,SimpleNamespace(root=None),None)
        self.assertEqual([n['pid'] for n in nodes],list(rows))
        self.assertEqual(nodes[3]['role'],'mcp-helper')
        self.assertEqual(nodes[2]['parent']['pid'],11)
        self.assertEqual(nodes[5]['parent']['pid'],10)
        self.assertEqual(nodes[0]['parentState'],'PID 1 boundary')
        with contextlib.redirect_stdout(io.StringIO()) as out:
            api.print_graph(dict(nodes=nodes, coverage={}))
        self.assertIn('      |- name="mcp-helper"', out.getvalue())
        old = {pid:dict(row) for pid,row in rows.items()}
        rows[13]['ppid'] = 1
        node, = api.forest([rows[13]],rows,SimpleNamespace(root=None),old)
        self.assertTrue(node['reparented'])
        api.stamp(rows, 'new-boot')
        node, = api.forest([rows[13]],rows,SimpleNamespace(root=None),old)
        self.assertNotIn('reparented', node)

    def test_coverage(self):
        with patch.object(sys, 'platform', 'linux'), \
             patch.object(subprocess,'check_output',return_value='bad\n10 1 0 0 60 S ? sh\n'), \
             patch.dict(namespace,current_start=lambda *a,**kw:None),patch.object(Path,'exists',return_value=False):
            table = api.process_table(api.invocation)
            self.assertEqual(table.counts['malformed'],1)
            self.assertEqual(table.counts['exited'],1)
        with patch.dict(namespace,processes=lambda:api.ProcessTable(),launches=lambda *_:{}), \
             patch.object(sys,'argv',['monitor','--strict','--json']), contextlib.redirect_stdout(io.StringIO()) as out:
            api.main()
        self.assertTrue(json.loads(out.getvalue())['coverage']['complete'])
        with patch.dict(namespace,processes=lambda:table,launches=lambda *_:{}), \
             patch.object(sys,'argv',['monitor','--strict','--verbose','--json']), \
             contextlib.redirect_stdout(io.StringIO()) as out, contextlib.redirect_stderr(io.StringIO()) as err:
            with self.assertRaises(SystemExit):
                api.main()
        self.assertFalse(json.loads(out.getvalue())['coverage']['complete'])
        self.assertIn('malformed=1',err.getvalue())

    def test_watch_generations(self):
        samples = [api.ProcessTable() for _ in range(3)]
        for index, table in enumerate(samples[:2]):
            table[10] = dict(process(), _time=index+1, _ticks=index)
            table[10].pop('recentCpu')
            table.counts.update(enumerated=1, validated=1)
        with patch.dict(namespace, processes=unittest.mock.Mock(side_effect=samples),
                        boot_id=unittest.mock.Mock(side_effect=['first','second','second']),
                        launches=lambda *_:{}, observe_files=lambda *_:None), \
             patch.object(sys, 'argv', ['monitor','--watch','0.001','--count','3','--forest','--json']), \
             contextlib.redirect_stdout(io.StringIO()) as out:
            # Stamp each initial sample just as processes() does before measuring CPU.
            api.stamp(samples[0], 'first')
            api.stamp(samples[1], 'second')
            api.main()
        first, second, empty = map(json.loads, out.getvalue().splitlines())
        self.assertNotEqual(first['nodes'][0]['hostBoot'], second['nodes'][0]['hostBoot'])
        self.assertNotIn('recentCpu', second['nodes'][0])
        self.assertTrue(second['nodes'][0]['new'])
        self.assertEqual(empty['nodes'], [])
        self.assertEqual(empty['coverage']['processes']['departed'], 1)


if __name__ == '__main__':
    unittest.main()

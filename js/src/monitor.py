"""Linux process diagnostics shared by both monitor-agent entry points."""
import argparse
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import signal
import sqlite3
import subprocess
import sys
import time
import tempfile
import fcntl

TOOLS = {'claude', 'codex', 'agent', 'gemini', 'qwen', 'opencode', 'agy', 'antigravity'}
DATA = Path(os.getenv('XDG_DATA_HOME') or Path.home() / '.local/share')
TERMINAL = {'executed', 'error', 'completed', 'failed', 'cancelled', 'canceled', 'stopped', 'finished'}


def identify(name, args):
    candidates = [name]
    if args:
        candidates.append(Path(args[0]).name)
        if candidates[-1] in ('node', 'bun', 'deno') and len(args) > 1:
            script = Path(args[1])
            candidates.append(script.stem)
            if script.stem in ('cli', 'index'):
                candidates.extend(part.removesuffix('-code').removesuffix('-cli')
                                  for part in script.parts[-4:-1])
    tool = next((c for c in candidates if c in TOOLS), None)
    if not tool:
        return None, None
    for i, arg in enumerate(args):
        if arg in ('--','--print','-p') or arg.startswith('--print='):
            break
        key, _, value = arg.partition('=')
        if key in ('--resume', '--session', '--session-id', '--conversation') or (
                tool in ('opencode', 'agent') and key == '-s') or (
                tool == 'codex' and key == 'resume'):
            value = value or (args[i + 1] if i + 1 < len(args) else '')
            if re.fullmatch(r'\w[\w-]{3,127}', value):
                return tool, value
    return tool, None


def processes():
    # Never report full command lines or environment variables.
    lines = subprocess.check_output(
        ['ps', '-u', str(os.getuid()), '-o', 'pid=,ppid=,pcpu=,pmem=,etimes=,stat=,comm='],
        env={**os.environ, 'LC_ALL': 'C'}, text=True, errors='replace')
    rows = {}
    for line in lines.splitlines():
        pid, parent, cpu, mem, age, state, name = line.split(None, 6)
        root = Path('/proc') / pid
        try:
            args = (root / 'cmdline').read_bytes().decode(errors='replace').split('\0')
            stat = (root / 'stat').read_bytes().rsplit(b')', 1)[1].split()
            start = stat[19].decode()
            if int(stat[1]) != int(parent):
                continue
        except (OSError, UnicodeError, IndexError):
            continue
        tool, session = identify(name, args)
        if (args and Path(args[0]).name in ('node', 'bun', 'deno') and len(args) > 1
                and args[1].startswith('/')):
            launcher = Path(args[1]).name
        else:
            launcher = None
        rows[int(pid)] = dict(pid=int(pid), ppid=int(parent), cpu=float(cpu),
                              mem=float(mem), uptime=int(age), state=state,
                              tool=tool, session=session, start=start, name=name, launcher=launcher,
                              _ticks=int(stat[11])+int(stat[12]), _time=time.monotonic())
    return rows


def ancestors(row, rows):
    seen = set()
    while row and row['pid'] not in seen:
        seen.add(row['pid'])
        yield row
        parent = rows.get(row['ppid'])
        if parent and int(parent.get('start', 0)) > int(row.get('start', 0)):
            break
        row = parent


def enrich(db, row, details):
    """Only trust an exact session ID. Never attribute a nearby run by time."""
    sid = row['session']
    if not sid:
        return
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    for table in ('session_v2', 'session'):
        if table in tables:
            entry = db.execute(f'SELECT title FROM {table} WHERE id=?', (sid,)).fetchone()
            if entry and details:
                row['title'] = str(entry[0])[:80]
            if entry:
                break
    if 'event' in tables:
        active = db.execute('SELECT 1 FROM event WHERE aggregate_id=? AND rowid>'
                            '(SELECT max(rowid)-20000 FROM event) LIMIT 1', (sid,)).fetchone()
        row['db'] = 'active' if active else 'quiet'
    for table in ('session_message', 'message'):
        if table not in tables:
            continue
        columns = {r[1].lower() for r in db.execute(f'PRAGMA table_info({table})')}
        col = next((c for c in ('session_id', 'sessionid', 'session') if c in columns), None)
        if not col:
            continue
        if details and 'prompt' not in row:
            for mid, raw in db.execute(f'SELECT id,data FROM {table} WHERE {col}=? ORDER BY rowid DESC LIMIT 50', (sid,)):
                msg = json.loads(raw)
                if isinstance(msg, dict) and msg.get('role') == 'user':
                    parts = msg.get('parts') or []
                    if not parts and 'part' in tables:
                        parts = [json.loads(r[0]) for r in db.execute(
                            'SELECT data FROM part WHERE message_id=? LIMIT 20', (mid,))]
                    text = next((p.get('text') for p in parts
                                 if isinstance(p, dict) and p.get('type') == 'text'), None)
                    if text:
                        row['prompt'] = str(text)[:160]
                    break
        for mid, raw in db.execute(f'SELECT id,data FROM {table} WHERE {col}=? ORDER BY rowid DESC LIMIT 10', (sid,)):
            try:
                msg = json.loads(raw)
            except (ValueError, TypeError):
                continue
            if not isinstance(msg, dict) or msg.get('role') != 'assistant':
                continue
            error = msg.get('error')
            row['stop'] = (error.get('name') if isinstance(error, dict) else None) or (
                'error' if error else msg.get('finish', 'ok'))
            if details:
                parts = msg.get('parts') or []
                if not parts and 'part' in tables:
                    parts = [json.loads(r[0]) for r in db.execute(
                        'SELECT data FROM part WHERE message_id=? LIMIT 20', (mid,))]
                row['message'] = next((str(p.get('text'))[:80] for p in parts
                                       if isinstance(p, dict) and p.get('type') == 'text'), 'tool')
            return


def status(port):
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=2)
    try:
        conn.request('GET', '/session/status')
        response = conn.getresponse()
        if response.status == 200:
            data = json.loads(response.read(1048576))
            if isinstance(data, dict):
                return data
    finally:
        conn.close()
    return None


def classify(row, sessions):
    matches = [s for s in sessions if row['session'] and
               row['session'] == (s.get('sessionId') or s.get('id') or s.get('uuid'))]
    if row['state'].startswith('Z'):
        return 'zombie'
    if row.get('api') in ('busy', 'retry') or row.get('db') == 'active' or any(
            s.get('live') or s.get('status') not in TERMINAL for s in matches):
        return 'active'
    if row['ppid'] == 1 and not row.get('inferred'):
        return 'orphan' if matches else 'suspect'
    if row['state'].startswith(('D', 'T')) or row.get('stop') not in (None, 'ok', 'stop', 'length'):
        return 'suspect'
    return 'unknown'


def safe_tree(row, rows):
    targets = [p for p in rows.values() if row in ancestors(p, rows)]
    for target in targets:
        if target['pid'] in (1, os.getpid()):
            return []
        if target is not row:
            if target.get('health') == 'active' or (target['tool'] and target['session'] != row['session']):
                return []
    return targets


def signal_tree(row, targets, sig, idle=False):
    # Pin process identity across the final check and signal. Never kill a
    # whole shared shell group or use an unverified PID fallback.
    handles = {}
    try:
        for target in targets:
            handles[target['pid']] = os.pidfd_open(target['pid'])
        fresh = processes()
        if not idle:
            current_root = fresh.get(row['pid'])
            if not current_root or current_root['ppid'] != 1:
                return []
            current_tree = {p['pid'] for p in fresh.values() if current_root in ancestors(p, fresh)}
            if current_tree != set(handles):
                return []
        if idle and (any(p['ppid'] == row['pid'] for p in fresh.values()) or
                     fresh.get(row['pid'], {}).get('_ticks') != row['_ticks']):
            return []
        for target in targets:
            current = fresh.get(target['pid'])
            if not current or any(current[k] != target[k] for k in ('start','ppid','tool','name','launcher')):
                return []
            if current['session'] != target.get('native_session', target['session']):
                return []
        for fd in handles.values():
            signal.pidfd_send_signal(fd, sig)
        return list(handles)
    finally:
        for fd in handles.values():
            os.close(fd)


def snapshots(home, apply):
    root = home / 'snapshot'
    if root.is_symlink() or home.is_symlink() or not root.is_dir():
        return
    for store in root.iterdir():
        record = home / 'storage/project' / (store.name + '.json')
        if store.is_symlink() or not store.is_dir():
            continue
        try:
            if time.time() - store.stat().st_mtime < 900:
                continue
            try:
                raw = record.read_text()
            except FileNotFoundError:
                if record.is_symlink():
                    continue
            else:
                worktree = Path(json.loads(raw)['worktree'])
                if not worktree.is_absolute():
                    continue
                try:
                    worktree.stat()
                    continue
                except FileNotFoundError:
                    pass
            if apply:
                shutil.rmtree(store)
            yield dict(snapshot=store.name, action='removed' if apply else 'would remove')
        except (OSError, ValueError, TypeError, KeyError):
            continue


PACKAGES = {'agent': '@link-assistant/agent', 'codex': '@openai/codex',
            'gemini': '@google/gemini-cli', 'qwen': '@qwen-code/qwen-code',
            'opencode': '@opencode/cli'}


def update_command(tool, version):
    if tool in ('claude', 'agy', 'antigravity'):
        return ['claude' if tool == 'claude' else 'agy', 'update']
    package = 'opencode-ai' if tool == 'opencode' and version.startswith('1.') else PACKAGES[tool]
    return ['bun', 'install', '-g', package + '@latest']


def update(tool, apply):
    binary = 'agy' if tool == 'antigravity' else tool
    result = subprocess.run([binary, '--version'], capture_output=True, timeout=10,
                            env={**os.environ, 'AGY_CLI_DISABLE_AUTO_UPDATE': 'true'})
    version = re.search(rb'\d+\.\d+\.\d+', result.stdout + result.stderr)
    if result.returncode or not version:
        raise ValueError('cannot identify installed version of ' + tool)
    installed = version[0].decode()
    command = update_command(tool, installed)
    if apply:
        subprocess.run(command, check=True, timeout=300, stdout=sys.stderr, stdin=subprocess.DEVNULL)
    return dict(tool=tool, installedBefore=installed, command=command, applied=apply)


def clean_line(line):
    try:
        data = json.loads(line)
        blocks = data['message']['content']
    except (ValueError, KeyError, TypeError):
        return line, 0
    if not isinstance(blocks, list):
        return line, 0
    kept = [b for b in blocks if not (isinstance(b, dict) and (
            (b.get('type') == 'thinking' and not b.get('thinking')) or
            (b.get('type') == 'redacted_thinking' and not b.get('data'))))]
    if not kept or len(kept) == len(blocks):
        return line, 0
    data['message']['content'] = kept
    return json.dumps(data).encode() + b'\n', len(blocks) - len(kept)


def repair(path, apply):
    if path.suffix != '.jsonl' or path.is_symlink() or not path.is_file():
        raise ValueError('expected a regular Claude .jsonl transcript')
    count = 0
    with path.open('rb') as source:
        before = os.fstat(source.fileno())
        if not apply:
            return dict(wouldRemoveBlocks=sum(clean_line(line)[1] for line in source))
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
            temp = Path(out.name)
            try:
                for line in source:
                    cleaned, removed = clean_line(line)
                    count += removed
                    out.write(cleaned)
                out.flush()
                os.fsync(out.fileno())
                if count:
                    after = path.stat()
                    if (before.st_ino, before.st_mtime_ns) != (after.st_ino, after.st_mtime_ns):
                        raise ValueError('transcript changed during repair')
                    os.link(path, str(path) + '.bak')
                    os.replace(temp, path)
            finally:
                temp.unlink(missing_ok=True)
    return dict(removedBlocks=count)


def identity(row):
    return row['pid'], row['start']


def measure(rows, previous):
    for pid, row in rows.items():
        old = previous.get(pid)
        if old and identity(old) == identity(row) and all(
                old.get(k) == row.get(k) for k in ('ppid', 'name', 'launcher', 'tool')):
            elapsed = row['_time'] - old['_time']
            ticks = row['_ticks'] - old['_ticks']
            if elapsed > 0 and ticks >= 0:
                row['recentCpu'] = ticks * 100 / os.sysconf('SC_CLK_TCK') / elapsed


def node(row):
    return {k: row[k] for k in ('pid', 'start', 'ppid', 'name', 'launcher', 'tool', 'session',
                                'prompt', 'title', 'message', 'health', 'inferred') if k in row}


def trace(report, rows, history):
    # Keep counters for surviving ancestors even between bursts. Never key by PID alone.
    live = {identity(r) for r in rows.values()}
    for key in history.keys() - live:
        del history[key]
    sources = {}
    for row in report:
        path = list(ancestors(row, rows))[1:]
        path.reverse()
        row['ancestors'] = list(map(node, path))
        record = history.setdefault(identity(row), {})
        row['new'] = 'origin' not in record
        origin = record.setdefault('origin', row['ancestors'])
        if list(map(identity, origin)) != list(map(identity, row['ancestors'])):
            row['firstAncestors'] = origin
        for parent in path:
            key = identity(parent)
            counter = history.setdefault(key, {})
            counter['observed'] = counter.get('observed', 0) + int(row['new'])
            source = sources.setdefault(key, dict(node(parent), descendants=0, direct=0, spawned=0))
            source['descendants'] += 1
            source['direct'] += int(row['ppid'] == parent['pid'])
            source['spawned'] += int(row['new'])
    for key, record in history.items():
        if 'observed' in record:
            source = sources.setdefault(key, dict(node(rows[key[0]]), descendants=0, direct=0, spawned=0))
            source['observed'] = record['observed']
    return sorted(sources.values(), key=lambda s: (-s['observed'], -s['direct'], s['pid']))


def deadness(row):
    return (['zombie', 'orphan', 'suspect', 'unknown', 'active'].index(row['health']),
            row.get('recentCpu', row['cpu']), -row['uptime'], row['pid'])


def protected(row, rows, excluded):
    return any(p['pid'] in excluded for p in ancestors(row, rows))


def idle_actions(args, report, rows, excluded):
    parents = {r['ppid'] for r in rows.values()} | {os.getpid()}
    remaining = args.kill_idle
    excluded.update(p['pid'] for p in rows.values() if p.get('health') == 'active')
    for row in sorted(report, key=deadness):
        if row.get('recentCpu', float('inf')) > args.max_cpu or row['uptime'] < args.min_age:
            continue
        if (row['health'] in ('active', 'zombie') or row['pid'] in parents or
                row['pid'] == 1 or protected(row, rows, excluded)):
            row['action'] = 'protected'
        elif remaining:
            row['action'] = (signal_tree(row, [row], getattr(signal, args.signal), idle=True)
                             if args.apply else 'would signal') or 'changed'
            remaining -= 1


def positive(value):
    number = float(value)
    if not 0 < number < float('inf'):
        raise argparse.ArgumentTypeError('expected a finite positive interval')
    return number


def main():
    parser = argparse.ArgumentParser(prog="monitor-agent", description=__doc__, allow_abbrev=False)
    parser.add_argument('--tree', action='store_true', help='include complete visible ancestor paths')
    parser.add_argument('--root', type=int, help='restrict to a PID and its descendants')
    parser.add_argument('--sources', action='store_true', help='rank launchers by observed descendants')
    parser.add_argument('--tool', action='append', choices=sorted(TOOLS))
    parser.add_argument('--name', action='append', help='exact process name, including non-agents')
    parser.add_argument('--watch', type=positive, metavar='SECONDS', help='repeat snapshots')
    parser.add_argument('--count', type=int, help='stop watch after N reports')
    parser.add_argument('--sample', type=positive, metavar='SECONDS', help='measure recent CPU')
    parser.add_argument('--sort', choices=['deadest', 'liveliest', 'cpu', 'age'])
    parser.add_argument('--kill-idle', type=int, metavar='N', help='select up to N deadest idle leaves')
    parser.add_argument('--max-cpu', type=float, default=0.1)
    parser.add_argument('--min-age', type=int, default=60, help='minimum idle cleanup age in seconds')
    parser.add_argument('--protect-pid', type=int, action='append', help='protect a subtree')
    parser.add_argument('--host-notation', action='store_true', help=argparse.SUPPRESS)
    output = parser.add_mutually_exclusive_group()
    output.add_argument('--json', action='store_true', help='emit JSON instead of Links Notation')
    output.add_argument('--text', action='store_true', help='emit the original key=value rows')
    parser.add_argument('--verbose', action='store_true')
    parser.add_argument('--pid', action='append', type=int)
    parser.add_argument('--sessions', help='Hive Mind session array in LiNo or JSON, inline or file')
    parser.add_argument('--db', type=Path, default=DATA/'opencode/opencode.db')
    parser.add_argument('--details', action='store_true', help='include private title, prompt and message excerpts')
    parser.add_argument('--port', type=int, help='local OpenCode server port')
    parser.add_argument('--kill-orphaned-agents', action='store_true')
    parser.add_argument('--signal', choices=['SIGTERM','SIGINT','SIGKILL'], default='SIGTERM')
    parser.add_argument('--prune-snapshots', action='store_true')
    parser.add_argument('--repair-claude', type=Path, metavar='TRANSCRIPT.jsonl')
    parser.add_argument('--update', choices=sorted(TOOLS), action='append')
    parser.add_argument('--apply', action='store_true', help='execute requested maintenance (default dry run)')
    args = parser.parse_args()
    if not Path('/proc/self/stat').exists():
        parser.error('requires Linux procfs and procps')
    if args.kill_orphaned_agents and not args.sessions:
        parser.error('orphan cleanup requires --sessions')
    if args.port is not None and not 1 <= args.port <= 65535:
        parser.error('invalid port')
    if args.count is not None and (not args.watch or args.count < 1):
        parser.error('--count requires --watch and a positive count')
    if args.watch and args.apply:
        parser.error('watch is preview only')
    if any(pid < 1 for pid in (args.pid or []) + (args.protect_pid or [])):
        parser.error('expected positive PIDs')
    if args.kill_idle is not None and (args.kill_idle < 1 or args.kill_orphaned_agents or
                                       not (args.pid or args.name or args.tool)):
        parser.error('--kill-idle needs a positive limit and --pid, --name or --tool, without orphan cleanup')
    if not 0 <= args.max_cpu < float('inf') or args.min_age < 0:
        parser.error('invalid CPU or age threshold')
    history = {}
    previous = None
    interval = args.sample or (10 if args.kill_idle else None)
    if interval:
        previous = processes()
        time.sleep(interval)
    iteration = 0
    while True:
        rows = processes()
        if previous is not None:
            measure(rows, previous)
        snapshot(args, parser, rows, history)
        iteration += 1
        if not args.watch or iteration == args.count:
            break
        previous = rows
        time.sleep(args.watch)


def notation(op, data):
    # Only the trusted worker issues codec requests. Session files are data.
    print('@notation ' + json.dumps(dict(op=op, data=data)), flush=True)
    reply = json.loads(sys.stdin.readline())
    if 'error' in reply:
        raise ValueError(reply['error'])
    return reply['value']


def snapshot(args, parser, rows, history):
    sessions = []
    if args.sessions:
        text = args.sessions if args.sessions.lstrip().startswith(('(', '[')) else Path(args.sessions).read_text(encoding='utf-8')
        sessions = notation('parse', text) if args.host_notation else json.loads(text)
    if not isinstance(sessions,list) or not all(isinstance(s,dict) for s in sessions):
        parser.error('expected a LiNo or JSON array of task records')
    report = []
    db = api = None
    def warn(exc):
        if args.verbose:
            print(type(exc).__name__, str(exc), file=sys.stderr)
    try:
        if args.port:
            try:
                api = status(args.port)
            except (OSError, ValueError, http.client.HTTPException) as exc:
                warn(exc)
        for row in rows.values():
            if (not row['tool'] and row['pid'] not in (args.pid or [])
                    and row['name'] not in (args.name or []) and not sessions):
                continue
            if not row['session']:
                # A trusted process snapshot can identify fresh runs without
                # --resume. Bind both PID and /proc start ticks to avoid reuse.
                ids = {s['sessionId'] for s in sessions
                       if s.get('pid') == row['pid'] and str(s.get('start')) == row['start']
                       and isinstance(s.get('sessionId'), str) and s['sessionId']}
                if len(ids) == 1:
                    row.update(session=ids.pop(), native_session=None)
                # Inherit only through a matching native launcher, never by
                # nearest timestamp. Inferred identities cannot authorize signals.
                parent = rows.get(row['ppid'])
                if (row['tool'] and not row['session'] and parent and parent['tool'] == row['tool']
                        and parent['session'] and not parent.get('inferred')):
                    row.update(session=parent['session'], inferred=True, native_session=None)
            if args.details and row['session']:
                prompts = {s['prompt'] for s in sessions if s.get('sessionId') == row['session']
                           and isinstance(s.get('prompt'), str)}
                if len(prompts) == 1:
                    row['prompt'] = prompts.pop()[:160]
            if row['tool'] == 'opencode':
                if api is not None and row['session']:
                    entry = api.get(row['session'], {'type':'idle'})
                    if isinstance(entry, dict):
                        row['api'] = entry.get('type')
                try:
                    if db is None:
                        db = sqlite3.connect(args.db.absolute().as_uri()+'?mode=ro', uri=True, timeout=1)
                    enrich(db, row, args.details)
                except (sqlite3.Error, ValueError, TypeError) as exc:
                    warn(exc)
            row['health'] = classify(row, sessions)
            selected = ((not (args.tool or args.name) and (row['tool'] or args.pid))
                        or row['tool'] in (args.tool or [])
                        or row['name'] in (args.name or []))
            if (selected and (not args.pid or row['pid'] in args.pid) and
                    (args.root is None or any(p['pid'] == args.root for p in ancestors(row, rows)))):
                report.append(row)
        excluded = set(args.protect_pid or [])
        if args.kill_idle:
            idle_actions(args, report, rows, excluded)
        for row in report:
            if args.kill_orphaned_agents and row['tool'] and row['health'] == 'orphan':
                targets = safe_tree(row, rows)
                if not targets or any(protected(p, rows, excluded) for p in targets):
                    row['action'] = 'protected'
                elif args.apply:
                    row['action'] = signal_tree(row, targets, getattr(signal, args.signal))
                else:
                    row['action'] = 'would signal'
    finally:
        if db:
            db.close()
    report.sort(key=lambda r: (['zombie','orphan','suspect','active','unknown'].index(r['health']), -r['uptime']))
    if args.sort in ('deadest', 'liveliest'):
        report.sort(key=deadness, reverse=args.sort == 'liveliest')
    elif args.sort == 'cpu':
        report.sort(key=lambda r: r.get('recentCpu', r['cpu']), reverse=True)
    elif args.sort == 'age':
        report.sort(key=lambda r: -r['uptime'])
    sources = trace(report, rows, history) if args.tree or args.sources or args.watch else []
    if args.watch:
        timestamp = time.time()
        for row in report + sources:
            row['timestamp'] = timestamp
    if args.verbose:
        for row in report:
            print(f"pid={row['pid']} start={row['start']} ppid={row['ppid']} "
                  f"health={row['health']} recentCpu={row.get('recentCpu')} "
                  f"action={row.get('action')}", file=sys.stderr)
        print(f'scanned={len(rows)} selected={len(report)} sources={len(sources)}', file=sys.stderr)
    report = [{k:v for k,v in r.items() if not k.startswith('_')} for r in report]
    if args.sources:
        report = [dict(source=True, **s) for s in sources] + report
    if args.prune_snapshots:
        report.extend(snapshots(DATA/'link-assistant-agent', args.apply and not any(
            p['tool']=='agent' for p in rows.values())))
    if args.update or args.repair_claude:
        if args.apply and (any(p['tool'] for p in rows.values()) or
                           any(s.get('live') or s.get('status') not in TERMINAL for s in sessions)):
            parser.error('updates and transcript repair require idle agents')
        lock = os.open(Path.home(), os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if args.repair_claude:
                report.append(repair(args.repair_claude, args.apply))
            for tool in args.update or []:
                report.append(update(tool, args.apply))
        finally:
            os.close(lock)
    if args.json:
        print(json.dumps(report), flush=True)
    elif args.host_notation and not args.text:
        print(notation('stringify', report), flush=True)
    else:
        if args.watch:
            print(f'snapshot={time.time()}')
        for row in report:
            print(' '.join(f'{key}={json.dumps(value)}' for key,value in row.items() if key != 'start'))
        sys.stdout.flush()


if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(130)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(str(error))

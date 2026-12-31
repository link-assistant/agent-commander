"""Read-only Linux and macOS process diagnostics and Linux maintenance shared by both monitor-agent entry points."""
import argparse
import hashlib
from collections import Counter
import stat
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

# Cargo concatenates the same modules. The npm worker uses python -I and
# loads only these installed siblings, in the same namespace and order.
if 'process_table' not in globals():
    for module in ('monitor_args', 'monitor_os', 'monitor_evidence', 'monitor_report', 'monitor_timeline', 'monitor_view', 'monitor_inventory'):
        source = Path(__file__).with_name(module + '.py')
        exec(compile(source.read_bytes(), str(source), 'exec'), globals())

DATA = Path(os.getenv('XDG_DATA_HOME') or Path.home() / '.local/share')
TERMINAL = {'executed', 'error', 'completed', 'failed', 'cancelled', 'canceled', 'stopped', 'finished'}


def processes():
    rows = process_table(invocation)
    stamp(rows, boot_id())
    return rows


def born(row):
    return str(row.get('start') or '0').split(':')[-1]


def ancestors(row, rows):
    seen = set()
    while row and row['pid'] not in seen:
        seen.add(row['pid'])
        yield row
        parent = rows.get(row['ppid'])
        if parent and float(born(parent)) > float(born(row)):
            break
        row = parent


def enrich(db, row, details):
    """Only trust an exact session ID. Never attribute a nearby run by time."""
    sid = row['session'] or row.get('requestedId')
    if not sid:
        return
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    for table in ('session_v2', 'session'):
        if table in tables:
            field = 'title' if details else '1'
            entry = db.execute(f'SELECT {field} FROM {table} WHERE id=?', (sid,)).fetchone()
            if entry and details:
                row['title'] = str(entry[0])[:80]
            if entry:
                row['storage'] = 'historical'
                break
    if 'event' in tables:
        active = db.execute('SELECT 1 FROM event WHERE aggregate_id=? AND rowid>'
                            '(SELECT max(rowid)-20000 FROM event) LIMIT 1', (sid,)).fetchone()
        row['db'] = 'historical' if active else 'quiet'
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
        # Select only assistant status fields by default, never fetch message bodies.
        fields = 'data' if details else (
            "json_object('role',json_extract(data,'$.role'),'finish',json_extract(data,'$.finish'),"
            "'error',CASE WHEN json_extract(data,'$.error') IS NOT NULL THEN json_object('name',json_extract(data,'$.error.name')) END)")
        for mid, raw in db.execute(f'SELECT id,{fields} FROM {table} WHERE {col}=? AND json_valid(data) ORDER BY rowid DESC LIMIT 10', (sid,)):
            try:
                msg = json.loads(raw)
            except (ValueError, TypeError):
                continue
            if not isinstance(msg, dict) or msg.get('role') != 'assistant':
                continue
            error = msg.get('error')
            row['stop'] = (error.get('name') if isinstance(error, dict) else None) or (
                'error' if error else msg.get('finish') or 'ok')
            if not details and not re.fullmatch('[A-Za-z_-]{1,40}', str(row['stop'])):
                row['stop'] = 'error'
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


SERVICES = {'server', 'daemon', 'supervisor', 'client', 'connector', 'control', 'proxy', 'status'}


def read_metadata(path, header=False, limit=16384):
    # Refuse devices, FIFOs and symlinks, including user-supplied Pi paths.
    if not stat.S_ISREG(path.lstat().st_mode):
        raise ValueError
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as file:
        info = os.fstat(file.fileno())
        if info.st_uid != os.getuid() or not stat.S_ISREG(info.st_mode):
            raise PermissionError
        raw = file.readline(limit + 1) if header else file.read(limit + 1)
        if len(raw) > limit:
            raise SnapshotError("headerLimit")
        try:
            data = json.loads(raw)
        except RecursionError as error:
            raise ValueError from error
        if not isinstance(data, dict):
            raise ValueError
        return data, info.st_mtime


def boot_id():
    try:
        if sys.platform == 'darwin':
            return subprocess.check_output(['/usr/sbin/sysctl', '-n', 'kern.bootsessionuuid'],
                                           text=True).strip()
        return Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    except (OSError, subprocess.SubprocessError):
        return None


def daemon_record(row, home, boot):
    updater = row['role'] == 'supervisor'
    directory = home / 'app-server-daemon'
    suffix = '-updater.pid' if updater else '.pid'
    try:
        # Codex keeps the old names for standalone releases. A leftover
        # record from the other installation must not hide the current PID.
        results = []
        for prefix in ('daemon', 'app-server'):
            try:
                meta, when = read_metadata(directory / (prefix + suffix))
            except FileNotFoundError:
                continue
            results.append((verify_daemon(row, meta, boot), when, prefix))
        if not results:
            return 'unavailable'
        verified = [item for item in results if item[0] == 'verified']
        status, row['metadataAt'], prefix = (verified or results)[0]
        if verified:
            row['_daemonPrefix'] = prefix
        return status
    except (OSError, ValueError, TypeError):
        return 'unavailable'


def verify_daemon(row, meta, boot):
    try:
        native = meta.get('processIdentity') or meta.get('linuxProcessIdentity') or {}
        if not isinstance(native, dict):
            raise ValueError
        if 'startSeconds' in native:
            start = f"macos:{native['startSeconds']}.{int(native['startMicroseconds']):06}"
        else:
            start = str(native.get('startTicks', meta.get('start')))
        if meta.get('pid') != row['pid'] or start != row['start']:
            return 'unverified' if start == 'None' else 'stale'
        if any(value != boot or not boot for value in
               [src[k] for src in (meta, native) for k in ('bootId', 'boot') if k in src]):
            return 'stale'
        if 'startTicks' in native and not native.get('bootId'):
            return 'unverified'
        if 'uniqueId' in native:
            info = ctypes.create_string_buffer(56)
            if sys.platform != 'darwin' or ctypes.CDLL('/usr/lib/libproc.dylib').proc_pidinfo(
                    row['pid'], 17, 1, info, len(info)) != len(info):
                return 'unverified'
            if struct.unpack_from('Q', info, 16)[0] != native['uniqueId']:
                return 'stale'
        return 'verified'
    except (OSError, KeyError, ValueError, TypeError):
        return 'unavailable'


def control_socket(row, home):
    names = row.get('_socketNames', set())
    if row.get('role') == 'supervisor':
        path = home / 'app-server-daemon' / (row.get('_daemonPrefix', 'daemon') + '-updater.sock')
    elif row.get('_endpoint'):
        path = Path(row['_endpoint'])
        if not path.is_absolute() and row.get('_cwd'):
            path = row['_cwd'] / path
    else:
        path = home / 'app-server-control/app-server-control.sock'
    if names and path.is_absolute():
        # Codex can bind a private socket using a hash of the canonical
        # rendezvous path. Neither the path nor the socket name is reported.
        canonical_path = os.path.realpath(path.parent) + '/' + path.name
        digest = hashlib.sha256(os.fsencode(canonical_path)).hexdigest()
        if str(path) in names or canonical_path in names or any(Path(n).name == digest for n in names):
            return 'observed'
    if row.get('unavailable') or row.get('unresolvedSockets'):
        return 'unavailable'
    return 'not observed'


def classify(row, sessions):
    matches = matching(row, sessions)
    if row['state'].startswith('Z'):
        return 'zombie'
    if (row.get('_liveExecutor') or row.get('api') in ('busy', 'retry') or row.get('activity') == 'active' or
            any(not terminal(s) for _, s in matches)):
        return 'active'
    if row['ppid'] == 1 and not row.get('inferred') and row.get('role') not in SERVICES:
        confirmed = (len(matches) == 1 and matches[0][0] == row.get('session') and
                     matches[0][1].get('tool') and not blocked(row, confirmed_task=True))
        return 'orphan' if confirmed else 'suspect'
    if row['state'].startswith(('D', 'T')) or row.get('stop') not in (None, 'ok', 'stop', 'length'):
        return 'suspect'
    return 'unknown'


def blocked(row, confirmed_task=False):
    if not row.get('start') or ('hostBoot' in row and not row['hostBoot']):
        return 'unverifiable process generation'
    if row.get('executableEvidence') in ('name-only', 'unverified', 'inaccessible', 'unknown-wrapper'):
        return 'unverified executable'
    if row.get('lifecycle') == 'live':
        return 'running turn' if row.get('turnActivity') == 'running' else 'live task between turns' if row.get('turnActivity') == 'idle' else 'live task'
    if row.get('role') in SERVICES:
        return 'service or attached client'
    if row.get('listening') or row.get('peers'):
        return 'listener or connected peer'
    if row.get('unavailable') or row.get('unresolvedSockets'):
        return 'incomplete process or socket evidence'
    if row.get('ambiguous') or row.get('inferred') or row.get('activity') == 'active':
        return 'ambiguous, inferred or active session'
    if row.get('tool') and not confirmed_task and not any(
            (a['source'] == 'sessions' and a['activity'] in ('historical', 'idle')) or
            (a['source'] == 'launcher' and a['activity'] == 'idle')
            for a in row.get('associations', [])):
        return 'no confirmed idle or terminal evidence'
    if row.get('tool') and (not row.get('session') or row.get('session') == row.get('sourceId')):
        return 'unresolved agent session'


def activity(row):
    states = {a['activity'] for a in row['associations']}
    if row.get('ambiguous'):
        return 'ambiguous'
    if 'active' in states or row.get('api') in ('busy', 'retry'):
        return 'active'
    if row.get('api') == 'idle' or 'idle' in states:
        return 'connected-idle' if row.get('peers') or row['role'] in SERVICES else 'idle'
    if 'historical' in states or row.get('storage') == 'historical' or row.get('db') == 'historical':
        return 'historical'
    return 'unavailable'


def safe_tree(row, rows):
    targets = [p for p in rows.values() if row in ancestors(p, rows)]
    for target in targets:
        if target['pid'] in (1, os.getpid()) or blocked(target):
            return []
        if target is not row:
            if target.get('health') == 'active' or (target['tool'] and target['session'] != row['session']):
                return []
    return targets


def signal_tree(row, targets, sig, refresh, idle=False, excluded=(), explicit=None):
    # Pin process identity across the final check and signal. Never kill a
    # whole shared shell group or use an unverified PID fallback.
    handles = {}
    try:
        for target in targets:
            handles[target['pid']] = os.pidfd_open(target['pid'])
        fresh = processes()
        if not refresh:
            return []
        refresh(fresh)
        root = fresh.get(row['pid'])
        for target in targets:
            current = fresh.get(target['pid'])
            if (not current or identity(current) != identity(target) or protected(current, fresh, excluded)
                    or any(current.get(k) != target.get(k) for k in
                           ('ppid', 'tool', 'name', 'launcher', 'tty', '_ttyNr', '_image', '_script',
                            'executableEvidence', 'session', 'threadId', 'turnId', 'role', 'instance',
                            'requestedId', 'sourceId', 'health'))):
                return []
        if explicit:
            # Only a single pinned PID can override idle and orphan protections.
            if set(handles) != {row['pid']} or not explicit(fresh, root):
                return []
            signal.pidfd_send_signal(handles[row['pid']], sig)
            return list(handles)
        if not root or any(p.get('health') == 'active' or p.get('role') in SERVICES
                           for p in ancestors(root, fresh)):
            return []
        if not idle:
            current_root = fresh.get(row['pid'])
            if not current_root or current_root['ppid'] != 1 or current_root.get('health') != 'orphan':
                return []
            current_tree = {p['pid'] for p in fresh.values() if current_root in ancestors(p, fresh)}
            if current_tree != set(handles):
                return []
        if idle and (any(p['ppid'] == row['pid'] for p in fresh.values()) or
                     fresh.get(row['pid'], {}).get('_ticks') != row['_ticks']):
            return []
        if any(blocked(fresh[pid]) for pid in handles):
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
    return row['pid'], row['start'], row.get('hostBoot')


def measure(rows, previous):
    for pid, row in rows.items():
        old = previous.get(pid)
        if row['start'] and old and ('hostBoot' not in row or row['hostBoot']) and identity(old) == identity(row) and all(
                old.get(k) == row.get(k) for k in ('ppid', 'name', 'launcher', 'tool')):
            elapsed = row['_time'] - old['_time']
            ticks = row['_ticks'] - old['_ticks']
            if elapsed > 0 and ticks >= 0:
                row['recentCpu'] = ticks * 100 / (1 if sys.platform == 'darwin' else os.sysconf('SC_CLK_TCK')) / elapsed


def node(row):
    return {k: row[k] for k in ('pid', 'start', 'ppid', 'tty', 'name', 'launcher', 'tool', 'session',
                                'prompt', 'title', 'message', 'health', 'inferred', 'role', 'activity',
                                'associations', 'hostBoot', 'requestedSelector', 'selectorKind', 'threadId', 'turnId',
                                'processHealth', 'lifecycle', 'turnActivity', 'transport', 'maintenance', 'observedAt', 'ambiguous', 'unavailable', 'missing', 'instance') if k in row}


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
        if not row['start']:
            continue
        record = history.setdefault(identity(row), {})
        row['new'] = 'origin' not in record
        origin = record.setdefault('origin', row['ancestors'])
        if list(map(identity, origin)) != list(map(identity, row['ancestors'])):
            row['firstAncestors'] = origin
        for parent in path:
            if not parent['start']:
                continue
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


def idle_actions(args, report, rows, excluded, refresh=None):
    parents = {r['ppid'] for r in rows.values()} | {os.getpid(), 1}
    remaining = args.kill_idle
    excluded.update(p['pid'] for p in rows.values() if p.get('health') == 'active' or p.get('role') in SERVICES)
    for row in sorted(report, key=deadness):
        reason = idle_reason(row, rows, parents, excluded, args)
        if not reason and not remaining:
            reason = 'selection limit reached'
        if reason:
            row.update(action='protected', reason=reason)
            continue
        row.update(action='would signal', reason='idle leaf within CPU and age limits')
        if args.apply:
            row['action'] = signal_tree(row, [row], getattr(signal, args.signal), refresh, idle=True, excluded=excluded)
            if not row['action']:
                row.update(action='changed', reason='identity, task, peers or process tree changed')
        remaining -= 1


def explicit_block(row, rows, excluded):
    if row['pid'] in (1, os.getpid(), os.getppid()) or row in ancestors(rows.get(os.getpid()), rows):
        return 'PID 1, monitor or calling process'
    if protected(row, rows, excluded):
        return 'explicitly protected subtree'
    if (not row.get('start') or not row.get('hostBoot') or not row.get('_image') or
            'generationChanged' in row.get('_warnings', ())):
        return 'unverifiable process identity'
    if row['state'].startswith('Z'):
        return 'zombie'
    if not hasattr(os, 'pidfd_open') or not hasattr(signal, 'pidfd_send_signal'):
        return 'Linux pidfd support required'


def explicit_action(args, parser, report, rows, excluded, refresh):
    if len(report) != 1:
        parser.error(f'expected exactly one target, matched {len(report)}. Refine selectors or use --kill-pid')
    row = report[0]
    reason = explicit_block(row, rows, excluded)
    if reason:
        if args.apply:
            parser.error('refusing to signal: ' + reason)
        row.update(action='protected', reason=reason)
        return
    row.update(action='would signal', reason='explicit single-process selection', signal=args.signal)
    if not args.apply:
        return

    def recheck(fresh, current):
        matches = select_rows(args, fresh)
        return (len(matches) == 1 and matches[0] is current and
                not explicit_block(current, fresh, excluded))

    sent = signal_tree(row, [row], getattr(signal, args.signal), refresh, explicit=recheck)
    if not sent:
        parser.error('target identity, protection or selector match changed, refusing to signal')
    row['action'] = sent


def target_options(args, parser):
    if args.kill_pid is not None:
        if len(args.kill_pid) != 1 or args.kill_pid[0] <= 1:
            parser.error('--kill-pid requires one PID greater than 1')
        args.kill_pid = args.kill_pid[0]
    args.targeted = args.kill or args.kill_pid is not None
    for key in ('tty', 'role', 'session'):
        for value in getattr(args, key) or []:
            if not value or value == 'null':
                parser.error(f'--{key} requires a nonempty value')
            args.match.append(([key], value))
    if args.targeted and (args.pid or not (args.kill_pid or args.match or args.name or args.tool)):
        parser.error('use --kill-pid or --kill with a selector. --pid is inspection only')
    if (args.targeted or args.match) and (args.kill_idle is not None or args.kill_orphaned_agents or
            args.update or args.prune_snapshots or args.repair_claude or args.port):
        parser.error('explicit selectors cannot be combined with other maintenance or --port')
    if args.match and args.apply and not args.targeted:
        parser.error('selectors are read-only without --kill or --kill-pid')


def positive(value):
    number = float(value)
    if not 0 < number < float('inf'):
        raise argparse.ArgumentTypeError('expected a finite positive interval')
    return number


def main():
    parser = argparse.ArgumentParser(prog="monitor-agent", description=__doc__, allow_abbrev=False)
    parser.add_argument('--diagnose', action='store_true', help='all passive views and causal timeline')
    parser.add_argument('--inventory', action='store_true', help='inspect recorded sessions independently of processes')
    parser.add_argument('--store', action='append', default=[], metavar='TOOL=PATH', help='limit inventory to these native stores')
    parser.add_argument('--search', default='', help='literal native ID substring')
    parser.add_argument('--offset', type=int, default=0, help='per-store inventory offset')
    parser.add_argument('--limit', type=int, default=50, help='per-store page size (1-500)')
    parser.add_argument('--status-port', type=int, help='trusted loopback status port for one explicit OpenCode store')
    parser.add_argument('--history', type=Path, help='read an owner-only event journal')
    parser.add_argument('--record', type=Path, help='record bounded history in a private directory')
    parser.add_argument('--events', type=Path, help='read owner-only provider or OS adapter events')
    parser.add_argument('--width', type=int, help='terminal columns')
    parser.add_argument('--forest', action='store_true', help='include visible descendants and distinct parent identities')
    parser.add_argument('--sockets', action='store_true', help='include passive socket topology')
    parser.add_argument('--local-detail', action='store_true', help='include loopback ports and diagnostic paths')
    parser.add_argument('--coverage', action='store_true', help='include structured observation counts')
    parser.add_argument('--strict', action='store_true', help='fail after reporting incomplete coverage')
    parser.add_argument('--native', action='store_true', help='inspect native process/session bindings')
    parser.add_argument('--home-evidence', action='store_true', help='verify Codex service ownership and inspect retained history')
    parser.add_argument('--tree', action='store_true', help='include complete visible ancestor paths')
    parser.add_argument('--root', type=int, help='restrict to a PID and its descendants')
    parser.add_argument('--sources', action='store_true', help='rank launchers by observed descendants')
    parser.add_argument('--tool', action='append', choices=sorted(TOOLS))
    parser.add_argument('--name', action='append', help='exact process name, including non-agents')
    parser.add_argument('--watch', type=positive, metavar='SECONDS', help='repeat snapshots')
    parser.add_argument('--count', type=int, help='stop watch after N reports')
    parser.add_argument('--sample', type=positive, metavar='SECONDS', help='measure recent CPU')
    parser.add_argument('--sort', choices=['deadest', 'liveliest', 'cpu', 'age'])
    parser.add_argument('--kill-pid', type=int, action='append', metavar='PID',
                        help='preview signalling one PID, including connected clients (Linux, --apply to execute)')
    parser.add_argument('--kill', action='store_true',
                        help='preview signalling exactly one matching process, overriding idle protection')
    parser.add_argument('--tty', action='append', help='exact controlling terminal, e.g. tty1 or pts/2')
    parser.add_argument('--role', action='append', help='exact process or tree role')
    parser.add_argument('--session', action='append', help='exact resolved session ID')
    parser.add_argument('--match', type=feature_selector, action='append', default=[], metavar='FIELD=VALUE',
                        help='match a public process field, e.g. transport=connected or binding.status=bound (repeat for AND)')
    parser.add_argument('--kill-idle', type=int, metavar='N', help='select up to N deadest idle leaves')
    parser.add_argument('--max-cpu', type=float, default=0.1)
    parser.add_argument('--min-age', type=int, default=60, help='minimum idle cleanup age in seconds')
    parser.add_argument('--protect-pid', type=int, action='append', help='protect a subtree')
    parser.add_argument('--host-notation', action='store_true', help=argparse.SUPPRESS)
    output = parser.add_mutually_exclusive_group()
    output.add_argument('--lino', action='store_true', help='emit Links Notation')
    output.add_argument('--human', action='store_true', help='readable diagnostic view')
    output.add_argument('--json', action='store_true', help='emit JSON instead of Links Notation')
    output.add_argument('--text', action='store_true', help='key=value rows or a readable --forest')
    parser.add_argument('--verbose', action='store_true')
    parser.add_argument('--pid', action='append', type=int)
    parser.add_argument('--sessions', help='Hive Mind session array in LiNo or JSON, inline or file')
    parser.add_argument('--db', type=Path)
    parser.add_argument('--details', action='store_true', help='include private title, prompt and message excerpts')
    parser.add_argument('--port', type=int, help='local OpenCode server port')
    parser.add_argument('--kill-orphaned-agents', action='store_true')
    parser.add_argument('--signal', choices=['SIGTERM','SIGINT','SIGKILL'], default='SIGTERM')
    parser.add_argument('--prune-snapshots', action='store_true')
    parser.add_argument('--repair-claude', type=Path, metavar='TRANSCRIPT.jsonl')
    parser.add_argument('--update', choices=sorted(TOOLS - {'pi'}), action='append')
    parser.add_argument('--apply', action='store_true', help='execute requested maintenance (default dry run)')
    args = parser.parse_args()
    args.store = [s.split('=', 1) for s in args.store]
    if any(len(s) != 2 or s[0] not in TOOLS or not s[1] for s in args.store):
        parser.error('expected --store TOOL=PATH')
    if not 0 <= args.offset < 2**63 or not 1 <= args.limit <= 500 or len(args.search) > 128:
        parser.error('invalid inventory page or search')
    if args.status_port is not None and (not 1 <= args.status_port <= 65535 or len(args.store) != 1
                                         or args.store[0][0] != 'opencode'):
        parser.error('--status-port requires exactly one trusted --store opencode=PATH')
    args.inventory |= bool(args.store or args.search or args.offset or args.limit != 50)
    if args.inventory and args.details:
        parser.error('inventory excludes private details')
    args.diagnose |= args.inventory
    target_options(args, parser)
    bare = not (set(sys.argv[1:]) - {'--host-notation'})
    args.diagnose |= bool(args.human or args.record or args.history or args.events or
                          bare or (args.text and args.forest))
    if args.diagnose:
        args.sockets = args.forest = args.native = args.home_evidence = True
        args.human = not (args.json or args.lino)
    args.sockets |= args.local_detail
    args.graph = args.forest or args.sockets or args.coverage or args.strict
    if (args.graph or args.home_evidence or args.native) and (
            args.targeted or args.apply or args.kill_idle or args.kill_orphaned_agents or args.update or
            args.repair_claude or args.prune_snapshots or args.port):
        parser.error('passive diagnostics cannot be combined with maintenance or --port')
    if sys.platform == 'darwin':
        if args.targeted or args.kill_idle or args.kill_orphaned_agents or args.update or args.prune_snapshots or args.repair_claude or args.apply:
            parser.error('macOS supports read-only diagnostics only')
    elif not sys.platform.startswith('linux') or not Path('/proc/self/stat').exists():
        parser.error('requires macOS or Linux procfs and procps')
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
    incomplete = False
    iteration = 0
    while True:
        rows = processes()
        if previous is not None:
            measure(rows, previous)
        incomplete |= snapshot(args, parser, rows, history, previous)
        iteration += 1
        if not args.watch or iteration == args.count:
            break
        previous = rows
        time.sleep(args.watch)
    if incomplete and args.strict:
        sys.exit(2)


def notation(op, data):
    # Only the trusted worker issues codec requests. Session files are data.
    print('@notation ' + json.dumps(dict(op=op, data=data)), flush=True)
    reply = json.loads(sys.stdin.readline())
    if 'error' in reply:
        raise ValueError(reply['error'])
    return reply['value']


def inspect_rows(args, parser, rows):
    sessions = []
    if args.sessions:
        text = args.sessions if args.sessions.lstrip().startswith(('(', '[')) else Path(args.sessions).read_text(encoding='utf-8')
        sessions = notation('parse', text) if args.host_notation else json.loads(text)
    if not isinstance(sessions, list) or not all(isinstance(s, dict) for s in sessions):
        parser.error('expected a LiNo or JSON array of task records')
    boot = boot_id()
    if any('_boot' in r and r['_boot'] != boot for r in rows.values()):
        boot = None
    stamp(rows, boot)
    for row in rows.values():
        row['_localDetail'] = getattr(args, 'local_detail', False)
        row['_native'] = getattr(args, 'native', False)
    records = launches(rows, boot)
    for pid, entries in records.items():
        row = rows[pid]
        if not row['tool'] and not row.get('executableEvidence'):
            row.update(tool=entries[0][0]['tool'], role='connector')
    selected = {pid for pid, row in rows.items() if row['tool'] or pid in (args.pid or [])
                or row['name'] in (args.name or [])}
    if getattr(args, 'kill_pid', None) in rows:
        selected.add(args.kill_pid)
    selected.update(s['pid'] for s in sessions if isinstance(s.get('pid'), int) and s['pid'] in rows)
    if args.kill_orphaned_agents or getattr(args, 'forest', False) or getattr(args, 'match', None):
        selected.update(rows)
    if selected:
        observe_files(rows, selected)
    if getattr(args, 'apply', False):
        counts = getattr(rows, 'counts', {})
        if not boot or any(counts.get(key) for key in ('failed', 'malformed', 'denied', 'changed')):
            parser.error('incomplete process generation or process table, refusing maintenance')
    api = None
    if args.port:
        try:
            api = status(args.port)
        except (OSError, ValueError, http.client.HTTPException) as exc:
            if args.verbose:
                print('status unavailable', type(exc).__name__, file=sys.stderr)
    for pid in selected:
        row = rows[pid]
        prepare(row, records.get(pid, []), sessions, boot, args.details)
        if row['tool'] == 'opencode' and not row.get('ambiguous'):
            key = row['session'] or row.get('requestedId')
            if not full_id('opencode', key):
                key = None
            if args.port and api is None:
                row['unavailable'] = 'status lookup failed'
            if api is not None and key:
                entry = api.get(key)
                if isinstance(entry, dict) and entry.get('type') in ('busy', 'retry', 'idle'):
                    row['api'] = entry['type']
                    associate(row, key, 'opencode-api', 'idle' if entry['type'] == 'idle' else 'active',
                              row['observedAt'])
            if (key or row.get('_native')) and not getattr(args, 'inventory', False):
                env = row.get('_env', {})
                root = env.get('XDG_DATA_HOME') or (Path(env['HOME']) / '.local/share' if env.get('HOME') else DATA)
                path = args.db or Path(root) / 'opencode/opencode.db'
                try:
                    with native_db(path) as db:
                        if key:
                            enrich(db, row, args.details and bool(row['session']))
                        elif row.get('_native'):
                            row['nativeBinding'] = 'shared database has no verified PID binding'
                            row['storage'] = 'visible'
                            for table in ('session_v2', 'session'):
                                if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone():
                                    sample = db.execute(f'SELECT id FROM {table} ORDER BY id LIMIT 129').fetchall()
                                    row['storedSessions'] = [sid for sid, in sample[:128] if full_id('opencode', sid)]
                                    row['storageTruncated'] = len(sample) > 128
                                    break
                except (sqlite3.Error, OSError, ValueError, TypeError) as exc:
                    row['storage'] = 'unavailable'
                    warning(row, 'unreadable')
                    if row.get('_native'):
                        row['nativeBinding'] = 'database absent or denied, no supported PID registry'
                    if args.verbose:
                        print('database unavailable', type(exc).__name__, file=sys.stderr)
    for pid in selected:
        row = rows[pid]
        parent = rows.get(row['ppid'])
        if (row['tool'] and parent and parent.get('tool') == row['tool'] and
                parent.get('session') and not parent.get('inferred') and
                not row['session'] and not row.get('ambiguous') and
                row.get('request', 'fresh') == 'fresh' and parent.get('launcher') and
                parent.get('instance') == row.get('instance') and parent.get('role') == 'cli'):
            row['inferred'] = True
            associate(row, parent['session'], 'parent', 'inferred', row['observedAt'])
        if row['role'] in ('daemon', 'server'):
            service_channels(row, rows, sessions)
        if row['tool'] == 'codex':
            if row.get('daemonMetadata') == 'verified':
                row['relatedServices'] = sorted(p for p in selected if p != pid and
                    rows[p].get('daemonMetadata') == 'verified' and rows[p].get('instance') == row['instance'])
            if getattr(args, 'home_evidence', False) and row['role'] in ('daemon', 'supervisor', 'server'):
                home_evidence(row, rows)
        if parent and parent.get('launcher') and parent.get('tool') == row['tool'] and row['tool']:
            parent['_wrapsAgent'] = True
    for pid in selected:
        diagnostics(rows[pid], sessions)
    return sessions


def snapshot(args, parser, rows, history, previous=None):
    sessions = inspect_rows(args, parser, rows)
    report = select_rows(args, rows)
    for row in report:
        row['_reported'] = True
    excluded = set(args.protect_pid or [])
    def refresh(fresh):
        if args.targeted and previous is not None:
            measure(fresh, previous)
        inspect_rows(args, parser, fresh)
    if args.targeted:
        explicit_action(args, parser, report, rows, excluded, refresh)
    if args.kill_idle:
        idle_actions(args, report, rows, excluded, refresh)
    for row in report:
        if args.kill_orphaned_agents and row['tool'] and row['health'] == 'orphan':
            targets = safe_tree(row, rows)
            if not targets or any(protected(p, rows, excluded) for p in targets):
                row['action'] = 'protected'
            elif args.apply:
                row['action'] = signal_tree(row, targets, getattr(signal, args.signal), refresh, excluded=excluded) or 'changed'
            else:
                row['action'] = 'would signal'
    report.sort(key=lambda r: (['zombie','orphan','suspect','active','unknown'].index(r['health']), -r['uptime']))
    if args.sort in ('deadest', 'liveliest'):
        report.sort(key=deadness, reverse=args.sort == 'liveliest')
    elif args.sort == 'cpu':
        report.sort(key=lambda r: r.get('recentCpu', r['cpu']), reverse=True)
    elif args.sort == 'age':
        report.sort(key=lambda r: -r['uptime'])
    sources = trace(report, rows, history) if args.tree or args.sources or args.watch else []
    if args.watch and previous is not None and hasattr(rows, 'counts'):
        rows.counts['departed'] = sum(pid not in rows or identity(r) != identity(rows[pid])
                                      for pid, r in previous.items() if r.get('_reported'))
    if args.watch:
        timestamp = time.time()
        for row in report + sources:
            row['timestamp'] = timestamp
    if args.verbose:
        for row in report:
            print(f"pid={row['pid']} start={row['start']} ppid={row['ppid']} "
                  f"tty={row.get('tty') or '-'} role={row['role']} activity={row['activity']} health={row['health']} recentCpu={row.get('recentCpu')} "
                  f"action={row.get('action')}", file=sys.stderr)
        print(f'scanned={len(rows)} selected={len(report)} sources={len(sources)}', file=sys.stderr)
    graph = graph_report(args, rows, report, sources, previous)
    if getattr(args, 'inventory', False):
        graph['inventory'] = inventory(args, rows, graph)
    report = [{k:v for k,v in r.items() if not k.startswith('_')} for r in report]
    if args.sources and not args.graph:
        report = [dict(source=True, **s) for s in sources] + report
    if args.prune_snapshots:
        report.extend(snapshots(DATA/'link-assistant-agent', args.apply and not any(
            p['tool']=='agent' for p in rows.values())))
    if args.update or args.repair_claude:
        if args.apply and (any(p['tool'] for p in rows.values()) or
                           any(not terminal(s) for s in sessions)):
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
    if args.graph:
        if not args.forest:
            graph['rows'] = report
        report = graph
    if args.human:
        human_view(graph, args.width or shutil.get_terminal_size().columns)
        sys.stdout.flush()
    elif args.json:
        print(json.dumps(report), flush=True)
    elif args.host_notation and not args.text:
        print(notation('stringify', report), flush=True)
    elif args.graph:
        print_graph(report)
        sys.stdout.flush()
    else:
        if args.watch:
            print(f'snapshot={time.time()}')
        for row in report:
            print(' '.join(f'{key}={json.dumps(value)}' for key,value in row.items()))
        sys.stdout.flush()
    return not graph['coverage']['complete']


if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(130)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(f'monitor failed ({type(error).__name__})')

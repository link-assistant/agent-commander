def native_files(row):
    """An open transcript is historical context, never proof of a turn."""
    tool = row['tool']
    files = row.get('_files', set())
    if tool == 'codex':
        for path in sorted(files):
            if rollout_path(path) and (path.name.startswith('rollout-') or 'sessions' in path.parts):
                rollout(row, path)
        return
    requested = None
    if tool == 'pi' and row.get('_sessionFile'):
        path = Path(row['_sessionFile'])
        if not path.is_absolute() and row.get('_cwd'):
            path = row['_cwd'] / path
        if path.is_absolute():
            requested = Path(os.path.normpath(path))
            files = files | {requested}
        else:
            row['storage'] = 'unavailable'
    for path in files:
        sid = None
        try:
            if tool == 'pi' and (path == requested or (path.suffix == '.jsonl' and 'sessions' in path.parts)):
                header, when = read_metadata(path, header=True)
                if header.get('type') != 'session':
                    continue
                sid = header.get('id')
                if path == requested:
                    if full_id(tool, sid):
                        row['sourceId' if row['request'] == 'fork' else 'requestedId'] = sid
            elif tool == 'gemini' and 'chats' in path.parts and path.suffix == '.jsonl':
                header, when = read_metadata(path, header=True)
                sid = header.get('sessionId')
            else:
                if tool == 'claude' and 'projects' in path.parts and path.suffix == '.jsonl':
                    sid = path.stem
                elif tool in ('gemini', 'qwen') and 'chats' in path.parts:
                    sid = path.stem if not path.stem.startswith('session-') else None
                elif tool in ('agent', 'opencode') and 'session' in path.parts and path.suffix in ('.json', '.lino'):
                    sid = path.stem
                elif tool in ('agy', 'antigravity') and 'conversations' in path.parts and path.suffix == '.pb':
                    sid = path.stem
                if not sid:
                    continue
                when = path.stat().st_mtime
            if full_id(tool, sid):
                associate(row, sid, 'session-file', 'historical', when)
            elif sid:
                warning(row, 'invalidId')
        except (OSError, ValueError, TypeError):
            row['storage'] = 'unavailable'
            warning(row, 'unreadable')


def associate(row, sid, source, activity, when, peer=None, **metadata):
    item = dict(sessionId=sid, source=source, activity=activity, observedAt=when, **metadata)
    if peer:
        item['peerPid'] = peer
    if item not in row['associations']:
        row['associations'].append(item)
    return item


def canonical(tool):
    return 'agy' if tool == 'antigravity' else tool


def warning(row, reason):
    warnings = row.setdefault('evidenceWarnings', [])
    if reason not in warnings:
        warnings.append(reason)


def stamp(rows, boot):
    for row in rows.values():
        row['hostBoot'] = opaque(('monitor-agent', boot)) if boot else None
        row['_boot'] = boot


def rollout_path(path):
    return re.search(r'\.jsonl(?:[.-]\d+)?$', path.name)


def rollout(row, path, retained=False, formal=False):
    """Only the first bounded session_meta object can bind thread to session."""
    try:
        header, when = read_metadata(path, header=True, limit=262144)
        if header.get('type') != 'session_meta':
            warning(row, 'missingHeader')
            return
        payload = header.get('payload')
        if not isinstance(payload, dict):
            raise ValueError
        thread = payload.get('id')
        session = payload.get('session_id')
        if not full_id('codex', thread) or ('session_id' in payload and not full_id('codex', session)):
            raise ValueError
        role = payload.get('thread_source')
        if role not in ('guardian_review', 'subagent', 'user', 'review', 'cli', 'vscode', 'exec'):
            role = 'unknown'
        names = re.findall(UUID, path.name)
        filename = 'match' if thread in names else 'conflict' if names else 'renamed'
        if filename == 'conflict':
            warning(row, 'filenameConflict')
        if not session:
            warning(row, 'legacyHeader')
        locks = [p for p in row.get('_files', ()) if p.parent.name == 'thread-writer-locks'
                 and p.name == thread + '.lock']
        home = row.get('_home')
        writer = any(home is None or p == home / 'thread-writer-locks' / p.name for p in locks)
        data = dict(threadId=thread, threadSource=role, filename=filename,
                    header='verified' if session else 'legacy', writerLock=writer,
                    confidence='header+writer' if writer else 'header')
        if retained:
            provider = payload.get('model_provider')
            matched = formal and provider == 'formalai' and payload.get('model', 'formal-ai') in (
                'formal-ai', 'formalai/formal-ai')
            row['retained'].append(dict(sessionId=session, source='retained-rollout', activity='historical',
                                        observedAt=when, formalAI=matched, **data))
            if formal and not matched:
                warning(row, 'providerMismatch')
        else:
            associate(row, session, 'rollout-header', 'historical', when, **data)
    except FileNotFoundError:
        warning(row, 'missingHeader')
    except OSError:
        warning(row, 'unreadable')
    except (ValueError, TypeError):
        warning(row, 'malformedHeader')


def formal_config(home):
    import tomllib
    path = home / 'config.toml'
    if not stat.S_ISREG(path.lstat().st_mode):
        raise ValueError
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
        info = os.fstat(f.fileno())
        if info.st_uid != os.getuid() or not stat.S_ISREG(info.st_mode) or info.st_size > 131072:
            raise PermissionError
        config = tomllib.loads(f.read(131073).decode())
    provider = config.get('model_providers', {}).get('formalai', {})
    return (config.get('model_provider') == 'formalai' and
            config.get('model') in ('formal-ai', 'formalai/formal-ai') and
            provider.get('name') == 'formal-ai server' and provider.get('wire_api') == 'responses' and
            provider.get('env_key') == 'FORMAL_AI_API_KEY' and
            str(provider.get('base_url', '')).rstrip('/').endswith('/api/openai/v1'))


def home_evidence(row, rows):
    """Prove service ownership independently of history and client assignments."""
    home = row.get('_home')
    evidence = row['homeEvidence'] = dict(ownership='unverified', originalLauncher='unknown',
                                          integration='unverified', history='unavailable')
    row['retained'] = []
    if not home:
        warning(row, 'missingHome')
        return
    try:
        if not home.is_absolute() or home.resolve(strict=True) != home or home.stat().st_uid != os.getuid():
            raise PermissionError
        if any((home / name).is_symlink() for name in ('app-server-daemon', 'app-server-control')):
            raise PermissionError
        try:
            formal = formal_config(home)
        except (ImportError, ValueError, TypeError, AttributeError, OSError):
            formal = False
            warning(row, 'missingProvider')
    except (OSError, RuntimeError, ValueError, ImportError, TypeError, AttributeError):
        warning(row, 'unreadableHome')
        return
    pair = None
    for other in rows.values():
        if other.get('tool') != 'codex' or other.get('_home') != home:
            continue
        supervisor, daemon = (row, other) if row['role'] == 'supervisor' else (other, row)
        if (supervisor.get('role') == 'supervisor' and daemon.get('role') == 'daemon' and
                daemon['ppid'] == supervisor['pid'] and float(born(daemon)) >= float(born(supervisor)) and
                all(not r.get('_endpoint') or Path(r['_endpoint']).parent == home / 'app-server-control'
                    for r in (supervisor, daemon)) and
                supervisor.get('_executable') and supervisor['_executable'] == daemon.get('_executable') and
                all(r.get('daemonMetadata') == 'verified' and r.get('controlSocket') == 'observed'
                    and not r.get('unavailable') and r.get('hostBoot') for r in (supervisor, daemon))):
            pair = supervisor, daemon
            break
    if pair:
        evidence.update(ownership='verified', supervisor=endpoint_identity(pair[0]),
                        daemon=endpoint_identity(pair[1]), proof='executable, parent, PID records and control sockets')
    # Limit directory fanout as well as bytes per file. Do not follow links.
    remaining = 2048
    headers = 0
    pending = [(home / 'sessions', 0), (home / 'archived_sessions', 0)]
    evidence['history'] = 'complete'
    while pending:
        directory, depth = pending.pop()
        try:
            if directory.is_symlink():
                raise PermissionError
            with os.scandir(directory) as entries:
                for entry in entries:
                    remaining -= 1
                    if remaining < 0 or headers >= 128:
                        evidence['history'] = 'bounded'
                        warning(row, 'historyLimit')
                        pending.clear()
                        break
                    if entry.is_symlink():
                        warning(row, 'symlinkSkipped')
                        evidence['history'] = 'partial'
                    elif entry.is_dir(follow_symlinks=False):
                        if depth < 5:
                            pending.append((Path(entry.path), depth + 1))
                        else:
                            warning(row, 'historyLimit')
                            evidence['history'] = 'bounded'
                    elif rollout_path(Path(entry.name)) and entry.is_file(follow_symlinks=False):
                        headers += 1
                        rollout(row, Path(entry.path), retained=True, formal=formal)
                        if len(row['retained']) < headers:
                            evidence['history'] = 'partial'
        except FileNotFoundError:
            continue
        except OSError:
            warning(row, 'unreadableHome')
            evidence['history'] = 'partial'
    if formal and any(item['formalAI'] for item in row['retained']):
        evidence['integration'] = 'formal-ai'
    elif not formal:
        warning(row, 'missingProvider')


BINDINGS = {
    'codex': 'app-server thread event or exec JSON',
    'claude': 'Claude PID registry or stream-json',
    'agent': 'Agent session event',
    'opencode': 'OpenCode client session event',
    'qwen': 'Qwen IO or stream-json',
    'gemini': 'Gemini session event',
    'pi': 'Pi RPC or session event',
    'agy': 'Antigravity conversation event',
}


def native_binding(row):
    """Claude publishes a per-process registry on supported versions."""
    tool = canonical(row['tool'])
    if tool != 'claude':
        return 'no supported passive PID registry'
    if not row.get('_home'):
        return 'home unavailable'
    try:
        directory = row['_home'] / 'sessions'
        if directory.is_symlink():
            raise PermissionError
        record, when = read_metadata(directory / f"{row['pid']}.json")
        sid = record.get('sessionId')
        if record.get('pid') != row['pid'] or not full_id(tool, sid):
            raise ValueError
        if not generation_matches(row, record, require_start=False):
            warning(row, 'stale')
            return 'stale PID registry'
        if 'start' not in record:
            # Reject entries created by an earlier occupant of this PID.
            started = record.get('startedAt')
            if not isinstance(started, (int, float)) or not row.get('_created'):
                return 'registry lacks verifiable creation time'
            if started > 1e11:
                started /= 1000
            if not row['_created'] <= started <= min(time.time()+1, when+1):
                warning(row, 'stale')
                return 'stale PID registry'
        associate(row, sid, 'native-registry', 'observed', when)
        return 'observed'
    except FileNotFoundError:
        return 'PID registry absent'
    except OSError:
        warning(row, 'denied')
        return 'PID registry denied'
    except (ValueError, TypeError):
        warning(row, 'malformed')
        return 'malformed PID registry'


def generation_matches(row, record, require_start=True):
    if not row.get('start') or ('_boot' in row and not row['_boot']):
        return False
    if (require_start or 'start' in record) and str(record.get('start')) != row['start']:
        return False
    for key, expected in [('boot', row.get('_boot')), ('bootId', row.get('_boot')),
                          ('hostBoot', row.get('hostBoot'))]:
        if key in record and (not expected or record[key] != expected):
            return False
    return not any(k in record for k in ('generation', 'host', 'boot_id'))


def extra_ids(tool, record):
    result = {}
    for key in ('threadId', 'turnId', 'subagentId', 'clientTurnId'):
        if key in record:
            value = record[key]
            if not full_id(tool, value):
                raise ValueError
            result[key] = value
    return result


def matching(row, sessions):
    """Single trust boundary for resolution, private excerpts and both cleanup paths."""
    matches = []
    sid = row.get('session')
    unbound = set()
    for record in sessions:
        key = record.get('sessionId')
        if record.get('pid') != row['pid']:
            if 'pid' not in record and valid_id(key):
                unbound.add(key)
            continue
        try:
            if not generation_matches(row, record):
                warning(row, 'staleGeneration')
                raise ValueError
            tool = row.get('tool')
            if not tool and record.get('live'):
                # Protect a live executor without assigning it a provider identity.
                row['_liveExecutor'] = True
                continue
            if not full_id(tool, key):
                warning(row, 'invalidId')
                raise ValueError
            extra_ids(tool, record)
            if (canonical(record.get('tool')) != canonical(tool) or
                    ('provider' in record and canonical(record['provider']) != canonical(tool)) or
                    record.get('schema', 2) not in (1, 2) or
                    ('instance' in record and record['instance'] != row.get('instance')) or
                    key == row.get('sourceId') or record.get('inferred') or record.get('ambiguous') or
                    record.get('source') in ('fork', 'fork-source', 'argv', 'alias', 'parent', 'socket-peer') or
                    (sid and key != sid and row.get('role') not in SERVICES)):
                raise ValueError
            if 'observedAt' in record:
                when = record['observedAt']
                if not isinstance(when, (int, float)) or not -1 <= time.time() - when <= 300:
                    warning(row, 'stale')
                    raise ValueError
            matches.append((key, record))
        except (ValueError, TypeError, OverflowError):
            row['ambiguous'] = True
    if unbound.intersection({sid, *(key for key, _ in matches)}):
        row['ambiguous'] = True
    if len(matches) > 1 and (row.get('role') not in SERVICES or len({k for k, _ in matches}) != len(matches)):
        row['ambiguous'] = True
    return matches


def terminal(record):
    return not record.get('live') and isinstance(record.get('status'), str) and record['status'] in TERMINAL


def launches(rows, boot):
    records = {}
    counts = Counter(enumerated=0, validated=0, stale=0, malformed=0, denied=0, unreadable=0)
    if hasattr(rows, 'counts'):
        rows.launchCounts = counts
    try:
        for path in (Path.home() / '.agent-commander/monitor').iterdir():
            if path.suffix != '.json':
                continue
            counts['enumerated'] += 1
            try:
                pid = int(path.name.split('-', 1)[0])
                if pid not in rows or not rows[pid].get('start'):
                    counts['stale'] += 1
                    continue
                data, when = read_metadata(path)
                if not boot or data.get('pid') != pid or data.get('start') != rows[pid]['start'] or data.get('boot') != boot:
                    counts['stale'] += 1
                    continue
                tool = data['tool']
                if tool == 'codex' and 'schema' not in data and 'sessionId' in data:
                    data['threadId'] = data.pop('sessionId')
                if (tool not in TOOLS or data.get('schema', 2) != 2 or
                        not full_id(tool, data.get('sessionId') or data.get('threadId'))):
                    raise ValueError
                extra_ids(tool, data)
                records.setdefault(pid, []).append((data, when))
                counts['validated'] += 1
            except (KeyError, ValueError, TypeError):
                counts['malformed'] += 1
            except PermissionError:
                counts['denied'] += 1
            except OSError:
                counts['unreadable'] += 1
    except FileNotFoundError:
        pass
    except OSError:
        counts['denied'] += 1
    return records


def prepare(row, records, sessions, boot, details):
    now = time.time()
    stamp({row['pid']: row}, boot)
    row.update(observedAt=now, associations=[], role=row.get('role', 'process'))
    env = row.get('_env', {})
    tool = row['tool']
    if env.get('HOME') or (tool == 'codex' and env.get('CODEX_HOME')) or (
            tool == 'claude' and env.get('CLAUDE_CONFIG_DIR')):
        home = Path(env.get('HOME', '/'))
        if tool == 'claude':
            home = Path(env.get('CLAUDE_CONFIG_DIR') or home / '.claude')
        if tool in ('opencode', 'agent'):
            home = Path(env.get('XDG_DATA_HOME') or home / '.local/share')
        if tool == 'codex':
            home = Path(env.get('CODEX_HOME') or home / '.codex')
            if not home.is_absolute() and row.get('_cwd'):
                home = row['_cwd'] / home
            home = Path(os.path.normpath(home))
            if row['role'] in ('server', 'daemon', 'supervisor'):
                row['daemonMetadata'] = daemon_record(row, home, boot) if home.is_absolute() else 'unavailable'
                if row['daemonMetadata'] == 'stale':
                    warning(row, 'stale')
            row['controlSocket'] = control_socket(row, home)
        row['_home'] = Path(os.path.normpath(home))
        row['instance'] = hashlib.sha256(os.fsencode(row['_home'])).hexdigest()[:16]
    if tool == 'codex':
        row.setdefault('controlSocket', 'unavailable')
        if row['role'] in ('server', 'daemon', 'supervisor'):
            row.setdefault('daemonMetadata', 'unavailable')
    if (not row.get('start') or not boot or row.get('executableEvidence') in
            ('unverified', 'name-only', 'inaccessible', 'unknown-wrapper') or
            'generationChanged' in row.get('_warnings', ())):
        row.update(session=None, ambiguous=True)
        warning(row, 'unverifiableIdentity')
        return
    native_files(row)
    if row.get('_native') and tool:
        row['nativeBinding'] = native_binding(row)
    if row.get('requestedId') and full_id(tool, row['requestedId']):
        associate(row, None, 'session-header' if row.get('sessionFile') else 'argv',
                  'requested', now, requestedId=row['requestedId'])
    if row.get('sourceId') and full_id(tool, row['sourceId']):
        associate(row, None, 'fork-source', 'historical', now, sourceId=row['sourceId'])
    for data, when in records:
        sid = data.get('sessionId')
        try:
            if canonical(data['tool']) != canonical(tool) or (sid is not None and not full_id(tool, sid)):
                raise ValueError
            metadata = extra_ids(tool, data)
            if not sid and 'threadId' not in metadata:
                raise ValueError
        except (ValueError, KeyError):
            row['ambiguous'] = True
            continue
        state = data.get('activity')
        if not -1 <= now - when <= 300:
            warning(row, 'stale')
            state = 'observed'
        elif state not in ('active', 'idle'):
            state = 'observed'
        associate(row, sid, 'launcher', state, when, **metadata)
    matches = matching(row, sessions)
    for key, record in matches:
        if terminal(record):
            state = 'historical'
        elif record.get('status') == 'idle':
            state = 'idle'
        elif record.get('status') in ('active', 'busy', 'running', 'retry'):
            state = 'active'
        else:
            state = 'observed'
        associate(row, key, 'sessions', state, record.get('observedAt', now), **extra_ids(tool, record))
    bound = [a for a in row['associations'] if a['source'] in ('launcher', 'sessions', 'native-registry')]
    ids = {a['sessionId'] for a in bound if a.get('sessionId')}
    threads = {a['threadId'] for a in bound if a.get('threadId')}
    turns = {a['turnId'] for a in bound if a.get('turnId') and a['activity'] == 'active'}
    if row.get('session'):
        if full_id(tool, row['session']):
            ids.add(row['session'])
        else:
            row['ambiguous'] = True
    if tool == 'codex' and threads and matches:
        for key, record in matches:
            if record.get('threadId', key) not in threads:
                row['ambiguous'] = True
    if row.get('request') == 'fork' and (row.get('sourceId') in ids | threads or
            (row.get('sourceId') and not full_id(tool, row['sourceId']) and not records and ids) or
            (not row.get('sourceId') and not records and ids)):
        row['ambiguous'] = True
    if row['role'] not in ('daemon', 'server', 'connector'):
        if len(ids) > 1 or len(threads) > 1 or len(turns) > 1:
            row['ambiguous'] = True
        choice = row.get('requestedId')
        if full_id(tool, choice) and ids | threads and choice not in ids | threads:
            row['ambiguous'] = True
        if row.get('selectorKind') == 'prefix':
            candidates = {value for value in ids | threads if value.startswith(row['requestedSelector'])}
            if ids | threads and len(candidates) != 1:
                row['ambiguous'] = True
    if row.get('ambiguous'):
        row['session'] = None
        return
    if len(threads) == 1:
        row['threadId'] = next(iter(threads))
    if len(turns) == 1:
        row['turnId'] = next(iter(turns))
    if len(ids) == 1:
        row['session'] = next(iter(ids))
        if details and not row.get('inferred') and len(matches) == 1 and isinstance(matches[0][1].get('prompt'), str):
            row['prompt'] = matches[0][1]['prompt'][:160]

"""Bounded native history. Nothing in this module participates in maintenance."""
from contextlib import contextmanager
import itertools

MAX_RECORDS = 10000
STATUS = {'completed', 'interrupted', 'inProgress', 'failed', 'cancelled', 'canceled', 'error',
          'pending', 'running', 'queued', 'idle', 'busy', 'retry', 'stop', 'length', 'success',
          'immediate', 'deferred', 'aborted', 'done', 'tool-calls', 'compacted', 'active', 'closed', 'finished'}


def number(value):
    return value if type(value) in (int, float) and abs(value) < 2**53 else None


def recorded(value):
    return value if isinstance(value, str) and value in STATUS else None


def snapshot_stats(path):
    result = []
    for suffix in ('', '-wal', '-journal'):
        try:
            info = Path(str(path) + suffix).lstat()
        except FileNotFoundError:
            if not suffix:
                raise
            result.append(None)
            continue
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
            raise PermissionError
        result.append((info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns))
    return result


COPY_LIMIT = 256 * 1024**2


class SnapshotError(ValueError):
    pass


def failure_reason(error):
    if isinstance(error, SnapshotError):
        return str(error)
    if isinstance(error, PermissionError):
        return 'accessDenied'
    if isinstance(error, FileNotFoundError):
        return 'vanished'
    if isinstance(error, sqlite3.Error):
        return getattr(error, 'sqlite_errorname', 'sqliteError')
    if isinstance(error, OSError):
        return 'readError'
    if isinstance(error, json.JSONDecodeError):
        return 'invalidJson'
    return 'invalidMetadata'


def reject(source, reason, locator):
    source['rejected'] = source.get('rejected', 0) + 1
    source['status'] = 'partial'
    source.setdefault('reason', 'rejectedRecords')
    source['diagnosticLimit'] = 64
    if source['rejected'] <= 64:
        source.setdefault('diagnostics', []).append(dict(record=locator, reason=reason))


def clone_database(fd, target):
    # A private copy-on-write clone costs no full database read. Never use a
    # hard link, which would share locks and metadata with the live store.
    if sys.platform == 'darwin':
        import ctypes
        clone = getattr(ctypes.CDLL(None), 'fclonefileat', None)
        return clone is not None and clone(fd, -2, os.fsencode(target), 0) == 0
    try:
        with target.open('xb') as dst:
            fcntl.ioctl(dst, 0x40049409, fd)  # Linux FICLONE
        return True
    except OSError:
        target.unlink(missing_ok=True)
        return False


@contextmanager
def paged_database(target, src, size, source):
    # SQLite owns recovery and WAL checksums. Redirect only reads of the
    # main file. All locks, WAL and shared memory belong to the private DB.
    try:
        import apsw
    except ImportError:
        raise SnapshotError('cloneUnavailableInstallAPSW') from None

    class NamedRow(tuple):
        def __new__(cls, cursor, values):
            row = super().__new__(cls, values)
            row.names = [column[0] for column in cursor.get_description()]
            return row

        def keys(self):
            return self.names

        def __getitem__(self, key):
            return super().__getitem__(self.names.index(key) if isinstance(key, str) else key)

    class Pages(apsw.VFSFile):
        def xRead(self, amount, offset):
            source['pageBytes'] += amount
            if source['pageBytes'] > COPY_LIMIT:
                raise apsw.IOError('page budget')
            data = os.pread(src.fileno(), amount, offset)
            if len(data) != amount and offset + amount <= size:
                raise apsw.IOError('short read')
            return data

    class Snapshot(apsw.VFS):
        def xOpen(self, name, flags):
            if flags[0] & apsw.SQLITE_OPEN_MAIN_DB:
                return Pages('', name, flags)
            return super().xOpen(name, flags)

    with target.open('xb') as shadow:
        shadow.truncate(size)
    source.update(method='paged', pageBytes=0)
    name = 'monitor-' + target.parent.name
    vfs = Snapshot(name, '')
    try:
        db = apsw.Connection(str(target), flags=apsw.SQLITE_OPEN_READWRITE, vfs=name)
        try:
            db.set_row_trace(NamedRow)
            db.config(apsw.SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, 1)
            db.limit(apsw.SQLITE_LIMIT_LENGTH, 2**20)
            db.execute('PRAGMA mmap_size=0')
            yield db
        finally:
            db.close()
    except apsw.Error as exc:
        raise SnapshotError('pageLimit' if source['pageBytes'] > COPY_LIMIT else
                            apsw.mapping_result_codes.get(exc.result, 'sqliteError')) from None
    finally:
        vfs.unregister()


@contextmanager
def native_db(path, source=None):
    from contextlib import ExitStack, closing
    if source is None:
        source = {}
    before = snapshot_stats(path)
    size = before[0][2]
    wal = before[1][2] if before[1] else 0
    source.update(databaseBytes=size, walBytes=wal, copyLimitBytes=COPY_LIMIT, querySeconds=1,
                  method='immutable', recordLimit=MAX_RECORDS)
    if before[2] and before[2][2]:
        raise SnapshotError('hotJournal')
    if wal > COPY_LIMIT:
        raise SnapshotError('walLimit')
    with ExitStack() as stack:
        target = path
        db = None
        if wal:
            target = Path(stack.enter_context(tempfile.TemporaryDirectory())) / 'snapshot'
            source['method'] = 'copy'
            for suffix, length in (('-wal', wal), ('', size)):
                fd = os.open(str(path) + suffix, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                src = stack.enter_context(os.fdopen(fd, 'rb'))
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_size != length:
                    raise SnapshotError('snapshotChanged')
                if not suffix and size + wal > COPY_LIMIT:
                    if clone_database(fd, target):
                        source['method'] = 'clone'
                    else:
                        db = stack.enter_context(paged_database(target, src, size, source))
                    continue
                with open(str(target) + suffix, 'xb') as dst:
                    while length:
                        block = src.read(min(length, 65536))
                        if not block:
                            raise SnapshotError('snapshotChanged')
                        dst.write(block)
                        length -= len(block)
            if before != snapshot_stats(path):
                raise SnapshotError('snapshotChanged')
        if db is None:
            uri = target.absolute().as_uri() + '?mode=ro' + ('' if wal else '&immutable=1')
            db = stack.enter_context(closing(sqlite3.connect(uri, uri=True, timeout=0.1)))
            db.row_factory = sqlite3.Row
            if hasattr(db, 'setlimit'):
                db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 2**20)
        until = time.monotonic() + 1
        db.set_progress_handler(lambda: time.monotonic() > until, 1000)
        db.execute('PRAGMA trusted_schema=OFF')
        db.execute('PRAGMA query_only=ON')
        db.execute('BEGIN')
        try:
            yield db
        finally:
            if before != snapshot_stats(path):
                raise SnapshotError('snapshotChanged')


def schema(db, store, names):
    tables = {}
    for name in names:
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? "
                      "AND upper(sql) NOT LIKE 'CREATE VIRTUAL%'", (name,)).fetchone():
            tables[name] = {r[1] for r in db.execute(f'PRAGMA table_info("{name}")')}
    store['schemas'].append(dict(userVersion=db.execute('PRAGMA user_version').fetchone()[0],
                                 schemaVersion=db.execute('PRAGMA schema_version').fetchone()[0],
                                 tables=sorted(tables)))
    return tables


def fields(columns, names):
    return ','.join(f'"{k}"' if k in columns else f'NULL AS "{k}"' for k in names.split())


def latest(db, tables, table, key, value, names, order):
    columns = tables.get(table, set())
    if key not in columns:
        return {}
    sort = ','.join(k + ' DESC' for k in order.split() if k in columns)
    if not sort:
        return {}
    query = f'SELECT {fields(columns, names)} FROM {table} WHERE {key}=? ORDER BY {sort} LIMIT 1'
    return dict(db.execute(query, (value,)).fetchone() or {})


def open_sessions(db, tables, store, args):
    for table in ('session_v2', 'session'):
        if 'id' not in tables.get(table, set()):
            continue
        cols = tables[table]
        where = ' WHERE instr(id, ?) > 0'
        params = (args.search,)
        total = db.execute(f'SELECT count(*) FROM {table}' + where, params).fetchone()[0]
        store['total'] = total
        selected = fields(cols, 'id parent_id time_created time_updated time_archived time_compacting time_compacted time_busy time_idle time_suspended fork_session_id')
        query = f'SELECT {selected} FROM {table}' + where + ' ORDER BY id LIMIT ? OFFSET ?'
        for row in db.execute(query, (*params, args.limit, args.offset)):
            sid = row['id']
            if not full_id('opencode', sid):
                reject(store['sources']['database'], 'invalidSessionId', opaque(sid))
                if 'invalid ID' not in store['warnings']:
                    store['warnings'].append('invalid ID')
                continue
            parent = row['parent_id']
            item = dict(sessionId=sid, parentSessionId=parent if full_id('opencode', parent) else None,
                        createdAt=number(row['time_created']), updatedAt=number(row['time_updated']),
                        archivedAt=number(row['time_archived']), archived=bool(row['time_archived']) if 'time_archived' in cols else None,
                        compactedAt=number(row['time_compacted']), compactingAt=number(row['time_compacting']),
                        recordedStatus=None, source=table)
            item.update(lastBusyAt=number(row['time_busy']), lastIdleAt=number(row['time_idle']),
                        suspendedAt=number(row['time_suspended']))
            if full_id('opencode', row['fork_session_id']):
                item['forkSessionId'] = row['fork_session_id']
            if 'session_id' in tables.get('session_inbox', set()):
                item['queueCount'] = db.execute('SELECT count(*) FROM session_inbox WHERE session_id=?',
                                                (sid,)).fetchone()[0]
            prefix = 'session_' if table == 'session_v2' else ''
            for kind in ('input', 'inbox', 'message', 'part', 'event'):
                name = next((n for n in (prefix + kind, kind, 'session_' + kind) if n in tables), kind)
                columns = tables.get(name, set())
                key = next((k for k in ('session_id', 'aggregate_id', 'sessionid') if k in columns), None)
                if not key:
                    continue
                order = ','.join(k + ' DESC' for k in ('seq', 'enqueued_seq', 'time_created', 'id', 'message_id', 'ordinal') if k in columns)
                if not order:
                    continue
                expr = fields(columns, 'time_created time_updated status created delivery')
                if 'data' in columns:
                    expr += """, CASE WHEN json_valid(data) THEN
                        coalesce(json_extract(data,'$.finish'),json_extract(data,'$.state.status'),
                                 json_extract(data,'$.status.type'),json_extract(data,'$.status')) END AS outcome,
                        CASE WHEN json_valid(data) THEN json_extract(data,'$.time.completed') END AS ended,
                        CASE WHEN json_valid(data) THEN json_extract(data,'$.error') IS NOT NULL END AS failed"""
                entry = dict(db.execute(f'SELECT {expr} FROM {name} WHERE {key}=? ORDER BY {order} LIMIT 1',
                                        (sid,)).fetchone() or {})
                if entry:
                    state = recorded(entry['status']) or recorded(entry['delivery']) or recorded(entry.get('outcome'))
                    item[kind] = dict(status=state, createdAt=number(entry['time_created']) or number(entry['created']),
                                      updatedAt=number(entry['time_updated']), endedAt=number(entry.get('ended')),
                                      errorPresent=bool(entry['failed']) if entry.get('failed') is not None else None)
                    if kind == 'message':
                        item['recordedStatus'] = state
            store['items'].append(item)
        return
    raise ValueError


def bounded_rows(rows, source):
    for index, row in enumerate(rows):
        if index >= MAX_RECORDS:
            source.update(status='partial', reason='recordLimit')
            break
        yield row


def codex_state(db, tables, records, source, args):
    cols = tables.get('threads', set())
    if 'id' not in cols:
        raise SnapshotError('unsupportedSchema')
    selected = fields(cols, 'id session_id root_thread_id archived archived_at created_at updated_at created_at_ms updated_at_ms')
    query = f'SELECT {selected} FROM threads'
    result = db.execute(query + f' ORDER BY id LIMIT {MAX_RECORDS+1}')
    if full_id('codex', args.search):
        # Seek exact IDs before bounded enumeration without sorting the full table.
        match = 'id=?' + (' OR session_id=?' if 'session_id' in cols else '')
        params = (args.search,) * match.count('?')
        direct = db.execute(query + f' WHERE {match} ORDER BY id LIMIT {MAX_RECORDS}', params)
        result = itertools.chain(direct, (row for row in result if row['id'] != args.search and
                                          row['session_id'] != args.search))
    for row in bounded_rows(result, source):
        tid = row['id']
        if not full_id('codex', tid):
            reject(source, 'invalidThreadId', opaque(tid))
            continue
        item = records.setdefault(tid, dict(threadId=tid))
        if full_id('codex', row['session_id']):
            if item.get('sessionId') and item['sessionId'] != row['session_id']:
                item['conflict'] = True
            item['sessionId'] = row['session_id']
        if full_id('codex', row['root_thread_id']):
            item['rootThreadId'] = row['root_thread_id']
        item.update(source='threads', archived=bool(row['archived']) if row['archived'] is not None else None,
                    archivedAt=number(row['archived_at']), createdAt=number(row['created_at_ms']) or number(row['created_at']),
                    updatedAt=number(row['updated_at_ms']) or number(row['updated_at']))
        edge = latest(db, tables, 'thread_spawn_edges', 'child_thread_id', tid, 'parent_thread_id status', 'parent_thread_id')
        if full_id('codex', edge.get('parent_thread_id')):
            item.update(parentThreadId=edge['parent_thread_id'], subagentId=tid, spawnStatus=recorded(edge['status']))


def codex_history(db, tables, records, source, args):
    cols = tables.get('thread_turns', set())
    if not {'thread_id', 'turn_id', 'rollout_ordinal', 'status'} <= cols:
        raise SnapshotError('unsupportedSchema')
    selected = fields(cols, 'turn_id client_turn_id root_turn_id status started_at completed_at rollout_ordinal')
    error = next((k for k in ('error_json', 'error') if k in cols), None)
    if error:
        selected += f', {error} IS NOT NULL AS failed'
    if source['databaseBytes'] + source['walBytes'] > COPY_LIMIT:
        # Seek known page and writer IDs without a global DISTINCT scan.
        targets = [tid for tid in sorted(records) if args.search in tid or
                   args.search in (records[tid].get('sessionId') or '')]
        ids = list(targets[args.offset:args.offset + args.limit])
        if full_id('codex', args.search):
            ids.insert(0, args.search)
            if not targets and not db.execute('SELECT 1 FROM thread_turns WHERE thread_id=? LIMIT 1',
                                              (args.search,)).fetchone():
                for field in ('turn_id', 'client_turn_id', 'root_turn_id'):
                    if field in cols:
                        found = db.execute(f'SELECT thread_id FROM thread_turns WHERE {field}=? LIMIT 1',
                                           (args.search,)).fetchone()
                        if found:
                            ids.insert(0, found[0])
                            break
        ids.extend(sorted(source.pop('_writers', ())))
        if not ids and not records:
            # History can be the only available store. Include enough keys to
            # preserve the caller's offset and signal a subsequent page.
            count = min(args.offset + args.limit + 1, 1024)
            ids.extend(row[0] for row in db.execute(
                'SELECT DISTINCT thread_id FROM thread_turns WHERE instr(thread_id, ?) > 0 '
                'ORDER BY thread_id LIMIT ?', (args.search, count)))
        ids = list(dict.fromkeys(ids))
        source.update(status='targeted', reason='snapshotLimit', targetCount=len(ids), targetLimit=1024,
                      matchedThreads=0)
        tids = ids[:source['targetLimit']]
    else:
        tids = (r[0] for r in db.execute(f'SELECT DISTINCT thread_id FROM thread_turns ORDER BY thread_id LIMIT {MAX_RECORDS+1}'))
        if full_id('codex', args.search) and db.execute(
                'SELECT 1 FROM thread_turns WHERE thread_id=? LIMIT 1', (args.search,)).fetchone():
            tids = itertools.chain([args.search], (tid for tid in tids if tid != args.search))
    for tid in bounded_rows(tids, source):
        if not full_id('codex', tid):
            reject(source, 'invalidThreadId', opaque(tid))
            continue
        turn = db.execute(f'SELECT {selected} FROM thread_turns WHERE thread_id=? '
                          'ORDER BY rollout_ordinal DESC, turn_id DESC LIMIT 1', (tid,)).fetchone()
        if turn is None:
            continue
        turn = dict(turn)
        if 'matchedThreads' in source:
            source['matchedThreads'] += 1
        item = records.setdefault(tid, dict(threadId=tid, source='thread_turns'))
        state = recorded(turn['status'])
        if not state:
            reject(source, 'unknownTurnStatus', opaque(tid))
        item.update(recordedStatus=state, interrupted=state == 'interrupted' if state else None,
                    startedAt=number(turn['started_at']), endedAt=number(turn['completed_at']),
                    errorPresent=bool(turn['failed']) if error else None, ordinal=number(turn['rollout_ordinal']))
        for field, key in [('turn_id', 'turnId'), ('client_turn_id', 'clientTurnId'), ('root_turn_id', 'rootTurnId')]:
            if full_id('codex', turn[field]):
                item[key] = turn[field]
        check = latest(db, tables, 'thread_history_projection_state', 'thread_id', tid,
                       'next_rollout_byte_offset next_rollout_ordinal', 'thread_id')
        offset = number(check.get('next_rollout_byte_offset'))
        ordinal = number(check.get('next_rollout_ordinal'))
        item.update(projectionOffset=offset, nextOrdinal=ordinal)
        if offset is not None and item.get('rolloutCount') == 1:
            item['staleProjection'] = offset < item['rolloutBytes']
        if ordinal is not None and item['ordinal'] is not None and ordinal <= item['ordinal']:
            item['staleProjection'] = True


def codex_queue(db, tables, records, source, args):
    if 'thread_id' not in tables.get('queued_items', set()):
        raise SnapshotError('unsupportedSchema')
    result = db.execute(f'SELECT thread_id,count(*) FROM queued_items GROUP BY thread_id ORDER BY thread_id LIMIT {MAX_RECORDS+1}')
    if full_id('codex', args.search):
        direct = db.execute('SELECT thread_id,count(*) FROM queued_items WHERE thread_id=? GROUP BY thread_id',
                            (args.search,))
        result = itertools.chain(direct, (row for row in result if row[0] != args.search))
    for tid, n in bounded_rows(result, source):
        if not full_id('codex', tid):
            reject(source, 'invalidThreadId', opaque(tid))
            continue
        records.setdefault(tid, dict(threadId=tid, source='queued_items'))['queueCount'] = n


def agent_paths(env):
    home = Path(env.get('HOME') or Path.home())
    root = Path(env.get('XDG_DATA_HOME') or home / '.local/share') / 'link-assistant-agent'
    return root / 'api-cache/sessions/session', root / 'storage/session'


def store_path(tool, env):
    home = Path(env.get('HOME') or Path.home())
    data = Path(env.get('XDG_DATA_HOME') or home / '.local/share')
    if tool == 'agent':
        current, legacy = agent_paths(env)
        return legacy if not current.exists() and legacy.exists() else current
    return {'codex': Path(env.get('CODEX_HOME') or home / '.codex'),
            'opencode': data / 'opencode/opencode.db',
            'claude': Path(env.get('CLAUDE_CONFIG_DIR') or home / '.claude') / 'projects',
            'gemini': home / '.gemini/tmp', 'qwen': home / '.qwen/projects',
            'pi': Path(env.get('PI_CODING_AGENT_DIR') or home / '.pi/agent') / 'sessions',
            'agy': home / '.gemini/antigravity/conversations'}[tool]


def log_paths(root, store, source):
    pending = [root]
    budget = MAX_RECORDS * 2
    while pending:
        folder = pending.pop()
        if folder.is_symlink():
            raise PermissionError
        with os.scandir(folder) as stream:
            entries = sorted(itertools.islice(stream, budget + 1), key=lambda e: e.name)
        budget -= len(entries)
        if budget < 0:
            source.update(status='partial', reason='entryLimit')
            store['warnings'].append('directory scan limit')
            return
        for entry in entries:
            if entry.is_dir(follow_symlinks=False):
                pending.append(Path(entry.path))
            elif entry.is_file(follow_symlinks=False):
                yield Path(entry.path)


def agent_header(path, sid):
    # The v1 writer emits identity and optional parent links before the fields.
    # Read only those duplets. Payload values may contain prompts or credentials.
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
            raise PermissionError
        lines = [f.readline(1024).decode().strip() for _ in range(6)]
        if not (lines[1].startswith(f'{sid}: agent.session ') and
                lines[2] == f'{sid}.record: agent.session-record.v1 {sid}'):
            raise ValueError
        prefix = f'{sid}.parentID: agent.parent-session '
        if lines[5].startswith(prefix):
            parent = lines[5][len(prefix):]
            if (not full_id('agent', parent) or parent == sid or
                    f.readline(1024).decode().strip() != f'{sid}.parentID-link: {sid} {sid}.parentID'):
                raise ValueError
            return parent
    return None


def log_record(tool, path, records):
    if path.suffix not in ('.jsonl', '.json', '.lino', '.pb') and not rollout_path(path):
        return
    if tool == 'codex' and not rollout_path(path):
        return
    if tool in ('gemini', 'qwen') and 'chats' not in path.parts and not path.name.startswith('session-'):
        return
    if tool == 'qwen' and path.suffix == '.json' and re.fullmatch(UUID + r'\..+', path.stem):
        # Per-transcript sidecars include telemetry, prompts and attribution.
        return
    info = path.lstat()
    if info.st_uid != os.getuid():
        raise PermissionError
    header = {}
    if rollout_path(path) or path.suffix == '.json':
        header, _ = read_metadata(path, header=bool(rollout_path(path)), limit=262144)
    if tool == 'codex':
        if header.get('type') != 'session_meta' or not isinstance(header.get('payload'), dict):
            raise SnapshotError('missingSessionMeta')
        data = header['payload']
        tid = data.get('id')
        if not full_id(tool, tid):
            raise SnapshotError('invalidThreadId')
        item = records.setdefault(tid, dict(threadId=tid, source='rollout', rolloutCount=0))
        item['rolloutCount'] += 1
        if item['rolloutCount'] == 1:
            item['rolloutBytes'] = info.st_size
        else:
            item.pop('rolloutBytes', None)
        sid = data.get('session_id')
        if full_id(tool, sid):
            if item.get('sessionId') and item['sessionId'] != sid:
                item['conflict'] = True
                item.pop('sessionId')
            if not item.get('conflict'):
                item['sessionId'] = sid
        item['lastFileUpdate'] = max(info.st_mtime, item.get('lastFileUpdate', 0))
        return
    sid = header.get('sessionId') or header.get('session_id') or path.stem
    if tool in ('pi', 'agent'):
        sid = header.get('id', sid)
    if not full_id(tool, sid):
        return
    parent = None
    if tool == 'agent':
        parent = agent_header(path, sid) if path.suffix == '.lino' else header.get('parentID')
    item = records.setdefault(sid, dict(sessionId=sid, source=path.suffix[1:]))
    if info.st_mtime < item.get('lastFileUpdate', 0):
        return
    item.update(lastFileUpdate=info.st_mtime, recordedStatus=recorded(header.get('status')))
    if tool == 'agent':
        item['parentSessionId'] = parent if full_id(tool, parent) else None
    if path.suffix == '.jsonl':
        if tool == 'qwen' and path.stem == sid:
            try:
                meta, _ = read_metadata(path.with_suffix('.recency.json'))
                if full_id(tool, meta.get('turnId')):
                    item['turnId'] = meta['turnId']
                    item['turnSource'] = 'recency'
            except FileNotFoundError:
                pass
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
            f.seek(max(0, info.st_size - 65536))
            lines = f.read(65536).splitlines()
        for raw in reversed(lines[-32:]):
            try:
                event = json.loads(raw)
            except (ValueError, RecursionError):
                continue
            if not isinstance(event, dict):
                continue
            message = event.get('message')
            state = recorded(event.get('status'))
            if tool == 'claude' and event.get('isApiErrorMessage') is True:
                item.update(errorPresent=True, recordedStatus='error')
                break
            if isinstance(message, dict):
                state = state or recorded(message.get('stopReason')) or recorded(message.get('stop_reason'))
            if state or event.get('turnId'):
                if full_id(tool, event.get('turnId')):
                    item['turnId'] = event['turnId']
                item['recordedStatus'] = state
                if state == 'error':
                    item['errorPresent'] = True
                break


def read_store(tool, path, args, store):
    if tool == 'opencode':
        source = store['sources']['database'] = dict(status='complete')
        with native_db(path, source) as db:
            tables = schema(db, store, ('session_v2', 'session', 'session_input', 'session_message',
                                        'session_part', 'session_inbox', 'input', 'message', 'part', 'event'))
            open_sessions(db, tables, store, args)
        return
    records = {}
    if not path.is_dir() or path.is_symlink():
        raise FileNotFoundError
    folders = [path] if tool != 'codex' else [path / 'sessions', path / 'archived_sessions']
    for folder in folders:
        name = 'records' if tool != 'codex' else folder.name
        source = store['sources'][name] = dict(
            status='complete' if folder.is_dir() else 'absent', entryLimit=MAX_RECORDS * 2, headerLimitBytes=262144)
        if folder.is_dir():
            try:
                files = list(log_paths(folder, store, source))
            except OSError as exc:
                source.update(status='unavailable', reason=failure_reason(exc))
                store['warnings'].append('directory inaccessible')
                continue
            for file in files:
                try:
                    log_record(tool, file, records)
                except (OSError, ValueError, TypeError, RecursionError) as exc:
                    reject(source, failure_reason(exc), opaque(str(file.relative_to(path))))
                    if source['rejected'] == 1:
                        store['warnings'].append(name + ': ' + source['reason'])
    if tool == 'codex':
        for prefix, adapter, names in [
                ('state', codex_state, ('threads', 'thread_spawn_edges')),
                ('queue', codex_queue, ('queued_items',)),
                ('thread_history', codex_history, ('thread_turns', 'thread_history_projection_state'))]:
            candidates = [p for p in itertools.islice(path.glob(prefix + '_*.sqlite'), 100)
                          if re.fullmatch(prefix + r'_\d+\.sqlite', p.name)]
            source = store['sources'][prefix] = dict(status='absent')
            if not candidates:
                continue
            file = max(candidates, key=lambda p: int(p.stem.split('_')[-1]))
            try:
                source.update(status='complete', version=file.stem)
                with native_db(file, source) as db:
                    tables = schema(db, store, names)
                    store['schemas'][-1]['version'] = file.stem
                    # Stage this database until its post-read identity check passes.
                    staged = {key: value.copy() for key, value in records.items()}
                    if prefix == 'thread_history':
                        source['_writers'] = store.get('_writers', ())
                    adapter(db, tables, staged, source, args)
                records = staged
            except (sqlite3.Error, OSError, ValueError, TypeError) as exc:
                if store['schemas'] and store['schemas'][-1].get('version') == file.stem:
                    store['schemas'].pop()
                source.pop('matchedThreads', None)
                source.update(status='unavailable', reason=failure_reason(exc))
            source.pop('_writers', None)
            if source['status'] != 'complete':
                store['warnings'].append(prefix + ': ' + source['reason'])

        if store['sources']['queue']['status'] == 'complete':
            for item in records.values():
                item.setdefault('queueCount', 0)
        for tid, item in records.items():
            parent = item.get('parentThreadId')
            seen = {tid}
            while parent and parent not in seen and len(seen) < 128:
                seen.add(parent)
                ancestor = records.get(parent, {})
                if not ancestor.get('parentThreadId'):
                    item.setdefault('rootThreadId', parent)
                    break
                parent = ancestor['parentThreadId']
            else:
                if parent:
                    item['conflict'] = True
    if len(records) > MAX_RECORDS:
        store['warnings'].append('scan limit')
    items = [item for _, item in sorted(records.items()) if any(
        args.search in (item.get(key) or '') for key in ('threadId', 'sessionId', 'turnId', 'clientTurnId', 'rootTurnId'))]
    store.update(total=len(items), items=items[args.offset:args.offset + args.limit])


def describe_record(item, tool, path, nodes, api, when):
    item.update(observedAt=when, binding='unmatched', processHealth='unknown', currentActivity='unknown',
                freshness='projection behind' if item.get('staleProjection') else 'recorded only',
                nextDiagnostic='Check native events and supply generation-bound --sessions')
    item.setdefault('recordedStatus', None)
    matches = []
    for row in nodes:
        if canonical(row.get('tool')) != tool or row.get('ambiguous') or row.get('inferred'):
            continue
        if row.get('role') in ('daemon', 'server', 'supervisor') or not row.get('_env', {}).get('HOME'):
            continue
        if tool == 'codex' and any(row['_env'].get(k) and Path(row['_env'][k]) != path
                                   for k in ('CODEX_SQLITE_HOME', 'CODEX_ROLLOUT_HOME')):
            continue
        if tool == 'agent' and all(p.exists() for p in agent_paths(row['_env'])):
            # Generation evidence does not choose between coexisting stores.
            continue
        if store_path(tool, row['_env']).absolute() != path.absolute():
            continue
        if item.get('threadId'):
            if row.get('threadId') != item['threadId']:
                continue
            if item.get('sessionId') and row.get('session') and row['session'] != item['sessionId']:
                item['conflict'] = True
        elif row.get('session') != item.get('sessionId'):
            continue
        if row.get('binding', {}).get('status') == 'bound':
            matches.append(row)
    if item.get('conflict') or len(matches) > 1:
        item.update(binding='conflicting', conflict=True)
    elif matches:
        row = matches[0]
        item.update(binding='generation-bound', process=endpoint_identity(row), processHealth=row['processHealth'],
                    currentActivity=row['turnActivity'], activitySource=row['binding']['source'])
    entry = (api or {}).get(item.get('sessionId'))
    if isinstance(entry, dict) and entry.get('type') in ('busy', 'retry', 'idle'):
        item.update(currentActivity=entry['type'], activitySource='opencode-api')
    item['unavailable'] = [k for k in ('sessionId', 'turnId', 'recordedStatus', 'updatedAt', 'queueCount',
                                       'staleProjection') if item.get(k) is None]


def inventory(args, rows, graph):
    requested = [(canonical(t), Path(p).absolute()) for t, p in args.store]
    if not requested:
        for tool in sorted({canonical(t) for t in args.tool or TOOLS}):
            envs = [os.environ] + [r['_env'] for r in rows.values() if canonical(r['tool']) == tool
                                  and r.get('_env', {}).get('HOME')]
            for env in envs:
                if tool == 'codex':
                    # Separate roots may contain reused IDs. Do not join across them.
                    for key in ('CODEX_SQLITE_HOME', 'CODEX_ROLLOUT_HOME'):
                        if env.get(key) and Path(env[key]).is_absolute():
                            requested.append((tool, Path(env[key])))
                if tool == 'agent':
                    paths = [p for p in agent_paths(env) if p.is_absolute() and p.exists()]
                    if paths:
                        requested.extend((tool, p) for p in paths)
                        continue
                path = args.db if tool == 'opencode' and args.db else store_path(tool, env)
                if path.is_absolute() and (path.exists() or args.tool or args.db and tool == 'opencode'):
                    requested.append((tool, path))
    seen = set()
    stores = []
    for tool, path in requested:
        if tool == 'opencode' and path.is_dir():
            path /= 'opencode.db'
        try:
            info = path.lstat()
            key = (tool, info.st_dev, info.st_ino)
        except OSError:
            key = (tool, str(path))
        if key in seen:
            continue
        if len(seen) >= 32:
            graph['coverage']['complete'] = False
            stores[-1]['warnings'].append('store limit')
            stores[-1]['truncated'] = True
            break
        seen.add(key)
        store = dict(provider=tool, storeId=opaque(key), offset=args.offset, limit=args.limit, total=None,
                     schemas=[], sources={}, warnings=[], items=[], observedAt=time.time())
        stores.append(store)
        api = None
        try:
            if tool == 'codex':
                store['_writers'] = {a['threadId'] for r in rows.values() if r.get('_home') == path
                                     for a in r.get('associations', []) + r.get('retained', [])
                                     if a.get('writerLock') and a.get('header') == 'verified'}
            read_store(tool, path, args, store)
            if args.status_port:
                try:
                    api = status(args.status_port)
                except (OSError, ValueError, http.client.HTTPException):
                    api = None
                if api is None:
                    store['warnings'].append('status unavailable')
        except (OSError, ValueError, sqlite3.Error, TypeError, OverflowError, http.client.HTTPException) as exc:
            source = store['sources'].setdefault('database' if tool == 'opencode' else 'store', {})
            source.update(status='unavailable', reason=failure_reason(exc))
            store.update(items=[], total=None)
            store['warnings'].append('store missing, unsupported, changed or inaccessible')
            if args.verbose:
                print(tool, store['storeId'], type(exc).__name__, file=sys.stderr)
        store.pop('_writers', None)
        for detail in store['sources'].values():
            if detail['status'] in ('unavailable', 'targeted', 'partial'):
                detail['nextCheck'] = ('Install APSW in the monitor Python environment or use a clone-capable temporary filesystem'
                                       if detail['reason'] == 'cloneUnavailableInstallAPSW' else
                                       'Retry with --search FULL_THREAD_ID or inspect a stable private snapshot'
                                       if detail.get('version') else 'Check ownership, header format and size using record hashes')
                if args.verbose:
                    print(tool, store['storeId'], detail['reason'], file=sys.stderr)
        if store['warnings']:
            graph['coverage']['complete'] = False
        more = (store['total'] or 0) > args.offset + args.limit
        store.update(truncated=more or bool(store['warnings']), nextOffset=args.offset + args.limit if more else None)
        for item in store['items']:
            describe_record(item, tool, path, rows.values(), api, store['observedAt'])
            if item.get('conflict') or item.get('staleProjection'):
                graph['coverage']['complete'] = False
    return stores

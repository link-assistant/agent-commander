"""Opt-in local CLI supervisor. Only the child's actual parent sends signals."""
import select
import signal
import uuid


def boot_key():
    boot = (subprocess.check_output(['/usr/sbin/sysctl', '-n', 'kern.bootsessionuuid'], text=True)
            if sys.platform == 'darwin' else Path('/proc/sys/kernel/random/boot_id').read_text())
    return hashlib.sha256(str(('monitor-agent', boot.strip())).encode()).hexdigest()[:20]


def private(path, directory=False):
    info = path.lstat()
    if (info.st_uid != os.getuid() or info.st_mode & 0o077 or
            not (stat.S_ISDIR if directory else stat.S_ISREG)(info.st_mode)):
        raise PermissionError


def save_state(root, state):
    with tempfile.NamedTemporaryFile(dir=root, delete=False) as tmp:
        tmp.write(json.dumps(state).encode())
        tmp.flush()
        os.fsync(tmp.fileno())
    os.replace(tmp.name, root / 'state')


def stamp(state, event, **fields):
    if not state.get('generation'):
        return
    raw = dict(node=state['generation'], at=time.time(), kind=event, route='cli',
               source='commander', confidence='observed', tool=state['tool'],
               requestId=state['requestId'], attemptId=state['attemptId'], **fields)
    state['events'].append(clean_event(raw))
    if len(state['events']) > 128:
        del state['events'][0]
        state['dropped'] += 1


def observe_line(state, line):
    try:
        event = json.loads(line)
        if not isinstance(event, dict) or event.get('parent_tool_use_id') or event.get('parentSessionID'):
            return
        keys = dict(sessionId=('session_id', 'sessionID', 'sessionId', 'conversation_id'),
                    threadId=('thread_id', 'threadId'), turnId=('turn_id', 'turnId'),
                    subagentId=('subagentId',))
        ids = {name: event[key] for name, fields in keys.items() for key in fields
               if re.fullmatch(NATIVE_ID, str(event.get(key)))}
        if 'subagentId' in ids:
            stamp(state, 'turn', **ids)
            return
        for key, value in ids.items():
            if key in ('sessionId', 'threadId') and state.get(key, value) != value:
                state['ambiguous'] = True
                return
            state[key] = value
        if event.get('type') in ('step_finish', 'turn.completed', 'result', 'agent_end'):
            state['progressAt'] = time.time()
        if ids:
            stamp(state, 'turn', **ids)
    except (ValueError, TypeError, RecursionError):
        pass


def supervise(root, server, state, options):
    os.setsid()
    os.umask(0o077)
    with open(os.devnull, 'r+b') as null:
        for target in range(3):
            os.dup2(null.fileno(), target)
    try:
        # Input is supplied once on a private, unlinked descriptor. No retry
        # after an uncertain acknowledgement. argv is for non-secret flags.
        with tempfile.TemporaryFile(dir=root) as body:
            body.write(options.get('input', '').encode())
            body.seek(0)
            child = subprocess.Popen([options['executable'], *options.get('args', [])],
                                     cwd=options['workingDirectory'], stdin=body,
                                     stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    except (OSError, ValueError, TypeError, KeyError):
        state.update(status='launch-failed', liveness='exited', accepted=False)
        save_state(root, state)
        return
    state.update(pid=child.pid, generation=generation(dict(hostBoot=state['boot'], pid=child.pid,
                                                          start=current_start(child.pid))),
                 status='running', liveness='live', accepted='unknown')
    stamp(state, 'spawn', parent=state['owner'], owner=state['owner'], policy='private')
    save_state(root, state)
    watched = [server, child.stdout]
    drain_until = time.monotonic() + 0.5
    pending = b''
    discard = False
    while child.poll() is None or len(watched) > 1:
        ready = select.select(watched, [], [], 0.1)[0]
        if child.stdout in ready:
            chunk = os.read(child.stdout.fileno(), 65536)
            if not chunk:
                watched.remove(child.stdout)
                if pending and not discard:
                    observe_line(state, pending)
            else:
                state['activityAt'] = time.time()
                lines = (pending + chunk).split(b'\n')
                pending = lines.pop()
                for line in lines:
                    if not discard:
                        observe_line(state, line)
                    discard = False
                if len(pending) > 262144:
                    discard, pending = True, b''
        if child.returncode is not None:
            # A descendant may keep writing to the inherited pipe.
            if child.stdout not in ready or time.monotonic() > drain_until:
                break
            continue
        drain_until = time.monotonic() + 0.5
        if server in ready:
            with server.accept()[0] as peer:
                try:
                    peer.settimeout(1)
                    request = json.loads(peer.makefile('rb').readline(4096))
                    if request['attemptId'] != state['attemptId'] or request['generation'] != state['generation']:
                        continue
                    action = request['action']
                    sig = {'pause': signal.SIGSTOP, 'resume': signal.SIGCONT,
                           'stop': signal.SIGTERM, 'kill': signal.SIGKILL}.get(action)
                    if sig and child.poll() is None:
                        if state['status'] == 'paused' and action == 'stop':
                            child.send_signal(signal.SIGCONT)
                        child.send_signal(sig)
                        stamp(state, 'signal', signal=sig.name)
                        state['status'] = {'pause': 'paused', 'resume': 'running'}.get(action, 'stopping')
                        save_state(root, state)
                    peer.sendall(json.dumps(state).encode())
                except (ValueError, TypeError, KeyError, OSError):
                    pass
    code = child.wait()
    state.update(status='exited', liveness='exited', exitCode=code if code >= 0 else None,
                 signal=signal.Signals(-code).name if code < 0 else None)
    stamp(state, 'exit', exitCode=state['exitCode'], signal=state['signal'])
    stamp(state, 'reap')
    save_state(root, state)


def start_handle(root, options, previous, lock_fd):
    if options.get('tool') not in FIELDS['tool'].split() or not Path(options['executable']).is_absolute():
        raise ValueError
    attempt = str(uuid.uuid4())
    pid = os.getpid()
    boot = boot_key()
    request = previous['requestId'] if previous else str(uuid.UUID(options.get('requestId', str(uuid.uuid4()))))
    state = dict(requestId=request, attemptId=attempt, tool=options['tool'], boot=boot, events=[],
                 status='starting', liveness='unknown', activityAt=None, progressAt=None, dropped=0)
    if options.get('containerId'):
        if not re.fullmatch('[0-9a-f]{64}', options['containerId']):
            raise ValueError
        state['containerId'] = options['containerId']
    binding = root / ('request-' + request)
    if previous:
        if binding.read_text() != previous['attemptId']:
            raise PermissionError
    elif binding.exists():
        raise PermissionError
    path = root / attempt
    path.mkdir(mode=0o700)
    with socket.socket(socket.AF_UNIX) as server:
        server.bind(attempt + '/control')
        server.listen(4)
        save_state(path, state)
        with tempfile.NamedTemporaryFile(dir=root, delete=False) as tmp:
            tmp.write(attempt.encode())
            tmp.flush()
            os.fsync(tmp.fileno())
        os.replace(tmp.name, binding)
        if not os.fork():
            try:
                os.close(lock_fd)
                pid = os.getpid()
                state['owner'] = generation(dict(hostBoot=boot, pid=pid, start=current_start(pid)))
                supervise(path, server, state, options)
            finally:
                os._exit(0)
    # The requester can exit at any point. The private state still identifies
    # the attempt, including a launch whose acknowledgement never arrived.
    for _ in range(200):
        state = json.loads((path / 'state').read_bytes())
        if state['status'] != 'starting':
            break
        time.sleep(.01)
    return state


def handle(options):
    root = Path(options['directory']).absolute()
    if options['action'] == 'start':
        root.mkdir(mode=0o700, exist_ok=True)
    private(root, True)
    if options['action'] in ('start', 'restart'):
        options['workingDirectory'] = str(Path(options['workingDirectory']).absolute())
    options['directory'] = str(root)
    # Bind relative to the private directory to stay below sockaddr_un limits.
    os.chdir(root)
    lock = os.open('.', os.O_RDONLY)
    fcntl.flock(lock, fcntl.LOCK_EX)
    try:
        return locked_handle(options, lock)
    finally:
        fcntl.flock(lock, fcntl.LOCK_UN)
        os.close(lock)


def locked_handle(options, lock):
    root = Path(options['directory']).absolute()
    action = options['action']
    if action == 'start':
        return start_handle(root, options, None, lock)
    binding = root / ('request-' + str(uuid.UUID(options['requestId'])))
    token = options.get('attemptId')
    if action == 'attach' and not token:
        token = binding.read_text()
    attempt = str(uuid.UUID(token))
    path = root / attempt
    private(path, True)
    private(path / 'state')
    state = json.loads((path / 'state').read_bytes())
    if state['attemptId'] != attempt or state['requestId'] != options['requestId']:
        raise PermissionError
    if state['liveness'] == 'exited':
        if action == 'restart' and not state.get('ambiguous') and state['tool'] == options['tool']:
            if options.get('input') and state.get('accepted') is not False:
                raise PermissionError
            return start_handle(root, options, state, lock)
        if action == 'cleanup':
            (path / 'control').unlink(missing_ok=True)
            (path / 'state').unlink()
            path.rmdir()
            if binding.read_text() == attempt:
                binding.unlink()
        elif action != 'attach':
            raise PermissionError
        return state
    if action not in ('attach', 'stop', 'kill', 'pause', 'resume') or state['boot'] != boot_key():
        raise PermissionError
    try:
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(2)
            client.connect(attempt + '/control')
            client.sendall(json.dumps(dict(action=action, attemptId=attempt, generation=state['generation'])).encode()+b'\n')
            return json.load(client.makefile('rb'))
    except (OSError, ValueError):
        # Exit can close a queued attach between reading state and receiving
        # the reply. Only accept the same owner's committed terminal record.
        # A control request can have been delivered, so never re-send it.
        if action == 'attach':
            private(path / 'state')
            final = json.loads((path / 'state').read_bytes())
            if final['liveness'] == 'exited' and all(
                    final[key] == state[key] for key in ('attemptId', 'requestId', 'generation', 'boot')):
                return final
        raise


try:
    print(json.dumps(handle(json.load(sys.stdin))))
except (ValueError, TypeError, OSError, KeyError, AttributeError):
    print('{"error":"unavailable or unverified run handle"}')
    sys.exit(1)

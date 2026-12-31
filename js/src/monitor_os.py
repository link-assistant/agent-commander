"""Passive same-user process and descriptor observations. Keep raw data private."""
import ctypes
import errno
import hashlib
import ipaddress
import re
from collections import Counter, defaultdict
import os
from pathlib import Path
import socket
import struct
import subprocess
import sys
import time


def mac_start(pid):
    # XNU PROC_PIDTBSDINFO. pbi_start_tvsec/usec are the final two uint64s.
    info = ctypes.create_string_buffer(136)
    if ctypes.CDLL('/usr/lib/libproc.dylib', use_errno=True).proc_pidinfo(pid, 3, 1, info, len(info)) != len(info):
        if ctypes.get_errno() == errno.ESRCH:
            raise ProcessLookupError
        raise PermissionError
    if struct.unpack_from('I', info, 12)[0] != pid or struct.unpack_from('I', info, 20)[0] != os.getuid():
        raise PermissionError
    sec, usec = struct.unpack_from('QQ', info, 120)
    return f'macos:{sec}.{usec:06}'


def mac_args(pid):
    # KERN_PROCARGS2 preserves argv boundaries, including whitespace in prompts.
    buf = ctypes.create_string_buffer(1024 * 1024)
    size = ctypes.c_size_t(len(buf))
    mib = (ctypes.c_int * 3)(1, 49, pid)
    if ctypes.CDLL(None).sysctl(mib, 3, buf, ctypes.byref(size), None, 0):
        raise PermissionError
    count, = struct.unpack_from('i', buf)
    fields = buf.raw[4:size.value].split(b'\0', 1)[1].lstrip(b'\0').split(b'\0')
    return list(map(os.fsdecode, fields[:count])), fields[count:]


def linux_stat(pid):
    return (Path('/proc') / str(pid) / 'stat').read_bytes().rsplit(b')', 1)[1].split()


def current_start(pid, *, sampling=False):
    try:
        return mac_start(pid) if sys.platform == 'darwin' else linux_stat(pid)[19].decode()
    except (ProcessLookupError, FileNotFoundError):
        if sampling:
            raise
        return None
    except (OSError, ValueError, IndexError):
        return None


def mac_seconds(value):
    days, _, rest = value.rpartition('-')
    total = int(days or 0) * 86400
    for factor, field in zip((1, 60, 3600), reversed(rest.split(':'))):
        total += float(field) * factor
    return total


class ProcessTable(dict):
    """Keep sampling failures even when there are no visible rows."""
    def __init__(self):
        super().__init__()
        self.counts = Counter(enumerated=0, validated=0, denied=0, exited=0, malformed=0,
                              unknownWrapper=0, changed=0, failed=0)


def check_executable(row, args, mac, root):
    evidence = row.get('executableEvidence')
    import json
    try:
        if mac:
            path = ctypes.create_string_buffer(4096)
            if ctypes.CDLL('/usr/lib/libproc.dylib').proc_pidpath(row['pid'], path, len(path)) <= 0:
                raise PermissionError
            target = Path(os.fsdecode(path.value))
        else:
            target = Path(os.readlink(root / 'exe'))
        row['_image'] = target
        if evidence not in ('package', 'executable'):
            return
        if evidence == 'package':
            if target.name not in ('node', 'nodejs', 'bun', 'deno'):
                raise ValueError
            # A recognized path is only a candidate until its package is readable.
            script = Path(args[row.pop('_scriptIndex')])
            if not script.is_absolute():
                if mac:
                    raise ValueError
                script = root / 'cwd' / script
            script = script.resolve(strict=True)
            row['_script'] = script
            for directory in list(script.parents)[:5]:
                manifest = directory / 'package.json'
                if manifest.is_file() and not manifest.is_symlink():
                    with manifest.open('rb') as f:
                        package = json.loads(f.read(65536))
                    if isinstance(package, dict) and package.get('name') == row.get('_package'):
                        return
                    break
            raise ValueError
        if row['tool'] == 'opencode' and target.name == 'opencode.exe':
            directory = target.parent.parent
            manifest = directory / 'package.json'
            if (target.parent.name != 'bin' or not manifest.is_file() or manifest.is_symlink()
                    or not target.is_file() or target.is_symlink() or not os.access(target, os.X_OK)):
                raise ValueError
            with manifest.open('rb') as f:
                package = json.loads(f.read(65536))
            bins = package.get('bin') if isinstance(package, dict) else None
            entry = bins.get('opencode') if isinstance(bins, dict) else None
            if (not isinstance(entry, str) or Path(entry) != Path('bin/opencode.exe')
                    or package.get('name') not in ('opencode-ai', '@opencode/cli')
                    or not (directory / entry).samefile(target)
                    or (not mac and not (root / 'exe').samefile(target))
                    or (Path(args[0]).is_absolute() and not Path(args[0]).samefile(target))):
                raise ValueError
            row.update(executableEvidence='package', _package=package['name'], _executable=target)
            return
        alias = (row['tool'] == 'antigravity' and target.name == 'agy' and
                 Path(args[0]).is_absolute() and Path(args[0]).samefile(target))
        if target.name != row['tool'] and not alias and not (
                row['tool'] == 'claude' and 'claude/versions' in str(target)):
            raise ValueError
        row['_executable'] = target
    except (ValueError, OSError, RuntimeError, KeyError, IndexError, RecursionError):
        if evidence not in ('package', 'executable'):
            return
        row.update(executableEvidence='unverified', unavailable='launcher identity unavailable')


def process_table(parse):
    mac = sys.platform == 'darwin'
    fields = 'pid=,ppid=,pcpu=,pmem=,' + ('etime=,time=,' if mac else 'etimes=,') + 'stat=,tty=,comm='
    rows = ProcessTable()
    try:
        lines = subprocess.check_output(
            ['ps', '-ww', '-U' if mac else '-u', str(os.getuid()), '-o', fields],
            env={**os.environ, 'LC_ALL': 'C'}, text=True, errors='replace', stderr=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        rows.counts['failed'] += 1
        return rows
    epoch = None
    if not mac:
        try:
            with open('/proc/stat') as info:
                epoch = next(int(x.split()[1]) for x in info if x.startswith('btime '))
        except (OSError, StopIteration, ValueError, IndexError):
            pass
    for line in lines.splitlines():
        rows.counts['enumerated'] += 1
        try:
            pid, parent, cpu, mem, age, *sample, state, tty, name = line.split(None, 8 if mac else 7)
            pid, parent = int(pid), int(parent)
            row = dict(pid=pid, ppid=parent, cpu=float(cpu), mem=float(mem), state=state,
                       tty=None if tty in ("?", "??", "-") else tty,
                       name=Path(name).name, launcher=None, tool=None, session=None,
                       uptime=int(mac_seconds(age) if mac else age), _time=time.monotonic())
            start = current_start(pid, sampling=True)
            if not start:
                if mac or (Path('/proc') / str(pid)).exists():
                    rows.counts['denied'] += 1
                    # Keep protected processes visible without inventing an identity.
                    row.update(parse(row['name'], []), start=None, unavailable='process identity denied')
                    rows[pid] = row
                else:
                    rows.counts['exited'] += 1
                continue
            row['start'] = start
            row.update(processGroup=None, osSession=None, foreground=None, isolation=None)
            root = Path('/proc') / str(pid)
            if mac:
                try:
                    row.update(processGroup=os.getpgid(pid), osSession=os.getsid(pid),
                               foreground='+' in state if row['tty'] else None)
                except OSError:
                    pass
                row['_created'] = float(start.split(':')[-1])
                row['_ticks'] = mac_seconds(sample[0])
            else:
                if epoch:
                    row['_created'] = epoch + int(start) / os.sysconf('SC_CLK_TCK')
                stat = linux_stat(pid)
                if int(stat[1]) != parent or root.stat().st_uid != os.getuid():
                    rows.counts['changed'] += 1
                    continue
                row['_ttyNr'] = int(stat[4])
                row.update(processGroup=int(stat[2]), osSession=int(stat[3]),
                           foreground=stat[2] == stat[5] if int(stat[5]) > 0 else None)
                try:
                    row['isolation'] = {k: opaque(os.readlink(root / 'ns' / k)) for k in ('pid', 'mnt', 'net')}
                except OSError:
                    pass
                row['_ticks'] = int(stat[11]) + int(stat[12])
            try:
                if mac:
                    args, env = mac_args(pid)
                else:
                    args = (root / 'cmdline').read_bytes().decode(errors='replace').rstrip('\0').split('\0')
                    env = []
                row.update(parse(row['name'], args))
                safe_invocation(row, args)
                check_executable(row, args, mac, root)
                if row.get('executableEvidence') in ('unknown-wrapper', 'name-only', 'inaccessible', 'unverified'):
                    rows.counts['unknownWrapper'] += 1
                if not mac and row['tool'] and not row['state'].startswith('Z'):
                    env = (root / 'environ').read_bytes().split(b'\0')
                row['_env'] = {os.fsdecode(k): os.fsdecode(v) for k, _, v in
                               (part.partition(b'=') for part in env)
                               if k in (b'HOME', b'CODEX_HOME', b'CODEX_SQLITE_HOME', b'CODEX_ROLLOUT_HOME',
                                        b'XDG_DATA_HOME', b'CLAUDE_CONFIG_DIR', b'PI_CODING_AGENT_DIR')}
            except (OSError, IndexError):
                if not row['tool']:
                    row.update(parse(row['name'], []))
                rows.counts['denied'] += 1
                row['unavailable'] = 'arguments or environment denied'
            if current_start(pid) == start:
                rows[pid] = row
                rows.counts['validated'] += 1
            else:
                rows.counts['exited'] += 1
        except (FileNotFoundError, ProcessLookupError):
            rows.counts['exited'] += 1
        except OSError:
            rows.counts['denied'] += 1
        except (ValueError, IndexError):
            rows.counts['malformed'] += 1
    return rows


def unix_sockets():
    """Linux SOCK_DIAG_BY_FAMILY dump. Never connect to an observed endpoint."""
    result = {}
    with socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, 4) as diag:
        diag.settimeout(1)
        # Request UNIX_DIAG_NAME and UNIX_DIAG_PEER for all states.
        request = struct.pack('=BBHIIIII', socket.AF_UNIX, 0, 0, 0xffffffff, 0, 5, 0, 0)
        diag.send(struct.pack('=IHHII', 16 + len(request), 20, 0x301, 1, 0) + request)
        while True:
            data = diag.recv(262144)
            offset = 0
            while offset + 16 <= len(data):
                length, kind, flags = struct.unpack_from('=IHH', data, offset)
                if flags & 16 or length < 16 or offset + length > len(data):
                    raise OSError('incomplete socket dump')
                if kind == 3:
                    return result
                if kind != 20:
                    raise OSError('socket lookup denied')
                payload = data[offset + 16:offset + length]
                offset += (length + 3) & ~3
                inode, = struct.unpack_from('=I', payload, 4)
                peer, name = None, ''
                pos = 16
                while pos + 4 <= len(payload):
                    size, attr = struct.unpack_from('=HH', payload, pos)
                    if size < 4:
                        raise OSError('invalid socket attribute')
                    field = payload[pos + 4:pos + size]
                    if attr == 2:
                        peer, = struct.unpack('=I', field)
                    elif attr == 0:
                        name = os.fsdecode(field.rstrip(b'\0'))
                    pos += (size + 3) & ~3
                result[inode] = peer, name, payload[2] == 10


def opaque(value):
    return hashlib.sha256(os.fsencode(str(value))).hexdigest()[:20]


def observation(row, transport, key, state='unknown', peer=None, name='', local=None, remote=None):
    row['_observations'].append((transport, key, state, peer, name, local, remote))
    if name:
        row['_socketNames'].add(name)


def inet_address(value, linux=False):
    host, port = value.rsplit(':', 1)
    if linux:
        raw = bytes.fromhex(host)
        host = b''.join(struct.pack('=I', int.from_bytes(raw[i:i+4], 'big'))
                        for i in range(0, len(raw), 4))
    elif host == '*':
        host = '0.0.0.0'
    else:
        host = host.strip('[]').split('%')[0]
    addr = ipaddress.ip_address(host)
    return (str(getattr(addr, 'ipv4_mapped', None) or addr),
            0 if port == '*' else int(port, 16 if linux else 10))


def linux_files(rows, selected):
    sockets = defaultdict(list)
    for pid, row in rows.items():
        root = Path('/proc') / str(pid)
        try:
            for fd in (root / 'fd').iterdir():
                try:
                    value = os.readlink(fd)
                except FileNotFoundError:
                    continue
                if value.startswith('socket:['):
                    sockets[pid].append(int(value[8:-1]))
                    if fd.name == row.get('_captureFd'):
                        row['_captureKey'] = int(value[8:-1])
                elif pid in selected and value.startswith('/'):
                    row['_files'].add(Path(value))
            if pid in selected:
                row['_cwd'] = Path(os.readlink(root / 'cwd'))
        except FileNotFoundError:
            row['unavailable'] = 'process or cwd disappeared'
        except (OSError, ValueError):
            row['unavailable'] = 'descriptors or working directory denied'
    if not sockets:
        return
    try:
        links = unix_sockets()
    except (OSError, struct.error):
        links = {}
        for pid in sockets:
            rows[pid]['_warnings'].add('unixDumpFailed')
    inet = {}
    for table in ('tcp', 'tcp6', 'udp', 'udp6'):
        try:
            with open('/proc/net/' + table) as data:
                next(data, None)
                for line in data:
                    parts = line.split()
                    proto = table[:3]
                    state = ('datagram' if proto == 'udp' else
                             {'01': 'established', '0A': 'listener'}.get(parts[3], 'other'))
                    inet[int(parts[9])] = (proto, state, inet_address(parts[1], True),
                                           inet_address(parts[2], True))
        except (OSError, IndexError, ValueError):
            for pid in sockets:
                rows[pid]['_warnings'].add('inetDumpFailed')
    for pid, inodes in sockets.items():
        for inode in inodes:
            row = rows[pid]
            if inode in links:
                peer, name, listener = links[inode]
                observation(row, 'unix', inode, 'listener' if listener else
                            'established' if peer else 'unknown', peer or None, name)
            elif inode in inet:
                proto, state, src, dst = inet[inode]
                observation(row, proto, inode, state, local=src, remote=dst)
            else:
                observation(row, 'unknown', inode)


def device(value):
    if re.fullmatch(r'0[xX][0-9a-fA-F]+', value) and int(value, 16):
        return hex(int(value, 16))
    return None


def mac_files(rows, selected):
    result = subprocess.run(['/usr/sbin/lsof', '-nP', '-a', '-u', str(os.getuid()),
                             '-F0pftdDnPT'], capture_output=True)
    pid = None
    partial = bool(result.returncode or getattr(result, 'stderr', None))
    for line in result.stdout.split(b'\n'):
        fields = {part[:1]: os.fsdecode(part[1:]) for part in line.split(b'\0') if part}
        if b'p' in fields:
            pid = int(fields[b'p']) if fields[b'p'].isdecimal() else None
            partial |= pid is None
        if pid not in rows or b'f' not in fields:
            continue
        row = rows[pid]
        name, kind = fields.get(b'n', ''), fields.get(b't')
        if fields[b'f'] == 'cwd' and name:
            row['_cwd'] = Path(name)
        if kind == 'REG' and pid in selected:
            row['_files'].add(Path(name))
        key = device(fields.get(b'd', '')) or device(fields.get(b'D', ''))
        state = re.search(rb'(?:^|\x00)TST=([A-Z_]+)', line)
        status = state[1].decode() if state else ''
        if fields[b'f'] == row.get('_captureFd', '').encode() and key:
            row['_captureKey'] = key
        if kind == 'unix':
            path, _, ref = name.partition('->')
            peer = device(ref.strip().split(' ')[0])
            observation(row, 'unix', key or ('fd', pid, fields[b'f']),
                        'listener' if status == 'LISTEN' else 'established' if peer else 'unknown',
                        peer, path.strip())
        elif kind in ('IPv4', 'IPv6'):
            proto = fields.get(b'P', '').lower()
            if proto not in ('tcp', 'udp'):
                proto = 'unknown'
            try:
                src, _, dst = name.split(' ')[0].partition('->')
                local = inet_address(src)
                remote = inet_address(dst) if dst else None
                mode = ('datagram' if proto == 'udp' else
                        {'LISTEN': 'listener', 'ESTABLISHED': 'established'}.get(status, 'unknown'))
                observation(row, proto, key or (local, remote), mode, local=local, remote=remote)
            except (IndexError, ValueError):
                row['_warnings'].add('malformedSocket')
                observation(row, 'unknown', ('fd', pid, fields[b'f']))
        elif not kind or kind in ('sock', 'unknown'):
            row['_warnings'].add('missingType')
            observation(row, 'unknown', ('fd', pid, fields[b'f']))
    for pid in selected:
        if partial or '_cwd' not in rows[pid]:
            rows[pid]['unavailable'] = 'partial or denied lsof observation'
            rows[pid]['_warnings'].add('partialLsof')


def endpoint_identity(row):
    return {k: row.get(k) for k in ('pid', 'start', 'hostBoot')}


def socket_edges(rows, selected):
    owners = defaultdict(set)
    reverse = defaultdict(set)
    incoming = defaultdict(set)
    listeners = set()
    now = time.time()
    for pid, row in rows.items():
        for proto, key, state, peer, name, src, dst in row['_observations']:
            owners[proto, key].add(pid)
            if proto == 'unix' and peer:
                incoming[peer].add(key)
            if proto == 'tcp' and state == 'established' and dst:
                reverse[proto, src, dst].add(key)
            if state == 'listener':
                listeners.add((pid, proto, src or name))
    valid = {pid for pid, row in rows.items() if (pid in selected or row['_observations'])
             and row['start'] and current_start(pid) == row['start']}
    for pid in selected:
        row = rows[pid]
        if pid not in valid:
            row.update(_files=set(), _socketNames=set(), unavailable='process identity changed or denied')
            row['_warnings'].add('generationChanged')
            row['peers'] = []
            continue
        for item, count in Counter(row['_observations']).items():
            proto, key, state, peer, name, src, dst = item
            candidates = reverse[proto, dst, src] if proto == 'tcp' and state == 'established' else (
                {peer} if peer is not None else set())
            if proto == 'unix' and not peer and name and state != 'listener':
                candidates = incoming[key]
            pids = set().union(*(owners[proto, k] for k in candidates))
            edge = dict(transport=proto, state=state, direction='unknown', descriptors=count,
                        sampledAt=now, evidence='lsof' if sys.platform == 'darwin' else 'procfs',
                        socketId=opaque((row.get('hostBoot'), pid, row['start'], proto, key)),
                        node=endpoint_identity(row), peer=None)
            if state == 'listener':
                row['listening'] = True
                edge.update(direction='inbound', relation='listener')
            elif len(candidates) == len(pids) == len(owners[proto, key]) == 1 and pids <= valid:
                other = next(iter(pids))
                records = [r for r in rows[other]['_observations'] if r[0] == proto and r[1] in candidates]
                # A named accepted Unix socket may not show a reverse arrow.
                if proto == 'unix' and (not all(r[3] == key or (
                        not r[3] and r[4] and r[2] != 'listener' and len(incoming[r[1]]) == 1)
                        for r in records) or len(incoming[key]) > 1):
                    edge['uncertainty'] = 'nonreciprocal'
                else:
                    edge.update(peer=endpoint_identity(rows[other]), state='established',
                                evidence='unix-device' if sys.platform == 'darwin' and proto == 'unix'
                                else 'unix-diag' if proto == 'unix' else 'reverse-tcp',
                                relation='self' if other == pid else 'peer')
                    edge['connectionId'] = opaque((row.get('hostBoot'), proto,
                                                   sorted((str(key), str(next(iter(candidates)))))))
                    if other != pid:
                        row['_peers'].add(other)
                    if proto == 'unix' and records[0][4]:
                        row['_peerNames'].setdefault(other, set()).add(records[0][4])
                    here = (pid, proto, src or name) in listeners
                    there = (other, proto, dst or records[0][4]) in listeners
                    if proto == 'unix' and bool(name) != bool(records[0][4]):
                        here, there = bool(name), bool(records[0][4])
                        if here:
                            edge['state'] = 'accepted'
                    if here != there:
                        edge['direction'] = 'inbound' if here else 'outbound'
            elif len(pids) > 1 or len(candidates) > 1 or len(owners[proto, key]) > 1:
                edge['uncertainty'] = 'multiple owners'
            elif dst and dst[1] and not ipaddress.ip_address(dst[0]).is_loopback and not pids:
                edge.update(relation='external', endpoint=opaque((row.get('hostBoot'), dst)),
                            uncertainty='remote or outside visibility')
            else:
                edge['uncertainty'] = 'peer generation changed' if pids else 'peer unavailable'
            if edge.get('uncertainty'):
                row['unresolvedSockets'] = True
                edge.setdefault('relation', 'unknown')
            if src and row.get('_localDetail') and ipaddress.ip_address(src[0]).is_loopback:
                edge['localPort'] = src[1]
            if row.get('_captureKey') == key:
                row['_captureSocket'] = edge['socketId']
            row['_edges'].append(edge)
        row['peers'] = sorted(row['_peers'])


def observe_files(rows, selected):
    for row in rows.values():
        row.update(_files=set(), _socketNames=set(), _peers=set(), _observations=[],
                   _edges=[], _peerNames={}, _warnings=set())
    try:
        (mac_files if sys.platform == 'darwin' else linux_files)(rows, selected)
    except (OSError, ValueError):
        for pid in selected:
            rows[pid]['unavailable'] = 'descriptor inspection unavailable'
            rows[pid]['_warnings'].add('backendFailed')
    socket_edges(rows, selected)


# The launchers also use this query to stamp a child on macOS and under Deno.
if __name__ == '__main__' and len(sys.argv) == 2 and sys.argv[1].isdigit():
    import json
    boot = (subprocess.check_output(['/usr/sbin/sysctl', '-n', 'kern.bootsessionuuid'], text=True)
            if sys.platform == 'darwin' else Path('/proc/sys/kernel/random/boot_id').read_text())
    print(json.dumps(dict(start=current_start(int(sys.argv[1])), boot=boot.strip())))
    sys.exit()

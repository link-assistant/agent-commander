"""Passive same-user process and descriptor observations. Keep raw data private."""
import ctypes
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
    if ctypes.CDLL('/usr/lib/libproc.dylib').proc_pidinfo(pid, 3, 1, info, len(info)) != len(info):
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


def current_start(pid):
    try:
        return mac_start(pid) if sys.platform == 'darwin' else linux_stat(pid)[19].decode()
    except (OSError, ValueError, IndexError):
        return None


def mac_seconds(value):
    days, _, rest = value.rpartition('-')
    total = int(days or 0) * 86400
    for factor, field in zip((1, 60, 3600), reversed(rest.split(':'))):
        total += float(field) * factor
    return total


def process_table(parse):
    mac = sys.platform == 'darwin'
    fields = 'pid=,ppid=,pcpu=,pmem=,' + ('etime=,time=,' if mac else 'etimes=,') + 'stat=,comm='
    lines = subprocess.check_output(
        ['ps', '-ww', '-U' if mac else '-u', str(os.getuid()), '-o', fields],
        env={**os.environ, 'LC_ALL': 'C'}, text=True, errors='replace')
    rows = {}
    for line in lines.splitlines():
        try:
            pid, parent, cpu, mem, age, *sample, state, name = line.split(None, 7 if mac else 6)
            pid, parent = int(pid), int(parent)
            row = dict(pid=pid, ppid=parent, cpu=float(cpu), mem=float(mem), state=state,
                       name=Path(name).name, launcher=None, tool=None, session=None,
                       uptime=int(mac_seconds(age) if mac else age), _time=time.monotonic())
            start = current_start(pid)
            if not start:
                if mac:
                    # Keep protected processes visible without inventing an identity.
                    row.update(parse(row['name'], []), start=None, unavailable='process identity denied')
                    rows[pid] = row
                continue
            row['start'] = start
            root = Path('/proc') / str(pid)
            if mac:
                row['_ticks'] = mac_seconds(sample[0])
            else:
                stat = linux_stat(pid)
                if int(stat[1]) != parent or root.stat().st_uid != os.getuid():
                    continue
                row['_ticks'] = int(stat[11]) + int(stat[12])
            try:
                if mac:
                    args, env = mac_args(pid)
                else:
                    args = (root / 'cmdline').read_bytes().decode(errors='replace').rstrip('\0').split('\0')
                    env = []
                row.update(parse(row['name'], args))
                if not mac and row['tool']:
                    env = (root / 'environ').read_bytes().split(b'\0')
                row['_env'] = {os.fsdecode(k): os.fsdecode(v) for k, _, v in
                               (part.partition(b'=') for part in env)
                               if k in (b'HOME', b'CODEX_HOME', b'XDG_DATA_HOME', b'CLAUDE_CONFIG_DIR')}
            except (OSError, IndexError):
                if not row['tool']:
                    row.update(parse(row['name'], []))
                row['unavailable'] = 'arguments or environment denied'
            if current_start(pid) == start:
                rows[pid] = row
        except (OSError, ValueError, IndexError):
            continue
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


def linux_files(rows, selected):
    owners, sockets = {}, {}
    for pid, row in rows.items():
        root = Path('/proc') / str(pid)
        try:
            for fd in (root / 'fd').iterdir():
                try:
                    value = os.readlink(fd)
                except FileNotFoundError:
                    continue
                if value.startswith('socket:['):
                    inode = int(value[8:-1])
                    owners.setdefault(inode, set()).add(pid)
                    sockets.setdefault(pid, []).append(inode)
                elif pid in selected and value.startswith('/'):
                    row['_files'].add(Path(value))
            if pid in selected:
                row['_cwd'] = Path(os.readlink(root / 'cwd'))
        except (OSError, ValueError):
            row['unavailable'] = 'descriptors or working directory denied'
    if not sockets:
        return
    try:
        links = unix_sockets()
    except (OSError, struct.error):
        links = {}
    # Reverse an established TCP tuple only if the other endpoint is local.
    tcp = {}
    for table in ('tcp', 'tcp6'):
        try:
            with open('/proc/net/' + table) as data:
                next(data, None)
                for line in data:
                    parts = line.split()
                    if parts[3] in ('01', '0A'):
                        tcp[parts[1], parts[2]] = int(parts[9])
        except (OSError, IndexError, ValueError):
            continue
    for (src, dst), inode in tcp.items():
        links[inode] = tcp.get((dst, src)), '', dst.endswith(':0000')
    for pid, inodes in sockets.items():
        row = rows[pid]
        for inode in inodes:
            peer, name, listener = links.get(inode, (None, '', False))
            if listener:
                row['listening'] = True
            if name:
                row['_socketNames'].add(name)
            peers = owners.get(peer, set())
            if len(peers) == 1:
                row['_peers'].update(peers - {pid})
            elif not listener:
                row['unresolvedSockets'] = True


def mac_files(rows, selected):
    # lsof's device and ->device fields identify the two ends of a Unix socket.
    result = subprocess.run(['/usr/sbin/lsof', '-nP', '-a', '-u', str(os.getuid()),
                             '-F0pftDn'], capture_output=True)
    owners, connections = {}, []
    pid = None
    for line in result.stdout.split(b'\n'):
        fields = {part[:1]: os.fsdecode(part[1:]) for part in line.split(b'\0') if part}
        if b'p' in fields:
            pid = int(fields[b'p'])
        if pid not in rows or b'f' not in fields:
            continue
        row = rows[pid]
        name, kind = fields.get(b'n', ''), fields.get(b't')
        if fields[b'f'] == 'cwd':
            row['_cwd'] = Path(name)
        if kind == 'REG' and pid in selected:
            row['_files'].add(Path(name))
        if kind == 'unix':
            owners.setdefault(fields.get(b'D'), set()).add(pid)
            if name.startswith('->'):
                connections.append((pid, name[2:]))
            elif name:
                row['_socketNames'].add(name)
                row['listening'] = True
            else:
                row['unresolvedSockets'] = True
        if kind in ('IPv4', 'IPv6'):
            address = name.split(' ')[0]
            owners.setdefault(address, set()).add(pid)
            connections.append((pid, '->'.join(reversed(address.split('->')))))
    for pid, address in connections:
        peers = owners.get(address, set()) - {pid}
        if len(peers) == 1:
            rows[pid]['_peers'].update(peers)
        else:
            rows[pid]['unresolvedSockets'] = True
    for pid in selected:
        if result.returncode or '_cwd' not in rows[pid]:
            rows[pid]['unavailable'] = 'partial or denied lsof observation'


def observe_files(rows, selected):
    for row in rows.values():
        row.update(_files=set(), _socketNames=set(), _peers=set())
    try:
        (mac_files if sys.platform == 'darwin' else linux_files)(rows, selected)
    except (OSError, ValueError):
        for pid in selected:
            rows[pid]['unavailable'] = 'descriptor inspection unavailable'
    for pid in selected:
        row = rows[pid]
        if not row['start'] or current_start(pid) != row['start']:
            row.update(_files=set(), _peers=set(), unavailable='process identity changed or denied')
        row['peers'] = sorted(p for p in row['_peers'] if rows[p]['start'] and
                              current_start(p) == rows[p]['start'])
        if len(row['peers']) != len(row['_peers']):
            row['unresolvedSockets'] = True


# The launchers also use this query to stamp a child on macOS and under Deno.
if __name__ == '__main__' and len(sys.argv) == 2 and sys.argv[1].isdigit():
    import json
    boot = (subprocess.check_output(['/usr/sbin/sysctl', '-n', 'kern.bootsessionuuid'], text=True)
            if sys.platform == 'darwin' else Path('/proc/sys/kernel/random/boot_id').read_text())
    print(json.dumps(dict(start=current_start(int(sys.argv[1])), boot=boot.strip())))
    sys.exit()

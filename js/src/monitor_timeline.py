"""Bounded generation-keyed history. Only explicit producer events assert causality."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import time
from collections import defaultdict

EVENT_LIMIT = 2048
MAX_HISTORY = 8 * 1024 * 1024
KINDS = set(('intent spawn fork exec attach detach reparent exit signal wait reap restart create reuse lease '
             'bind listen connect accept inherit handoff disconnect request turn stop-failed '
             'owner-exit private-home observed service zombie peer departed pid-reuse parent gap').split())
GENERATION = r'[0-9a-f]{20}:\d{1,10}:(?:macos:)?\d{1,20}(?:\.\d{1,6})?'
NATIVE_ID = r'(?:[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}|ses_[a-zA-Z0-9]{26})'
FIELDS = dict(role='supervisor daemon server', proof='pair executable package',
              source='os commander adapter', confidence='observed reported inferred unknown conflict',
              policy='shared persistent private temporary', trigger='upgrade crash scheduled socket manual unknown',
              protocol='unix tcp udp http https ws stdio pty unknown', direction='inbound outbound unknown',
              route='cli sdk server pty shell mcp worker helper rpc daemon http',
              signal='SIGTERM SIGKILL SIGINT SIGHUP SIGSTOP SIGCONT SIGABRT SIGSEGV',
              tool='codex agent opencode claude qwen gemini pi agy antigravity')


def generation(row):
    if row and row.get('hostBoot') and row.get('start'):
        return f"{row['hostBoot']}:{row['pid']}:{row['start']}"


def clean_event(raw, adapter=False):
    """Rebuild from allowed values even when re-reading a private journal."""
    if not isinstance(raw, dict):
        raise ValueError
    if adapter and raw.get('method') in ('thread/start', 'thread/resume', 'thread/fork', 'thread/unsubscribe'):
        # The producer pairs each successful app-server reply with the original
        # method and transport. Never retain request parameters or message items.
        result = raw['result']
        if raw.get('error') is not None or not isinstance(result, dict):
            raise ValueError
        if raw['method'] == 'thread/unsubscribe':
            raw = dict(raw, kind='detach', tool='codex')
            if not raw.get('threadId'):
                raise ValueError
        else:
            thread = result['thread']
            if not isinstance(thread, dict):
                raise ValueError
            raw = dict(raw, kind='attach', tool='codex', threadId=thread['id'], sessionId=thread.get('sessionId'))
    kind = raw['kind']
    when = raw['at']
    if (kind not in KINDS or type(when) not in (float, int) or not 0 <= when <= 1e11 or
            not re.fullmatch(GENERATION, raw['node'])):
        raise ValueError
    event = dict(kind=kind, at=when, node=raw['node'])
    if 'containerId' in raw and re.fullmatch('[0-9a-f]{64}', raw['containerId']):
        event['containerId'] = raw['containerId']
    if 'imageId' in raw and re.fullmatch('[0-9a-f]{20}', raw['imageId']):
        event['imageId'] = raw['imageId']
    for key in ('parent', 'owner', 'manager', 'previous', 'peer', 'client'):
        if key in raw:
            if not re.fullmatch(GENERATION, raw[key]):
                raise ValueError
            event[key] = raw[key]
    for key, values in FIELDS.items():
        if raw.get(key) in values.split():
            event[key] = raw[key]
    if adapter:
        event.update(source='adapter', confidence='reported')
    if kind in ('attach', 'detach', 'request', 'turn', 'intent', 'spawn', 'create', 'reuse', 'lease'):
        for key in ('requestId', 'attemptId', 'sessionId', 'threadId', 'turnId', 'clientTurnId', 'subagentId', 'leaseId'):
            if key in raw and re.fullmatch(NATIVE_ID, str(raw[key])):
                event[key] = raw[key]
    for key in ('socketId', 'connectionId'):
        if key in raw and re.fullmatch('[0-9a-f]{20}', raw[key]):
            event[key] = raw[key]
    if kind == 'attach' or (kind == 'detach' and 'connectionId' in event):
        if (not all(k in event for k in ('peer', 'connectionId', 'tool')) or
                not any(k in event for k in ('sessionId', 'threadId')) or
                any(raw.get(k) is not None and k not in event for k in ('sessionId', 'threadId'))):
            raise ValueError
    for key in ('exitCode', 'ppid', 'previousPpid'):
        if type(raw.get(key)) is int and 0 <= raw[key] <= 2**32:
            event[key] = raw[key]
    event['id'] = hashlib.sha256(json.dumps(event, sort_keys=True).encode()).hexdigest()[:24]
    return event


def read_history(path, adapter=False):
    data = dict(events=[], dropped=0, gaps=0)
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        data['gaps'] = 1
        return data
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or
                info.st_mode & 0o077 or info.st_size > MAX_HISTORY):
            raise PermissionError
        try:
            raw = json.loads(stream.read(MAX_HISTORY + 1))
            for key in ('dropped', 'gaps'):
                if type(raw.get(key)) is int:
                    data[key] = max(0, raw[key])
            for item in raw['events']:
                try:
                    data['events'].append(clean_event(item, adapter))
                except (KeyError, ValueError, TypeError):
                    data['gaps'] += 1
        except (ValueError, KeyError, AttributeError, TypeError, RecursionError):
            data['gaps'] += 1
    return data


def merge_events(data, events):
    unique = {e['id']: e for e in data['events']}
    last_pid = {}
    for item in data['events']:
        if item['kind'] == 'observed':
            last_pid[tuple(item['node'].split(':')[:2])] = item['node']
    for event in events:
        event = clean_event(event)
        if event['kind'] == 'observed':
            pid = tuple(event['node'].split(':')[:2])
            prior = last_pid.get(pid)
            if prior and prior != event['node']:
                reused = clean_event(dict(kind='pid-reuse', node=event['node'], previous=prior,
                                          source='os', confidence='observed', at=event['at']))
                unique[reused['id']] = reused
            last_pid[pid] = event['node']
        unique[event['id']] = event
    ordered = sorted(unique.values(), key=lambda e: e['at'])
    data['dropped'] += max(0, len(ordered) - EVENT_LIMIT)
    data['events'] = ordered[-EVENT_LIMIT:]
    return data


def record_events(path, events):
    path = Path(path).absolute()
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    directory = os.open(path.parent, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(directory)
        if info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise PermissionError
        fcntl.flock(directory, fcntl.LOCK_EX)
        data = read_history(path) if path.exists() else dict(events=[], gaps=0, dropped=0)
        merge_events(data, events)
        # Replace a complete snapshot atomically. An interrupted writer cannot
        # leave the reader with half an event or destroy the previous snapshot.
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temp:
            temp.write(json.dumps(data).encode())
            temp.flush()
            os.fsync(temp.fileno())
        os.replace(temp.name, path)
        return data
    finally:
        os.close(directory)


def observed_events(graph, rows, previous):
    now = graph['sampledAt']
    for node in graph['nodes']:
        pid = node['pid']
        key = generation(node)
        if not key:
            continue
        base = dict(at=now, source='os', confidence='observed', node=key)
        old = (previous or {}).get(pid)
        if not old or not old.get('_reported') or generation(old) != key:
            if old and generation(old):
                yield dict(base, kind='pid-reuse', previous=generation(old))
            observed = dict(base, kind='observed', ppid=node['ppid'], tool=node.get('tool'))
            if rows[pid].get('_image'):
                observed['imageId'] = opaque(rows[pid]['_image'])
            yield observed
            parent = generation(node.get('parent'))
            if parent:
                yield dict(base, kind='parent', parent=parent)
        elif node.get('reparented'):
            yield dict(base, kind='reparent', previousPpid=old['ppid'], ppid=node['ppid'])
        if (old and generation(old) == key and old.get('_image') and rows[pid].get('_image')
                and old['_image'] != rows[pid]['_image']):
            yield dict(base, kind='exec', confidence='inferred')
        if node.get('processHealth') == 'zombie' and (not old or generation(old) != key or
                                                      old.get('processHealth') != 'zombie'):
            yield dict(base, kind='zombie')
        proof = verified_service(node)
        if proof and (not old or generation(old) != key or not old.get('_reported') or
                      verified_service(old) != proof or old.get('role') != node['role'] or
                      old.get('homeEvidence', {}).get('daemon') != node.get('homeEvidence', {}).get('daemon') or
                      old.get('_image') != rows[pid].get('_image')):
            service = dict(base, kind='service', role=node['role'], tool=node['tool'], proof=proof)
            if proof == 'pair' and node['role'] == 'daemon':
                service['manager'] = generation(node['homeEvidence']['supervisor'])
            yield service
        for association in node.get('associations', []):
            if association['source'] in ('launcher', 'sessions', 'session-channel'):
                yield {**base, **association, 'kind': 'turn', 'source': 'commander',
                       'confidence': 'reported', 'at': association['observedAt']}
    for old in (previous or {}).values():
        if old.get('_reported') and generation(old) and old['pid'] not in rows:
            yield dict(at=now, node=generation(old), source='os', kind='departed', confidence='observed')
    for edge in graph.get('changes', graph['edges']):
        node = generation(edge['node'])
        if not node:
            continue
        event = dict(at=now, source='os', confidence='observed', node=node,
                     socketId=edge['socketId'], direction=edge['direction'], protocol=edge['transport'])
        if 'connectionId' in edge:
            event['connectionId'] = edge['connectionId']
        if generation(edge['peer']):
            event['peer'] = generation(edge['peer'])
        if edge.get('change') == 'detach':
            yield dict(event, kind='disconnect', confidence='inferred')
        elif edge['relation'] == 'listener':
            yield dict(event, kind='listen')
        elif edge['relation'] == 'peer':
            yield dict(event, kind='peer')


def explain(node, events, exited, live):
    origins = {e['parent'] for e in events if e['kind'] in ('spawn', 'fork') and 'parent' in e}
    origin = 'conflict' if len(origins) > 1 else next(iter(origins), 'unknown')
    def last(field):
        return next((e[field] for e in reversed(events) if field in e), None)
    kinds = [e['kind'] for e in events]
    owner = last('owner')
    manager = last('manager')
    reason = 'insufficient evidence'
    if 'stop-failed' in kinds:
        reason = 'failed stop'
    elif last('policy') in ('persistent', 'shared'):
        reason = 'intended persistent/shared service'
    elif live:
        reason = 'connected client or peer (turn unknown)'
    elif owner in exited or 'owner-exit' in kinds:
        reason = 'abandoned private home' if 'private-home' in kinds else 'owner exited without teardown'
    elif 'restart' in kinds:
        reason = 'reported respawn'
    conflicting = origin == 'conflict' or any(e.get('confidence') == 'conflict' for e in events)
    if conflicting:
        reason = 'conflicting launch evidence'
    return dict(node=generation(node), originalLauncher=origin, reason=reason, lastOwner=owner,
                lastClient=last('client') or last('peer'), lastTurn=last('turnId'),
                restartSource=manager, conflict=conflicting)


RECORD_COMMAND = 'monitor-agent --diagnose --watch 2 --record "$HOME/.commander-events/history"'


def attachment_events(events, now):
    """Replay only the affected connection. An unrelated detach cannot clear it."""
    active = defaultdict(dict)
    for event in events:
        if event['at'] > now:
            continue
        key = (event['node'], event.get('peer'), event.get('connectionId'))
        kind = event['kind']
        if kind == 'disconnect':
            active.pop(key, None)
            active.pop((key[1], key[0], key[2]), None)
        if kind not in ('attach', 'detach') or not key[1] or not key[2]:
            continue
        identity = event.get('threadId') or event.get('sessionId')
        if kind == 'detach':
            if identity:
                active[key].pop(identity, None)
            else:
                active.pop(key, None)
        elif identity and event.get('source') in ('adapter', 'commander') and event.get('confidence') == 'reported':
            active[key][identity] = event
    return active


def service_groups(graph, events):
    active = attachment_events(events, graph['sampledAt'])
    nodes = {n['pid']: n for n in graph['nodes']}
    edges = defaultdict(list)
    clients = defaultdict(set)
    for edge in graph['edges']:
        if edge.get('peer') and edge.get('connectionId'):
            client, server = edge['node']['pid'], edge['peer']['pid']
            edges[client, server].append(edge)
            clients[server].add(client)
    groups = []
    for server in nodes.values():
        if server.get('role') not in ('server', 'daemon') or not server.get('tool'):
            continue
        channels = list(server.get('channels', []))
        known = {ch['client']['pid'] for ch in channels}
        for peer in sorted(clients[server['pid']]):
            if peer in nodes and peer not in known and any(
                    active.get((generation(nodes[peer]), generation(server), edge['connectionId']))
                    for edge in edges[peer, server['pid']]):
                channels.append(dict(client=endpoint_identity(nodes[peer]), evidence='provider reply'))
        sessions = defaultdict(list)
        for item in server.get('associations', []) + server.get('retained', []):
            if item.get('writerLock') and item.get('header') == 'verified':
                sessions[item['sessionId']].append(item['threadId'])
        group = dict(server=generation(server), pid=server['pid'], provider=server['tool'], clients=[],
                     writerSessions=[dict(sessionId=sid, threadIds=sorted(set(ids)), confidence='header+writer')
                                     for sid, ids in sessions.items()], recordCommand=RECORD_COMMAND)
        for channel in channels:
            client = nodes.get(channel['client']['pid'])
            if not client or client['role'] in ('daemon', 'server', 'supervisor', 'control', 'status'):
                continue
            key = generation(client)
            links = []
            for edge in edges[client['pid'], server['pid']]:
                cid = edge['connectionId']
                attachments = []
                for event in active.get((key, group['server'], cid), {}).values():
                    if (client.get('ambiguous') or server.get('ambiguous') or
                            event.get('tool') != canonical(server['tool']) or
                            any(not full_id(event['tool'], event[k]) for k in ('sessionId', 'threadId') if k in event) or
                            event['at'] < max(client.get('startedAt') or 0, server.get('startedAt') or 0)):
                        continue
                    attachments.append({k: event[k] for k in ('sessionId', 'threadId', 'at', 'confidence', 'id') if k in event})
                links.append(dict(connectionId=cid, transport=edge['transport'], evidence=edge['evidence'],
                                  confidence='observed', attachments=attachments))
            bindings = [a for a in server['associations'] if a.get('peerPid') == client['pid']
                        and a['source'] == 'session-channel' and a['activity'] != 'historical']
            group['clients'].append(dict(client=key, pid=client['pid'], ppid=client['ppid'], tty=client.get('tty'),
                                         originalLauncher=client.get('originalLauncher', 'unknown'),
                                         connections=links, serviceBindings=bindings, evidence=channel['evidence'],
                                         status='reported' if bindings or any(e['attachments'] for e in links)
                                         else 'unresolved'))
        if group['clients']:
            groups.append(group)
    return groups


def verified_service(node):
    if (node.get('processHealth') != 'live' or not node.get('tool') or node.get('ambiguous')
            or node.get('role') not in ('daemon', 'server', 'supervisor')):
        return None
    home = node.get('homeEvidence', {})
    if home.get('ownership') == 'verified':
        return 'pair'
    if node.get('executableEvidence') in ('executable', 'package'):
        return node['executableEvidence']


def shutdown_evidence(graph, index, exited):
    current = {generation(n): n for n in graph['nodes'] if generation(n)}
    services = {}
    pairs = defaultdict(list)
    for key, events in index.items():
        for event in events:
            if event['at'] > graph['sampledAt'] or event.get('source') != 'os':
                continue
            if event['kind'] == 'exec':
                services.pop(key, None)
            elif (event['kind'] == 'service' and event.get('proof') and event.get('tool')
                  and event.get('role') and event.get('confidence') == 'observed'):
                services[key] = event
                if event.get('manager'):
                    pairs[event['manager']].append((event['at'], key))
    for node in graph['nodes']:
        key = generation(node)
        prior = services.get(key)
        if node.get('processHealth') == 'zombie':
            node['reaping'] = 'exited, awaiting reap'
            if prior:
                node['historicalIdentity'] = {k: prior[k] for k in ('role', 'tool', 'proof', 'at')}
            continue
        if node.get('role') != 'supervisor' or node.get('processHealth') != 'live':
            continue
        children = [c for c in current.values() if generation(c.get('parent')) == key and key
                    and c.get('tool') == node.get('tool') and c.get('role') in ('server', 'daemon')
                    and c.get('processHealth') != 'zombie']
        last = max(pairs[key])[1] if pairs[key] else None
        child = current.get(last, {})
        if node.get('homeEvidence', {}).get('ownership') == 'verified':
            state = 'verified service pair'
        elif children:
            state = 'possible replacement, verify ownership'
        elif last and (last in exited or child.get('processHealth') == 'zombie'):
            state = 'residual updater after server exit'
        elif last:
            state = 'previously paired, server outside observation'
        else:
            state = 'updater only, service unverified'
        node['serviceState'] = state
        if last:
            node['pairedServer'] = last
        node['nextCheck'] = 'Resample --diagnose --watch 2 and verify server generation, PID records and control sockets'
    reaping = []
    for key in exited - current.keys():
        event = next(e for e in reversed(index[key]) if e['kind'] in ('exit', 'reap', 'zombie')
                     and e['at'] <= graph['sampledAt'])
        state = {'exit': 'exit reported, reap unknown', 'reap': 'reported reaped',
                 'zombie': 'previously defunct, reap unknown'}[event['kind']]
        reaping.append(dict(node=key, state=state))
    return sorted(reaping, key=lambda r: r['node'])


def timeline(graph, rows, args, previous):
    data = dict(events=[], dropped=0, gaps=0)
    new = list(observed_events(graph, rows, previous))
    if args.events:
        supplied = read_history(args.events, True)
        data = supplied
    if args.history:
        prior = read_history(args.history)
        data['dropped'] += prior['dropped']
        data['gaps'] += prior['gaps']
        data['events'].extend(prior['events'])
    if args.record:
        saved = record_events(args.record, new + data['events'])
        saved['gaps'] += data['gaps']
        data = saved
    else:
        if previous is not None:
            data['events'].extend(getattr(args, '_events', ()))
        merge_events(data, new)
        args._events = data['events']
    events = data['events']
    # Include prior generations, launchers, clients and service managers even
    # after they left the process table. Never join two generations by PID.
    focus = {generation(n) for n in graph['nodes']} - {None}
    # A historical PID may have exited before this inspection. Include each
    # retained lifetime as a separate root without making any causal join.
    missing = set(args.pid or []) - rows.keys()
    if args.root and args.root not in rows:
        missing.add(args.root)
    if missing:
        focus.update(e['node'] for e in events if int(e['node'].split(':')[1]) in missing)
    links = defaultdict(set)
    for event in events:
        for key in ('parent', 'owner', 'manager', 'previous', 'peer', 'client'):
            if key in event:
                links[event['node']].add(event[key])
                links[event[key]].add(event['node'])
    pending = list(focus)
    while pending:
        more = links[pending.pop()] - focus
        focus.update(more)
        pending.extend(more)
    index = defaultdict(list)
    exited = set()
    for e in events:
        index[e['node']].append(e)
        if e['kind'] in ('exit', 'reap', 'zombie') and e['at'] <= graph['sampledAt']:
            exited.add(e['node'])
    data['reaping'] = shutdown_evidence(graph, index, exited)
    why = []
    for node in graph['nodes']:
        key = generation(node)
        item = explain(node, index[key], exited, rows[node['pid']].get('peers'))
        seen = set()
        cursor = key
        while cursor not in seen:
            seen.add(cursor)
            restart = next((e for e in reversed(index[cursor]) if e['kind'] == 'restart'), None)
            if not restart or 'previous' not in restart:
                break
            cursor = restart['previous']
        item['restarts'] = len(seen) - 1
        if item['restarts'] > 1 and item['reason'] == 'reported respawn':
            item['reason'] = 'repeated respawn'
        if node.get('serviceState'):
            item['serviceState'] = node['serviceState']
        if node.get('reaping'):
            item['reason'] = node['reaping']
        node['originalLauncher'] = item['originalLauncher']
        if node.get('historicalIdentity') or node.get('tool') or node.get('listening') or node.get('ppid') == 1 or item['lastOwner']:
            why.append(item)
    unknown = {s['node'] for s in why if s['reason'] == 'insufficient evidence' and s['node']}
    oldest = max((n for n in graph['nodes'] if generation(n) in unknown),
                 key=lambda n: n.get('uptime', 0), default=None)
    data.update(connections=len({e['connectionId'] for e in graph['edges'] if 'connectionId' in e}),
                listeners=len({e['socketId'] for e in graph['edges'] if e['relation'] == 'listener'}),
                unresolved=sum('uncertainty' in e for e in graph['edges']),
                observationStart=events[0]['at'] if events else graph['sampledAt'],
                coldStart=not any(e['at'] < graph['sampledAt'] for e in events if e['kind'] == 'observed'),
                survivors=why, oldestUnexplained=generation(oldest),
                denied=graph['coverage']['processes'].get('denied', 0))
    if args.pid or args.root or args.tool or args.name:
        data['events'] = [e for e in events if e['node'] in focus]
        data['reaping'] = [e for e in data['reaping'] if e['node'] in focus]
    if data['gaps'] or data['dropped'] or data['denied'] or any(s['conflict'] for s in why):
        graph['coverage']['complete'] = False
    # Construct an explicit multi-parent graph. A socket, PPID or reused
    # number is never an initiating edge.
    data['links'] = [dict(event=e['id'], relation=field, source=e[field], target=e['node'],
                          kind=e['kind'], confidence=e.get('confidence', 'unknown'))
                     for e in data['events'] for field in
                     ('parent', 'owner', 'previous', 'client', 'manager', 'peer', 'requestId', 'leaseId')
                     if field in e]
    graph['timeline'] = data
    graph['serviceGroups'] = service_groups(graph, events)


def publish_socket():
    """Called synchronously by the connector while it still owns this FD."""
    raw = json.load(sys.stdin)
    path = os.environ['AGENT_COMMANDER_HISTORY']
    if raw.get('kind') == 'detach':
        record_events(path, [dict(raw, at=time.time())])
        return
    pid = raw['pid']
    rows = processes()
    row = rows.get(pid)
    if not generation(row) or pid != os.getppid():
        return
    row['_captureFd'] = str(raw['fd'])
    observe_files(rows, {pid})
    for edge in row['_edges']:
        if (edge['socketId'] != row.get('_captureSocket') or not generation(edge['peer'])
                or edge['relation'] != 'peer'):
            continue
        if not full_id('codex', raw.get('threadId')):
            return
        event = clean_event(dict(kind='attach', tool='codex', source='commander', confidence='reported',
                                 node=generation(row), peer=generation(edge['peer']), at=time.time(),
                                 connectionId=edge['connectionId'], threadId=raw['threadId'],
                                 sessionId=raw.get('sessionId')))
        record_events(path, [event])
        print(json.dumps(event))
        return


def launch_event():
    raw = json.load(sys.stdin)
    def key(row):
        boot = hashlib.sha256(str(('monitor-agent', row['boot'])).encode()).hexdigest()[:20]
        return generation(dict(row, hostBoot=boot))
    event = dict(raw, at=time.time(), source='commander', confidence='observed', node=key(raw))
    if raw.get('launcher'):
        event['parent'] = key(raw['launcher'])
    record_events(os.environ['AGENT_COMMANDER_HISTORY'], [event])


if __name__ == '__main__' and sys.argv[1:] == ['--publish-launch']:
    launch_event()
    sys.exit()

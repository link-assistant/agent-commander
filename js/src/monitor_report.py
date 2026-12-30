"""Read-only views. Process ancestry, transport and session evidence stay independent."""


def service_channels(server, rows, sessions):
    server['channels'] = []
    for pid in server.get('peers', []):
        client = rows[pid]
        if canonical(client.get('tool')) != canonical(server['tool']):
            continue
        edges = [e for e in client.get('_edges', ()) if e.get('peer') == endpoint_identity(server)]
        link = dict(client=endpoint_identity(client), evidence='candidate',
                    transports=sorted({e['transport'] for e in edges}))
        server['channels'].append(link)
        if client.get('ambiguous') or server.get('ambiguous') or not edges:
            continue
        # A named Unix endpoint must match this client's explicit remote,
        # not just another descriptor held by the same server.
        names = client.get('_peerNames', {}).get(server['pid'], set())
        endpoint = client.get('_endpoint')
        control = False
        if endpoint is not None and client.get('attachment'):
            home = client.get('_home')
            if endpoint:
                path = Path(endpoint)
                if not path.is_absolute() and client.get('_cwd'):
                    path = client['_cwd'] / path
            elif home:
                path = home / 'app-server-control/app-server-control.sock'
            else:
                path = None
            if path and path.is_absolute():
                canonical_path = os.path.realpath(path.parent) + '/' + path.name
                digest = hashlib.sha256(os.fsencode(canonical_path)).hexdigest()
                control = any(n in (str(path), canonical_path) or Path(n).name == digest for n in names)
        if control:
            link['evidence'] = 'control endpoint'
        for item in client.get('associations', []):
            if item['source'] not in ('launcher', 'sessions') or item['activity'] == 'historical':
                continue
            # An external producer can explicitly bind a particular service
            # generation, including a cross-home TCP attachment.
            explicit = item['source'] == 'sessions' and any(
                key == item['sessionId'] and record.get('service') == endpoint_identity(server)
                for key, record in matching(client, sessions))
            if not explicit and not (control and client.get('role') == 'client' and
                                     client.get('request') == 'attach' and
                                     (client.get('session') or client.get('threadId'))):
                continue
            link['evidence'] = 'supplied service binding' if explicit else 'explicit remote and control endpoint'
            associate(server, item['sessionId'], 'session-channel', item['activity'],
                      item['observedAt'], pid, **{k: item[k] for k in ('threadId', 'turnId') if k in item})
    if any(a['source'] == 'session-channel' and a.get('sessionId') != server['session']
           for a in server['associations']):
        server['session'] = None
        server.pop('prompt', None)


def diagnostics(row, sessions):
    row['activity'] = activity(row)
    bound = [a for a in row['associations'] if a['source'] in
             ('sessions', 'launcher', 'native-registry', 'session-channel')]
    if row.get('tool') and (not bound or row.get('ambiguous')):
        row['missing'] = row.get('unavailable', 'no identity-bound session evidence')
    if row.get('tool'):
        row['binding'] = dict(source=BINDINGS[canonical(row['tool'])],
                              mode=row.get('request', row['role']),
                              status='unavailable' if identity_unknown(row) else
                              'conflict' if row.get('ambiguous') else
                              'bound' if bound else row.get('missing', 'absent'),
                              native=row.get('nativeBinding', 'not requested'),
                              supply='--sessions with tool, pid, start, hostBoot and full sessionId')
    row['health'] = classify(row, sessions)
    row['processHealth'] = ('zombie' if row['state'].startswith('Z') else
                            'unavailable' if not row.get('start') else
                            'stopped' if row['state'].startswith('T') else 'live')
    row['transport'] = ('connected' if row.get('peers') else 'listening' if row.get('listening')
                        else 'unknown' if row.get('unavailable') or row.get('unresolvedSockets')
                        else 'none observed')
    row['turnActivity'] = ('running' if row['activity'] == 'active' else
                           'idle' if row['activity'] in ('idle', 'connected-idle') else 'unknown')
    states = {a['activity'] for a in bound}
    row['lifecycle'] = ('ambiguous' if row.get('ambiguous') else
                        'live' if row['health'] == 'active' else
                        'terminal' if states == {'historical'} else
                        'attached' if bound else 'historical' if row['activity'] == 'historical'
                        else 'unknown')


def idle_reason(row, rows, parents, excluded, args):
    reason = blocked(row)
    if reason:
        return reason
    if protected(row, rows, excluded):
        return 'active, service or explicitly protected subtree'
    if row['pid'] in parents:
        return 'parent or monitor process'
    if row['health'] in ('active', 'zombie'):
        return row['health']
    if row.get('recentCpu', float('inf')) > args.max_cpu:
        return 'unsampled or above CPU limit'
    if row['uptime'] < args.min_age:
        return 'below minimum age'
    return None


def maintenance(report, rows, args):
    excluded = set(args.protect_pid or [])
    excluded.update(p['pid'] for p in rows.values() if p.get('health') == 'active' or p.get('role') in SERVICES)
    parents = {r['ppid'] for r in rows.values()} | {os.getpid(), 1}
    for row in report:
        reason = idle_reason(row, rows, parents, excluded, args)
        row['maintenance'] = dict(eligible=not reason and sys.platform != 'darwin',
                                  reason=reason or ('read-only platform' if sys.platform == 'darwin'
                                                    else 'idle leaf within CPU and age limits'),
                                  readOnly=sys.platform == 'darwin')


def forest(report, rows, args, previous):
    included = {row['pid'] for row in report}
    if args.root in rows:
        included.add(args.root)
    if getattr(args, 'diagnose', False):
        diagnostic_roots(rows, included, report, args)
    children = defaultdict(list)
    for row in rows.values():
        children[row['ppid']].append(row)
    pending = list(included)
    while pending:
        parent = rows[pending.pop()]
        for child in children[parent['pid']]:
            if child['pid'] not in included and (not child['start'] or float(born(parent)) <= float(born(child))):
                included.add(child['pid'])
                pending.append(child['pid'])
    if not args.root:
        for pid in list(included):
            row = rows[pid]
            included.update(p['pid'] for p in ancestors(row, rows))
    nodes = []
    for pid in sorted(included):
        row = rows[pid]
        parent = rows.get(row['ppid'])
        node_data = {k: v for k, v in row.items() if not k.startswith('_') and k not in
                     ('ancestors', 'firstAncestors', 'peers')}
        if row.get('role') == 'process':
            node_data['role'] = ('wrapper' if row.get('executableEvidence') else
                                 'mcp-helper' if 'mcp' in row['name'].lower() else
                                 'code-mode' if 'code-mode' in row['name'] else
                                 'executor' if row['name'] in RUNTIMES | {'bash', 'sh', 'zsh', 'python3'}
                                 else 'helper')
        node_data['parent'] = None
        if row['ppid'] == 1 or pid == 1:
            node_data['parentState'] = 'PID 1 boundary'
        elif not parent:
            node_data['parentState'] = 'missing or vanished'
        elif not parent['start'] or not row['start']:
            node_data['parentState'] = 'identity unavailable'
        elif float(born(parent)) > float(born(row)):
            node_data['parentState'] = 'generation gap'
        else:
            node_data['parent'] = endpoint_identity(parent)
            node_data['parentState'] = 'visible' if parent['pid'] in included else 'outside selection'
        old = (previous or {}).get(pid)
        if old and identity(old) == identity(row) and old['ppid'] != row['ppid']:
            node_data.update(reparented=True, previousPpid=old['ppid'])
        if getattr(args, 'diagnose', False):
            view_fields(node_data, row, parent, args.local_detail)
        nodes.append(node_data)
    return nodes


def identity_unknown(row):
    return ('unverifiableIdentity' in row.get('evidenceWarnings', ()) or
            row.get('executableEvidence') in ('unverified', 'name-only', 'inaccessible', 'unknown-wrapper'))


def evidence_counts(report):
    evidence = Counter(missingBinding=0, missingProvider=0, conflictingIdentities=0,
                       unverifiableIdentity=0, malformed=0, stale=0, unreadable=0)
    for row in report:
        reasons = set(row.get('evidenceWarnings', ()))
        if identity_unknown(row):
            reasons.add('unverifiableIdentity')
        elif row.get('ambiguous'):
            reasons.add('conflictingIdentities')
        if row.get('missing'):
            reasons.add('missingBinding')
        evidence.update(reasons)
    return dict(evidence)


def coverage(rows, report, edges):
    processes = dict(getattr(rows, 'counts', dict(enumerated=len(rows), validated=len(rows))))
    report = list({row['pid']: row for row in report}.values())
    evidence = evidence_counts(report)
    sockets = Counter(observed=len(edges), confirmed=0, unresolvedType=0, unresolvedPeer=0, denied=0)
    for row in report:
        reasons = set(row.get('_warnings', ()))
        if 'descriptors' in row.get('unavailable', ''):
            reasons.add('denied')
        sockets.update(reasons)
    for edge in edges:
        sockets['unresolvedType'] += int(edge['transport'] == 'unknown')
        sockets['unresolvedPeer'] += int(bool(edge.get('uncertainty')))
        sockets['confirmed'] += int(edge['relation'] == 'peer')
    records = getattr(rows, 'launchCounts', {})
    incomplete = any(n for group in (processes, sockets, evidence, records)
                     for key, n in group.items() if key not in
                     ('enumerated', 'validated', 'exited', 'departed', 'observed', 'confirmed'))
    sockets['visibility'] = ('not sampled' if not report else 'partial' if any(
        row.get('unavailable') or row.get('_warnings') for row in report) else 'observed')
    host = dict(processes=processes, launches=dict(records), evidence=evidence_counts(rows.values()))
    return dict(complete=not incomplete and sockets['visibility'] != 'partial',
                selected=len(report), processes=processes, host=host,
                sockets=dict(sockets), evidence=dict(evidence), launches=dict(records))


def graph_report(args, rows, report, sources, previous):
    nodes = forest(report, rows, args, previous) if args.forest else []
    observed = [rows[node['pid']] for node in nodes] if args.forest else report
    for row in observed:
        row['_reported'] = True
    edges = [edge for row in observed for edge in row.get('_edges', [])]
    summary = coverage(rows, observed, edges)
    missing = len(set(getattr(args, 'pid', None) or ()) - rows.keys())
    if missing:
        summary['processes']['missingPid'] = missing
        summary['complete'] = False
    if args.verbose:
        for stage in ('processes', 'sockets', 'evidence', 'launches'):
            counts = ' '.join(f'{key}={n}' for key, n in summary[stage].items() if n)
            if counts:
                print(f'coverage {stage} {counts}', file=sys.stderr)
    graph = dict(coverage=summary, sampledAt=time.time())
    if args.forest:
        graph['nodes'] = nodes
    if args.sockets:
        graph['edges'] = edges
        if previous is not None:
            prior = {e['socketId']: e for r in previous.values() if r.get('_reported') for e in r.get('_edges', [])}
            current = {e['socketId']: e for e in edges}
            changes = []
            for old, new, change in ((prior, current, 'detach'), (current, prior, 'attach')):
                for key, edge in old.items():
                    if key not in new or edge['peer'] != new[key]['peer']:
                        changes.append(dict(edge, change=change))
            graph['changes'] = changes
    if args.sources:
        graph['sources'] = [{k: v for k, v in s.items() if k in
                             ('pid', 'start', 'hostBoot', 'direct', 'observed', 'spawned', 'descendants')}
                            for s in sources]
    if getattr(args, 'diagnose', False):
        timeline(graph, rows, args, previous)
    return graph


def print_graph(graph):
    print('coverage=' + json.dumps(graph['coverage']))
    nodes = graph.get('nodes', graph.get('rows', []))
    children = defaultdict(list)
    for row in nodes:
        if row.get('parentState') == 'visible':
            children[row['ppid']].append(row)
        else:
            children[None].append(row)
    seen = set()
    # Also render disconnected cycles from an inconsistent process sample.
    for root in children[None] + nodes:
        pending = [(root, 0)]
        while pending:
            row, depth = pending.pop()
            if row['pid'] in seen:
                continue
            seen.add(row['pid'])
            prefix = '  ' * depth + ('|- ' if depth else '')
            keys = ('name', 'pid', 'start', 'ppid', 'role', 'session', 'threadId', 'turnId')
            fields = [k for k in keys if k in row] + [k for k in row if k not in keys]
            print(prefix + ' '.join(f'{key}={json.dumps(row[key])}' for key in fields))
            pending.extend((child, depth+1) for child in reversed(children[row['pid']]))
    for source in graph.get('sources', []):
        print('source=' + json.dumps(source))
    for edge in graph.get('edges', []) + graph.get('changes', []):
        target = (edge['peer'] or {}).get('pid', edge['relation'])
        arrow = {'inbound': '<--', 'outbound': '-->'}.get(edge['direction'], '---')
        print(f"{edge['node']['pid']} {arrow} {target} {edge['transport']} " + json.dumps(edge))

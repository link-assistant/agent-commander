"""Terminal view and safe process labels. No rendering of raw argv or environment."""
import textwrap
import itertools

TERMINALS = {'warp', 'warpterminal', 'terminal', 'iterm2', 'kitty', 'alacritty',
             'wezterm-gui', 'gnome-terminal-server', 'konsole', 'tmux', 'tmux: server',
             'screen', 'xterm', 'ghostty', 'windows terminal'}
COMMANDS = {'exec', 'run', 'app-server', 'daemon', 'pid-update-loop', 'update-loop',
            'serve', 'server', 'attach', 'mcp', 'mcp-server', 'acp', 'resume', 'fork',
            'proxy', 'start', 'status', 'stop', 'restart', 'web'}
ROLES = {'daemon': 'managed server', 'supervisor': 'updater', 'cli': 'agent CLI',
         'client': 'attached client', 'helper': 'non-agent helper', 'executor': 'shell/runtime'}


def label(value):
    # Prevent terminal control sequences, newline injection and accidental
    # framing of an RPC request back to either host.
    return re.sub(r'[^a-zA-Z0-9._+:/() -]', '?', str(value or 'unknown'))[:96]


def safe_invocation(row, args):
    if not args or not args[0]:
        return
    first = Path(args[0]).name
    name = label(first) if re.fullmatch(r'[-.\w+]{1,64}', first) else '[omitted]'
    shown = [name]
    script = row.get('_scriptIndex')
    hidden = False
    value = False
    for i, arg in enumerate(args[1:49], 1):
        if hidden:
            shown.append('[omitted]')
        elif value:
            shown.append('unix://' if value == '--listen' and arg == 'unix://' else '[omitted]')
            value = False
        elif script == i:
            shown.append(label(Path(arg).name))
        elif first.lstrip('-') in ('bash', 'sh', 'zsh', 'fish', 'dash') and re.fullmatch('-[il]*c', arg):
            shown.append(arg)
            hidden = True
        elif row.get('tool') and (arg in SWITCHES | COMMANDS or arg == '--managed-daemon'):
            shown.append(arg)
        elif row.get('tool') and arg in VALUES | CODEX_VALUES:
            shown.append(arg)
            value = arg
        else:
            shown.append('[omitted]')
            hidden = True
    if len(args) > 49:
        shown.append(f'[{len(args)-49} more omitted]')
    row['_safeArgv'] = shown


def view_fields(node, row, parent, local):
    image = row.get('_image')
    node['executable'] = label(image.name) if image else None
    node['package'] = row.get('_package') if row.get('executableEvidence') == 'package' else None
    node['argv'] = row.get('_safeArgv', [])
    node['parentName'] = label(parent['name']) if parent and node['parentState'] != 'generation gap' else None
    node['workingDirectoryId'] = opaque(str(row['_cwd'])) if row.get('_cwd') else None
    node['startedAt'] = row.get('_created')
    if local:
        node['paths'] = {k: os.path.normpath(v) for k, v in
                         (('cwd', row.get('_cwd')), ('executable', image), ('home', row.get('_home')),
                          ('script', row.get('_script'))) if v and Path(v).is_absolute()}


def diagnostic_roots(rows, included, report, args):
    if args.root:
        return
    if not args.pid and not args.tool and not args.name:
        included.update(r['pid'] for r in rows.values() if r['name'].lower() in TERMINALS)
    # A denied login breaks generation verification, but the OS boundary
    # can still provide context. Never convert these hints into parent edges.
    for row in report:
        seen = set()
        while row and row['pid'] not in seen:
            seen.add(row['pid'])
            if row['name'].lower() in TERMINALS:
                included.add(row['pid'])
            parent = rows.get(row['ppid'])
            if parent and row.get('start') and float(born(parent)) > float(born(row)):
                break
            row = parent
    # Follow verified local peers without turning a socket into a parent.
    pending = list(included)
    while pending:
        for peer in rows[pending.pop()].get('peers', ()):
            if peer not in included:
                included.add(peer)
                pending.append(peer)


def walk_nodes(nodes):
    children = defaultdict(list)
    for row in nodes:
        children[row['ppid'] if row['parentState'] == 'visible' else None].append(row)
    seen = set()
    for root in children[None] + nodes:
        pending = [(root, 0)]
        while pending:
            node, depth = pending.pop()
            if node['pid'] not in seen:
                seen.add(node['pid'])
                yield node, depth
                pending.extend((c, depth+1) for c in reversed(children[node['pid']]))


def id_lines(node, retained):
    for item in node.get('associations', []) + node.get('retained', []):
        if item['activity'] in ('requested', 'inferred'):
            continue
        ids = ' '.join(f'{field}={item[field]}' for field in ('sessionId', 'threadId', 'subagentId', 'turnId', 'clientTurnId')
                       if item.get(field))
        if not ids:
            continue
        if item['activity'] == 'historical':
            key = (node.get('instance'), ids)
            if key in retained:
                continue
            retained.add(key)
            group = 'retained'
        else:
            group = 'current' if not node.get('ambiguous') else 'conflicting'
        yield f"{group} {ids} ({item['source']} {item.get('confidence')} at {item.get('observedAt')})"


def tty_label(node):
    return 'tty=' + (label(node['tty']) if node.get('tty') else '-')


def process_lines(node, depth, retained, why):
    name = label(node['name'])
    role = ROLES.get(node['role'], node['role'])
    if name.lower() in TERMINALS:
        role = 'terminal/multiplexer'
    yield '  ' * min(8, depth) + ('+- ' if depth else '') + f"{name} [{node['pid']}] {role} {tty_label(node)}"
    parent = node.get('parentName') or 'unknown'
    yield f"parent {parent} [{node['ppid']}] {node['parentState']}"
    yield f"original launcher {node.get('originalLauncher', 'unknown')}"
    yield 'argv ' + (' '.join('[omitted]' if arg == '[omitted]' else f'[{arg}]'
                              for arg in node['argv']) or 'unknown')
    yield (f"image {node['executable'] or 'unknown'} package {node['package'] or 'unknown'} "
           f"script {label(node.get('launcher'))} ({node.get('executableEvidence', 'OS')})")
    when = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(node['startedAt'])) if node['startedAt'] else 'unknown'
    yield f"{when} elapsed {node['uptime']}s start={node['start']} boot={node.get('hostBoot')}"
    yield (f"group {node.get('processGroup')} OS session {node.get('osSession')} foreground {node.get('foreground')} "
           f"cwd ID {node.get('workingDirectoryId')} isolation {node.get('isolation')}")
    yield (f"health {node.get('processHealth')} turn {node.get('turnActivity')} CPU {node.get('cpu')}% "
           f"memory {node.get('mem')}%")
    yield f"protection {node['maintenance']['reason']}"
    if node.get('unavailable'):
        yield node['unavailable']
    if node.get('binding'):
        yield f"binding {node['binding']['status']} / {node['binding']['native']}"
        if node['binding']['applicable'] and node['binding']['status'] != 'bound':
            yield f"{node['tool']} needs {node['binding']['supply']}"
    if node.get('historicalIdentity'):
        prior = node['historicalIdentity']
        yield f"Previously verified {prior['tool']} {prior['role']} ({prior['proof']} at {prior['at']})"
    if node.get('serviceState'):
        yield node['serviceState']
        yield node['nextCheck']
    if node.get('reaping'):
        yield node['reaping']
    if node.get('reparented'):
        yield f"reparented from [{node['previousPpid']}]"
    if why:
        yield why['reason']
        for field in ('lastOwner', 'lastClient', 'lastTurn', 'restartSource'):
            if why[field]:
                yield f'{field} {why[field]}'
    for key, value in node.get('paths', {}).items():
        yield f'{key} {ascii(value)}'
    yield from id_lines(node, retained)


def group_lines(group):
    yield f"Shared {group['provider']} server PID={group['pid']} generation={group['server']}"
    for client in group['clients']:
        yield (f"Client PID={client['pid']} PPID={client['ppid']} {tty_label(client)} "
               f"attachment={client['status']} original launcher={client['originalLauncher']}")
        for link in client['connections']:
            yield f"  {link['transport']} {link['connectionId']} (observed via {link['evidence']})"
            for item in link['attachments']:
                yield (f"  reported attachment sessionId={item.get('sessionId')} "
                       f"threadId={item.get('threadId')} at {item['at']}")
        for item in client['serviceBindings']:
            yield (f"  service binding sessionId={item.get('sessionId')} threadId={item.get('threadId')} "
                   f"({client['evidence']}, {item['confidence']})")
    for writer in group['writerSessions']:
        yield f"Server sessionId={writer['sessionId']} (header+writer, TTY unresolved by lock)"
        for tid in writer['threadIds']:
            yield f"  threadId={tid}"
    if any(c['status'] == 'unresolved' for c in group['clients']):
        yield 'Unresolved group. Record before connecting. Add --events FILE for client-specific provider replies.'
        yield group['recordCommand']


def human_view(graph, width):
    width = max(40, width)
    left = (width - 3) * 3 // 5
    right = width - 3 - left
    nodes = graph['nodes']
    names = {n['pid']: label(n['name']) for n in nodes}
    timeline = graph['timeline']
    coverage = graph['coverage']
    def wrapped(lines, size):
        for line in lines:
            yield from textwrap.wrap(line, size, subsequent_indent='  ', break_on_hyphens=False)
    def show(line):
        print(*wrapped([line], width), sep='\n')
    show(f"Coverage {'complete' if coverage['complete'] else 'partial'} | {len(nodes)} selected / "
         f"{coverage['processes']['enumerated']} enumerated | sockets {coverage['sockets']['visibility']}")
    sockets = coverage['sockets']
    show("Cross-process connections {peerConnections} | self connections {selfConnections} | "
         "one end selected {oneEnd} | both ends selected {bothEnds}".format(**sockets))
    show("Endpoints: peer {peerEndpoints} | self {selfEndpoints} | external {externalEndpoints} | "
         "listeners {listeners} | unresolved {unresolvedEndpoints}".format(**sockets))
    show("Endpoint direction: inbound {inbound} | outbound {outbound} | unknown {unknownDirection}. "
         "Warnings can overlap, including external peers outside visibility.".format(**sockets))
    for name, unit in coverage.get('diagnostics', {}).get('units', {}).items():
        show(f"{name} - {unit}")
    for key in ('processes', 'launches', 'evidence', 'sockets'):
        counts = coverage[key]
        show(key + ' ' + ' '.join(f'{k}={v}' for k, v in counts.items() if v or k == 'enumerated'))
    show('Host evidence ' + ' '.join(f'{k}={v}' for k, v in coverage['host']['evidence'].items() if v))
    for row in coverage.get('diagnostics', {}).get('affected', []):
        show(f"PID={row['pid']} " + ', '.join(row['reasons']) + ' ' +
             ' '.join(f'{k}={v}' for k, v in row['uncertainPeers'].items()))
    for check in coverage.get('diagnostics', {}).get('checks', []):
        show(f"{check['category']} ({', '.join(check['reasons'])}) {check['nextCheck']}")
    for child in timeline.get('reaping', []):
        show(f"{child['node']} {child['state']}")
    show('Observation start %.3f | dropped %d | gaps %d' %
         (timeline['observationStart'], timeline['dropped'], timeline['gaps']))
    if timeline['coldStart'] or timeline['gaps'] or timeline['dropped']:
        show('Cold start or recording gap. Earlier launches unknown. Use --record FILE --watch 2 in a private directory.')
    if timeline['denied'] or coverage['sockets']['visibility'] == 'partial':
        show('Partial visibility. Check same-user procfs or lsof access and OS privacy permissions.')
    show('Arguments in brackets. Values, prompts and unknown arguments omitted. Use --human --pid N to focus.')
    show('Oldest unexplained survivor ' + (timeline['oldestUnexplained'] or 'unknown'))
    for group in graph.get('serviceGroups', []):
        for line in group_lines(group):
            show(line)
    for store in graph.get('inventory', []):
        show('Recorded sessions ' + json.dumps({k: v for k, v in store.items() if k != 'items'}))
        for item in store['items']:
            show(json.dumps(item))
    edges = defaultdict(list)
    for edge in graph['edges']:
        edges[edge['node']['pid']].append(edge)
    reasons = {s['node']: s for s in timeline['survivors'] if s['node']}
    retained = set()
    def columns(a, b):
        for x, y in itertools.zip_longest(wrapped(a, left), wrapped(b, right), fillvalue=''):
            print(f'{x:<{left}} | {y}'.rstrip())
    columns(['OS parent forest'], ['Network / sockets'])
    for node, depth in walk_nodes(nodes):
        pid = node['pid']
        role = ROLES.get(node['role'], node['role'])
        if node['name'].lower() in TERMINALS:
            role = 'terminal/multiplexer'
        counts = Counter(edge['relation'] for edge in edges[pid])
        summary = ', '.join(f'{n} {k}' for k, n in counts.items()) or node['transport']
        columns(['  ' * min(depth, 8) + ('+- ' if depth else '') +
                 f"{label(node['name'])} [{pid}] {role} {tty_label(node)}"], [f'[{pid}] {summary}'])
    columns(['Process evidence'], ['Direction and peers'])
    for node, depth in walk_nodes(nodes):
        pid = node['pid']
        connections = Counter()
        for e in edges[pid]:
            peer = (e['peer'] or {}).get('pid')
            target = f"{names.get(peer, 'unknown')} [{peer}]" if peer else e['relation']
            ends = f" {e['selectedEnds']}/2 ends selected" if 'selectedEnds' in e else ''
            connections[f"{e['direction']} {e['transport']} {target} ({e['evidence']}){ends}"] += 1
        network = [f"[{pid}] {count} x {key}" for key, count in connections.items()]
        columns(process_lines(node, depth, retained, reasons.get(generation(node))),
                network or [f"[{pid}] {node['transport']}"])
    show('Launch and service causes')
    causal = defaultdict(list)
    for link in timeline['links']:
        if link['kind'] in ('spawn', 'fork', 'create', 'reuse', 'restart', 'request', 'lease', 'handoff'):
            causal[link['target']].append(link)
    for survivor in timeline['survivors']:
        show(f"{survivor['node'] or 'unknown'} {survivor['reason']}")
        seen = set()
        pending = [(survivor['node'], 1)]
        while pending:
            key, depth = pending.pop()
            if key in seen:
                continue
            seen.add(key)
            prefix = '  ' * min(depth, 6) + '+- '
            if not causal[key]:
                show(prefix + 'earlier cause unknown')
            for link in causal[key]:
                show(f"{prefix}{link['kind']} via {link['relation']} {link['source']} ({link['confidence']})")
                pending.append((link['source'], depth+1))
    show('Causal timeline | observed parents and sockets do not establish launch or request routing')
    for e in timeline['events']:
        refs = ' '.join(f'{k}={v}' for k, v in e.items() if k not in
                        ('at', 'source', 'kind', 'confidence', 'node', 'id'))
        show(f"{e['at']:.3f} {e['node']} {e['kind']} {refs} ({e.get('source')} / {e.get('confidence')})")

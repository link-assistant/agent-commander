"""Parse only known command positions. Never return arbitrary positionals."""
from pathlib import Path
import re

TOOLS = {'claude', 'codex', 'agent', 'gemini', 'qwen', 'opencode', 'agy', 'antigravity', 'pi'}
RESUME = {
    'claude': {'--resume', '-r'}, 'qwen': {'--resume', '-r', '--session'},
    'gemini': {'--resume', '-r'}, 'agent': {'--resume', '--session', '-s'},
    'opencode': {'--session', '-s'}, 'pi': {'--session'},
    'agy': {'--conversation'}, 'antigravity': {'--conversation'}, 'codex': set(),
}
VALUES = {
    '--model', '-m', '--system-prompt', '--append-system-prompt', '--system-prompt-file',
    '--append-system-prompt-file', '--prompt', '--input-format', '--output-format',
    '--file', '--image', '--add-dir', '--include-directories', '--settings', '--effort',
    '--permission-mode', '--permission', '--approval-mode', '--mcp-config', '--json-schema',
    '--json-standard', '--variant', '--format', '--mode', '--provider', '--project',
    '--temperature', '--fallback-model', '--permission-prompts', '--session-dir',
    '--port', '--workspace', '--remote', '--attach', '--listen', '--env', '--remote-auth-token-env', '--message',
}
CODEX_VALUES = {'-p', '--profile', '-c', '--config', '-C', '--cd', '--ask-for-approval',
                '-a', '-s', '--sandbox', '-i', '--output-schema', '-o', '--output-last-message',
                '--enable', '--disable', '--local-provider', '--service-tier', '--reasoning-summary'}
SWITCHES = {
    '--json', '--verbose', '--compact-json', '--print', '--no-interactive', '--no-session',
    '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '--full-auto',
    '--dangerously-skip-permissions', '--include-partial-messages', '--standalone',
    '--no-server', '--replay-user-messages', '--strict-mcp-config', '--use-existing-claude-oauth',
    '--remote-control', '--analytics-default-enabled',
    '--checkpointing', '--all-files', '--yolo', '-y', '--ephemeral', '--all', '--oss',
}


def valid_id(value):
    return (isinstance(value, str) and re.fullmatch(r'[a-zA-Z0-9_][a-zA-Z0-9_-]{0,127}', value)
            and value.lower() not in ('latest', 'last', 'current', 'most-recent'))


UUID = r'[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}'
LAUNCH_PACKAGES = {
    '@openai/codex': 'codex', '@anthropic-ai/claude-code': 'claude',
    '@link-assistant/agent': 'agent', '@google/gemini-cli': 'gemini',
    '@qwen-code/qwen-code': 'qwen', 'opencode-ai': 'opencode', '@opencode/cli': 'opencode',
    '@mariozechner/pi-coding-agent': 'pi', '@earendil-works/pi-coding-agent': 'pi',
}
RUNTIMES = {'node', 'nodejs', 'bun', 'deno'}
RUNTIME_VALUES = {'-r', '--require', '--import', '--loader', '--experimental-loader',
                  '--env-file', '--conditions', '-C', '--config', '--cwd', '--preload',
                  '--import-map', '--cert', '--v8-flags', '--max-old-space-size'}
RUNTIME_SWITCHES = {'run', '--enable-source-maps', '--no-warnings', '--no-deprecation',
                    '--experimental-strip-types', '--experimental-modules', '--bun',
                    '--allow-all', '-A', '--quiet', '--no-check', '--cached-only', '--watch',
                    '--allow-read', '--allow-write', '--allow-run', '--allow-net', '--allow-env',
                    '--allow-sys', '--unstable', '--inspect', '--inspect-brk'}


def full_id(tool, value):
    """Recognized native wire formats. Unknown versions remain selectors."""
    if not valid_id(value):
        return False
    if tool in ('agent', 'opencode'):
        if re.fullmatch(r'ses_[0-9a-f]{12}[A-Za-z0-9]{14}', value):
            return True
        if tool == 'opencode':
            return False
    return (tool in TOOLS and bool(re.fullmatch(UUID, value)) and
            value.replace('-', '') != '0' * 32)


def launcher_info(name, args):
    first = Path(args[0]).name if args else name
    if args and first not in TOOLS | RUNTIMES and Path(args[0]).is_absolute():
        try:
            if Path(args[0]).is_symlink():
                first = Path(args[0]).resolve(strict=True).name
        except (OSError, RuntimeError):
            return None, 0, None, 'inaccessible'
    # This is only a candidate. The OS image and the installed bin mapping
    # must agree before it can participate in any session association.
    if first == 'opencode.exe' or name == 'opencode.exe':
        return 'opencode', 1, None, 'executable' if args else 'unverified'
    if first not in RUNTIMES:
        tool = first if first in TOOLS else name if name in TOOLS else None
        return tool, 1, None, 'executable' if tool and args else 'unverified' if tool else None
    i = 1
    while i < len(args):
        key, sep, value = args[i].partition('=')
        if key == '--':
            i += 1
            break
        if key in RUNTIME_VALUES:
            i += 1 if sep else 2
        elif key in RUNTIME_SWITCHES:
            i += 1
        elif key.startswith('-'):
            return None, 0, None, 'unknown-wrapper'
        else:
            break
    if i >= len(args):
        return None, 0, None, 'unknown-wrapper'
    script = Path(args[i])
    try:
        resolved = script.resolve() if script.is_absolute() else script
    except (RuntimeError, OSError):
        return None, 0, None, 'inaccessible'
    for package, tool in LAUNCH_PACKAGES.items():
        if ('/' + package + '/') in ('/' + resolved.as_posix()) and resolved.stem in (
                tool, 'cli', 'index', 'main', 'entry', 'agent-cli', 'cli-entry', 'qwen-code', 'gemini-cli'):
            return tool, i + 1, resolved.name, package
    candidate = any(path.stem in TOOLS or any(p in TOOLS for p in path.parts[-4:-1])
                    for path in (script, resolved))
    return None, 0, None, 'name-only' if candidate else None


def executable(name, args):
    return launcher_info(name, args)[:3]


def invocation(name, args):
    tool, i, launcher, confidence = launcher_info(name, args)
    row = dict(tool=tool, session=None, launcher=launcher)
    if confidence in LAUNCH_PACKAGES:
        row['_scriptIndex'] = i - 1
        row['_package'] = confidence
        confidence = 'package'
    if confidence:
        row['executableEvidence'] = confidence
    if not tool:
        return row
    row.update(role='cli', request='fresh')
    values = VALUES.copy()
    if tool == 'codex':
        values.update(CODEX_VALUES)
    if tool in ('claude', 'qwen', 'gemini', 'agent', 'agy', 'antigravity'):
        values.add('-p')
    if tool in ('agy', 'antigravity', 'claude'):
        values.add('--print')
    if tool in ('opencode', 'qwen'):
        values.add('--server' if tool == 'opencode' else '--sandbox')
    fork = no_fork = False
    command = None
    selector = False
    requested = explicit = None
    while i < len(args):
        arg = args[i]
        i += 1
        if arg == '--':
            break
        key, sep, value = arg.partition('=')
        if key in ('--remote', '--attach', '--remote-agent', '--cloud', '--teleport', '--bg', '--server'):
            row['attachment'] = True
            row['role'] = 'client'
        if key in ('--managed-daemon', '--listen'):
            row['role'] = 'daemon' if key == '--managed-daemon' or row['role'] == 'daemon' else 'server'
        if (command == 'attach' and not arg.startswith('-') and requested is None):
            if tool == 'claude':
                requested = arg
                break
            if tool == 'opencode' and arg.startswith(('http://', 'https://')):
                command = 'attached'
                continue
            break
        if key in RESUME[tool] or (tool == 'claude' and key in ('--teleport', '--cloud')) or (tool == 'pi' and key == '--fork') or (
                key == '--session-id' and tool in ('claude', 'qwen', 'gemini', 'pi')):
            if not sep and i < len(args) and not args[i].startswith('-'):
                value = args[i]
                i += 1
            if key == '--session-id':
                explicit = value
            else:
                requested = value
                fork |= key == '--fork'
        elif key in ('--continue', '--last') or (key == '-c' and tool != 'codex'):
            selector = True
            row.update(requestedSelector=key, selectorKind='alias')
            requested = ''
        elif key in ('--fork-session', '--fork'):
            fork = True
        elif key == '--no-fork':
            no_fork = True
        elif key in values:
            if not sep and i < len(args) and args[i] == '--':
                break
            if not sep and i < len(args):
                value = args[i]
                i += 1
            if key in ('--listen', '--remote') and value.startswith('unix://'):
                row['_endpoint'] = value[7:]
            if key == '--mode' and value == 'rpc':
                row['role'] = 'server'
        elif key in ('--acp', '--serve', '--headless-server', '--remote-control', '--hub'):
            row['role'] = 'server'
        elif key in SWITCHES or key in ('--managed-daemon', '--remote-agent', '--cloud', '--bg',
                                         '--server', '--sandbox') or (key == '-p' and tool == 'pi'):
            continue
        elif tool == 'codex' and command in (None, 'exec') and arg in ('resume', 'fork'):
            command = arg
            fork = arg == 'fork'
            requested = ''
        elif tool == 'codex' and command in ('resume', 'fork') and not arg.startswith('-'):
            if requested != '' or selector:
                break
            requested = arg
        elif command is None and tool != 'pi' and arg in ('exec', 'run', 'app-server', 'serve', 'web', 'daemon',
                                         'attach', 'acp', 'mcp-server', 'mcp', 'remote-control'):
            command = arg
            if arg == 'attach':
                row['attachment'] = True
                row['role'] = 'client'
            elif arg not in ('run', 'exec'):
                row['role'] = 'server'
        elif command == 'app-server' and arg == 'proxy':
            row['role'] = 'proxy'
            break
        elif command in ('daemon', 'app-server') and arg in ('version', 'status', 'stop', 'start', 'restart'):
            row['role'] = 'status' if arg in ('status', 'version') else 'control'
            break
        elif command in ('app-server', 'daemon') and arg == 'daemon':
            command = 'daemon'
            row['role'] = 'control'
        elif command == 'daemon' and arg in ('pid-update-loop', 'update-loop'):
            row['role'] = 'supervisor'
            break
        else:
            # Unknown option arity or positional prompt. Never scan through it.
            break
    if tool == 'agent' and requested is not None and not no_fork:
        fork = True
    if requested is not None:
        row['request'] = 'fork' if fork else 'resume'
        if tool == 'pi' and ('/' in requested or requested.endswith('.jsonl')):
            row['_sessionFile'] = requested
            row['sessionFile'] = True
        elif valid_id(requested) and not (tool == 'gemini' and requested.isdecimal()):
            row['sourceId' if fork else 'requestedId'] = requested
        else:
            row['selector'] = True
    if explicit and valid_id(explicit):
        row['requestedId'] = explicit
    if fork:
        row['request'] = 'fork'
    choice = explicit or requested
    if isinstance(choice, str) and re.fullmatch(r'[a-zA-Z0-9_][a-zA-Z0-9_ .-]{0,127}', choice) and not row.get('sessionFile'):
        row['requestedSelector'] = choice
        row['selectorKind'] = ('full' if full_id(tool, choice) else
                               'prefix' if re.fullmatch(r'ses_[a-zA-Z0-9]{1,25}|[a-fA-F0-9-]{1,35}', choice) else 'alias')
    if row.get('attachment') and not fork:
        row['request'] = 'attach'
    return row


def identify(name, args):
    row = invocation(name, args)
    return row['tool'], row.get('requestedId')

"""Parse only known command positions. Never return arbitrary positionals."""
from pathlib import Path
import re

TOOLS = {'claude', 'codex', 'agent', 'gemini', 'qwen', 'opencode', 'agy', 'antigravity', 'pi'}
RESUME = {
    'claude': {'--resume', '-r'}, 'qwen': {'--resume', '-r'},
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
    '--remote', '--attach', '--listen', '--env', '--remote-auth-token-env', '--message',
}
CODEX_VALUES = {'-p', '--profile', '-c', '--config', '-C', '--cd', '--ask-for-approval',
                '-a', '-s', '--sandbox', '-i', '--output-schema', '-o', '--output-last-message',
                '--enable', '--disable', '--local-provider'}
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


def executable(name, args):
    first = Path(args[0]).name if args else name
    if first in ('node', 'bun', 'deno', 'nodejs'):
        index = 1
        while index < len(args) and args[index] in ('run', '--enable-source-maps', '--no-warnings'):
            index += 1
        if index == len(args):
            return None, 0, None
        script = Path(args[index])
        tool = script.stem
        if tool in ('index', 'cli', 'main', 'entry'):
            packages = {'claude-code': 'claude', 'gemini-cli': 'gemini', 'qwen-code': 'qwen',
                        'pi-coding-agent': 'pi', 'opencode-ai': 'opencode'}
            tool = next((packages.get(part, part) for part in reversed(script.parts[-5:-1])
                         if part in packages or part in TOOLS - {'pi'}), None)
        return (tool if tool in TOOLS else None), index + 1, script.name if script.is_absolute() else None
    return (first if first in TOOLS else name if name in TOOLS else None), 1, None


def invocation(name, args):
    tool, i, launcher = executable(name, args)
    row = dict(tool=tool, session=None, launcher=launcher)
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
        if key in ('--remote', '--attach', '--remote-agent', '--cloud', '--bg', '--server'):
            row['role'] = 'client'
        if key in ('--managed-daemon', '--listen'):
            row['role'] = 'daemon' if key == '--managed-daemon' or row['role'] == 'daemon' else 'server'
        if key in RESUME[tool] or (tool == 'pi' and key == '--fork') or (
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
        elif key in ('--acp', '--serve', '--headless-server'):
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
                row['role'] = 'client'
            elif arg not in ('run', 'exec'):
                row['role'] = 'server'
        elif command in ('app-server', 'daemon') and arg == 'daemon':
            command = 'daemon'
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
    return row


def identify(name, args):
    row = invocation(name, args)
    return row['tool'], row.get('requestedId')

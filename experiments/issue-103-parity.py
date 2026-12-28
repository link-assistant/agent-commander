"""Compare the two start-agent inspectors after building the Rust debug binary."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / 'examples/config'
COMMANDS = [['node', ROOT / 'js/bin/start-agent.mjs'], [ROOT / 'rust/target/debug/start-agent']]


def compare(cwd, args, overlay=False, valid=True):
    env = dict(os.environ, XDG_CONFIG_HOME=str(cwd),
               AGENT_COMMANDER_CONFIG='trial.lino' if overlay else '')
    reports = []
    for cli in COMMANDS:
        run = subprocess.run([*cli, '--show-config', '--format', 'json', '--working-directory', str(cwd), *args],
                             env=env, cwd=cwd, text=True, capture_output=True, check=False)
        assert (run.returncode == 0) == valid, (cli, args, run.stderr)
        assert 'synthetic-private' not in run.stdout + run.stderr
        if valid:
            reports.append(json.loads(run.stdout))
    if valid:
        assert reports[0] == reports[1], (args, reports)


def main():
    with tempfile.TemporaryDirectory() as directory:
        cwd = Path(directory)
        for path in FIXTURES.glob('*.lino'):
            shutil.copy(path, cwd)
        (cwd / 'agent-commander').mkdir()
        shutil.copy(cwd / 'global.lino', cwd / 'agent-commander/config.lino')
        (cwd / '.agent-commander').mkdir()
        (cwd / '.agent-commander/config.lino').write_text(
            'tool claude timeout-ms 42s\ndefaults json false', encoding='utf8')
        for scenario in json.loads((FIXTURES / 'scenarios.json').read_text()):
            compare(cwd, scenario['args'], scenario.get('overlay'))
        for tool in json.loads((FIXTURES / 'adapters.json').read_text()):
            compare(cwd, ['--tool', tool, '--config', 'adapters.lino'])
        for tool, statement in [
            ('codex', 'sandbox workspace-write'),
            ('codex', 'approval-mode on-request'),
            ('claude', 'native env PRIVATE synthetic-private'),
            ('gemini', 'sandbox true'),
            ('opencode', 'endpoint "http://localhost:4096"'),
            ('agent', 'temperature 0'),
            ('agy', 'plan-only true'),
            ('qwen', 'add-dir "path one" two'),
        ]:
            compare(cwd, ['--tool', tool, '--config-lino', f'tool {tool} {statement}'])
        for bad in ['schema 2', 'defaults: (json true)', 'defaults uses missing',
                    'defaults json yes', 'defaults read-only true',
                    'defaults gateway-base-url "https://synthetic-private@example.test"',
                    'defaults timeout-ms (']:
            compare(cwd, ['--tool', 'pi', '--config-lino', bad], valid=False)
        print('Configuration values, origins, aliases, native settings and rejection checks agree.')


if __name__ == '__main__':
    main()

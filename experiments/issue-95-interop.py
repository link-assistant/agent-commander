"""Cross-check both installed formats using a synthetic OpenCode session."""
import json
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
NODE = ['node', ROOT / 'js/bin/conversation-agent.mjs']
RUST = [ROOT / 'rust/target/debug/conversation-agent']


def run(cli, *args):
    return subprocess.check_output([*cli, *args], text=True)


with tempfile.TemporaryDirectory() as work:
    directory = Path(work)
    source = directory / 'export.json'
    source.write_text(json.dumps({
        'info': {'id': 'ses_1', 'time': {'created': 1234}, 'title': 'A & B'},
        'messages': [
            {'type': 'user', 'text': 'Test quotes " and newline\nこんにちは'},
            {'type': 'assistant', 'content': [
                {'type': 'tool', 'id': 't', 'name': 'read',
                 'state': {'input': {'name': 'a'}, 'content': [{'type': 'text', 'text': 'done'}]}},
                {'type': 'text', 'text': 'OK'},
            ]},
        ],
    }), encoding='utf-8')
    expected = json.loads(run(NODE, 'export', 'opencode', source, '@.json'))
    for i, (writer, reader) in enumerate([(NODE, RUST), (RUST, NODE)]):
        for fmt in ('lino', 'json', 'yaml', 'xml'):
            output = directory / f'{i}.{fmt}'
            run(writer, 'export', 'opencode', source, output)
            assert json.loads(run(reader, 'import', output, '@.json')) == expected
            print(f'{writer[0]} -> {reader[0]} {fmt} OK')
    standalone = [['node', ROOT / 'js/node_modules/@link-assistant/conversation/bin/conversation.js']]
    if os.environ.get('CONVERSATION_RUST_BIN'):
        standalone.append([os.environ['CONVERSATION_RUST_BIN']])
    for i, cli in enumerate(standalone):
        for fmt in ('lino', 'json', 'yaml', 'xml'):
            output = directory / f'upstream-{i}.{fmt}'
            run(cli, 'import', 'opencode', source, output)
            for j, commander in enumerate((NODE, RUST)):
                restored = directory / f'restored-{i}-{j}-{fmt}.json'
                run(cli, 'export', 'session', directory / f'{j}.{fmt}', restored)
                assert json.loads(restored.read_text()) == json.loads(source.read_text())
                assert json.loads(run(commander, 'import', output, '-', '--target', 'session')) == json.loads(source.read_text())
                assert 'こんにちは' in run(cli, 'replay', directory / f'{j}.{fmt}')
                assert 'こんにちは' in run(commander, 'replay', output)
            print(f'{cli[0]} <-> both Commander hosts {fmt} OK')
    first = directory / 'first'
    second = directory / 'second'
    receipt = json.loads(run(NODE, 'backup', first, '--source', f'opencode={source}'))
    run(RUST, 'sync', first, second)
    run(NODE, 'verify', second)
    restore = directory / 'restored'
    run(RUST, 'restore', second, restore, '--snapshot', receipt['snapshot'])
    assert (restore / '0-opencode/export.json').read_bytes() == source.read_bytes()
    print('Snapshot round trip OK')

    claude = directory / 'claude'
    attachments = claude / 'session' / 'tool-results'
    attachments.mkdir(parents=True)
    (claude / 'session.jsonl').write_text('{"role":"user","content":"check files"}')
    for i in range(101):
        (attachments / f'{i:03}.json').write_text(json.dumps({'index': i, 'token': 'private'}))
    audit = directory / 'audit'
    receipt = json.loads(run(RUST, 'backup', audit, '--source', f'claude={claude}',
                             '--mode', 'audit', '--tool-results'))
    assert receipt['files'] == 1
    review = directory / 'review'
    run(NODE, 'restore', audit, review, '--snapshot', receipt['snapshot'])
    graph, = review.rglob('*.lino')
    archive = run(NODE, 'import', graph, '@.json')
    assert 'private' not in archive
    results = [n['original']['data'] for n in json.loads(archive)['nodes']
               if n.get('original', {}).get('kind') == 'tool_result_attachment']
    assert results == [{'index': i, 'token': '[REDACTED]'} for i in range(100)]
    print('Bounded Claude audit round trip OK')

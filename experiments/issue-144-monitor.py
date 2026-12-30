"""Synthetic and real passive monitor contracts. No agent installation required."""
import json
from pathlib import Path
import runpy
import tempfile
from types import SimpleNamespace
import unittest

api = SimpleNamespace(**runpy.run_path(str(Path(__file__).resolve().parents[1] / 'js/src/monitor.py')))


class Monitor(unittest.TestCase):
    def test_packaged_native(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            target = root / 'opencode-ai/bin/opencode.exe'
            target.parent.mkdir(parents=True)
            target.touch(mode=0o755)
            alias = root / 'opencode'
            alias.symlink_to(target)
            (root / 'exe').symlink_to(target)
            manifest = target.parents[1] / 'package.json'
            for package, entry, verified in [('opencode-ai', './bin/opencode.exe', True),
                                             ('unrelated', './bin/opencode.exe', False),
                                             ('opencode-ai', './bin/another.exe', False)]:
                manifest.write_text(json.dumps(dict(name=package, bin=dict(opencode=entry))))
                for path in (alias, target):
                    argv = [str(path), 'run']
                    row = api.invocation('opencode.exe', argv)
                    self.assertEqual(row['tool'], 'opencode')
                    row.update(pid=31, ppid=1, start='11', state='S')
                    api.check_executable(row, argv, False, root)
                    self.assertEqual(row['executableEvidence'], 'package' if verified else 'unverified')
                    api.prepare(row, [], [], 'boot', False)
                    api.diagnostics(row, [])
                    self.assertIsNone(row['session'])
                    self.assertNotEqual(row['binding']['status'], 'conflict')

    def test_selected_coverage(self):
        selected = dict(pid=8, missing='no identity-bound session evidence')
        other = dict(pid=9, ambiguous=True, evidenceWarnings=['missingProvider'] * 2)
        unknown = dict(pid=10, ambiguous=True, evidenceWarnings=['unverifiableIdentity'])
        rows = {x['pid']: x for x in (selected, other, unknown)}
        view = api.coverage(rows, [selected], [])
        self.assertEqual(view['evidence']['missingBinding'], 1)
        self.assertEqual(view['evidence']['missingProvider'], 0)
        self.assertEqual(view['evidence']['conflictingIdentities'], 0)
        self.assertFalse(view['complete'])
        all_rows = api.coverage(rows, list(rows.values()), [])
        self.assertEqual(all_rows['evidence']['conflictingIdentities'], 1)
        self.assertEqual(all_rows['evidence']['missingProvider'], 1)
        self.assertEqual(all_rows['evidence']['unverifiableIdentity'], 1)
        self.assertEqual(view['host']['evidence'], all_rows['evidence'])


if __name__ == '__main__':
    unittest.main()

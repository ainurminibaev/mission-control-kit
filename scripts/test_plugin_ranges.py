"""plugin_ranges.py: old 0.x caret ranges move to tracking ranges through BB's own update."""
import io
import subprocess
import unittest
from contextlib import redirect_stdout, redirect_stderr
from unittest import mock

import plugin_ranges as ranges
from plugin_git_source import REPOSITORY


def plugin(plugin_id, version, saved, enabled=True):
    return {'id': plugin_id, 'version': version, 'enabled': enabled, 'status': 'running',
            'source': f'{REPOSITORY}@semver:{plugin_id}/:{saved}'}


class FakeBB:
    """`plugin update --range` moves to the newest tag the range admits, or refuses with nothing newer."""

    def __init__(self, plugins, tags):
        self.plugins = {p['id']: p for p in plugins}
        self.tags = tags
        self.calls = []

    def run(self, argv, **_):
        self.calls.append(argv[1:])
        assert argv[1:3] == ['plugin', 'update'] and argv[4] == '--range', argv
        row, wanted = self.plugins[argv[3]], argv[5]
        low, high = (tuple(map(int, part.lstrip('>=<').split('.'))) for part in wanted.split())
        current = tuple(map(int, row['version'].split('.')))
        newer = [v for v in self.tags.get(row['id'], []) if current < v and low <= v < high]
        if not newer:
            return subprocess.CompletedProcess(argv, 1, '', f'Error: {wanted} admits no release newer than the installed')
        row['version'] = '.'.join(map(str, max(newer)))
        row['source'] = f'{REPOSITORY}@semver:{row["id"]}/:{wanted}'
        return subprocess.CompletedProcess(argv, 0, 'updated', '')


class PluginRanges(unittest.TestCase):
    def run_main(self, fake, *args):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(ranges, 'installed', lambda: list(fake.plugins.values())), \
                mock.patch.object(ranges, 'remote_tags', lambda: fake.tags), \
                mock.patch.object(ranges.subprocess, 'run', fake.run), redirect_stdout(out), redirect_stderr(err):
            code = ranges.main(list(args))
        return code, out.getvalue() + err.getvalue()

    def setUp(self):
        self.fake = FakeBB(
            [plugin('demo', '0.2.3', '^0.2.0'),
             plugin('quiet', '0.1.1', '^0.1.0'),
             plugin('agentcli-subscriptions-cascade', '0.4.23', '^0.4.0'),
             plugin('done', '0.5.0', '>=0.5.0 <1.0.0'),
             {'id': 'elsewhere', 'version': '1.0.0', 'enabled': True, 'source': 'git:https://example.invalid/x.git@semver:>=1.0.0'}],
            {'demo': [(0, 2, 3), (0, 2, 4)], 'quiet': [(0, 1, 1)],
             'agentcli-subscriptions-cascade': [(0, 4, 23), (0, 4, 24)], 'done': [(0, 5, 0)]})

    def test_check_lists_only_plugins_that_can_move_now(self):
        code, out = self.run_main(self.fake, '--check')
        self.assertEqual(code, 1)
        self.assertIn('demo: pending', out)
        self.assertIn('quiet: waiting', out)
        self.assertIn('agentcli-subscriptions-cascade: exception', out)
        self.assertIn('done: moved', out)
        self.assertNotIn('elsewhere', out)

    def test_apply_moves_through_bb_update_and_leaves_the_exception(self):
        code, out = self.run_main(self.fake, '--apply')
        self.assertEqual(code, 0, out)
        self.assertEqual(self.fake.calls, [['plugin', 'update', 'demo', '--range', '>=0.2.3 <1.0.0', '--yes']])
        self.assertEqual(self.fake.plugins['demo']['version'], '0.2.4')
        self.assertTrue(self.fake.plugins['demo']['source'].endswith(':>=0.2.3 <1.0.0'))
        self.assertTrue(self.fake.plugins['agentcli-subscriptions-cascade']['source'].endswith(':^0.4.0'))
        self.assertEqual(self.run_main(self.fake, '--check')[0], 0)

    def test_nothing_newer_is_done_not_an_error(self):
        del self.fake.plugins['demo']
        self.assertEqual(self.run_main(self.fake, '--check')[0], 0)
        code, _ = self.run_main(self.fake, '--apply')
        self.assertEqual(code, 0)
        self.assertEqual(self.fake.calls, [])

    def test_applicable_only_with_a_tagged_plugin(self):
        self.assertEqual(self.run_main(self.fake, '--applicable')[0], 0)
        self.fake.plugins = {'elsewhere': self.fake.plugins['elsewhere']}
        self.assertEqual(self.run_main(self.fake, '--applicable')[0], 1)


if __name__ == '__main__':
    unittest.main()

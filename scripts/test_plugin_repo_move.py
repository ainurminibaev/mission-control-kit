import contextlib
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import plugin_git_source as base
import plugin_repo_move as move

OLD = 'git:https://github.com/example/bb-config.git@semver:watch/:^0.3.0'
URL = 'https://github.com/example/bb-watch'
NEW = f'git:{URL}.git@^0.4.0'


class RepoMoveTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        for name, value in (('BB_CONFIG_UPDATES_DIR', str(root / 'updates')), ('BB_DATA_DIR', str(root / 'data')),
                            ('BB_CONFIG_SECRET_CARRY', str(root / 'carry'))):
            env = patch.dict(os.environ, {name: value})
            env.start()
            self.addCleanup(env.stop)
        self.source, self.version, self.enabled = OLD, '0.3.0', True
        self.schema = {'enabled': {'type': 'boolean'}, 'maxNudges': {'type': 'number'}}
        self.values = {'enabled': False, 'maxNudges': 7}
        self.fail_install = None
        self.commands = []
        self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        fake = patch.object(base, 'bb', side_effect=self.bb)
        fake.start()
        self.addCleanup(fake.stop)
        sleep = patch.object(base.time, 'sleep', lambda s: None)
        sleep.start()
        self.addCleanup(sleep.stop)

    def bb(self, group, command, *args, **options):
        self.commands.append((command, *args))
        if command == 'list':
            rows = [{'id': 'watch', 'source': self.source, 'version': self.version, 'enabled': self.enabled,
                     'status': 'running'}] if self.source else []
            return {'plugins': rows}
        if command == 'install-jobs':
            return {'jobs': []}
        if command == 'source':
            return {'requested': OLD, 'range': '^0.3.0', 'tagPrefix': 'watch/', 'subdirectory': 'plugins/watch'}
        if command == 'config':
            if len(args) > 1 and args[1] == 'set':
                self.values[args[2]] = json.loads(args[3])
                return {'ok': True}
            if len(args) > 1 and args[1] == 'unset':
                self.values.pop(args[2], None)
                return {'ok': True}
            defaults = {'enabled': True, 'maxNudges': 3, **({'checkBrief': True} if self.version == '0.4.0' else {})}
            return {'ok': True, 'schema': {**self.schema, **({'checkBrief': {'type': 'boolean'}} if self.version == '0.4.0' else {})},
                    'values': {**defaults, **self.values}}
        if command == 'remove':
            self.source, self.values = None, {}
            return None
        if command == 'install':
            desired = args[0]
            if self.source:
                raise base.SourceConflict('remove first')
            if desired.startswith(f'git:{URL}'):
                if self.fail_install == 'new':
                    raise base.MigrationError('bb plugin install: exit 1')
                self.source, self.version = NEW, '0.4.0'
            else:
                self.assertEqual(args[1:], ('--subdirectory', 'plugins/watch', '--tag-prefix', 'watch/', '--yes'))
                self.source, self.version = OLD, '0.3.0'
            return None
        raise AssertionError(command)

    def run_move(self, action):
        return move.main([action, 'watch', '--repository', URL, '--min', '0.4.0'])

    def test_moves_to_the_new_repository_and_keeps_settings(self):
        self.assertEqual(self.run_move('check'), 1)
        self.assertEqual(self.run_move('applicable'), 0)
        self.assertEqual(self.run_move('apply'), 0)
        self.assertEqual((self.source, self.version), (NEW, '0.4.0'))
        self.assertEqual(self.values, {'enabled': False, 'maxNudges': 7})
        self.assertIn(('install', NEW, '--yes'), self.commands)
        self.assertEqual(self.run_move('check'), 0)

    def test_repeat_is_a_no_op(self):
        self.run_move('apply')
        self.commands.clear()
        self.assertEqual(self.run_move('apply'), 0)
        self.assertNotIn('install', [c[0] for c in self.commands])
        self.assertNotIn('remove', [c[0] for c in self.commands])

    def test_failed_install_restores_the_previous_source_and_settings(self):
        self.fail_install = 'new'
        with self.assertRaises(base.MigrationError):
            self.run_move('apply')
        self.assertEqual((self.source, self.version), (OLD, '0.3.0'))
        self.assertEqual(self.values, {'enabled': False, 'maxNudges': 7})
        self.assertEqual(self.run_move('check'), 1)

    def test_explicit_rollback_after_a_move(self):
        self.run_move('apply')
        self.assertEqual(self.run_move('rollback'), 0)
        self.assertEqual((self.source, self.version), (OLD, '0.3.0'))
        self.assertEqual(self.values, {'enabled': False, 'maxNudges': 7})

    def test_disabled_or_missing_plugin_is_not_applicable(self):
        self.enabled = False
        self.assertEqual(self.run_move('applicable'), 1)
        self.source = None
        self.assertEqual(self.run_move('applicable'), 1)

    def test_rejects_odd_repository_urls(self):
        with self.assertRaises(base.MigrationError):
            move.main(['check', 'watch', '--repository', 'file:///tmp/x', '--min', '0.4.0'])


if __name__ == '__main__':
    unittest.main()

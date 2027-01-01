import contextlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import plugin_git_source as migration


class GitSourceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.plugin_id = 'subthread-autocollapse'
        release = root / 'releases' / ('a' * 40)
        marker = release / '.git' / 'bb-config-installation.json'
        marker.parent.mkdir(parents=True)
        marker.write_text(json.dumps({'root': str(root)}), encoding='utf-8')
        self.directory = release / 'plugins' / self.plugin_id
        self.directory.mkdir(parents=True)
        (self.directory / 'package.json').write_text('{"version":"0.1.0"}', encoding='utf-8')
        self.path = f'path:{self.directory}'
        self.target = migration.target('0.1.0')
        self.range = '>=0.1.0 <1.0.0'
        self.git = f'{migration.REPOSITORY}@semver:{self.plugin_id}/:>=0.1.0 <1.0.0'
        self.journal = root / 'migration.json'
        self.source = self.path
        self.version = '0.1.0'
        self.defaults = {'enabled': True, 'minutes': 5}
        self.initial = {'enabled': False, 'minutes': 37}
        self.values = self.initial.copy()
        self.schema = {'enabled': {'type': 'boolean'}, 'minutes': {'type': 'number'}}
        self.allow_replace = False
        self.abort_install = False
        self.commands = []
        self.output = io.StringIO()
        self.enterContext(contextlib.redirect_stdout(self.output))
        # The fake mirrors the BB list/source/config contracts and its refusal to
        # replace an install registered to another source.
        fake = patch.object(migration, 'bb', side_effect=self.bb)
        self.addCleanup(fake.stop)
        fake.start()
        # The build check fetches the tag from GitHub; here it is recorded only.
        self.prebuilt = []
        build = patch.object(migration, 'prebuild', side_effect=lambda *a: self.prebuilt.append(a))
        self.addCleanup(build.stop)
        build.start()
        self.required = False
        self.secrets = {}
        self.store = root / 'data' / 'plugins' / self.plugin_id / 'secrets'
        for name, value in (('BB_DATA_DIR', str(root / 'data')), ('BB_CONFIG_SECRET_CARRY', str(root / 'carry'))):
            env = patch.dict(migration.os.environ, {name: value})
            env.start()
            self.addCleanup(env.stop)
        sleep = patch.object(migration.time, 'sleep', lambda s: None)
        self.addCleanup(sleep.stop)
        sleep.start()

    def bb(self, group, command, *args, **options):
        self.assertEqual(group, 'plugin')
        self.commands.append((command, *args))
        if command == 'list':
            rows = [{'id': self.plugin_id, 'source': self.source, 'rootDir': str(self.directory),
                     'version': self.version,
                     # A required setting left at its default: BB waits for configuration.
                     'status': 'needs-configuration' if self.required and self.values == self.defaults else 'running',
                     }] if self.source else []
            return {'plugins': rows}
        if command == 'source':
            return {'requested': self.git, 'range': self.range, 'tagPrefix': f'{self.plugin_id}/',
                    'subdirectory': f'plugins/{self.plugin_id}'}
        if command == 'config':
            if len(args) > 1:
                self.assertEqual(args[1], 'set')
                if self.schema.get(args[2], {}).get('secret'):
                    self.secrets[args[2]] = args[3]
                else:
                    self.values[args[2]] = json.loads(args[3])
            shown = self.values.copy()
            shown.update({k: {'set': k in self.secrets} for k, f in self.schema.items() if f.get('secret')})
            return {'ok': True, 'values': shown, 'schema': self.schema}
        if command == 'install-jobs':
            return {'jobs': []}
        if command == 'remove':
            self.assertEqual(args, (self.plugin_id,))
            self.source = None
            self.values = self.defaults.copy()
            self.secrets = {}
            if self.store.exists():
                for item in self.store.iterdir():
                    item.unlink()
            return
        if command == 'install':
            if self.source and not self.allow_replace:
                raise migration.SourceConflict('source conflict')
            # BB 0.52: an explicit "semver:" spec next to --tag-prefix is an error.
            if '--tag-prefix' in args and '@semver:' in args[0]:
                raise migration.MigrationError('Use --tag-prefix or an explicit "semver:" spec, not both.')
            bare = self.target.replace('@semver:', '@', 1)
            if self.abort_install and args[0] == bare:
                raise migration.MigrationError('git build failed')
            self.source = self.git if args[0] == bare else self.path
            self.version = '0.1.0'
            return
        self.fail(f'Unexpected BB command {command}')

    def record(self):
        return migration.read(self.journal, self.plugin_id)

    def apply(self, allow_remove=False):
        migration.apply(self.plugin_id, self.journal, self.record(), allow_remove)

    def test_conflict_without_consent_leaves_path_and_settings(self):
        with self.assertRaises(migration.SourceConflict):
            self.apply()
        self.assertEqual((self.source, self.values), (self.path, self.initial))
        self.assertEqual(self.record()['phase'], 'rolled-back')
        self.assertNotIn(('remove', self.plugin_id), self.commands)

    def test_removal_preserves_non_default_settings_and_retry_is_read_only(self):
        self.assertEqual(migration.check(self.plugin_id, self.journal), 1)
        self.apply(allow_remove=True)
        self.assertEqual((self.source, self.values), (self.git, self.initial))
        self.assertEqual(self.record()['phase'], 'migrated')
        self.assertIn(('remove', self.plugin_id), self.commands)
        self.commands.clear()
        self.apply(allow_remove=True)
        self.assertTrue(all(command[0] in {'list', 'source', 'config'} and len(command) < 3
                            for command in self.commands))
        self.assertEqual(migration.check(self.plugin_id, self.journal), 0)

    def test_caret_journal_still_verifies_after_the_range_is_widened(self):
        # Migrated before tracking ranges: the journal holds the caret target and
        # BB the caret range; plugin_ranges.py later widens the saved range.
        self.apply(allow_remove=True)
        record = self.record()
        record['target'] = f'{migration.REPOSITORY}@^0.1.0'
        migration.save(self.journal, record)
        for version_range in ('^0.1.0', '>=0.1.2 <1.0.0'):
            self.range = version_range
            self.git = self.source = f'{migration.REPOSITORY}@semver:{self.plugin_id}/:{version_range}'
            self.assertEqual(migration.check(self.plugin_id, self.journal), 0, version_range)

    def test_to_release_brings_a_git_install_back_with_its_settings(self):
        self.source, self.allow_replace = self.git, False
        back = self.journal.with_name('back.json')
        with patch.object(migration, 'build_release_plugin', lambda directory: self.commands.append(('build', directory))):
            self.assertEqual(migration.to_release(self.plugin_id, self.directory, back, check_only=True), 1)
            with self.assertRaises(migration.SourceConflict):
                migration.to_release(self.plugin_id, self.directory, back)  # removal needs consent
            self.assertEqual(self.source, self.git)
            self.assertEqual(migration.to_release(self.plugin_id, self.directory, back, allow_remove=True), 0)
        self.assertEqual((self.source, self.values), (self.path, self.initial))
        self.assertIn(('remove', self.plugin_id), self.commands)
        self.assertIn(('build', self.directory), self.commands)
        self.assertFalse(back.exists())
        self.assertEqual(migration.to_release(self.plugin_id, self.directory, back, check_only=True), 0)

    def test_release_only_plugins_are_never_moved_to_git(self):
        with patch.object(migration, 'RELEASE_ONLY', {self.plugin_id}):
            self.assertEqual(migration.check(self.plugin_id, self.journal), 0)
            self.assertEqual(migration.check(self.plugin_id, self.journal, applicable=True), 1)
            self.apply(allow_remove=True)
            self.assertTrue(migration.skipped(self.plugin_id))
        self.assertEqual(self.source, self.path)
        self.assertNotIn(('remove', self.plugin_id), self.commands)

    def test_tracking_range_and_bounds(self):
        self.assertEqual(migration.tracking_range('0.4.23'), '>=0.4.23 <1.0.0')
        self.assertEqual(migration.tracking_range('1.2.3'), '>=1.2.3 <2.0.0')
        self.assertEqual(migration.range_bounds('^0.4.0'), ((0, 4, 0), (0, 5, 0)))
        self.assertEqual(migration.range_bounds('^1.2.0'), ((1, 2, 0), (2, 0, 0)))
        self.assertEqual(migration.range_bounds('>=0.4.1 <1.0.0'), ((0, 4, 1), (1, 0, 0)))
        self.assertEqual(migration.range_bounds('^0.3.3'), ((0, 3, 3), (0, 4, 0)))
        self.assertIsNone(migration.range_bounds('latest'))

    def test_retry_after_removal_uses_original_journal(self):
        with self.assertRaises(migration.SourceConflict):
            self.apply()
        original = self.record()
        original['phase'] = 'applying'
        migration.save(self.journal, original)
        self.bb('plugin', 'remove', self.plugin_id)
        self.assertEqual(migration.check(self.plugin_id, self.journal, applicable=True), 0)
        self.apply(allow_remove=True)
        self.assertEqual((self.source, self.values), (self.git, self.initial))

    def test_retry_after_install_finishes_settings_without_reinstall(self):
        self.apply(allow_remove=True)
        original = self.record()
        original['phase'] = 'applying'
        migration.save(self.journal, original)
        self.values = self.defaults.copy()
        self.commands.clear()
        self.apply(allow_remove=True)
        self.assertEqual(self.values, self.initial)
        self.assertNotIn('install', [command[0] for command in self.commands])

    def test_failed_git_build_restores_path_and_settings(self):
        self.abort_install = True
        with self.assertRaisesRegex(migration.MigrationError, 'git build failed'):
            self.apply(allow_remove=True)
        self.assertEqual((self.source, self.values), (self.path, self.initial))
        self.assertEqual(self.record()['phase'], 'rolled-back')

    def test_rollback_from_the_updated_git_version(self):
        self.apply(allow_remove=True)
        self.version = '0.1.1'
        migration.rollback(self.plugin_id, self.journal, self.record(), allow_remove=True)
        self.assertEqual((self.source, self.version, self.values), (self.path, '0.1.0', self.initial))
        self.assertEqual(self.record()['phase'], 'rolled-back')

    def test_a_secret_that_cannot_be_read_stops_before_removal(self):
        self.schema['vault'] = {'type': 'string', 'secret': True}
        self.secrets = {'vault': 'x'}  # set in BB, but its stored value is not readable
        with self.assertRaisesRegex(migration.SecretSetting, 'ask the owner'):
            self.apply(allow_remove=True)
        self.assertNotIn(('remove', self.plugin_id), self.commands)
        self.assertEqual(self.source, self.path)

    def test_secret_settings_are_carried_and_the_private_file_is_deleted(self):
        self.schema['vault'] = {'type': 'string', 'secret': True}
        self.secrets = {'vault': '[{"id":"vault-entry"}]'}
        self.store.mkdir(parents=True)
        (self.store / 'vault').write_text(self.secrets['vault'], encoding='utf-8')
        self.apply(allow_remove=True)
        self.assertEqual(self.source, self.git)
        self.assertEqual(self.secrets, {'vault': '[{"id":"vault-entry"}]'})
        self.assertEqual(self.values, self.initial)
        self.assertFalse(migration.carry_path(self.plugin_id).exists())
        self.assertNotIn('vault-entry', self.journal.read_text(encoding='utf-8'))

    def test_missing_original_files_prevent_removal_on_rollback(self):
        self.apply(allow_remove=True)
        (self.directory / 'package.json').unlink()
        self.commands.clear()
        with self.assertRaises(FileNotFoundError):
            migration.rollback(self.plugin_id, self.journal, self.record(), allow_remove=True)
        self.assertEqual(self.source, self.git)
        self.assertNotIn(('remove', self.plugin_id), self.commands)


    def test_required_setting_comes_back_before_the_running_check(self):
        self.required = True
        self.apply(allow_remove=True)
        self.assertEqual((self.source, self.values), (self.git, self.initial))
        self.assertEqual(self.record()['phase'], 'migrated')

    def test_build_is_checked_before_removal(self):
        self.apply(allow_remove=True)
        self.assertEqual(self.prebuilt, [(self.plugin_id, '>=0.1.0 <1.0.0')])
        build_at = next(i for i, c in enumerate(self.commands) if c[0] == 'remove')
        self.assertGreater(build_at, 0)

    def test_a_plugin_that_does_not_build_is_left_untouched(self):
        migration.prebuild.side_effect = migration.NotApplicable('does not build')
        with self.assertRaises(migration.NotApplicable):
            self.apply(allow_remove=True)
        self.assertEqual((self.source, self.values), (self.path, self.initial))
        self.assertNotIn(('remove', self.plugin_id), self.commands)


    def test_a_checkout_path_is_accepted_and_anything_else_is_not(self):
        checkout = Path(self.directory).parents[3] / 'checkout'
        plugin_dir = checkout / 'plugins' / self.plugin_id
        plugin_dir.mkdir(parents=True)
        (checkout / '.git').mkdir()
        (checkout / 'scripts').mkdir()
        (checkout / 'scripts' / 'plugin_git_source.py').write_text('', encoding='utf-8')
        (checkout / 'config').mkdir()
        (checkout / 'config' / 'bundle.json').write_text('{}', encoding='utf-8')
        row = {'rootDir': str(plugin_dir), 'source': f'path:{plugin_dir}'}
        self.assertEqual(migration.release_path(self.plugin_id, row), f'path:{plugin_dir}')
        (checkout / 'config' / 'bundle.json').unlink()
        with self.assertRaises(migration.NotApplicable):
            migration.release_path(self.plugin_id, row)

    def test_secret_settings_come_back_on_rollback_too(self):
        self.schema['vault'] = {'type': 'string', 'secret': True}
        self.secrets = {'vault': 'v'}
        self.store.mkdir(parents=True)
        (self.store / 'vault').write_text('v', encoding='utf-8')
        self.abort_install = True
        with self.assertRaises(migration.MigrationError):
            self.apply(allow_remove=True)
        self.assertEqual((self.source, self.secrets, self.values), (self.path, {'vault': 'v'}, self.initial))
        self.assertFalse(migration.carry_path(self.plugin_id).exists())

if __name__ == '__main__':
    unittest.main()

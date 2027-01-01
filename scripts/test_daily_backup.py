import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import daily_backup
import private_backup
import server_backup


@unittest.skipUnless(shutil.which('age') and shutil.which('age-keygen'), 'age required')
class DailyConfigTests(unittest.TestCase):
    def test_offline_retry_reuses_encrypted_snapshot_and_can_be_restored(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            subprocess.run(['git', 'init', '-q', str(root)], check=True, capture_output=True)
            (root / '.gitignore').write_text('.local/\nscripts/ignored.py\n')
            scripts = root / 'scripts'
            scripts.mkdir()
            (scripts / 'fixture.py').write_text('# current uncommitted source')
            (scripts / 'ignored.py').write_text('ignored fixture')
            (scripts / '.env').write_text('fixture secret')
            (scripts / 'fixture.sqlite').write_bytes(b'fixture database')
            config = root / '.local/config'
            config.mkdir(parents=True)
            (config / 'fixture.json').write_text('{"example": true}')
            identity = subprocess.run(['age-keygen'], capture_output=True, check=True).stdout
            public = subprocess.run(['age-keygen', '-y'], input=identity,
                                    capture_output=True, check=True).stdout.decode().strip()
            source = root / 'state'
            cli = Mock()
            cli.call.return_value = {'status': 'disconnected'}
            # The real encryption and disk state run; only BB and delivery are fixtures.
            original_run = subprocess.run
            def run(command, **kwargs):
                if str(command[1]).endswith('snapshot.py'):
                    return subprocess.CompletedProcess(command, 0)
                return original_run(command, **kwargs)
            with patch.object(daily_backup.subprocess, 'run', side_effect=run) as snapshot, \
                 patch.object(daily_backup, 'install_restore_tools'), \
                 patch.object(server_backup, 'deliver') as deliver:
                daily_backup.config_tick(root, source, cli, public, 'fixture-host', '/fixture')
                state = json.loads((source / 'state.json').read_text())
                self.assertFalse(state['delivered'])
                archive = Path(state['archive'])
                cli.call.return_value = {'status': 'connected'}
                daily_backup.config_tick(root, source, cli, public, 'fixture-host', '/fixture')
                self.assertEqual(sum(str(c.args[0][1]).endswith('snapshot.py') for c in snapshot.call_args_list), 1)
                deliver.assert_called_once_with(cli, archive, 'fixture-host', '/fixture', 7)
                self.assertTrue(json.loads((source / 'state.json').read_text())['delivered'])
            decrypted = subprocess.run(['age', '--decrypt', '--identity', '-', str(archive)],
                                       input=identity, capture_output=True, check=True).stdout
            import io
            import tarfile
            checked = root / 'checked-config.tar.gz'
            checked.write_bytes(decrypted)
            self.assertGreater(private_backup.validate_backup(checked), 0)
            with tarfile.open(fileobj=io.BytesIO(decrypted), mode='r:gz') as restored:
                self.assertEqual(restored.extractfile('.local/config/fixture.json').read(), b'{"example": true}')
                self.assertEqual(restored.extractfile('source/scripts/fixture.py').read(), b'# current uncommitted source')
                self.assertFalse(any(x.name.endswith(('.env', '.sqlite', 'ignored.py')) for x in restored.getmembers()))
                self.assertTrue(all(x.name.startswith(('.local/config', '.local/docs', 'source/'))
                                    for x in restored.getmembers()))


class WeeklyExportTests(unittest.TestCase):
    """The daily config copy stays in the automation run; the weekly BB export runs on its own."""
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        (root / 'scripts').mkdir()
        (root / 'scripts/snapshot.py').write_text('# fixture')
        self.home = root / 'home'
        self.source = self.home / '.bb-backups/server'
        self.env = {'BB_CONFIG_ROOT': str(root), 'BB_BACKUP_RECIPIENT': 'public-recipient',
                    'BB_BACKUP_DESTINATION_HOST': 'fixture-host', 'BB_BACKUP_DESTINATION_DIR': '/fixture'}

    def run_main(self, needed, running=False):
        import os
        import sys
        config = []
        with patch.dict(os.environ, self.env), patch.object(sys, 'argv', ['daily_backup.py']), \
             patch.object(Path, 'home', return_value=self.home), \
             patch.object(daily_backup, 'config_tick', side_effect=lambda *a, **k: config.append(1)), \
             patch.object(server_backup, 'export_needed', return_value=needed), \
             patch.object(server_backup, 'Cli'), \
             patch.object(daily_backup, 'weekly_export_running', return_value=running), \
             patch.object(daily_backup, 'start_weekly_export') as start, \
             patch.object(server_backup, 'tick') as tick:
            daily_backup.main()
        return config, start, tick

    def test_due_export_starts_detached_and_config_still_runs(self):
        config, start, tick = self.run_main(needed=True)
        self.assertEqual(config, [1])
        start.assert_called_once()
        tick.assert_not_called()  # the automation run does not wait for the export

    def test_no_second_export_while_one_runs(self):
        config, start, tick = self.run_main(needed=True, running=True)
        start.assert_not_called()
        tick.assert_not_called()

    def test_without_due_export_the_run_only_delivers(self):
        config, start, tick = self.run_main(needed=False)
        start.assert_not_called()
        tick.assert_called_once()
        self.assertEqual(tick.call_args.args[0].keep, 1)  # one weekly BB copy on the server
        self.assertEqual(tick.call_args.args[0].keep_delivered, 2)  # two on the Mac

    def test_running_export_is_seen_by_its_lock(self):
        import fcntl
        self.source.mkdir(parents=True)
        self.assertFalse(daily_backup.weekly_export_running(self.source))
        with (self.source / '.lock').open('a') as held:
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertTrue(daily_backup.weekly_export_running(self.source))

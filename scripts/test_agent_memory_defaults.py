import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import tomllib
import unittest


SCRIPT = Path(__file__).with_name('agent_memory_defaults.py')


class AgentMemoryDefaultsTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        self.claude = self.home / 'claude-profile'
        self.codex = self.home / 'codex-profile'
        self.claude.mkdir()
        self.codex.mkdir()
        self.settings = self.claude / 'settings.json'
        self.config = self.codex / 'config.toml'
        self.env = dict(os.environ, HOME=str(self.home), USERPROFILE=str(self.home),
                        CLAUDE_CONFIG_DIR=str(self.claude), CODEX_HOME=str(self.codex))
        for key in ('CLAUDE_CODE_DISABLE_AUTO_MEMORY', 'CLAUDE_CODE_AUTO_MEMORY_PATH'):
            self.env.pop(key, None)

    def cli(self, option):
        return subprocess.run([sys.executable, str(SCRIPT), option], env=self.env, cwd=self.home,
                              capture_output=True, text=True, timeout=10)

    def test_check_pins_codex_and_reports_nonempty_folders_without_writing(self):
        memory = self.claude / 'projects' / 'demo' / 'memory'
        memory.mkdir(parents=True)
        (memory / 'MEMORY.md').write_text('private fixture', encoding='utf-8')
        empty = self.claude / 'projects' / 'empty' / 'memory'
        empty.mkdir(parents=True)
        (empty / 'ignored.md').touch()
        (self.codex / 'memories').mkdir()
        (self.codex / 'memories' / 'inside.md').write_text('private fixture', encoding='utf-8')
        result = self.cli('--check')
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('Claude: enabled', result.stdout)
        self.assertIn('Codex: CLI default (not pinned)', result.stdout)
        self.assertIn('Nonempty memory folders: 2', result.stdout)
        self.assertIn(str(memory), result.stdout)
        self.assertIn(str(self.codex / 'memories'), result.stdout)
        self.assertNotIn(str(empty), result.stdout)
        self.assertNotIn('private fixture', result.stdout)
        self.assertFalse(self.settings.exists())
        self.assertFalse(self.config.exists())

    def test_apply_preserves_keys_makes_backups_and_is_idempotent(self):
        previous_claude = b'{"autoMemoryEnabled": true, "custom": {"list": ["keep"]}}\n'
        previous_codex = (b'model = "fixture"\r\n\r\n[features] # keep\r\n'
                          b'memories = true # keep\r\nother = true\r\n\r\n'
                          b'[profiles.keep.features]\r\nmemories = true\r\n')
        self.settings.write_bytes(previous_claude)
        self.config.write_bytes(previous_codex)
        result = self.cli('--apply')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(self.settings.read_bytes()),
                         {'autoMemoryEnabled': False, 'custom': {'list': ['keep']}})
        wanted = previous_codex.replace(b'memories = true # keep', b'memories = false # keep')
        self.assertEqual(self.config.read_bytes(), wanted)
        self.assertEqual(self.cli('--check').returncode, 0)
        backups = [next(path.parent.glob(path.name + '.memory-backup-*'))
                   for path in (self.settings, self.config)]
        self.assertEqual([backup.read_bytes() for backup in backups], [previous_claude, previous_codex])
        mtimes = [path.stat().st_mtime_ns for path in (self.settings, self.config)]
        again = self.cli('--apply')
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertEqual([path.stat().st_mtime_ns for path in (self.settings, self.config)], mtimes)
        self.assertEqual(set(self.home.rglob('*.memory-backup-*')), set(backups))

    def test_apply_handles_missing_feature_in_supported_toml_forms(self):
        for config in ('', '[features]', 'features.other = true', 'features = { other = true }',
                       '[features]\nother = true', '[features.ext]\nx = true'):
            with self.subTest(config=config):
                self.config.write_text(config, encoding='utf-8')
                result = self.cli('--apply')
                self.assertEqual(result.returncode, 0, result.stderr)
                expected = tomllib.loads(config)
                expected.setdefault('features', {})['memories'] = False
                self.assertEqual(tomllib.loads(self.config.read_text(encoding='utf-8')), expected)

    def test_invalid_codex_file_prevents_editing_either_file(self):
        invalid = b'[features\n'
        self.config.write_bytes(invalid)
        self.assertEqual(self.cli('--apply').returncode, 2)
        self.assertFalse(self.settings.exists())
        self.assertEqual(self.config.read_bytes(), invalid)
        self.assertEqual(list(self.home.rglob('*.memory-backup-*')), [])


if __name__ == '__main__':
    unittest.main()

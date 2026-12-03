"""plugin_git_update.py moves an old 0.x caret range to a tracking range when a plain update stops short."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name('plugin_git_update.py')

# Fake bb: `plugin list --json` prints the state file; `plugin update` moves the
# plugin to the newest release its saved range admits.
FAKE = r'''#!/usr/bin/env python3
import json, os, sys
state = os.environ['FAKE_STATE']
data = json.load(open(state))
args = sys.argv[1:]
with open(state + '.log', 'a') as log:
    log.write(' '.join(args) + '\n')
if args[:2] == ['plugin', 'list']:
    print(json.dumps({'plugins': [data['plugin']]}))
elif args[:2] == ['plugin', 'update']:
    plugin = data['plugin']
    if '--range' in args:
        plugin['range'] = args[args.index('--range') + 1]
    key = lambda v: tuple(map(int, v.split('.')))
    if plugin['range'].startswith('^'):
        major_minor = plugin['range'].lstrip('^').rsplit('.', 1)[0]
        candidates = [v for v in data['releases'] if v.rsplit('.', 1)[0] == major_minor]
    else:  # '>=X.Y.Z <N.0.0'
        low, high = (part.lstrip('>=<') for part in plugin['range'].split())
        candidates = [v for v in data['releases'] if key(low) <= key(v) < key(high)]
    plugin['version'] = max(candidates, key=key)
    json.dump(data, open(state, 'w'))
'''


class PluginGitUpdate(unittest.TestCase):
    def run_script(self, action, version, plugin, releases):
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = Path(tmp)
            (bin_dir / 'bb').write_text(FAKE)
            (bin_dir / 'bb').chmod(0o755)
            state = bin_dir / 'state.json'
            state.write_text(json.dumps({'plugin': plugin, 'releases': releases}))
            env = dict(os.environ, PATH=f'{bin_dir}{os.pathsep}{os.environ["PATH"]}', FAKE_STATE=str(state))
            result = subprocess.run([sys.executable, str(SCRIPT), action, 'demo', version],
                                    env=env, capture_output=True, text=True)
            log = Path(str(state) + '.log').read_text().splitlines() if Path(str(state) + '.log').exists() else []
            return result.returncode, log

    def plugin(self, version='0.2.0', rng='^0.2.0'):
        return {'id': 'demo', 'version': version, 'range': rng, 'enabled': True,
                'status': 'running', 'source': 'git:https://example.invalid/r.git@semver:demo/:' + rng}

    def test_next_minor_widens_range(self):
        code, log = self.run_script('apply', '0.3.0', self.plugin(), ['0.2.0', '0.3.0'])
        self.assertEqual(code, 0)
        self.assertIn('plugin update demo --range >=0.3.0 <1.0.0 --yes', log)

    def test_tracking_range_takes_the_next_minor_without_a_range_change(self):
        code, log = self.run_script('apply', '0.3.0', self.plugin(rng='>=0.2.0 <1.0.0'), ['0.2.0', '0.3.0'])
        self.assertEqual(code, 0)
        self.assertFalse(any('--range' in line for line in log))

    def test_patch_needs_no_range_change(self):
        code, log = self.run_script('apply', '0.2.1', self.plugin(), ['0.2.0', '0.2.1'])
        self.assertEqual(code, 0)
        self.assertFalse(any('--range' in line for line in log))

    def test_unpublished_version_fails(self):
        code, _ = self.run_script('apply', '0.3.0', self.plugin(), ['0.2.0'])
        self.assertNotEqual(code, 0)

    def test_check_does_not_update(self):
        code, log = self.run_script('check', '0.3.0', self.plugin(), ['0.2.0', '0.3.0'])
        self.assertEqual(code, 1)
        self.assertFalse(any('update' in line for line in log))


if __name__ == '__main__':
    unittest.main()

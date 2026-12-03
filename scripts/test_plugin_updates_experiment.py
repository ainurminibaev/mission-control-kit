"""plugin_updates_experiment.py: turns on BB's plugin update notice; a BB without it is not a failure."""
import io
import json
import subprocess
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest import mock

import plugin_updates_experiment as experiment


class Fake:
    def __init__(self, experiments):
        self.experiments = experiments
        self.calls = []

    def check_output(self, argv, **_):
        assert argv[1:] == ['settings', 'show', '--json'], argv
        return json.dumps({'experiments': self.experiments} if self.experiments is not None else {})

    def run(self, argv, **_):
        self.calls.append(argv[1:])
        if self.experiments is None or experiment.KEY not in self.experiments:
            return subprocess.CompletedProcess(argv, 1, '', 'error: unknown experiment')
        self.experiments[experiment.KEY] = True
        return subprocess.CompletedProcess(argv, 0, '', '')


class PluginUpdatesExperiment(unittest.TestCase):
    def main(self, fake, *args):
        out = io.StringIO()
        with mock.patch.object(experiment.subprocess, 'check_output', fake.check_output), \
                mock.patch.object(experiment.subprocess, 'run', fake.run), redirect_stdout(out), redirect_stderr(out):
            return experiment.main(list(args)), out.getvalue()

    def test_off_is_turned_on(self):
        fake = Fake({'pluginUpdates': False, 'other': True})
        self.assertEqual(self.main(fake, '--check')[0], 1)
        self.assertEqual(self.main(fake, '--apply')[0], 0)
        self.assertEqual(fake.calls, [['settings', 'experiment', 'pluginUpdates', 'true']])
        self.assertEqual(self.main(fake, '--check')[0], 0)

    def test_on_needs_nothing(self):
        fake = Fake({'pluginUpdates': True})
        self.assertEqual(self.main(fake, '--apply')[0], 0)
        self.assertEqual(fake.calls, [])

    def test_missing_experiment_is_reported_not_failed(self):
        for experiments in (None, {'other': True}):
            fake = Fake(experiments)
            code, out = self.main(fake, '--apply')
            self.assertEqual(code, 0)
            self.assertIn('нет эксперимента pluginUpdates', out)
            self.assertEqual(fake.calls, [])
            self.assertEqual(self.main(fake, '--check')[0], 0)


if __name__ == '__main__':
    unittest.main()

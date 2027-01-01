"""A kit update patches Queue only where Plugin Keeper is chosen and BB is new enough."""
import contextlib
import io
import subprocess
import unittest
from unittest.mock import patch

import apply_core_queue_collapsed as queue


class ApplicableTests(unittest.TestCase):
    def applicable(self, version, keeper=True):
        done = subprocess.CompletedProcess([], 0 if keeper else 1)
        with patch.object(queue.subprocess, 'run', return_value=done), contextlib.redirect_stdout(io.StringIO()):
            return queue.applicable(version, {'bbVersion': '0.52.1'})

    def test_same_or_newer_bb_with_keeper(self):
        self.assertEqual(self.applicable('0.52.1'), 0)
        self.assertEqual(self.applicable('0.100.0-beta.1'), 0)

    def test_older_bb_or_no_keeper_is_left_alone(self):
        self.assertEqual(self.applicable('0.52.0'), 1)
        self.assertEqual(self.applicable('0.52.1', keeper=False), 1)


if __name__ == '__main__':
    unittest.main()

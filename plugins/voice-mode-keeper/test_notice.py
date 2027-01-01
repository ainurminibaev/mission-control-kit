"""A notice reaches a live recipient even when the saved thread is long archived."""
import json
import unittest
from unittest import mock

import patch_keeper as keeper


class NoticeTests(unittest.TestCase):
    def send(self, thread, threads, assistant='', push=True, tell=None):
        calls = []

        def run(command, cwd=None, data=None):
            calls.append(command)
            if command[1:3] == ['thread', 'show']:
                if command[3] not in threads:
                    raise RuntimeError('failed: bb thread show')
                return json.dumps({'thread': {'id': command[3], 'archivedAt': threads[command[3]]}})
            if command[1:3] == ['personal-assistant', 'owner-thread']:
                if not assistant:
                    raise RuntimeError('unknown command')
                return assistant + '\n'
            if command[1:3] == ['plugin', 'rpc'] and not push:
                raise RuntimeError('no such plugin')
            if command[1:3] == ['thread', 'tell'] and tell:
                raise tell
            return '{}'

        with mock.patch.object(keeper, 'run', side_effect=run):
            keeper.send_retirement(thread, 'текст')
        return [c[3] for c in calls if c[1:3] == ['thread', 'tell']], any(c[1:3] == ['plugin', 'rpc'] for c in calls)

    def test_a_live_saved_thread_is_used(self):
        self.assertEqual(self.send('thr_a', {'thr_a': None, 'thr_b': None}, 'thr_b'), (['thr_a'], False))

    def test_archived_deleted_or_auto_goes_to_the_assistant(self):
        for saved in ('thr_a', 'thr_gone', 'auto'):
            self.assertEqual(self.send(saved, {'thr_a': 1795448880807, 'thr_b': None}, 'thr_b'), (['thr_b'], False))

    def test_without_threads_a_push_is_sent(self):
        self.assertEqual(self.send('thr_a', {'thr_a': 1}), ([], True))
        self.assertEqual(self.send('auto', {'thr_b': 1}, 'thr_b'), ([], True))

    def test_nobody_to_tell_is_not_an_ambiguous_delivery(self):
        with self.assertRaises(keeper.NoRecipient):
            self.send('auto', {}, push=False)

    def test_a_lost_answer_is_not_sent_again_elsewhere(self):
        with self.assertRaises(RuntimeError) as caught:
            self.send('thr_a', {'thr_a': None, 'thr_b': None}, 'thr_b', tell=RuntimeError('lost'))
        self.assertNotIsInstance(caught.exception, keeper.NoRecipient)


if __name__ == '__main__':
    unittest.main()

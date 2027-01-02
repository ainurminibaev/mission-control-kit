import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location('watch', Path(__file__).with_name('bb_update_watch.py'))
watch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(watch)


class FakeBB:
    """Threads and messages of one project; `lose` drops the answer after the work is done."""

    def __init__(self):
        self.version = '2.0.0'
        self.threads = {'thr_own': self.thread('thr_own')}
        self.messages = []
        self.lose = self.refuse = None

    @staticmethod
    def thread(id, **extra):
        return {'id': id, 'projectId': 'proj', 'providerId': 'prov', 'archivedAt': None, 'deletedAt': None, **extra}

    def __call__(self, args, stdin=None, timeout=20):
        name = ' '.join(args[:2])
        if name == self.refuse:
            return subprocess.CompletedProcess(args, 1, '', 'HTTP 500')
        code, out = self.run(name, args, stdin)
        if name == self.lose:
            self.lose = None
            return subprocess.CompletedProcess(args, 124, '', 'no answer')
        return subprocess.CompletedProcess(args, code, out if isinstance(out, str) else json.dumps(out), '')

    def run(self, name, args, stdin):
        if name == 'settings version':
            return 0, {'currentVersion': self.version}
        if name == 'thread show':
            row = self.threads.get(args[2])
            if not row:
                return 1, {'ok': False, 'error': {'code': 'thread_not_found'}}
            return 0, {'thread': row, 'executionOptions': {'model': 'm', 'reasoningLevel': 'low'},
                       'environment': {'path': '/repo', 'hostId': 'host', 'isWorktree': False}}
        if name == 'thread tell':
            self.messages.append((args[2], stdin))
            return 0, ''
        if name == 'thread spawn':
            id = f'thr_new{len(self.threads)}'
            self.spawn_args = args
            self.threads[id] = self.thread(id, title=args[args.index('--title') + 1],
                                           createdAt=int(time.time() * 1000) + 1)
            self.messages.append((id, stdin))
            return 0, {'id': id}
        if name == 'thread list':
            return 0, list(self.threads.values())
        if name == 'thread queue':
            return 0, []
        if name == 'thread log':
            return 0, '\n'.join(text for id, text in self.messages if id == args[2])
        raise AssertionError(args)


class WatchTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state = Path(temp.name) / 'state.json'
        self.state.write_text('{"version": "1.0.0"}')  # format of the first release
        self.bb = FakeBB()
        env = {'BB_UPDATE_WATCH_STATE': str(self.state), 'BB_UPDATE_WATCH_THREAD': 'thr_own', 'BB_PROJECT_ID': 'proj'}
        for patch in (mock.patch.object(watch, 'bb', self.bb), mock.patch.dict(os.environ, env),
                      mock.patch('sys.argv', ['watch'])):
            patch.start()
            self.addCleanup(patch.stop)

    def run_once(self):
        with contextlib.redirect_stdout(io.StringIO()) as out:
            watch.main()
        return out.getvalue()

    def targets(self):
        return [id for id, _ in self.bb.messages]

    def archive(self, id='thr_own'):
        self.bb.threads[id]['archivedAt'] = 1

    def test_live_thread_gets_one_message(self):
        self.run_once()
        self.assertEqual(self.run_once(), '')
        self.assertEqual(self.targets(), ['thr_own'])

    def test_archived_thread_is_replaced_once_and_then_reused(self):
        self.archive()
        self.run_once()
        self.assertEqual(self.run_once(), '')
        self.assertEqual(self.targets(), ['thr_new1'])
        for value in ('proj', 'prov', 'm', 'low', '/repo', 'host'):
            self.assertIn(value, self.bb.spawn_args)
        self.bb.version = '3.0.0'
        self.run_once()
        self.assertEqual(self.targets(), ['thr_new1', 'thr_new1'])

    def test_deleted_thread_is_recreated_with_remembered_parameters(self):
        self.bb.version = '1.0.0'
        self.assertEqual(self.run_once(), '')
        del self.bb.threads['thr_own']
        self.bb.version = '2.0.0'
        self.run_once()
        self.assertEqual(self.run_once(), '')
        self.assertEqual(len(self.targets()), 1)
        for value in ('prov', 'm', '/repo'):
            self.assertIn(value, self.bb.spawn_args)

    def test_unknown_deleted_thread_uses_project_defaults(self):
        del self.bb.threads['thr_own']
        self.run_once()
        self.assertEqual(len(self.targets()), 1)
        self.assertNotIn('--model', self.bb.spawn_args)

    def test_changed_setting_overrides_replacement(self):
        self.archive()
        self.run_once()
        self.bb.threads['thr_chosen'] = self.bb.thread('thr_chosen')
        self.bb.version = '3.0.0'
        with mock.patch.dict(os.environ, {'BB_UPDATE_WATCH_THREAD': 'thr_chosen'}):
            self.run_once()
        self.assertEqual(self.targets(), ['thr_new1', 'thr_chosen'])

    def test_lost_answer_does_not_repeat_the_request(self):
        for command, archived in (('thread tell', False), ('thread spawn', True)):
            with self.subTest(command):
                self.bb.messages.clear()
                self.state.write_text('{"version": "1.0.0"}')
                if archived:
                    self.archive()
                self.bb.lose = command
                with self.assertRaises(watch.WatchError):
                    self.run_once()
                self.assertIn('already reached', self.run_once())
                self.assertEqual(self.run_once(), '')
                self.assertEqual(len(self.targets()), 1)

    def test_lost_answer_then_newer_version_reviews_only_the_rest(self):
        self.archive()
        self.bb.lose = 'thread spawn'
        with self.assertRaises(watch.WatchError):
            self.run_once()
        self.bb.version = '3.0.0'
        self.run_once()
        self.assertEqual(self.targets(), ['thr_new1', 'thr_new1'])
        self.assertIn('2.0.0 → 3.0.0', self.bb.messages[1][1])

    def test_refusal_fails_and_is_retried(self):
        for command, archived in (('thread show', False), ('thread tell', False), ('thread spawn', True)):
            with self.subTest(command):
                self.bb.messages.clear()
                self.state.write_text('{"version": "1.0.0"}')
                if archived:
                    self.archive()
                self.bb.refuse = command
                for _ in range(2):
                    with self.assertRaises(watch.WatchError):
                        self.run_once()
                self.assertEqual(self.targets(), [])
                self.bb.refuse = None
                self.run_once()
                self.assertEqual(len(self.targets()), 1)

    def test_damaged_state_is_an_error(self):
        self.state.write_text('{')
        with self.assertRaises(ValueError):
            self.run_once()


if __name__ == '__main__':
    unittest.main()

import subprocess
import tempfile
import unittest
from unittest import mock
from pathlib import Path

import stale_threads as st

NOW = 100 * st.DAY


def thread(i, age, **more):
    return {'id': i, 'projectId': 'p', 'status': 'idle', 'runtime': {'displayStatus': 'idle'}, 'queuedWork': 'none',
            'activity': {}, 'visibility': 'visible', 'updatedAt': NOW - age * st.DAY, **more}


class Select(unittest.TestCase):
    def pick(self, *threads, keep=None):
        roots, stays, _ = st.select(list(threads), NOW, 14, keep or {})
        return set(roots), stays

    def test_age(self):
        self.assertEqual(self.pick(thread('old', 20), thread('new', 3))[0], {'old'})

    def test_old_subthread_of_a_working_parent_goes_alone(self):
        roots, _ = self.pick(thread('p', 1), thread('a', 20, parentThreadId='p'), thread('b', 2, parentThreadId='p'))
        self.assertEqual(roots, {'a'})

    def test_parent_goes_once_with_all_its_old_subthreads(self):
        self.assertEqual(self.pick(thread('p', 20), thread('a', 30, parentThreadId='p'), thread('b', 40, parentThreadId='a'))[0], {'p'})

    def test_recent_hidden_or_owned_thread_holds_the_family(self):
        self.assertEqual(self.pick(thread('p', 20), thread('h', 1, visibility='hidden', sourceThreadId='p'))[0], set())
        self.assertEqual(self.pick(thread('p', 20), thread('o', 1, lifecycleOwnerThreadId='p'))[0], set())

    def test_busy_and_protected_stay_with_a_reason(self):
        for more in ({'pinnedAt': 1}, {'status': 'active'}, {'hasPendingInteraction': True}, {'queuedWork': 'waiting'},
                     {'queuedWork': None}, {'activity': {'x': 1}}, {'originPluginId': 'telegram-projects'}, {'runtime': {}}):
            roots, stays = self.pick(thread('t', 20, **more))
            self.assertEqual((roots, 't' in stays), (set(), True), more)
        self.assertEqual(self.pick(thread('t', 20), keep={'t': 'роль'}), (set(), {'t': 'роль'}))

    def test_parent_cycle_ends(self):
        st.select([thread('a', 20, parentThreadId='b'), thread('b', 20, parentThreadId='a')], NOW, 14, {})


class Worktrees(unittest.TestCase):
    def test_stays_are_handed_over_and_a_missing_plugin_is_not_fatal(self):
        sent = []
        threads = [thread('a', 20, title='А  б'), thread('b', 20)]
        with mock.patch.object(st, 'rpc', lambda *args: sent.append(args)):
            st.show_stays(threads, {'a': 'из-за подтреда: коммиты не отправлены', 'b': 'закреплён'}, 14)
        method, payload, plugin = sent[0]
        self.assertEqual((method, plugin, payload['days']), ('stale_put', 'project-catalog', 14))
        self.assertEqual([(r['id'], r['title'], r['unsaved']) for r in payload['threads']], [('a', 'А б', True), ('b', 'Без названия', False)])
        with mock.patch.object(st, 'rpc', side_effect=RuntimeError('unknown method')), mock.patch('sys.stderr'):
            st.show_stays(threads, {'a': 'закреплён'}, 14)

    def test_unsaved_work_holds_and_a_shared_copy_does_not(self):
        with tempfile.TemporaryDirectory() as root:
            remote, copy = Path(root, 'r'), Path(root, 'c')
            git = lambda *a: subprocess.run(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', *a], check=True, capture_output=True)
            git('init', '-q', '--bare', str(remote))
            git('clone', '-q', str(remote), str(copy))
            git('-C', str(copy), 'commit', '-q', '--allow-empty', '-m', 'x')
            self.assertEqual(st.unsaved(str(copy)), 'коммиты не отправлены')
            git('-C', str(copy), 'push', '-q', 'origin', 'HEAD')
            self.assertIsNone(st.unsaved(str(copy)))
            Path(copy, 'f').write_text('x')
            self.assertEqual(st.unsaved(str(copy)), 'несохранённые правки')
            a = thread('a', 20, environmentId='e', environmentIsWorktree=True, environmentPath=str(copy))
            self.assertEqual(set(st.worktree_holds([a], {'a'})), {'a'})
            self.assertEqual(st.worktree_holds([a, thread('b', 1, environmentId='e')], {'a'}), {})
        self.assertEqual(st.unsaved('/no/such/dir'), 'копия кода на другой машине')


if __name__ == '__main__':
    unittest.main()

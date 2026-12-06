import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / 'migrations'))
import cascade_060_thread_models as m  # noqa: E402


class FakeBB:
    def __init__(self):
        self.threads = {
            'thr_old': {'providerId': 'subscriptions-cascade', 'status': 'idle', 'model': 'auto', 'title': 'Старый'},
            'thr_run': {'providerId': 'subscriptions-cascade', 'status': 'active', 'model': 'auto-codex-children', 'title': 'Идёт'},
            'thr_new': {'providerId': 'subscriptions-cascade', 'status': 'idle', 'model': 'ch-codex', 'title': 'Новый'},
            'thr_native': {'providerId': 'claude-code', 'status': 'idle', 'model': 'auto', 'title': 'Штатный'},
            'thr_arch': {'providerId': 'subscriptions-cascade', 'status': 'error', 'model': 'only-codex', 'title': 'Архив', 'archivedAt': 1},
        }
        self.automations = [{'id': 'auto_1', 'projectId': 'proj_a', 'name': 'Сводка', 'execution': {'mode': 'agent', 'providerId': 'subscriptions-cascade', 'model': 'fable-no-codex'}},
                            {'id': 'auto_2', 'projectId': 'proj_a', 'name': 'Скрипт', 'execution': {'mode': 'script'}}]
        self.calls = []

    def __call__(self, *args):
        self.calls.append(args)
        if args[:2] == ('thread', 'list'):
            return [{'id': k, **{x: v for x, v in t.items() if x != 'model'}} for k, t in self.threads.items()]
        if args[:2] == ('thread', 'show'):
            return {'thread': {'id': args[2]}, 'executionOptions': {'model': self.threads[args[2]]['model']}}
        if args[:2] == ('thread', 'update'):
            self.threads[args[2]]['model'] = args[args.index('--model') + 1]
            return {'ok': True}
        if args[:2] == ('project', 'list'):
            return [{'id': 'proj_a'}]
        if args[:2] == ('automation', 'list'):
            return self.automations
        if args[:2] == ('automation', 'update'):
            next(a for a in self.automations if a['id'] == args[2])['execution']['model'] = args[args.index('--model') + 1]
            return {'ok': True}
        raise AssertionError(args)


class CascadeThreadModelsTest(unittest.TestCase):
    def setUp(self):
        self.fake = FakeBB()
        self.tmp = tempfile.TemporaryDirectory()
        self.orig = (m.bb, m.JOURNAL)
        m.bb = self.fake
        m.JOURNAL = Path(self.tmp.name) / 'journal.json'

    def tearDown(self):
        m.bb, m.JOURNAL = self.orig
        self.tmp.cleanup()

    def run_main(self, *argv):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = m.main(list(argv))
        return code, out.getvalue()

    def test_table_comes_from_plugin_sources(self):
        table = m.legacy_map()
        self.assertEqual(table['auto'], 'ch-opus-neon-codex')
        self.assertEqual(table['only-codex'], 'ch-codex')
        self.assertEqual(len(table), 10)

    def test_check_lists_only_cascade_threads_and_automations_with_old_ids(self):
        code, out = self.run_main('--check', '--json')
        self.assertEqual(code, 2)
        items = {i['id']: (i['from'], i['to'], i['running']) for i in json.loads(out)['items']}
        self.assertEqual(items, {
            'thr_old': ('auto', 'ch-opus-neon-codex', False),
            'thr_run': ('auto-codex-children', 'ch-opus-neon-codex.sub-codex', True),
            'thr_arch': ('only-codex', 'ch-codex', False),
            'auto_1': ('fable-no-codex', 'ch-fable-opus-neon.sub-neon', False),
        })
        self.assertFalse(any(c[:2] == ('thread', 'update') for c in self.fake.calls), '--check ничего не меняет')

    def test_apply_skips_running_turn_and_restore_returns_old_ids(self):
        code, out = self.run_main('--apply')
        self.assertEqual(code, 2, 'тред с идущим ходом ждёт')
        self.assertIn('ждут конца хода: 1', out)
        self.assertEqual(self.fake.threads['thr_old']['model'], 'ch-opus-neon-codex')
        self.assertEqual(self.fake.threads['thr_arch']['model'], 'ch-codex')
        self.assertEqual(self.fake.threads['thr_run']['model'], 'auto-codex-children')
        self.assertEqual(self.fake.automations[0]['execution']['model'], 'ch-fable-opus-neon.sub-neon')
        self.assertEqual(self.fake.threads['thr_native']['model'], 'auto', 'штатный провайдер не трогается')
        self.fake.threads['thr_run']['status'] = 'idle'
        self.assertEqual(self.run_main('--apply')[0], 0)
        self.assertEqual(self.run_main('--check')[0], 0)
        self.assertEqual(self.run_main('--restore')[0], 0)
        self.assertEqual(self.fake.threads['thr_old']['model'], 'auto')
        self.assertEqual(self.fake.threads['thr_run']['model'], 'auto-codex-children')


if __name__ == '__main__':
    unittest.main()

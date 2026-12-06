#!/usr/bin/env python3
"""Каскад подписок 0.6.0: треды и автоматизации со старыми ID профилей → новые ID.

Старые ID (auto, auto-codex-children, only-opus-5.5, …) с 0.6.0 — синонимы профилей №1–12.
Каскад и сам заменяет их на ходу (строка «Профиль X заменён на Y»), но модель треда в BB
остаётся старой, пока тред не сделает ход. Скрипт переводит модель всех тредов каскада
(все проекты и машины, архивные и скрытые) и агентных автоматизаций каскада штатными
командами `bb thread update --model` и `bb automation update --model`.

Таблица соответствия читается из исходников плагина (chain.ts: LEGACY_PROFILE_MAP) в этом
checkout — без копии в скрипте.

  --check    показать «тред → было → стало»; код 0 — переводить нечего, 2 — есть что перевести
  --apply    перевести; треды с идущим ходом пропускаются (ход не прерывается) — повторите позже
  --restore  вернуть прежние ID по журналу последнего --apply
  --json     вывод в JSON

Журнал прежних значений: .local/updates/cascade-060-thread-models.json (в Git не попадает).
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CHAIN_TS = ROOT / 'plugins' / 'agentcli-subscriptions-cascade' / 'chain.ts'
JOURNAL = ROOT / '.local' / 'updates' / 'cascade-060-thread-models.json'
PROVIDER = 'subscriptions-cascade'
RUNNING = {'active', 'pending'}
WORKERS = 4


def legacy_map(source: Path = CHAIN_TS) -> dict[str, str]:
    text = source.read_text(encoding='utf-8')
    block = re.search(r'LEGACY_PROFILE_MAP[^=]*=\s*\{(.*?)\};', text, re.S)
    if not block:
        raise SystemExit(f'в {source} нет LEGACY_PROFILE_MAP')
    pairs = dict(re.findall(r"""['"]?([\w.\-]+)['"]?\s*:\s*['"]([\w.\-]+)['"]""", block.group(1)))
    if not pairs:
        raise SystemExit('таблица LEGACY_PROFILE_MAP пуста')
    return pairs


def bb(*args: str) -> object:
    out = subprocess.run(['bb', *args], capture_output=True, text=True, timeout=120)
    try:
        data = json.loads(out.stdout)
    except json.JSONDecodeError:
        raise RuntimeError(f"bb {' '.join(args)}: {(out.stderr or out.stdout).strip()[:300]}")
    if isinstance(data, dict) and data.get('ok') is False:
        raise RuntimeError(f"bb {' '.join(args)}: {data.get('error')}")
    return data


def cascade_threads() -> list[dict]:
    rows = bb('thread', 'list', '--json', '--include-archived', '--include-hidden', '--limit', '100000')
    return [t for t in rows if isinstance(t, dict) and t.get('providerId') == PROVIDER and not t.get('deletedAt')]


def thread_model(thread_id: str) -> str | None:
    data = bb('thread', 'show', thread_id, '--json')
    return ((data or {}).get('executionOptions') or {}).get('model')


def cascade_automations() -> list[dict]:
    projects = bb('project', 'list', '--include-personal', '--json')
    def one(project: dict) -> list[dict]:
        try:
            rows = bb('automation', 'list', '--project', project['id'], '--json')
        except RuntimeError:
            return []
        return [a for a in rows if isinstance(a, dict) and (a.get('execution') or {}).get('mode') == 'agent'
                and (a.get('execution') or {}).get('providerId') == PROVIDER]
    with ThreadPoolExecutor(WORKERS) as pool:
        return [a for rows in pool.map(one, projects) for a in rows]


def plan(mapping: dict[str, str]) -> dict:
    threads = cascade_threads()
    with ThreadPoolExecutor(WORKERS) as pool:
        models = list(pool.map(lambda t: (t, thread_model(t['id'])), threads))
    items = []
    for t, model in models:
        if model in mapping:
            items.append({'kind': 'thread', 'id': t['id'], 'title': t.get('title') or t.get('titleFallback') or '',
                          'projectId': t.get('projectId'), 'archived': bool(t.get('archivedAt')),
                          'running': t.get('status') in RUNNING, 'from': model, 'to': mapping[model]})
    for a in cascade_automations():
        model = a['execution'].get('model')
        if model in mapping:
            items.append({'kind': 'automation', 'id': a['id'], 'title': a.get('name') or '', 'projectId': a.get('projectId'),
                          'archived': False, 'running': False, 'from': model, 'to': mapping[model]})
    return {'threadsChecked': len(threads), 'items': items}


def update(item: dict, model: str) -> None:
    if item['kind'] == 'thread':
        bb('thread', 'update', item['id'], '--model', model, '--json')
    else:
        bb('automation', 'update', item['id'], '--project', item['projectId'], '--model', model, '--json')


def line(item: dict, note: str = '') -> str:
    tag = ' (автоматизация)' if item['kind'] == 'automation' else (' (архив)' if item['archived'] else '')
    title = f" «{item['title'][:60]}»" if item['title'] else ''
    return f"{item['id']}{title}{tag}: {item['from']} → {item['to']}{note}"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    mode = ap.add_mutually_exclusive_group(required=True)
    mode.add_argument('--check', action='store_true')
    mode.add_argument('--apply', action='store_true')
    mode.add_argument('--restore', action='store_true')
    ap.add_argument('--json', action='store_true')
    args = ap.parse_args(argv)

    if args.restore:
        if not JOURNAL.exists():
            print('журнала нет — возвращать нечего')
            return 0
        done = json.loads(JOURNAL.read_text(encoding='utf-8')).get('applied', [])
        errors = []
        for item in done:
            try:
                update(item, item['from'])
            except RuntimeError as error:
                errors.append(f"{item['id']}: {error}")
        print(f'возвращено: {len(done) - len(errors)} из {len(done)}')
        for e in errors:
            print(f'  ошибка {e}')
        return 1 if errors else 0

    mapping = legacy_map()
    result = plan(mapping)
    items = result['items']
    if args.check:
        if args.json:
            print(json.dumps(result, ensure_ascii=False, indent=1))
        else:
            print(f"тредов каскада проверено: {result['threadsChecked']}; со старым ID: {len(items)}")
            for item in items:
                print('  ' + line(item, ' — идёт ход' if item['running'] else ''))
        return 2 if items else 0

    applied, skipped, errors = [], [], []
    for item in items:
        if item['running']:
            skipped.append(item)
            continue
        try:
            update(item, item['to'])
            applied.append(item)
        except RuntimeError as error:
            errors.append({**item, 'error': str(error)[:300]})
    if applied:
        JOURNAL.parent.mkdir(parents=True, exist_ok=True)
        previous = json.loads(JOURNAL.read_text(encoding='utf-8')).get('applied', []) if JOURNAL.exists() else []
        JOURNAL.write_text(json.dumps({'at': int(time.time()), 'applied': previous + applied}, ensure_ascii=False, indent=1), encoding='utf-8')
    if args.json:
        print(json.dumps({'applied': applied, 'skippedRunning': skipped, 'errors': errors}, ensure_ascii=False, indent=1))
    else:
        print(f'переведено: {len(applied)}; ждут конца хода: {len(skipped)}; ошибок: {len(errors)}')
        for item in applied:
            print('  ' + line(item))
        for item in skipped:
            print('  ' + line(item, ' — идёт ход, повторите --apply позже'))
        for item in errors:
            print('  ' + line(item, f" — ошибка: {item['error']}"))
    return 1 if errors else (2 if skipped else 0)


if __name__ == '__main__':
    sys.exit(main())

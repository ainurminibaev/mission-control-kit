#!/usr/bin/env python3
"""Archive BB threads nobody has touched for a while. Nothing is ever deleted.

  stale_threads.py --check [--report FILE] [--plan FILE]   list, change nothing
  stale_threads.py --apply [--plan FILE] [--max N]         archive
  stale_threads.py --restore ID...                         bring threads back

A thread goes with everything under it, and only if all of that is stale too.
An old subthread of a thread in use goes alone. Kept: pinned, running, queued
or waiting threads; roles of the agent roster; Telegram conversations; targets
of enabled automations; watched threads; worktrees with work that is not on a
remote, or that cannot be looked at from this machine.
With --plan, --apply takes only threads of that list that still qualify.
Archiving itself is done by Needs You (plugin `inbox`), which checks again and
remembers the families for --restore. --apply also hands the old threads that
stay to Project Catalog, which shows them in «Старые треды»; --max 0 does only that.
"""
import argparse
import collections
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import urllib.request

DAY = 86400000
BATCH = 10  # the plugin reads the whole list again for every thread
CLI = os.environ.get('BB_CLI') or 'bb'


def bb(*args):
    result = subprocess.run([CLI, *args, '--json'], capture_output=True, text=True, timeout=120)
    if result.returncode:
        raise RuntimeError(f'bb {" ".join(args[:3])}: {(result.stderr or result.stdout).strip()[:300]}')
    return json.loads(result.stdout)


UNSAVED = ('несохранённые правки', 'коммиты не отправлены', 'копия кода на другой машине', 'копию кода не проверить')


def rpc(method, payload, plugin='inbox'):
    with tempfile.NamedTemporaryFile('w', suffix='.json') as file:
        json.dump(payload, file)
        file.flush()
        answer = bb('plugin', 'rpc', 'call', plugin, method, '--input-file', file.name)
    return answer.get('result', answer)


def live_threads():
    base = os.environ.get('BB_SERVER_URL', 'http://127.0.0.1:38886').rstrip('/')
    threads, size = [], 500
    while True:
        url = f'{base}/api/v1/threads?archived=false&includeHidden=true&limit={size}&offset={len(threads)}'
        with urllib.request.urlopen(url, timeout=60) as response:
            page = json.load(response)
        threads += page
        if len(page) < size:
            return [t for t in threads if not t.get('archivedAt') and not t.get('deletedAt')]


def last_used(thread):
    return max(thread.get('updatedAt') or 0, thread.get('latestAttentionAt') or 0, thread.get('createdAt') or 0)


def busy(thread):
    """Why a thread stays whatever its age; None when nothing holds it. Unknown states hold."""
    if thread.get('pinnedAt'):
        return 'закреплён'
    if thread.get('status') not in ('idle', 'error') or (thread.get('runtime') or {}).get('displayStatus') not in ('idle', 'error'):
        return 'работает'
    if thread.get('hasPendingInteraction'):
        return 'ждёт ответа'
    if thread.get('queuedWork') != 'none':
        return 'есть очередь'
    if any((thread.get('activity') or {}).values()):
        return 'фоновая работа'
    if thread.get('originPluginId') == 'telegram-projects':
        return 'разговор Telegram'
    return None


def families(threads):
    """Thread ID -> IDs archived together with it: the same cascade as BB's."""
    under = collections.defaultdict(set)
    for t in threads:
        for key in ('parentThreadId', 'lifecycleOwnerThreadId'):
            if t.get(key):
                under[t[key]].add(t['id'])
        if t.get('visibility') == 'hidden' and t.get('sourceThreadId'):
            under[t['sourceThreadId']].add(t['id'])
    result = {}
    for t in threads:
        found, todo = {t['id']}, [t['id']]
        while todo:
            for child in under[todo.pop()] - found:
                found.add(child)
                todo.append(child)
        result[t['id']] = found
    return result


def select(threads, now, days, keep):
    """(roots to archive, {ID: reason} of old threads that stay). `keep` maps IDs to reasons."""
    by_id = {t['id']: t for t in threads}
    family = families(threads)
    own = {i: keep.get(i) or busy(t) or (None if now - last_used(t) > days * DAY else 'недавний') for i, t in by_id.items()}
    fit, stays = set(), {}
    for i, t in by_id.items():
        held = next((m for m in family[i] if own[m]), None)
        if held is None:
            fit.add(i)
        elif now - last_used(t) > days * DAY:
            stays[i] = own[i] or f'из-за подтреда: {own[held]}'
    # A thread inside another chosen family goes with it.
    covered = {m for i in fit for m in family[i] if m != i}
    roots = [i for i in fit - covered if by_id[i].get('visibility') != 'hidden']
    return sorted(roots, key=lambda i: last_used(by_id[i])), stays, family


def unsaved(path):
    """Why a worktree must stay, or None when all its work is on a remote."""
    if not path or not Path(path).is_dir():
        return 'копия кода на другой машине'
    def git(*args):
        return subprocess.run(['git', '-C', path, *args], capture_output=True, text=True, timeout=60)
    status = git('status', '--porcelain')
    if status.returncode:
        return 'копию кода не проверить'
    if status.stdout.strip():
        return 'несохранённые правки'
    ahead = git('rev-list', '--count', 'HEAD', '--not', '--remotes')
    if ahead.returncode or ahead.stdout.strip() != '0':
        return 'коммиты не отправлены'
    return None


def worktree_holds(threads, ids):
    """Threads whose worktree would go with them and still has unsaved work."""
    gone = set(ids)
    users = collections.defaultdict(set)
    for t in threads:
        for env in {t.get('environmentId'), *(t.get('workEnvironmentIds') or [])} - {None}:
            users[env].add(t['id'])
    holds, seen = {}, {}
    for t in threads:
        if t['id'] not in gone or not t.get('environmentIsWorktree') or t.get('environmentStatus') == 'destroyed':
            continue
        if users[t['environmentId']] - gone:
            continue  # someone else keeps it
        path = t.get('environmentPath')
        if path not in seen:
            seen[path] = unsaved(path)
        if seen[path]:
            holds[t['id']] = seen[path]
    return holds


def protected(projects):
    keep = {}
    for role in bb('agent-roster', 'list')['roles']:
        if role.get('activeThreadId'):
            keep[role['activeThreadId']] = 'роль из «Агентов»'
    for watch in bb('thread-watch', 'list').get('watches', []):
        keep.setdefault(watch['rootId'], 'под присмотром')
    for project in sorted(projects):
        for automation in bb('automation', 'list', '--project', project):
            target = (automation.get('execution') or {}).get('targetThreadId')
            if target and automation.get('enabled'):
                keep[target] = 'есть расписание'
    if os.environ.get('BB_THREAD_ID'):
        keep[os.environ['BB_THREAD_ID']] = 'этот тред'
    return keep


def choose(days):
    threads, now = live_threads(), time.time() * 1000
    roots, _, _ = select(threads, now, days, {})
    if not roots:
        return threads, [], {}, {}
    # A schedule may belong to another project than its thread: every project is asked.
    keep = protected({t['projectId'] for t in threads})
    while True:
        roots, stays, family = select(threads, now, days, keep)
        holds = worktree_holds(threads, {m for r in roots for m in family[r]})
        if not holds:
            return threads, roots, stays, family
        keep.update(holds)


def copy_note(path):
    """What exactly is unsaved in a worktree: files, commits, branch."""
    if not path or not Path(path).is_dir():
        return path or ''
    def git(*args):
        result = subprocess.run(['git', '-C', path, *args], capture_output=True, text=True, timeout=60)
        return '' if result.returncode else result.stdout.strip()
    files, commits = len(git('status', '--porcelain').splitlines()), git('rev-list', '--count', 'HEAD', '--not', '--remotes')
    parts = [f'изменённых файлов: {files}' if files else '', f'неотправленных коммитов: {commits}' if commits not in ('', '0') else '',
             f'ветка {git("branch", "--show-current") or "не выбрана"}']
    return ' · '.join(p for p in parts if p)


def show_stays(threads, stays, days):
    """Hand the old threads that stay to Project Catalog. The archive does not depend on it."""
    by_id = {t['id']: t for t in threads}
    rows = [{'id': i, 'projectId': by_id[i]['projectId'], 'title': ' '.join((by_id[i].get('title') or by_id[i].get('titleFallback') or 'Без названия').split())[:200],
             'updatedAt': last_used(by_id[i]), 'reason': why, 'unsaved': why.removeprefix('из-за подтреда: ') in UNSAVED,
             'note': copy_note(by_id[i].get('environmentPath'))[:500] if why in UNSAVED else ''} for i, why in stays.items()]
    try:
        rpc('stale_put', {'days': days, 'threads': rows}, 'project-catalog')
    except (RuntimeError, subprocess.TimeoutExpired) as error:
        print(f'Раздел «Старые треды» в «Проектах» не обновлён: {error}', file=sys.stderr)


def report(threads, roots, stays, family, names, days):
    by_id = {t['id']: t for t in threads}
    title = lambda t: ' '.join((t.get('title') or t.get('titleFallback') or 'Без названия').split())[:90].replace('|', '/')
    day = lambda t: time.strftime('%d.%m.%Y', time.localtime(last_used(t) / 1000))
    total = len({m for r in roots for m in family[r]})
    lines = [f'# Треды без изменений больше {days} дней', '',
             f'В архив: {total} (из них подтредов вместе с родителем: {total - len(roots)}). Старых, но остаются: {len(stays)}.', '']
    groups = collections.defaultdict(list)
    for r in roots:
        groups[by_id[r]['projectId']].append(r)
    for project, ids in sorted(groups.items(), key=lambda item: -len(item[1])):
        lines += [f'## {names.get(project, project)}: {len(ids)}', '']
        for i in ids:
            t, notes = by_id[i], []
            if t.get('parentThreadId') in by_id:
                notes.append(f'подтред «{title(by_id[t["parentThreadId"]])}»')
            if len(family[i]) > 1:
                notes.append(f'вместе с подтредами: {len(family[i]) - 1}')
            if t['status'] == 'error':
                notes.append('закончился ошибкой')
            lines.append(f'- {day(t)} — @thread:{i} {title(t)}' + (f' ({", ".join(notes)})' if notes else ''))
        lines.append('')
    lines += ['## Старые, но остаются', '']
    lines += [f'- {day(by_id[i])} — @thread:{i} {title(by_id[i])}: {why}' for i, why in sorted(stays.items(), key=lambda item: item[1])]
    return '\n'.join(lines) + '\n'


def archive(roots, pause):
    done, errors = [], []
    for start in range(0, len(roots), BATCH):
        part = roots[start:start + BATCH]
        try:
            result = rpc('cleanerArchive', {'token': rpc('cleanerPreview', {'threadIds': part, 'reason': 'done'})['token']})
            done += result['archivedIds']
            errors += result['errors']
        except (RuntimeError, KeyError, subprocess.TimeoutExpired) as error:
            errors.append(f'{len(part)} тредов не обработаны: {error}')
        time.sleep(pause)
    return done, errors


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--check', action='store_true')
    mode.add_argument('--apply', action='store_true')
    mode.add_argument('--restore', nargs='+', metavar='ID')
    parser.add_argument('--days', type=int, default=14)
    parser.add_argument('--max', type=int, help='roots per run (50 without --plan, all of them with it)')
    parser.add_argument('--plan', type=Path)
    parser.add_argument('--report', type=Path)
    # A BB automation runs a copy of this file and cannot pass arguments.
    args = parser.parse_args(sys.argv[1:] or os.environ.get('STALE_THREADS_ARGS', '').split())
    if args.days < 1:
        parser.error('--days must be positive')
    if args.restore:
        result = rpc('cleanerRestore', {'threadIds': args.restore})
        print(f'Возвращено: {len(result["restoredIds"])}')
        print('\n'.join(result['errors']))
        return 1 if result['errors'] else 0
    threads, roots, stays, family = choose(args.days)
    if args.check:
        names = {p['id']: p['name'] for p in bb('project', 'list', '--include-personal')}
        text = report(threads, roots, stays, family, names, args.days)
        if args.plan:
            args.plan.write_text(json.dumps({'days': args.days, 'families': {r: sorted(family[r]) for r in roots}}))
        if args.report:
            args.report.write_text(text)
            print(text.split('\n')[2])
        else:
            print(text)
        return 0
    if args.plan:
        agreed = json.loads(args.plan.read_text())['families']
        roots = [r for r in roots if set(family[r]) <= set(agreed.get(r, []))]
    limit = args.max if args.max is not None else None if args.plan else 50
    roots = roots[:limit]
    done, errors = archive(roots, 1)
    show_stays(threads, stays, args.days)
    if done:
        print(f'В архив отправлено тредов: {len(done)}.')
    if errors:
        print('Не вышло:\n' + '\n'.join(errors))
    return 1 if errors else 0


if __name__ == '__main__':
    raise SystemExit(main())

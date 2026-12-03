#!/usr/bin/env python3
"""Move bb-config plugins installed from Git tags off an old 0.x caret range.

BB's caret on 0.x (`^0.4.0`) admits patches only, so every new 0.x minor would
need a bb-config release with a step. A tracking range `>=X.Y.Z <N.0.0` lets
BB's own update (`bb plugin outdated`, `bb plugin update`, Settings → Updates)
take every compatible release up to the next major.

BB changes a saved range only together with an update to a newer release
(`bb plugin update <id> --range …`); with nothing newer it refuses and keeps
the plugin as it is. Such a plugin is reported and moves with its next tag.
Settings, secrets and schedules stay: this is BB's ordinary update.

  --applicable  exit 0 when this installation has a bb-config plugin from Git
  --check       exit 0 when no plugin waits for the move (nothing newer counts as done)
  --apply       move every plugin that can move now
"""
import argparse
import json
import os
import re
import subprocess
import sys

from plugin_git_source import REPOSITORY, range_bounds, tracking_range

# Plugins whose saved range this step leaves alone: they move with their own
# next release (another task owns their package.json).
EXCEPTIONS = {
    'agentcli-subscriptions-cascade': 'Каскад подписок: диапазон перейдёт с его следующим выпуском',
    # Works only from a release folder (plugin_git_source.RELEASE_ONLY): track B.
    'voice-mode-keeper': 'Plugin Keeper ставится из папки выпуска набора (шаг voice-mode-keeper-release)',
}
NOTHING_NEWER = 'admits no release newer'


def bb(*args):
    return [os.environ.get('BB_CLI') or 'bb', *args]


def installed():
    return json.loads(subprocess.check_output(bb('plugin', 'list', '--json'), text=True))['plugins']


def saved_range(plugin):
    """The saved range of a plugin installed from this repository's `<id>/vX.Y.Z` tags, or None."""
    source = str(plugin.get('source') or '')
    marker = f'{REPOSITORY}@semver:{plugin["id"]}/:'
    return source[len(marker):] if source.startswith(marker) else None


def version(text):
    match = re.fullmatch(r'(\d+)\.(\d+)\.(\d+)', str(text or '').split('-')[0])
    return tuple(int(n) for n in match.groups()) if match else None


def remote_tags():
    """{plugin id: [versions]} of the published `<id>/vX.Y.Z` tags."""
    url = REPOSITORY.removeprefix('git:')
    out = subprocess.run(['git', 'ls-remote', '--tags', url], capture_output=True, text=True, timeout=60)
    if out.returncode != 0:
        raise SystemExit(f'Cannot list tags of {url}: {out.stderr.strip()[:200]}')
    tags = {}
    for line in out.stdout.splitlines():
        match = re.search(r'refs/tags/([a-z0-9-]+)/v(\d+)\.(\d+)\.(\d+)$', line)
        if match:
            tags.setdefault(match[1], []).append(tuple(int(n) for n in match.groups()[1:]))
    return tags


def assess(plugins, tags):
    """Rows {id, version, range, state, detail}; state: moved, exception, pending, waiting, skipped."""
    rows = []
    for plugin in plugins:
        current = saved_range(plugin)
        if current is None:
            continue
        row = {'id': plugin['id'], 'version': plugin.get('version'), 'range': current}
        mine = version(plugin.get('version'))
        bounds = range_bounds(current)
        if bounds and not current.startswith('^'):
            row.update(state='moved', detail=f'уже {current}')
        elif plugin['id'] in EXCEPTIONS:
            row.update(state='exception', detail=EXCEPTIONS[plugin['id']])
        elif not mine or not bounds:
            row.update(state='skipped', detail=f'диапазон {current!r} или версия {plugin.get("version")!r} не распознаны')
        elif not plugin.get('enabled', True):
            row.update(state='skipped', detail='плагин выключен; включите и повторите')
        else:
            wanted = tracking_range('.'.join(map(str, mine)))
            low, high = range_bounds(wanted)
            newer = [v for v in tags.get(plugin['id'], []) if mine < v < high]
            if newer:
                row.update(state='pending', target=wanted,
                           detail=f'{current} → {wanted} (обновится до {".".join(map(str, max(newer)))})')
            else:
                row.update(state='waiting', detail=f'{current}: новее {plugin.get("version")} выпуска нет; перейдёт со следующим тегом')
        rows.append(row)
    return rows


def show(rows):
    for row in rows:
        print(f'{row["id"]}: {row["state"]} — {row["detail"]}')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--applicable', action='store_true')
    group.add_argument('--check', action='store_true')
    group.add_argument('--apply', action='store_true')
    args = parser.parse_args(argv)

    plugins = installed()
    if args.applicable:
        return 0 if any(saved_range(p) is not None for p in plugins) else 1
    tags = remote_tags()
    rows = assess(plugins, tags)
    if args.check:
        show(rows)
        return 1 if any(row['state'] == 'pending' for row in rows) else 0

    failed = []
    for row in rows:
        if row['state'] != 'pending':
            continue
        result = subprocess.run(bb('plugin', 'update', row['id'], '--range', row['target'], '--yes'),
                                capture_output=True, text=True)
        output = (result.stdout + result.stderr).strip()
        if result.returncode != 0 and NOTHING_NEWER not in output:
            failed.append(f'{row["id"]}: {output.splitlines()[-1] if output else result.returncode}')
    after = assess(installed(), tags)
    show(after)
    failed += [f'{row["id"]}: still {row["range"]}' for row in after if row['state'] == 'pending']
    if failed:
        print('\n'.join(failed), file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())

#!/usr/bin/env python3
"""Move an installed plugin to its own Git repository, keeping its settings.

    plugin_repo_move.py applicable|check|apply|rollback <id> --repository <https url> --min <X.Y.Z>

The target source is `git:<repository>.git@^X.Y.0` (plugin in the repository
root, tags `vX.Y.Z`). BB refuses to change the source over an installation, so
`apply` removes the plugin and installs it again: non-secret settings and set
secrets are saved first (private journal under the updates state folder) and
restored after; the plugin's stored data (its own kv) is not carried. Any
failure reinstalls the previous source and restores the settings. A disabled
plugin is left alone (`applicable` exits 1). Exit codes: 0 done/applicable,
1 not done/not applicable, other — error.
"""
import argparse
import json
import re
from pathlib import Path

import plugin_git_source as base
from plugin_git_source import MigrationError
from updates import state_dir

ROOT = Path(__file__).resolve().parents[1]
VERSION = re.compile(r'^(\d+)\.(\d+)\.(\d+)$')


def number(version):
    return tuple(int(part) for part in version.split('-')[0].split('.'))


def repository_url(raw):
    url = raw.removeprefix('git:').removesuffix('/').removesuffix('.git')
    if not re.fullmatch(r'https://[A-Za-z0-9.-]+/[\w.-]+/[\w.-]+', url):
        raise MigrationError(f'Unsupported repository URL: {raw}')
    return url


def target(url, minimum):
    major, minor, _ = VERSION.fullmatch(minimum).groups()
    return f'git:{url}.git@^{major}.{minor}.0'


def moved(row, url, minimum):
    return bool(row and row['source'].startswith(f'git:{url}.git@')
                and number(row['version']) >= number(minimum) and row['status'] == 'running')


def previous_spec(plugin_id, row):
    """How to install the current source again: requested plus Git subdirectory and tag prefix."""
    if row['source'].startswith('git:'):
        spec = base.bb('plugin', 'source', plugin_id)
        return {'requested': spec['requested'], 'subdirectory': spec.get('subdirectory'),
                'tagPrefix': spec.get('tagPrefix'), 'range': spec.get('range')}
    return {'requested': row['source'], 'subdirectory': None, 'tagPrefix': None, 'range': None}


def reinstall_args(spec):
    """`bb plugin install` arguments for a saved source."""
    requested = spec['requested']
    if not requested.startswith('git:') or not spec.get('range'):
        return [requested]
    url = requested[:requested.index('@', len('git:'))]
    args = [f'{url}@{spec["range"]}']
    if spec.get('subdirectory'):
        args += ['--subdirectory', spec['subdirectory']]
    if spec.get('tagPrefix'):
        args += ['--tag-prefix', spec['tagPrefix']]
    return args


def journal_path(plugin_id):
    return state_dir(ROOT) / 'plugin-repo-move' / f'{plugin_id}.json'


def load(path, plugin_id):
    if not path.exists():
        return None
    record = json.loads(path.read_text(encoding='utf-8'))
    if record.get('id') != plugin_id or record.get('phase') not in {'applying', 'migrated', 'rolling-back', 'rolled-back'}:
        raise MigrationError('Unexpected migration journal contents')
    return record


def restore(plugin_id, expected, exact):
    """Put saved settings back. A newer version may add keys: they keep their defaults
    (`exact=False`); the previous version gets exactly the saved set back."""
    if exact:
        base.restore_settings(plugin_id, expected)
        return
    base.carry_restore(plugin_id)
    current = base.settings(plugin_id)
    for key, value in expected.items():
        if key not in current or current[key] != value:
            base.bb('plugin', 'config', plugin_id, 'set', key, value if isinstance(value, str) else json.dumps(value))
    after = base.settings(plugin_id)
    if any(after.get(key) != value for key, value in expected.items()):
        raise MigrationError('Settings verification failed')
    base.wait_running(plugin_id)


def rollback(plugin_id, path, record):
    record['phase'] = 'rolling-back'
    base.save(path, record)
    row = base.plugin(plugin_id)
    if not row or row['source'] != record['previous']['source']:
        base.wait_for_install()
        args = reinstall_args(record['previous'])
        base.install(plugin_id, args[0], row['source'] if row else None, True, *args[1:])
    base.verify_present(base.plugin(plugin_id))
    restore(plugin_id, record['settings'], exact=True)
    record['phase'] = 'rolled-back'
    base.save(path, record)
    base.carry_forget(plugin_id)
    print(f'{plugin_id}: previous source restored, settings verified', flush=True)


def apply(plugin_id, url, minimum):
    path = journal_path(plugin_id)
    record = load(path, plugin_id)
    row = base.plugin(plugin_id)
    if record and record['phase'] == 'rolling-back':
        rollback(plugin_id, path, record)
        raise MigrationError('An interrupted rollback finished; run apply again to retry the move')
    if record and record['phase'] in {'rolled-back', 'migrated'}:
        record = None if not moved(row, url, minimum) else record
    if moved(row, url, minimum):
        if record and record['phase'] == 'applying':
            restore(plugin_id, record['settings'], exact=False)
            record['phase'] = 'migrated'
            base.save(path, record)
            base.carry_forget(plugin_id)
        print(f'{plugin_id}: {row["version"]} from {url}, running', flush=True)
        return
    if record is None:
        base.verify_running(row)
        record = {'id': plugin_id, 'target': target(url, minimum), 'version': row['version'],
                  'previous': {**previous_spec(plugin_id, row), 'source': row['source']},
                  'settings': base.settings(plugin_id), 'phase': 'applying'}
        path.parent.mkdir(parents=True, exist_ok=True)
        base.save(path, record)
        print(f'{plugin_id}: saved the previous source and settings in {path}', flush=True)
    base.carry_save(plugin_id)
    try:
        base.wait_for_install()
        current = base.plugin(plugin_id)
        if not current or not current['source'].startswith(f'git:{url}.git@'):
            base.install(plugin_id, record['target'], current['source'] if current else None, True)
        base.wait_for_install()
        row = base.plugin(plugin_id)
        base.verify_present(row)
        if not row['source'].startswith(f'git:{url}.git@') or number(row['version']) < number(minimum):
            raise MigrationError(f'BB did not install {plugin_id} {minimum}+ from {url}')
        restore(plugin_id, record['settings'], exact=False)
    except MigrationError:
        rollback(plugin_id, path, record)
        raise
    record['phase'] = 'migrated'
    base.save(path, record)
    base.carry_forget(plugin_id)
    row = base.plugin(plugin_id)
    print(f'{plugin_id}: {row["source"]}, {row["version"]}, running; settings verified', flush=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('action', choices=['applicable', 'check', 'apply', 'rollback'])
    parser.add_argument('plugin')
    parser.add_argument('--repository', required=True)
    parser.add_argument('--min', required=True)
    args = parser.parse_args(argv)
    if not base.PLUGIN_ID.fullmatch(args.plugin) or not VERSION.fullmatch(args.min):
        parser.error('bad plugin id or version')
    url = repository_url(args.repository)
    row = base.plugin(args.plugin)
    if args.action == 'applicable':
        return 0 if row and row.get('enabled', True) else 1
    if args.action == 'check':
        record = load(journal_path(args.plugin), args.plugin)
        return 0 if moved(row, url, args.min) and not (record and record['phase'] != 'migrated') else 1
    if args.action == 'rollback':
        record = load(journal_path(args.plugin), args.plugin)
        if not record:
            raise MigrationError('No migration journal: nothing to roll back')
        rollback(args.plugin, journal_path(args.plugin), record)
        return 0
    if not row:
        raise MigrationError(f'{args.plugin} is not installed')
    if not row.get('enabled', True):
        raise MigrationError(f'{args.plugin} is disabled; the move is skipped')
    apply(args.plugin, url, args.min)
    return 0


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except MigrationError as error:
        raise SystemExit(f'error: {error}')

#!/usr/bin/env python3
"""Move Offline Quiet's machine list to BB's own setting, then remove the plugin.

BB 0.52.0 added a per-machine "Warn when offline" setting
(`bb machine set <machine> --warn-when-offline off`), which does what the
Offline Quiet plugin did by hiding the warning in the page.

  applicable  0 when Offline Quiet is installed and this BB has the setting
  check       0 when Offline Quiet is not installed
  apply       turn warnings off for each listed machine (and re-read them),
              then remove the plugin
"""
import argparse
import re
import subprocess
import sys

import plugin_git_source as source

PLUGIN = 'offline-quiet'


def machines_with_setting():
    """Machines as BB lists them; None when this BB has no warnWhenOffline."""
    rows = source.bb('machine', 'list')
    rows = rows.get('machines', rows) if isinstance(rows, dict) else rows
    if not rows or any('warnWhenOffline' not in row for row in rows):
        return None
    return rows


def listed(rows):
    """Machines named in the plugin setting (names or IDs, comma or newline)."""
    try:
        value = source.bb('plugin', 'config', PLUGIN).get('values', {}).get('machines', '')
    except source.MigrationError:
        value = ''
    wanted = {part.strip() for part in re.split(r'[,\n]', value or '') if part.strip()}
    return [row for row in rows if row.get('id') in wanted or row.get('name') in wanted]


def applicable():
    if not source.plugin(PLUGIN):
        return 1
    if machines_with_setting() is None:
        print(f'{PLUGIN}: kept until BB 0.52.0 or newer (no per-machine offline warning setting)')
        return 1
    return 0


def check():
    if source.plugin(PLUGIN):
        print(f'{PLUGIN}: still installed')
        return 1
    print(f'{PLUGIN}: not installed')
    return 0


def apply():
    rows = machines_with_setting()
    if rows is None:
        print('This BB has no per-machine offline warning setting; update BB to 0.52.0 or newer')
        return 1
    if source.plugin(PLUGIN):
        for row in listed(rows):
            if row.get('warnWhenOffline'):
                source.bb('machine', 'set', row['id'], '--warn-when-offline', 'off', as_json=False, show=True)
        loud = [row['name'] for row in listed(machines_with_setting() or []) if row.get('warnWhenOffline')]
        if loud:
            print(f'BB still warns about {", ".join(loud)}; {PLUGIN} is kept')
            return 1
        source.wait_for_install()
        source.bb('plugin', 'remove', PLUGIN, as_json=False, show=True)
    return 0 if not source.plugin(PLUGIN) else 1


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('action', choices=['applicable', 'check', 'apply'])
    args = parser.parse_args()
    try:
        return {'applicable': applicable, 'check': check, 'apply': apply}[args.action]()
    except (source.MigrationError, subprocess.SubprocessError, ValueError) as error:
        print(f'{PLUGIN}: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())

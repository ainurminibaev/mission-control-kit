#!/usr/bin/env python3
"""Turn on BB's own plugin update notice (the `pluginUpdates` experiment).

With it, Settings → Updates lists compatible plugin updates with Update and
Update all, and the sidebar badge counts them. BB never installs them by
itself. A BB without this experiment is reported, not treated as a failure:
`bb plugin outdated` still shows the updates on demand.

  --check  exit 0 when the experiment is on or this BB does not have it
  --apply  turn it on when this BB has it
"""
import argparse
import json
import os
import subprocess
import sys

KEY = 'pluginUpdates'
MISSING = (f'В этой версии BB нет эксперимента {KEY}: штатное уведомление об обновлениях плагинов '
           'недоступно, обновления видны в `bb plugin outdated` и ставятся `bb plugin update`.')


def bb(*args):
    return [os.environ.get('BB_CLI') or 'bb', *args]


def state():
    """True/False, or None when this BB has no such experiment."""
    settings = json.loads(subprocess.check_output(bb('settings', 'show', '--json'), text=True))
    experiments = settings.get('experiments')
    if not isinstance(experiments, dict) or KEY not in experiments:
        return None
    return experiments[KEY] is True


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--check', action='store_true')
    group.add_argument('--apply', action='store_true')
    args = parser.parse_args(argv)

    current = state()
    if current is None:
        print(MISSING)
        return 0
    if current:
        print(f'{KEY}: включён — Settings → Updates и значок в боковой панели показывают обновления плагинов.')
        return 0
    if args.check:
        print(f'{KEY}: выключен')
        return 1
    result = subprocess.run(bb('settings', 'experiment', KEY, 'true'), capture_output=True, text=True)
    if result.returncode != 0:
        output = (result.stdout + result.stderr).strip()
        if state() is None:
            print(MISSING)
            return 0
        print(f'bb settings experiment {KEY} true: {output[-300:]}', file=sys.stderr)
        return 1
    if state() is not True:
        print(f'{KEY}: BB принял команду, но эксперимент остался выключен', file=sys.stderr)
        return 1
    print(f'{KEY}: включён')
    return 0


if __name__ == '__main__':
    sys.exit(main())

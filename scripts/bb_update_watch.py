#!/usr/bin/env python3
"""Wake a review thread once after every BB app update.

Run by a BB script automation (every 3 days is enough). Each run makes one `bb`
call to read the installed BB version. When it differs from the version saved
on the previous run, the script sends one message to the review thread
(`BB_UPDATE_WATCH_THREAD`), and only then saves the new version. The review
itself — reading the changelog, comparing it with bb-config and sending
proposals to the owner — follows docs/bb-update-review.md.

First run only remembers the current version. Silent when nothing changed.

  --check      print the saved and installed versions, change nothing
  --version V  pretend the installed version is V (tests, manual replay)
  --dry-run    print the message instead of sending it; state is not saved
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys

CHANGELOG = 'https://getbb.app/changelog'


def bb(args, stdin=None):
    return subprocess.run([os.environ.get('BB_CLI') or 'bb', *args], input=stdin,
                          capture_output=True, text=True, timeout=90)


def installed_version():
    p = bb(['settings', 'version', '--json'])
    if p.returncode:
        raise RuntimeError(f'bb settings version failed: {p.stderr.strip()[:300]}')
    version = json.loads(p.stdout).get('currentVersion')
    if not isinstance(version, str) or not version:
        raise RuntimeError('bb settings version returned no currentVersion')
    return version


def state_path():
    return Path(os.environ.get('BB_UPDATE_WATCH_STATE') or '.bb-update-watch.json')


def load_state(path):
    try:
        data = json.loads(path.read_text())
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(path, version):
    tmp = path.with_suffix(path.suffix + '.tmp')
    tmp.write_text(json.dumps({'version': version}) + '\n')
    tmp.replace(path)


def anchor(version):
    return CHANGELOG + '#' + version.replace('.', '-')


def message(old, new):
    return (
        f'[bb-update-watch] BB обновился: {old} → {new}.\n\n'
        f'Changelog: {anchor(new)} (и все версии после {old}, если их несколько).\n\n'
        'Сделай разбор по docs/bb-update-review.md в bb-config: что из новой версии '
        'улучшает или заменяет наши доработки, что может их сломать, что включить. '
        'Итог — короткие предложения владельцу в Telegram через личного помощника. '
        'Ничего не меняй в установке без его согласия.\n'
    )


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--check', action='store_true')
    p.add_argument('--dry-run', action='store_true')
    p.add_argument('--version')
    a = p.parse_args()

    path = state_path()
    saved = load_state(path).get('version')
    current = a.version or installed_version()

    if a.check:
        print(json.dumps({'saved': saved, 'installed': current, 'state': str(path),
                          'changed': bool(saved) and saved != current}))
        return 0
    if saved == current:
        return 0
    if not saved:
        if not a.dry_run:
            save_state(path, current)
        return 0

    text = message(saved, current)
    if a.dry_run:
        print(text)
        return 0
    target = os.environ.get('BB_UPDATE_WATCH_THREAD')
    if not target:
        print('BB_UPDATE_WATCH_THREAD is not set; version change not delivered', file=sys.stderr)
        return 1
    sent = bb(['thread', 'tell', target, '--mode', 'queue', '--message-file', '-'], stdin=text)
    if sent.returncode:
        # State is not saved: the next run retries delivery.
        print(f'bb thread tell failed: {(sent.stderr or sent.stdout).strip()[:300]}', file=sys.stderr)
        return 1
    save_state(path, current)
    print(f'BB {saved} → {current}: review requested')
    return 0


if __name__ == '__main__':
    sys.exit(main())

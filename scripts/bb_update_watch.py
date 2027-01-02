#!/usr/bin/env python3
"""Wake a review thread once after every BB app update.

Run by a BB script automation (every 3 days is enough). Each run makes one `bb`
call to read the installed BB version. When it differs from the version saved
on the previous run, the script sends one message to the review thread, and
only then saves the new version. The review itself — reading the changelog,
comparing it with bb-config and sending proposals to the owner — follows
docs/bb-update-review.md.

The review thread is `BB_UPDATE_WATCH_THREAD`. When it is archived or deleted,
the script creates a new one in the same project, with the same provider, model
and folder, and remembers it in the state file; changing the variable later
overrides the remembered thread. A deleted thread no longer tells how it was
started, so these parameters are saved while the thread is alive.

BB retries a failed run after 30 and 60 seconds, so every delivery is written
to the state as `pending` first. The next run looks whether that delivery did
arrive before it sends anything again: one version gets one review.

First run only remembers the current version. Silent when nothing changed.

  --check      print the versions and the review thread, change nothing
  --version V  pretend the installed version is V (tests, manual replay)
  --dry-run    print the target and the message, send and save nothing
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import time

CHANGELOG = 'https://getbb.app/changelog'
TITLE = 'Разбор обновлений BB'


class WatchError(RuntimeError):
    pass


def bb(args, stdin=None, timeout=20):
    args = [os.environ.get('BB_CLI') or 'bb', *args]
    try:
        return subprocess.run(args, input=stdin, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return subprocess.CompletedProcess(args, 124, '', f'no answer in {timeout} s')


def fail(what, p):
    raise WatchError(f'{what} failed: {(p.stderr or p.stdout).strip()[:300]}')


def bb_json(args, **kwargs):
    p = bb([*args, '--json'], **kwargs)
    if p.returncode:
        fail('bb ' + ' '.join(args[:2]), p)
    return json.loads(p.stdout)


def installed_version():
    version = bb_json(['settings', 'version']).get('currentVersion')
    if not isinstance(version, str) or not version:
        raise WatchError('bb settings version returned no currentVersion')
    return version


def state_path():
    return Path(os.environ.get('BB_UPDATE_WATCH_STATE') or '.bb-update-watch.json')


def load_state(path):
    """A missing file is a first run; a damaged one is an error, not a first run."""
    try:
        data = json.loads(path.read_text())
    except FileNotFoundError:
        return {}
    if not isinstance(data, dict):
        raise WatchError(f'{path} is not a JSON object')
    return data


def save_state(path, state):
    tmp = path.with_suffix(path.suffix + '.tmp')
    tmp.write_text(json.dumps(state, ensure_ascii=False) + '\n')
    tmp.replace(path)


def review_thread(state):
    """The replacement thread, unless the setting was changed after it was made."""
    configured = os.environ.get('BB_UPDATE_WATCH_THREAD')
    if state.get('thread') and state.get('configured') == configured:
        return state['thread']
    return configured


def look_up(thread):
    """(usable, details). Only a clear "archived" or "no such thread" means unusable."""
    p = bb(['thread', 'show', thread, '--json'])
    try:
        data = json.loads(p.stdout)
    except ValueError:
        data = {}
    if p.returncode:
        if (data.get('error') or {}).get('code') == 'thread_not_found':
            return False, {}
        fail('bb thread show', p)
    info = data.get('thread')
    if not isinstance(info, dict):
        raise WatchError('bb thread show returned no thread')
    return not (info.get('archivedAt') or info.get('deletedAt')), data


def launch_args(details):
    """Start the new thread like the old one; unknown parts use project defaults."""
    info = details.get('thread') or {}
    options = details.get('executionOptions') or {}
    env = details.get('environment') or {}
    project = os.environ.get('BB_PROJECT_ID') or info.get('projectId')
    if not project:
        raise WatchError('BB_PROJECT_ID is not set; cannot create a review thread')
    args = ['--project', project]
    if info.get('providerId') and options.get('model'):
        args += ['--provider', info['providerId'], '--model', options['model']]
        for flag, key in (('--reasoning-level', 'reasoningLevel'), ('--permission-mode', 'permissionMode')):
            if options.get(key):
                args += [flag, options[key]]
    if info.get('projectId') == project and env.get('path') and env.get('hostId') and not env.get('isWorktree'):
        args += ['--environment', env['path'], '--machine', env['hostId']]
    return args


def anchor(version):
    return CHANGELOG + '#' + version.replace('.', '-')


def first_line(old, new):
    return f'[bb-update-watch] BB обновился: {old} → {new}.'


def message(old, new):
    return (
        f'{first_line(old, new)}\n\n'
        f'Changelog: {anchor(new)} (и все версии после {old}, если их несколько).\n\n'
        'Сделай разбор по docs/bb-update-review.md в bb-config: что из новой версии '
        'улучшает или заменяет наши доработки, что может их сломать, что включить. '
        'Итог — короткие предложения владельцу в Telegram через личного помощника. '
        'Ничего не меняй в установке без его согласия.\n'
    )


def new_thread_note(previous):
    return (
        f'\nЭтот тред создан автоматически: прежний тред разборов ({previous}) в архиве или удалён. '
        'Следующие разборы будут приходить сюда. Прошлые решения владельца — в '
        'docs/customizations.md и, если прежний тред открывается, в его истории.\n'
    )


def delivered(pending):
    """Thread that got the interrupted request, or None when it never arrived."""
    line = first_line(pending['from'], pending['to'])
    if pending.get('thread'):
        usable, _ = look_up(pending['thread'])
        if not usable:
            return None
        queued = bb_json(['thread', 'queue', 'list', pending['thread']])
        log = bb(['thread', 'log', pending['thread'], '--limit', '20'])
        if log.returncode:
            fail('bb thread log', log)
        found = line in json.dumps(queued, ensure_ascii=False) or line in log.stdout
        return pending['thread'] if found else None
    rows = bb_json(['thread', 'list', '--project', pending['project'], '--include-archived', '--include-hidden'])
    for row in rows:
        if (row.get('createdAt') or 0) >= pending['at'] and (
                row.get('title') == TITLE or (row.get('titleFallback') or '').startswith(line)):
            return row['id']
    return None


def settle(path, state):
    """Finish or forget the delivery an earlier run did not confirm."""
    pending = state.get('pending')
    if not pending:
        return state
    thread = delivered(pending)
    state = {k: v for k, v in state.items() if k != 'pending'}
    if thread:
        state['version'] = pending['to']
        if not pending.get('thread'):
            state.update(thread=thread, configured=pending.get('configured'))
        print(f'BB {pending["from"]} → {pending["to"]}: request had already reached {thread}')
    save_state(path, state)
    return state


def remember_launch(path, state):
    """Once per review thread: keep its parameters in case it gets deleted."""
    target = review_thread(state)
    if not target or (state.get('launch') or {}).get('thread') == target:
        return
    usable, details = look_up(target)
    if usable:
        save_state(path, {**state, 'launch': {'thread': target, 'args': launch_args(details)}})


def deliver(path, state, current):
    saved = state['version']
    target = review_thread(state)
    if not target:
        raise WatchError('BB_UPDATE_WATCH_THREAD is not set; version change not delivered')
    usable, details = look_up(target)
    text = message(saved, current)
    pending = {'from': saved, 'to': current, 'at': int(time.time() * 1000)}
    if usable:
        state = {**state, 'launch': {'thread': target, 'args': launch_args(details)}}
        save_state(path, {**state, 'pending': {**pending, 'thread': target}})
        sent = bb(['thread', 'tell', target, '--mode', 'queue', '--message-file', '-'], stdin=text, timeout=45)
        if sent.returncode:
            fail('bb thread tell', sent)
        save_state(path, {**state, 'version': current})
        print(f'BB {saved} → {current}: review requested')
        return
    launch = state.get('launch') or {}
    args = launch['args'] if not details and launch.get('thread') == target else launch_args(details)
    configured = os.environ.get('BB_UPDATE_WATCH_THREAD')
    save_state(path, {**state, 'pending': {**pending, 'project': args[1], 'configured': configured}})
    created = bb_json(['thread', 'spawn', *args, '--title', TITLE, '--prompt-file', '-'],
                      stdin=text + new_thread_note(target), timeout=45)
    if not created.get('id'):
        raise WatchError('bb thread spawn returned no thread id')
    save_state(path, {**state, 'version': current, 'thread': created['id'], 'configured': configured,
                      'launch': {'thread': created['id'], 'args': args}})
    print(f'BB {saved} → {current}: {target} is archived or deleted, review requested in new {created["id"]}')


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--check', action='store_true')
    p.add_argument('--dry-run', action='store_true')
    p.add_argument('--version')
    a = p.parse_args()

    path = state_path()
    state = load_state(path)
    current = a.version or installed_version()
    saved = state.get('version')

    if a.check:
        print(json.dumps({'saved': saved, 'installed': current, 'state': str(path),
                          'changed': bool(saved) and saved != current,
                          'thread': review_thread(state), 'pending': state.get('pending')}, ensure_ascii=False))
        return 0
    if a.dry_run:
        if saved and saved != current:
            target = review_thread(state)
            usable = bool(target) and look_up(target)[0]
            print(f'To: {target if usable else "a new thread"}\n\n{message(saved, current)}')
        return 0
    state = settle(path, state)
    if not state.get('version'):
        save_state(path, {**state, 'version': current})
    elif state['version'] != current:
        deliver(path, state, current)
    else:
        remember_launch(path, state)
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (WatchError, OSError, ValueError) as error:
        print(f'bb update watch: {error}', file=sys.stderr)
        sys.exit(1)

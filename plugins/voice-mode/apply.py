#!/usr/bin/env python3
"""Reapply reviewed customizations while retaining the catalog installation."""
import argparse
import hashlib
import json
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]


def verify_fork(plugin):
    policy_file = HERE / 'fork.json'
    if not policy_file.exists():
        return False
    policy = json.loads(policy_file.read_text())
    prefix = 'git:' + policy['repository'] + '@'
    # Explicitly pinned test releases of the fork (e.g. 0.3.0-beta) carry the same edits.
    # An entry ending in '.*' (e.g. '0.3.0-beta.*') accepts that prerelease line:
    # 0.3.0-beta, 0.3.0-beta.2, 0.3.0-beta.3 ... pinned exactly from the fork.
    for pinned in policy.get('experimentalRanges', []):
        if plugin['source'] in (prefix + pinned, prefix + 'semver:' + pinned):
            return True
        if pinned.endswith('.*'):
            base = pinned[:-2]
            pattern = re.escape(base) + r'(\.\d+)?'
            for candidate in (plugin['source'][len(prefix):], plugin['source'][len(prefix + 'semver:'):]):
                if plugin['source'].startswith(prefix) and re.fullmatch(pattern, candidate) and candidate == plugin.get('version'):
                    return True
    if plugin['source'] not in (prefix + policy['range'], prefix + 'semver:' + policy['range']):
        return False
    # BB resolves signed-in source intent, compatible release tags and engines.
    # Keeper does not freeze or patch the fork's source files.
    version = re.fullmatch(r'(\d+)\.(\d+)\.(\d+)', plugin['version'])
    lower = re.fullmatch(r'\^(\d+)\.(\d+)\.(\d+)', policy['range'])
    if not version or not lower:
        return False
    current = tuple(map(int, version.groups()))
    minimum = tuple(map(int, lower.groups()))
    major, minor, patch = minimum
    upper = (major + 1, 0, 0) if major else ((0, minor + 1, 0) if minor else (0, 0, patch + 1))
    if not minimum <= current < upper:
        return False
    return True


def prepare(root, spec):
    if json.loads((root / 'package.json').read_text())['version'] != spec['version']:
        raise RuntimeError('Unsupported Voice Mode version; review changes.json before applying.')
    original, updated = {}, {}
    for name, states in spec['fileStates'].items():
        content = (root / name).read_bytes()
        digest = hashlib.sha256(content).hexdigest()
        if digest not in states:
            raise RuntimeError(f'{name}: unknown source revision; review before applying.')
        original[name] = content.decode()
        text = original[name]
        for edit in spec['changes'][states[digest]:]:
            if edit['file'] != name:
                continue
            # A deletion may be repeated to normalize an older patch revision
            # whose installer skipped empty replacements. File hashes above
            # still restrict this to explicitly reviewed source states.
            if not edit['after'] and edit['before'] not in text:
                continue
            if text.count(edit['before']) != 1:
                raise RuntimeError(f'{name}: source changed; refusing an ambiguous patch.')
            text = text.replace(edit['before'], edit['after'], 1)
        updated[name] = text
    return {name: text for name, text in updated.items() if text != original[name]}


def restore_speech_settings():
    saved = REPO / '.local/config/plugins/voice-mode.json'
    if saved.exists():
        data = json.loads(saved.read_text())
        for key in ('vadThreshold', 'silenceDurationMs', 'noiseReduction'):
            if key in data:
                subprocess.run(['bb', 'plugin', 'config', 'voice-mode', 'set', key,
                                json.dumps(data[key]) if not isinstance(data[key], str) else data[key]], check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true', help='Patch, build and reload the installed plugin')
    parser.add_argument('--check', action='store_true', help='Fail if the reviewed patch is not fully installed')
    args = parser.parse_args()
    inventory = json.loads(subprocess.check_output(['bb', 'plugin', 'list', '--json']))['plugins']
    plugin = next(p for p in inventory if p['id'] == 'voice-mode')
    if verify_fork(plugin):
        print('Voice Mode follows compatible fork releases through BB; no source patching.')
        return
    if not plugin['source'].startswith('git:https://github.com/steveafrost/bb-plugin-voice-mode.git@'):
        raise RuntimeError('Expected the original managed catalog installation.')
    root = Path(plugin['rootDir'])
    spec = json.loads((HERE / 'changes.json').read_text())
    changed = prepare(root, spec)
    print('Files needing changes:', ', '.join(changed) or 'none (already applied)', flush=True)
    if args.check:
        raise SystemExit(1 if changed else 0)
    if not args.apply:
        return
    if not changed:
        restore_speech_settings()
        return
    backup_root = REPO / '.local' / 'plugin-patches' / 'voice-mode'
    backup_root.mkdir(parents=True, exist_ok=True)
    backup = Path(tempfile.mkdtemp(prefix='backup-', dir=backup_root))
    for name in changed:
        destination = backup / name
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(root / name, destination)
    if (root / 'dist').exists():
        shutil.copytree(root / 'dist', backup / 'dist')
    try:
        for name, text in changed.items():
            (root / name).write_text(text)
        subprocess.run(['bb', 'plugin', 'build', str(root)], check=True)
        subprocess.run(['bb', 'plugin', 'reload', 'voice-mode'], check=True)
    except BaseException:
        for name in changed:
            shutil.copy2(backup / name, root / name)
        if (backup / 'dist').exists():
            shutil.copytree(backup / 'dist', root / 'dist', dirs_exist_ok=True)
        subprocess.run(['bb', 'plugin', 'reload', 'voice-mode'], check=False)
        raise
    restore_speech_settings()
    print('Applied; catalog source retained. Refresh snapshot with --settings-only.', flush=True)


if __name__ == '__main__':
    main()

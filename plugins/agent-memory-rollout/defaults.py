"""Inspect or pin the user-level settings for both CLI auto-memory features."""
import argparse
import copy
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import tomllib


def read_config(path):
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return None


def claude_config(text):
    settings = json.loads(text) if text else {}
    if not isinstance(settings, dict):
        raise ValueError('Claude settings must be a JSON object')
    configured = settings.get('autoMemoryEnabled', True)
    if type(configured) is not bool:
        raise ValueError('autoMemoryEnabled must be a boolean')
    if configured is False:
        return False, None
    settings['autoMemoryEnabled'] = False
    return True, json.dumps(settings, indent=2, ensure_ascii=False) + '\n'


CLAUSE = r"""(?:memories|"memories"|'memories')"""
FEATURES = r"""(?:features|"features"|'features')"""
FEATURE_TABLE = rf'(?m)^\s*\[\s*{FEATURES}\s*\][ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)'


def codex_config(text):
    original = tomllib.loads(text)
    features = original.get('features', {})
    if not isinstance(features, dict):
        raise ValueError('Codex features must be a TOML table')
    configured = features.get('memories')
    if 'memories' in features and type(configured) is not bool:
        raise ValueError('features.memories must be a boolean')
    if configured is False:
        return False, None
    newline = '\r\n' if '\r\n' in text else '\n'
    expected = copy.deepcopy(original)
    expected.setdefault('features', {})['memories'] = False
    candidates = []
    if configured is True:
        for match in re.finditer(rf'{CLAUSE}[ \t]*=[ \t]*(true)\b', text):
            candidates.append(text[:match.start(1)] + 'false' + text[match.end(1):])
    else:
        for match in re.finditer(FEATURE_TABLE, text):
            separator = '' if match.group().endswith('\n') else newline
            candidates.append(text[:match.end()] + separator + 'memories = false' + newline + text[match.end():])
        for match in re.finditer(rf'(?m)^[ \t]*{FEATURES}[ \t]*=[ \t]*\{{', text):
            rest = text[match.end():]
            delimiter = ' ' if rest.lstrip().startswith('}') else ','
            candidates.append(text[:match.end()] + ' memories = false' + delimiter + rest)
        candidates.append('features.memories = false' + newline + text)
    valid = set()
    for candidate in candidates:
        try:
            if tomllib.loads(candidate) == expected:
                valid.add(candidate)
        except tomllib.TOMLDecodeError:
            continue
    if len(valid) != 1:
        raise ValueError('Codex TOML edit supports only an unambiguous features.memories change')
    return configured, valid.pop()


def replace_config(path, original, replacement):
    if read_config(path) != original:
        raise ValueError(f'Config changed since it was read: {path}')
    path.parent.mkdir(parents=True, exist_ok=True)
    mode = stat.S_IMODE(path.stat().st_mode) if original is not None else 0o600
    if original is not None:
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=path.name + '.memory-backup-', delete=False) as backup:
            backup.write(original)
            backup.flush()
            os.fsync(backup.fileno())
        print(f'Backup: {backup.name}')
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix='.agent-memory-')
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(replacement.encode('utf-8'))
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, mode)
        if read_config(path) != original:
            raise ValueError(f'Config changed during update: {path}')
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)
    print(f'Updated: {path}')


def entries(directory):
    try:
        return tuple(directory.iterdir())
    except FileNotFoundError:
        return ()


def nonempty(directory):
    return any(not item.is_symlink() and (nonempty(item) if item.is_dir() else item.stat().st_size > 0)
               for item in entries(directory))


def show_memory(claude_home, codex_home):
    projects = entries(claude_home / 'projects')
    folders = [project / 'memory' for project in projects if not project.is_symlink() and project.is_dir()]
    folders.append(codex_home / 'memories')
    claude_override = os.environ.get('CLAUDE_CODE_AUTO_MEMORY_PATH')
    if claude_override:
        folders.append(Path(claude_override).expanduser())
    found = sorted({folder for folder in folders if nonempty(folder)})
    print(f'Nonempty memory folders: {len(found)}')
    for folder in found:
        print(f'  {folder}')


def verify_codex():
    with tempfile.TemporaryDirectory(prefix='agent-memory-verify-') as workspace:
        result = subprocess.run(['codex', 'features', 'list'], cwd=workspace, capture_output=True,
                                text=True, timeout=30, check=False)
    rows = [line.split() for line in result.stdout.splitlines() if line.split()[:1] == ['memories']]
    if result.returncode or len(rows) != 1 or rows[0][-1] not in {'true', 'false'}:
        raise ValueError('could not verify Codex memories with codex features list')
    print(f'Codex CLI effective memories: {rows[0][-1]}')
    return rows[0][-1] == 'false'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument('--check', action='store_true')
    action.add_argument('--apply', action='store_true')
    parser.add_argument('--verify', action='store_true', help='also query the effective Codex CLI feature')
    args = parser.parse_args()
    claude_home = Path(os.environ.get('CLAUDE_CONFIG_DIR') or Path.home() / '.claude').expanduser()
    codex_home = Path(os.environ.get('CODEX_HOME') or Path.home() / '.codex').expanduser()
    claude_path = (claude_home / 'settings.json').resolve()
    codex_path = (codex_home / 'config.toml').resolve()
    env_disabled = os.environ.get('CLAUDE_CODE_DISABLE_AUTO_MEMORY', '').lower() in {'1', 'true', 'yes', 'on'}
    print(f'User home: {Path.home()}')
    try:
        claude_original = read_config(claude_path)
        codex_original = read_config(codex_path)
        claude, claude_replacement = claude_config(claude_original.decode('utf-8') if claude_original is not None else '')
        codex, codex_replacement = codex_config(codex_original.decode('utf-8') if codex_original is not None else '')
        if args.apply:
            for path, original, replacement in ((claude_path, claude_original, claude_replacement),
                                                (codex_path, codex_original, codex_replacement)):
                if replacement is not None:
                    replace_config(path, original, replacement)
            claude, _ = claude_config(claude_path.read_text(encoding='utf-8'))
            codex, _ = codex_config(codex_path.read_text(encoding='utf-8'))
        claude_state = 'enabled in user settings' if claude else 'disabled explicitly'
        if env_disabled:
            claude_state += '; disabled by environment'
        print(f'Claude: {claude_state} ({claude_path})')
        states = {None: 'CLI default (not pinned)', True: 'enabled explicitly', False: 'disabled explicitly'}
        print(f'Codex: {states[codex]} ({codex_path})')
        show_memory(claude_home, codex_home)
        verified = verify_codex() if args.verify else True
        return 0 if not claude and codex is False and verified else 1
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f'Agent memory: {error}', file=sys.stderr)
        return 2


if __name__ == '__main__':
    sys.exit(main())

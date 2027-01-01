#!/usr/bin/env python3
"""Patch or restore the three static representations of the BB Queue panel."""

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import shutil
import subprocess
import sys
import tempfile
import urllib.request


ROOT = Path(__file__).resolve().parents[1]
PATCH_ID = "core-queue-collapsed"
NODE_COMPRESS = r"""
const fs = require('node:fs');
const zlib = require('node:zlib');
const [kind, level] = process.argv.slice(1);
const input = fs.readFileSync(0);
const bytes = kind === 'gzip'
    ? zlib.gzipSync(input, { level: Number(level) })
    : zlib.brotliCompressSync(input, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: Number(level) },
      });
process.stdout.write(bytes);
"""


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def hashes(files):
    return {name: sha256(data) for name, data in files.items()}


def load_files(folder, names):
    files = {}
    for name in names:
        try:
            files[name] = (folder / name).read_bytes()
        except FileNotFoundError:
            continue
    return files


def patched_files(patch, original, asset):
    anchor = patch["anchor"].encode()
    if original[asset].count(anchor) != 1:
        raise ValueError("the Queue hook anchor must occur exactly once")
    updated = original[asset].replace(anchor, patch["replacement"].encode(), 1)
    output = {asset: updated}
    for suffix, kind, level in (
        (".gz", "gzip", patch["gzipLevel"]),
        (".br", "brotli", patch["brotliQuality"]),
    ):
        output[asset + suffix] = subprocess.run(
            ["node", "-e", NODE_COMPRESS, kind, str(level)],
            input=updated, stdout=subprocess.PIPE, check=True,
        ).stdout
    return output


def replace_file(path, data, mode):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as staged:
        try:
            staged.write(data)
            staged.flush()
            os.fchmod(staged.fileno(), mode)
            os.fsync(staged.fileno())
            os.replace(staged.name, path)
        finally:
            Path(staged.name).unlink(missing_ok=True)


def install(folder, names, previous, desired):
    # Publish both negotiated representations before switching the plain asset.
    order = list(reversed(names))
    modes = {name: stat.S_IMODE((folder / name).stat().st_mode) for name in previous}
    default_mode = modes[names[0]]
    changed = []

    def write(name, files):
        path = folder / name
        if name in files:
            replace_file(path, files[name], modes.get(name, default_mode))
        else:
            path.unlink()

    try:
        for name in order:
            if previous.get(name) != desired.get(name):
                write(name, desired)
                changed.append(name)
        if load_files(folder, names) != desired:
            raise OSError("the installed files do not match the requested state")
    except OSError:
        for name in reversed(changed):
            write(name, previous)
        raise


def running_version(app_root):
    if app_root is not None:
        package = json.loads((app_root / "package.json").read_text())
        if package.get("name") != "bb-app" or not package.get("version"):
            raise ValueError("the supplied directory is not a bb-app release")
        return package["version"], None
    configured_cli = os.environ.get("BB_CLI")
    cli = configured_cli if configured_cli and shutil.which(configured_cli) else "bb"
    info = json.loads(subprocess.check_output([cli, "settings", "version"], timeout=15))
    return info.get("currentVersion", ""), cli


def active_release(app_root, version, cli):
    if app_root is not None:
        return app_root, None
    data_dir = os.environ.get("BB_DATA_DIR")
    if not data_dir:
        status = subprocess.check_output([cli, "status"], text=True, timeout=15)
        data_dir = next((line[10:].strip() for line in status.splitlines()
                         if line.startswith("Data dir: ")), "")
    if not data_dir:
        raise ValueError("cannot locate the running BB data directory")
    root = Path(data_dir) / "app-versions" / version / "node_modules" / "bb-app"
    package = json.loads((root / "package.json").read_text())
    if package.get("name") != "bb-app" or package.get("version") != version:
        raise ValueError(f"the local npm release does not match running BB {version}")
    return root, Path(data_dir)


def find_asset(folder, patch):
    anchor = patch["anchor"].encode()
    replacement = patch["replacement"].encode()
    count = 0
    asset = None
    state = None
    for candidate in sorted(folder.glob("*.js")):
        if candidate.is_symlink() or not candidate.is_file():
            continue
        data = candidate.read_bytes()
        original = data.count(anchor)
        patched = data.count(replacement)
        if original or patched:
            asset = candidate
            state = "patched" if patched else "original"
            count += original + patched
    if count != 1:
        raise ValueError(f"expected exactly one Queue hook anchor in dist/assets, found {count}")
    return asset, state


def verify_served(asset, source):
    server = os.environ.get("BB_SERVER_URL")
    if not server:
        raise ValueError("set BB_SERVER_URL to the running server's loopback URL")
    request = urllib.request.Request(
        f"{server.rstrip('/')}/assets/{asset.name}",
        headers={"Accept-Encoding": "identity", "Cache-Control": "no-cache"},
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        if response.read(len(source) + 1) != source:
            raise ValueError("the running BB server is serving a different asset")


def verified_backup(backup, names, expected):
    originals = load_files(backup, names)
    if hashes(originals) != expected:
        raise ValueError("backup SHA-256 mismatch")
    return originals


def patch_release(args, patch, version, root):
    folder = root / Path(patch["file"]).parent
    known = version == patch["bbVersion"]
    asset, state = find_asset(folder, patch)
    names = [asset.name + suffix for suffix in ("", ".gz", ".br")]
    if any((folder / name).is_symlink() for name in names):
        raise ValueError("refusing a symlink among the Queue assets")
    files = load_files(folder, names)
    current = hashes(files)
    anchor = patch["anchor"].encode()
    replacement = patch["replacement"].encode()
    original_js = files[asset.name]
    if state == "patched":
        original_js = original_js.replace(replacement, anchor, 1)
    original_digest = sha256(original_js)
    backup = args.backup_root / version / original_digest
    receipt = backup / f"{asset.name}.json"

    if known:
        expected = patch["originalSha256"]
        target = patch["patchedSha256"]
    elif state == "patched":
        record = json.loads(receipt.read_text())
        expected, target = record["original"], record["patched"]
        if expected[asset.name] != original_digest:
            raise ValueError("backup does not match the pre-patch Queue hook")
    else:
        expected, target = current, None

    if current != (expected if state == "original" else target):
        raise ValueError(f"asset SHA-256 mismatch for {asset.name}")
    if args.app_root is None:
        verify_served(asset, files[asset.name])

    changed = False
    if args.apply and state == "original":
        result = patched_files(patch, files, asset.name)
        patched_hashes = hashes(result)
        if target is not None and target != patched_hashes:
            raise ValueError("generated assets differ from the patch SHA-256 (check Node/zlib)")
        backup.mkdir(parents=True, exist_ok=True)
        for name, data in files.items():
            dest = backup / name
            if not dest.exists():
                replace_file(dest, data, 0o600)
        verified_backup(backup, names, expected)
        if not known:
            record = json.dumps({"original": expected, "patched": patched_hashes}, indent=2)
            replace_file(receipt, record.encode(), 0o600)
        install(folder, names, files, result)
        state, current, changed = "patched", patched_hashes, True
    elif args.revert and state == "patched":
        originals = verified_backup(backup, names, expected)
        install(folder, names, files, originals)
        state, current, changed = "original", expected, True

    return {"state": state, "version": version, "asset": asset.name,
            "changed": changed, "sha256": current}


def applicable(version, patch):
    """Exit code 0 when a kit update should patch this BB: Plugin Keeper is chosen and BB is not older."""
    number = lambda text: tuple(map(int, re.match(r"(\d+)\.(\d+)\.(\d+)", text).groups()))
    if number(version) < number(patch["bbVersion"]):
        print(f"BB {version} is older than {patch['bbVersion']}: update BB first")
        return 1
    chosen = subprocess.run([sys.executable, str(ROOT / "scripts/updates.py"), "require-plugin", "voice-mode-keeper"],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0
    print("applicable" if chosen else "Plugin Keeper is not installed here")
    return 0 if chosen else 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_mutually_exclusive_group(required=True)
    for action in ("check", "apply", "revert", "applicable"):
        actions.add_argument(f"--{action}", action="store_true")
    parser.add_argument("--json", action="store_true", help="emit one machine-readable status record")
    parser.add_argument("--app-root", type=Path, help="work on an isolated bb-app release directory")
    parser.add_argument("--backup-root", type=Path, default=None, help="override the backup directory")
    args = parser.parse_args()
    version = ""
    try:
        version, cli = running_version(args.app_root)
        if not re.fullmatch(r"\d+\.\d+\.\d+(?:[-+][\w.-]+)?", version):
            raise ValueError(f"invalid bb-app version {version!r}")
        patch = json.loads((ROOT / "patches" / PATCH_ID / "patch.json").read_text())
        if args.applicable:
            return applicable(version, patch)
        root, data_dir = active_release(args.app_root, version, cli)
        if args.backup_root is None:
            base = (data_dir if data_dir and version != patch["bbVersion"] else ROOT / ".local")
            args.backup_root = base / "plugin-patches" / PATCH_ID
        fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(fd, fcntl.LOCK_SH if args.check else fcntl.LOCK_EX)
            outcome = patch_release(args, patch, version, root)
        finally:
            os.close(fd)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        if not args.json:
            parser.exit(1, f"core Queue patch: {error}\n")
        print(json.dumps({"state": "attention", "version": version, "message": str(error)}))
        return 1
    if args.json:
        print(json.dumps(outcome))
    else:
        print(f"{outcome['state']} | bb-app {version} | {root}")
        for name, digest in outcome["sha256"].items():
            print(f"{digest}  {name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

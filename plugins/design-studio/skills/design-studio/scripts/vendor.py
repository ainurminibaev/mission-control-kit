#!/usr/bin/env python3
"""Vendor pinned third-party design skills into vendor/<name>/.

  --check   verify vendor/ matches vendor.lock.json (commit + content hash); exit 1 on drift
  --apply   (re)build vendor/ from the pinned commits (needs git + network)
  --list    print name, commit, file count
  --hydrate NAME  full pinned upstream copy (with images/media) in a cache dir;
                  prints the skill folder to use instead of vendor/NAME

Only the lock file decides what is vendored. Nothing is updated on its own:
bumping a commit is a new plugin version with a CHANGELOG entry.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent  # the skill folder (skills/design-studio)
LOCK = ROOT / "vendor.lock.json"
VENDOR = ROOT / "vendor"
MANIFEST = VENDOR / "MANIFEST.json"
ALWAYS_SKIP_DIRS = {".git", ".github", "node_modules", "__pycache__"}
# Codex discovers SKILL.md at any depth under a skill folder, so vendored copies
# are stored as SKILL.upstream.md and never register as separate skills.
UPSTREAM_NAME = "SKILL.upstream.md"


def load_lock() -> dict:
    return json.loads(LOCK.read_text(encoding="utf-8"))


def tree_hash(folder: Path) -> tuple[str, int]:
    h = hashlib.sha256()
    count = 0
    for f in sorted(p for p in folder.rglob("*") if p.is_file()):
        rel = f.relative_to(folder).as_posix()
        # runtime leftovers (python bytecode) are not part of the pinned copy
        if rel == ".vendor.json" or "__pycache__" in rel.split("/") or rel.endswith(".pyc"):
            continue
        h.update(rel.encode() + b"\0")
        h.update(hashlib.sha256(f.read_bytes()).digest())
        count += 1
    return h.hexdigest(), count


def wanted(rel: str, size: int, entry: dict, lock: dict) -> bool:
    parts = rel.split("/")
    if any(p in ALWAYS_SKIP_DIRS for p in parts[:-1]):
        return False
    for prefix in entry.get("exclude", []):
        if rel.startswith(prefix):
            return False
    ext = Path(rel).suffix.lower()
    if ext in lock["excludeExtensions"] and ext not in entry.get("keepExtensions", []):
        return False
    return size <= lock["maxFileBytes"]


def fetch(repo: str, commit: str, cache: Path) -> Path:
    dest = cache / hashlib.sha1(repo.encode()).hexdigest()[:12]
    if not dest.exists():
        subprocess.run(["git", "init", "-q", str(dest)], check=True)
        subprocess.run(["git", "-C", str(dest), "remote", "add", "origin", repo], check=True)
    subprocess.run(["git", "-C", str(dest), "fetch", "-q", "--depth", "1", "origin", commit], check=True)
    subprocess.run(["git", "-C", str(dest), "checkout", "-q", "--force", commit], check=True)
    return dest


def apply(lock: dict) -> None:
    manifest = {"skills": {}}
    with tempfile.TemporaryDirectory(prefix="design-studio-vendor-") as tmp:
        cache = Path(tmp)
        stage = cache / "_stage"
        stage.mkdir()
        for entry in lock["skills"]:
            src_repo = fetch(entry["repo"], entry["commit"], cache)
            src = src_repo / entry["path"] if entry["path"] else src_repo
            out = stage / entry["name"]
            out.mkdir()
            omitted = 0
            for f in sorted(p for p in src.rglob("*") if p.is_file() and not p.is_symlink()):
                rel = f.relative_to(src).as_posix()
                if not wanted(rel, f.stat().st_size, entry, lock):
                    omitted += 1
                    continue
                target = out / rel
                if target.name == "SKILL.md":
                    target = target.with_name(UPSTREAM_NAME)
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(f, target)
            lic = entry.get("licenseFile")
            if lic and not (out / Path(lic).name).exists():
                shutil.copy2(src_repo / lic, out / Path(lic).name)
            digest, count = tree_hash(out)
            info = {k: entry[k] for k in ("repo", "commit", "path", "license")}
            info.update({"sha256": digest, "files": count, "omittedFiles": omitted})
            (out / ".vendor.json").write_text(json.dumps(info, indent=2) + "\n", encoding="utf-8")
            manifest["skills"][entry["name"]] = info
            print(f"{entry['name']:22} {entry['commit'][:12]} files={count} omitted={omitted}")
        for child in VENDOR.iterdir() if VENDOR.exists() else []:
            shutil.rmtree(child) if child.is_dir() else child.unlink()
        VENDOR.mkdir(exist_ok=True)
        for child in stage.iterdir():
            shutil.move(str(child), VENDOR / child.name)
    MANIFEST.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def check(lock: dict) -> int:
    problems = []
    manifest = json.loads(MANIFEST.read_text()) if MANIFEST.exists() else {"skills": {}}
    names = {e["name"] for e in lock["skills"]}
    for entry in lock["skills"]:
        folder = VENDOR / entry["name"]
        info = manifest["skills"].get(entry["name"])
        if not folder.is_dir() or not info:
            problems.append(f"{entry['name']}: missing, run --apply")
            continue
        if info["commit"] != entry["commit"]:
            problems.append(f"{entry['name']}: vendored {info['commit'][:12]}, lock wants {entry['commit'][:12]}")
        digest, _ = tree_hash(folder)
        if digest != info["sha256"]:
            problems.append(f"{entry['name']}: content differs from pinned copy (edited by hand?)")
    for extra in set(manifest["skills"]) - names:
        problems.append(f"{extra}: vendored but not in lock")
    for p in problems:
        print("DRIFT", p)
    if not problems:
        print(f"ok: {len(names)} pinned skills match vendor.lock.json")
    return 1 if problems else 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--check", action="store_true")
    g.add_argument("--apply", action="store_true")
    g.add_argument("--list", action="store_true")
    g.add_argument("--hydrate", metavar="NAME")
    a = ap.parse_args()
    lock = load_lock()
    if a.hydrate:
        entry = next((e for e in lock["skills"] if e["name"] == a.hydrate), None)
        if not entry:
            print(f"unknown skill {a.hydrate}", file=sys.stderr)
            return 2
        cache = Path.home() / ".cache" / "design-studio" / entry["commit"][:12]
        cache.mkdir(parents=True, exist_ok=True)
        repo = fetch(entry["repo"], entry["commit"], cache)
        print(repo / entry["path"] if entry["path"] else repo)
        return 0
    if a.apply:
        apply(lock)
        return check(lock)
    if a.list:
        for e in lock["skills"]:
            print(f"{e['name']:22} {e['commit'][:12]} {e['repo']}")
        return 0
    return check(lock)


if __name__ == "__main__":
    sys.exit(main())

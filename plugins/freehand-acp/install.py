#!/usr/bin/env python3
"""Install and verify Freehand (pinned commit with ACP) and freehand-acp-shim.

Usage:
  python3 plugins/freehand-acp/install.py --check [--json]
  python3 plugins/freehand-acp/install.py --apply [--register-codex] [--register-gemini]

Перейти на PyPI (`freehand-ai`), когда выйдет релиз с поддержкой `freehand acp`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from typing import Any

HERE = Path(__file__).resolve().parent
SHIM_SRC = HERE / "freehand_acp_shim.py"

# Keep in sync with freehand_acp_shim.PINNED_FREEHAND_SHA
PINNED_FREEHAND_SHA = "c6dbc2f34c87cfe62bab71ac62a9408dffc6135e"
FREEHAND_REPO_URL = f"git+https://github.com/microsoft/FreeHand@{PINNED_FREEHAND_SHA}"
FREEHAND_PYTHON = "3.12"

sys.path.insert(0, str(HERE))
import freehand_acp_shim as shim_mod  # noqa: E402


def sha256_file(path: Path) -> str | None:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return None


def find_uv() -> str | None:
    for candidate in (
        shutil.which("uv"),
        str(Path.home() / ".local" / "bin" / "uv"),
        str(Path.home() / ".cargo" / "bin" / "uv"),
    ):
        if candidate and Path(candidate).is_file() and os.access(candidate, os.X_OK):
            return candidate
    return None


def ensure_uv() -> str:
    uv = find_uv()
    if uv:
        return uv
    res = subprocess.run(
        ["sh", "-c", "curl -LsSf https://astral.sh/uv/install.sh | sh"],
        capture_output=True,
        text=True,
        check=False,
    )
    if res.returncode != 0:
        raise RuntimeError(f"Failed to install uv: {(res.stderr or res.stdout).strip()}")
    uv = find_uv()
    if not uv:
        raise RuntimeError("uv installer succeeded, but uv binary was not found in PATH or ~/.local/bin")
    return uv


def install_freehand(uv_bin: str) -> None:
    cmd = [uv_bin, "tool", "install", "--force", "--python", FREEHAND_PYTHON, FREEHAND_REPO_URL]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0:
        raise RuntimeError(f"uv tool install failed: {(res.stderr or res.stdout).strip()}")


def install_shim(bin_dir: Path) -> Path:
    bin_dir.mkdir(parents=True, exist_ok=True)
    dst = bin_dir / "freehand-acp-shim"
    content = SHIM_SRC.read_bytes()
    fd, tmp_name = tempfile.mkstemp(prefix=".freehand-acp-shim.", suffix=".tmp", dir=str(bin_dir))
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp_name, 0o755)
        os.replace(tmp_name, dst)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return dst


def check_state(bin_dir: Path) -> tuple[bool, dict[str, Any]]:
    fh_ok, fh_info = shim_mod.run_check(shim_mod.resolve_freehand_bin(), PINNED_FREEHAND_SHA)
    dst = bin_dir / "freehand-acp-shim"
    src_hash = sha256_file(SHIM_SRC)
    dst_hash = sha256_file(dst)
    dst_exec = dst.is_file() and os.access(dst, os.X_OK)
    shim_ok = bool(dst_exec and src_hash and dst_hash == src_hash)

    info: dict[str, Any] = {
        "ok": bool(fh_ok and shim_ok),
        "pinnedSha": PINNED_FREEHAND_SHA,
        "freehand": fh_info,
        "shim": {
            "source": str(SHIM_SRC),
            "target": str(dst),
            "exists": dst.is_file(),
            "executable": dst_exec,
            "upToDate": bool(src_hash and dst_hash == src_hash),
            "ok": shim_ok,
        },
        "uv": find_uv(),
    }
    return info["ok"], info


def _agent_entry(family: str) -> dict[str, Any]:
    if family == "codex":
        return {
            "id": "freehand-codex",
            "displayName": "Freehand Codex",
            "command": "freehand-acp-shim",
            "args": ["--family", "codex"],
        }
    if family == "gemini":
        return {
            "id": "freehand-gemini",
            "displayName": "Freehand Gemini",
            "command": "freehand-acp-shim",
            "args": [
                "--family",
                "gemini",
                "--api-base",
                "http://127.0.0.1:8317/v1",
                "--api-key-env",
                "CLIPROXYAPI_API_KEY",
                "--api-key-file",
                "/etc/cliproxyapi/client.key",
            ],
        }
    raise ValueError(f"Unsupported family: {family}")


def register_custom_agent(family: str) -> tuple[list[str], list[str]]:
    res = subprocess.run(
        ["bb", "plugin", "config", "provider-acp", "--json"],
        capture_output=True,
        text=True,
        check=False,
    )
    if res.returncode != 0:
        raise RuntimeError(f"Failed to read provider-acp config: {(res.stderr or res.stdout).strip()}")
    payload = json.loads(res.stdout)
    raw = (payload.get("values") or {}).get("customAgents") or "[]"
    agents = json.loads(raw)
    if not isinstance(agents, list):
        raise RuntimeError("provider-acp customAgents is not a JSON array")

    before_ids = [str(a.get("id")) for a in agents if isinstance(a, dict)]
    entry = _agent_entry(family)
    updated = False
    new_agents: list[dict[str, Any]] = []
    for item in agents:
        if isinstance(item, dict) and item.get("id") == entry["id"]:
            new_agents.append(entry)
            updated = True
        else:
            new_agents.append(item)
    if not updated:
        new_agents.append(entry)

    set_res = subprocess.run(
        ["bb", "plugin", "config", "provider-acp", "set", "customAgents", json.dumps(new_agents, ensure_ascii=False)],
        capture_output=True,
        text=True,
        check=False,
    )
    if set_res.returncode != 0:
        raise RuntimeError(f"Failed to update provider-acp customAgents: {(set_res.stderr or set_res.stdout).strip()}")
    after_ids = [str(a.get("id")) for a in new_agents if isinstance(a, dict)]
    return before_ids, after_ids


def print_report(info: dict[str, Any], as_json: bool) -> None:
    if as_json:
        print(json.dumps(info, indent=2, ensure_ascii=False))
        return
    status = "OK" if info["ok"] else "NEEDS_APPLY"
    fh = info["freehand"]
    sh = info["shim"]
    print(f"freehand-acp install check: {status}")
    print(f"  pinned SHA: {info['pinnedSha']}")
    print(f"  freehand:   {fh.get('freehandBin')} ({fh.get('freehandVersion') or 'missing'})")
    print(f"    installed SHA: {fh.get('installedSha') or 'unknown'} (match={'yes' if fh.get('shaMatches') else 'no'})")
    print(f"    acp support:   {'yes' if fh.get('hasAcp') else 'no'}")
    print(f"  shim:       {sh['target']} (executable={'yes' if sh['executable'] else 'no'}, upToDate={'yes' if sh['upToDate'] else 'no'})")
    if fh.get("error"):
        print(f"  freehand error: {fh['error']}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Check or install Freehand + freehand-acp-shim")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", action="store_true", help="Check installation state")
    mode.add_argument("--apply", action="store_true", help="Install/update Freehand and freehand-acp-shim")
    parser.add_argument("--bin-dir", default=str(Path.home() / ".local" / "bin"), help="Target bin directory for shim")
    parser.add_argument("--register-codex", action="store_true", help="Register freehand-codex in BB provider-acp")
    parser.add_argument("--register-gemini", action="store_true", help="Register freehand-gemini in BB provider-acp")
    parser.add_argument("--json", action="store_true", help="Print JSON output")
    args = parser.parse_args(argv)

    bin_dir = Path(args.bin_dir).expanduser()

    if args.check:
        ok, info = check_state(bin_dir)
        print_report(info, args.json)
        return 0 if ok else 1

    ok, info = check_state(bin_dir)
    if not info["freehand"].get("ok"):
        uv_bin = ensure_uv()
        install_freehand(uv_bin)
    if not info["shim"].get("ok"):
        install_shim(bin_dir)

    if args.register_codex:
        before, after = register_custom_agent("codex")
        if not args.json:
            print(f"Registered freehand-codex: {before} -> {after}")
    if args.register_gemini:
        before, after = register_custom_agent("gemini")
        if not args.json:
            print(f"Registered freehand-gemini: {before} -> {after}")

    ok, final_info = check_state(bin_dir)
    print_report(final_info, args.json)
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())

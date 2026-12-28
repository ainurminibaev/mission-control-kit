#!/usr/bin/env python3
"""Install and verify Freehand (pinned commit with ACP), freehand-acp-shim,
freehand-web, machine-local proxy env (agent.env), ~/.freehand/config.json
(context-mode MCP), ~/.freehand/AGENTS.md, and ~/.freehand/skills/.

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
import stat
import subprocess
import sys
import tempfile
from typing import Any

HERE = Path(__file__).resolve().parent
SHIM_SRC = HERE / "freehand_acp_shim.py"
WEB_SRC = HERE / "freehand_web.py"
AGENTS_SRC = HERE / "assets" / "AGENTS.md"
BUNDLED_SKILLS_DIR = HERE / "skills"
MANAGED_MARKER = "<!-- Managed by bb-config/plugins/freehand-acp/install.py."
DEFAULT_BASH_TIMEOUT_S = 180
LOCAL_SKILL_LINKS = ("telegram-cli", "security-audit")

# Keep in sync with freehand_acp_shim.PINNED_FREEHAND_SHA and PINNED_VERSION in
# plugins/freehand-icons/pin.ts; then run `npm run embed` there.
PINNED_FREEHAND_SHA = "51617ce7b2dd50bf6e340a920ecb166b28b30683"
FREEHAND_REPO_URL = f"git+https://github.com/microsoft/FreeHand@{PINNED_FREEHAND_SHA}"
FREEHAND_PYTHON = "3.12"
PROXY_ENV_KEYS = (
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
)
PROXY_ENV_KEY_SET = frozenset(PROXY_ENV_KEYS)

sys.path.insert(0, str(HERE))
import freehand_acp_shim as shim_mod  # noqa: E402


def sha256_file(path: Path) -> str | None:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return None


def _atomic_write_bytes(dst: Path, content: bytes, mode: int) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{dst.name}.", suffix=".tmp", dir=str(dst.parent))
    try:
        os.chmod(tmp_name, mode)
        with os.fdopen(fd, "wb") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp_name, mode)
        os.replace(tmp_name, dst)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def find_uv() -> str | None:
    for candidate in (
        shutil.which("uv"),
        str(Path.home() / ".local" / "bin" / "uv"),
        str(Path.home() / ".cargo" / "bin" / "uv"),
        str(Path.home() / ".local" / "share" / "freehand-acp-uv" / "bin" / "uv"),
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


def install_executable(src: Path, dst: Path) -> Path:
    _atomic_write_bytes(dst, src.read_bytes(), 0o755)
    return dst


def install_shim(bin_dir: Path) -> Path:
    return install_executable(SHIM_SRC, bin_dir / "freehand-acp-shim")


def install_web_cli(bin_dir: Path) -> Path:
    return install_executable(WEB_SRC, bin_dir / "freehand-web")


def extract_proxy_env(codex_env_path: Path) -> dict[str, str]:
    """Read only proxy-related variables from ~/.codex/.env (missing file -> {})."""
    raw = shim_mod.load_env_file(codex_env_path)
    return {k: v for k, v in raw.items() if k in PROXY_ENV_KEY_SET and v}


def _format_env_value(val: str) -> str:
    if any(ch in val for ch in (" ", "\t", "#", '"', "'", "$", "`")):
        escaped = val.replace("\\", "\\\\").replace('"', '\\"')
        return f'"{escaped}"'
    return val


def check_agent_env(codex_env_path: Path, agent_env_path: Path) -> dict[str, Any]:
    codex_proxies = extract_proxy_env(codex_env_path)
    exists = agent_env_path.is_file()
    mode_str: str | None = None
    mode_ok = True
    agent_vars: dict[str, str] = {}
    if exists:
        st_mode = stat.S_IMODE(agent_env_path.stat().st_mode)
        mode_str = f"{st_mode:04o}"
        mode_ok = st_mode == 0o600
        agent_vars = shim_mod.load_env_file(agent_env_path)
    missing_keys = [k for k in codex_proxies if agent_vars.get(k) != codex_proxies[k]]
    if codex_proxies:
        ok = bool(exists and mode_ok and not missing_keys)
    else:
        ok = bool((not exists) or mode_ok)
    return {
        "path": str(agent_env_path),
        "exists": exists,
        "mode": mode_str,
        "modeOk": mode_ok,
        "keys": sorted(agent_vars.keys()),
        "codexEnvHasProxy": bool(codex_proxies),
        "codexProxyKeys": sorted(codex_proxies.keys()),
        "missingOrOutdatedKeys": sorted(missing_keys),
        "ok": ok,
    }


def sync_agent_env(codex_env_path: Path, agent_env_path: Path) -> dict[str, Any]:
    codex_proxies = extract_proxy_env(codex_env_path)
    if not codex_proxies:
        if agent_env_path.is_file():
            st_mode = stat.S_IMODE(agent_env_path.stat().st_mode)
            if st_mode != 0o600:
                os.chmod(agent_env_path, 0o600)
        return check_agent_env(codex_env_path, agent_env_path)

    existing = shim_mod.load_env_file(agent_env_path) if agent_env_path.is_file() else {}
    merged = dict(existing)
    merged.update(codex_proxies)

    lines = [
        "# Machine-local environment for freehand-acp-shim (0600, never committed).",
    ]
    ordered_keys = [k for k in PROXY_ENV_KEYS if k in merged] + sorted(
        k for k in merged if k not in PROXY_ENV_KEY_SET
    )
    for k in ordered_keys:
        lines.append(f"{k}={_format_env_value(merged[k])}")
    content = ("\n".join(lines) + "\n").encode("utf-8")
    _atomic_write_bytes(agent_env_path, content, 0o600)
    return check_agent_env(codex_env_path, agent_env_path)


def discover_context_mode(home_dir: Path | None = None) -> tuple[str | None, str | None]:
    """Locate (node_bin, context_mode_server_mjs) on the current machine."""
    home = home_dir or Path.home()
    node_candidates = [
        shutil.which("node"),
        str(home / ".local" / "node" / "bin" / "node"),
        str(home / ".local" / "bin" / "node"),
        "/usr/bin/node",
        "/usr/local/bin/node",
        "/opt/homebrew/bin/node",
    ]
    node_bin = next((c for c in node_candidates if c and Path(c).is_file() and os.access(c, os.X_OK)), None)

    server_candidates: list[Path] = []
    cm_bin = shutil.which("context-mode")
    if cm_bin:
        try:
            real_bin = Path(cm_bin).resolve()
            server_candidates.append(real_bin.parent / "server.mjs")
            server_candidates.append(real_bin.parent.parent / "server.mjs")
            server_candidates.append(real_bin.parent.parent / "lib" / "node_modules" / "context-mode" / "server.mjs")
        except OSError:
            pass
    server_candidates.extend([
        Path("/usr/lib/node_modules/context-mode/server.mjs"),
        Path("/usr/local/lib/node_modules/context-mode/server.mjs"),
        home / ".local" / "node" / "lib" / "node_modules" / "context-mode" / "server.mjs",
        Path("/opt/homebrew/lib/node_modules/context-mode/server.mjs"),
    ])
    server_mjs = next((str(p) for p in server_candidates if p.is_file()), None)
    return node_bin, server_mjs


def desired_context_mode_spec(home_dir: Path | None = None) -> dict[str, Any] | None:
    home = home_dir or Path.home()
    node_bin, server_mjs = discover_context_mode(home)
    if not node_bin or not server_mjs:
        return None
    return {
        "command": node_bin,
        "args": [server_mjs, "--agent", "gemini"],
        "persistent": True,
        "env": {"HOME": str(home)},
    }


def check_freehand_config(config_path: Path, home_dir: Path | None = None) -> dict[str, Any]:
    desired_cm = desired_context_mode_spec(home_dir)
    exists = config_path.is_file()
    data: dict[str, Any] = {}
    parse_error: str | None = None
    if exists:
        try:
            raw = json.loads(config_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                data = raw
            else:
                parse_error = "config.json root is not a JSON object"
        except (OSError, json.JSONDecodeError) as exc:
            parse_error = str(exc)

    timeout_ok = isinstance(data.get("bash_timeout_s"), (int, float)) and data["bash_timeout_s"] >= DEFAULT_BASH_TIMEOUT_S
    mcp_servers = data.get("mcp_servers") if isinstance(data.get("mcp_servers"), dict) else {}
    cm_configured = mcp_servers.get("context-mode")
    if desired_cm is not None:
        cm_ok = cm_configured == desired_cm
    else:
        cm_ok = True

    ok = bool(exists and not parse_error and timeout_ok and cm_ok)
    return {
        "path": str(config_path),
        "exists": exists,
        "parseError": parse_error,
        "bashTimeoutOk": timeout_ok,
        "contextModeAvailable": desired_cm is not None,
        "contextModeOk": cm_ok,
        "ok": ok,
    }


def sync_freehand_config(config_path: Path, home_dir: Path | None = None) -> dict[str, Any]:
    existing: dict[str, Any] = {}
    if config_path.is_file():
        raw = json.loads(config_path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            raise RuntimeError(f"Refusing to overwrite non-object {config_path}")
        existing = raw

    if not isinstance(existing.get("bash_timeout_s"), (int, float)) or existing["bash_timeout_s"] < DEFAULT_BASH_TIMEOUT_S:
        existing["bash_timeout_s"] = DEFAULT_BASH_TIMEOUT_S

    desired_cm = desired_context_mode_spec(home_dir)
    if desired_cm is not None:
        mcp_servers = existing.get("mcp_servers")
        if not isinstance(mcp_servers, dict):
            mcp_servers = {}
            existing["mcp_servers"] = mcp_servers
        mcp_servers["context-mode"] = desired_cm

    content = (json.dumps(existing, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    _atomic_write_bytes(config_path, content, 0o600)
    return check_freehand_config(config_path, home_dir)


def _is_managed_markdown(path: Path) -> bool:
    if not path.is_file():
        return True
    try:
        first_line = path.read_text(encoding="utf-8", errors="replace").splitlines()[0]
    except (OSError, IndexError):
        return False
    return first_line.startswith(MANAGED_MARKER)


def check_agents_md(agents_path: Path) -> dict[str, Any]:
    if not AGENTS_SRC.is_file():
        return {"path": str(agents_path), "ok": True, "skipped": True}
    exists = agents_path.is_file()
    managed = _is_managed_markdown(agents_path)
    src_hash = sha256_file(AGENTS_SRC)
    dst_hash = sha256_file(agents_path)
    up_to_date = bool(exists and (not managed or (src_hash and dst_hash == src_hash)))
    return {
        "path": str(agents_path),
        "exists": exists,
        "managed": managed,
        "upToDate": up_to_date,
        "ok": up_to_date,
    }


def sync_agents_md(agents_path: Path) -> dict[str, Any]:
    if AGENTS_SRC.is_file() and _is_managed_markdown(agents_path):
        _atomic_write_bytes(agents_path, AGENTS_SRC.read_bytes(), 0o644)
    return check_agents_md(agents_path)


def _discover_local_skill_targets(home_dir: Path) -> dict[str, Path]:
    found: dict[str, Path] = {}
    search_roots = (home_dir / ".claude" / "skills", home_dir / ".codex" / "skills")
    for name in LOCAL_SKILL_LINKS:
        for root in search_roots:
            cand = root / name
            if (cand / "SKILL.md").is_file():
                try:
                    found[name] = cand.resolve()
                except OSError:
                    found[name] = cand
                break
    return found


def check_skills(skills_dir: Path, home_dir: Path | None = None) -> dict[str, Any]:
    home = home_dir or Path.home()
    bundled_status: dict[str, bool] = {}
    if BUNDLED_SKILLS_DIR.is_dir():
        for src in sorted(BUNDLED_SKILLS_DIR.glob("*/SKILL.md")):
            name = src.parent.name
            dst = skills_dir / name / "SKILL.md"
            bundled_status[name] = bool(dst.is_file() and sha256_file(dst) == sha256_file(src))

    link_targets = _discover_local_skill_targets(home)
    links_status: dict[str, bool] = {}
    for name, target in link_targets.items():
        dst = skills_dir / name
        if dst.is_symlink():
            try:
                links_status[name] = dst.resolve() == target.resolve()
            except OSError:
                links_status[name] = False
        elif (dst / "SKILL.md").is_file():
            # Respect a user-managed directory
            links_status[name] = True
        else:
            links_status[name] = False

    ok = all(bundled_status.values()) and all(links_status.values())
    return {
        "dir": str(skills_dir),
        "bundled": bundled_status,
        "linked": links_status,
        "ok": ok,
    }


def sync_skills(skills_dir: Path, home_dir: Path | None = None) -> dict[str, Any]:
    home = home_dir or Path.home()
    skills_dir.mkdir(parents=True, exist_ok=True)
    if BUNDLED_SKILLS_DIR.is_dir():
        for src in sorted(BUNDLED_SKILLS_DIR.glob("*/SKILL.md")):
            name = src.parent.name
            dst = skills_dir / name / "SKILL.md"
            _atomic_write_bytes(dst, src.read_bytes(), 0o644)

    for name, target in _discover_local_skill_targets(home).items():
        dst = skills_dir / name
        if dst.is_symlink():
            try:
                if dst.resolve() == target.resolve():
                    continue
            except OSError:
                pass
            dst.unlink()
            dst.symlink_to(target)
        elif not dst.exists():
            dst.symlink_to(target)
    return check_skills(skills_dir, home)


def check_state(
    bin_dir: Path,
    codex_env_path: Path | None = None,
    agent_env_path: Path | None = None,
    freehand_home: Path | None = None,
    home_dir: Path | None = None,
) -> tuple[bool, dict[str, Any]]:
    home = home_dir or Path.home()
    fh_home = freehand_home or (home / ".freehand")
    fh_ok, fh_info = shim_mod.run_check(shim_mod.resolve_freehand_bin(), PINNED_FREEHAND_SHA)

    shim_dst = bin_dir / "freehand-acp-shim"
    shim_src_hash = sha256_file(SHIM_SRC)
    shim_dst_hash = sha256_file(shim_dst)
    shim_exec = shim_dst.is_file() and os.access(shim_dst, os.X_OK)
    shim_ok = bool(shim_exec and shim_src_hash and shim_dst_hash == shim_src_hash)

    web_dst = bin_dir / "freehand-web"
    web_src_hash = sha256_file(WEB_SRC)
    web_dst_hash = sha256_file(web_dst)
    web_exec = web_dst.is_file() and os.access(web_dst, os.X_OK)
    web_ok = bool(web_exec and web_src_hash and web_dst_hash == web_src_hash)

    c_env = codex_env_path or (home / ".codex" / ".env")
    a_env = agent_env_path or (fh_home / "agent.env")
    env_info = check_agent_env(c_env, a_env)
    cfg_info = check_freehand_config(fh_home / "config.json", home)
    agents_info = check_agents_md(fh_home / "AGENTS.md")
    skills_info = check_skills(fh_home / "skills", home)

    all_ok = bool(
        fh_ok
        and shim_ok
        and web_ok
        and env_info["ok"]
        and cfg_info["ok"]
        and agents_info["ok"]
        and skills_info["ok"]
    )
    info: dict[str, Any] = {
        "ok": all_ok,
        "pinnedSha": PINNED_FREEHAND_SHA,
        "freehand": fh_info,
        "shim": {
            "source": str(SHIM_SRC),
            "target": str(shim_dst),
            "exists": shim_dst.is_file(),
            "executable": shim_exec,
            "upToDate": bool(shim_src_hash and shim_dst_hash == shim_src_hash),
            "ok": shim_ok,
        },
        "webCli": {
            "source": str(WEB_SRC),
            "target": str(web_dst),
            "exists": web_dst.is_file(),
            "executable": web_exec,
            "upToDate": bool(web_src_hash and web_dst_hash == web_src_hash),
            "ok": web_ok,
        },
        "agentEnv": env_info,
        "config": cfg_info,
        "agentsMd": agents_info,
        "skills": skills_info,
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
    wc = info["webCli"]
    print(f"freehand-acp install check: {status}")
    print(f"  pinned SHA: {info['pinnedSha']}")
    print(f"  freehand:   {fh.get('freehandBin')} ({fh.get('freehandVersion') or 'missing'})")
    print(f"    installed SHA: {fh.get('installedSha') or 'unknown'} (match={'yes' if fh.get('shaMatches') else 'no'})")
    print(f"    acp support:   {'yes' if fh.get('hasAcp') else 'no'}")
    print(f"  shim:       {sh['target']} (executable={'yes' if sh['executable'] else 'no'}, upToDate={'yes' if sh['upToDate'] else 'no'})")
    print(f"  web cli:    {wc['target']} (executable={'yes' if wc['executable'] else 'no'}, upToDate={'yes' if wc['upToDate'] else 'no'})")
    ae = info.get("agentEnv") or {}
    if ae:
        keys_label = ", ".join(ae.get("keys") or []) or "none"
        print(
            f"  agent.env:  {ae.get('path')} "
            f"(exists={'yes' if ae.get('exists') else 'no'}, mode={ae.get('mode') or '-'}, "
            f"keys={keys_label}, ok={'yes' if ae.get('ok') else 'no'})"
        )
    cfg = info.get("config") or {}
    if cfg:
        print(
            f"  config:     {cfg.get('path')} "
            f"(timeout={'yes' if cfg.get('bashTimeoutOk') else 'no'}, "
            f"context-mode={'yes' if cfg.get('contextModeOk') else 'no'} "
            f"[available={'yes' if cfg.get('contextModeAvailable') else 'no'}], "
            f"ok={'yes' if cfg.get('ok') else 'no'})"
        )
    am = info.get("agentsMd") or {}
    if am:
        print(
            f"  AGENTS.md:  {am.get('path')} "
            f"(managed={'yes' if am.get('managed') else 'no'}, ok={'yes' if am.get('ok') else 'no'})"
        )
    sk = info.get("skills") or {}
    if sk:
        b = ", ".join(f"{k}={'ok' if v else 'no'}" for k, v in (sk.get("bundled") or {}).items()) or "none"
        l = ", ".join(f"{k}={'ok' if v else 'no'}" for k, v in (sk.get("linked") or {}).items()) or "none"
        print(f"  skills:     {sk.get('dir')} (bundled: {b}; linked: {l}; ok={'yes' if sk.get('ok') else 'no'})")
    if fh.get("error"):
        print(f"  freehand error: {fh['error']}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Check or install Freehand + shim + freehand-web + config/skills")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", action="store_true", help="Check installation state")
    mode.add_argument("--apply", action="store_true", help="Install/update Freehand, shim, freehand-web, config and skills")
    parser.add_argument("--bin-dir", default=str(Path.home() / ".local" / "bin"), help="Target bin directory")
    parser.add_argument("--freehand-home", default=str(Path.home() / ".freehand"), help="Target ~/.freehand directory")
    parser.add_argument("--codex-env", default=str(Path.home() / ".codex" / ".env"), help="Source Codex .env for proxy sync")
    parser.add_argument("--agent-env", default=None, help="Target machine-local agent.env (default: <freehand-home>/agent.env)")
    parser.add_argument("--register-codex", action="store_true", help="Register freehand-codex in BB provider-acp")
    parser.add_argument("--register-gemini", action="store_true", help="Register freehand-gemini in BB provider-acp")
    parser.add_argument("--json", action="store_true", help="Print JSON output")
    args = parser.parse_args(argv)

    bin_dir = Path(args.bin_dir).expanduser()
    fh_home = Path(args.freehand_home).expanduser()
    codex_env_path = Path(args.codex_env).expanduser()
    agent_env_path = Path(args.agent_env).expanduser() if args.agent_env else (fh_home / "agent.env")

    if args.check:
        ok, info = check_state(bin_dir, codex_env_path, agent_env_path, fh_home)
        print_report(info, args.json)
        return 0 if ok else 1

    ok, info = check_state(bin_dir, codex_env_path, agent_env_path, fh_home)
    if not info["freehand"].get("ok"):
        uv_bin = ensure_uv()
        install_freehand(uv_bin)
    if not info["shim"].get("ok"):
        install_shim(bin_dir)
    if not info["webCli"].get("ok"):
        install_web_cli(bin_dir)
    if not info["agentEnv"].get("ok"):
        sync_agent_env(codex_env_path, agent_env_path)
    if not info["config"].get("ok"):
        sync_freehand_config(fh_home / "config.json")
    if not info["agentsMd"].get("ok"):
        sync_agents_md(fh_home / "AGENTS.md")
    if not info["skills"].get("ok"):
        sync_skills(fh_home / "skills")

    if args.register_codex:
        before, after = register_custom_agent("codex")
        if not args.json:
            print(f"Registered freehand-codex: {before} -> {after}")
    if args.register_gemini:
        before, after = register_custom_agent("gemini")
        if not args.json:
            print(f"Registered freehand-gemini: {before} -> {after}")

    ok, final_info = check_state(bin_dir, codex_env_path, agent_env_path, fh_home)
    print_report(final_info, args.json)
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())

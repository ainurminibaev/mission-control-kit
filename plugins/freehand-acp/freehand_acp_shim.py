#!/usr/bin/env python3
"""ACP v1 stdio shim for Microsoft Freehand.

Proxies JSON-RPC 2.0 ACP traffic to a child ``freehand ... acp`` process while:
- exposing model and reasoning-effort selectors in ``session/new`` and ``session/load``
  responses (both ``models`` and ``configOptions``);
- handling ``session/set_model`` and ``session/set_config_option`` by validating the
  session's ``config.json``, rejecting switches during an active prompt, atomically
  updating ``model`` / ``reasoning_effort`` (preserving file mode), restarting the
  child Freehand process with the new flags, and silently reloading the session via
  ``session/load`` (suppressing duplicate replay notifications);
- supporting multiple provider families (``codex`` via ``openai-responses``,
  ``gemini`` via ``openai-chat`` with ``--api-base`` / ``--api-key-env``, or ``custom``).
"""

from __future__ import annotations

import argparse
import glob
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
from typing import Any

# Pinned upstream commit until PyPI releases a version of freehand-ai that includes `freehand acp`.
# Перейти на PyPI, когда выйдет релиз с ACP.
PINNED_FREEHAND_SHA = "51617ce7b2dd50bf6e340a920ecb166b28b30683"
SHIM_VERSION = "0.3.0"
DEFAULT_AGENT_ENV_PATH = Path.home() / ".freehand" / "agent.env"
ENV_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")

CODEX_MODELS: list[dict[str, str]] = [
    {"id": "gpt-6.3-astra", "name": "GPT-6.3-Astra"},
    {"id": "gpt-6.2-astra", "name": "GPT-6.2-Astra"},
    {"id": "gpt-6.2-sol", "name": "GPT-6.2-Sol"},
    {"id": "gpt-6.1-terra", "name": "GPT-6.1 Terra"},
    {"id": "gpt-6.1-sol", "name": "GPT-6.1-Sol"},
    {"id": "gpt-6-astra", "name": "GPT-6-Astra"},
    {"id": "gpt-6-sol", "name": "GPT-6-Sol"},
    {"id": "gpt-6-luna", "name": "GPT-6-Luna"},
    {"id": "gpt-5.6-luna", "name": "GPT-5.6-Luna"},
]

CODEX_EFFORTS: list[dict[str, str]] = [
    {"value": "low", "name": "Low"},
    {"value": "medium", "name": "Medium"},
    {"value": "high", "name": "High"},
    {"value": "xhigh", "name": "Extra"},
]

GEMINI_DEFAULT_MODELS: list[dict[str, str]] = [
    {"id": "gemini-4-neon", "name": "Gemini 4 Neon"},
    {"id": "gemini-4-carbon", "name": "Gemini 4 Carbon"},
    {"id": "gemini-4-hydrogen", "name": "Gemini 4 Hydrogen"},
]

GEMINI_EFFORTS: list[dict[str, str]] = [
    {"value": "low", "name": "Low"},
    {"value": "medium", "name": "Medium"},
    {"value": "high", "name": "High"},
    {"value": "xhigh", "name": "Extra"},
]

# CLIProxyAPI Antigravity effort-suffixed model mapping for Gemini 4 models.
GEMINI_EFFORT_WIRE_BASES: dict[str, tuple[str, ...]] = {
    "gemini-4-neon": ("low", "medium", "high", "xhigh"),
    "gemini-4-carbon": ("low", "medium", "high"),
    "gemini-4-hydrogen": ("low", "medium", "high", "xhigh"),
}


def resolve_wire_model(family: str, model: str, effort: str | None) -> str:
    """Map logical (model, effort) to the concrete wire model ID expected by CLIProxyAPI."""
    if family != "gemini":
        return model
    supported = GEMINI_EFFORT_WIRE_BASES.get(model)
    if not supported:
        return model
    eff = effort or "medium"
    if eff == "xhigh" and "xhigh" not in supported:
        eff = "high"
    if eff in supported:
        return f"{model}-{eff}"
    return f"{model}-medium"


def split_wire_model(family: str, raw_model: str, raw_effort: str | None) -> tuple[str, str | None]:
    """Normalize a stored wire model ID (e.g. gemini-4-neon-high) back to logical (model, effort)."""
    if family != "gemini":
        return raw_model, raw_effort
    for base, levels in GEMINI_EFFORT_WIRE_BASES.items():
        if raw_model == base:
            return base, raw_effort or "medium"
        prefix = f"{base}-"
        if raw_model.startswith(prefix):
            suffix = raw_model[len(prefix):]
            if suffix in levels:
                return base, suffix
    return raw_model, raw_effort

VALID_EFFORT_VALUES = {"none", "low", "medium", "high", "xhigh", "max"}


class ShimRpcError(Exception):
    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


class ConfigFormatError(ShimRpcError):
    def __init__(self, message: str):
        super().__init__(-32002, message)


def resolve_freehand_bin(explicit: str | None = None) -> str:
    if explicit:
        return explicit
    found = shutil.which("freehand")
    if found:
        return found
    candidate = Path.home() / ".local" / "bin" / "freehand"
    if candidate.is_file() and os.access(candidate, os.X_OK):
        return str(candidate)
    return "freehand"


def detect_freehand_commit(freehand_bin: str) -> str | None:
    """Inspect uv/pip direct_url.json near the freehand executable to read installed git commit SHA."""
    try:
        resolved = Path(freehand_bin).resolve()
    except OSError:
        return None
    # Typical uv layout: <tool_dir>/bin/freehand -> <tool_dir>/lib/python*/site-packages/freehand_ai-*.dist-info/direct_url.json
    tool_root = resolved.parent.parent
    patterns = [
        str(tool_root / "lib" / "python*" / "site-packages" / "freehand_ai-*.dist-info" / "direct_url.json"),
        str(tool_root / "lib64" / "python*" / "site-packages" / "freehand_ai-*.dist-info" / "direct_url.json"),
    ]
    for pattern in patterns:
        for match in glob.glob(pattern):
            try:
                data = json.loads(Path(match).read_text(encoding="utf-8"))
                vcs = data.get("vcs_info") or {}
                commit_id = vcs.get("commit_id")
                if isinstance(commit_id, str) and commit_id:
                    return commit_id
            except (OSError, json.JSONDecodeError):
                continue
    return None


def run_check(freehand_bin: str, pinned_sha: str = PINNED_FREEHAND_SHA) -> tuple[bool, dict[str, Any]]:
    resolved = resolve_freehand_bin(freehand_bin)
    info: dict[str, Any] = {
        "shimVersion": SHIM_VERSION,
        "freehandBin": resolved,
        "pinnedSha": pinned_sha,
        "installedSha": None,
        "freehandVersion": None,
        "hasAcp": False,
        "ok": False,
    }
    if not shutil.which(resolved) and not (Path(resolved).is_file() and os.access(resolved, os.X_OK)):
        info["error"] = f"freehand binary not found: {resolved}"
        return False, info
    try:
        ver = subprocess.run([resolved, "--version"], capture_output=True, text=True, timeout=10, check=False)
        if ver.returncode == 0:
            info["freehandVersion"] = (ver.stdout or ver.stderr).strip()
    except OSError as exc:
        info["error"] = f"failed to run freehand --version: {exc}"
        return False, info
    try:
        hlp = subprocess.run([resolved, "acp", "--help"], capture_output=True, text=True, timeout=10, check=False)
        info["hasAcp"] = hlp.returncode == 0
    except OSError:
        info["hasAcp"] = False

    installed_sha = detect_freehand_commit(resolved)
    info["installedSha"] = installed_sha
    sha_ok = installed_sha == pinned_sha
    info["shaMatches"] = sha_ok
    info["ok"] = bool(info["hasAcp"] and sha_ok)
    if not info["hasAcp"]:
        info["error"] = "installed freehand does not support `acp` subcommand"
    elif not sha_ok:
        info["error"] = f"freehand commit mismatch: expected {pinned_sha}, got {installed_sha}"
    return info["ok"], info


def parse_models_spec(
    family: str,
    models_file: str | None,
    models_arg: str | None,
    default_model_override: str | None,
    default_effort_override: str | None,
) -> tuple[list[dict[str, str]], str, list[dict[str, str]], str | None]:
    models: list[dict[str, str]]
    efforts: list[dict[str, str]]
    default_model: str | None = None
    default_effort: str | None = None

    if family == "codex":
        models = [dict(m) for m in CODEX_MODELS]
        efforts = [dict(e) for e in CODEX_EFFORTS]
        default_model = "gpt-6.3-astra"
        default_effort = "medium"
    elif family == "gemini":
        models = [dict(m) for m in GEMINI_DEFAULT_MODELS]
        efforts = [dict(e) for e in GEMINI_EFFORTS]
        default_model = models[0]["id"]
        default_effort = "medium"
    else:
        models = []
        efforts = []

    if models_file:
        raw = json.loads(Path(models_file).read_text(encoding="utf-8"))
        if isinstance(raw, list):
            models = _normalize_model_list(raw)
        elif isinstance(raw, dict):
            if "models" in raw:
                models = _normalize_model_list(raw["models"])
            if "default" in raw and isinstance(raw["default"], str):
                default_model = raw["default"]
            if "efforts" in raw and isinstance(raw["efforts"], list):
                efforts = _normalize_effort_list(raw["efforts"])
            if "defaultEffort" in raw and (raw["defaultEffort"] is None or isinstance(raw["defaultEffort"], str)):
                default_effort = raw["defaultEffort"]
        else:
            raise ValueError("models file must contain a JSON array or object")

    if models_arg:
        stripped = models_arg.strip()
        if stripped.startswith("["):
            models = _normalize_model_list(json.loads(stripped))
        else:
            parsed: list[dict[str, str]] = []
            for item in stripped.split(","):
                item = item.strip()
                if not item:
                    continue
                if "=" in item:
                    mid, name = item.split("=", 1)
                    parsed.append({"id": mid.strip(), "name": name.strip()})
                else:
                    parsed.append({"id": item, "name": item})
            models = parsed

    if not models:
        raise ValueError("At least one model must be configured")

    if default_model_override:
        default_model = default_model_override
    if not default_model:
        default_model = models[0]["id"]
    if all(m["id"] != default_model for m in models):
        models.insert(0, {"id": default_model, "name": default_model})

    if default_effort_override is not None:
        default_effort = default_effort_override or None
    if default_effort and efforts and all(e["value"] != default_effort for e in efforts):
        efforts.append({"value": default_effort, "name": default_effort.capitalize()})

    return models, default_model, efforts, default_effort


def _normalize_model_list(items: Any) -> list[dict[str, str]]:
    if not isinstance(items, list):
        raise ValueError("models must be a list")
    out: list[dict[str, str]] = []
    for item in items:
        if isinstance(item, str) and item.strip():
            out.append({"id": item.strip(), "name": item.strip()})
        elif isinstance(item, dict):
            mid = item.get("id") or item.get("modelId") or item.get("value")
            name = item.get("name") or mid
            if isinstance(mid, str) and mid.strip():
                out.append({"id": mid.strip(), "name": str(name).strip()})
    return out


def _normalize_effort_list(items: Any) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    for item in items:
        if isinstance(item, str) and item.strip():
            val = item.strip()
            out.append({"value": val, "name": val.capitalize()})
        elif isinstance(item, dict):
            val = item.get("value") or item.get("id")
            name = item.get("name") or (val.capitalize() if isinstance(val, str) else "")
            if isinstance(val, str) and val.strip():
                out.append({"value": val.strip(), "name": str(name).strip()})
    return out


def validate_session_config(config_path: Path) -> dict[str, Any]:
    """Validate that a Freehand session config.json has the expected structure before editing."""
    if config_path.parent.is_symlink() or config_path.is_symlink() or not config_path.is_file():
        raise ConfigFormatError(f"Session config.json not found or invalid: {config_path}")
    try:
        data = json.loads(config_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ConfigFormatError(f"Failed to read session config.json: {exc}") from exc
    if not isinstance(data, dict):
        raise ConfigFormatError("Unsupported Freehand session config.json format: root must be an object.")
    if "workdir" not in data or not isinstance(data["workdir"], str) or not data["workdir"]:
        raise ConfigFormatError("Unsupported Freehand session config.json format: missing string 'workdir'.")
    if "model" not in data or (data["model"] is not None and not isinstance(data["model"], str)):
        raise ConfigFormatError("Unsupported Freehand session config.json format: missing string/null 'model'.")
    if "reasoning_effort" not in data or (
        data["reasoning_effort"] is not None and not isinstance(data["reasoning_effort"], str)
    ):
        raise ConfigFormatError(
            "Unsupported Freehand session config.json format: missing string/null 'reasoning_effort'."
        )
    return data


def atomic_write_json_preserving_mode(path: Path, data: dict[str, Any]) -> None:
    """Atomically write JSON to path using a temp file in the same directory, preserving file mode."""
    st = os.stat(path)
    mode = stat.S_IMODE(st.st_mode)
    payload = json.dumps(data, indent=1, ensure_ascii=False) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp_name, mode)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def load_env_file(path: Path | None) -> dict[str, str]:
    """Parse KEY=VALUE lines from an env file (missing file -> empty dict).

    Never includes values in error messages.
    """
    if path is None or not path.exists():
        return {}
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise ShimRpcError(-32000, f"Failed to read agent env file {path}: {exc.strerror or type(exc).__name__}") from exc
    result: dict[str, str] = {}
    for line in raw.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith("export "):
            stripped = stripped[7:].strip()
        if "=" not in stripped:
            continue
        key, val = stripped.split("=", 1)
        key = key.strip()
        if not ENV_KEY_RE.match(key):
            continue
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        result[key] = val
    return result


class FreehandAcpShim:
    def __init__(
        self,
        *,
        freehand_bin: str,
        provider: str,
        family: str = "custom",
        models: list[dict[str, str]],
        default_model: str,
        efforts: list[dict[str, str]],
        default_effort: str | None,
        api_base: str | None = None,
        api_key_env: str | None = None,
        api_key_file: str | None = None,
        env_file: Path | None = None,
        sessions_dir: Path | None = None,
        extra_args: list[str] | None = None,
        stdin: Any = None,
        stdout: Any = None,
        stderr: Any = None,
    ):
        self.freehand_bin = freehand_bin
        self.provider = provider
        self.family = family
        self.models = models
        self.default_model = default_model
        self.efforts = efforts
        self.default_effort = default_effort
        self.api_base = api_base
        self.api_key_env = api_key_env
        self.api_key_file = api_key_file
        self.env_file = env_file if env_file is not None else (Path.home() / ".freehand" / "agent.env")
        self.sessions_dir = sessions_dir or (Path.home() / ".freehand" / "sessions")
        self.extra_args = list(extra_args or [])

        self._stdin = stdin or sys.stdin
        self._stdout = stdout or sys.stdout
        self._stderr = stderr or sys.stderr

        self._stdout_lock = threading.Lock()
        self._child_lock = threading.Lock()
        self._state_lock = threading.Lock()

        self._child: subprocess.Popen[str] | None = None
        self._reader_thread: threading.Thread | None = None
        self._init_params: dict[str, Any] | None = None

        self._current_child_model: str = default_model
        self._current_child_effort: str | None = default_effort

        # sid -> {"cwd": str, "mcpServers": list, "model": str, "effort": str | None}
        self._sessions: dict[str, dict[str, Any]] = {}
        # rid -> {"sessionId": str, "method": str}
        self._active_prompts: dict[Any, str] = {}
        # internal request id -> {"event": Event, "response": dict | None}
        self._waiters: dict[Any, dict[str, Any]] = {}
        # client forwarded async requests (e.g. session/prompt): rid -> {"method": str, "sessionId": str}
        self._forwarded_requests: dict[Any, dict[str, Any]] = {}

        self._next_internal_id = 1
        self._suppress_replay = False
        self._closing = False

    def _build_child_argv(self, model: str, effort: str | None) -> list[str]:
        wire_model = resolve_wire_model(self.family, model, effort)
        argv = [self.freehand_bin, "--provider", self.provider, "--model", wire_model]
        if effort:
            argv.extend(["--effort", effort])
        if self.api_base:
            argv.extend(["--api-base", self.api_base])
        if self.api_key_env:
            argv.extend(["--api-key-env", self.api_key_env])
        argv.extend(self.extra_args)
        argv.append("acp")
        return argv

    def _send_to_client(self, msg: dict[str, Any]) -> None:
        line = json.dumps(msg, ensure_ascii=False) + "\n"
        with self._stdout_lock:
            self._stdout.write(line)
            self._stdout.flush()

    def _send_error_to_client(self, rid: Any, code: int, message: str) -> None:
        if rid is None:
            return
        self._send_to_client({"jsonrpc": "2.0", "id": rid, "error": {"code": code, "message": message}})

    def _build_child_env(self) -> dict[str, str]:
        env = dict(os.environ)
        agent_env = load_env_file(self.env_file)
        if agent_env:
            env.update(agent_env)
        if self.api_key_file:
            if not self.api_key_env:
                raise ShimRpcError(-32602, "--api-key-file requires --api-key-env.")
            try:
                key = Path(self.api_key_file).read_text(encoding="utf-8").strip()
            except OSError as exc:
                raise ShimRpcError(-32000, f"Failed to read API key file: {exc}") from exc
            if not key:
                raise ShimRpcError(-32000, "API key file is empty.")
            env[self.api_key_env] = key
        return env

    def _start_child(self, model: str, effort: str | None) -> None:
        argv = self._build_child_argv(model, effort)
        env = self._build_child_env()
        proc = subprocess.Popen(
            argv,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=self._stderr,
            env=env,
            text=True,
            encoding="utf-8",
            bufsize=1,
        )
        self._child = proc
        self._current_child_model = model
        self._current_child_effort = effort
        reader = threading.Thread(target=self._read_child_stdout, args=(proc,), daemon=True)
        self._reader_thread = reader
        reader.start()

    def _stop_child(self) -> None:
        proc = self._child
        reader = self._reader_thread
        self._child = None
        self._reader_thread = None
        if proc is None:
            return
        try:
            if proc.stdin:
                proc.stdin.close()
        except OSError:
            pass
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=2)
        if reader and reader.is_alive() and reader is not threading.current_thread():
            reader.join(timeout=2)

    def _write_to_child(self, msg: dict[str, Any]) -> None:
        with self._child_lock:
            proc = self._child
            if proc is None or proc.stdin is None or proc.poll() is not None:
                raise ShimRpcError(-32000, "Freehand child process is not running.")
            line = json.dumps(msg, ensure_ascii=False) + "\n"
            try:
                proc.stdin.write(line)
                proc.stdin.flush()
            except OSError as exc:
                raise ShimRpcError(-32000, f"Failed writing to Freehand child process: {exc}") from exc

    def _call_child_sync(self, method: str, params: dict[str, Any], *, timeout: float = 60.0) -> dict[str, Any]:
        with self._state_lock:
            internal_id = f"__shim_{self._next_internal_id}"
            self._next_internal_id += 1
            ev = threading.Event()
            waiter: dict[str, Any] = {"event": ev, "response": None}
            self._waiters[internal_id] = waiter
        try:
            self._write_to_child({"jsonrpc": "2.0", "id": internal_id, "method": method, "params": params})
            if not ev.wait(timeout=timeout):
                raise ShimRpcError(-32000, f"Timed out waiting for Freehand response to {method}.")
            resp = waiter["response"]
            if resp is None:
                raise ShimRpcError(-32000, f"Freehand child exited while handling {method}.")
            return resp
        finally:
            with self._state_lock:
                self._waiters.pop(internal_id, None)

    def _read_child_stdout(self, proc: subprocess.Popen[str]) -> None:
        assert proc.stdout is not None
        try:
            for raw in proc.stdout:
                raw = raw.strip()
                if not raw:
                    continue
                try:
                    msg = json.loads(raw)
                except json.JSONDecodeError:
                    continue
                if not isinstance(msg, dict):
                    continue

                if "id" not in msg:
                    # Notification from child
                    with self._state_lock:
                        suppress = self._suppress_replay
                    if suppress and msg.get("method") == "session/update":
                        continue
                    self._send_to_client(msg)
                    continue

                rid = msg["id"]
                with self._state_lock:
                    waiter = self._waiters.get(rid)
                    if waiter is not None:
                        waiter["response"] = msg
                        waiter["event"].set()
                        continue
                    forwarded = self._forwarded_requests.pop(rid, None)
                    if forwarded and forwarded.get("method") == "session/prompt":
                        self._active_prompts.pop(rid, None)
                self._send_to_client(msg)
        finally:
            # Child stdout closed: unblock any pending waiters/forwarded requests for this child
            with self._state_lock:
                if self._child is proc or self._child is None:
                    for waiter in list(self._waiters.values()):
                        if waiter["response"] is None:
                            waiter["event"].set()
                    pending = list(self._forwarded_requests.items())
                    self._forwarded_requests.clear()
                    self._active_prompts.clear()
                else:
                    pending = []
            if not self._closing:
                for rid, _ in pending:
                    self._send_error_to_client(rid, -32000, "Freehand child process exited unexpectedly.")

    def _build_models_payload(self, current_model: str) -> dict[str, Any]:
        available = [{"modelId": m["id"], "name": m["name"]} for m in self.models]
        if all(m["modelId"] != current_model for m in available):
            available.insert(0, {"modelId": current_model, "name": current_model})
        return {"availableModels": available, "currentModelId": current_model}

    def _build_config_options(self, current_model: str, current_effort: str | None) -> list[dict[str, Any]]:
        model_options = [{"value": m["id"], "name": m["name"]} for m in self.models]
        if all(o["value"] != current_model for o in model_options):
            model_options.insert(0, {"value": current_model, "name": current_model})
        opts: list[dict[str, Any]] = [
            {
                "id": "model",
                "name": "Model",
                "category": "model",
                "type": "select",
                "currentValue": current_model,
                "options": model_options,
            }
        ]
        if self.efforts:
            effort_options = [{"value": e["value"], "name": e["name"]} for e in self.efforts]
            cur_eff = current_effort or self.default_effort or effort_options[0]["value"]
            if all(o["value"] != cur_eff for o in effort_options):
                effort_options.append({"value": cur_eff, "name": cur_eff.capitalize()})
            opts.append(
                {
                    "id": "thought_level",
                    "name": "Thinking Level",
                    "category": "thought_level",
                    "type": "select",
                    "currentValue": cur_eff,
                    "options": effort_options,
                }
            )
        return opts

    def _read_session_model_and_effort(self, sid: str) -> tuple[str, str | None]:
        cfg_path = self.sessions_dir / sid / "config.json"
        try:
            cfg = validate_session_config(cfg_path)
            model = cfg.get("model") or self._current_child_model
            effort = cfg.get("reasoning_effort") if cfg.get("reasoning_effort") is not None else self._current_child_effort
            return split_wire_model(self.family, str(model), str(effort) if effort is not None else None)
        except ShimRpcError:
            return self._current_child_model, self._current_child_effort

    def _handle_initialize(self, rid: Any, params: dict[str, Any]) -> None:
        self._init_params = dict(params)
        if self._child is None:
            self._start_child(self.default_model, self.default_effort)
        resp = self._call_child_sync("initialize", params)
        out = dict(resp)
        out["id"] = rid
        self._send_to_client(out)

    def _handle_session_new(self, rid: Any, params: dict[str, Any]) -> None:
        resp = self._call_child_sync("session/new", params)
        if "error" in resp:
            out = dict(resp)
            out["id"] = rid
            self._send_to_client(out)
            return
        result = dict(resp.get("result") or {})
        sid = result.get("sessionId")
        model = self._current_child_model
        effort = self._current_child_effort
        if isinstance(sid, str) and sid:
            model, effort = self._read_session_model_and_effort(sid)
            with self._state_lock:
                self._sessions[sid] = {
                    "cwd": params.get("cwd"),
                    "mcpServers": params.get("mcpServers") or [],
                    "model": model,
                    "effort": effort,
                }
        result["models"] = self._build_models_payload(model)
        result["configOptions"] = self._build_config_options(model, effort)
        self._send_to_client({"jsonrpc": "2.0", "id": rid, "result": result})

    def _handle_session_load(self, rid: Any, params: dict[str, Any]) -> None:
        resp = self._call_child_sync("session/load", params)
        if "error" in resp:
            out = dict(resp)
            out["id"] = rid
            self._send_to_client(out)
            return
        result = dict(resp.get("result") or {})
        sid = params.get("sessionId")
        model = self._current_child_model
        effort = self._current_child_effort
        if isinstance(sid, str) and sid:
            model, effort = self._read_session_model_and_effort(sid)
            with self._state_lock:
                self._sessions[sid] = {
                    "cwd": params.get("cwd"),
                    "mcpServers": params.get("mcpServers") or [],
                    "model": model,
                    "effort": effort,
                }
        result["models"] = self._build_models_payload(model)
        result["configOptions"] = self._build_config_options(model, effort)
        self._send_to_client({"jsonrpc": "2.0", "id": rid, "result": result})

    def _apply_session_change(
        self,
        sid: str,
        *,
        new_model: str | None = None,
        new_effort: str | None = None,
    ) -> tuple[str, str | None]:
        with self._state_lock:
            if self._active_prompts:
                raise ShimRpcError(-32000, "Cannot change model or effort while a prompt is running.")
            sess = self._sessions.get(sid)
            if sess is None:
                raise ShimRpcError(-32602, f"Unknown sessionId: {sid}")
            cur_model = sess["model"]
            cur_effort = sess["effort"]
            sessions_snapshot = {k: dict(v) for k, v in self._sessions.items()}

        target_model = new_model if new_model is not None else cur_model
        target_effort = new_effort if new_effort is not None else cur_effort

        if new_model is not None:
            known_ids = {m["id"] for m in self.models}
            if target_model != cur_model and target_model not in known_ids:
                raise ShimRpcError(-32602, f"Unknown model: {target_model}")

        if new_effort is not None:
            allowed_efforts = {e["value"] for e in self.efforts} if self.efforts else VALID_EFFORT_VALUES
            if target_effort not in allowed_efforts and target_effort not in VALID_EFFORT_VALUES:
                raise ShimRpcError(-32602, f"Unsupported reasoning effort: {target_effort}")

        if target_model == cur_model and target_effort == cur_effort:
            return cur_model, cur_effort

        # Condition (a): validate config.json format BEFORE stopping child or modifying anything.
        config_path = self.sessions_dir / sid / "config.json"
        validate_session_config(config_path)

        # Stop child cleanly so Freehand releases the session lock.
        self._stop_child()

        # Re-read and atomically update only model / reasoning_effort, preserving permissions.
        cfg = validate_session_config(config_path)
        wire_model = resolve_wire_model(self.family, target_model, target_effort)
        if new_model is not None or (self.family == "gemini" and new_effort is not None):
            cfg["model"] = wire_model
        if new_effort is not None:
            cfg["reasoning_effort"] = target_effort
        atomic_write_json_preserving_mode(config_path, cfg)

        # Restart child with updated flags and silently reload open session(s).
        self._start_child(target_model, target_effort)
        init_params = self._init_params or {"protocolVersion": 1, "clientCapabilities": {}}
        init_resp = self._call_child_sync("initialize", init_params)
        if "error" in init_resp:
            err = init_resp["error"]
            raise ShimRpcError(int(err.get("code", -32000)), str(err.get("message", "initialize failed after restart")))

        with self._state_lock:
            self._suppress_replay = True
        try:
            for open_sid, info in sessions_snapshot.items():
                load_params = {
                    "sessionId": open_sid,
                    "cwd": info["cwd"],
                    "mcpServers": info.get("mcpServers") or [],
                }
                load_resp = self._call_child_sync("session/load", load_params)
                if "error" in load_resp:
                    err = load_resp["error"]
                    raise ShimRpcError(
                        int(err.get("code", -32000)),
                        str(err.get("message", f"session/load failed for {open_sid} after restart")),
                    )
        finally:
            with self._state_lock:
                self._suppress_replay = False

        with self._state_lock:
            if sid in self._sessions:
                self._sessions[sid]["model"] = target_model
                self._sessions[sid]["effort"] = target_effort
        return target_model, target_effort

    def _handle_set_model(self, rid: Any, params: dict[str, Any]) -> None:
        sid = params.get("sessionId")
        model_id = params.get("modelId") or params.get("model")
        if not isinstance(sid, str) or not sid:
            raise ShimRpcError(-32602, "sessionId must be a non-empty string.")
        if not isinstance(model_id, str) or not model_id:
            raise ShimRpcError(-32602, "modelId must be a non-empty string.")
        self._apply_session_change(sid, new_model=model_id)
        self._send_to_client({"jsonrpc": "2.0", "id": rid, "result": {}})

    def _handle_set_config_option(self, rid: Any, params: dict[str, Any]) -> None:
        sid = params.get("sessionId")
        config_id = params.get("configId")
        value = params.get("value")
        if not isinstance(sid, str) or not sid:
            raise ShimRpcError(-32602, "sessionId must be a non-empty string.")
        if not isinstance(config_id, str) or not config_id:
            raise ShimRpcError(-32602, "configId must be a non-empty string.")
        if not isinstance(value, str) or not value:
            raise ShimRpcError(-32602, "value must be a non-empty string.")

        if config_id == "model":
            cur_model, cur_effort = self._apply_session_change(sid, new_model=value)
        elif config_id in ("thought_level", "reasoning_effort", "effort"):
            cur_model, cur_effort = self._apply_session_change(sid, new_effort=value)
        else:
            raise ShimRpcError(-32602, f"Unknown configId: {config_id}")

        self._send_to_client(
            {
                "jsonrpc": "2.0",
                "id": rid,
                "result": {"configOptions": self._build_config_options(cur_model, cur_effort)},
            }
        )

    def _handle_client_message(self, msg: dict[str, Any]) -> None:
        method = msg.get("method")
        rid = msg.get("id")
        params = msg.get("params")
        if params is None:
            params = {}
        if not isinstance(method, str) or not isinstance(params, dict):
            if rid is not None:
                self._send_error_to_client(rid, -32600, "Invalid JSON-RPC request.")
            return

        try:
            if method == "initialize":
                self._handle_initialize(rid, params)
                return
            if method == "session/new":
                self._handle_session_new(rid, params)
                return
            if method == "session/load":
                self._handle_session_load(rid, params)
                return
            if method == "session/set_model":
                self._handle_set_model(rid, params)
                return
            if method == "session/set_config_option":
                self._handle_set_config_option(rid, params)
                return
            if method == "session/cancel":
                self._write_to_child(msg)
                return
            if method == "session/prompt":
                sid = params.get("sessionId")
                if rid is not None:
                    with self._state_lock:
                        self._active_prompts[rid] = str(sid or "")
                        self._forwarded_requests[rid] = {"method": "session/prompt", "sessionId": str(sid or "")}
                try:
                    self._write_to_child(msg)
                except Exception:
                    if rid is not None:
                        with self._state_lock:
                            self._active_prompts.pop(rid, None)
                            self._forwarded_requests.pop(rid, None)
                    raise
                return

            # Forward any other request/notification verbatim to child.
            if rid is not None:
                with self._state_lock:
                    self._forwarded_requests[rid] = {"method": method}
            self._write_to_child(msg)
        except ShimRpcError as exc:
            self._send_error_to_client(rid, exc.code, exc.message)
        except Exception as exc:
            self._send_error_to_client(rid, -32603, f"Internal shim error: {exc}")

    def run(self) -> int:
        try:
            for raw in self._stdin:
                raw = raw.strip()
                if not raw:
                    continue
                try:
                    msg = json.loads(raw)
                except json.JSONDecodeError:
                    continue
                if isinstance(msg, dict):
                    self._handle_client_message(msg)
        finally:
            self._closing = True
            self._stop_child()
        return 0


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="ACP v1 stdio shim for Freehand with model & effort switching")
    parser.add_argument("--family", choices=("codex", "gemini", "custom"), default="codex")
    parser.add_argument("--provider", default=None, help="Override Freehand --provider value")
    parser.add_argument("--api-base", default=None, help="Pass --api-base to Freehand")
    parser.add_argument("--api-key-env", default=None, help="Pass --api-key-env to Freehand")
    parser.add_argument(
        "--api-key-file",
        default=None,
        help="Read API key from file and inject into child env under --api-key-env (never passed on argv)",
    )
    parser.add_argument("--model", default=None, help="Default model ID")
    parser.add_argument("--effort", default=None, help="Default reasoning effort (none/low/medium/high/xhigh/max)")
    parser.add_argument("--models-file", default=None, help="JSON file defining models list / defaults")
    parser.add_argument("--models", default=None, help="JSON array or comma-separated id[=Name] list")
    parser.add_argument("--freehand-bin", default=None, help="Path to freehand executable")
    parser.add_argument(
        "--env-file",
        default=None,
        help="Optional machine-local env file (default: ~/.freehand/agent.env)",
    )
    parser.add_argument("--sessions-dir", default=None, help="Override ~/.freehand/sessions directory")
    parser.add_argument("--check", action="store_true", help="Verify Freehand binary and pinned commit SHA")
    parser.add_argument("--json", action="store_true", help="Output --check result as JSON")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    freehand_bin = resolve_freehand_bin(args.freehand_bin)
    if args.check:
        ok, info = run_check(freehand_bin)
        if args.json:
            print(json.dumps(info, indent=2, ensure_ascii=False))
        else:
            status = "OK" if ok else "FAIL"
            print(f"freehand-acp-shim {SHIM_VERSION}: {status}")
            print(f"  freehand:  {info['freehandBin']} ({info.get('freehandVersion') or 'unknown'})")
            print(f"  pinned:    {info['pinnedSha']}")
            print(f"  installed: {info.get('installedSha') or 'unknown'}")
            print(f"  acp:       {'yes' if info.get('hasAcp') else 'no'}")
            if info.get("error"):
                print(f"  error:     {info['error']}")
        return 0 if ok else 1

    provider = args.provider or ("openai-responses" if args.family == "codex" else "openai-chat")
    models, default_model, efforts, default_effort = parse_models_spec(
        args.family,
        args.models_file,
        args.models,
        args.model,
        args.effort,
    )

    shim = FreehandAcpShim(
        freehand_bin=freehand_bin,
        provider=provider,
        family=args.family,
        models=models,
        default_model=default_model,
        efforts=efforts,
        default_effort=default_effort,
        api_base=args.api_base,
        api_key_env=args.api_key_env,
        api_key_file=args.api_key_file,
        env_file=Path(args.env_file).expanduser() if args.env_file else None,
        sessions_dir=Path(args.sessions_dir) if args.sessions_dir else None,
    )

    def _on_signal(*_: Any) -> None:
        shim._closing = True
        shim._stop_child()
        sys.exit(0)

    signal.signal(signal.SIGTERM, _on_signal)
    return shim.run()


if __name__ == "__main__":
    raise SystemExit(main())

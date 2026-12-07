#!/usr/bin/env python3
"""Install or verify the pinned loopback-only Antigravity gateway on Linux."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import platform
import pwd
import secrets
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
import uuid

VERSION = "8.1.18"
ASSET = f"CLIProxyAPI_{VERSION}_linux_amd64_no-plugin.tar.gz"
RELEASE = f"https://github.com/router-for-me/CLIProxyAPI/releases/download/v{VERSION}/{ASSET}"
ARCHIVE_SHA256 = "d36efd0f28c0cab42cf1b563cac312aae413fd6c1f4013da1f5bdb82bd7a8357"
USER = "cliproxyapi"
BASE_URL = "http://127.0.0.1:8317/v1"
STATE = Path("/var/lib/cliproxyapi")
CONFIG = Path("/etc/cliproxyapi")
AUTH = STATE / "auth"
KEY = CONFIG / "client.key"
CONFIG_FILE = CONFIG / "config.yaml"
BINARY = Path(f"/usr/local/lib/cliproxyapi/{VERSION}/cli-proxy-api")
UNIT = Path("/etc/systemd/system/cliproxyapi.service")
MODEL = "gemini-4-neon"
HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}))
UNIT_TEXT = f"""[Unit]
Description=CLIProxyAPI Antigravity loopback gateway
Wants=network-online.target
After=network-online.target

[Service]
User={USER}
Group={USER}
Environment=HOME={STATE}
WorkingDirectory={STATE}
ExecStart={BINARY} --config {CONFIG_FILE} --local-model
Restart=on-failure
RestartSec=3
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths={AUTH}

[Install]
WantedBy=multi-user.target
"""


def run(*args, capture=False, check=True):
    return subprocess.run(args, check=check, text=True, capture_output=capture)


def private_file(path, uid):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600 or info.st_uid != uid:
        raise RuntimeError(f"Expected regular file {path}, owner UID {uid}, mode 0600")


def write(path, data, mode, uid=0, gid=0):
    if path.exists() and path.read_bytes() == data:
        info = path.lstat()
        if (stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid) == (mode, uid, gid):
            return False
    fd, temp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as file:
            os.fchmod(file.fileno(), mode)
            os.fchown(file.fileno(), uid, gid)
            file.write(data)
        os.replace(temp, path)
    finally:
        Path(temp).unlink(missing_ok=True)
    return True


def config(key, server_id):
    return {
        "config-version": 8,
        "server": {"host": "127.0.0.1", "port": 8317, "server-id": server_id},
        "management": {"allow-remote": False, "disable-control-panel": True},
        "access": {"api-keys": [key]},
        "oauth": {
            "auth-dir": str(AUTH),
            "model-alias": {
                "antigravity": [
                    {
                        "name": "gemini-4-neon-medium",
                        "alias": "gemini-4-neon",
                        "fork": True,
                        "force-mapping": True,
                    },
                    {
                        "name": "gemini-4-carbon-medium",
                        "alias": "gemini-4-carbon",
                        "fork": True,
                        "force-mapping": True,
                    },
                ],
            },
            "providers": {"antigravity": {"antigravity-credits": False}},
        },
    }


def import_agy_auth(account):
    if any(AUTH.glob("antigravity-*.json")):
        return False
    source = Path.home() / ".gemini" / "antigravity-cli" / "antigravity-oauth-token"
    if not source.is_file():
        return False
    raw = json.loads(source.read_text())
    tok = raw.get("token") or {}
    email = (raw.get("id_token_email") or "").strip()
    if not email or not tok.get("access_token") or not tok.get("refresh_token") or not tok.get("expiry"):
        return False
    exp_dt = datetime.fromisoformat(tok["expiry"].replace("Z", "+00:00"))
    doc = {
        "type": "antigravity",
        "access_token": tok["access_token"],
        "refresh_token": tok["refresh_token"],
        "expires_in": int(tok.get("expires_in", 3599)),
        "timestamp": int(time.time() * 1000),
        "expired": exp_dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "email": email,
        "scope": (
            "email profile https://www.googleapis.com/auth/aicode "
            "https://www.googleapis.com/auth/cclog "
            "https://www.googleapis.com/auth/cloud-platform "
            "https://www.googleapis.com/auth/experimentsandconfigs "
            "https://www.googleapis.com/auth/userinfo.email "
            "https://www.googleapis.com/auth/userinfo.profile openid"
        ),
        "aicode_scope_granted": True,
    }
    dest = AUTH / f"antigravity-{email}.json"
    return write(dest, (json.dumps(doc, indent=2) + "\n").encode(), 0o600, account.pw_uid, account.pw_gid)


def credentials():
    private_file(KEY, 0)
    key = KEY.read_text().strip()
    if len(key) < 32 or not key.isascii() or not all(c.isalnum() or c in "-_" for c in key):
        raise RuntimeError("Invalid local client key")
    return key


def fetch_binary():
    with HTTP.open(RELEASE, timeout=30) as response:
        archive = response.read(80 * 1024 * 1024 + 1)
    if hashlib.sha256(archive).hexdigest() != ARCHIVE_SHA256:
        raise RuntimeError("CLIProxyAPI archive SHA-256 mismatch")
    import io
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tar:
        member = tar.getmember("cli-proxy-api")
        if not member.isfile():
            raise RuntimeError("Release executable is not a regular file")
        return tar.extractfile(member).read()


def install():
    try:
        account = pwd.getpwnam(USER)
    except KeyError:
        run("useradd", "--system", "--user-group", "--home-dir", str(STATE),
            "--shell", "/usr/sbin/nologin", USER)
        account = pwd.getpwnam(USER)
    CONFIG.mkdir(exist_ok=True, mode=0o711)
    STATE.mkdir(exist_ok=True, mode=0o700)
    AUTH.mkdir(exist_ok=True, mode=0o700)
    for path in (STATE, AUTH):
        os.chown(path, account.pw_uid, account.pw_gid)
        path.chmod(0o700)
    BINARY.parent.mkdir(parents=True, exist_ok=True)
    if not BINARY.exists():
        write(BINARY, fetch_binary(), 0o755)
    if not KEY.exists():
        write(KEY, (secrets.token_urlsafe(32) + "\n").encode(), 0o600)
    key = credentials()
    server_id = str(uuid.uuid4())
    if CONFIG_FILE.exists():
        private_file(CONFIG_FILE, account.pw_uid)
        server_id = json.loads(CONFIG_FILE.read_text())["server"]["server-id"]
    changed = write(CONFIG_FILE, (json.dumps(config(key, server_id), indent=2) + "\n").encode(),
                    0o600, account.pw_uid, account.pw_gid)
    import_agy_auth(account)
    unit_changed = write(UNIT, UNIT_TEXT.encode(), 0o644)
    if unit_changed:
        run("systemctl", "daemon-reload")
    run("systemctl", "enable", "--now", UNIT.name)
    if changed or unit_changed:
        run("systemctl", "restart", UNIT.name)


def list_models(key):
    headers = {"Authorization": f"Bearer {key}"} if key else {}
    request = urllib.request.Request(BASE_URL + "/models", headers=headers)
    with HTTP.open(request, timeout=2) as response:
        return sorted(item["id"] for item in json.load(response)["data"])


def check(require_model=True):
    key = credentials()
    account = pwd.getpwnam(USER)
    private_file(CONFIG_FILE, account.pw_uid)
    actual = json.loads(CONFIG_FILE.read_text())
    if actual != config(key, actual["server"]["server-id"]):
        raise RuntimeError("Gateway config differs from the managed loopback configuration")
    if UNIT.read_text() != UNIT_TEXT:
        raise RuntimeError("Unexpected systemd unit")
    run("systemctl", "is-enabled", "--quiet", UNIT.name)
    run("systemctl", "is-active", "--quiet", UNIT.name)
    for attempt in range(10):
        try:
            models = list_models(key)
            break
        except OSError:
            if attempt == 9:
                raise
            time.sleep(0.5)
    listeners = run("ss", "-H", "-ltnp", "sport", "=", ":8317", capture=True).stdout.splitlines()
    main_pid = run("systemctl", "show", "-p", "MainPID", "--value", UNIT.name,
                   capture=True).stdout.strip()
    if (len(listeners) != 1 or listeners[0].split()[3] != "127.0.0.1:8317"
            or f"pid={main_pid}," not in listeners[0]
            or Path(f"/proc/{main_pid}/exe").resolve() != BINARY):
        raise RuntimeError("Expected only the managed CLIProxyAPI on 127.0.0.1:8317")
    try:
        list_models(None)
    except urllib.error.HTTPError as error:
        if error.code != 401:
            raise
    else:
        raise RuntimeError("Missing client key was not rejected")
    print("systemd active/enabled, 127.0.0.1:8317 only, anonymous /v1/models: HTTP 401")
    print("Models:", ", ".join(models) or "(none)")
    if MODEL not in models:
        msg = f"{MODEL} is not available. Complete Antigravity OAuth and recheck."
        if require_model:
            raise RuntimeError(msg)
        print(msg)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    if os.geteuid() != 0 or sys.platform != "linux" or platform.machine() != "x86_64":
        parser.error("requires root on x86_64 Linux with systemd")
    try:
        if args.apply:
            install()
        check(require_model=args.check)
    except (OSError, RuntimeError, subprocess.CalledProcessError, KeyError, ValueError) as error:
        sys.exit(f"CLIProxyAPI: {error}")


if __name__ == "__main__":
    main()

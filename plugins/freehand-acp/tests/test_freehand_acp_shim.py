#!/usr/bin/env python3
"""Unit tests for freehand_acp_shim using a fake child ACP process."""

from __future__ import annotations

import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest

PLUGIN_DIR = Path(__file__).resolve().parent.parent
SHIM_PATH = PLUGIN_DIR / "freehand_acp_shim.py"
sys.path.insert(0, str(PLUGIN_DIR))
import freehand_acp_shim as shim_mod  # noqa: E402
import install as install_mod  # noqa: E402


FAKE_CHILD_CODE = r'''#!/usr/bin/env python3
import json
import os
from pathlib import Path
import sys
import threading
import time

argv = sys.argv[1:]
# Parse --model, --effort, --provider, --api-base, --api-key-env
def opt(flag):
    if flag in argv:
        idx = argv.index(flag)
        if idx + 1 < len(argv):
            return argv[idx + 1]
    return None

model = opt("--model") or "gpt-6.3-astra"
effort = opt("--effort") or "high"
provider = opt("--provider") or "openai-responses"
api_base = opt("--api-base")
api_key_env = opt("--api-key-env")
sessions_dir = Path(os.environ["FAKE_SESSIONS_DIR"])
log_file = Path(os.environ["FAKE_LOG_FILE"])

with log_file.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({
        "event": "start",
        "argv": argv,
        "provider": provider,
        "model": model,
        "effort": effort,
        "api_base": api_base,
        "api_key_env": api_key_env,
        "api_key_val": os.environ.get(api_key_env) if api_key_env else None,
        "https_proxy": os.environ.get("HTTPS_PROXY"),
        "no_proxy": os.environ.get("NO_PROXY"),
    }) + "\n")

write_lock = threading.Lock()
def send(msg):
    with write_lock:
        sys.stdout.write(json.dumps(msg) + "\n")
        sys.stdout.flush()

sessions = {}
cancel_events = {}
counter = 0

def handle_prompt(rid, sid, params):
    ev = threading.Event()
    cancel_events[sid] = ev
    text = ""
    for block in params.get("prompt") or []:
        if isinstance(block, dict) and block.get("type") == "text":
            text += block.get("text", "")
    if "SLOW" in text:
        # Wait until cancelled or 5s
        cancelled = ev.wait(timeout=5.0)
        stop_reason = "cancelled" if cancelled else "end_turn"
        send({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": stop_reason}})
        return
    cfg = json.loads((sessions_dir / sid / "config.json").read_text(encoding="utf-8"))
    reply_text = f"model={cfg.get('model')} effort={cfg.get('reasoning_effort')} text={text}"
    send({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": sid,
            "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": reply_text}},
        },
    })
    send({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn"}})

for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    msg = json.loads(raw)
    method = msg.get("method")
    rid = msg.get("id")
    params = msg.get("params") or {}

    if method == "initialize":
        send({
            "jsonrpc": "2.0",
            "id": rid,
            "result": {
                "protocolVersion": 1,
                "agentInfo": {"name": "freehand", "version": "0.1.3-fake"},
                "agentCapabilities": {"loadSession": True},
                "authMethods": [],
            },
        })
    elif method == "session/new":
        counter += 1
        sid = f"sess-{counter}"
        sdir = sessions_dir / sid
        sdir.mkdir(parents=True, exist_ok=True)
        cfg_path = sdir / "config.json"
        cfg_path.write_text(json.dumps({
            "provider": provider,
            "model": model,
            "reasoning_effort": effort,
            "workdir": params.get("cwd", "/tmp"),
        }, indent=1) + "\n", encoding="utf-8")
        os.chmod(cfg_path, 0o600)
        sessions[sid] = params.get("cwd", "/tmp")
        send({"jsonrpc": "2.0", "id": rid, "result": {"sessionId": sid}})
    elif method == "session/load":
        sid = params["sessionId"]
        sessions[sid] = params.get("cwd", "/tmp")
        # Emit replay update to test suppression during internal reload vs forwarding on client load
        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": sid,
                "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "REPLAYED"}},
            },
        })
        send({"jsonrpc": "2.0", "id": rid, "result": {}})
    elif method == "session/prompt":
        sid = params["sessionId"]
        t = threading.Thread(target=handle_prompt, args=(rid, sid, params), daemon=True)
        t.start()
    elif method == "session/cancel":
        sid = params.get("sessionId")
        ev = cancel_events.get(sid)
        if ev:
            ev.set()
    else:
        if rid is not None:
            send({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": "Method not found"}})
'''


class ShimClient:
    def __init__(self, proc: subprocess.Popen[str]):
        self.proc = proc

    def send(self, msg: dict) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.write(json.dumps(msg) + "\n")
        self.proc.stdin.flush()

    def recv(self, timeout: float = 10.0) -> dict:
        assert self.proc.stdout is not None
        result: list[dict] = []

        def _read() -> None:
            line = self.proc.stdout.readline()
            if line:
                result.append(json.loads(line))

        t = threading.Thread(target=_read, daemon=True)
        t.start()
        t.join(timeout=timeout)
        if not result:
            raise TimeoutError("Timed out reading JSON-RPC message from shim")
        return result[0]

    def recv_until_id(self, rid: int | str, timeout: float = 10.0) -> tuple[dict, list[dict]]:
        notifications: list[dict] = []
        deadline = time.monotonic() + timeout
        while True:
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise TimeoutError(f"Timed out waiting for id={rid}")
            msg = self.recv(timeout=rem)
            if "id" not in msg:
                notifications.append(msg)
                continue
            if msg["id"] == rid:
                return msg, notifications

    def close(self) -> None:
        try:
            if self.proc.stdin:
                self.proc.stdin.close()
        except OSError:
            pass
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait(timeout=2)
        for stream in (self.proc.stdout, self.proc.stderr):
            try:
                if stream:
                    stream.close()
            except OSError:
                pass


class TestFreehandAcpShim(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="fh-shim-test-"))
        self.sessions_dir = self.tmp / "sessions"
        self.sessions_dir.mkdir()
        self.log_file = self.tmp / "child.log"
        self.fake_bin = self.tmp / "fake-freehand"
        self.fake_bin.write_text(FAKE_CHILD_CODE, encoding="utf-8")
        os.chmod(self.fake_bin, 0o755)
        self.clients: list[ShimClient] = []

    def tearDown(self) -> None:
        for c in self.clients:
            c.close()

    def start_shim(self, extra_args: list[str] | None = None) -> ShimClient:
        env = dict(os.environ)
        env["FAKE_SESSIONS_DIR"] = str(self.sessions_dir)
        env["FAKE_LOG_FILE"] = str(self.log_file)
        cmd = [
            sys.executable,
            str(SHIM_PATH),
            "--freehand-bin",
            str(self.fake_bin),
            "--sessions-dir",
            str(self.sessions_dir),
        ] + (extra_args or ["--family", "codex"])
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            text=True,
            encoding="utf-8",
            bufsize=1,
        )
        client = ShimClient(proc)
        self.clients.append(client)
        return client

    def read_child_starts(self) -> list[dict]:
        if not self.log_file.exists():
            return []
        return [json.loads(line) for line in self.log_file.read_text(encoding="utf-8").splitlines() if line.strip()]

    def test_codex_models_and_switch_model_and_effort(self) -> None:
        c = self.start_shim(["--family", "codex"])
        c.send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": 1, "clientCapabilities": {}}})
        r1, _ = c.recv_until_id(1)
        self.assertEqual(r1["result"]["protocolVersion"], 1)

        c.send({"jsonrpc": "2.0", "id": 2, "method": "session/new", "params": {"cwd": str(self.tmp), "mcpServers": []}})
        r2, _ = c.recv_until_id(2)
        sid = r2["result"]["sessionId"]
        self.assertEqual(r2["result"]["models"]["currentModelId"], "gpt-6.3-astra")
        model_ids = [m["modelId"] for m in r2["result"]["models"]["availableModels"]]
        self.assertIn("gpt-6.2-astra", model_ids)
        self.assertIn("gpt-6.2-sol", model_ids)
        cfg_opts = {o["id"]: o for o in r2["result"]["configOptions"]}
        self.assertEqual(cfg_opts["model"]["currentValue"], "gpt-6.3-astra")
        self.assertEqual(cfg_opts["thought_level"]["currentValue"], "medium")

        # Switch model via session/set_model
        c.send({"jsonrpc": "2.0", "id": 3, "method": "session/set_model", "params": {"sessionId": sid, "modelId": "gpt-6.2-sol"}})
        r3, notifs3 = c.recv_until_id(3)
        self.assertIn("result", r3)
        # Internal replay MUST be suppressed!
        self.assertEqual(notifs3, [])

        # Verify config.json updated atomically & mode 0600 preserved
        cfg_path = self.sessions_dir / sid / "config.json"
        self.assertEqual(stat.S_IMODE(os.stat(cfg_path).st_mode), 0o600)
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        self.assertEqual(cfg["model"], "gpt-6.2-sol")
        self.assertEqual(cfg["reasoning_effort"], "medium")

        # Switch effort via session/set_config_option
        c.send({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "session/set_config_option",
            "params": {"sessionId": sid, "configId": "thought_level", "value": "high"},
        })
        r4, notifs4 = c.recv_until_id(4)
        self.assertEqual(notifs4, [])
        opts4 = {o["id"]: o for o in r4["result"]["configOptions"]}
        self.assertEqual(opts4["model"]["currentValue"], "gpt-6.2-sol")
        self.assertEqual(opts4["thought_level"]["currentValue"], "high")

        # Prompt uses new model + effort
        c.send({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "session/prompt",
            "params": {"sessionId": sid, "prompt": [{"type": "text", "text": "hello"}]},
        })
        r5, notifs5 = c.recv_until_id(5)
        self.assertEqual(r5["result"]["stopReason"], "end_turn")
        texts = [n["params"]["update"]["content"]["text"] for n in notifs5]
        self.assertTrue(any("model=gpt-6.2-sol effort=high" in t for t in texts))

        starts = self.read_child_starts()
        self.assertEqual(len(starts), 3)
        self.assertEqual(starts[0]["model"], "gpt-6.3-astra")
        self.assertEqual(starts[1]["model"], "gpt-6.2-sol")
        self.assertEqual(starts[2]["effort"], "high")

    def test_reject_switch_during_active_prompt_and_allow_cancel(self) -> None:
        c = self.start_shim(["--family", "codex"])
        c.send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": 1, "clientCapabilities": {}}})
        c.recv_until_id(1)
        c.send({"jsonrpc": "2.0", "id": 2, "method": "session/new", "params": {"cwd": str(self.tmp), "mcpServers": []}})
        r2, _ = c.recv_until_id(2)
        sid = r2["result"]["sessionId"]

        # Start slow prompt
        c.send({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "session/prompt",
            "params": {"sessionId": sid, "prompt": [{"type": "text", "text": "SLOW"}]},
        })
        time.sleep(0.1)

        # Model switch during active prompt MUST fail immediately without touching config.json
        c.send({"jsonrpc": "2.0", "id": 11, "method": "session/set_model", "params": {"sessionId": sid, "modelId": "gpt-6.2-sol"}})
        r11, _ = c.recv_until_id(11, timeout=2.0)
        self.assertIn("error", r11)
        self.assertEqual(r11["error"]["code"], -32000)
        cfg = json.loads((self.sessions_dir / sid / "config.json").read_text(encoding="utf-8"))
        self.assertEqual(cfg["model"], "gpt-6.3-astra")

        # session/cancel MUST pass through immediately and cancel prompt 10
        c.send({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": sid}})
        r10, _ = c.recv_until_id(10, timeout=3.0)
        self.assertEqual(r10["result"]["stopReason"], "cancelled")

    def test_reject_malformed_config_json_without_modifying_file(self) -> None:
        c = self.start_shim(["--family", "codex"])
        c.send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": 1, "clientCapabilities": {}}})
        c.recv_until_id(1)
        c.send({"jsonrpc": "2.0", "id": 2, "method": "session/new", "params": {"cwd": str(self.tmp), "mcpServers": []}})
        r2, _ = c.recv_until_id(2)
        sid = r2["result"]["sessionId"]

        # Corrupt config.json schema (remove reasoning_effort)
        cfg_path = self.sessions_dir / sid / "config.json"
        unexpected = '{"workdir": "/tmp", "unexpected_schema": true}\n'
        cfg_path.write_text(unexpected, encoding="utf-8")

        c.send({"jsonrpc": "2.0", "id": 3, "method": "session/set_model", "params": {"sessionId": sid, "modelId": "gpt-6.2-sol"}})
        r3, _ = c.recv_until_id(3)
        self.assertIn("error", r3)
        self.assertEqual(r3["error"]["code"], -32002)
        # File MUST remain completely untouched
        self.assertEqual(cfg_path.read_text(encoding="utf-8"), unexpected)
        # Child was NOT restarted
        self.assertEqual(len(self.read_child_starts()), 1)

    def test_client_session_load_forwards_replay_and_reads_saved_model(self) -> None:
        c = self.start_shim(["--family", "codex"])
        c.send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": 1, "clientCapabilities": {}}})
        c.recv_until_id(1)

        sid = "existing-sess-1"
        sdir = self.sessions_dir / sid
        sdir.mkdir()
        (sdir / "config.json").write_text(
            json.dumps({"provider": "openai-responses", "model": "gpt-6.2-sol", "reasoning_effort": "low", "workdir": str(self.tmp)}),
            encoding="utf-8",
        )

        c.send({"jsonrpc": "2.0", "id": 2, "method": "session/load", "params": {"sessionId": sid, "cwd": str(self.tmp), "mcpServers": []}})
        r2, notifs2 = c.recv_until_id(2)
        self.assertEqual(r2["result"]["models"]["currentModelId"], "gpt-6.2-sol")
        opts = {o["id"]: o for o in r2["result"]["configOptions"]}
        self.assertEqual(opts["thought_level"]["currentValue"], "low")
        self.assertTrue(any(n["params"]["update"]["content"]["text"] == "REPLAYED" for n in notifs2))

    def test_gemini_family_api_key_file_env_not_argv(self) -> None:
        key_file = self.tmp / "client.key"
        key_file.write_text("super-secret-test-key\n", encoding="utf-8")
        os.chmod(key_file, 0o600)

        c = self.start_shim([
            "--family", "gemini",
            "--api-base", "http://127.0.0.1:8317/v1",
            "--api-key-env", "CLIPROXYAPI_API_KEY",
            "--api-key-file", str(key_file),
        ])
        c.send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": 1, "clientCapabilities": {}}})
        c.recv_until_id(1)
        c.send({"jsonrpc": "2.0", "id": 2, "method": "session/new", "params": {"cwd": str(self.tmp), "mcpServers": []}})
        r2, _ = c.recv_until_id(2)
        self.assertEqual(r2["result"]["models"]["currentModelId"], "gemini-4-neon")
        model_ids = [m["modelId"] for m in r2["result"]["models"]["availableModels"]]
        self.assertEqual(model_ids, ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"])
        opts = {o["id"]: o for o in r2["result"]["configOptions"]}
        self.assertIn("thought_level", opts)
        self.assertEqual(opts["thought_level"]["currentValue"], "medium")
        self.assertEqual([o["value"] for o in opts["thought_level"]["options"]], ["low", "medium", "high", "xhigh"])

        sid = r2["result"]["sessionId"]
        c.send({"jsonrpc": "2.0", "id": 3, "method": "session/set_config_option",
                "params": {"sessionId": sid, "configId": "thought_level", "value": "high"}})
        r3, _ = c.recv_until_id(3)
        self.assertNotIn("error", r3)
        saved = json.loads((self.sessions_dir / sid / "config.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["model"], "gemini-4-neon-high")
        self.assertEqual(saved["reasoning_effort"], "high")

        starts = self.read_child_starts()
        self.assertEqual(len(starts), 2)
        self.assertEqual(starts[0]["provider"], "openai-chat")
        self.assertEqual(starts[0]["api_base"], "http://127.0.0.1:8317/v1")
        self.assertEqual(starts[0]["api_key_env"], "CLIPROXYAPI_API_KEY")
        self.assertEqual(starts[0]["api_key_val"], "super-secret-test-key")
        self.assertNotIn("super-secret-test-key", " ".join(starts[0]["argv"]))

    def test_check_detects_sha_mismatch(self) -> None:
        ok, info = shim_mod.run_check(str(self.fake_bin), pinned_sha="deadbeef")
        self.assertFalse(ok)
        self.assertEqual(info["pinnedSha"], "deadbeef")

    def test_agent_env_file_passed_to_child_and_api_key_file_takes_precedence(self) -> None:
        env_file = self.tmp / "agent.env"
        env_file.write_text(
            "# comment\n"
            "HTTPS_PROXY=http://" "proxy-user:proxy-pass@127.0.0.1:8888\n"
            "export NO_PROXY='localhost,127.0.0.1'\n"
            "CLIPROXYAPI_API_KEY=from-agent-env\n",
            encoding="utf-8",
        )
        os.chmod(env_file, 0o600)
        key_file = self.tmp / "client.key"
        key_file.write_text("from-key-file\n", encoding="utf-8")
        os.chmod(key_file, 0o600)

        c = self.start_shim([
            "--family", "gemini",
            "--api-base", "http://127.0.0.1:8317/v1",
            "--api-key-env", "CLIPROXYAPI_API_KEY",
            "--api-key-file", str(key_file),
            "--env-file", str(env_file),
        ])
        c.send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": 1, "clientCapabilities": {}}})
        c.recv_until_id(1)
        c.send({"jsonrpc": "2.0", "id": 2, "method": "session/new", "params": {"cwd": str(self.tmp), "mcpServers": []}})
        c.recv_until_id(2)

        starts = self.read_child_starts()
        self.assertEqual(len(starts), 1)
        self.assertEqual(starts[0]["https_proxy"], "http://" "proxy-user:proxy-pass@127.0.0.1:8888")
        self.assertEqual(starts[0]["no_proxy"], "localhost,127.0.0.1")
        self.assertEqual(starts[0]["api_key_val"], "from-key-file")

    def test_install_sync_agent_env_filters_proxies_sets_0600_and_hides_values(self) -> None:
        codex_env = self.tmp / "codex.env"
        secret_proxy = "http://" "user:supersecret@10.0.0.1:3128"
        codex_env.write_text(
            f"HTTPS_PROXY={secret_proxy}\n"
            "NO_PROXY=localhost,127.0.0.1\n"
            "OPENAI_API_KEY=should-not-be-copied\n",
            encoding="utf-8",
        )
        agent_env = self.tmp / "freehand" / "agent.env"
        agent_env.parent.mkdir(parents=True)
        agent_env.write_text("CUSTOM_VAR=keep-me\n", encoding="utf-8")
        os.chmod(agent_env, 0o644)

        before = install_mod.check_agent_env(codex_env, agent_env)
        self.assertFalse(before["ok"])
        self.assertIn("HTTPS_PROXY", before["missingOrOutdatedKeys"])
        self.assertNotIn(secret_proxy, json.dumps(before))

        after = install_mod.sync_agent_env(codex_env, agent_env)
        self.assertTrue(after["ok"])
        self.assertEqual(stat.S_IMODE(agent_env.stat().st_mode), 0o600)
        self.assertNotIn(secret_proxy, json.dumps(after))
        parsed = shim_mod.load_env_file(agent_env)
        self.assertEqual(parsed.get("HTTPS_PROXY"), secret_proxy)
        self.assertEqual(parsed.get("NO_PROXY"), "localhost,127.0.0.1")
        self.assertEqual(parsed.get("CUSTOM_VAR"), "keep-me")
        self.assertNotIn("OPENAI_API_KEY", parsed)

    def test_install_check_agent_env_ok_when_no_codex_proxy(self) -> None:
        codex_env = self.tmp / "missing.env"
        agent_env = self.tmp / "missing-agent.env"
        info = install_mod.check_agent_env(codex_env, agent_env)
        self.assertTrue(info["ok"])
        self.assertFalse(info["exists"])


if __name__ == "__main__":
    unittest.main()

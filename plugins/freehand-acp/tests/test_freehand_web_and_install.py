#!/usr/bin/env python3
from __future__ import annotations

import http.server
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import threading
import unittest

PLUGIN_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PLUGIN_DIR))

import freehand_web as fw  # noqa: E402
import install as inst  # noqa: E402


class _MockHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: object) -> None:
        return

    def do_GET(self) -> None:
        if self.path == "/v1/models":
            if self.headers.get("Authorization") != "Bearer test-secret-key":
                self.send_response(401)
                self.end_headers()
                return
            payload = {"data": [{"id": "gemini-3-flash"}, {"id": "gemini-4-neon"}]}
            body = json.dumps(payload).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path == "/page":
            html = (
                "<html><head><title>Sample Page</title><style>body{color:red}</style></head>"
                "<body><script>evil()</script><h1>Hello Freehand</h1>"
                "<p>This is clean extracted text with plenty of words so it is not treated as empty "
                "or blocked by an anti-bot interstitial page. " + ("word " * 60) + "</p></body></html>"
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(html)
            return
        self.send_response(404)
        self.end_headers()

    def do_POST(self) -> None:
        if self.path.startswith("/v1beta/models/") and self.path.endswith(":generateContent"):
            if self.headers.get("x-goog-api-key") != "test-secret-key":
                self.send_response(401)
                self.end_headers()
                return
            length = int(self.headers.get("Content-Length") or 0)
            req_body = json.loads(self.rfile.read(length).decode("utf-8"))
            if "gemini-nano-banana-3" in self.path:
                import base64
                resp = {
                    "candidates": [{
                        "content": {"parts": [
                            {"text": "Generated image"},
                            {"inlineData": {"mimeType": "image/png", "data": base64.b64encode(b"\x89PNGmock").decode("ascii")}}
                        ]}
                    }]
                }
                body = json.dumps(resp).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)
                return
            assert req_body.get("tools") == [{"googleSearch": {}}]
            resp = {
                "candidates": [
                    {
                        "content": {
                            "parts": [
                                {"thought": True, "text": "internal thought"},
                                {"text": "Answer from mock search."},
                            ]
                        },
                        "groundingMetadata": {
                            "webSearchQueries": ["mock query"],
                            "groundingChunks": [
                                {"web": {"title": "example.com", "uri": "https://example.com/article"}}
                            ],
                        },
                    }
                ]
            }
            body = json.dumps(resp).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.end_headers()


class TestFreehandWebAndInstall(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _MockHandler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()

    def test_web_check_and_search_against_mock_gateway(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            key_file = Path(td) / "client.key"
            key_file.write_text("test-secret-key\n", encoding="utf-8")
            base = f"http://127.0.0.1:{self.port}"

            ok, info = fw.run_check(api_base=base, api_key_file=str(key_file))
            self.assertTrue(ok)
            self.assertTrue(info["fastModelAvailable"])
            self.assertTrue(info["deepModelAvailable"])

            res = fw.run_search("test query", api_base=base, api_key_file=str(key_file), resolve=False)
            self.assertTrue(res["ok"])
            self.assertEqual(res["answer"], "Answer from mock search.")
            self.assertEqual(res["searchQueries"], ["mock query"])
            self.assertEqual(res["sources"][0]["url"], "https://example.com/article")

    def test_web_fetch_direct_strips_scripts_and_styles(self) -> None:
        url = f"http://127.0.0.1:{self.port}/page"
        res = fw.run_fetch(url, mode="direct", max_chars=2000)
        self.assertTrue(res["ok"])
        self.assertEqual(res["title"], "Sample Page")
        self.assertIn("Hello Freehand", res["content"])
        self.assertNotIn("evil()", res["content"])
        self.assertNotIn("color:red", res["content"])

    def test_ddg_parser_extracts_uddg_urls(self) -> None:
        html = (
            '<a class="result-link" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fgithub.com%2Fmicrosoft%2FFreeHand">FreeHand</a>'
            '<td class="result-snippet">Minimal agent harness</td>'
        )
        parser = fw._DdgLiteParser()
        parser.feed(html)
        self.assertEqual(len(parser.results), 1)
        self.assertEqual(parser.results[0]["url"], "https://github.com/microsoft/FreeHand")
        self.assertEqual(parser.results[0]["snippet"], "Minimal agent harness")

    def test_install_sync_config_preserves_user_keys_and_sets_0600(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            cfg_path = root / "config.json"
            cfg_path.write_text(json.dumps({"custom_flag": True, "mcp_servers": {"mine": {"url": "http://x"}}}), encoding="utf-8")

            res = inst.sync_freehand_config(cfg_path, home_dir=root)
            self.assertTrue(res["ok"])
            mode = stat.S_IMODE(cfg_path.stat().st_mode)
            self.assertEqual(mode, 0o600)
            saved = json.loads(cfg_path.read_text(encoding="utf-8"))
            self.assertTrue(saved["custom_flag"])
            self.assertEqual(saved["mcp_servers"]["mine"]["url"], "http://x")
            self.assertGreaterEqual(saved["bash_timeout_s"], inst.DEFAULT_BASH_TIMEOUT_S)

    def test_install_agents_md_respects_user_override(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            agents_path = Path(td) / "AGENTS.md"
            r1 = inst.sync_agents_md(agents_path)
            self.assertTrue(r1["ok"])
            self.assertTrue(r1["managed"])

            agents_path.write_text("# My custom instructions\n", encoding="utf-8")
            r2 = inst.sync_agents_md(agents_path)
            self.assertTrue(r2["ok"])
            self.assertFalse(r2["managed"])
            self.assertEqual(agents_path.read_text(encoding="utf-8"), "# My custom instructions\n")

    def test_install_skills_bundles_and_links_local_skills(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            local_skill = home / ".claude" / "skills" / "telegram-cli"
            local_skill.mkdir(parents=True)
            (local_skill / "SKILL.md").write_text("---\nname: telegram-cli\ndescription: test\n---\n", encoding="utf-8")

            skills_dir = home / ".freehand" / "skills"
            res = inst.sync_skills(skills_dir, home_dir=home)
            self.assertTrue(res["ok"])
            self.assertTrue(res["bundled"]["web-search"])
            self.assertTrue(res["bundled"]["context-mode"])
            self.assertTrue(res["linked"]["telegram-cli"])
            self.assertTrue((skills_dir / "telegram-cli").is_symlink())



    def test_web_image_generation_saves_bytes(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            key_file = Path(td) / "client.key"
            key_file.write_text("test-secret-key\n", encoding="utf-8")
            out_img = Path(td) / "out.png"
            base = f"http://127.0.0.1:{self.port}"
            res = fw.run_image("draw icon", out_path=str(out_img), api_base=base, api_key_file=str(key_file))
            self.assertTrue(res["ok"])
            self.assertEqual(out_img.read_bytes(), b"\x89PNGmock")
            self.assertEqual(res["mimeType"], "image/png")

    def test_gemini_wire_model_and_effort_mapping(self) -> None:
        import freehand_acp_shim as shim
        models, default_model, efforts, default_effort = shim.parse_models_spec("gemini", None, None, None, None)
        self.assertEqual([m["id"] for m in models], ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"])
        self.assertEqual(default_model, "gemini-4-neon")
        self.assertEqual([e["value"] for e in efforts], ["low", "medium", "high", "xhigh"])
        self.assertEqual(default_effort, "medium")

        self.assertEqual(shim.resolve_wire_model("gemini", "gemini-4-neon", "high"), "gemini-4-neon-high")
        self.assertEqual(shim.resolve_wire_model("gemini", "gemini-4-carbon", "xhigh"), "gemini-4-carbon-high")
        self.assertEqual(shim.resolve_wire_model("gemini", "gemini-4-hydrogen", "low"), "gemini-4-hydrogen-low")
        self.assertEqual(shim.split_wire_model("gemini", "gemini-4-neon-xhigh", None), ("gemini-4-neon", "xhigh"))
        self.assertEqual(shim.split_wire_model("gemini", "gemini-4-neon", "high"), ("gemini-4-neon", "high"))


if __name__ == "__main__":
    unittest.main()

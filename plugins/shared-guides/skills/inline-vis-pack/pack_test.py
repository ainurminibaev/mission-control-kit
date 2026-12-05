"""Tests for pack.py: python3 -I pack_test.py"""
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

PACK = Path(__file__).with_name("pack.py")
PNG = bytes.fromhex(
    "89504e470d0a1a0a0000000d4948445200000001000000010806000000"
    "1f15c4890000000d49444154789c6360f8cfc0f01f0005000201f5c3f3d40000000049454e44ae426082"
)


def run(page: Path, *args: str, env: dict | None = None):
    return subprocess.run([sys.executable, "-I", str(PACK), str(page), *args],
                          capture_output=True, text=True, env=env or os.environ.copy())


class PackTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.dir = self.tmp / "06. сайт" / "hero-прототипы"
        (self.dir / "png").mkdir(parents=True)
        (self.dir / "css").mkdir()
        (self.dir / "png" / "x.png").write_bytes(PNG)
        (self.dir / "png" / "кадр 1.png").write_bytes(PNG)
        (self.dir / "css" / "a.css").write_text(".h{background:url('../png/x.png')}", "utf-8")
        (self.dir / "app.js").write_text("window.ok = 1;", "utf-8")
        (self.dir / "index.html").write_text(
            '<link rel="stylesheet" href="css/a.css">'
            '<style>.b{background-image:url(png/x.png)}</style>'
            '<img src="png/x.png" alt="a">'
            '<img src="png/%D0%BA%D0%B0%D0%B4%D1%80%201.png">'
            '<img srcset="png/x.png 1x, png/x.png 2x">'
            '<div style="background:url(png/x.png)"></div>'
            '<img src="https://example.com/a.png"><img src="png/missing.png">'
            '<a href="other.html">next</a>'
            '<script src="app.js"></script>', "utf-8")

    def test_inlines_neighbours(self):
        out = self.tmp / "out.html"
        r = run(self.dir / "index.html", "-o", str(out))
        self.assertEqual(r.returncode, 0, r.stderr)
        html = out.read_text("utf-8")
        self.assertNotIn('src="png/x.png"', html)
        self.assertNotIn("кадр", html)
        self.assertNotIn("%D0%BA", html)
        self.assertNotIn("css/a.css", html)
        self.assertNotIn("url(png/x.png)", html)
        self.assertNotIn("../png/x.png", html)
        self.assertIn("window.ok = 1;", html)
        self.assertNotIn('src="app.js"', html)
        self.assertEqual(len(re.findall(r"data:image/", html)), 7)
        self.assertIn('src="https://example.com/a.png"', html)
        self.assertIn('href="other.html"', html)
        self.assertIn("missing.png", r.stderr)

    def test_default_goes_to_thread_storage(self):
        env = os.environ.copy()
        env["BB_THREAD_STORAGE"] = str(self.tmp / "storage")
        r = run(self.dir / "index.html", env=env)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip().splitlines()[-1], str(self.tmp / "storage" / "inline-vis" / "index.html"))

    def test_size_limit(self):
        out = self.tmp / "big.html"
        r = run(self.dir / "index.html", "-o", str(out), "--limit-mb", "0.0001")
        self.assertEqual(r.returncode, 3)
        self.assertFalse(out.exists())
        self.assertIn("inline-vis limit", r.stderr)


if __name__ == "__main__":
    unittest.main()

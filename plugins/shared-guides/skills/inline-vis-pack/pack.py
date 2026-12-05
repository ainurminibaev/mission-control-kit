#!/usr/bin/env python3
"""Pack an HTML page and its neighbouring files into one self-contained HTML.

inline-vis draws a workspace page in a sandboxed srcdoc iframe; when BB is
opened remotely, relative <img>/CSS/JS requests from that frame go without the
login cookie and get 401. A page with everything inlined as data: URIs shows
the same way locally and remotely.

Usage:
  pack.py PAGE.html [-o OUT.html] [--max-width 1600] [--quality 82] [--limit-mb 5]

Without -o the result goes to $BB_THREAD_STORAGE/inline-vis/<name>.html (or
next to the page as <name>.packed.html when there is no thread storage). The
last line printed is the path to show with inline-vis.
"""
from __future__ import annotations

import argparse
import base64
import io
import mimetypes
import os
import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

LIMIT_DEFAULT_MB = 5  # inline-vis MAX_PREVIEW_BYTES (BB 0.51.0)
RASTER = {"image/png", "image/jpeg", "image/webp", "image/bmp", "image/tiff"}


class Packer:
    def __init__(self, max_width: int, quality: int):
        self.max_width = max_width
        self.quality = quality
        self.missing: list[str] = []
        self.packed: dict[Path, str] = {}
        try:
            from PIL import Image  # noqa: F401
            self.pil = True
        except Exception:
            self.pil = False

    # --- helpers -------------------------------------------------------
    @staticmethod
    def local(ref: str) -> bool:
        ref = ref.strip()
        if not ref or ref.startswith(("#", "data:", "blob:", "javascript:", "mailto:", "about:", "//")):
            return False
        return urlsplit(ref).scheme == ""

    def resolve(self, base: Path, ref: str) -> Path | None:
        path = unquote(urlsplit(ref.strip()).path)
        if not path:
            return None
        target = (base / path.lstrip("/")) if not path.startswith("/") else None
        if target is None or not target.is_file():
            self.missing.append(ref.strip())
            return None
        return target.resolve()

    def image_bytes(self, path: Path, mime: str) -> tuple[bytes, str]:
        data = path.read_bytes()
        if not self.pil or mime not in RASTER:
            return data, mime
        from PIL import Image
        with Image.open(io.BytesIO(data)) as im:
            im.load()
            if self.max_width and im.width > self.max_width:
                h = round(im.height * self.max_width / im.width)
                im = im.resize((self.max_width, h), Image.LANCZOS)
            out = io.BytesIO()
            if im.mode not in ("RGB", "RGBA"):
                im = im.convert("RGBA" if "A" in im.getbands() else "RGB")
            im.save(out, "WEBP", quality=self.quality, method=6)
            webp = out.getvalue()
        return (webp, "image/webp") if len(webp) < len(data) else (data, mime)

    def data_uri(self, path: Path) -> str:
        if path in self.packed:
            return self.packed[path]
        mime = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        if mime == "text/css":
            body, mime = self.css(path.read_text("utf-8"), path.parent).encode("utf-8"), "text/css"
        elif mime.startswith("image/"):
            body, mime = self.image_bytes(path, mime)
        else:
            body = path.read_bytes()
        uri = f"data:{mime};base64,{base64.b64encode(body).decode('ascii')}"
        self.packed[path] = uri
        return uri

    def ref(self, base: Path, ref: str) -> str:
        if not self.local(ref):
            return ref
        target = self.resolve(base, ref)
        return self.data_uri(target) if target else ref

    # --- rewriting -----------------------------------------------------
    def css(self, text: str, base: Path) -> str:
        def url(m: re.Match) -> str:
            q, ref = m.group(1), m.group(2)
            return f"url({q}{self.ref(base, ref)}{q})"
        text = re.sub(r"url\(\s*([\"']?)([^\"')]+)\1\s*\)", url, text)

        def imp(m: re.Match) -> str:
            ref = m.group(2)
            if not self.local(ref):
                return m.group(0)
            target = self.resolve(base, ref)
            return self.css(target.read_text("utf-8"), target.parent) if target else m.group(0)
        return re.sub(r"@import\s+([\"'])([^\"']+)\1\s*;", imp, text)

    def srcset(self, base: Path, value: str) -> str:
        parts = []
        for item in value.split(","):
            bits = item.strip().split(None, 1)
            if bits:
                bits[0] = self.ref(base, bits[0])
                parts.append(" ".join(bits))
        return ", ".join(parts)

    def html(self, text: str, base: Path) -> str:
        # <link rel="stylesheet" href="x.css"> -> <style>…</style>
        def link(m: re.Match) -> str:
            tag = m.group(0)
            if not re.search(r"rel\s*=\s*[\"']?[^\"'>]*stylesheet", tag, re.I):
                return attr_sub(tag)
            href = re.search(r"href\s*=\s*([\"'])(.*?)\1", tag, re.I | re.S)
            if not href or not self.local(href.group(2)):
                return tag
            target = self.resolve(base, href.group(2))
            if not target:
                return tag
            return f"<style>{self.css(target.read_text('utf-8'), target.parent)}</style>"

        # <script src="x.js"></script> -> inline script
        def script(m: re.Match) -> str:
            open_tag = m.group(1)
            src = re.search(r"\ssrc\s*=\s*([\"'])(.*?)\1", open_tag, re.I | re.S)
            if not src or not self.local(src.group(2)):
                return m.group(0)
            target = self.resolve(base, src.group(2))
            if not target:
                return m.group(0)
            body = target.read_text("utf-8").replace("</script", "<\\/script")
            open_tag = open_tag.replace(src.group(0), "")
            return f"{open_tag}{body}</script>"

        def style_block(m: re.Match) -> str:
            return m.group(1) + self.css(m.group(2), base) + m.group(3)

        def attr_sub(tag: str) -> str:
            def plain(a: re.Match) -> str:
                return f"{a.group(1)}={a.group(2)}{self.ref(base, a.group(3))}{a.group(2)}"
            tag = re.sub(r"(\s(?:src|poster|data-src))\s*=\s*([\"'])(.*?)\2", plain, tag, flags=re.I | re.S)
            tag = re.sub(r"(\s(?:srcset|data-srcset))\s*=\s*([\"'])(.*?)\2",
                         lambda a: f"{a.group(1)}={a.group(2)}{self.srcset(base, a.group(3))}{a.group(2)}",
                         tag, flags=re.I | re.S)
            tag = re.sub(r"(\shref)\s*=\s*([\"'])(.*?)\2",
                         lambda a: a.group(0) if not re.match(r"<(?:link|image|use)\b", tag, re.I)
                         else f"{a.group(1)}={a.group(2)}{self.ref(base, a.group(3))}{a.group(2)}",
                         tag, flags=re.I | re.S)
            tag = re.sub(r"(\sstyle)\s*=\s*([\"'])(.*?)\2",
                         lambda a: f"{a.group(1)}={a.group(2)}{self.css(a.group(3), base)}{a.group(2)}",
                         tag, flags=re.I | re.S)
            return tag

        text = re.sub(r"(<script\b[^>]*>)\s*</script>", script, text, flags=re.I)
        text = re.sub(r"(<style\b[^>]*>)(.*?)(</style>)", style_block, text, flags=re.I | re.S)
        text = re.sub(r"<link\b[^>]*>", link, text, flags=re.I)
        text = re.sub(r"<(?:img|source|video|audio|input|image|use|iframe|embed|object|track|div|section|span|a|header|footer|main|figure|td|th|li|p|body|button)\b[^>]*>",
                      lambda m: attr_sub(m.group(0)), text, flags=re.I)
        return text


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("page")
    ap.add_argument("-o", "--out")
    ap.add_argument("--max-width", type=int, default=1600, help="downscale raster images wider than this (0 = keep)")
    ap.add_argument("--quality", type=int, default=82, help="WebP quality for re-encoded images")
    ap.add_argument("--limit-mb", type=float, default=LIMIT_DEFAULT_MB)
    a = ap.parse_args()

    page = Path(a.page).resolve()
    if not page.is_file():
        print(f"pack: no such file: {page}", file=sys.stderr)
        return 2
    p = Packer(a.max_width, a.quality)
    out_text = p.html(page.read_text("utf-8"), page.parent)

    if a.out:
        out = Path(a.out)
    elif os.environ.get("BB_THREAD_STORAGE"):
        out = Path(os.environ["BB_THREAD_STORAGE"]) / "inline-vis" / f"{page.stem}.html"
    else:
        out = page.with_name(f"{page.stem}.packed.html")
    out.parent.mkdir(parents=True, exist_ok=True)

    size = len(out_text.encode("utf-8"))
    limit = int(a.limit_mb * 1024 * 1024)
    for ref in dict.fromkeys(p.missing):
        print(f"pack: warning: not found, left as is: {ref}", file=sys.stderr)
    if not p.pil:
        print("pack: warning: Pillow not installed, images embedded without recompression", file=sys.stderr)
    if size > limit:
        print(f"pack: result is {size/1048576:.1f} MB, inline-vis limit is {a.limit_mb:g} MB. "
              f"Try --max-width 1000 --quality 70, or split the page.", file=sys.stderr)
        return 3
    out.write_text(out_text, "utf-8")
    print(f"pack: {len(p.packed)} files inlined, {size/1048576:.2f} MB")
    print(out)
    return 0


if __name__ == "__main__":
    sys.exit(main())

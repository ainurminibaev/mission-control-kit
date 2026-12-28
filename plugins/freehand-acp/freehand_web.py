#!/usr/bin/env python3
"""Web search & page fetch CLI for Microsoft Freehand (stdlib-only).

Uses the local CLIProxyAPI Antigravity gateway (/v1beta Gemini Google Search
Grounding) for fast, captcha-free web search with parallel redirect resolution,
and smart multi-stage page fetching (direct HTTP -> Jina Reader -> Google
Search grounding fallback for anti-bot/Reddit pages).

Subcommands:
  freehand-web search "<query>" [--deep] [--model MODEL] [--max-sources N] [--no-resolve] [--json]
  freehand-web fetch  "<url>"   [--max-chars N] [--mode auto|direct|jina|search] [--raw] [--json]
  freehand-web check  [--json]
"""

from __future__ import annotations

import argparse
import base64
import mimetypes
from concurrent.futures import ThreadPoolExecutor, as_completed
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from typing import Any
import urllib.error
import urllib.parse
import urllib.request

VERSION = "0.2.0"
DEFAULT_API_BASE = "http://127.0.0.1:8317"
DEFAULT_API_KEY_FILE = "/etc/cliproxyapi/client.key"
DEFAULT_FAST_MODEL = "gemini-3-flash"
DEFAULT_DEEP_MODEL = "gemini-4-neon"
DEFAULT_IMAGE_MODEL = "gemini-nano-banana-3"
DEFAULT_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

SEARCH_SYSTEM_INSTRUCTION = (
    "You are a concise, factual web research assistant. Always use Google Search "
    "to find up-to-date information. Give a direct, well-structured answer with "
    "concrete facts, numbers, dates, and URLs or site names when available. "
    "Respond in the same language as the user's query. Do not add filler."
)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> None:
        return None


class _TextExtractor(HTMLParser):
    SKIP_TAGS = frozenset({"script", "style", "noscript", "svg", "iframe", "template", "head"})
    BLOCK_TAGS = frozenset({
        "p", "div", "br", "li", "tr", "td", "th", "h1", "h2", "h3", "h4", "h5", "h6",
        "section", "article", "header", "footer", "main", "blockquote", "pre", "hr",
    })

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._skip_depth = 0
        self._in_title = False
        self.title_parts: list[str] = []
        self.chunks: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        if t == "title":
            self._in_title = True
        if t in self.SKIP_TAGS:
            self._skip_depth += 1
        elif self._skip_depth == 0 and t in self.BLOCK_TAGS:
            self.chunks.append("\n")

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t == "title":
            self._in_title = False
        if t in self.SKIP_TAGS and self._skip_depth > 0:
            self._skip_depth -= 1
        elif self._skip_depth == 0 and t in self.BLOCK_TAGS:
            self.chunks.append("\n")

    def handle_data(self, data: str) -> None:
        if self._in_title:
            self.title_parts.append(data)
        if self._skip_depth == 0:
            self.chunks.append(data)

    def result(self) -> tuple[str, str]:
        title = " ".join("".join(self.title_parts).split()).strip()
        raw = "".join(self.chunks)
        lines = [" ".join(line.split()) for line in raw.splitlines()]
        cleaned_lines: list[str] = []
        prev_blank = False
        for line in lines:
            if not line:
                if not prev_blank and cleaned_lines:
                    cleaned_lines.append("")
                prev_blank = True
            else:
                cleaned_lines.append(line)
                prev_blank = False
        return title, "\n".join(cleaned_lines).strip()


def _is_local_url(url: str) -> bool:
    host = (urllib.parse.urlparse(url).hostname or "").lower()
    return host in ("127.0.0.1", "localhost", "::1")


def _make_opener(url: str, *, follow_redirects: bool = True) -> urllib.request.OpenerDirector:
    handlers: list[Any] = []
    if _is_local_url(url):
        # Never send local gateway traffic through HTTP_PROXY/HTTPS_PROXY (e.g. Codex agent.env).
        handlers.append(urllib.request.ProxyHandler({}))
    if not follow_redirects:
        handlers.append(_NoRedirect())
    return urllib.request.build_opener(*handlers)


def resolve_api_base(explicit: str | None = None) -> str:
    base = explicit or os.environ.get("FREEHAND_WEB_API_BASE") or DEFAULT_API_BASE
    base = base.rstrip("/")
    if base.endswith("/v1"):
        base = base[:-3]
    return base


def resolve_api_key(explicit_file: str | None = None) -> str | None:
    if explicit_file:
        p = Path(explicit_file).expanduser()
        try:
            if p.is_file():
                val = p.read_text(encoding="utf-8").strip()
                if val:
                    return val
        except OSError:
            pass
        return None
    env_key = os.environ.get("CLIPROXYAPI_API_KEY") or os.environ.get("FREEHAND_WEB_API_KEY")
    if env_key and env_key.strip():
        return env_key.strip()
    key_file = os.environ.get("FREEHAND_WEB_API_KEY_FILE") or DEFAULT_API_KEY_FILE
    p = Path(key_file).expanduser()
    try:
        if p.is_file():
            val = p.read_text(encoding="utf-8").strip()
            if val:
                return val
    except OSError:
        pass
    return None


def _resolve_redirect_url(uri: str, timeout: float = 4.0) -> str:
    if not uri or "vertexaisearch.cloud.google.com/grounding-api-redirect/" not in uri:
        return uri
    opener = _make_opener(uri, follow_redirects=False)
    for method in ("HEAD", "GET"):
        req = urllib.request.Request(uri, method=method, headers={"User-Agent": DEFAULT_UA})
        try:
            with opener.open(req, timeout=timeout) as resp:
                loc = resp.headers.get("Location") or resp.headers.get("location")
                if loc:
                    return loc
                return uri
        except urllib.error.HTTPError as exc:
            loc = exc.headers.get("Location") or exc.headers.get("location") if exc.headers else None
            if loc:
                return loc
            if method == "HEAD" and exc.code in (400, 405):
                continue
            return uri
        except Exception:
            return uri
    return uri


def _resolve_sources_parallel(chunks: list[dict[str, Any]], *, resolve: bool, max_sources: int) -> list[dict[str, str]]:
    raw_items: list[tuple[str, str]] = []
    seen_raw: set[str] = set()
    for ch in chunks:
        web = ch.get("web") if isinstance(ch, dict) else None
        if not isinstance(web, dict):
            continue
        uri = str(web.get("uri") or "").strip()
        title = str(web.get("title") or "").strip()
        if not uri or uri in seen_raw:
            continue
        seen_raw.add(uri)
        raw_items.append((title, uri))
        if len(raw_items) >= max_sources * 2:
            break

    resolved_map: dict[str, str] = {}
    if resolve and raw_items:
        with ThreadPoolExecutor(max_workers=min(8, len(raw_items))) as pool:
            fut_to_uri = {pool.submit(_resolve_redirect_url, uri): uri for _, uri in raw_items}
            for fut in as_completed(fut_to_uri):
                orig = fut_to_uri[fut]
                try:
                    resolved_map[orig] = fut.result()
                except Exception:
                    resolved_map[orig] = orig

    out: list[dict[str, str]] = []
    seen_final: set[str] = set()
    for title, orig in raw_items:
        final_url = resolved_map.get(orig, orig)
        if final_url in seen_final:
            continue
        seen_final.add(final_url)
        domain = (urllib.parse.urlparse(final_url).hostname or title or "").removeprefix("www.")
        out.append({"title": title or domain, "url": final_url, "domain": domain})
        if len(out) >= max_sources:
            break
    return out


def _replace_redirect_urls_in_text(text: str, chunks: list[dict[str, Any]], sources: list[dict[str, str]]) -> str:
    # Map original vertexaisearch redirect URIs to resolved URLs if present in text.
    if "vertexaisearch.cloud.google.com/grounding-api-redirect/" not in text:
        return text
    orig_to_resolved: dict[str, str] = {}
    # Build best-effort mapping by resolving any inline redirect URLs.
    inline_urls = set(re.findall(r"https://vertexaisearch\.cloud\.google\.com/grounding-api-redirect/[^\s)\]>\"']+", text))
    if not inline_urls:
        return text
    with ThreadPoolExecutor(max_workers=min(8, len(inline_urls))) as pool:
        futs = {pool.submit(_resolve_redirect_url, u): u for u in inline_urls}
        for fut in as_completed(futs):
            u = futs[fut]
            try:
                orig_to_resolved[u] = fut.result()
            except Exception:
                orig_to_resolved[u] = u
    for orig, final in orig_to_resolved.items():
        if final and final != orig:
            text = text.replace(orig, final)
    return text



class _DdgLiteParser(HTMLParser):
    """Parse search results (title, url, snippet) from lite.duckduckgo.com/lite/."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.results: list[dict[str, str]] = []
        self._in_link = False
        self._in_snippet = False
        self._cur_href = ""
        self._cur_title: list[str] = []
        self._cur_snippet: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attr_map = dict(attrs)
        cls = (attr_map.get("class") or "").strip()
        if tag == "a" and "result-link" in cls:
            self._in_link = True
            self._cur_href = str(attr_map.get("href") or "")
            self._cur_title = []
        elif tag == "td" and "result-snippet" in cls:
            self._in_snippet = True
            self._cur_snippet = []

    def handle_endtag(self, tag: str) -> None:
        if tag == "a" and self._in_link:
            self._in_link = False
            title = " ".join("".join(self._cur_title).split()).strip()
            url = _clean_ddg_url(self._cur_href)
            if url:
                domain = (urllib.parse.urlparse(url).hostname or "").removeprefix("www.")
                self.results.append({"title": title or domain, "url": url, "domain": domain, "snippet": ""})
        elif tag == "td" and self._in_snippet:
            self._in_snippet = False
            snippet = " ".join("".join(self._cur_snippet).split()).strip()
            if self.results and snippet and not self.results[-1]["snippet"]:
                self.results[-1]["snippet"] = snippet

    def handle_data(self, data: str) -> None:
        if self._in_link:
            self._cur_title.append(data)
        elif self._in_snippet:
            self._cur_snippet.append(data)


def _clean_ddg_url(href: str) -> str:
    if not href:
        return ""
    if href.startswith("//"):
        href = "https:" + href
    parsed = urllib.parse.urlparse(href)
    if "duckduckgo.com" in (parsed.hostname or "") and parsed.path.startswith("/l/"):
        qs = urllib.parse.parse_qs(parsed.query)
        uddg = qs.get("uddg")
        if uddg and uddg[0]:
            return uddg[0]
    if href.startswith(("http://", "https://")):
        return href
    return ""


def _search_ddg_lite(query: str, *, max_sources: int = 10, timeout: float = 15.0) -> dict[str, Any]:
    qs = urllib.parse.urlencode({"q": query})
    req = urllib.request.Request(
        f"https://lite.duckduckgo.com/lite/?{qs}",
        method="GET",
        headers={
            "User-Agent": DEFAULT_UA,
            "Accept-Language": "ru-RU,ru;q=0.9,en-US;q=0.8",
        },
    )
    opener = _make_opener("https://lite.duckduckgo.com/lite/")
    try:
        with opener.open(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
            body = resp.read(1024 * 1024).decode("utf-8", errors="replace")
            if status != 200:
                return {"ok": False, "query": query, "error": f"DDG Lite HTTP {status}"}
    except Exception as exc:
        return {"ok": False, "query": query, "error": f"DDG Lite request failed: {exc}"}

    parser = _DdgLiteParser()
    parser.feed(body)
    items = parser.results[:max_sources]
    if not items:
        return {"ok": False, "query": query, "error": "DDG Lite returned no results (possible anti-bot challenge)"}
    lines = []
    sources = []
    for i, it in enumerate(items, 1):
        snippet = f" — {it['snippet']}" if it["snippet"] else ""
        lines.append(f"{i}. **{it['title']}**{snippet}\n   {it['url']}")
        sources.append({"title": it["title"], "url": it["url"], "domain": it["domain"]})
    return {
        "ok": True,
        "query": query,
        "model": "ddg-lite-fallback",
        "searchQueries": [query],
        "answer": "\n".join(lines),
        "sources": sources,
    }



def _find_bb_bin() -> str | None:
    for cand in (
        os.environ.get("BB_CLI"),
        shutil.which("bb"),
        str(Path.home() / ".local" / "bin" / "bb"),
        str(Path.home() / ".bb" / "bin" / "bb"),
    ):
        if cand and Path(cand).is_file() and os.access(cand, os.X_OK):
            return cand
    return None


def _search_via_bb_remote(
    query: str,
    *,
    model: str,
    resolve: bool,
    max_sources: int,
    timeout: float,
) -> dict[str, Any] | None:
    """When CLIProxyAPI is not local (e.g. iTAB BI), relay search via BB to Tru's freehand-web."""
    if os.environ.get("FREEHAND_WEB_NO_REMOTE") == "1":
        return None
    bb_bin = _find_bb_bin()
    if not bb_bin:
        return None
    remote_machine = os.environ.get("FREEHAND_WEB_RELAY_MACHINE") or "Tru"
    cmd = [
        bb_bin,
        "terminal",
        "run",
        "--machine",
        remote_machine,
        "--timeout",
        f"{int(max(15, timeout))}s",
        "--",
        "env",
        "FREEHAND_WEB_NO_REMOTE=1",
        "freehand-web",
        "search",
        "--json",
        "--model",
        model,
        "--max-sources",
        str(max_sources),
    ]
    if not resolve:
        cmd.append("--no-resolve")
    cmd.append(query)
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=max(20.0, timeout + 10.0), check=False)
    except Exception:
        return None
    if proc.returncode != 0:
        return None
    raw = (proc.stdout or "").strip()
    start = raw.find("{")
    end = raw.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        parsed = json.loads(raw[start : end + 1])
    except json.JSONDecodeError:
        return None
    if isinstance(parsed, dict) and parsed.get("ok"):
        parsed["relayedVia"] = remote_machine
        return parsed
    return None


def run_search(
    query: str,
    *,
    model: str = DEFAULT_FAST_MODEL,
    api_base: str | None = None,
    api_key_file: str | None = None,
    resolve: bool = True,
    max_sources: int = 10,
    timeout: float = 35.0,
) -> dict[str, Any]:
    base = resolve_api_base(api_base)
    key = resolve_api_key(api_key_file)
    if not key:
        relayed = _search_via_bb_remote(
            query, model=model, resolve=resolve, max_sources=max_sources, timeout=timeout
        )
        if relayed is not None:
            return relayed
        fb = _search_ddg_lite(query, max_sources=max_sources, timeout=min(timeout, 15.0))
        if fb.get("ok"):
            return fb
        return {
            "ok": False,
            "query": query,
            "error": (
                "No CLIProxyAPI key found, BB remote relay unavailable, and DDG Lite fallback failed "
                f"({fb.get('error')})."
            ),
        }

    url = f"{base}/v1beta/models/{urllib.parse.quote(model, safe='.-_:')}:generateContent"
    payload = {
        "systemInstruction": {"parts": [{"text": SEARCH_SYSTEM_INSTRUCTION}]},
        "contents": [{"role": "user", "parts": [{"text": query}]}],
        "tools": [{"googleSearch": {}}],
    }
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={
            "x-goog-api-key": key,
            "Content-Type": "application/json",
        },
    )
    opener = _make_opener(url)
    try:
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        err_body = ""
        try:
            err_body = exc.read().decode("utf-8", errors="replace")[:400]
        except Exception:
            pass
        return {
            "ok": False,
            "query": query,
            "model": model,
            "error": f"Gateway HTTP {exc.code}: {err_body or exc.reason}",
        }
    except Exception as exc:
        fb = _search_ddg_lite(query, max_sources=max_sources, timeout=min(timeout, 15.0))
        if fb.get("ok"):
            return fb
        return {
            "ok": False,
            "query": query,
            "model": model,
            "error": f"Gateway request failed: {exc}; fallback failed: {fb.get('error')}",
        }

    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        return {"ok": False, "query": query, "model": model, "error": f"Invalid JSON from gateway: {exc}"}

    candidates = data.get("candidates") or []
    cand = candidates[0] if candidates and isinstance(candidates[0], dict) else {}
    parts = (cand.get("content") or {}).get("parts") or []
    answer_parts = [
        str(p.get("text"))
        for p in parts
        if isinstance(p, dict) and p.get("text") and not p.get("thought")
    ]
    answer = "\n".join(answer_parts).strip()

    gm = cand.get("groundingMetadata") or {}
    search_queries = [str(q) for q in (gm.get("webSearchQueries") or []) if isinstance(q, str)]
    chunks = gm.get("groundingChunks") or []
    sources = _resolve_sources_parallel(chunks, resolve=resolve, max_sources=max_sources)
    if resolve and answer:
        answer = _replace_redirect_urls_in_text(answer, chunks, sources)

    return {
        "ok": True,
        "query": query,
        "model": model,
        "searchQueries": search_queries,
        "answer": answer,
        "sources": sources,
    }


def _looks_blocked_or_empty(status: int, content_type: str, raw: str, text: str) -> bool:
    if status in (401, 403, 406, 418, 429, 451, 503):
        return True
    lower_raw = raw[:4000].lower()
    block_markers = (
        "just a moment...",
        "checking your browser",
        "enable javascript and cookies",
        "cf-browser-verification",
        "captcha",
        "access denied",
        "verify you are human",
        "showcaptchafast",
    )
    if any(m in lower_raw for m in block_markers) and len(text) < 1500:
        return True
    if "html" in content_type.lower() and len(text.strip()) < 250:
        return True
    return False


def _fetch_direct(url: str, timeout: float) -> tuple[int, str, str, str, str]:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": DEFAULT_UA,
            "Accept": "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8",
            "Accept-Language": "ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7",
        },
    )
    opener = _make_opener(url)
    try:
        with opener.open(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
            final_url = resp.geturl()
            ctype = resp.headers.get("Content-Type") or ""
            raw = resp.read(2 * 1024 * 1024).decode("utf-8", errors="replace")
            return status, final_url, ctype, raw, ""
    except urllib.error.HTTPError as exc:
        ctype = exc.headers.get("Content-Type") if exc.headers else ""
        raw = ""
        try:
            raw = exc.read(65536).decode("utf-8", errors="replace")
        except Exception:
            pass
        return exc.code, url, ctype or "", raw, f"HTTP {exc.code}"
    except Exception as exc:
        return 0, url, "", "", str(exc)


def _fetch_jina(url: str, timeout: float) -> tuple[bool, str, str]:
    jina_url = f"https://r.jina.ai/{url}"
    req = urllib.request.Request(
        jina_url,
        headers={
            "User-Agent": "curl/8.5.0",
            "Accept": "text/plain, text/markdown;q=0.9",
        },
    )
    opener = _make_opener(jina_url)
    try:
        with opener.open(req, timeout=timeout) as resp:
            body = resp.read(2 * 1024 * 1024).decode("utf-8", errors="replace").strip()
            if not body:
                return False, "", "Empty response from Jina Reader"
            head = body[:600]
            if "Warning: Target URL returned error" in head and len(body) < 1200:
                return False, body, "Target URL blocked Jina Reader"
            return True, body, ""
    except urllib.error.HTTPError as exc:
        return False, "", f"Jina HTTP {exc.code}"
    except Exception as exc:
        return False, "", f"Jina failed: {exc}"


def _truncate(text: str, max_chars: int) -> tuple[str, bool]:
    if max_chars > 0 and len(text) > max_chars:
        return text[:max_chars].rstrip() + f"\n\n[truncated: {len(text)} chars total, shown {max_chars}]", True
    return text, False


def run_fetch(
    url: str,
    *,
    mode: str = "auto",
    max_chars: int = 12000,
    raw_output: bool = False,
    timeout: float = 20.0,
    api_base: str | None = None,
    api_key_file: str | None = None,
) -> dict[str, Any]:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https"):
        return {"ok": False, "url": url, "error": "URL must start with http:// or https://"}

    host = (parsed.hostname or "").lower()
    is_reddit = host == "redd.it" or host.endswith("reddit.com")

    if mode == "search":
        res = run_search(
            f"Summarize the content, key points, and comments from this exact page: {url}",
            api_base=api_base,
            api_key_file=api_key_file,
            resolve=True,
            max_sources=5,
            timeout=max(timeout, 25.0),
        )
        if res.get("ok"):
            content, trunc = _truncate(res.get("answer") or "", max_chars)
            return {
                "ok": True,
                "url": url,
                "finalUrl": url,
                "source": "google-search-fallback",
                "status": 200,
                "title": "",
                "content": content,
                "truncated": trunc,
            }
        return {"ok": False, "url": url, "error": res.get("error") or "Search fallback failed"}

    if mode == "jina":
        ok, body, err = _fetch_jina(url, timeout=timeout)
        if not ok:
            return {"ok": False, "url": url, "source": "jina", "error": err}
        content, trunc = _truncate(body, max_chars)
        return {
            "ok": True,
            "url": url,
            "finalUrl": url,
            "source": "jina",
            "status": 200,
            "title": "",
            "content": content,
            "truncated": trunc,
        }

    # Direct fetch (used in direct and auto modes, except reddit where direct always 403s from datacenter IPs)
    direct_err = ""
    if mode == "direct" or not is_reddit:
        status, final_url, ctype, raw, direct_err = _fetch_direct(url, timeout=min(timeout, 15.0))
        if raw_output and 200 <= status < 300:
            content, trunc = _truncate(raw, max_chars)
            return {
                "ok": True,
                "url": url,
                "finalUrl": final_url,
                "source": "direct",
                "status": status,
                "title": "",
                "content": content,
                "truncated": trunc,
            }
        title = ""
        text = raw
        if "html" in ctype.lower() or raw.lstrip().startswith(("<", "<!DOCTYPE")):
            parser = _TextExtractor()
            parser.feed(raw)
            title, text = parser.result()
        if 200 <= status < 300 and (mode == "direct" or not _looks_blocked_or_empty(status, ctype, raw, text)):
            content, trunc = _truncate(text, max_chars)
            return {
                "ok": True,
                "url": url,
                "finalUrl": final_url,
                "source": "direct",
                "status": status,
                "title": title,
                "content": content,
                "truncated": trunc,
            }
        if mode == "direct":
            return {
                "ok": False,
                "url": url,
                "source": "direct",
                "status": status,
                "error": direct_err or f"HTTP {status}",
            }

    # Auto fallback 1: Jina Reader (renders JS and bypasses most anti-bot/418 walls)
    ok_j, body_j, err_j = _fetch_jina(url, timeout=timeout)
    if ok_j:
        content, trunc = _truncate(body_j, max_chars)
        return {
            "ok": True,
            "url": url,
            "finalUrl": url,
            "source": "jina",
            "status": 200,
            "title": "",
            "content": content,
            "truncated": trunc,
        }

    # Auto fallback 2: Google Search Grounding via local CLIProxyAPI (great for Reddit/paywalled indexes)
    if resolve_api_key(api_key_file):
        res = run_search(
            f"Extract the main content, details, and key user comments from this page: {url}",
            api_base=api_base,
            api_key_file=api_key_file,
            resolve=True,
            max_sources=5,
            timeout=max(timeout, 25.0),
        )
        if res.get("ok") and res.get("answer"):
            content, trunc = _truncate(res["answer"], max_chars)
            return {
                "ok": True,
                "url": url,
                "finalUrl": url,
                "source": "google-search-fallback",
                "status": 200,
                "title": "",
                "content": content,
                "truncated": trunc,
            }

    return {
        "ok": False,
        "url": url,
        "error": f"All fetch methods failed (direct: {direct_err or 'blocked'}; jina: {err_j})",
    }



def run_image(
    prompt: str,
    *,
    out_path: str,
    input_paths: list[str] | None = None,
    model: str = DEFAULT_IMAGE_MODEL,
    api_base: str | None = None,
    api_key_file: str | None = None,
    timeout: float = 90.0,
) -> dict[str, Any]:
    base = resolve_api_base(api_base)
    key = resolve_api_key(api_key_file)
    if not key:
        return {
            "ok": False,
            "error": (
                "No CLIProxyAPI key found (image generation requires local CLIProxyAPI with Antigravity). "
                "Checked env and " + str(api_key_file or DEFAULT_API_KEY_FILE)
            ),
        }

    parts: list[dict[str, Any]] = []
    for raw_in in input_paths or []:
        ip = Path(raw_in).expanduser()
        if not ip.is_file():
            return {"ok": False, "error": f"Input image not found: {ip}"}
        mime = mimetypes.guess_type(str(ip))[0] or "image/png"
        b64_in = base64.b64encode(ip.read_bytes()).decode("ascii")
        parts.append({"inlineData": {"mimeType": mime, "data": b64_in}})
    parts.append({"text": prompt})

    url = f"{base}/v1beta/models/{urllib.parse.quote(model, safe='.-_:')}:generateContent"
    payload = {
        "contents": [{"role": "user", "parts": parts}],
        "generationConfig": {"responseModalities": ["IMAGE", "TEXT"]},
    }
    req = urllib.request.Request(
        url,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        method="POST",
        headers={"x-goog-api-key": key, "Content-Type": "application/json"},
    )
    opener = _make_opener(url)
    try:
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        err_body = ""
        try:
            err_body = exc.read().decode("utf-8", errors="replace")[:400]
        except Exception:
            pass
        return {"ok": False, "model": model, "error": f"Gateway HTTP {exc.code}: {err_body or exc.reason}"}
    except Exception as exc:
        return {"ok": False, "model": model, "error": f"Gateway request failed: {exc}"}

    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        return {"ok": False, "model": model, "error": f"Invalid JSON from gateway: {exc}"}

    candidates = data.get("candidates") or []
    cand = candidates[0] if candidates and isinstance(candidates[0], dict) else {}
    resp_parts = (cand.get("content") or {}).get("parts") or []
    img_bytes: bytes | None = None
    mime_out = ""
    text_notes: list[str] = []
    for part in resp_parts:
        if not isinstance(part, dict):
            continue
        idat = part.get("inlineData") or part.get("inline_data")
        if isinstance(idat, dict) and idat.get("data") and img_bytes is None:
            mime_out = str(idat.get("mimeType") or idat.get("mime_type") or "image/png")
            img_bytes = base64.b64decode(idat["data"])
        elif part.get("text") and not part.get("thought"):
            text_notes.append(str(part["text"]).strip())

    if img_bytes is None:
        return {
            "ok": False,
            "model": model,
            "text": "\n".join(text_notes).strip(),
            "error": "Model returned no image data.",
        }

    out = Path(out_path).expanduser()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(img_bytes)
    return {
        "ok": True,
        "model": model,
        "path": str(out),
        "mimeType": mime_out,
        "bytes": len(img_bytes),
        "text": "\n".join(text_notes).strip(),
    }


def run_check(*, api_base: str | None = None, api_key_file: str | None = None, timeout: float = 8.0) -> tuple[bool, dict[str, Any]]:
    base = resolve_api_base(api_base)
    key = resolve_api_key(api_key_file)
    info: dict[str, Any] = {
        "version": VERSION,
        "apiBase": base,
        "hasApiKey": bool(key),
        "gatewayReachable": False,
        "fastModelAvailable": False,
        "deepModelAvailable": False,
        "ok": False,
    }
    if not key:
        info["error"] = f"API key not found (checked env and {api_key_file or DEFAULT_API_KEY_FILE})"
        return False, info

    url = f"{base}/v1/models"
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {key}"})
    opener = _make_opener(url)
    try:
        with opener.open(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
        models = {str(m.get("id")) for m in (data.get("data") or []) if isinstance(m, dict)}
        info["gatewayReachable"] = True
        info["fastModelAvailable"] = DEFAULT_FAST_MODEL in models
        info["deepModelAvailable"] = DEFAULT_DEEP_MODEL in models
        info["ok"] = bool(info["fastModelAvailable"] or info["deepModelAvailable"])
        if not info["ok"]:
            info["error"] = f"Neither {DEFAULT_FAST_MODEL} nor {DEFAULT_DEEP_MODEL} found in gateway /v1/models"
        return info["ok"], info
    except Exception as exc:
        info["error"] = f"Gateway check failed: {exc}"
        return False, info


def _print_search(res: dict[str, Any], as_json: bool) -> int:
    if as_json:
        print(json.dumps(res, indent=2, ensure_ascii=False))
        return 0 if res.get("ok") else 1
    if not res.get("ok"):
        print(f"Error: {res.get('error')}", file=sys.stderr)
        return 1
    queries = res.get("searchQueries") or []
    if queries:
        print(f"Search queries: {', '.join(queries)}")
        print()
    print(res.get("answer") or "(empty answer)")
    sources = res.get("sources") or []
    if sources:
        print("\nSources:")
        for i, src in enumerate(sources, 1):
            print(f"  {i}. {src['title']} — {src['url']}")
    return 0


def _print_fetch(res: dict[str, Any], as_json: bool) -> int:
    if as_json:
        print(json.dumps(res, indent=2, ensure_ascii=False))
        return 0 if res.get("ok") else 1
    if not res.get("ok"):
        print(f"Error: {res.get('error')}", file=sys.stderr)
        return 1
    header = f"URL: {res.get('finalUrl') or res.get('url')} (via {res.get('source')})"
    print(header)
    if res.get("title"):
        print(f"Title: {res['title']}")
    print()
    print(res.get("content") or "")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="freehand-web", description="Web search and page fetch CLI for Freehand")
    parser.add_argument("--api-base", default=None, help=f"CLIProxyAPI base URL (default: {DEFAULT_API_BASE})")
    parser.add_argument("--api-key-file", default=None, help=f"Key file path (default: {DEFAULT_API_KEY_FILE})")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_search = sub.add_parser("search", help="Run a Google Search Grounding query via local CLIProxyAPI")
    p_search.add_argument("query", nargs="+", help="Search query")
    p_search.add_argument("--deep", action="store_true", help=f"Use {DEFAULT_DEEP_MODEL} instead of {DEFAULT_FAST_MODEL}")
    p_search.add_argument("--model", default=None, help="Explicit model ID")
    p_search.add_argument("--max-sources", type=int, default=10, help="Maximum source links to print (default: 10)")
    p_search.add_argument("--no-resolve", action="store_true", help="Do not resolve grounding redirect URLs")
    p_search.add_argument("--timeout", type=float, default=35.0, help="Request timeout in seconds")
    p_search.add_argument("--json", action="store_true", help="Print JSON output")

    p_fetch = sub.add_parser("fetch", help="Fetch and extract clean text/Markdown from a URL")
    p_fetch.add_argument("url", help="Target http(s) URL")
    p_fetch.add_argument("--mode", choices=("auto", "direct", "jina", "search"), default="auto")
    p_fetch.add_argument("--max-chars", type=int, default=12000, help="Max output characters (default: 12000)")
    p_fetch.add_argument("--raw", action="store_true", help="Return raw response body on direct 2xx fetch")
    p_fetch.add_argument("--timeout", type=float, default=20.0, help="Request timeout in seconds")
    p_fetch.add_argument("--json", action="store_true", help="Print JSON output")

    p_img = sub.add_parser("image", help="Generate or edit an image via Gemini Nano Banana / Flash Image")
    p_img.add_argument("prompt", nargs="+", help="Image generation or edit prompt")
    p_img.add_argument("--out", "-o", required=True, help="Output image file path")
    p_img.add_argument("--input", "-i", action="append", default=[], help="Reference image path for editing (repeatable)")
    p_img.add_argument("--model", default=DEFAULT_IMAGE_MODEL, help=f"Image model (default: {DEFAULT_IMAGE_MODEL}; alt: gemini-3.1-flash-image)")
    p_img.add_argument("--timeout", type=float, default=90.0, help="Request timeout in seconds")
    p_img.add_argument("--json", action="store_true", help="Print JSON output")

    p_check = sub.add_parser("check", help="Verify local CLIProxyAPI web-search readiness")
    p_check.add_argument("--json", action="store_true", help="Print JSON output")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.cmd == "search":
        model = args.model or (DEFAULT_DEEP_MODEL if args.deep else DEFAULT_FAST_MODEL)
        query = " ".join(args.query).strip()
        res = run_search(
            query,
            model=model,
            api_base=args.api_base,
            api_key_file=args.api_key_file,
            resolve=not args.no_resolve,
            max_sources=max(1, args.max_sources),
            timeout=args.timeout,
        )
        return _print_search(res, args.json)
    if args.cmd == "fetch":
        res = run_fetch(
            args.url,
            mode=args.mode,
            max_chars=args.max_chars,
            raw_output=args.raw,
            timeout=args.timeout,
            api_base=args.api_base,
            api_key_file=args.api_key_file,
        )
        return _print_fetch(res, args.json)
    if args.cmd == "image":
        res = run_image(
            " ".join(args.prompt).strip(),
            out_path=args.out,
            input_paths=args.input,
            model=args.model,
            api_base=args.api_base,
            api_key_file=args.api_key_file,
            timeout=args.timeout,
        )
        if args.json:
            print(json.dumps(res, indent=2, ensure_ascii=False))
            return 0 if res.get("ok") else 1
        if not res.get("ok"):
            print(f"Error: {res.get('error')}", file=sys.stderr)
            return 1
        print(f"Saved {res['path']} ({res['mimeType']}, {res['bytes']} bytes) via {res['model']}")
        if res.get("text"):
            print(res["text"])
        return 0
    if args.cmd == "check":
        ok, info = run_check(api_base=args.api_base, api_key_file=args.api_key_file)
        if args.json:
            print(json.dumps(info, indent=2, ensure_ascii=False))
        else:
            print(f"freehand-web {VERSION}: {'OK' if ok else 'UNAVAILABLE'}")
            print(f"  gateway: {info['apiBase']} (reachable={'yes' if info['gatewayReachable'] else 'no'})")
            print(f"  models:  fast={info['fastModelAvailable']}, deep={info['deepModelAvailable']}")
            if info.get("error"):
                print(f"  error:   {info['error']}")
        return 0 if ok else 1
    return 2


if __name__ == "__main__":
    raise SystemExit(main())

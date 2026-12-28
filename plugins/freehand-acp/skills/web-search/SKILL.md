---
name: web-search
description: "Search the web (Google Search Grounding), fetch clean readable text from URLs/forums/Reddit, and generate/edit images via Gemini Nano Banana using freehand-web."
---

# Web Search, Fetch & Gemini Image (`freehand-web`)

Use `freehand-web` in `bash` instead of raw `curl`/Python requests to search engines or anti-bot sites.

## Commands

```bash
# Fast web search (~2s, Google Search Grounding + resolved canonical URLs)
freehand-web search "your search query"

# Deeper synthesis with gemini-4-neon
freehand-web search --deep "complex multi-source question"

# Structured JSON output (answer, searchQueries, sources[{title,url,domain}])
freehand-web search --json "query"

# Fetch clean text/Markdown from any URL (auto: direct -> Jina Reader -> search fallback)
freehand-web fetch "https://example.com/article"
freehand-web fetch --max-chars 20000 "https://forum.example.com/thread"
freehand-web fetch --mode jina "https://js-heavy-site.example"
freehand-web fetch --mode search "https://www.reddit.com/r/..."

# Native Gemini image generation & editing (Nano Banana / 3.1 Flash Image via local CLIProxyAPI)
freehand-web image "minimalist poster of Istanbul skyline" --out ./poster.jpg
freehand-web image "make the sky sunset orange" --input ./poster.jpg --out ./poster-v2.jpg
freehand-web image "icon sketch" --model gemini-3.1-flash-image --out ./sketch.jpg

# Health check
freehand-web check
```

## Notes
- Works in both Freehand Gemini and Freehand Codex; ignores HTTP_PROXY for localhost gateway calls.
- On machines without local CLIProxyAPI (e.g. iTAB BI), `search` automatically relays to Tru via `bb terminal run`.
- If a page requires login, cookies, clicks, or screenshots, use `bb browser-automation` or `bb browser-relay`.

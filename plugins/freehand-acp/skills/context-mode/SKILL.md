---
name: context-mode
description: "Keep large command outputs, logs, JSON/CSV, git history, and web pages out of the conversation context using the context-mode MCP server (ctx_execute, ctx_batch, ctx_index, ctx_search)."
---

# context-mode MCP in Freehand

`context-mode` is configured in `~/.freehand/config.json` with `"persistent": true`, so its sandbox and FTS5 index persist across calls.

## When to use
Whenever a command or file can output more than ~40 lines (logs, `git log`, build/test output, large JSON/CSV, scraped pages), run it inside `context-mode` and print only the derived summary.

## Quick call examples

```bash
# Execute shell/python/js in sandbox and return compact derived output
freehand mcp call context-mode ctx_execute '{"language":"shell","code":"git log --since=2.weeks --format=%an | sort | uniq -c | sort -rn | head -n 10"}'

# Batch multiple commands + index them for search
freehand mcp call context-mode ctx_batch '{"commands":["git status -s","git diff --stat"],"queries":["modified"]}'

# Index a large file or text and search only matching snippets
freehand mcp call context-mode ctx_index '{"path":"/path/to/large.log","source":"app-log"}'
freehand mcp call context-mode ctx_search '{"queries":["ERROR","timeout"],"source":"app-log"}'
```

Do not use `ctx_execute` to dump whole files (`cat bigfile`); filter, aggregate, or extract only what you need.

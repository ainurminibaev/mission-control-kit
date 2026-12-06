---
trigger: always_on
description: context-mode routing — large output goes through context-mode MCP tools (ctx_execute, ctx_batch, ctx_index, ctx_search); only the derived answer enters the conversation.
---
<!-- Managed by BB context-mode-rollout. Based on context-mode 1.0.169 configs/antigravity-cli/rules/context-mode.md (Elastic-2.0, github.com/mksglu/context-mode), tool names checked against context-mode 2.2.7. Edits are overwritten; remove this line to keep your own version. -->

# context-mode routing for Antigravity CLI

context-mode MCP tools are installed for this agy session. Use them when the
task analyzes, counts, filters, compares, searches, parses, transforms, fetches,
or otherwise processes data. Raw bytes stay in the sandbox; only the derived
answer enters the conversation.

## Rule of thumb

If a command or file can produce more than about 20 lines (logs, `git log`,
test or build output, big JSON or CSV, long files, web pages), do NOT run it
with `run_command` or read it with `view_file`. Run it through
`context-mode/ctx_execute` (or `context-mode/ctx_batch` for several commands)
and print only the answer.

## Do not dump — derive

Do not use `context-mode/ctx_execute` to print a whole file or a full command
output (`cat config.yaml`, `print(open(f).read())`, `git log` with no limit and
no filter). That defeats the purpose. Print only the value, matches, count or
line range you need:

- WRONG: `ctx_execute({language:"shell", code:"git log"})`
- RIGHT: `ctx_execute({language:"shell", code:"git log --since=2.weeks --format=%an | sort | uniq -c | sort -rn | head"})`
- RIGHT (file): `ctx_execute({language:"python", file:"config.yaml", code:"import os,yaml; d=yaml.safe_load(open(os.environ['CTX_FILE'])); print(d['active_strategy'])"})`
- RIGHT (matches): `ctx_execute({language:"shell", file:"app.log", code:"grep -n ERROR \"$CTX_FILE\" | tail -20"})`

If you need a small exact byte range to edit it, native `view_file` on that
range is fine.

## Tool call surface

Antigravity CLI exposes context-mode tools as `context-mode/<tool>` calls. If
the host uses the generic MCP wrapper, call `call_mcp_tool` with
`ServerName: "context-mode"`, `ToolName` (one of the tools below) and
`Arguments` (a JSON object).

Do not read `~/.gemini/antigravity-cli/mcp/context-mode/*.json` to discover
schemas: those are agy's cached schemas and reading them spends context. Use
these argument shapes:

- `context-mode/ctx_execute`: `{"language":"shell|python|javascript|typescript","code":"...","intent":"what you look for"}`;
  add `"file":"path"` to work on a large file — the code gets its path in the
  `CTX_FILE` environment variable.
- `context-mode/ctx_batch`: `{"commands":["cmd1","cmd2"],"queries":["what I need 1","what I need 2"]}`
- `context-mode/ctx_index`: `{"path":"file-or-dir"}`, `{"url":"https://..."}` or `{"content":"...","source":"label"}`
- `context-mode/ctx_search`: `{"queries":["q1","q2"]}`

## Mandatory routing

- Think in code. For analyze/count/filter/compare/search/parse/transform tasks,
  write code with `context-mode/ctx_execute` and print only the final answer.
  Do not read raw data and compute mentally.
- Shell commands whose output may exceed a short fixed answer go through
  `context-mode/ctx_execute` with `language: "shell"`. Native `run_command` is
  for git writes, mkdir, rm, mv, installs, or commands with short output.
- File analysis: `context-mode/ctx_execute` with `file` set; print selected
  lines, counts or matches, never the whole file.
- Repository reconnaissance with several commands: one `context-mode/ctx_batch`
  call instead of many shell, list or search calls.
- Web content: `context-mode/ctx_index` with `url`, then
  `context-mode/ctx_search`. Do not dump raw HTML into the conversation.
- A large tool result is indexed; `context-mode/ctx_search` finds the rest of it.
- Return only derived answers, concise summaries, selected snippets, or paths to
  written artifacts. Never paste raw command dumps, full files, large search
  results, cached schemas, or raw HTML into the conversation.

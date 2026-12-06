# Context Mode Rollout

BB plugin that keeps [context-mode](https://github.com/mksglu/context-mode)
installed and set up in every agent BB sees (Claude Code, Codex, Pi, Antigravity
and others context-mode supports) on every machine enrolled in BB, including
machines enrolled later.

- `host.ts` runs on each machine: finds `claude`/`codex` in the login-shell PATH,
  installs the pinned npm package if missing or older (no sudo, never
  downgrades), runs `context-mode setup --dry-run` and, when it reports work,
  `setup --yes` plus `doctor`.
- `server.ts` polls `hosts.list()` every 2 minutes (BB has no "machine
  connected" event) and runs the host check for a new or reconnected machine and
  once a day; CLI `bb context-mode-rollout status|check|apply`.
- `server.ts` asks BB for each machine's providers (`providers.list({hostId})`) and the
  provider-acp custom agents; `agents.ts` maps them to context-mode setup ids, agy homes,
  or a status line («не поддерживается», «нет на машине»).
- `mcp-targets.ts` registers only the MCP server (`server.mjs --agent gemini`: 2.x refuses
  tool calls without `--agent`) for agents context-mode's setup does not support: every agy
  command BB launches (`<cmd> mcp add`, so wrappers with their own HOME get their own
  entry), the Antigravity app and Cursor (their user `mcp.json`). Each agy home also gets
  `~/.gemini/config/rules/context-mode.md` (`rules/agy-context-mode.md`, based on
  context-mode 1.0.169's agy rules, tool names of 2.x). Verified with an MCP handshake
  and a real `ctx_execute` call.
- `codex-env.ts` adds `env_vars` with the BB thread variables to Codex's
  `[mcp_servers.context-mode]`. Codex clears the environment of MCP servers, so
  without it `bb` inside `ctx_execute` does not know its thread. The edit is one
  line, checked by `codex mcp get` on a copy, with a backup made first.
- `logic.ts` and `agents.ts` hold the pure decisions, covered by `logic.test.ts` and
  `agents.test.ts`. After editing `rules/agy-context-mode.md` regenerate `agy-rules.ts`
  (the test checks they match).

```sh
npm ci && npm run typecheck && npm test
bb plugin build && bb plugin install . --yes
```

Settings: `autoInstall` (default true), `version` (default `latest`: newest stable npm
release at least `minAgeDays` old, default 2; or a pinned `X.Y.Z`), `minAgeDays`.
A new target version rolls out to connected machines at once. Each machine installs the newest
allowed release its own Node satisfies (`engines.node`); a release that fails setup/doctor
after an upgrade is rolled back and not offered to that machine again.

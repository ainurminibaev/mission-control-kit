---
name: freehand-acp
description: >-
  Install, verify, and operate Microsoft Freehand as a BB ACP provider
  (acp-freehand-codex and acp-freehand-gemini) via freehand-acp-shim.
---

# Freehand ACP (BB provider-acp)

`freehand-acp-shim` is a Python 3 stdlib-only ACP v1 stdio proxy in front of `freehand ... acp`.
Because upstream Freehand (`c6dbc2f34c87cfe62bab71ac62a9408dffc6135e`) does not yet expose ACP
model/effort selectors and ignores CLI `--model` / `--effort` overrides on `session/load`, the shim:

- advertises `models` and `configOptions` (`model` + `thought_level`) in `session/new` and `session/load`;
- handles `session/set_model` and `session/set_config_option` by rejecting switches during an active
  prompt, validating `~/.freehand/sessions/<id>/config.json`, atomically updating `model` /
  `reasoning_effort` (preserving file mode), restarting the child `freehand acp` with the new flags,
  and silently reloading the session via `session/load` without replaying duplicate history;
- supports multiple families:
  - `codex` (`--provider openai-responses`, ChatGPT subscription via `freehand login`);
  - `gemini` (`--provider openai-chat --api-base <url> --api-key-env <VAR> --api-key-file <path>`,
    injecting the key into child env without exposing it in `customAgents` or argv).

## Install & verify on a machine

```bash
python3 plugins/freehand-acp/install.py --check
python3 plugins/freehand-acp/install.py --apply
freehand-acp-shim --check
```

Note: Freehand is currently pinned to upstream commit `c6dbc2f34c87cfe62bab71ac62a9408dffc6135e`
because PyPI `freehand-ai 0.1.3` does not include `freehand acp`. Switch back to PyPI once an
official release ships with `acp`.

## Register in BB `provider-acp` (server)

```bash
python3 plugins/freehand-acp/install.py --apply --register-codex
bb provider models acp-freehand-codex --machine <MachineName>
```

Never put API keys into `provider-acp` `customAgents` — always pass `--api-key-file <path>` and
`--api-key-env <VAR>` so the shim loads the secret directly into the child process environment.

## ChatGPT login (per machine)

On each machine where `acp-freehand-codex` runs, sign in once under the BB agent user:

```bash
freehand login --no-browser
```

Complete the OAuth flow in a browser (forward `127.0.0.1:1455` over SSH if the machine is headless),
then verify with `freehand status` and `freehand -p "Reply with exactly: ok"`.

## Tests

```bash
python3 -m unittest discover -s plugins/freehand-acp/tests -v
```

---
name: freehand-icons
description: Check or update Freehand (Microsoft FreeHand agent CLI behind the Freehand Codex and Freehand Gemini providers) on BB machines through the common tool list of Config Updates, raise its pinned version, or troubleshoot the providers' icons.
---
# Freehand plugin (`freehand-icons`)

- `bb config-updates tools` — installed version per machine, the pinned version and the latest upstream release.
- `bb config-updates tool-update freehand <id|name>` — install the pinned version. It refuses while a Freehand
  thread is open there: stop the thread first. The same button is in Settings → «Обновления доработок».
- This plugin only provides `summary` and `update` over RPC; the list and notifications belong to `config-updates`.
- Nothing updates by itself. BB offers a new plugin version in Settings → Updates; that version brings a
  newer pin, then the button appears for each machine.

Raise the pin (in bb-config): try the release in a separate `UV_TOOL_DIR` and `FREEHAND_HOME` through
`freehand-acp-shim`; never copy `~/.freehand/auth.json` (a second token refresh breaks the login). Change
`PINNED_FREEHAND_SHA` in `plugins/freehand-acp/install.py` and `freehand_acp_shim.py`, `PINNED_VERSION` in
`pin.ts`, run `npm run embed` and `npm test`, raise the plugin version, publish its tag.

Icons: the OpenAI or Gemini mark with a small green F.

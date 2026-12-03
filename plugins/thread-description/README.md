**English** · [Русский](README.ru.md)

# Thread Description

A short description and a recap for every BB thread and subthread.

- **Round "i" next to the thread title** — what the thread is about. Hover shows a card, a click pins it: description, recap, refresh, edit.
- **Icon in the top-right corner of the composer**, under its collapse arrow — hover shows the recap of where things stand; nothing is shown otherwise, a dot means a new recap.

The description is written from the first task; when that has fewer than 15
words it is rewritten after the first agent reply; afterwards it is refreshed at
most once an hour, when you open a card and the thread has new messages
(`refreshOnOpen`; turn it off to refresh on idle instead, which costs more). A description
edited by hand is never overwritten.

A hidden BB worker thread writes the text on the source thread's machine, in an
empty personal workspace. Nothing enters your thread's context. The model comes
from settings (Claude Haiku), otherwise another one available on the machine.
Every generation is an ordinary provider request that uses its allowance, and
excerpts of the conversation go to that provider.

Model choice, settings and troubleshooting: `skills/thread-description/SKILL.md`.

Backup and restore of everything stored (descriptions, recaps, statistics): `bb thread-description export --out <file>` and `import <file>` — before reinstalling the plugin. On the BB version checked the storage survived `bb plugin remove`, but do not rely on it: export before a reinstall anyway.

```bash
npm ci && npm run typecheck && npm test
bb plugin build . && bb plugin install .
```

---
name: project-catalog
description: Find a BB project by meaning (aliases, Russian names, tags, description), read or update its catalog card, check whether its copies on different machines are in sync, safely pull the thread folder before work (project_sync, `bb catalog pull`, history), list worktree copies, or isolate a second thread in a busy folder (project_isolate, project_land), with `bb catalog`.
---

# Project Catalog

BB itself stores only a project's name, git remote and folders. This plugin
keeps one central card per project on the BB server: a short description, the
user's notes, category, tags, aliases, links and status, plus the last known
state of every folder of the project on every machine. The same data backs the
**Проекты** tab.

Use the CLI. It prints a few compact lines, so there is no need to load the
whole project list into context.

## Find a project

```sh
bb catalog find манибокс            # Russian spelling finds "Moneybox"
bb catalog find бот калории --limit 5
bb catalog list --category "Продукты"
bb catalog list --machine Tru --attention
bb catalog show <id|name|alias>     # full card; defaults to the current thread's project
bb catalog categories              # with the sidebar group of each
bb catalog group "Продукты" "Работа" # put a category into a group; omit the group to remove it
bb catalog rename-category "Старое" "Новое"   # in every card; the group follows
bb catalog rename-group "Работа" "Клиенты"   # omit the new name to delete the group
```

A project may have up to four categories: pass them comma-separated to
`--category`, the first is primary.

`find` matches names, aliases, tags, category, description, notes and folder
paths; every query word must match. Add `--json` for scripts. When the user
names a project loosely ("проект Манибокс"), run `find` first and use the
returned `proj_…` id with other `bb` commands.

## Old threads that stayed out of the archive

Projects tab → «Состояние» → «Старые треды»: threads unchanged for 14 days that
the nightly archive (`scripts/stale_threads.py` of bb-config) left alone, by
reason, unsaved work first with files and branch. View only. The script
refreshes it on every `--apply`; `--apply --max 0` refreshes it without archiving.

## Describe a project (automatic)

```sh
bb catalog describe [project] --summary "1–2 предложения" --category "Категория" \
  --tags "a,b,c" --aliases "как называют вслух, русские написания" --links "Прод=https://…"
```

`describe` is the agent's write path. It never overwrites a field the user
edited by hand and reports which fields it kept. It never touches the user's
notes. Prefer a category that already exists (`bb catalog categories`).

A thread is asked to run `describe` once when its project has no card, or when
the project's README/AGENTS.md/CLAUDE.md changed and the card is older than 14
days. Nothing runs in the background and no model is called by the plugin.

## Edit on the user's behalf (manual)

```sh
bb catalog set <project> --notes "…" --status paused
bb catalog set <project> --summary "текст пользователя"   # locks summary against describe
bb catalog unlock <project> --fields summary,category      # let describe update them again
```

Use `set` only when the user dictates the text. Fields changed by `set` (or in
the tab) become locked; `--notes` and `--status` are always the user's.

## Copies on machines

```sh
bb catalog sync                 # every project that needs attention
bb catalog sync <project> --refresh
```

The periodic check is read-only: it never fetches, commits, copies or deletes.

- git folder: branch, HEAD, uncommitted and untracked files, unpushed commits,
  commits behind the last fetched upstream, stash.
- folder without git: file count; when the project has folders on two
  machines, their contents are compared by hash and differing files are listed
  with the side that is newer.

Levels: `Расходится` (copies on machines went apart and work could be lost),
`Нужно внимание` (uncommitted or unpushed work, a missing folder, different
commits), `Не проверено` (machine offline or never scanned). A folder without
git on a single machine is a normal state.

Limits: an offline machine shows its last known state with its age. "Behind"
uses the refs from the last `git fetch`. Folders are walked to depth 10 and
4000 files, skipping dependency and build directories; files over 2 MiB are
compared by size. Scans run every three hours, when the tab opens with data
older than 30 minutes, and on demand.

A git repository nested in a folder without git is reported by its own git
state (shown under the folder as `<path>/ — свой git …`) and is not hashed.

When copies on two machines are separate on purpose, the user can mark them
in the card, or run `bb catalog set <project> --independent yes`; they are then
not compared. When only some sub-folders are meant to differ on every machine,
run `bb catalog set <project> --local-paths "folder-a,folder-b"` (relative to
the project root; an empty string clears the list). Unsaved git work inside a
local folder is still reported. Do either only on the user's word.

## Pull before work

```sh
bb catalog pull                 # this thread's folder: git fetch + fast-forward if clean
bb catalog pull --check         # fetch and report only
bb catalog history [project]    # who pulled or checked, where, with what result
```

The plugin runs this itself at a project thread's first message (waiting at most
20 seconds) and puts the result into the session instructions. It does not pull
while another thread is active in the same folder or when `.bb/hands-off`
exists. Agents can repeat it with the tool `project_sync` (`check_only`
optional), for example after long work. Every 30 minutes the plugin also
fetches projects touched in the last week (remote refs only). It works
on the thread's own machine and folder (a worktree too). It fast-forwards only a
clean branch that has an upstream. It never merges, rebases, stashes, resets or
pushes. The answer lists incoming commits and the other machines' copies from
the last scan.

| Result | Meaning | What to do |
| --- | --- | --- |
| подтянуто N | fast-forwarded | read the listed commits |
| актуально | nothing new | — |
| не отправлены | local commits not on the server | push them when the work is saved |
| незакоммиченные правки | behind, but edits are present | work on; tell the user the folder is behind |
| разошлись | local and server both have new commits | do not resolve on your own; tell the user |
| нет пары на сервере | a task branch (worktree) | normal; nothing to pull |
| нет связи | fetch failed (network or auth) | tell the user; data may be stale |

A folder without git has its nested repositories handled one by one. A plain
folder itself is never synchronised. The last 40 events per project are kept
and shown in the card section «Синхронизация».

To reconcile a diverged project, read `bb catalog sync <project>`, agree the
direction with the user, and act with the usual git tools.

## Worktrees

```sh
bb catalog worktrees [project] [--no-sizes] [--json]
```

Lists worktree copies BB made for threads, problems first: `папки нет` (record
without folder), `живых тредов нет` (orphaned), `не трогали больше недели`
(idle), `в работе`, `BB скоро удалит`. Sizes come from `du` on each machine and
are cached for an hour. Never delete a worktree or archive threads on your own:
report and let the user decide. BB removes a worktree five minutes after its
last thread is archived; `bb environment cleanup <id>` removes one by hand.

## Isolation of a second thread

When the session instructions say «ПАПКА ЗАНЯТА» and the task changes files:
call `project_isolate` first, then `update_environment_directory` with the path
it returns, and end the turn. Work and commit in the copy. At the end call
`project_land`; if the main folder is busy or has edits, the plugin lands the
commits later by itself. Until `project_land` (or archiving) the copy is never
landed or removed. Ignored files the main folder lacks (for example `.local/`)
keep the copy: move or delete them first. Conflicts are reported and change nothing. A
read-only task needs no copy. Settings: `bb plugin config project-catalog set
autoPull auto|check|off`, `cleanupMissingWorktrees true|false`.

## Infrastructure map

Every project may have `INFRASTRUCTURE.md` in its root (format and rules —
skill `infrastructure-map`). The plugin reads it from each project's main copy
on a timer (setting, default 60 minutes; in-process, no `bb` processes) and
writes the map into the project set in its settings: `map/README.md`,
`map/bb.md` (machines, plugins with source, version and machines they run on,
tool catalog sources, access gaps) and `map/projects.md` (summary: prod/dev
where, source, description present/missing/stale; sections per project).
Files are written only when content changed; a commit (only the map files)
happens when `infraAutoCommit` is on and the folder is a git repository; with
`infraAutoPush` also on, the commit is pushed (plain `git push` to the
upstream, never forced; a failed push keeps the commit and shows the error).
Settings that list machines to leave alone (quiet, hide, ignore — by key or
label) do not count as machines a plugin works on.

```bash
bb catalog infrastructure              # last pass: counts, unread machines, write result
bb catalog infrastructure --refresh    # collect now and write the map if it changed
bb catalog infrastructure --json       # per project state and deployed rows; machines; plugins
bb catalog infrastructure --template   # INFRASTRUCTURE.md template
```

Only `INFRASTRUCTURE.md` and BB lists are read; values of secret plugin
settings are never read. Lines that look like keys, tokens or passwords are not
copied and the project gets «возможный секрет в описании».

### Schedules, agent layer and roles in the map

Each pass also reads (one host call per connected machine, read only):
schedules — user crontab, `/etc/cron.d` and systemd timers not from system
packages, own launchd agents on macOS (name, schedule, command without
secret-looking arguments); the agent layer — `~/.claude/CLAUDE.md` and
`~/.codex/AGENTS.md` (size, date, names of managed blocks, never content),
global skills (names, link targets), Claude Code plugins and hooks, user-level
MCP server names (no addresses or keys), `AGENTS.md`/`CLAUDE.md` in folders
holding several projects (`/srv/projects`). From BB: enabled automations
(automations plugin overview: name, schedule, project, agent or script, last
run), plugin settings that look like intervals, agent roles (agent-roster
`roster_list`, skipped when the plugin is absent). `map/bb.md` gets
«Расписания и фоновые службы», «Инструкции и навыки агентов по машинам» and
«Агенты»; `map/projects.md` gets «Расписания и агенты проектов» and the
optional `INFRASTRUCTURE.md` section «Расписания» (what the project itself
runs on its servers). Origins of skills and files: the manual file's section
«Происхождение навыков и инструкций» (list items `` `name` — origin ``,
optionally `` `Machine: path` ``), else a link target, else «руками». The
roster lives only in agent-roster's storage, so its export is written to
`private/agent-roster/roster.json` of the map project when it changes.

### Access audit

`bb catalog infrastructure audit [--json] [--no-notify]` — and, with setting
`infraAuditDays` > 0, a background pass every N days. On every connected
machine (one host call each, no `bb` processes) it reads only public
material: fingerprints of `~/.ssh/*.pub` and of `authorized_keys` lines (with
their comments) of users it can read, and `Host` names of `~/.ssh/config`.
Private keys are never opened. It compares them with the `SHA256:…`
fingerprints in the map's manual access file and writes `map/audit.md`
(date, per machine, only differences; none — one line):

- «На машине есть, в карте нет» — key, allowed login or ssh host the file
  does not mention;
- «В карте есть, на машине уже нет» — a fingerprint from a table row that
  names BB machines (by the file's machines table with `host_…` ids), all of
  them checked, none has it;
- «Машина не на связи — не проверена»;
- «Вернулся отозванный ключ» — a fingerprint from a section whose heading
  says «Отозвано» is back on a machine;
- «Новое расписание на машине» — a cron entry, timer or launchd agent that
  was not there on the previous audit (the first audit only remembers them).

Keys and hosts the map deliberately does not track go into a section
«Не ведём в карте»: fingerprints, or comment/host patterns in backticks
(`*` — any characters). Unknown headings and formats are tolerated.

Notification: one message to the thread in `infraAuditNotifyThread`, only
when the differences appeared or changed since the last pass (first line
«Владельцу в Telegram от BB Infrastructure», up to five lines, link to the
file). No differences — silent. `--no-notify` neither notifies nor remembers.

```bash
bb catalog infrastructure audit             # run now, write map/audit.md, notify on change
bb catalog infrastructure audit --no-notify # same, without notification
```

A project with code but without `INFRASTRUCTURE.md` gets, once, a line in the
instructions of a thread asking to compose it from what is already in the
project (setting `infraAsk`). The plugin remembers it asked.

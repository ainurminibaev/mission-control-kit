**English** · [Русский](README.ru.md)

# Project Catalog

Adds a **Проекты** tab and a `bb catalog` command: one central card per BB
project (description, the user's notes, category, tags, aliases, links,
status) and the state of the project's folders on every machine.

BB stores only a project's name, git remote and folders, and finds a project
by name. The catalog is kept in the plugin's storage on the BB server, so every
machine, agent and the tab read the same cards.

## What it does

- **Infrastructure map.** On a timer (setting, default 60 minutes) reads each
  project's `INFRASTRUCTURE.md` and what BB knows (machines, plugins, tool
  catalog) and writes `map/README.md`, `map/bb.md`, `map/projects.md` into the
  project chosen in settings, only when they change; optional commit of those
  files only and optional push. `bb catalog infrastructure [--refresh] [--json] [--template]`. **Schedules and agent layer**: BB automations, plugin intervals, cron/systemd/launchd on machines; agent instruction files, global skills, Claude Code plugins/hooks, user MCP names, agent roles → sections of `map/bb.md` and `map/projects.md` (names, sizes, dates — no contents). **Access audit** (`infraAuditDays`, off by default; `bb catalog infrastructure audit`): SSH key fingerprints on connected machines (`*.pub`, `authorized_keys`, `~/.ssh/config` hosts; never private keys) against the map's manual access file → `map/audit.md`; notifies a thread only when differences change. A
  project with code but no description is asked once to write one.
- **Tab.** Search (a Russian spelling finds a Latin name), category chips,
  filters by machine and state, cards grouped by category, and a card page with
  inline editing, per-machine state and the list of differing files.
- **Categories.** A project can sit in up to four categories (comma-separated;
  the first is primary). Categories can be arranged into named groups, shown as
  separate blocks of the sidebar. A group heading filters the whole group.
  Resting the pointer on a category or group for a moment shows a pencil; it
  opens a small editor in place: rename a category and choose or create its
  group, or rename and delete a group (its categories stay, ungrouped).
- **Quick actions.** In a row, on hover, overlaid on its right edge without
  reserving width: recent threads of the project (hover or click), edit, new
  thread. Hidden on touch screens; the panel has the same actions.
- **Applied filters** show as chips under the search field, each with ×, plus
  **Сбросить фильтры**. In the panel: copy path, open the repository,
  check copies, describe with an agent, and one-click category and tag editing.
  **Показать в боковой панели** scrolls the app sidebar to the project's thread
  group and highlights it; it needs a thread list that marks project groups
  with `data-sidebar-project-id`.
- **Two searches.** The field above the list searches projects; while it is
  filled, every sidebar section shows how many matches it holds. The field in
  the sidebar filters the sections themselves.
- **Keyboard.** `/` search, `↑`/`↓` move through the list, `N` new thread in
  the open project, `Esc` closes the panel.
- **CLI for agents.** `bb catalog find|list|show|describe|set|unlock|categories|group|sync|pull|history|worktrees`.
  Output is a few compact lines; `--json` is available. Commands and limits are
  documented in `skills/project-catalog/SKILL.md`.
- **Automatic description.** A thread working in a project with no card, or
  whose README/AGENTS.md/CLAUDE.md changed while the card is older than 14
  days, is asked once to run `bb catalog describe`. The plugin calls no model
  and runs nothing in the background for this.
- **Manual edits are kept.** A field edited in the tab or with `bb catalog set`
  is locked: automatic description skips it. Notes are never written
  automatically. A lock is removed in the card or with `bb catalog unlock`.
- **Copies on machines.** The host module's scan reports git state
  (uncommitted, unpushed, behind, stash) or, for folders without git, compares
  the contents of copies on two machines by hash. The scan never fetches,
  commits, copies or deletes. Scans run every three hours, when the tab opens with data
  older than 30 minutes, and on demand.

A git repository nested in a folder that is not a repository itself is judged
by its own git state and left out of the file comparison.

Copies that are separate on purpose (for example an experiment in its own
folder) can be marked in the card or with `bb catalog set <project>
--independent yes`; they are then not compared with each other. Sub-folders
that are meant to differ on every machine are listed in the card or with
`--local-paths "a,b"`; unsaved git work inside them is still reported.

- **Safe pull before work (0.4.0; by code since 0.6.0, queued since 0.7.0).**
  A project thread's first message waits in the queue («Синхронизирую папку
  проекта», at most 5 minutes) while the plugin runs `git fetch` on the
  thread's machine and folder and fast-forwards only a clean branch that has an
  upstream; then the message goes and the result is in the session
  instructions. Files never change under a running turn. Nothing is pulled
  when another thread (hidden ones too) works in the same, a nested or an
  enclosing folder now or in the last 15 minutes, when the thread list cannot
  be read, or when `.bb/hands-off` exists. Setting `autoPull`:
  `auto` / `check` / `off`. Fetch never writes `FETCH_HEAD`. The tool
  `project_sync` and `bb catalog pull [--check] [--thread <id>]` repeat it.
- **Background (0.6.0).** Every 30 minutes: fetch the projects touched in the
  last week (remote refs only), rescan them, and land finished isolated work.
  Removing BB records of worktrees whose folder is gone is off by default
  (`cleanupMissingWorktrees`).
- **Isolation (0.7.0).** A thread that starts in a busy git folder must call
  `project_isolate` before editing: a git worktree from the folder's HEAD on
  branch `bb/iso-<thread>`, with `.worktreeinclude` files and
  `.bb-env-setup.sh`; the agent moves there with `update_environment_directory`.
  Committed work lands back by fast-forward, or by rebasing the copy's own
  branch, when the copy is clean and the main folder is clean and free
  (`project_land`, then again when threads go idle and every 30 minutes).
  Only copies whose thread called `project_land`, or is archived, are landed:
  an idle thread between turns keeps its copy and unfinished commits (0.8.0).
  Conflicts change nothing. The copy is removed after landing; its branch only
  with `branch -d` once it is in the main branch. Uncommitted work — including
  ignored files that are not byte-identical in the main folder (build and
  dependency folders aside) — is never landed or removed. If the thread list or
  git fails, nothing is touched.
- **Sync history.** The last 40 pulls and checks per project (machine, thread,
  result) are kept in plugin storage, shown in the card as «Синхронизация» and
  printed by `bb catalog history [project]`.

- **Worktrees (0.5.0).** `bb catalog worktrees [project] [--no-sizes]` and a
  card section list the extra copies BB made for threads: machine, branch,
  size (`du`, cached for an hour), live and archived threads, and a state.
  States: in work, idle for a week, orphaned (no live thread but not removed),
  missing (the folder is gone, the record stayed), being removed. Problems come
  first. The plugin never deletes a worktree; BB removes one five minutes after
  its last thread is archived, and `bb environment cleanup <id>` removes a stale
  one by hand.

## Limits

- The plugin never merges, rebases, stashes, resets or pushes. Divergence is
  shown, and a person or agent resolves it deliberately.
- Plain folders are not synchronised; keep such a project on one machine or
  make it a git repository.
- An offline machine shows its last known state.
- "Behind" relies on the refs from the last `git fetch`.
- Folders are walked to depth 10 and 4000 files, skipping dependency and build
  directories; files over 2 MiB are compared by size.
- Project icons come from Machine Tabs when it is installed; otherwise a
  letter is shown.
- Cards live in BB's plugin storage on the server and are covered by BB's own
  backup, not by this repository.

## Install or update

```sh
cd plugins/project-catalog
npm ci
npm test
npm run check
bb plugin build .
bb plugin install . --yes
```

After changing an installed copy: `bb plugin build . && bb plugin reload project-catalog`.
Remove with `bb plugin uninstall project-catalog`; cards stay in BB storage.

Check: `bb catalog list` prints the projects, and the **Проекты** tab opens at
`/plugins/project-catalog/projects`.

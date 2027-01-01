**English** · [Русский](README.ru.md)

# Plugin Keeper (id `voice-mode-keeper`)

Automatically preserves the managed Voice Mode catalog installation's personal
customizations. It does not create a fork or supply a voice model.

Every 30 seconds and after startup it detects a changed installed release,
waits for BB's update job to finish, validates the exact source edits in an
isolated copy, runs regression tests and TypeScript, builds, then reloads.
No network package installation happens during validation. The original
catalog release is left untouched if compatibility checks fail. Failed
activation restores the original source/bundle; a journal handles interrupted
activation on the next check. A visible notification and the plugin settings
page report incompatible releases.

The voice, connection mode and other explicitly allowlisted nonsecret
preferences are preserved across releases. Credentials are never accessed or
copied. Same-install preferences changed by the user take precedence over the
cached values. Disabled Voice Mode is not re-enabled.
After successful preservation it updates the private bb-config snapshot.

Any new release is attempted: each edit's source anchor may move or be
reformatted (line breaks and indentation are ignored when matching) but must
still occur exactly once. Whether the result works is decided by upstream
tests, the added regression tests, TypeScript and build in staging; on any
failure the release keeps running unmodified and a notice explains why. This
is a tested compatibility layer, not a guarantee about every future version.

It also checks three catalog plugins with `patch_keeper.py` after startup,
after an update and every 10 minutes. Needs You and KodaForge can use patch
files with `patch --fuzz=2`. Tokenomics uses a unique source anchor in its installed catalog copy.
If the release already returns a JSON null, it is left as is. With a missing
or ambiguous anchor, the keeper reports that it could not apply the change.
After editing a staged copy, it builds using the installed dependencies and
reloads; a failed start restores the original files and bundle.
Tests: `python3 plugins/voice-mode-keeper/test_patch_keeper.py`.
KodaForge shows Close all only in the workspace tab context menu.

Restore from bb-config with `python3 scripts/restore.py --plugins --apply`.
The sibling `plugins/voice-mode` patch directory must remain alongside this
plugin. `npm ci` installs the pinned validation toolchain. No manual reapply
is needed for compatible updates. Inspect `bb plugin rpc call
voice-mode-keeper status --json` and the settings page for the current state.

Keeper finds the bb CLI itself: the optional `cliPath` setting is used while
the file exists; otherwise `BB_CLI`, then `bb` on the plugin process's PATH
(BB puts its running version there). A saved path under `app-versions/<old>`
goes stale after a BB update, so leave the setting empty. It is
unrelated to the voice provider's authorization; no credentials are accessed.

Keeper can retire a rule once the exact catalog release contains the complete
fix. Its status becomes `retired`. Set `forceRules` to the plugin ID (or a
comma-separated list) to re-enable it. If `retirementNoticeThread` is set
in BB, Keeper queues one notice per retired rule. Ambiguous delivery is
recorded in the status to avoid duplicate messages. The value `auto` means the
thread that talks to the owner now (Personal Assistant). The address is looked
up when the notice is sent: an archived or deleted thread is skipped for that
one, then for a push notification; with no recipient Keeper tries again hourly.

Before notifying, Keeper runs the private settings snapshot and its drift
check. It records the upstream version in the rule registry and
`docs/customizations.md`, with a local-only commit. If either file has local
edits, Keeper leaves a patch in `.local/plugin-patches/kept/` and reports it
in the notice.

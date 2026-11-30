# Shared Guides

Skills-only plugin. (Project logos use the `project-logo` skill of the Project Logo plugin.) Global Custom instructions in BB keep only short triggers
("when and what"); the procedures ("how") live here and load on demand.

| Skill | Trigger block in Custom instructions |
|---|---|
| bb-config-tracking | `[bb-config tracking]` |
| thread-transfer | `[thread transfer]` |
| agent-compat | `[agent compatibility]` |
| project-memory | `[project memory]` — added to every thread by this plugin (`contributeInstructions`), not Custom instructions (that field is full) |

No UI, tools or settings; the server only contributes the `[project memory]` trigger. Install: `bb plugin install path:<checkout>/plugins/shared-guides --yes`.

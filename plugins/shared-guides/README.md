# Общие правила для агентов (Shared Guides, id `shared-guides`)

Global Custom instructions in BB keep only short triggers ("when and what");
the procedures ("how") live here as skills and load on demand. Blocks that do
not fit into Custom instructions (the field is full, 4096 characters) are added
to every thread by this plugin through `bb.agents.contributeInstructions`.

| Skill | Trigger block |
|---|---|
| bb-config-tracking | `[bb-config tracking]` — Custom instructions |
| thread-transfer | `[thread transfer]` — Custom instructions |
| agent-compat | `[agent compatibility]` — Custom instructions |
| project-memory | `[project memory]` — this plugin, always |
| testing | `[testing]` — this plugin, always |
| infrastructure-map | `[infrastructure map]` — this plugin, only when the setting is filled |
| inline-vis-pack | `[inline-vis files]` — this plugin, only while the BB experiment `inlineVisEmbedAssets` is off |

Settings (personal, kept in the private snapshot, not in this repository):

- `mapProject` — name of the BB project with the infrastructure map
  (machines, servers, who reaches what). Empty — no `[infrastructure map]` block.
- `mapLocation` — where that project lives (machine and folder), optional.

```sh
bb plugin config shared-guides set mapProject "<project name>"
bb plugin config shared-guides set mapLocation "<machine: folder>"
```

`inline-vis-pack` ships `pack.py`: packs an HTML page and its neighbouring
images, CSS and JS into one file for inline-vis (remote BB does not load them
from the sandboxed preview). Test: `python3 -I skills/inline-vis-pack/pack_test.py`.
Since 0.8.0 the block is left out when BB 0.52+ embeds the neighbours itself
(experiment `inlineVisEmbedAssets`, `bb settings experiment inlineVisEmbedAssets true`;
up to 16 MiB and 256 files). BB reloads the plugin when the experiment changes;
older BB without the experiment API keeps the block.

A changed block reaches a thread when its provider session starts again (new
thread, restart). Test: `npm test`. Install from the released tag
(`git:…bb-config@semver:shared-guides/…`).

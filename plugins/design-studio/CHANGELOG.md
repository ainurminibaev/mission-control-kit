# Changelog

## 0.1.2 — 2027-01-01

- New pinned skill `unslop-dashboard` (yasirnoori/unslop-dashboard, MIT): redesign of generic
  dashboards, admin panels and boards layer by layer, with ready CSS tokens and three small charts.
  A project's own brand style still comes first.

## 0.1.1 — 2026-12-27

- New pinned skill `research-visuals` (google-gemini/demolab, Apache-2.0): charts, diagrams and
  illustrations for reports and research. Its Nano Banana script and API reference are left out:
  images come from BB's image-gen, exact figures from HTML/SVG, no Gemini key
  (`references/report-visuals.md` overrides the upstream text).

## 0.1.0 — 2026-12-19

- Vendored copies store their SKILL.md as SKILL.upstream.md (Codex discovers nested SKILL.md), check ignores __pycache__.

- Router skill `design-studio`: brief → knowledge base → route → variants → build → self-check → delivery.
- Pinned vendored skills (see `vendor.lock.json`): impeccable, hallmark, taste-skill, taste-copywriting,
  ui-ux-pro-max, frontend-slides, frontend-design, better-ui, interface-review, improve-animations,
  review-animations, avoid-ai-design, web-design-guidelines, motionmaxxing, unslop.
- `scripts/vendor.py --check | --apply | --list | --hydrate NAME`.

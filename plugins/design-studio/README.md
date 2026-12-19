# Design Studio

Один навык `design-studio` для всех агентов BB (Claude Code, Codex) на всех машинах.
Он маршрутизирует дизайн-задачи (сайт, интерфейс, презентация, картинки, моушн) по
закреплённым копиям сторонних навыков из `vendor/` и по базе знаний.

- `skills/design-studio/` — маршрутизатор и справочники (routes, checks, knowledge-base, lessons).
- `skills/design-studio/vendor/<name>/` — копии сторонних навыков на коммитах из
  `skills/design-studio/vendor.lock.json`, без тяжёлых медиа. Лежат внутри папки навыка, потому что
  BB копирует на машины только её; как отдельные навыки не регистрируются и не спорят друг с другом.
- `skills/design-studio/scripts/vendor.py` — `--check` (сверка с lock), `--apply` (пересобрать vendor/),
  `--hydrate NAME` (полная копия того же коммита с медиа в `~/.cache/design-studio`).

Обновление стороннего навыка: поменять коммит в `skills/design-studio/vendor.lock.json`, `--apply`, поднять версию
в `package.json`, запись в CHANGELOG, `npm test`. Само ничего не обновляется.

Лицензии сторонних навыков (MIT, Apache-2.0, CC-BY-4.0) лежат в их папках; список — `vendor/MANIFEST.json`.

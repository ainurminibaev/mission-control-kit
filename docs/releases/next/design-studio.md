# Design Studio (`plugins/design-studio`)

Один навык `design-studio` для всех агентов BB (Claude Code, Codex) на всех машинах:
сайт, интерфейс, презентация, картинки, моушн. Бриф → база знаний (тег `design`) →
выбор навыков → 2–3 варианта → сборка → самопроверка (скриншоты 1440/390, Hallmark
sloplint, детектор и critique/polish Impeccable) → сдача.

Внутри — закреплённые копии: impeccable, hallmark, taste-skill, taste-copywriting,
ui-ux-pro-max, frontend-slides, frontend-design, better-ui, interface-review,
improve-animations, review-animations, avoid-ai-design, web-design-guidelines,
motionmaxxing, unslop. Отдельными навыками они не регистрируются.

## Установка и проверка

```bash
bb plugin install --yes plugins/design-studio
python3 plugins/design-studio/skills/design-studio/scripts/vendor.py --check
bb skill list | grep design-studio
```

## После установки (по желанию)

Если раньше ставили эти навыки отдельно (`~/.claude/skills`, `~/.agents/skills`,
пользовательские навыки BB, плагин Claude `frontend-design`), их можно удалить,
чтобы не срабатывали параллельно: набор уже содержит те же навыки.
Подключение 21st.dev MCP — отдельно, своим ключом (см. docs/customizations.md).

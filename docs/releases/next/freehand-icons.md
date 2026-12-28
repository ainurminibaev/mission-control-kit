# Freehand Icons (`plugins/freehand-icons`)

Лёгкий UI-плагин BB, регистрирующий через `app.slots.experimental_providerIcon` отдельные иконки для ACP-провайдеров Freehand:
- `acp-freehand-codex` — крупный знак OpenAI и маленькая зелёная «F» в углу.
- `acp-freehand-gemini` — крупная звезда Gemini и такая же «F».

Не дублирует `provider-acp` и не меняет ID провайдеров, поэтому все существующие треды и будущая интеграция с каскадом сохраняются без потерь.

## Установка и проверка

```bash
bb plugin install --yes 'git:https://github.com/ainurminibaev/bb-config.git@semver:freehand-icons/:>=0.2.0 <1.0.0'
bb plugin source freehand-icons
```

С 0.2.0 плагин умеет узнать и обновить версию Freehand на машинах. Показывает её и даёт кнопку Config Updates 0.6.0:
раздел «Инструменты на машинах», `bb config-updates tools|tool-update`.

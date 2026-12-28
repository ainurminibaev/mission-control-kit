# Freehand Icons (`plugins/freehand-icons`)

Лёгкий UI-плагин BB, регистрирующий через `app.slots.experimental_providerIcon` отдельные иконки для ACP-провайдеров Freehand:
- `acp-freehand-codex` — крупный знак OpenAI и маленькая зелёная «F» в углу.
- `acp-freehand-gemini` — крупная звезда Gemini и такая же «F».

Не дублирует `provider-acp` и не меняет ID провайдеров, поэтому все существующие треды и будущая интеграция с каскадом сохраняются без потерь.

## Установка и проверка

```bash
bb plugin build plugins/freehand-icons
bb plugin install --yes plugins/freehand-icons
bb plugin logs freehand-icons
```

С 0.2.0 плагин также показывает версию Freehand на машинах и обновляет её (`bb freehand status|update`).

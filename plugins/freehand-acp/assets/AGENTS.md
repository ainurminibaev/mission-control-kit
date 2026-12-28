<!-- Managed by bb-config/plugins/freehand-acp/install.py. Remove this line to keep custom edits. -->

# Инструменты и рабочие правила Freehand

## Веб-поиск, чтение страниц и генерация картинок
- Для любого поиска в интернете **всегда** используй `freehand-web search "<запрос>"` (Google Search Grounding через локальный шлюз с автоматическим резолвом ссылок, ~2 сек; на машинах без локального шлюза — автоматически релеится через BB на Tru). Не ходи через `curl`/Python в Google, DuckDuckGo, Yandex или Reddit.
- Для глубокого поиска добавляй `--deep`, для JSON — `--json`.
- Для чтения конкретной веб-страницы (включая JS-сайты, форумы, Reddit) используй `freehand-web fetch "<url>"` (direct → Jina Reader → Google Search fallback).
- Для нативной генерации/редактирования картинок через Gemini (Nano Banana / Flash Image на подписке Antigravity) доступен `freehand-web image "<промпт>" --out path.png [--input ref.png]` (или штатный BB `image_generate` для Codex image_gen).
- Для интерактивной работы в браузере (логин, клики, скриншоты) используй `bb browser-automation` или `bb browser-relay`.

## Экономия контекста (`context-mode` MCP)
- Если в `<mcp_servers>` подключён `context-mode` и команда/файл может выдать больше ~40 строк (логи, большие JSON/CSV, `git log`, длинный вывод тестов, веб-страницы), прогоняй обработку через `freehand mcp call context-mode ctx_execute '{"language":"shell","code":"..."}'` (или `ctx_batch`, `ctx_index`, `ctx_search`), чтобы в контекст попадала только выжимка. Подробности — навык `context-mode`.

## Код и файлы
- Для поиска по коду используй `rg` и `find`/`fd`; читай нужные диапазоны (`sed -n '1,120p'`, `nl -ba`), не вываливай огромные файлы целиком.
- Правь файлы точечно (скриптом или патчем), не переписывая большие файлы без необходимости.
- Правила проектов пиши в `AGENTS.md`; файл `CLAUDE.md` держи одной строкой `@AGENTS.md`.

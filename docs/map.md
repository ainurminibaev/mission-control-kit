# Что где лежит

bb-config — единая точка входа во всю кастомизацию BB: здесь и сам набор
(свои плагины, скрипты, настройки), и указатели на всё, что живёт отдельно.
Состав набора и зависимости — [components.md](components.md), история и
восстановление каждой доработки — [customizations.md](customizations.md),
обновления — [updates.md](updates.md).

## Три слоя глазами агента

| Слой | Что туда входит | Где задаётся |
|---|---|---|
| **Видит всегда** (каждый тред, каждый ход) | Custom instructions — 9 коротких блоков, лимит поля 4096 знаков; блоки от плагинов (`contributeInstructions` и статические инструкции плагина) — без общего лимита; `AGENTS.md` проекта (BB читает `.bb/AGENTS.md`, Codex — `AGENTS.md`, Claude — `CLAUDE.md` с `@AGENTS.md`) | поле настроек BB (приватный снимок); код плагинов; репозиторий проекта |
| **Достаёт сам**, когда нужно | навыки (skills), инструменты плагинов и MCP, каталог инструментов, база знаний, карта инфраструктуры, каталог проектов | BB сам объявляет навыки и инструменты установленных плагинов — отдельно описывать их не нужно |
| **Где хранится и как восстановить** | исходники своих плагинов — `plugins/<id>/`; обезличенные настройки — `config/`; личные — приватный снимок `.local/config/` (`scripts/snapshot.py`); личные заметки — `.local/docs/` (`.local` может быть ссылкой на `private/` приватного репозитория инфраструктуры); зашифрованная копия личного — `scripts/private_backup.py` | восстановление — `scripts/restore.py`, обновление — `scripts/updates.py apply` |

Правило: в Custom instructions — только «когда и что» одной-двумя строками;
«как» — в навыке. Не помещается в 4096 — блок добавляет плагин.

## Блоки инструкций

Фактический список из инструкций нового треда (03.12.2026).

| Блок | Кто добавляет | О чём |
|---|---|---|
| `[bb-config tracking]` | Custom instructions (текст — `config/tracking-instructions.txt`) | любую кастомизацию BB сохранять в bb-config; навык `bb-config-tracking` |
| `[project logos]` | Custom instructions | значок проекта; навык `project-logo` |
| личный блок о хранении проектов на сервере | Custom instructions (приватный снимок) | где лежат проекты на основном сервере |
| `[thread transfer]` | Custom instructions | перенос треда с той же моделью и машиной; навык `thread-transfer` |
| `[codex delegation]` | Custom instructions | поручение Codex — строго по навыку `codex-delegation` (плагин `codex-delegation-watch`, свой репозиторий) |
| `[agent compatibility]` | Custom instructions (текст — `config/agent-compat-instructions.txt`) | правила для Claude и Codex одновременно; навык `agent-compat` |
| `[browser relay]` | Custom instructions | Chrome пользователя только через `bb browser-relay` |
| `[after Mac]` | Custom instructions | после работы на Mac закрыть открытые самим вкладки, окна, приложения и диалоги; чужое не трогать (18.12.2026, ≈190 знаков; поле занято на 3970 из 4096) |
| `[subthreads]` | Custom instructions + навык `subthreads` (Shared Guides) | подтреды через каскад, форма задания, архивирование; подробности — навык |
| `[tool choice]` | Custom instructions | четыре ступени выбора инструмента |
| `[project memory]` | `shared-guides` («Общие правила для агентов») | индекс «Память проекта» в `AGENTS.md`, заметки в `docs/memory/`, шаблон и правила в навыке `project-memory` |
| `[infrastructure map]` | `shared-guides`, если задана настройка `mapProject` | где собранная карта и ручной файл доступов, что править при смене сервера/деплоя/доступа/MCP; навык `infrastructure-map` |
| Git Thread Provenance | `git-thread-provenance` (bb-config) | трейлер `BB-Thread:` в коммитах и PR |
| Лимиты | `limit-guard` (bb-config) | работа у порога лимита подписки |
| Project Catalog | `project-catalog` (bb-config) | синхронизация папки проекта при первом сообщении; один раз на проект с кодом без `INFRASTRUCTURE.md` — просьба составить его (`infraAsk`) |
| Project Logo | `project-logo` (bb-config) | автоматический значок проекта |
| Image Gen | `image-gen` (bb-config) | генерация картинок без новых тредов |
| Local Transcribe | `local-transcribe` (свой репозиторий) | расшифровка записей на исполнителях |
| Правила исполнителя Codex | `codex-delegation-watch` (свой репозиторий), только треды Codex | план и допущения до кода, согласование отхода, проверки перед «готово», отчёт |
| Mac Computer Use | `mac-computer-use` (свой репозиторий) | порядок действий на Mac: CLI → Accessibility → AppleScript → экран |
| Агенты | `agent-roster` (проектный) | список ролей агентов и как им писать |
| Личный помощник, база знаний | `personal-assistant`, `knowledge-base` (проектные) | связь с владельцем, правила общения; личная база знаний |
| Каталог инструментов | `tool-catalog` (отдельный) | найти и вызвать внешний инструмент |
| Присмотр | `thread-watch` (отдельный) | ответ на `[Присмотр]`, постановка присмотра |
| bb-guide, connect, browser-automation, workflows | встроенные плагины BB | CLI `bb`, публичные ссылки на порты, превью браузера и workflow |

## Плагины по «домам»

Дом каждого плагина — в [`config/plugin-homes.json`](../config/plugin-homes.json)
(`bb-config`, `project`, `ignore`; без записи — `bb-config`, если плагин в
манифесте). Проверка: `python3 scripts/plugin_scope.py show <id>`.

| Дом | Что это | Где код | Как ставится |
|---|---|---|---|
| Настройки авто-памяти CLI | `agent-memory-rollout` (запись по отдельному разрешению) | `plugins/agent-memory-rollout/`, [скрипт проверки](../scripts/agent_memory_defaults.py) | шаг обновления и инструкция в [docs/customizations.md](customizations.md) |
| Набор bb-config | свои плагины (`config-updates`, `shared-guides`, `project-catalog`, `limit-guard`, `image-gen`, `thread-description` и др.; у автора стоят из Git-тегов bb-config) | `plugins/<id>/`, теги `<id>/vX.Y.Z` | `scripts/updates.py apply` (шаг `bundle`), состав — [components.md](components.md) |
| Свои отдельные репозитории (дом — bb-config: манифест и снимок настроек здесь) | `local-transcribe`, `codex-delegation-watch`, `voice-mode` (форк), `kodaforge` (форк) — в наборе; `mac-computer-use`, `browser-relay` — только в манифесте | собственные репозитории (ссылки — `config/bundle.json`, `config/plugins.json`) | Git-источник BB, обновления — `bb plugin update`; восстановление — `restore.py` |
| Проектные | `agent-roster`, `personal-assistant`, `knowledge-base`, `telegram-projects`, `codex-hook-trust`, `codex-project-trust` и др. | репозиторий своего проекта | команда `install` из `config/plugin-homes.json`; восстановление — их проект |
| Из каталога BB | `handoff`, `inbox`, `tokenomics`, `codex-realtime` и личный выбор (`usage`, `limits`) | чужие репозитории | `bb plugin install …@bb-community`; правки поверх — Keeper (`plugins/voice-mode-keeper`) |
| Встроенные | `custom-instructions`, `connect`, `workflows`, провайдеры и др. | приходят с BB | состояние вкл/выкл — приватный снимок, `restore.py` |

Личные адреса, папки и машины здесь не пишутся: см. приватный снимок
`.local/config/` и `config/plugin-homes.json`.

## Голос и распознавание

Три разных сервиса; объединять их маршруты не нужно.

| Что | Для чего | Чем распознаёт | Где код и настройка |
|---|---|---|---|
| Служба речи сервера (`voice-to-text`, AI service `personal-assistant/server-speech`) | микрофон BB и `bb voice transcribe`; голосовые моста Telegram, бота и агентов помощника | `--source bb`: сразу Codex (диктовка Codex Desktop), при сбое — локальные модели. `--source bot` (по умолчанию): сначала определение языка; татарский/тюркский → локальная `multi`, остальное → Codex, при сбое → GigaAM `ru` | продукт `personal-assistant`, `deploy/speech` и `docs/speech.md` его репозитория; выбор для голоса — Settings → AI services → voice |
| Voice Mode | живой голосовой разговор с агентом | Live 1.1 через вход Codex (расшифровка встроена в Live); запасной — Realtime 2.1 с `gpt-4o-mini-transcribe` | `voice-mode` (свой репозиторий), правки — Keeper |
| Local Transcribe | встречи и длинные записи: спикеры, итоги, PDF; сервис расшифровки для всего, что не диктовка | только локальные модели; Codex не используется намеренно | `local-transcribe` (свой репозиторий) |

Модели службы речи (`ru` с определением языка, `multi`) запускаются по запросу и
выгружаются при простое. GigaAM есть и в службе речи, и в Local Transcribe:
помощник ставится на серверы без Local Transcribe, поэтому дубль осознанный.
Медленный голос: сначала `journalctl -t voice-to-text` (режим, маршрут, время
определения языка и Codex на каждую запись), затем нагрузка машины.

## Источники знаний

| Источник | Что даёт | Как пополняется |
|---|---|---|
| Каталог инструментов (`bb tools`, `tool_search`) | внешние инструменты (MCP) с любой машины BB | сканирует `.mcp.json`, `.codex/config.toml`, `.bb/tool-sources.json` проектов раз в 10 минут, списки инструментов — раз в 6 часов, вручную — `bb tools refresh`; проектный источник виден только своему проекту, пока его не открыли через share/grant |
| Каталог проектов (`bb catalog`) | найти проект по смыслу, описание, копии на машинах | автоописание агентом, правка `bb catalog set` |
| База знаний (`kb_search`, `kb_add`) | личные сохранённые материалы: рилсы, репозитории, гайды | `kb_add`, отдельный приватный репозиторий |
| Карта инфраструктуры (навык `infrastructure-map`) | что где развёрнуто (prod/dev), откуда взято, кто куда ходит, машины и плагины BB; без секретов | собирается сама (`project-catalog`, `bb catalog infrastructure`) из `INFRASTRUCTURE.md` проектов в `map/` приватного проекта карты; вручную — только `машины-и-доступы.md` (доступы между машинами BB); место — блок `[infrastructure map]` |
| Инструкции и навыки на машинах агентов | глобальные `CLAUDE.md`/`AGENTS.md`, навыки, плагины и хуки Claude Code, MCP уровня пользователя, расписания машин — вне BB | см. карту инфраструктуры (`map/bb.md`), собирает `project-catalog` |
| Список агентов (`bb agent-roster`) | роли агентов и оркестраторов, их треды | `bb agent-roster add/update` по просьбе владельца |

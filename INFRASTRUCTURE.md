# Инфраструктура: bb-config

Что где работает, откуда взято и кто куда ходит. Репозиторий публичный: здесь
нет адресов, имён машин и секретов — конкретная установка видна в карте
инфраструктуры владельца (её собирает плагин `project-catalog`). Чего нет —
«нет». Правится в том же заходе, когда меняются состав набора, места установки,
доступы или MCP.

## Развёрнуто

| Что | Окружение | Где работает | Источник и версия | К чему ходит и чем | Как перенести/восстановить |
|---|---|---|---|---|---|
| Плагины набора (свои и внешние) | prod | сервер BB; части отдельных плагинов — на машинах-исполнителях, указанных в их настройках | этот репозиторий: свои — `plugins/<id>`, теги `<id>/vX.Y.Z`; внешние — каталог BB или их Git; состав — `config/bundle.json`, [docs/components.md](docs/components.md) | GitHub (чтение релизов и исходников) — без ключа для публичных репозиториев; личные токены плагинов — в их секретных настройках BB | `python3 scripts/updates.py apply` или `scripts/restore.py --plugins --apply`, см. [docs/customizations.md](docs/customizations.md) |
| Plugin Keeper (проверка патча Queue) | prod, сборка до выпуска | npm-сервер BB | `plugins/voice-mode-keeper`; рабочая копия 0.2.16 в приватном хранилище обновлений `updates/development/core-queue-keeper-0.2.16` | локальный HTTP BB, JS-ассеты активного релиза и «Каскад подписок» для треда ремонта | следующий шаг `core-queue-keeper`, проверка и откат в [docs/customizations.md](docs/customizations.md) |
| Канал обновлений (`config-updates`) | prod | сервер BB | `plugins/config-updates`, опубликованные релизы `vX.Y.Z` | GitHub Releases этого репозитория — без ключа | ставится вместе с набором; порядок — [docs/updates.md](docs/updates.md) |
| Настройки CLI (Codex) | prod | каждая машина, где работают агенты | `config/codex.json` | — | `python3 scripts/codex_defaults.py --apply --verify` на машине |
| Проверка авто-памяти CLI (`agent-memory-rollout`, по выбору) | подготовлено в репозитории | сервер BB опрашивает подключённые машины-исполнители | `plugins/agent-memory-rollout` | BB host RPC и локальные файлы настроек CLI | шаг обновления и [порядок включения записи](docs/customizations.md) |
| Личный снимок настроек | локально | checkout на сервере BB, папка `.local/` (в Git не попадает) | `scripts/snapshot.py --settings-only` | — | зашифрованный бэкап `scripts/private_backup.py`; при потере сервера — [В СЛУЧАЕ ПОТЕРИ СЕРВЕРА.md](В%20СЛУЧАЕ%20ПОТЕРИ%20СЕРВЕРА.md) |
| Локальный шлюз Gemini (`cliproxyapi`) | prod | сервер BB (systemd `cliproxyapi.service` на `127.0.0.1:8317` и `cliproxyapi-token-sync.path` через `inotify`) | `router-for-me/CLIProxyAPI` (MIT, закреплённый релиз `v8.1.18`), скрипт `scripts/cliproxyapi.py` | Google Antigravity API по OAuth-токену в `/var/lib/cliproxyapi/auth/` (автосинхронизация из токена `agy` через `cliproxyapi-token-sync.path`); локальные клиенты (Freehand) ходят на `http://127.0.0.1:8317/v1` с Bearer-ключом из `/etc/cliproxyapi/client.key` (`0600`) | `python3 scripts/cliproxyapi.py --apply` / `--check` / `--sync-token`; перезапуск `systemctl restart cliproxyapi`; см. [docs/customizations.md](docs/customizations.md) |

## Серверы и окружения

Своих серверов нет: всё работает внутри установки BB пользователя.
Разработка — в checkout этого репозитория (worktree на тред), проверка шага —
`python3 scripts/updates.py run next/<id> --development`.

## Деплой

Публикация — GitHub Release `vX.Y.Z` по поручению «публикуй обновление»;
применение у пользователя — `scripts/updates.py` (`fetch`, `begin`, `run`,
`finish`). Подробно — [docs/updates.md](docs/updates.md).

## Доступы

нет (push в репозиторий — учётка GitHub владельца на машине разработки; ключей
в репозитории нет)

## Инструменты

- `bb-config/sharp-search` — MCP веб-поиска и чтения страниц (sharp-search,
  MIT, образ Docker закреплён по digest), описан в `.bb/tool-sources.json`,
  запускается на Tru по вызову (`docker run -i --rm`, только чтение, 512 МБ).
  Ключей нет. Подробно — раздел «sharp-search» в docs/customizations.md.
- `bb-config/21st` — удалённый MCP 21st.dev (`https://21st.dev/api/mcp`, готовые
  UI-компоненты, варианты, проверка вёрстки), описан в `.bb/tool-sources.json`.
  Ключ: заголовок `x-api-key` из `.bb/21st.env` на Tru (gitignored, записан
  `bb secret request`; выпуск — 21st.dev → Settings → Security). Подробно — раздел
  «Design Studio» в docs/customizations.md.
  Ключ хранится только на Tru, источник Tru открыт всем проектам и работает с любой
  машины через каталог; копии ключа на других машинах не нужны. У 21st.dev один
  ключ на всё: после перевыпуска обновить его на Tru.
- `.mcp.json` и `.codex/config.toml` в проекте нет; остальные внешние
  инструменты — через каталог инструментов BB, `bb tools sources`.

## Память проекта

Правила — [AGENTS.md](AGENTS.md); что где лежит — [docs/map.md](docs/map.md);
доработки и восстановление — [docs/customizations.md](docs/customizations.md);
решения и исследования — `docs/requirements/`, `docs/research/`.

## Обновлено

2026-12-07

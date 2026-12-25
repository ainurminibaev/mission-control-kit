---
name: context-mode-rollout
description: "Check, dry-run or force the install of context-mode in every agent BB sees (Claude Code, Codex, Pi, Antigravity agy homes with their rules, and others) on BB machines (bb context-mode-rollout status/check/apply); explain why an agent is skipped and how new machines get it automatically."
---

# Context Mode на всех машинах BB

Плагин `context-mode-rollout` держит npm-пакет `context-mode` и его настройку
в Claude Code и Codex CLI на каждой подключённой машине BB и обновляет их.

Целевая версия: при `version = latest` (по умолчанию) — самая новая стабильная
версия с npm, опубликованная не меньше `minAgeDays` (2) дней назад; пререлизы
не берутся. Как только релиз проходит выдержку, плагин раскатывает его на все
подключённые машины. `bb context-mode-rollout status` показывает цель и её
источник. Конкретная `X.Y.Z` в `version` закрепляет версию.

## Какие агенты

С 0.4.3 список берётся из того, что видит BB на машине: провайдеры
(`bb provider list --machine <машина>`) и customAgents provider-acp. У каждого
агента — своя строка в `status`.

- Через штатный `context-mode setup` (MCP + хуки): Claude Code, Codex, Pi, а также
  ACP-агенты opencode, omp, gemini, qwen, copilot, если их CLI есть в PATH. Что
  поддерживается, говорит сам context-mode (`context-mode setup --list`).
- Antigravity (agy): каждая команда agy — отдельная цель (`antigravity-cli`,
  `antigravity-cli:agy-antig`…), со своим домом (`export HOME=` в обёртке). В неё
  пишутся MCP (`<команда> mcp add context-mode -- node …/server.mjs --agent gemini`)
  и правила `<дом>/.gemini/config/rules/context-mode.md` (`trigger: always_on`).
  Без правил Neon инструменты видит, но не вызывает. Без `--agent` context-mode 2.x
  отвечает на любой вызов «Project source --agent is missing». Хуков у agy нет.
- grok, fx, hermes и прочие — `SKIP (не поддерживается context-mode)`, это не
  ошибка. Команды нет на машине — `SKIP (нет на машине)`.
- Приложение Antigravity (`~/.gemini/antigravity/mcp_config.json`) и Cursor
  (`~/.cursor/mcp.json`) BB как провайдеров не видит: они ищутся по папке, в
  строке — «вне BB». Чужие записи сохраняются, резервная копия —
  `*.before-context-mode`.
- Файл правил без метки «Managed by BB context-mode-rollout» — пользовательский:
  не трогается, статус WARN.
- С 0.4.4 у каждого чтения есть предел: вывод команды — 8 МБ на поток и срок,
  проверка MCP — 4 МБ и 30 с, файлы настроек — 4 МБ, у команды agy читается
  только её начало. Если предел превышен, агент получает `FAIL (<причина>)`, а в
  строке статуса появляется «больше N МБ — процесс остановлен» или «не завершился
  за N с». Воркер не падает. Раньше на машине, где `agy` — сам бинарник (UA), это
  давало «ошибка вызова».

## Личность треда у Codex (0.4.2)

Codex запускает MCP-серверы с очищенным окружением, поэтому `bb` из
`ctx_execute` не знал свой тред: `bb thread tell` выглядел как сообщение
владельца. Плагин дописывает в `[mcp_servers.context-mode]` файла
`$CODEX_HOME/config.toml` строку `env_vars = ["BB_THREAD_ID", …]`, всего 7 имён
BB. Правка затрагивает только эту строку и не дублирует её. Codex заранее
проверяет правку на копии. Резервная копия — `config.toml.bak-context-mode-env-<время>`.
В статусе это агент `codex-env`. PASS — строка на месте. WARN — запись
необычная или context-mode в Codex не настроен; файл не тронут. FAIL — смотри
сообщение. Уже открытые сессии Codex увидят строку только после перезапуска
app-server (`bb thread stop`).

## Совместимость с Node и откат

- Сервер передаёт машине список допустимых версий с `engines.node` из npm
  (сейчас context-mode требует Node `>=24.15.0`). Машина ставит самую новую,
  которую тянет её `node` из PATH. Нет подходящей — ничего не ставит, текущую
  установку не трогает, статус `error` с просьбой обновить Node.
- Если после обновления `setup` или `doctor` не прошли — откат на прежнюю
  версию и повторный setup. Неудачная версия больше не предлагается этой
  машине (в `status`: «пропущены после отката»); следующий релиз пробуется.
- `npm install` идёт с `--engine-strict`.

## Как работает

- Серверная часть раз в 2 минуты смотрит список машин. Машину, которую ещё не
  проверяли или которая снова подключилась (не чаще раза в 30 минут), а также
  каждую машину раз в сутки она проверяет через host-часть плагина. После
  ошибки — повтор через час.
- Host-часть работает на самой машине от пользователя, который запускает CLI:
  берёт PATH из login shell (на macOS добавляет Homebrew), находит `claude` и
  `codex`. Нет ни одного — ничего не делает (`no-cli`).
- Пакет отсутствует или старее целевой версии → `npm install -g context-mode@X`
  (без sudo; если глобальный каталог npm не доступен на запись — ошибка в
  статусе, ручная установка). Более новую версию (после `ctx_upgrade`) не
  откатывает.
- Затем `context-mode setup --dry-run`; если есть изменения или агент не PASS —
  `context-mode setup --yes --agents <найденные>` и `context-mode doctor`.
  Setup context-mode пишет MCP только в пользовательский профиль (Claude Code —
  плагин user-scope, Codex — `~/.codex/config.toml`), откатывает агента при
  неудачной проверке, инструкции (CLAUDE.md, AGENTS.md) не трогает.
- Уже открытые сессии CLI изменения не видят: нужна новая сессия.

## Сообщения владельцу и карточка обновлений (0.5.0)

- Плагин сам пишет владельцу, если на машине context-mode не обновляется дольше
  двух часов (повторы раз в час не помогли), если старый Node держит старую
  версию или если хуки Codex ждут разрешения. По одной проблеме — одно
  сообщение, напоминание через неделю; решённая проблема забывается.
- Куда: тред из настройки `notifyThread`; пусто — действующий разговор личного
  помощника (Telegram-мост BB); моста нет — уведомление BB. Выключить:
  `bb plugin config context-mode-rollout set notify false`.
- Не сообщать об отдельных машинах (0.5.1): `bb plugin config context-mode-rollout set
  quietMachines "Имя1, Имя2"` (имена или ID). Попытки обновления и строка в списке
  версий остаются.
- Отключённая машина со старой версией — не проблема: обновится, когда
  подключится. Последняя известная версия при этом сохраняется.
- Хуки Codex: состояние отвечает сам Codex (`codex app-server`, `hooks/list`,
  `trustStatus`). Доверие собственным хукам context-mode записывает его штатный
  `setup --yes`, который запускает плагин (проверено на 2.2.24): и при установке,
  и если доверие сняли. Сообщение «ждут разрешения» приходит, только когда после
  этого хуки всё ещё не доверены; тогда их разрешает пользователь в карточке
  «Codex hooks» любого треда Codex на этой машине, а машина перепроверяется раз в
  час. Сам `trusted_hash` не правь, чужие хуки плагин не трогает.
- Откат версии возвращает только программу. Новая версия могла уже обновить базу
  `~/.context-mode/projects`, и старая тогда не пишет в неё (`SCHEMA_STALE` в
  `~/.context-mode/hook-errors.log`), хотя doctor зелёный. Снимка базы плагин не делает.
- Версии по машинам видны в Настройках → «Обновления доработок» и в
  `bb config-updates status` (config-updates 0.5.0 берёт их из RPC `summary`).

## Команды

```sh
bb context-mode-rollout status            # последний результат по машинам
bb context-mode-rollout check [--machine <id|имя>] [--verify]  # сухой прогон
bb context-mode-rollout apply [--machine <id|имя>]             # поставить/починить и doctor
bb plugin config context-mode-rollout set autoInstall false    # выключить автоустановку
bb plugin config context-mode-rollout set version 2.3.0        # закрепить версию
bb plugin config context-mode-rollout unset version            # снова latest
bb plugin config context-mode-rollout set minAgeDays 0         # без выдержки
```

Состояния: `ok` — всё настроено; `installed` — только что поставлено;
`planned` — сухой прогон нашёл работу; `no-cli` — нет Claude Code и Codex;
`error` — смотри сообщение (npm без прав, doctor не PASS, машина недоступна).

Windows поддерживается по возможности (команды через shell), не проверялся.

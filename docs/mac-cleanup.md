# Очистка диска Mac

Процесс для MacBook Pro владельца (id машины — `bb tools machines`). Команды — через
`bb terminal run --machine <id Mac> --json -- bash -c '…'`; долгие `du` —
с `--timeout 5m`. Первый замер 15.12.2026: было 6 ГБ свободно, стало 45 ГБ.

## Раз в неделю

Расписание в проекте bb-config раз в неделю будит тред «Очистка Мак». Тред
снимает `df -h /System/Volumes/Data` и размеры по списку ниже и через личного
помощника предлагает владельцу в Telegram запустить чистку: сколько свободно и
сколько можно освободить. Без ответа «да» ничего не удаляется.

## Шаг 1 — безопасное, без отдельного вопроса (после «да» на чистку)

Программы скачают это заново сами:
- `~/Library/Caches/*`, `~/Library/Logs/*`, `~/.Trash/*`, `~/.cache/*`;
- `~/.npm/_cacache`, `~/Library/pnpm/store`, `brew cleanup -s --prune=all`,
  `bun pm cache rm`, `yarn cache clean`, `~/.gradle/caches`, `~/.m2/repository`;
- `~/Library/Application Support/com.docker.install`;
- в `~/Documents/Develop/dev2025`: `node_modules`, `.venv`, `venv`, `.next`,
  `.gradle`, `Pods`, `__pycache__`, `.pytest_cache`, `.turbo`, `.parcel-cache`;
  `build`/`dist`/`target` — только если `git check-ignore` их игнорирует.
  Не заходить в `changan-update/.changan-emu`;
- в `~/Downloads`: установщики `*.dmg *.pkg *.apk` и `itab_records_*.zip`.

## Шаг 2 — только по отдельному «да» владельца

- Эмулятор Changan (`dev2025/changan-update/.changan-emu`): копит снимки
  быстрого запуска. Чистит только тред стенда changan-update на Mac при
  выключенном эмуляторе; план даёт оркестратор «Механик Чан» (роль
  `orkestrator-changan` в agent-roster). Не трогать `sdk`, `jdk17`, `apks` и
  основной AVD, кроме `snapshots`.
- `~/iphone-diag`: логи `syslog*.txt` можно удалять; `crash/` и `vpn.txt`
  оставлять, пока проблема с VPN на iPhone не решена.
- Записи встреч и видео в `~/Downloads` и `~/Documents/Yandex Telemost`, редкие
  программы — список владельцу, сам не удаляешь.
- Кэш Telegram (`Group Containers/…keepcoder.Telegram`) — владелец чистит в
  приложении: Настройки → Данные и память.

## Не трогать

Систему (`/private/var`, около 25 ГБ — подкачка и базы macOS), `/opt/homebrew`,
`~/.bb`, `~/.claude`, `~/.codex`. Бэкапы BB в
`bb-config/.local/backups/daily` сами хранят одну полную копию — последнюю
успешно доставленную (см. `server-backups.md`).

## Итог владельцу

Свободно было/стало, что удалено по группам, что ждёт решения.

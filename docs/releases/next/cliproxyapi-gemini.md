# CLIProxyAPI 8.1.18 — локальный шлюз к Gemini по подписке Antigravity

Устанавливает на Linux-сервере BB (`x86_64`, `systemd`) закреплённый релиз
CLIProxyAPI `v8.1.18` (MIT) как локальный OpenAI-совместимый шлюз для Freehand
и других локальных клиентов.

## Что делает шаг

1. Создаёт системного пользователя `cliproxyapi` и каталоги `/etc/cliproxyapi`
   и `/var/lib/cliproxyapi/auth` (`0700`).
2. Скачивает архив `CLIProxyAPI_8.1.18_linux_amd64_no-plugin.tar.gz`, проверяет
   SHA-256 и устанавливает бинарь в `/usr/local/lib/cliproxyapi/8.1.18/cli-proxy-api`.
3. Генерирует клиентский Bearer-ключ в `/etc/cliproxyapi/client.key` (`0600`,
   вне Git) и записывает `/etc/cliproxyapi/config.yaml` (`127.0.0.1:8317`,
   панель управления отключена, алиасы `gemini-4-neon` и `gemini-4-carbon`).
4. Устанавливает копию `scripts/cliproxyapi.py` в
   `/usr/local/lib/cliproxyapi/cliproxyapi.py` (`0755`, `root:root`) и при
   наличии токена `agy` (`~/.gemini/antigravity-cli/antigravity-oauth-token`)
   синхронизирует его в `/var/lib/cliproxyapi/auth/antigravity-<email>.json`
   (`0600`, `cliproxyapi:cliproxyapi`, только чтение исходного файла `agy`).
5. Устанавливает и запускает `cliproxyapi.service`, а также пару
   `cliproxyapi-token-sync.path` (`PathChanged=` на файле токена `agy` через
   ядерный `inotify`, 0 процессов/CPU в простое) + `cliproxyapi-token-sync.service`
   (`Type=oneshot`, `--sync-token`). При смене `refresh_token` или аккаунта в
   `agy` копия шлюза обновляется атомарно, а CLIProxyAPI сам подхватывает её
   встроенным watcher'ом без перезапуска.

## Проверка

```sh
python3 scripts/cliproxyapi.py --check
```

Проверяет права и состав конфигурации, активные юниты `cliproxyapi.service` и
`cliproxyapi-token-sync.path`, совпадение `refresh_token`/аккаунта шлюза с
токеном `agy` (без вывода значений), слушатель строго на `127.0.0.1:8317`,
отказ `HTTP 401` без ключа и наличие `gemini-4-neon` в `/v1/models`.

## Повтор и откат

- Повторный запуск `--apply` идемпотентен: ключ, `server-id` сохраняются,
  OAuth-файл шлюза перезаписывается только при расхождении с `agy`.
- Откат: `systemctl disable --now cliproxyapi cliproxyapi-token-sync.path`,
  удалить `/etc/systemd/system/cliproxyapi.service`,
  `/etc/systemd/system/cliproxyapi-token-sync.path` и
  `/etc/systemd/system/cliproxyapi-token-sync.service`, выполнить
  `systemctl daemon-reload`. При необходимости удалить
  `/usr/local/lib/cliproxyapi`, `/etc/cliproxyapi` и `/var/lib/cliproxyapi`.

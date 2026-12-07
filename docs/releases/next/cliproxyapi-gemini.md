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
4. Если в `/var/lib/cliproxyapi/auth/` ещё нет `antigravity-*.json` и на машине
   авторизован `agy` (`~/.gemini/antigravity-cli/antigravity-oauth-token`),
   импортирует его OAuth-токен только на чтение (без изменения файлов `agy`).
5. Устанавливает и запускает `cliproxyapi.service`.

## Проверка

```sh
python3 scripts/cliproxyapi.py --check
```

Проверяет права и состав конфигурации, активный юнит `cliproxyapi.service`,
слушатель строго на `127.0.0.1:8317`, отказ `HTTP 401` без ключа и наличие
`gemini-4-neon` в `/v1/models`.

## Повтор и откат

- Повторный запуск `--apply` идемпотентен: ключ, `server-id` и существующие
  OAuth-файлы сохраняются.
- Откат: `systemctl disable --now cliproxyapi`, удалить
  `/etc/systemd/system/cliproxyapi.service`, выполнить `systemctl daemon-reload`.
  При необходимости удалить `/usr/local/lib/cliproxyapi`, `/etc/cliproxyapi` и
  `/var/lib/cliproxyapi`.

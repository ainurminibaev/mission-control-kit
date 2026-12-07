# Freehand ACP (`freehand-acp-shim`)

Устанавливает на машину-исполнитель (и сервер BB) Microsoft Freehand из закреплённого
коммита `c6dbc2f34c87cfe62bab71ac62a9408dffc6135e` (с поддержкой `freehand acp`) и
прослойку `~/.local/bin/freehand-acp-shim`.

> **Временная фиксация SHA**: релиз `freehand-ai 0.1.3` на PyPI не содержит подкоманду
> `acp`. Перейти на PyPI, когда выйдет релиз с ACP.

## Что делает шаг

1. Проверяет `freehand`, наличие `freehand acp` и совпадение установленного коммита с
   закреплённым SHA `c6dbc2f34c87cfe62bab71ac62a9408dffc6135e`; при отсутствии или
   несовпадении ставит через `uv tool install --force --python 3.12`.
2. Атомарно устанавливает `~/.local/bin/freehand-acp-shim` (`0755`) из
   `plugins/freehand-acp/freehand_acp_shim.py`.

## Проверка

```bash
python3 plugins/freehand-acp/install.py --check
freehand-acp-shim --check
```

## После шага (на сервере BB и машинах с ChatGPT)

- Регистрация агента в `provider-acp` на сервере (сохраняет остальных агентов):
  ```bash
  python3 plugins/freehand-acp/install.py --apply --register-codex
  bb provider models acp-freehand-codex --machine <Machine>
  ```
- Вход ChatGPT (отдельно на каждой машине под пользователем запуска агентов BB):
  ```bash
  freehand login --no-browser
  ```

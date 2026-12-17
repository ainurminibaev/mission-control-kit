# Offline Quiet снят — штатная настройка BB 0.52

В BB 0.52.0 появилась настройка «Warn when offline» для каждой машины
(Settings → Machines, `bb machine set <машина> --warn-when-offline on|off|default`;
у ноутбуков по умолчанию выключена). Она делает то же, что плагин Offline Quiet,
но без скрытия элементов страницы.

Шаг переносит список машин из настройки Offline Quiet в штатную (`--warn-when-offline off`),
проверяет, что BB больше не предупреждает о них, и удаляет плагин.
На BB старше 0.52.0 шаг не применяется: плагин остаётся до обновления BB.

Проверка: `python3 scripts/offline_quiet_retire.py check`; список машин —
`bb machine list` (поле `warnWhenOffline`).

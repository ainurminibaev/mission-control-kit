Шаг на сервере. Включает штатное уведомление BB об обновлениях плагинов —
эксперимент `pluginUpdates` (`bb settings experiment pluginUpdates true`): в
Settings → Updates появляются совместимые обновления с кнопками Update и
Update all, значок в боковой панели считает их. Сам BB по-прежнему ничего не
устанавливает. Своей проверки по расписанию набор не добавляет.

Если в этой версии BB такого эксперимента нет, шаг сообщает об этом и не
падает: обновления видны в `bb plugin outdated` и ставятся `bb plugin update`.

Проверка: `python3 scripts/plugin_updates_experiment.py --check`.

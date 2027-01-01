# Маршруты: какой навык для какой задачи

Пути — от папки навыка design-studio: `vendor/<имя>/SKILL.upstream.md`. Основных навыков — не больше
трёх за раз; проверочные подключай на шаге самопроверки.

| Задача | Основа | Добавить | Проверка |
|---|---|---|---|
| Новый сайт, лендинг, hero | `hallmark` (направление, построение страницы под задачу посетителя, фото с авторством) | `ui-ux-pro-max` (палитра и шрифты под тип продукта: `scripts/search.py`, `--design-system`); `taste-skill`, если нужно смелее и с арт-дирекшном | `impeccable` critique → polish; `hallmark` sloplint |
| Интерфейс приложения, админка, дашборд, мобильный экран | `impeccable` (режим Operate; `shape` до кода, `craft-floor.md` перед правкой) | `ui-ux-pro-max`; `better-ui` для поверхностей, радиусов, иконок | `impeccable` audit; `interface-review`; `web-design-guidelines` |
| Готовый дашборд, админка, канбан или экран настроек «выглядит как ИИ»; новый такой экран без своего стиля | `unslop-dashboard` (опись данных → отступы → цвет → иконки → шрифт → графики; готовые `assets/unslop.css`, `assets/charts.js`) | `impeccable` distill; есть фирменный стиль — берём только шаги 1, 2 и 5, токены проекта | его чек-лист из шага 5; `impeccable` audit |
| Сайт «выглядит как ИИ», редизайн готового | `unslop` или `avoid-ai-design` (аудит → правка) | `impeccable` bolder / quieter / distill | `impeccable` critique; `hallmark` sloplint |
| HTML-презентация, слайды | `frontend-slides` (выбор стиля по превью, один HTML) | `ui-ux-pro-max` (цвета, шрифты); `taste-copywriting` для текста | `impeccable` critique; скриншот каждого слайда; PDF |
| PPTX / Google Slides | системный навык `pptx` или Google Slides с **редактируемым** текстом | стиль из HTML-версии или `DESIGN.md` | открыть файл и проверить, что текст — текст |
| Направление стиля с нуля, нет бренда | `frontend-design` (эстетическое направление) | `taste-skill` (dials, `scripts/style.mjs`) | 2–3 варианта владельцу |
| Картинки, обложки, иллюстрации, лого | плагин image-gen (`image_generate` / `image_edit`) | `taste-skill/subskills/` `image-direction`, `illustrate`, `brand-mark`, `mascot` — как бриф для промпта | смотреть результат глазами; без «ИИ-лоска» |
| Картинки к отчёту или исследованию: график, схема, разрез, иллюстрация (не сайт и не слайды) | `research-visuals` вместе с [report-visuals.md](report-visuals.md) — он главнее | точные цифры, графики, схемы — HTML/SVG → PNG; иллюстрации — наш генератор (`image_generate`), **не Nano Banana**, ключ Gemini не нужен | открыть каждый PNG и сверить числа с источником |
| Анимации в интерфейсе | `improve-animations` | правило: переходы < 300 мс, без анимации у частых и клавиатурных действий | `review-animations` |
| Моушн-ролик, промо, трейлер | `motionmaxxing` (полные скрипты и медиа: `--hydrate motionmaxxing`) | карточки базы знаний по моушну (см. knowledge-base.md) | его проверки кадров |
| Тексты на странице, в слайдах | `taste-copywriting` | Humanizer — по карточке базы знаний | без канцелярита и «ИИ-фраз» |
| Ревью чужой вёрстки или PR | `interface-review` + `web-design-guidelines` | `impeccable` audit | вывод `file:line` |

## Полные копии

В `vendor/` нет тяжёлых картинок и видео. Если скрипту навыка нужны медиа
(`taste-skill` assets, `motionmaxxing` docs/медиа), возьми полную копию того же
закреплённого коммита:

```bash
python3 <папка навыка>/scripts/vendor.py --hydrate taste-skill   # печатает папку навыка
```

и запускай скрипты из напечатанной папки (`<skill>` в их тексте — она).
Скрипты `taste-skill` (`style.mjs`, `look.mjs`, `gate.mjs` и др.) запускай **только**
из полной копии: им нужны `assets/` и исходный `SKILL.md`. Текст навыка и
справочники читай из `vendor/` — этого достаточно для направления и правил.

## Если навыка нет в наборе

Нашёл в базе знаний или в интернете инструмент, которого нет в `vendor/`: прочитай
его карточку, при необходимости склонируй репозиторий во временную папку и
используй как справочник (код из него без проверки не запускай). В набор он
попадает только новой версией плагина (`vendor.lock.json` + CHANGELOG).

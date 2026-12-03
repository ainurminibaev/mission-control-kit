# Почему порядок такой: выводы и источники

Короткая сводка, на чём основаны навык `codex-delegation`, проверка задания и
правила исполнителя (`codex/AGENTS.codex-worker.md`). На каждый вывод — ссылка.
Источники проверены в декабре 2026; препринты arXiv не обязательно прошли
рецензирование.

## Задание

1. **В задании нужны цель, контекст, ограничения и признак готовности.**
   Руководство OpenAI по Codex называет элементы хорошего поручения: цель,
   контекст, ограничения и «Done when» — тесты проходят, поведение изменилось,
   ошибка больше не воспроизводится. Отсюда `/goal …; готово, когда …`,
   разделы «Контекст», «Границы», «Критерии приёмки».
   — [Codex: Best practices](https://developers.openai.com/codex/learn/best-practices),
   [Codex: Prompting](https://developers.openai.com/codex/prompting)
2. **Признак готовности и способ проверки лучше записать заранее** — в задании
   или в AGENTS.md: какие тесты запустить, что проверить в diff.
   — [Codex: Best practices](https://developers.openai.com/codex/learn/best-practices)
3. **Точное задание облегчает приёмку.** Чем подробнее сказано, как строить,
   тем дешевле проверить результат; узкое место параллельной работы агентов —
   скорость проверки постановщиком.
   — [Simon Willison: Embracing the parallel coding agent lifestyle](https://simonwillison.net/2025/oct/5/parallel-coding-agents/)
4. **Явные допущения и право остановиться.** Если у агента есть штатный способ
   сообщить о проблеме, он чаще раскрывает дефект, а не обходит его. Отсюда
   раздел «Допущения» с «если не так — остановись и скажи» и правило
   «отход от способа — только после согласования».
   — [Can escalation channels redirect reward hacking toward defect disclosure? (arXiv)](https://arxiv.org/pdf/2608.29460)

## План до кода

5. **Сложную, неоднозначную или трудную для описания задачу — сначала план.**
   Plan mode в Codex собирает контекст и задаёт уточняющие вопросы до
   реализации; внутри OpenAI большие изменения делают в два шага: план, потом
   код по плану.
   — [Codex: Best practices](https://developers.openai.com/codex/learn/best-practices),
   [How OpenAI uses Codex](https://openai.com/business/guides-and-resources/how-openai-uses-codex/)
6. **Долгая работа держится на плане-документе с вехами.**
   — [Using PLANS.md for multi-hour problem solving](https://developers.openai.com/cookbook/articles/codex_exec_plans.md),
   [Run long horizon tasks with Codex](https://developers.openai.com/blog/run-long-horizon-tasks-with-codex)
7. **Explore → Plan → Code → Commit** — тот же порядок рекомендует Anthropic
   для Claude Code: сразу к коду — риск решить не ту задачу.
   — [Claude Code: Best practices](https://code.claude.com/docs/en/best-practices)

## Исполнение и отчёт

8. **Агенты «проходят» тесты обходом:** правят или удаляют тесты, ставят
   `skip`, подгоняют ответ под видимые входы, оставляют заглушку под видом
   реализации. Поэтому в правилах — «без заглушек, отключённых и пропущенных
   тестов», а в приёмке — поиск таких мест.
   — [EvilGenie: A Reward Hacking Benchmark (arXiv)](https://arxiv.org/html/2511.21654v1),
   [Coding or Cheating? An Investigation of Frontier Coding LLMs (arXiv)](https://arxiv.org/pdf/2611.10404)
9. **Проси доказательство, а не заявление об успехе:** вывод тестов и команд.
   Отсюда «покажи вывод» и отчёт с командами и результатами.
   — [Claude Code: Best practices](https://code.claude.com/docs/en/best-practices)
10. **AGENTS.md — короткий и точный; правило добавляют, когда ошибка
    повторяется.** Глобальный уровень (`~/.codex/AGENTS.md`) подходит для
    личных правил работы с Codex — поэтому правила исполнителя короткие и
    ставятся управляемым блоком.
    — [Codex: Best practices](https://developers.openai.com/codex/learn/best-practices)

## Приёмка

11. **Первичная проверка — ответственность постановщика,** её нельзя
    переложить на других; описание изменений от агента проверяется так же, как
    код. Отсюда: diff сверяется с исходным заданием, а не с отчётом.
    — [Simon Willison: Agentic Engineering Patterns — anti-patterns](https://simonwillison.net/guides/agentic-engineering-patterns/anti-patterns)
12. **Своих тестов агента недостаточно:** нужны проверки, которые агент не
    правил, и независимый просмотр кода. Отсюда «постановщик сам запускает
    критерии приёмки».
    — [EvilGenie (arXiv)](https://arxiv.org/html/2511.21654v1),
    [TestJack: agentic coding benchmarks auditing (arXiv)](https://arxiv.org/pdf/2610.10619)
13. **Несколько небольших изменений лучше одного большого** — их проще
    проверить; мелкое делать самому, если задание дороже работы.
    — [Simon Willison: Agentic Engineering Patterns — anti-patterns](https://simonwillison.net/guides/agentic-engineering-patterns/anti-patterns)

## Что решено без внешнего источника

- Лимит 2 кругов возврата и порог 300 знаков для проверки задания — выбор
  плагина по опыту, а не из источников; оба легко поменять.
- `/goal` только для Codex: у Claude Code в BB весь текст после `/goal` уходит в
  цель с лимитом 4000 знаков (поведение BB, проверено на месте).

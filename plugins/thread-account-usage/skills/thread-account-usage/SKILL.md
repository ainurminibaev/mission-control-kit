---
name: thread-account-usage
description: Inspect or troubleshoot the account quota rings and reset-credit badge in the BB thread header and sidebar.
---

# Thread account usage

The header groups account and machine into one two-line column. Each reported
quota window has its own column: label and used percentage above, time until
reset (↻) below. Keep five-hour before weekly in both columns and rings,
regardless of used percentage; model/other windows follow as fallbacks.
Only reported windows appear; a provider may report one or two.
When Claude's usage endpoint is rate limited, BB returns only the five-hour
and weekly windows; the plugin keeps the last known per-model window (Fable)
of the same login until its reset time.
When BB gets no Claude windows at all ("could not read this account's plan usage",
HTTP 429 from Anthropic; 0.4.2), the card shows the newest known reading with its
age: the last answer Claude Code saved in `~/.claude.json`, or the plugin's own.
Automatic reads then skip the Claude quota request for 15 minutes. The refresh
button also sends one tiny Haiku request (about 1k tokens, at most once per
2 minutes per machine) and takes the 5-hour and weekly percentages from its
`rate_limit_event`. Since 0.4.3 the same request also runs by itself, at most once
per 12 minutes while Anthropic refuses; never through a gateway route. A reading
younger than 30 minutes is shown as current (not greyed).
Since 0.6.1 Freehand threads show the quota they spend: Freehand Codex the machine's Codex account (same
login only), Freehand Gemini its Antigravity account.

Since 0.6.0 Antigravity rows show Gemini only (5 h and week). A Claude row carries "2x" while an
Anthropic promotion runs and "+N" for saved limit resets. Both come from `~/.claude.json`; Claude Code
learns about resets only when `/usage` is opened in its terminal UI on that account's machine, so a
missing "+N" means "none or not asked yet". Never run `/limit-reset` to check: it can spend a reset.

Since 0.5.0 this plugin is the only one that asks Anthropic for the Claude quota (at most
every 5 minutes per machine). Subscriptions Cascade and Limit Guard take the same reading
through RPC `claudeUsage({ hostId })`: the shape of BB's `usageLimits()['claude-code']` plus
`observedAt`; without this plugin they ask BB themselves.
The Fable window cannot be refreshed this way and stays at its last known value.
These are account quotas, separate from the adjacent Tokenomics thread spend.

`+N` means confirmed available reset credits. Codex credits are read through
its existing CLI and matched by email. Claude reset counts are currently unknown;
a missing badge is not proof of zero. Do not invent a credit count or consume
credits to inspect it. Full details open on hover or click.

Agent logos (Claude, Codex) are BB's monochrome `currentColor` SVGs painted
as a CSS mask in the theme text colour (`.tau-agent-logo`); if a logo is
invisible on a dark theme, check that class rather than the image URL.

The machine under VClaude in «Все аккаунты» is not where its quota is read
(the BB server reads it) but where Claude Code is routed to VClaude: each
machine's host entry `claudeRoute` returns only the host of `ANTHROPIC_BASE_URL`
from `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`, then the
process env), and the server lists machines where it is `vclaude.ru` under
BB's current host name. No machine shown: that machine runs an older bundle or
has no such route. There is no separate VClaude provider — pick Claude Code on
that machine.

VClaude accounts (0.3.2): `claudeRoute` also returns `keyId` — the first 8 hex
of sha256 of the gateway key (`ANTHROPIC_AUTH_TOKEN`, else `ANTHROPIC_API_KEY`,
same sources as the base URL); the key never leaves the machine. Machines with
one key are one row. The row is named by the `vclaudeLabels` setting (JSON
`{"<ID>": "<label>"}`), else the cabinet email (from the cabinet answer if it
has one, else the `email` of the server's `login.json`), else «VClaude · <ID>»,
with the plugin's own VClaude mark. The server has one cabinet: its quota goes
to the only key, or with several keys to the one whose label equals the cabinet
email; other keys get rows without quota («Кабинет этого аккаунта не
подключён»). Row keys: `vclaude` for the cabinet row, `vclaude:<ID>` for others.
Machines without `keyId` (older host bundle) stay in the cabinet row. The
tooltip of a VClaude row shows its ID — that is what an owner puts into
`vclaudeLabels`.

VClaude packages run as a queue: a bought package waits until the running one
runs out of limit or term, then its own term starts. The row's date is the end
of the whole queue (latest possible), its tick measures from the running
package's start; the tooltip and the VClaude tab list the queue. Do not read
`nearest_expiry` as the end of the paid term.

A Claude Code thread on a machine routed to VClaude (0.2.4) gets its header from
the package, not from `usageLimits` (which answers `unauthenticated` there):
the `thread` RPC returns `gateway: "vclaude"`, the account is the VClaude row
of the machine the turn runs on, and the header reads its label (0.3.2; before:
«VClaude») with the package left, e.g. «380,73 млн из
405 млн · до 27 дек» (level: ≤10 % left — warning, 0 — blocked). Click opens
«Аккаунты и объёмы» on the VClaude tab (`/plugins/thread-account-usage/accounts/vclaude`).
Cabinet unreadable — «VClaude · остаток неизвестен», never «Лимиты не
подтверждены». The route comes from `claudeRoute` of the thread's machine,
re-asked at most every 2 minutes; other threads keep the usual rings.

Inspect live installation with `bb plugin list --json`. Source, refresh behavior,
identity limitations, DOM anchors and restoration are described in the plugin
README.md. After changing source, run TypeScript, `node --test logic.test.ts`,
`bb plugin build .`, then `bb plugin reload thread-account-usage` from the
installed plugin directory. Build alone does not update the running bundle.

## Каскад подписок

Тред «Каскада подписок»: кольцо показывает квоту текущей ступени (провайдер, машина, аккаунт из паспорта каскада), в снимке есть поле `cascade`. Каскад не ответил — как раньше. Код: `cascade-passport.ts`, `cascade-step.ts`.

Ступень на VClaude (0.3.1) получает ту же шапку, что тред Claude Code на машине с маршрутом VClaude: `gateway: "vclaude"`, остаток пакета вместо колец. Главный признак — ступень `kind: "gateway"`, `accountKey: "vclaude"`; запасной — ступень-подписка `claude-code`, у машины которой `claudeRoute` указывает на `vclaude.ru`. В панели подпись «ступень каскада» и пояснение «Ступень каскада идёт через шлюз VClaude».

Сверка с каскадом (0.3.3): разбор окон квоты (`usageWindows`) и процента пакета VClaude (`vclaudeUsedPercent`) лежит в `logic.ts`. `limits-contract.test.ts` проверяет их на общем файле образцов `fixtures/limits-samples.json`; этот файл должен совпадать с копией в `agentcli-subscriptions-cascade`. Меняешь разбор или добавляешь источник квоты — обнови образец в обоих плагинах, иначе тесты обоих упадут.

Codex при 403 (0.3.5): если `system.usageLimits` отвечает для Codex «Codex usage request failed (HTTP 403)» (машина с российским IP читает квоту не тем маршрутом), окна берутся у самого Codex на машине. Хост-RPC `codexResets` (app-server `account/rateLimits/read`, тот же вызов, что и для счётчика сбросов, без траты лимита) отдаёт поле `rateLimits`, а `codexAppServerWindows` в `logic.ts` превращает его в окна. Старая хост-сборка поля не отдаёт — тогда в строке, как раньше, остаётся ошибка 403. Тест: `codex-403.test.ts`.

## Antigravity: `agy usage --json` (0.4.0)

Лимиты аккаунта Google Antigravity (`acp-antigravity-acp`) читает хост машины. Источник всех окон — `agy usage --json` (решение владельца от 05.12.2026): плагин запускает только эту команду, не чаще раза в 10 минут, без параллельных запусков, с таймаутом 30 с и без изменения окружения. Окна берутся только из stdout как JSON (`command.data.groups[].buckets[]`: `id`, `window`, `remaining_fraction`, `reset_time`). stderr (в нём бывает почта) с 0.4.1 держится только в памяти, до 8 КБ, и проверяется лишь на отказ Google по стране; в журнал, хранилище и ответы не попадает. Код: `antigravity.ts` (`runAgyUsage`, `createAgyUsageSource`, `parseAgyUsage`).

Запуск не прошёл (ошибка, таймаут, не JSON) — запасной путь: `retrieveUserQuotaSummary` и `fetchAvailableModels` (Claude/GPT неделя и 5 ч, Gemini 5 ч). Окна, которые знает только `agy usage` (неделя Gemini), берутся из последнего удачного снимка с отметкой времени (`asOf`, в подсказке «по снимку agy usage от …»); снимка нет — неделя Gemini «неизвестно» (`unknown`, серая штрихованная полоска, не участвует в исчерпании).

## Antigravity на карточке (0.4.1)

- Подпись строки — «Gemini · <логин>» (`antigravityLabel` в `logic.ts`, поле `label` аккаунта): логин — часть `id_token_email` до `@`, машина строкой ниже. Полная почта не выводится нигде: строка, подсказка, `aria-label`, заголовок подробностей, шапка треда, страница аккаунтов, история и «Обсудить объёмы». Почта остаётся только идентификатором аккаунта (склейка машин, счётчик токенов). Antig подписан «<имя провайдера> · <логин>».
- Отказ по стране: если `agy usage` (stderr или stdout) или API Google отвечают «not eligible» / «not available in your location», аккаунт машины — `status: "unavailable"`, `blocked: "location"`, без окон, с текстом «Недоступно: Google не пускает аккаунт в этой стране». Это не 0 %. Запасной путь через API тогда не вызывается, старые окна не показываются. Такая строка не склеивается с рабочим входом того же аккаунта на другой машине. RPC для каскада передаёт `blocked`, и каскад (0.5.3+) не считает такую машину рабочей.
- Выключенный провайдер (например, Gemini AntiG, `acp-gemini-antig`) скрыт из списка аккаунтов, пока он выключен в BB. Состояние берётся из `bb.sdk.providers.catalog()` (`enabled`, `pluginEnabled`). Если каталог недоступен, аккаунт показывается как раньше.

Тесты: `antigravity-card.test.ts`, `antigravity.test.ts` (отказ по стране).

Каскад подписок берёт те же окна через серверный RPC `antigravity({ hostId, refresh })` (ступень Neon, `quotaSource: "antigravity"`). Образец ответа — `antigravity` в `fixtures/limits-samples.json`, сверка — `limits-contract.test.ts` в обоих плагинах.

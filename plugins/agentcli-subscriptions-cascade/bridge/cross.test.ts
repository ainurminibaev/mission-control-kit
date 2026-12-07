// Карточка подтверждения в ходе и переход Claude ↔ Codex внутри треда:
// сервер (confirm → answerConfirmation, сроки согласия, peekProvider),
// сводка и дельта событий треда, цикл карточек в запускателе, мост
// (interaction/request, переключение штатных мостов, нативные сессии и курсоры).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { PassThrough } from 'node:stream';
import type { Consent } from '../consent.ts';
import type { CascadeConfig } from '../contract.ts';
import { ACCOUNTS, MAC_CODEX, MAC_GW, TRU, TRU_MAX, UA_CODEX, UA_PRO, config as baseConfig, exhausted, ok } from '../fixtures.ts';
import { resolveRoute, type BridgeAnswer, type ConfirmPorts } from '../launcher/confirm.ts';
import { askBridge } from '../launcher/main.ts';
import { runSessionRelay } from '../launcher/session-relay.ts';
import { CONFIRM_KIND } from '../timeline/contract.ts';
import { createTimelineFeed } from './feed.ts';
import { buildHandoff, type ThreadEventRow } from './handoff.ts';
import type { ConfirmPrompt, NativeSessions, RouteTurnOutput } from './route-contract.ts';
import { createRouteService, steerAttachmentNames, whereFolderLine, type RouteDeps, type StoredThreadState } from './route-service.ts';
import { createCascadeBridge, type ServerPort } from './wrapper.ts';

const NOW = Date.parse('2026-11-27T12:00:00Z');
const TRU_RESET = Date.parse('2026-11-27T15:40:00Z');
const CLAUDE_OUT = { [TRU_MAX]: exhausted(TRU_RESET), [MAC_GW]: exhausted(null), [UA_PRO]: exhausted(null) };

function cfg(): CascadeConfig {
  const c = baseConfig();
  return { ...c, policies: { ...c.policies, executionMode: 'provider' } };
}

function fixture(options: { health?: Record<string, ReturnType<typeof exhausted> | typeof ok>; now?: () => number; events?: ThreadEventRow[]; deliver?: NonNullable<RouteDeps['sync']>['deliverServerAttachments']; copy?: NonNullable<RouteDeps['sync']>['copyThreadAttachments'] } = {}) {
  const store = new Map<string, StoredThreadState>();
  const project = new Map<string, Consent[]>();
  let now = NOW;
  const deps: RouteDeps = {
    loadConfig: async () => cfg(),
    accounts: () => ACCOUNTS,
    health: () => stepId => options.health?.[stepId] ?? ok,
    refreshLimits: async () => {},
    observeLimit: () => {},
    threadInfo: async () => ({ projectId: 'proj_1', hostId: TRU, parentThreadId: null, providerId: 'subscriptions-cascade' }),
    load: async id => store.get(id),
    save: async (id, s) => { store.set(id, s); },
    // Ход на чужой машине требует подготовленной папки (иначе отказ): фейковая синхронизация.
    sync: {
      prepareTurn: async () => ({ ok: true, cwd: '/opt/bbfs/proj', env: {}, timings: [], notices: [] }),
      finishTurn: async () => ({ ok: true, cwd: '/opt/bbfs/proj', env: {}, timings: [], notices: [] }),
      ...(options.deliver ? { deliverServerAttachments: options.deliver } : {}),
      ...(options.copy ? { copyThreadAttachments: options.copy } : {}),
    },
    now: () => now,
    projectConsents: async id => project.get(id) ?? [],
    saveProjectConsents: async (id, list) => { project.set(id, list); },
    threadEvents: async (_t, after) => (options.events ?? []).filter(e => e.seq > after),
  };
  return { routes: createRouteService(deps), restart: () => createRouteService(deps), store, project, setNow: (t: number) => { now = t; } };
}

/** Тред прошлым ходом был на Tru (Max), теперь всё Claude исчерпано. */
function seedOnTru(store: Map<string, StoredThreadState>, threadId = 'thr_1') {
  store.set(threadId, {
    engine: { threadId, projectId: 'proj_1', turnId: '', isSubthread: false, homeHostId: TRU, currentStepId: TRU_MAX, switchedAt: null, waitingSince: null, consents: [], skippedStepIds: [] },
    profileId: 'auto', lastRun: { stepId: TRU_MAX, hostId: TRU, providerId: 'claude-code', modelId: null, at: NOW - 60_000 }, pendingFlushHostId: null,
  });
}

const turn = (turnKey: string, provider: 'claude-code' | 'codex' = 'codex', threadId = 'thr_1') =>
  ({ threadId, projectId: 'proj_1', provider, requestedModel: 'auto', cwd: '/srv/projects/proj', turnKey });

function asConfirm(r: RouteTurnOutput) {
  assert.equal(r.action, 'confirm', JSON.stringify(r).slice(0, 300));
  return r as Extract<RouteTurnOutput, { action: 'confirm' }>;
}

test('карточка S3: все Claude исчерпаны → карточка Codex; «Да на этот ход» — ход идёт, следующий ход спрашивает снова', async () => {
  const fx = fixture({ health: CLAUDE_OUT });
  seedOnTru(fx.store);
  const card = asConfirm(await fx.routes.routeTurn(turn('k1')));
  assert.equal(card.providerId, 'codex');
  assert.equal(card.prompt.stepId, MAC_CODEX);
  assert.equal(card.prompt.continuing, false);
  assert.equal(card.prompt.threadUntil, TRU_RESET, 'граница тредового согласия — сброс окна Tru');
  assert.match(card.prompt.reason, /лимит Tru исчерпан до 15:40 UTC/u);
  assert.match(card.prompt.handoff ?? '', /Codex: новая сессия со сводкой/u);
  assert.equal(card.notes[0]!.kind, 'state');

  const answer = await fx.routes.answerConfirmation({ threadId: 'thr_1', stepId: MAC_CODEX, turnKey: 'k1', action: 'go', scope: 'turn', threadUntil: TRU_RESET });
  assert.equal(answer.next, 'continue');
  const run = await fx.routes.routeTurn(turn('k1'));
  assert.ok(run.action === 'run' && run.stepId === MAC_CODEX, 'тот же ход после «Да» — ход идёт');
  // Повтор routeTurn того же хода (вторая проба) — без новой карточки.
  assert.equal((await fx.routes.routeTurn(turn('k1'))).action, 'run');
  // Новый ход: разовое согласие кончилось — «Ещё один ход?».
  const again = asConfirm(await fx.routes.routeTurn(turn('k2')));
  assert.equal(again.prompt.continuing, true);
});

test('карточка: «в треде до сброса» действует до сброса, «всегда» — на другие треды проекта', async () => {
  const fx = fixture({ health: CLAUDE_OUT });
  seedOnTru(fx.store);
  asConfirm(await fx.routes.routeTurn(turn('k1')));
  await fx.routes.answerConfirmation({ threadId: 'thr_1', stepId: MAC_CODEX, turnKey: 'k1', action: 'go', scope: 'thread', threadUntil: TRU_RESET });
  assert.equal((await fx.routes.routeTurn(turn('k1'))).action, 'run');
  assert.equal((await fx.routes.routeTurn(turn('k2'))).action, 'run', 'тредовое согласие — без карточки');
  assert.equal(fx.store.get('thr_1')!.engine.consents.filter(c => c.scope === 'thread').length, 1);
  fx.setNow(TRU_RESET + 1);
  // После сброса окна Tru вернулся бы сам, но здесь Claude по-прежнему исчерпан: согласие истекло — снова карточка.
  asConfirm(await fx.routes.routeTurn(turn('k3')));

  const fy = fixture({ health: CLAUDE_OUT });
  seedOnTru(fy.store, 'thr_1');
  asConfirm(await fy.routes.routeTurn(turn('k1')));
  await fy.routes.answerConfirmation({ threadId: 'thr_1', stepId: MAC_CODEX, turnKey: 'k1', action: 'go', scope: 'forever', threadUntil: null });
  assert.equal(fy.project.get('proj_1')!.length, 1, '«всегда» — правило проекта, а не треда');
  assert.equal((await fy.routes.routeTurn(turn('k1'))).action, 'run');
  seedOnTru(fy.store, 'thr_2');
  assert.equal((await fy.routes.routeTurn(turn('n1', 'codex', 'thr_2'))).action, 'run', 'другой тред проекта — без карточки');
});

test('карточка: «Пропустить» — следующая ступень этого хода; «Ждать» — ожидание сброса; «Отменить» и закрытая — ход не идёт', async () => {
  const fx = fixture({ health: CLAUDE_OUT });
  seedOnTru(fx.store);
  asConfirm(await fx.routes.routeTurn(turn('k1')));
  await fx.routes.answerConfirmation({ threadId: 'thr_1', stepId: MAC_CODEX, turnKey: 'k1', action: 'skip' });
  const next = asConfirm(await fx.routes.routeTurn(turn('k1')));
  assert.equal(next.prompt.stepId, UA_CODEX);
  await fx.routes.answerConfirmation({ threadId: 'thr_1', stepId: UA_CODEX, turnKey: 'k1', action: 'skip' });
  const none = await fx.routes.routeTurn(turn('k1'));
  assert.equal(none.action, 'refuse', 'все ступени пропущены — ожидание сброса');
  assert.ok(none.action === 'refuse' && none.retryable);
  // Пропуски не переходят на следующий ход.
  assert.equal(asConfirm(await fx.routes.routeTurn(turn('k2'))).prompt.stepId, MAC_CODEX);

  const wait = await fx.routes.answerConfirmation({ threadId: 'thr_1', stepId: MAC_CODEX, turnKey: 'k2', action: 'wait', threadUntil: TRU_RESET });
  assert.equal(wait.next, 'refuse');
  assert.equal(wait.retryable, true);
  assert.equal(wait.retryAs, 'limit', '0.4.8: «Ждать прежнюю» — штатный автоповтор, а не код 75');
  assert.ok(wait.notes.some(n => n.kind === 'wait' && n.until === TRU_RESET));
  const cancel = await fx.routes.answerConfirmation({ threadId: 'thr_1', stepId: MAC_CODEX, turnKey: 'k2', action: 'cancel' });
  assert.ok(cancel.next === 'refuse' && !cancel.retryable && /отменён/u.test(cancel.message));
  const dismissed = await fx.routes.answerConfirmation({ threadId: 'thr_1', stepId: MAC_CODEX, turnKey: 'k2', action: 'dismissed' });
  assert.ok(dismissed.next === 'refuse' && /без ответа/u.test(dismissed.message));
});

test('peekProvider: Claude свободен — claude-code; Codex требует карточки — мост остаётся на Claude (сессия Codex — после «Да»)', async () => {
  const free = fixture();
  assert.equal((await free.routes.peekProvider({ threadId: 'thr_1' })).providerId, 'claude-code');
  const out = fixture({ health: CLAUDE_OUT });
  seedOnTru(out.store);
  const peek = await out.routes.peekProvider({ threadId: 'thr_1' });
  assert.equal(peek.providerId, null, 'нужно подтверждение — Codex не открывается до ответа');
  // «Да» на этот ход → повтор хода: peek выбирает Codex по перенесённому согласию.
  await out.routes.answerConfirmation({ threadId: 'thr_1', stepId: MAC_CODEX, turnKey: 'k1', action: 'go', scope: 'turn', threadUntil: null });
  assert.equal((await out.routes.peekProvider({ threadId: 'thr_1' })).providerId, 'codex');
  // Без побочных эффектов: состояние треда не изменилось.
  assert.equal(out.store.get('thr_1')!.engine.currentStepId, TRU_MAX);
});

const EVENTS: ThreadEventRow[] = [
  { seq: 3, type: 'client/turn/requested', data: { requestId: 'creq_1', input: [{ type: 'text', text: 'Сделай колонку KEEP-COLUMN, .env не трогай' }] } },
  { seq: 5, type: 'item/completed', data: { item: { type: 'reasoning', content: ['секретные мысли'] } } },
  { seq: 7, type: 'item/completed', data: { item: { type: 'commandExecution', command: 'npm test', status: 'completed', exitCode: 0 } } },
  { seq: 9, type: 'item/completed', data: { item: { type: 'agentMessage', text: 'Колонка добавлена, тесты прошли.' } } },
  { seq: 12, type: 'item/completed', data: { item: { type: 'fileChange', status: 'completed', changes: [{ path: 'src/a.ts' }] } } },
  { seq: 13, type: 'client/turn/requested', data: { requestId: 'creq_2', input: [{ type: 'text', text: 'Теперь EDIT-READY' }] } },
  { seq: 14, type: 'item/completed', data: { item: { type: 'agentMessage', text: 'RECEIPT-11' } } },
  { seq: 20, type: 'client/turn/requested', data: { requestId: 'creq_now', input: [{ type: 'text', text: 'текущий запрос' }] } },
];

test('сводка (первый переход) и дельта (возврат): seq, без рассуждений и без текущего запроса', () => {
  const snap = buildHandoff(EVENTS.filter(e => e.seq <= 12), { threadId: 'thr_x', afterSeq: 0, mode: 'snapshot', from: 'Claude', to: 'Codex', currentRequestId: null });
  assert.equal(snap.throughSeq, 12);
  assert.match(snap.text, /^<cascade-handoff from="Claude" to="Codex" through-seq="12">/u);
  assert.match(snap.text, /\[3\] Пользователь: Сделай колонку KEEP-COLUMN, \.env не трогай/u);
  assert.match(snap.text, /\[7\] Команда: `npm test` — completed, код 0/u);
  assert.match(snap.text, /\[12\] Правка файлов: src\/a\.ts/u);
  assert.match(snap.text, /bb thread messages thr_x --json --after-seq 0/u);
  assert.doesNotMatch(snap.text, /секретные мысли/u);

  // Обычный ход: мост передаёт и id, и текст ввода — текущий запрос идёт ходом, в сводку не входит.
  const delta = buildHandoff(EVENTS, { threadId: 'thr_x', afterSeq: 12, mode: 'delta', from: 'Codex', to: 'Claude', currentRequestId: 'creq_now', currentText: 'текущий запрос' });
  assert.equal(delta.throughSeq, 14, 'текущий запрос (seq 20) не входит, курсор — до него');
  assert.match(delta.text, /^<cascade-delta from="Codex" to="Claude" after-seq="12" through-seq="14">/u);
  assert.match(delta.text, /EDIT-READY[\s\S]*RECEIPT-11/u);
  assert.doesNotMatch(delta.text, /KEEP-COLUMN|текущий запрос/u, 'прежнее не дублируется, текущий запрос — отдельно');
  assert.match(delta.text, /--after-seq 12/u);
  // Пустой интервал — пустой текст, курсор на месте.
  assert.deepEqual(buildHandoff(EVENTS, { threadId: 'thr_x', afterSeq: 14, mode: 'delta', from: 'Codex', to: 'Claude', currentRequestId: 'creq_now', currentText: 'текущий запрос' }), { text: '', throughSeq: 14 });
  // Предел: ранние события — ссылкой.
  const small = buildHandoff(EVENTS, { threadId: 'thr_x', afterSeq: 0, mode: 'snapshot', from: 'Claude', to: 'Codex', currentRequestId: 'creq_now', maxChars: 60 });
  assert.match(small.text, /Ранние события \(seq 1–\d+\) не вошли/u);
  assert.match(small.text, /RECEIPT-11/u);
});

test('сервер handoffBrief читает события треда после курсора', async () => {
  const fx = fixture({ events: EVENTS });
  const brief = await fx.routes.handoffBrief({ threadId: 'thr_1', afterSeq: 12, mode: 'delta', from: 'Codex', to: 'Claude', currentRequestId: 'creq_now' });
  assert.equal(brief.throughSeq, 14);
  assert.match(brief.text, /RECEIPT-11/u);
  const saved: NativeSessions = { outerId: 'c-1', active: 'codex', sessions: { 'claude-code': { nativeId: 'c-1', coveredSeq: 12 }, codex: { nativeId: 'x-1', coveredSeq: 12 } } };
  await fx.routes.nativeSessions('thr_1', saved);
  assert.deepEqual((await fx.routes.nativeSessions('thr_1', null)).sessions, saved);
});

// ---- Запускатель: цикл карточек ----

function confirmPorts(script: RouteTurnOutput[], answers: BridgeAnswer[]) {
  const calls: string[] = [];
  const prompt: ConfirmPrompt = { stepId: MAC_CODEX, continuing: false, returning: false, from: { machine: 'Tru' }, to: { machine: 'MacBook', provider: 'Codex' }, reason: 'лимит', handoff: null, threadUntil: TRU_RESET, allowForever: true };
  const ports: ConfirmPorts = {
    routeTurn: async key => { calls.push(`route:${key}`); return script.shift()!; },
    ask: async (p, key) => { calls.push(`ask:${p.stepId}:${key}`); return answers.shift()!; },
    answer: async a => {
      calls.push(`answer:${a.action}:${a.scope ?? '-'}:${a.threadUntil}`);
      return a.action === 'go' || a.action === 'skip' ? { next: 'continue', message: '', retryable: false, notes: [] } : { next: 'refuse', message: a.action, retryable: a.action === 'wait', ...(a.action === 'wait' ? { retryAs: 'limit' as const } : {}), notes: [] };
    },
    feed: async () => {},
    log: () => {},
  };
  return { ports, calls, card: { action: 'confirm', prompt, providerId: 'codex', notes: [] } as RouteTurnOutput };
}

const RUN: RouteTurnOutput = { action: 'run', stepId: MAC_CODEX, hostId: 'host_mac', providerId: 'codex', modelId: null, local: false, cwd: null, env: {}, stage: { machine: 'MacBook' }, notes: [] };

test('запускатель: карточка ждёт ответа; «Да» — тот же ход идёт с тем же turnKey', async () => {
  const fx = confirmPorts([], []);
  const go = confirmPorts([fx.card, RUN], [{ action: 'go', scope: 'thread' }]);
  const result = await resolveRoute(go.ports, 'turn-a');
  assert.equal(result.action, 'run');
  assert.deepEqual(go.calls, ['route:turn-a', `ask:${MAC_CODEX}:turn-a`, `answer:go:thread:${TRU_RESET}`, 'route:turn-a']);
  const wait = confirmPorts([fx.card], [{ action: 'wait' }]);
  const waited = await resolveRoute(wait.ports, 'turn-b');
  assert.ok(waited.action === 'refuse' && waited.retryable);
  assert.equal(waited.action === 'refuse' ? waited.retryAs : null, 'limit', '0.4.8: признак автоповтора доходит до запускателя');
  const nobody = confirmPorts([fx.card], [{ action: 'unavailable', reason: 'нет моста' }]);
  const refused = await resolveRoute(nobody.ports, 'turn-c');
  assert.ok(refused.action === 'refuse' && /карточку показать не удалось \(нет моста\)/u.test(refused.message));
  assert.ok(!nobody.calls.some(c => c.startsWith('answer')), 'без ответа владельца серверу ничего не пишется');
});

test('запускатель: нет сокета моста — карточка недоступна, ход не идёт', async () => {
  const card = confirmPorts([], []).card as Extract<RouteTurnOutput, { action: 'confirm' }>;
  const answer = await askBridge({ env: {} }, 'thr_1', card.prompt, 'k');
  assert.equal(answer.action, 'unavailable');
});

// ---- Мост: карточка и переход между провайдерами ----

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

interface FakeInner { lines: Record<string, unknown>[]; handle(m: Record<string, unknown>): void }

/** Кэш с двумя штатными мостами и обёртка над ними с фальшивым сервером. */
function switchFixture(server: Partial<Record<string, (input: Record<string, unknown>) => unknown>>, behave: { claudeResume?: 'ok' | 'fail'; turnInput?(input: unknown): void } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cascade-cross-')));
  const digests: Record<string, string> = {};
  for (const [provider, pluginId] of [['claude-code', 'provider-claude-code'], ['codex', 'provider-codex']] as const) {
    const source = `// ${provider}`;
    digests[provider] = sha(source);
    mkdirSync(join(root, pluginId, digests[provider]!), { recursive: true });
    writeFileSync(join(root, pluginId, digests[provider]!, 'host.mjs'), source);
  }
  const out: Record<string, unknown>[] = [];
  const calls: [string, Record<string, unknown>][] = [];
  let bridge!: ReturnType<typeof createCascadeBridge>;
  const emit = (m: unknown) => bridge.ingestInnerOutput(`${JSON.stringify(m)}\n`);
  let sessions = 0;
  const makeInner = (provider: 'claude' | 'codex'): FakeInner => {
    const inner: FakeInner = {
      lines: [],
      handle(m) {
        inner.lines.push(m);
        const params = (m.params ?? {}) as Record<string, unknown>;
        if (m.method === 'initialize') emit({ jsonrpc: '2.0', id: m.id, result: { ok: true } });
        if (m.method === 'thread/start') emit({ jsonrpc: '2.0', id: m.id, result: { providerThreadId: `${provider}-s${sessions += 1}`, sessionRestorable: true } });
        if (m.method === 'thread/resume') {
          if (provider === 'claude' && behave.claudeResume === 'fail') emit({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'session file missing' } });
          else emit({ jsonrpc: '2.0', id: m.id, result: { providerThreadId: params.providerThreadId, sessionRestorable: true } });
        }
        if (m.method === 'turn/steer') {
          behave.turnInput?.(params.input);
          emit({ jsonrpc: '2.0', id: m.id, result: { threadId: params.threadId } });
        }
        if (m.method === 'turn/start') {
          behave.turnInput?.(params.input);
          emit({ jsonrpc: '2.0', id: m.id, result: { providerTurnId: `${provider}-t` } });
          // Как штатные мосты BB 0.50.1: Codex открывает ход с providerTurnId, Claude — без него
          // (`[{kind:'turn.open'},{kind:'input.accepted',clientRequestId}]`).
          const deltas = provider === 'codex'
            ? [{ kind: 'turn.open', providerTurnId: 'codex-t' }, { kind: 'input.accepted', clientRequestId: params.clientRequestId, providerTurnId: 'codex-t' }]
            : [{ kind: 'turn.open' }, { kind: 'input.accepted', clientRequestId: params.clientRequestId }];
          emit({ jsonrpc: '2.0', method: 'thread/delta', params: { threadId: params.threadId, providerThreadId: params.providerThreadId, deltas } });
        }
      },
    };
    return inner;
  };
  const claude = makeInner('claude');
  const codex = makeInner('codex');
  const port: ServerPort = {
    async call<T>(method: string, input: unknown): Promise<T> {
      calls.push([method, input as Record<string, unknown>]);
      const handler = server[method];
      if (!handler && method === 'stageTurnInput') return null as T;
      if (!handler) throw new Error(`нет ${method}`);
      return handler(input as Record<string, unknown>) as T;
    },
  };
  bridge = createCascadeBridge({
    providerId: 'subscriptions-cascade',
    ownArtifactUrl: pathToFileURL('/x/a/b/host.mjs').href,
    loadDeps: {
      cacheRoot: root,
      importModule: async url => ({ experimental_providerBridge: { experimental_apiVersion: 1, handleLine: (l: string) => (url.includes('provider-codex') ? codex : claude).handle(JSON.parse(l) as Record<string, unknown>) } }),
    },
    feed: createTimelineFeed({ now: () => NOW }),
    server: port,
    write: line => { out.push(JSON.parse(line) as Record<string, unknown>); },
    socketDir: root,
    innerTimeoutMs: 2_000,
  });
  const options = { providerOptions: { cascade: { provider: 'claude-code', digests } } };
  const flush = () => new Promise(r => setTimeout(r, 20));
  return { bridge, out, calls, claude, codex, options, flush };
}

test('мост S3/S5: Claude → Codex (новая сессия со сводкой) → Claude (resume + дельта), BB видит один providerThreadId', async () => {
  let peek: 'claude-code' | 'codex' = 'claude-code';
  let saved: NativeSessions | null = null;
  const fx = switchFixture({
    nativeSessions: input => { if (input.sessions) saved = input.sessions as NativeSessions; return { sessions: input.sessions ?? saved }; },
    peekProvider: () => ({ providerId: peek, modelId: peek === 'codex' ? 'gpt-6.2-sol' : null, stage: null }),
    handoffBrief: input => input.mode === 'snapshot' ? { text: 'SNAPSHOT-0-12', throughSeq: 12 } : { text: `DELTA-${input.afterSeq}-14`, throughSeq: 14 },
  });
  const { bridge, out, claude, codex, options } = fx;
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'thread/start', params: { threadId: 'thr_1', cwd: '/p', options: { ...options, model: 'auto' } } }));
  await fx.flush();
  const outer = ((out.find(m => m.id === 2)!.result) as { providerThreadId: string }).providerThreadId;
  assert.equal(outer, 'claude-s1');
  // Ход 1 — Claude, без переключения.
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'turn/start', params: { threadId: 'thr_1', providerThreadId: outer, clientRequestId: 'creq_1', input: [{ type: 'text', text: 'привет' }], options } }));
  await fx.flush();
  assert.equal(claude.lines.filter(l => l.method === 'turn/start').length, 1);

  // Ход 2 — все Claude исчерпаны: Codex, новая сессия, сводка первым элементом ввода.
  peek = 'codex';
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'turn/start', params: { threadId: 'thr_1', providerThreadId: outer, clientRequestId: 'creq_2', input: [{ type: 'text', text: 'дальше' }], options: { ...options, model: 'auto' } } }));
  await fx.flush();
  const codexStart = codex.lines.find(l => l.method === 'thread/start')!;
  assert.ok(codexStart, 'у Codex своя нативная сессия');
  const codexTurn = codex.lines.find(l => l.method === 'turn/start')! as { params: { providerThreadId: string; input: { text: string }[]; options: { model?: string; providerOptions: { cascade: { provider: string } } } } };
  assert.equal(codexTurn.params.providerThreadId, 'codex-s2');
  assert.deepEqual(codexTurn.params.input.map(i => i.text), ['SNAPSHOT-0-12\n\nдальше'], 'сводка — в тексте того же элемента ввода');
  assert.equal(codexTurn.params.options.model, 'gpt-6.2-sol', 'Codex получает модель ступени, а не профиль каскада');
  assert.equal(codexTurn.params.options.providerOptions.cascade.provider, 'codex');
  assert.deepEqual(saved, { outerId: 'claude-s1', active: 'codex', sessions: { 'claude-code': { nativeId: 'claude-s1', coveredSeq: 12 }, codex: { nativeId: 'codex-s2', coveredSeq: 12 } } });
  // Вывод Codex идёт в BB под providerThreadId треда.
  const codexDelta = out.filter(m => m.method === 'thread/delta').at(-1)!.params as { providerThreadId: string };
  assert.equal(codexDelta.providerThreadId, 'claude-s1');
  assert.ok(!out.some(m => (m.result as { providerThreadId?: string } | undefined)?.providerThreadId === 'codex-s2'), 'служебный ответ thread/start в BB не уходит');
  // Прочие команды треда — активному мосту с его ID сессии.
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'turn/interrupt', params: { threadId: 'thr_1', providerThreadId: outer } }));
  await fx.flush();
  assert.equal((codex.lines.at(-1) as { method: string; params: { providerThreadId: string } }).params.providerThreadId, 'codex-s2');

  // Ход 3 — Claude свободен: возврат в прежнюю сессию (resume) + дельта после её курсора (12).
  peek = 'claude-code';
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'turn/start', params: { threadId: 'thr_1', providerThreadId: outer, clientRequestId: 'creq_3', input: [{ type: 'text', text: 'вернулись' }], options } }));
  await fx.flush();
  const resume = claude.lines.find(l => l.method === 'thread/resume') as { params: { providerThreadId: string } } | undefined;
  assert.equal(resume?.params.providerThreadId, 'claude-s1');
  const back = claude.lines.filter(l => l.method === 'turn/start').at(-1) as { params: { providerThreadId: string; input: { text: string }[] } };
  assert.equal(back.params.providerThreadId, 'claude-s1');
  assert.deepEqual(back.params.input.map(i => i.text), ['DELTA-12-14\n\nвернулись']);
  assert.deepEqual((saved as NativeSessions | null)!.sessions, { 'claude-code': { nativeId: 'claude-s1', coveredSeq: 14 }, codex: { nativeId: 'codex-s2', coveredSeq: 14 } });
  assert.equal((saved as NativeSessions | null)!.active, 'claude-code');
  await bridge.close();
});

test('мост: прежняя сессия Claude недоступна — новая сессия со сводкой и строка в ленте', async () => {
  const saved: NativeSessions = { outerId: 'claude-s0', active: 'codex', sessions: { 'claude-code': { nativeId: 'claude-s0', coveredSeq: 12 }, codex: { nativeId: 'codex-s9', coveredSeq: 12 } } };
  const briefs: Record<string, unknown>[] = [];
  const fx = switchFixture({
    nativeSessions: input => ({ sessions: input.sessions ?? saved }),
    peekProvider: () => ({ providerId: 'claude-code', modelId: null, stage: null }),
    handoffBrief: input => { briefs.push(input); return input.mode === 'snapshot' ? { text: 'SNAPSHOT-FULL', throughSeq: 14 } : { text: 'DELTA', throughSeq: 14 }; },
  }, { claudeResume: 'fail' });
  const { bridge, out, claude, options } = fx;
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
  // Мост перезапущен: BB возобновляет тред по своему providerThreadId — активен Codex.
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'thread/resume', params: { threadId: 'thr_1', providerThreadId: 'claude-s0', cwd: '/p', options } }));
  await fx.flush();
  // 0.4.6 (Д1): следующий ход возьмёт Claude — resume Codex не поднимает app-server, мост отвечает сам.
  assert.equal(fx.codex.lines.some(l => l.method === 'thread/resume'), false, 'app-server Codex ради resume не поднимался');
  assert.deepEqual((out.find(m => m.id === 2) as { result?: unknown } | undefined)?.result, { providerThreadId: 'claude-s0', sessionRestorable: true });
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'turn/start', params: { threadId: 'thr_1', providerThreadId: 'claude-s0', clientRequestId: 'creq_4', input: [{ type: 'text', text: 'снова Claude' }], options } }));
  await fx.flush();
  assert.deepEqual(briefs.map(b => [b.mode, b.afterSeq]), [['delta', 12], ['snapshot', 0]]);
  const turnStart = claude.lines.filter(l => l.method === 'turn/start').at(-1) as { params: { providerThreadId: string; input: { text: string }[] } };
  assert.match(turnStart.params.providerThreadId, /^claude-s\d+$/u);
  assert.notEqual(turnStart.params.providerThreadId, 'claude-s0');
  assert.equal(turnStart.params.input[0]!.text, 'SNAPSHOT-FULL\n\nснова Claude');
  const rows = out.filter(m => m.method === 'thread/delta').flatMap(m => (m.params as { deltas: { kind: string; item?: { payload?: { message?: string } } }[] }).deltas);
  assert.ok(rows.some(d => d.kind === 'item.open' && /Прежняя сессия Claude недоступна/u.test(JSON.stringify(d))), 'строка в ленте о новой сессии');
  // Строка перехода выходит после открытия хода нового провайдера и с его providerTurnId.
  const ordered = out.filter(m => m.method === 'thread/delta').flatMap(m => (m.params as { deltas: { kind: string; providerTurnId?: string }[] }).deltas);
  const openAt = ordered.findIndex(d => d.kind === 'turn.open');
  const rowAt = ordered.findIndex(d => d.kind === 'item.open' && /Прежняя сессия Claude недоступна/u.test(JSON.stringify(d)));
  assert.ok(openAt !== -1 && rowAt > openAt, `строка после turn.open (${openAt} < ${rowAt})`);
  await bridge.close();
});

test('мост: сервер не ответил — ход остаётся у активного провайдера', async () => {
  const fx = switchFixture({});
  const { bridge, claude, codex, options } = fx;
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'thread/start', params: { threadId: 'thr_1', cwd: '/p', options } }));
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'turn/start', params: { threadId: 'thr_1', providerThreadId: 'claude-s1', input: [{ type: 'text', text: 'x' }], options } }));
  await fx.flush();
  await bridge.close();
  assert.equal(claude.lines.filter(l => l.method === 'turn/start').length, 1);
  assert.equal(codex.lines.length, 0);
});

test('мост: карточка — interaction/request в runtime с payload формы каскада, ответ разобран (CAS)', async () => {
  const fx = switchFixture({ nativeSessions: () => ({ sessions: null }), peekProvider: () => ({ providerId: 'claude-code', modelId: null, stage: null }) });
  const { bridge, out, options } = fx;
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'thread/start', params: { threadId: 'thr_1', cwd: '/p', options } }));
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'turn/start', params: { threadId: 'thr_1', providerThreadId: 'claude-s1', input: [], options } }));
  await fx.flush();
  // Без сокета (песочница): вызов карточки напрямую через ленту с транспортом моста.
  const feed = createTimelineFeed({ now: () => NOW });
  const prompt: ConfirmPrompt = { stepId: MAC_CODEX, continuing: false, returning: false, from: { machine: 'Tru', provider: 'Claude' }, to: { machine: 'MacBook', provider: 'Codex' }, reason: 'лимит Tru исчерпан до 15:40 UTC', handoff: 'Codex: новая сессия со сводкой треда', threadUntil: TRU_RESET, allowForever: true };
  const sent: unknown[] = [];
  const pending = feed.confirm!('thr_1', prompt, async payload => {
    sent.push(payload);
    const data = (payload as { data: { proposalId: string; revision: number } }).data;
    return { kind: 'request_answer', value: { action: 'go', scope: 'thread', proposalId: data.proposalId, revision: data.revision } };
  }, 'claude-t', new AbortController().signal);
  assert.deepEqual(await pending, { action: 'go', scope: 'thread' });
  const payload = sent[0] as { kind: string; title: string; data: { threadUntil: number; to: { provider: string } } };
  assert.equal(payload.kind, CONFIRM_KIND);
  assert.match(payload.title, /Продолжить на MacBook · Codex\?/u);
  assert.equal(payload.data.threadUntil, TRU_RESET);
  // Ответ к другой карточке — спросить заново; «навсегда» при запрете — тоже.
  let asks = 0;
  const retry = await feed.confirm!('thr_1', { ...prompt, allowForever: false }, async payload => {
    asks += 1;
    const data = (payload as { data: { proposalId: string; revision: number } }).data;
    return { kind: 'request_answer', value: asks === 1 ? { action: 'go', scope: 'turn', proposalId: 'чужая', revision: 1 } : asks === 2 ? { action: 'go', scope: 'forever', ...data } : { action: 'skip', ...data } };
  }, undefined, new AbortController().signal);
  assert.equal(asks, 3);
  assert.deepEqual(retry, { action: 'skip' });
  // Отказ runtime показать — карточка недоступна; снятая карточка (ход прерван) — закрыта.
  assert.equal((await feed.confirm!('thr_1', prompt, async () => { throw new Error('нет'); }, undefined, new AbortController().signal)).action, 'unavailable');
  const aborted = new AbortController();
  const hanging = feed.confirm!('thr_1', prompt, () => new Promise(() => {}), undefined, aborted.signal);
  aborted.abort();
  assert.deepEqual(await hanging, { action: 'dismissed' });
  // Мост знает providerThreadId треда (из ответа на thread/start) — карточка адресуема.
  assert.equal((out.find(m => m.id === 2)!.result as { providerThreadId: string }).providerThreadId, 'claude-s1');
  await bridge.close();
});

test('сквозная карточка: запускатель → сокет моста → interaction/request → ответ владельца → запускатель', async t => {
  const { createServer } = await import('node:net');
  const probe = join(realpathSync(mkdtempSync(join(tmpdir(), 'cxp-'))), 's.sock');
  const canListen = await new Promise<boolean>(resolve => { const s = createServer(); s.on('error', () => resolve(false)); s.listen(probe, () => s.close(() => resolve(true))); });
  if (!canListen) { t.skip('unix-сокеты недоступны в этой среде'); return; }
  const fx = switchFixture({ nativeSessions: () => ({ sessions: null }), peekProvider: () => ({ providerId: 'claude-code', modelId: null, stage: null }) });
  const { bridge, out, options } = fx;
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'cxd-')));
  const before = { claude: process.env.BB_CLAUDE_CODE_EXECUTABLE, codex: process.env.BB_CODEX_BRIDGE_APP_SERVER_COMMAND };
  bridge.start!({ pluginId: 'agentcli-subscriptions-cascade', dataDir, tempDir: dataDir });
  try {
    await fx.flush();
    const { readFileSync } = await import('node:fs');
    const socket = readFileSync(process.env.BB_CLAUDE_CODE_EXECUTABLE!, 'utf8').match(/CASCADE_FEED_SOCKET=\$\{CASCADE_FEED_SOCKET:-'([^']+)'\}/u)?.[1];
    assert.ok(socket);
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'thread/start', params: { threadId: 'thr_1', cwd: '/p', options } }));
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'turn/start', params: { threadId: 'thr_1', providerThreadId: 'claude-s1', input: [], options } }));
    await fx.flush();
    const prompt: ConfirmPrompt = { stepId: MAC_CODEX, continuing: false, returning: false, from: { machine: 'Tru' }, to: { machine: 'MacBook', provider: 'Codex' }, reason: 'лимит', handoff: null, threadUntil: TRU_RESET, allowForever: true };
    const answer = askBridge({ env: { CASCADE_FEED_SOCKET: socket } }, 'thr_1', prompt, 'turn-1');
    let request: { id: string; params: { providerThreadId: string; turnId: string | null; payload: { kind: string; data: { proposalId: string; revision: number } } } } | undefined;
    for (let i = 0; i < 50 && !request; i += 1) { await fx.flush(); request = out.find(m => m.method === 'interaction/request') as typeof request; }
    assert.ok(request, 'мост отправил interaction/request');
    assert.equal(request!.params.providerThreadId, 'claude-s1');
    // Штатный мост Claude не сообщает ID хода: карточка привязывается к текущему ходу самим BB.
    assert.equal(request!.params.turnId, null, 'ID хода Claude неизвестен — без чужого ID');
    assert.equal(request!.params.payload.kind, CONFIRM_KIND);
    const data = request!.params.payload.data;
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: request!.id, result: { kind: 'request_answer', value: { action: 'go', scope: 'turn', proposalId: data.proposalId, revision: data.revision } } }));
    assert.deepEqual(await answer, { action: 'go', scope: 'turn' });
  } finally {
    await bridge.close();
    if (before.claude === undefined) delete process.env.BB_CLAUDE_CODE_EXECUTABLE; else process.env.BB_CLAUDE_CODE_EXECUTABLE = before.claude;
    if (before.codex === undefined) delete process.env.BB_CODEX_BRIDGE_APP_SERVER_COMMAND; else process.env.BB_CODEX_BRIDGE_APP_SERVER_COMMAND = before.codex;
  }
});

test('автоповтор после «Да»: Codex получает исходную просьбу, а не «Please continue.» как новую задачу', async () => {
  const { buildHandoff, pendingRequest } = await import('./handoff.ts');
  const events: ThreadEventRow[] = [
    { seq: 3, type: 'client/turn/requested', data: { requestId: 'creq_1', input: [{ type: 'text', text: 'Добавь колонку KEEP-COLUMN в отчёт' }] } },
    { seq: 9, type: 'item/completed', data: { item: { type: 'agentMessage', text: 'Переход на Codex · Mac: ход повторится автоматически.' } } },
    { seq: 12, type: 'client/turn/requested', data: { requestId: 'creq_retry', input: [{ type: 'text', text: 'Please continue.' }] } },
  ];
  assert.deepEqual(pendingRequest(events, { currentRequestId: 'creq_retry', currentText: 'Please continue.' }), { seq: 3, text: 'Добавь колонку KEEP-COLUMN в отчёт' });
  assert.equal(pendingRequest(events, { currentRequestId: 'creq_1', currentText: 'Добавь колонку' }), null, 'обычный ход — без блока');
  const out = buildHandoff(events, { threadId: 'thr_1', afterSeq: 0, mode: 'snapshot', from: 'Claude', to: 'Codex', currentRequestId: 'creq_retry', currentText: 'Please continue.' });
  assert.match(out.text, /<current-request seq="3">[\s\S]*автоматический повтор[\s\S]*Добавь колонку KEEP-COLUMN в отчёт[\s\S]*<\/current-request>/u);
  assert.equal(out.throughSeq, 9);
});

test('сквозной путь S3: «Да» → автоповтор «Please continue.» → первое сообщение Codex содержит исходную просьбу и рамки; строка перехода — в ходе Codex', async () => {
  const events: ThreadEventRow[] = [
    { seq: 1, type: 'client/turn/requested', data: { requestId: 'creq_orig', input: [{ type: 'text', text: 'Посчитай строки в README и ответь числом' }] } },
    { seq: 24, type: 'provider/error', data: { detail: 'Переход на Codex · Mac: ход повторится автоматически уже на Codex.' } },
    { seq: 27, type: 'client/turn/requested', data: { requestId: 'creq_retry', retryOfRequestId: 'creq_orig', retryAttempt: 2, source: 'tell', input: [{ type: 'text', text: 'Please continue.', mentions: [], visibility: 'agent-only' }] } },
  ];
  // Сервер — настоящий createRouteService (handoffBrief по событиям треда).
  const fxRoutes = fixture({ events });
  let saved: NativeSessions | null = null;
  const fx = switchFixture({
    nativeSessions: input => { if (input.sessions) saved = input.sessions as NativeSessions; return { sessions: input.sessions ?? saved }; },
    peekProvider: () => ({ providerId: 'codex', modelId: 'gpt-6.2-sol', stage: null }),
    handoffBrief: input => fxRoutes.routes.handoffBrief(input as never),
  });
  const { bridge, out, codex, options } = fx;
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'thread/start', params: { threadId: 'thr_1', cwd: '/p', options: { ...options, model: 'auto' } } }));
  await fx.flush();
  const outer = ((out.find(m => m.id === 2)!.result) as { providerThreadId: string }).providerThreadId;
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'turn/start', params: { threadId: 'thr_1', providerThreadId: outer, clientRequestId: 'creq_retry', input: [{ type: 'text', text: 'Please continue.', mentions: [], visibility: 'agent-only' }], options } }));
  await fx.flush();
  const first = codex.lines.find(l => l.method === 'turn/start') as { params: { input: { text: string; visibility?: string }[] } };
  assert.equal(first.params.input.length, 1);
  assert.equal(first.params.input[0]!.visibility, 'agent-only', 'поля элемента ввода сохранены');
  const text = first.params.input[0]!.text;
  assert.match(text, /<current-request seq="1">[\s\S]*Посчитай строки в README и ответь числом[\s\S]*<\/current-request>/u);
  assert.match(text, /не исследуй окружение машины, переменные, ключи и ~\/\.ssh, другие треды и дела/u);
  assert.match(text, /Please continue\.$/u);
});

test('0.4.17: Ждать до запуска CLI → автоповтор BB → CLI получает исходный текст ровно один раз', async t => {
  const threadId = 'thr_1';
  const original = [{ type: 'text', text: 'Посчитай строки в README и ответь числом', mentions: [] }];
  const retry = [{ type: 'text', text: 'Please continue.', visibility: 'agent-only' }];
  const events: ThreadEventRow[] = [
    { seq: 1, type: 'client/turn/requested', data: { requestId: 'original', input: original } },
    { seq: 2, type: 'client/turn/requested', data: { requestId: 'first-retry', retryOfRequestId: 'original', input: retry } },
  ];
  const health = { ...CLAUDE_OUT };
  const { routes, store } = fixture({ health, events });
  const stdin = new PassThrough();
  const delivered: string[] = [];
  let ended!: (value: { code: number; transportError: null }) => void;
  let turns = 0;
  let outcome!: () => void;
  const waitTurn = () => new Promise<void>(resolve => { outcome = resolve; });
  const running = runSessionRelay(
    { action: 'run', stepId: '', hostId: TRU, providerId: 'claude-code', modelId: null, stage: { machine: 'Tru' }, local: true, cwd: null, env: {}, notes: [] },
    ['--input-format', 'stream-json'], 'session', {
      start(_route, _args, onLine) {
        const done = new Promise<{ code: number; transportError: null }>(resolve => { ended = resolve; });
        return {
          done, end: () => ended({ code: 0, transportError: null }), kill() {},
          write(line) { delivered.push(JSON.parse(line).message.content); onLine('{"type":"result"}'); },
        };
      },
      routeTurn: () => resolveRoute({
        routeTurn: turnKey => routes.routeTurn(turn(turnKey, 'claude-code')),
        ask: async () => ({ action: 'wait' }),
        answer: a => routes.answerConfirmation({ ...a, threadId }),
        feed: async () => {}, log: () => {},
      }, `turn-${++turns}`),
      rememberRefusedInput: async () => { await routes.rememberRefusedInput(threadId); },
      finishTurn: async () => {}, feed: async () => {}, limitFromLine: () => null,
      stdin, stdout: { write(line) { if (JSON.parse(line).type === 'result') outcome(); } },
      stderr: { write() {} }, now: () => NOW, log: () => {},
    }, { routeFirst: true },
  );
  const fx = switchFixture({
    nativeSessions: () => ({ sessions: null }),
    peekProvider: () => ({ providerId: 'claude-code', modelId: null, stage: null }),
    stageTurnInput: input => routes.stageTurnInput(input as never),
  }, { turnInput: input => {
    const content = (input as { text: string }[]).map(item => item.text).join('\n');
    stdin.write(`${JSON.stringify({ type: 'user', message: { content } })}\n`);
  } });
  t.after(() => fx.bridge.close());
  t.after(() => { stdin.end(); });
  fx.bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'thread/start', params: { threadId, cwd: '/p', options: fx.options } }));
  await fx.flush();
  const providerThreadId = (fx.out.find(m => m.id === 1)?.result as { providerThreadId: string }).providerThreadId;
  async function send(id: number, clientRequestId: string, input: unknown[]) {
    const finished = waitTurn();
    fx.bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id, method: 'turn/start', params: { threadId, providerThreadId, clientRequestId, input, options: fx.options } }));
    await finished;
  }
  await send(2, 'original', original);
  assert.equal(delivered.length, 0);
  assert.deepEqual(store.get(threadId)?.refusedInput?.input, original);
  health[UA_PRO] = ok;
  await send(3, 'first-retry', retry);
  assert.deepEqual(delivered.map(text => text.split('\n\n')[0]), [original[0]!.text]);
  assert.equal(store.get(threadId)?.refusedInput, null);
  await send(4, 'second-retry', retry);
  assert.deepEqual(delivered.map(text => text.split('\n\n')[0]), [original[0]!.text, 'Please continue.']);
  stdin.end();
  await running;
});

test('0.4.17: повтор agent-only без ссылки BB и повторный отказ сохраняют исходный ввод с прежним сроком', async () => {
  const { routes, store, setNow } = fixture();
  const threadId = 'thr_1';
  const input = [{ type: 'text', text: 'открой файл' }, { type: 'image', path: '/test/example.png' }];
  const retry = [{ type: 'text', text: 'Please continue.', visibility: 'agent-only' }];
  await routes.stageTurnInput({ threadId, requestId: 'original', input });
  await routes.rememberRefusedInput(threadId);
  const original = store.get(threadId)?.refusedInput;
  setNow(NOW + 10_000);
  assert.deepEqual(await routes.stageTurnInput({ threadId, requestId: 'retry-1', input: retry }), { requestId: 'original', input });
  await routes.rememberRefusedInput(threadId);
  assert.deepEqual(store.get(threadId)?.refusedInput, original);
  assert.deepEqual(await routes.stageTurnInput({ threadId, requestId: 'retry-2', input: retry }), { requestId: 'original', input });
  assert.equal(await routes.stageTurnInput({ threadId, requestId: 'retry-3', input: retry }), null);
});

test('0.4.17: ввод, уже отправленный CLI, и просроченный отказ не восстанавливаются', async () => {
  const { routes, setNow } = fixture();
  const threadId = 'thr_1';
  const input = [{ type: 'text', text: 'исходный ввод' }];
  await routes.stageTurnInput({ threadId, requestId: 'sent', input });
  assert.equal(await routes.stageTurnInput({ threadId, requestId: 'retry', retryOfRequestId: 'sent', input }), null);
  await routes.stageTurnInput({ threadId, requestId: 'refused', input });
  await routes.rememberRefusedInput(threadId);
  setNow(NOW + 60 * 60_000);
  assert.equal(await routes.stageTurnInput({ threadId, requestId: 'late', retryOfRequestId: 'refused', input }), null);
});

const userText = (text: string) => [{ type: 'text', text }];
const retryInput = [{ type: 'text', text: 'Please continue.', visibility: 'agent-only' }];

async function deliveryFixture(t: import('node:test').TestContext, deliver?: NonNullable<RouteDeps['sync']>['deliverServerAttachments']) {
  const threadId = 'thr_1';
  const events: ThreadEventRow[] = [];
  const { routes, store } = fixture({ events, deliver });
  const stdin = new PassThrough();
  const delivered: string[] = [];
  let refuse = false;
  let interruptBeforeWrite = false;
  let failedAfterWrite = false;
  let keepTurnOpen = false;
  let finish!: () => void;
  let finishWrite!: () => void;
  let emitResult!: () => void;
  const route = { action: 'run' as const, stepId: 'claude', hostId: TRU, providerId: 'claude-code', modelId: null,
    stage: { machine: 'Tru' }, local: true, cwd: null, env: {}, notes: [] };
  const running = runSessionRelay(route, [], 'session', {
    start(_route, _args, onLine) {
      type Exit = { code: number; transportError: string | null };
      let close!: (exit: Exit) => void;
      const done = new Promise<Exit>(resolve => { close = resolve; });
      const stop = () => close({ code: 0, transportError: null });
      emitResult = () => onLine(JSON.stringify({ type: 'result', is_error: failedAfterWrite }));
      return { done, end: stop, kill: stop, write(line, receipt) {
        if (interruptBeforeWrite) {
          close({ code: 1, transportError: 'terminal disconnected' });
          return;
        }
        delivered.push(JSON.parse(line).message.content);
        const confirmed = receipt ? routes.confirmTurnInput(threadId, receipt) : Promise.resolve();
        void confirmed.then(() => {
          if (keepTurnOpen) finishWrite();
          else emitResult();
        });
      } };
    },
    routeTurn: async () => refuse ? { action: 'refuse', retryable: true, retryAs: 'limit', message: 'Ждать', notes: [] } : route,
    rememberRefusedInput: async () => { await routes.rememberRefusedInput(threadId); },
    finishTurn: async (route, outcome) => {
      await routes.finishTurn({ threadId, stepId: route.stepId, hostId: route.hostId, ...outcome });
    }, feed: async () => {}, limitFromLine: () => null, stdin,
    stdout: { write(line) { if (JSON.parse(line).type === 'result') finish(); } },
    stderr: { write() {} }, now: () => NOW, log: () => {},
  }, { routeFirst: true });
  const fx = switchFixture({
    nativeSessions: () => ({ sessions: null }),
    peekProvider: () => ({ providerId: 'claude-code' }),
    stageTurnInput: input => routes.stageTurnInput(input as never),
  }, { turnInput: input => {
    // BB 0.50.1's Claude bridge builds the SDK prompt by joining items with LF.
    const content = (input as { text?: string; path?: string }[]).map(item => item.text ?? `[Attached ${item.path}]`).join('\n');
    stdin.write(`${JSON.stringify({ type: 'user', message: { content } })}\n`);
  } });
  t.after(async () => { fx.bridge.close(); stdin.end(); await running; });
  fx.bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'thread/start', params: { threadId, cwd: '/p', options: fx.options } }));
  await fx.flush();
  const providerThreadId = (fx.out.find(m => m.id === 1)?.result as { providerThreadId: string }).providerThreadId;
  let id = 1;
  function record(requestId: string, input: unknown[], retryOfRequestId?: string, initiator = retryOfRequestId ? 'system' : 'user') {
    events.push({ seq: events.length + 1, createdAt: NOW + events.length * 1_000, type: 'client/turn/requested',
      data: { requestId, initiator, retryOfRequestId, input } });
  }
  function dispatch(requestId: string, input: unknown[], steer = false) {
    fx.bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: steer ? 'turn/steer' : 'turn/start',
      params: { threadId, providerThreadId, clientRequestId: requestId, input, options: fx.options,
        ...(steer ? { expectedTurnId: 'claude-t' } : {}) } }));
  }
  async function send(requestId: string, input: unknown[], options: {
    refuse?: boolean; interrupt?: boolean; fail?: boolean; retryOf?: string;
    keepOpen?: boolean; steer?: boolean; initiator?: 'agent' | 'system';
  } = {}) {
    refuse = options.refuse ?? false;
    interruptBeforeWrite = options.interrupt ?? false;
    failedAfterWrite = options.fail ?? false;
    keepTurnOpen = options.keepOpen === true || options.steer === true;
    record(requestId, input, options.retryOf, options.initiator);
    const finished = new Promise<void>(resolve => { if (keepTurnOpen) finishWrite = resolve; else finish = resolve; });
    dispatch(requestId, input, options.steer);
    await finished;
  }
  async function endTurn() {
    const finished = new Promise<void>(resolve => { finish = resolve; });
    emitResult();
    await finished;
  }
  return { send, endTurn, record, dispatch, delivered, routes, threadId, store, fx };
}

test('0.4.18: три отказа → CLI получает все сообщения с временем и текущий ввод один раз; очередь не дублирует', async t => {
  const { send, record, dispatch, delivered, fx } = await deliveryFixture(t);
  await send('one', userText('ПЕРВОЕ'), { refuse: true });
  await send('two', userText('ВТОРОЕ'), { refuse: true });
  await send('three', userText('ТРЕТЬЕ'), { refuse: true });
  assert.deepEqual(delivered, []);
  record('queued', userText('ОЧЕРЕДЬ'));
  await send('four', userText('ТЕКУЩЕЕ'));
  assert.equal(delivered.length, 1);
  assert.match(delivered[0]!, /2026-11-27T12:00:00.000Z.*ПЕРВОЕ.*ВТОРОЕ.*ТРЕТЬЕ.*ОЧЕРЕДЬ.*ТЕКУЩЕЕ/su);
  assert.doesNotMatch(delivered[0]!, /bb-cascade-input/u);
  dispatch('queued', userText('ОЧЕРЕДЬ'));
  await fx.flush();
  assert.equal(delivered.length, 1);
  assert.ok(fx.out.some(message => message.method === 'thread/delta' && JSON.stringify(message).includes('"clientRequestId":"queued"')));
  await send('five', userText('СЛЕДУЮЩЕЕ'));
  assert.deepEqual(delivered.slice(1), ['СЛЕДУЮЩЕЕ']);
});

test('0.4.18: ошибка после записи в CLI не возвращает исходный ввод при автоповторе', async t => {
  const { send, delivered, store, threadId } = await deliveryFixture(t);
  await send('sent', userText('УЖЕ ДОСТАВЛЕНО'), { fail: true });
  await send('retry', retryInput, { retryOf: 'sent' });
  assert.deepEqual(delivered, ['УЖЕ ДОСТАВЛЕНО', 'Please continue.']);
  assert.equal(store.get(threadId)?.inputCursor?.throughSeq, 2);
});

test('0.4.18: автоповтор получает только два недоставленных сообщения и их вложения', async t => {
  const { send, delivered } = await deliveryFixture(t);
  const image = { type: 'localImage', path: '/test/Attachments/image.png' };
  const file = { type: 'localFile', path: '/test/Attachments/report.pdf', name: 'report.pdf', mimeType: 'application/pdf' };
  await send('sent', userText('ДОСТАВЛЕНО'));
  await send('refused', [...userText('НЕДОСТАВЛЕНО'), image], { refuse: true });
  await send('attachment', [file], { refuse: true });
  await send('retry', retryInput, { retryOf: 'refused' });
  assert.equal(delivered.length, 2);
  assert.match(delivered[1]!, /НЕДОСТАВЛЕНО.*image\.png.*report\.pdf/su);
  assert.doesNotMatch(delivered[1]!, /Please continue|bb-cascade-input/u);
  assert.equal(delivered[1]!.match(/ДОСТАВЛЕНО/gu)?.length, 1);
});

test('0.4.21: steer записывается в активный CLI и отсутствует в следующем ходе', async t => {
  const { send, endTurn, delivered, store, threadId } = await deliveryFixture(t);
  await send('start', userText('Начало'), { keepOpen: true });
  await send('steer', userText('Уточнение'), { steer: true });
  assert.deepEqual(store.get(threadId)?.inputCursor?.steeredSeqs, [2]);
  await endTurn();
  await send('next', userText('Следующий ход'));
  assert.deepEqual(delivered, ['Начало', 'Уточнение', 'Следующий ход']);
});

test('0.4.21: после отказа до старта повтор доставляет блок один раз, исключая agent и system', async t => {
  const { send, delivered, store, threadId } = await deliveryFixture(t);
  await send('refused', userText('Не дошло'), { refuse: true });
  await send('agent', userText('Сообщение другого треда'), { refuse: true, initiator: 'agent' });
  await send('system', userText('Служебное сообщение'), { refuse: true, initiator: 'system' });
  assert.deepEqual(delivered, []);
  await send('retry', retryInput, { retryOf: 'refused' });
  assert.match(delivered[0]!, /^<undelivered-user-messages>\n\[Сообщение пользователя · [^\n]+\]\nНе дошло\n<\/undelivered-user-messages>$/u);
  assert.equal(store.get(threadId)?.inputCursor?.throughSeq, 4);
  await send('next', userText('После повтора'));
  assert.deepEqual(delivered.slice(1), ['После повтора']);
});

test('0.4.21: после повтора, двух новых ходов и двух steer агентский tell приходит без блока', async t => {
  const { send, endTurn, delivered } = await deliveryFixture(t);
  await send('interrupted', userText('А это что?'), { interrupt: true });
  assert.deepEqual(delivered, []);
  await send('retry', retryInput, { retryOf: 'interrupted' });
  assert.match(delivered[0]!, /^<undelivered-user-messages>\n.*А это что\?\n<\/undelivered-user-messages>$/su);
  await send('first', userText('М?'), { keepOpen: true });
  await send('first-steer', userText('Там же всё исправили'), { steer: true });
  await endTurn();
  await send('second', userText('Спулил последний вариант?'), { keepOpen: true });
  await send('second-steer', userText('Вот тут ещё что-то делали'), { steer: true });
  await endTurn();
  await send('tell', userText('Пишет другой тред'), { initiator: 'agent' });
  assert.deepEqual(delivered.slice(1), [
    'М?', 'Там же всё исправили', 'Спулил последний вариант?', 'Вот тут ещё что-то делали', 'Пишет другой тред',
  ]);
});

test('0.4.18: доставленный steer не перекрывает более ранний отказ и сам не повторяется', async () => {
  const threadId = 'thr_1';
  const events: ThreadEventRow[] = ['sent', 'refused', 'steered', 'next'].map((requestId, index) => ({
    seq: index + 1, type: 'client/turn/requested', data: { requestId, initiator: 'user', input: userText(requestId) },
  }));
  const { routes, restart, store } = fixture({ events });
  const start = await routes.stageTurnInput({ threadId, requestId: 'sent', input: userText('sent') });
  await routes.confirmTurnInput(threadId, start!.receipt!);
  await routes.stageTurnInput({ threadId, requestId: 'refused', input: userText('refused') });
  const steering = await routes.stageTurnInput({ threadId, requestId: 'steered', input: userText('steered'), steer: true });
  assert.deepEqual(steering?.input, userText('steered'));
  await restart().confirmTurnInput(threadId, steering!.receipt!);
  assert.deepEqual(store.get(threadId)?.inputCursor, { baselineSeq: 0, throughSeq: 1, steeredSeqs: [3] });
  const next = await routes.stageTurnInput({ threadId, requestId: 'next', input: userText('next') });
  assert.deepEqual(next?.replayedRequestIds, ['refused']);
  await routes.confirmTurnInput(threadId, next!.receipt!);
  assert.deepEqual(store.get(threadId)?.inputCursor, { baselineSeq: 0, throughSeq: 4, steeredSeqs: [] });
});

test('0.4.18: сохранённый отказ 0.4.17 мигрирует по журналу, старый ввод не возвращается', async () => {
  const threadId = 'thr_1';
  const events: ThreadEventRow[] = [];
  const { routes, store } = fixture({ events });
  await routes.stageTurnInput({ threadId, requestId: 'refused', input: userText('refused') });
  await routes.rememberRefusedInput(threadId);
  for (const [index, requestId] of ['before', 'refused', 'also-missed', 'retry'].entries()) {
    events.push({ seq: index + 1, type: 'client/turn/requested', data: {
      requestId, initiator: requestId === 'retry' ? 'system' : 'user', input: userText(requestId),
    } });
  }
  const retry = await routes.stageTurnInput({ threadId, requestId: 'retry', input: retryInput, retryOfRequestId: 'refused' });
  assert.deepEqual(retry?.replayedRequestIds, ['refused', 'also-missed']);
  await routes.confirmTurnInput(threadId, retry!.receipt!);
  assert.equal(store.get(threadId)?.refusedInput, null);
  assert.equal(await routes.stageTurnInput({ threadId, requestId: 'before', input: userText('before') }), null);
});

test('0.4.18: служебная метка сохраняет штатную команду Codex и ввод подтверждается ответом моста', async t => {
  const threadId = 'thr_1';
  const input = userText('/goal pause');
  const receipt = '1c5218aa-2071-46ac-af33-e034b140ddd1';
  const confirmations: unknown[] = [];
  const fx = switchFixture({
    nativeSessions: () => ({ sessions: null }),
    peekProvider: () => ({ providerId: 'codex' }),
    stageTurnInput: () => ({ requestId: 'command', receipt, input }),
    confirmTurnInput: params => { confirmations.push(params); return { ok: true }; },
  });
  t.after(() => fx.bridge.close());
  const options = { providerOptions: { cascade: { ...fx.options.providerOptions.cascade, provider: 'codex' } } };
  fx.bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'thread/start', params: { threadId, cwd: '/p', options } }));
  await fx.flush();
  const providerThreadId = (fx.out.find(message => message.id === 1)?.result as { providerThreadId: string }).providerThreadId;
  fx.bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'turn/start',
    params: { threadId, providerThreadId, clientRequestId: 'command', input, options } }));
  await fx.flush();
  assert.deepEqual((fx.codex.lines.find(message => message.id === 2)?.params as { input: unknown[] }).input, input);
  assert.deepEqual(confirmations, [{ threadId, receipt }]);
  assert.ok(fx.out.some(message => message.id === 2 && message.result));
});

test('события треда для сводки: страницами по 100 (предел BB), только нужные типы', async () => {
  const { readThreadEvents, THREAD_EVENTS_PAGE } = await import('./server-register.ts');
  const all = Array.from({ length: 250 }, (_, i) => ({ seq: i + 1, type: i % 2 ? 'item/completed' : 'client/turn/requested', data: {} }));
  const asked: Record<string, unknown>[] = [];
  const list = async (args: Record<string, unknown>) => {
    asked.push(args);
    if (Number(args.limit) > 100) throw new Error('HTTP 400: Thread event limit cannot exceed 100');
    const after = Number(args.afterSeq);
    return all.filter(e => e.seq > after).slice(0, Number(args.limit));
  };
  const rows = await readThreadEvents(list, 'thr_1', 0);
  assert.equal(THREAD_EVENTS_PAGE, 100);
  assert.equal(rows.length, 250);
  assert.deepEqual(asked.map(a => a.afterSeq), ['0', '100', '200']);
  assert.deepEqual(asked[0]!.types, ['client/turn/requested', 'item/completed']);
});

test('автоповтор без известной просьбы: сводка велит спросить пользователя, а не искать самому', async () => {
  const { buildHandoff, NO_CONTEXT_BLOCK } = await import('./handoff.ts');
  const out = buildHandoff([], { threadId: 'thr_1', afterSeq: 0, mode: 'snapshot', from: 'Claude', to: 'Codex', currentRequestId: 'creq_x', currentText: 'Please continue.' });
  assert.equal(out.text, NO_CONTEXT_BLOCK);
  assert.match(NO_CONTEXT_BLOCK, /Контекста нет — коротко спроси пользователя, что продолжить\. Не ищи сам/u);
  // Сервер не дал сводку (ошибка) — мост шлёт тот же блок, без подсказки читать треды.
  const fx = switchFixture({
    nativeSessions: input => ({ sessions: input.sessions ?? null }),
    peekProvider: () => ({ providerId: 'codex', modelId: null, stage: null }),
    handoffBrief: () => { throw new Error('HTTP 400: Thread event limit cannot exceed 100'); },
  });
  const { bridge, out: lines, codex, options } = fx;
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'thread/start', params: { threadId: 'thr_1', cwd: '/p', options } }));
  await fx.flush();
  const outer = ((lines.find(m => m.id === 2)!.result) as { providerThreadId: string }).providerThreadId;
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'turn/start', params: { threadId: 'thr_1', providerThreadId: outer, clientRequestId: 'creq_x', input: [{ type: 'text', text: 'Please continue.' }], options } }));
  await fx.flush();
  const text = (codex.lines.find(l => l.method === 'turn/start') as { params: { input: { text: string }[] } }).params.input[0]!.text;
  assert.ok(text.startsWith(NO_CONTEXT_BLOCK));
  assert.doesNotMatch(text, /bb thread messages/u);
  await bridge.close();
});

test('живой формат событий BB (S3 0.2.7): исходная просьба по retryOfRequestId; без id — последнее сообщение; без просьбы — «спроси», не пусто', async () => {
  const { readFileSync } = await import('node:fs');
  const { buildHandoff, NO_CONTEXT_BLOCK } = await import('./handoff.ts');
  const live = JSON.parse(readFileSync(new URL('./fixtures/live-retry-events.json', import.meta.url), 'utf8')) as ThreadEventRow[];
  const ORIGINAL = /Приёмка каскада S3\. Выполни одну команду/u;
  const base = { threadId: 'thr_sample', afterSeq: 0, mode: 'snapshot' as const, from: 'Claude', to: 'Codex' };
  // Путь моста: id автоповтора и «Please continue.».
  const viaRetry = buildHandoff(live, { ...base, currentRequestId: 'creq_k39ujuhtmz', currentText: 'Please continue.' });
  assert.match(viaRetry.text, /<current-request seq="1">[\s\S]*автоматический повтор/u);
  assert.match(viaRetry.text, ORIGINAL);
  // Без id и текста — последнее сообщение пользователя.
  const noId = buildHandoff(live, { ...base, currentRequestId: null });
  assert.match(noId.text, /<current-request seq="1">/u);
  assert.match(noId.text, ORIGINAL);
  // id исходного запроса, без текста — сводка не пустая, просьба в блоке.
  const origin = buildHandoff(live, { ...base, currentRequestId: 'creq_x7ev6fqqtd' });
  assert.notEqual(origin.text, '');
  assert.match(origin.text, ORIGINAL);
  // Просьбы нет вовсе — блок «спроси».
  const none = buildHandoff([], { ...base, currentRequestId: null });
  assert.equal(none.text, NO_CONTEXT_BLOCK);
});

test('S5 сквозь сокет ленты: возврат Codex → Claude — строка «Лимит сброшен → Mac · Claude ← Codex» от запускателя выходит в ленту', async t => {
  const { createServer, createConnection } = await import('node:net');
  const probe = join(realpathSync(mkdtempSync(join(tmpdir(), 'cxp-'))), 's.sock');
  const canListen = await new Promise<boolean>(resolve => { const s = createServer(); s.on('error', () => resolve(false)); s.listen(probe, () => s.close(() => resolve(true))); });
  if (!canListen) { t.skip('unix-сокеты недоступны в этой среде'); return; }
  const saved: NativeSessions = { outerId: 'claude-s0', active: 'codex', sessions: { 'claude-code': { nativeId: 'claude-s0', coveredSeq: 12 }, codex: { nativeId: 'codex-s9', coveredSeq: 12 } } };
  const fx = switchFixture({
    nativeSessions: input => ({ sessions: input.sessions ?? saved }),
    peekProvider: () => ({ providerId: 'claude-code', modelId: null, stage: null }),
    handoffBrief: () => ({ text: 'DELTA', throughSeq: 14 }),
  });
  const { bridge, out, options } = fx;
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'cxd-')));
  const before = { claude: process.env.BB_CLAUDE_CODE_EXECUTABLE, codex: process.env.BB_CODEX_BRIDGE_APP_SERVER_COMMAND };
  bridge.start!({ pluginId: 'agentcli-subscriptions-cascade', dataDir, tempDir: dataDir });
  const { readFileSync } = await import('node:fs');
  const socket = readFileSync(process.env.BB_CLAUDE_CODE_EXECUTABLE!, 'utf8').match(/CASCADE_FEED_SOCKET=\$\{CASCADE_FEED_SOCKET:-'([^']+)'\}/u)?.[1];
  const send = (notes: unknown[]) => new Promise<void>(resolve => {
    const c = createConnection(socket!);
    c.on('connect', () => c.end(`${JSON.stringify({ threadId: 'thr_1', notes })}\n`, () => resolve()));
  });
  const rows = () => out.filter(m => m.method === 'thread/delta').flatMap(m => (m.params as { deltas: { kind: string; providerTurnId?: string; item?: { payload?: { type?: string; reason?: string } } }[] }).deltas);
  try {
    assert.ok(socket);
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'thread/resume', params: { threadId: 'thr_1', providerThreadId: 'claude-s0', cwd: '/p', options } }));
    await fx.flush();
    // Ход Codex: ID хода Codex запомнен мостом.
    fx.codex.handle({ method: 'turn/start', id: 'x', params: { threadId: 'thr_1', providerThreadId: 'codex-s9', clientRequestId: 'creq_c' } });
    await fx.flush();
    // Ход 93: лимит Claude сброшен — мост переключает на Claude (resume), запускатель Claude шлёт строку возврата.
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'turn/start', params: { threadId: 'thr_1', providerThreadId: 'claude-s0', clientRequestId: 'creq_93', input: [{ type: 'text', text: 'что в файлах?' }], options } }));
    await fx.flush();
    const back = { kind: 'switch', reason: 'return', from: { machine: 'Mac', provider: 'Codex', account: 'Codex' }, to: { machine: 'Mac', provider: 'Claude', account: 'vclaude' }, resetAt: null, stepId: 'host_mac:claude-code:*' };
    await send([back, { kind: 'state', phase: 'running', stage: back.to, stepId: back.stepId }]);
    let row: ReturnType<typeof rows>[number] | undefined;
    for (let i = 0; i < 50 && !row; i += 1) { await fx.flush(); row = rows().find(d => d.kind === 'item.open' && d.item?.payload?.type === 'switch' && d.item.payload.reason === 'return'); }
    assert.ok(row, 'строка возврата в ленте');
    assert.notEqual(row!.providerTurnId, 'codex-t', 'строка не привязана к ходу Codex');
    const label = JSON.stringify(row);
    assert.match(label, /Лимит сброшен → Mac · Claude ← Codex/u);
  } finally {
    await bridge.close();
    if (before.claude === undefined) delete process.env.BB_CLAUDE_CODE_EXECUTABLE; else process.env.BB_CLAUDE_CODE_EXECUTABLE = before.claude;
    if (before.codex === undefined) delete process.env.BB_CODEX_BRIDGE_APP_SERVER_COMMAND; else process.env.BB_CODEX_BRIDGE_APP_SERVER_COMMAND = before.codex;
  }
});

test('0.4.6 Д1: resume треда на Codex, ход которого возьмёт Claude, — без app-server; ход остался на Codex — сессия восстанавливается перед ходом', async () => {
  const saved: NativeSessions = { outerId: 'claude-s0', active: 'codex', sessions: { 'claude-code': { nativeId: 'claude-s0', coveredSeq: 12 }, codex: { nativeId: 'codex-s9', coveredSeq: 12 } } };
  let peek: 'claude-code' | 'codex' = 'claude-code';
  const fx = switchFixture({
    nativeSessions: input => ({ sessions: input.sessions ?? saved }),
    peekProvider: () => ({ providerId: peek, modelId: peek === 'codex' ? 'gpt-6.2-sol' : null, stage: null }),
    handoffBrief: () => ({ text: 'DELTA', throughSeq: 14 }),
  });
  const { bridge, out, codex, options } = fx;
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'thread/resume', params: { threadId: 'thr_1', providerThreadId: 'claude-s0', cwd: '/p', options: { ...options, model: 'auto' } } }));
  await fx.flush();
  assert.equal(codex.lines.length, 0, 'мост Codex не трогали');
  assert.deepEqual((out.find(m => m.id === 2) as { result?: unknown }).result, { providerThreadId: 'claude-s0', sessionRestorable: true });
  // Пока ход ждал, Claude снова исчерпан — ход остаётся на Codex: сначала resume прежней сессии, потом ход.
  peek = 'codex';
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'turn/start', params: { threadId: 'thr_1', providerThreadId: 'claude-s0', clientRequestId: 'creq_5', input: [{ type: 'text', text: 'дальше' }], options: { ...options, model: 'auto' } } }));
  await fx.flush();
  const methods = codex.lines.map(l => l.method);
  assert.deepEqual(methods.filter(m => m !== 'initialize'), ['thread/resume', 'turn/start']);
  const resume = codex.lines.find(l => l.method === 'thread/resume') as { params: { providerThreadId: string; options: { model?: string } } };
  assert.equal(resume.params.providerThreadId, 'codex-s9');
  assert.equal(resume.params.options.model, 'gpt-6.2-sol', 'Д4: модель ступени, не профиль каскада');
  const turn = codex.lines.find(l => l.method === 'turn/start') as { params: { providerThreadId: string } };
  assert.equal(turn.params.providerThreadId, 'codex-s9');
});

test('0.4.6 Д4: thread/resume и thread/start в мост Codex — без «auto» в model (Codex не знает профиль каскада)', async () => {
  const saved: NativeSessions = { outerId: 'codex-s1', active: 'codex', sessions: { codex: { nativeId: 'codex-s1', coveredSeq: 3 } } };
  const fx = switchFixture({
    nativeSessions: input => ({ sessions: input.sessions ?? saved }),
    peekProvider: () => ({ providerId: 'codex', modelId: null, stage: null }),
  });
  const { bridge, codex, options } = fx;
  const codexOptions = { ...options, model: 'auto', providerOptions: { cascade: { ...options.providerOptions.cascade, provider: 'codex' } } };
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'thread/resume', params: { threadId: 'thr_1', providerThreadId: 'codex-s1', cwd: '/p', options: codexOptions } }));
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'thread/start', params: { threadId: 'thr_2', cwd: '/p', options: codexOptions } }));
  await fx.flush();
  const opened = codex.lines.filter(l => l.method === 'thread/resume' || l.method === 'thread/start') as { method: string; params: { options: { model?: string } } }[];
  assert.equal(opened.length, 2);
  for (const l of opened) assert.equal(l.params.options.model, undefined, `${l.method}: модели профиля нет`);
});

test('0.6.15: картинки недоставленных сообщений копируются с сервера в папку треда до хода', async t => {
  const calls: unknown[][] = [];
  const { send, delivered } = await deliveryFixture(t, async (...args) => { calls.push(args); return { delivered: [...args[3]], missing: [] }; });
  await send('refused', [...userText('Смотри'), { type: 'localImage', path: 'image-1796637402337-voksxv.png' }, { type: 'localImage', path: '/abs/Attachments/other.png' }], { refuse: true });
  await send('retry', retryInput, { retryOf: 'refused' });
  assert.match(delivered[0]!, /Смотри/u);
  assert.deepEqual(calls, [['thr_1', 'proj_1', TRU, ['image-1796637402337-voksxv.png']]], 'только имя без папки, на машину треда');
});

test('0.6.17: картинка из сообщения во время хода — на машину ступени до передачи агенту', async () => {
  const calls: unknown[][] = [];
  const f = fixture({
    deliver: async (...args) => { calls.push(['deliver', ...args]); return { delivered: [...args[3]], missing: [] }; },
    copy: async (...args) => { calls.push(['copy', ...args]); return null as never; },
  });
  f.store.set('thr_1', {
    engine: { threadId: 'thr_1', projectId: 'proj_1', turnId: '', isSubthread: false, homeHostId: TRU, currentStepId: UA_CODEX, switchedAt: null, waitingSince: null, consents: [], skippedStepIds: [] },
    profileId: 'auto', lastRun: { stepId: UA_CODEX, hostId: 'host_ua', providerId: 'codex', modelId: null, at: NOW - 60_000 }, pendingFlushHostId: null,
  });
  const input = [{ type: 'text', text: 'Какого цвета?' }, { type: 'localImage', path: '/home/bb/x/thread-storage/thr_1/Attachments/image-1-a.png' }];
  await f.routes.stageTurnInput({ threadId: 'thr_1', requestId: 'steer-1', input, steer: true });
  assert.deepEqual(calls, [['deliver', 'thr_1', 'proj_1', TRU, ['image-1-a.png']], ['copy', 'thr_1', TRU, 'host_ua']]);
  calls.length = 0;
  // Сообщение без вложений и обычный ход (вложения переносит routeTurn) — без копирования.
  await f.routes.stageTurnInput({ threadId: 'thr_1', requestId: 'steer-2', input: [{ type: 'text', text: 'ещё' }], steer: true });
  await f.routes.stageTurnInput({ threadId: 'thr_1', requestId: 'start-3', input });
  assert.deepEqual(calls, []);
});

test('0.6.17: имена вложений во вводе и строка о папке проекта на ступени', () => {
  assert.deepEqual(steerAttachmentNames([
    { type: 'localImage', path: '/t/Attachments/a.png' }, { type: 'localImage', path: 'b.png' }, { type: 'localImage', path: '/etc/passwd' },
    { type: 'text', text: '[Attached file: /t/Attachments/c.pdf]' }, { type: 'localImage', path: '/t/Attachments/../x.png' },
  ]), ['a.png', 'b.png', 'c.pdf']);
  const line = whereFolderLine('UA', '/opt/bbfs/p', ['/srv/projects/p', '/opt/bbfs/p']);
  assert.match(line, /`\/opt\/bbfs\/p`/u);
  assert.match(line, /`\/srv\/projects\/p` — с машины треда/u);
  assert.ok(`[${line}]`.length <= 600);
  assert.doesNotMatch(whereFolderLine('UA', '/opt/bbfs/p', ['/opt/bbfs/p']), /машины треда/u);
});

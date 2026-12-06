import type { TurnPlan } from '../timeline/contract.ts';
// События хода (RouteNote от сервера) → строки ленты timeline/ в форме thread/delta.
// Один RouteTimeline на тред: строка перехода открывается на switch и
// закрывается, когда начался ход (run) или случился сбой (problem).
//
// Карточка подтверждения (confirm): timeline.requestConfirmation с транспортом
// моста (bridgeAskPort → `interaction/request`). Одна карточка на тред: новая
// снимает старую. Ответ, относящийся к другой карточке, — спросить заново.
import type { BridgeAnswer, ChoiceAnswer } from '../launcher/confirm.ts';
import {
  bridgeAskPort, createRouteTimeline, type ConfirmationDecision, type RouteDelta, type RouteTimeline, type RunHandle, type SwitchHandle, type WaitHandle,
} from '../timeline/emitter.ts';
import type { ChoosePrompt, ConfirmPrompt, RouteNote } from './route-contract.ts';
import type { FeedRenderer, InteractionSend } from './wrapper.ts';
import { prepMessage } from './prep-progress.ts';

interface ThreadFeed {
  timeline: RouteTimeline;
  buffer: RouteDelta[];
  turnId: string | undefined;
  openSwitch: SwitchHandle | null;
  /** Строку перехода открыла подготовка (prep): итоговые switch/sync её не дублируют. */
  prepStepId: string | null;
  run: RunHandle | null;
  plan?: TurnPlan;
  wait: WaitHandle | null;
  /** Транспорт карточки текущего запроса. */
  send: InteractionSend | null;
}

/** Решение карточки → ответ запускателю. */
export function answerOf(decision: ConfirmationDecision): BridgeAnswer | 'retry' {
  switch (decision.action) {
    case 'go': return { action: 'go', scope: decision.scope };
    case 'skip': case 'wait': case 'cancel': case 'refresh': return { action: decision.action };
    case 'invalid': return 'retry';
    case 'dismissed': return decision.reason === 'unavailable' ? { action: 'unavailable', reason: 'BB не показал карточку' } : { action: 'dismissed' };
    case 'superseded': return { action: 'dismissed' };
  }
}

export function createTimelineFeed(options: { warn?(message: string): void; now?(): number } = {}): FeedRenderer {
  const threads = new Map<string, ThreadFeed>();
  function feedOf(threadId: string): ThreadFeed {
    let feed = threads.get(threadId);
    if (!feed) {
      const state: ThreadFeed = { timeline: null as unknown as RouteTimeline, buffer: [], turnId: undefined, openSwitch: null, prepStepId: null, run: null, wait: null, send: null };
      state.timeline = createRouteTimeline({
        sink: delta => { state.buffer.push(delta); },
        ask: bridgeAskPort((payload, signal) => state.send ? state.send(payload, signal) : Promise.reject(new Error('нет канала карточки'))),
        turnId: () => state.turnId,
        warn: options.warn,
        now: options.now,
      });
      feed = state;
      threads.set(threadId, feed);
    }
    return feed;
  }
  return {
    render(threadId, notes, providerTurnId) {
      const feed = feedOf(threadId);
      feed.turnId = providerTurnId;
      feed.buffer = [];
      for (const note of notes) apply(feed, note);
      return feed.buffer;
    },
    warn(threadId, notes) {
      // 0.6.9: строки вне хода ждут следующего хода — предупреждение видно в метке ступени сразу.
      const feed = feedOf(threadId);
      feed.buffer = [];
      for (const note of notes) {
        const message = labelWarning(note);
        if (message) feed.timeline.setProblem(message);
      }
      return feed.buffer;
    },
    endTurn(threadId, providerTurnId) {
      // 0.4.15: строка, открытая в ходе, закрывается в нём же — следующий ход откроет новую.
      // 0.6.9: закрываются все открытые строки — после конца хода демон BB закрытие теряет.
      const feed = threads.get(threadId);
      if (!feed) return [];
      if (providerTurnId !== undefined) feed.turnId = providerTurnId;
      feed.buffer = [];
      feed.wait?.resolve('ход завершён');
      feed.wait = null;
      if (feed.openSwitch) {
        feed.openSwitch.fail('ход завершён до запуска на ступени');
        feed.openSwitch = null;
        feed.prepStepId = null;
      }
      feed.timeline.closeOpen('ход завершён');
      return feed.buffer;
    },
    async confirm(threadId, prompt: ConfirmPrompt, send, providerTurnId, signal) {
      const feed = feedOf(threadId);
      feed.turnId = providerTurnId;
      feed.send = send;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const decision = await feed.timeline.requestConfirmation({
          stepId: prompt.stepId, continuing: prompt.continuing, returning: prompt.returning,
          from: prompt.from, to: prompt.to, reason: prompt.reason, handoff: prompt.handoff,
          threadUntil: prompt.threadUntil, allowForever: prompt.allowForever, defaultScope: 'turn',
        }, { signal });
        const answer = answerOf(decision);
        if (answer !== 'retry') return answer;
        options.warn?.(`карточка ${threadId}: ${decision.action === 'invalid' ? decision.reason : ''} — спрашиваю заново`);
      }
      return { action: 'unavailable', reason: 'ответ карточки не разобран' };
    },
    async choose(threadId, prompt: ChoosePrompt, send, providerTurnId, signal) {
      const feed = feedOf(threadId);
      feed.turnId = providerTurnId;
      feed.send = send;
      const ids = ['profile-1', 'profile-2', 'profile-3'] as const;
      const candidates = prompt.candidates.slice(0, ids.length);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const decision = await feed.timeline.requestDecision({
          title: prompt.title, message: prompt.message,
          actions: candidates.map((c, i) => ({ id: ids[i]!, label: c.name.length > 40 ? `${c.name.slice(0, 39)}…` : c.name })),
        }, { signal });
        const answer = choiceOf(decision.action, candidates, decision.action === 'dismissed' ? decision.reason : null);
        if (answer !== 'retry') return answer;
        options.warn?.(`карточка выбора профиля ${threadId}: ${decision.action === 'invalid' ? decision.reason : ''} — спрашиваю заново`);
      }
      return { action: 'unavailable', reason: 'ответ карточки не разобран' };
    },
  };
}

/**
 * 0.6.9: предупреждение для метки ступени — сбой (problem) и уведомления синхронизации
 * («Синхронизация: Отложено файлов…»). Прочие notice (переход, профиль) — только строкой ленты.
 */
export function labelWarning(note: RouteNote): string | null {
  if (note.kind === 'problem') return note.message;
  if (note.kind === 'notice' && note.message.startsWith('Синхронизация:')) return note.message;
  return null;
}

/** 0.6.0: решение карточки выбора профиля → ответ исполнителю. */
export function choiceOf(action: string, candidates: readonly { id: string }[], dismissedReason: string | null): ChoiceAnswer | 'retry' {
  const match = /^profile-([1-3])$/u.exec(action);
  if (match) { const c = candidates[Number(match[1]) - 1]; return c ? { action: 'pick', profileId: c.id } : 'retry'; }
  if (action === 'invalid') return 'retry';
  if (action === 'dismissed' && dismissedReason === 'unavailable') return { action: 'unavailable', reason: 'BB не показал карточку' };
  return { action: 'dismissed' };
}

function apply(feed: ThreadFeed, note: RouteNote): void {
  const tl = feed.timeline;
  switch (note.kind) {
    case 'prep': {
      // Подготовка идёт: одна строка перехода на весь путь, обновляется на месте.
      if (!feed.openSwitch || feed.prepStepId !== note.stepId) {
        feed.openSwitch?.fail('переход заменён новым');
        feed.openSwitch = tl.emitSwitch({ reason: note.reason, from: note.from, to: note.to, stepId: note.stepId, window: note.window, resetAt: note.resetAt, plan: note.plan });
        feed.prepStepId = note.stepId;
      }
      const steps = note.steps.map(s => ({ label: s.label, ms: s.ms, state: s.state }));
      const sync = note.sync?.files !== undefined ? { files: note.sync.files, ...(note.sync.done !== undefined ? { done: note.sync.done } : {}), ...(note.sync.bytes !== undefined ? { bytes: note.sync.bytes } : {}) } : undefined;
      feed.openSwitch.report({ steps, ...(sync ? { sync } : {}), message: `⟳ ${prepMessage(note)}`, reconnect: note.reconnect ?? null });
      return;
    }
    case 'switch': {
      const route = { reason: note.reason, window: note.window, from: note.from, to: note.to,
        resetAt: note.resetAt ?? null, stepId: note.stepId, plan: note.plan, ...(note.timeZone ? { timeZone: note.timeZone } : {}) };
      if (feed.openSwitch && feed.prepStepId === note.stepId) {
        feed.openSwitch.setRoute(route);
        return;
      }
      feed.openSwitch?.done();
      feed.prepStepId = null;
      feed.openSwitch = tl.emitSwitch(route);
      return;
    }
    case 'sync':
      // Шаги уже показала подготовка; итог flush добавляем, только если строка не её.
      if (feed.openSwitch && feed.prepStepId !== null && note.ok) return;
      tl.emitFlush({ from: note.from, to: note.to, ms: note.ms, verify: note.ok ? 'ok' : 'mismatch', ...(note.ok || !note.detail ? {} : { mismatches: [note.detail] }) });
      return;
    case 'attachments': {
      if (feed.openSwitch) feed.openSwitch.step(note.label, note.ms);
      else {
        const row = tl.emitSwitch({ reason: 'start', from: null, to: note.stage, stepId: note.stepId, plan: note.plan ?? feed.plan });
        row.step(note.label, note.ms);
        row.done();
      }
      return;
    }
    case 'run':
      tl.setProblem(null);
      feed.wait?.resolve('ход начался');
      feed.wait = null;
      feed.openSwitch?.done(note.plan ? { plan: note.plan } : undefined);
      feed.openSwitch = null;
      feed.prepStepId = null;
      feed.run?.end();
      feed.plan = note.plan;
      feed.run = tl.emitRun(note.stage, { stepId: note.stepId, plan: note.plan });
      return;
    case 'wait':
      feed.wait?.resolve();
      feed.wait = tl.emitWaiting({ cause: note.cause, until: note.until ?? null, note: note.note, stepId: note.stepId });
      return;
    case 'notice':
      // Строку перехода не закрываем: ход идёт, это только предупреждение.
      if (labelWarning(note)) tl.setProblem(note.message);
      tl.emitFailure({ message: note.message, ...(note.stepId ? { stepId: note.stepId } : {}) });
      return;
    case 'problem':
      tl.setProblem(note.message);
      if (feed.openSwitch) {
        // Строка перехода закрывается сбоем; причина с действиями — одной строкой ниже.
        feed.openSwitch.fail(note.note ? 'подготовка прервана — причина ниже' : note.message);
        feed.openSwitch = null;
        feed.prepStepId = null;
        if (!note.note) return;
      }
      tl.emitFailure({ message: note.message, stage: note.stage, stepId: note.stepId, ...(note.note ? { note: note.note } : {}) });
      return;
    case 'state':
      if (note.phase === 'idle') { feed.run?.end(); feed.run = null; }
      tl.setRouteState(note.phase, note.stage, { ...(note.stepId ? { stepId: note.stepId } : {}), ...(note.profileId ? { profileId: note.profileId } : {}) });
      return;
  }
}

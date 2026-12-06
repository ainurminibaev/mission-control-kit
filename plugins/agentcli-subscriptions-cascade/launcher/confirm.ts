// Карточка подтверждения в ходе. Сервер на решение движка `confirm` отвечает
// routeTurn → { action: 'confirm', prompt }. Запускатель (он внутри хода
// штатного моста) просит мост каскада показать карточку (`interaction/request`
// через timeline/ requestConfirmation), ждёт ответа сколько нужно, передаёт
// ответ серверу (answerConfirmation) и выбирает ступень заново:
//   «Перейти» — согласие со сроком (ход / тред до сброса / всегда) → ход идёт;
//   «Пропустить ступень» — следующая ступень этого же хода;
//   «Ждать прежнюю» — ход не идёт, ожидание сброса;
//   «Отменить ход», закрытая карточка — ход не идёт.
// Все карточки одного хода — с одним turnKey: разовое согласие и пропуски
// действуют на повторные routeTurn этого хода и не переходят на следующий.
import type { AnswerConfirmationOutput, ChoosePrompt, ConfirmPrompt, RouteNote, RouteTurnOutput, RoutedTurn } from '../bridge/route-contract.ts';

/** Ответ моста на карточку. unavailable — карточку показать нельзя (нет моста или потока). */
export type BridgeAnswer =
  | { action: 'go'; scope: 'turn' | 'thread' | 'forever' }
  | { action: 'skip' | 'wait' | 'cancel' | 'refresh' | 'dismissed' }
  | { action: 'unavailable'; reason: string };

/** 0.6.0: ответ карточки выбора профиля. */
export type ChoiceAnswer = { action: 'pick'; profileId: string } | { action: 'dismissed' } | { action: 'unavailable'; reason: string };

export interface ConfirmPorts {
  routeTurn(turnKey: string, refreshQuota: boolean): Promise<RouteTurnOutput>;
  ask(prompt: ConfirmPrompt, turnKey: string): Promise<BridgeAnswer>;
  answer(input: { stepId: string; turnKey: string; action: 'go' | 'skip' | 'wait' | 'cancel' | 'refresh' | 'dismissed'; scope: 'turn' | 'thread' | 'forever' | null; threadUntil: number | null }): Promise<AnswerConfirmationOutput>;
  feed(notes: readonly RouteNote[]): Promise<void>;
  log(line: string): void;
  /** 0.6.0: карточка выбора профиля (неизвестный ID). Нет порта — карточку показать нельзя. */
  choose?(prompt: ChoosePrompt, turnKey: string): Promise<ChoiceAnswer>;
  /** 0.6.0: ответ карточки серверу (chooseProfile); profileId null — запасной подбор. */
  chooseProfile?(input: { requested: string; profileId: string | null }): Promise<{ ok: boolean; notes: RouteNote[] }>;
}

/** 0.6.0: карточку выбора закрыли без выбора — ход закрывается ответом, тред ждёт. */
export function choiceDismissedText(requested: string): string {
  return `Профиль «${requested}» не найден — ход не запущен. Выберите профиль каскада в выборе модели и повторите сообщение.`;
}

/** Не больше карточек за ход: «Пропустить» по всем ступеням не зацикливается. */
export const MAX_CARDS_PER_TURN = 8;

export async function resolveRoute(ports: ConfirmPorts, turnKey: string): Promise<RoutedTurn> {
  let refreshQuota = false;
  for (let card = 0; card < MAX_CARDS_PER_TURN; card += 1) {
    const route = await ports.routeTurn(turnKey, refreshQuota);
    if (route.action === 'choose') {
      // 0.6.0: модель треда — неизвестный профиль. Ход ждёт выбора владельца; карточку
      // показать нельзя — запасной подбор сервера (строка в ленте), а не отказ.
      await ports.feed(route.notes);
      const prompt = route.prompt;
      ports.log(`choose profile for ${prompt.requested} turn=${turnKey}`);
      const answer: ChoiceAnswer = ports.choose && ports.chooseProfile
        ? await ports.choose(prompt, turnKey).catch(error => ({ action: 'unavailable' as const, reason: String(error) }))
        : { action: 'unavailable', reason: 'исполнитель без карточек' };
      ports.log(`choose answer ${answer.action}${answer.action === 'pick' ? ` ${answer.profileId}` : ''}`);
      if (answer.action === 'dismissed') {
        const message = choiceDismissedText(prompt.requested);
        return { action: 'refuse', retryable: false, retryAs: 'answer', message, notes: [] };
      }
      const chosen = answer.action === 'pick' ? answer.profileId : null;
      const out = ports.chooseProfile ? await ports.chooseProfile({ requested: prompt.requested, profileId: chosen }) : { ok: false, notes: [] };
      if (!out.ok) {
        const message = `Профиль «${prompt.requested}» не найден, выбор не сохранён — ход не запущен. Выберите профиль каскада в выборе модели.`;
        return { action: 'refuse', retryable: false, retryAs: 'answer', message, notes: [] };
      }
      await ports.feed(out.notes);
      continue;
    }
    if (route.action !== 'confirm') return route;
    await ports.feed(route.notes);
    const prompt = route.prompt;
    ports.log(`confirm ${prompt.stepId} turn=${turnKey}`);
    const answer = await ports.ask(prompt, turnKey);
    ports.log(`confirm answer ${answer.action}${answer.action === 'go' ? `/${answer.scope}` : ''}`);
    if (answer.action === 'unavailable') {
      const message = `Переход на ${prompt.to.machine}${prompt.to.provider ? ` · ${prompt.to.provider}` : ''} требует подтверждения, но карточку показать не удалось (${answer.reason}).`;
      return { action: 'refuse', retryable: false, message, notes: [{ kind: 'problem', message: message.slice(0, 300), stage: prompt.to, stepId: prompt.stepId }] };
    }
    const out = await ports.answer({
      stepId: prompt.stepId, turnKey, action: answer.action,
      scope: answer.action === 'go' ? answer.scope : null, threadUntil: prompt.threadUntil,
    });
    if (out.next === 'refuse') return { action: 'refuse', retryable: out.retryable, ...(out.retryAs ? { retryAs: out.retryAs } : {}), message: out.message, notes: out.notes };
    refreshQuota = out.next === 'refresh';
    await ports.feed(out.notes);
  }
  const message = 'Слишком много карточек подтверждения в одном ходе — ход не начат.';
  return { action: 'refuse', retryable: false, message, notes: [{ kind: 'problem', message }] };
}

/** Разбор ответа моста из сокета (терпимо: неизвестное — unavailable). */
export function parseBridgeAnswer(value: unknown): BridgeAnswer {
  const v = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
  if (v.action === 'go' && (v.scope === 'turn' || v.scope === 'thread' || v.scope === 'forever')) return { action: 'go', scope: v.scope };
  if (v.action === 'skip' || v.action === 'wait' || v.action === 'cancel' || v.action === 'refresh' || v.action === 'dismissed') return { action: v.action };
  return { action: 'unavailable', reason: typeof v.reason === 'string' ? v.reason.slice(0, 200) : 'ответ моста не разобран' };
}

/** 0.6.0: разбор ответа карточки выбора профиля (терпимо: неизвестное — unavailable). */
export function parseChoiceAnswer(value: unknown): ChoiceAnswer {
  const v = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
  if (v.action === 'pick' && typeof v.profileId === 'string' && v.profileId) return { action: 'pick', profileId: v.profileId.slice(0, 160) };
  if (v.action === 'dismissed') return { action: 'dismissed' };
  return { action: 'unavailable', reason: typeof v.reason === 'string' ? v.reason.slice(0, 200) : 'ответ моста не разобран' };
}

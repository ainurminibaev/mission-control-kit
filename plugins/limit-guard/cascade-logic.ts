import { isCascadeProvider, type CascadePassport } from './cascade-passport.ts';
import type { Assessment } from './logic.ts';

/** Чьи лимиты считать для треда: провайдер и машина. */
export interface Runtime {
  providerId: string;
  hostId: string;
  /** Тред каскада: лимиты — текущей ступени, в «финиш» не уводим. */
  cascade: boolean;
  /** Ступень через API-шлюз: квоты подписки у неё нет, остаток считает каскад. */
  gateway: boolean;
}

/**
 * Обычный тред — его провайдер и машина окружения, как раньше. Тред каскада —
 * текущая ступень из паспорта; паспорта нет (каскад не установлен или не
 * ответил) — `null`, как у любого провайдера без лимитов подписки.
 */
export function runtimeOf(row: { providerId: string; environmentHostId: string | null }, passport: CascadePassport | null, supported: ReadonlySet<string>): Runtime | null {
  if (!isCascadeProvider(row.providerId)) {
    return supported.has(row.providerId) && row.environmentHostId
      ? { providerId: row.providerId, hostId: row.environmentHostId, cascade: false, gateway: false } : null;
  }
  const step = passport?.step;
  if (!step || !supported.has(step.providerId)) return null;
  return { providerId: step.providerId, hostId: step.hostId, cascade: true, gateway: step.kind !== 'subscription' };
}

export const CASCADE_NOTE = 'тред каскада: ступень используется до конца остатка, на исходе каскад сам перейдёт на следующую, поэтому режимы экономии и финиша не включаются';

/**
 * 0.10.1: каскад переключает ступень сам (между ходами, а при лимите посреди хода —
 * повтором на следующей), поэтому треду каскада ни «финиш», ни «экономный» не нужны:
 * агент работает обычно, пока у подписок есть остаток. Проценты ступени остаются видны.
 */
export function forCascade(a: Assessment, cascade: boolean): Assessment {
  if (!cascade || (a.mode !== 'finish' && a.mode !== 'economy')) return a;
  return { ...a, mode: 'normal', reason: a.reason ? `${a.reason}; ${CASCADE_NOTE}` : CASCADE_NOTE };
}

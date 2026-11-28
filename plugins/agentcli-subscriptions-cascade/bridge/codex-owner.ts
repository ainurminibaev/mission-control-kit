// 0.4.6 (Д2, Д7, Д14): чей это app-server Codex — по процессу, а не «последний тред».
//
// Штатный мост Codex поднимает app-server на каждый тред BB (и служебный — без
// треда), но BB_THREAD_ID ему не передаёт: окружение процесса — копия
// process.env моста на момент запуска, уже после нескольких await. До 0.4.6 мост
// каскада отвечал запускателю тредом, «последним отданным мосту Codex», — при
// одновременном старте двух тредов app-server получал чужой тред (чужой профиль,
// лимиты, блокировку писателя, уборку реплики).
//
// Сразу после spawn штатный мост синхронно сообщает процесс и его тред
// общему регистратору мостов BB:
//   globalThis[Symbol.for('bb.providerBridgeRecorder')].recorder.recordChildIo(child, { threadId })
// (служебный app-server — threadId: null). Мост каскада оборачивает регистратор
// (прежний, если он есть, работает как раньше) и запоминает pid → тред.
// Запускатель спрашивает по своему pid (и pid родителя, если между ними shell).
//
// Совместимость: регистратора нет или BB перестал его вызывать — запасной путь
// «единственный тред, недавно отданный мосту Codex»; несколько — отказ, а не угадывание.

export const RECORDER_SLOT = Symbol.for('bb.providerBridgeRecorder');
const CASCADE_MARK = Symbol.for('agentcli-subscriptions-cascade.childRecorder');

type Json = Record<PropertyKey, unknown>;
type Fn = (...args: unknown[]) => unknown;

export interface ChildLike { pid?: number | undefined }

/** Обёртка регистратора: колбэк на каждый процесс; прежний регистратор вызывается как раньше. */
export function installChildRecorder(onChild: (child: ChildLike, threadId: string | null) => void, holder: Json = globalThis as unknown as Json): boolean {
  let slot = holder[RECORDER_SLOT] as Json | undefined;
  if (slot === undefined) {
    slot = { recorder: null, resolved: false };
    holder[RECORDER_SLOT] = slot;
  }
  if (slot === null || typeof slot !== 'object') return false;
  const existing = slot[CASCADE_MARK] as { setCallback(cb: typeof onChild): void } | undefined;
  if (existing) { existing.setCallback(onChild); return true; }
  let callback = onChild;
  let original: Json | null = (slot.recorder && typeof slot.recorder === 'object') ? slot.recorder as Json : null;
  const forward = (name: string) => (...args: unknown[]) => {
    const fn = original?.[name];
    return typeof fn === 'function' ? (fn as Fn).apply(original, args) : undefined;
  };
  const wrapper: Json = {
    record: forward('record'),
    recordRuntimeLine: forward('recordRuntimeLine'),
    recordChildIo: (child: unknown, meta: unknown) => {
      try {
        const threadId = meta && typeof meta === 'object' ? (meta as Json).threadId : undefined;
        callback((child ?? {}) as ChildLike, typeof threadId === 'string' && threadId ? threadId : null);
      } catch { /* запись процесса не должна ломать запуск */ }
      return forward('recordChildIo')(child, meta);
    },
    close: forward('close'),
  };
  try {
    Object.defineProperty(slot, 'recorder', {
      configurable: true,
      enumerable: true,
      get: () => wrapper,
      // Штатный getBridgeRecorder создаёт свой регистратор (BB_PROVIDER_BRIDGE_RECORD_DIR) — он работает через обёртку.
      set: (value: unknown) => { if (value !== wrapper) original = value && typeof value === 'object' ? value as Json : null; },
    });
    slot[CASCADE_MARK] = { setCallback: (cb: typeof onChild) => { callback = cb; } };
    return true;
  } catch {
    return false;
  }
}

export interface OwnerQuery { pid?: number | null; ppid?: number | null }
export type OwnerAnswer = { threadId: string } | { maintenance: true } | { error: string };

/** Таблица процессов app-server моста и тредов, недавно отданных мосту Codex. */
export class CodexOwners {
  private readonly byPid = new Map<number, { threadId: string | null; at: number }>();
  private readonly recent = new Map<string, number>();
  private seen = false;

  private readonly now: () => number;
  private readonly fallbackWindowMs: number;

  constructor(now: () => number = Date.now, fallbackWindowMs = 2 * 60_000) {
    this.now = now;
    this.fallbackWindowMs = fallbackWindowMs;
  }

  /** Процесс запущен штатным мостом (регистратор). */
  child(pid: number | undefined, threadId: string | null): void {
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return;
    this.seen = true;
    this.byPid.set(pid, { threadId, at: this.now() });
    if (this.byPid.size > 500) {
      const cutoff = this.now() - 24 * 3_600_000;
      for (const [key, value] of this.byPid) if (value.at < cutoff || this.byPid.size > 500) this.byPid.delete(key);
    }
  }

  /** Команда треда ушла мосту Codex (может поднять app-server) — только для запасного пути. */
  noteThread(threadId: string): void {
    this.recent.set(threadId, this.now());
  }

  /** Регистратор хоть раз сообщил процесс: значит, он работает и незнакомый pid — не наш процесс. */
  get recorderActive(): boolean { return this.seen; }

  resolve(query: OwnerQuery): OwnerAnswer {
    for (const pid of [query.pid, query.ppid]) {
      if (typeof pid !== 'number') continue;
      const hit = this.byPid.get(pid);
      if (hit) return hit.threadId ? { threadId: hit.threadId } : { maintenance: true };
    }
    if (this.seen) return { error: 'процесс app-server не записан мостом (тред неизвестен)' };
    // Регистратора нет (BB изменил мост): единственный недавний тред — его; несколько — не угадываем.
    const cutoff = this.now() - this.fallbackWindowMs;
    const candidates = [...this.recent].filter(([, at]) => at >= cutoff).map(([id]) => id);
    if (candidates.length === 1) return { threadId: candidates[0]! };
    if (candidates.length === 0) return { error: 'мост не знает тред этого app-server' };
    return { error: `одновременно стартуют app-server нескольких тредов (${candidates.length}) — тред не угадываю` };
  }
}

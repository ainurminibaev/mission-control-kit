// 0.5.0: what the owner should know about context-mode on every machine. Pure, unit-tested.
import { compareVersions } from './logic.ts';
import type { EnsureResult } from './contract.ts';

export interface StoredHost {
  hostName: string; lastRunAt: number; ok: boolean; result: EnsureResult | null; error: string | null;
  bad?: string[]; /** When the current run of failures began. */ failingSince?: number | null;
}

export type ProblemKind = 'failed' | 'outdated' | 'hooks';
export interface Machine {
  hostId: string; name: string; connected: boolean; version: string | null; checkedAt: number;
  state: 'ok' | 'problem' | 'no-agents' | 'unknown';
  hooks: 'trusted' | 'waiting' | 'missing' | 'unknown' | null;
  problems: { kind: ProblemKind; text: string }[];
}

/** A failure is retried every hour: tell the owner only when retries did not help. */
export const GRACE_MS = 2 * 60 * 60 * 1000;
export const REMIND_MS = 7 * 24 * 60 * 60 * 1000;

const OFFLINE = /not connected|disconnected|is offline|не на связи/iu;
/** The machine went away during the check: says nothing about context-mode there. */
export const isOffline = (error: string | null) => error !== null && OFFLINE.test(error);

/** The cause in plain words; installers print paths and codes the owner cannot act on. */
export function explain(message: string): string {
  if (/nospc|no space left/iu.test(message)) return 'на диске закончилось место';
  if (/node не найден/iu.test(message)) return 'не найден Node.js';
  if (/слишком старый/iu.test(message)) return 'слишком старый Node.js';
  if (/eacces|eperm|permission denied/iu.test(message)) return 'нет прав на папку npm';
  if (/enotfound|etimedout|econnre|eai_again/iu.test(message)) return 'npm недоступен по сети';
  return message.replace(/\s+/gu, ' ').trim().slice(0, 160);
}

export function describe(hostId: string, s: StoredHost | undefined, host: { name: string; connected: boolean }, target: string, now: number): Machine {
  const base: Machine = { hostId, name: host.name, connected: host.connected, version: s?.result?.versionAfter ?? null, checkedAt: s?.lastRunAt ?? 0, state: 'unknown', hooks: s?.result?.codexHooks?.status ?? null, problems: [] };
  if (!s) return base;
  const failure = s.result?.state === 'error' ? s.result.message : isOffline(s.error) ? null : s.error;
  if (failure !== null && now - (s.failingSince ?? s.lastRunAt) >= GRACE_MS) base.problems.push({ kind: 'failed', text: `не обновляется: ${explain(failure)}` });
  // An offline machine catches up by itself when it connects; that is not a problem yet.
  if (failure === null && host.connected && s.ok && base.version && s.result?.offered === target && compareVersions(base.version, target) < 0) {
    base.problems.push({ kind: 'outdated', text: `стоит ${base.version}, новее не ставится: Node ${s.result.nodeVersion ?? '?'} старый` });
  }
  if (base.hooks === 'waiting') base.problems.push({ kind: 'hooks', text: 'хуки Codex ждут разрешения и пока не работают' });
  base.state = base.problems.length ? 'problem' : s.result?.state === 'no-cli' ? 'no-agents' : failure !== null || !s.result ? 'unknown' : 'ok';
  return base;
}

/** Sent marks: `<host>:<kind>` → when. */
export type Sent = Record<string, number>;

/** Machines the owner does not want to hear about: names or IDs separated by commas or new lines. */
export function quietList(text: unknown): (m: Pick<Machine, 'hostId' | 'name'>) => boolean {
  const names = new Set((typeof text === 'string' ? text : '').split(/[,;\n]/u).map(s => s.trim().toLowerCase()).filter(Boolean));
  return m => names.has(m.hostId.toLowerCase()) || names.has(m.name.trim().toLowerCase());
}

/** Problems to tell now, and the marks to keep: one message per problem, a reminder in a week, forgotten when solved. */
export function dueAlerts(machines: readonly Machine[], sent: Sent, now: number): { due: Machine[]; keep: Sent; next: Sent } {
  const keep: Sent = {};
  const next: Sent = {};
  const due: Machine[] = [];
  for (const m of machines) {
    const fresh = m.problems.filter(p => {
      const key = `${m.hostId}:${p.kind}`;
      const at = sent[key];
      if (at !== undefined) keep[key] = at;
      const tell = at === undefined || now - at >= REMIND_MS;
      next[key] = tell ? now : at;
      return tell;
    });
    if (fresh.length) due.push({ ...m, problems: fresh });
  }
  return { due, keep, next };
}

export function alertText(due: readonly Machine[], target: string): string {
  const lines = due.map(m => `${m.name}: ${m.problems.map(p => p.text).join('; ')}${m.connected ? '' : ' (сейчас не на связи)'}.`);
  const hooks = due.some(m => m.problems.some(p => p.kind === 'hooks'));
  return [
    `context-mode: нужно внимание (актуальная версия ${target}).`, ...lines,
    ...(hooks ? ['Разрешить хуки: открой в BB любой тред Codex на этой машине — вверху карточка «Codex hooks».'] : []),
  ].join('\n');
}

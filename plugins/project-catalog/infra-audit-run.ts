// One pass of the access audit: read facts on every connected machine (one
// host call each), compare with the manual access file, write map/audit.md,
// notify only when the findings appeared or changed.
import { audit, notifyText, parseManual, renderAudit, signature, type AuditHost, type AuditResult, type SshFacts } from './infra-audit';
import type { MapState, MapTarget } from './infra-collect';
import { newSchedules, scheduleIds, type MachineLayer } from './infra-agents';

export const AUDIT_FILE = 'audit.md';

export type AuditDeps = {
  now(): number;
  hosts(): Promise<{ id: string; name: string; connected: boolean }[]>;
  sshFacts(hostId: string): Promise<SshFacts>;
  mapTarget(): Promise<MapTarget | null>;
  mapRead(target: MapTarget, files: string[]): Promise<MapState>;
  mapWrite(target: MapTarget, files: { name: string; content: string }[], message: string): Promise<{ written: string[]; committed: boolean; pushed?: boolean; error: string | null }>;
  /** Public link to the written file, or null (then the path is shown). */
  link(target: MapTarget): Promise<string | null>;
  lastSignature(): Promise<string | null>;
  saveSignature(value: string): Promise<void>;
  /** Thread for notifications, or null when not configured. */
  notifyThread(): Promise<string | null>;
  send(threadId: string, text: string): Promise<void>;
  warn(message: string): void;
  /** Schedules on a machine (machine layer); absent → schedules are not compared. */
  machineLayer?(hostId: string): Promise<MachineLayer>;
  lastSchedules?(): Promise<Record<string, string[]> | null>;
  saveSchedules?(value: Record<string, string[]>): Promise<void>;
};

export type AuditRun = {
  result: AuditResult;
  manual: boolean;
  written: { path: string | null; committed: boolean; pushed: boolean; skipped: string | null; error: string | null };
  notified: 'sent' | 'unchanged' | 'clean' | 'off' | 'suppressed' | 'failed';
};

export async function runAudit(deps: AuditDeps, options: { notify: boolean }): Promise<AuditRun> {
  const [hosts, target] = await Promise.all([deps.hosts(), deps.mapTarget().catch(() => null)]);
  let state: MapState | null = null;
  if (target) { try { state = await deps.mapRead(target, [AUDIT_FILE]); } catch (error) { deps.warn(`audit: map unreadable: ${String(error)}`); } }
  const manual = parseManual(state?.manualText ?? null);
  const checked: AuditHost[] = await Promise.all(hosts.map(async host => {
    if (!host.connected) return { ...host, facts: null, error: null };
    try { return { ...host, facts: await deps.sshFacts(host.id), error: null }; }
    catch (error) { return { ...host, facts: null, error: String(error instanceof Error ? error.message : error).slice(0, 120) }; }
  }));
  // Schedules that appeared since the last pass; the first pass only remembers them.
  const layers = deps.machineLayer ? await Promise.all(checked.map(async host => ({ id: host.id, name: host.name, layer: host.facts ? await deps.machineLayer!(host.id).catch(() => null) : null }))) : [];
  const previousSchedules = deps.lastSchedules ? await deps.lastSchedules().catch(() => null) : null;
  const extra = newSchedules(previousSchedules, layers).map(({ host, item }) => ({ kind: 'new-schedule' as const, host, what: `${item.kind} \`${item.name}\` — \`${item.schedule}\` → \`${item.command}\` (${item.where})` }));
  const result = audit(checked, manual, deps.now(), extra);
  const content = renderAudit(result, target?.manualFile ?? null);

  const written: AuditRun['written'] = { path: null, committed: false, pushed: false, skipped: null, error: null };
  if (!target) written.skipped = 'место карты не задано';
  else if (!state?.exists) written.skipped = 'папки проекта карты нет на машине';
  else {
    try {
      const commit = target.autoCommit && state.git;
      const done = await deps.mapWrite({ ...target, autoCommit: commit, autoPush: commit && Boolean(target.autoPush) }, [{ name: AUDIT_FILE, content }],
        `Сверка доступов: ${result.findings.length ? `расхождений ${result.findings.length}` : 'расхождений нет'}`);
      written.path = `${target.dir}/${AUDIT_FILE}`; written.committed = done.committed; written.pushed = done.pushed ?? false; written.error = done.error;
    } catch (error) { written.error = String(error instanceof Error ? error.message : error).slice(0, 200); }
  }

  let notified: AuditRun['notified'] = 'suppressed';
  if (options.notify) {
    const sig = signature(result);
    const previous = await deps.lastSignature();
    if (!result.findings.length) notified = 'clean';
    else if (sig === previous) notified = 'unchanged';
    else {
      const thread = await deps.notifyThread();
      if (!thread) notified = 'off';
      else {
        const link = (target && await deps.link(target).catch(() => null)) ?? (target ? `${target.root}/${target.dir}/${AUDIT_FILE}` : AUDIT_FILE);
        try { await deps.send(thread, notifyText(result, link)); notified = 'sent'; }
        catch (error) { notified = 'failed'; deps.warn(`audit: notification failed: ${String(error)}`); }
      }
    }
    // A failed send is retried next time; everything else remembers the findings.
    if (notified !== 'failed') await deps.saveSignature(sig);
    if (deps.saveSchedules && layers.length) await deps.saveSchedules(scheduleIds(layers, previousSchedules));
  }
  return { result, manual: Boolean(state?.manualText), written, notified };
}

const NOTIFIED: Record<AuditRun['notified'], string> = {
  sent: 'уведомление отправлено', unchanged: 'расхождения те же, что в прошлый раз — без уведомления', clean: 'расхождений нет — без уведомления',
  off: 'тред для уведомлений не задан', suppressed: 'без уведомления (--no-notify)', failed: 'уведомление не отправилось — повторится в следующий раз',
};

export function auditSummary(run: AuditRun): string {
  const { counts, findings, checked } = run.result;
  const lines = [
    `Сверка доступов: проверено машин ${checked.length}; ${findings.length ? `расхождений ${findings.length}` : 'расхождений нет'}.`,
    `Нет в карте: ${counts['not-in-map']}; в карте, но на машине нет: ${counts.gone}; не проверено (не на связи): ${counts.unchecked}; вернулся отозванный: ${counts['revoked-back']}; новых расписаний: ${counts['new-schedule']}.`,
  ];
  if (!run.manual) lines.push('Ручной файл доступов не прочитан — все ключи считаются «нет в карте».');
  const w = run.written;
  lines.push(w.error ? `Запись: ошибка — ${w.error}` : w.skipped ? `Запись: ${w.skipped}.` : `Записано: ${w.path}${w.committed ? '; закоммичено' : ''}${w.pushed ? '; отправлено' : ''}.`);
  lines.push(`Уведомление: ${NOTIFIED[run.notified]}.`);
  return lines.join('\n');
}

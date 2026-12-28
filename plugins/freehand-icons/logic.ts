import type { FreehandState } from './contract.ts';
const rec = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
/** Ответ `install.py --json` → состояние машины. Неизвестная форма — ошибка, а не «всё в порядке». */
export function parseCheck(stdout: string): FreehandState {
  let root: Record<string, unknown>;
  try { root = rec(JSON.parse(stdout.slice(stdout.indexOf('{')))); } catch { return { installed: false, version: null, ok: false, error: 'Установщик Freehand не ответил' }; }
  const fh = rec(root.freehand);
  const version = typeof fh.freehandVersion === 'string' ? /\d+\.\d+\.\d+\S*/.exec(fh.freehandVersion)?.[0] ?? null : null;
  return { installed: version !== null, version, ok: root.ok === true, error: null };
}
/** Командные строки процессов: идёт ли сейчас тред Freehand (`… freehand … acp`). */
export const busy = (commands: string): boolean => commands.split('\n').some(c => /(^|[\s/])freehand(-acp-shim)?\s/.test(c) && (/freehand-acp-shim\s/.test(c) || /\sacp\s*$/.test(c)) && !/--check/.test(c));
/** Последний выпуск GitHub новее закреплённого. Черновики не считаются, предварительные — считаются: стабильных у Freehand ещё нет. */
export function newest(releases: unknown): string | null {
  const versions = (Array.isArray(releases) ? releases : []).map(rec).filter(r => r.draft !== true)
    .flatMap(r => typeof r.tag_name === 'string' && /^v\d+\.\d+\.\d+$/.test(r.tag_name) ? [r.tag_name.slice(1)] : []);
  return versions.sort(compare).at(-1) ?? null;
}
export function compare(a: string, b: string): number {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

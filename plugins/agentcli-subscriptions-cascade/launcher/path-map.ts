// 0.6.5: перевод путей машины треда → машины ступени в строках JSON-RPC реле (Codex, ACP).
//
// Раньше папка проекта переводилась префиксом первой, а вложения — потом. Если хранилище
// треда моста лежит внутри его папки проекта (проект в домашнем каталоге: /home/bb и
// /home/bb/.bb-machines/…/thread-storage/<тред>), префикс папки проекта съедал путь
// хранилища: агент на ступени писал заметки треда в папку проекта опоры
// (/srv/projects/<проект>/.bb-machines/…). Из-за этого папка начинала выглядеть как домашний
// каталог, и синхронизация отказывала.
//
// Теперь все пары переводятся за один проход, и в каждом месте строки побеждает самый
// длинный совпавший префикс: вложения → хранилище треда → папка проекта. Уже переведённый
// путь второй раз не переводится.

export interface PathPair { from: string; to: string }

type Json = Record<string, unknown>;

/** Пары без пустых и тождественных, без повторов `from`, длинные `from` первыми. */
export function pathPairs(pairs: readonly (PathPair | null | undefined)[]): PathPair[] {
  const seen = new Set<string>();
  const out: PathPair[] = [];
  for (const p of pairs) {
    if (!p || !p.from || !p.to || p.from === p.to || seen.has(p.from)) continue;
    seen.add(p.from);
    out.push({ from: p.from, to: p.to });
  }
  return out.sort((a, b) => b.from.length - a.from.length);
}

/** Обратное направление (ступень → машина треда). */
export function reversePairs(pairs: readonly (PathPair | null | undefined)[]): PathPair[] {
  return pathPairs(pairs.map(p => (p ? { from: p.to, to: p.from } : null)));
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

/** Перевод строк JSON-RPC (ключи не трогаются; не JSON — текстом). Пар нет — строка как есть. */
export function pathMapper(input: readonly (PathPair | null | undefined)[]): { map(line: string): string; value(v: unknown): unknown; hit(line: string): boolean } {
  const pairs = pathPairs(input);
  if (!pairs.length) return { map: line => line, value: v => v, hit: () => false };
  const to = new Map(pairs.map(p => [p.from, p.to]));
  const re = new RegExp(pairs.map(p => escape(p.from)).join('|'), 'gu');
  const str = (s: string) => s.replace(re, m => to.get(m) ?? m);
  const hit = (s: string) => pairs.some(p => s.includes(p.from));
  const value = (v: unknown): unknown => {
    if (typeof v === 'string') return hit(v) ? str(v) : v;
    if (Array.isArray(v)) return v.map(value);
    if (v !== null && typeof v === 'object') {
      const out: Json = {};
      for (const [k, x] of Object.entries(v as Json)) out[k] = value(x);
      return out;
    }
    return v;
  };
  return {
    hit,
    value,
    map(line) {
      if (!hit(line)) return line;
      try { return JSON.stringify(value(JSON.parse(line))); } catch { return str(line); }
    },
  };
}

/**
 * 0.6.13: пары реле в обе стороны. `home` — только обратный перевод папок проекта ступени
 * (точка подключения и настоящая папка опоры) в копию проекта на машине треда; там лежат
 * файлы после хода, а папка моста может быть другой (тред в домашнем каталоге). Пары `home`
 * стоят раньше обратной пары папки проекта и побеждают её; вперёд копия проекта машины треда
 * переводится в папку ступени. Сама папка ступени (не путь внутри) переводится, как раньше, в
 * папку моста: app-server и ACP возвращают её как cwd треда.
 */
export function relayPairs(pairs: readonly (PathPair | null | undefined)[], home: readonly PathPair[] = []): { forward: PathPair[]; back: PathPair[] } {
  const slash = (s: string) => `${s.replace(/\/+$/u, '')}/`;
  // Пути внутри папки (`<папка>/…`) — в копию на машине треда; сама папка (cwd в ответах
  // app-server) — как раньше, в папку моста; настоящая папка опоры без пары — в копию.
  const inside = home.map(p => ({ from: slash(p.from), to: slash(p.to) }));
  return {
    forward: pathPairs([...pairs, ...home.map(p => ({ from: p.to, to: p.from }))]),
    back: pathPairs([...inside, ...reversePairs(pairs), ...home]),
  };
}

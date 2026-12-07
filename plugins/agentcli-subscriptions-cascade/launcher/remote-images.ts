import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';

/**
 * 0.6.12: «Viewed image» с машины ступени у Codex (`imageView`) и Neon (ACP `read`). Штатные
 * мосты показывают картинку по пути, BB ищет её на машине треда. Реле стоит на машине треда:
 * если по переведённому пути файла здесь нет, мост получает путь копии в папке треда, а файл
 * докачивается с машины ступени (`fetch`, серверный `stageImageChunk`). Сессия агента не меняется.
 */
const IMAGE = /\.(?:png|jpe?g|gif|webp|bmp)$/iu;
type Json = Record<string, unknown>;
const rec = (v: unknown): Json | null => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Json : null;

/** Папка копий: хранилище треда, без него — временная папка машины треда. */
export function imageDir(storage: string | undefined, threadId: string): string {
  return storage ? join(storage, 'cascade-images') : join(tmpdir(), 'bb-cascade-images', threadId.replace(/[^\w-]/gu, '_'));
}

export interface RemoteImages {
  /** Строка app-server Codex (пути ступени) → та же строка; путь `imageView` — копия, если файла нет. */
  codexLine(line: string, toBridgePath: (path: string) => string): string;
  /** Строка ACP-агента (пути ступени) → то же для вызовов `read` с картинкой. */
  acpLine(line: string, toBridgePath: (path: string) => string): string;
}

export function remoteImages(dir: string, fetch: (stagePath: string, local: string) => Promise<void>, exists: (path: string) => boolean = existsSync, log: (m: string) => void = () => {}): RemoteImages {
  const started = new Map<string, string>(); // ключ вызова + путь → копия
  const reads = new Set<string>(); // ACP: toolCallId вызовов read
  const shown = (key: string, path: string, toBridgePath: (p: string) => string): string | null => {
    if (!isAbsolute(path) || !IMAGE.test(path) || exists(toBridgePath(path))) return null;
    const id = `${key}\0${path}`;
    const known = started.get(id);
    if (known) return known;
    const local = join(dir, `${createHash('sha256').update(id).digest('hex').slice(0, 12)}-${basename(path)}`);
    started.set(id, local);
    void fetch(path, local).catch(error => log(`картинка ступени ${basename(path)}: ${error instanceof Error ? error.message : String(error)}`));
    return local;
  };
  return {
    codexLine(line, toBridgePath) {
      if (!line.includes('"imageView"')) return line;
      let message: Json;
      try { message = JSON.parse(line) as Json; } catch { return line; }
      if (message.method !== 'item/started' && message.method !== 'item/completed') return line;
      const params = rec(message.params);
      const item = rec(params?.item);
      if (item?.type !== 'imageView' || typeof item.path !== 'string') return line;
      const local = shown(String(item.id ?? ''), item.path, toBridgePath);
      return local ? JSON.stringify({ ...message, params: { ...params, item: { ...item, path: local } } }) : line;
    },
    acpLine(line, toBridgePath) {
      if (!line.includes('session/update') || !line.includes('tool_call')) return line;
      let message: Json;
      try { message = JSON.parse(line) as Json; } catch { return line; }
      const params = rec(message.params);
      const update = rec(params?.update);
      const id = typeof update?.toolCallId === 'string' ? update.toolCallId : null;
      if (message.method !== 'session/update' || !update || !id) return line;
      if (update.kind === 'read') reads.add(id);
      if (!reads.has(id)) return line;
      let changed = false;
      const swap = (v: unknown): unknown => {
        if (typeof v !== 'string') return v;
        const local = shown(id, v, toBridgePath);
        if (!local) return v;
        changed = true;
        return local;
      };
      const next: Json = { ...update };
      if (Array.isArray(update.locations)) next.locations = update.locations.map(l => rec(l) ? { ...rec(l), path: swap(rec(l)!.path) } : l);
      const raw = rec(update.rawInput);
      if (raw) next.rawInput = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, swap(v)]));
      return changed ? JSON.stringify({ ...message, params: { ...params, update: next } }) : line;
    },
  };
}

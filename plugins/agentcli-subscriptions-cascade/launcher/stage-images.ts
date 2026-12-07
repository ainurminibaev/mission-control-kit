import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

/**
 * 0.6.12: картинка, которую агент посмотрел на чужой ступени (Read `.png` и т. п.), лежит на
 * машине ступени, а штатный мост показывает «Viewed image» по пути из вызова Read — BB ищет файл
 * на машине треда и пишет «Image preview unavailable». Запускатель стоит на машине треда: если
 * файла здесь нет, мост получает путь в папке треда (`imageDir`: `$BB_THREAD_STORAGE/cascade-images/`), а
 * байты картинки из ответа инструмента записываются туда. Сессия CLI не меняется — только поток
 * мосту. Файл есть на машине треда (ход на ней же) — строка не трогается.
 */
const IMAGE = /\.(?:png|jpe?g|gif|webp)$/iu;

type Block = { type?: unknown; id?: unknown; name?: unknown; input?: unknown; tool_use_id?: unknown; content?: unknown };

export interface StageImages {
  /** Строка stdout CLI → строка для моста (путь картинки подменён, байты записаны). */
  line(line: string, message: Record<string, unknown> | null): string;
}

export function stageImages(dir: string | undefined, exists: (path: string) => boolean = existsSync, log: (m: string) => void = () => {}): StageImages | null {
  if (!dir) return null;
  const pending = new Map<string, string>();
  const blocksOf = (message: Record<string, unknown> | null): Block[] | null => {
    const content = (message?.message as { content?: unknown } | undefined)?.content;
    return Array.isArray(content) ? content as Block[] : null;
  };
  return {
    line(line, message) {
      const blocks = blocksOf(message);
      if (!blocks) return line;
      if (message!.type === 'assistant') {
        let changed = false;
        const next = blocks.map(block => {
          const input = block?.input as { file_path?: unknown } | undefined;
          if (block?.type !== 'tool_use' || block.name !== 'Read' || typeof block.id !== 'string' || typeof input?.file_path !== 'string') return block;
          const path = input.file_path;
          if (!IMAGE.test(path) || exists(path)) return block;
          const local = join(dir, `${createHash('sha256').update(`${block.id}\0${path}`).digest('hex').slice(0, 12)}-${basename(path)}`);
          pending.set(block.id, local);
          changed = true;
          return { ...block, input: { ...input, file_path: local } };
        });
        if (!changed) return line;
        const inner = message!.message as Record<string, unknown>;
        return JSON.stringify({ ...message, message: { ...inner, content: next } });
      }
      if (message!.type === 'user') {
        for (const block of blocks) {
          if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
          const local = pending.get(block.tool_use_id);
          if (!local) continue;
          pending.delete(block.tool_use_id);
          const image = Array.isArray(block.content)
            ? (block.content as { type?: unknown; source?: { type?: unknown; data?: unknown } }[]).find(part => part?.type === 'image' && part.source?.type === 'base64' && typeof part.source.data === 'string')
            : undefined;
          if (!image) continue;
          try {
            mkdirSync(dir, { recursive: true });
            writeFileSync(local, Buffer.from(image.source!.data as string, 'base64'));
          } catch (error) { log(`картинка ступени ${basename(local)}: ${String(error)}`); }
        }
      }
      return line;
    },
  };
}

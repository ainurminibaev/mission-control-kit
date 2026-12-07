import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { ATTACHMENT_CHUNK_BYTES } from './attachments.ts';

/**
 * 0.6.12: картинка, которую агент посмотрел на машине ступени, для «Viewed image» на машине
 * треда (Codex `imageView`, Neon `read`). Читаются только картинки по абсолютному пути, обычный
 * файл до `STAGE_IMAGE_MAX_BYTES`, кусками по `ATTACHMENT_CHUNK_BYTES`.
 */
export const STAGE_IMAGE = /\.(?:png|jpe?g|gif|webp|bmp)$/iu;
export const STAGE_IMAGE_MAX_BYTES = 20 * 1024 * 1024;

export async function stageImageRead(path: string, offset: number, length: number): Promise<{ size: number | null; data: string | null }> {
  if (!isAbsolute(path) || !STAGE_IMAGE.test(path) || path.split(/[\\/]/u).includes('..')) return { size: null, data: null };
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => null);
  if (!file) return { size: null, data: null };
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > STAGE_IMAGE_MAX_BYTES) return { size: null, data: null };
    const want = Math.max(0, Math.min(length, ATTACHMENT_CHUNK_BYTES, info.size - offset));
    const buffer = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const { bytesRead } = await file.read(buffer, got, want - got, offset + got);
      if (!bytesRead) break;
      got += bytesRead;
    }
    return { size: info.size, data: buffer.subarray(0, got).toString('base64') };
  } finally { await file.close(); }
}

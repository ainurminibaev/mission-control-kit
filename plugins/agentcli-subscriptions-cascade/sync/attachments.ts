// Byte transport is the plugin host RPC. Paths are at the thread's original
// absolute location, independent of the executor's own BB storage directory.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { SyncHostCall } from './orchestrator.ts';

export const ATTACHMENT_CHUNK_BYTES = 1024 * 1024;
export const ATTACHMENT_PAGE_SIZE = 128;
const PART_PREFIX = '.bb-cascade-part-';

export interface AttachmentFile { path: string; size: number; mtimeMs: number }
export interface AttachmentTransfer { bytes: number; files: number; skipped: number }
export interface AttachmentCopyReport { bytes: number; files: number; ms: number; warning: string | null }

function validateRoot(root: string) {
  if (!isAbsolute(root) || resolve(root) !== root || !/(?:^|[\\/])thread-storage[\\/]thr_[a-z0-9]+[\\/]Attachments$/u.test(root)) {
    throw new Error('Неверный абсолютный путь к Attachments');
  }
}

function attachmentPath(root: string, relativePath: string): string {
  if (relativePath.split('/').some(part => !part || part === '.' || part === '..' || part.startsWith(PART_PREFIX) || /[\\:\u0000]/u.test(part))) {
    throw new Error('Неверный относительный путь вложения');
  }
  return join(root, ...relativePath.split('/'));
}

async function directory(path: string, create: boolean): Promise<boolean> {
  if (dirname(path) === path) return true;
  if (!await directory(dirname(path), create)) return false;
  let info = await lstat(path).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info && create) {
    await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    info = await lstat(path);
  }
  if (!info) return false;
  if (!info.isDirectory()) throw new Error(`Путь вложения проходит через ссылку или файл: ${path}`);
  return true;
}

const missing = (error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error;
  return null;
};
const mtime = (info: { mtimeMs: number }) => Math.round(info.mtimeMs);
const matches = (info: { isFile(): boolean; size: number; mtimeMs: number }, source: AttachmentFile) =>
  info.isFile() && info.size === source.size && mtime(info) === source.mtimeMs;

export async function attachmentList(root: string, after: string | null): Promise<{ files: AttachmentFile[]; skipped: number; next: string | null }> {
  validateRoot(root);
  const files: AttachmentFile[] = [];
  let skipped = 0;
  let next: string | null = null;
  if (!await directory(root, false)) return { files, skipped, next };

  async function walk(prefix: string): Promise<void> {
    const dir = join(root, prefix);
    if (!await directory(dir, false)) return;
    const entries = (await readdir(dir, { withFileTypes: true })).map(entry =>
      ({ entry, key: prefix + entry.name + (entry.isDirectory() ? '/' : '') }));
    entries.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    for (const { entry, key } of entries) {
      if (after !== null && key <= after && !(entry.isDirectory() && after.startsWith(key))) continue;
      if (entry.name.startsWith(PART_PREFIX)) continue;
      if (/[\\:]/u.test(entry.name) || key.length > 1024) { skipped++; continue; }
      if (entry.isDirectory()) {
        await walk(key);
        if (next !== null) return;
      } else if (entry.isFile()) {
        const info = await lstat(join(root, key)).catch(missing);
        if (!info?.isFile()) { skipped++; continue; }
        files.push({ path: key, size: info.size, mtimeMs: mtime(info) });
        if (files.length === ATTACHMENT_PAGE_SIZE) { next = key; return; }
      } else skipped++;
    }
  }
  await walk('');
  return { files, skipped, next };
}

const partStem = (name: string) => `${PART_PREFIX}${createHash('sha256').update(name).digest('hex')}-`;

function partPath(path: string, file: AttachmentFile) {
  return join(dirname(path), `${partStem(file.path)}${file.size}-${file.mtimeMs}`);
}

export async function attachmentOffsets(root: string, files: AttachmentFile[]) {
  validateRoot(root);
  const offsets: (number | null)[] = [];
  for (const file of files) {
    const path = attachmentPath(root, file.path);
    if (!await directory(dirname(path), false)) { offsets.push(0); continue; }
    const existing = await lstat(path).catch(missing);
    if (existing && matches(existing, file)) { offsets.push(null); continue; }
    const part = await lstat(partPath(path, file)).catch(missing);
    offsets.push(part?.isFile() && part.size <= file.size ? part.size : 0);
  }
  return { offsets };
}

export async function attachmentRead(root: string, source: AttachmentFile, offset: number, length: number) {
  validateRoot(root);
  const path = attachmentPath(root, source.path);
  if (!await directory(dirname(path), false)) return { data: null };
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(missing);
  if (!file) return { data: null };
  try {
    if (length > ATTACHMENT_CHUNK_BYTES || offset + length > source.size || !matches(await file.stat(), source)) return { data: null };
    const buffer = Buffer.alloc(length);
    let size = 0;
    while (size < length) {
      const { bytesRead } = await file.read(buffer, size, length - size, offset + size);
      if (!bytesRead) return { data: null };
      size += bytesRead;
    }
    return { data: matches(await file.stat(), source) ? buffer.toString('base64') : null };
  } finally { await file.close(); }
}

export async function attachmentWrite(root: string, source: AttachmentFile, offset: number, base64: string) {
  validateRoot(root);
  const path = attachmentPath(root, source.path);
  const data = Buffer.from(base64, 'base64');
  const end = offset + data.length;
  if (data.length > ATTACHMENT_CHUNK_BYTES || end > source.size || (data.length === 0 && end !== source.size)) {
    throw new Error('Неверный размер или смещение части вложения');
  }
  await directory(dirname(path), true);
  const part = partPath(path, source);
  const flags = constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const file = await open(part, flags | (offset === 0 ? constants.O_CREAT : 0), 0o600);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (offset > 0 && stat.size !== offset)) throw new Error('Незавершённый файл изменился');
    if (offset === 0) await file.truncate(0);
    let written = 0;
    while (written < data.length) {
      const { bytesWritten } = await file.write(data, written, data.length - written, offset + written);
      if (bytesWritten === 0) throw new Error('Не удалось записать часть вложения');
      written += bytesWritten;
    }
    if (end === source.size) await file.utimes(new Date(), new Date(source.mtimeMs));
  } finally { await file.close(); }
  if (end === source.size) {
    await rename(part, path);
    const stem = partStem(source.path);
    const entries = await readdir(dirname(path)).catch(() => [] as string[]);
    await Promise.all(entries.filter(entry => entry.startsWith(stem)).map(entry => unlink(join(dirname(path), entry)).catch(() => {})));
  }
  return { offset: end };
}

export async function copyAttachments(call: SyncHostCall, source: string, target: string, root: string, chunkSize = ATTACHMENT_CHUNK_BYTES): Promise<AttachmentTransfer> {
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > ATTACHMENT_CHUNK_BYTES) throw new Error('Неверный размер части вложения');
  const result: AttachmentTransfer = { bytes: 0, files: 0, skipped: 0 };
  let after: string | null = null;
  do {
    const page: Awaited<ReturnType<typeof attachmentList>> = await call(source, 'syncAttachmentList', { root, after });
    result.skipped += page.skipped;
    if (page.files.length) {
      const { offsets } = await call(target, 'syncAttachmentOffsets', { root, files: page.files });
      for (const [index, file] of page.files.entries()) {
        const start = offsets[index];
        if (start === null) continue;
        if (start === undefined || start > file.size) throw new Error('Неверная точка докачки вложения');
        let offset: number = start;
        while (true) {
          const length = Math.min(chunkSize, file.size - offset);
          const { data } = await call(source, 'syncAttachmentRead', { root, file, offset, length });
          if (data === null) { result.skipped++; break; }
          if (Buffer.byteLength(data, 'base64') !== length) throw new Error('Неверная длина полученной части вложения');
          const written = await call(target, 'syncAttachmentWrite', { root, file, offset, data });
          if (written.offset !== offset + length) throw new Error('Неверное подтверждение записи вложения');
          result.bytes += length;
          offset = written.offset;
          if (offset === file.size) { result.files++; break; }
        }
      }
    }
    after = page.next;
  } while (after !== null);
  return result;
}

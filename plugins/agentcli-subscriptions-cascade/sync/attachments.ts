// Byte transport is the plugin host RPC. Paths are at the thread's original
// absolute location, independent of the executor's own BB storage directory.
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { SyncHostCall } from './orchestrator.ts';

export const ATTACHMENT_MAX_BYTES = 4 * 1024 * 1024;
export const ATTACHMENT_TURN_BYTES = 32 * 1024 * 1024;
export const ATTACHMENT_LIST_LIMIT = 512;

function validateRoot(root: string) {
  if (!isAbsolute(root) || resolve(root) !== root || !/(?:^|[\\/])thread-storage[\\/]thr_[a-z0-9]+[\\/]Attachments$/u.test(root)) {
    throw new Error('Неверный абсолютный путь к Attachments');
  }
}

function attachmentPath(root: string, relativePath: string): string {
  if (relativePath.split('/').some(part => !part || part === '.' || part === '..' || /[\\:\u0000]/u.test(part))) {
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

const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');

async function readBounded(path: string): Promise<Buffer | null> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => { if (error.code === 'ENOENT' || error.code === 'ELOOP') return null; throw error; });
  if (!file) return null;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > ATTACHMENT_MAX_BYTES) return null;
    const buffer = Buffer.alloc(info.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    return size === info.size ? buffer.subarray(0, size) : null;
  } finally { await file.close(); }
}

export async function attachmentList(root: string, paths?: string[]) {
  validateRoot(root);
  const files: { path: string; hash: string; size: number }[] = [];
  let skipped = 0;
  if (!await directory(root, false)) return { files, skipped };
  const inspect = async (name: string) => {
    const path = attachmentPath(root, name);
    if (!await directory(dirname(path), false)) return;
    const data = await readBounded(path);
    if (data) files.push({ path: name, hash: digest(data), size: data.length });
    else skipped++;
  };
  if (paths) {
    for (const name of paths) await inspect(name);
  } else {
    const pending = [root];
    let entries = 0;
    while (pending.length) {
      const dir = pending.pop()!;
      if (!await directory(dir, false)) continue;
      for (const item of await readdir(dir, { withFileTypes: true })) {
        if (++entries > ATTACHMENT_LIST_LIMIT) return { files, skipped: skipped + 1 };
        const path = join(dir, item.name);
        if (item.isDirectory()) pending.push(path);
        else if (item.isFile()) {
          const name = relative(root, path).split(sep).join('/');
          if (/[\\:]/u.test(name)) skipped++;
          else await inspect(name);
        } else skipped++;
      }
    }
  }
  return { files, skipped };
}

export async function attachmentRead(root: string, name: string, hash: string) {
  validateRoot(root);
  const path = attachmentPath(root, name);
  const data = await directory(dirname(path), false) ? await readBounded(path) : null;
  return { data: data && digest(data) === hash ? data.toString('base64') : null };
}

export async function attachmentWrite(root: string, name: string, hash: string, base64: string) {
  validateRoot(root);
  const path = attachmentPath(root, name);
  const data = Buffer.from(base64, 'base64');
  if (data.length > ATTACHMENT_MAX_BYTES || digest(data) !== hash) throw new Error('Размер или контрольная сумма вложения не совпали');
  await directory(dirname(path), true);
  const tmp = join(dirname(path), `.bb-cascade-${randomUUID()}.tmp`);
  const temp = await open(tmp, 'wx', 0o600);
  try {
    try { await temp.writeFile(data); } finally { await temp.close(); }
    await rename(tmp, path);
  } finally { await unlink(tmp).catch(() => {}); }
  return { written: true };
}

export async function copyAttachments(call: SyncHostCall, source: string, target: string, root: string): Promise<number> {
  const listed = await call(source, 'syncAttachmentList', { root });
  if (!listed.files.length) return listed.skipped;
  const present = await call(target, 'syncAttachmentList', { root, paths: listed.files.map(file => file.path) });
  const hashes = new Map(present.files.map(file => [file.path, file.hash]));
  let skipped = listed.skipped;
  let bytes = 0;
  for (const file of listed.files) {
    if (hashes.get(file.path) === file.hash) continue;
    if (bytes + file.size > ATTACHMENT_TURN_BYTES) { skipped++; continue; }
    const payload = await call(source, 'syncAttachmentRead', { root, path: file.path, hash: file.hash });
    if (payload.data === null) { skipped++; continue; }
    await call(target, 'syncAttachmentWrite', { root, path: file.path, hash: file.hash, data: payload.data });
    bytes += file.size;
  }
  return skipped;
}

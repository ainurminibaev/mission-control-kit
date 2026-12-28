// 0.7.0: поштучная доставка навыков и инструкций на машину ступени по хешу содержимого.
// Работает без SSH (поверх хост-RPC BB), не доверяет имени каталога как хешу, не трогает
// личные каталоги ступени (~/.claude, ~/.codex, ~/.gemini) и не переносит секреты/настройки.
import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

export const SKILL_CHUNK_BYTES = 1024 * 1024; // 1 МБ
export const MAX_SKILL_BYTES = 64 * 1024 * 1024; // 64 МБ на один навык (design-studio ~23 МБ)
export const MAX_META_FILE_BYTES = 2 * 1024 * 1024; // 2 МБ на метаданные / инструкцию
const SHA256_RE = /^[0-9a-f]{64}$/u;
const SAFE_NAME_RE = /^[A-Za-z0-9._-]+$/u;

export interface ArchiveEntry {
  path: string;
  size: number;
  mode?: number;
}

export interface PackedSkill {
  hash: string;
  archive: Buffer;
  files: number;
  rawBytes: number;
}

export interface ScannedSkill {
  name: string;
  dir: string;
  packed: PackedSkill;
}

export interface ScannedSkillRoot {
  rootDir: string;
  layout: 'plugin' | 'flat';
  rootHash: string;
  skills: ScannedSkill[];
  meta: Array<{ path: string; data: Buffer }>;
}

export interface SkillDeliveryReport {
  rootPath: string;
  rootHash: string;
  totalSkills: number;
  transferredSkills: number;
  cachedSkills: number;
  transferredBytes: number;
  elapsedMs: number;
}

export interface PersonalBundles {
  skillDirs: string[];
  instructionFiles: string[];
}

/** Папка кеша каскада на текущей машине (никогда не перезаписывает ~/.claude, ~/.codex, ~/.gemini). */
export function defaultSkillCacheRoot(env: NodeJS.ProcessEnv = process.env): string {
  const cli = env.BB_CLI || '';
  const npmMatch = /^(.*)[\\/]npm[\\/]lib[\\/]node_modules[\\/]/u.exec(cli);
  const verMatch = /^(.*)[\\/]app-versions[\\/][^\\/]+[\\/]/u.exec(cli);
  const bbData = npmMatch?.[1] ?? verMatch?.[1] ?? join(env.HOME || homedir(), '.bb');
  return join(bbData, 'cascade-cache');
}

function assertSafeHash(hash: string, label = 'hash'): void {
  if (!SHA256_RE.test(hash)) throw new Error(`invalid ${label}: expected 64-hex sha256`);
}

function assertSafeSkillName(name: string): void {
  if (!name || name === '.' || name === '..' || !SAFE_NAME_RE.test(name) || name.includes('/') || name.includes('\\')) {
    throw new Error(`unsafe skill name: ${name}`);
  }
}

/** Проверяет относительный путь внутри архива: без абсолютных путей, null-байтов и «..». */
export function assertSafeRelativePath(rel: string): string {
  if (!rel || rel.includes('\0')) throw new Error(`unsafe archive path: ${rel}`);
  if (isAbsolute(rel) || rel.startsWith('/') || rel.startsWith('\\') || /^[A-Za-z]:/u.test(rel)) {
    throw new Error(`absolute archive path rejected: ${rel}`);
  }
  const normalized = rel.replace(/\\/gu, '/');
  const segments = normalized.split('/');
  if (segments.some(seg => !seg || seg === '.' || seg === '..')) {
    throw new Error(`path traversal rejected: ${rel}`);
  }
  return segments.join('/');
}

function assertInside(root: string, target: string): void {
  const rel = relative(resolve(root), resolve(target));
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`path escapes destination root: ${target}`);
  }
}

/** Упаковывает один каталог навыка в детерминированный gzip-архив и считает его sha256. */
export function packSkillDir(skillDir: string): PackedSkill {
  const rootReal = realpathSync(skillDir);
  const files: Array<{ rel: string; full: string; size: number; mode: number }> = [];
  let rawBytes = 0;

  function walk(current: string, prefix: string): void {
    const names = readdirSync(current).sort();
    for (const name of names) {
      if (name === '.DS_Store') continue;
      const full = join(current, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      assertSafeRelativePath(rel);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        const targetReal = realpathSync(full);
        const insideRel = relative(rootReal, targetReal);
        if (insideRel.startsWith('..') || isAbsolute(insideRel)) {
          throw new Error(`external symlink rejected in skill: ${rel}`);
        }
        const targetStat = statSync(full);
        if (targetStat.isDirectory()) {
          walk(full, rel);
        } else if (targetStat.isFile()) {
          rawBytes += targetStat.size;
          if (rawBytes > MAX_SKILL_BYTES) throw new Error(`skill exceeds limit (${MAX_SKILL_BYTES} bytes)`);
          files.push({ rel, full, size: targetStat.size, mode: targetStat.mode & 0o777 });
        }
        continue;
      }
      if (st.isDirectory()) {
        walk(full, rel);
      } else if (st.isFile()) {
        rawBytes += st.size;
        if (rawBytes > MAX_SKILL_BYTES) throw new Error(`skill exceeds limit (${MAX_SKILL_BYTES} bytes)`);
        files.push({ rel, full, size: st.size, mode: st.mode & 0o777 });
      }
    }
  }

  walk(skillDir, '');
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  const entries: ArchiveEntry[] = [];
  const chunks: Buffer[] = [];
  for (const f of files) {
    const data = readFileSync(f.full);
    entries.push({ path: f.rel, size: data.length, mode: f.mode });
    chunks.push(data);
  }

  const headerBuf = Buffer.from(JSON.stringify(entries), 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(headerBuf.length, 0);
  const raw = Buffer.concat([lenBuf, headerBuf, ...chunks]);
  // Deterministic gzip (mtime=0) so identical contents always produce the identical sha256.
  const archive = gzipSync(raw, { level: 6 });
  if (archive.length > MAX_SKILL_BYTES) throw new Error(`packed skill exceeds limit (${MAX_SKILL_BYTES} bytes)`);
  const hash = createHash('sha256').update(archive).digest('hex');
  return { hash, archive, files: entries.length, rawBytes };
}

/** Распаковывает архив навыка с проверкой sha256 и защитой от path traversal. */
export function unpackSkillArchive(archive: Buffer, expectedHash: string, destDir: string): void {
  assertSafeHash(expectedHash, 'expectedHash');
  const actualHash = createHash('sha256').update(archive).digest('hex');
  if (actualHash !== expectedHash) {
    throw new Error(`sha256 mismatch: expected ${expectedHash}, got ${actualHash}`);
  }
  const raw = gunzipSync(archive);
  if (raw.length < 4) throw new Error('corrupted skill archive: truncated header length');
  const headerLen = raw.readUInt32BE(0);
  if (4 + headerLen > raw.length) throw new Error('corrupted skill archive: truncated header');
  const entries = JSON.parse(raw.subarray(4, 4 + headerLen).toString('utf8')) as ArchiveEntry[];
  if (!Array.isArray(entries)) throw new Error('corrupted skill archive: entries must be array');

  let offset = 4 + headerLen;
  let totalWritten = 0;
  mkdirSync(destDir, { recursive: true });
  const rootAbs = resolve(destDir);

  for (const entry of entries) {
    if (!entry || typeof entry.path !== 'string' || typeof entry.size !== 'number' || entry.size < 0 || !Number.isInteger(entry.size)) {
      throw new Error('corrupted skill archive: invalid entry');
    }
    const safeRel = assertSafeRelativePath(entry.path);
    totalWritten += entry.size;
    if (totalWritten > MAX_SKILL_BYTES) throw new Error(`skill exceeds max size (${MAX_SKILL_BYTES} bytes)`);
    if (offset + entry.size > raw.length) throw new Error('corrupted skill archive: truncated file data');

    const target = resolve(rootAbs, ...safeRel.split('/'));
    assertInside(rootAbs, target);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, raw.subarray(offset, offset + entry.size), { mode: typeof entry.mode === 'number' ? (entry.mode & 0o777) || 0o644 : 0o644 });
    offset += entry.size;
  }
  if (offset !== raw.length) throw new Error('corrupted skill archive: trailing bytes');
}

/** Сканирует корень навыков (BB plugin-dir `skills/<name>` или плоскую папку `<name>`) и хеширует каждый навык. */
export function scanSkillRoot(rootDir: string): ScannedSkillRoot {
  const nested = join(rootDir, 'skills');
  const layout: 'plugin' | 'flat' = existsSync(nested) && statSync(nested).isDirectory() ? 'plugin' : 'flat';
  const skillsContainer = layout === 'plugin' ? nested : rootDir;

  const skills: ScannedSkill[] = [];
  const entries = readdirSync(skillsContainer).sort();
  for (const name of entries) {
    if (name.startsWith('.') || name === 'node_modules') continue;
    const full = join(skillsContainer, name);
    try {
      const st = statSync(full);
      if (!st.isDirectory()) continue;
    } catch { continue; }
    assertSafeSkillName(name);
    skills.push({ name, dir: full, packed: packSkillDir(full) });
  }

  const meta: Array<{ path: string; data: Buffer }> = [];
  if (layout === 'plugin') {
    for (const rel of ['catalog.json', '.claude-plugin/plugin.json']) {
      const full = join(rootDir, ...rel.split('/'));
      if (existsSync(full) && statSync(full).isFile()) {
        const data = readFileSync(full);
        if (data.length <= MAX_META_FILE_BYTES) meta.push({ path: rel, data });
      }
    }
  }

  const rootHasher = createHash('sha256');
  rootHasher.update(`layout:${layout}\n`);
  for (const s of skills) rootHasher.update(`skill:${s.name}:${s.packed.hash}\n`);
  for (const m of meta) {
    const mh = createHash('sha256').update(m.data).digest('hex');
    rootHasher.update(`meta:${m.path}:${mh}\n`);
  }
  return { rootDir, layout, rootHash: rootHasher.digest('hex'), skills, meta };
}

/** Собирает личные навыки и инструкции машины треда (без settings.json, auth/credentials и токенов). */
export function collectPersonalBundles(homeDir: string = homedir()): PersonalBundles {
  const skillDirs: string[] = [];
  for (const rel of [
    join('.claude', 'skills'),
    join('.codex', 'skills'),
    join('.agents', 'skills'),
    join('.gemini', 'skills'),
  ]) {
    const full = join(homeDir, rel);
    try {
      if (existsSync(full) && statSync(full).isDirectory()) skillDirs.push(full);
    } catch { /* ignore */ }
  }

  const instructionFiles: string[] = [];
  for (const rel of [join('.claude', 'CLAUDE.md'), join('.codex', 'AGENTS.md')]) {
    const full = join(homeDir, rel);
    try {
      if (existsSync(full) && statSync(full).isFile()) instructionFiles.push(full);
    } catch { /* ignore */ }
  }
  const geminiRules = join(homeDir, '.gemini', 'config', 'rules');
  try {
    if (existsSync(geminiRules) && statSync(geminiRules).isDirectory()) {
      for (const name of readdirSync(geminiRules).sort()) {
        if (!name.endsWith('.md')) continue;
        const full = join(geminiRules, name);
        if (statSync(full).isFile()) instructionFiles.push(full);
      }
    }
  } catch { /* ignore */ }

  return { skillDirs, instructionFiles };
}

// ---- Хост-обработчики на стороне машины ступени ----

export async function skillHas(cacheRoot: string, hashes: readonly string[]): Promise<{ present: string[]; cacheRoot: string }> {
  const skillsBase = join(cacheRoot, 'skills');
  const present: string[] = [];
  for (const h of hashes) {
    if (!SHA256_RE.test(h)) continue;
    const dir = join(skillsBase, h);
    if (existsSync(dir)) present.push(h);
  }
  return { present, cacheRoot };
}

export interface SkillPutInput {
  hash: string;
  uploadId: string;
  offset: number;
  total: number;
  data: string; // base64
}

export async function skillPut(cacheRoot: string, input: SkillPutInput): Promise<{ done: boolean; bytes: number }> {
  assertSafeHash(input.hash);
  if (!input.uploadId || !SAFE_NAME_RE.test(input.uploadId)) throw new Error('invalid uploadId');
  if (!Number.isInteger(input.total) || input.total <= 0 || input.total > MAX_SKILL_BYTES) {
    throw new Error(`invalid total size: ${input.total}`);
  }
  if (!Number.isInteger(input.offset) || input.offset < 0 || input.offset > input.total) {
    throw new Error(`invalid offset: ${input.offset}`);
  }

  const finalDir = join(cacheRoot, 'skills', input.hash);
  if (existsSync(finalDir)) {
    return { done: true, bytes: input.total };
  }

  const tmpBase = join(cacheRoot, 'tmp');
  mkdirSync(tmpBase, { recursive: true });
  const partFile = join(tmpBase, `${input.hash}-${input.uploadId}.part`);
  const chunk = Buffer.from(input.data, 'base64');

  const currentSize = existsSync(partFile) ? statSync(partFile).size : 0;
  if (input.offset !== currentSize) {
    rmSync(partFile, { force: true });
    throw new Error(`offset mismatch: expected ${currentSize}, got ${input.offset}`);
  }
  if (currentSize + chunk.length > input.total) {
    rmSync(partFile, { force: true });
    throw new Error('chunk exceeds declared total size');
  }

  if (input.offset === 0) {
    writeFileSync(partFile, chunk);
  } else {
    writeFileSync(partFile, chunk, { flag: 'a' });
  }
  const written = currentSize + chunk.length;
  if (written < input.total) {
    return { done: false, bytes: written };
  }

  // Final chunk received: verify hash and atomically unpack into cache/skills/<hash>.
  const archive = readFileSync(partFile);
  rmSync(partFile, { force: true });
  const unpackTmp = join(tmpBase, `${input.hash}-${input.uploadId}-${randomUUID()}.dir`);
  try {
    unpackSkillArchive(archive, input.hash, unpackTmp);
    mkdirSync(join(cacheRoot, 'skills'), { recursive: true });
    try {
      renameSync(unpackTmp, finalDir);
    } catch (err) {
      // Concurrent writer already finalized this exact content-addressed hash.
      if (existsSync(finalDir)) {
        rmSync(unpackTmp, { recursive: true, force: true });
      } else {
        throw err;
      }
    }
    return { done: true, bytes: written };
  } catch (err) {
    rmSync(unpackTmp, { recursive: true, force: true });
    throw err;
  }
}

export interface SkillAssembleInput {
  rootHash: string;
  layout: 'plugin' | 'flat';
  entries: ReadonlyArray<{ name: string; hash: string }>;
  meta?: ReadonlyArray<{ path: string; data: string }>;
}

export async function skillAssemble(cacheRoot: string, input: SkillAssembleInput): Promise<{ rootPath: string }> {
  assertSafeHash(input.rootHash, 'rootHash');
  const finalRoot = join(cacheRoot, 'roots', input.rootHash);
  if (existsSync(finalRoot)) {
    return { rootPath: finalRoot };
  }

  const tmpBase = join(cacheRoot, 'tmp');
  mkdirSync(tmpBase, { recursive: true });
  const stageTmp = join(tmpBase, `root-${input.rootHash}-${randomUUID()}`);
  const skillsContainer = input.layout === 'plugin' ? join(stageTmp, 'skills') : stageTmp;

  try {
    mkdirSync(skillsContainer, { recursive: true });
    for (const entry of input.entries) {
      assertSafeSkillName(entry.name);
      assertSafeHash(entry.hash, `skill hash (${entry.name})`);
      const src = join(cacheRoot, 'skills', entry.hash);
      if (!existsSync(src)) throw new Error(`missing cached skill ${entry.name} (${entry.hash})`);
      const dst = join(skillsContainer, entry.name);
      try {
        symlinkSync(src, dst, 'dir');
      } catch {
        cpSync(src, dst, { recursive: true });
      }
    }
    for (const m of input.meta ?? []) {
      const safeRel = assertSafeRelativePath(m.path);
      const data = Buffer.from(m.data, 'base64');
      if (data.length > MAX_META_FILE_BYTES) throw new Error(`meta file too large: ${safeRel}`);
      const target = resolve(stageTmp, ...safeRel.split('/'));
      assertInside(stageTmp, target);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, data, { mode: 0o644 });
    }
    mkdirSync(join(cacheRoot, 'roots'), { recursive: true });
    try {
      renameSync(stageTmp, finalRoot);
    } catch (err) {
      if (existsSync(finalRoot)) {
        rmSync(stageTmp, { recursive: true, force: true });
      } else {
        throw err;
      }
    }
    return { rootPath: finalRoot };
  } catch (err) {
    rmSync(stageTmp, { recursive: true, force: true });
    throw err;
  }
}

export async function bundleFileWrite(
  cacheRoot: string,
  input: { hash: string; name: string; data: string },
): Promise<{ path: string }> {
  assertSafeHash(input.hash);
  const safeName = basename(input.name);
  assertSafeSkillName(safeName);
  const bytes = Buffer.from(input.data, 'base64');
  if (bytes.length > MAX_META_FILE_BYTES) throw new Error(`bundle file too large: ${safeName}`);
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== input.hash) throw new Error(`sha256 mismatch for ${safeName}`);

  const dir = join(cacheRoot, 'files', input.hash);
  const target = join(dir, safeName);
  if (existsSync(target)) return { path: target };

  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${safeName}.${randomUUID()}.tmp`);
  writeFileSync(tmp, bytes, { mode: 0o644 });
  try {
    renameSync(tmp, target);
  } catch (err) {
    if (existsSync(target)) rmSync(tmp, { force: true });
    else throw err;
  }
  return { path: target };
}

// ---- Оркестратор доставки (вызывается запускателем / клиентом) ----

export type SkillRpcCall = (method: string, input: Record<string, unknown>) => Promise<unknown>;

export async function deliverSkillRoot(
  call: SkillRpcCall,
  sourceDir: string,
  options?: { chunkBytes?: number; extraMeta?: Record<string, unknown> },
): Promise<SkillDeliveryReport> {
  const started = performance.now();
  const scanned = scanSkillRoot(sourceDir);
  const chunkSize = options?.chunkBytes ?? SKILL_CHUNK_BYTES;
  const base = options?.extraMeta ?? {};

  const hashes = scanned.skills.map(s => s.packed.hash);
  const hasRes = (await call('syncSkillHas', { ...base, hashes })) as { present: string[] };
  const presentSet = new Set(hasRes.present ?? []);

  let transferredSkills = 0;
  let transferredBytes = 0;

  for (const skill of scanned.skills) {
    if (presentSet.has(skill.packed.hash)) continue;
    const uploadId = randomUUID().replace(/-/gu, '');
    const buf = skill.packed.archive;
    for (let offset = 0; offset < buf.length; offset += chunkSize) {
      const slice = buf.subarray(offset, Math.min(offset + chunkSize, buf.length));
      await call('syncSkillPut', {
        ...base,
        hash: skill.packed.hash,
        uploadId,
        offset,
        total: buf.length,
        data: slice.toString('base64'),
      });
    }
    transferredSkills += 1;
    transferredBytes += buf.length;
  }

  const assembled = (await call('syncSkillAssemble', {
    ...base,
    rootHash: scanned.rootHash,
    layout: scanned.layout,
    entries: scanned.skills.map(s => ({ name: s.name, hash: s.packed.hash })),
    meta: scanned.meta.map(m => ({ path: m.path, data: m.data.toString('base64') })),
  })) as { rootPath: string };

  return {
    rootPath: assembled.rootPath,
    rootHash: scanned.rootHash,
    totalSkills: scanned.skills.length,
    transferredSkills,
    cachedSkills: scanned.skills.length - transferredSkills,
    transferredBytes,
    elapsedMs: Math.round(performance.now() - started),
  };
}

export async function deliverBundleFile(
  call: SkillRpcCall,
  filePath: string,
  options?: { name?: string; extraMeta?: Record<string, unknown> },
): Promise<{ path: string; hash: string; bytes: number }> {
  const data = readFileSync(filePath);
  if (data.length > MAX_META_FILE_BYTES) throw new Error(`file too large: ${filePath}`);
  const hash = createHash('sha256').update(data).digest('hex');
  const name = options?.name ?? basename(filePath);
  const res = (await call('syncBundleFile', {
    ...(options?.extraMeta ?? {}),
    hash,
    name,
    data: data.toString('base64'),
  })) as { path: string };
  return { path: res.path, hash, bytes: data.length };
}

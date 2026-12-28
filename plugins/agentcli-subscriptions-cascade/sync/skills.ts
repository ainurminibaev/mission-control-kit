// 0.7.0: поштучная доставка навыков и инструкций на машину ступени по хешу содержимого.
// Работает без SSH (поверх хост-RPC BB), не доверяет имени каталога как хешу, пропускает
// битые навыки поштучно, не трогает личные каталоги ступени (~/.claude, ~/.codex, ~/.gemini)
// и не переносит секреты/настройки.
import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

export const SKILL_CHUNK_BYTES = 1024 * 1024; // 1 МБ
export const MAX_SKILL_BYTES = 64 * 1024 * 1024; // 64 МБ на один навык (design-studio ~23 МБ)
export const MAX_META_FILE_BYTES = 2 * 1024 * 1024; // 2 МБ на метаданные / инструкцию
export const DEFAULT_DELIVERY_DEADLINE_MS = 15_000; // 15 с на холодную доставку в одном ходе
export const DEFAULT_CACHE_MAX_AGE_MS = 14 * 24 * 3600_000; // 14 дней
const STALE_TMP_MS = 3600_000; // 1 час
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
  /** BB `skill-tree:<64hex>` из `catalog.json` (если корень — глобальный каталог BB). */
  treeHash?: string;
}

export interface SkippedSkill {
  name: string;
  reason: string;
}

export interface ScannedSkillRoot {
  rootDir: string;
  layout: 'plugin' | 'flat';
  rootHash: string;
  skills: ScannedSkill[];
  skipped: SkippedSkill[];
  meta: Array<{ path: string; data: Buffer }>;
}

export interface SkillDeliveryReport {
  rootPath: string;
  rootHash: string;
  layout: 'plugin' | 'flat';
  totalSkills: number;
  transferredSkills: number;
  cachedSkills: number;
  seededFromBb?: number;
  transferredBytes: number;
  elapsedMs: number;
  partial: boolean;
  deliveredNames: string[];
  skipped: SkippedSkill[];
}

export interface PersonalBundles {
  skillDirs: string[];
  instructionFiles: string[];
}

export interface InstructionHashes {
  claude: string | null;
  codex: string | null;
  gemini: Record<string, string>;
}

export interface SkillCacheGcResult {
  removedRoots: number;
  removedSkills: number;
  removedFiles: number;
  removedTmp: number;
  keptRoots: number;
  keptSkills: number;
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

function computeRootHash(
  layout: 'plugin' | 'flat',
  entries: ReadonlyArray<{ name: string; hash: string }>,
  meta: ReadonlyArray<{ path: string; data: Buffer }>,
): string {
  const rootHasher = createHash('sha256');
  rootHasher.update(`layout:${layout}\n`);
  for (const s of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    rootHasher.update(`skill:${s.name}:${s.hash}\n`);
  }
  for (const m of [...meta].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    const mh = createHash('sha256').update(m.data).digest('hex');
    rootHasher.update(`meta:${m.path}:${mh}\n`);
  }
  return rootHasher.digest('hex');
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

/**
 * Сканирует корень навыков (BB plugin-dir `skills/<name>` или плоскую папку `<name>`).
 * Папка без SKILL.md навыком не считается; битый навык (внешний симлинк, превышение лимита и др.)
 * пропускается поштучно с записью в `skipped`, не роняя весь корень.
 */
export function scanSkillRoot(rootDir: string, options?: { asPlugin?: boolean }): ScannedSkillRoot {
  const nested = join(rootDir, 'skills');
  const sourceLayout: 'plugin' | 'flat' = existsSync(nested) && statSync(nested).isDirectory() ? 'plugin' : 'flat';
  const layout: 'plugin' | 'flat' = options?.asPlugin ? 'plugin' : sourceLayout;
  const skillsContainer = sourceLayout === 'plugin' ? nested : rootDir;

  const skills: ScannedSkill[] = [];
  const skipped: SkippedSkill[] = [];
  const entries = readdirSync(skillsContainer).sort();
  for (const name of entries) {
    if (name.startsWith('.') || name === 'node_modules') continue;
    const full = join(skillsContainer, name);
    try {
      const st = statSync(full);
      if (!st.isDirectory()) continue;
    } catch (err) {
      skipped.push({ name, reason: err instanceof Error ? err.message : String(err) });
      continue;
    }
    if (!existsSync(join(full, 'SKILL.md'))) {
      skipped.push({ name, reason: 'no SKILL.md' });
      continue;
    }
    try {
      assertSafeSkillName(name);
      skills.push({ name, dir: full, packed: packSkillDir(full) });
    } catch (err) {
      skipped.push({ name, reason: err instanceof Error ? err.message : String(err) });
    }
  }

  const meta: Array<{ path: string; data: Buffer }> = [];
  const treeHashByName = new Map<string, string>();
  if (sourceLayout === 'plugin') {
    for (const rel of ['catalog.json', '.claude-plugin/plugin.json']) {
      const full = join(rootDir, ...rel.split('/'));
      if (existsSync(full) && statSync(full).isFile()) {
        const data = readFileSync(full);
        if (data.length <= MAX_META_FILE_BYTES) {
          meta.push({ path: rel, data });
          if (rel === 'catalog.json') {
            try {
              const cat = JSON.parse(data.toString('utf8')) as { skills?: Array<{ name?: unknown; sourceRootPath?: unknown }> };
              if (Array.isArray(cat?.skills)) {
                for (const s of cat.skills) {
                  if (typeof s?.name === 'string' && typeof s?.sourceRootPath === 'string' && s.sourceRootPath.startsWith('skill-tree:')) {
                    const th = s.sourceRootPath.slice('skill-tree:'.length);
                    if (SHA256_RE.test(th)) treeHashByName.set(s.name, th);
                  }
                }
              }
            } catch { /* неизвестный формат catalog.json — игнорируем терпимо */ }
          }
        }
      }
    }
  }
  for (const s of skills) {
    const th = treeHashByName.get(s.name);
    if (th) s.treeHash = th;
  }
  if (layout === 'plugin' && !meta.some(m => m.path === '.claude-plugin/plugin.json')) {
    const manifest = JSON.stringify({
      name: 'cascade-personal-skills',
      version: '0.7.0',
      description: 'Personal skills delivered from thread machine by Subscriptions Cascade',
    }, null, 2);
    meta.push({ path: '.claude-plugin/plugin.json', data: Buffer.from(`${manifest}\n`, 'utf8') });
  }

  const rootHash = computeRootHash(layout, skills.map(s => ({ name: s.name, hash: s.packed.hash })), meta);
  return { rootDir, layout, rootHash, skills, skipped, meta };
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

function hashNormalizedText(text: string): string {
  return createHash('sha256').update(text.trim(), 'utf8').digest('hex');
}

/** Возвращает только sha256 личных файлов инструкций машины (без содержимого — для дедупликации). */
export function localInstructionHashes(homeDir: string = homedir()): InstructionHashes {
  const readHash = (p: string): string | null => {
    try {
      if (!existsSync(p) || !statSync(p).isFile()) return null;
      const text = readFileSync(p, 'utf8').trim();
      return text ? hashNormalizedText(text) : null;
    } catch { return null; }
  };
  const gemini: Record<string, string> = {};
  const rulesDir = join(homeDir, '.gemini', 'config', 'rules');
  try {
    if (existsSync(rulesDir) && statSync(rulesDir).isDirectory()) {
      for (const name of readdirSync(rulesDir).sort()) {
        if (!name.endsWith('.md')) continue;
        const h = readHash(join(rulesDir, name));
        if (h) gemini[name] = h;
      }
    }
  } catch { /* ignore */ }
  return {
    claude: readHash(join(homeDir, '.claude', 'CLAUDE.md')),
    codex: readHash(join(homeDir, '.codex', 'AGENTS.md')),
    gemini,
  };
}

/**
 * Читает личные инструкции машины треда для указанного CLI и исключает файлы,
 * которые уже идентичны на машине ступени (по sha256) — чтобы не было двойного текста.
 */
export function readPersonalInstructionsFor(
  provider: 'claude-code' | 'codex' | 'acp',
  stageHashes: InstructionHashes | null,
  homeDir: string = homedir(),
): { text: string; hash: string } | null {
  if (provider === 'claude-code' || provider === 'codex') {
    const file = provider === 'claude-code' ? join(homeDir, '.claude', 'CLAUDE.md') : join(homeDir, '.codex', 'AGENTS.md');
    try {
      if (!existsSync(file) || !statSync(file).isFile()) return null;
      const text = readFileSync(file, 'utf8').trim();
      if (!text) return null;
      const hash = hashNormalizedText(text);
      const stageHash = provider === 'claude-code' ? stageHashes?.claude : stageHashes?.codex;
      if (stageHash && stageHash === hash) return null; // на ступени уже точь-в-точь этот файл
      return { text, hash };
    } catch { return null; }
  }
  const rulesDir = join(homeDir, '.gemini', 'config', 'rules');
  const parts: string[] = [];
  try {
    if (existsSync(rulesDir) && statSync(rulesDir).isDirectory()) {
      for (const name of readdirSync(rulesDir).sort()) {
        if (!name.endsWith('.md')) continue;
        const full = join(rulesDir, name);
        if (!statSync(full).isFile()) continue;
        const text = readFileSync(full, 'utf8').trim();
        if (!text) continue;
        const hash = hashNormalizedText(text);
        if (stageHashes?.gemini?.[name] === hash) continue; // уже идентичен на ступени
        parts.push(text);
      }
    }
  } catch { /* ignore */ }
  if (parts.length === 0) return null;
  const combined = parts.join('\n\n');
  return { text: combined, hash: hashNormalizedText(combined) };
}

/** Читает frontmatter (name, description) из SKILL.md для списка личных навыков Neon. */
function parseSkillSummary(skillMdPath: string, fallbackName: string): { name: string; description: string } {
  try {
    const raw = readFileSync(skillMdPath, 'utf8').slice(0, 4096);
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(raw);
    if (fm) {
      const body = fm[1]!;
      const nameMatch = /^name:\s*(.+)$/mu.exec(body);
      const descMatch = /^description:\s*(.+)$/mu.exec(body);
      const clean = (s: string) => s.trim().replace(/^['"]|['"]$/gu, '');
      return {
        name: nameMatch ? clean(nameMatch[1]!) : fallbackName,
        description: descMatch ? clean(descMatch[1]!) : '',
      };
    }
  } catch { /* ignore */ }
  return { name: fallbackName, description: '' };
}

/** Формирует блок списка личных навыков для Neon (ACP) с путями в кеше машины ступени. */
export function formatPersonalSkillsBlock(
  delivered: ReadonlyArray<{ sourceDir: string; stageRoot: string; layout: 'plugin' | 'flat'; skillNames: readonly string[] }>,
): string | null {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const item of delivered) {
    if (!item.stageRoot) continue;
    const srcNested = join(item.sourceDir, 'skills');
    const srcContainer = existsSync(srcNested) && statSync(srcNested).isDirectory() ? srcNested : item.sourceDir;
    for (const dirName of item.skillNames) {
      if (seen.has(dirName)) continue;
      seen.add(dirName);
      const summary = parseSkillSummary(join(srcContainer, dirName, 'SKILL.md'), dirName);
      const stageMd = item.layout === 'plugin'
        ? join(item.stageRoot, 'skills', dirName, 'SKILL.md')
        : join(item.stageRoot, dirName, 'SKILL.md');
      lines.push(`- ${summary.name}${summary.description ? `: ${summary.description}` : ''} (SKILL.md: ${stageMd})`);
    }
  }
  if (lines.length === 0) return null;
  return `Available personal skills (from thread machine):\n${lines.join('\n')}`;
}

function resolveBbRuntimeSubdir(cacheRoot: string, subdir: 'skill-store' | 'global-skills', env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates: string[] = [];
  const fromPlugin = /^(.*)[\\/]plugins[\\/][^\\/]+[\\/]/u.exec(cacheRoot);
  if (fromPlugin?.[1]) candidates.push(join(fromPlugin[1], 'runtime', subdir));
  const cli = env.BB_CLI || '';
  const npmMatch = /^(.*)[\\/]npm[\\/]lib[\\/]node_modules[\\/]/u.exec(cli);
  const verMatch = /^(.*)[\\/]app-versions[\\/][^\\/]+[\\/]/u.exec(cli);
  const fromCli = npmMatch?.[1] ?? verMatch?.[1];
  if (fromCli) candidates.push(join(fromCli, 'runtime', subdir));
  for (const dir of candidates) {
    try {
      if (existsSync(dir) && statSync(dir).isDirectory()) return dir;
    } catch { /* ignore */ }
  }
  return null;
}

/** Находит каталог `<bbDataDir>/runtime/global-skills` на текущей машине (только для чтения). */
export function resolveBbGlobalSkillsDir(cacheRoot: string, env: NodeJS.ProcessEnv = process.env): string | null {
  return resolveBbRuntimeSubdir(cacheRoot, 'global-skills', env);
}

/** Находит каталог `<bbDataDir>/runtime/skill-store` на текущей машине (только для чтения). */
export function resolveBbSkillStoreDir(cacheRoot: string, env: NodeJS.ProcessEnv = process.env): string | null {
  return resolveBbRuntimeSubdir(cacheRoot, 'skill-store', env);
}

function copyVerifiedSkillToCache(cacheRoot: string, expectedHash: string, sourceDir: string): boolean {
  try {
    if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory() || !existsSync(join(sourceDir, 'SKILL.md'))) return false;
    const packed = packSkillDir(sourceDir);
    if (packed.hash !== expectedHash) return false;
    const skillsBase = join(cacheRoot, 'skills');
    const finalDir = join(skillsBase, expectedHash);
    if (existsSync(finalDir)) return true;
    const tmpBase = join(cacheRoot, 'tmp');
    mkdirSync(tmpBase, { recursive: true });
    mkdirSync(skillsBase, { recursive: true });
    const unpackTmp = join(tmpBase, `seed-${expectedHash}-${randomUUID()}.dir`);
    try {
      unpackSkillArchive(packed.archive, expectedHash, unpackTmp);
      try {
        renameSync(unpackTmp, finalDir);
      } catch (err) {
        if (existsSync(finalDir)) rmSync(unpackTmp, { recursive: true, force: true });
        else throw err;
      }
      return true;
    } catch {
      rmSync(unpackTmp, { recursive: true, force: true });
      return false;
    }
  } catch {
    return false;
  }
}

/**
 * 0.8.0: приоритет 1 — локальный `runtime/skill-store/<treeHash>/{.complete, manifest.json, content}` на ступени.
 * Требует `.complete` и валидный `manifest.json` с совпадающим `treeHash`; сверяет реальный `sha256`
 * содержимого при копировании в наш кеш. Папки BB не меняет и симлинками на них не ссылается.
 */
function seedSkillsFromSkillStore(
  cacheRoot: string,
  missing: Set<string>,
  bbSkillStoreDir: string | null,
  treeHashes?: Readonly<Record<string, string>> | null,
): string[] {
  if (!bbSkillStoreDir || missing.size === 0 || !treeHashes) return [];
  const seeded: string[] = [];
  try {
    if (!existsSync(bbSkillStoreDir) || !statSync(bbSkillStoreDir).isDirectory()) return [];
  } catch {
    return [];
  }
  for (const expectedHash of [...missing]) {
    const treeHash = treeHashes[expectedHash];
    if (!treeHash || !SHA256_RE.test(treeHash)) continue;
    const entryDir = join(bbSkillStoreDir, treeHash);
    try {
      if (!existsSync(join(entryDir, '.complete'))) continue;
      const manifestPath = join(entryDir, 'manifest.json');
      if (!existsSync(manifestPath)) continue;
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { treeHash?: unknown; files?: unknown };
      if (manifest?.treeHash !== treeHash || !Array.isArray(manifest.files)) continue;
      const contentDir = join(entryDir, 'content');
      if (copyVerifiedSkillToCache(cacheRoot, expectedHash, contentDir)) {
        missing.delete(expectedHash);
        seeded.push(expectedHash);
      }
    } catch {
      // Неизвестный формат или битый manifest.json — пропускаем терпимо.
    }
  }
  return seeded;
}

/**
 * 0.8.0: ищет недостающие хеши навыков в локальном хранилище BB (`runtime/global-skills/<snap>/skills/<name>`).
 * Читает терпимо (нет папки или другой формат — 0 ошибок), ничего не меняет в папках BB,
 * не ссылается на них симлинками, а копирует совпавшие по проверенному sha256 в наш кеш `cacheRoot/skills/<hash>`.
 */
function seedSkillsFromBbStore(
  cacheRoot: string,
  missing: Set<string>,
  bbGlobalSkillsDir: string | null,
  onlyNames?: ReadonlySet<string> | null,
): string[] {
  if (!bbGlobalSkillsDir || missing.size === 0) return [];
  const seeded: string[] = [];
  let snapshots: Array<{ path: string; mtimeMs: number }> = [];
  try {
    if (!existsSync(bbGlobalSkillsDir) || !statSync(bbGlobalSkillsDir).isDirectory()) return [];
    for (const name of readdirSync(bbGlobalSkillsDir)) {
      const snapPath = join(bbGlobalSkillsDir, name);
      try {
        const st = statSync(snapPath);
        if (st.isDirectory()) snapshots.push({ path: snapPath, mtimeMs: st.mtimeMs });
      } catch { /* ignore */ }
    }
  } catch {
    return [];
  }
  // Проверяем до 2 самых свежих снимков BB (обычно совпадения в последнем).
  snapshots.sort((a, b) => b.mtimeMs - a.mtimeMs);
  snapshots = snapshots.slice(0, 2);

  const tmpBase = join(cacheRoot, 'tmp');
  const skillsBase = join(cacheRoot, 'skills');

  for (const snap of snapshots) {
    if (missing.size === 0) break;
    const container = existsSync(join(snap.path, 'skills')) ? join(snap.path, 'skills') : snap.path;
    let skillDirs: string[] = [];
    try {
      if (!statSync(container).isDirectory()) continue;
      skillDirs = onlyNames && onlyNames.size > 0
        ? [...onlyNames].filter(n => existsSync(join(container, n)))
        : readdirSync(container);
    } catch { continue; }

    for (const skillName of skillDirs) {
      if (missing.size === 0) break;
      if (skillName.startsWith('.')) continue;
      const full = join(container, skillName);
      try {
        if (!statSync(full).isDirectory() || !existsSync(join(full, 'SKILL.md'))) continue;
        const packed = packSkillDir(full);
        if (!missing.has(packed.hash)) continue;
        const finalDir = join(skillsBase, packed.hash);
        if (!existsSync(finalDir)) {
          mkdirSync(tmpBase, { recursive: true });
          mkdirSync(skillsBase, { recursive: true });
          const unpackTmp = join(tmpBase, `seed-${packed.hash}-${randomUUID()}.dir`);
          try {
            // Копия в наш кеш с проверкой sha256 (никаких ссылок на папку BB).
            unpackSkillArchive(packed.archive, packed.hash, unpackTmp);
            try {
              renameSync(unpackTmp, finalDir);
            } catch (err) {
              if (existsSync(finalDir)) rmSync(unpackTmp, { recursive: true, force: true });
              else throw err;
            }
          } catch {
            rmSync(unpackTmp, { recursive: true, force: true });
            continue;
          }
        }
        missing.delete(packed.hash);
        seeded.push(packed.hash);
      } catch {
        // Нечитаемый или нестандартный каталог BB — пропускаем терпимо.
      }
    }
  }
  return seeded;
}

// ---- Хост-обработчики на стороне машины ступени ----

export async function skillHas(
  cacheRoot: string,
  hashes: readonly string[],
  options?: { bbSkillStoreDir?: string | null; bbGlobalSkillsDir?: string | null; names?: readonly string[]; treeHashes?: Readonly<Record<string, string>> },
): Promise<{ present: string[]; cacheRoot: string; seededFromBb: number }> {
  const skillsBase = join(cacheRoot, 'skills');
  const present: string[] = [];
  const missing = new Set<string>();
  for (const h of hashes) {
    if (!SHA256_RE.test(h)) continue;
    const dir = join(skillsBase, h);
    if (existsSync(dir)) present.push(h);
    else missing.add(h);
  }
  let seededFromBb = 0;
  if (missing.size > 0) {
    // 1. Сначала runtime/skill-store/<treeHash> (готовый кеш BB по содержимому, O(1)).
    const storeDir = options?.bbSkillStoreDir !== undefined
      ? options.bbSkillStoreDir
      : resolveBbSkillStoreDir(cacheRoot);
    const fromStore = seedSkillsFromSkillStore(cacheRoot, missing, storeDir, options?.treeHashes);
    seededFromBb += fromStore.length;
    for (const h of fromStore) present.push(h);
  }
  if (missing.size > 0) {
    // 2. Затем runtime/global-skills/<catalogHash>/skills/<name>.
    const bbDir = options?.bbGlobalSkillsDir !== undefined
      ? options.bbGlobalSkillsDir
      : resolveBbGlobalSkillsDir(cacheRoot);
    const onlyNames = options?.names?.length ? new Set(options.names) : null;
    const seeded = seedSkillsFromBbStore(cacheRoot, missing, bbDir, onlyNames);
    seededFromBb += seeded.length;
    for (const h of seeded) present.push(h);
  }
  return { present, cacheRoot, seededFromBb };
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

  const archive = readFileSync(partFile);
  rmSync(partFile, { force: true });
  const unpackTmp = join(tmpBase, `${input.hash}-${input.uploadId}-${randomUUID()}.dir`);
  try {
    unpackSkillArchive(archive, input.hash, unpackTmp);
    mkdirSync(join(cacheRoot, 'skills'), { recursive: true });
    try {
      renameSync(unpackTmp, finalDir);
    } catch (err) {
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

function touchLastUsed(rootDir: string): void {
  const marker = join(rootDir, '.last-used');
  try {
    const now = new Date();
    if (existsSync(marker)) utimesSync(marker, now, now);
    else writeFileSync(marker, `${now.toISOString()}\n`, { mode: 0o644 });
  } catch { /* ignore */ }
}

function linkOrCopyDir(src: string, dst: string): void {
  mkdirSync(dst, { recursive: true });
  for (const name of readdirSync(src)) {
    const from = join(src, name);
    const to = join(dst, name);
    const st = lstatSync(from);
    if (st.isDirectory()) {
      linkOrCopyDir(from, to);
    } else if (st.isFile()) {
      try { linkSync(from, to); } catch { cpSync(from, to); }
    } else {
      cpSync(from, to, { recursive: true });
    }
  }
}

export async function skillAssemble(cacheRoot: string, input: SkillAssembleInput): Promise<{ rootPath: string }> {
  assertSafeHash(input.rootHash, 'rootHash');
  const finalRoot = join(cacheRoot, 'roots', input.rootHash);
  if (existsSync(finalRoot)) {
    touchLastUsed(finalRoot);
    return { rootPath: finalRoot };
  }

  const tmpBase = join(cacheRoot, 'tmp');
  mkdirSync(tmpBase, { recursive: true });
  const stageTmp = join(tmpBase, `root-${input.rootHash}-${randomUUID()}`);
  const skillsContainer = input.layout === 'plugin' ? join(stageTmp, 'skills') : stageTmp;

  try {
    mkdirSync(skillsContainer, { recursive: true });
    const entryHashes: string[] = [];
    for (const entry of input.entries) {
      assertSafeSkillName(entry.name);
      assertSafeHash(entry.hash, `skill hash (${entry.name})`);
      const src = join(cacheRoot, 'skills', entry.hash);
      if (!existsSync(src)) throw new Error(`missing cached skill ${entry.name} (${entry.hash})`);
      entryHashes.push(entry.hash);
      const dst = join(skillsContainer, entry.name);
      if (input.layout === 'plugin') {
        // Hardlink tree (0 extra disk space, regular files so `claude plugin validate` reads skills natively).
        linkOrCopyDir(src, dst);
      } else {
        try {
          symlinkSync(src, dst, 'dir');
        } catch {
          cpSync(src, dst, { recursive: true });
        }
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
    writeFileSync(join(stageTmp, '.entries.json'), JSON.stringify([...new Set(entryHashes)]), { mode: 0o644 });
    touchLastUsed(stageTmp);

    mkdirSync(join(cacheRoot, 'roots'), { recursive: true });
    try {
      renameSync(stageTmp, finalRoot);
    } catch (err) {
      if (existsSync(finalRoot)) {
        rmSync(stageTmp, { recursive: true, force: true });
        touchLastUsed(finalRoot);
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
  if (existsSync(target)) {
    try { const now = new Date(); utimesSync(dir, now, now); } catch { /* ignore */ }
    return { path: target };
  }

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

/**
 * Уборка кеша на машине ступени (0.7.0): удаляет корни/навыки/файлы старше `maxAgeMs` (по умолчанию 14 дней),
 * не трогает корни из `liveRootHashes` и никогда не удаляет навыки, на которые ссылается хотя бы один
 * оставшийся корень (исключает битые симлинки).
 */
export function skillCacheGc(
  cacheRoot: string,
  options?: { maxAgeMs?: number; now?: number; liveRootHashes?: readonly string[] },
): SkillCacheGcResult {
  const maxAgeMs = options?.maxAgeMs ?? DEFAULT_CACHE_MAX_AGE_MS;
  const now = options?.now ?? Date.now();
  const live = new Set(options?.liveRootHashes ?? []);
  const res: SkillCacheGcResult = { removedRoots: 0, removedSkills: 0, removedFiles: 0, removedTmp: 0, keptRoots: 0, keptSkills: 0 };

  const referencedSkills = new Set<string>();
  const rootsDir = join(cacheRoot, 'roots');
  if (existsSync(rootsDir)) {
    for (const rootHash of readdirSync(rootsDir)) {
      const rootPath = join(rootsDir, rootHash);
      try {
        const marker = join(rootPath, '.last-used');
        const mtime = existsSync(marker) ? statSync(marker).mtimeMs : statSync(rootPath).mtimeMs;
        if (!live.has(rootHash) && now - mtime > maxAgeMs) {
          rmSync(rootPath, { recursive: true, force: true });
          res.removedRoots += 1;
          continue;
        }
        res.keptRoots += 1;
        // Collect all referenced skill hashes so surviving roots never get dangling symlinks.
        const entriesFile = join(rootPath, '.entries.json');
        if (existsSync(entriesFile)) {
          try {
            const hashes = JSON.parse(readFileSync(entriesFile, 'utf8')) as unknown;
            if (Array.isArray(hashes)) for (const h of hashes) if (typeof h === 'string') referencedSkills.add(h);
          } catch { /* fallback to symlink scan below */ }
        }
        const container = existsSync(join(rootPath, 'skills')) ? join(rootPath, 'skills') : rootPath;
        for (const name of readdirSync(container)) {
          const item = join(container, name);
          try {
            if (lstatSync(item).isSymbolicLink()) {
              const target = readlinkSync(item);
              const base = basename(target);
              if (SHA256_RE.test(base)) referencedSkills.add(base);
            }
          } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    }
  }

  const skillsDir = join(cacheRoot, 'skills');
  if (existsSync(skillsDir)) {
    for (const skillHash of readdirSync(skillsDir)) {
      const skillPath = join(skillsDir, skillHash);
      try {
        if (referencedSkills.has(skillHash)) {
          res.keptSkills += 1;
          continue;
        }
        const mtime = statSync(skillPath).mtimeMs;
        if (now - mtime > maxAgeMs) {
          rmSync(skillPath, { recursive: true, force: true });
          res.removedSkills += 1;
        } else {
          res.keptSkills += 1;
        }
      } catch { /* ignore */ }
    }
  }

  const filesDir = join(cacheRoot, 'files');
  if (existsSync(filesDir)) {
    for (const hash of readdirSync(filesDir)) {
      const fileDir = join(filesDir, hash);
      try {
        if (now - statSync(fileDir).mtimeMs > maxAgeMs) {
          rmSync(fileDir, { recursive: true, force: true });
          res.removedFiles += 1;
        }
      } catch { /* ignore */ }
    }
  }

  const tmpDir = join(cacheRoot, 'tmp');
  if (existsSync(tmpDir)) {
    for (const name of readdirSync(tmpDir)) {
      const p = join(tmpDir, name);
      try {
        if (now - statSync(p).mtimeMs > STALE_TMP_MS) {
          rmSync(p, { recursive: true, force: true });
          res.removedTmp += 1;
        }
      } catch { /* ignore */ }
    }
  }

  return res;
}

// ---- Оркестратор доставки (вызывается запускателем / клиентом) ----

export type SkillRpcCall = (method: string, input: Record<string, unknown>) => Promise<unknown>;

export interface DeliverSkillRootOptions {
  chunkBytes?: number;
  extraMeta?: Record<string, unknown>;
  /** Собрать корень как валидный `--plugin-dir` Claude (с `.claude-plugin/plugin.json` и `skills/`). */
  asPlugin?: boolean;
  /** Предел времени на холодную доставку (мс); по истечении собирается частичный корень из уже доставленных. */
  deadlineMs?: number;
  /** Вызывается один раз, только если есть недостающие навыки (для заметки в ленте). */
  onTransferStart?: (info: { missing: number; bytes: number }) => void;
}

/**
 * Один предел времени на все корни навыков хода: возвращает остаток для очередного корня.
 * Не меньше 1 мс — 0 означал бы «без предела».
 */
export function deliveryBudget(totalMs: number, now: () => number = () => performance.now()): () => number {
  const end = now() + totalMs;
  return () => Math.max(1, end - now());
}

export async function deliverSkillRoot(
  call: SkillRpcCall,
  sourceDir: string,
  options?: DeliverSkillRootOptions,
): Promise<SkillDeliveryReport> {
  const started = performance.now();
  const scanned = scanSkillRoot(sourceDir, { asPlugin: options?.asPlugin });
  const chunkSize = options?.chunkBytes ?? SKILL_CHUNK_BYTES;
  const base = options?.extraMeta ?? {};
  const deadlineMs = options?.deadlineMs;

  const hashes = scanned.skills.map(s => s.packed.hash);
  const names = scanned.skills.map(s => s.name);
  const treeHashes: Record<string, string> = {};
  for (const s of scanned.skills) if (s.treeHash) treeHashes[s.packed.hash] = s.treeHash;
  const hasRes = (await call('syncSkillHas', {
    ...base,
    hashes,
    names,
    ...(Object.keys(treeHashes).length > 0 ? { treeHashes } : {}),
  })) as { present: string[]; seededFromBb?: number };
  const presentSet = new Set(hasRes.present ?? []);
  const seededFromBb = typeof hasRes.seededFromBb === 'number' ? hasRes.seededFromBb : 0;

  // Сортируем недостающие от меньших к большим: мелкие навыки успевают приехать первыми до лимита времени.
  const missing = scanned.skills
    .filter(s => !presentSet.has(s.packed.hash))
    .sort((a, b) => a.packed.archive.length - b.packed.archive.length);

  if (missing.length > 0 && options?.onTransferStart) {
    const bytes = missing.reduce((acc, s) => acc + s.packed.archive.length, 0);
    options.onTransferStart({ missing: missing.length, bytes });
  }

  let transferredSkills = 0;
  let transferredBytes = 0;
  let partial = false;
  const readySet = new Set(presentSet);

  for (const skill of missing) {
    if (deadlineMs && deadlineMs > 0 && performance.now() - started >= deadlineMs) {
      partial = true;
      break;
    }
    const uploadId = randomUUID().replace(/-/gu, '');
    const buf = skill.packed.archive;
    let skillComplete = true;
    for (let offset = 0; offset < buf.length; offset += chunkSize) {
      if (offset > 0 && deadlineMs && deadlineMs > 0 && performance.now() - started >= deadlineMs) {
        partial = true;
        skillComplete = false;
        break;
      }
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
    if (!skillComplete) break;
    readySet.add(skill.packed.hash);
    transferredSkills += 1;
    transferredBytes += buf.length;
  }

  const readySkills = scanned.skills.filter(s => readySet.has(s.packed.hash));
  const finalRootHash = partial
    ? computeRootHash(scanned.layout, readySkills.map(s => ({ name: s.name, hash: s.packed.hash })), scanned.meta)
    : scanned.rootHash;

  const assembled = (await call('syncSkillAssemble', {
    ...base,
    rootHash: finalRootHash,
    layout: scanned.layout,
    entries: readySkills.map(s => ({ name: s.name, hash: s.packed.hash })),
    meta: scanned.meta.map(m => ({ path: m.path, data: m.data.toString('base64') })),
  })) as { rootPath?: string } | null;
  if (!assembled?.rootPath) throw new Error('stageSkillAssemble returned no rootPath');

  return {
    rootPath: assembled.rootPath,
    rootHash: finalRootHash,
    layout: scanned.layout,
    totalSkills: scanned.skills.length,
    transferredSkills,
    cachedSkills: presentSet.size,
    ...(seededFromBb > 0 ? { seededFromBb } : {}),
    transferredBytes,
    elapsedMs: Math.round(performance.now() - started),
    partial,
    deliveredNames: readySkills.map(s => s.name),
    skipped: scanned.skipped,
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

export async function deliverBundleText(
  call: SkillRpcCall,
  text: string,
  name: string,
  options?: { extraMeta?: Record<string, unknown> },
): Promise<{ path: string; hash: string; bytes: number }> {
  const data = Buffer.from(text, 'utf8');
  if (data.length > MAX_META_FILE_BYTES) throw new Error(`bundle text too large: ${name}`);
  const hash = createHash('sha256').update(data).digest('hex');
  const res = (await call('syncBundleFile', {
    ...(options?.extraMeta ?? {}),
    hash,
    name,
    data: data.toString('base64'),
  })) as { path: string };
  return { path: res.path, hash, bytes: data.length };
}

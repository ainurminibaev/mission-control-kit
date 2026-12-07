// Реализация хост-операций синхронизации (sync/contract.ts) на node.
// Выполняется в хост-воркере плагина на каждой машине. Команды — без
// оболочки (execFile), пути проверяются, чужое за пределами корня не трогаем.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, appendFile, chmod, copyFile, cp, lstat, mkdir, readdir, readFile, readlink, rename, rm, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join, posix, resolve } from 'node:path';

export interface ExecOutput { exitCode: number | null; stdout: string; stderr: string }

export function run(file: string, args: readonly string[], options: { timeoutMs: number; env?: NodeJS.ProcessEnv } = { timeoutMs: 30_000 }): Promise<ExecOutput> {
  return new Promise(done => {
    execFile(file, [...args], { timeout: options.timeoutMs, maxBuffer: 32 * 1024 * 1024, env: options.env ?? process.env }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : null) : 0;
      done({ exitCode: code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') || (error && code === null ? error.message : '') });
    });
  });
}

export function expandHome(path: string): string {
  return path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
}

const exists = (path: string) => access(path, constants.F_OK).then(() => true, () => false);

/** Где искать mutagen: PATH воркера может не содержать ~/.local/bin и Homebrew. */
export function mutagenCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs = [...(env.PATH ?? '').split(delimiter), join(homedir(), '.local/bin'), '/usr/local/bin', '/opt/homebrew/bin'];
  return [...new Set(dirs.filter(Boolean))].map(dir => join(dir, process.platform === 'win32' ? 'mutagen.exe' : 'mutagen'));
}

export async function checkWorktree(root: string) {
  const marker = await lstat(join(root, '.git')).catch(() => null);
  if (!marker?.isFile()) return { exists: false };
  const out = await run('git', ['-C', root, 'rev-parse', '--show-toplevel'], { timeoutMs: 5_000 });
  return { exists: out.exitCode === 0 && out.stdout.trimEnd() === root };
}

export async function locateMutagen(): Promise<string | null> {
  for (const candidate of mutagenCandidates()) if (await exists(candidate)) return candidate;
  return null;
}

export async function mutagen(args: readonly string[], timeoutMs: number): Promise<ExecOutput & { seconds: number; binary: string | null }> {
  const binary = await locateMutagen();
  if (!binary) return { exitCode: null, stdout: '', stderr: 'mutagen не установлен на машине (запустите мастер «Настроить»)', seconds: 0, binary: null };
  const started = performance.now();
  // ssh для транспорта Mutagen берётся из PATH: добавляем системные каталоги.
  const env = { ...process.env, PATH: [process.env.PATH, '/usr/bin', '/bin', '/usr/local/bin', dirname(binary)].filter(Boolean).join(delimiter) };
  const out = await run(binary, args, { timeoutMs, env });
  return { ...out, seconds: (performance.now() - started) / 1000, binary };
}

// ---- Исключения (подмножество синтаксиса Mutagen) ----

function globToRegExp(glob: string): RegExp {
  let source = '';
  // 0.6.4: `**` — как в Mutagen (doublestar): `**/` — ноль и больше каталогов, `**` — что угодно.
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]!;
    if (glob.startsWith('**/', i)) { source += '(?:.*/)?'; i += 2; continue; }
    if (glob.startsWith('**', i)) { source += '.*'; i += 1; continue; }
    source += ch === '*' ? '[^/]*' : ch === '?' ? '[^/]' : ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

export type IgnoreMatcher = (relPath: string, directory?: boolean) => boolean;

/**
 * Образец без «/» совпадает с именем на любой глубине (`node_modules`, `.env.*`),
 * образец с «/» — путь от корня (`/dist`, `build/out`). `!` не поддерживается и пропускается.
 */
export function ignoreMatcher(patterns: readonly string[]): IgnoreMatcher {
  const rules = patterns.flatMap(raw => {
    const value = raw.trim();
    const pattern = value.replace(/\/+$/u, '');
    if (!pattern || pattern.startsWith('!') || pattern.startsWith('#')) return [];
    return [{ anchored: pattern.includes('/'), directory: value.endsWith('/'), re: globToRegExp(pattern.replace(/^\/+/u, '')) }];
  });
  return (relPath, directory = false) => {
    const name = relPath.slice(relPath.lastIndexOf('/') + 1);
    return rules.some(rule => (!rule.directory || directory) && rule.re.test(rule.anchored ? relPath : name));
  };
}

// Путь исключён сам или через исключённый каталог-предок (`sub/.git/HEAD` под шаблоном вложенного .git).
export function ignoredPath(match: IgnoreMatcher, relPath: string): boolean {
  const parts = relPath.split('/');
  for (let i = 1; i <= parts.length; i += 1) if (match(parts.slice(0, i).join('/'), i < parts.length)) return true;
  return false;
}

export interface Entry { size: number; mtimeMs: number; mode: number; link?: string }

/** Обход дерева: файлы и ссылки (каталоги не записываются). Исключённое не заходит в снимок. */
export async function walk(root: string, ignores: readonly string[], options: { skip?: (rel: string) => boolean } = {}): Promise<Map<string, Entry>> {
  const ignored = ignoreMatcher(ignores);
  const out = new Map<string, Entry>();
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop()!;
    let names: string[];
    try { names = await readdir(rel ? join(root, rel) : root); } catch { continue; }
    for (const name of names) {
      const childRel = rel ? `${rel}/${name}` : name;
      if (ignored(childRel) || options.skip?.(childRel)) continue;
      let info;
      try { info = await lstat(join(root, childRel)); } catch { continue; }
      if (info.isDirectory()) { if (!ignored(childRel, true)) stack.push(childRel); }
      else if (info.isSymbolicLink()) out.set(childRel, { size: 0, mtimeMs: Math.trunc(info.mtimeMs), mode: info.mode & 0o777, link: await readlink(join(root, childRel)).catch(() => '') });
      else if (info.isFile()) out.set(childRel, { size: info.size, mtimeMs: Math.trunc(info.mtimeMs), mode: info.mode & 0o777 });
    }
  }
  return out;
}

const snapshotFile = (dataDir: string, key: string) => join(dataDir, 'sync-snapshots', `${createHash('sha256').update(key).digest('hex').slice(0, 24)}.json`);

export async function writeSnapshot(dataDir: string, root: string, key: string, ignores: readonly string[]) {
  const started = performance.now();
  const entries = await walk(root, ignores);
  const file = snapshotFile(dataDir, key);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, JSON.stringify({ root, key, at: new Date().toISOString(), entries: Object.fromEntries(entries) }));
  await rename(`${file}.tmp`, file);
  return { entries: entries.size, seconds: (performance.now() - started) / 1000 };
}

async function readSnapshot(dataDir: string, key: string): Promise<Map<string, Entry> | null> {
  try {
    const parsed = JSON.parse(await readFile(snapshotFile(dataDir, key), 'utf8')) as { entries?: Record<string, Entry> };
    return new Map(Object.entries(parsed.entries ?? {}));
  } catch { return null; }
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

function same(a: Entry, b: Entry): boolean {
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.mode === b.mode && (a.link ?? null) === (b.link ?? null);
}

/**
 * Карантин опоздавших записей: всё, что изменилось на машине после конца её
 * прошлого хода, копируется в отдельную папку, удалённое — в `_deleted.txt`.
 * Само дерево не меняется: выравнивание по опоре делает реплика R.
 */
export async function quarantine(dataDir: string, root: string, key: string, ignores: readonly string[], quarantineBase: string) {
  const started = performance.now();
  const before = await readSnapshot(dataDir, key);
  if (!before) return { changed: 0, deleted: 0, dir: null, hadSnapshot: false, seconds: (performance.now() - started) / 1000 };
  const now = await walk(root, ignores);
  const changed = [...now].filter(([rel, entry]) => { const old = before.get(rel); return !old || !same(old, entry); }).map(([rel]) => rel);
  // Исключённое сейчас (исключения сменились после снимка) — не «удалено»: Mutagen его не трогает.
  const match = ignoreMatcher(ignores);
  const deleted = [...before.keys()].filter(rel => !now.has(rel) && !ignoredPath(match, rel));
  if (!changed.length && !deleted.length) return { changed: 0, deleted: 0, dir: null, hadSnapshot: true, seconds: (performance.now() - started) / 1000 };
  const dir = join(expandHome(quarantineBase), stamp());
  await mkdir(dir, { recursive: true });
  for (const rel of changed) {
    const from = join(root, rel);
    const to = join(dir, rel);
    await mkdir(dirname(to), { recursive: true });
    const entry = now.get(rel)!;
    if (entry.link !== undefined) await symlink(entry.link, to).catch(() => undefined);
    else await copyFile(from, to).catch(() => appendFile(join(dir, '_unreadable.txt'), `${rel}\n`));
  }
  if (deleted.length) await writeFile(join(dir, '_deleted.txt'), `${deleted.join('\n')}\n`);
  return { changed: changed.length, deleted: deleted.length, dir, hadSnapshot: true, seconds: (performance.now() - started) / 1000 };
}

/** Корень на исполнителе перед созданием сессий: чужое содержимое — в карантин целиком. */
export async function prepareBeta(dataDir: string, root: string, key: string, quarantineBase: string) {
  const names = await readdir(root).catch(() => null);
  if (names === null) {
    await mkdir(root, { recursive: true });
    return { created: true, movedTo: null };
  }
  if (!names.length || (await readSnapshot(dataDir, key))) return { created: false, movedTo: null };
  const movedTo = join(expandHome(quarantineBase), `${stamp()}-preexisting`);
  await mkdir(dirname(movedTo), { recursive: true });
  try {
    await rename(root, movedTo);
  } catch {
    await cp(root, movedTo, { recursive: true, verbatimSymlinks: true });
    await rm(root, { recursive: true, force: true });
  }
  await mkdir(root, { recursive: true });
  return { created: true, movedTo };
}

const isEnvName = (name: string) => name === '.env' || name.startsWith('.env.');

export async function envModes(root: string, ignores: readonly string[]) {
  const entries = await walk(root, ignores, { skip: rel => rel === '.git' || rel.startsWith('.git/') });
  return { files: [...entries].filter(([rel, e]) => e.link === undefined && isEnvName(rel.slice(rel.lastIndexOf('/') + 1))).map(([path, e]) => ({ path, mode: e.mode })) };
}

/** Относительный путь внутри корня, без «..» и абсолютных частей. */
export function safeRel(rel: string): string | null {
  const normalized = posix.normalize(rel.replace(/\\/g, '/'));
  if (!normalized || normalized === '.' || normalized.startsWith('/') || normalized === '..' || normalized.startsWith('../')) return null;
  return normalized;
}

/**
 * 0.4.6 (Д12): конфликт обычного файла (обе стороны писали один файл) — версия этой
 * машины уходит в карантин (`<quarantineBase>/<время>-conflict/<путь>`) и удаляется
 * из реплики: после flush Mutagen (two-way-safe: правка побеждает удаление) вернёт
 * версию опоры. `.git` не трогается — у него свои правила.
 */
export async function quarantineFiles(root: string, paths: readonly string[], quarantineBase: string) {
  const dir = join(expandHome(quarantineBase), `${stamp()}-conflict`);
  const moved: string[] = [];
  for (const raw of paths) {
    const rel = safeRel(raw);
    if (!rel || rel === '.git' || rel.startsWith('.git/')) continue;
    const source = join(root, rel);
    try { await lstat(source); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    const target = join(dir, rel);
    await mkdir(dirname(target), { recursive: true });
    // 0.6.14: перенос одним rename (папка на тысячи файлов — мгновенно); другой диск — копия и удаление.
    try {
      await rename(source, target);
    } catch {
      await cp(source, target, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
      await rm(source, { recursive: true, force: true });
    }
    moved.push(rel);
  }
  return { moved, dir: moved.length ? dir : null };
}

export async function chmodFiles(root: string, paths: readonly string[], mode: number) {
  const changed: string[] = [];
  for (const raw of paths) {
    const rel = safeRel(raw);
    if (!rel) continue;
    const info = await lstat(join(root, rel)).catch(() => null);
    if (!info?.isFile() || (info.mode & 0o777) === mode) continue;
    await chmod(join(root, rel), mode);
    changed.push(rel);
  }
  return { changed };
}

/** Живые процессы git, у которых рабочая папка внутри root (macOS — lsof, Linux — /proc). */
export async function gitRunningUnder(root: string): Promise<boolean> {
  const base = resolve(root);
  const inside = (cwd: string) => cwd === base || cwd.startsWith(`${base}/`);
  if (process.platform === 'linux') {
    const pids = (await readdir('/proc').catch(() => [] as string[])).filter(name => /^\d+$/.test(name));
    for (const pid of pids) {
      const comm = (await readFile(`/proc/${pid}/comm`, 'utf8').catch(() => '')).trim();
      if (comm !== 'git') continue;
      if (inside(await readlink(`/proc/${pid}/cwd`).catch(() => ''))) return true;
    }
    return false;
  }
  const out = await run('lsof', ['-a', '-c', 'git', '-d', 'cwd', '-Fn'], { timeoutMs: 10_000 });
  // lsof без совпадений возвращает 1; иной сбой — считаем, что git может работать.
  if (out.exitCode !== 0 && out.exitCode !== 1) return true;
  return out.stdout.split('\n').some(line => line.startsWith('n') && inside(line.slice(1)));
}

export async function gitLocks(root: string) {
  const gitDir = join(root, '.git');
  const locks: string[] = [];
  if (await exists(gitDir)) {
    const entries = await walk(gitDir, [], { skip: rel => rel === 'objects' });
    for (const rel of entries.keys()) if (rel.endsWith('.lock')) locks.push(`.git/${rel}`);
    // Lock в objects/pack — редкость, но проверяем без обхода всех объектов.
    for (const name of await readdir(join(gitDir, 'objects/pack')).catch(() => [] as string[])) if (name.endsWith('.lock')) locks.push(`.git/objects/pack/${name}`);
  }
  return { locks: locks.sort(), gitRunning: await gitRunningUnder(root) };
}

export async function removeGitFiles(root: string, paths: readonly string[]) {
  const removed: string[] = [];
  for (const raw of paths) {
    const rel = safeRel(raw);
    if (!rel || !rel.startsWith('.git/')) continue;
    try { await unlink(join(root, rel)); removed.push(rel); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return { removed };
}

// ---- Предохранитель папки проекта (0.4.2) ----

/** Каталоги, которые никогда не синхронизируются целиком (корень, системные, общие корни домов). */
const SYSTEM_ROOTS = new Set(['/', '/root', '/home', '/Users', '/etc', '/usr', '/var', '/opt', '/srv', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/proc', '/sys', '/dev', '/tmp', '/mnt', '/media', '/run', '/snap', '/private', '/System', '/Library', '/Applications', '/Volumes']);

/**
 * Опасная папка проекта по одному пути (чистая): корень, системный каталог, домашний
 * каталог (`/root`, `/home/<u>`, `/Users/example`, `$HOME`), общий путь каскада. null — путь допустим.
 */
export function riskyProjectPath(path: string, home: string | null = null): string | null {
  const p = resolve(path).replace(/\/+$/u, '') || '/';
  if (SYSTEM_ROOTS.has(p)) return p === '/root' ? 'домашний каталог' : 'корень или системный каталог';
  if (/^\/(home|Users)\/[^/]+$/u.test(p)) return 'домашний каталог';
  if (home && resolve(home) === p) return 'домашний каталог';
  if (p === '/opt/bbfs' || p === 'C:\\bbfs') return 'общий путь каскада';
  return null;
}

/**
 * 0.4.3: признаки домашнего каталога на верхнем уровне. Проектные `.claude/`, `.codex/`, `.bb/`,
 * `.secrets/` признаком НЕ являются (настройки агентов в репозитории — норма).
 * - сразу: `.ssh` (ключи), `.bb-machines` (данные BB машины);
 * - сочетание (не меньше двух): файлы оболочки и профиля пользователя.
 */
export const HOME_STRONG_MARKERS = ['.ssh', '.bb-machines'];
export const HOME_SOFT_MARKERS = ['.claude.json', '.bash_history', '.zsh_history', '.profile', '.bashrc', '.zshrc'];

/** Точный признак домашнего каталога по именам верхнего уровня (чистая); null — не похоже. */
export function homeMarker(names: readonly string[]): string | null {
  const set = new Set(names);
  const strong = HOME_STRONG_MARKERS.filter(n => set.has(n));
  if (strong.length) return `на верхнем уровне есть ${strong.join(', ')}`;
  const soft = HOME_SOFT_MARKERS.filter(n => set.has(n));
  if (set.has('.cache') && set.has('.local')) soft.push('.cache + .local');
  return soft.length >= 2 ? `на верхнем уровне файлы домашнего каталога: ${soft.join(', ')}` : null;
}

export interface ProjectInspection { ok: boolean; reason: string | null; files: number; bytes: number; truncated: boolean }

/**
 * Можно ли синхронизировать папку: путь, маркеры домашнего каталога на верхнем уровне,
 * объём без исключённого (обход останавливается на пределе — оценка за секунды).
 */
export async function inspectProjectFolder(root: string, ignores: readonly string[], limits: { maxFiles: number; maxBytes: number }): Promise<ProjectInspection> {
  const risky = riskyProjectPath(root, homedir());
  if (risky) return { ok: false, reason: `папка проекта ${resolve(root)} — ${risky}`, files: 0, bytes: 0, truncated: false };
  const top = await readdir(root).catch(() => [] as string[]);
  const marker = homeMarker(top);
  if (marker) return { ok: false, reason: `папка проекта ${resolve(root)} — домашний каталог: ${marker}`, files: 0, bytes: 0, truncated: false };
  const ignored = ignoreMatcher(ignores);
  let files = 0;
  let bytes = 0;
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop()!;
    let names: string[];
    try { names = await readdir(rel ? join(root, rel) : root); } catch { continue; }
    for (const name of names) {
      const r = rel ? `${rel}/${name}` : name;
      if (ignored(r)) continue;
      const st = await lstat(join(root, r)).catch(() => null);
      if (!st) continue;
      if (st.isDirectory()) { if (!ignored(r, true)) stack.push(r); continue; }
      files += 1;
      bytes += st.size;
      if (files > limits.maxFiles || bytes > limits.maxBytes) {
        return { ok: false, reason: `папка проекта больше предела синхронизации (${files > limits.maxFiles ? `> ${limits.maxFiles} файлов` : `> ${Math.round(limits.maxBytes / 1e9)} ГБ`})`, files, bytes, truncated: true };
      }
    }
  }
  return { ok: true, reason: null, files, bytes, truncated: false };
}

// ---- Bind mount на опоре ----

/** Точки монтирования из /proc/self/mountinfo (поле 5, с раскодированием \040 и т. п.). */
export function parseMountPoints(mountinfo: string): Set<string> {
  const decode = (s: string) => s.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));
  return new Set(mountinfo.split('\n').map(line => line.split(' ')[4]).filter((p): p is string => Boolean(p)).map(decode));
}

async function sameInode(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([stat(a).catch(() => null), stat(b).catch(() => null)]);
  return Boolean(x && y && x.dev === y.dev && x.ino === y.ino);
}

export async function ensureBindMount(source: string, target: string, deps: { mountinfo?: () => Promise<string>; mount?: (source: string, target: string) => Promise<ExecOutput> } = {}) {
  const started = performance.now();
  const seconds = () => (performance.now() - started) / 1000;
  const src = resolve(source);
  const dst = resolve(target);
  if (src === dst) return { status: 'same-path' as const, seconds: seconds() };
  if (!(await stat(src).catch(() => null))?.isDirectory()) throw new Error(`Нет папки проекта на опоре: ${src}`);
  if (process.platform !== 'linux' && !deps.mount) throw new Error(`Bind mount есть только на Linux: на опоре папка проекта должна лежать прямо в ${dst}`);
  const mounts = parseMountPoints(await (deps.mountinfo ?? (() => readFile('/proc/self/mountinfo', 'utf8')))());
  if (mounts.has(dst)) {
    if (await sameInode(src, dst)) return { status: 'already' as const, seconds: seconds() };
    throw new Error(`${dst} уже занят другим монтированием`);
  }
  await mkdir(dst, { recursive: true });
  if ((await readdir(dst)).length) {
    if (await sameInode(src, dst)) return { status: 'already' as const, seconds: seconds() };
    throw new Error(`${dst} не пуст и не связан с ${src}: не монтирую поверх`);
  }
  const out = await (deps.mount ?? ((s, t) => run('mount', ['--bind', s, t], { timeoutMs: 15_000 })))(src, dst);
  if (out.exitCode !== 0) throw new Error(`mount --bind: ${(out.stderr || out.stdout).trim().slice(0, 300)}`);
  if (!deps.mount && !(await sameInode(src, dst))) throw new Error(`После mount --bind ${dst} не указывает на ${src}`);
  return { status: 'mounted' as const, seconds: seconds() };
}

export async function removeBindMount(target: string, deps: { mountinfo?: () => Promise<string>; umount?: (args: string[]) => Promise<ExecOutput> } = {}) {
  const dst = resolve(target);
  let unmounted = false;
  const umount = deps.umount ?? (args => run('umount', args, { timeoutMs: 15_000 }));
  const mounted = async () => parseMountPoints(await (deps.mountinfo ?? (() => readFile('/proc/self/mountinfo', 'utf8').catch(() => '')))()).has(dst);
  if (process.platform === 'linux' || deps.mountinfo) {
    // 0.4.2: снимаем, пока точка смонтирована (bind mount мог быть сделан дважды); занята —
    // ленивое снятие (`-l`), а не молчаливый успех.
    for (let attempt = 0; attempt < 4 && await mounted(); attempt += 1) {
      const out = await umount(attempt < 2 ? [dst] : ['-l', dst]);
      if (out.exitCode === 0) unmounted = true;
      else if (attempt === 3) throw new Error(`umount: ${(out.stderr || out.stdout).trim().slice(0, 300)}`);
    }
    if (await mounted()) throw new Error(`${dst} всё ещё смонтирован после umount`);
  }
  const removed = await rmdir(dst).then(() => true, () => false);
  return { unmounted, removed };
}

// ---- Сборка брошенных реплик (gc) ----

/** Имя реплики единицы-worktree: `<проект>-w<8 hex>`; ничего другого gc не трогает. */
export const REPLICA_NAME = /^[A-Za-z0-9._-]+-w[0-9a-f]{8}$/u;

export async function listReplicas(base: string): Promise<{ names: string[] }> {
  const names = await readdir(base).catch(() => [] as string[]);
  const out: string[] = [];
  for (const name of names) {
    if (!REPLICA_NAME.test(name)) continue;
    const info = await lstat(join(base, name)).catch(() => null);
    if (info?.isDirectory()) out.push(name);
  }
  return { names: out.sort() };
}

async function isMountPoint(path: string): Promise<boolean> {
  if (process.platform === 'linux') {
    const mounts = parseMountPoints(await readFile('/proc/self/mountinfo', 'utf8').catch(() => ''));
    return mounts.has(path);
  }
  const [self, parent] = await Promise.all([stat(path).catch(() => null), stat(dirname(path)).catch(() => null)]);
  return !!self && !!parent && self.dev !== parent.dev;
}

export async function retireReplica(dataDir: string, input: { base: string; name: string; key: string; ignores: readonly string[]; quarantineBase: string; dryRun: boolean }) {
  if (!REPLICA_NAME.test(input.name)) throw new Error(`не реплика каскада: ${input.name}`);
  const base = resolve(input.base);
  const root = join(base, input.name);
  if (dirname(root) !== base) throw new Error('путь вне общего пути');
  const info = await lstat(root).catch(() => null);
  const none = { exists: false, files: 0, changed: 0, deleted: 0, hadSnapshot: false, quarantined: null, removed: false };
  if (!info) return none;
  if (!info.isDirectory()) throw new Error(`${root}: не папка`);
  // Опора подключает проект bind mount — точку монтирования gc не трогает никогда.
  if (await isMountPoint(root)) throw new Error(`${root}: точка монтирования (опора) — не трогаю`);
  const before = await readSnapshot(dataDir, input.key);
  const now = await walk(root, input.ignores);
  const changed = before ? [...now].filter(([rel, entry]) => { const old = before.get(rel); return !old || !same(old, entry); }).map(([rel]) => rel) : [...now.keys()];
  const deleted = before ? [...before.keys()].filter(rel => !now.has(rel)) : [];
  const result = { exists: true, files: now.size, changed: changed.length, deleted: deleted.length, hadSnapshot: before !== null, quarantined: null as string | null, removed: false };
  if (input.dryRun) return result;
  if (changed.length || deleted.length) {
    const dir = join(expandHome(input.quarantineBase), `${stamp()}-gc`);
    await mkdir(dir, { recursive: true });
    const failed: string[] = [];
    for (const rel of changed) {
      const to = join(dir, rel);
      const entry = now.get(rel)!;
      try {
        await mkdir(dirname(to), { recursive: true });
        if (entry.link !== undefined) await symlink(entry.link, to);
        else await copyFile(join(root, rel), to);
      } catch { failed.push(rel); }
    }
    // Не всё скопировано в карантин — реплику не стираем: изменения потерялись бы.
    if (failed.length) {
      await writeFile(join(dir, '_unreadable.txt'), `${failed.join('\n')}\n`).catch(() => undefined);
      throw new Error(`не скопировано в карантин ${failed.length} файл(ов), реплика оставлена: ${dir}`);
    }
    if (deleted.length) await writeFile(join(dir, '_deleted.txt'), `${deleted.join('\n')}\n`);
    if (!before) await writeFile(join(dir, '_no-snapshot.txt'), 'Снимка последнего хода не было: в карантин скопирована вся реплика.\n');
    result.quarantined = dir;
  }
  await rm(root, { recursive: true, force: true });
  await rm(snapshotFile(dataDir, input.key), { force: true }).catch(() => undefined);
  result.removed = true;
  return result;
}

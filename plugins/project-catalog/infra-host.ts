// Machine side of the infrastructure map. Reads only INFRASTRUCTURE.md (plus
// git dates); writes only the map's own files and commits only those paths.
import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, normalize } from 'node:path';

const MAX_BYTES = 64 * 1024;
const NAMES = ['INFRASTRUCTURE.md', 'infrastructure.md', 'Infrastructure.md'];
// Changes here make a project's description possibly stale.
const DEPLOY_PATHSPEC = [':(glob)**/deploy/**', ':(glob)**/Dockerfile*', ':(glob)**/*.Dockerfile', ':(glob)**/*compose*.y*ml', ':(glob).github/workflows/**', ':(glob)**/systemd/**', '.mcp.json', '.codex/config.toml'];
const CODE_MARKERS = new Set(['package.json', 'pyproject.toml', 'requirements.txt', 'go.mod', 'Cargo.toml', 'Gemfile', 'pom.xml', 'build.gradle', 'composer.json',
  'Dockerfile', 'docker-compose.yml', 'docker-compose.yaml', 'compose.yaml', 'compose.yml', 'Makefile', '.mcp.json', 'deploy', 'src', 'tsconfig.json', 'setup.py']);
const SKIP = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', '.cache', 'tmp']);

type Git = (cwd: string, args: string[]) => Promise<string | null>;
export function gitRunner(signal?: AbortSignal, timeout = 8000): Git {
  return (cwd, args) => new Promise(resolve => {
    execFile('git', ['-C', cwd, ...args], { timeout, maxBuffer: 4 * 1024 * 1024, signal, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' } },
      (error, stdout) => resolve(error ? null : stdout));
  });
}

/** A project "has code" when a usual code/deploy marker is at its root or one or two levels below. */
export async function hasCode(root: string): Promise<boolean> {
  const walk = async (dir: string, depth: number): Promise<boolean> => {
    let entries: import('node:fs').Dirent[];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return false; }
    if (entries.some(entry => CODE_MARKERS.has(entry.name))) return true;
    if (depth >= 2) return false;
    for (const entry of entries.slice(0, 60)) {
      if (entry.isDirectory() && !SKIP.has(entry.name) && !entry.name.startsWith('.') && await walk(join(dir, entry.name), depth + 1)) return true;
    }
    return false;
  };
  return walk(root, 0);
}

const seconds = (out: string | null) => { const value = Number(out?.trim()); return Number.isFinite(value) && value > 0 ? value * 1000 : null; };

export async function readInfra(target: { id: string; path: string }, git: Git) {
  const base = { id: target.id, exists: false, folder: false, text: null as string | null, fileTime: null as number | null, deployChangedAt: null as number | null, code: false, error: null as string | null };
  try {
    try { if (!(await stat(target.path)).isDirectory()) return base; } catch { return base; }
    base.folder = true;
    base.code = await hasCode(target.path);
    for (const name of NAMES) {
      let info;
      try { info = await stat(join(target.path, name)); } catch { continue; }
      if (!info.isFile()) continue;
      base.exists = true;
      if (info.size > MAX_BYTES) { base.error = `${name} больше ${MAX_BYTES / 1024} КБ`; return base; }
      base.text = await readFile(join(target.path, name), 'utf8');
      const isGit = (await git(target.path, ['rev-parse', '--is-inside-work-tree']))?.trim() === 'true';
      if (isGit) {
        base.fileTime = seconds(await git(target.path, ['log', '-1', '--format=%ct', '--', name])) ?? info.mtimeMs;
        base.deployChangedAt = seconds(await git(target.path, ['log', '-1', '--format=%ct', '--', ...DEPLOY_PATHSPEC]));
      } else base.fileTime = info.mtimeMs;
      break;
    }
    return base;
  } catch (error) {
    return { ...base, error: String((error as Error).message).slice(0, 200) };
  }
}

/** Only plain file names inside a relative sub-folder of the map project. */
export function safeMapPath(root: string, dir: string, name?: string) {
  if (!isAbsolute(root)) throw new Error('путь проекта карты должен быть абсолютным');
  const rel = normalize(dir);
  if (isAbsolute(rel) || rel.startsWith('..') || rel.includes('/../')) throw new Error('папка карты должна быть внутри проекта');
  if (name !== undefined && (name.includes('/') || name.includes('\\') || name.startsWith('.') || !/\.(md|json)$/.test(name))) throw new Error(`недопустимое имя файла карты: ${name}`);
  return name === undefined ? join(root, rel) : join(root, rel, name);
}

export async function mapRead(input: { root: string; dir: string; files: string[]; manualFile: string | null }, git: Git) {
  let exists = false;
  try { exists = (await stat(input.root)).isDirectory(); } catch { exists = false; }
  if (!exists) return { exists, git: false, manualText: null, current: {} };
  const isGit = (await git(input.root, ['rev-parse', '--is-inside-work-tree']))?.trim() === 'true';
  const current: Record<string, string | null> = {};
  for (const name of input.files) {
    try { current[name] = await readFile(safeMapPath(input.root, input.dir, name), 'utf8'); } catch { current[name] = null; }
  }
  let manualText: string | null = null;
  if (input.manualFile && !input.manualFile.includes('..') && !isAbsolute(input.manualFile)) {
    try { manualText = (await readFile(join(input.root, input.manualFile), 'utf8')).slice(0, MAX_BYTES); } catch { manualText = null; }
  }
  return { exists, git: isGit, manualText, current };
}

export async function mapWrite(input: { root: string; dir: string; files: { name: string; content: string }[]; commit: boolean; push?: boolean; message: string }, git: Git) {
  const written: string[] = [];
  try {
    await mkdir(safeMapPath(input.root, input.dir), { recursive: true });
    for (const file of input.files) {
      const path = safeMapPath(input.root, input.dir, file.name);
      let before: string | null = null;
      try { before = await readFile(path, 'utf8'); } catch { before = null; }
      if (before === file.content) continue;
      await writeFile(path, file.content);
      written.push(join(normalize(input.dir), file.name));
    }
    if (!input.commit || !written.length) return { written, committed: false, error: null };
    // Only the map's own files: other work in this repository stays untouched.
    if ((await git(input.root, ['add', '--', ...written])) === null) return { written, committed: false, error: 'git add не прошёл' };
    const done = await git(input.root, ['commit', '--quiet', '-m', input.message, '--', ...written]);
    if (done === null) return { written, committed: false, pushed: false, error: 'git commit не прошёл (нет имени автора в git config?)' };
    if (!input.push) return { written, committed: true, pushed: false, error: null };
    // Plain push of the current branch to its upstream: never forced, never another branch.
    const pushed = await git(input.root, ['push', '--quiet']);
    return { written, committed: true, pushed: pushed !== null, error: pushed === null ? 'git push не прошёл (нет upstream, доступа или ветка разошлась) — коммит остался локально' : null };
  } catch (error) {
    return { written, committed: false, error: String((error as Error).message).slice(0, 200) };
  }
}

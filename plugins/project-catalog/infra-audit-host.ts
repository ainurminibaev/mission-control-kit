// Machine side of the access audit. Reads only public material: `*.pub` files,
// `authorized_keys`, and `Host` names of `~/.ssh/config`. Private keys are
// never opened: only names ending in `.pub` and the two fixed file names are read.
import { readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { parseAuthorizedKeys, parseKeyLine, parseSshConfigHosts, type KeyFact, type SshFacts } from './infra-audit';

const MAX_BYTES = 256 * 1024;
const AUTHORIZED = ['authorized_keys', 'authorized_keys2'];

async function small(path: string): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_BYTES) return null;
    return await readFile(path, 'utf8');
  } catch { return null; }
}

/** Home folders of users whose `.ssh` this process may read; unreadable ones are just skipped. */
export async function homes(extraRoots = ['/home', '/Users']): Promise<{ user: string; home: string }[]> {
  const found = new Map<string, string>();
  const add = (home: string) => { if (!found.has(home)) found.set(home, home === '/root' ? 'root' : basename(home)); };
  add(homedir());
  try { if ((await stat('/root/.ssh')).isDirectory()) add('/root'); } catch { /* not readable or absent */ }
  for (const root of extraRoots) {
    let names: string[] = [];
    try { names = await readdir(root); } catch { continue; }
    for (const name of names) if (!name.startsWith('.') && name !== 'Shared') add(join(root, name));
  }
  return [...found].map(([home, user]) => ({ user, home }));
}

export async function sshFacts(list?: { user: string; home: string }[]): Promise<SshFacts> {
  const facts: SshFacts = { keys: [], hosts: [], unreadable: [] };
  for (const { user, home } of list ?? await homes()) {
    const dir = join(home, '.ssh');
    let names: string[];
    try { names = await readdir(dir); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EACCES') facts.unreadable.push(user); continue; }
    const shown = (name: string) => `~${user}/.ssh/${name}`;
    for (const name of names.filter(item => item.endsWith('.pub')).sort()) {
      const text = await small(join(dir, name));
      const key = text ? parseKeyLine(text.split(/\r?\n/).find(line => line.trim()) ?? '') : null;
      if (key) facts.keys.push({ kind: 'pub', user, file: shown(name), fp: key.fp, type: key.type, comment: key.comment, restricted: false } satisfies KeyFact);
    }
    for (const name of AUTHORIZED) {
      if (!names.includes(name)) continue;
      const text = await small(join(dir, name));
      if (text) facts.keys.push(...parseAuthorizedKeys(text, user, shown(name)));
    }
    if (names.includes('config')) {
      const text = await small(join(dir, 'config'));
      if (text) for (const host of parseSshConfigHosts(text)) facts.hosts.push({ user, name: host });
    }
  }
  return facts;
}

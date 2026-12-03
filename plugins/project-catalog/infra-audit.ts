// Weekly access audit: SSH key fingerprints actually present on machines vs.
// the fingerprints written in the manual access file of the map.
// Pure functions only (parse, compare, render); the host part reads the facts.
import { createHash } from 'node:crypto';

// ---------- facts from a machine (host side gathers, never private keys) ----------
export type KeyFact = {
  /** `pub` — ~/.ssh/*.pub of a user; `authorized` — a line of authorized_keys. */
  kind: 'pub' | 'authorized';
  user: string;
  /** Path as shown to people, `~user/.ssh/…`. */
  file: string;
  fp: string;
  type: string;
  comment: string;
  /** authorized_keys line has options (from=, restrict, command=…). */
  restricted: boolean;
};
export type SshFacts = { keys: KeyFact[]; hosts: { user: string; name: string }[]; unreadable: string[] };

const KEY_TYPE = /^(ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-[\w-]+|sk-(?:ssh-ed25519|ecdsa-sha2-[\w-]+)@openssh\.com)$/;

/** OpenSSH SHA256 fingerprint of a base64 key blob, or null when it is not base64. */
export function fingerprint(blob: string): string | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(blob)) return null;
  const raw = Buffer.from(blob, 'base64');
  if (raw.length < 16) return null;
  return `SHA256:${createHash('sha256').update(raw).digest('base64').replace(/=+$/, '')}`;
}

/** One public key line: `[options] type blob [comment]`; options may contain quoted spaces. */
export function parseKeyLine(line: string): { type: string; fp: string; comment: string; options: string } | null {
  const text = line.trim();
  if (!text || text.startsWith('#')) return null;
  const tokens: { value: string; start: number; end: number }[] = [];
  const re = /(?:[^\s"]+|"[^"]*")+/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) tokens.push({ value: match[0], start: match.index, end: match.index + match[0].length });
  const at = tokens.findIndex(token => KEY_TYPE.test(token.value));
  if (at < 0 || !tokens[at + 1]) return null;
  const fp = fingerprint(tokens[at + 1].value);
  if (!fp) return null;
  return { type: tokens[at].value, fp, comment: text.slice(tokens[at + 1].end).trim(), options: at > 0 ? text.slice(0, tokens[at].start).trim() : '' };
}

export function parseAuthorizedKeys(text: string, user: string, file: string): KeyFact[] {
  const out: KeyFact[] = [];
  for (const line of text.split(/\r?\n/)) {
    const key = parseKeyLine(line);
    if (key) out.push({ kind: 'authorized', user, file, fp: key.fp, type: key.type, comment: key.comment, restricted: Boolean(key.options) });
  }
  return out;
}

/** `Host` names of an ssh config; wildcards and negations are patterns, not hosts. */
export function parseSshConfigHosts(text: string): string[] {
  const names: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*host\s+(.+)$/i.exec(line);
    if (!match) continue;
    for (const name of match[1].split(/\s+/)) if (name && !/[*?!]/.test(name) && !names.includes(name)) names.push(name);
  }
  return names;
}

// ---------- the manual access file ----------
export const FP_RE = /SHA256:[A-Za-z0-9+/]{43}/g;
export type ManualAccess = {
  /** Fingerprints the map knows, with the BB machines named in the same table row. */
  known: Map<string, string[]>;
  revoked: Set<string>;
  skipFp: Set<string>;
  /** Comment / host patterns from «Не ведём в карте» (`*` is a wildcard, case-insensitive). */
  skipPatterns: string[];
  /** Machine label in the file → BB host id (rows of the machines table that name `host_…`). */
  aliases: Map<string, string>;
  text: string;
};

const REVOKED_HEADING = /отозван|revoked/i;
const SKIP_HEADING = /не\s+вед[её]м|не\s+в\s+карте|not\s+tracked|ignore/i;
const UNKNOWN_HEADING = /неизвестно|unknown/i;

/** Tolerant: any headings, any tables; only fingerprints, `host_…` ids and backticked patterns matter. */
export function parseManual(text: string | null): ManualAccess {
  const result: ManualAccess = { known: new Map(), revoked: new Set(), skipFp: new Set(), skipPatterns: [], aliases: new Map(), text: text ?? '' };
  if (!text) return result;
  let section: 'normal' | 'revoked' | 'skip' | 'unknown' = 'normal';
  const rows: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      section = REVOKED_HEADING.test(heading[1]) ? 'revoked' : SKIP_HEADING.test(heading[1]) ? 'skip' : UNKNOWN_HEADING.test(heading[1]) ? 'unknown' : 'normal';
      continue;
    }
    const cells = line.trim().startsWith('|') ? line.split('|').slice(1, -1).map(cell => cell.trim()) : null;
    const host = /`?(host_[a-z0-9]+)`?/i.exec(line);
    if (cells && host && cells[0]) result.aliases.set(cells[0].replace(/`/g, ''), host[1]);
    const fps = line.match(FP_RE) ?? [];
    if (section === 'revoked') { for (const fp of fps) result.revoked.add(fp); continue; }
    if (section === 'skip') {
      for (const fp of fps) result.skipFp.add(fp);
      // Patterns only from list items and table rows: prose explaining the section may quote `*` or commands.
      if (!/^\s*([-*+]|\d+[.)])\s|^\s*\|/.test(line)) continue;
      for (const quoted of line.match(/`[^`]+`/g) ?? []) {
        const value = quoted.slice(1, -1).trim();
        if (value && !/\s/.test(value) && !value.startsWith('SHA256:') && value.replace(/\*/g, '').length >= 2) result.skipPatterns.push(value);
      }
      continue;
    }
    // «Неизвестно» lists keys the map already knows about but has not explained — they are not «missing from the map».
    for (const fp of fps) {
      if (!result.known.has(fp)) result.known.set(fp, []);
      if (section === 'normal' && cells) rows.push(line);
    }
  }
  for (const line of rows) {
    const named = machinesInRow(line, result.aliases);
    for (const fp of line.match(FP_RE) ?? []) result.known.set(fp, [...new Set([...(result.known.get(fp) ?? []), ...named])]);
  }
  return result;
}

/** BB hosts named in a table row: by the file's own machine labels. */
export function machinesInRow(line: string, aliases: Map<string, string>): string[] {
  const out: string[] = [];
  const lower = line.toLowerCase();
  for (const [label, id] of aliases) {
    const word = label.toLowerCase();
    const at = lower.indexOf(word);
    if (at < 0) continue;
    const before = at === 0 ? ' ' : lower[at - 1];
    const after = lower[at + word.length] ?? ' ';
    if (/[\p{L}\p{N}_]/u.test(before) || /[\p{L}\p{N}_]/u.test(after)) continue;
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

const glob = (pattern: string) => new RegExp(`^${pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');
export function skipped(manual: ManualAccess, fp: string | null, label: string): boolean {
  if (fp && manual.skipFp.has(fp)) return true;
  return manual.skipPatterns.some(pattern => { try { return glob(pattern).test(label); } catch { return false; } });
}

// ---------- comparison ----------
export type AuditHost = { id: string; name: string; connected: boolean; facts: SshFacts | null; error: string | null };
export type Finding =
  | { kind: 'not-in-map'; host: string; what: string; fp: string | null; where: string }
  | { kind: 'gone'; host: string; what: string; fp: string }
  | { kind: 'unchecked'; host: string; what: string }
  | { kind: 'revoked-back'; host: string; what: string; fp: string; where: string }
  | { kind: 'new-schedule'; host: string; what: string };
export type AuditResult = { at: number; findings: Finding[]; checked: string[]; counts: Record<Finding['kind'], number> };

export const FINDING_TITLES: Record<Finding['kind'], string> = {
  'revoked-back': 'Вернулся отозванный ключ',
  'not-in-map': 'На машине есть, в карте нет',
  gone: 'В карте есть, на машине уже нет',
  'new-schedule': 'Новое расписание на машине (не было в прошлый раз)',
  unchecked: 'Машина не на связи — не проверена',
};
const ORDER: Finding['kind'][] = ['revoked-back', 'not-in-map', 'gone', 'new-schedule', 'unchecked'];

function describe(key: KeyFact): string {
  return key.kind === 'pub'
    ? `ключ \`${key.file}\`${key.comment ? ` (${key.comment})` : ''}`
    : `вход в \`${key.file}\`${key.comment ? ` — \`${key.comment}\`` : ' — без пометки'}${key.restricted ? ', с ограничениями' : ''}`;
}

export function audit(hosts: AuditHost[], manual: ManualAccess, at: number, extra: Finding[] = []): AuditResult {
  const findings: Finding[] = [...extra];
  const present = new Map<string, Set<string>>(); // fp → host ids where it was seen
  const checked: string[] = [];
  for (const host of hosts) {
    if (!host.connected || !host.facts) {
      findings.push({ kind: 'unchecked', host: host.name, what: host.connected ? `не ответила: ${host.error ?? 'ошибка'}` : 'не на связи' });
      continue;
    }
    checked.push(host.id);
    const seen = new Set<string>();
    for (const key of host.facts.keys) {
      (present.get(key.fp) ?? present.set(key.fp, new Set()).get(key.fp)!).add(host.id);
      const dedupe = `${key.kind}:${key.fp}:${key.file}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      if (manual.revoked.has(key.fp)) { findings.push({ kind: 'revoked-back', host: host.name, what: describe(key), fp: key.fp, where: key.file }); continue; }
      if (manual.known.has(key.fp) || skipped(manual, key.fp, key.comment)) continue;
      findings.push({ kind: 'not-in-map', host: host.name, what: describe(key), fp: key.fp, where: key.file });
    }
    for (const entry of host.facts.hosts) {
      if (skipped(manual, null, entry.name) || mentions(manual.text, entry.name)) continue;
      findings.push({ kind: 'not-in-map', host: host.name, what: `хост \`${entry.name}\` в \`~${entry.user}/.ssh/config\``, fp: null, where: `~${entry.user}/.ssh/config` });
    }
  }
  // Known fingerprints whose row names machines: all of them checked and none has the key any more.
  const names = new Map(hosts.map(host => [host.id, host.name]));
  for (const [fp, machines] of manual.known) {
    const ours = machines.filter(id => names.has(id));
    if (!ours.length || ours.some(id => !checked.includes(id))) continue;
    if (ours.some(id => present.get(fp)?.has(id))) continue;
    findings.push({ kind: 'gone', host: ours.map(id => names.get(id)!).join(', '), what: 'ключ из карты не найден ни в `*.pub`, ни в `authorized_keys`', fp });
  }
  findings.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || a.host.localeCompare(b.host) || a.what.localeCompare(b.what));
  const counts = Object.fromEntries(ORDER.map(kind => [kind, findings.filter(item => item.kind === kind).length])) as AuditResult['counts'];
  return { at, findings, checked, counts };
}

function mentions(text: string, name: string): boolean {
  if (!text) return false;
  return text.toLowerCase().includes(name.toLowerCase());
}

/** Stable identity of the findings: a notification goes out only when it changes. */
export function signature(result: AuditResult): string {
  return createHash('sha256').update(result.findings.map(item => `${item.kind}|${item.host}|${item.what}|${'fp' in item ? item.fp ?? '' : ''}`).join('\n')).digest('hex').slice(0, 16);
}

export function renderAudit(result: AuditResult, manualFile: string | null): string {
  const when = new Date(result.at).toISOString().slice(0, 16).replace('T', ' ');
  const out = ['# Сверка доступов', '', `Проверено ${when} UTC: ssh-ключи (\`~/.ssh/*.pub\`), разрешённые входы (\`authorized_keys\`) и хосты \`~/.ssh/config\` на машинах на связи — против отпечатков в ручном файле${manualFile ? ` [${manualFile}](../${encodeURI(manualFile)})` : ''}. Собирает плагин «Каталог проектов» (\`bb catalog infrastructure audit\`); руками не править. Чтобы сверка пропускала ключи и хосты, которые карта не ведёт, — раздел «Не ведём в карте» ручного файла (отпечатки или шаблоны пометок в обратных кавычках, \`*\` — любые символы).`, ''];
  if (!result.findings.length) { out.push('Расхождений нет.', ''); return out.join('\n'); }
  const byHost = new Map<string, Finding[]>();
  for (const item of result.findings) byHost.set(item.host, [...(byHost.get(item.host) ?? []), item]);
  out.push(ORDER.filter(kind => result.counts[kind]).map(kind => `${FINDING_TITLES[kind]}: ${result.counts[kind]}`).join(' · '), '');
  for (const [host, items] of [...byHost].sort((a, b) => a[0].localeCompare(b[0]))) {
    out.push(`## ${host}`, '');
    for (const kind of ORDER) {
      const list = items.filter(item => item.kind === kind);
      if (!list.length) continue;
      out.push(`**${FINDING_TITLES[kind]}**`, '');
      for (const item of list) out.push(`- ${item.what}${'fp' in item && item.fp ? ` · \`${item.fp}\`` : ''}`);
      out.push('');
    }
  }
  return out.join('\n');
}

/** Up to five lines for the owner: counts first, then the most serious items. */
export function notifyText(result: AuditResult, link: string): string {
  const lines = ['Владельцу в Telegram от BB Infrastructure', `Сверка доступов: ${ORDER.filter(kind => result.counts[kind]).map(kind => `${FINDING_TITLES[kind].toLowerCase()} — ${result.counts[kind]}`).join('; ')}.`];
  for (const item of result.findings.slice(0, 4)) lines.push(`• ${item.host}: ${FINDING_TITLES[item.kind].toLowerCase()} — ${item.what.replace(/`/g, '')}`.slice(0, 220));
  lines.push(`Подробно: ${link}`);
  return lines.join('\n');
}

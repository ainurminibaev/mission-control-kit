// 0.6.18: фиксер сбоев у человека без проекта bb-config. Вместо треда-фиксера — ишью в
// репозиторий плагина (адрес из источника установки, не зашит): есть `gh` с авторизацией на
// машине сервера — `gh issue create`, нет — ссылка на готовую форму ишью в ленте треда.
//
// В ишью уходит только обезличенная сигнатура: вид сбоя, нормализованный и очищенный текст,
// версия плагина, ОС. Без путей, ID тредов и машин, имён машин, адресов, почты и секретов.
import { KIND_TEXT, normalizeFailure, redactSecrets, type SignatureEntry } from './failures.ts';

export interface RepoRef { owner: string; repo: string }

/**
 * Репозиторий GitHub из источника установки (`bb plugin list --json` → source):
 * `git:https://github.com/o/r.git@semver:…`, `git:git@github.com:o/r.git`, `github:o/r`.
 */
export function repoFromSource(source: unknown): RepoRef | null {
  if (typeof source !== 'string') return null;
  const s = source.trim().replace(/^git:/u, '');
  const m = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?=$|[@#/?])/iu.exec(s) ?? /^github:([\w.-]+)\/([\w.-]+?)(?:\.git)?(?=$|[@#/?])/iu.exec(s);
  if (!m) return null;
  return { owner: m[1], repo: m[2] };
}

const CODE_EXT = /\.(?:ts|tsx|js|mjs|cjs|json|md|sh|py)$/iu;

/**
 * Обезличить текст сбоя для публичного ишью. Поверх normalizeFailure (ID, UUID, время, пути
 * от двух уровней, числа) убирает: почту, ссылки, доменные имена (кроме имён файлов кода),
 * одиночные абсолютные пути и `~/…`, IPv6, любые ID вида `xxx_abc123`, @упоминания и
 * переданные имена (машины, люди). Секреты вырезаются до и после.
 */
export function scrubForIssue(text: string, names: readonly string[] = []): string {
  let s = redactSecrets(text);
  // Замены до нормализации (она переводит в нижний регистр, режет текст и меняет числа);
  // метки — буквенные слова, которые normalizeFailure не трогает.
  for (const name of names.map(n => n.trim()).filter(n => n.length >= 2).sort((a, b) => b.length - a.length)) {
    s = s.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?![\\p{L}\\p{N}_])`, 'giu'), ' qqmachineqq ');
  }
  s = s
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/giu, ' qqurlqq ')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu, ' qqemailqq ')
    // Пути целиком (Unix, `~/…`, `C:\…`) — до доменов: в путях бывают имена хостов.
    .replace(/(^|[\s"'(=,])(?:~|[a-z]:)?[\\/][^\s"'(),;<>]*/giu, '$1 qqpathqq ')
    .replace(/(^|[\s"'(=,])~(?=$|[\s"'),;])/gu, '$1 qqpathqq ')
    .replace(/(?<![\w:])(?:[0-9a-f]{0,4}:){2,}[0-9a-f]{0,4}(?![\w:])/giu, m => (/[0-9a-f]/iu.test(m) ? ' qqaddrqq ' : m))
    .replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/giu, m => (CODE_EXT.test(m) ? m : ' qqhostqq '));
  s = normalizeFailure(s)
    .replace(/qq(machine|email|url|addr|host|path)qq/gu, '<$1>')
    .replace(/\b(?:thr|proj|env|host|ws|turn|msg|req|run|job|sess|acct|user|org|dev|mach)_[a-z0-9]+\b/gu, '<id>')
    .replace(/\b[a-z][a-z0-9]*_(?=[a-z0-9]*\d)[a-z0-9]{5,}\b/gu, '<id>')
    .replace(/@[\w-]+/gu, '@<user>');
  return redactSecrets(s).replace(/\s+/gu, ' ').trim();
}

/** Ключ «об этом уже сообщено»: вид + очищенный текст (без машины — одна поломка у всех). */
export function issueKey(entry: Pick<SignatureEntry, 'kind' | 'norm'>, names: readonly string[] = []): string {
  return `${entry.kind}|${scrubForIssue(entry.norm, names)}`;
}

export interface IssueDraft { title: string; body: string }

export function issueDraft(entry: Pick<SignatureEntry, 'kind' | 'norm' | 'hits'>, input: { version: string; os: string; reason: 'repeat' | 'blocking'; names?: readonly string[] }): IssueDraft {
  const text = scrubForIssue(entry.norm, input.names ?? []);
  const why = input.reason === 'blocking' ? 'отказ хода, блокирующий работу' : `повтор ${entry.hits.length} раз за несколько часов`;
  const title = `Каскад ${input.version}: ${KIND_TEXT[entry.kind]} — ${text.slice(0, 80)}`;
  const body = [
    'Ишью подготовил фиксер сбоев «Каскада подписок» (agentcli-subscriptions-cascade): у этой установки нет проекта bb-config для треда-фиксера.',
    '',
    `- Вид сбоя: ${KIND_TEXT[entry.kind]} (\`${entry.kind}\`)`,
    `- Почему: ${why}`,
    `- Версия плагина: ${input.version}`,
    `- ОС сервера BB: ${input.os}`,
    '',
    'Сигнатура (обезличена: без путей, ID, имён машин, адресов и секретов):',
    '```',
    text,
    '```',
  ].join('\n');
  return { title: redactSecrets(title), body };
}

/** Ссылка на готовую форму нового ишью (человек проверяет текст и жмёт сам). */
export function issueNewUrl(repo: RepoRef, draft: IssueDraft): string {
  return `https://github.com/${repo.owner}/${repo.repo}/issues/new?title=${encodeURIComponent(draft.title)}&body=${encodeURIComponent(draft.body)}`;
}

export interface CommandRunner {
  (file: string, args: readonly string[]): Promise<{ code: number; stdout: string; stderr?: string }>;
}

/**
 * Отправить ишью: `gh auth status` прошёл — `gh issue create`; gh нет, нет входа или создание
 * не удалось — ссылка на форму (её показывает вызывающий). Не бросает.
 */
export async function fileIssue(repo: RepoRef, draft: IssueDraft, run: CommandRunner): Promise<{ via: 'gh' | 'link'; url: string; why?: string }> {
  const link = (why: string) => ({ via: 'link' as const, url: issueNewUrl(repo, draft), why });
  let auth;
  try { auth = await run('gh', ['auth', 'status', '--hostname', 'github.com']); } catch (error) { return link(`gh недоступен: ${String(error).slice(0, 120)}`); }
  if (auth.code !== 0) return link('gh без входа в GitHub');
  try {
    const out = await run('gh', ['issue', 'create', '--repo', `${repo.owner}/${repo.repo}`, '--title', draft.title, '--body', draft.body]);
    const url = /https:\/\/github\.com\/\S+\/issues\/\d+/u.exec(out.stdout)?.[0];
    if (out.code === 0 && url) return { via: 'gh', url };
    return link(`gh issue create: код ${out.code}`);
  } catch (error) {
    return link(`gh issue create: ${String(error).slice(0, 120)}`);
  }
}

/** Строка в ленту треда, где случился сбой: ссылка на форму ишью. */
export function issueLinkNote(url: string): string {
  return `Каскад подписок → фиксер сбоев: повторяющийся сбой каскада. Сообщить автору плагина — откройте [готовую форму ишью](${url}) (текст обезличен, проверьте перед отправкой).`;
}

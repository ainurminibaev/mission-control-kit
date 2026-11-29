import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { SYNC_NOTE } from './note-name.ts';

export async function writeProjectNote(input: { root: string; anchor: string; mode: 'lazy' | 'warm' | 'off'; ignores: string[]; updateGitignore?: boolean }) {
  const { root, anchor, mode } = input;
  const ignores = input.ignores.filter(pattern => pattern !== `/${SYNC_NOTE}`);
  const modes = { lazy: 'Ленивый (перед ходом)', warm: 'Тёплый (между ходами)', off: 'Выключен' };
  const content = [
    '# Синхронизация проекта в каскаде', '',
    `Опора — ${anchor}. Режим — ${modes[mode]}.`, '',
    'Исключённые пути и шаблоны:', '',
    ...(ignores.length ? ignores.map(pattern => `- ${JSON.stringify(pattern)}`) : ['- Список пуст.']),
    '',
    'Исключённые файлы и папки с опоры недоступны через синхронизацию на исполнителе. Обращайтесь к опоре, если нужны их актуальные данные.',
    '',
  ].join('\n');
  if (input.updateGitignore !== false) {
    const ignoreRule = `/${SYNC_NOTE}`;
    const ignore = await open(join(root, '.gitignore'), constants.O_CREAT | constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o644);
    try {
      const previous = await ignore.readFile('utf8');
      if (!previous.split(/\r?\n/u).some(line => line === ignoreRule || line === SYNC_NOTE)) {
        const eol = previous.includes('\r\n') ? '\r\n' : '\n';
        await ignore.write(`${previous && !previous.endsWith('\n') ? eol : ''}${ignoreRule}${eol}`);
      }
    } finally { await ignore.close(); }
  }
  const note = await open(join(root, SYNC_NOTE), constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o644);
  try {
    if (await note.readFile('utf8') === content) return { changed: false };
    await note.write(content, 0, 'utf8');
    await note.truncate(Buffer.byteLength(content));
    return { changed: true };
  } finally { await note.close(); }
}

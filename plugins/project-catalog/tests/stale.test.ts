import assert from 'node:assert/strict';
import { test } from 'node:test';
import { staleGroups } from '../core';

const thread = (id: string, reason: string, updatedAt: number, unsaved = false) => ({ id, reason, updatedAt, unsaved });

test('unsaved work comes first, then larger groups, newest first inside', () => {
  const groups = staleGroups([
    thread('t1', 'разговор Telegram', 1), thread('t2', 'разговор Telegram', 5), thread('p', 'закреплён', 9),
    thread('w1', 'несохранённые правки', 2, true), thread('w2', 'коммиты не отправлены', 3, true),
    thread('c', 'из-за подтреда: закреплён', 4), thread('c2', 'из-за подтреда: закреплён', 10),
  ]);
  assert.deepEqual(groups.map(group => [group.name, group.items.map(item => item.id)]), [
    ['Несохранённая или неотправленная работа', ['w2', 'w1']], ['Закреплённые', ['c2', 'p', 'c']], ['Разговоры Telegram', ['t2', 't1']],
  ]);
  assert.deepEqual(staleGroups([]), []);
});

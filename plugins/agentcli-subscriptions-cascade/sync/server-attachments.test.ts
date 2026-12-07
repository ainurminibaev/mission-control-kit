// 0.6.15: папка вложений проекта на сервере BB и имя вложения.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachmentName, serverAttachmentsDir } from './service.ts';

test('0.6.15: serverAttachmentsDir — по пути установки плагина', () => {
  const file = '/root/.bb-machines/example.getbb.app/plugins/cache/git/github.com/u/r/abc/plugins/agentcli-subscriptions-cascade/sync/service.ts';
  assert.equal(serverAttachmentsDir(file, 'proj_abc123'), '/root/.bb-machines/example.getbb.app/attachments/proj_abc123');
  assert.equal(serverAttachmentsDir('/srv/checkout/plugins/x/sync/service.ts', 'proj_abc123'), null, 'не установка BB — не угадываем');
  assert.equal(serverAttachmentsDir(file, '../etc'), null);
});

test('0.6.15: attachmentName — только имя файла', () => {
  assert.equal(attachmentName('image-1796637402337-voksxv.png'), 'image-1796637402337-voksxv.png');
  for (const bad of ['../x.png', 'a/b.png', '.hidden', '', 'x..png', 42]) assert.equal(attachmentName(bad), null, String(bad));
});

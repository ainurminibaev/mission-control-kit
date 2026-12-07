// 0.6.16: ответы сервера, которые проверяет запускатель, совместимы с запускателями прошлых версий.
//
// Запускатель живёт весь тред и держит схемы своей версии, а сервер обновляется сразу. В 0.6.15
// предел `whereNote` вырос с 600 до 1200 — старые запускатели отвергали ответ (zod too_big) и каждый
// ход падал кодом 75. Здесь схемы сравниваются со снимком `launcher-compat.snapshot.json` (схемы
// выпущенной версии): всё, что пропускает новая схема, должно пропускать и старая.
//
// Снимок обновлять (`UPDATE_LAUNCHER_SNAPSHOT=1 node --test bridge/launcher-compat.test.ts`) только
// после выпуска совместимого изменения. Тест упал — изменение ломает старые запускатели: новое
// значение — новым необязательным полем, пределы и обязательность существующих полей не менять.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { z } from 'zod';
import { answerConfirmationOutputSchema, routeTurnAsyncOutputSchema, syncTurnAsyncOutputSchema } from './route-contract.ts';

type Node = Record<string, unknown>;
const SNAPSHOT = new URL('./launcher-compat.snapshot.json', import.meta.url);
const schemas = { routeTurnAsyncOutputSchema, syncTurnAsyncOutputSchema, answerConfirmationOutputSchema };
const current = () => Object.fromEntries(Object.entries(schemas).map(([name, schema]) => [name, z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' })]));

/** Пути, где новая схема пропускает то, что старая отвергнет. */
export function breaks(old: unknown, now: unknown, path = '$'): string[] {
  const o = (old ?? {}) as Node;
  const n = (now ?? {}) as Node;
  if (now === undefined) return [`${path}: нет в новой схеме`];
  const out: string[] = [];
  for (const key of new Set([...Object.keys(o), ...Object.keys(n)])) {
    const at = `${path}.${key}`;
    if (key === 'properties') {
      const op = (o.properties ?? {}) as Node;
      const np = (n.properties ?? {}) as Node;
      for (const name of Object.keys(op)) out.push(...breaks(op[name], np[name], `${path}.${name}`));
      // Новые поля: старая схема их не знает и отбрасывает — допустимо, если она не строгая.
      if (Object.keys(np).some(name => !(name in op)) && o.additionalProperties === false) out.push(`${at}: новое поле, а старая схема строгая`);
    } else if (key === 'required') {
      const missing = ((o.required ?? []) as string[]).filter(name => !((n.required ?? []) as string[]).includes(name));
      if (missing.length) out.push(`${at}: стало необязательным — ${missing.join(', ')}`);
    } else if (key === 'anyOf' || key === 'oneOf' || key === 'allOf' || key === 'prefixItems') {
      const ol = (o[key] ?? []) as unknown[];
      const nl = (n[key] ?? []) as unknown[];
      if (ol.length !== nl.length) out.push(`${at}: вариантов было ${ol.length}, стало ${nl.length}`);
      else ol.forEach((item, i) => out.push(...breaks(item, nl[i], `${at}[${i}]`)));
    } else if (key === 'items' || key === 'additionalProperties') {
      if (typeof o[key] === 'object' && typeof n[key] === 'object') out.push(...breaks(o[key], n[key], at));
      else if (JSON.stringify(o[key]) !== JSON.stringify(n[key])) out.push(`${at}: ${JSON.stringify(o[key])} → ${JSON.stringify(n[key])}`);
    } else if (key !== 'description' && key !== '$schema' && JSON.stringify(o[key]) !== JSON.stringify(n[key])) {
      out.push(`${at}: ${JSON.stringify(o[key])} → ${JSON.stringify(n[key])}`);
    }
  }
  return out;
}

test('0.6.16: ответы сервера запускателю совместимы со снимком схем выпущенной версии', () => {
  if (process.env.UPDATE_LAUNCHER_SNAPSHOT === '1') writeFileSync(SNAPSHOT, `${JSON.stringify(current(), null, 1)}\n`);
  const old = JSON.parse(readFileSync(SNAPSHOT, 'utf8')) as Node;
  const now = current() as Node;
  const problems = Object.keys(old).flatMap(name => breaks(old[name], now[name], name));
  assert.deepEqual(problems, [], `ответ нового сервера отвергнут старыми запускателями:\n${problems.join('\n')}`);
});

test('0.6.16: проверка ловит случай 0.6.15 (предел whereNote 600 → 1200) и необязательное поле', () => {
  const old = { type: 'object', properties: { whereNote: { type: 'string', maxLength: 600 }, cwd: { type: 'string' } }, required: ['cwd'] };
  assert.deepEqual(breaks(old, { ...old, properties: { ...old.properties, whereNote: { type: 'string', maxLength: 1200 } } }), ['$.whereNote.maxLength: 600 → 1200']);
  assert.deepEqual(breaks(old, { ...old, required: [] }), ['$.required: стало необязательным — cwd']);
  assert.deepEqual(breaks(old, { ...old, properties: { ...old.properties, whereNoteMore: { type: 'string', maxLength: 600 } } }), [], 'новое необязательное поле — можно');
});

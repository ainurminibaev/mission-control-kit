#!/usr/bin/env node
// Ставит правила исполнителя Codex (AGENTS.codex-worker.md рядом) управляемым
// блоком в глобальные инструкции Codex: $CODEX_HOME/AGENTS.md (по умолчанию
// ~/.codex/AGENTS.md). Чужой текст файла не меняется.
//
//   node install-rules.mjs --check    0 — блок актуален, 1 — нет или устарел
//   node install-rules.mjs --apply    поставить или обновить (повтор безопасен)
//   node install-rules.mjs --remove   убрать блок (откат)
//   --file <путь>                     другой файл инструкций
//
// Битые маркеры (только начало, только конец, несколько блоков) — ошибка,
// файл не трогается. Код выхода 2 — ошибка.

import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

export const BEGIN = "<!-- BEGIN codex-delegation-watch: codex-worker rules (managed block, edit the plugin file instead) -->";
export const END = "<!-- END codex-delegation-watch: codex-worker rules -->";
const RULES = join(dirname(fileURLToPath(import.meta.url)), "AGENTS.codex-worker.md");

export const block = (rules) => `${BEGIN}\n${rules.trim()}\n${END}`;

/** Положение блока в тексте: null — блока нет; бросает при битых маркерах. */
export function locate(text) {
  const begins = text.split(BEGIN).length - 1;
  const ends = text.split(END).length - 1;
  if (begins === 0 && ends === 0) return null;
  const start = text.indexOf(BEGIN);
  const end = text.indexOf(END);
  if (begins !== 1 || ends !== 1 || end < start) throw new Error("маркеры блока повреждены или повторяются — файл не изменён, поправьте вручную");
  return { start, end: end + END.length };
}

/** Новый текст файла с актуальным блоком. */
export function withBlock(text, rules) {
  const at = locate(text);
  const b = block(rules);
  if (at) return text.slice(0, at.start) + b + text.slice(at.end);
  if (text.trim() === "") return `${b}\n`;
  return `${text.replace(/\s*$/u, "")}\n\n${b}\n`;
}

/** Текст файла без блока (и без пустых строк, которые добавила установка). */
export function withoutBlock(text) {
  const at = locate(text);
  if (!at) return text;
  const before = text.slice(0, at.start).replace(/\n*$/u, "");
  const after = text.slice(at.end).replace(/^\n*/u, "");
  if (!before) return after;
  return after ? `${before}\n\n${after}` : `${before}\n`;
}

function write(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text, "utf8");
  if (existsSync(path)) chmodSync(tmp, statSync(path).mode & 0o7777);
  renameSync(tmp, path);
}

function main(argv) {
  const action = ["--check", "--apply", "--remove"].find((a) => argv.includes(a));
  const i = argv.indexOf("--file");
  const file = i >= 0 ? argv[i + 1] : join(process.env.CODEX_HOME || join(homedir(), ".codex"), "AGENTS.md");
  if (!action || !file) {
    process.stderr.write("usage: install-rules.mjs --check|--apply|--remove [--file <AGENTS.md>]\n");
    return 2;
  }
  const rules = readFileSync(RULES, "utf8");
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  const wanted = withBlock(current, rules);
  if (action === "--check") {
    const at = locate(current);
    const state = !at ? "блока нет" : current === wanted ? "блок актуален" : "блок устарел";
    process.stdout.write(`${file}: ${state}\n`);
    return current === wanted && at ? 0 : 1;
  }
  if (action === "--apply") {
    if (current === wanted) process.stdout.write(`${file}: блок уже актуален\n`);
    else { write(file, wanted); process.stdout.write(`${file}: блок записан\n`); }
    return 0;
  }
  const next = withoutBlock(current);
  if (next === current) { process.stdout.write(`${file}: блока нет\n`); return 0; }
  if (next.trim() === "") unlinkSync(file);
  else write(file, next);
  process.stdout.write(`${file}: блок убран\n`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}

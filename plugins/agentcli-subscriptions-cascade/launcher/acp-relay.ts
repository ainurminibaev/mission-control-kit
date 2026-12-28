import type { RemoteImages } from './remote-images.ts';
import { filterAcpMcpServers, formatMcpCatalogNote, type BbBridgeSpawnSpec, type CatalogSourceInfo } from './mcp-filter.ts';
// 0.6.2: реле ACP — ступень Neon на другой машине, чем мост треда.
//
// Штатный ACP-мост BB (provider-acp) запускает вместо агента этот запускатель (acpLaunchSpec),
// запускатель поднимает агента (`agy acp …`) на машине ступени через терминал BB и
// пересылает JSON-RPC построчно:
// - пути: папка моста ↔ папка ступени в обе стороны (cwd в initialize/session/new|load,
//   ссылки в session/prompt; обратно — tool_call locations, diff и текст в session/update),
//   BB показывает пути машины треда;
// - клиентские методы ACP: provider-acp объявляет fs.readTextFile/writeTextFile и исполнял бы
//   их у себя, на машине моста. Реле объявляет агенту fs=false и terminal=false — agy читает,
//   пишет и запускает shell сам, на ступени (проверено на agy 1.5.25);
// - ход: ответ на session/prompt придерживается, пока файлы не вернутся на машину треда и
//   итог хода (квота, связь) не записан на сервере (`finish`); сообщения после него идут
//   следом в прежнем порядке.

import { pathMapper, relayPairs, type PathPair } from './path-map.ts';

type Json = Record<string, unknown>;

const rec = (v: unknown): Json => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Json : {});

/** 0.5.0: текст ошибки ACP-хода — исчерпание квоты Google (429 / RESOURCE_EXHAUSTED / quota). */
export function isAcpQuotaError(text: string): boolean {
  return /RESOURCE_EXHAUSTED|\b429\b|quota|rate.?limit|usage limit|limit (?:reached|exceeded)/iu.test(text);
}

export interface AcpTurnOutcome {
  /** Ошибка ответа на session/prompt (текст), null — ход завершён ответом. */
  error: string | null;
  stopReason: string | null;
  durationMs: number;
  /** Канал до машины ступени оборвался посреди хода. */
  transportError: string | null;
}

export interface AcpRelayPorts {
  toChild(line: string): void;
  toBridge(line: string): void;
  bridgeCwd: string;
  stageCwd: string;
  /** 0.6.5: вложения и хранилище треда машины моста → машины ступени. */
  paths?: readonly (PathPair | null)[];
  /** 0.6.13: папки проекта ступени → копия проекта на машине треда (только обратно). */
  homePaths?: readonly PathPair[] | null;
  /** 0.6.12: картинки ступени для «Viewed image» моста (`remote-images.ts`). */
  images?: RemoteImages | null;
  /** 0.7.0: строка «где я выполняюсь» (`whereNote*`), дописывается к первому `session/prompt`. */
  whereNote?: string | null;
  /** 0.7.0: личные инструкции машины треда (дедуплицированные со ступенью) для первого `session/prompt`. */
  personalInstructions?: string | null;
  /** 0.7.0: список личных навыков машины треда (с путями кеша ступени) для первого `session/prompt`. */
  personalSkillsPrompt?: string | null;
  /** 0.8.0: источники каталога «Инструменты» для заметки об убранных MCP. */
  catalogSources?: readonly CatalogSourceInfo[] | null;
  /** 0.8.0: заранее выбранный путь шима bb-bridge на ступени (передаётся в BeginHeader). */
  bbBridgeShimPath?: string;
  /** 0.8.0: запуск локального bb-bridge на машине треда для проброса через MB/MR. */
  onBbBridgeSpec?: (spec: BbBridgeSpawnSpec) => void;
  /** Ход закончился: вернуть файлы на машину треда и записать итог. Ответ мосту — после. */
  finish(outcome: AcpTurnOutcome): Promise<void>;
  now?(): number;
  log?(line: string): void;
}

export interface AcpRelay {
  onBridgeLine(line: string): void;
  onChildLine(line: string): void;
  /** Агент на ступени пропал: идущие ходы завершаются ошибкой связи. */
  abort(reason: string): void;
  /** Всё, что придержано, ушло мосту. */
  drained(): Promise<void>;
  pendingTurns(): number;
}

/**
 * Мост → агент: initialize без клиентских fs/terminal, пути — на ступень. 0.6.5: `paths` —
 * вложения и хранилище треда; они переводятся раньше папки проекта (launcher/path-map.ts).
 */
export function acpToStage(line: string, bridgeCwd: string, stageCwd: string, paths: readonly (PathPair | null)[] = [], home: readonly PathPair[] = []): string {
  const mapper = pathMapper(relayPairs([...paths, { from: bridgeCwd, to: stageCwd }], home).forward);
  if (!line.includes('"initialize"') && !mapper.hit(line)) return line;
  let message: unknown;
  try { message = JSON.parse(line); } catch { return mapper.map(line); }
  const m = rec(message);
  if (m.method === 'initialize' && m.params !== null && typeof m.params === 'object') {
    const params = rec(m.params);
    m.params = { ...params, clientCapabilities: { ...rec(params.clientCapabilities), fs: { readTextFile: false, writeTextFile: false }, terminal: false } };
  }
  return JSON.stringify(mapper.value(message));
}

/** Агент → мост: пути ступени — на пути машины треда (строка без них идёт как есть). */
export function acpToBridge(line: string, bridgeCwd: string, stageCwd: string, paths: readonly (PathPair | null)[] = [], home: readonly PathPair[] = []): string {
  return pathMapper(relayPairs([...paths, { from: bridgeCwd, to: stageCwd }], home).back).map(line);
}

/**
 * 0.6.13: сколько символов конца куска ответа придержать: хвост, который может оказаться
 * началом переводимого пути (путь, разрезанный между agent_message_chunk, не переводится).
 */
export function heldTail(text: string, froms: readonly string[]): number {
  const longest = Math.max(0, ...froms.map(f => f.length));
  for (let k = Math.min(longest, text.length); k > 0; k -= 1) {
    const tail = text.slice(-k);
    if (froms.some(f => f.length > k && f.startsWith(tail))) return k;
  }
  return 0;
}

export function startAcpRelay(ports: AcpRelayPorts): AcpRelay {
  const now = ports.now ?? Date.now;
  const log = ports.log ?? (() => {});
  /** Идущие ходы: id запроса session/prompt → начало. */
  const prompts = new Map<string, { id: unknown; at: number }>();
  let chain: Promise<void> = Promise.resolve();
  const later = (step: () => void | Promise<void>) => {
    chain = chain.then(step).catch(error => log(`acp relay: ${error instanceof Error ? error.message : String(error)}`));
  };
  const home = ports.homePaths ?? [];
  const back = pathMapper(relayPairs([...(ports.paths ?? []), { from: ports.bridgeCwd, to: ports.stageCwd }], home).back);
  const toBridge = (line: string) => ports.toBridge(acpToBridge(ports.images ? ports.images.acpLine(line, path => back.value(path) as string) : line, ports.bridgeCwd, ports.stageCwd, ports.paths, home));
  // 0.6.13: куски ответа агента — с придержанным хвостом (heldTail), чтобы путь не разрезался.
  const froms = relayPairs([...(ports.paths ?? []), { from: ports.bridgeCwd, to: ports.stageCwd }], home).back.map(p => p.from);
  const held = new Map<string, { sessionId: unknown; text: string }>();
  const chunkLine = (sessionId: unknown, text: string) => JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
  const flushHeld = () => {
    for (const [key, h] of held) { held.delete(key); if (h.text) toBridge(chunkLine(h.sessionId, h.text)); }
  };
  /** Кусок текста ответа: отдать мосту без хвоста-начала пути; null — строка не такой кусок. */
  const chunk = (m: Json, line: string): string | null => {
    const params = rec(m.params);
    const update = rec(params.update);
    const content = rec(update.content);
    if (m.method !== 'session/update' || update.sessionUpdate !== 'agent_message_chunk' || content.type !== 'text' || typeof content.text !== 'string') return null;
    const key = JSON.stringify(params.sessionId ?? null);
    const text = (held.get(key)?.text ?? '') + content.text;
    const keep = heldTail(text, froms);
    held.set(key, { sessionId: params.sessionId, text: text.slice(text.length - keep) });
    if (keep === text.length) return '';
    if (keep === 0 && text === content.text) return line;
    return JSON.stringify({ ...m, params: { ...params, update: { ...update, content: { ...content, text: text.slice(0, text.length - keep) } } } });
  };
  const finish = (outcome: AcpTurnOutcome) => ports.finish(outcome).catch(error => log(`acp finish: ${error instanceof Error ? error.message : String(error)}`));

  let whereSent = false;
  const droppedMcp: string[] = [];

  return {
    onBridgeLine(line) {
      if (!line.trim()) return;
      let outLine = line;
      try {
        const m = rec(JSON.parse(line));
        if ((m.method === 'session/new' || m.method === 'session/load' || m.method === 'session/resume') && m.params && typeof m.params === 'object') {
          const params = rec(m.params);
          if (Array.isArray(params.mcpServers)) {
            const filtered = filterAcpMcpServers(params.mcpServers, { bbBridgeShimPath: ports.bbBridgeShimPath, log });
            if (filtered.bbBridgeSpec) ports.onBbBridgeSpec?.(filtered.bbBridgeSpec);
            for (const name of filtered.dropped) droppedMcp.push(name);
            outLine = JSON.stringify({ ...m, params: { ...params, mcpServers: filtered.servers } });
          }
        } else if (m.method === 'session/prompt' && m.id !== undefined && m.id !== null) {
          prompts.set(JSON.stringify(m.id), { id: m.id, at: now() });
          const mcpNote = formatMcpCatalogNote(droppedMcp, ports.catalogSources);
          if (!whereSent && (ports.whereNote || ports.personalInstructions || ports.personalSkillsPrompt || mcpNote)) {
            whereSent = true;
            const params = rec(m.params);
            const prompt = Array.isArray(params.prompt) ? [...params.prompt] : [];
            if (ports.personalInstructions) prompt.push({ type: 'text', text: ports.personalInstructions });
            if (ports.personalSkillsPrompt) prompt.push({ type: 'text', text: ports.personalSkillsPrompt });
            if (mcpNote) prompt.push({ type: 'text', text: mcpNote });
            if (ports.whereNote) prompt.push({ type: 'text', text: ports.whereNote });
            outLine = JSON.stringify({ ...m, params: { ...params, prompt } });
          }
        }
      } catch { /* не JSON — как есть */ }
      ports.toChild(acpToStage(outLine, ports.bridgeCwd, ports.stageCwd, ports.paths, home));
    },
    onChildLine(line) {
      if (!line.trim()) return;
      let m: Json | null = null;
      try { m = rec(JSON.parse(line)); } catch { /* не JSON */ }
      const key = m && m.method === undefined && m.id !== undefined ? JSON.stringify(m.id) : null;
      const turn = key !== null ? prompts.get(key) : undefined;
      if (m && key !== null && turn) {
        prompts.delete(key);
        const error = m.error !== undefined ? String(rec(m.error).message ?? JSON.stringify(m.error)) : null;
        const stopReason = typeof rec(m.result).stopReason === 'string' ? String(rec(m.result).stopReason) : null;
        later(async () => {
          flushHeld();
          await finish({ error, stopReason, durationMs: Math.max(0, now() - turn.at), transportError: null });
          toBridge(line);
        });
        return;
      }
      later(() => {
        const part = m ? chunk(m, line) : null;
        if (part === null) { flushHeld(); toBridge(line); } else if (part) toBridge(part);
      });
    },
    abort(reason) {
      later(flushHeld);
      for (const [key, turn] of prompts) {
        prompts.delete(key);
        later(async () => {
          await finish({ error: reason, stopReason: null, durationMs: Math.max(0, now() - turn.at), transportError: reason });
          ports.toBridge(JSON.stringify({ jsonrpc: '2.0', id: turn.id, error: { code: -32603, message: reason } }));
        });
      }
    },
    drained: () => chain,
    pendingTurns: () => prompts.size,
  };
}

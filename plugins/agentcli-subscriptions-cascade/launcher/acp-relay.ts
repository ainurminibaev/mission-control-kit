import type { RemoteImages } from './remote-images.ts';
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

import { pathMapper, reversePairs, type PathPair } from './path-map.ts';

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
  /** 0.6.12: картинки ступени для «Viewed image» моста (`remote-images.ts`). */
  images?: RemoteImages | null;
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
export function acpToStage(line: string, bridgeCwd: string, stageCwd: string, paths: readonly (PathPair | null)[] = []): string {
  const mapper = pathMapper([...paths, { from: bridgeCwd, to: stageCwd }]);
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
export function acpToBridge(line: string, bridgeCwd: string, stageCwd: string, paths: readonly (PathPair | null)[] = []): string {
  return pathMapper(reversePairs([...paths, { from: bridgeCwd, to: stageCwd }])).map(line);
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
  const back = pathMapper(reversePairs([...(ports.paths ?? []), { from: ports.bridgeCwd, to: ports.stageCwd }]));
  const toBridge = (line: string) => ports.toBridge(acpToBridge(ports.images ? ports.images.acpLine(line, path => back.value(path) as string) : line, ports.bridgeCwd, ports.stageCwd, ports.paths));
  const finish = (outcome: AcpTurnOutcome) => ports.finish(outcome).catch(error => log(`acp finish: ${error instanceof Error ? error.message : String(error)}`));

  return {
    onBridgeLine(line) {
      if (!line.trim()) return;
      try {
        const m = rec(JSON.parse(line));
        if (m.method === 'session/prompt' && m.id !== undefined && m.id !== null) prompts.set(JSON.stringify(m.id), { id: m.id, at: now() });
      } catch { /* не JSON — как есть */ }
      ports.toChild(acpToStage(line, ports.bridgeCwd, ports.stageCwd, ports.paths));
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
          await finish({ error, stopReason, durationMs: Math.max(0, now() - turn.at), transportError: null });
          toBridge(line);
        });
        return;
      }
      later(() => toBridge(line));
    },
    abort(reason) {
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

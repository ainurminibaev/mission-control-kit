import type { RemoteImages } from './remote-images.ts';
import { filterCodexConfig, formatMcpCatalogNote, type CatalogSourceInfo } from './mcp-filter.ts';
// Реле JSON-RPC между штатным мостом Codex и app-server на машине ступени.
//
// - Пути: мост шлёт пути машины треда (cwd worktree на опоре); на машине ступени
//   проект лежит в общем пути (`/opt/bbfs/<единица>`). Все строки JSON, содержащие
//   путь моста, переписываются на путь ступени, ответы — обратно.
// - Синхронизация на каждый ход: app-server живёт долго, а файлы между ходами
//   возвращаются на опору. Перед `turn/start` (кроме первого, его подготовил
//   маршрут) — подготовка файлов; после `turn/completed` — возврат на опору.
//   Подготовка не удалась — мост получает ошибку на этот `turn/start`.
// - 0.4.6 (Д6, Д10, Д1): отказ «как лимит» (ступень исчерпана посреди жизни
//   app-server, ожидание сброса, переход на Claude при старте app-server) мост
//   получает в форме настоящего лимита Codex: ход открыт и завершён ошибкой с
//   `codexErrorInfo: usageLimitExceeded`. Штатный мост Codex относит её к
//   `rate-limit`: provider-retry спрашивает доступность каскада и повторяет ход,
//   а сам мост перед следующим ходом перезапускает app-server — запускатель
//   снова выбирает ступень. Код выхода 75 до 0.4.6 давал неповторяемую ошибку.
// - Песочница и сеть: как у штатного треда Codex — параметры моста не меняются.
// - 0.5.0: задание с первой строкой `/goal …` — реле ставит цель Codex само
//   (`thread/goal/set`) до `turn/start`; ответ на этот запрос мосту не уходит, а
//   уведомление `thread/goal/updated` мост показывает как цель треда (codex-goal.ts).
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { codexInputReceipt } from './input-receipt.ts';
import { codexGoalObjective } from './codex-goal.ts';
import type { LimitObservation } from '../bridge/route-contract.ts';
import { pathMapper, relayPairs } from './path-map.ts';

type Json = Record<string, unknown>;

/** Заменить путь `from` на `to` во всех строках JSON (ключи не трогаются). */
export function rewritePaths(value: unknown, from: string, to: string): unknown {
  if (typeof value === 'string') return value.includes(from) ? value.split(from).join(to) : value;
  if (Array.isArray(value)) return value.map(v => rewritePaths(v, from, to));
  if (value !== null && typeof value === 'object') {
    const out: Json = {};
    for (const [k, v] of Object.entries(value as Json)) out[k] = rewritePaths(v, from, to);
    return out;
  }
  return value;
}

/** Строка JSON-RPC с переписанными путями; не JSON — как есть. */
export function rewriteLine(line: string, from: string | null, to: string | null): string {
  if (!from || !to || from === to || !line.includes(from)) return line;
  try { return JSON.stringify(rewritePaths(JSON.parse(line), from, to)); } catch { return line.split(from).join(to); }
}

export interface CodexRelayPorts {
  /** Строки от штатного моста (stdin запускателя). */
  stdin: NodeJS.ReadableStream;
  toChild(line: string, receipt?: string): void;
  endChild(): void;
  toBridge(line: string): void;
  /** Путь проекта у моста и на машине ступени; null или одинаковые — без перевода. */
  bridgeCwd: string;
  stageCwd: string | null;
  /** 0.4.16: вложения треда на исполнителе не по исходному пути — перевод путей в ввод app-server. */
  attachmentPaths?: { from: string; to: string } | null;
  /** 0.6.5: хранилище треда на машине моста → на машине ступени (переводится раньше папки проекта). */
  storagePaths?: { from: string; to: string } | null;
  /** 0.6.13: папки проекта ступени → копия проекта на машине треда (только обратно, path-map relayPairs). */
  homePaths?: readonly { from: string; to: string }[] | null;
  /** Подготовка файлов к ходу (не первому); retryAs: 'limit' — отказ как лимит Codex (0.4.6). */
  prepareFirstAttachments?: boolean;
  prepare(): Promise<{ ok: boolean; message: string; retryAs?: 'limit' | null }>;
  /** Возврат файлов на опору после хода. */
  finish(): Promise<void>;
  rememberRefusedInput?(): Promise<void>;
  /**
   * 0.3.5: лимит из хода (`account/rateLimits/updated` app-server) → монитор каскада.
   * До 0.3.5 лимит Codex из хода в каскад не попадал: исчерпание узнавалось только
   * опросом usageLimits, а квота без опроса оставалась «неизвестной».
   */
  limits?(observation: LimitObservation): void;
  /** 0.4.1: строка «где я выполняюсь» — в конец ввода каждого turn/start (ступень не на машине треда). */
  whereNote?: string | null;
  /** 0.6.12: картинки ступени для «Viewed image» моста (`remote-images.ts`). */
  images?: RemoteImages | null;
  /** 0.5.0: ожидание ответа app-server на `thread/goal/set` (по умолчанию 10 с). */
  goalTimeoutMs?: number;
  /** 0.7.0: доставка и перевод путей `skills/extraRoots/set` на кеш машины ступени. */
  mapSkillRoots?: (roots: readonly string[]) => Promise<string[] | null>;
  /** 0.7.0: личные инструкции `~/.codex/AGENTS.md` (уже дедуплицированные со ступенью). */
  personalInstructions?: string | null;
  /** 0.8.0: источники каталога «Инструменты» для заметки об убранных MCP на чужой ступени. */
  catalogSources?: readonly CatalogSourceInfo[] | null;
  /** 0.8.0: ленивый запрос каталога (вызывается, только если что-то убрано). */
  getCatalogSources?: () => Promise<readonly CatalogSourceInfo[] | null>;
  log(line: string): void;
}

export function startCodexRelay(ports: CodexRelayPorts): { onChildLine(line: string): void; pump: Promise<void> } {
  let first = true;
  let prepared = true; // первый ход подготовил маршрут при старте app-server
  let finishing: Promise<void> = Promise.resolve();
  // Песочница и сеть — ровно как прислал штатный мост BB (0.3.0); меняются только пути.
  // 0.6.5: вложения и хранилище треда переводятся раньше папки проекта (launcher/path-map.ts).
  const pairs = [ports.attachmentPaths ?? null, ports.storagePaths ?? null, ports.stageCwd ? { from: ports.bridgeCwd, to: ports.stageCwd } : null];
  const both = relayPairs(pairs, ports.homePaths ?? []);
  const stageMap = pathMapper(both.forward);
  const bridgeMap = pathMapper(both.back);
  const toStage = (line: string) => stageMap.map(line);
  const toBridge = (line: string) => bridgeMap.map(line);
  // 0.5.0: свои запросы `thread/goal/set` — ответ ждёт реле, мосту он не нужен.
  const goalRequests = new Map<string, (ok: boolean) => void>();
  const goalSet = new Map<string, string>(); // тред Codex → последняя поставленная цель
  async function setGoal(params: Json): Promise<void> {
    const threadId = typeof params.threadId === 'string' ? params.threadId : null;
    const objective = threadId ? codexGoalObjective(params.input) : null;
    if (!threadId || !objective || goalSet.get(threadId) === objective) return;
    const id = `cascade-goal-${randomUUID()}`;
    const answered = new Promise<boolean>(resolve => {
      goalRequests.set(id, resolve);
      setTimeout(() => { if (goalRequests.delete(id)) resolve(false); }, ports.goalTimeoutMs ?? 10_000).unref?.();
    });
    ports.toChild(toStage(JSON.stringify({ jsonrpc: '2.0', id, method: 'thread/goal/set', params: { threadId, objective } })));
    const ok = await answered;
    if (ok) goalSet.set(threadId, objective);
    ports.log(`codex goal ${ok ? 'set' : 'not set'} (${objective.length} chars)`);
  }

  const pump = (async () => {
    const input = createInterface({ input: ports.stdin, crlfDelay: Infinity });
    for await (const line of input) {
      let message: Json | null = null;
      try { message = JSON.parse(line) as Json; } catch { /* не JSON */ }
      if (message?.method === 'turn/start') {
        await finishing; // прежний ход вернул файлы
        const input = (message.params as Json | undefined)?.input;
        const hasLocalAttachments = ports.prepareFirstAttachments && first && Array.isArray(input) &&
          input.some(item => item?.type === 'localImage' || (item?.type === 'text' && /^\[Attached file(?: |: )/u.test(String(item.text))));
        first = false;
        if (!prepared || hasLocalAttachments) {
          prepared = false;
          const ready = await ports.prepare().catch(error => ({ ok: false, message: error instanceof Error ? error.message : String(error) }));
          if (!ready.ok) {
            await ports.rememberRefusedInput?.();
            ports.log(`codex turn refused${'retryAs' in ready && ready.retryAs ? ` (${ready.retryAs})` : ''}: ${ready.message}`);
            const codexThread = typeof (message.params as Json | undefined)?.threadId === 'string' ? String((message.params as Json).threadId) : null;
            if (message.id !== undefined && 'retryAs' in ready && ready.retryAs === 'limit' && codexThread) {
              for (const out of codexLimitTurn(message.id, codexThread, ready.message)) ports.toBridge(out);
            } else if (message.id !== undefined) ports.toBridge(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: ready.message } }));
            continue;
          }
          prepared = true;
        }
      }
      if (message?.method === 'turn/start' || message?.method === 'turn/steer') {
        const params = (message.params ?? {}) as Json;
        if (message.method === 'turn/start') await setGoal(params);
        const receipt = codexInputReceipt(params);
        const where = message.method === 'turn/start' ? ports.whereNote : null;
        if (receipt || where) {
          const input = receipt?.input ?? (Array.isArray(params.input) ? params.input as unknown[] : []);
          if (where) input.push({ type: 'text', text: where });
          ports.toChild(toStage(JSON.stringify({ ...message, params: { ...params, input } })), receipt?.receipt);
          continue;
        }
      }
      if (message?.method === 'thread/start' || message?.method === 'thread/resume') {
        const params = (message.params ?? {}) as Json;
        let nextParams: Json = params;
        let changed = false;
        let mcpNote: string | null = null;
        if (ports.stageCwd && params.config && typeof params.config === 'object' && !Array.isArray(params.config)) {
          const filtered = filterCodexConfig(params.config as Json, { log: ports.log });
          if (filtered.dropped.length > 0) {
            nextParams = { ...nextParams, config: filtered.config };
            const catalog = ports.getCatalogSources ? await ports.getCatalogSources() : ports.catalogSources;
            mcpNote = formatMcpCatalogNote(filtered.dropped, catalog);
            changed = true;
          }
        }
        const extra = [ports.personalInstructions, mcpNote].filter((s): s is string => Boolean(s));
        if (extra.length > 0) {
          const existing = typeof nextParams.developerInstructions === 'string' ? nextParams.developerInstructions.trim() : '';
          const merged = existing ? `${existing}\n\n${extra.join('\n\n')}` : extra.join('\n\n');
          nextParams = { ...nextParams, developerInstructions: merged };
          changed = true;
        }
        if (changed) {
          ports.toChild(toStage(JSON.stringify({ ...message, params: nextParams })));
          continue;
        }
      }
      if (message?.method === 'skills/extraRoots/set' && ports.mapSkillRoots) {
        const params = (message.params ?? {}) as Json;
        const roots = Array.isArray(params.extraRoots) ? params.extraRoots.filter((r): r is string => typeof r === 'string') : [];
        if (roots.length > 0) {
          try {
            const mapped = await ports.mapSkillRoots(roots);
            if (mapped && mapped.length > 0) {
              ports.toChild(toStage(JSON.stringify({ ...message, params: { ...params, extraRoots: mapped } })));
              continue;
            }
          } catch (error) {
            ports.log(`codex skills delivery skipped: ${error instanceof Error ? error.message : String(error)}`);
          }
          if (message.id !== undefined) ports.toBridge(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }));
          continue;
        }
      }
      ports.toChild(toStage(line));
    }
    ports.endChild();
  })();

  return {
    pump,
    onChildLine(line: string) {
      if (goalRequests.size > 0 && line.includes('"cascade-goal-')) {
        try {
          const reply = JSON.parse(line) as Json;
          const done = typeof reply.id === 'string' ? goalRequests.get(reply.id) : undefined;
          if (done) { goalRequests.delete(reply.id as string); done(reply.error === undefined); return; }
        } catch { /* не ответ на наш запрос */ }
      }
      ports.toBridge(toBridge(ports.images ? ports.images.codexLine(line, path => bridgeMap.value(path) as string) : line));
      const limit = ports.limits ? limitFromCodexLine(line) : null;
      if (limit) ports.limits!(limit);
      if (!line.includes('turn/completed')) return;
      try {
        if ((JSON.parse(line) as Json).method !== 'turn/completed') return;
      } catch { return; }
      prepared = false;
      finishing = finishing.then(() => ports.finish()).catch(error => ports.log(`codex finish: ${String(error)}`));
    },
  };
}

/**
 * 0.4.6: ход Codex, завершённый ошибкой лимита, — строки app-server для штатного моста:
 * ответ на `turn/start`, `turn/started`, `error` (usageLimitExceeded, без повтора внутри
 * Codex) и `turn/completed` со статусом failed. Формы — протокол app-server, как его
 * разбирает штатный мост Codex BB 0.50 (Vc/sP, перевод `error` → provider.error rate-limit).
 */
export function codexLimitTurn(requestId: unknown, codexThreadId: string, message: string, turnId = `cascade-limit-${randomUUID()}`): string[] {
  const error = { message, codexErrorInfo: 'usageLimitExceeded', additionalDetails: null };
  const turn = (status: string, err: unknown) => ({ id: turnId, status, items: [], error: err });
  return [
    { jsonrpc: '2.0', id: requestId, result: { turn: turn('inProgress', null) } },
    { jsonrpc: '2.0', method: 'turn/started', params: { threadId: codexThreadId, turn: turn('inProgress', null) } },
    { jsonrpc: '2.0', method: 'error', params: { threadId: codexThreadId, turnId, error, willRetry: false } },
    { jsonrpc: '2.0', method: 'turn/completed', params: { threadId: codexThreadId, turn: turn('failed', error) } },
  ].map(m => JSON.stringify(m));
}

export interface ParkedCodexPorts {
  stdin: NodeJS.ReadableStream;
  toBridge(line: string): void;
  /** Причина отказа: её увидит пользователь в ошибке хода. */
  message: string;
  rememberRefusedInput?(): Promise<void>;
  log(line: string): void;
}

/** Метка отказа app-server на паузе: по ней мост каскада выбирает ступень заново (0.6.8). */
export const PARKED_APP_SERVER = 'app-server на паузе';

/**
 * 0.4.6 (Д1, Д10): app-server «на паузе». Маршрут при старте app-server отказал с
 * автоповтором (переход на Claude, ожидание сброса): вместо выхода с кодом 75
 * (неповторяемая ошибка хода) запускатель сам отвечает штатному мосту — рукопожатие,
 * resume прежней сессии — и отдаёт ход как лимит Codex. Новую сессию Codex
 * (thread/start) на паузе не создаёт — ошибка с причиной. Конец stdin — выход.
 */
export async function runParkedCodex(ports: ParkedCodexPorts): Promise<void> {
  const input = createInterface({ input: ports.stdin, crlfDelay: Infinity });
  const reply = (id: unknown, result: unknown) => ports.toBridge(JSON.stringify({ jsonrpc: '2.0', id, result }));
  const fail = (id: unknown, text: string) => ports.toBridge(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: text } }));
  for await (const line of input) {
    let message: Json;
    try { message = JSON.parse(line) as Json; } catch { continue; }
    const id = message.id;
    const method = typeof message.method === 'string' ? message.method : null;
    if (method === null || id === undefined) continue; // ответы и уведомления — некому
    const params = (message.params ?? {}) as Json;
    switch (method) {
      case 'initialize': reply(id, { userAgent: 'cascade-parked/0.0.0' }); break;
      case 'skills/extraRoots/set': reply(id, {}); break;
      case 'thread/resume':
        if (typeof params.threadId === 'string' && params.threadId) reply(id, { thread: { id: params.threadId } });
        else fail(id, ports.message);
        break;
      case 'turn/start': {
        const thread = typeof params.threadId === 'string' ? params.threadId : null;
        await ports.rememberRefusedInput?.();
        ports.log(`parked turn → limit: ${ports.message}`);
        if (thread) for (const out of codexLimitTurn(id, thread, ports.message)) ports.toBridge(out);
        else fail(id, ports.message);
        break;
      }
      default: fail(id, `Каскад подписок: ${PARKED_APP_SERVER} — ${ports.message}`);
    }
  }
}

/**
 * `account/rateLimits/updated` app-server Codex → наблюдение лимита (0.3.5).
 * Окно с usedPercent ≥ 100 — `rejected` до самого позднего его сброса; иначе
 * `allowed`. `raw` — само уведомление: сервер отдаёт его адаптеру Codex.
 */
export function limitFromCodexLine(line: string): LimitObservation | null {
  if (!line.includes('account/rateLimits/updated')) return null;
  let message: Json;
  try { message = JSON.parse(line) as Json; } catch { return null; }
  if (message.method !== 'account/rateLimits/updated') return null;
  const params = (message.params ?? {}) as Json;
  const limits = (params.rateLimits ?? {}) as Json;
  const windows = ['primary', 'secondary'].map(slot => (limits[slot] ?? null) as Json | null).filter((w): w is Json => w !== null && typeof w.usedPercent === 'number');
  if (windows.length === 0) return null;
  const full = windows.filter(w => (w.usedPercent as number) >= 100);
  const resets = full.map(w => (typeof w.resetsAt === 'number' ? w.resetsAt * 1000 : null)).filter((t): t is number => t !== null);
  return {
    status: full.length > 0 ? 'rejected' : 'allowed',
    resetsAt: full.length > 0 && resets.length > 0 ? Math.max(...resets) : null,
    windowType: full.length > 0 ? 'codex-rate-limits' : null,
    raw: { method: 'account/rateLimits/updated', params: { rateLimits: limits } },
  };
}

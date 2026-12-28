// Запуск нативного CLI на другой машине через терминал BB.
//
// Надёжность:
// - терминал живёт на демоне машины ступени и не зависит от связи с нами;
//   его вывод хранится в прокрутке с номерами (seq), поэтому после обрыва
//   опрос продолжается с последнего seq без потерь;
// - сбой опроса повторяется с паузой до `reconnectMs` суммарно; дальше — авария
//   (ход завершается ошибкой, повтор автоматически не делаем: правило «Mac
//   пропал посреди хода — ждём или спрашиваем владельца»);
// - усечённая прокрутка (`truncated`) — авария, а не повод отдать испорченный поток;
// - кадры O нумеруются агентом: пропуск номера — авария;
// - агент сам останавливает CLI, если от нас нет сердцебиения `watchdogMs`.
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { agentArgv } from './agent-source.ts';
import { ACK_WINDOW_FRAMES, AGENT_PROTOCOL_VERSION, LineSplitter, WINDOWED_FRAMES, beginFrame, chunkFrames, trackedInputFrames, encodeClientFrame, parseAgentLine, type BeginHeader } from './protocol.ts';
import { newTerminalId, TerminalApiError, type TerminalApi } from './terminal-api.ts';

export interface RemoteRunOptions {
  api: TerminalApi;
  hostId: string;
  /** Папка на машине ступени (общий путь проекта). */
  cwd: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Файл сессии с машины треда для --resume (уже прочитанный) и куда вернуть итог. */
  session: { id: string; put: Buffer | null; get: boolean } | null;
  stdin: NodeJS.ReadableStream;
  stdout: { write(data: Buffer): unknown };
  stderr: { write(data: Buffer | string): unknown };
  /** Принять файл сессии после хода. */
  onSession?(data: Buffer): void | Promise<void>;
  inputReceipt?(chunk: Buffer): string | undefined;
  onInputWritten?(receipt: string): Promise<void>;
  signal?: AbortSignal;
  pollMs?: number;
  idlePollMs?: number;
  reconnectMs?: number;
  readyTimeoutMs?: number;
  watchdogMs?: number;
  /** Окно подтверждений кадров агента (0.4.10); 0 — без окна. */
  ackWindow?: number;
  sleep?(ms: number): Promise<void>;
  now?(): number;
  log?(line: string): void;
  terminalId?: string;
  /**
   * 0.4.16: только забрать продолжение файла сессии с машины ступени (после обрыва хода
   * там остался хвост). Копия ступени не меняется: P не шлём, при расхождении — выходим.
   * `command` — безобидная команда (`true`), которую агент запускает ради выдачи файла.
   */
  pullOnly?: boolean;
  /** 0.6.1: перевод строк JSON-RPC Codex на машину ступени (BeginHeader.stageRewrite). */
  stageRewrite?: 'codex';
  /** 0.8.0: проброс stdio bb-bridge (ACP) через кадры MB/MR на машину треда. */
  bbBridge?: {
    shimPath: string;
    onStageData(data: Buffer): void;
    setReplyWriter(write: (data: Buffer) => void): void;
  };
}

/** 0.4.16: исход забора сессии (`pullOnly`). */
export type SessionPull = 'tail' | 'same' | 'diverged' | 'missing' | 'error';

export interface RemoteRunResult { code: number; signal: string | null; terminalId: string; pulled?: SessionPull }

export class RemoteRunError extends Error {
  readonly terminalId: string | null;
  readonly kind: 'start' | 'transport' | 'agent' | 'protocol';
  constructor(kind: RemoteRunError['kind'], message: string, terminalId: string | null) {
    super(message);
    this.kind = kind;
    this.terminalId = terminalId;
  }
}

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export async function runRemote(options: RemoteRunOptions): Promise<RemoteRunResult> {
  const { api } = options;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const pollMs = options.pollMs ?? 120;
  const idlePollMs = options.idlePollMs ?? 600;
  const reconnectMs = options.reconnectMs ?? 90_000;
  const readyTimeoutMs = options.readyTimeoutMs ?? 60_000;
  const terminalId = options.terminalId ?? newTerminalId();

  try {
    await api.create({ id: terminalId, hostId: options.hostId, cwd: options.cwd, argv: agentArgv(), title: `cascade · ${options.command}` });
  } catch (error) {
    throw new RemoteRunError('start', `не удалось открыть терминал на машине ступени: ${error instanceof Error ? error.message : String(error)}`, null);
  }
  log(`terminal ${terminalId} on ${options.hostId}`);

  // Очередь ввода: строго по порядку, с повтором при временном сбое.
  let sendChain: Promise<void> = Promise.resolve();
  let sendError: Error | null = null;
  const send = (frames: string[]) => {
    if (frames.length === 0) return sendChain;
    // Склеиваем кадры в пачки до ~48 КиБ: меньше запросов на большой ввод.
    const batches: string[] = [];
    let current = '';
    for (const frame of frames) {
      if (current.length + frame.length > 48_000 && current) { batches.push(current); current = ''; }
      current += frame;
    }
    if (current) batches.push(current);
    sendChain = sendChain.then(async () => {
      for (const batch of batches) await withRetry(() => api.input(terminalId, Buffer.from(batch, 'latin1')));
    }).catch(error => { sendError = error instanceof Error ? error : new Error(String(error)); });
    return sendChain;
  };

  async function withRetry<T>(op: () => Promise<T>): Promise<T> {
    const started = now();
    let delay = 250;
    for (;;) {
      try { return await op(); } catch (error) {
        const transient = !(error instanceof TerminalApiError) || error.transient;
        if (!transient || now() - started > reconnectMs) throw error;
        log(`retry after ${error instanceof Error ? error.message : String(error)}`);
        await sleep(delay);
        delay = Math.min(delay * 2, 5_000);
      }
    }
  }

  const splitter = new LineSplitter();
  let seq = 0;
  let expectedO = 0;
  let ready = false;
  let exit: RemoteRunResult | null = null;
  const sessionParts: Buffer[] = [];
  let sessionDone = false;
  const startedAt = now();
  let lastHeartbeatSent = 0;
  let stdinClosed = false;
  const ackWindow = options.ackWindow ?? ACK_WINDOW_FRAMES;
  const pullOnly = options.pullOnly === true;
  let pulled: SessionPull = 'error';
  let received = 0;
  let ackedSent = 0;

  const onStdin = (chunk: Buffer | string) => {
    const data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    const receipt = options.inputReceipt?.(data);
    const frames = receipt ? trackedInputFrames(receipt, data) : chunkFrames('I', data);
    if (ready) void send(frames);
    else pendingInput.push(...frames);
  };
  const onStdinEnd = () => { stdinClosed = true; if (ready) void send([encodeClientFrame('C')]); };
  const pendingInput: string[] = [];
  options.stdin.on('data', onStdin);
  options.stdin.on('end', onStdinEnd);
  const onAbort = () => { void send([encodeClientFrame('K', 'SIGTERM')]); };
  options.signal?.addEventListener('abort', onAbort);

  const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  // Копия сессии у запускателя: её шлём на ступень (только недостающий хвост) и
  // от неё принимаем обратно только новый хвост (0.4.12).
  const put = options.session?.put ?? null;
  const base = put ? { bytes: put.length, sha256: sha(put) } : null;
  const header = (putInfo: BeginHeader['sessionPut']): BeginHeader => ({
    args: options.args, cwd: options.cwd, env: options.env, command: options.command,
    sessionId: options.session?.id ?? null,
    sessionPut: putInfo,
    sessionGet: options.session?.get ?? false,
    watchdogMs: options.watchdogMs ?? 120_000,
    ...(ackWindow > 0 ? { ackWindow } : {}),
    ...(base ? { sessionBase: base } : {}),
    ...(options.stageRewrite ? { stageRewrite: options.stageRewrite } : {}),
    ...(options.bbBridge ? { bbBridgeShimPath: options.bbBridge.shimPath } : {}),
  });
  if (options.bbBridge) {
    options.bbBridge.setReplyWriter(data => {
      if (data.length === 0) return;
      void send(chunkFrames('MR', data));
    });
  }
  /** Окончательный B, хвост сессии (from — с какого байта; null — не слать), старт CLI. */
  async function begin(from: number | null): Promise<void> {
    ready = true;
    const frames: string[] = [];
    if (put && from !== null) {
      frames.push(beginFrame(header({ bytes: put.length, sha256: base!.sha256, ...(from > 0 ? { from } : {}) })));
      frames.push(...chunkFrames('P', gzipSync(put.subarray(from))));
      log(`session put ${put.length - from}B of ${put.length}B`);
    } else frames.push(beginFrame(header(null)));
    frames.push(encodeClientFrame('G'));
    for (const frame of pendingInput.splice(0)) frames.push(frame);
    if (stdinClosed) frames.push(encodeClientFrame('C'));
    await send(frames);
  }

  async function handleFrameLine(line: string): Promise<void> {
    const frame = parseAgentLine(line);
    if (!frame) return;
    if (WINDOWED_FRAMES.has(frame.type)) received += 1;
    switch (frame.type) {
      case 'R': {
        if (frame.version !== AGENT_PROTOCOL_VERSION) throw new RemoteRunError('protocol', `версия агента ${frame.version}, ожидалась ${AGENT_PROTOCOL_VERSION}`, terminalId);
        // 0.4.12: есть своя копия сессии — сначала спрашиваем, что уже лежит на ступени (Q).
        if (base) { await send([beginFrame({ ...header(null), sessionQuery: true })]); return; }
        await begin(null);
        return;
      }
      case 'Q': {
        if (ready || !base || !put) return;
        if (pullOnly) {
          // 0.4.16: забираем только продолжение нашей копии; ничего не шлём на ступень.
          const prefix = frame.bytes > 0 && frame.bytes <= put.length && frame.sha256 === sha(put.subarray(0, frame.bytes));
          const outcome: SessionPull | null = frame.bytes === 0 ? 'missing'
            : frame.extendsLocal ? (frame.bytes > base.bytes ? null : 'same')
            : prefix ? 'same' : 'diverged';
          log(`session pull: на ступени ${frame.bytes}B, у нас ${put.length}B → ${outcome ?? 'хвост'}`);
          if (outcome) { pulled = outcome; exit = { code: 0, signal: null, terminalId }; return; }
          await begin(null);
          return;
        }
        if (frame.extendsLocal) { log(`session put 0B: на ступени ${frame.bytes}B, продолжение нашей копии`); await begin(null); return; }
        const sameStart = frame.bytes > 0 && frame.bytes <= put.length && frame.sha256 === sha(put.subarray(0, frame.bytes));
        await begin(sameStart ? frame.bytes : 0);
        return;
      }
      case 'O':
        if (frame.seq !== expectedO) throw new RemoteRunError('protocol', `пропуск в потоке CLI: ожидался кадр ${expectedO}, пришёл ${frame.seq}`, terminalId);
        expectedO += 1;
        options.stdout.write(frame.data);
        return;
      case 'E': options.stderr.write(frame.data); return;
      case 'D': await options.onInputWritten?.(frame.receipt); return;
      case 'MB': options.bbBridge?.onStageData(frame.data); return;
      case 'S': sessionParts.push(frame.data); return;
      case 'SE': {
        sessionDone = true;
        if (frame.sha256 && options.onSession) {
          const tail = gunzipSync(Buffer.concat(sessionParts));
          if (frame.from > 0 && (!put || put.length < frame.from)) {
            options.stderr.write('cascade: файл сессии вернулся хвостом без начала, локальная копия не обновлена\n');
            return;
          }
          const data = frame.from > 0 ? Buffer.concat([put!.subarray(0, frame.from), tail]) : tail;
          log(`session get ${tail.length}B of ${data.length}B`);
          if (createHash('sha256').update(data).digest('hex') !== frame.sha256) {
            options.stderr.write('cascade: файл сессии повреждён при возврате, локальная копия не обновлена\n');
          } else { await options.onSession(data); pulled = 'tail'; }
        } else if (!frame.sha256) pulled = 'missing';
        return;
      }
      case 'X': exit = { code: frame.code ?? (frame.signal ? 1 : 0), signal: frame.signal, terminalId }; return;
      case 'F': throw new RemoteRunError('agent', frame.message, terminalId);
      case 'H': return;
    }
  }

  let failureStarted: number | null = null;
  try {
    while (!exit) {
      if (sendError) throw new RemoteRunError('transport', `ввод не доставлен: ${(sendError as Error).message}`, terminalId);
      if (!ready && now() - startedAt > readyTimeoutMs) throw new RemoteRunError('start', 'агент на машине ступени не ответил (нет node или машина не отвечает)', terminalId);
      if (now() - lastHeartbeatSent > 5_000 && ready) { lastHeartbeatSent = now(); void send([encodeClientFrame('H')]); }
      let batch;
      try {
        batch = await api.output(terminalId, seq, AbortSignal.timeout(30_000));
        failureStarted = null;
      } catch (error) {
        const transient = !(error instanceof TerminalApiError) || error.transient;
        failureStarted ??= now();
        if (!transient || now() - failureStarted > reconnectMs) throw new RemoteRunError('transport', `поток с машины ступени прервался: ${error instanceof Error ? error.message : String(error)}`, terminalId);
        log(`poll retry: ${error instanceof Error ? error.message : String(error)}`);
        await sleep(Math.min(5_000, 250 * 2 ** Math.min(5, Math.floor((now() - failureStarted) / 1_000))));
        continue;
      }
      if (batch.truncated) throw new RemoteRunError('transport', 'прокрутка терминала усечена — часть вывода CLI потеряна', terminalId);
      for (const chunk of batch.chunks) {
        if (chunk.seq < seq) continue;
        for (const line of splitter.push(Buffer.from(chunk.dataBase64, 'base64'))) {
          await handleFrameLine(line);
          if (exit) break;
        }
        if (exit) break;
      }
      seq = Math.max(seq, batch.nextSeq);
      if (exit) break;
      // Подтверждаем прочитанное — агент шлёт следующую часть окна (0.4.10).
      if (ackWindow > 0 && received > ackedSent) { ackedSent = received; void send([encodeClientFrame('A', String(received))]); }
      if (batch.status === 'exited' && batch.chunks.length === 0) {
        throw new RemoteRunError('agent', `агент завершился без кода выхода CLI (код терминала ${batch.exitCode ?? '—'})`, terminalId);
      }
      await sleep(batch.chunks.length > 0 ? pollMs : idlePollMs);
    }
    // Кадры S/SE идут до X, поэтому файл сессии уже принят.
    if (options.session?.get && !sessionDone && !pullOnly) options.stderr.write('cascade: файл сессии не вернулся с машины ступени\n');
    const done = exit as unknown as RemoteRunResult;
    return pullOnly ? { ...done, pulled } : done;
  } catch (error) {
    // Авария: просим агента остановить CLI, терминал закрываем.
    await send([encodeClientFrame('K', 'SIGTERM')]).catch(() => {});
    throw error instanceof RemoteRunError ? error : new RemoteRunError('protocol', error instanceof Error ? error.message : String(error), terminalId);
  } finally {
    options.stdin.off('data', onStdin);
    options.stdin.off('end', onStdinEnd);
    options.signal?.removeEventListener('abort', onAbort);
    await sendChain.catch(() => {});
    await api.close(terminalId).catch(() => {});
  }
}

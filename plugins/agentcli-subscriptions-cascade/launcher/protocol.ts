// Кадры между запускателем (машина треда) и агентом на машине ступени.
// Канал — терминал BB: байты идут через PTY, поэтому каждый кадр — одна
// ASCII-строка `@@CX <тип> <поля…>`, полезная нагрузка в base64. PTY может
// превратить \n в \r\n и подмешать постороннее (баннер оболочки) — такие
// строки разборщик пропускает.
//
// Агент → запускатель:
//   R <версия>             агент готов, ввод принимается
//   O <seq> <b64>           кусок stdout CLI (seq — непрерывный счётчик кадров O)
//   E <b64>                 кусок stderr CLI
//   S <b64>                 кусок файла сессии (gzip), после выхода CLI
//   SE <sha256|none> [от]   конец файла сессии; «от» — S несут только хвост с этого
//                           байта (начало запускатель берёт из своей копии, 0.4.12)
//   Q <байт> <sha256> <0|1> файл сессии здесь: длина, sha256, продолжает ли он копию
//                           запускателя (ответ на B с sessionQuery, 0.4.12)
//   D <id>                 подтверждение записи сообщения в stdin CLI
//   X <код> <сигнал|->      CLI завершился; после X кадров нет
//   F <b64 сообщения>       авария агента
//   H                       сердцебиение
// Кадры O, E, S, SE, X при ackWindow в B агент шлёт не дальше окна от
// подтверждённого (0.4.10): прокрутка терминала BB (~4 МБ) не переполняется,
// даже когда файл сессии больше неё.
// Запускатель → агент:
//   B <b64 json>            начало: аргументы, папка, env, сведения о сессии
//   P <b64>                 кусок файла сессии для --resume (gzip)
//   G                       старт CLI
//   I <b64>                 stdin CLI
//   J <id> <номер> <всего> <b64>  stdin CLI с подтверждением и защитой от повторных кадров
//   C                       закрыть stdin CLI
//   K <сигнал>              послать сигнал CLI
//   H                       сердцебиение
//   A <n>                   принято n кадров из окна (O, E, S, SE, X)

export const FRAME_PREFIX = '@@CX ';
export const AGENT_PROTOCOL_VERSION = 2;
/** Сырые байты в одном кадре: base64 4 КиБ строки, PTY-буфер не переполняется. */
export const FRAME_CHUNK_BYTES = 3000;

export type AgentFrame =
  | { type: 'R'; version: number }
  | { type: 'O'; seq: number; data: Buffer }
  | { type: 'E'; data: Buffer }
  | { type: 'S'; data: Buffer }
  | { type: 'SE'; sha256: string | null; from: number }
  | { type: 'Q'; bytes: number; sha256: string | null; extendsLocal: boolean }
  | { type: 'D'; receipt: string }
  | { type: 'MB'; data: Buffer }
  | { type: 'X'; code: number | null; signal: string | null }
  | { type: 'F'; message: string }
  | { type: 'H' };

export interface BeginHeader {
  args: string[];
  cwd: string;
  /** Переменные для CLI поверх окружения машины ступени (только разрешённые). */
  env: Record<string, string>;
  /** Какой CLI запускать: имя в PATH машины ступени. */
  command: string;
  /** ID сессии для --resume/--session-id; null — сессию не переносим. */
  sessionId: string | null;
  /** Будет ли кадр P (файл сессии для продолжения); from — P несут хвост с этого байта (0.4.12). */
  sessionPut: { bytes: number; sha256: string; from?: number } | null;
  /** 0.4.12: сначала спросить агента о его копии (кадр Q), потом придёт окончательный B. */
  sessionQuery?: boolean;
  /** 0.4.12: копия запускателя — для Q и для возврата только нового хвоста. */
  sessionBase?: { bytes: number; sha256: string } | null;
  /** Вернуть ли файл сессии после выхода (нет при --no-session-persistence). */
  sessionGet: boolean;
  /** Сторожевой таймер агента: столько мс без сердцебиения — CLI останавливается. */
  watchdogMs: number;
  /** Окно кадров без подтверждения A (0.4.10); нет — агент шлёт без ограничения. */
  ackWindow?: number;
  /**
   * 0.6.1: `codex` — агент переводит строки JSON-RPC моста Codex на эту машину (хранилище
   * треда, bb и корни записи песочницы машины моста → свои). Нет — ввод идёт как есть.
   */
  stageRewrite?: 'codex';
  /** 0.8.0: заранее выбранный путь шима bb-bridge на ступени (без подмены текста в потоке). */
  bbBridgeShimPath?: string;
}

/** Окно по умолчанию: 256 кадров по ≤ 4 КиБ строки ≈ 1 МиБ при прокрутке ~4 МБ. */
export const ACK_WINDOW_FRAMES = 256;
/** Кадры, которые идут через окно подтверждений. */
export const WINDOWED_FRAMES: ReadonlySet<AgentFrame['type']> = new Set(['O', 'E', 'S', 'SE', 'D', 'MB', 'X']);

const B64 = /^[A-Za-z0-9+/=]*$/;

export function encodeClientFrame(type: 'B' | 'P' | 'G' | 'I' | 'J' | 'C' | 'K' | 'H' | 'A' | 'MR', payload?: Buffer | string): string {
  if (payload === undefined) return `${FRAME_PREFIX}${type}\n`;
  const text = typeof payload === 'string' ? payload : payload.toString('base64');
  return `${FRAME_PREFIX}${type} ${text}\n`;
}

export function beginFrame(header: BeginHeader): string {
  return encodeClientFrame('B', Buffer.from(JSON.stringify(header), 'utf8'));
}

/** Режет буфер на кадры заданного типа (I или P). */
export function chunkFrames(type: 'I' | 'P' | 'MR', data: Buffer, size = FRAME_CHUNK_BYTES): string[] {
  const frames: string[] = [];
  for (let offset = 0; offset < data.length; offset += size) frames.push(encodeClientFrame(type, data.subarray(offset, offset + size)));
  return frames;
}

export function trackedInputFrames(receipt: string, data: Buffer): string[] {
  const count = Math.ceil(data.length / FRAME_CHUNK_BYTES);
  return Array.from({ length: count }, (_, index) => {
    const chunk = data.subarray(index * FRAME_CHUNK_BYTES, (index + 1) * FRAME_CHUNK_BYTES);
    return encodeClientFrame('J', `${receipt} ${index} ${count} ${chunk.toString('base64')}`);
  });
}

/** Разбор одной строки агента. Чужие и битые строки → null. */
export function parseAgentLine(raw: string): AgentFrame | null {
  const line = raw.replace(/\r+$/u, '');
  const start = line.indexOf(FRAME_PREFIX);
  if (start === -1) return null;
  const parts = line.slice(start + FRAME_PREFIX.length).split(' ');
  const [type, a, b] = parts;
  const b64 = (value: string | undefined): Buffer | null => value !== undefined && B64.test(value) ? Buffer.from(value, 'base64') : null;
  switch (type) {
    case 'R': return { type: 'R', version: Number(a) || 0 };
    case 'H': return { type: 'H' };
    case 'D': return a && /^[a-f0-9-]{36}$/u.test(a) ? { type: 'D', receipt: a } : null;
    case 'O': {
      const seq = Number(a);
      const data = b64(b);
      return Number.isInteger(seq) && seq >= 0 && data ? { type: 'O', seq, data } : null;
    }
    case 'E': case 'S': case 'MB': {
      const data = b64(a);
      return data ? { type, data } : null;
    }
    case 'SE': {
      const from = b === undefined ? 0 : Number(b);
      return { type: 'SE', sha256: a && /^[0-9a-f]{64}$/u.test(a) ? a : null, from: Number.isInteger(from) && from >= 0 ? from : 0 };
    }
    case 'Q': {
      const bytes = Number(a);
      const sha = b && /^[0-9a-f]{64}$/u.test(b) ? b : null;
      return Number.isInteger(bytes) && bytes >= 0 ? { type: 'Q', bytes, sha256: sha, extendsLocal: parts[3] === '1' } : null;
    }
    case 'X': {
      const code = a === undefined || a === '-' ? null : Number(a);
      return { type: 'X', code: code === null || Number.isInteger(code) ? code : null, signal: b && b !== '-' ? b : null };
    }
    case 'F': {
      const data = b64(a);
      return { type: 'F', message: data ? data.toString('utf8') : 'агент сообщил об аварии' };
    }
    default: return null;
  }
}

/** Собирает строки из потока байтов PTY. */
export class LineSplitter {
  private rest = '';
  push(chunk: Buffer | string): string[] {
    this.rest += typeof chunk === 'string' ? chunk : chunk.toString('latin1');
    const lines = this.rest.split('\n');
    this.rest = lines.pop() ?? '';
    // Защита от мусора без перевода строки: не копим больше 1 МиБ.
    if (this.rest.length > 1 << 20) this.rest = '';
    return lines;
  }
}

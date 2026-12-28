// Агент на машине ступени. Запускается в терминале BB как
//   sh -lc 'exec node -e "$1$2…"' cascade-agent <части AGENT_SOURCE>
// Исходник режется на части: BB принимает элемент argv не длиннее 10000 символов.
// Логин-оболочка даёт PATH пользователя (claude, codex). Агент запускает
// нативный CLI под логином этой машины, сам ничего не знает об аккаунтах.
// Протокол кадров — launcher/protocol.ts. Код — обычный JS без зависимостей:
// на машине ступени есть только node.

export const AGENT_SOURCE = String.raw`
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const P = '@@CX ';
const CHUNK = 3000;
const out = line => process.stdout.write(P + line + '\n');
const b64 = buf => Buffer.from(buf).toString('base64');
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
let child = null, header = null, putParts = [], lastSeen = Date.now(), seq = 0, exiting = false;
// Окно подтверждений (0.4.10): кадры CLI и файла сессии ждут в очереди, пока
// запускатель не подтвердит прочитанное (A). Без ackWindow в B — как раньше.
let queue = [], qHead = 0, sent = 0, acked = 0, finishCode = null;
const windowSize = () => (header && header.ackWindow) || 0;
function emit(line) {
  if (!windowSize()) return out(line);
  queue.push(line);
  flush();
}
function flush() {
  const w = windowSize();
  while (qHead < queue.length && (!w || sent - acked < w)) { out(queue[qHead]); queue[qHead++] = null; sent += 1; }
  if (qHead > 4096 && qHead * 2 > queue.length) { queue = queue.slice(qHead); qHead = 0; }
  const backlog = queue.length - qHead;
  if (child && backlog < 256) { if (!pendingWrites) child.stdout.resume(); child.stderr.resume(); }
  if (finishCode !== null && backlog === 0) finish(finishCode);
}
function backpressure() {
  if (child && queue.length - qHead > 2048) { child.stdout.pause(); child.stderr.pause(); }
}
const fail = msg => { out('F ' + b64(String(msg).slice(0, 2000))); finish(70); };
let bridgeSrv = null, bridgeSock = null, bridgeSockPath = null, bridgeShimPath = null;
function cleanupBridge() {
  try { if (bridgeSock) bridgeSock.destroy(); } catch {}
  try { if (bridgeSrv) bridgeSrv.close(); } catch {}
  try { if (bridgeSockPath) fs.unlinkSync(bridgeSockPath); } catch {}
  try { if (bridgeShimPath) fs.unlinkSync(bridgeShimPath); } catch {}
  bridgeSrv = bridgeSock = bridgeSockPath = bridgeShimPath = null;
}
function setupBridgeShim() {
  if (bridgeShimPath) return bridgeShimPath;
  const tag = process.pid + '-' + crypto.randomBytes(4).toString('hex');
  bridgeSockPath = path.join(os.tmpdir(), 'bb-cascade-bridge-' + tag + '.sock');
  bridgeShimPath = path.join(os.tmpdir(), 'bb-cascade-shim-' + tag + '.mjs');
  bridgeSrv = net.createServer(sock => {
    bridgeSock = sock;
    sock.on('data', d => { for (let i = 0; i < d.length; i += CHUNK) emit('MB ' + b64(d.subarray(i, i + CHUNK))); });
    sock.on('close', () => { if (bridgeSock === sock) bridgeSock = null; });
    sock.on('error', () => {});
  });
  bridgeSrv.listen(bridgeSockPath, () => { try { fs.chmodSync(bridgeSockPath, 0o600); } catch {} });
  const shim = 'import net from "node:net";const s=net.createConnection(' + JSON.stringify(bridgeSockPath) + ');process.stdin.pipe(s);s.pipe(process.stdout);s.on("close",()=>process.exit(0));s.on("error",()=>process.exit(1));\n';
  fs.writeFileSync(bridgeShimPath, shim, { mode: 0o600 });
  return bridgeShimPath;
}
function finish(code) {
  if (exiting) return; exiting = true;
  cleanupBridge();
  process.stdout.write('', () => process.exit(code));
  setTimeout(() => process.exit(code), 2000).unref();
}
process.on('uncaughtException', e => fail('agent: ' + (e && e.message || e)));
if (process.stdin.isTTY && process.stdin.setRawMode) process.stdin.setRawMode(true);
function sessionFile(cwd, id) {
  const base = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(base, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), id + '.jsonl');
}
// Под root Claude не принимает --dangerously-skip-permissions. Штатный мост BB
// на такой машине сам ставит permission-mode default (разрешения тогда идут
// через can_use_tool и одобряются мостом) — делаем так же.
function rootSafeArgs(args) {
  if (!(process.getuid && process.getuid() === 0) || process.env.IS_SANDBOX) return args;
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--allow-dangerously-skip-permissions' || a === '--dangerously-skip-permissions') continue;
    if (a === '--permission-mode=bypassPermissions') { out.push('--permission-mode=default'); continue; }
    if (a === '--permission-mode' && args[i + 1] === 'bypassPermissions') { out.push(a, 'default'); i += 1; continue; }
    out.push(a);
  }
  return out;
}
// Окружение CLI ступени: из окружения терминала BB этой машины остаются только
// её собственный адрес сервера и путь bb (BB_SERVER_URL, BB_CLI,
// BB_HOST_DAEMON_PORT); тред (BB_THREAD_ID, BB_PROJECT_ID, BB_ENVIRONMENT_ID)
// приходит от запускателя. Хранилище треда — папка этой машины:
// <данные BB>/thread-storage/<тред> (данные BB — по пути bb, иначе ~/.bb).
const MACHINE_BB = new Set(['BB_SERVER_URL', 'BB_CLI', 'BB_HOST_DAEMON_PORT']);
function bbDataDir(env) {
  const m = /^(.*)[\/]npm[\/]lib[\/]node_modules[\/]/.exec(env.BB_CLI || '');
  if (m) return m[1];
  // 0.6.1: bb из каталога версий приложения: <данные BB>/app-versions/<версия>/…
  const v = /^(.*)[\/]app-versions[\/][^\/]+[\/]/.exec(env.BB_CLI || '');
  return v ? v[1] : path.join(os.homedir(), '.bb');
}
function stageEnv(base, extra) {
  const env = {};
  for (const [k, v] of Object.entries(base)) if (!/^(BB_|CASCADE_)/.test(k) || MACHINE_BB.has(k)) env[k] = v;
  for (const [k, v] of Object.entries(extra)) if (!MACHINE_BB.has(k)) env[k] = v;
  delete env.BB_THREAD_STORAGE;
  if (env.BB_THREAD_ID && /^thr_[a-z0-9]+$/.test(env.BB_THREAD_ID)) {
    const dir = path.join(bbDataDir(env), 'thread-storage', env.BB_THREAD_ID);
    try { fs.mkdirSync(dir, { recursive: true }); env.BB_THREAD_STORAGE = dir; } catch {}
  }
  return env;
}
// 0.6.1 (stageRewrite: 'codex'): строки JSON-RPC штатного моста Codex несут значения машины
// моста: хранилище треда и путь/адрес bb в shell_environment_policy.set, корни записи
// песочницы (хранилище треда, git-каталоги). На этой машине их нет — bwrap не запускает ни
// одной команды. Здесь они заменяются своими: BB_* — из окружения CLI ступени, хранилище
// треда — своё, корней, которых здесь нет, песочница не получает. Личность треда
// (BB_THREAD_ID, BB_PROJECT_ID, BB_ENVIRONMENT_ID) одинакова на обеих машинах и не меняется.
const STAGE_BB = ['BB_THREAD_STORAGE', 'BB_CLI', 'BB_SERVER_URL', 'BB_HOST_DAEMON_PORT'];
const STORAGE_ROOT = /[\/]thread-storage[\/]thr_[a-z0-9]+[\/]?$/;
let childEnv = {}, inBuf = Buffer.alloc(0);
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
function stageSet(set, prefix) {
  for (const k of STAGE_BB) {
    const key = prefix + k;
    if (!own(set, key)) continue;
    if (childEnv[k]) set[key] = childEnv[k]; else delete set[key];
  }
}
function stageRoots(roots) {
  const kept = [];
  for (const r of roots) {
    let v = r;
    if (typeof r === 'string' && !fs.existsSync(r)) v = STORAGE_ROOT.test(r) && childEnv.BB_THREAD_STORAGE ? childEnv.BB_THREAD_STORAGE : null;
    if (v !== null && !kept.includes(v)) kept.push(v);
  }
  return kept;
}
function codexStageLine(line) {
  if (!line.includes('"params"')) return line;
  try {
    const m = JSON.parse(line);
    const p = m && m.params;
    if (!p || typeof p !== 'object') return line;
    const was = JSON.stringify(p);
    const cfg = p.config;
    if (cfg && typeof cfg === 'object') {
      stageSet(cfg, 'shell_environment_policy.set.');
      const sep = cfg.shell_environment_policy;
      if (sep && typeof sep === 'object' && sep.set && typeof sep.set === 'object') stageSet(sep.set, '');
      if (Array.isArray(cfg['sandbox_workspace_write.writable_roots'])) cfg['sandbox_workspace_write.writable_roots'] = stageRoots(cfg['sandbox_workspace_write.writable_roots']);
    }
    if (p.sandboxPolicy && typeof p.sandboxPolicy === 'object' && Array.isArray(p.sandboxPolicy.writableRoots)) p.sandboxPolicy.writableRoots = stageRoots(p.sandboxPolicy.writableRoots);
    return JSON.stringify(p) === was ? line : JSON.stringify(m);
  } catch { return line; }
}
/** Ввод CLI: без stageRewrite — как есть; с ним — целыми строками (\n), каждая через codexStageLine. */
function stageInput(data) {
  if (bridgeShimPath && data.includes('__CASCADE_BB_BRIDGE_SHIM__')) {
    data = Buffer.from(data.toString('utf8').split('__CASCADE_BB_BRIDGE_SHIM__').join(bridgeShimPath), 'utf8');
  }
  if (!header || header.stageRewrite !== 'codex') return data;
  inBuf = inBuf.length ? Buffer.concat([inBuf, data]) : data;
  const nl = inBuf.lastIndexOf(10);
  if (nl === -1) return Buffer.alloc(0);
  const whole = inBuf.subarray(0, nl + 1).toString('utf8');
  inBuf = inBuf.subarray(nl + 1);
  const lines = whole.split('\n');
  return Buffer.from(lines.map((l, i) => i === lines.length - 1 ? l : codexStageLine(l)).join('\n'), 'utf8');
}
function start() {
  const h = header;
  if (!fs.existsSync(h.cwd)) return fail('нет папки ' + h.cwd + ' на этой машине');
  if (h.sessionPut && h.sessionId) {
    let data = zlib.gunzipSync(Buffer.concat(putParts));
    // 0.4.12: пришёл только хвост — начало берём из своей копии (его проверил Q).
    const from = h.sessionPut.from || 0;
    if (from > 0) {
      let own = null;
      try { own = fs.readFileSync(sessionFile(h.cwd, h.sessionId)); } catch {}
      if (!own || own.length < from) return fail('файл сессии на машине ступени изменился во время передачи');
      data = Buffer.concat([own.subarray(0, from), data]);
    }
    const sha = crypto.createHash('sha256').update(data).digest('hex');
    if (sha !== h.sessionPut.sha256) return fail('файл сессии повреждён при передаче');
    const file = sessionFile(h.cwd, h.sessionId);
    // Файл сессии только дописывается. Если здесь уже лежит его продолжение
    // (идёт ход этой же сессии, а пришла проба моста со старой копией) — не трогаем.
    let current = null;
    try { current = fs.readFileSync(file); } catch {}
    const extendsPut = current && current.length >= data.length && current.subarray(0, data.length).equals(data);
    if (!extendsPut) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.cascade-' + process.pid;
      fs.writeFileSync(tmp, data, { mode: 0o600 });
      fs.renameSync(tmp, file);
    }
  }
  putParts = [];
  // 0.4.11: запускатель не нашёл сессию у себя (её файл не вернулся с прошлого
  // хода) и прислал --session-id. Если эта сессия есть здесь — продолжаем её:
  // иначе Claude отвечает «Session ID already in use», и ход падает каждый повтор.
  let args = h.args;
  if (h.sessionId && !h.sessionPut && fs.existsSync(sessionFile(h.cwd, h.sessionId))) {
    const id = h.sessionId;
    const next = [];
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--session-id' && args[i + 1] === id) { next.push('--resume=' + id); i += 1; }
      else if (args[i] === '--session-id=' + id) next.push('--resume=' + id);
      else next.push(args[i]);
    }
    if (next.join('\0') !== args.join('\0')) { args = next; emit('E ' + b64('cascade: сессия ' + id + ' есть на машине ступени — продолжение (--resume)\n')); }
  }
  childEnv = stageEnv(process.env, h.env || {});
  if (h.bbBridgeShim) setupBridgeShim();
  // 0.6.2: правило root — только для Claude; agy (ступень Neon) запускается с флагами customAgents как есть.
  const finalArgs = path.basename(h.command) === 'claude' ? rootSafeArgs(args) : args;
  child = spawn(h.command, finalArgs, { cwd: h.cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  child.on('error', e => fail('не удалось запустить ' + h.command + ': ' + e.message));
  child.stdout.on('data', d => { for (let i = 0; i < d.length; i += CHUNK) emit('O ' + (seq++) + ' ' + b64(d.subarray(i, i + CHUNK))); backpressure(); });
  child.stderr.on('data', d => { for (let i = 0; i < d.length; i += CHUNK) emit('E ' + b64(d.subarray(i, i + CHUNK))); backpressure(); });
  child.stdin.on('error', () => {});
  child.on('close', (code, signal) => {
    if (h.sessionGet && h.sessionId) {
      const file = sessionFile(h.cwd, h.sessionId);
      let data = null;
      try { data = fs.readFileSync(file); } catch {}
      if (data) {
        // 0.4.12: у запускателя уже есть начало (sessionBase) — шлём только новый хвост.
        const base = h.sessionBase;
        const from = base && data.length >= base.bytes && sha256(data.subarray(0, base.bytes)) === base.sha256 ? base.bytes : 0;
        const z = zlib.gzipSync(data.subarray(from));
        for (let i = 0; i < z.length; i += CHUNK) emit('S ' + b64(z.subarray(i, i + CHUNK)));
        emit('SE ' + sha256(data) + (from > 0 ? ' ' + from : ''));
      } else emit('SE none');
    }
    emit('X ' + (code === null ? '-' : code) + ' ' + (signal || '-'));
    if (windowSize()) { finishCode = 0; flush(); } else finish(0);
  });
}
// A terminal input retry can repeat chunks. Only complete tracked lines are written.
const tracked = new Map();
const written = new Set();
let pendingWrites = 0;
function trackedInput(id, indexText, countText, payload) {
  if (!child || written.has(id) || !/^[a-f0-9-]{36}$/.test(id)) return;
  const index = Number(indexText);
  const count = Number(countText);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index < 0 || index >= count || !payload) return;
  let input = tracked.get(id);
  if (!input) { input = { count, parts: new Map() }; tracked.set(id, input); }
  if (input.count !== count) return;
  input.parts.set(index, Buffer.from(payload, 'base64'));
  if (input.parts.size !== count) return;
  tracked.delete(id);
  written.add(id);
  const data = Buffer.concat(Array.from({ length: count }, (_, index) => input.parts.get(index)));
  pendingWrites += 1;
  child.stdout.pause();
  child.stdin.write(stageInput(data), error => {
    pendingWrites -= 1;
    if (!error) emit('D ' + id);
    if (!pendingWrites && queue.length - qHead < 256) child.stdout.resume();
  });
}
let rest = '';
process.stdin.on('data', chunk => {
  lastSeen = Date.now();
  rest += chunk.toString('latin1');
  const lines = rest.split(/\r?\n|\r/);
  rest = lines.pop();
  for (const raw of lines) {
    const i = raw.indexOf(P);
    if (i === -1) continue;
    const [type, a, b, c, d] = raw.slice(i + P.length).split(' ');
    if (type === 'B') {
      header = JSON.parse(Buffer.from(a, 'base64').toString('utf8'));
      // 0.4.12: запускатель спрашивает, что из файла сессии здесь уже есть.
      if (header.sessionQuery && header.sessionId) {
        let own = null;
        try { own = fs.readFileSync(sessionFile(header.cwd, header.sessionId)); } catch {}
        const base = header.sessionBase;
        const ext = own && base && own.length >= base.bytes && sha256(own.subarray(0, base.bytes)) === base.sha256 ? 1 : 0;
        out('Q ' + (own ? own.length : 0) + ' ' + (own ? sha256(own) : '-') + ' ' + ext);
      }
    }
    else if (type === 'P') putParts.push(Buffer.from(a, 'base64'));
    else if (type === 'G') { if (header && !child) start(); }
    else if (type === 'I') { if (child) { const data = stageInput(Buffer.from(a, 'base64')); if (data.length) child.stdin.write(data); } }
    else if (type === 'J') trackedInput(a, b, c, d);
    else if (type === 'C') { if (child) { if (inBuf.length) { child.stdin.write(inBuf); inBuf = Buffer.alloc(0); } child.stdin.end(); } }
    else if (type === 'A') { const n = Number(a); if (Number.isInteger(n) && n > acked) { acked = n; flush(); } }
    else if (type === 'MR') { if (bridgeSock && !bridgeSock.destroyed) bridgeSock.write(Buffer.from(a, 'base64')); }
    else if (type === 'K') { if (child) child.kill(a || 'SIGTERM'); else finish(0); }
  }
});
process.stdin.on('end', () => { if (child) child.kill('SIGTERM'); else finish(0); });
setInterval(() => {
  out('H');
  const limit = header && header.watchdogMs || 120000;
  if (Date.now() - lastSeen > limit) {
    if (child) { child.kill('SIGTERM'); setTimeout(() => child && child.kill('SIGKILL'), 5000).unref(); }
    else fail('запускатель пропал');
  }
}, 5000);
out('R 2');
`;

/** argv терминала BB для запуска агента в логин-оболочке машины ступени. */
export function agentArgv(): string[] {
  const parts: string[] = [];
  for (let i = 0; i < AGENT_SOURCE.length; i += AGENT_ARG_CHUNK) parts.push(AGENT_SOURCE.slice(i, i + AGENT_ARG_CHUNK));
  const joined = parts.map((_, i) => `\${${i + 1}}`).join('');
  return ['sh', '-lc', `exec node -e "${joined}"`, 'cascade-agent', ...parts];
}

/** Длина одной части исходника в argv; предел BB — 10000 символов на строку. */
export const AGENT_ARG_CHUNK = 8000;

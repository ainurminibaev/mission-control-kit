import { experimental_defineHostEntry } from '@get-bb/plugin-sdk/host';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { files } from './component.generated';
import { hostContract, type FreehandState } from './contract';
import { busy, parseCheck } from './logic';

// Служба BB на машине может не видеть ~/.local/bin, куда ставится freehand.
const env = { ...process.env, PATH: [join(homedir(), '.local', 'bin'), process.env.PATH ?? ''].join(delimiter), PYTHONDONTWRITEBYTECODE: '1' };
const run = (command: string, args: string[], timeout: number) => new Promise<{ code: number; stdout: string; stderr: string }>(resolve =>
  execFile(command, args, { env, timeout, maxBuffer: 4_000_000 }, (error, stdout, stderr) =>
    resolve({ code: error ? typeof error.code === 'number' ? error.code : -1 : 0, stdout, stderr: stderr || (error?.message ?? '') })));

async function installer(mode: '--check' | '--apply'): Promise<FreehandState> {
  const dir = await mkdtemp(join(tmpdir(), 'bb-freehand-'));
  try {
    for (const [name, text] of Object.entries(files)) {
      await mkdir(dirname(join(dir, name)), { recursive: true });
      await writeFile(join(dir, name), text);
    }
    const result = await run('python3', [join(dir, 'install.py'), mode, '--json'], mode === '--check' ? 30_000 : 240_000);
    const state = parseCheck(result.stdout);
    // Последняя строка ошибки: установщик пишет туда причину, без токенов.
    return mode === '--apply' && !state.ok ? { ...state, error: result.stderr.trim().split('\n').at(-1)?.slice(0, 300) || 'После установки проверка не прошла' } : state;
  } finally { await rm(dir, { recursive: true, force: true }); }
}
let updating: Promise<FreehandState> | null = null;
async function update(): Promise<FreehandState> {
  const before = await installer('--check');
  if (before.ok) return before;
  if (!before.installed) return { ...before, error: 'Freehand на этой машине не установлен' };
  const processes = await run('ps', ['-axo', 'args='], 10_000);
  if (processes.code !== 0) return { ...before, error: 'Не удалось проверить, идёт ли сейчас тред Freehand' };
  if (busy(processes.stdout)) return { ...before, error: 'Сейчас открыт тред Freehand: остановите его и повторите' };
  return installer('--apply');
}
export default experimental_defineHostEntry({ contract: hostContract, handlers: {
  status: () => installer('--check'),
  update: () => updating ??= update().finally(() => { updating = null; }),
} });

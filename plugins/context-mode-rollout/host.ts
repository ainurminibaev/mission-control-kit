// Runs on each enrolled machine as the user that runs Claude Code and Codex there.
// Installs the pinned context-mode npm package when it is missing or older, and runs its own
// setup for the CLIs found in PATH. Never uses sudo and never touches accounts or auth.
import { access, constants, realpath } from 'node:fs/promises';
import { readHead, runBounded, type Run } from './bounded.ts';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { experimental_defineHostEntry } from '@get-bb/plugin-sdk/host';
import { BB_ENV_VARS, codexEnv } from './codex-env.ts';
import { readCodexHooks } from './codex-hooks.ts';
import { hostContract, type EnsureResult } from './contract.ts';
import { AGY_RULES } from './agy-rules.ts';
import { MCP_AGENT_ID, baseName, homeFromWrapper, parseSetupList, planAgent, type BbAgent } from './agents.ts';
import { OUTSIDE_BB_TARGETS, agyTarget, ensureAgyRules, probeMcp, sameServer, type McpServer, type McpTarget, type TargetCtx } from './mcp-targets.ts';
import { AGENTS, SETUP_AGENTS, agentsNeedingSetup, chooseCandidate, packageIsCurrent, parseAgents, satisfiesNode, type AgentState } from './logic.ts';

const WIN = process.platform === 'win32';

/** 0.4.4: output capped per stream (OUTPUT_LIMIT) and a deadline; overflow → code STOPPED_CODE with the reason. */
const run = (cmd: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number, signal: AbortSignal): Promise<Run> =>
  runBounded(cmd, args, { env, timeoutMs, signal, shell: WIN });

/** PATH of a login shell: the host daemon may start with a minimal one (launchd on macOS). */
async function loginPath(signal: AbortSignal): Promise<string> {
  const home = homedir();
  // Usual user-level bin dirs; on macOS also Homebrew, which launchd's PATH lacks.
  const extra = [join(home, '.local', 'bin'), join(home, '.npm-global', 'bin'), ...(process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : [])];
  const parts = (process.env.PATH ?? '').split(delimiter);
  if (!WIN) {
    const shell = process.env.SHELL || '/bin/sh';
    const r = await run(shell, ['-lc', 'printf "__BBPATH__%s__BBPATH__" "$PATH"'], process.env, 15_000, signal);
    const m = /__BBPATH__(.*)__BBPATH__/s.exec(r.stdout);
    if (m?.[1]) parts.unshift(...m[1].split(delimiter));
  }
  if (!WIN) parts.push(...extra);
  return [...new Set(parts.filter(Boolean))].join(delimiter);
}

async function which(name: string, path: string): Promise<string | null> {
  const exts = WIN ? ['.cmd', '.exe', ''] : [''];
  for (const dir of path.split(delimiter)) {
    for (const ext of exts) {
      const full = join(dir, name + ext);
      try { await access(full, constants.X_OK); return full; } catch { /* next */ }
    }
  }
  return null;
}

const tail = (text: string) => text.trim().split('\n').slice(-3).join(' ').slice(0, 400);

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    ensure: async ({ candidates, apply, verify, bbAgents }, ctx): Promise<EnsureResult> => {
      const signal = ctx.signal;
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: await loginPath(signal), NO_COLOR: '1', CI: '1' };
      const result: EnsureResult = {
        platform: process.platform, state: 'ok', message: '', pinned: candidates[0]!.version, offered: candidates[0]!.version,
        nodeVersion: null, failedVersion: null, versionBefore: null, versionAfter: null, clis: [], actions: [], agents: [],
      };
      const fail = (message: string): EnsureResult => ({ ...result, state: 'error', message });

      for (const id of AGENTS) if (await which(SETUP_AGENTS[id]!, env.PATH!)) result.clis.push(id);
      const tctx: TargetCtx = { home: homedir(), which: name => which(name, env.PATH!), run: (cmd, args) => run(cmd, args, env, 60_000, signal) };
      // 0.4.3: agents BB sees here. Each agy command (agy, wrappers like agy-antig with their own
      // HOME) is its own MCP target with its own rules; others — setup CLIs or a status line.
      const notes: EnsureResult['agents'] = [];
      const agyTargets: { target: McpTarget; home: string; detail: string }[] = [];
      const seenAgy = new Map<string, { providers: string[]; at: number }>();
      const addAgy = async (command: string, providers: string): Promise<boolean> => {
        const found = /[\\/]/u.test(command) ? (await access(command, constants.X_OK).then(() => command, () => null)) : await which(command, env.PATH!);
        if (!found) return false;
        const real = await realpath(found).catch(() => found);
        const known = seenAgy.get(real);
        // 0.4.4: only the head — agy itself is a ~300 MB binary (UA); read whole it exhausted the heap.
        const script = await readHead(real, 64 * 1024).catch(() => '');
        const home = homeFromWrapper(script) ?? homedir();
        if (known) {
          // Same command for several providers (acp-antigravity and a custom agent): one target.
          known.providers.push(providers);
          agyTargets[known.at]!.detail = `${known.providers.join(', ')}; дом ${home}`;
          return true;
        }
        seenAgy.set(real, { providers: [providers], at: agyTargets.length });
        const name = baseName(command);
        const id = name === 'agy' ? 'antigravity-cli' : `antigravity-cli:${name}`;
        agyTargets.push({ target: agyTarget(id, found), home, detail: `${providers}; дом ${home}` });
        return true;
      };
      const installedBin = await which('context-mode', env.PATH!);
      const listed = installedBin ? parseSetupList((await run(installedBin, ['setup', '--list', '--json'], env, 60_000, signal)).stdout) : null;
      const supported = listed ?? AGENTS;
      if (bbAgents) {
        for (const agent of bbAgents as BbAgent[]) {
          const plan = planAgent(agent, supported);
          if (plan.kind === 'router') continue;
          if (plan.kind === 'agy') {
            if (!(await addAgy(plan.command, agent.providerId))) notes.push({ id: agent.providerId, status: 'SKIP', changes: 0, detail: `нет на машине (${plan.command})` });
          } else if (plan.kind === 'setup') {
            if (!result.clis.includes(plan.setupId)) notes.push({ id: agent.providerId, status: 'SKIP', changes: 0, detail: `CLI ${SETUP_AGENTS[plan.setupId] ?? plan.setupId} не найден` });
          } else notes.push({ id: agent.providerId, status: 'SKIP', changes: 0, detail: 'не поддерживается context-mode' });
        }
      } else await addAgy('agy', 'agy в PATH');
      const outside: McpTarget[] = [];
      for (const t of OUTSIDE_BB_TARGETS) if (await t.detect(tctx).catch(() => false)) outside.push(t);
      const mcpTargets: { target: McpTarget; home: string | null; detail: string }[] = [...agyTargets, ...outside.map(t => ({ target: t, home: null, detail: 'вне BB' }))];
      const setupClis = [...result.clis];
      result.clis.push(...mcpTargets.map(t => t.target.id));
      result.agents.push(...notes);
      if (!result.clis.length) return { ...result, state: 'no-cli', message: 'агенты (Claude Code, Codex, Gemini, Pi, Antigravity, Cursor и др.) не найдены: ставить некуда' };

      const version_ = async () => {
        const bin = await which('context-mode', env.PATH!);
        if (!bin) return null;
        const r = await run(bin, ['--version'], env, 30_000, signal);
        return r.code === 0 ? (r.stdout.trim().split(/\s+/).pop() ?? null) : null;
      };
      result.versionBefore = await version_();
      result.versionAfter = result.versionBefore;

      // context-mode runs on the `node` in PATH (bin shebang; setup records that binary for MCP).
      const nodeBin = await which('node', env.PATH!);
      const nodeRun = nodeBin ? await run(nodeBin, ['--version'], env, 30_000, signal) : null;
      result.nodeVersion = nodeRun?.code === 0 ? nodeRun.stdout.trim() : null;
      if (!result.nodeVersion) return fail('node не найден в PATH: context-mode нужен Node.js');
      const chosen = chooseCandidate(candidates, result.nodeVersion);
      if (!chosen) {
        // Nothing this Node can run: keep whatever works now, never install an incompatible package.
        const need = candidates.map(c => c.node).filter(Boolean)[0] ?? '?';
        return fail(`Node ${result.nodeVersion} слишком старый для context-mode (нужен ${need}); ${result.versionBefore ? `текущая установка ${result.versionBefore} не тронута` : 'context-mode не ставлю'} — обновите Node`);
      }
      const version = chosen.version;
      result.pinned = version;
      const installedOk = result.versionBefore === null || satisfiesNode(result.nodeVersion, candidates.find(c => c.version === result.versionBefore)?.node ?? null);
      const npm = await which('npm', env.PATH!);
      const install = async (v: string) => {
        const r = await run(npm!, ['install', '-g', `context-mode@${v}`, '--no-fund', '--no-audit', '--engine-strict'], env, 10 * 60_000, signal);
        const prefix = await run(npm!, ['prefix', '-g'], env, 30_000, signal);
        if (prefix.code === 0 && prefix.stdout.trim()) env.PATH = [...new Set([WIN ? prefix.stdout.trim() : join(prefix.stdout.trim(), 'bin'), ...env.PATH!.split(delimiter)])].join(delimiter);
        return r;
      };

      // Install when missing or older than the chosen release, or when the installed release needs a newer Node than this host has.
      if (!packageIsCurrent(result.versionBefore, version) || (result.versionBefore !== version && !installedOk)) {
        if (!npm) return fail('npm не найден рядом с node: установить context-mode нечем');
        result.actions.push(`npm install -g context-mode@${version}`);
        if (!apply) return { ...result, state: 'planned', message: `будет установлен context-mode ${version} (Node ${result.nodeVersion}) и выполнен setup для ${result.clis.join(', ')}` };
        const r = await install(version);
        if (r.code !== 0) return fail(`npm install не удался (без sudo не ставлю; прежняя версия ${result.versionBefore ?? '—'} остаётся): ${tail(r.stderr || r.stdout)}`);
        result.versionAfter = await version_();
        if (!packageIsCurrent(result.versionAfter, version)) return fail(`после установки context-mode --version = ${result.versionAfter ?? 'нет'}`);
      }

      /** After a failed upgrade put the previous working version back and set it up again. */
      const rollback = async (why: string): Promise<EnsureResult> => {
        const prev = result.versionBefore;
        if (!apply || !prev || prev === result.versionAfter || !npm) return fail(why);
        result.failedVersion = result.versionAfter;
        result.actions.push(`откат: npm install -g context-mode@${prev}`);
        const r = await install(prev);
        const b = await which('context-mode', env.PATH!);
        const s = r.code === 0 && b ? (setupClis.length ? await run(b, ['setup', '--yes', '--no-input', '--agents', setupClis.join(','), '--json'], env, 15 * 60_000, signal) : { code: 0, stdout: '', stderr: '' }) : null;
        result.versionAfter = await version_();
        const back = s?.code === 0 && result.versionAfter === prev;
        return fail(`${why}; ${back ? `откатил на ${prev}; проверьте, что память сессий пишется (~/.context-mode/hook-errors.log): новая версия могла обновить базу` : `откат на ${prev} не удался — нужна ручная проверка`}`);
      };

      const bin = (await which('context-mode', env.PATH!))!;
      if (setupClis.length) {
        const agentsArg = setupClis.join(',');
        const dry = await run(bin, ['setup', '--dry-run', '--no-input', '--agents', agentsArg, '--json'], env, 5 * 60_000, signal);
        const planned: AgentState[] | null = parseAgents(dry.stdout);
        const todo = result.versionBefore === result.versionAfter ? agentsNeedingSetup(setupClis, planned) : [...setupClis];
        result.agents = [...notes, ...(planned ?? [])];

        if (todo.length) {
          result.actions.push(`context-mode setup --yes --agents ${todo.join(',')}`);
          if (!apply) return { ...result, state: 'planned', message: `нужен setup для ${todo.join(', ')}` };
          const r = await run(bin, ['setup', '--yes', '--no-input', '--agents', todo.join(','), '--json'], env, 15 * 60_000, signal);
          const agents = parseAgents(r.stdout);
          if (agents) result.agents = [...result.agents.filter(a => !todo.includes(a.id)), ...agents];
          if (r.code !== 0) return rollback(`context-mode setup завершился с кодом ${r.code}: ${tail(r.stderr || r.stdout)}`);
          result.state = 'installed';
        }

        if (verify || result.state === 'installed') {
          const r = await run(bin, ['doctor', '--no-input', '--agents', agentsArg, '--json'], env, 10 * 60_000, signal);
          const agents = parseAgents(r.stdout);
          if (agents) result.agents = [...notes, ...agents];
          const bad = (agents ?? []).filter(a => a.status !== 'PASS').map(a => `${a.id}=${a.status}`);
          if (r.code !== 0 || !agents || bad.length) return rollback(`context-mode doctor: ${bad.join(', ') || tail(r.stderr || r.stdout) || `код ${r.code}`}`);
        }
      }

      // 0.4.2: `bb` inside ctx_execute under Codex must know its thread (env_vars of the MCP entry).
      if (setupClis.includes('codex')) {
        const step = await codexEnv(env, apply, { which: name => which(name, env.PATH!), run: (cmd, args, runEnv) => run(cmd, args, runEnv, 60_000, signal) });
        if (step.action) result.actions.push(step.action);
        result.agents.push({ id: 'codex-env', status: step.status, changes: step.changed ? 1 : 0 });
        if (!apply && step.changed) return { ...result, state: 'planned', message: `Codex: ${step.message} (${BB_ENV_VARS.join(', ')})` };
        if (step.status === 'FAIL') return fail(`Codex env_vars: ${step.message}`);
        if (step.status === 'WARN') result.message = `Codex env_vars: ${step.message}`;
        if (step.changed) result.state = 'installed';
      }

      // 0.5.0: Codex skips new or changed hooks until the user allows them; read-only.
      if (setupClis.includes('codex')) {
        const codexBin = await which('codex', env.PATH!);
        result.codexHooks = codexBin ? await readCodexHooks(codexBin, { env, cwd: homedir(), signal, shell: WIN }) : null;
      }

      // MCP-only agents (Antigravity, Cursor): point their user-level MCP config at this install's
      // server with --agent (2.x refuses tool calls without it); agy homes also get the rules file.
      if (mcpTargets.length) {
        const nodeBin = (await which('node', env.PATH!))!;
        const server: McpServer = { command: nodeBin, args: [join(dirname(await realpath(bin)), 'server.mjs'), '--agent', MCP_AGENT_ID] };
        const errors: string[] = [];
        const warnings: string[] = [];
        const rulesDirs = new Map<string, string>();
        for (const { target: t, home, detail } of mcpTargets) {
          let readError: string | null = null;
          const current = await t.read(tctx).catch((error: unknown) => { readError = error instanceof Error ? error.message : String(error); return 'unreadable' as const; });
          let changed = 0;
          const parts: string[] = [detail];
          if (readError !== null) {
            // 0.4.4: the agent's own command overflowed or hung — FAIL with the reason, nothing written.
            errors.push(`${t.id}: ${readError}`);
            result.agents.push({ id: t.id, status: 'FAIL', changes: 0, detail: `${detail}; ${readError}` });
            continue;
          }
          if (!sameServer(current, server)) {
            changed = 1;
            result.actions.push(`MCP context-mode → ${t.id}`);
            if (apply) {
              try { await t.write(tctx, server); result.state = 'installed'; } catch (error) {
                errors.push(`${t.id}: ${error instanceof Error ? error.message : String(error)}`);
                result.agents.push({ id: t.id, status: 'FAIL', changes: changed, detail });
                continue;
              }
            }
          }
          let status = 'PASS';
          if (home !== null) {
            try {
              const rules = await ensureAgyRules(home, AGY_RULES, apply);
              const shared = rulesDirs.get(rules.dir);
              if (rules.state === 'planned') { changed = 1; result.actions.push(`правила context-mode → ${rules.path}`); }
              if (rules.state === 'written') { changed = 1; result.state = 'installed'; }
              if (rules.state === 'foreign') { status = 'WARN'; warnings.push(`${rules.path} — свой файл пользователя, не трогаю`); }
              parts.push(`правила: ${rules.state === 'foreign' ? 'чужой файл' : rules.state === 'planned' ? 'будут записаны' : shared ? `общие с ${shared}` : rules.state === 'written' ? 'записаны' : 'есть'}`);
              rulesDirs.set(rules.dir, rulesDirs.get(rules.dir) ?? t.id);
            } catch (error) {
              errors.push(`${t.id} правила: ${error instanceof Error ? error.message : String(error)}`);
              status = 'FAIL';
            }
          }
          if (!apply) { result.agents.push({ id: t.id, status: changed ? 'PLAN' : status, changes: changed, detail: parts.join("; ") }); continue; }
          if (status !== 'FAIL' && (changed || verify)) {
            try { await probeMcp(server, t.clientName, env, homedir()); } catch (error) {
              errors.push(`${t.id}: ${error instanceof Error ? error.message : String(error)}`);
              status = 'FAIL';
            }
          }
          result.agents.push({ id: t.id, status, changes: changed, detail: parts.join("; ") });
        }
        const planned = result.actions.filter(a => a.startsWith('MCP ') || a.startsWith('правила '));
        if (!apply && errors.length) return fail(`MCP-подключение: ${errors.join('; ')}`);
        if (!apply && planned.length) return { ...result, state: 'planned', message: `будет подключён context-mode: ${planned.join(', ')}` };
        if (errors.length) return fail(`MCP-подключение: ${errors.join('; ')}`);
        if (warnings.length) result.message = [result.message, ...warnings].filter(Boolean).join('; ');
      }

      const warning = result.message;
      result.message = result.state === 'installed'
        ? `установлено/настроено (${result.clis.join(', ')}); новые сессии агентов подхватят MCP${setupClis.length ? ' и хуки' : ''}`
        : `context-mode ${result.versionAfter} настроен для ${result.clis.join(', ')}`;
      if (warning) result.message += `; ${warning}`;
      if (version !== candidates[0]!.version) result.message += ` (новее ${candidates[0]!.version} требует Node ${candidates[0]!.node ?? '?'}, здесь ${result.nodeVersion})`;
      return result;
    },
  },
});

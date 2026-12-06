// 0.4.3: agents BB sees on a machine (providers and provider-acp customAgents) mapped to what
// context-mode can do for them. Pure functions: unit-tested, no I/O.

/** An agent BB knows on a host: provider id and, for ACP agents, the command BB launches. */
export interface BbAgent { providerId: string; label: string; command: string | null; args: string[] }

/** Built-in ACP providers of provider-acp and the command each one launches. */
export const ACP_BUILTIN_COMMANDS: Record<string, string> = {
  'acp-antigravity': 'agy', 'acp-grok': 'grok', 'acp-opencode': 'opencode', 'acp-omp': 'omp', 'acp-fx': 'fx', 'acp-hermes-agent': 'hermes',
};

/** Native BB providers whose CLI context-mode sets up itself (context-mode agent id). */
const NATIVE_SETUP: Record<string, string> = { 'claude-code': 'claude-code', codex: 'codex', pi: 'pi' };
/** ACP agent command (basename) → context-mode setup id. */
const COMMAND_SETUP: Record<string, string> = { opencode: 'opencode', omp: 'omp', gemini: 'gemini', qwen: 'qwen', copilot: 'copilot-cli' };

/** Providers that only route to other agents: nothing to set up for them. */
const ROUTERS = new Set(['subscriptions-cascade']);

/** context-mode server `--agent` for MCP-only agents: gemini reads the project from the launch folder. */
export const MCP_AGENT_ID = 'gemini';

const rec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
export const baseName = (path: string) => path.split(/[\\/]/u).pop() ?? path;

/** Antigravity CLI binary or a wrapper around it (`agy`, `agy-antig`, `agy.exe`). */
export const isAgyCommand = (command: string) => /^agy(?:$|[-_.])/iu.test(baseName(command));

/**
 * Providers BB lists for a host (`providers.list({hostId})`) plus provider-acp customAgents
 * (they count even when their provider is disabled: the owner configured them on purpose).
 */
export function bbAgentsFrom(providers: unknown, acpSettings: unknown): BbAgent[] {
  const out = new Map<string, BbAgent>();
  const values = rec(acpSettings).values !== undefined ? rec(rec(acpSettings).values) : rec(acpSettings);
  let custom: unknown = values.customAgents;
  if (typeof custom === 'string') { try { custom = JSON.parse(custom); } catch { custom = []; } }
  const customById = new Map<string, Record<string, unknown>>();
  for (const a of Array.isArray(custom) ? custom : []) if (typeof rec(a).id === 'string') customById.set(String(rec(a).id), rec(a));
  const agentOf = (providerId: string, label: string, entry: Record<string, unknown> | undefined): BbAgent => {
    const command = typeof entry?.command === 'string' && entry.command.trim() ? entry.command.trim() : ACP_BUILTIN_COMMANDS[providerId] ?? null;
    const args = Array.isArray(entry?.args) ? (entry!.args as unknown[]).filter((a): a is string => typeof a === 'string') : [];
    return { providerId, label: label || providerId, command, args };
  };
  for (const p of Array.isArray(providers) ? providers : []) {
    const id = typeof rec(p).id === 'string' ? String(rec(p).id) : null;
    if (!id) continue;
    const label = typeof rec(p).displayName === 'string' ? String(rec(p).displayName) : id;
    out.set(id, agentOf(id, label, id.startsWith('acp-') ? customById.get(id.slice(4)) : undefined));
  }
  for (const [id, entry] of customById) {
    const providerId = `acp-${id}`;
    if (!out.has(providerId)) out.set(providerId, agentOf(providerId, typeof entry.displayName === 'string' ? entry.displayName : providerId, entry));
  }
  return [...out.values()];
}

export type AgentPlan =
  | { kind: 'setup'; setupId: string }
  | { kind: 'agy'; command: string }
  | { kind: 'router' }
  | { kind: 'unsupported' };

/** What context-mode can do for this agent. `supported` — ids from `context-mode setup --list --json`. */
export function planAgent(agent: BbAgent, supported: readonly string[]): AgentPlan {
  if (ROUTERS.has(agent.providerId)) return { kind: 'router' };
  if (agent.command && isAgyCommand(agent.command)) return { kind: 'agy', command: agent.command };
  const setupId = NATIVE_SETUP[agent.providerId] ?? (agent.command ? COMMAND_SETUP[baseName(agent.command).replace(/\.(exe|cmd)$/iu, '')] : undefined);
  return setupId && supported.includes(setupId) ? { kind: 'setup', setupId } : { kind: 'unsupported' };
}

/** `context-mode setup --list --json` → supported agent ids; null when the output is not that JSON. */
export function parseSetupList(stdout: string): string[] | null {
  const start = stdout.indexOf('{');
  if (start === -1) return null;
  try {
    const agents = rec(JSON.parse(stdout.slice(start))).agents;
    if (!Array.isArray(agents)) return null;
    return agents.map(a => rec(a).id).filter((id): id is string => typeof id === 'string');
  } catch { return null; }
}

/**
 * HOME a shell wrapper sets for agy (`export HOME="$AH"` after `AH=/root/.antig-home`).
 * Only plain assignments are followed; anything else → null (the agent uses the user's home).
 */
export function homeFromWrapper(script: string): string | null {
  if (!script.startsWith('#!')) return null;
  const vars = new Map<string, string>();
  let home: string | null = null;
  const expand = (value: string): string | null => {
    const v = value.trim().replace(/^"(.*)"$/su, '$1').replace(/^'(.*)'$/su, '$1');
    if (/[`]|\$\(/u.test(v)) return null;
    let ok = true;
    const out = v.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/gu, (_, name: string) => {
      const known = vars.get(name);
      if (known === undefined) { ok = false; return ''; }
      return known;
    });
    return ok ? out : null;
  };
  for (const raw of script.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(\S.*?)\s*$/u.exec(raw);
    if (!m) continue;
    const value = expand(m[2]!);
    if (value === null) { if (m[1] === 'HOME') home = null; continue; }
    vars.set(m[1]!, value);
    if (m[1] === 'HOME') home = value;
  }
  return home && home.startsWith('/') ? home : null;
}

/** Marker of the rules file this rollout manages (a file without it belongs to the user). */
export const RULES_MARKER = 'Managed by BB context-mode-rollout';

/** What to do with `<home>/.gemini/config/rules/context-mode.md`. */
export function rulesPlan(existing: string | null, wanted: string): 'ok' | 'write' | 'foreign' {
  if (existing === null) return 'write';
  if (existing === wanted) return 'ok';
  return existing.includes(RULES_MARKER) ? 'write' : 'foreign';
}

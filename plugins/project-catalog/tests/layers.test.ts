import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  automationsFrom, codexMcpNames, intervalsFromSettings, managedBlocks, newSchedules, parseCrontab, parseLaunchd, renderAgentLayers, renderProjectExtras,
  renderRoles, renderSchedules, rolesFrom, safeCommand, scheduleIds, serviceCommand, timerSchedule, unitValues, type MachineLayer,
} from '../infra-agents';
import { agentLayer } from '../infra-agents-host';
import { originResolver, projectRoots, publishRoster, type InfraBuild, type InfraDeps, type MapTarget } from '../infra-collect';
import { runAudit, type AuditDeps } from '../infra-audit-run';

test('commands lose secret-looking arguments and env assignments', () => {
  assert.equal(safeCommand('TOKEN=abc /usr/bin/backup.sh --target /srv/x'), '/usr/bin/backup.sh --target /srv/x');
  assert.equal(safeCommand('curl -H Authorization:Bearer_abcdefghijklmnop https://x'), 'curl -H https://x …');
  const fakeToken = ['gh', 'p_', '0123456789abcdef'.repeat(2), '0123'].join('');
  assert.equal(safeCommand(`run.sh ${fakeToken}`), 'run.sh …');
  assert.equal(safeCommand('/opt/a.sh > /dev/null 2>&1'), '/opt/a.sh');
});

test('crontab, cron.d, systemd units and launchd plists parse tolerantly', () => {
  const user = parseCrontab('# c\nMAILTO=x\n*/5 * * * * /opt/job.sh --quiet\n@reboot /opt/boot.sh\nbad\n', 'crontab', false);
  assert.deepEqual(user.map(item => [item.schedule, item.command]), [['*/5 * * * *', '/opt/job.sh --quiet'], ['@reboot', '/opt/boot.sh']]);
  const system = parseCrontab('30 3 * * * root /opt/backup.sh\n', '/etc/cron.d/b', true);
  assert.equal(system[0].command, '/opt/backup.sh');
  assert.equal(timerSchedule(unitValues('[Timer]\nOnBootSec=1min\nOnUnitActiveSec=30min\n')), 'каждые 30min');
  assert.equal(timerSchedule(unitValues('[Timer]\nOnCalendar=*-*-* 23:30:00 UTC\n')), '*-*-* 23:30:00 UTC');
  assert.equal(serviceCommand(unitValues('[Service]\nExecStart=-/usr/local/bin/x.sh refresh\n')), '/usr/local/bin/x.sh refresh');
  const plist = parseLaunchd('<plist><dict><key>Label</key><string>me.sync</string><key>ProgramArguments</key><array><string>/usr/local/bin/sync</string><string>--now</string></array><key>StartInterval</key><integer>300</integer></dict></plist>');
  assert.deepEqual(plist, { label: 'me.sync', program: '/usr/local/bin/sync --now', schedule: 'каждые 300 с' });
  assert.deepEqual(managedBlocks('<!-- BEGIN codex-delegation-watch: rules (managed) -->\nx\n<!-- END codex-delegation-watch -->\n[bb-config tracking]\ny\n[/bb-config tracking]\n[lonely]\n'), ['codex-delegation-watch', 'bb-config tracking']);
  assert.deepEqual(codexMcpNames('[mcp_servers.context-mode]\ncommand="x"\n[mcp_servers.context-mode.env]\nA="b"\n[mcp_servers."my srv"]\n'), ['context-mode', 'my srv']);
});

test('agent layer: names, sizes and blocks only; links kept', async () => {
  const home = mkdtempSync(join(tmpdir(), 'pc-layer-'));
  mkdirSync(join(home, '.claude/skills/hand'), { recursive: true });
  mkdirSync(join(home, '.codex/skills'), { recursive: true });
  mkdirSync(join(home, 'shared'));
  symlinkSync(join(home, 'shared'), join(home, '.claude/skills/linked'));
  writeFileSync(join(home, '.claude/CLAUDE.md'), '# global\nsecret-ish text stays here\n');
  writeFileSync(join(home, '.claude/settings.json'), JSON.stringify({ enabledPlugins: { 'a@b': true, 'off@b': false }, hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [{ command: 'python3 /opt/hooks/guard.py' }] }] } }));
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { docs: { url: 'https://x', headers: { Authorization: 'secret' } } } }));
  writeFileSync(join(home, '.codex/AGENTS.md'), '<!-- BEGIN p: rules -->\nx\n<!-- END p -->\n');
  mkdirSync(join(home, 'projects'));
  writeFileSync(join(home, 'projects/AGENTS.md'), 'rules');
  const layer = await agentLayer([join(home, 'projects')], home);
  assert.equal(layer.claude?.instructions.size, Buffer.byteLength('# global\nsecret-ish text stays here\n'));
  assert.deepEqual(layer.claude?.skills.map(s => [s.name, Boolean(s.link)]), [['hand', false], ['linked', true]]);
  assert.deepEqual(layer.claude?.plugins, ['a@b']);
  assert.deepEqual(layer.claude?.hooks, ['PreToolUse [Edit]: python3 guard.py']);
  assert.deepEqual(layer.claude?.mcp, ['docs']);
  assert.deepEqual(layer.codex?.instructions.blocks, ['p']);
  assert.equal(layer.projectRules.length, 1);
  assert.ok(!JSON.stringify(layer).includes('secret'));
});

const layer = (schedules: MachineLayer['schedules']): MachineLayer => ({ schedules, errors: [], agents: { claude: null, codex: null, projectRules: [] } });
const job = (id: string) => ({ kind: 'cron' as const, id, name: id, schedule: '* * * * *', command: `/opt/${id}`, where: 'crontab' });

test('new schedules: only after a baseline, per machine', () => {
  assert.deepEqual(newSchedules(null, [{ id: 'h', name: 'H', layer: layer([job('a')]) }]), []);
  const base = scheduleIds([{ id: 'h', layer: layer([job('a')]) }], null);
  const found = newSchedules(base, [{ id: 'h', name: 'H', layer: layer([job('a'), job('b')]) }, { id: 'new', name: 'N', layer: layer([job('c')]) }]);
  assert.deepEqual(found.map(f => [f.host, f.item.id]), [['H', 'b']]);
});

test('automations, intervals, roles parse tolerantly and render', () => {
  const autos = automationsFrom({ automations: [
    { automation: { id: 'a1', name: 'Бэкап', enabled: true, projectId: 'p1', trigger: { triggerType: 'schedule', cron: '0 * * * *', timezone: 'UTC' }, execution: { mode: 'script', scriptFile: 'b.py' }, lastRunAt: 0, lastRunStatus: 'succeeded' }, project: { id: 'p1', name: 'Набор' } },
    { automation: { id: 'a2', name: 'Разово', enabled: false, trigger: { triggerType: 'once', runAt: 0 }, execution: { mode: 'agent', prompt: 'секретный текст' } } },
    { garbage: true },
  ] });
  assert.equal(autos.length, 2);
  const intervals = intervalsFromSettings('p', { infraIntervalMinutes: { label: 'раз в N минут' }, token: { secret: true }, name: {} }, { infraIntervalMinutes: 60, token: 'x', name: 'y' });
  assert.deepEqual(intervals.map(i => i.value), ['60']);
  const roles = rolesFrom({ roles: [{ id: 'r', name: 'Помощник', kind: 'agent', responsibility: 'помощник', projectId: 'p1', activeThreadId: 'thr_x', primary: true }, 5] }, new Map([['p1', 'Набор']]));
  assert.equal(roles[0].project, 'Набор');
  const text = [...renderSchedules(autos, intervals, [{ name: 'Server', connected: true, layer: layer([job('a')]), error: null }, { name: 'Win', connected: false, layer: null, error: null }]), ...renderRoles(roles)].join('\n');
  assert.match(text, /\| Бэкап \| `0 \* \* \* \* \(UTC\)` \| Набор \| скрипт `b\.py` \|/);
  assert.doesNotMatch(text, /секретный/);
  assert.match(text, /\*\*Win\*\*: не на связи/);
  assert.match(text, /Помощник \(главный\) \| агент/);
  assert.match(renderProjectExtras([{ id: 'p1', name: 'Набор' }], autos, roles).join('\n'), /агент проекта: Помощник/);
  assert.deepEqual(renderRoles(null), []);
});

test('origins come from the manual file, else from links', () => {
  const origin = originResolver('## Происхождение навыков и инструкций\n\n- `telegram-cli` — копия, отстаёт от источника\n- `Server: ~/.claude/CLAUDE.md` — руками\n');
  assert.equal(origin.skill('claude', 'Server', { name: 'telegram-cli', link: null }), 'копия, отстаёт от источника');
  assert.match(origin.skill('codex', 'Server', { name: 'x', link: '/opt/skills/x' }), /ссылка → `\/opt\/skills\/x`/);
  assert.equal(origin.file('Server', { path: '~/.claude/CLAUDE.md', exists: true, size: 1, mtime: 0, blocks: [] }), 'руками');
  const text = renderAgentLayers([{ name: 'Server', connected: true, error: null, layer: { schedules: [], errors: [], agents: { claude: { instructions: { path: '~/.claude/CLAUDE.md', exists: true, size: 5, mtime: 0, blocks: [] }, skills: [{ name: 'telegram-cli', link: null }], plugins: [], hooks: [], mcp: [] }, codex: null, projectRules: [] } } }], origin).join('\n');
  assert.match(text, /`telegram-cli` \(копия, отстаёт от источника\)/);
});

test('project roots: parent folders holding two or more projects of the machine', () => {
  const raw = [1, 2, 3].map(n => ({ id: `p${n}`, name: `p${n}`, remote: null, sources: [{ hostId: 'h', path: `/srv/projects/p${n}`, isDefault: true }] }));
  raw.push({ id: 'q', name: 'q', remote: null, sources: [{ hostId: 'h', path: '/data/other/only', isDefault: true }] });
  assert.deepEqual(projectRoots(raw, 'h'), ['/srv/projects']);
});

test('roster export is written next to the map only when it changed', async () => {
  const writes: { dir: string; content: string }[] = [];
  let current = '';
  const target: MapTarget = { hostId: 'h', root: '/m', dir: 'map', manualFile: null, autoCommit: true };
  const deps = {
    mapTarget: async () => target,
    mapWrite: async (t: MapTarget, files: { name: string; content: string }[]) => {
      if (files[0].content === current) return { written: [], committed: false, error: null };
      current = files[0].content; writes.push({ dir: t.dir, content: current }); return { written: [files[0].name], committed: true, error: null };
    },
  } as unknown as InfraDeps;
  const build = { layers: { rosterRaw: { roles: [{ id: 'r' }] } } } as unknown as InfraBuild;
  assert.deepEqual(await publishRoster(deps, build), { written: true, error: null });
  assert.deepEqual(await publishRoster(deps, build), { written: false, error: null });
  assert.equal(writes[0].dir, 'private/agent-roster');
  assert.deepEqual(await publishRoster(deps, { layers: { rosterRaw: null } } as unknown as InfraBuild), { written: false, error: null });
});

test('audit reports a schedule that appeared since the last pass', async () => {
  let schedules: Record<string, string[]> | null = null;
  let current = [job('a')];
  const deps: AuditDeps = {
    now: () => 0, hosts: async () => [{ id: 'h', name: 'Server', connected: true }],
    sshFacts: async () => ({ keys: [], hosts: [], unreadable: [] }),
    mapTarget: async () => null, mapRead: async () => ({ exists: false, git: false, manualText: null, current: {} }),
    mapWrite: async () => ({ written: [], committed: false, error: null }), link: async () => null,
    lastSignature: async () => null, saveSignature: async () => undefined, notifyThread: async () => null, send: async () => undefined, warn: () => undefined,
    machineLayer: async () => layer(current), lastSchedules: async () => schedules, saveSchedules: async value => { schedules = value; },
  };
  assert.equal((await runAudit(deps, { notify: true })).result.counts['new-schedule'], 0);
  current = [job('a'), job('evil')];
  const second = await runAudit(deps, { notify: true });
  assert.equal(second.result.counts['new-schedule'], 1);
  assert.match(second.result.findings[0].what, /evil/);
  assert.equal((await runAudit(deps, { notify: true })).result.counts['new-schedule'], 0);
});

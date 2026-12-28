import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import {
  deliverSkillRoot,
  deliveryBudget,
  formatPersonalSkillsBlock,
  localInstructionHashes,
  scanSkillRoot,
  skillAssemble,
  skillCacheGc,
  skillHas,
  skillPut,
} from '../sync/skills.ts';
import { startAcpRelay } from './acp-relay.ts';
import { startCodexRelay } from './codex-relay.ts';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeLocalRpc(cache: string) {
  return async (method: string, input: Record<string, unknown>) => {
    if (method === 'syncSkillHas') return skillHas(cache, input.hashes as string[], { names: input.names as string[] });
    if (method === 'syncSkillPut') return skillPut(cache, input as unknown as Parameters<typeof skillPut>[1]);
    if (method === 'syncSkillAssemble') return skillAssemble(cache, input as unknown as Parameters<typeof skillAssemble>[1]);
    throw new Error(`unexpected ${method}`);
  };
}

// Item 1: Personal instructions delivered to Codex & Neon and deduplicated against stage hashes
test('0.7.0 fix 1: personal instructions deduplicated by stage hash and injected into Codex and Neon', async () => {
  const work = tempDir('cascade-instr-');
  try {
    mkdirSync(join(work, '.claude'), { recursive: true });
    mkdirSync(join(work, '.codex'), { recursive: true });
    mkdirSync(join(work, '.gemini', 'config', 'rules'), { recursive: true });
    writeFileSync(join(work, '.claude', 'CLAUDE.md'), '# My Claude rule\n');
    writeFileSync(join(work, '.codex', 'AGENTS.md'), '# My Codex rule\n');
    writeFileSync(join(work, '.gemini', 'config', 'rules', 'custom.md'), '# My Gemini rule\n');

    const hashes = localInstructionHashes(work);
    const expectedClaude = createHash('sha256').update('# My Claude rule').digest('hex');
    assert.equal(hashes.claude, expectedClaude);
    assert.ok(hashes.codex);
    assert.equal(hashes.gemini['custom.md'], createHash('sha256').update('# My Gemini rule').digest('hex'));

    // Codex relay injects personalInstructions into thread/start developerInstructions
    const stdin = new PassThrough();
    const toChild: string[] = [];
    const relay = startCodexRelay({
      stdin,
      toChild: l => toChild.push(l),
      endChild: () => {},
      toBridge: () => {},
      bridgeCwd: '/b',
      stageCwd: '/s',
      prepare: async () => ({ ok: true, message: '' }),
      finish: async () => {},
      log: () => {},
      personalInstructions: '# My Codex rule',
    });
    stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'thread/start', params: { developerInstructions: 'Base BB' } })}\n`);
    await relay.pump;
    const sent = JSON.parse(toChild[0]!) as { params: { developerInstructions: string } };
    assert.ok(sent.params.developerInstructions.includes('Base BB'));
    assert.ok(sent.params.developerInstructions.includes('# My Codex rule'));

    // Neon ACP relay injects personalInstructions into first session/prompt only
    const acpOut: string[] = [];
    const acp = startAcpRelay({
      toChild: l => acpOut.push(l),
      toBridge: () => {},
      bridgeCwd: '/b',
      stageCwd: '/s',
      personalInstructions: '# My Gemini rule',
      finish: async () => {},
      log: () => {},
    });
    acp.onBridgeLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: 'hi' }] } }));
    const acpSent = JSON.parse(acpOut[0]!) as { params: { prompt: { text: string }[] } };
    assert.ok(acpSent.params.prompt.some(p => p.text.includes('# My Gemini rule')));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// Item 2: Bad skill skipped with reason, rest delivered; dirs without SKILL.md ignored
test('0.7.0 fix 2: bad skill (external symlink) and non-skill dir (no SKILL.md) are skipped while valid skills deliver', async () => {
  const work = tempDir('cascade-skip-');
  try {
    const src = join(work, 'src');
    const cache = join(work, 'cache');
    mkdirSync(join(src, 'good-skill'), { recursive: true });
    writeFileSync(join(src, 'good-skill', 'SKILL.md'), '---\nname: good-skill\ndescription: Works\n---\n# Good\n');

    mkdirSync(join(src, 'not-a-skill'), { recursive: true });
    writeFileSync(join(src, 'not-a-skill', 'README.md'), 'no skill file here');

    const secret = join(work, 'outside.txt');
    writeFileSync(secret, 'secret');
    mkdirSync(join(src, 'bad-symlink'), { recursive: true });
    writeFileSync(join(src, 'bad-symlink', 'SKILL.md'), '# Bad');
    symlinkSync(secret, join(src, 'bad-symlink', 'leak.txt'));

    const scanned = scanSkillRoot(src);
    assert.deepEqual(scanned.skills.map(s => s.name), ['good-skill']);
    assert.ok(scanned.skipped.some(s => s.name === 'bad-symlink' && /symlink/iu.test(s.reason)));
    assert.ok(scanned.skipped.some(s => s.name === 'not-a-skill' && /SKILL\.md/iu.test(s.reason)));

    const report = await deliverSkillRoot(makeLocalRpc(cache), src);
    assert.equal(report.totalSkills, 1);
    assert.equal(report.transferredSkills, 1);
    assert.equal(report.skipped.length, 2);
    assert.ok(existsSync(join(report.rootPath, 'good-skill', 'SKILL.md')));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// Item 3: Personal skills for Claude assembled as valid --plugin-dir with .claude-plugin/plugin.json + skills/
test('0.7.0 fix 3: flat personal skills assembled with asPlugin=true pass claude plugin validate', async () => {
  const work = tempDir('cascade-plugin-');
  try {
    const src = join(work, 'personal-skills');
    const cache = join(work, 'cache');
    mkdirSync(join(src, 'web-reading'), { recursive: true });
    writeFileSync(join(src, 'web-reading', 'SKILL.md'), '---\nname: web-reading\ndescription: Read web pages\n---\n# Web reading\n');

    const report = await deliverSkillRoot(makeLocalRpc(cache), src, { asPlugin: true });
    assert.ok(existsSync(join(report.rootPath, '.claude-plugin', 'plugin.json')));
    assert.ok(existsSync(join(report.rootPath, 'skills', 'web-reading', 'SKILL.md')));

    // Verify with real claude CLI (no model turn) when claude is installed
    const out = execFileSync('claude', ['plugin', 'validate', report.rootPath], { encoding: 'utf8' });
    assert.match(out, /skills:.*web-reading/u);
    assert.match(out, /Validation passed/u);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// Item 4: Neon personal skills delivered and formatted into skill list with stage paths
test('0.7.0 fix 4: formatPersonalSkillsBlock builds stage paths for Neon and acp-relay injects it', () => {
  const work = tempDir('cascade-neon-pers-');
  try {
    mkdirSync(join(work, 'web-reading'), { recursive: true });
    writeFileSync(join(work, 'web-reading', 'SKILL.md'), '---\nname: web-reading\ndescription: Fetch public pages\n---\n# Body\n');
    const block = formatPersonalSkillsBlock([{ sourceDir: work, stageRoot: '/stage/cache/roots/r1', layout: 'flat', skillNames: ['web-reading'] }]);
    assert.ok(block);
    assert.ok(block!.includes('web-reading'));
    assert.ok(block!.includes('/stage/cache/roots/r1/web-reading/SKILL.md'));
    assert.ok(block!.includes('Fetch public pages'));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// Item 5: Cache GC removes >14d unused roots/skills, keeps live roots & referenced skills (no dangling symlinks)
test('0.7.0 fix 5: skillCacheGc removes stale entries, protects live roots, and never leaves dangling symlinks', async () => {
  const work = tempDir('cascade-gc-');
  try {
    const cache = join(work, 'cache');
    const srcA = join(work, 'srcA');
    const srcB = join(work, 'srcB');
    mkdirSync(join(srcA, 'skill-old'), { recursive: true });
    writeFileSync(join(srcA, 'skill-old', 'SKILL.md'), '# Old');
    mkdirSync(join(srcB, 'skill-live'), { recursive: true });
    writeFileSync(join(srcB, 'skill-live', 'SKILL.md'), '# Live');

    const rpc = makeLocalRpc(cache);
    const repA = await deliverSkillRoot(rpc, srcA);
    const repB = await deliverSkillRoot(rpc, srcB);

    // Backdate everything to 20 days ago
    const oldTime = new Date(Date.now() - 20 * 24 * 3600_000);
    for (const p of [repA.rootPath, join(repA.rootPath, '.last-used'), repB.rootPath, join(repB.rootPath, '.last-used')]) {
      if (existsSync(p)) utimesSync(p, oldTime, oldTime);
    }
    const skillHashes = (await skillHas(cache, [
      scanSkillRoot(srcA).skills[0]!.packed.hash,
      scanSkillRoot(srcB).skills[0]!.packed.hash,
    ])).present;
    for (const h of skillHashes) utimesSync(join(cache, 'skills', h), oldTime, oldTime);

    // Stale tmp file (>2h old)
    mkdirSync(join(cache, 'tmp'), { recursive: true });
    const staleTmp = join(cache, 'tmp', 'abandoned.part');
    writeFileSync(staleTmp, 'junk');
    const oldTmpTime = new Date(Date.now() - 2 * 3600_000);
    utimesSync(staleTmp, oldTmpTime, oldTmpTime);

    // Run GC with repB marked as live
    const gc = skillCacheGc(cache, { maxAgeMs: 14 * 24 * 3600_000, liveRootHashes: [repB.rootHash] });
    assert.equal(gc.removedRoots, 1);
    assert.equal(gc.removedSkills, 1);
    assert.equal(gc.removedTmp, 1);
    assert.equal(existsSync(repA.rootPath), false);
    assert.equal(existsSync(repB.rootPath), true);
    // Live root's skill symlink must still resolve!
    assert.equal(readFileSync(join(repB.rootPath, 'skill-live', 'SKILL.md'), 'utf8'), '# Live');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// Item 6: Progress notice + deadline budget returns partial root without hanging, next turn resumes
test('0.7.0 fix 6: deliverSkillRoot reports progress on cold transfer, respects deadlineMs, and resumes cleanly', async () => {
  const work = tempDir('cascade-budget-');
  try {
    const src = join(work, 'src');
    const cache = join(work, 'cache');
    mkdirSync(join(src, 'small-a'), { recursive: true });
    writeFileSync(join(src, 'small-a', 'SKILL.md'), '# Small A');
    mkdirSync(join(src, 'large-b'), { recursive: true });
    writeFileSync(join(src, 'large-b', 'SKILL.md'), '# Large B\n' + 'z'.repeat(200_000));

    const baseRpc = makeLocalRpc(cache);
    let puts = 0;
    const slowRpc = async (method: string, input: Record<string, unknown>) => {
      if (method === 'syncSkillPut') {
        puts += 1;
        if (puts === 1) await new Promise(r => setTimeout(r, 80));
      }
      return baseRpc(method, input);
    };

    const progressEvents: Array<{ missing: number; bytes: number }> = [];
    const first = await deliverSkillRoot(slowRpc, src, {
      deadlineMs: 60,
      onTransferStart: info => progressEvents.push(info),
    });
    assert.equal(progressEvents.length, 1);
    assert.equal(progressEvents[0]!.missing, 2);
    assert.equal(first.partial, true);
    assert.equal(first.transferredSkills, 1);
    // Smallest skill landed first and is present in assembled partial root
    assert.ok(existsSync(join(first.rootPath, 'small-a', 'SKILL.md')));

    // Next turn finishes the remaining 1 skill without re-sending small-a
    const second = await deliverSkillRoot(baseRpc, src);
    assert.equal(second.partial, false);
    assert.equal(second.transferredSkills, 1);
    assert.equal(second.cachedSkills, 1);
    assert.ok(existsSync(join(second.rootPath, 'large-b', 'SKILL.md')));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('0.7.0: предел доставки общий на все корни хода, а не на каждый', async () => {
  let clock = 0;
  const remaining = deliveryBudget(100, () => clock);
  assert.equal(remaining(), 100);
  clock = 70;
  assert.equal(remaining(), 30);
  clock = 500;
  assert.equal(remaining(), 1); // исчерпан, но не 0: ноль снял бы предел

  const cache = tempDir('cascade-budget-');
  const roots = [0, 1, 2].map(n => {
    const dir = tempDir('cascade-budget-src-');
    for (const k of ['a', 'b', 'c']) {
      mkdirSync(join(dir, `s${n}${k}`));
      writeFileSync(join(dir, `s${n}${k}`, 'SKILL.md'), `---\nname: s${n}${k}\ndescription: d\n---\n${n}${k}`);
    }
    return dir;
  });
  const local = makeLocalRpc(cache);
  let puts = 0;
  const slow = async (method: string, input: Record<string, unknown>) => {
    if (method === 'syncSkillPut') { puts += 1; await new Promise(r => setTimeout(r, 60)); }
    else await new Promise(r => setTimeout(r, 5));
    return local(method, input);
  };
  try {
    const budget = deliveryBudget(90);
    const reports = [];
    for (const dir of roots) reports.push(await deliverSkillRoot(slow, dir, { deadlineMs: budget() }));
    assert.ok(puts <= 2, `передач: ${puts}`); // раньше каждый корень получал свой предел
    assert.equal(reports[2]!.partial, true);
    assert.equal(reports[2]!.transferredSkills, 0);
  } finally {
    for (const d of [cache, ...roots]) rmSync(d, { recursive: true, force: true });
  }
});

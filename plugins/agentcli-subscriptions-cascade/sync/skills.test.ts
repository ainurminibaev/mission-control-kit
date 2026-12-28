import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  collectPersonalBundles,
  deliverSkillRoot,
  packSkillDir,
  scanSkillRoot,
  skillAssemble,
  skillHas,
  skillPut,
  unpackSkillArchive,
} from './skills.ts';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakeSkillRoot(root: string): void {
  mkdirSync(join(root, 'skills', 'alpha', 'refs'), { recursive: true });
  mkdirSync(join(root, 'skills', 'beta'), { recursive: true });
  writeFileSync(join(root, 'skills', 'alpha', 'SKILL.md'), '# Alpha skill\nHello alpha\n');
  writeFileSync(join(root, 'skills', 'alpha', 'refs', 'guide.md'), 'Alpha ref\n');
  writeFileSync(join(root, 'skills', 'beta', 'SKILL.md'), '# Beta skill\nHello beta\n');
  writeFileSync(join(root, 'catalog.json'), JSON.stringify({ version: 1, count: 2 }));
}

test('0.7.0: per-skill delivery transfers all on cold cache, 0 on warm, and only 1 when 1 skill changes', async () => {
  const work = tempDir('cascade-skills-');
  try {
    const source = join(work, 'fake-hash-name-not-trusted');
    const cache = join(work, 'stage-cache');
    makeFakeSkillRoot(source);

    const call = async (method: string, input: Record<string, unknown>) => {
      if (method === 'syncSkillHas') return skillHas(cache, input.hashes as string[], { names: input.names as string[] });
      if (method === 'syncSkillPut') return skillPut(cache, input as unknown as Parameters<typeof skillPut>[1]);
      if (method === 'syncSkillAssemble') return skillAssemble(cache, input as unknown as Parameters<typeof skillAssemble>[1]);
      throw new Error(`unexpected ${method}`);
    };

    const scanned = scanSkillRoot(source);
    assert.equal(scanned.skills.length, 2);
    // Do not trust folder name as hash: hash must be a real 64-hex sha256.
    assert.match(scanned.rootHash, /^[0-9a-f]{64}$/u);
    assert.notEqual(scanned.rootHash, 'fake-hash-name-not-trusted');

    // Cold delivery
    const cold = await deliverSkillRoot(call, source);
    assert.equal(cold.totalSkills, 2);
    assert.equal(cold.transferredSkills, 2);
    assert.equal(cold.cachedSkills, 0);
    assert.ok(cold.transferredBytes > 0);
    assert.equal(readFileSync(join(cold.rootPath, 'skills', 'alpha', 'SKILL.md'), 'utf8'), '# Alpha skill\nHello alpha\n');
    assert.equal(readFileSync(join(cold.rootPath, 'catalog.json'), 'utf8'), JSON.stringify({ version: 1, count: 2 }));

    // Warm delivery: 0 skills transferred
    const warm = await deliverSkillRoot(call, source);
    assert.equal(warm.transferredSkills, 0);
    assert.equal(warm.cachedSkills, 2);
    assert.equal(warm.transferredBytes, 0);
    assert.equal(warm.rootPath, cold.rootPath);

    // Mutate only beta: only 1 skill transferred!
    writeFileSync(join(source, 'skills', 'beta', 'SKILL.md'), '# Beta skill v2\n');
    const partial = await deliverSkillRoot(call, source);
    assert.equal(partial.transferredSkills, 1);
    assert.equal(partial.cachedSkills, 1);
    assert.notEqual(partial.rootPath, cold.rootPath);
    assert.equal(readFileSync(join(partial.rootPath, 'skills', 'beta', 'SKILL.md'), 'utf8'), '# Beta skill v2\n');
    assert.equal(readFileSync(join(partial.rootPath, 'skills', 'alpha', 'SKILL.md'), 'utf8'), '# Alpha skill\nHello alpha\n');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('0.7.0 security: rejects path traversal (..), absolute paths, and external symlinks', async () => {
  const work = tempDir('cascade-skills-sec-');
  try {
    const cache = join(work, 'cache');
    const dest = join(work, 'dest');

    // 1. Crafted archive with ".." path
    const badHeader = Buffer.from(JSON.stringify([{ path: '../escape.txt', size: 4 }]), 'utf8');
    const payload = Buffer.concat([Buffer.alloc(4), badHeader, Buffer.from('evil')]);
    payload.writeUInt32BE(badHeader.length, 0);
    const { gzipSync } = await import('node:zlib');
    const gz = gzipSync(payload);
    const badHash = createHash('sha256').update(gz).digest('hex');

    assert.throws(() => unpackSkillArchive(gz, badHash, dest), /path|traversal|\.\./iu);
    assert.equal(existsSync(join(work, 'escape.txt')), false);

    // 2. Absolute path inside archive
    const absHeader = Buffer.from(JSON.stringify([{ path: '/tmp/pwned.txt', size: 4 }]), 'utf8');
    const absPayload = Buffer.concat([Buffer.alloc(4), absHeader, Buffer.from('evil')]);
    absPayload.writeUInt32BE(absHeader.length, 0);
    const absGz = gzipSync(absPayload);
    const absHash = createHash('sha256').update(absGz).digest('hex');
    assert.throws(() => unpackSkillArchive(absGz, absHash, dest), /path|absolute/iu);

    // 3. Symlink pointing outside skill root rejected on pack
    const outside = join(work, 'secret.txt');
    writeFileSync(outside, 'TOP_SECRET');
    const badSkill = join(work, 'bad-skill');
    mkdirSync(badSkill, { recursive: true });
    writeFileSync(join(badSkill, 'SKILL.md'), '# ok');
    symlinkSync(outside, join(badSkill, 'leak.txt'));
    assert.throws(() => packSkillDir(badSkill), /symlink/iu);

    // 4. Assemble rejects unsafe skill name with ".."
    await assert.rejects(
      () => skillAssemble(cache, { rootHash: 'a'.repeat(64), layout: 'plugin', entries: [{ name: '../evil', hash: 'b'.repeat(64) }] }),
      /name|path|\.\./iu,
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('0.7.0 security: rejects corrupted hash and interrupted transfer, handles concurrent deliveries', async () => {
  const work = tempDir('cascade-skills-conc-');
  try {
    const cache = join(work, 'cache');
    const skillDir = join(work, 'skill-one');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '# One\n' + 'x'.repeat(2048));
    const packed = packSkillDir(skillDir);

    // 1. Corrupted hash
    const wrongHash = '0'.repeat(64);
    await assert.rejects(
      () => skillPut(cache, { hash: wrongHash, uploadId: 'u-bad', offset: 0, total: packed.archive.length, data: packed.archive.toString('base64') }),
      /hash|sha256|mismatch/iu,
    );
    assert.equal(existsSync(join(cache, 'skills', wrongHash)), false);

    // 2. Interrupted transfer (only first half uploaded; skill is NOT present in cache)
    const half = Math.floor(packed.archive.length / 2);
    const partRes = await skillPut(cache, {
      hash: packed.hash, uploadId: 'u-cut', offset: 0, total: packed.archive.length,
      data: packed.archive.subarray(0, half).toString('base64'),
    });
    assert.equal(partRes.done, false);
    assert.deepEqual((await skillHas(cache, [packed.hash])).present, []);
    // Offset mismatch rejected
    await assert.rejects(
      () => skillPut(cache, {
        hash: packed.hash, uploadId: 'u-cut', offset: half + 10, total: packed.archive.length,
        data: packed.archive.subarray(half).toString('base64'),
      }),
      /offset/iu,
    );

    // 3. Two concurrent deliveries of the exact same skill hash and rootHash both succeed
    const [r1, r2] = await Promise.all([
      skillPut(cache, { hash: packed.hash, uploadId: 'u-conc-1', offset: 0, total: packed.archive.length, data: packed.archive.toString('base64') }),
      skillPut(cache, { hash: packed.hash, uploadId: 'u-conc-2', offset: 0, total: packed.archive.length, data: packed.archive.toString('base64') }),
    ]);
    assert.equal(r1.done, true);
    assert.equal(r2.done, true);
    assert.deepEqual((await skillHas(cache, [packed.hash])).present, [packed.hash]);

    const rootHash = createHash('sha256').update(`one:${packed.hash}`).digest('hex');
    const [a1, a2] = await Promise.all([
      skillAssemble(cache, { rootHash, layout: 'plugin', entries: [{ name: 'one', hash: packed.hash }] }),
      skillAssemble(cache, { rootHash, layout: 'plugin', entries: [{ name: 'one', hash: packed.hash }] }),
    ]);
    assert.equal(a1.rootPath, a2.rootPath);
    assert.ok(readFileSync(join(a1.rootPath, 'skills', 'one', 'SKILL.md'), 'utf8').startsWith('# One'));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('0.7.0: collectPersonalBundles gathers personal skills & instructions but excludes settings.json and credentials', () => {
  const work = tempDir('cascade-personal-');
  try {
    mkdirSync(join(work, '.claude', 'skills', 'my-skill'), { recursive: true });
    writeFileSync(join(work, '.claude', 'skills', 'my-skill', 'SKILL.md'), '# My skill');
    writeFileSync(join(work, '.claude', 'CLAUDE.md'), '# Personal claude rules');
    writeFileSync(join(work, '.claude', 'settings.json'), '{"env":{"ANTHROPIC_API_KEY":"secret"}}');
    writeFileSync(join(work, '.claude', '.credentials.json'), '{"token":"secret"}');

    mkdirSync(join(work, '.codex', 'skills', 'cx-skill'), { recursive: true });
    writeFileSync(join(work, '.codex', 'skills', 'cx-skill', 'SKILL.md'), '# Codex skill');
    writeFileSync(join(work, '.codex', 'AGENTS.md'), '# Personal codex rules');
    writeFileSync(join(work, '.codex', 'auth.json'), '{"access_token":"secret"}');
    writeFileSync(join(work, '.codex', 'config.toml'), 'model = "gpt"');

    mkdirSync(join(work, '.gemini', 'config', 'rules'), { recursive: true });
    writeFileSync(join(work, '.gemini', 'config', 'rules', 'custom.md'), '# Gemini rule');

    const bundles = collectPersonalBundles(work);
    assert.ok(bundles.skillDirs.some(d => d.endsWith(join('.claude', 'skills'))));
    assert.ok(bundles.skillDirs.some(d => d.endsWith(join('.codex', 'skills'))));
    assert.ok(bundles.instructionFiles.some(f => f.endsWith(join('.claude', 'CLAUDE.md'))));
    assert.ok(bundles.instructionFiles.some(f => f.endsWith(join('.codex', 'AGENTS.md'))));
    assert.ok(bundles.instructionFiles.some(f => f.endsWith(join('.gemini', 'config', 'rules', 'custom.md'))));

    const allPaths = [...bundles.skillDirs, ...bundles.instructionFiles].join('\n');
    assert.equal(allPaths.includes('settings.json'), false);
    assert.equal(allPaths.includes('.credentials.json'), false);
    assert.equal(allPaths.includes('auth.json'), false);
    assert.equal(allPaths.includes('config.toml'), false);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('0.8.0: syncSkillHas seeds matching skills from local BB global-skills (partial, full 0B, missing store) by copy without symlinking BB dirs', async () => {
  const work = tempDir('cascade-bb-seed-');
  try {
    const source = join(work, 'tru-skills');
    const bbStore = join(work, 'stage-bb-global-skills');
    mkdirSync(join(source, 'skills', 'same'), { recursive: true });
    mkdirSync(join(source, 'skills', 'changed'), { recursive: true });
    mkdirSync(join(source, 'skills', 'brand-new'), { recursive: true });
    writeFileSync(join(source, 'skills', 'same', 'SKILL.md'), '# Same v1\n');
    writeFileSync(join(source, 'skills', 'changed', 'SKILL.md'), '# Changed v2\n');
    writeFileSync(join(source, 'skills', 'brand-new', 'SKILL.md'), '# Brand new\n');

    // Stage BB store has 1 identical skill ('same') and 1 outdated skill ('changed' v1).
    mkdirSync(join(bbStore, 'snap-old', 'skills', 'same'), { recursive: true });
    mkdirSync(join(bbStore, 'snap-old', 'skills', 'changed'), { recursive: true });
    writeFileSync(join(bbStore, 'snap-old', 'skills', 'same', 'SKILL.md'), '# Same v1\n');
    writeFileSync(join(bbStore, 'snap-old', 'skills', 'changed', 'SKILL.md'), '# Changed v1 OLD\n');

    const makeRpc = (cacheDir: string, storeDir: string | null) => async (method: string, input: Record<string, unknown>) => {
      if (method === 'syncSkillHas') return skillHas(cacheDir, input.hashes as string[], { bbGlobalSkillsDir: storeDir });
      if (method === 'syncSkillPut') return skillPut(cacheDir, input as unknown as Parameters<typeof skillPut>[1]);
      if (method === 'syncSkillAssemble') return skillAssemble(cacheDir, input as unknown as Parameters<typeof skillAssemble>[1]);
      throw new Error(`unexpected ${method}`);
    };

    // 1. Partial match: 1 seeded locally from BB store, only 2 differing/new transferred over network.
    const cachePartial = join(work, 'cache-partial');
    const partial = await deliverSkillRoot(makeRpc(cachePartial, bbStore), source);
    assert.equal(partial.totalSkills, 3);
    assert.equal(partial.seededFromBb, 1);
    assert.equal(partial.transferredSkills, 2);
    assert.ok(partial.transferredBytes > 0);
    // Deleting BB's global-skills dir must NOT break our assembled root (proves copy, not symlink to BB dir!).
    rmSync(bbStore, { recursive: true, force: true });
    assert.equal(readFileSync(join(partial.rootPath, 'skills', 'same', 'SKILL.md'), 'utf8'), '# Same v1\n');
    assert.equal(readFileSync(join(partial.rootPath, 'skills', 'changed', 'SKILL.md'), 'utf8'), '# Changed v2\n');

    // 2. Full match: all skills identical in BB store -> 0 skills, 0 bytes transferred!
    const bbFull = join(work, 'stage-bb-full');
    mkdirSync(join(bbFull, 'snap-exact', 'skills', 'same'), { recursive: true });
    mkdirSync(join(bbFull, 'snap-exact', 'skills', 'changed'), { recursive: true });
    mkdirSync(join(bbFull, 'snap-exact', 'skills', 'brand-new'), { recursive: true });
    writeFileSync(join(bbFull, 'snap-exact', 'skills', 'same', 'SKILL.md'), '# Same v1\n');
    writeFileSync(join(bbFull, 'snap-exact', 'skills', 'changed', 'SKILL.md'), '# Changed v2\n');
    writeFileSync(join(bbFull, 'snap-exact', 'skills', 'brand-new', 'SKILL.md'), '# Brand new\n');

    const cacheFull = join(work, 'cache-full');
    const full = await deliverSkillRoot(makeRpc(cacheFull, bbFull), source);
    assert.equal(full.totalSkills, 3);
    assert.equal(full.seededFromBb, 3);
    assert.equal(full.transferredSkills, 0);
    assert.equal(full.transferredBytes, 0);
    rmSync(bbFull, { recursive: true, force: true });
    assert.equal(readFileSync(join(full.rootPath, 'skills', 'brand-new', 'SKILL.md'), 'utf8'), '# Brand new\n');

    // 3. Missing BB store -> falls back cleanly to normal delivery (0 errors).
    const cacheMissing = join(work, 'cache-missing');
    const missing = await deliverSkillRoot(makeRpc(cacheMissing, join(work, 'does-not-exist')), source);
    assert.equal(missing.totalSkills, 3);
    assert.equal(missing.seededFromBb, undefined);
    assert.equal(missing.transferredSkills, 3);
    assert.ok(missing.transferredBytes > 0);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('0.8.0: syncSkillHas prioritizes BB skill-store/<treeHash> (requires .complete + manifest + content sha256) before global-skills', async () => {
  const work = tempDir('cascade-skill-store-');
  try {
    const thOk = '1'.repeat(64);
    const thNoComplete = '2'.repeat(64);
    const thTampered = '3'.repeat(64);

    const source = join(work, 'tru-global');
    mkdirSync(join(source, 'skills', 'from-store'), { recursive: true });
    mkdirSync(join(source, 'skills', 'incomplete'), { recursive: true });
    mkdirSync(join(source, 'skills', 'tampered'), { recursive: true });
    writeFileSync(join(source, 'skills', 'from-store', 'SKILL.md'), '# From store\n');
    writeFileSync(join(source, 'skills', 'incomplete', 'SKILL.md'), '# Incomplete\n');
    writeFileSync(join(source, 'skills', 'tampered', 'SKILL.md'), '# Real content\n');
    writeFileSync(join(source, 'catalog.json'), JSON.stringify({
      skills: [
        { name: 'from-store', sourceRootPath: `skill-tree:${thOk}` },
        { name: 'incomplete', sourceRootPath: `skill-tree:${thNoComplete}` },
        { name: 'tampered', sourceRootPath: `skill-tree:${thTampered}` },
      ],
    }));

    const skillStore = join(work, 'stage-skill-store');
    // 1. Valid skill-store entry (.complete + matching manifest.json + matching content)
    mkdirSync(join(skillStore, thOk, 'content'), { recursive: true });
    writeFileSync(join(skillStore, thOk, '.complete'), 'ok');
    writeFileSync(join(skillStore, thOk, 'manifest.json'), JSON.stringify({ treeHash: thOk, files: [{ path: 'SKILL.md' }] }));
    writeFileSync(join(skillStore, thOk, 'content', 'SKILL.md'), '# From store\n');

    // 2. Missing .complete -> must be ignored!
    mkdirSync(join(skillStore, thNoComplete, 'content'), { recursive: true });
    writeFileSync(join(skillStore, thNoComplete, 'manifest.json'), JSON.stringify({ treeHash: thNoComplete, files: [{ path: 'SKILL.md' }] }));
    writeFileSync(join(skillStore, thNoComplete, 'content', 'SKILL.md'), '# Incomplete\n');

    // 3. Has .complete & manifest, but content differs -> sha256 check must reject it!
    mkdirSync(join(skillStore, thTampered, 'content'), { recursive: true });
    writeFileSync(join(skillStore, thTampered, '.complete'), 'ok');
    writeFileSync(join(skillStore, thTampered, 'manifest.json'), JSON.stringify({ treeHash: thTampered, files: [{ path: 'SKILL.md' }] }));
    writeFileSync(join(skillStore, thTampered, 'content', 'SKILL.md'), '# WRONG CONTENT\n');

    const cache = join(work, 'cache');
    const rpc = async (method: string, input: Record<string, unknown>) => {
      if (method === 'syncSkillHas') {
        return skillHas(cache, input.hashes as string[], {
          bbSkillStoreDir: skillStore,
          bbGlobalSkillsDir: null,
          names: input.names as string[],
          treeHashes: input.treeHashes as Record<string, string> | undefined,
        });
      }
      if (method === 'syncSkillPut') return skillPut(cache, input as unknown as Parameters<typeof skillPut>[1]);
      if (method === 'syncSkillAssemble') return skillAssemble(cache, input as unknown as Parameters<typeof skillAssemble>[1]);
      throw new Error(`unexpected ${method}`);
    };

    const report = await deliverSkillRoot(rpc, source);
    assert.equal(report.totalSkills, 3);
    assert.equal(report.seededFromBb, 1); // ONLY from-store seeded!
    assert.equal(report.transferredSkills, 2); // incomplete + tampered sent over network
    // Deleting skill-store must NOT break our cached copy
    rmSync(skillStore, { recursive: true, force: true });
    assert.equal(readFileSync(join(report.rootPath, 'skills', 'from-store', 'SKILL.md'), 'utf8'), '# From store\n');
    assert.equal(readFileSync(join(report.rootPath, 'skills', 'tampered', 'SKILL.md'), 'utf8'), '# Real content\n');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

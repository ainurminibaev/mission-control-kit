// 0.6.30: список навыков BB (`skills/configure`) получают все штатные мосты каскада. Раньше его видел
// только мост Claude, и ходы на Neon и Codex шли без навыков BB.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createTimelineFeed } from './feed.ts';
import { createCascadeBridge, type ServerPort } from './wrapper.ts';

type Msg = Record<string, any>;
const skills = (name: string) => ({ roots: [{ id: 'bb', path: '/skills', skills: [{ name, description: 'навык' }] }] });

for (const target of ['acp', 'codex'] as const) {
  test(`навыки BB доходят до моста ${target}: при подъёме — до сессии, при обновлении — сразу, ответ runtime один`, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cascade-skills-')));
    const digests: Record<string, string> = {};
    for (const provider of ['claude-code', target]) {
      const source = `// ${provider}`;
      digests[provider] = createHash('sha256').update(source).digest('hex');
      mkdirSync(join(root, `provider-${provider}`, digests[provider]!), { recursive: true });
      writeFileSync(join(root, `provider-${provider}`, digests[provider]!, 'host.mjs'), source);
    }
    const seen: Record<string, Msg[]> = { 'claude-code': [], [target]: [] };
    const out: Msg[] = [];
    let bridge!: ReturnType<typeof createCascadeBridge>;
    const answer = (provider: string, m: Msg) => {
      seen[provider]!.push(m);
      if (m.id === undefined || m.method === undefined) return;
      const result = /^thread\/(?:start|resume)$/u.test(m.method) ? { providerThreadId: `${provider}-s1`, sessionRestorable: true } : { ok: true };
      bridge.ingestInnerOutput(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result })}\n`);
    };
    const server: Record<string, (input: Msg) => unknown> = {
      nativeSessions: input => ({ sessions: input.sessions ?? null }),
      peekProvider: () => ({ providerId: target, modelId: target === 'acp' ? 'gemini-4-neon' : 'gpt', stage: null,
        ...(target === 'acp' ? { acp: { launch: { displayName: 'Neon', command: '/bin/agy', args: ['acp'] } } } : {}) }),
      handoffBrief: () => ({ text: 'сводка', throughSeq: 1 }),
      stageTurnInput: () => null,
      routeTurn: () => ({ action: 'run', stepId: `host:${target}:*`, hostId: 'host', providerId: target, modelId: null, local: true, cwd: null, env: {}, stage: null, notes: [] }),
      finishTurn: () => ({ notes: [] }),
    };
    const port: ServerPort = { async call<T>(method: string, input: unknown): Promise<T> {
      if (!server[method]) throw new Error(`нет ${method}`);
      return server[method]!(input as Msg) as T;
    } };
    bridge = createCascadeBridge({
      providerId: 'subscriptions-cascade', ownArtifactUrl: pathToFileURL(join(root, 'self', 'x', 'host.mjs')).href,
      loadDeps: { cacheRoot: root, importModule: async url => ({ experimental_providerBridge: { experimental_apiVersion: 1,
        handleLine: (l: string) => answer(url.includes('provider-claude-code') ? 'claude-code' : target, JSON.parse(l) as Msg) } }) },
      feed: createTimelineFeed({}), server: port, write: line => { out.push(JSON.parse(line) as Msg); },
      socketDir: root, innerTimeoutMs: 5000, noChildRecorder: true, log: () => {},
    });
    const until = async (what: string, check: () => boolean) => {
      for (let i = 0; !check(); i += 1) { if (i > 300) assert.fail(`не дождались: ${what}\n${JSON.stringify({ seen, out }).slice(0, 2500)}`); await new Promise(r => setTimeout(r, 10)); }
    };
    const send = (id: number, method: string, params: Msg) => bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    const options = { model: 'ch', permissionMode: 'full', providerOptions: { cascade: { provider: 'claude-code', digests } } };
    const configured = (provider: string) => seen[provider]!.filter(m => m.method === 'skills/configure').map(m => m.params.roots[0].skills[0].name);

    send(1, 'initialize', {});
    send(2, 'skills/configure', skills('design-studio'));
    await until('ответ на навыки', () => out.some(m => m.id === 2));
    assert.deepEqual(configured(target), [], 'мост ступени ещё не поднят');

    send(3, 'thread/start', { threadId: 'thr_a', cwd: root, options });
    await until('thread/start', () => out.some(m => m.id === 3));
    send(4, 'turn/start', { threadId: 'thr_a', providerThreadId: 'claude-code-s1', input: [{ type: 'text', text: 'задача' }], options });
    await until('сессия моста ступени', () => seen[target]!.some(m => /^thread\//u.test(m.method ?? '')));
    const order = seen[target]!.map(m => m.method as string);
    assert.deepEqual(order.slice(0, 2), ['initialize', 'skills/configure'], order.join(','));
    assert.deepEqual(configured(target), ['design-studio']);

    send(5, 'skills/configure', skills('новый'));
    await until('обновление навыков', () => out.some(m => m.id === 5));
    assert.deepEqual(configured(target), ['design-studio', 'новый']);
    assert.deepEqual(configured('claude-code'), ['design-studio', 'новый']);
    assert.deepEqual(out.filter(m => String(m.id).startsWith('cascade-')), [], 'служебные ответы не уходят в runtime');
    assert.equal(out.filter(m => m.id === 2 || m.id === 5).length, 2);
  });
}

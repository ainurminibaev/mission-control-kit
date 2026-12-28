import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
const agWindow = z.object({
  label: z.string(), kind: z.enum(['five-hour', 'weekly', 'model', 'other']), usedPercent: z.number().finite(),
  resetsAt: z.string().nullable(), endsAt: z.string().nullable().optional(), scope: z.array(z.string()).optional(),
  // 0.4.0: no source for the window now («неизвестно»); carried from the last `agy usage` run at this time.
  unknown: z.boolean().optional(), asOf: z.string().nullable().optional(),
});
const agAccount = z.object({
  email: z.string().nullable(), plan: z.string().nullable(), status: z.enum(['ok', 'stale', 'unavailable']),
  message: z.string().nullable(), fetchedAt: z.string().nullable(), windows: z.array(agWindow), note: z.string().nullable(),
  // Antig: bought and left seconds, tokens per billed second from today's history.
  meter: z.object({ total: z.number(), left: z.number(), tokensPerUnit: z.number().nullable() }).nullable().optional(),
  tokens: z.object({ gemini: z.object({ input: z.number(), cacheRead: z.number(), cacheWrite: z.number(), output: z.number(), generations: z.number() }), 'claude-gpt': z.object({ input: z.number(), cacheRead: z.number(), cacheWrite: z.number(), output: z.number(), generations: z.number() }) }).nullable().optional(),
  // 0.4.1: Google refuses the account in this machine's country. Older hosts omit it.
  blocked: z.enum(['location']).nullable().optional(),
});
const codexWindowVolume = z.object({
  plan: z.string().nullable(), resetsAt: z.string(), samples: z.number(), percentSpan: z.number(),
  input: z.number(), cached: z.number(), output: z.number(),
});
const claudeReading = z.object({ fetchedAt: z.string(), windows: z.array(z.object({
  label: z.string(), kind: z.enum(['five-hour', 'weekly', 'model', 'other']), usedPercent: z.number().finite(), resetsAt: z.string().nullable() })) });
export const hostContract = defineRpcContract({
  // 0.3.5: `rateLimits` — сырой ответ account/rateLimits/read (квота Codex от самого Codex, когда
  // usageLimits BB отвечает 403). Старые хост-сборки поля не отдают.
  codexResets: { input: z.null(), output: z.object({ email: z.string().nullable(), count: z.number().int().nonnegative().nullable(), rateLimits: z.unknown().optional() }) },
  antigravity: { input: z.object({ refresh: z.boolean().default(false) }), output: z.object({ google: agAccount.nullable(), antig: agAccount.nullable() }) },
  codexVolume: { input: z.null(), output: z.array(codexWindowVolume) },
  // Host name of Claude Code's ANTHROPIC_BASE_URL on this machine (no tokens): which package it spends.
  // keyId — sha256 ключа шлюза, первые 8 hex (аккаунт VClaude машины); сам ключ не передаётся.
  claudeRoute: { input: z.null(), output: z.object({ baseHost: z.string().nullable(), keyId: z.string().nullable().optional() }) },
  // 0.4.2: квота Claude без запроса квоты: сохранённый ответ Claude Code; probe — один короткий запрос к модели.
  claudeFallback: { input: z.object({ probe: z.boolean() }), output: z.object({
    cached: claudeReading.nullable(), live: claudeReading.nullable() }) },
  // 0.6.1: почта входа Freehand (без токенов) — та ли это подписка, что у Codex машины.
  freehandLogin: { input: z.null(), output: z.object({ email: z.string().nullable() }) },
  claudeProfile: { input: z.null(), output: z.object({ email: z.string().nullable(), organizationType: z.string().nullable(), rateLimitTier: z.string().nullable(),
    // 0.6.0: акция «2x» и сохранённые сбросы (claude-perks.ts). Старые хост-сборки полей не отдают.
    boost: z.object({ label: z.string(), until: z.string() }).nullable().optional(),
    resets: z.object({ checkedAt: z.string(), expiresAt: z.array(z.string().nullable()) }).nullable().optional() }) },
});

import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
const state = z.object({
  /** Freehand есть на машине. */
  installed: z.boolean(), version: z.string().nullable(),
  /** Всё совпадает с закреплённым: коммит Freehand, обёртка, настройки. */
  ok: z.boolean(), error: z.string().nullable(),
});
export type FreehandState = z.infer<typeof state>;
export const hostContract = defineRpcContract({
  status: { input: z.null(), output: state },
  update: { input: z.null(), output: state },
});
/** Форма `summary` общая для списка «Инструменты на машинах» (плагин config-updates). */
export const rpcContract = defineRpcContract({
  summary: { input: z.null(), output: z.object({ target: z.string(), latest: z.string().nullable(), machines: z.array(z.object({
    hostId: z.string(), name: z.string(), connected: z.boolean(), version: z.string().nullable(), checkedAt: z.number(), state: z.string(),
    hooks: z.null(), problems: z.array(z.object({ text: z.string() })), canUpdate: z.boolean() })) }) },
  update: { input: z.object({ hostId: z.string().min(1) }), output: state },
});

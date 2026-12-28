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
const machine = state.extend({ hostId: z.string(), name: z.string(), online: z.boolean() });
export type Machine = z.infer<typeof machine>;
export const rpcContract = defineRpcContract({
  overview: { input: z.null(), output: z.object({ pinned: z.string(), latest: z.string().nullable(), machines: z.array(machine) }) },
  update: { input: z.object({ hostId: z.string().min(1) }), output: machine },
});

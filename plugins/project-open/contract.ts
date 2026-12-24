import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

export const directorySchema = z.object({
  version: z.literal(1),
  self: z.string(),
  machines: z.record(z.string(), z.object({
    name: z.string(), platform: z.string().nullable(), roots: z.array(z.string()), hostKeys: z.array(z.string()),
    /** The account BB runs under there. */
    user: z.string().nullable().optional(),
  })),
  /** SSH entries picked in the settings for this Mac: machine → entry. */
  bindings: z.record(z.string(), z.string()).optional(),
});
export type Directory = z.infer<typeof directorySchema>;

/** SSH entries of one Mac that lead to a machine, found by the machine's host key. */
const waySchema = z.object({
  entries: z.array(z.object({ alias: z.string(), user: z.string() })),
  /** What the automatic choice uses now, when known. */
  auto: z.string().nullable(),
});
export const waysSchema = z.record(z.string(), waySchema);

export const hostContract = defineRpcContract({
  /** Public SSH host keys of this machine: what its SSH server proves itself with. Nothing secret. */
  identity: { input: z.null(), output: z.object({ platform: z.string(), hostKeys: z.array(z.string()), handler: z.boolean(), user: z.string().nullable().optional() }) },
  save: { input: directorySchema, output: z.object({ saved: z.boolean() }) },
  /** Null: the handler on this Mac is older than 0.4.3 or did not answer. */
  ways: { input: z.null(), output: waysSchema.nullable() },
});
export const rpcContract = defineRpcContract({
  /** For the settings: every connected Mac with the handler, and the ways from it to the other machines. */
  sshEntries: { input: z.null(), output: z.object({ macs: z.array(z.object({
    id: z.string(), name: z.string(), supported: z.boolean(),
    machines: z.array(z.object({ id: z.string(), name: z.string(), chosen: z.string().nullable() }).extend(waySchema.shape)),
  })) }) },
  /** `alias: null` returns the machine to the automatic choice. */
  setSshEntry: { input: z.object({ mac: z.string().min(1), machine: z.string().min(1), alias: z.string().nullable() }), output: z.object({ saved: z.boolean() }) },
  /** Hands the Macs with the Finder handler the machines and project folders BB knows. */
  prepare: { input: z.null(), output: z.object({ saved: z.number() }) },
  /**
   * Папка треда «Каскада подписок»: машина со свежей копией и общий путь из его паспорта.
   * null — обычный тред или каскад не ответил: папка окружения, как раньше.
   */
  threadFolder: { input: z.object({ threadId: z.string().min(1) }), output: z.object({ hostId: z.string(), path: z.string() }).nullable() },
});

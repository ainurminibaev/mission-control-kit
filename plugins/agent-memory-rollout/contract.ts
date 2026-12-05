import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

export const hostContract = defineRpcContract({
  run: {
    input: z.object({ apply: z.boolean() }),
    output: z.object({ code: z.number().int(), output: z.string() }),
  },
});

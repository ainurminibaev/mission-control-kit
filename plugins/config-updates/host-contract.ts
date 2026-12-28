import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
export const hostContract = defineRpcContract({
  run: { input: z.object({ command: z.string().min(1).max(600), timeoutMs: z.number().int().min(1_000).max(600_000) }), output: z.object({ code: z.number(), output: z.string() }) },
});

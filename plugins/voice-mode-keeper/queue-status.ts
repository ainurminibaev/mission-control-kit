import { z } from "zod";

export const QueueStatus = z.object({
  state: z.enum(["checking", "ready", "attention"]),
  version: z.string(),
  message: z.string(),
  repairThreadId: z.string().nullable(),
});
export type QueueStatus = z.infer<typeof QueueStatus>;

export function queueWarning(version: string) {
  return `Патч очереди не встал после обновления BB${version ? ` ${version}` : ""}`;
}

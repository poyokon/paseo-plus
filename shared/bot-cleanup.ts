import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { botIdSchema } from "./bots";
import { upstreamOwnerKey } from "./upstream-bots";

const ownerId = botIdSchema.or(z.string().refine(id => botIdSchema.safeParse(upstreamOwnerKey(id)).success));
const result = z.object({
  botId: ownerId, id: z.string(), name: z.string(), time: z.string(),
  automatic: z.boolean(), archived: z.boolean(), message: z.string(),
});
export type CleanupEntry = z.infer<typeof result>;

export const cleanupBotTask = defineRpc({
  name: "bot-tasks.cleanup",
  input: z.object({ botId: ownerId, id: z.string().min(1), createdAt: z.string().min(1),
    projectId: z.string().min(1), kind: z.enum(["local_checkout", "directory", "worktree"]) }).strict(),
  output: result,
});
export const botCleanupHistory = defineRpc({
  name: "bot-tasks.history",
  input: z.object({ botId: ownerId.optional() }),
  output: z.array(result),
});

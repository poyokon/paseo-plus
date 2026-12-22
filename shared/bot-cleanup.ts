import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { botIdSchema } from "./bots";

const result = z.object({
  botId: botIdSchema, id: z.string(), name: z.string(), time: z.string(),
  automatic: z.boolean(), archived: z.boolean(), message: z.string(),
});
export type CleanupEntry = z.infer<typeof result>;

export const cleanupBotTask = defineRpc({
  name: "bot-tasks.cleanup",
  input: z.object({ botId: botIdSchema, id: z.string().min(1), createdAt: z.string().min(1),
    projectId: z.string().min(1), kind: z.enum(["local_checkout", "directory", "worktree"]) }).strict(),
  output: result,
});
export const botCleanupHistory = defineRpc({
  name: "bot-tasks.history",
  input: z.object({ botId: botIdSchema.optional() }),
  output: z.array(result),
});

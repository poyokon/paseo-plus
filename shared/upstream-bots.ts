import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { botAutonomySchema, botIdSchema, botScopeSchema } from "./bots";

export const upstreamBotSchema = z.object({
  id: botIdSchema,
  name: z.string().trim().min(1),
  provider: z.string(),
  chatWorkspace: z.enum(["visible", "background"]).default("background"),
  cwd: z.string().nullable().default(null),
});
export type UpstreamBot = z.infer<typeof upstreamBotSchema>;

export const upstreamBindingSchema = z.object({
  botId: botIdSchema,
  enabled: z.boolean(),
  scope: botScopeSchema,
  autonomy: botAutonomySchema.pick({ mode: true, allowedActions: true }).required(),
  agentMemorySpace: z.string().trim().min(1).max(128).regex(/^[\p{L}\p{N}_.-]+$/u).nullable(),
});
export type UpstreamBinding = z.infer<typeof upstreamBindingSchema>;

export const listUpstreamBotsRpc = defineRpc({
  name: "bots.upstream.list", input: z.object({}),
  output: z.object({ bots: z.array(upstreamBotSchema), bindings: z.array(upstreamBindingSchema) }),
});
export const saveUpstreamBindingRpc = defineRpc({
  name: "bots.upstream.save", input: upstreamBindingSchema, output: upstreamBindingSchema,
});
export const deleteUpstreamBindingRpc = defineRpc({
  name: "bots.upstream.delete", input: z.object({ botId: botIdSchema }), output: z.boolean(),
});

export const upstreamOwnerId = (id: string) => "paseo-bots:" + id;
export function upstreamOwnerKey(id?: string | null) {
  return id?.startsWith("paseo-bots:") ? id.slice("paseo-bots:".length) : undefined;
}
export type UpstreamPolicy = UpstreamBinding & { id: string };

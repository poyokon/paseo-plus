import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { botAutonomySchema, botIdSchema, botScopeSchema } from "./bots";

export const upstreamAvatarSchema = z.object({
  style: z.enum(["blob", "sprout", "gem", "jelly", "visor", "patch", "pixel", "modern", "orbital"]).optional(),
  palette: z.number().int().min(0).max(255).nullable().optional(),
  shape: z.enum(["circle", "rounded", "square"]).default("circle"),
  imageId: z.string().regex(/^[a-f0-9]{32}$/).optional(),
});
export const upstreamBotSchema = z.object({
  id: botIdSchema,
  name: z.string().trim().min(1),
  provider: z.string(),
  avatar: upstreamAvatarSchema.optional(),
  chatWorkspace: z.enum(["visible", "background"]).default("background"),
  cwd: z.string().nullable().default(null),
});
export type UpstreamBot = z.infer<typeof upstreamBotSchema>;

const sidebarBot = upstreamBotSchema.pick({ id: true, name: true, avatar: true });
export type SidebarBot = z.infer<typeof sidebarBot>;
export const sidebarBotsRpc = defineRpc({
  name: "bots.upstream.sidebar", input: z.object({}), output: z.array(sidebarBot),
});
export const upstreamImage = z.string().max(700_000).regex(/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/);
export const upstreamAvatarRpc = defineRpc({
  name: "bots.upstream.avatar", input: z.object({ botId: botIdSchema, imageId: upstreamAvatarSchema.shape.imageId.unwrap() }),
  output: upstreamImage.nullable(),
});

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
  output: z.object({ bots: z.array(upstreamBotSchema), bindings: z.array(upstreamBindingSchema),
    scheduleBotIds: z.array(botIdSchema).optional() }),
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

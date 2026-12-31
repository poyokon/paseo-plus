import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const text = z.string().trim().min(1).max(256).regex(/^[^\x00-\x1f]+$/);
const reserved = new Set(["acp", "codex", "claude", "copilot", "opencode", "pi", "omp", "constructor", "prototype"]);
const id = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/).refine(value => !reserved.has(value));
const option = z.object({ id: text, label: text, isDefault: z.boolean().optional() }).strict();
function distinct(entries: { id: string; isDefault?: boolean }[]) {
  return new Set(entries.map(entry => entry.id)).size === entries.length &&
    entries.filter(entry => entry.isDefault).length <= 1;
}
export const modelsSchema = z.array(option.extend({
  description: text.optional(),
  thinkingOptions: z.array(option).max(32).refine(distinct).optional(),
})).max(128).refine(distinct);

export const providerSchema = z.object({
  id, label: text, enabled: z.boolean(),
  command: z.tuple([text], z.string().max(2048).regex(/^[^\x00\r\n]+$/).refine(s => !!s.trim())),
  models: modelsSchema,
  icon: z.enum(["default", "deepseek", "terminal", "spark", "custom"]),
  glyph: z.string().max(8192).regex(/^[Mm][MmZzLlHhVvCcSsQqTtAaEe0-9., +\-]+$/).optional(),
  keyVariable: z.string().regex(/^([A-Z][A-Z0-9_]*_(API_KEY|TOKEN))?$/),
}).strict().refine(v => v.command.length <= 65 && (v.icon !== "custom" || !!v.glyph));
export type AcpEntry = z.infer<typeof providerSchema>;
const thinkingOptions = ["off", "low", "high", "max"].map(id => ({
  id, label: id[0].toUpperCase() + id.slice(1), isDefault: id === "high",
}));
export const deepSeek: AcpEntry = {
  id: "dsh", label: "DeepSeek Harness", enabled: true, command: ["dsh", "--profile", "acp"],
  icon: "deepseek", keyVariable: "DEEPSEEK_API_KEY",
  models: [
    { id: JSON.stringify(["deepseek-official", "deepseek-flash"]), label: "DeepSeek-V4.1-Flash", isDefault: true, thinkingOptions },
    { id: JSON.stringify(["deepseek-official", "deepseek-v4-pro"]), label: "DeepSeek-V4-Pro", thinkingOptions },
  ],
};
const snapshot = z.object({
  revision: z.string(), pending: z.boolean(),
  entries: z.array(z.object({ provider: providerSchema, hasKey: z.boolean(), local: z.boolean().nullable() })),
});
export const readProviders = defineRpc({ name: "acp.list", input: z.object({}), output: snapshot });
export const changeSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("save"), revision: z.string(), provider: providerSchema,
    key: z.string().regex(/^[!-~]{1,2048}$/).nullable().optional() }),
  z.object({ action: z.literal("remove"), revision: z.string(), id }),
]);
export const changeProvider = defineRpc({ name: "acp.change", input: changeSchema, output: snapshot });
export const providerGlyphs = defineRpc({
  name: "acp.glyphs", input: z.object({}),
  output: z.array(z.object({ id, path: z.string() })),
});

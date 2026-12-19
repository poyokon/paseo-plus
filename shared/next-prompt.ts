import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const PENDING_ELIGIBLE_TTL_MS = 15 * 60_000;
export const SETTINGS_ID = "next-prompt";

export const NextPromptBackendSchema = z.enum(["antigravity-cli", "codex-cli", "openai-compatible"]);
export type NextPromptBackend = z.infer<typeof NextPromptBackendSchema>;

export const nextPromptSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  autoPredictOnTurnEnd: z.boolean().default(false),
  onlyPredictFocusedAgent: z.boolean().default(true),
  autoFillEmptyComposer: z.boolean().default(true),
  backend: NextPromptBackendSchema.default("antigravity-cli"),
  model: z.string().trim().max(120).default("gemini-4-hydrogen-low"),
  maxSuggestions: z.number().int().min(1).max(3).default(3),
  apiBaseUrl: z.string().trim().max(300).default("http://127.0.0.1:18080/v1"),
  apiKey: z.string().max(300).default(""),
  customInstruction: z.string().max(500).default(""),
});
export type NextPromptSettingsValues = z.infer<typeof nextPromptSettingsSchema>;
export const DEFAULT_NEXT_PROMPT_SETTINGS = nextPromptSettingsSchema.parse({});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const nextPromptSettings = defineSettings({
  id: SETTINGS_ID,
  scope: "host",
  version: 2,
  schema: nextPromptSettingsSchema,
  migrate(values, fromVersion) {
    if (fromVersion < 2 && isPlainRecord(values)) {
      return {
        ...values,
        autoPredictOnTurnEnd: false,
      };
    }
    return values;
  },
});

export const PromptSuggestionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).max(40),
  prompt: z.string().min(1).max(400),
});
export type PromptSuggestion = z.infer<typeof PromptSuggestionSchema>;

export const AgentSuggestionStateSchema = z.object({
  agentId: z.string().min(1),
  workspaceId: z.string().nullable(),
  status: z.enum(["idle", "loading", "ready", "error"]),
  suggestions: z.array(PromptSuggestionSchema),
  updatedAt: z.string(),
  error: z.string().nullable().default(null),
});
export type AgentSuggestionState = z.infer<typeof AgentSuggestionStateSchema>;

export const NextPromptEventSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("snapshot"), items: z.array(AgentSuggestionStateSchema) }),
  z.object({ kind: z.literal("upsert"), item: AgentSuggestionStateSchema }),
  z.object({ kind: z.literal("remove"), agentId: z.string().min(1) }),
  z.object({
    kind: z.literal("eligible"),
    agentId: z.string().min(1),
    workspaceId: z.string().nullable(),
    turnId: z.string().nullable(),
  }),
]);
export type NextPromptEvent = z.infer<typeof NextPromptEventSchema>;

export const nextPromptSubscription = defineSubscription({
  name: "nextprompt.updates",
  input: z.object({}),
  event: NextPromptEventSchema,
});

export const refreshNextPromptRpc = defineRpc({
  name: "nextprompt.refresh",
  input: z.object({
    agentId: z.string().min(1),
    workspaceId: z.string().nullable().optional(),
    auto: z.boolean().optional(),
    enqueue: z.boolean().optional(),
    turnId: z.string().nullable().optional(),
  }),
  output: z.object({ ok: z.boolean(), error: z.string().nullable().default(null) }),
});

export const dismissNextPromptRpc = defineRpc({
  name: "nextprompt.dismiss",
  input: z.object({ agentId: z.string().min(1) }),
  output: z.object({ ok: z.boolean() }),
});

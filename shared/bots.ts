import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { FACTORY_RUN_LABEL, FACTORY_SLOT_LABEL } from "./factory";

export const botsSettings = defineSettings({
  id: "bots",
  scope: "host",
  version: 1,
  schema: z.object({
    openMode: z.enum(["native", "chatroom"]).default("native"),
    workspaceRoot: z.string().trim().default(""),
    projectId: z.string().trim().nullable().default(null),
  }),
});

export const DEFAULT_BOTS_SETTINGS = botsSettings.schema.parse({});
export type BotsSettingsValues = typeof DEFAULT_BOTS_SETTINGS;

export const BOT_ID_METADATA_KEY = "paseo-plus.bot-id";
export const BOT_HANDOFF_METADATA_KEY = "paseo-plus.bot-handoff";
export const BOT_HANDOFF_MARKER = "[paseo-plus:bot-handoff]";
export const BOT_PROMPT_MARKER = "[paseo-plus:bot]";
export const BOT_DEFAULT_ACTIONS = [
  "factory_launch_preview",
  "factory_control_change",
  "factory_control_retry",
  "factory_control_resume",
  "dispatch_readonly_review",
] as const;

export const BOT_AVATAR_ICONS = ["Bot", "Sparkles", "Star", "Heart", "Bookmark"] as const;
export const botIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const entityId = z.string().min(1);
const timestamp = z.iso.datetime();
export const botAvatarSchema = z.object({
  kind: z.enum(["icon", "emoji", "monogram"]),
  value: z.string().trim().min(1).max(32),
  accent: z.string().regex(/^#[0-9a-fA-F]{6}$/),
}).refine((avatar) => avatar.kind !== "icon" || BOT_AVATAR_ICONS.some((icon) => icon === avatar.value), "请选择有效的头像图标");
export const botRuntimeSchema = z.object({
  provider: z.string().trim().min(1),
  model: z.string().trim().min(1),
  thinkingOptionId: z.string().trim().min(1).optional(),
  modeId: z.string().trim().min(1).optional(),
  options: z.record(z.string(), z.json()).optional(),
});
export const botScopeSchema = z.object({
  mode: z.enum(["all_projects", "selected_projects", "home_only"]),
  projectIds: z.array(entityId),
  defaultWorkspaceId: entityId.optional(),
});
export const botAutonomySchema = z.object({
  mode: z.enum(["internal_autonomous", "confirm_each_action", "report_only", "custom"]).default("internal_autonomous"),
  allowedActions: z.array(z.enum(BOT_DEFAULT_ACTIONS)).default([...BOT_DEFAULT_ACTIONS]),
  autoHandoffOnContextRatio: z.number().min(0).max(1).default(0.85),
  autoHandoffMode: z.enum(["prompt", "auto_when_idle", "off"]).default("prompt"),
});
export const botScheduleSchema = z.object({
  id: entityId,
}).passthrough();
export type BotSchedule = z.infer<typeof botScheduleSchema>;
export const botThreadRefSchema = z.object({
  agentId: entityId,
  workspaceId: entityId,
  provider: z.string().optional(),
  model: z.string().optional(),
  endedAt: timestamp.nullable().optional(),
  handoffFile: z.string().nullable().optional(),
  createdAt: timestamp,
});
export type BotThreadRef = z.infer<typeof botThreadRefSchema>;

export const botDraftSchema = z.object({
  name: z.string().trim().min(1).max(80),
  roleTitle: z.string().trim().max(120),
  avatar: botAvatarSchema,
  persona: z.object({
    systemPrompt: z.string().max(32000),
    tone: z.string().max(1000),
    greeting: z.string().max(2000).optional(),
  }),
  runtime: botRuntimeSchema,
  scope: botScopeSchema,
  autonomy: botAutonomySchema.prefault({}),
  pinned: z.boolean().default(false),
});
export type BotDraft = z.input<typeof botDraftSchema>;
export const botRecordSchema = botDraftSchema.extend({
  id: botIdSchema,
  memory: z.object({
    enabled: z.boolean().default(true),
    maxInjectedChars: z.number().int().nonnegative().default(4000),
    agentMemorySpace: z.string().nullable().optional(),
  }).prefault({}),
  schedules: z.array(botScheduleSchema).default([]),
  activeAgentId: entityId.nullable().default(null),
  activeWorkspaceId: entityId.nullable().default(null),
  threads: z.array(botThreadRefSchema).default([]),
  lastReadAt: timestamp.nullable().default(null),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type BotRecord = z.infer<typeof botRecordSchema>;

const byId = z.object({ id: botIdSchema });
export const botListSchema = z.object({ bots: z.array(botRecordSchema), hostId: entityId.nullable(), error: z.string().nullable() });
export const listBotsRpc = defineRpc({ name: "bots.list", input: z.object({}), output: botListSchema });
export const watchBotsSubscription = defineSubscription({ name: "bots.watch", input: z.object({}), event: botListSchema });
export const createBotRpc = defineRpc({ name: "bots.create", input: botDraftSchema, output: botRecordSchema });
export const updateBotRpc = defineRpc({
  name: "bots.update",
  input: byId.extend({
    patch: botDraftSchema.omit({ autonomy: true, pinned: true }).partial().extend({
      autonomy: botAutonomySchema.optional(),
      pinned: z.boolean().optional(),
    }),
  }),
  output: botRecordSchema,
});
export const markBotReadRpc = defineRpc({
  name: "bots.mark-read",
  input: byId.extend({ readAt: timestamp.optional() }),
  output: z.object({ lastReadAt: timestamp }),
});
export const deleteBotRpc = defineRpc({ name: "bots.delete", input: byId, output: z.object({ deleted: z.boolean() }) });
export const adoptBotAgentRpc = defineRpc({
  name: "bots.adopt-agent",
  input: z.union([
    byId.extend({ agentId: entityId, reloadNow: z.boolean().default(false), claimFactoryRuns: z.boolean().default(true), draft: z.never().optional() }),
    z.object({ agentId: entityId, reloadNow: z.boolean().default(false), claimFactoryRuns: z.boolean().default(true), draft: botDraftSchema, id: z.never().optional() }),
  ]),
  output: z.object({ bot: botRecordSchema, reload: z.enum(["omitted", "done", "busy", "failed"]) }),
});
export const ensureBotAgentRpc = defineRpc({
  name: "bots.ensure-active-agent", input: byId, output: z.object({ agentId: entityId, workspaceId: entityId }),
});

export const handoffBotThreadRpc = defineRpc({
  name: "bots.handoff",
  input: byId.extend({ runtime: botRuntimeSchema.optional(), archivePrevious: z.boolean().optional(), note: z.string().max(6000).optional() }),
  output: z.object({ bot: botRecordSchema, agentId: entityId, workspaceId: entityId, handoffFile: entityId }),
});
export const readBotHandoffRpc = defineRpc({
  name: "bots.read-handoff",
  input: byId.extend({ file: entityId }),
  output: z.object({ content: z.string() }),
});

const excludedKeys = [
  "paseo.parent-agent-id",
  "paseo.parent-server-id",
  "paseo-team-manager.role",
  FACTORY_RUN_LABEL,
  FACTORY_SLOT_LABEL,
  "paseo.schedule-id",
  "paseo.schedule-run",
  "observatory.role",
];

interface SessionIdentity {
  background?: boolean;
  parentAgentId?: string | null;
  labels?: Readonly<Record<string, unknown>>;
  metadata?: Readonly<Record<string, unknown>>;
}

export function isExcludedBotSession(session: SessionIdentity): boolean {
  return Boolean(session.background || session.parentAgentId || excludedKeys.some(
    (key) => Object.hasOwn(session.labels ?? {}, key) || Object.hasOwn(session.metadata ?? {}, key),
  ));
}

export function boundBotId(session: SessionIdentity): string | null {
  const result = botIdSchema.safeParse(session.metadata?.[BOT_ID_METADATA_KEY] ?? session.labels?.[BOT_ID_METADATA_KEY]);
  return result.success ? result.data : null;
}

export function allowsBotProject(scope: BotDraft["scope"], projectId: string | null): boolean {
  return scope.mode === "all_projects" || (
    scope.mode === "selected_projects" && projectId !== null && scope.projectIds.includes(projectId)
  );
}

export function botProviderModel(runtime: BotDraft["runtime"]): string {
  const provider = runtime.provider.split("/")[0];
  return runtime.model.startsWith(`${provider}/`)
    ? runtime.model
    : `${provider}/${runtime.model}`;
}

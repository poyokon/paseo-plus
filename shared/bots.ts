import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { nextBotCron } from "./bot-cron";
import { FACTORY_RUN_LABEL, FACTORY_SLOT_LABEL } from "./factory";

export const botChatDisplaySettings = defineSettings({
  id: "bots-chat-display",
  scope: "device",
  version: 1,
  schema: z.object({
    mode: z.enum(["full", "collapseToolCalls", "collapseTurns", "native"]).default("collapseToolCalls"),
  }),
});

export const botsSettings = defineSettings({
  id: "bots",
  scope: "host",
  version: 1,
  schema: z.object({
    hideSidebarEntry: z.boolean().default(false),
    companionLimit: z.number().int().min(1).max(6).optional(),
    companionsCollapsed: z.boolean().optional(),
    companionOrder: z.array(z.string()).optional(),
    openMode: z.enum(["native", "chatroom"]).default("native"),
    projectMode: z.enum(["per_bot", "shared"]).default("shared"),
    workspaceRoot: z.string().trim().default(""),
    projectId: z.string().trim().nullable().default(null),
  }),
});

export const DEFAULT_BOTS_SETTINGS = botsSettings.schema.parse({});
export type BotsSettingsValues = typeof DEFAULT_BOTS_SETTINGS;

export const BOT_ID_METADATA_KEY = "paseo-plus.bot-id";
export const BOT_BACKGROUND_METADATA_KEY = "paseo-plus.bot-background";
export const BOT_TOPIC_WORKSPACE_METADATA_KEY = "paseo-plus.bot-topic-workspace";
export const BOT_HANDOFF_METADATA_KEY = "paseo-plus.bot-handoff";
export const BOT_HANDOFF_MARKER = "[paseo-plus:bot-handoff]";
export const BOT_PROMPT_MARKER = "[paseo-plus:bot]";
export const BOT_MAX_OPEN_THREADS = 12;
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
export const avatarId = z.string().regex(/^[a-f0-9]{32}$/);
export const avatarImage = z.string().max(2_000_000).base64();
const avatarRef = z.object({ id: avatarId });
const avatarAccent = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const avatarKeyStatus = z.object({ source: z.enum(["saved", "environment", "none"]) });
export const avatarKeyStatusRpc = defineRpc({
  name: "bots.avatar.key.status", input: z.object({}), output: avatarKeyStatus,
});
export const saveAvatarKeyRpc = defineRpc({
  name: "bots.avatar.key.save",
  input: z.object({ key: z.string().trim().min(1).max(1024).regex(/^[!-~]+$/).nullable() }),
  output: avatarKeyStatus,
});
export const generateAvatarRpc = defineRpc({
  name: "bots.avatar.generate",
  input: z.object({ role: z.string().trim().max(120), detail: z.string().trim().max(160), accent: avatarAccent }),
  output: avatarRef,
});
export const previewAvatarRpc = defineRpc({
  name: "bots.avatar.preview", input: avatarRef,
  output: z.discriminatedUnion("state", [
    z.object({ state: z.literal("pending") }),
    z.object({ state: z.literal("ready"), image: avatarImage }),
    z.object({ state: z.literal("error"), message: z.string() }),
  ]),
});
export const applyAvatarRpc = defineRpc({ name: "bots.avatar.apply", input: avatarRef, output: avatarRef });
export const readAvatarRpc = defineRpc({ name: "bots.avatar.read", input: avatarRef, output: z.object({ image: avatarImage }) });

export const botAvatarSchema = z.object({
  kind: z.enum(["icon", "emoji", "monogram", "generated"]),
  value: z.string().trim().min(1).max(32),
  accent: avatarAccent,
}).refine((avatar) => avatar.kind !== "generated" || avatarId.safeParse(avatar.value).success, "无效的头像编号")
.refine((avatar) => avatar.kind !== "icon" || BOT_AVATAR_ICONS.some((icon) => icon === avatar.value), "请选择有效的头像图标");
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
export const botMemorySettingsSchema = z.object({
  enabled: z.boolean().default(true),
  maxInjectedChars: z.number().int().nonnegative().default(4000),
  agentMemorySpace: z.string().nullable().optional(),
});
export const BOT_MEMORY_LIMIT = 200;
export const botMemoryEditSchema = z.strictObject({
  id: entityId.max(80).optional(),
  content: z.string().trim().min(1).max(2000),
  category: z.string().trim().min(1).max(80),
  pinned: z.boolean().default(false),
});
export const botMemoryItemSchema = botMemoryEditSchema.extend({
  id: entityId.max(80),
  source: z.enum(["user", "bot"]),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type BotMemoryItem = z.infer<typeof botMemoryItemSchema>;
export const botMemoryListSchema = z.object({ items: z.array(botMemoryItemSchema).max(BOT_MEMORY_LIMIT) });

const clockTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "请输入 HH:mm 格式的时间");
export const botScheduleEditSchema = z.strictObject({
  id: entityId.max(80).optional(),
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean().default(true),
  kind: z.enum(["interval", "cron"]),
  intervalMs: z.number().int().min(60_000).max(365 * 86_400_000).optional(),
  cron: z.string().trim().max(120).optional(),
  prompt: z.string().trim().min(1).max(8000),
  quietHours: z.object({ start: clockTime, end: clockTime }).nullable().optional(),
  skipIfBusy: z.boolean().default(true),
  missedPolicy: z.enum(["skip", "run_once"]).default("skip"),
  notifyOnResult: z.boolean().default(false),
}).refine((rule) => rule.kind === "interval"
  ? rule.intervalMs !== undefined
  : Boolean(rule.cron && nextBotCron(rule.cron, Date.UTC(2000, 0, 1))),
"请输入有效的五字段 cron 或至少 60 秒的间隔");
export const botScheduleSchema = botScheduleEditSchema.safeExtend({
  id: entityId.max(80),
  lastRunAt: timestamp.nullable().default(null),
  nextRunAt: timestamp.nullable().default(null),
  lastStatus: z.enum(["queued", "completed", "failed", "skipped_busy", "skipped_quiet", "skipped_missed", "skipped_unavailable"]).nullable().default(null),
  lastError: z.string().nullable().default(null),
  pendingRun: z.object({ agentId: entityId, messageId: entityId }).optional(),
  updatedAt: timestamp,
});
export type BotSchedule = z.infer<typeof botScheduleSchema>;
export const botThreadRefSchema = z.object({
  forkedFromAgentId: entityId.optional(),
  pinned: z.boolean().optional(),
  agentId: entityId,
  workspaceId: entityId,
  provider: z.string().optional(),
  modeId: z.string().trim().min(1).nullable().optional(),
  model: z.string().optional(),
  title: z.string().trim().max(120).optional(),
  endedAt: timestamp.nullable().optional(),
  lastReadAt: timestamp.nullable().optional(),
  handoffFile: z.string().nullable().optional(),
  successorAgentId: entityId.optional(),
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
  chatWorkspace: z.enum(["visible", "background"]).optional(),
  autonomy: botAutonomySchema.prefault({}),
  pinned: z.boolean().default(false),
  memory: botMemorySettingsSchema.optional(),
});
export type BotDraft = z.input<typeof botDraftSchema>;
export const botRecordSchema = botDraftSchema.extend({
  id: botIdSchema,
  memory: botMemorySettingsSchema.prefault({}),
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
export const botListSchema = z.object({
  bots: z.array(botRecordSchema), hostId: entityId.nullable(), error: z.string().nullable(),
});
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

export const findBotAgentRpc = defineRpc({
  name: "bots.find-active-agent", input: byId,
  output: z.object({ agentId: entityId, workspaceId: entityId }).nullable(),
});

export const handoffBotThreadRpc = defineRpc({
  name: "bots.handoff",
  input: byId.extend({ agentId: entityId.optional(), runtime: botRuntimeSchema.optional(), archivePrevious: z.boolean().optional(), note: z.string().max(6000).optional() }),
  output: z.object({ bot: botRecordSchema, agentId: entityId, workspaceId: entityId, handoffFile: entityId }),
});
export const createBotThreadRpc = defineRpc({
  name: "bots.thread.create",
  input: byId.extend({ title: z.string().trim().max(120).optional() }),
  output: z.object({ agentId: entityId, workspaceId: entityId, thread: botThreadRefSchema }),
});
export const BOT_MAX_IMAGES = 4;
export const BOT_IMAGE_BYTES = 4 * 1024 * 1024;
export const botImageMime = z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export const botImageSchema = z.object({
  mimeType: botImageMime,
  data: z.string().min(1).max(Math.ceil(BOT_IMAGE_BYTES / 3) * 4).base64().refine(data => {
    const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
    return data.length * 3 / 4 - padding <= BOT_IMAGE_BYTES;
  }),
});
export type BotImage = z.infer<typeof botImageSchema>;

const botMessage = {
  text: z.string().max(100_000),
  images: z.array(botImageSchema).max(BOT_MAX_IMAGES).optional(),
};
const hasMessage = ({ text, images }: { text: string; images?: BotImage[] }) =>
  Boolean(text.trim() || images?.length);

export const botDraftSubmission = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), ...botMessage }).refine(hasMessage),
  z.object({ kind: z.literal("attachment"), images: z.never().optional() }),
]);
export const botChatSubmission = z.object({
  requestId: z.string().regex(/^[A-Za-z0-9-]{12,80}$/),
  ...botMessage,
  checkOnly: z.boolean().optional(),
}).refine(hasMessage);

export const commitBotDraftRpc = defineRpc({
  name: "bots.draft.commit",
  input: byId.extend({
    forkedFromAgentId: entityId.optional(),
    hostId: entityId,
    provider: z.string().trim().min(1).max(256),
    draftId: z.string().regex(/^draft-[A-Za-z0-9-]{12,70}$/),
    model: z.string().trim().min(1).max(256),
    thinkingOptionId: z.string().trim().min(1).max(128).nullable().optional(),
    modeId: botRuntimeSchema.shape.modeId.nullable(),
    options: botRuntimeSchema.shape.options.nullable(),
    checkOnly: z.boolean().optional(),
    submission: botDraftSubmission,
  }),
  output: z.union([
    z.object({ agentId: entityId, status: z.enum(["ready", "sent", "uncertain", "pending"]) }),
    z.object({ status: z.literal("unstarted"), error: z.string() }),
  ]),
});
export const botChatRpc = defineRpc({
  name: "bots.thread.chat",
  input: byId.extend({
    hostId: entityId, agentId: entityId,
    submission: botChatSubmission.optional(),
  }),
  output: z.union([
    z.object({ agentId: entityId, workspaceId: entityId, messageId: entityId.optional(), status: z.enum(["ready", "sent", "uncertain"]) }),
    z.object({ agentId: entityId, workspaceId: entityId, status: z.literal("readonly"), reason: z.string().min(1) }),
    z.object({ agentId: entityId, status: z.literal("unstarted"), error: z.string() }),
    z.object({ agentId: entityId, status: z.literal("ended") }),
  ]),
});
export const selectBotThreadRpc = defineRpc({
  name: "bots.thread.select",
  input: byId.extend({ agentId: entityId }),
  output: z.object({ agentId: entityId, workspaceId: entityId }),
});
export const closeBotThreadRpc = defineRpc({
  name: "bots.thread.close",
  input: byId.extend({ agentId: entityId, archive: z.boolean().optional() }),
  output: z.object({ closed: z.boolean(), activeAgentId: entityId.nullable(), activeWorkspaceId: entityId.nullable() }),
});
export const pinBotThreadRpc = defineRpc({
  name: "bots.thread.pin",
  input: byId.extend({ agentId: entityId, pinned: z.boolean() }),
  output: botThreadRefSchema,
});
export const renameBotThreadRpc = defineRpc({
  name: "bots.thread.rename",
  input: byId.extend({ agentId: entityId, title: z.string().trim().max(120) }),
  output: botThreadRefSchema,
});
export const readBotHandoffRpc = defineRpc({
  name: "bots.read-handoff",
  input: byId.extend({ file: entityId }),
  output: z.object({ content: z.string() }),
});

const botItemId = byId.extend({ itemId: entityId.max(80) });
const botScheduleId = byId.extend({ scheduleId: entityId.max(80) });
export const listBotMemoryRpc = defineRpc({ name: "bots.memory.list", input: byId, output: botMemoryListSchema });
export const watchBotMemorySubscription = defineSubscription({ name: "bots.memory.watch", input: byId, event: botMemoryListSchema });
export const upsertBotMemoryRpc = defineRpc({
  name: "bots.memory.upsert", input: byId.extend({ item: botMemoryEditSchema }), output: botMemoryItemSchema,
});
export const deleteBotMemoryRpc = defineRpc({
  name: "bots.memory.delete", input: botItemId, output: z.object({ deleted: z.boolean() }),
});
export const upsertBotScheduleRpc = defineRpc({
  name: "bots.schedule.upsert", input: byId.extend({ schedule: botScheduleEditSchema }), output: botScheduleSchema,
});
export const deleteBotScheduleRpc = defineRpc({
  name: "bots.schedule.delete", input: botScheduleId, output: z.object({ deleted: z.boolean() }),
});
export const toggleBotScheduleRpc = defineRpc({
  name: "bots.schedule.toggle", input: botScheduleId.extend({ enabled: z.boolean() }), output: botScheduleSchema,
});
export const runBotScheduleRpc = defineRpc({
  name: "bots.schedule.run-now", input: botScheduleId, output: botScheduleSchema,
});

export const UPSTREAM_BOT_LABEL = "paseo-bots.bot";
export const UPSTREAM_ROUTINE_LABEL = "paseo-bots.routine";
export const UPSTREAM_HELPER_LABEL = "paseo-bots.helper";

export function upstreamBotId(session: SessionIdentity) {
  const parsed = botIdSchema.safeParse(session.labels?.[UPSTREAM_BOT_LABEL]);
  return parsed.success ? parsed.data : null;
}

export function isUpstreamRoutine(session: SessionIdentity) {
  return Object.hasOwn(session.labels ?? {}, UPSTREAM_ROUTINE_LABEL);
}

export function isUpstreamHelper(session: SessionIdentity) {
  return Object.hasOwn(session.labels ?? {}, UPSTREAM_HELPER_LABEL);
}

const excludedKeys = [
  UPSTREAM_HELPER_LABEL,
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

export function isOpenBotThread(thread: Pick<BotThreadRef, "endedAt">): boolean {
  return !thread.endedAt;
}

export function getOpenBotThreads(bot: Pick<BotRecord, "threads">): BotThreadRef[] {
  return bot.threads.filter(isOpenBotThread);
}

export function isActiveBotAgent(bot: Pick<BotRecord, "activeAgentId" | "threads">, agentId: string): boolean {
  const thread = bot.threads.find((entry) => entry.agentId === agentId);
  if (thread) return !thread.endedAt;
  return bot.activeAgentId === agentId;
}

export function botBindingIssue(bot: BotRecord, agent: {
  id: string; workspaceId?: string | null; archivedAt?: string | null;
}) {
  const thread = bot.threads.find(entry => entry.agentId === agent.id);
  const workspaceId = thread?.workspaceId ?? (bot.activeAgentId === agent.id ? bot.activeWorkspaceId : null);
  if (thread?.endedAt || (workspaceId && workspaceId !== agent.workspaceId)) return "话题已结束或工作区不匹配";
  if (agent.archivedAt) return "会话已归档";
  return null;
}

export function botTopicRuntime(bot: BotRecord, thread: BotThreadRef | undefined, agent?: {
  provider?: string | null; model?: string | null; currentModeId?: string | null;
  thinkingOptionId?: string | null; options?: unknown;
}): BotRecord["runtime"] {
  const provider = normalizeProviderId(agent?.provider?.trim() || thread?.provider?.trim() || bot.runtime.provider);
  const botProvider = normalizeProviderId(bot.runtime.provider);
  const threadProvider = normalizeProviderId(thread?.provider?.trim() || bot.runtime.provider);
  const liveModel = agent?.model?.trim();
  const threadModel = provider === threadProvider ? thread?.model?.trim() : undefined;
  const botModel = provider === botProvider ? bot.runtime.model : undefined;
  const model = liveModel || threadModel || botModel || "";
  if (agent) {
    const options = botRuntimeSchema.shape.options.safeParse(agent.options).data;
    return {
      provider,
      model,
      modeId: agent.currentModeId?.trim() || undefined,
      thinkingOptionId: agent.thinkingOptionId?.trim() || undefined,
      ...(options ? { options } : {}),
    };
  }
  const sameProvider = provider === botProvider;
  const defaults = sameProvider && model === bot.runtime.model ? bot.runtime : undefined;
  const savedMode = thread?.modeId !== undefined && provider === threadProvider
    ? thread.modeId ?? undefined : sameProvider ? bot.runtime.modeId : undefined;
  const options = botRuntimeSchema.shape.options.safeParse(defaults?.options).data;
  return {
    provider, model, modeId: savedMode,
    thinkingOptionId: defaults?.thinkingOptionId,
    ...(options ? { options } : {}),
  };
}

export function safeBotMode(modes: readonly { id: string; isUnattended?: boolean }[]) {
  return ["default", "ask", "read-only", "readonly", "plan"].find(id =>
    modes.some(mode => mode.id === id) && !modes.some(mode => mode.id === id && mode.isUnattended));
}

export function normalizeProviderId(provider: string): string {
  return provider.trim().split("/")[0]?.trim() ?? "";
}

export function botProviderModel(runtime: BotDraft["runtime"]): string {
  const provider = normalizeProviderId(runtime.provider);
  return runtime.model.startsWith(`${provider}/`)
    ? runtime.model
    : `${provider}/${runtime.model}`;
}

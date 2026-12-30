import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const SCHEDULES_SCREEN_ID = "schedules";
export const SCRIPT_SCHEDULE_SOURCE = "script.timer";

export const SCHEDULE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/;
export const SCRIPT_SCHEDULE_ID_PATTERN = /^script\.[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/;
export const SCHEDULE_CODE_PATTERN = /^[A-Z][A-Z0-9_]*$/;
export const UTC_DATETIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

export function isValidUtcDateTime(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (!UTC_DATETIME_PATTERN.test(value)) return false;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return false;
  return new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19);
}

const nonBlankString = (min: number, max: number) =>
  z.string().min(min).max(max).refine((v) => v.trim().length > 0, "Value must not be blank");

const singleLineSafeString = (min: number, max: number) =>
  nonBlankString(min, max).refine(
    (v) => !CONTROL_CHAR_PATTERN.test(v),
    "Control characters and newlines are not allowed",
  );

const argString = z
  .string()
  .max(1024)
  .refine((v) => !v.includes("\u0000"), "Null byte is not allowed");

const identifierString = z.string().min(1).max(128).regex(SCHEDULE_ID_PATTERN);
const scriptIdentifierString = z.string().min(1).max(128).regex(SCRIPT_SCHEDULE_ID_PATTERN);
const codeString = z.string().min(1).max(64).regex(SCHEDULE_CODE_PATTERN);

export const UtcDateTimeSchema = z
  .string()
  .refine(isValidUtcDateTime, "Must be a valid UTC RFC 3339 date-time ending with Z");

export const ScheduleModeSchema = z.enum(["observed", "declared"]);
export type ScheduleMode = z.infer<typeof ScheduleModeSchema>;

export const SchedulePlanSchema = z.enum(["active", "paused", "ended", "disabled", "unknown"]);
export type SchedulePlan = z.infer<typeof SchedulePlanSchema>;

export const ScheduleTriggerTypeSchema = z.enum(["cron", "interval", "once", "event", "manual"]);
export type ScheduleTriggerType = z.infer<typeof ScheduleTriggerTypeSchema>;

export const ScheduleAccessSchema = z.enum(["read", "draft", "write"]);
export type ScheduleAccess = z.infer<typeof ScheduleAccessSchema>;

export const ScheduleOverlapSchema = z.enum(["skip", "queue", "parallel"]);
export type ScheduleOverlap = z.infer<typeof ScheduleOverlapSchema>;

export const ScheduleMisfireSchema = z.enum(["skip", "latest", "review"]);
export type ScheduleMisfire = z.infer<typeof ScheduleMisfireSchema>;

export const ScheduleNotifySchema = z.enum(["changes", "summary", "silent"]);
export type ScheduleNotify = z.infer<typeof ScheduleNotifySchema>;

export const ScheduleDedupeBySchema = z.enum(["slot", "event_id", "business_key", "run_id"]);
export type ScheduleDedupeBy = z.infer<typeof ScheduleDedupeBySchema>;

export const ScheduleRunOriginSchema = z.enum(["scheduled", "manual", "event", "backfill", "unknown"]);
export type ScheduleRunOrigin = z.infer<typeof ScheduleRunOriginSchema>;

export const ScheduleRunStateSchema = z.enum([
  "queued",
  "running",
  "waiting",
  "retrying",
  "succeeded",
  "failed",
  "timeout",
  "skipped",
  "canceled",
  "unknown",
]);
export type ScheduleRunState = z.infer<typeof ScheduleRunStateSchema>;

export const ScheduleHealthSchema = z.enum(["ok", "warning", "critical", "unknown", "na"]);
export type ScheduleHealth = z.infer<typeof ScheduleHealthSchema>;

export const ScheduleTriggerSchema = z.strictObject({
  type: ScheduleTriggerTypeSchema,
  value: nonBlankString(1, 180),
  tz: nonBlankString(1, 64),
});
export type ScheduleTrigger = z.infer<typeof ScheduleTriggerSchema>;

export const SchedulePolicySchema = z
  .strictObject({
    access: ScheduleAccessSchema,
    timeout_s: z.number().int().min(1).max(31536000),
    grace_s: z.number().int().min(0).max(31536000),
    max_attempts: z.number().int().min(1).max(99),
    overlap: ScheduleOverlapSchema,
    misfire: ScheduleMisfireSchema,
    notify: ScheduleNotifySchema,
    cooldown_s: z.number().int().min(0).max(31536000),
    dedupe_by: ScheduleDedupeBySchema,
  })
  .superRefine((policy, ctx) => {
    if (policy.access !== "write") return;
    if (policy.dedupe_by !== "business_key") {
      ctx.addIssue({
        code: "custom",
        path: ["dedupe_by"],
        message: "Write access requires dedupe_by to be business_key",
      });
    }
    if (policy.max_attempts !== 1) {
      ctx.addIssue({
        code: "custom",
        path: ["max_attempts"],
        message: "Write access requires max_attempts to be 1",
      });
    }
    if (policy.misfire !== "review") {
      ctx.addIssue({
        code: "custom",
        path: ["misfire"],
        message: "Write access requires misfire to be review",
      });
    }
    if (policy.overlap === "parallel") {
      ctx.addIssue({
        code: "custom",
        path: ["overlap"],
        message: "Write access forbids parallel overlap",
      });
    }
  });
export type SchedulePolicy = z.infer<typeof SchedulePolicySchema>;

export const ScheduleStepSchema = z.strictObject({
  id: identifierString,
  title: nonBlankString(1, 80),
  needs: z
    .array(identifierString)
    .max(64)
    .refine((items) => new Set(items).size === items.length, "Step dependencies must be unique"),
});
export type ScheduleStep = z.infer<typeof ScheduleStepSchema>;

export const ScheduleStepRunSchema = z.strictObject({
  id: identifierString,
  state: ScheduleRunStateSchema,
  code: codeString.optional(),
  attempt: z.number().int().min(1).max(99).optional(),
  started_at: UtcDateTimeSchema.nullable().optional(),
  ended_at: UtcDateTimeSchema.nullable().optional(),
});
export type ScheduleStepRun = z.infer<typeof ScheduleStepRunSchema>;

export const ScheduleRunSchema = z.strictObject({
  id: identifierString,
  attempt: z.number().int().min(1).max(99),
  origin: ScheduleRunOriginSchema,
  scheduled_at: UtcDateTimeSchema,
  started_at: UtcDateTimeSchema.nullable(),
  ended_at: UtcDateTimeSchema.nullable(),
  state: ScheduleRunStateSchema,
  health: ScheduleHealthSchema,
  code: codeString.optional(),
  evidence_ref: identifierString.optional(),
  steps: z.array(ScheduleStepRunSchema).max(64).optional(),
});
export type ScheduleRun = z.infer<typeof ScheduleRunSchema>;

export const ScheduleTaskSchema = z
  .strictObject({
    id: identifierString,
    title: nonBlankString(1, 120),
    mode: ScheduleModeSchema,
    owner: nonBlankString(1, 64).nullable(),
    source: identifierString,
    native_id: identifierString,
    revision: z.number().int().min(1).max(999999).optional(),
    plan: SchedulePlanSchema,
    trigger: ScheduleTriggerSchema,
    next_at: UtcDateTimeSchema.nullable(),
    policy: SchedulePolicySchema.optional(),
    steps: z.array(ScheduleStepSchema).max(64).optional(),
    runs: z.array(ScheduleRunSchema).max(2000),
  })
  .superRefine((task, ctx) => {
    if (task.mode !== "declared") return;
    if (task.owner === null) {
      ctx.addIssue({
        code: "custom",
        path: ["owner"],
        message: "Declared task requires non-null owner",
      });
    }
    if (task.revision === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["revision"],
        message: "Declared task requires revision",
      });
    }
    if (task.policy === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["policy"],
        message: "Declared task requires policy",
      });
    }
  });
export type ScheduleTask = z.infer<typeof ScheduleTaskSchema>;

export const ScheduleSnapshotV1Schema = z.strictObject({
  version: z.literal(1),
  as_of: UtcDateTimeSchema,
  tasks: z.array(ScheduleTaskSchema).min(1).max(500),
});
export type ScheduleSnapshotV1 = z.infer<typeof ScheduleSnapshotV1Schema>;

export const ScheduleFeedDatasetKindSchema = z.enum(["live", "stale"]);
export type ScheduleFeedDatasetKind = z.infer<typeof ScheduleFeedDatasetKindSchema>;

export const ScriptOutputModeSchema = z.enum(["auto", "json", "exit-code"]);
export type ScriptOutputMode = z.infer<typeof ScriptOutputModeSchema>;

export const ScriptEscalationKindSchema = z.enum(["none", "bot"]);
export type ScriptEscalationKind = z.infer<typeof ScriptEscalationKindSchema>;

export const ScriptEscalationSessionModeSchema = z.enum([
  "reuse_active",
  "reuse_active_thread",
  "dedicated_thread",
  "new_thread_per_incident",
]);
export type ScriptEscalationSessionMode = z.infer<typeof ScriptEscalationSessionModeSchema>;

export const ScriptEscalationEventKindSchema = z.enum(["opened", "escalated", "recovered"]);
export type ScriptEscalationEventKind = z.infer<typeof ScriptEscalationEventKindSchema>;

export const ScriptEscalationStatusSchema = z.enum([
  "sent",
  "queued",
  "notified_only",
  "skipped_no_agent",
  "suppressed",
  "failed",
]);
export type ScriptEscalationStatus = z.infer<typeof ScriptEscalationStatusSchema>;

export const ScriptEscalationSeveritySchema = z.enum(["warning", "critical", "failed"]);
export type ScriptEscalationSeverity = z.infer<typeof ScriptEscalationSeveritySchema>;

export const ScriptSchedulePlanSchema = z.enum(["active", "paused"]);
export type ScriptSchedulePlan = z.infer<typeof ScriptSchedulePlanSchema>;

export const ScriptScheduleOverlapSchema = z.enum(["skip", "queue"]);
export type ScriptScheduleOverlap = z.infer<typeof ScriptScheduleOverlapSchema>;

export const ScriptSchedulePolicySchema = z
  .strictObject({
    access: ScheduleAccessSchema,
    timeout_s: z.number().int().min(1).max(86400),
    grace_s: z.number().int().min(0).max(31536000),
    max_attempts: z.literal(1),
    overlap: ScriptScheduleOverlapSchema,
    misfire: ScheduleMisfireSchema,
    notify: ScheduleNotifySchema,
    cooldown_s: z.number().int().min(0).max(31536000),
    dedupe_by: ScheduleDedupeBySchema,
  })
  .superRefine((policy, ctx) => {
    if (policy.access !== "write") return;
    if (policy.dedupe_by !== "business_key") {
      ctx.addIssue({
        code: "custom",
        path: ["dedupe_by"],
        message: "Write access requires dedupe_by to be business_key",
      });
    }
    if (policy.misfire !== "review") {
      ctx.addIssue({
        code: "custom",
        path: ["misfire"],
        message: "Write access requires misfire to be review",
      });
    }
  });
export type ScriptSchedulePolicy = z.infer<typeof ScriptSchedulePolicySchema>;

export const ScriptEscalationConfigSchema = z
  .strictObject({
    kind: ScriptEscalationKindSchema,
    botId: nonBlankString(1, 128).optional(),
    sessionMode: ScriptEscalationSessionModeSchema.optional(),
    triagePrompt: z.string().max(1000).optional(),
    notifyDesktop: z.boolean(),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.kind === "bot" && (!cfg.botId || cfg.botId.trim().length === 0)) {
      ctx.addIssue({
        code: "custom",
        path: ["botId"],
        message: "Bot escalation requires a non-empty botId",
      });
    }
  });
export type ScriptEscalationConfig = z.infer<typeof ScriptEscalationConfigSchema>;

export const ScriptScheduleTriggerSchema = z.strictObject({
  type: z.enum(["cron", "interval"]),
  value: nonBlankString(1, 180),
  tz: nonBlankString(1, 64),
});
export type ScriptScheduleTrigger = z.infer<typeof ScriptScheduleTriggerSchema>;

export const ScriptScheduleConfigSchema = z.strictObject({
  id: scriptIdentifierString,
  title: nonBlankString(1, 120),
  owner: nonBlankString(1, 64),
  revision: z.number().int().min(1).max(999999),
  plan: ScriptSchedulePlanSchema,
  trigger: ScriptScheduleTriggerSchema,
  command: singleLineSafeString(1, 256),
  args: z.array(argString).max(64),
  cwd: singleLineSafeString(1, 512),
  outputMode: ScriptOutputModeSchema,
  policy: ScriptSchedulePolicySchema,
  recoveryThreshold: z.number().int().min(1).max(10),
  escalation: ScriptEscalationConfigSchema,
  createdAt: UtcDateTimeSchema,
  updatedAt: UtcDateTimeSchema,
});
export type ScriptScheduleConfig = z.infer<typeof ScriptScheduleConfigSchema>;

export const ScriptScheduleUpsertInputSchema = z.strictObject({
  id: scriptIdentifierString.optional(),
  title: nonBlankString(1, 120),
  owner: nonBlankString(1, 64),
  plan: ScriptSchedulePlanSchema,
  trigger: ScriptScheduleTriggerSchema,
  command: singleLineSafeString(1, 256),
  args: z.array(argString).max(64),
  cwd: singleLineSafeString(1, 512),
  outputMode: ScriptOutputModeSchema,
  policy: ScriptSchedulePolicySchema,
  recoveryThreshold: z.number().int().min(1).max(10),
  escalation: ScriptEscalationConfigSchema,
});
export type ScriptScheduleUpsertInput = z.infer<typeof ScriptScheduleUpsertInputSchema>;

export const ScriptRunMetaSchema = z.strictObject({
  exitCode: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative(),
  summary: z.string().max(240).optional(),
  suppressEscalation: z.boolean().optional(),
  escalationKind: ScriptEscalationEventKindSchema.optional(),
  escalatedAgentId: nonBlankString(1, 128).optional(),
  escalatedBotId: nonBlankString(1, 128).optional(),
  escalatedAt: UtcDateTimeSchema.optional(),
  escalationStatus: ScriptEscalationStatusSchema.optional(),
});
export type ScriptRunMeta = z.infer<typeof ScriptRunMetaSchema>;

export const ScriptPendingDeliverySchema = z.strictObject({
  eventKind: ScriptEscalationEventKindSchema,
  severity: ScriptEscalationSeveritySchema.nullable(),
  anomalyCode: nonBlankString(1, 64).nullable(),
  failedAttempts: z.number().int().nonnegative(),
  lastAttemptAt: UtcDateTimeSchema.nullable(),
  runKey: z.string().min(1).max(200).optional(),
  messageId: z.string().min(1).max(128).optional(),
  desktopNotified: z.boolean().optional(),
  targetBotId: nonBlankString(1, 128).optional(),
  sessionMode: ScriptEscalationSessionModeSchema.optional(),
});
export type ScriptPendingDelivery = z.infer<typeof ScriptPendingDeliverySchema>;

export const ScriptEscalationTrackerStateSchema = z.strictObject({
  activeIncidentCode: nonBlankString(1, 64).nullable(),
  activeSeverity: ScriptEscalationSeveritySchema.nullable(),
  consecutiveOkCount: z.number().int().nonnegative(),
  lastAlertAt: UtcDateTimeSchema.nullable(),
  lastEscalatedAgentId: nonBlankString(1, 128).nullable(),
  lastEscalatedBotId: nonBlankString(1, 128).nullable(),
  dedicatedAgentId: nonBlankString(1, 128).nullable().optional(),
  incidentAgentId: nonBlankString(1, 128).nullable().optional(),
  pendingDelivery: ScriptPendingDeliverySchema.nullable().optional(),
});
export type ScriptEscalationTrackerState = z.infer<typeof ScriptEscalationTrackerStateSchema>;

export const ScriptTaskMetaSchema = z.strictObject({
  config: ScriptScheduleConfigSchema,
  runMetaByKey: z.record(z.string(), ScriptRunMetaSchema),
  escalationState: ScriptEscalationTrackerStateSchema,
});
export type ScriptTaskMeta = z.infer<typeof ScriptTaskMetaSchema>;

export const ScheduleFeedPayloadSchema = z.strictObject({
  seq: z.number().int().nonnegative(),
  instanceId: z.string().min(1).optional(),
  datasetKind: ScheduleFeedDatasetKindSchema,
  asOf: UtcDateTimeSchema,
  lastTrustedAsOf: UtcDateTimeSchema.nullable(),
  sourceDirLabel: nonBlankString(1, 200),
  error: z.string().max(1000).optional(),
  scriptError: z.string().max(1000).optional(),
  mergedTruncatedCount: z.number().int().nonnegative().optional(),
  tasks: z.array(ScheduleTaskSchema).max(500),
  planFirstObserved: z.record(z.string(), UtcDateTimeSchema).optional(),
  skippedFiles: z.number().int().nonnegative().optional(),
  manualAnnotationKeys: z.array(nonBlankString(1, 300)).max(2000).optional(),
  scriptTasks: z.record(z.string(), ScriptTaskMetaSchema).optional(),
});
export type ScheduleFeedPayload = z.infer<typeof ScheduleFeedPayloadSchema>;

export const readSchedules = defineRpc({
  name: "schedules.read",
  input: z.object({
    resetBaseline: z.boolean().optional(),
  }),
  output: ScheduleFeedPayloadSchema,
});

export const watchSchedules = defineSubscription({
  name: "schedules.watch",
  input: z.object({
    generation: z.number().int().nonnegative().optional(),
  }),
  event: ScheduleFeedPayloadSchema,
});

export const upsertScriptSchedule = defineRpc({
  name: "schedules.script.upsert",
  input: ScriptScheduleUpsertInputSchema,
  output: z.strictObject({
    ok: z.literal(true),
    config: ScriptScheduleConfigSchema,
    feed: ScheduleFeedPayloadSchema,
  }),
});

export const toggleScriptSchedule = defineRpc({
  name: "schedules.script.toggle",
  input: z.strictObject({
    id: scriptIdentifierString,
    plan: ScriptSchedulePlanSchema,
  }),
  output: z.strictObject({
    ok: z.literal(true),
    config: ScriptScheduleConfigSchema,
    feed: ScheduleFeedPayloadSchema,
  }),
});

export const deleteScriptSchedule = defineRpc({
  name: "schedules.script.delete",
  input: z.strictObject({
    id: scriptIdentifierString,
  }),
  output: z.strictObject({
    ok: z.literal(true),
    deletedId: scriptIdentifierString,
    feed: ScheduleFeedPayloadSchema,
  }),
});

export const runScriptScheduleNow = defineRpc({
  name: "schedules.script.run-now",
  input: z.strictObject({
    id: scriptIdentifierString,
    suppressEscalation: z.boolean().optional(),
  }),
  output: z.strictObject({
    ok: z.literal(true),
    run: ScheduleRunSchema,
    meta: ScriptRunMetaSchema,
    feed: ScheduleFeedPayloadSchema,
  }),
});

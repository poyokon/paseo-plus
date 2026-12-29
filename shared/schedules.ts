import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const SCHEDULES_SCREEN_ID = "schedules";

export const SCHEDULE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/;
export const SCHEDULE_CODE_PATTERN = /^[A-Z][A-Z0-9_]*$/;
export const UTC_DATETIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

export function isValidUtcDateTime(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (!UTC_DATETIME_PATTERN.test(value)) return false;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return false;
  return new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19);
}

const nonBlankString = (min: number, max: number) =>
  z.string().min(min).max(max).refine((v) => v.trim().length > 0, "Value must not be blank");

const identifierString = z.string().min(1).max(128).regex(SCHEDULE_ID_PATTERN);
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

export const ScheduleFeedPayloadSchema = z.strictObject({
  seq: z.number().int().nonnegative(),
  instanceId: z.string().min(1).optional(),
  datasetKind: ScheduleFeedDatasetKindSchema,
  asOf: UtcDateTimeSchema,
  lastTrustedAsOf: UtcDateTimeSchema.nullable(),
  sourceDirLabel: nonBlankString(1, 200),
  error: z.string().max(1000).optional(),
  tasks: z.array(ScheduleTaskSchema).max(500),
  planFirstObserved: z.record(z.string(), UtcDateTimeSchema).optional(),
  skippedFiles: z.number().int().nonnegative().optional(),
  manualAnnotationKeys: z.array(nonBlankString(1, 300)).max(2000).optional(),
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

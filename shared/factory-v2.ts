import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const FACTORY_V2_SCREEN_ID = "software-factory-hub";
export const FACTORY_V2_PANEL_ID = "software-factory";
export const FACTORY_V2_SETTINGS_ID = "software-factory";
export const FACTORY_V2_PROVIDER_ID = "software-factory";
export const FACTORY_V2_TIMELINE_KIND = "software-factory-run";
export const FACTORY_V2_TIMELINE_VERSION = 1;
export const FACTORY_V2_RUN_LABEL = "paseo-plus.factory-v2-run";
export const FACTORY_V2_SLOT_LABEL = "paseo-plus.factory-v2-slot";

export const FACTORY_V2_MAX_REWORK = 2;

export const FACTORY_V2_SLOTS = ["planner", "builder", "reviewer"] as const;
export const FactoryV2SlotSchema = z.enum(FACTORY_V2_SLOTS);
export type FactoryV2Slot = z.infer<typeof FactoryV2SlotSchema>;
export const FACTORY_V2_SLOT_LABELS: Record<FactoryV2Slot, string> = {
  planner: "规划",
  builder: "编码",
  reviewer: "独立复核",
};

export const FACTORY_V2_PHASES = ["prepare", "build", "review", "done", "canceled"] as const;
export const FactoryV2PhaseSchema = z.enum(FACTORY_V2_PHASES);
export type FactoryV2Phase = z.infer<typeof FactoryV2PhaseSchema>;
export const FACTORY_V2_PHASE_LABELS: Record<FactoryV2Phase, string> = {
  prepare: "立项规划",
  build: "开发自证",
  review: "验收交付",
  done: "已完成",
  canceled: "已放弃",
};

export const FACTORY_V2_STATUSES = [
  "running",
  "needs_input",
  "ready",
  "interrupted",
  "failed",
  "done",
  "canceled",
] as const;
export const FactoryV2StatusSchema = z.enum(FACTORY_V2_STATUSES);
export type FactoryV2Status = z.infer<typeof FactoryV2StatusSchema>;
export const FACTORY_V2_STATUS_LABELS: Record<FactoryV2Status, string> = {
  running: "执行中",
  needs_input: "待确认方案",
  ready: "待验收交付",
  interrupted: "已中断",
  failed: "执行失败",
  done: "已完成",
  canceled: "已放弃",
};

export const FACTORY_V2_EXECUTION_KINDS = ["git-code", "ops-local"] as const;
export const FactoryV2ExecutionKindSchema = z.enum(FACTORY_V2_EXECUTION_KINDS);
export type FactoryV2ExecutionKind = z.infer<typeof FactoryV2ExecutionKindSchema>;
export const FACTORY_V2_EXECUTION_KIND_LABELS: Record<FactoryV2ExecutionKind, string> = {
  "git-code": "代码改动",
  "ops-local": "运维/调研",
};

export const FACTORY_V2_DELIVERY_MODES = ["merge-local", "push-pr", "keep-branch", "complete-report"] as const;
export const FactoryV2DeliveryModeSchema = z.enum(FACTORY_V2_DELIVERY_MODES);
export type FactoryV2DeliveryMode = z.infer<typeof FactoryV2DeliveryModeSchema>;
export const FACTORY_V2_DELIVERY_MODE_LABELS: Record<FactoryV2DeliveryMode, string> = {
  "merge-local": "合并到本地分支",
  "push-pr": "推送分支并创建 PR",
  "keep-branch": "仅保留分支",
  "complete-report": "完成并归档报告",
};

export const FACTORY_V2_CONTROL_ACTIONS = ["pause", "resume", "retry"] as const;
export const FactoryV2ControlActionSchema = z.enum(FACTORY_V2_CONTROL_ACTIONS);
export type FactoryV2ControlAction = z.infer<typeof FactoryV2ControlActionSchema>;

export const FactoryV2CheckKindSchema = z.enum(["check", "test", "build", "preview"]);
export type FactoryV2CheckKind = z.infer<typeof FactoryV2CheckKindSchema>;

export const FactoryV2ExecutionSourceSchema = z.enum(["local-host", "remote-docker"]);
export type FactoryV2ExecutionSource = z.infer<typeof FactoryV2ExecutionSourceSchema>;

export const FactoryV2PreviewStatusSchema = z.enum(["ready", "unavailable", "failed"]);
export type FactoryV2PreviewStatus = z.infer<typeof FactoryV2PreviewStatusSchema>;

export const FactoryV2ReviewVerdictSchema = z.enum(["approved", "rework"]);
export type FactoryV2ReviewVerdict = z.infer<typeof FactoryV2ReviewVerdictSchema>;

export const FactoryV2EventActorSchema = z.enum([...FACTORY_V2_SLOTS, "host", "user"]);
export type FactoryV2EventActor = z.infer<typeof FactoryV2EventActorSchema>;

const nullableString = z.string().nullable();
const strings = z.array(z.string());
const nonNegativeInt = z.number().int().nonnegative();

export const FactoryV2ProfileInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  provider: z.string(),
  model: z.string(),
  modeId: nullableString,
  thinkingOptionId: nullableString,
  notes: nullableString,
});
export type FactoryV2ProfileInfo = z.infer<typeof FactoryV2ProfileInfoSchema>;

export const FACTORY_V2_PR_PLATFORMS = ["github", "gitea"] as const;
export const FactoryV2PrPlatformSchema = z.enum(FACTORY_V2_PR_PLATFORMS);
export type FactoryV2PrPlatform = z.infer<typeof FactoryV2PrPlatformSchema>;

export const FACTORY_V2_PR_MERGE_METHODS = ["squash", "rebase", "merge"] as const;
export const FactoryV2PrMergeMethodSchema = z.enum(FACTORY_V2_PR_MERGE_METHODS);
export type FactoryV2PrMergeMethod = z.infer<typeof FactoryV2PrMergeMethodSchema>;
export const FACTORY_V2_PR_MERGE_METHOD_LABELS: Record<FactoryV2PrMergeMethod, string> = {
  squash: "Squash 压缩合并",
  rebase: "Rebase 变基合并",
  merge: "Merge 合并提交",
};

export const FACTORY_V2_DOCKER_ROLES = ["preview", "staging"] as const;
export const FactoryV2DockerRoleSchema = z.enum(FACTORY_V2_DOCKER_ROLES);
export type FactoryV2DockerRole = z.infer<typeof FactoryV2DockerRoleSchema>;
export const FACTORY_V2_DOCKER_ROLE_LABELS: Record<FactoryV2DockerRole, string> = {
  preview: "Preview（实时预览）",
  staging: "Staging（稳定测试）",
};

export const FACTORY_V2_DOCKER_MODES = ["local", "ssh"] as const;
export const FactoryV2DockerModeSchema = z.enum(FACTORY_V2_DOCKER_MODES);
export type FactoryV2DockerMode = z.infer<typeof FactoryV2DockerModeSchema>;
export const FACTORY_V2_DOCKER_MODE_LABELS: Record<FactoryV2DockerMode, string> = {
  local: "本机 Docker",
  ssh: "SSH 远端 Docker",
};

export const FactoryV2DockerEnvSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1).max(60),
  role: FactoryV2DockerRoleSchema.default("preview"),
  mode: FactoryV2DockerModeSchema.default("ssh"),
  sshHost: z.string().trim().max(200).default(""),
  baseDir: z.string().trim().max(300).default("/var/tmp/paseo-factory-runs"),
  previewDomain: z.string().trim().max(200).default(""),
  composeFile: z.string().trim().max(200).default(""),
  networkName: z.string().trim().max(120).default(""),
  notes: z.string().trim().max(400).default(""),
  ttlMinutes: z.number().int().min(10).max(1440).default(120),
});
export type FactoryV2DockerEnv = z.infer<typeof FactoryV2DockerEnvSchema>;

export const FactoryV2DockerProbeResultSchema = z.object({
  ok: z.boolean(),
  envId: nullableString.default(null),
  mode: FactoryV2DockerModeSchema,
  target: z.string(),
  dockerVersion: nullableString.default(null),
  composeVersion: nullableString.default(null),
  durationMs: nonNegativeInt,
  message: z.string(),
  warnings: z.array(z.string()).default([]),
  checkedAt: z.string(),
});
export type FactoryV2DockerProbeResult = z.infer<typeof FactoryV2DockerProbeResultSchema>;

export const FactoryV2SettingsSchema = z.object({
  slotProfileIds: z.partialRecord(FactoryV2SlotSchema, nullableString).default({}),
  autoOpenPanel: z.boolean().default(true),
  autoMergePr: z.boolean().default(true),
  prMergeMethod: FactoryV2PrMergeMethodSchema.default("squash"),
  deleteRemoteBranchOnMerge: z.boolean().default(true),
  cleanupWorktreeOnFinish: z.boolean().default(true),
  releasePreviewOnFinish: z.boolean().default(true),
  dockerEnvironments: z.array(FactoryV2DockerEnvSchema).default([]),
});
export type FactoryV2Settings = z.infer<typeof FactoryV2SettingsSchema>;
export const DEFAULT_FACTORY_V2_SETTINGS: FactoryV2Settings = FactoryV2SettingsSchema.parse({});

export function resolveDockerEnvByRoleV2(
  settings: Pick<FactoryV2Settings, "dockerEnvironments">,
  role: FactoryV2DockerRole,
  explicitEnvId?: string | null,
): FactoryV2DockerEnv | null {
  const envs = (settings.dockerEnvironments ?? []).filter((item) => item.role === role);
  if (envs.length === 0) return null;
  if (explicitEnvId === "") return null;
  if (explicitEnvId) {
    return envs.find((item) => item.id === explicitEnvId) ?? null;
  }
  return envs[0] ?? null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOptionalProfileId(value: unknown): string | null | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (value === null) return null;
  return undefined;
}

export function migrateFactoryV2Settings(values: unknown, fromVersion: number): FactoryV2Settings {
  if (!isRecord(values)) return DEFAULT_FACTORY_V2_SETTINGS;
  if (fromVersion >= 5) {
    const parsed = FactoryV2SettingsSchema.safeParse(values);
    if (parsed.success) return parsed.data;
  }

  const slotProfileIds: Partial<Record<FactoryV2Slot, string | null>> = {};
  if (isRecord(values.slotProfileIds)) {
    for (const slot of FACTORY_V2_SLOTS) {
      const id = readOptionalProfileId(values.slotProfileIds[slot]);
      if (id !== undefined) slotProfileIds[slot] = id;
    }
  }

  const dockerEnvironments: FactoryV2DockerEnv[] = [];
  if (Array.isArray(values.dockerEnvironments)) {
    for (const item of values.dockerEnvironments) {
      const parsed = FactoryV2DockerEnvSchema.safeParse(item);
      if (parsed.success) dockerEnvironments.push(parsed.data);
    }
  }

  const mergeMethod = FactoryV2PrMergeMethodSchema.safeParse(values.prMergeMethod);

  return FactoryV2SettingsSchema.parse({
    slotProfileIds,
    autoOpenPanel: typeof values.autoOpenPanel === "boolean" ? values.autoOpenPanel : undefined,
    autoMergePr: typeof values.autoMergePr === "boolean" ? values.autoMergePr : undefined,
    prMergeMethod: mergeMethod.success ? mergeMethod.data : undefined,
    deleteRemoteBranchOnMerge:
      typeof values.deleteRemoteBranchOnMerge === "boolean" ? values.deleteRemoteBranchOnMerge : undefined,
    cleanupWorktreeOnFinish: typeof values.cleanupWorktreeOnFinish === "boolean"
      ? values.cleanupWorktreeOnFinish
      : undefined,
    releasePreviewOnFinish:
      typeof values.releasePreviewOnFinish === "boolean" ? values.releasePreviewOnFinish : undefined,
    dockerEnvironments,
  });
}

export const factoryV2Settings = defineSettings({
  id: FACTORY_V2_SETTINGS_ID,
  scope: "host",
  version: 5,
  schema: FactoryV2SettingsSchema,
  migrate: migrateFactoryV2Settings,
});

export const FACTORY_V2_RISK_LEVELS = ["low", "medium", "high"] as const;
export const FactoryV2RiskLevelSchema = z.enum(FACTORY_V2_RISK_LEVELS);
export type FactoryV2RiskLevel = z.infer<typeof FactoryV2RiskLevelSchema>;
export const FACTORY_V2_RISK_LEVEL_LABELS: Record<FactoryV2RiskLevel, string> = {
  low: "低风险",
  medium: "中风险",
  high: "高风险",
};

export const FactoryV2QuestionSchema = z.object({
  id: z.string().min(1),
  prompt: z.string().min(1),
  options: z.array(z.string().min(1)).default([]),
  recommended: z.string().optional(),
  tradeoff: z.string().optional(),
});
export type FactoryV2Question = z.infer<typeof FactoryV2QuestionSchema>;

export const FactoryV2PlanSchema = z.object({
  summary: z.string().min(1),
  executionKind: FactoryV2ExecutionKindSchema.optional(),
  impact: z.string().optional(),
  riskLevel: FactoryV2RiskLevelSchema.optional(),
  steps: z.array(z.string().min(1)).min(1).max(8),
  acceptance: z.array(z.string().min(1)).min(1).max(8),
  commands: z.array(z.string().min(1)).max(6).default([]),
  affectedAreas: z.array(z.string().min(1)).max(12).default([]),
  questions: z.array(FactoryV2QuestionSchema).max(3).default([]),
});
export type FactoryV2Plan = z.infer<typeof FactoryV2PlanSchema>;

export const FactoryV2CheckRunSchema = z.object({
  id: z.string().min(1),
  command: z.string().min(1),
  kind: FactoryV2CheckKindSchema,
  exitCode: z.number().int(),
  passed: nonNegativeInt.optional(),
  failed: nonNegativeInt.optional(),
  skipped: nonNegativeInt.optional(),
  durationMs: nonNegativeInt,
  summary: z.string(),
  logUrl: nullableString,
  at: z.string(),
  source: FactoryV2ExecutionSourceSchema,
});
export type FactoryV2CheckRun = z.infer<typeof FactoryV2CheckRunSchema>;

export const FactoryV2PreviewSchema = z.object({
  status: FactoryV2PreviewStatusSchema,
  source: FactoryV2ExecutionSourceSchema,
  url: nullableString,
  note: nullableString,
  updatedAt: z.string(),
});
export type FactoryV2Preview = z.infer<typeof FactoryV2PreviewSchema>;

export const FactoryV2BuildReportSchema = z.object({
  summary: z.string().min(1),
  changedFiles: strings,
  commitSha: nullableString,
  at: z.string(),
});
export type FactoryV2BuildReport = z.infer<typeof FactoryV2BuildReportSchema>;

export const FactoryV2ReviewReportSchema = z.object({
  verdict: FactoryV2ReviewVerdictSchema,
  summary: z.string().min(1),
  blockers: strings,
  advisories: strings,
  unverified: strings,
  commitSha: nullableString,
  at: z.string(),
}).superRefine((value, ctx) => {
  if (value.verdict === "rework" && value.blockers.length === 0) {
    ctx.addIssue({
      code: "custom",
      path: ["blockers"],
      message: "verdict 为 rework 时必须至少包含一条 P0/P1 阻断项（blockers）",
    });
  }
  if (value.verdict === "approved" && value.blockers.length > 0) {
    ctx.addIssue({
      code: "custom",
      path: ["blockers"],
      message: "verdict 为 approved 时 blockers 必须为空，非阻断建议请放入 advisories",
    });
  }
});
export type FactoryV2ReviewReport = z.infer<typeof FactoryV2ReviewReportSchema>;

export const FactoryV2DeliverySchema = z.object({
  mode: FactoryV2DeliveryModeSchema,
  targetBranch: nullableString,
  prUrl: nullableString,
  prPlatform: FactoryV2PrPlatformSchema.nullable().optional(),
  prNumber: z.number().int().positive().nullable().optional(),
  commitSha: nullableString,
  merged: z.boolean().optional(),
  remoteBranchDeleted: z.boolean().optional(),
  worktreeCleaned: z.boolean(),
  workspaceArchived: z.boolean().optional(),
  previewReleased: z.boolean().optional(),
  summary: z.string(),
  at: z.string(),
});
export type FactoryV2Delivery = z.infer<typeof FactoryV2DeliverySchema>;

export const FactoryV2EventSchema = z.object({
  id: z.string().min(1),
  at: z.string(),
  phase: FactoryV2PhaseSchema,
  slot: FactoryV2EventActorSchema,
  kind: z.string().min(1),
  detail: z.string(),
});
export type FactoryV2Event = z.infer<typeof FactoryV2EventSchema>;

export const FactoryV2DiffFileSchema = z.object({
  path: z.string(),
  status: z.string(),
  insertions: nonNegativeInt,
  deletions: nonNegativeInt,
});
export type FactoryV2DiffFile = z.infer<typeof FactoryV2DiffFileSchema>;

export const FactoryV2DiffStatsSchema = z.object({
  fileCount: nonNegativeInt,
  insertions: nonNegativeInt,
  deletions: nonNegativeInt,
  files: z.array(FactoryV2DiffFileSchema).default([]),
});
export type FactoryV2DiffStats = z.infer<typeof FactoryV2DiffStatsSchema>;

export const FactoryRunV2Schema = z.object({
  id: z.string().min(1),
  revision: nonNegativeInt.default(0),
  projectId: z.string().min(1),
  projectName: z.string(),
  workspaceId: z.string().min(1),
  workspaceName: z.string(),
  cwd: z.string().min(1),
  executionKind: FactoryV2ExecutionKindSchema.default("git-code"),
  worktreeIsolated: z.boolean().default(true),
  autopilot: z.boolean().default(false),
  autoMergePr: z.boolean().default(true),
  previewEnvId: nullableString.default(null),
  previewEnvName: nullableString.default(null),
  stagingEnvId: nullableString.default(null),
  stagingEnvName: nullableString.default(null),
  prUrl: nullableString.default(null),
  prNumber: z.number().int().positive().nullable().default(null),
  prPlatform: FactoryV2PrPlatformSchema.nullable().default(null),
  branch: nullableString.default(null),
  baseSha: nullableString.default(null),
  title: z.string(),
  requirement: z.string(),
  phase: FactoryV2PhaseSchema,
  status: FactoryV2StatusSchema,
  plan: FactoryV2PlanSchema.nullable().default(null),
  planAnswers: z.record(z.string(), z.string()).default({}),
  planNote: nullableString.default(null),
  confirmedConstraints: strings.default([]),
  build: FactoryV2BuildReportSchema.nullable().default(null),
  diffStats: FactoryV2DiffStatsSchema.nullable().default(null),
  checkRuns: z.array(FactoryV2CheckRunSchema).default([]),
  preview: FactoryV2PreviewSchema.nullable().default(null),
  stagingDeployment: FactoryV2PreviewSchema.nullable().default(null),
  review: FactoryV2ReviewReportSchema.nullable().default(null),
  reworkRound: nonNegativeInt.default(0),
  maxRework: z.number().int().min(0).max(5).default(FACTORY_V2_MAX_REWORK),
  activeSlot: FactoryV2SlotSchema.nullable().default(null),
  activeAgentId: nullableString.default(null),
  leadAgentId: nullableString.default(null),
  lastError: nullableString.default(null),
  delivery: FactoryV2DeliverySchema.nullable().default(null),
  events: z.array(FactoryV2EventSchema).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: nullableString.default(null),
  archivedAt: nullableString.default(null),
  skipPlanConfirm: z.boolean().optional(),
  slotAgentIds: z.partialRecord(FactoryV2SlotSchema, z.string()).optional(),
});
export type FactoryRunV2 = z.infer<typeof FactoryRunV2Schema>;

export const FactoryLegacyRunSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  projectName: z.string(),
  status: z.string(),
  currentStageId: z.string(),
  updatedAt: z.string(),
  prUrl: nullableString,
  summary: nullableString,
});
export type FactoryLegacyRunSummary = z.infer<typeof FactoryLegacyRunSummarySchema>;

export const FactoryV2SnapshotSchema = z.object({
  runs: z.array(FactoryRunV2Schema),
  legacyRuns: z.array(FactoryLegacyRunSummarySchema).default([]),
  profiles: z.array(FactoryV2ProfileInfoSchema),
  slotBindings: z.record(FactoryV2SlotSchema, nullableString),
  settings: FactoryV2SettingsSchema,
  updatedAt: z.string().optional(),
});
export type FactoryV2Snapshot = z.infer<typeof FactoryV2SnapshotSchema>;

export const FactoryV2DiffSchema = z.object({
  branch: z.string(),
  baseSha: nullableString,
  stat: z.string(),
  files: z.array(FactoryV2DiffFileSchema),
  patch: z.string(),
  truncated: z.boolean().optional(),
});
export type FactoryV2Diff = z.infer<typeof FactoryV2DiffSchema>;

export const FactoryV2SessionEntryKindSchema = z.enum([
  "user",
  "assistant",
  "shell",
  "edit",
  "write",
  "read",
  "search",
  "tool",
  "todo",
  "error",
  "notice",
]);
export type FactoryV2SessionEntryKind = z.infer<typeof FactoryV2SessionEntryKindSchema>;

export const FactoryV2SessionEntryStatusSchema = z.enum(["running", "completed", "failed", "canceled"]);
export type FactoryV2SessionEntryStatus = z.infer<typeof FactoryV2SessionEntryStatusSchema>;

export const FactoryV2SessionTimelineEntrySchema = z.object({
  id: z.string(),
  kind: FactoryV2SessionEntryKindSchema,
  title: z.string(),
  detail: nullableString.default(null),
  status: FactoryV2SessionEntryStatusSchema.nullable().default(null),
  timestamp: nullableString.default(null),
  filePath: nullableString.default(null),
  exitCode: z.number().int().nullable().default(null),
});
export type FactoryV2SessionTimelineEntry = z.infer<typeof FactoryV2SessionTimelineEntrySchema>;

export const FactoryV2SessionStatsSchema = z.object({
  totalEntries: nonNegativeInt.default(0),
  toolCalls: nonNegativeInt.default(0),
  shellCommands: nonNegativeInt.default(0),
  fileEdits: nonNegativeInt.default(0),
  assistantMessages: nonNegativeInt.default(0),
  errors: nonNegativeInt.default(0),
});
export type FactoryV2SessionStats = z.infer<typeof FactoryV2SessionStatsSchema>;

export const FactoryV2SessionAgentStatusSchema = z.enum([
  "initializing",
  "idle",
  "running",
  "error",
  "closed",
  "unknown",
]);
export type FactoryV2SessionAgentStatus = z.infer<typeof FactoryV2SessionAgentStatusSchema>;

export const FactoryV2SessionDetailSchema = z.object({
  runId: z.string(),
  agentId: z.string(),
  slot: FactoryV2SlotSchema.nullable().default(null),
  title: nullableString.default(null),
  status: FactoryV2SessionAgentStatusSchema.default("unknown"),
  provider: nullableString.default(null),
  model: nullableString.default(null),
  updatedAt: nullableString.default(null),
  lastActivityAt: nullableString.default(null),
  requiresAttention: z.boolean().default(false),
  attentionReason: nullableString.default(null),
  lastError: nullableString.default(null),
  hasOlder: z.boolean().default(false),
  stats: FactoryV2SessionStatsSchema,
  entries: z.array(FactoryV2SessionTimelineEntrySchema).default([]),
  error: nullableString.default(null),
});
export type FactoryV2SessionDetail = z.infer<typeof FactoryV2SessionDetailSchema>;

export const FactoryV2TimelineDataSchema = z.object({
  runId: z.string(),
  workspaceId: z.string(),
  title: z.string(),
  phase: FactoryV2PhaseSchema,
  status: FactoryV2StatusSchema,
  activeSlot: FactoryV2SlotSchema.nullable().default(null),
  reworkRound: nonNegativeInt.default(0),
  maxRework: nonNegativeInt.default(FACTORY_V2_MAX_REWORK),
  summary: z.string(),
});
export type FactoryV2TimelineData = z.infer<typeof FactoryV2TimelineDataSchema>;

export function isFactoryV2TerminalPhase(phase: FactoryV2Phase): boolean {
  return phase === "done" || phase === "canceled";
}

export function isFactoryV2ActiveStatus(status: FactoryV2Status): boolean {
  return status !== "done" && status !== "canceled";
}

export function factoryV2PhaseIndex(phase: FactoryV2Phase): number {
  switch (phase) {
    case "prepare":
      return 0;
    case "build":
      return 1;
    case "review":
      return 2;
    case "done":
      return 3;
    case "canceled":
      return -1;
  }
}

const snapshotFilter = z.object({
  workspaceId: z.string().optional(),
  projectId: z.string().optional(),
});
const runOutput = z.object({ run: FactoryRunV2Schema });

export const factoryV2SnapshotRpc = defineRpc({
  name: "factory-v2.snapshot",
  input: snapshotFilter,
  output: FactoryV2SnapshotSchema,
});

export const factoryV2WatchSubscription = defineSubscription({
  name: "factory-v2.watch",
  input: snapshotFilter,
  event: FactoryV2SnapshotSchema,
});

export const factoryV2StartRunRpc = defineRpc({
  name: "factory-v2.start-run",
  input: z.object({
    projectId: z.string().min(1).optional(),
    workspaceId: z.string().min(1).optional(),
    sourceAgentId: z.string().min(1).optional(),
    executionKindHint: FactoryV2ExecutionKindSchema.optional(),
    title: z.string().trim().max(120).optional(),
    requirement: z.string().refine((value) => value.trim().length > 0, "请提供文字需求"),
    baseBranch: z.string().trim().min(1).optional(),
    previewEnvId: nullableString.optional(),
    stagingEnvId: nullableString.optional(),
    autopilot: z.boolean().optional(),
    autoMergePr: z.boolean().optional(),
    approvedPlan: FactoryV2PlanSchema.optional(),
    skipPlanConfirm: z.boolean().optional(),
  }).refine(
    (value) => Boolean(value.projectId || value.workspaceId),
    "请提供项目或工作区",
  ),
  output: runOutput,
});

export const factoryV2ApprovePlanRpc = defineRpc({
  name: "factory-v2.approve-plan",
  input: z.object({
    runId: z.string().min(1),
    expectedRevision: nonNegativeInt,
    answers: z.record(z.string(), z.string()).optional(),
    note: z.string().max(4000).optional(),
  }),
  output: runOutput,
});

export const factoryV2RevisePlanRpc = defineRpc({
  name: "factory-v2.revise-plan",
  input: z.object({
    runId: z.string().min(1),
    expectedRevision: nonNegativeInt,
    feedback: z.string().trim().min(1, "请提供方案修改意见").max(4000),
  }),
  output: runOutput,
});

export const factoryV2AcceptRunRpc = defineRpc({
  name: "factory-v2.accept-run",
  input: z.object({
    runId: z.string().min(1),
    expectedRevision: nonNegativeInt,
    mode: FactoryV2DeliveryModeSchema,
    targetBranch: z.string().trim().min(1).optional(),
    prTitle: z.string().trim().max(200).optional(),
    prBody: z.string().max(16000).optional(),
    cleanupWorktree: z.boolean().optional(),
    allowBlockedAccept: z.boolean().optional(),
    note: z.string().max(4000).optional(),
  }),
  output: runOutput,
});

export const factoryV2RequestChangesRpc = defineRpc({
  name: "factory-v2.request-changes",
  input: z.object({
    runId: z.string().min(1),
    expectedRevision: nonNegativeInt,
    feedback: z.string().trim().max(4000).default(""),
    selectedAdvisories: z.array(z.string().min(1)).default([]),
  }).refine(
    (value) => value.feedback.length > 0 || value.selectedAdvisories.length > 0,
    "请填写修改意见或勾选至少一条建议",
  ),
  output: runOutput,
});

export const factoryV2DiscardRunRpc = defineRpc({
  name: "factory-v2.discard-run",
  input: z.object({
    runId: z.string().min(1),
    expectedRevision: nonNegativeInt,
    reason: z.string().trim().max(1000).optional(),
    cleanupWorktree: z.boolean().optional(),
  }),
  output: runOutput,
});

export const factoryV2ControlRunRpc = defineRpc({
  name: "factory-v2.control-run",
  input: z.object({
    runId: z.string().min(1),
    expectedRevision: nonNegativeInt,
    action: FactoryV2ControlActionSchema,
    note: z.string().max(2000).optional(),
  }),
  output: runOutput,
});

export const factoryV2RunChecksRpc = defineRpc({
  name: "factory-v2.run-checks",
  input: z.object({
    runId: z.string().min(1),
    command: z.string().trim().min(1).optional(),
    withPreview: z.boolean().optional(),
  }),
  output: z.object({
    run: FactoryRunV2Schema,
    checkRun: FactoryV2CheckRunSchema.nullable().optional(),
  }),
});

export const factoryV2DeleteRunsRpc = defineRpc({
  name: "factory-v2.delete-runs",
  input: z.object({
    runIds: z.array(z.string().min(1)).min(1).max(50),
  }),
  output: z.object({
    deletedIds: strings,
    skippedIds: strings,
  }),
});

export const factoryV2ArchiveRunsRpc = defineRpc({
  name: "factory-v2.archive-runs",
  input: z.object({
    runIds: z.array(z.string().min(1)).min(1).max(50),
    archived: z.boolean().default(true),
  }),
  output: z.object({
    runs: z.array(FactoryRunV2Schema),
    archivedIds: strings,
    skippedIds: strings,
  }),
});

export const factoryV2GetDiffRpc = defineRpc({
  name: "factory-v2.get-diff",
  input: z.object({
    runId: z.string().min(1),
  }),
  output: FactoryV2DiffSchema,
});

export const factoryV2GetSessionDetailRpc = defineRpc({
  name: "factory-v2.get-session-detail",
  input: z.object({
    runId: z.string().min(1),
    agentId: z.string().min(1),
    limit: z.number().int().min(1).max(200).optional(),
  }),
  output: FactoryV2SessionDetailSchema,
});

export const factoryV2ProbeDockerRpc = defineRpc({
  name: "factory-v2.probe-docker",
  input: z.object({
    env: FactoryV2DockerEnvSchema,
  }),
  output: z.object({
    result: FactoryV2DockerProbeResultSchema,
  }),
});

export const factoryV2DeployStagingRpc = defineRpc({
  name: "factory-v2.deploy-staging",
  input: z.object({
    runId: z.string().min(1),
    stagingEnvId: z.string().trim().min(1).optional(),
  }),
  output: z.object({
    run: FactoryRunV2Schema,
    deployment: FactoryV2PreviewSchema,
  }),
});

export type FactoryV2SnapshotInput = z.infer<typeof factoryV2SnapshotRpc.input>;
export type FactoryV2WatchInput = z.infer<typeof factoryV2WatchSubscription.input>;
export type FactoryV2StartRunInput = z.infer<typeof factoryV2StartRunRpc.input>;
export type FactoryV2ApprovePlanInput = z.infer<typeof factoryV2ApprovePlanRpc.input>;
export type FactoryV2RevisePlanInput = z.infer<typeof factoryV2RevisePlanRpc.input>;
export type FactoryV2AcceptRunInput = z.infer<typeof factoryV2AcceptRunRpc.input>;
export type FactoryV2RequestChangesInput = z.infer<typeof factoryV2RequestChangesRpc.input>;
export type FactoryV2DiscardRunInput = z.infer<typeof factoryV2DiscardRunRpc.input>;
export type FactoryV2ControlRunInput = z.infer<typeof factoryV2ControlRunRpc.input>;
export type FactoryV2RunChecksInput = z.infer<typeof factoryV2RunChecksRpc.input>;
export type FactoryV2DeleteRunsInput = z.infer<typeof factoryV2DeleteRunsRpc.input>;
export type FactoryV2ArchiveRunsInput = z.infer<typeof factoryV2ArchiveRunsRpc.input>;
export type FactoryV2GetDiffInput = z.infer<typeof factoryV2GetDiffRpc.input>;
export type FactoryV2GetSessionDetailInput = z.infer<typeof factoryV2GetSessionDetailRpc.input>;
export type FactoryV2ProbeDockerInput = z.infer<typeof factoryV2ProbeDockerRpc.input>;
export type FactoryV2DeployStagingInput = z.infer<typeof factoryV2DeployStagingRpc.input>;

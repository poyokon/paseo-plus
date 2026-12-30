import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const FACTORY_SCREEN_ID = "software-factory-hub";
export const FACTORY_PANEL_ID = "software-factory";
export const FACTORY_SETTINGS_ID = "software-factory";
export const FACTORY_PROVIDER_ID = "software-factory";
export const FACTORY_TIMELINE_KIND = "software-factory-run";
export const FACTORY_TIMELINE_VERSION = 1;
export const FACTORY_RUN_LABEL = "paseo-plus.factory-run";
export const FACTORY_SLOT_LABEL = "paseo-plus.factory-slot";
export const FACTORY_SHARD_LABEL = "paseo-plus.factory-shard";
export const FACTORY_DEFAULT_REVIEW_CONCURRENCY = 3;
export const FACTORY_MAX_REVIEW_CONCURRENCY = 6;
export const FACTORY_WORKSPACE_OWNER_KEY = "paseo-plus.factory.owner";
export const FACTORY_WORKSPACE_TITLE_PREFIX = "工厂｜";
export const DEFAULT_FACTORY_WORKSPACE_LABEL = "软件工厂";
export const FACTORY_WORKSPACE_LABEL_MAX_LENGTH = 40;

export function formatFactoryWorkspaceTitle(title: string): string {
  const cleaned = title.replace(/\s+/g, " ").trim();
  if (!cleaned) return `${FACTORY_WORKSPACE_TITLE_PREFIX}任务`;
  if (cleaned.startsWith(FACTORY_WORKSPACE_TITLE_PREFIX)) return cleaned;
  return `${FACTORY_WORKSPACE_TITLE_PREFIX}${cleaned}`;
}

export function normalizeFactoryWorkspaceLabel(label: string): string {
  return label.replace(/\s+/g, " ").trim().slice(0, FACTORY_WORKSPACE_LABEL_MAX_LENGTH);
}

export const FACTORY_MAX_REWORK = 2;

export const FACTORY_SLOTS = ["planner", "builder", "reviewer"] as const;
export const FactorySlotSchema = z.enum(FACTORY_SLOTS);
export type FactorySlot = z.infer<typeof FactorySlotSchema>;
export const FACTORY_SLOT_LABELS: Record<FactorySlot, string> = {
  planner: "规划",
  builder: "编码",
  reviewer: "独立复核",
};

export const FACTORY_PHASES = ["prepare", "build", "review", "done", "canceled"] as const;
export const FactoryPhaseSchema = z.enum(FACTORY_PHASES);
export type FactoryPhase = z.infer<typeof FactoryPhaseSchema>;
export const FACTORY_PHASE_LABELS: Record<FactoryPhase, string> = {
  prepare: "立项规划",
  build: "开发自证",
  review: "验收交付",
  done: "已完成",
  canceled: "已放弃",
};

export const FACTORY_STATUSES = [
  "running",
  "needs_input",
  "ready",
  "interrupted",
  "failed",
  "done",
  "canceled",
] as const;
export const FactoryStatusSchema = z.enum(FACTORY_STATUSES);
export type FactoryStatus = z.infer<typeof FactoryStatusSchema>;
export const FACTORY_STATUS_LABELS: Record<FactoryStatus, string> = {
  running: "执行中",
  needs_input: "待确认方案",
  ready: "待验收交付",
  interrupted: "已中断",
  failed: "执行失败",
  done: "已完成",
  canceled: "已放弃",
};

export const FACTORY_EXECUTION_KINDS = ["git-code", "ops-local"] as const;
export const FactoryExecutionKindSchema = z.enum(FACTORY_EXECUTION_KINDS);
export type FactoryExecutionKind = z.infer<typeof FactoryExecutionKindSchema>;
export const FACTORY_EXECUTION_KIND_LABELS: Record<FactoryExecutionKind, string> = {
  "git-code": "代码改动",
  "ops-local": "运维/调研",
};

export const FACTORY_DELIVERY_MODES = ["merge-local", "push-pr", "keep-branch", "complete-report"] as const;
export const FactoryDeliveryModeSchema = z.enum(FACTORY_DELIVERY_MODES);
export type FactoryDeliveryMode = z.infer<typeof FactoryDeliveryModeSchema>;
export const FACTORY_DELIVERY_MODE_LABELS: Record<FactoryDeliveryMode, string> = {
  "merge-local": "合并到本地分支",
  "push-pr": "推送分支并创建 PR",
  "keep-branch": "仅保留分支",
  "complete-report": "完成并归档报告",
};

export const FACTORY_CONTROL_ACTIONS = ["pause", "resume", "retry"] as const;
export const FactoryControlActionSchema = z.enum(FACTORY_CONTROL_ACTIONS);
export type FactoryControlAction = z.infer<typeof FactoryControlActionSchema>;

export const FactoryCheckKindSchema = z.enum(["check", "test", "build", "preview"]);
export type FactoryCheckKind = z.infer<typeof FactoryCheckKindSchema>;

export const FactoryExecutionSourceSchema = z.enum(["local-host", "remote-docker"]);
export type FactoryExecutionSource = z.infer<typeof FactoryExecutionSourceSchema>;

export const FactoryPreviewStatusSchema = z.enum(["ready", "unavailable", "failed"]);
export type FactoryPreviewStatus = z.infer<typeof FactoryPreviewStatusSchema>;

export const FactoryReviewVerdictSchema = z.enum(["approved", "rework"]);
export type FactoryReviewVerdict = z.infer<typeof FactoryReviewVerdictSchema>;

export const FactoryEventActorSchema = z.enum([...FACTORY_SLOTS, "host", "user"]);
export type FactoryEventActor = z.infer<typeof FactoryEventActorSchema>;

const nullableString = z.string().nullable();
const strings = z.array(z.string());
const nonNegativeInt = z.number().int().nonnegative();

export const FactoryProfileInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  provider: z.string(),
  model: z.string(),
  modeId: nullableString,
  thinkingOptionId: nullableString,
  notes: nullableString,
});
export type FactoryProfileInfo = z.infer<typeof FactoryProfileInfoSchema>;

export function isIndependentReviewerProfile(
  profile: Pick<FactoryProfileInfo, "id" | "name">, builderId?: string | null,
): boolean {
  return profile.id !== builderId && !/主管|顾问|\b(?:supervisor|advisor)\b/i.test(profile.name);
}

export const FACTORY_PR_PLATFORMS = ["github", "gitea"] as const;
export const FactoryPrPlatformSchema = z.enum(FACTORY_PR_PLATFORMS);
export type FactoryPrPlatform = z.infer<typeof FactoryPrPlatformSchema>;

export const FACTORY_PR_MERGE_METHODS = ["squash", "rebase", "merge"] as const;
export const FactoryPrMergeMethodSchema = z.enum(FACTORY_PR_MERGE_METHODS);
export type FactoryPrMergeMethod = z.infer<typeof FactoryPrMergeMethodSchema>;
export const FACTORY_PR_MERGE_METHOD_LABELS: Record<FactoryPrMergeMethod, string> = {
  squash: "Squash 压缩合并",
  rebase: "Rebase 变基合并",
  merge: "Merge 合并提交",
};

export const FACTORY_STOP_ATS = ["preview", "pr", "merge"] as const;
export const FactoryStopAtSchema = z.enum(FACTORY_STOP_ATS);
export type FactoryStopAt = z.infer<typeof FactoryStopAtSchema>;
export const FACTORY_STOP_AT_LABELS: Record<FactoryStopAt, string> = {
  preview: "预览后停住",
  pr: "创建 PR 后停住",
  merge: "自动合并并清理",
};

export const FACTORY_DOCKER_ROLES = ["preview", "staging"] as const;
export const FactoryDockerRoleSchema = z.enum(FACTORY_DOCKER_ROLES);
export type FactoryDockerRole = z.infer<typeof FactoryDockerRoleSchema>;
export const FACTORY_DOCKER_ROLE_LABELS: Record<FactoryDockerRole, string> = {
  preview: "Preview（实时预览）",
  staging: "Staging（稳定测试）",
};

export const FACTORY_DOCKER_MODES = ["local", "ssh"] as const;
export const FactoryDockerModeSchema = z.enum(FACTORY_DOCKER_MODES);
export type FactoryDockerMode = z.infer<typeof FactoryDockerModeSchema>;
export const FACTORY_DOCKER_MODE_LABELS: Record<FactoryDockerMode, string> = {
  local: "本机 Docker",
  ssh: "SSH 远端 Docker",
};

export const FactoryDockerEnvSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1).max(60),
  role: FactoryDockerRoleSchema.default("preview"),
  mode: FactoryDockerModeSchema.default("ssh"),
  sshHost: z.string().trim().max(200).default(""),
  baseDir: z.string().trim().max(300).default("/var/tmp/paseo-factory-runs"),
  previewDomain: z.string().trim().max(200).default(""),
  composeFile: z.string().trim().max(200).default(""),
  networkName: z.string().trim().max(120).default(""),
  notes: z.string().trim().max(400).default(""),
  ttlMinutes: z.number().int().min(10).max(1440).default(120),
});
export type FactoryDockerEnv = z.infer<typeof FactoryDockerEnvSchema>;

export const FactoryDockerProbeResultSchema = z.object({
  ok: z.boolean(),
  envId: nullableString.default(null),
  mode: FactoryDockerModeSchema,
  target: z.string(),
  dockerVersion: nullableString.default(null),
  composeVersion: nullableString.default(null),
  durationMs: nonNegativeInt,
  message: z.string(),
  warnings: z.array(z.string()).default([]),
  checkedAt: z.string(),
});
export type FactoryDockerProbeResult = z.infer<typeof FactoryDockerProbeResultSchema>;

export const FACTORY_REPO_ROLES = ["backend", "frontend", "shared", "service"] as const;
export const FactoryRepoRoleSchema = z.enum(FACTORY_REPO_ROLES);
export type FactoryRepoRole = z.infer<typeof FactoryRepoRoleSchema>;
export const FACTORY_REPO_ROLE_LABELS: Record<FactoryRepoRole, string> = {
  backend: "后端",
  frontend: "前端",
  shared: "公共库",
  service: "服务",
};

export const FactoryProjectGroupMemberSchema = z.object({
  projectId: z.string().trim().min(1),
  alias: z.string().trim().min(1).max(32),
  role: FactoryRepoRoleSchema.default("service"),
  order: z.number().int().min(0).max(99).default(0),
  baseBranch: z.string().trim().max(120).optional(),
  envTemplates: z.record(z.string().trim().min(1), z.string()).default({}),
});
export type FactoryProjectGroupMember = z.infer<typeof FactoryProjectGroupMemberSchema>;

export const FactoryProjectGroupSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(240).default(""),
  members: z.array(FactoryProjectGroupMemberSchema).min(1).max(8),
  previewEnvId: nullableString.default(null),
  stagingEnvId: nullableString.default(null),
  notes: z.string().trim().max(400).default(""),
});
export type FactoryProjectGroup = z.infer<typeof FactoryProjectGroupSchema>;

const scopeText = z.string().trim().min(1).max(4000);
export const FactoryProjectMvpSchema = z.object({
  projectId: z.string().trim().min(1),
  loop: scopeText,
  milestones: z.array(scopeText),
  deferred: z.array(scopeText),
  budget: scopeText.optional(),
});
export type FactoryProjectMvp = z.infer<typeof FactoryProjectMvpSchema>;

export const FactorySettingsSchema = z.object({
  adaptiveRouting: z.boolean().default(true),
  criticalAdvisor: z.boolean().default(false),
  slotProfileIds: z.partialRecord(FactorySlotSchema, nullableString).default({}),
  reviewConcurrency: z
    .number()
    .int()
    .min(1)
    .max(FACTORY_MAX_REVIEW_CONCURRENCY)
    .default(FACTORY_DEFAULT_REVIEW_CONCURRENCY),
  autoOpenPanel: z.boolean().default(true),
  autoMergePr: z.boolean().default(true),
  prMergeMethod: FactoryPrMergeMethodSchema.default("squash"),
  deleteRemoteBranchOnMerge: z.boolean().default(true),
  cleanupWorktreeOnFinish: z.boolean().default(true),
  releasePreviewOnFinish: z.boolean().default(true),
  autoFinalizeMergedPr: z.boolean().default(false),
  deleteLocalBranchOnMergedCleanup: z.boolean().default(true),
  autoArchiveOnExternalFinalize: z.boolean().default(true),
  prPollIntervalSeconds: z.number().int().min(60).max(1800).default(180),
  workspaceLabel: z
    .string()
    .trim()
    .max(FACTORY_WORKSPACE_LABEL_MAX_LENGTH)
    .default(DEFAULT_FACTORY_WORKSPACE_LABEL),
  dockerEnvironments: z.array(FactoryDockerEnvSchema).default([]),
  projectMvps: z.array(FactoryProjectMvpSchema).optional(),
  projectGroups: z.array(FactoryProjectGroupSchema).default([]),
});
export type FactorySettings = z.infer<typeof FactorySettingsSchema>;
export const DEFAULT_FACTORY_SETTINGS: FactorySettings = FactorySettingsSchema.parse({});

export function resolveProjectGroup(
  settings: Pick<FactorySettings, "projectGroups">,
  groupId?: string | null,
): FactoryProjectGroup | null {
  const id = groupId?.trim();
  if (!id) return null;
  return (settings.projectGroups ?? []).find((group) => group.id === id) ?? null;
}

export function normalizeRepoAlias(raw: string, existingAliases: Iterable<string> = []): string {
  const taken = new Set(Array.from(existingAliases, (item) => item.toLowerCase()));
  const base =
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "repo";
  if (!taken.has(base)) return base;
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36).slice(-4)}`;
}

const SAFE_PREVIEW_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORBIDDEN_PREVIEW_ENV_KEY_RE =
  /^(?:PATH|HOME|SHELL|CDPATH|ENV|BASH_ENV|SHELLOPTS|NODE_OPTIONS|LD_.*|DYLD_.*|SSH_.*|GIT_.*)$/;

export type UpstreamRepoPreviewContext = {
  alias: string;
  projectId: string;
  projectName: string;
  previewUrl: string;
  serviceHost?: string | null;
};

export function interpolateRepoEnvTemplates(
  envTemplates: Readonly<Record<string, string>> | undefined,
  upstreams: readonly UpstreamRepoPreviewContext[],
): Record<string, string> {
  const result: Record<string, string> = {};
  const byAlias = new Map<string, UpstreamRepoPreviewContext>();
  for (const upstream of upstreams) {
    const cleanUrl = upstream.previewUrl.trim();
    if (!cleanUrl) continue;
    const aliasKey = upstream.alias.trim().toLowerCase();
    byAlias.set(aliasKey, { ...upstream, previewUrl: cleanUrl });
    const envSlug = aliasKey.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toUpperCase();
    if (envSlug) {
      const autoKey = `PASEO_PEER_${envSlug}_URL`;
      if (SAFE_PREVIEW_ENV_KEY_RE.test(autoKey) && !FORBIDDEN_PREVIEW_ENV_KEY_RE.test(autoKey)) {
        result[autoKey] = cleanUrl;
      }
      if (upstream.serviceHost?.trim()) {
        const hostKey = `PASEO_PEER_${envSlug}_HOST`;
        if (SAFE_PREVIEW_ENV_KEY_RE.test(hostKey) && !FORBIDDEN_PREVIEW_ENV_KEY_RE.test(hostKey)) {
          result[hostKey] = upstream.serviceHost.trim();
        }
      }
    }
  }

  if (envTemplates) {
    for (const [rawKey, rawTemplate] of Object.entries(envTemplates)) {
      const key = rawKey.trim();
      if (!SAFE_PREVIEW_ENV_KEY_RE.test(key) || FORBIDDEN_PREVIEW_ENV_KEY_RE.test(key)) {
        continue;
      }
      const rendered = rawTemplate.replace(
        /\{\{\s*([a-zA-Z0-9_-]+)\.(previewUrl|url|host|serviceHost)\s*\}\}/g,
        (full, rawAlias: string, field: string) => {
          const ctx = byAlias.get(rawAlias.trim().toLowerCase());
          if (!ctx) return full;
          if (field === "previewUrl" || field === "url") return ctx.previewUrl;
          if (field === "serviceHost") return ctx.serviceHost?.trim() || ctx.previewUrl;
          try {
            return new URL(ctx.previewUrl).host;
          } catch {
            return ctx.previewUrl;
          }
        },
      );
      if (rendered.length > 0 && !/\{\{\s*[a-zA-Z0-9_-]+\.(?:previewUrl|url|host|serviceHost)\s*\}\}/.test(rendered)) {
        result[key] = rendered;
      }
    }
  }

  return result;
}

export function resolveDockerEnvByRole(
  settings: Pick<FactorySettings, "dockerEnvironments">,
  role: FactoryDockerRole,
  explicitEnvId?: string | null,
): FactoryDockerEnv | null {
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

export function migrateFactorySettings(values: unknown, fromVersion: number): FactorySettings {
  if (!isRecord(values)) return DEFAULT_FACTORY_SETTINGS;
  if (fromVersion >= 6) {
    const parsed = FactorySettingsSchema.safeParse(values);
    if (parsed.success) return parsed.data;
  }

  const slotProfileIds: Partial<Record<FactorySlot, string | null>> = {};
  if (isRecord(values.slotProfileIds)) {
    for (const slot of FACTORY_SLOTS) {
      const id = readOptionalProfileId(values.slotProfileIds[slot]);
      if (id !== undefined) slotProfileIds[slot] = id;
    }
  }

  const dockerEnvironments: FactoryDockerEnv[] = [];
  if (Array.isArray(values.dockerEnvironments)) {
    for (const item of values.dockerEnvironments) {
      const parsed = FactoryDockerEnvSchema.safeParse(item);
      if (parsed.success) dockerEnvironments.push(parsed.data);
    }
  }

  const projectGroups: FactoryProjectGroup[] = [];
  if (Array.isArray(values.projectGroups)) {
    for (const item of values.projectGroups) {
      const parsed = FactoryProjectGroupSchema.safeParse(item);
      if (parsed.success) projectGroups.push(parsed.data);
    }
  }

  const mergeMethod = FactoryPrMergeMethodSchema.safeParse(values.prMergeMethod);

  return FactorySettingsSchema.parse({
    slotProfileIds,
    reviewConcurrency: FactorySettingsSchema.shape.reviewConcurrency.safeParse(values.reviewConcurrency).data,
    adaptiveRouting: FactorySettingsSchema.shape.adaptiveRouting.safeParse(values.adaptiveRouting).data,
    criticalAdvisor: values.criticalAdvisor === true,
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
    autoFinalizeMergedPr: FactorySettingsSchema.shape.autoFinalizeMergedPr.safeParse(values.autoFinalizeMergedPr).data,
    deleteLocalBranchOnMergedCleanup: FactorySettingsSchema.shape.deleteLocalBranchOnMergedCleanup.safeParse(values.deleteLocalBranchOnMergedCleanup).data,
    autoArchiveOnExternalFinalize: FactorySettingsSchema.shape.autoArchiveOnExternalFinalize.safeParse(values.autoArchiveOnExternalFinalize).data,
    prPollIntervalSeconds: FactorySettingsSchema.shape.prPollIntervalSeconds.safeParse(values.prPollIntervalSeconds).data,
    workspaceLabel:
      typeof values.workspaceLabel === "string"
        ? normalizeFactoryWorkspaceLabel(values.workspaceLabel)
        : undefined,
    dockerEnvironments,
    projectGroups,
    projectMvps: FactorySettingsSchema.shape.projectMvps.safeParse(values.projectMvps).data,
  });
}

export const factorySettings = defineSettings({
  id: FACTORY_SETTINGS_ID,
  scope: "host",
  version: 6,
  schema: FactorySettingsSchema,
  migrate: migrateFactorySettings,
});

export const FACTORY_RISK_LEVELS = ["low", "medium", "high"] as const;
export const FactoryRiskLevelSchema = z.enum(FACTORY_RISK_LEVELS);
export type FactoryRiskLevel = z.infer<typeof FactoryRiskLevelSchema>;
export const FACTORY_RISK_LEVEL_LABELS: Record<FactoryRiskLevel, string> = {
  low: "低风险",
  medium: "中风险",
  high: "高风险",
};

export const FactoryQuestionSchema = z.object({
  id: z.string().min(1),
  prompt: z.string().min(1),
  options: z.array(z.string().min(1)).default([]),
  recommended: z.string().optional(),
  tradeoff: z.string().optional(),
});
export type FactoryQuestion = z.infer<typeof FactoryQuestionSchema>;

export const FactoryTaskKindSchema = z.enum(["general", "frontend", "architecture", "operations"]);
export const FactoryComplexitySchema = z.enum(["routine", "complex", "critical"]);
export const FactoryFailureKindSchema = z.enum([
  "reasoning", "implementation", "environment", "permission", "quota", "network", "requirements", "unknown",
]);

export const FactoryDispatchSchema = z.object({
  advisory: z.boolean().optional(),
  readOnly: z.boolean().optional(),
  completionRecovered: z.boolean().optional(),
  shardId: z.string().min(1).optional(),
  itemIds: z.array(scopeText).optional(),
  executionId: z.string(),
  agentId: z.string(),
  slot: FactorySlotSchema,
  requirementRevision: nonNegativeInt,
  reworkRound: nonNegativeInt,
  profileId: z.string(),
  role: z.string(),
  provider: z.string(),
  model: z.string(),
  modeId: nullableString,
  effort: nullableString,
  observedModel: nullableString,
  observedEffort: nullableString,
  reason: z.string(),
  complexity: FactoryComplexitySchema,
  quotaPct: z.number().min(0).max(100).nullable(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  inputTokens: nonNegativeInt.optional(),
  outputTokens: nonNegativeInt.optional(),
});
export type FactoryDispatch = z.infer<typeof FactoryDispatchSchema>;

export const FactoryScopeFields = {
  goal: scopeText.optional(),
  nonGoals: z.array(scopeText).optional(),
  stopConditions: z.array(scopeText).optional(),
};
export const FactoryItemProgressSchema = z.object({
  id: scopeText,
  detail: scopeText,
  ready: z.boolean(),
}).strict();
export const FactoryCoverageSchema = z.object({
  items: z.array(z.object({
    id: scopeText,
    evidence: scopeText,
    files: z.array(scopeText),
    passed: z.boolean(),
  }).strict()),
  outsideScope: z.array(scopeText),
}).strict();
export const FACTORY_PLAN_ITEM_STATES = [
  "pending",
  "ready",
  "reviewing",
  "verified",
  "failed",
] as const;
export const FactoryPlanItemStateSchema = z.enum(FACTORY_PLAN_ITEM_STATES);
export type FactoryPlanItemState = z.infer<typeof FactoryPlanItemStateSchema>;

export const FactoryPlanSchema = z.object({
  ...FactoryScopeFields,
  items: z.array(z.object({
    id: scopeText,
    criterion: scopeText,
    state: FactoryPlanItemStateSchema,
    detail: scopeText.optional(),
  })).optional(),
  nextItem: z.number().int().positive().optional(),
  history: z.array(z.object({
    revision: z.number().int(), change: z.string(), previous: strings,
  })).optional(),
  taskKind: FactoryTaskKindSchema.optional(),
  complexity: FactoryComplexitySchema.optional(),
  summary: z.string().min(1),
  executionKind: FactoryExecutionKindSchema.optional(),
  impact: z.string().optional(),
  riskLevel: FactoryRiskLevelSchema.optional(),
  steps: z.array(z.string().min(1)).min(1).max(8),
  acceptance: z.array(z.string().min(1)).min(1).max(8),
  commands: z.array(z.string().min(1)).max(6).default([]),
  affectedAreas: z.array(z.string().min(1)).max(12).default([]),
  questions: z.array(FactoryQuestionSchema).max(3).default([]),
});
export type FactoryPlan = z.infer<typeof FactoryPlanSchema>;

export const FactoryCheckRunSchema = z.object({
  executionId: z.string().min(1).optional(),
  id: z.string().min(1),
  command: z.string().min(1),
  kind: FactoryCheckKindSchema,
  exitCode: z.number().int(),
  passed: nonNegativeInt.optional(),
  failed: nonNegativeInt.optional(),
  skipped: nonNegativeInt.optional(),
  durationMs: nonNegativeInt,
  summary: z.string(),
  logUrl: nullableString,
  at: z.string(),
  source: FactoryExecutionSourceSchema,
  repoId: nullableString.optional(),
  repoName: nullableString.optional(),
  worktreeFingerprint: nullableString.optional(),
});
export type FactoryCheckRun = z.infer<typeof FactoryCheckRunSchema>;

export const FactoryPreviewSchema = z.object({
  remoteLease: z.object({
    marker: z.string().uuid(),
    composeFile: z.string().min(1),
    binding: z.string().regex(/^[a-f0-9]{64}$/),
  }).optional(),
  status: FactoryPreviewStatusSchema,
  source: FactoryExecutionSourceSchema,
  url: nullableString,
  note: nullableString,
  updatedAt: z.string(),
});
export type FactoryPreview = z.infer<typeof FactoryPreviewSchema>;

const FactoryCommitEvidenceSchema = z.record(z.string(), z.object({
  requirementRevision: z.number().int().positive(),
  headSha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i),
  prNumber: z.number().int().positive().optional(),
  priorHeadSha: z.string().optional(),
}));
export type FactoryCommitEvidence = z.infer<typeof FactoryCommitEvidenceSchema>;

export const FactoryProofsSchema = z.array(z.object({
  label: z.string().trim().min(1).max(100),
  excerpt: z.string().trim().min(1).max(3000),
})).max(8);

export const FactoryBuildReportSchema = z.object({
  proofs: FactoryProofsSchema.optional(),
  summary: z.string().min(1),
  changedFiles: strings,
  commitEvidence: FactoryCommitEvidenceSchema.optional(),
  commitSha: nullableString,
  at: z.string(),
});
export type FactoryBuildReport = z.infer<typeof FactoryBuildReportSchema>;

export const FactoryReviewScopeNotesSchema = z.array(z.object({
  kind: z.enum(["later-stage", "out-of-scope"]),
  detail: z.string().trim().min(1).max(160),
})).max(4);
export type FactoryReviewScopeNotes = z.infer<typeof FactoryReviewScopeNotesSchema>;

export const FactoryReviewReportSchema = z.object({
  proofs: FactoryProofsSchema.optional(),
  coverage: FactoryCoverageSchema.optional(),
  failureKind: FactoryFailureKindSchema.optional(),
  verdict: FactoryReviewVerdictSchema,
  summary: z.string().min(1),
  blockers: strings,
  advisories: strings,
  unverified: strings,
  scopeNotes: FactoryReviewScopeNotesSchema.optional(),
  commitEvidence: FactoryCommitEvidenceSchema.optional(),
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
export type FactoryReviewReport = z.infer<typeof FactoryReviewReportSchema>;

export const FACTORY_REVIEW_SHARD_STATUSES = [
  "queued",
  "running",
  "approved",
  "rework",
  "failed",
  "canceled",
] as const;
export const FactoryReviewShardStatusSchema = z.enum(FACTORY_REVIEW_SHARD_STATUSES);
export type FactoryReviewShardStatus = z.infer<typeof FactoryReviewShardStatusSchema>;

export const FactoryReviewShardSchema = z.object({
  id: z.string().min(1),
  executionId: z.string().uuid(),
  agentId: nullableString.default(null),
  workspaceId: nullableString.default(null),
  requirementRevision: z.number().int().positive(),
  reworkRound: nonNegativeInt,
  itemIds: z.array(scopeText).min(1),
  status: FactoryReviewShardStatusSchema,
  received: z.boolean().default(false),
  verdict: FactoryReviewVerdictSchema.nullable().default(null),
  summary: nullableString.default(null),
  blockers: strings.default([]),
  advisories: strings.default([]),
  unverified: strings.default([]),
  scopeNotes: FactoryReviewScopeNotesSchema.optional(),
  failureKind: FactoryFailureKindSchema.optional(),
  coverage: FactoryCoverageSchema.optional(),
  commitSha: nullableString.default(null),
  startedAt: nullableString.default(null),
  finishedAt: nullableString.default(null),
  error: nullableString.default(null),
});
export type FactoryReviewShard = z.infer<typeof FactoryReviewShardSchema>;

export const FactoryCleanupReceiptSchema = z.object({
  workspaceId: z.string(),
  status: z.enum(["completed", "skipped", "pending", "failed"]),
  reason: z.string().optional(),
  directoryRemoved: z.boolean().optional(),
  archivedAt: nullableString.optional(),
  localBranchRetained: z.boolean().optional(),
  localBranchDeleted: z.boolean().optional(),
  localBranchCleanupReason: z.string().optional(),
  previewReleased: z.boolean().optional(),
});
export type FactoryCleanupReceipt = z.infer<typeof FactoryCleanupReceiptSchema>;

export const FactoryPrStateSchema = z.enum(["draft", "open", "merged", "closed", "unknown"]);
export type FactoryPrState = z.infer<typeof FactoryPrStateSchema>;

export const FactoryPrMergedBySchema = z.enum(["auto", "external", "unknown"]);
export type FactoryPrMergedBy = z.infer<typeof FactoryPrMergedBySchema>;

export const FactoryRepoDeliverySchema = z.object({
  projectId: z.string().min(1),
  projectName: z.string(),
  alias: z.string().min(1),
  branch: nullableString.default(null),
  targetBranch: nullableString.default(null),
  prUrl: nullableString.default(null),
  prPlatform: FactoryPrPlatformSchema.nullable().optional(),
  prNumber: z.number().int().positive().nullable().optional(),
  prState: FactoryPrStateSchema.optional(),
  prMergedBy: FactoryPrMergedBySchema.optional(),
  prCheckedAt: nullableString.optional(),
  commitSha: nullableString.default(null),
  mergeCommitSha: z.string().optional(),
  skipped: z.boolean().optional(),
  merged: z.boolean().optional(),
  remoteBranchDeleted: z.boolean().optional(),
  localBranchDeleted: z.boolean().optional(),
  localBranchCleanupReason: z.string().optional(),
  cleanup: FactoryCleanupReceiptSchema.optional(),
  worktreeCleaned: z.boolean().default(false),
  workspaceArchived: z.boolean().optional(),
  previewReleased: z.boolean().optional(),
  summary: z.string(),
});
export type FactoryRepoDelivery = z.infer<typeof FactoryRepoDeliverySchema>;

export const FactoryDeliverySchema = z.object({
  mode: FactoryDeliveryModeSchema,
  targetBranch: nullableString,
  prUrl: nullableString,
  prPlatform: FactoryPrPlatformSchema.nullable().optional(),
  prNumber: z.number().int().positive().nullable().optional(),
  prState: FactoryPrStateSchema.optional(),
  prMergedBy: FactoryPrMergedBySchema.optional(),
  prCheckedAt: nullableString.optional(),
  commitSha: nullableString,
  mergeCommitSha: z.string().optional(),
  merged: z.boolean().optional(),
  remoteBranchDeleted: z.boolean().optional(),
  localBranchDeleted: z.boolean().optional(),
  localBranchCleanupReason: z.string().optional(),
  cleanup: FactoryCleanupReceiptSchema.optional(),
  worktreeCleaned: z.boolean(),
  workspaceArchived: z.boolean().optional(),
  previewReleased: z.boolean().optional(),
  repos: z.array(FactoryRepoDeliverySchema).optional(),
  summary: z.string(),
  at: z.string(),
});
export type FactoryDelivery = z.infer<typeof FactoryDeliverySchema>;

export const FactoryEventSchema = z.object({
  id: z.string().min(1),
  at: z.string(),
  phase: FactoryPhaseSchema,
  slot: FactoryEventActorSchema,
  kind: z.string().min(1),
  detail: z.string(),
});
export type FactoryEvent = z.infer<typeof FactoryEventSchema>;

export const FactoryDiffFileSchema = z.object({
  path: z.string(),
  status: z.string(),
  insertions: nonNegativeInt,
  deletions: nonNegativeInt,
});
export type FactoryDiffFile = z.infer<typeof FactoryDiffFileSchema>;

export const FactoryDiffStatsSchema = z.object({
  fileCount: nonNegativeInt,
  insertions: nonNegativeInt,
  deletions: nonNegativeInt,
  files: z.array(FactoryDiffFileSchema).default([]),
});
export type FactoryDiffStats = z.infer<typeof FactoryDiffStatsSchema>;

export const FactoryRepoTargetSchema = z.object({
  projectId: z.string().min(1),
  projectName: z.string(),
  alias: z.string().min(1),
  role: FactoryRepoRoleSchema.default("service"),
  order: z.number().int().min(0).max(99).default(0),
  workspaceId: z.string().min(1),
  workspaceName: z.string(),
  cwd: z.string().min(1),
  isGitRepo: z.boolean().default(true),
  worktreeIsolated: z.boolean().default(false),
  branch: nullableString.default(null),
  baseSha: nullableString.default(null),
  baseBranch: nullableString.default(null),
  envTemplates: z.record(z.string(), z.string()).default({}),
  diffStats: FactoryDiffStatsSchema.nullable().default(null),
  preview: FactoryPreviewSchema.nullable().default(null),
  stagingDeployment: FactoryPreviewSchema.nullable().default(null),
  prUrl: nullableString.default(null),
  prNumber: z.number().int().positive().nullable().default(null),
  prPlatform: FactoryPrPlatformSchema.nullable().default(null),
  merged: z.boolean().default(false),
  remoteBranchDeleted: z.boolean().default(false),
  worktreeCleaned: z.boolean().default(false),
  workspaceArchived: z.boolean().default(false),
  previewReleased: z.boolean().default(false),
});
export type FactoryRepoTarget = z.infer<typeof FactoryRepoTargetSchema>;

export const FactoryPrTitleSchema = z.string()
  .max(200)
  .refine((title) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(title), "PR 标题必须为单行且不含控制字符")
  .trim()
  .min(1)
  .refine((title) => !title.startsWith("-"), "PR 标题不能以连字符开头");

export const FactoryInvestigationWorkspaceSchema = z.object({
  cwd: z.string().optional(),
  workspaceId: z.string().min(1),
  projectId: z.string().min(1),
  owner: z.string().min(1),
});
export type FactoryInvestigationWorkspace = z.infer<typeof FactoryInvestigationWorkspaceSchema>;

const FactoryRemoteDeliveryIntentSchema = z.object({
  projectId: z.string(),
  workspaceId: z.string(),
  cwd: z.string(),
  projectCwd: z.string(),
  branch: z.string(),
  baseSha: nullableString,
  targetBranch: z.string(),
  targetSha: z.string().optional(),
  host: z.string(),
  slug: z.string(),
  platform: FactoryPrPlatformSchema,
  headSha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i),
  step: z.enum(["push", "create", "update", "merge"]),
  previousHeadSha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i).optional(),
  requirementRevision: z.number().int().positive().optional(),
  prNumber: z.number().int().positive().optional(),
});
export type FactoryRemoteDeliveryIntent = z.infer<typeof FactoryRemoteDeliveryIntentSchema>;

const designBinding = z.object({
  id: z.string(), version: z.int(), projectId: z.string(), alias: z.string(), itemId: z.string(),
  component: z.string(), platform: z.string(), condition: z.string(), advice: z.string(), check: z.string(),
});
export type DesignBinding = z.infer<typeof designBinding>;
export const designMeasurementHelp = "observed 需提供结构化实测对象 {method, readings:[{metric,value,unit}]}，source 每项附 line，computed-style 或 geometry 附 viewportWidth";
const designMeasurement = z.strictObject({
  method: z.enum(["source", "computed-style", "geometry"]),
  viewportWidth: z.int().positive().max(65535).optional(),
  readings: z.array(z.strictObject({
    metric: z.string().min(1).max(48), value: z.number(), unit: z.enum(["px", "dp", "rem", "em", "%"]),
    line: z.int().positive().optional(),
  })).min(1).max(12),
}, { error: designMeasurementHelp }).describe(designMeasurementHelp);
export const designCheck = z.strictObject({
  id: z.string().max(64), version: z.int(), itemId: z.string().max(100), check: z.string().max(300),
  file: z.string().max(512), passed: z.boolean(),
  observed: designMeasurement,
});
const storedDesignCheck = designCheck.extend({ observed: z.union([designMeasurement, z.string().max(400)]) });
export type DesignCheck = z.infer<typeof storedDesignCheck>;
const designSnapshot = z.object({
  revision: z.int(), bindings: z.array(designBinding),
  attempts: z.array(z.object({ slot: FactorySlotSchema, round: z.int(), executionId: z.string(),
    agentId: z.string(), itemIds: strings, sent: z.boolean(), pending: z.array(storedDesignCheck).optional(),
    checks: z.array(storedDesignCheck).optional(),
    rejections: z.array(z.object({ id: z.string(), itemId: z.string(), reason: z.string() })).optional() })),
});

export const FactoryRunSchema = z.object({
  design: z.array(designSnapshot).optional(),
  pausedByUser: z.boolean().optional(),
  evidenceOnly: z.boolean().optional(),
  botEvidence: z.object({
    requirementRevision: nonNegativeInt,
    reworkRound: nonNegativeInt,
    fingerprints: z.record(z.string(), z.string()).optional(),
    owner: z.object({
      botId: z.string().min(1),
      originAgentId: z.string().min(1),
      originWorkspaceId: z.string().min(1),
    }).optional(),
  }).optional(),
  adaptiveRouting: z.boolean().optional(),
  criticalAdvisor: z.boolean().optional(),
  advisorReport: FactoryReviewReportSchema.optional(),
  dispatches: z.array(FactoryDispatchSchema).optional(),
  id: z.string().min(1),
  revision: nonNegativeInt.default(0),
  projectId: z.string().min(1),
  projectName: z.string(),
  projectGroupId: nullableString.default(null),
  projectGroupName: nullableString.default(null),
  workspaceId: z.string().min(1),
  workspaceName: z.string(),
  cwd: z.string().min(1),
  repos: z.array(FactoryRepoTargetSchema).default([]),
  cleanupReceipts: z.array(FactoryCleanupReceiptSchema).optional(),
  investigationWorkspaces: z.array(FactoryInvestigationWorkspaceSchema).default([]),
  executionKind: FactoryExecutionKindSchema.default("git-code"),
  worktreeIsolated: z.boolean().default(true),
  autopilot: z.boolean().default(false),
  autoMergePr: z.boolean().default(true),
  stopAt: FactoryStopAtSchema.nullable().default(null),
  previewEnvId: nullableString.default(null),
  previewEnvName: nullableString.default(null),
  stagingEnvId: nullableString.default(null),
  stagingEnvName: nullableString.default(null),
  prUrl: nullableString.default(null),
  prNumber: z.number().int().positive().nullable().default(null),
  prPlatform: FactoryPrPlatformSchema.nullable().default(null),
  branch: nullableString.default(null),
  baseSha: nullableString.default(null),
  title: z.string(),
  prTitle: FactoryPrTitleSchema.optional(),
  requirement: z.string(),
  requirementRevision: z.number().int().positive().default(1),
  phase: FactoryPhaseSchema,
  status: FactoryStatusSchema,
  projectMvps: z.array(FactoryProjectMvpSchema).optional(),
  recoveryLimits: strings.optional(),
  plan: FactoryPlanSchema.nullable().default(null),
  planAnswers: z.record(z.string(), z.string()).default({}),
  planNote: nullableString.default(null),
  confirmedConstraints: strings.default([]),
  build: FactoryBuildReportSchema.nullable().default(null),
  diffStats: FactoryDiffStatsSchema.nullable().default(null),
  checkRuns: z.array(FactoryCheckRunSchema).default([]),
  preview: FactoryPreviewSchema.nullable().default(null),
  stagingDeployment: FactoryPreviewSchema.nullable().default(null),
  review: FactoryReviewReportSchema.nullable().default(null),
  reviewShards: z.array(FactoryReviewShardSchema).optional(),
  reviewBaselineFingerprints: z.record(z.string(), z.string()).optional(),
  permissionWaitingAgentIds: z.array(z.string().min(1)).optional(),
  reworkRound: nonNegativeInt.default(0),
  maxRework: z.number().int().min(0).max(5).default(FACTORY_MAX_REWORK),
  activeSlot: FactorySlotSchema.nullable().default(null),
  activeAgentId: nullableString.default(null),
  leadAgentId: nullableString.default(null),
  originAgentId: nullableString.default(null),
  originBotId: nullableString.default(null),
  originWorkspaceId: nullableString.default(null),
  conversationLaunchKey: z.string().regex(/^[0-9a-f]{64}$/).nullable().default(null),
  lastError: nullableString.default(null),
  baseBranch: nullableString.optional(),
  remoteDelivery: z.array(FactoryRemoteDeliveryIntentSchema).optional(),
  legacyRemoteRecovery: z.boolean().optional(),
  remoteActivity: z.enum(["automatic", "manual"]).optional(),
  delivery: FactoryDeliverySchema.nullable().default(null),
  events: z.array(FactoryEventSchema).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: nullableString.default(null),
  archivedAt: nullableString.default(null),
  skipPlanConfirm: z.boolean().optional(),
  slotExecution: z.object({
    id: z.string().uuid(),
    agentId: z.string().min(1),
    workspaceId: z.string().min(1),
    slot: FactorySlotSchema,
    requirementRevision: z.number().int().positive(),
    reworkRound: nonNegativeInt,
    received: z.boolean(),
    rescueAttempts: nonNegativeInt.optional(),
  }).nullable().optional(),
  autoResume: z.object({
    requirementRevision: z.number().int().positive(),
    reworkRound: nonNegativeInt,
    attempts: nonNegativeInt,
  }).optional(),
  botRecovery: z.object({
    state: z.enum(["waiting", "attempted", "held"]),
    action: z.enum(["resume", "retry"]),
    revision: nonNegativeInt,
    requirementRevision: nonNegativeInt,
    reworkRound: nonNegativeInt,
    phase: FactoryPhaseSchema,
    slot: FactorySlotSchema.nullable(),
    botId: z.string().min(1),
    originAgentId: z.string().min(1),
    originWorkspaceId: z.string().min(1),
    workers: strings,
  }).optional(),
  previewPending: z.boolean().optional(),
  recoveryPending: z.boolean().optional(),
  slotAgentIds: z.partialRecord(FactorySlotSchema, z.string()).optional(),
});
export type FactoryRun = z.infer<typeof FactoryRunSchema>;

export function factoryCanPreserveChanges(
  run: Pick<FactoryRun, "phase" | "status" | "recoveryPending" | "lastError">,
): boolean {
  return run.phase === "build" && run.status === "interrupted" &&
    (run.recoveryPending === true || Boolean(run.lastError?.startsWith("中断对账保留（dirty_worktree）：")));
}

export function factoryControlInterruption(
  action: string,
  run: Pick<FactoryRun, "status" | "lastError">,
): string | null {
  if ((action !== "resume" && action !== "retry") || run.status !== "interrupted") {
    return null;
  }
  const outcome = action === "resume" ? "恢复未生效" : "重试未生效";
  const diagnostic = run.lastError ? ` ${run.lastError}` : "";
  const nextStep = run.lastError?.startsWith("中断对账保留（dirty_worktree）：")
    ? "请先核对工作树中的未提交改动，再选择「保留改动继续」沿用原需求。"
    : "请先核对中断原因，再决定如何继续。";
  return `${outcome}，任务仍处于中断状态。${diagnostic} ${nextStep}`;
}

export function factoryRecoveryNotice(
  action: string,
  run: Pick<FactoryRun, "phase" | "status" | "prNumber">,
): string | null {
  if (action !== "resume" && action !== "retry") return null;
  if (run.phase === "review" && run.status === "ready") {
    return run.prNumber != null ? `已找到 PR #${run.prNumber}，等待验收` : "任务已进入待验收状态";
  }
  if (run.status !== "running") return null;
  return action === "resume" ? "已恢复后台执行" : "已触发当前阶段重试";
}

export const FactorySnapshotSchema = z.object({
  conversationSample: z.literal(true).optional(),
  hostId: z.string().trim().min(1).nullable().optional(),
  runs: z.array(FactoryRunSchema),
  profiles: z.array(FactoryProfileInfoSchema),
  slotBindings: z.record(FactorySlotSchema, nullableString),
  settings: FactorySettingsSchema,
  updatedAt: z.string().optional(),
});
export type FactorySnapshot = z.infer<typeof FactorySnapshotSchema>;

export const FactoryDiffSchema = z.object({
  branch: z.string(),
  baseSha: nullableString,
  stat: z.string(),
  files: z.array(FactoryDiffFileSchema),
  patch: z.string(),
  truncated: z.boolean().optional(),
});
export type FactoryDiff = z.infer<typeof FactoryDiffSchema>;

export const FactorySessionEntryKindSchema = z.enum([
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
export type FactorySessionEntryKind = z.infer<typeof FactorySessionEntryKindSchema>;

export const FactorySessionEntryStatusSchema = z.enum(["running", "completed", "failed", "canceled"]);
export type FactorySessionEntryStatus = z.infer<typeof FactorySessionEntryStatusSchema>;

export const FactorySessionTimelineEntrySchema = z.object({
  id: z.string(),
  kind: FactorySessionEntryKindSchema,
  title: z.string(),
  detail: nullableString.default(null),
  status: FactorySessionEntryStatusSchema.nullable().default(null),
  timestamp: nullableString.default(null),
  filePath: nullableString.default(null),
  exitCode: z.number().int().nullable().default(null),
});
export type FactorySessionTimelineEntry = z.infer<typeof FactorySessionTimelineEntrySchema>;

export const FactorySessionStatsSchema = z.object({
  totalEntries: nonNegativeInt.default(0),
  toolCalls: nonNegativeInt.default(0),
  shellCommands: nonNegativeInt.default(0),
  fileEdits: nonNegativeInt.default(0),
  assistantMessages: nonNegativeInt.default(0),
  errors: nonNegativeInt.default(0),
});
export type FactorySessionStats = z.infer<typeof FactorySessionStatsSchema>;

export const FactorySessionAgentStatusSchema = z.enum([
  "initializing",
  "idle",
  "running",
  "error",
  "closed",
  "unknown",
]);
export type FactorySessionAgentStatus = z.infer<typeof FactorySessionAgentStatusSchema>;

export const FactorySessionDetailSchema = z.object({
  runId: z.string(),
  agentId: z.string(),
  slot: FactorySlotSchema.nullable().default(null),
  title: nullableString.default(null),
  status: FactorySessionAgentStatusSchema.default("unknown"),
  provider: nullableString.default(null),
  model: nullableString.default(null),
  updatedAt: nullableString.default(null),
  lastActivityAt: nullableString.default(null),
  requiresAttention: z.boolean().default(false),
  attentionReason: nullableString.default(null),
  lastError: nullableString.default(null),
  hasOlder: z.boolean().default(false),
  stats: FactorySessionStatsSchema,
  entries: z.array(FactorySessionTimelineEntrySchema).default([]),
  error: nullableString.default(null),
});
export type FactorySessionDetail = z.infer<typeof FactorySessionDetailSchema>;

export const FactoryTimelineDataSchema = z.object({
  runId: z.string(),
  workspaceId: z.string(),
  title: z.string(),
  phase: FactoryPhaseSchema,
  status: FactoryStatusSchema,
  activeSlot: FactorySlotSchema.nullable().default(null),
  reworkRound: nonNegativeInt.default(0),
  maxRework: nonNegativeInt.default(FACTORY_MAX_REWORK),
  summary: z.string(),
});
export type FactoryTimelineData = z.infer<typeof FactoryTimelineDataSchema>;

export function isMultiRepoRun(run: Pick<FactoryRun, "repos">): boolean {
  return (run.repos?.length ?? 0) > 1;
}

export function getRunRepos(run: FactoryRun): FactoryRepoTarget[] {
  if (run.repos && run.repos.length > 0) {
    return [...run.repos].sort((a, b) => a.order - b.order);
  }
  return [
    {
      projectId: run.projectId,
      projectName: run.projectName,
      alias: normalizeRepoAlias(run.projectName),
      role: "service",
      order: 0,
      workspaceId: run.workspaceId,
      workspaceName: run.workspaceName,
      cwd: run.cwd,
      isGitRepo: run.executionKind === "git-code",
      worktreeIsolated: run.worktreeIsolated,
      branch: run.branch,
      baseSha: run.baseSha,
      baseBranch: run.baseBranch ?? null,
      envTemplates: {},
      diffStats: run.diffStats,
      preview: run.preview,
      stagingDeployment: run.stagingDeployment,
      prUrl: run.prUrl,
      prNumber: run.prNumber,
      prPlatform: run.prPlatform,
      merged: Boolean(run.delivery?.merged),
      remoteBranchDeleted: Boolean(run.delivery?.remoteBranchDeleted),
      worktreeCleaned: Boolean(run.delivery?.worktreeCleaned),
      workspaceArchived: Boolean(run.delivery?.workspaceArchived),
      previewReleased: Boolean(run.delivery?.previewReleased),
    },
  ];
}

export function findRunRepo(
  run: FactoryRun,
  repoSelector?: string | null,
): FactoryRepoTarget | null {
  const repos = getRunRepos(run);
  const query = repoSelector?.trim();
  if (!query) return repos[0] ?? null;
  const lower = query.toLowerCase();
  return (
    repos.find((repo) => repo.projectId === query) ??
    repos.find((repo) => repo.alias.toLowerCase() === lower) ??
    repos.find((repo) => repo.projectName.toLowerCase() === lower) ??
    repos.find((repo) => repo.workspaceId === query) ??
    null
  );
}

export function isFactoryTerminalPhase(phase: FactoryPhase): boolean {
  return phase === "done" || phase === "canceled";
}

export function isFactoryActiveStatus(status: FactoryStatus): boolean {
  return status !== "done" && status !== "canceled";
}

export function factoryPhaseIndex(phase: FactoryPhase): number {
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
const runOutput = z.object({ run: FactoryRunSchema });

export const factorySnapshotRpc = defineRpc({
  name: "factory.snapshot",
  input: snapshotFilter,
  output: FactorySnapshotSchema,
});

export const factoryWatchSubscription = defineSubscription({
  name: "factory.watch",
  input: snapshotFilter,
  event: FactorySnapshotSchema,
});

export const FactoryStartRepoSpecSchema = z.object({
  projectId: z.string().trim().min(1),
  alias: z.string().trim().min(1).max(32).optional(),
  role: FactoryRepoRoleSchema.optional(),
  order: z.number().int().min(0).max(99).optional(),
  baseBranch: z.string().trim().min(1).optional(),
  envTemplates: z.record(z.string().trim().min(1), z.string()).optional(),
});
export type FactoryStartRepoSpec = z.infer<typeof FactoryStartRepoSpecSchema>;

export const factoryStartRunRpc = defineRpc({
  name: "factory.start-run",
  input: z.object({
    projectId: z.string().min(1).optional(),
    projectIds: z.array(z.string().min(1)).max(8).optional(),
    projectGroupId: z.string().trim().min(1).optional(),
    repoTargets: z.array(FactoryStartRepoSpecSchema).max(8).optional(),
    workspaceId: z.string().min(1).optional(),
    sourceAgentId: z.string().min(1).optional(),
    originAgentId: z.string().trim().min(1).optional(),
    originBotId: z.string().trim().min(1).optional(),
    originWorkspaceId: z.string().trim().min(1).optional(),
    executionKindHint: FactoryExecutionKindSchema.optional(),
    title: z.string().trim().max(120).optional(),
    prTitle: FactoryPrTitleSchema.optional(),
    requirement: z.string().refine((value) => value.trim().length > 0, "请提供文字需求"),
    baseBranch: z.string().trim().min(1).optional(),
    previewEnvId: nullableString.optional(),
    stagingEnvId: nullableString.optional(),
    autopilot: z.boolean().optional(),
    autoMergePr: z.boolean().optional(),
    stopAt: FactoryStopAtSchema.optional(),
    approvedPlan: FactoryPlanSchema.optional(),
    skipPlanConfirm: z.boolean().optional(),
  }).refine(
    (value) =>
      Boolean(
        value.projectId ||
          value.workspaceId ||
          value.projectGroupId ||
          (value.projectIds && value.projectIds.length > 0) ||
          (value.repoTargets && value.repoTargets.length > 0),
      ),
    "请提供项目、项目组合或工作区",
  ),
  output: runOutput,
});

export const factoryApprovePlanRpc = defineRpc({
  name: "factory.approve-plan",
  input: z.object({
    runId: z.string().min(1),
    expectedRevision: nonNegativeInt,
    answers: z.record(z.string(), z.string()).optional(),
    note: z.string().max(4000).optional(),
  }),
  output: runOutput,
});

export const factoryRevisePlanRpc = defineRpc({
  name: "factory.revise-plan",
  input: z.object({
    runId: z.string().min(1),
    expectedRevision: nonNegativeInt,
    feedback: z.string().trim().min(1, "请提供方案修改意见").max(4000),
  }),
  output: runOutput,
});

export const factoryAcceptRunRpc = defineRpc({
  name: "factory.accept-run",
  input: z.object({
    runId: z.string().min(1),
    expectedRevision: nonNegativeInt,
    mode: FactoryDeliveryModeSchema,
    targetBranch: z.string().trim().min(1).optional(),
    prTitle: FactoryPrTitleSchema.optional(),
    prBody: z.string().max(16000).optional(),
    cleanupWorktree: z.boolean().optional(),
    allowBlockedAccept: z.boolean().optional(),
    note: z.string().max(4000).optional(),
  }),
  output: runOutput,
});

export const factoryRequestChangesRpc = defineRpc({
  name: "factory.request-changes",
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

export const factoryDiscardRunRpc = defineRpc({
  name: "factory.discard-run",
  input: z.object({
    runId: z.string().min(1),
    expectedRevision: nonNegativeInt,
    reason: z.string().trim().max(1000).optional(),
    cleanupWorktree: z.boolean().optional(),
  }),
  output: runOutput,
});

export const factoryControlRunRpc = defineRpc({
  name: "factory.control-run",
  input: z.object({
    runId: z.string().min(1),
    expectedRevision: nonNegativeInt,
    action: FactoryControlActionSchema,
    evidenceOnly: z.boolean().optional(),
    preserveChanges: z.boolean().optional(),
    note: z.string().max(2000).optional(),
  }),
  output: runOutput,
});

export const factorySyncPrStatusRpc = defineRpc({
  name: "factory.sync-pr-status",
  input: z.object({
    runId: z.string().min(1),
  }),
  output: z.object({
    run: FactoryRunSchema,
    changed: z.boolean(),
    summary: z.string(),
  }),
});

export const factorySyncRemoteHeadRpc = defineRpc({
  name: "factory.sync-remote-head",
  input: z.object({
    runId: z.string().min(1),
    expectedRevision: nonNegativeInt,
  }),
  output: runOutput,
});

export const factoryCloseExternalPrRpc = defineRpc({
  name: "factory.close-external-pr",
  input: z.object({
    runId: z.string().min(1),
    expectedRevision: nonNegativeInt,
    outcome: z.enum(["merged", "closed"]),
    note: z.string().trim().max(1000).optional(),
  }),
  output: runOutput,
});

export const factoryRunChecksRpc = defineRpc({
  name: "factory.run-checks",
  input: z.object({
    runId: z.string().min(1),
    repoId: z.string().trim().min(1).optional(),
    command: z.string().trim().min(1).optional(),
    withPreview: z.boolean().optional(),
  }),
  output: z.object({
    run: FactoryRunSchema,
    checkRun: FactoryCheckRunSchema.nullable().optional(),
  }),
});

const FactoryBatchRunIdsSchema = z.array(z.string().trim().min(1)).min(1).max(50);
export const FactoryDiscardRunsInputSchema = z.strictObject({
  runIds: FactoryBatchRunIdsSchema,
  archiveAfterDiscard: z.boolean().optional(),
  allowDirtyWorktree: z.boolean().optional(),
  reason: z.string().trim().max(1000).optional(),
});

const FactoryBatchSkipReasonSchema = z.enum([
  "not_found", "already_terminal", "running", "active_remote_step",
  "active_preview_sync", "dirty_worktree", "worktree_check_failed",
]);
const FactoryBatchSkipSchema = z.object({ runId: z.string(), reason: FactoryBatchSkipReasonSchema });
const FactoryWorktreeSafetySchema = z.object({
  worktreeStatus: z.enum(["missing", "clean", "dirty", "unknown"]),
  dirtyFileCount: nonNegativeInt.optional(),
});
const FactoryRunSafetySchema = FactoryWorktreeSafetySchema.extend({
  runId: z.string(),
  skipReason: FactoryBatchSkipReasonSchema.optional(),
});

export const factoryInspectRunWorktreesRpc = defineRpc({
  name: "factory.inspect-run-worktrees",
  input: z.object({ runIds: FactoryBatchRunIdsSchema }),
  output: z.object({ items: z.array(FactoryRunSafetySchema) }),
});

export const factoryDiscardRunsRpc = defineRpc({
  name: "factory.discard-runs",
  input: FactoryDiscardRunsInputSchema,
  output: z.object({
    discardedIds: strings,
    skippedIds: strings,
    skipped: z.array(FactoryBatchSkipSchema),
    runs: z.array(FactoryRunSchema),
  }),
});

export type FactoryDiscardRunsInput = z.infer<typeof FactoryDiscardRunsInputSchema>;
export type FactoryDiscardRunsResult = z.infer<typeof factoryDiscardRunsRpc.output>;
export type FactoryBatchSkipReason = z.infer<typeof FactoryBatchSkipReasonSchema>;
export type FactoryBatchSkip = z.infer<typeof FactoryBatchSkipSchema>;
export type FactoryWorktreeSafety = z.infer<typeof FactoryWorktreeSafetySchema>;
export type FactoryRunSafety = z.infer<typeof FactoryRunSafetySchema>;

export function isFactoryPermissionWaiting(
  run: Pick<FactoryRun, "status" | "phase"> & Partial<Pick<FactoryRun, "events" | "permissionWaitingAgentIds">>,
): boolean {
  if (run.status !== "running" || isFactoryTerminalPhase(run.phase)) return false;
  if (run.permissionWaitingAgentIds !== undefined) {
    return run.permissionWaitingAgentIds.length > 0;
  }
  const latest = run.events?.at(-1);
  return latest?.phase === run.phase && latest.kind === "permission_waiting";
}

export function isFactoryWaitingRun(run: Pick<FactoryRun, "archivedAt" | "phase" | "status">): boolean {
  return !run.archivedAt && !isFactoryTerminalPhase(run.phase) && isFactoryActiveStatus(run.status) && run.status !== "running";
}

export const factoryDeleteRunsRpc = defineRpc({
  name: "factory.delete-runs",
  input: z.object({
    runIds: z.array(z.string().min(1)).min(1).max(50),
    protectPendingWorktrees: z.boolean().optional(),
  }),
  output: z.object({
    deletedIds: strings,
    skippedIds: strings,
    skipped: z.array(FactoryBatchSkipSchema).optional(),
  }),
});

export const factoryArchiveRunsRpc = defineRpc({
  name: "factory.archive-runs",
  input: z.object({
    runIds: z.array(z.string().min(1)).min(1).max(50),
    archived: z.boolean().default(true),
  }),
  output: z.object({
    runs: z.array(FactoryRunSchema),
    archivedIds: strings,
    skippedIds: strings,
  }),
});

export const factoryGetDiffRpc = defineRpc({
  name: "factory.get-diff",
  input: z.object({
    runId: z.string().min(1),
    repoId: z.string().trim().min(1).optional(),
  }),
  output: FactoryDiffSchema,
});

export const factoryGetSessionDetailRpc = defineRpc({
  name: "factory.get-session-detail",
  input: z.object({
    runId: z.string().min(1),
    agentId: z.string().min(1),
    limit: z.number().int().min(1).max(200).optional(),
  }),
  output: FactorySessionDetailSchema,
});

export const factoryProbeDockerRpc = defineRpc({
  name: "factory.probe-docker",
  input: z.object({
    env: FactoryDockerEnvSchema,
  }),
  output: z.object({
    result: FactoryDockerProbeResultSchema,
  }),
});

export const factoryDeployStagingRpc = defineRpc({
  name: "factory.deploy-staging",
  input: z.object({
    runId: z.string().min(1),
    repoId: z.string().trim().min(1).optional(),
    stagingEnvId: z.string().trim().min(1).optional(),
  }),
  output: z.object({
    run: FactoryRunSchema,
    deployment: FactoryPreviewSchema,
  }),
});

export type FactorySnapshotInput = z.infer<typeof factorySnapshotRpc.input>;
export type FactoryWatchInput = z.infer<typeof factoryWatchSubscription.input>;
export type FactoryStartRunInput = z.infer<typeof factoryStartRunRpc.input>;
export type FactoryApprovePlanInput = z.infer<typeof factoryApprovePlanRpc.input>;
export type FactoryRevisePlanInput = z.infer<typeof factoryRevisePlanRpc.input>;
export type FactoryAcceptRunInput = z.infer<typeof factoryAcceptRunRpc.input>;
export type FactoryRequestChangesInput = z.infer<typeof factoryRequestChangesRpc.input>;
export type FactoryDiscardRunInput = z.infer<typeof factoryDiscardRunRpc.input>;
export type FactoryControlRunInput = z.infer<typeof factoryControlRunRpc.input>;
export type FactorySyncPrStatusInput = z.infer<typeof factorySyncPrStatusRpc.input>;
export type FactorySyncPrStatusResult = z.infer<typeof factorySyncPrStatusRpc.output>;
export type FactorySyncRemoteHeadInput = z.infer<typeof factorySyncRemoteHeadRpc.input>;
export type FactoryCloseExternalPrInput = z.infer<typeof factoryCloseExternalPrRpc.input>;
export type FactoryRunChecksInput = z.infer<typeof factoryRunChecksRpc.input>;
export type FactoryDeleteRunsInput = z.infer<typeof factoryDeleteRunsRpc.input>;
export type FactoryArchiveRunsInput = z.infer<typeof factoryArchiveRunsRpc.input>;
export type FactoryGetDiffInput = z.infer<typeof factoryGetDiffRpc.input>;
export type FactoryGetSessionDetailInput = z.infer<typeof factoryGetSessionDetailRpc.input>;
export type FactoryProbeDockerInput = z.infer<typeof factoryProbeDockerRpc.input>;
export type FactoryDeployStagingInput = z.infer<typeof factoryDeployStagingRpc.input>;

export const FACTORY_LOCAL_CHECKS = [
  "git status --short",
  "git diff --stat",
  "git diff --check",
  "git diff",
  "npm run check",
  "npm test",
  "node --test",
] as const;

export type FactoryRole = "supervisor" | "architect" | "lead" | "developer" | "tester" | "reviewer" | "ops";
export const FACTORY_ROLE_LABELS: Record<FactoryRole, string> = {
  supervisor: "主管",
  architect: "架构",
  lead: "主程",
  developer: "开发",
  tester: "测试",
  reviewer: "评审",
  ops: "运维",
};

export type FactoryStageId =
  | "intake"
  | "design"
  | "implement"
  | "test"
  | "rework"
  | "deliver"
  | "release_gate"
  | "review"
  | "close_gate"
  | "closing"
  | "completed";

export const FACTORY_STAGE_META: Record<FactoryStageId, {
  title: string;
  defaultRole: FactoryRole;
  isGate?: boolean;
  isTerminal?: boolean;
}> = {
  intake: { title: "需求入场", defaultRole: "supervisor" },
  design: { title: "设计分析", defaultRole: "architect" },
  implement: { title: "研发实现", defaultRole: "developer" },
  test: { title: "测试验收", defaultRole: "tester" },
  rework: { title: "返工修复", defaultRole: "developer" },
  deliver: { title: "内部交付", defaultRole: "supervisor" },
  release_gate: { title: "确认发布", defaultRole: "supervisor", isGate: true },
  review: { title: "代码评审", defaultRole: "reviewer" },
  close_gate: { title: "合并与收尾", defaultRole: "supervisor", isGate: true },
  closing: { title: "执行合并清理", defaultRole: "supervisor" },
  completed: { title: "已完成", defaultRole: "supervisor", isTerminal: true },
};

const TestModeSchema = z.enum(["off", "shadow", "reads", "verify"]);
export type TestMode = z.infer<typeof TestModeSchema>;
const TestAssessmentSchema = z.object({
  mode: TestModeSchema,
  category: z.enum(["git", "source", "evidence", "verification", "other"]),
  eligible: z.boolean(),
});
export type TestAssessment = z.infer<typeof TestAssessmentSchema>;

const MergeTargetSchema = z.object({
  platform: FactoryPrPlatformSchema.optional(),
  origin: z.string().optional(),
  reviewUrl: z.string().optional(),
  issue: z.object({
    platform: FactoryPrPlatformSchema,
    repo: z.string(),
    number: z.number().int().positive(),
    url: z.string(),
  }).nullable().optional(),
  repo: z.string().regex(/^[\w-]+\/[\w-][\w.-]*$/),
  number: z.number().int().positive(),
  sha: z.string().regex(/^[a-f0-9]{40}$/),
  reviewId: z.string().regex(/^[1-9]\d*$/),
});
export type MergeTarget = z.infer<typeof MergeTargetSchema>;

export function mergeConfirmation(target?: MergeTarget): string {
  if (!target?.origin || target.issue === undefined) return "未核实合并目标，仅可进入人工核对，不授权自动合并。";
  return [
    "仓库 " + target.origin + "/" + target.repo,
    "PR #" + target.number,
    "Head SHA " + target.sha,
    "评审 ID " + target.reviewId,
    target.issue ? "关联 Issue " + target.issue.url : "无关联 Issue",
    ...(target.platform === "gitea" ? ["Gitea 仅回读合并状态，合并操作须人工执行。"] : []),
  ].join("\n");
}

export const FACTORY_ENV_TARGETS = ["auto", "local", "remote-docker", "mac-local"] as const;
export const FactoryEnvTargetSchema = z.enum(FACTORY_ENV_TARGETS);
export type FactoryEnvTarget = z.infer<typeof FactoryEnvTargetSchema>;

export const FACTORY_PREVIEW_MODES = ["local", "remote-docker"] as const;
export const FactoryPreviewModeSchema = z.enum(FACTORY_PREVIEW_MODES);
export type FactoryPreviewMode = z.infer<typeof FactoryPreviewModeSchema>;

export const FactoryPreviewEnvSchema = z.object({
  target: FactoryEnvTargetSchema,
  kind: z.enum(["url", "vnc", "local-app"]).default("url"),
  status: z.enum(["idle", "syncing", "building", "ready", "failed", "released"]),
  leaseId: nullableString.default(null),
  previewUrl: nullableString.default(null),
  localLaunchTarget: nullableString.default(null),
  cleanVmId: nullableString.default(null),
  cleanVncUrl: nullableString.default(null),
  hotReload: z.boolean().default(false),
  remoteHost: nullableString.default(null),
  remoteBaseDir: nullableString.default(null),
  composeFile: nullableString.default(null),
  durationMs: nonNegativeInt.nullable().default(null),
  syncedAt: nullableString.default(null),
  expiresAt: nullableString.default(null),
  lastError: nullableString.default(null),
});
export type FactoryPreviewEnv = z.infer<typeof FactoryPreviewEnvSchema>;

export const FactoryTestReportSchema = z.object({
  status: z.enum(["passed", "failed", "running", "skipped"]),
  tier: z.enum(["fast", "e2e", "visual", "clean-vm"]).default("fast"),
  passed: nonNegativeInt.default(0),
  failed: nonNegativeInt.default(0),
  skipped: nonNegativeInt.default(0),
  durationMs: nonNegativeInt.nullable().default(null),
  summary: z.string().default(""),
  failedCases: z.array(z.string()).max(10).default([]),
  consoleErrors: nonNegativeInt.default(0),
  http5xxCount: nonNegativeInt.default(0),
  reportUrl: nullableString.default(null),
  videoUrl: nullableString.default(null),
  updatedAt: z.string(),
});
export type FactoryTestReport = z.infer<typeof FactoryTestReportSchema>;

export const FactoryReleaseStatusSchema = z.object({
  kind: z.enum(["demo-url", "download-url"]).default("demo-url"),
  url: nullableString.default(null),
  status: z.enum(["unknown", "promoting", "live", "failed"]).default("unknown"),
  deployedSha: nullableString.default(null),
  targetSha: nullableString.default(null),
  versionLabel: nullableString.default(null),
  pendingReleaseId: nullableString.default(null),
  releaseHost: nullableString.default(null),
  releaseBaseDir: nullableString.default(null),
  releaseProjectSlug: nullableString.default(null),
  healthUrl: nullableString.default(null),
  shaField: nullableString.default(null),
  durationMs: nonNegativeInt.nullable().default(null),
  checkedAt: nullableString.default(null),
  lastError: nullableString.default(null),
});
export type FactoryReleaseStatus = z.infer<typeof FactoryReleaseStatusSchema>;

export const FactoryRemoteSettingsSchema = z.object({
  previewEnabled: z.boolean().default(true),
  previewRuntimeMode: FactoryPreviewModeSchema.default("local"),
  remoteDockerHost: z.string().default(""),
  remotePreviewDomain: z.string().default(""),
  remoteNetworkName: z.string().default(""),
  remoteBaseDir: z.string().default("/var/tmp/paseo-factory-runs"),
  releaseDockerHost: z.string().default(""),
  releaseBaseDir: z.string().default("~/paseo-factory-releases"),
  releaseAutoPromote: z.boolean().default(true),
  lumeApiUrl: z.string().default("http://127.0.0.1:7777"),
  previewAutoSync: z.boolean().default(true),
  previewTtlMinutes: z.number().int().min(10).max(1440).default(120),
});
export type FactoryRemoteSettings = z.infer<typeof FactoryRemoteSettingsSchema>;

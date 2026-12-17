import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const FACTORY_LOCAL_CHECKS = [
  "git status --short", "git diff --stat", "git diff --check", "git diff", "npm run check", "npm test", "node --test",
] as const;

export const FACTORY_PROVIDER_ID = "software-factory";
export const FACTORY_PANEL_ID = "software-factory";
export const FACTORY_SCREEN_ID = "software-factory-hub";
export const FACTORY_SETTINGS_ID = "software-factory";
export const FACTORY_TIMELINE_KIND = "software-factory-run";
export const FACTORY_TIMELINE_VERSION = 1;

export const FACTORY_ROLES = [
  "supervisor", "architect", "lead", "developer", "tester", "reviewer", "ops",
] as const;
export const FactoryRoleSchema = z.enum(FACTORY_ROLES);
export type FactoryRole = z.infer<typeof FactoryRoleSchema>;
export const FACTORY_ROLE_LABELS: Record<FactoryRole, string> = {
  supervisor: "主管",
  architect: "架构",
  lead: "主程",
  developer: "开发",
  tester: "测试",
  reviewer: "评审",
  ops: "运维",
};

const nullableString = z.string().nullable();
const strings = z.array(z.string());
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

export const FACTORY_TEMPLATE_IDS = ["standard-delivery", "quick-fix"] as const;
export const FactoryTemplateIdSchema = z.enum(FACTORY_TEMPLATE_IDS);
export type FactoryTemplateId = z.infer<typeof FactoryTemplateIdSchema>;
export type FactoryTemplate = {
  id: FactoryTemplateId;
  label: string;
  description: string;
  skipDesignByDefault: boolean;
};
export const FACTORY_TEMPLATES: readonly FactoryTemplate[] = [
  {
    id: "standard-delivery",
    label: "标准交付",
    description: "先分析设计，再实现、验收并提交评审。",
    skipDesignByDefault: false,
  },
  {
    id: "quick-fix",
    label: "快速修复",
    description: "默认跳过设计，保留测试、发布确认与合并确认。",
    skipDesignByDefault: true,
  },
];

export const FACTORY_GATE_POLICIES = ["strict-gates", "step-by-step"] as const;
export const FactoryGatePolicySchema = z.enum(FACTORY_GATE_POLICIES);
export type FactoryGatePolicy = z.infer<typeof FactoryGatePolicySchema>;
export const FACTORY_GATE_POLICY_LABELS: Record<FactoryGatePolicy, string> = {
  "strict-gates": "自动开发 · 关键节点确认",
  "step-by-step": "逐步确认",
};
export const FACTORY_ISSUE_TRACKERS = ["auto", "github", "gitea", "none"] as const;
export const FactoryIssueTrackerModeSchema = z.enum(FACTORY_ISSUE_TRACKERS);
export type FactoryIssueTrackerMode = z.infer<typeof FactoryIssueTrackerModeSchema>;
export const FACTORY_ISSUE_TRACKER_LABELS: Record<FactoryIssueTrackerMode, string> = {
  auto: "自动按 git remote 识别",
  github: "仅 GitHub（gh）",
  gitea: "仅 Gitea（gt）",
  none: "不创建 Issue",
};
export const FactoryIssuePlatformSchema = z.enum(["github", "gitea"]);
export type FactoryIssuePlatform = z.infer<typeof FactoryIssuePlatformSchema>;
export const FactoryRepoVisibilitySchema = z.enum(["public", "private", "unknown"]);
export type FactoryRepoVisibility = z.infer<typeof FactoryRepoVisibilitySchema>;

export const FACTORY_STAGE_IDS = [
  "intake", "design", "implement", "test", "rework", "deliver", "release_gate",
  "review", "close_gate", "closing", "completed",
] as const;
export const FactoryStageIdSchema = z.enum(FACTORY_STAGE_IDS);
export type FactoryStageId = z.infer<typeof FactoryStageIdSchema>;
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

export const FactoryStageStatusSchema = z.enum([
  "pending", "running", "passed", "rework", "waiting_gate", "skipped", "failed", "canceled",
]);
export type FactoryStageStatus = z.infer<typeof FactoryStageStatusSchema>;
export const FactoryRunStatusSchema = z.enum([
  "running", "waiting_gate", "stopping", "stop_unconfirmed", "paused", "completed", "failed", "canceled",
]);
export type FactoryRunStatus = z.infer<typeof FactoryRunStatusSchema>;
export const FactoryGateKindSchema = z.enum([
  "release", "close", "rework_escalation", "stage_approval", "manual_intervention", "issue_confirm",
]);
export type FactoryGateKind = z.infer<typeof FactoryGateKindSchema>;
export const FactoryIssueTargetSchema = z.object({
  issuePlatform: FactoryIssuePlatformSchema,
  host: z.string().min(1),
  slug: z.string().min(1),
  repoVisibility: FactoryRepoVisibilitySchema,
  title: z.string(),
  body: z.string(),
});
export type FactoryIssueTarget = z.infer<typeof FactoryIssueTargetSchema>;
export const FactoryReviewStateSchema = z.enum(["open", "closed", "merged"]);
const MergeTargetSchema = z.object({
  platform: FactoryIssuePlatformSchema.optional(),
  origin: z.string().optional(),
  reviewUrl: z.string().optional(),
  issue: z.object({
    platform: FactoryIssuePlatformSchema,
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

export function mergeConfirmation(target?: MergeTarget) {
  if (!target?.origin || target.issue === undefined) return "未核实合并目标，仅可进入人工核对，不授权自动合并。";
  return ["仓库 " + target.origin + "/" + target.repo, "PR #" + target.number, "Head SHA " + target.sha,
    "评审 ID " + target.reviewId, target.issue ? "关联 Issue " + target.issue.url : "无关联 Issue",
    ...(target.platform === "gitea" ? ["Gitea 仅回读合并状态，合并操作须人工执行。"] : [])].join("\n");
}

export const FactoryGateSchema = z.object({
  id: z.string(),
  kind: FactoryGateKindSchema,
  stageId: FactoryStageIdSchema,
  nextStageId: FactoryStageIdSchema.nullable(),
  title: z.string(),
  summary: z.string(),
  createdAt: z.string(),
  mergeTarget: MergeTargetSchema.optional(),
  issueTarget: FactoryIssueTargetSchema.optional(),
  reviewState: FactoryReviewStateSchema.optional(),
  allowCleanupToggle: z.boolean(),
});
export type FactoryGate = z.infer<typeof FactoryGateSchema>;
export function reviewStopped(gate: FactoryGate) {
  return gate.reviewState === "closed" || gate.reviewState === "merged";
}

export function canRejectRework(gate: FactoryGate) {
  return gate.kind !== "issue_confirm" && gate.kind !== "rework_escalation" &&
    gate.stageId !== "intake" && gate.stageId !== "design";
}

export function isTimeoutGate(gate: Pick<FactoryGate, "kind" | "title" | "summary"> | null | undefined) {
  return gate?.kind === "manual_intervention" &&
    gate.title === "阶段失败，请人工处理" &&
    /(?:^|[\s：:])timeout(?:\b|$)/i.test(gate.summary);
}

export const FactoryAgentPermissionSchema = z.object({
  eventKey: z.string().optional(),
  permissionId: z.string(),
  agentId: z.string(),
  role: FactoryRoleSchema,
  name: z.string(),
  title: z.string(),
  description: nullableString,
});
export type FactoryAgentPermission = z.infer<typeof FactoryAgentPermissionSchema>;

const testMode = z.enum(["off", "shadow", "reads", "verify"]);
export type TestMode = z.infer<typeof testMode>;
const testAssessment = z.object({
  mode: testMode, category: z.enum(["git", "source", "evidence", "verification", "other"]), eligible: z.boolean(),
});
export type TestAssessment = z.infer<typeof testAssessment>;

const permissionEvent = z.object({
  test: testAssessment.optional(),
  key: z.string().regex(/^[a-f0-9]{64}$/),
  stage: FactoryStageIdSchema,
  role: FactoryRoleSchema,
  observedAt: z.string(),
  review: z.enum(["allow", "deny", "manual", "skipped"]).optional(),
  reason: z.string().regex(/^[a-z_]{1,40}$/).optional(),
  manualAt: z.string().optional(),
  notificationAttempts: z.number().int().nonnegative().optional(),
  notification: z.enum(["unknown", "claimed", "sent", "suppressed", "deduplicated", "failed"]).optional(),
  panelAt: z.string().optional(),
  timelineAt: z.string().optional(),
  response: z.enum(["allow", "deny"]).optional(),
  respondedAt: z.string().optional(),
});
export type PermissionEvent = z.infer<typeof permissionEvent>;

export const FACTORY_ENV_TARGETS = ["auto", "local", "remote-docker", "mac-local"] as const;
export const FactoryEnvTargetSchema = z.enum(FACTORY_ENV_TARGETS);
export type FactoryEnvTarget = z.infer<typeof FactoryEnvTargetSchema>;
export const FACTORY_ENV_TARGET_LABELS: Record<FactoryEnvTarget, string> = {
  auto: "自动按项目识别",
  local: "本机内置引擎",
  "remote-docker": "远端 Docker (SSH)",
  "mac-local": "Mac 本机 / Lume",
};
export const FACTORY_PREVIEW_MODES = ["local", "remote-docker"] as const;
export const FactoryPreviewModeSchema = z.enum(FACTORY_PREVIEW_MODES);
export type FactoryPreviewMode = z.infer<typeof FactoryPreviewModeSchema>;
export const FACTORY_PREVIEW_MODE_LABELS: Record<FactoryPreviewMode, string> = {
  local: "本机内置引擎（默认 · 零配置）",
  "remote-docker": "远端 Docker 主机（原生 SSH 直连）",
};

export const FactoryArtifactsSchema = z.object({
  changedFiles: strings,
  verificationCommands: strings,
  commitSha: nullableString,
  prUrl: nullableString,
  reviewUrl: nullableString,
  previewUrl: nullableString.optional(),
  reportUrl: nullableString.optional(),
  videoUrl: nullableString.optional(),
});
export type FactoryArtifacts = z.infer<typeof FactoryArtifactsSchema>;
const count = z.number().int().nonnegative();
const reworkLimit = z.number().int().min(1).max(10);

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
  durationMs: count.nullable().default(null),
  syncedAt: nullableString.default(null),
  expiresAt: nullableString.default(null),
  lastError: nullableString.default(null),
});
export type FactoryPreviewEnv = z.infer<typeof FactoryPreviewEnvSchema>;

export const FactoryTestReportSchema = z.object({
  status: z.enum(["passed", "failed", "running", "skipped"]),
  tier: z.enum(["fast", "e2e", "visual", "clean-vm"]).default("fast"),
  passed: count.default(0),
  failed: count.default(0),
  skipped: count.default(0),
  durationMs: count.nullable().default(null),
  summary: z.string().default(""),
  failedCases: z.array(z.string()).max(10).default([]),
  consoleErrors: count.default(0),
  http5xxCount: count.default(0),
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
  durationMs: count.nullable().default(null),
  checkedAt: nullableString.default(null),
  lastError: nullableString.default(null),
});
export type FactoryReleaseStatus = z.infer<typeof FactoryReleaseStatusSchema>;
export const FactoryStageRecordSchema = z.object({
  termId: z.string().min(1).optional(),
  id: FactoryStageIdSchema,
  title: z.string(),
  role: FactoryRoleSchema,
  status: FactoryStageStatusSchema,
  attempt: count,
  clientMessageId: z.string().optional(),
  testPromptHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  reworkRound: count,
  agentId: nullableString,
  profileName: nullableString,
  startedAt: nullableString,
  finishedAt: nullableString,
  summary: nullableString,
  findings: strings,
  confirmedMerge: MergeTargetSchema.optional(),
  artifacts: FactoryArtifactsSchema,
  error: nullableString,
});
export type FactoryStageRecord = z.infer<typeof FactoryStageRecordSchema>;

export const FactoryRoleAgentSchema = z.object({
  botId: z.string().min(1).optional(),
  appointmentId: z.string().min(1).optional(),
  termId: z.string().min(1).optional(),
  role: FactoryRoleSchema,
  agentId: z.string(),
  profileId: nullableString,
  profileName: z.string(),
  provider: z.string(),
  model: z.string(),
  status: z.string(),
  updatedAt: z.string(),
});
export type FactoryRoleAgent = z.infer<typeof FactoryRoleAgentSchema>;
const commandReceipt = z.object({
  id: z.string().min(1),
  source: z.enum(["panel", "confirmed_prompt", "interrupt"]),
  action: z.enum(["start", "supplement", "specialist", "scope", "redirect", "hold", "retest", "pause", "resume", "retry_stage", "cancel", "skip_stage", "complete_verified", "finish_handoff", "abandon_handoff"]),
});
export type FactoryCommandReceipt = z.infer<typeof commandReceipt>;
export const FactoryHistoryEntrySchema = z.object({
  command: commandReceipt.optional(),
  termId: z.string().min(1).optional(),
  id: z.string(),
  at: z.string(),
  stageId: FactoryStageIdSchema,
  role: FactoryRoleSchema,
  event: z.string(),
  explicitNote: z.boolean().optional(),
  detail: z.string(),
  agentId: nullableString,
});
export type FactoryHistoryEntry = z.infer<typeof FactoryHistoryEntrySchema>;

export const FactoryImplementerRoleSchema = z.enum(["developer", "lead"]);
export type FactoryImplementerRole = z.infer<typeof FactoryImplementerRoleSchema>;
const appointmentAction = z.enum(["hire", "dismiss", "inherit"]);
export const FactoryRunSchema = z.object({
  pendingHandoff: z.object({
    id: z.string().min(1), role: FactoryRoleSchema, action: appointmentAction, version: count,
    termId: z.string().optional(),
    candidate: FactoryProfileInfoSchema.pick({ id: true, name: true, provider: true, model: true }).optional(),
  }).optional(),
  permissionEvents: z.array(permissionEvent).optional(),
  permissionVersion: count.optional(),
  revision: count.default(0),
  skippedCoreStages: z.array(z.enum(["implement", "test"])).default([]),
  id: z.string(),
  workspaceId: z.string(),
  workspaceName: z.string(),
  projectName: z.string(),
  projectId: z.string().min(1).optional(),
  cwd: z.string(),
  factoryName: z.string().optional(),
  reviewLocalChecks: z.boolean().optional(),
  reviewStageActions: z.boolean().optional(),
  title: z.string(),
  requirement: z.string(),
  templateId: FactoryTemplateIdSchema,
  gatePolicy: FactoryGatePolicySchema,
  status: FactoryRunStatusSchema,
  currentStageId: FactoryStageIdSchema,
  currentRole: FactoryRoleSchema,
  activeAgentId: nullableString,
  providerAgentId: nullableString,
  reworkCount: count,
  maxAutoRework: reworkLimit,
  implementerRole: FactoryImplementerRoleSchema,
  skipDesign: z.boolean(),
  acceptanceCriteria: strings,
  designNotes: nullableString,
  deliveryReport: nullableString,
  prTitle: nullableString,
  prBody: nullableString,
  prUrl: nullableString,
  reviewUrl: nullableString,
  specialist: z.object({
    stage: FactoryStageIdSchema, design: FactoryStageRecordSchema, gate: FactoryGateSchema.nullable(),
  }).optional(),
  issueRounds: z.array(z.object({
    stage: FactoryStageIdSchema, at: z.string(), found: z.array(z.string()),
    source: z.literal("manual").optional(),
    closed: z.array(z.string()), evidence: z.array(z.string()),
  })).optional(),
  limitedFix: z.array(z.string()).optional(),
  remotePrObserved: z.boolean().optional(),
  reviewRepository: z.union([z.literal("local"), z.literal("unknown"), z.string().regex(/^[a-f0-9]{64}$/)]).optional(),
  localDelivery: z.enum(["local", "remote", "clear", "unknown"]).optional(),
  stopIntent: z.enum(["pause", "cancel"]).optional(),
  revokedTerms: z.array(z.string().min(1)).optional(),
  stoppedAttempt: z.boolean().optional(),
  detached: z.boolean().optional(),
  issueSubmissionPending: z.boolean().optional(),
  pendingGate: FactoryGateSchema.nullable(),
  pendingPermission: FactoryAgentPermissionSchema.nullable().default(null),
  stages: z.array(FactoryStageRecordSchema),
  roleAgents: z.partialRecord(FactoryRoleSchema, FactoryRoleAgentSchema),
  history: z.array(FactoryHistoryEntrySchema),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: nullableString,
  cleanupWorktreeOnClose: z.boolean(),
  issueCreationEnabled: z.boolean().default(true),
  issueTrackerMode: FactoryIssueTrackerModeSchema.default("auto"),
  issuePlatform: FactoryIssuePlatformSchema.nullable().default(null),
  requestedIssueNumber: z.number().int().positive().nullable().optional(),
  issueNumber: z.number().int().positive().nullable().default(null),
  issueUrl: nullableString.default(null),
  issueRepoVisibility: FactoryRepoVisibilitySchema.nullable().default(null),
  issueDraftTitle: nullableString.default(null),
  issueDraftBody: nullableString.default(null),
  envTarget: FactoryEnvTargetSchema.default("auto"),
  previewEnv: FactoryPreviewEnvSchema.nullable().default(null),
  testReport: FactoryTestReportSchema.nullable().default(null),
  releaseStatus: FactoryReleaseStatusSchema.nullable().default(null),
});
export type FactoryRun = z.infer<typeof FactoryRunSchema>;

function sameMergeIssue(a: MergeTarget["issue"], b: MergeTarget["issue"]): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.platform === b.platform && a.repo === b.repo && a.number === b.number && a.url === b.url;
}

export function sameMergeTarget(a: MergeTarget | undefined, b: MergeTarget | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.platform === b.platform && a.origin === b.origin && a.reviewUrl === b.reviewUrl &&
    a.repo === b.repo && a.number === b.number && a.sha === b.sha && a.reviewId === b.reviewId &&
    sameMergeIssue(a.issue, b.issue);
}

export function pullRequest(value: string, review = false) {
  if (!/^https?:\/\/[^/?#@]+\/[^?#]+(?:#[^?#]+)?$/i.test(value) ||
      /[\s\\%\u0000-\u001f\u007f]|\/\.{1,2}\//.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const match = /^\/([\w.-]+)\/([\w.-]+)\/(pulls?)\/([1-9]\d*)$/.exec(url.pathname);
  if (!match || !Number.isSafeInteger(Number(match[4])) || url.username || url.password) return null;
  const anchor = match[3] === "pull" ? /^#pullrequestreview-[1-9]\d*$/ : /^#(?:issuecomment|pullrequestreview|pullreview|review)-[1-9]\d*$/;
  if (review ? !anchor.test(url.hash) : url.hash) return null;
  return url.origin + url.pathname;
}

export function legacyLookupFailure(run: FactoryRun, entry: FactoryRun["history"][number]) {
  return run.requestedIssueNumber === undefined && run.issueNumber !== null &&
    entry.event === "issue_bound" && entry.detail === "#" + run.issueNumber;
}

export function reviewPullTarget(run: FactoryRun) {
  const review = run.stages.find(item => item.id === "review");
  if (!review) return;
  const { prUrl, reviewUrl, commitSha } = review.artifacts;
  if (review.status !== "passed" || !prUrl || !reviewUrl || prUrl !== run.prUrl || reviewUrl !== run.reviewUrl ||
      !commitSha || !/^[a-f0-9]{40}$/.test(commitSha) || pullRequest(prUrl) !== prUrl ||
      pullRequest(reviewUrl, true) !== prUrl) return;
  const { origin, pathname } = new URL(prUrl);
  const [, owner, name, kind, number] = pathname.split("/");
  const platform = origin === "https://github.com" ? "github" : "gitea";
  if (kind !== (platform === "github" ? "pull" : "pulls") || !/^[\w-]+$/.test(owner) ||
      !/^[\w-][\w.-]*$/.test(name) || name.includes("..")) return;
  const repo = owner + "/" + name;
  const reviewId = reviewUrl.split("-").at(-1)!;
  return { platform, origin, repo, number: Number(number), sha: commitSha, reviewId, reviewUrl } as const;
}

export function reviewTarget(run: FactoryRun): MergeTarget | undefined {
  const pull = reviewPullTarget(run);
  if (!pull) return;
  const { platform, origin, repo } = pull;
  if (run.requestedIssueNumber != null && run.issueNumber !== run.requestedIssueNumber) return;
  const history = run.history.filter(entry => entry.event === "issue_created" ||
    (entry.event === "issue_bound" && !legacyLookupFailure(run, entry)));
  const failures = run.history.filter(entry => entry.event === "issue_lookup_failed");
  let issue: MergeTarget["issue"] = null;
  if (run.issueNumber !== null) {
    const url = origin + "/" + repo + "/issues/" + run.issueNumber;
    if (run.issuePlatform !== platform || run.issueUrl !== url || !history.length ||
        failures.some(entry => entry.detail !== url) ||
        history.some(entry => entry.detail !== "#" + run.issueNumber + " · " + url)) return;
    issue = { platform, repo, number: run.issueNumber, url };
  } else if (history.length || failures.length || run.issueUrl || (run.issuePlatform && run.issuePlatform !== platform)) return;
  const frozen = run.stages.find(item => item.id === "close_gate")?.confirmedMerge;
  if (frozen?.issue !== undefined && !sameMergeIssue(frozen.issue, issue)) return;
  return { ...pull, issue };
}

export function manualCompleteTarget(run: FactoryRun): MergeTarget | undefined {
  if (run.status === "completed" || run.status === "canceled") return;
  const closeGate = run.stages.find(item => item.id === "close_gate");
  const onClosing = run.currentStageId === "closing" && closeGate?.status === "passed" &&
    (!run.pendingGate || (run.pendingGate.kind === "manual_intervention" && run.pendingGate.stageId === "closing"));
  const onCloseGate = run.currentStageId === "close_gate" && run.status === "waiting_gate" &&
    run.pendingGate?.kind === "close" && run.pendingGate.stageId === "close_gate";
  if (!onClosing && !onCloseGate) return;
  const candidate = reviewTarget(run);
  if (!candidate) return;
  if (closeGate?.confirmedMerge && !sameMergeTarget(closeGate.confirmedMerge, candidate)) return;
  if (onCloseGate && run.pendingGate?.mergeTarget?.issue !== undefined &&
      !sameMergeTarget(run.pendingGate.mergeTarget, candidate)) return;
  return candidate;
}

export function reviewRetryRound(run: FactoryRun) {
  if (run.currentStageId !== "review") return;
  const stage = run.stages.find(item => item.id === "review");
  if (stage?.agentId) return stage.clientMessageId ?? stage.agentId;
}

export function canResumeGateWorker(run: FactoryRun): boolean {
  if (run.status !== "waiting_gate" || run.pendingGate?.kind !== "manual_intervention" ||
      run.pendingGate.stageId !== run.currentStageId || reviewStopped(run.pendingGate)) {
    return false;
  }
  const meta = FACTORY_STAGE_META[run.currentStageId];
  if (meta.isGate || meta.isTerminal) return false;
  const record = run.stages.find(item => item.id === run.currentStageId);
  return Boolean(
    record?.status === "failed" &&
    record.error &&
    record.agentId &&
    record.clientMessageId &&
    record.role === run.currentRole &&
    run.roleAgents[run.currentRole]?.agentId === record.agentId,
  );
}

function duplicatesTitle(candidate: string, title: string) {
  const clean = candidate.replace(/(?:\.\.\.|…)+$/, "").trim();
  return Boolean(clean && title && (clean === title || title.startsWith(clean)));
}

export function defaultFactoryName(run: Pick<FactoryRun, "workspaceName" | "projectName" | "title" | "id">) {
  const suffix = " · " + run.id.slice(0, 6);
  const title = run.title.trim();
  const workspace = run.workspaceName.trim();
  const project = run.projectName.trim();
  const base =
    (workspace && workspace !== title && (workspace === project || !duplicatesTitle(workspace, title)) ? workspace : "") ||
    (project && project !== title ? project : "") ||
    "软件工厂";
  return base.slice(0, 48 - suffix.length).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + suffix;
}

export function factoryDisplayName(run: FactoryRun) {
  const suffix = " · " + run.id.slice(0, 6);
  const legacy = (run.workspaceName || run.projectName) + suffix;
  const stored = run.factoryName?.trim();
  if (!stored || stored === legacy) return defaultFactoryName(run);
  if (stored.endsWith(suffix)) {
    const prefix = stored.slice(0, -suffix.length);
    if (prefix !== run.projectName.trim() && duplicatesTitle(prefix, run.title.trim())) {
      return defaultFactoryName(run);
    }
  }
  return stored;
}

export function factoryRunTitle(run: FactoryRun) {
  const name = factoryDisplayName(run);
  return name === run.title.trim() ? run.title : name + " · " + run.title;
}

const unfinishedWorker = z.object({
  workspaceId: z.string(), runId: z.string(), agentId: z.string(),
});
export type FactoryUnfinishedWorker = z.infer<typeof unfinishedWorker>;
const appointmentScope = z.enum(["factory", "project", "run"]);
const appointmentTiming = z.enum(["now", "next"]);
const bot = z.object({
  id: z.string().min(1), profileId: z.string().min(1), name: z.string(),
  provider: z.string().min(1), model: z.string().min(1),
});
export const FactoryAppointmentSchema = z.object({
  id: z.string().min(1), at: z.string().min(1), role: FactoryRoleSchema,
  scope: appointmentScope, target: z.string().min(1), action: appointmentAction,
  timing: appointmentTiming, automatic: z.boolean(), bot: bot.nullable(),
}).refine(item => (item.action === "hire") === Boolean(item.bot));
export type FactoryAppointment = z.infer<typeof FactoryAppointmentSchema>;

export function effectiveAppointment(
  history: readonly FactoryAppointment[], role: FactoryRole, run?: Pick<FactoryRun, "id" | "projectId">,
) {
  const latest = (scope: FactoryAppointment["scope"], target?: string) => {
    const entry = history.findLast(a => a.role === role && a.scope === scope && a.target === target);
    return entry?.action === "inherit" ? undefined : entry;
  };
  return latest("run", run?.id) ?? latest("project", run?.projectId) ?? latest("factory", "*");
}

export function appointedProfile(entry: FactoryAppointment, profiles: readonly FactoryProfileInfo[]) {
  const selected = entry.bot;
  return selected && profiles.find(p => p.id === selected.profileId &&
    p.provider === selected.provider && p.model === selected.model);
}

export const factoryAppointRpc = defineRpc({
  name: "factory.appoint",
  input: z.object({
    role: FactoryRoleSchema, scope: appointmentScope, action: appointmentAction, timing: appointmentTiming,
    provider: z.string().optional(), model: z.string().optional(),
    profileId: z.string().min(1).optional(), runId: z.string().min(1).optional(),
    expectedRevision: count.optional(), expectedVersion: count,
  }),
  output: z.object({ appointment: FactoryAppointmentSchema, message: z.string() }),
});
export type FactoryAppointInput = z.infer<typeof factoryAppointRpc.input>;

export const FactoryOverviewSnapshotSchema = z.object({
  appointments: z.array(FactoryAppointmentSchema).optional(),
  appointmentWarning: nullableString.optional(),
  storageWarning: nullableString.default(null),
  unfinishedWorkers: z.array(unfinishedWorker).default([]),
  runs: z.array(FactoryRunSchema),
  profiles: z.array(FactoryProfileInfoSchema),
  roleBindings: z.record(FactoryRoleSchema, nullableString),
  updatedAt: z.string(),
});
export type FactoryOverviewSnapshot = z.infer<typeof FactoryOverviewSnapshotSchema>;
export const FactoryTimelineDataSchema = z.object({
  runId: z.string(),
  workspaceId: z.string(),
  title: z.string(),
  status: FactoryRunStatusSchema,
  currentStageId: FactoryStageIdSchema,
  currentRole: FactoryRoleSchema,
  reworkCount: count,
  maxAutoRework: reworkLimit,
  summary: z.string(),
  pendingPermission: FactoryAgentPermissionSchema.nullable().default(null),
  skippedCoreStages: FactoryRunSchema.shape.skippedCoreStages,
  detached: z.boolean().optional(),
  pendingGateTitle: nullableString,
});
export type FactoryTimelineData = z.infer<typeof FactoryTimelineDataSchema>;

export const FACTORY_ADVISOR_TONES = ["imperial", "plain"] as const;
export const FactoryAdvisorToneSchema = z.enum(FACTORY_ADVISOR_TONES);
export type FactoryAdvisorTone = z.infer<typeof FactoryAdvisorToneSchema>;
export const FACTORY_ADVISOR_TONE_LABELS: Record<FactoryAdvisorTone, string> = {
  imperial: "司礼监崇祯风（拟票 / 朱批 / 启奏）",
  plain: "现代参谋风（直白简洁）",
};
export const FactoryAdvisoryActionSchema = z.enum([
  "approve", "reject_rework", "skip", "cancel", "complete_verified", "complete_local", "resume", "allow", "deny",
]);
export type FactoryAdvisoryAction = z.infer<typeof FactoryAdvisoryActionSchema>;
export const FactoryAdvisoryOptionSchema = z.object({
  action: FactoryAdvisoryActionSchema,
  label: z.string().min(1).max(80),
  reason: z.string().min(1).max(240),
  note: z.string().max(400).nullable().optional(),
});
export type FactoryAdvisoryOption = z.infer<typeof FactoryAdvisoryOptionSchema>;
export const FactoryAdvisorySchema = z.object({
  targetKey: z.string().min(1),
  tone: FactoryAdvisorToneSchema,
  verdict: z.string().min(1).max(240),
  recommendedAction: FactoryAdvisoryActionSchema,
  recommendedLabel: z.string().min(1).max(80),
  reason: z.string().min(1).max(320),
  risk: z.string().max(240).nullable().default(null),
  suggestedNote: z.string().max(400).nullable().default(null),
  alternatives: z.array(FactoryAdvisoryOptionSchema).max(2).default([]),
  source: z.enum(["model", "fallback"]),
  generatedAt: z.string(),
});
export type FactoryAdvisory = z.infer<typeof FactoryAdvisorySchema>;

export const FactorySettingsSchema = z.object({
  defaultTemplateId: FactoryTemplateIdSchema.default("standard-delivery"),
  defaultGatePolicy: FactoryGatePolicySchema.default("strict-gates"),
  maxAutoRework: reworkLimit.default(3),
  autoOpenPanel: z.boolean().default(true),
  cleanupWorktreeByDefault: z.boolean().default(true),
  createIssueByDefault: z.boolean().default(true),
  issueTrackerMode: FactoryIssueTrackerModeSchema.default("auto"),
  confirmPublicRepoIssue: z.boolean().default(true),
  projectTestModes: z.record(z.string().min(1), testMode).optional(),
  deduplicatePermissionNotifications: z.boolean().default(false),
  advisorEnabled: z.boolean().default(true),
  advisorAutoTrigger: z.boolean().default(false),
  advisorTone: FactoryAdvisorToneSchema.default("imperial"),
  roleProfileIds: z.partialRecord(FactoryRoleSchema, nullableString).default({}),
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
export type FactorySettings = z.infer<typeof FactorySettingsSchema>;
export const factorySettings = defineSettings({
  id: FACTORY_SETTINGS_ID,
  scope: "host",
  version: 1,
  schema: FactorySettingsSchema,
});

const workspaceFilter = z.object({ workspaceId: z.string().optional() });
const runOutput = z.object({ run: FactoryRunSchema });
export const factorySnapshotRpc = defineRpc({
  name: "factory.snapshot",
  input: workspaceFilter,
  output: FactoryOverviewSnapshotSchema,
});
export const factoryWatchSubscription = defineSubscription({
  name: "factory.watch",
  input: workspaceFilter,
  event: FactoryOverviewSnapshotSchema,
});
export const factoryStartRunRpc = defineRpc({
  name: "factory.start-run",
  input: z.object({
    workspaceId: z.string(),
    factoryName: z.string().trim().max(48).optional(),
    reviewLocalChecks: z.boolean().optional(),
    reviewStageActions: z.boolean().optional(),
    title: z.string().optional(),
    requirement: z.string().refine(value => value.trim().length > 0, "请提供文字需求"),
    templateId: FactoryTemplateIdSchema.optional(),
    gatePolicy: FactoryGatePolicySchema.optional(),
    maxAutoRework: reworkLimit.optional(),
    createIssue: z.boolean().optional(),
    issueTrackerMode: FactoryIssueTrackerModeSchema.optional(),
    issueNumber: z.number().int().positive().optional(),
    envTarget: FactoryEnvTargetSchema.optional(),
  }),
  output: runOutput,
});
export function canCompleteLocalDelivery(
  run: Pick<FactoryRun, "pendingGate" | "currentStageId" | "stages" | "prUrl"> & Partial<Pick<FactoryRun, "reviewUrl" | "remotePrObserved" | "history" | "localDelivery" | "reviewRepository">>,
): boolean {
  const gate = run.pendingGate;
  if (!gate || gate.stageId !== run.currentStageId) return false;
  const delivered = run.stages.find(item => item.id === "deliver")?.status === "passed";
  if (!delivered || run.localDelivery === "unknown" || run.prUrl || run.reviewUrl || run.remotePrObserved || gate.reviewState ||
      run.stages.some(item => item.artifacts?.prUrl || item.artifacts?.reviewUrl)) return false;
  const review = run.stages.find(item => item.id === "review");
  if (!review) return false;
  const reviewDispatched = review.attempt > 0 || review.agentId || review.clientMessageId ||
    run.history?.some(item => item.stageId === "review" && item.event === "agent_bound");
  if (reviewDispatched || run.reviewRepository || review.status === "failed") {
    const local = run.localDelivery === "local" && run.reviewRepository === "local";
    const clear = run.localDelivery === "clear" && run.reviewRepository?.length === 64;
    if (!local && !clear) return false;
  }
  if (gate.kind === "release" && gate.stageId === "release_gate") return true;
  return gate.kind === "manual_intervention" && gate.stageId === "review" && !run.prUrl;
}

export const factoryManageRpc = defineRpc({
  name: "factory.manage",
  input: z.object({ runId: z.string(), expectedRevision: count, text: z.string().trim().min(1).max(4000), confirmation: z.string().optional() }),
  output: z.object({ message: z.string(), confirmation: z.string().optional() }),
});
export type FactoryManageInput = z.infer<typeof factoryManageRpc.input>;

export const factoryResolveGateRpc = defineRpc({
  name: "factory.resolve-gate",
  input: z.object({
    expectedRevision: count.optional(),
    runId: z.string(),
    gateId: z.string().min(1),
    action: z.enum(["approve", "reject_rework", "skip", "cancel", "complete_verified", "complete_local", "resume", "recheck_delivery"]),
    note: z.string().optional(),
    publicNote: z.string().optional(),
    cleanupWorktree: z.boolean().optional(),
  }),
  output: runOutput,
});
const controlExpectation = {
  expectedStageId: FactoryStageIdSchema.optional(),
  expectedRevision: count.optional(),
};
export const factoryControlRunRpc = defineRpc({
  name: "factory.control-run",
  input: z.discriminatedUnion("action", [
    z.object({
      ...controlExpectation,
      runId: z.string(),
      checkedReviewRound: z.string().min(1).optional(),
      action: z.enum(["pause", "resume", "retry_stage", "cancel", "complete_verified", "finish_handoff", "abandon_handoff"]),
      note: z.string().optional(),
    }),
    z.object({
      ...controlExpectation,
      runId: z.string(),
      action: z.literal("skip_stage"),
      stageId: FactoryStageIdSchema,
      version: count,
      note: z.string().optional(),
    }),
  ]),
  output: runOutput,
});
export const factoryDeleteRunsRpc = defineRpc({
  name: "factory.delete-runs",
  input: z.object({
    runIds: z.array(z.string().min(1)).min(1).max(50),
  }),
  output: z.object({
    deletedIds: z.array(z.string()),
    skippedIds: z.array(z.string()),
  }),
});
export const factoryRespondPermissionRpc = defineRpc({
  name: "factory.respond-permission",
  input: z.object({
    eventKey: z.string().optional(),
    runId: z.string(),
    agentId: z.string(),
    permissionId: z.string().min(1),
    behavior: z.enum(["allow", "deny"]),
  }),
  output: runOutput,
});
export const factoryPermissionShownRpc = defineRpc({
  name: "factory.permission-shown",
  input: z.object({ runId: z.string(), key: z.string().regex(/^[a-f0-9]{64}$/), surface: z.enum(["panel", "timeline"]) }),
  output: z.object({ recorded: z.boolean() }),
});
export const factoryAdviseRpc = defineRpc({
  name: "factory.advise",
  input: z.object({
    runId: z.string(),
    targetKey: z.string().min(1).optional(),
    force: z.boolean().optional(),
    workspaceArchived: z.boolean().optional(),
  }),
  output: z.object({
    advisory: FactoryAdvisorySchema.nullable(),
  }),
});
export const factoryPreviewActionRpc = defineRpc({
  name: "factory.preview-action",
  input: z.object({
    runId: z.string(),
    action: z.enum(["sync", "verify", "clean_verify", "open_local", "promote_demo", "extend", "release", "refresh_release"]),
    tier: z.enum(["fast", "e2e", "visual", "clean-vm"]).optional(),
  }),
  output: runOutput,
});
export const factoryPreviewProbeRpc = defineRpc({
  name: "factory.preview-probe",
  input: z.object({
    mode: FactoryPreviewModeSchema,
    remoteDockerHost: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    summary: z.string(),
    details: strings,
  }),
});
export type FactoryStartRunInput = z.infer<typeof factoryStartRunRpc.input>;
export type FactoryResolveGateInput = z.infer<typeof factoryResolveGateRpc.input>;
export type FactoryControlRunInput = z.infer<typeof factoryControlRunRpc.input>;
export type FactoryDeleteRunsInput = z.infer<typeof factoryDeleteRunsRpc.input>;
export type FactoryRespondPermissionInput = z.infer<typeof factoryRespondPermissionRpc.input>;
export type FactoryAdviseInput = z.infer<typeof factoryAdviseRpc.input>;
export type FactoryPreviewActionInput = z.infer<typeof factoryPreviewActionRpc.input>;
export type FactoryPreviewProbeInput = z.infer<typeof factoryPreviewProbeRpc.input>;

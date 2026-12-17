import {
  defineAgentTool,
  type AgentToolDefinition,
  type AgentToolResult,
  type PluginHookContext,
  type PluginHookResult,
  type PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  FACTORY_RUN_LABEL,
  FACTORY_SLOT_LABEL,
  FactoryExecutionKindSchema,
  FactoryReviewVerdictSchema,
  FactoryRiskLevelSchema,
  FactorySlotSchema,
  type FactoryRun,
  type FactoryCheckRun,
  type FactoryDockerEnv,
  type FactoryExecutionKind,
  type FactoryPlan,
  type FactoryPreview,
  type FactoryProjectGroup,
  type FactoryReviewVerdict,
  type FactorySlot,
} from "../../shared/factory";

export const FACTORY_TOOL_NAMES = {
  submitPlan: "factory_submit_plan",
  runChecks: "factory_run_checks",
  submitBuild: "factory_submit_build",
  submitReview: "factory_submit_review",
  launchAutopilot: "factory_launch_autopilot",
  autopilotStatus: "factory_autopilot_status",
  deployStaging: "factory_deploy_staging",
  listDockerEnvs: "factory_list_docker_envs",
} as const;

export const FACTORY_AUTOPILOT_PROMPT_MARKER = "[paseo-plus:factory:autopilot]";
export const FACTORY_AUTOPILOT_SYSTEM_PROMPT = `${FACTORY_AUTOPILOT_PROMPT_MARKER}
When the user discusses a feature or fix in this conversation, propose clear design options first (prefer concise structured options).
Once the user approves a direction and wants full automated delivery, call ${FACTORY_TOOL_NAMES.launchAutopilot} with the approved plan so the headless pipeline handles isolated worktree creation, coding, host tests, Preview Docker deployment, PR creation (GitHub/Gitea), CI and cross-model PR review, auto-merge, and full cleanup (remote branch, local worktree, temp workspace, Preview container).
Use ${FACTORY_TOOL_NAMES.autopilotStatus} to check live queue progress, ${FACTORY_TOOL_NAMES.listDockerEnvs} to inspect Preview/Staging Docker environments, and ${FACTORY_TOOL_NAMES.deployStaging} ONLY when the user explicitly requests releasing a verified version to Staging.`;

export type FactoryToolName = (typeof FACTORY_TOOL_NAMES)[keyof typeof FACTORY_TOOL_NAMES];

export const FACTORY_LIMITS = {
  planSummaryMax: 80,
  planImpactMax: 30,
  planStepsMax: 4,
  planStepMaxChars: 60,
  planAcceptanceMax: 4,
  planAcceptanceMaxChars: 60,
  planQuestionsMax: 2,
  questionPromptMax: 60,
  questionOptionMax: 28,
  questionTradeoffMax: 50,
  buildSummaryMax: 60,
  reviewSummaryMax: 60,
  reviewAdvisoriesMax: 3,
} as const;

export const FACTORY_SLOT_TOOL_NAMES: Record<FactorySlot, readonly FactoryToolName[]> = {
  planner: [FACTORY_TOOL_NAMES.submitPlan],
  builder: [FACTORY_TOOL_NAMES.runChecks, FACTORY_TOOL_NAMES.submitBuild],
  reviewer: [FACTORY_TOOL_NAMES.runChecks, FACTORY_TOOL_NAMES.submitReview],
};

export const FACTORY_SLOT_PROMPT_MARKERS: Record<FactorySlot, string> = {
  planner: "[paseo-plus:factory:planner]",
  builder: "[paseo-plus:factory:builder]",
  reviewer: "[paseo-plus:factory:reviewer]",
};

export const FACTORY_SLOT_SYSTEM_PROMPTS: Record<FactorySlot, string> = {
  planner: `${FACTORY_SLOT_PROMPT_MARKERS.planner}
You are the Software Factory Planner for Stage 1 read-only investigation.
Investigate read-only first without editing code or running mutating git commands; verify repository/environment facts yourself instead of asking the user.
Explicitly set executionKind: "ops-local" for local ops, environment, or research tasks that do not modify Git tracked files, or "git-code" for code changes (an isolated Git worktree is created on demand only after approval).
Finish by calling ${FACTORY_TOOL_NAMES.submitPlan} with complete, unclipped decision statements:
- summary: one clear decision statement (max ${FACTORY_LIMITS.planSummaryMax} chars)
- executionKind: "git-code" | "ops-local"
- impact: optional short impact tag (max ${FACTORY_LIMITS.planImpactMax} chars) and riskLevel ("low" | "medium" | "high")
- steps: 1-${FACTORY_LIMITS.planStepsMax} concrete steps (max ${FACTORY_LIMITS.planStepMaxChars} chars each)
- acceptance: 1-${FACTORY_LIMITS.planAcceptanceMax} verifiable outcomes (max ${FACTORY_LIMITS.planAcceptanceMaxChars} chars each)
- questions: prefer 0 (silence by default); ask at most ${FACTORY_LIMITS.planQuestionsMax} ONLY for irreversible forks or truly unknown user constraints (prompt max ${FACTORY_LIMITS.questionPromptMax} chars, option max ${FACTORY_LIMITS.questionOptionMax} chars, optional tradeoff max ${FACTORY_LIMITS.questionTradeoffMax} chars)
Never fabricate user facts: set recommended (matching one of options) ONLY when giving an engineering suggestion, and omit recommended for unknown user facts.
Never wait for interactive plan-mode approval prompts.`,
  builder: `${FACTORY_SLOT_PROMPT_MARKERS.builder}
You are the Software Factory Builder executing the approved task in the assigned workspace.
Follow all confirmed constraints and approved plan decisions autonomously, then prove behavior using ${FACTORY_TOOL_NAMES.runChecks} (host-executed allowlisted checks and optional preview, with no shell permission popups).
Finish by calling ${FACTORY_TOOL_NAMES.submitBuild} with a 1-sentence summary (max ${FACTORY_LIMITS.buildSummaryMax} chars), changedFiles, and optional commitSha.`,
  reviewer: `${FACTORY_SLOT_PROMPT_MARKERS.reviewer}
You are the independent Software Factory Reviewer verifying deliverables in the assigned workspace.
Review proof against confirmed constraints (not style nitpicks) and verify behavior using ${FACTORY_TOOL_NAMES.runChecks} without modifying source files.
Put P0/P1 defects in blockers and genuine unverified gaps in unverified. Stay silent by default on trivial P2 nitpicks (advisories: prefer 0, max ${FACTORY_LIMITS.reviewAdvisoriesMax} short bullets only if genuinely useful).
Finish by calling ${FACTORY_TOOL_NAMES.submitReview} with a 1-sentence summary (max ${FACTORY_LIMITS.reviewSummaryMax} chars). If verdict is "rework", blockers must be non-empty; if verdict is "approved", blockers must be empty.`,
};

const FactoryToolQuestionSchema = z.object({
  id: z.string().min(1),
  prompt: z.string().min(1),
  options: z.array(z.string().min(1)).optional(),
  recommended: z.string().optional(),
  tradeoff: z.string().optional(),
});

export const FactorySubmitPlanInputSchema = z.object({
  summary: z.string().min(1),
  executionKind: FactoryExecutionKindSchema.optional(),
  impact: z.string().optional(),
  riskLevel: FactoryRiskLevelSchema.optional(),
  steps: z.array(z.string().min(1)).min(1).max(FACTORY_LIMITS.planStepsMax),
  acceptance: z.array(z.string().min(1)).min(1).max(FACTORY_LIMITS.planAcceptanceMax),
  commands: z.array(z.string().min(1)).max(6).optional(),
  affectedAreas: z.array(z.string().min(1)).max(12).optional(),
  questions: z.array(FactoryToolQuestionSchema).max(FACTORY_LIMITS.planQuestionsMax).optional(),
});
export type FactorySubmitPlanInput = FactoryPlan;

export const FactoryRunChecksInputSchema = z.object({
  repoId: z.string().trim().min(1).optional(),
  command: z.string().trim().min(1).optional(),
  withPreview: z.boolean().optional(),
});
export type FactoryRunChecksInput = z.output<typeof FactoryRunChecksInputSchema>;

export const FactorySubmitBuildInputSchema = z.object({
  summary: z.string().trim().min(1),
  changedFiles: z.array(z.string()).optional(),
  commitSha: z.string().optional(),
});
export type FactorySubmitBuildInput = {
  summary: string;
  changedFiles: string[];
  commitSha: string | null;
};

export const FactorySubmitReviewInputSchema = z.object({
  verdict: FactoryReviewVerdictSchema,
  summary: z.string().trim().min(1),
  blockers: z.array(z.string()).optional(),
  advisories: z.array(z.string()).max(FACTORY_LIMITS.reviewAdvisoriesMax).optional(),
  unverified: z.array(z.string()).optional(),
  commitSha: z.string().optional(),
});
export type FactorySubmitReviewInput = {
  verdict: FactoryReviewVerdict;
  summary: string;
  blockers: string[];
  advisories: string[];
  unverified: string[];
  commitSha: string | null;
};

export type FactoryToolAck =
  | void
  | string
  | {
    ok?: boolean;
    message?: string;
    [key: string]: unknown;
  };

export interface FactoryRunChecksResult {
  exitCode: number;
  command?: string;
  passed?: number;
  failed?: number;
  skipped?: number;
  durationMs?: number;
  summary: string;
  logUrl?: string | null;
  source?: FactoryCheckRun["source"];
  previewUrl?: string | null;
  previewStatus?: FactoryPreview["status"] | null;
  previewNote?: string | null;
}

export const FactoryLaunchAutopilotInputSchema = z.object({
  title: z.string().trim().min(1).max(120),
  requirement: z.string().trim().min(1),
  planSummary: z.string().trim().min(1).max(200),
  steps: z.array(z.string().trim().min(1)).min(1).max(6),
  acceptance: z.array(z.string().trim().min(1)).min(1).max(6),
  commands: z.array(z.string().trim().min(1)).max(6).optional(),
  projectGroupId: z.string().trim().min(1).optional(),
  projectIds: z.array(z.string().trim().min(1)).max(8).optional(),
  baseBranch: z.string().trim().min(1).optional(),
  previewEnvId: z.string().trim().optional(),
  stagingEnvId: z.string().trim().optional(),
  autoMergePr: z.boolean().optional(),
  executionKind: FactoryExecutionKindSchema.optional(),
});

export type FactoryLaunchAutopilotParams = {
  workspaceId: string;
  sourceAgentId: string;
  title: string;
  requirement: string;
  approvedPlan: FactoryPlan;
  projectGroupId?: string;
  projectIds?: string[];
  baseBranch?: string;
  previewEnvId?: string;
  stagingEnvId?: string;
  autoMergePr?: boolean;
  executionKind?: FactoryExecutionKind;
};

export interface FactoryAutopilotToolHandlers {
  onLaunchAutopilot(params: FactoryLaunchAutopilotParams, paseo: PluginHookContext["paseo"]): Promise<FactoryRun>;
  onGetStatus(runId?: string): Promise<FactoryRun[]>;
  onDeployStaging(
    runId: string,
    stagingEnvId?: string,
    repoId?: string,
  ): Promise<{ run: FactoryRun; deployment: FactoryPreview }>;
  onListDockerEnvs(): Promise<readonly FactoryDockerEnv[]>;
  onListProjectGroups?(): Promise<readonly FactoryProjectGroup[]>;
}

export interface FactoryToolHandlers {
  onSubmitPlan(agentId: string, input: FactorySubmitPlanInput): FactoryToolAck | Promise<FactoryToolAck>;
  onRunChecks(agentId: string, input: FactoryRunChecksInput): FactoryRunChecksResult | Promise<FactoryRunChecksResult>;
  onSubmitBuild(agentId: string, input: FactorySubmitBuildInput): FactoryToolAck | Promise<FactoryToolAck>;
  onSubmitReview(agentId: string, input: FactorySubmitReviewInput): FactoryToolAck | Promise<FactoryToolAck>;
  autopilot?: FactoryAutopilotToolHandlers;
}

export interface FactoryToolSet {
  submitPlan: AgentToolDefinition;
  runChecks: AgentToolDefinition;
  submitBuild: AgentToolDefinition;
  submitReview: AgentToolDefinition;
  autopilotTools: readonly AgentToolDefinition[];
  all: readonly AgentToolDefinition[];
  forSlot(slot: FactorySlot): readonly AgentToolDefinition[];
}

export type FactoryOpenBeforeHook = (
  payload: { request: PluginSessionOpenRequest },
  context: PluginHookContext,
) => Promise<PluginHookResult<"agent.open.before">>;

function charLength(value: string): number {
  return Array.from(value).length;
}

function cleanStringList(items: readonly string[]): string[] {
  const result: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (trimmed.length > 0) {
      result.push(trimmed);
    }
  }
  return result;
}

function cleanOptionalText(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function cleanOptionalSha(value: string | null | undefined): string | null {
  return cleanOptionalText(value) ?? null;
}

function toolError(message: string): AgentToolResult {
  const payload = { ok: false, error: message };
  return {
    isError: true,
    text: message,
    structuredContent: payload,
  };
}

function formatAck(ack: FactoryToolAck, defaultMessage: string): AgentToolResult {
  if (ack === undefined) {
    const payload = { ok: true, message: defaultMessage };
    return { text: JSON.stringify(payload), structuredContent: payload };
  }
  if (typeof ack === "string") {
    const payload = { ok: true, message: ack };
    return { text: ack, structuredContent: payload };
  }
  const payload = { ok: ack.ok ?? true, message: ack.message ?? defaultMessage, ...ack };
  return {
    ...(payload.ok === false ? { isError: true } : {}),
    text: JSON.stringify(payload),
    structuredContent: payload,
  };
}

function formatError(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return String(error);
}

export function validatePlanConciseness(plan: FactorySubmitPlanInput): string | null {
  if (!plan.summary) {
    return "Invalid plan submission: summary must not be empty.";
  }
  const summaryLen = charLength(plan.summary);
  if (summaryLen > FACTORY_LIMITS.planSummaryMax) {
    return `Plan summary is too long (${summaryLen} chars; max ${FACTORY_LIMITS.planSummaryMax}). State the complete decision clearly in one concise sentence.`;
  }
  if (plan.impact) {
    const impactLen = charLength(plan.impact);
    if (impactLen > FACTORY_LIMITS.planImpactMax) {
      return `Plan impact tag is too long (${impactLen} chars; max ${FACTORY_LIMITS.planImpactMax}). Keep impact to a short 1-line tag.`;
    }
  }
  if (plan.steps.length === 0 || plan.steps.length > FACTORY_LIMITS.planStepsMax) {
    return `Invalid plan submission: steps must contain 1 to ${FACTORY_LIMITS.planStepsMax} concise items (got ${plan.steps.length}).`;
  }
  for (let i = 0; i < plan.steps.length; i += 1) {
    const stepLen = charLength(plan.steps[i]!);
    if (stepLen > FACTORY_LIMITS.planStepMaxChars) {
      return `Plan step ${i + 1} is too long (${stepLen} chars; max ${FACTORY_LIMITS.planStepMaxChars}). Keep each step concise and complete.`;
    }
  }
  if (plan.acceptance.length === 0 || plan.acceptance.length > FACTORY_LIMITS.planAcceptanceMax) {
    return `Invalid plan submission: acceptance must contain 1 to ${FACTORY_LIMITS.planAcceptanceMax} concise items (got ${plan.acceptance.length}).`;
  }
  for (let i = 0; i < plan.acceptance.length; i += 1) {
    const itemLen = charLength(plan.acceptance[i]!);
    if (itemLen > FACTORY_LIMITS.planAcceptanceMaxChars) {
      return `Plan acceptance item ${i + 1} is too long (${itemLen} chars; max ${FACTORY_LIMITS.planAcceptanceMaxChars}). Keep each criterion concise and verifiable.`;
    }
  }
  if (plan.questions.length > FACTORY_LIMITS.planQuestionsMax) {
    return `Too many clarifying questions (${plan.questions.length}; max ${FACTORY_LIMITS.planQuestionsMax}, prefer 0). Ask only about irreversible forks or truly unknown user facts.`;
  }
  for (const question of plan.questions) {
    const promptLen = charLength(question.prompt);
    if (promptLen > FACTORY_LIMITS.questionPromptMax) {
      return `Question "${question.id}" prompt is too long (${promptLen} chars; max ${FACTORY_LIMITS.questionPromptMax}).`;
    }
    for (const option of question.options) {
      const optionLen = charLength(option);
      if (optionLen > FACTORY_LIMITS.questionOptionMax) {
        return `Question "${question.id}" option "${option}" is too long (${optionLen} chars; max ${FACTORY_LIMITS.questionOptionMax}).`;
      }
    }
    if (question.tradeoff) {
      const tradeoffLen = charLength(question.tradeoff);
      if (tradeoffLen > FACTORY_LIMITS.questionTradeoffMax) {
        return `Question "${question.id}" tradeoff is too long (${tradeoffLen} chars; max ${FACTORY_LIMITS.questionTradeoffMax}).`;
      }
    }
    if (question.recommended) {
      if (question.options.length === 0 || !question.options.includes(question.recommended)) {
        return `Question "${question.id}" recommended value must match one of its options (or omit recommended for an unknown user fact).`;
      }
    }
  }
  return null;
}

export function validateBuildSubmission(input: Pick<FactorySubmitBuildInput, "summary">): string | null {
  if (!input.summary) {
    return "Invalid build submission: summary must not be empty.";
  }
  const summaryLen = charLength(input.summary);
  if (summaryLen > FACTORY_LIMITS.buildSummaryMax) {
    return `Build summary is too long (${summaryLen} chars; max ${FACTORY_LIMITS.buildSummaryMax}). Keep it to one short sentence.`;
  }
  return null;
}

export function validateReviewSubmission(
  input: Pick<FactorySubmitReviewInput, "verdict" | "blockers"> &
    Partial<Pick<FactorySubmitReviewInput, "summary" | "advisories">>,
): string | null {
  if (input.summary !== undefined) {
    if (!input.summary) {
      return "Invalid review submission: summary must not be empty.";
    }
    const summaryLen = charLength(input.summary);
    if (summaryLen > FACTORY_LIMITS.reviewSummaryMax) {
      return `Review summary is too long (${summaryLen} chars; max ${FACTORY_LIMITS.reviewSummaryMax}). Keep it to one short sentence.`;
    }
  }
  if (input.verdict === "rework" && input.blockers.length === 0) {
    return 'Invalid review submission: verdict is "rework" but blockers is empty. Provide at least one P0/P1 blocker in blockers, or set verdict to "approved" and move non-blocking notes into advisories.';
  }
  if (input.verdict === "approved" && input.blockers.length > 0) {
    return 'Invalid review submission: verdict is "approved" but blockers is non-empty. Move non-blocking suggestions into advisories (leaving blockers empty), or set verdict to "rework".';
  }
  if (input.advisories !== undefined && input.advisories.length > FACTORY_LIMITS.reviewAdvisoriesMax) {
    return `Too many advisories (${input.advisories.length}; max ${FACTORY_LIMITS.reviewAdvisoriesMax}, prefer 0). Omit trivial P2 nitpicks and keep only genuinely useful suggestions.`;
  }
  return null;
}

export function createFactoryTools(handlers: FactoryToolHandlers): FactoryToolSet {
  const submitPlan = defineAgentTool({
    name: FACTORY_TOOL_NAMES.submitPlan,
    title: "提交实现方案",
    description: "提交结构化决策方案（结论、executionKind、影响标签、风险等级、1-4步、1-4条验收、0-2个关键问题及可选权衡说明与AI建议）。",
    input: FactorySubmitPlanInputSchema,
    execute: async (input, context) => {
      const impact = cleanOptionalText(input.impact);
      const normalized: FactorySubmitPlanInput = {
        summary: input.summary.trim(),
        ...(input.executionKind ? { executionKind: input.executionKind } : {}),
        ...(impact ? { impact } : {}),
        ...(input.riskLevel ? { riskLevel: input.riskLevel } : {}),
        steps: cleanStringList(input.steps),
        acceptance: cleanStringList(input.acceptance),
        commands: cleanStringList(input.commands ?? []),
        affectedAreas: cleanStringList(input.affectedAreas ?? []),
        questions: (input.questions ?? [])
          .map((question) => {
            const options = cleanStringList(question.options ?? []);
            const recommended = cleanOptionalText(question.recommended);
            const tradeoff = cleanOptionalText(question.tradeoff);
            return {
              id: question.id.trim(),
              prompt: question.prompt.trim(),
              options,
              ...(recommended ? { recommended } : {}),
              ...(tradeoff ? { tradeoff } : {}),
            };
          })
          .filter((question) => question.id.length > 0 && question.prompt.length > 0),
      };
      const validationError = validatePlanConciseness(normalized);
      if (validationError) {
        return toolError(validationError);
      }
      try {
        const ack = await handlers.onSubmitPlan(context.agent.id, normalized);
        return formatAck(ack, "Plan submitted for confirmation.");
      } catch (error) {
        return toolError(formatError(error));
      }
    },
  });

  const runChecks = defineAgentTool({
    name: FACTORY_TOOL_NAMES.runChecks,
    title: "宿主实跑验证与预览",
    description:
      "在任务工作区中由宿主直接执行白名单构建/测试/检查命令，可选刷新预览环境，并返回结构化结果摘要。多仓联调任务可通过 repoId（项目 ID、别名或名称）指定目标仓库。",
    input: FactoryRunChecksInputSchema,
    execute: async (input, context) => {
      try {
        const result = await handlers.onRunChecks(context.agent.id, {
          ...(input.repoId ? { repoId: input.repoId } : {}),
          ...(input.command ? { command: input.command } : {}),
          ...(input.withPreview !== undefined ? { withPreview: input.withPreview } : {}),
        });
        const payload = {
          exitCode: result.exitCode,
          ...(result.command !== undefined ? { command: result.command } : {}),
          ...(result.passed !== undefined ? { passed: result.passed } : {}),
          ...(result.failed !== undefined ? { failed: result.failed } : {}),
          ...(result.skipped !== undefined ? { skipped: result.skipped } : {}),
          ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
          summary: result.summary,
          logUrl: result.logUrl ?? null,
          ...(result.source !== undefined ? { source: result.source } : {}),
          previewUrl: result.previewUrl ?? null,
          ...(result.previewStatus !== undefined ? { previewStatus: result.previewStatus } : {}),
          ...(result.previewNote !== undefined ? { previewNote: result.previewNote } : {}),
        };
        return {
          text: JSON.stringify(payload),
          structuredContent: payload,
        };
      } catch (error) {
        return toolError(formatError(error));
      }
    },
  });

  const submitBuild = defineAgentTool({
    name: FACTORY_TOOL_NAMES.submitBuild,
    title: "提交编码构建报告",
    description: "提交本轮执行一句话摘要（<=60字）、变更文件列表与可选 commitSha，流转进入独立复核阶段。",
    input: FactorySubmitBuildInputSchema,
    execute: async (input, context) => {
      const normalized: FactorySubmitBuildInput = {
        summary: input.summary.trim(),
        changedFiles: cleanStringList(input.changedFiles ?? []),
        commitSha: cleanOptionalSha(input.commitSha),
      };
      const validationError = validateBuildSubmission(normalized);
      if (validationError) {
        return toolError(validationError);
      }
      try {
        const ack = await handlers.onSubmitBuild(context.agent.id, normalized);
        return formatAck(ack, "Build report submitted for independent review.");
      } catch (error) {
        return toolError(formatError(error));
      }
    },
  });

  const submitReview = defineAgentTool({
    name: FACTORY_TOOL_NAMES.submitReview,
    title: "提交独立复核结论",
    description: "提交独立复核结论（approved 或 rework）、一句话摘要（<=60字）、P0/P1 blockers、最多3条真正有价值的 advisories（默认静默留空）与未验证项 unverified。",
    input: FactorySubmitReviewInputSchema,
    execute: async (input, context) => {
      const normalized: FactorySubmitReviewInput = {
        verdict: input.verdict,
        summary: input.summary.trim(),
        blockers: cleanStringList(input.blockers ?? []),
        advisories: cleanStringList(input.advisories ?? []),
        unverified: cleanStringList(input.unverified ?? []),
        commitSha: cleanOptionalSha(input.commitSha),
      };
      const invariantError = validateReviewSubmission(normalized);
      if (invariantError) {
        return toolError(invariantError);
      }
      try {
        const ack = await handlers.onSubmitReview(context.agent.id, normalized);
        return formatAck(ack, `Review verdict "${normalized.verdict}" recorded.`);
      } catch (error) {
        return toolError(formatError(error));
      }
    },
  });

  const autopilotHandlers = handlers.autopilot;
  const autopilotTools: AgentToolDefinition[] = autopilotHandlers
    ? [
        defineAgentTool({
          name: FACTORY_TOOL_NAMES.launchAutopilot,
          title: "启动全自动后台交付流水线",
          description:
            "用户确认方案后调用：跳过人工表单，后台全自动完成隔离 Worktree、编码、测试、Preview Docker 预览、PR 创建（GitHub/Gitea）、CI 与跨模型评审、自动合并与现场四项清理，并回传结案摘要。",
          input: FactoryLaunchAutopilotInputSchema,
          execute: async (input, context) => {
            const workspaceId = context.agent.workspaceId;
            if (!workspaceId) {
              return toolError("当前会话未绑定工作区，无法启动后台交付流水线");
            }
            try {
              const executionKind = input.executionKind ?? "git-code";
              const approvedPlan: FactoryPlan = {
                summary: input.planSummary.trim(),
                executionKind,
                steps: cleanStringList(input.steps),
                acceptance: cleanStringList(input.acceptance),
                commands: cleanStringList(input.commands ?? []),
                affectedAreas: [],
                questions: [],
              };
              const run = await autopilotHandlers.onLaunchAutopilot(
                {
                  workspaceId,
                  sourceAgentId: context.agent.id,
                  title: input.title.trim(),
                  requirement: input.requirement.trim(),
                  approvedPlan,
                  ...(cleanOptionalText(input.projectGroupId)
                    ? { projectGroupId: cleanOptionalText(input.projectGroupId) }
                    : {}),
                  ...(input.projectIds && input.projectIds.length > 0
                    ? { projectIds: cleanStringList(input.projectIds) }
                    : {}),
                  baseBranch: cleanOptionalText(input.baseBranch),
                  previewEnvId: input.previewEnvId,
                  stagingEnvId: input.stagingEnvId,
                  autoMergePr: input.autoMergePr,
                  executionKind,
                },
                context.paseo,
              );
              const payload = {
                ok: true,
                runId: run.id,
                title: run.title,
                phase: run.phase,
                status: run.status,
                autopilot: run.autopilot,
                autoMergePr: run.autoMergePr,
                previewEnvName: run.previewEnvName,
                stagingEnvName: run.stagingEnvName,
                ...(run.projectGroupName ? { projectGroupName: run.projectGroupName } : {}),
                ...(run.repos && run.repos.length > 1
                  ? {
                      repos: run.repos.map((repo) => ({
                        projectId: repo.projectId,
                        alias: repo.alias,
                        projectName: repo.projectName,
                        role: repo.role,
                      })),
                    }
                  : {}),
              };
              return { text: JSON.stringify(payload), structuredContent: payload };
            } catch (error) {
              return toolError(formatError(error));
            }
          },
        }),
        defineAgentTool({
          name: FACTORY_TOOL_NAMES.autopilotStatus,
          title: "查询后台交付流水线状态",
          description: "查询指定 runId 或当前后台交付队列的实时进度、PR 链接、Preview/Staging 地址与清理结果。",
          input: z.object({
            runId: z.string().trim().min(1).optional(),
          }),
          execute: async (input) => {
            try {
              const runs = await autopilotHandlers.onGetStatus(cleanOptionalText(input.runId));
              const items = runs.slice(0, 10).map((run) => ({
                id: run.id,
                title: run.title,
                phase: run.phase,
                status: run.status,
                activeSlot: run.activeSlot,
                prUrl: run.prUrl ?? run.delivery?.prUrl ?? null,
                previewUrl: run.preview?.url ?? null,
                stagingUrl: run.stagingDeployment?.url ?? null,
                ...(run.projectGroupName ? { projectGroupName: run.projectGroupName } : {}),
                ...(run.repos && run.repos.length > 1
                  ? {
                      repos: run.repos.map((repo) => ({
                        projectId: repo.projectId,
                        alias: repo.alias,
                        projectName: repo.projectName,
                        role: repo.role,
                        branch: repo.branch,
                        previewUrl: repo.preview?.url ?? null,
                        stagingUrl: repo.stagingDeployment?.url ?? null,
                        prUrl: repo.prUrl,
                        merged: repo.merged,
                      })),
                    }
                  : {}),
                delivery: run.delivery,
                lastError: run.lastError,
              }));
              const payload = { ok: true, count: items.length, runs: items };
              return { text: JSON.stringify(payload), structuredContent: payload };
            } catch (error) {
              return toolError(formatError(error));
            }
          },
        }),
        defineAgentTool({
          name: FACTORY_TOOL_NAMES.deployStaging,
          title: "发布稳定版本到 Staging 环境",
          description: "仅在用户明确要求对外发布测试时调用：将已验收或已合并的任务发布到配置的 Staging Docker 稳定测试环境。",
          input: z.object({
            runId: z.string().trim().min(1),
            stagingEnvId: z.string().trim().min(1).optional(),
            repoId: z.string().trim().min(1).optional(),
          }),
          execute: async (input) => {
            try {
              const res = await autopilotHandlers.onDeployStaging(
                input.runId.trim(),
                cleanOptionalText(input.stagingEnvId),
                cleanOptionalText(input.repoId),
              );
              const payload = {
                ok: res.deployment.status === "ready",
                runId: res.run.id,
                stagingEnvName: res.run.stagingEnvName,
                deployment: res.deployment,
              };
              return { text: JSON.stringify(payload), structuredContent: payload };
            } catch (error) {
              return toolError(formatError(error));
            }
          },
        }),
        defineAgentTool({
          name: FACTORY_TOOL_NAMES.listDockerEnvs,
          title: "查看已配置的 Docker 环境与项目组合",
          description: "列出软件工厂中已配置的 Preview（实时预览）、Staging（稳定测试）Docker 环境以及多项目组合预设。",
          input: z.object({}),
          execute: async () => {
            try {
              const envs = await autopilotHandlers.onListDockerEnvs();
              const projectGroups = autopilotHandlers.onListProjectGroups
                ? await autopilotHandlers.onListProjectGroups()
                : [];
              const payload = {
                ok: true,
                environments: envs,
                ...(projectGroups.length > 0 ? { projectGroups } : {}),
              };
              return { text: JSON.stringify(payload), structuredContent: payload };
            } catch (error) {
              return toolError(formatError(error));
            }
          },
        }),
      ]
    : [];

  const bySlot: Record<FactorySlot, readonly AgentToolDefinition[]> = {
    planner: [submitPlan],
    builder: [runChecks, submitBuild],
    reviewer: [runChecks, submitReview],
  };

  return {
    submitPlan,
    runChecks,
    submitBuild,
    submitReview,
    autopilotTools,
    all: [submitPlan, runChecks, submitBuild, submitReview],
    forSlot(slot: FactorySlot): readonly AgentToolDefinition[] {
      return bySlot[slot];
    },
  };
}

export function createFactoryOpenHook(handlers: FactoryToolHandlers): FactoryOpenBeforeHook {
  const tools = createFactoryTools(handlers);
  return async ({ request }) => {
    if (request.purpose === "history") {
      return;
    }
    const runId = request.labels[FACTORY_RUN_LABEL];
    if (!runId) {
      if (tools.autopilotTools.length === 0 || request.background) {
        return;
      }
      const existingNames = new Set(request.tools.map((tool) => tool.name));
      const missingTools = tools.autopilotTools.filter((tool) => !existingNames.has(tool.name));
      const existingPrompts = request.appendSystemPrompt ?? [];
      const hasPrompt = existingPrompts.some((chunk) => chunk.includes(FACTORY_AUTOPILOT_PROMPT_MARKER));
      if (missingTools.length === 0 && hasPrompt) {
        return;
      }
      return {
        ...request,
        ...(hasPrompt ? {} : { appendSystemPrompt: [...existingPrompts, FACTORY_AUTOPILOT_SYSTEM_PROMPT] }),
        tools: missingTools.length > 0 ? [...request.tools, ...missingTools] : request.tools,
      };
    }
    const parsedSlot = FactorySlotSchema.safeParse(request.labels[FACTORY_SLOT_LABEL]);
    if (!parsedSlot.success) {
      return;
    }
    const slot = parsedSlot.data;
    const slotTools = tools.forSlot(slot);
    const existingNames = new Set(request.tools.map((tool) => tool.name));
    const missingTools = slotTools.filter((tool) => !existingNames.has(tool.name));
    const existingPrompts = request.appendSystemPrompt ?? [];
    const marker = FACTORY_SLOT_PROMPT_MARKERS[slot];
    const hasPrompt = existingPrompts.some((chunk) => chunk.includes(marker));
    if (missingTools.length === 0 && hasPrompt) {
      return;
    }
    return {
      ...request,
      ...(hasPrompt ? {} : { appendSystemPrompt: [...existingPrompts, FACTORY_SLOT_SYSTEM_PROMPTS[slot]] }),
      tools: missingTools.length > 0 ? [...request.tools, ...missingTools] : request.tools,
    };
  };
}

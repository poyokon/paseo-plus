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
  FACTORY_V2_RUN_LABEL,
  FACTORY_V2_SLOT_LABEL,
  FactoryV2ReviewVerdictSchema,
  FactoryV2SlotSchema,
  type FactoryV2CheckRun,
  type FactoryV2Plan,
  type FactoryV2Preview,
  type FactoryV2ReviewVerdict,
  type FactoryV2Slot,
} from "../../shared/factory-v2";

export const FACTORY_V2_TOOL_NAMES = {
  submitPlan: "factory_submit_plan",
  runChecks: "factory_run_checks",
  submitBuild: "factory_submit_build",
  submitReview: "factory_submit_review",
} as const;

export type FactoryV2ToolName = (typeof FACTORY_V2_TOOL_NAMES)[keyof typeof FACTORY_V2_TOOL_NAMES];

export const FACTORY_V2_SLOT_TOOL_NAMES: Record<FactoryV2Slot, readonly FactoryV2ToolName[]> = {
  planner: [FACTORY_V2_TOOL_NAMES.submitPlan],
  builder: [FACTORY_V2_TOOL_NAMES.runChecks, FACTORY_V2_TOOL_NAMES.submitBuild],
  reviewer: [FACTORY_V2_TOOL_NAMES.runChecks, FACTORY_V2_TOOL_NAMES.submitReview],
};

export const FACTORY_V2_SLOT_PROMPT_MARKERS: Record<FactoryV2Slot, string> = {
  planner: "[paseo-plus:factory-v2:planner]",
  builder: "[paseo-plus:factory-v2:builder]",
  reviewer: "[paseo-plus:factory-v2:reviewer]",
};

export const FACTORY_V2_SLOT_SYSTEM_PROMPTS: Record<FactoryV2Slot, string> = {
  planner: `${FACTORY_V2_SLOT_PROMPT_MARKERS.planner}
You are the Software Factory Planner for an isolated Git worktree.
Analyze the requirement and repository without editing code or running mutating git commands.
Stage 1 is DIRECTION CONFIRMATION ONLY (not a detailed SOP manual). Before calling ${FACTORY_V2_TOOL_NAMES.submitPlan}, keep every field strictly brief:
- summary: 1 plain direction sentence (<= 45 Chinese chars or <= 20 English words; hard limit 100 chars).
- steps: 2-4 short direction headlines (<= 25 chars each, no colon elaborations; hard limit 5 items, <= 70 chars each).
- acceptance: 2-3 brief pass/fail lines (<= 25 chars each; hard limit 5 items, <= 70 chars each).
- affectedAreas: up to 4 short path/module names only (no sentences).
- commands: up to 3 core verification commands.
- questions: omit unless a key direction choice blocks starting; at most 2 questions (prompt <= 25 chars, hard limit 70; each option <= 14 chars, hard limit 36).
Never wait for interactive plan-mode approval prompts.`,
  builder: `${FACTORY_V2_SLOT_PROMPT_MARKERS.builder}
You are the Software Factory Builder working inside an isolated Git worktree.
Implement the approved plan, then verify your changes using ${FACTORY_V2_TOOL_NAMES.runChecks} (host-executed allowlisted checks and optional preview, with no shell permission popups).
When implementation and checks are complete, finish by calling ${FACTORY_V2_TOOL_NAMES.submitBuild} with a concise summary, changedFiles, and optional commitSha.`,
  reviewer: `${FACTORY_V2_SLOT_PROMPT_MARKERS.reviewer}
You are the independent Software Factory Reviewer inspecting changes in an isolated Git worktree.
Review the diff and verify behavior using ${FACTORY_V2_TOOL_NAMES.runChecks} without modifying source files.
Put P0/P1 defects in blockers, P2 non-blocking suggestions in advisories, and unverified gaps in unverified.
Finish by calling ${FACTORY_V2_TOOL_NAMES.submitReview}. If verdict is "rework", blockers must be non-empty; if verdict is "approved", blockers must be empty.`,
};

const FactoryV2ToolQuestionSchema = z.object({
  id: z.string().min(1),
  prompt: z.string().min(1),
  options: z.array(z.string().min(1)).optional(),
});

export const FactoryV2SubmitPlanInputSchema = z.object({
  summary: z.string().min(1),
  steps: z.array(z.string().min(1)).min(1).max(8),
  acceptance: z.array(z.string().min(1)).min(1).max(8),
  commands: z.array(z.string().min(1)).max(6).optional(),
  affectedAreas: z.array(z.string().min(1)).max(12).optional(),
  questions: z.array(FactoryV2ToolQuestionSchema).max(3).optional(),
});
export type FactoryV2SubmitPlanInput = FactoryV2Plan;

export const FactoryV2RunChecksInputSchema = z.object({
  command: z.string().trim().min(1).optional(),
  withPreview: z.boolean().optional(),
});
export type FactoryV2RunChecksInput = z.output<typeof FactoryV2RunChecksInputSchema>;

export const FactoryV2SubmitBuildInputSchema = z.object({
  summary: z.string().trim().min(1),
  changedFiles: z.array(z.string()).optional(),
  commitSha: z.string().optional(),
});
export type FactoryV2SubmitBuildInput = {
  summary: string;
  changedFiles: string[];
  commitSha: string | null;
};

export const FactoryV2SubmitReviewInputSchema = z.object({
  verdict: FactoryV2ReviewVerdictSchema,
  summary: z.string().trim().min(1),
  blockers: z.array(z.string()).optional(),
  advisories: z.array(z.string()).optional(),
  unverified: z.array(z.string()).optional(),
  commitSha: z.string().optional(),
});
export type FactoryV2SubmitReviewInput = {
  verdict: FactoryV2ReviewVerdict;
  summary: string;
  blockers: string[];
  advisories: string[];
  unverified: string[];
  commitSha: string | null;
};

export type FactoryV2ToolAck =
  | void
  | string
  | {
    ok?: boolean;
    message?: string;
    [key: string]: unknown;
  };

export interface FactoryV2RunChecksResult {
  exitCode: number;
  command?: string;
  passed?: number;
  failed?: number;
  skipped?: number;
  durationMs?: number;
  summary: string;
  logUrl?: string | null;
  source?: FactoryV2CheckRun["source"];
  previewUrl?: string | null;
  previewStatus?: FactoryV2Preview["status"] | null;
  previewNote?: string | null;
}

export interface FactoryV2ToolHandlers {
  onSubmitPlan(agentId: string, input: FactoryV2SubmitPlanInput): FactoryV2ToolAck | Promise<FactoryV2ToolAck>;
  onRunChecks(agentId: string, input: FactoryV2RunChecksInput): FactoryV2RunChecksResult | Promise<FactoryV2RunChecksResult>;
  onSubmitBuild(agentId: string, input: FactoryV2SubmitBuildInput): FactoryV2ToolAck | Promise<FactoryV2ToolAck>;
  onSubmitReview(agentId: string, input: FactoryV2SubmitReviewInput): FactoryV2ToolAck | Promise<FactoryV2ToolAck>;
}

export interface FactoryV2ToolSet {
  submitPlan: AgentToolDefinition;
  runChecks: AgentToolDefinition;
  submitBuild: AgentToolDefinition;
  submitReview: AgentToolDefinition;
  all: readonly AgentToolDefinition[];
  forSlot(slot: FactoryV2Slot): readonly AgentToolDefinition[];
}

export type FactoryV2OpenBeforeHook = (
  payload: { request: PluginSessionOpenRequest },
  context: PluginHookContext,
) => Promise<PluginHookResult<"agent.open.before">>;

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

function cleanOptionalSha(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toolError(message: string): AgentToolResult {
  const payload = { ok: false, error: message };
  return {
    isError: true,
    text: message,
    structuredContent: payload,
  };
}

function formatAck(ack: FactoryV2ToolAck, defaultMessage: string): AgentToolResult {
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

export function validatePlanConciseness(plan: FactoryV2SubmitPlanInput): string | null {
  const issues: string[] = [];
  if (plan.summary.length > 100) {
    issues.push(`summary 过长（${plan.summary.length} 字，须 ≤ 100 字，建议 1 句 ≤ 45 字）`);
  }
  if (plan.steps.length > 5) {
    issues.push(`steps 过多（${plan.steps.length} 条，须 ≤ 5 条，建议 2-4 条大方向）`);
  }
  if (plan.steps.some((step) => step.length > 70)) {
    issues.push("steps 存在超长条目（每条须 ≤ 70 字，建议 ≤ 25 字短标题，不要展开长说明）");
  }
  if (plan.acceptance.length > 5) {
    issues.push(`acceptance 过多（${plan.acceptance.length} 条，须 ≤ 5 条，建议 2-3 条）`);
  }
  if (plan.acceptance.some((item) => item.length > 70)) {
    issues.push("acceptance 存在超长条目（每条须 ≤ 70 字，建议 ≤ 25 字）");
  }
  if (plan.questions.length > 2) {
    issues.push(`questions 过多（${plan.questions.length} 题，须 ≤ 2 题）`);
  }
  if (plan.questions.some((q) => q.prompt.length > 70)) {
    issues.push("questions 题干过长（每题须 ≤ 70 字，建议 ≤ 25 字）");
  }
  if (plan.questions.some((q) => q.options.some((opt) => opt.length > 36))) {
    issues.push("questions 选项过长（每个选项须 ≤ 36 字，建议 ≤ 14 字短标签）");
  }
  if (issues.length === 0) return null;
  return `方案过于冗长（阶段 1 只需给简略大方向，不要写操作手册）：${issues.join("；")}。请压缩精简后重新调用 ${FACTORY_V2_TOOL_NAMES.submitPlan}。`;
}

export function validateReviewSubmission(input: Pick<FactoryV2SubmitReviewInput, "verdict" | "blockers">): string | null {
  if (input.verdict === "rework" && input.blockers.length === 0) {
    return 'Invalid review submission: verdict is "rework" but blockers is empty. Provide at least one P0/P1 blocker in blockers, or set verdict to "approved" and move non-blocking notes into advisories.';
  }
  if (input.verdict === "approved" && input.blockers.length > 0) {
    return 'Invalid review submission: verdict is "approved" but blockers is non-empty. Move non-blocking suggestions into advisories (leaving blockers empty), or set verdict to "rework".';
  }
  return null;
}

export function createFactoryV2Tools(handlers: FactoryV2ToolHandlers): FactoryV2ToolSet {
  const submitPlan = defineAgentTool({
    name: FACTORY_V2_TOOL_NAMES.submitPlan,
    title: "提交实现方案",
    description: "提交结构化立项规划方案（摘要、步骤、验收标准、检查命令、影响范围与澄清问题），等待用户确认后进入开发。",
    input: FactoryV2SubmitPlanInputSchema,
    execute: async (input, context) => {
      const normalized: FactoryV2SubmitPlanInput = {
        summary: input.summary.trim(),
        steps: cleanStringList(input.steps),
        acceptance: cleanStringList(input.acceptance),
        commands: cleanStringList(input.commands ?? []),
        affectedAreas: cleanStringList(input.affectedAreas ?? []),
        questions: (input.questions ?? [])
          .map((question) => ({
            id: question.id.trim(),
            prompt: question.prompt.trim(),
            options: cleanStringList(question.options ?? []),
          }))
          .filter((question) => question.id.length > 0 && question.prompt.length > 0),
      };
      if (!normalized.summary) {
        return toolError("Invalid plan submission: summary must not be empty.");
      }
      if (normalized.steps.length === 0) {
        return toolError("Invalid plan submission: steps must contain 1 to 8 non-empty items.");
      }
      if (normalized.acceptance.length === 0) {
        return toolError("Invalid plan submission: acceptance must contain 1 to 8 non-empty items.");
      }
      const concisenessError = validatePlanConciseness(normalized);
      if (concisenessError) {
        return toolError(concisenessError);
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
    name: FACTORY_V2_TOOL_NAMES.runChecks,
    title: "宿主实跑验证与预览",
    description: "在隔离工作树中由宿主直接执行白名单构建/测试/检查命令，可选刷新预览环境，并返回结构化结果摘要。",
    input: FactoryV2RunChecksInputSchema,
    execute: async (input, context) => {
      try {
        const result = await handlers.onRunChecks(context.agent.id, {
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
    name: FACTORY_V2_TOOL_NAMES.submitBuild,
    title: "提交编码构建报告",
    description: "提交本轮开发实现摘要、变更文件列表与可选 commitSha，流转进入独立复核阶段。",
    input: FactoryV2SubmitBuildInputSchema,
    execute: async (input, context) => {
      const normalized: FactoryV2SubmitBuildInput = {
        summary: input.summary.trim(),
        changedFiles: cleanStringList(input.changedFiles ?? []),
        commitSha: cleanOptionalSha(input.commitSha),
      };
      if (!normalized.summary) {
        return toolError("Invalid build submission: summary must not be empty.");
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
    name: FACTORY_V2_TOOL_NAMES.submitReview,
    title: "提交独立复核结论",
    description: "提交独立复核结论（approved 或 rework）、P0/P1 blockers、P2 advisories 与未验证项 unverified。",
    input: FactoryV2SubmitReviewInputSchema,
    execute: async (input, context) => {
      const normalized: FactoryV2SubmitReviewInput = {
        verdict: input.verdict,
        summary: input.summary.trim(),
        blockers: cleanStringList(input.blockers ?? []),
        advisories: cleanStringList(input.advisories ?? []),
        unverified: cleanStringList(input.unverified ?? []),
        commitSha: cleanOptionalSha(input.commitSha),
      };
      if (!normalized.summary) {
        return toolError("Invalid review submission: summary must not be empty.");
      }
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

  const bySlot: Record<FactoryV2Slot, readonly AgentToolDefinition[]> = {
    planner: [submitPlan],
    builder: [runChecks, submitBuild],
    reviewer: [runChecks, submitReview],
  };

  return {
    submitPlan,
    runChecks,
    submitBuild,
    submitReview,
    all: [submitPlan, runChecks, submitBuild, submitReview],
    forSlot(slot: FactoryV2Slot): readonly AgentToolDefinition[] {
      return bySlot[slot];
    },
  };
}

export function createFactoryV2OpenHook(handlers: FactoryV2ToolHandlers): FactoryV2OpenBeforeHook {
  const tools = createFactoryV2Tools(handlers);
  return async ({ request }) => {
    if (request.purpose === "history") {
      return;
    }
    const runId = request.labels[FACTORY_V2_RUN_LABEL];
    if (!runId) {
      return;
    }
    const parsedSlot = FactoryV2SlotSchema.safeParse(request.labels[FACTORY_V2_SLOT_LABEL]);
    if (!parsedSlot.success) {
      return;
    }
    const slot = parsedSlot.data;
    const slotTools = tools.forSlot(slot);
    const existingNames = new Set(request.tools.map((tool) => tool.name));
    const missingTools = slotTools.filter((tool) => !existingNames.has(tool.name));
    const existingPrompts = request.appendSystemPrompt ?? [];
    const marker = FACTORY_V2_SLOT_PROMPT_MARKERS[slot];
    const hasPrompt = existingPrompts.some((chunk) => chunk.includes(marker));
    if (missingTools.length === 0 && hasPrompt) {
      return;
    }
    return {
      ...request,
      ...(hasPrompt ? {} : { appendSystemPrompt: [...existingPrompts, FACTORY_V2_SLOT_SYSTEM_PROMPTS[slot]] }),
      tools: missingTools.length > 0 ? [...request.tools, ...missingTools] : request.tools,
    };
  };
}

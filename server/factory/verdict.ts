import { z } from "zod";
import { FACTORY_STAGE_META, FactoryReviewStateSchema, FactoryImplementerRoleSchema, type FactoryStageId } from "../../shared/factory";

const optionalStrings = z.array(z.string()).optional();
const optionalText = z.string().optional();
const nullableText = z.string().nullable().optional();
export const StageVerdictSchema = z.object({
  decision: z.enum([
    "proceed", "pass", "ready", "approved", "rework", "changes_requested", "blocked", "escalate",
  ]),
  summary: z.string(),
  acceptanceCriteria: optionalStrings,
  issueTitle: optionalText,
  issueBody: optionalText,
  implementerRole: FactoryImplementerRoleSchema.optional(),
  skipDesign: z.boolean().optional(),
  designNotes: optionalText,
  deliveryReport: optionalText,
  findings: optionalStrings,
  resolvedFindings: optionalStrings,
  changedFiles: optionalStrings,
  verificationCommands: optionalStrings,
  commitSha: nullableText,
  prTitle: optionalText,
  prBody: optionalText,
  prUrl: nullableText,
  reviewUrl: nullableText,
  reviewState: FactoryReviewStateSchema.optional(),
});
export type StageVerdict = z.infer<typeof StageVerdictSchema>;
export type StageVerdictResult = { ok: true; verdict: StageVerdict } | { ok: false; error: string };

export function parseStageVerdict(rawText: string): StageVerdictResult {
  const lines = rawText.split(/\r?\n/);
  let end = -1;
  let error = "未找到完整的 factory-result 代码块";
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line === "```") {
      end = i;
    } else if (line === "```factory-result" && end > i) {
      try {
        const result = StageVerdictSchema.safeParse(JSON.parse(lines.slice(i + 1, end).join("\n")));
        if (result.success) return { ok: true, verdict: result.data };
        error = "factory-result 字段无效：" + result.error.issues.map(issue => issue.path.join(".")).join(", ");
      } catch {
        error = "factory-result 不是有效的 JSON";
      }
      end = -1;
    }
  }
  return { ok: false, error };
}

export const STAGE_SUCCESS_DECISIONS = {
  intake: "proceed", design: "proceed", implement: "proceed", test: "pass",
  rework: "proceed", deliver: "ready", review: "approved", closing: "proceed",
} as const satisfies Partial<Record<FactoryStageId, StageVerdict["decision"]>>;
export type AutomaticStage = keyof typeof STAGE_SUCCESS_DECISIONS;

export function isAutomatic(id: FactoryStageId): id is AutomaticStage {
  return Object.hasOwn(STAGE_SUCCESS_DECISIONS, id);
}

const implementation = "提供 changedFiles、verificationCommands 字符串数组和 commitSha（字符串或 null）。";
const humanGate = "等待人工决定，禁止代为放行。";
const instructions: Record<FactoryStageId, string> = {
  intake: "提供 acceptanceCriteria 字符串数组、implementerRole（developer 或 lead）和布尔值 skipDesign；若需创建远端 Issue，同时提供提炼且脱敏的 issueTitle 与 issueBody（严禁原样复制用户提示词，不得包含本地路径、内网地址、凭据或 AI/工具署名）。",
  design: "用 designNotes 记录设计，需要人工裁决时返回 escalate。",
  implement: implementation,
  test: "通过时 verificationCommands 必须列出至少一条实际执行的验证命令，缺少证据返回 blocked。逐项复验未结问题，仅将有本轮验证命令证明已修复的问题原文列入 resolvedFindings 字符串数组。验收不通过返回 rework，用 findings 字符串数组列出问题。",
  rework: implementation,
  deliver: "提供 deliveryReport、prTitle、prBody。需要返工时返回 rework 和 findings 字符串数组。",
  release_gate: humanGate,
  review: "提供 prUrl、正式评审记录返回的 reviewUrl 和该记录对应的完整提交 SHA（commitSha）。回读评审状态、所属 PR 和最新 HEAD，禁止用普通评论代替正式评审。若 PR 已关闭或合并，返回 blocked 和 reviewState（closed 或 merged），禁止重复评审。需要修改时返回 changes_requested 和 findings 字符串数组。",
  close_gate: humanGate,
  closing: "总结已获授权并实际执行的 PR 合并与核验结果。",
  completed: "流程已结束，不再执行任务。",
};

export function formatVerdictInstruction(stageId: FactoryStageId): string {
  const decision = isAutomatic(stageId) ? STAGE_SUCCESS_DECISIONS[stageId] : "blocked";
  return [
    "当前阶段：" + FACTORY_STAGE_META[stageId].title + "。" + instructions[stageId],
    decision === "blocked" ? "仅可返回 blocked。" : "成功时 decision 为 " + decision + "。",
    "无法继续时返回 blocked 并说明原因。summary 建议分段并使用要点列表，若需人工在多个方案中选择请分行列出（如「选项 A：…」）。请在回复末尾附一个 ```factory-result JSON 代码块，保留 decision 和 summary 字段，按实际结果填写：",
    "```factory-result",
    JSON.stringify({ decision, summary: "阶段结论与依据" }),
    "```",
  ].join("\n");
}

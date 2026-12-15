import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const REVIEW_MODEL = "gpt-6.3-astra";
export const reviewModelId = z.string().max(120).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
export const reviewEffort = z.enum(["minimal", "low", "medium", "high", "xhigh"]);
export const autoReviewSchema = z.strictObject({
  enabled: z.boolean().default(true),
  backend: z.enum(["guardian", "model"]).default("guardian"),
  fallback: z.boolean().default(true),
  model: reviewModelId.default(REVIEW_MODEL),
  effort: reviewEffort.default("medium"),
  allowExplicitHighRisk: z.boolean().default(false),
});
export type AutoReviewSettings = z.infer<typeof autoReviewSchema>;

export const autoReviewSettings = defineSettings({
  id: "auto-review",
  scope: "host",
  version: 1,
  schema: autoReviewSchema,
});

export const reviewReasons = {
  incompatible: "原生接口或工具不兼容，未启用备选",
  rejected: "Guardian 拒绝了本次操作。请改用更安全的方案或询问用户",
  explicit: "本次操作与用户明确授权相符",
  necessary: "符合当前任务意图的低/中风险开发操作",
  forbidden: "操作违反用户明确限制。请改用风险更低的方案，否则停止并询问用户",
  unclear: "授权或证据不足，需人工确认",
  risk: "风险超出自动审批范围",
  unsupported: "请求或一次性选项不符合安全规则",
  context: "缺少可信上下文，或存在敏感信息、指令冲突",
  target: "无法核实工作区、文件或发布目标",
  changed: "请求、证据或设置已变化",
  limit: "本轮拒绝达到上限，余下请求转人工",
  busy: "存在并发审批，本次转人工",
  timeout: "审核超时，未判定为危险",
  error: "审核失败或结果格式无效",
  canceled: "人工处理或审核已取消",
  unknown: "回复结果未确认，不自动重试",
  pending: "之前的回复未获确认，本轮余下请求转人工",
};

const reviewRecord = z.strictObject({
  backend: z.enum(["guardian", "model", "fallback"]).optional(),
  time: z.number(),
  turns: z.number().optional(),
  checks: z.number().optional(),
  unverifiedChecks: z.number().int().min(0).max(6).optional(),
  verified: z.enum(["file", "workspace", "git"]).optional(),
  session: z.number(),
  turn: z.number(),
  kind: z.enum(["inspect", "test", "push", "pr", "tabs", "providers", "models", "command", "tool", "other"]),
  decision: z.enum(["allow", "deny", "manual"]),
  risk: z.enum(["low", "medium", "high", "critical", "unknown"]),
  reason: z.enum(Object.keys(reviewReasons) as [keyof typeof reviewReasons, ...(keyof typeof reviewReasons)[]]),
});
export type ReviewRecord = z.infer<typeof reviewRecord>;
export const readReviews = defineRpc({
  name: "auto-review.history",
  input: z.strictObject({}),
  output: z.array(reviewRecord).max(50),
});

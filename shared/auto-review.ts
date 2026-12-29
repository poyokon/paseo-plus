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
  effort: reviewEffort.default("low"),
  allowExplicitHighRisk: z.boolean().default(true),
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

export const reviewDetails: Record<string, string> = {
  once_actions: "一次性审批选项不符合安全规则",
  once_actions_order: "首个默认审批选项不是单次操作",
  command_injection: "命令包含疑似提示注入内容",
  invalid_provider: "请求来源不是 Antigravity",
  invalid_kind: "非工具调用类权限请求",
  invalid_id: "请求标识格式不受支持",
  sensitive_meta: "请求标题或描述包含敏感信息",
  blocked_tool: "工具属于禁止自动审批列表",
  shell_mismatch: "命令工具与详情类型不匹配",
  command_input: "命令参数格式不受支持或含敏感摘要",
  cwd_mismatch: "工作目录参数不一致或含敏感路径",
  shell_detail: "命令详情与输入参数不一致",
  blocked_shell: "命令包含高危 Shell 管道或分页配置",
  sensitive_command: "命令包含敏感信息或控制字符",
  publication_blocked: "发布或 PR 命令不符合安全格式",
  tool_rejected: "工具参数或详情校验未通过",
  no_parent_context: "无法验证父会话上下文",
  no_context_empty: "会话时间线为空",
  no_context_timeline_error: "读取会话时间线失败",
  no_context_turn_mismatch: "当前轮次与时间线不一致",
  no_context_truncated: "会话上下文跨页过深无法完整验证",
  no_context_page_changed: "会话时间线分页已变化",
  no_context_turn_boundary: "会话轮次边界异常",
  no_context_user_not_first: "轮次缺少可信用户指令起点",
  no_context_provider_switch: "轮次包含提供商切换",
  no_context_agent_message: "轮次包含非用户代理消息",
  no_context_missing_message_id: "用户消息缺少可信标识",
  no_context_duplicate_message_id: "用户消息标识重复",
  no_context_multiple_users: "单轮次包含多条用户消息",
  no_context_empty_instruction: "用户指令为空",
  no_context_instruction_length: "用户指令超出安全长度限制",
  no_context_sensitive: "用户指令包含敏感信息",
  no_context_injection: "用户指令包含疑似提示注入",
  no_context_ambiguous: "用户指令存在歧义或变更意图",
  no_context_continuation: "缺少可继承的前序指令",
  continuation: "续行指令缺少明确前序授权",
  factory_inactive: "工厂任务已失效",
  factory_local_check: "不符合工厂本地检查范围",
  factory_stage: "不符合当前工厂阶段允许的操作范围",
  unauthorized_shape: "指令未明确匹配当前敏感操作形态",
  narrow_inspect: "只读检查范围超出指令指定目标",
  test_scope: "超出项目测试策略允许范围",
  untrusted_workspace: "工作区未通过可信校验",
  publication_target: "无法核实 Git 发布目标或默认分支",
  check_mismatch: "Git 状态核查结果与工作区不一致",
  local_proof: "本地文件、目录或脚本未通过安全核验",
  target_changed: "审核期间 Git 发布目标已变化",
  context_changed: "审核期间会话上下文已变化",
  settings_changed: "审核期间自动审批设置已变化",
  turn_changed: "审核期间会话轮次状态已变化",
  proof_changed: "审核期间本地文件或目标证明已变化",
  test_policy_changed: "审核期间项目测试策略已变化",
  state_changed: "审核期间会话状态或限流已变化",
  checks_inactive: "审核期间工厂检查上下文已失效",
};

export const reviewRecord = z.strictObject({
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
  toolName: z.string().min(1).max(80).optional(),
  detail: z.string().min(1).max(64).optional(),
  ms: z.number().int().min(0).optional(),
  rationale: z.string().min(1).max(160).optional(),
});
export type ReviewRecord = z.infer<typeof reviewRecord>;
export const readReviews = defineRpc({
  name: "auto-review.history",
  input: z.strictObject({}),
  output: z.array(reviewRecord).max(50),
});

export const reviewBackends = {
  guardian: "原生 Guardian",
  model: "自选模型",
  fallback: "已回退到自选模型",
} as const;

const reviewKinds = {
  inspect: "本地检查",
  test: "测试",
  push: "推送",
  pr: "新建 PR",
  tabs: "标签页",
  models: "模型列表",
  providers: "提供商列表",
  command: "命令执行",
  tool: "工具调用",
  other: "其他",
} as const;

const reviewVerifications = {
  git: "Git 发布目标",
  file: "本地文件或目录",
  workspace: "工作区",
} as const;

const reviewDecisions = {
  allow: "允许一次",
  deny: "拒绝一次",
  manual: "留人工",
} as const;

const reviewRisks = {
  low: "低风险",
  medium: "中风险",
  high: "高风险",
  critical: "严重风险",
  unknown: "风险未定",
} as const;

export function formatReviewSummary(
  entry: ReviewRecord,
  formatTime: (timestamp: number) => string = (timestamp) => new Date(timestamp).toLocaleString(),
): { label: string; hint: string } {
  const decisionLabel = entry.reason === "unknown"
    ? "未确认"
    : entry.reason === "canceled"
      ? "已取消"
      : reviewDecisions[entry.decision];
  const label = [reviewKinds[entry.kind], entry.toolName, decisionLabel, reviewRisks[entry.risk]]
    .filter((part): part is string => Boolean(part))
    .join(" · ");
  const detailText = entry.detail ? (reviewDetails[entry.detail] ?? entry.detail) : undefined;
  const parts: string[] = [];
  if (entry.backend) parts.push(reviewBackends[entry.backend]);
  parts.push(formatTime(entry.time));
  parts.push(`会话 ${entry.session} / 轮次 ${entry.turn}`);
  if (entry.ms !== undefined) parts.push(`${entry.ms}ms`);
  parts.push(detailText ? `${reviewReasons[entry.reason]}（${detailText}）` : reviewReasons[entry.reason]);
  if (entry.rationale) parts.push(`说明：${entry.rationale}`);
  if (entry.verified) {
    const verifiedText = `已核对${reviewVerifications[entry.verified]}，参考 ${entry.turns} 轮指令和 ${entry.checks} 条工具摘要` +
      (entry.unverifiedChecks ? `，其中 ${entry.unverifiedChecks} 条未核实工作目录` : "");
    parts.push(verifiedText);
  }
  return { label, hint: parts.join(" · ") };
}

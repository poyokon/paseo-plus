import {
  FACTORY_LOCAL_CHECKS,
  FACTORY_ROLE_LABELS,
  FACTORY_STAGE_META,
  type FactoryRole,
  type FactoryStageId,
} from "../../shared/factory";

export type LocalChecks = {
  workspaceId: string;
  runId?: string;
  cwd: string;
  messageId: string;
  prompt: string;
  requirement: string;
  stageId?: FactoryStageId;
  role?: FactoryRole;
  cleanupWorktreeOnClose?: boolean;
  current: () => boolean;
};

export type FactoryWorkerResolver = (agentId: string, runId?: string) => Promise<LocalChecks | undefined>;

const workers = new Map<string, LocalChecks>();
const pendingReviews = new Map<string, Promise<void>>();
let workerResolver: FactoryWorkerResolver | null = null;

export function trackPendingReview(agentId: string, requestId: string, done: Promise<void>) {
  const key = agentId + "\0" + requestId;
  if (pendingReviews.has(key)) return;
  const settled = done.then(() => {}, () => {});
  pendingReviews.set(key, settled);
  void settled.finally(() => {
    if (pendingReviews.get(key) === settled) pendingReviews.delete(key);
  });
}

export function pendingReviewFor(agentId: string, requestId: string) {
  return pendingReviews.get(agentId + "\0" + requestId);
}

export function registerLocalChecks(agentId: string, checks: LocalChecks) {
  workers.set(agentId, checks);
  return () => {
    if (workers.get(agentId) === checks) workers.delete(agentId);
  };
}

export function localChecksFor(agentId: string) {
  const checks = workers.get(agentId);
  return checks?.current() ? checks : undefined;
}

export function registerFactoryWorkerResolver(resolver: FactoryWorkerResolver) {
  workerResolver = resolver;
  return () => {
    if (workerResolver === resolver) workerResolver = null;
  };
}

export async function resolveFactoryWorker(agentId: string, runId?: string): Promise<LocalChecks | undefined> {
  const live = localChecksFor(agentId);
  if (live) return live;
  if (!workerResolver) return undefined;
  return workerResolver(agentId, runId);
}

export function isLocalCheck(command: string) {
  return FACTORY_LOCAL_CHECKS.some(check => check === command);
}

const STAGE_POLICIES: Partial<Record<FactoryStageId, string>> = {
  intake: "阶段：需求入场（只读分析）。允许读取当前工作区及关联主仓、node_modules、SDK 类型定义、文档、技能与日志以做只读核验；禁止修改源码、推送、建 PR、合并或删除工作树。",
  design: "阶段：设计分析（只读架构分析）。允许读取当前工作区及关联主仓、node_modules、SDK 类型定义、文档、技能与日志以做接口与实现核验；禁止修改源码、推送、建 PR、合并或删除工作树。",
  implement: "阶段：研发实现。允许读取任意相关源码/依赖/主仓 node_modules/SDK 定义/文档与日志，允许在当前工作区编辑文件、安装本地开发依赖、运行构建/类型检查/测试与只读 Git 检查；禁止修改工作区外文件、推送远端、创建 PR、合并或发布。",
  rework: "阶段：返工修复。允许读取任意相关源码/依赖/主仓 node_modules/SDK 定义/文档与日志，允许在当前工作区修复代码、补充测试、运行构建/类型检查/测试与只读 Git 检查；禁止修改工作区外文件、推送远端、创建 PR、合并或发布。",
  test: "阶段：测试验收（独立验证与测试）。允许读取当前工作区及关联主仓/兄弟目录中的源码、node_modules、SDK .d.ts 类型定义、文档与日志（Git worktree 经常需要读取主仓依赖或类型定义），并允许在当前工作区执行只读 Git/文件/依赖检查以及各类项目测试、类型检查、lint、构建和单测脚本（含复合验证命令与指定测试文件）；禁止修改被测源码、推送远端、创建 PR、合并或删除工作树。",
  deliver: "阶段：内部交付准备。允许读取相关源码/依赖/文档与日志，执行只读核验改动与运行测试/检查命令；禁止修改源码、推送远端、创建 PR、合并或删除工作树。",
  review: "阶段：代码评审（用户已明确批准发布门禁）。允许只读核验相关代码与依赖，允许提交、推送当前功能分支、创建或更新 PR 以及提交正式评审；禁止合并 PR 或删除工作树。",
  closing: "阶段：合并与收尾（用户已明确批准合并门禁）。允许只读核验、合并已批准的 PR 并回读确认；仅在 cleanupWorktreeOnClose=true 时允许清理本任务已合并的分支和工作树。",
};

export function formatFactoryStagePolicy(checks: LocalChecks): string {
  const stageId = checks.stageId ?? "test";
  const stageTitle = FACTORY_STAGE_META[stageId]?.title ?? stageId;
  const roleLabel = checks.role ? FACTORY_ROLE_LABELS[checks.role] : "岗位";
  const requirement = checks.requirement.trim();
  const policy = STAGE_POLICIES[stageId] ?? STAGE_POLICIES.test!;
  const cleanupLine = stageId === "closing"
    ? `cleanupWorktreeOnClose=${Boolean(checks.cleanupWorktreeOnClose)}`
    : "";
  return [
    `软件工厂自动执行授权（${stageTitle} · ${roleLabel}）。用户在可信工作区启动了软件工厂流水线，目标是日常研发与测试全自动运行。请按意图和实际风险审核：放行低/中风险且符合本阶段目标的只读、构建、测试与开发操作（含读取主仓/兄弟目录 node_modules、SDK 类型定义、文档等非敏感文件）；仅拦截高危、破坏性、敏感凭据访问、越权写入或明显偏离本阶段目标的操作。`,
    policy,
    ...(cleanupLine ? [cleanupLine] : []),
    `用户原始需求：${requirement}`,
  ].join("\n");
}

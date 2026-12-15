import { operationFor, type Operation } from "../auto-review/policy";
import {
  FACTORY_LOCAL_CHECKS, mergeConfirmation, type MergeTarget,
  FACTORY_ROLE_LABELS,
  FACTORY_STAGE_META,
  type FactoryRole,
  type FactoryStageId,
} from "../../shared/factory";

export type { MergeTarget };

export type LocalChecks = {
  approvedMerge?: MergeTarget;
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

const READ_COMMAND = /^(?:pwd|ls|cat|head|tail|wc|stat|grep|rg|git (?:status|diff|log|show|ls-files|rev-parse|worktree list)|gh (?:pr (?:view|list|diff|checks)|issue view))(?: |$)/;
const READ_FLAG = /^--(?:short|branch|porcelain|stat|cached|staged|check|name-only|name-status|numstat|no-ext-diff|no-color|oneline|max-count|abbrev-ref|show-toplevel|files|hidden|line-number|json|jq|comments|patch)(?:=|$)/;
const TEST_STAGES = new Set<FactoryStageId>(["implement", "rework", "test", "deliver"]);

function quotedQuery(command: string) {
  return /^(?:rg|grep)(?: -[niFw]+)* '(?!-)[\p{L}\p{N} _./:+,=-]+'(?: [\w./][\w./-]*)*$/u.test(command);
}

function stageCommand(stage: FactoryStageId, command: string): boolean {
  if (quotedQuery(command) || /^sed -n '\d+(?:,\d+)?p' [\w./][\w./-]*$/.test(command)) return true;
  if (stage === "review" && /^git commit -m (['"])[\p{L}\p{N} _.,:()/#=+-]+\1$/u.test(command)) return true;
  if (!/^[\w./:@,+%= -]+$/.test(command)) return false;
  if (READ_COMMAND.test(command)) {
    return command.split(" ").every(arg => arg === "--" || !arg.startsWith("--") || READ_FLAG.test(arg));
  }
  if (stage === "implement" || stage === "rework") {
    return /^npm (?:ci|install)(?: --(?:ignore-scripts|offline|no-audit|no-fund))*$/.test(command) &&
      command.split(" ").includes("--ignore-scripts");
  }
  return stage === "review" && /^(?:git add |git commit -m [\w.:/-]+$|gh pr (?:edit|review) )/.test(command);
}

export function matchesMerge(op: Operation, target: MergeTarget) {
  if (target.platform !== "github" || target.origin !== "https://github.com" || target.issue === undefined) return false;
  const { repo, number, sha } = target;
  if (op.kind === "command" && !op.cwd) {
    const match = /^gh pr merge (\S+)(?: --repo ([\w./-]+))?(?: --(?:squash|merge|rebase))? --match-head-commit ([0-9a-f]{40})$/.exec(op.command);
    if (!match || match[3] !== sha) return false;
    if (match[2]) return match[1] === String(number) && (match[2] === "github.com/" + repo ||
      (match[2] === repo && (!process.env.GH_HOST || process.env.GH_HOST === "github.com")));
    return match[1] === "https://github.com/" + repo + "/pull/" + number;
  }
  if (op.kind !== "tool" || op.detailType || op.mcp?.server !== "github" || op.mcp.tool !== "merge_pull_request") return false;
  const args = op.args;
  const [owner, name] = repo.split("/");
  return args.owner === owner && args.repo === name && args.sha === sha &&
    ("pullNumber" in args) !== ("pull_number" in args) && (args.pullNumber ?? args.pull_number) === number &&
    (args.merge_method === undefined || ["merge", "squash", "rebase"].some(value => value === args.merge_method)) &&
    Object.keys(args).every(key => ["owner", "repo", "pullNumber", "pull_number", "merge_method", "sha"].includes(key));
}

function stageTool(stage: FactoryStageId, op: Extract<Operation, { kind: "tool" }>) {
  if (op.mcp) {
    if (op.mcp.server !== "github" || op.detailType) return false;
    if (/^(?:get_file_contents|get_pull_request|pull_request_read|list_pull_requests|list_commits|issue_read)$/.test(op.mcp.tool)) return true;
    if (stage === "review") return /^(?:create_pull_request|update_pull_request|create_pull_request_review)$/.test(op.mcp.tool);
    return false;
  }
  if (/^(?:view_file|read_file|view_file_outline|list_dir|grep_search|find_by_name|search_files)$/.test(op.toolName)) {
    if (/^(?:view_file|read_file|view_file_outline)$/.test(op.toolName) && !op.filePath) return false;
    return !op.detailType || op.detailType === "read" || op.detailType === "search";
  }
  if (stage !== "implement" && stage !== "rework") return false;
  if (op.detailType && op.detailType !== "write" && op.detailType !== "edit") return false;
  if (/^(?:rename_file|move_file)$/.test(op.toolName)) return !!op.oldPath && !!op.newPath;
  return /^(?:write_to_file|write_file|edit_file|replace_file_content|multi_replace_file_content)$/.test(op.toolName) &&
    !!(op.filePath || (op.oldPath && op.newPath));
}

export function factoryOperations(checks: LocalChecks, op: Operation): Operation[] | null {
  const stage = checks.stageId;
  if (!stage || !Object.hasOwn(STAGE_POLICIES, stage)) return null;
  if (stage === "closing" && checks.approvedMerge && matchesMerge(op, checks.approvedMerge)) return [op];
  switch (op.kind) {
    case "inspect": case "models": case "tabs": case "providers":
      return [op];
    case "test":
      return TEST_STAGES.has(stage) && !(stage === "deliver" && op.command.endsWith(" build")) ? [op] : null;
    case "pr": case "push":
      return stage === "review" ? [op] : null;
    case "tool":
      return stageTool(stage, op) ? [op] : null;
    case "command": {
      if (op.cwd) return null;
      const parts = op.command.split(/&&|\|/);
      if (parts.length === 1) return stageCommand(stage, op.command) ? [op] : null;
      if (parts.length > 12 || /[\r\n]/.test(op.command)) return null;
      const operations: Operation[] = [];
      for (const part of parts) {
        const segment = operationFor({
          id: "segment", provider: "antigravity", kind: "tool", name: "run_command",
          input: { CommandLine: part.trim(), BypassSandbox: op.outsideSandbox },
        }, checks.cwd);
        if (!segment || (segment.kind !== "inspect" && segment.kind !== "test") ||
            !factoryOperations(checks, segment)) return null;
        operations.push(segment);
      }
      return operations;
    }
  }
}

const STAGE_POLICIES: Partial<Record<FactoryStageId, string>> = {
  intake: "阶段：需求入场（只读分析）。允许读取当前工作区及关联主仓、node_modules、SDK 类型定义、文档、技能与日志以做只读核验；禁止修改源码、推送、建 PR、合并或删除工作树。",
  design: "阶段：设计分析（只读架构分析）。允许读取当前工作区及关联主仓、node_modules、SDK 类型定义、文档、技能与日志以做接口与实现核验；禁止修改源码、推送、建 PR、合并或删除工作树。",
  implement: "阶段：研发实现。允许读取任意相关源码/依赖/主仓 node_modules/SDK 定义/文档与日志，允许在当前工作区编辑文件、安装本地开发依赖、运行构建/类型检查/测试与只读 Git 检查；禁止修改工作区外文件、推送远端、创建 PR、合并或发布。",
  rework: "阶段：返工修复。允许读取任意相关源码/依赖/主仓 node_modules/SDK 定义/文档与日志，允许在当前工作区修复代码、补充测试、运行构建/类型检查/测试与只读 Git 检查；禁止修改工作区外文件、推送远端、创建 PR、合并或发布。",
  test: "阶段：测试验收（独立验证与测试）。允许读取当前工作区及关联主仓/兄弟目录中的源码、node_modules、SDK .d.ts 类型定义、文档与日志（Git worktree 经常需要读取主仓依赖或类型定义），并允许在当前工作区执行只读 Git/文件/依赖检查以及各类项目测试、类型检查、lint、构建和单测脚本（含复合验证命令与指定测试文件）；禁止修改被测源码、推送远端、创建 PR、合并或删除工作树。",
  deliver: "阶段：内部交付准备。允许读取相关源码/依赖/文档与日志，执行只读核验改动与运行测试/检查命令；禁止修改源码、推送远端、创建 PR、合并或删除工作树。",
  review: "阶段：代码评审（用户已明确批准发布门禁）。允许只读核验相关代码与依赖，允许提交、推送当前功能分支、创建或更新 PR 以及提交正式评审；禁止合并 PR 或删除工作树。",
  closing: "阶段：合并与收尾。允许只读核验，仅可合并下列已确认目标并回读确认；严禁在当前会话中删除分支、删除或清理工作树、归档工作区。",
};

export function formatFactoryStagePolicy(checks: LocalChecks): string {
  const stageId = checks.stageId ?? "test";
  const stageTitle = FACTORY_STAGE_META[stageId]?.title ?? stageId;
  const roleLabel = checks.role ? FACTORY_ROLE_LABELS[checks.role] : "岗位";
  const requirement = checks.requirement.trim();
  const policy = STAGE_POLICIES[stageId] ?? STAGE_POLICIES.test!;
  const cleanupLine = stageId === "closing"
    ? checks.cleanupWorktreeOnClose
      ? "cleanupWorktreeOnClose=true，工作树清理与工作区归档由编排器在落盘后执行。"
      : "cleanupWorktreeOnClose=false，保留工作树和分支并核验保留状态。"
    : "";
  return [
    `软件工厂自动执行授权（${stageTitle} · ${roleLabel}）。用户在可信工作区启动了软件工厂流水线，目标是日常研发与测试全自动运行。请按意图和实际风险审核：放行低/中风险且符合本阶段目标的只读、构建、测试与开发操作（含读取同一 Git 仓库下的关联工作树、主仓及声明为本地依赖的兄弟目录里的非敏感源码、SDK 类型定义和文档）；仅拦截高危、破坏性、敏感凭据访问、越权写入或明显偏离本阶段目标的操作。`,
    policy,
    ...(stageId === "closing" ? [mergeConfirmation(checks.approvedMerge)] : []),
    ...(cleanupLine ? [cleanupLine] : []),
    `用户原始需求：${requirement}`,
  ].join("\n");
}

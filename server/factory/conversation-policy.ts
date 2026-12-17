import { isCheckFailed, latestCheckRunsByCommand } from "../../shared/factory-evidence";
import type { FactoryRun, FactoryStopAt } from "../../shared/factory";

export type StopAt = FactoryStopAt;

export function canOpenPr(run: { stopAt?: StopAt | null; autopilot?: boolean }): boolean {
  if (run.stopAt !== undefined && run.stopAt !== null) {
    return run.stopAt === "pr" || run.stopAt === "merge";
  }
  return run.autopilot === true;
}

export function canAutoMerge(
  run: { stopAt?: StopAt | null; autopilot?: boolean; autoMergePr?: boolean },
  settingsEnabled: boolean,
): boolean {
  if (!settingsEnabled) {
    return false;
  }
  if (run.stopAt !== undefined && run.stopAt !== null) {
    return run.stopAt === "merge" && run.autoMergePr !== false;
  }
  return run.autopilot === true && run.autoMergePr !== false;
}

export function assertConversationDelivery(run: { stopAt?: StopAt | null }, mode: string): void {
  if (run.stopAt === undefined || run.stopAt === null) {
    return;
  }
  if (run.stopAt !== "preview" && !canOpenPr(run)) {
    throw new Error(`无效的会话终止策略：${String(run.stopAt)}`);
  }
  if (mode === "keep-branch" || mode === "complete-report") {
    return;
  }
  if (mode === "push-pr" && canOpenPr(run)) {
    return;
  }
  if (mode === "merge-local") {
    throw new Error(`当前会话策略（stopAt=${run.stopAt}）禁止本地直接合并（merge-local）`);
  }
  if (mode === "push-pr") {
    throw new Error(`当前会话策略（stopAt=${run.stopAt}）不允许推送 PR（push-pr）`);
  }
  throw new Error(`当前会话策略（stopAt=${run.stopAt}）不支持的交付方式：${mode}`);
}

export function assertConversationOrigin(
  run: FactoryRun,
  originAgentId: string,
  originWorkspaceId: string,
): void {
  const callerAgent = originAgentId.trim();
  const callerWorkspace = originWorkspaceId.trim();
  if (!callerAgent || !callerWorkspace) {
    throw new Error("当前会话缺少有效的 originAgentId 或 originWorkspaceId，拒绝执行控制操作");
  }
  if (
    !run.originAgentId ||
    !run.originWorkspaceId ||
    run.originAgentId !== callerAgent ||
    run.originWorkspaceId !== callerWorkspace
  ) {
    throw new Error("拒绝控制工厂任务：任务缺少归属上下文或不属于当前会话与工作区");
  }
}

export function isConversationRun(
  run: Pick<FactoryRun, "originAgentId" | "originWorkspaceId" | "stopAt">,
): boolean {
  return Boolean(
    run.originAgentId?.trim() ||
      run.originWorkspaceId?.trim() ||
      (run.stopAt !== undefined && run.stopAt !== null),
  );
}

export function getVerificationBlockReason(
  run: FactoryRun,
  requiredRepoIds?: readonly string[],
): string | null {
  if (run.phase !== "review" || run.status !== "ready") {
    return `任务当前状态为 ${run.phase}/${run.status}，未处于待验收就绪状态（review/ready）`;
  }
  if (!run.review) {
    return "尚未完成独立复核，禁止交付";
  }
  const blockers = run.review.blockers.map((item) => item.trim()).filter((item) => item.length > 0);
  if (blockers.length > 0 || run.review.verdict !== "approved") {
    return `存在 ${blockers.length} 项未解决阻断问题（复核结论：${run.review.verdict}），禁止交付`;
  }
  const latestChecks = latestCheckRunsByCommand(run.checkRuns);
  if (run.executionKind === "git-code" && latestChecks.length === 0) {
    return "尚未执行自动验证检查（检查缺失），禁止交付";
  }
  const failedChecks = latestChecks.filter(isCheckFailed);
  if (failedChecks.length > 0) {
    const summary = failedChecks
      .map((check) => {
        const failTag =
          typeof check.failed === "number" && check.failed > 0
            ? `failed ${check.failed}, exit ${check.exitCode}`
            : `exit ${check.exitCode}`;
        return `${check.repoName ? `[${check.repoName}] ` : ""}${check.command} (${failTag})`;
      })
      .join("、");
    return `存在未通过的验证检查（${summary}），禁止交付`;
  }
  if (run.executionKind === "git-code" && run.repos.length > 1 && requiredRepoIds && requiredRepoIds.length > 0) {
    const latestRepoIds = new Set(
      latestChecks.map((check) => check.repoId?.trim()).filter(Boolean),
    );
    const missingRepos: string[] = [];
    for (const repoId of requiredRepoIds) {
      if (!latestRepoIds.has(repoId)) {
        const repo = run.repos.find((item) => item.projectId === repoId);
        missingRepos.push(repo ? `${repo.alias}(${repo.projectName})` : repoId);
      }
    }
    if (missingRepos.length > 0) {
      return `以下改动项目尚未执行验证检查（${missingRepos.join("、")}），禁止交付`;
    }
  }
  const unverified = run.review.unverified.map((item) => item.trim()).filter((item) => item.length > 0);
  if (unverified.length > 0) {
    return `存在 ${unverified.length} 项未验证缺口（unverified），禁止交付`;
  }
  return null;
}

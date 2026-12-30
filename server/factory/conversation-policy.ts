export { getVerificationBlockReason } from "../../shared/factory-evidence";
export { interruptionSource, waitingForBotRecovery } from "./recovery-policy";
import type { FactoryRun, FactoryStopAt } from "../../shared/factory";

export type StopAt = FactoryStopAt;

export function automatedControlBlock(run: FactoryRun): string | undefined {
  if (run.stopAt !== "preview" || run.autoMergePr || run.remoteDelivery?.length || run.remoteActivity) {
    return "自动化轮次只能推进停在预览且未进入远端交付的任务";
  }
}

type ConversationContext = Partial<Pick<FactoryRun, "stopAt" | "originAgentId" | "originWorkspaceId">>;

export function canOpenPr(run: ConversationContext & { autopilot?: boolean }): boolean {
  if (run.stopAt !== undefined && run.stopAt !== null) {
    return run.stopAt === "pr" || run.stopAt === "merge";
  }
  return !isConversationRun(run) && run.autopilot === true;
}

export function canAutoMerge(
  run: { stopAt?: StopAt | null; autopilot?: boolean; autoMergePr?: boolean },
  settingsEnabled: boolean,
): boolean {
  return settingsEnabled && run.stopAt === "merge" && run.autoMergePr !== false;
}

export function assertConversationDelivery(
  run: ConversationContext,
  mode: string,
): void {
  if (!isConversationRun(run)) return;
  const stopAt = run.stopAt ?? "preview";
  if (stopAt !== "preview" && !canOpenPr({ stopAt })) {
    throw new Error(`无效的会话终止策略：${String(stopAt)}`);
  }
  if (mode === "keep-branch" || mode === "complete-report") {
    return;
  }
  if (mode === "push-pr" && canOpenPr({ stopAt })) {
    return;
  }
  if (mode === "merge-local") {
    throw new Error(`当前会话策略（stopAt=${stopAt}）禁止本地直接合并（merge-local）`);
  }
  if (mode === "push-pr") {
    throw new Error(`当前会话策略（stopAt=${stopAt}）不允许推送 PR（push-pr）`);
  }
  throw new Error(`当前会话策略（stopAt=${stopAt}）不支持的交付方式：${mode}`);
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

export function isConversationRun(run: ConversationContext): boolean {
  return Boolean(
    run.originAgentId?.trim() ||
      run.originWorkspaceId?.trim() ||
      (run.stopAt !== undefined && run.stopAt !== null),
  );
}

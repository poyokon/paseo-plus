import type { FactoryStopAt } from "../../shared/factory";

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

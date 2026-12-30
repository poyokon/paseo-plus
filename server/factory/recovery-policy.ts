import { getRunRepos, type FactoryRun } from "../../shared/factory";

export function isIsolatedLocalBuild(run: FactoryRun): boolean {
  return run.executionKind === "git-code" && !run.archivedAt && !run.legacyRemoteRecovery && !run.delivery &&
    !run.prUrl && !run.prNumber && !run.permissionWaitingAgentIds?.length &&
    getRunRepos(run).every(repo => repo.worktreeIsolated && repo.isGitRepo && !repo.prNumber && !repo.prUrl && !repo.merged);
}

export function spentBotEvidence(run: FactoryRun) {
  return run.botEvidence?.requirementRevision === run.requirementRevision &&
    run.botEvidence.reworkRound === run.reworkRound;
}

export function botRecoveryScopeBlock(run: FactoryRun): string | undefined {
  if (run.evidenceOnly && spentBotEvidence(run)) return "本轮已尝试补证，请核实未解决的问题，不能重复派发。";
  if (!isIsolatedLocalBuild(run) || !run.activeSlot || run.phase !== "build") {
    return "自动恢复需要独立的开发工作区、明确的岗位且尚未进入外部交付，请先核对现场";
  }
}

export function currentBotRecovery(run: FactoryRun) {
  const entry = run.botRecovery;
  if (!entry || (run.status !== "failed" && run.status !== "interrupted") ||
      entry.requirementRevision !== run.requirementRevision || entry.reworkRound !== run.reworkRound ||
      entry.phase !== run.phase || entry.slot !== run.activeSlot) return;
  if (entry.state === "attempted") return entry;
  if (entry.revision === run.revision && entry.botId === run.originBotId &&
      entry.originAgentId === run.originAgentId && entry.originWorkspaceId === run.originWorkspaceId) return entry;
}

export function waitingForBotRecovery(run: FactoryRun) {
  const entry = currentBotRecovery(run);
  return entry?.state === "waiting" ? entry : undefined;
}

export function isPendingPreview(run: FactoryRun): boolean {
  return run.phase === "review" && Boolean(run.previewPending && run.review) && !run.preview &&
    !run.slotExecution && !run.activeSlot && !run.remoteActivity && !run.remoteDelivery?.length &&
    !run.delivery && !run.prNumber && !run.legacyRemoteRecovery;
}

export function isHostCheckpoint(run: FactoryRun): boolean {
  if (run.slotExecution || run.remoteActivity || run.legacyRemoteRecovery) return false;
  if (run.phase === "build") {
    return (run.activeSlot === "builder" && run.slotExecution === null) ||
      (run.activeSlot === "reviewer" && Boolean(run.build));
  }
  return (run.phase === "prepare" && run.activeSlot === "planner" && run.slotExecution === null) ||
    isPendingPreview(run);
}

export function nextAutoResume(run: FactoryRun): FactoryRun["autoResume"] {
  const { requirementRevision, reworkRound, autoResume } = run;
  const attempts = autoResume?.requirementRevision === requirementRevision && autoResume.reworkRound === reworkRound
    ? autoResume.attempts : 0;
  if (attempts >= 2) return;
  return { requirementRevision, reworkRound, attempts: attempts + 1 };
}

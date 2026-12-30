import { getRunRepos, type FactoryRun } from "../../shared/factory";
import { getCheckIssue, latestCheckRunsByCommand } from "../../shared/factory-evidence";
import type { FactoryBotsBridge } from "../bots/autonomy";
import { botControlIssue } from "./bot-guidance";
import { verifyOwner } from "./bot-recovery";
import type { PaseoApi } from "./profiles";
import { areWorktreeFingerprintsMatching } from "./runner-parallel-review";
import { inspectExecutionRecovery, type RecoveryHost } from "./runner-recovery";
import { NO_CHECK_RUNS_UNVERIFIED_NOTE, startEvidenceReview } from "./state-machine";
import type { ConversationAction, FactorySubmitReviewInput } from "./tools";

async function inspectEvidence(host: RecoveryHost, run: FactoryRun, paseo: PaseoApi) {
  const inspected = await inspectExecutionRecovery(host, run, paseo, true);
  if (inspected.active || inspected.activeShardHandles.size || inspected.dirty ||
      inspected.unverifiedAdvance || inspected.evidenceDrift) {
    throw new Error("原岗位未停写或工作树与提交证据不符，不能自动补证。");
  }
  return inspectEvidenceFingerprints(host, run);
}

export async function inspectEvidenceFingerprints(host: RecoveryHost, run: FactoryRun) {
  const fingerprints = await host.collectWorktreeFingerprints(run);
  if (!fingerprints || getRunRepos(run).some(repo => !fingerprints[repo.projectId])) {
    throw new Error("无法核实补证工作树指纹。");
  }
  for (const check of latestCheckRunsByCommand(run.checkRuns)) {
    const fp = fingerprints[check.repoId || run.projectId];
    if (!fp || (check.worktreeFingerprint && check.worktreeFingerprint !== fp)) {
      throw new Error("检查记录与当前工作树指纹不符，不能复用原复核结论。");
    }
  }
  return fingerprints;
}

export async function startBotEvidence(host: RecoveryHost, bots: FactoryBotsBridge, run: FactoryRun,
  paseo: PaseoApi, input: ConversationAction, botId: string) {
  const issue = botControlIssue(run, input, true);
  if (issue) throw new Error(issue);
  const verify = async () => {
    const fingerprints = await inspectEvidence(host, run, paseo);
    await verifyOwner(bots, paseo, run, { ...input, botId, action: "retry" });
    return fingerprints;
  };
  const result = await host.raceWithAbort(verify(), host.shutdownAbort.signal,
    { ms: host.reconcileTimeoutMs, message: "补证前核实工作区或授权超时" });
  host.assertOpen();
  if (result.aborted || host.requireRun(run.id).revision !== run.revision) throw new Error("补证条件发生变化，请刷新任务。");
  const next = startEvidenceReview(run, input.expectedRevision, host.now(), "host");
  next.botEvidence = {
    requirementRevision: run.requirementRevision, reworkRound: run.reworkRound, fingerprints: result.value,
    owner: { botId, originAgentId: input.originAgentId, originWorkspaceId: input.originWorkspaceId },
  };
  return host.commitRun(next);
}

export function checkBotEvidence(run: FactoryRun, input: FactorySubmitReviewInput, actual: Record<string, string> | null) {
  const baseline = run.botEvidence?.fingerprints;
  if (!areWorktreeFingerprintsMatching(run, baseline, actual)) {
    throw new Error("补证期间工作树指纹已变化或无法核实，禁止复用原复核结论。");
  }
  const missing = new Set(input.unverified);
  const proofs = new Map(input.proofs?.map(proof => [proof.label, proof]));
  const matched = [];
  for (const [index, gap] of (run.review?.unverified ?? []).entries()) {
    if (!gap.trim() || gap === NO_CHECK_RUNS_UNVERIFIED_NOTE) continue;
    const proof = proofs.get("U" + (index + 1));
    if (!proof?.excerpt.trim()) missing.add(gap);
    else matched.push(proof);
  }
  for (const check of latestCheckRunsByCommand(run.checkRuns)) {
    if (!getCheckIssue(check) && check.worktreeFingerprint !== baseline?.[check.repoId || run.projectId]) {
      missing.add("缺少匹配工作树指纹的检查结果：" + check.command);
    }
  }
  return { unverified: [...missing], ...(matched.length ? { proofs: matched } : {}) };
}

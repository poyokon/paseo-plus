import { isFactoryTerminalPhase, type FactoryRun } from "../../shared/factory";
import { canSupplementEvidence, getVerificationBlockReason } from "../../shared/factory-evidence";
import { isUserPaused, readDeliveryLifecycleState } from "./conversation-events";
import { automatedControlBlock } from "./conversation-policy";
import { botRecoveryScopeBlock, currentBotRecovery, isHostCheckpoint, isIsolatedLocalBuild, nextAutoResume, spentBotEvidence } from "./recovery-policy";
import type { ConversationAction } from "./tools";

export const BOT_RECOVERY_GUIDANCE = [
  "自动化轮次确认故障解除且授权充分后，可用对应 retry 或 resume 登记一次恢复。原岗位仍忙时由工厂等待其结束并再次核查。wait_for_worker 表示已登记，不要重复调用。recovery_limit 或 recovery_held 时停止自动重试并说明原因。",
  "处理阻塞先按 runId 重查 factory_autopilot_status。nextStep 是核对指引，afterChecks 只是核实后的候选操作，均不授予权限。只读轮次只查询和报告。先查原岗位、已有回执和现场，仍在运行就等结束事件，用户主动暂停不得自动恢复。远端结果或改动归属不明时停写核实。",
  "未暂停、未达上限，当前轮次已授权、原岗位已停写、故障解除、工作区干净且无重复风险时，必须自主恢复一次。failed 用 retry，interrupted 优先 resume。有未提交改动时，须用户明确授权保留这批改动、归属可证且现场未变，才能通过支持保留改动的入口继续，否则停写请示。恢复后回读最新状态，失败换方法核查，无新事实不重发。",
  "原授权和预算内主动补验。仅当 nextStep 同时给出 afterChecks=retry 和 evidenceOnly=true，核实条件后用 factory_control(action=retry, evidenceOnly=true) 仅派复核岗一次。普通 retry 不等于仅补证。复核后重新查询，确认缺陷后按原范围修复并回归。缺权限、需改变目标或达到上限时请示。检查、实测证据或复核未通过不得验收。遵守原验收人、交付终点与当前轮次权限。",
].join("\n");

function automationHold(run: FactoryRun) {
  if (run.status === "interrupted" && isUserPaused(run)) {
    return { kind: "user_paused", reason: "用户已暂停，等待用户明确要求恢复。" };
  }
  if (run.permissionWaitingAgentIds?.length) {
    return { kind: "wait_for_permission", reason: "原岗位正在等待权限。核对具体对象和授权范围，缺少权限时请示，不要重派。" };
  }
  const entry = currentBotRecovery(run);
  if ((run.status === "failed" || run.status === "interrupted") && run.evidenceOnly && spentBotEvidence(run)) {
    return { kind: "recovery_limit", reason: "本轮自动补证未完成，请核对现场，不要重复派发。" };
  }
  if (entry?.state === "waiting") {
    return { kind: "wait_for_worker", reason: "已登记等待原岗位结束，届时重新核查授权、回执与工作区。尚未恢复，不要重复请求。" };
  }
  if (entry?.state === "held") return { kind: "recovery_held", reason: "恢复核查未通过，请查看具体原因，保留现场并请示。" };
  if (entry?.state === "attempted") return { kind: "recovery_limit", reason: "当前岗位本轮已尝试自动恢复，请更换方法核实，不要重复执行。" };
  if (run.status === "interrupted" && isHostCheckpoint(run) && !nextAutoResume(run)) {
    return { kind: "recovery_limit", reason: "本轮已达到自动续跑上限，请核对原因并请示，不能自动追加尝试。" };
  }
}

export function botEvidenceIssue(run: FactoryRun): string | undefined {
  const blocked = automatedControlBlock(run);
  if (blocked) return blocked;
  if (!run.originBotId || !isIsolatedLocalBuild(run) || run.activeSlot || run.activeAgentId ||
      !canSupplementEvidence(run) || run.review?.failureKind === "permission" ||
      readDeliveryLifecycleState(run) !== "none") {
    return "仅允许对已获批准、无代码阻断且仍缺证的空闲预览任务补证。";
  }
  if (spentBotEvidence(run)) return "本轮已自动补证一次，请核实剩余缺口，不能重复派发。";
}

export function botNextStep(run: FactoryRun) {
  if (isFactoryTerminalPhase(run.phase)) return;
  const hold = automationHold(run);
  if (hold) return hold;
  if (run.status === "needs_input") {
    return { kind: "needs_decision", reason: "先查原委托和已有答复，仅对尚未决定的范围或权限请示。" };
  }
  if (run.status === "failed" || run.status === "interrupted") {
    if (run.remoteActivity || run.remoteDelivery?.length || run.legacyRemoteRecovery ||
        run.delivery || run.prNumber || run.prUrl || (run.phase === "review" && run.stopAt !== "preview")) {
      return { kind: "reconcile_remote", reason: "先核对远端分支、提交与交付回执。复用已有结果，结果不明时停写，禁止重复交付。" };
    }
    const reason = run.recoveryPending
      ? "恢复核对尚未完成。先核对原岗位、回执和工作树，保留已完成项，暂不提交变更或验收。"
      : "先核对原岗位、回执、工作区和故障是否解除。仅原岗位仍忙时，已获授权的自动化轮次可登记一次恢复，等待结束事件，不重复执行。";
    return { kind: "check_execution", reason, afterChecks: run.status === "failed" ? "retry" : "resume" };
  }
  if (run.recoveryPending) {
    return { kind: "check_execution", reason: "恢复核对尚未完成，等待原执行结果，不要重复派发。" };
  }
  if (run.phase !== "review" || run.status !== "ready") return;
  const delivery = readDeliveryLifecycleState(run);
  if (delivery === "drifted" || delivery === "blocked" || delivery === "in_progress" || run.remoteActivity) {
    return { kind: "reconcile_remote", reason: "先核对当前 PR、提交和 CI 状态，交付进行中或结果未明时不能重发。" };
  }
  if (!getVerificationBlockReason(run)) return;
  const failure = run.review?.failureKind;
  if (failure === "permission") {
    return { kind: "wait_for_permission", reason: "复核受权限阻塞。核对当前环境的授权，缺权限时只请求该项许可，不做代码返工。" };
  }
  if (failure === "environment" || failure === "quota" || failure === "network") {
    return { kind: "check_environment", reason: "先核实环境、额度和连接是否恢复，在原预算内补验。故障未解除不重复返工。" };
  }
  if (!run.review || run.review.verdict !== "approved" || run.review.blockers.some(item => item.trim())) {
    return { kind: "check_review", reason: "核对独立复核与阻断项，先排除环境和权限问题。确认缺陷后按原范围修复并回归，达到上限时请示，不得验收。" };
  }
  const reason = "检查未通过或证据不完整。核对最新同名检查、测试数量与未验证项，证据未齐不得验收。";
  if (spentBotEvidence(run)) return { kind: "recovery_limit", reason: reason + "本轮已自动补证一次，请核实剩余缺口。" };
  if (botEvidenceIssue(run)) return { kind: "verify_evidence", reason };
  return { kind: "verify_evidence", reason, afterChecks: "retry", evidenceOnly: true };
}

export function botControlIssue(run: FactoryRun, input: ConversationAction, automated: boolean): string | undefined {
  const block = automated && automatedControlBlock(run);
  if (block) return block;
  if (input.expectedRevision !== run.revision) return "任务状态已变更，请重新查询当前状态并重新判断下一步。";
  const { action } = input;
  if (input.evidenceOnly) {
    if (!automated || action !== "retry" || input.preserveChanges || input.crossSessionSupervisor ||
        input.feedback || input.answers || input.acceptMode || input.keepWorktree) return "仅补证须由获授权的原 Bot 自动化轮次单独请求。";
    return botEvidenceIssue(run);
  }
  if (run.recoveryPending && (action === "change" || action === "accept")) {
    return "请先核对原岗位并通过继续入口恢复任务，再重新查询状态。";
  }
  if (action === "resume" && run.status === "failed") {
    return "失败状态无法续跑。先核对原岗位、回执和工作树，故障解除且可安全重试时使用 retry。";
  }
  if (automated && (action === "resume" || action === "retry" || action === "change")) {
    return automationHold(run)?.reason ?? (action === "change" ? undefined : botRecoveryScopeBlock(run));
  }
  if (action === "accept" && run.phase === "review" && run.status === "ready" && !run.delivery?.merged) {
    return getVerificationBlockReason(run) ?? undefined;
  }
}

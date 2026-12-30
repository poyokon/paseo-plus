import { botBindingIssue, boundBotId, isActiveBotAgent, isExcludedBotSession, isUpstreamRoutine, upstreamBotId } from "../../shared/bots";
import type { FactoryRun } from "../../shared/factory";
import { upstreamOwnerKey } from "../../shared/upstream-bots";
import { evaluateBotToolAction, type FactoryBotsBridge } from "../bots/autonomy";
import { botControlIssue } from "./bot-guidance";
import { automatedControlBlock } from "./conversation-policy";
import type { PaseoApi } from "./profiles";
import { botRecoveryScopeBlock, waitingForBotRecovery } from "./recovery-policy";
import { inspectExecutionRecovery, recoverExecution, type RecoveryHost } from "./runner-recovery";
import { allowsBotRun } from "./scope";
import { recordProgress, retryRun } from "./state-machine";
import type { ConversationAction } from "./tools";

type Recovery = NonNullable<FactoryRun["botRecovery"]>;

export async function verifyOwner(bots: FactoryBotsBridge, paseo: PaseoApi, run: FactoryRun,
  request: Pick<Recovery, "originAgentId" | "originWorkspaceId" | "botId" | "action">) {
  const { originAgentId: id, originWorkspaceId, botId, action } = request;
  if (run.originBotId !== botId || run.originAgentId !== id || run.originWorkspaceId !== originWorkspaceId) {
    throw new Error("自动恢复须由原 Bot 话题发起");
  }
  const agent = (await paseo.agents.ref(id).refresh())?.agent;
  if (!agent || agent.id !== id || agent.workspaceId !== originWorkspaceId || agent.archivedAt ||
      agent.status === "closed" || isExcludedBotSession(agent) || isUpstreamRoutine(agent)) {
    throw new Error("恢复发起会话已变化，请重新核实授权");
  }
  const mark = bots.autonomy.getAutomatedTurn(id);
  if (mark && (mark.botId !== botId || mark.kind === "schedule")) throw new Error("当前轮次不能自动恢复");
  const upstream = upstreamOwnerKey(botId);
  const owner = upstream ? await bots.resolveUpstream?.(upstream) : await bots.resolveActiveAgentForBot(botId);
  if (!owner || owner.id !== botId || !allowsBotRun(owner, run)) throw new Error("恢复授权或项目范围已变化");
  if ("threads" in owner) {
    if (upstream || !isActiveBotAgent(owner, id) || botBindingIssue(owner, agent) ||
        (boundBotId(agent) && boundBotId(agent) !== owner.id)) throw new Error("原 Bot 话题已被接管或关闭");
    await bots.checkWorkspace?.(owner, id, originWorkspaceId, paseo);
  } else if (!owner.enabled || upstreamBotId(agent) !== upstream || boundBotId(agent)) {
    throw new Error("原版 Bot 的绑定已变化");
  }
  const denied = evaluateBotToolAction(owner, "factory_control", { action }) ?? automatedControlBlock(run);
  if (denied) throw new Error(denied);
}

function recoveryRequest(run: FactoryRun, input: ConversationAction, botId: string): Recovery {
  const { action, originAgentId, originWorkspaceId } = input;
  if (run.originBotId !== botId || run.originAgentId !== originAgentId ||
      run.originWorkspaceId !== originWorkspaceId || input.crossSessionSupervisor) {
    throw new Error("自动恢复须由原 Bot 话题发起");
  }
  const issue = botControlIssue(run, input, true);
  if (issue) throw new Error(issue);
  if (input.preserveChanges) throw new Error("自动恢复不能代替用户确认保留改动，请通过手动入口核对该批改动");
  if (!((action === "retry" && run.status === "failed") || (action === "resume" && run.status === "interrupted"))) {
    throw new Error("仅对失败执行 retry，对中断执行 resume，请重新核对当前状态");
  }
  return {
    action, originAgentId, originWorkspaceId, botId, state: "waiting", revision: run.revision,
    requirementRevision: run.requirementRevision, reworkRound: run.reworkRound,
    phase: run.phase, slot: run.activeSlot, workers: [],
  };
}

async function checkRecovery(host: RecoveryHost, bots: FactoryBotsBridge, run: FactoryRun, paseo: PaseoApi, request: Recovery) {
  const block = botRecoveryScopeBlock(run);
  if (block) throw new Error(block);
  const inspected = await inspectExecutionRecovery(host, run, paseo, true);
  const workers = [...inspected.activeShardHandles.values()].map(handle => handle.id);
  if (inspected.active) workers.push(inspected.active.id);
  if (request.workers.length && workers.some(id => !request.workers.includes(id))) {
    throw new Error("等待期间出现新的活动岗位，请核实执行归属");
  }
  if (!workers.length) {
    const finished = [inspected.completed, ...inspected.completedShards.values()];
    if (finished.some(agent => agent && request.workers.includes(agent.id) && (agent.status === "error" || agent.lastError))) {
      throw new Error("等待中的原岗位结束时报错，请重新核实故障原因");
    }
    if (inspected.dirty || inspected.unverifiedAdvance || inspected.evidenceDrift) {
      throw new Error("工作树有未确认改动或提交证据发生变化，请先核实改动和保留授权");
    }
    if (inspected.receipt && run.slotExecution?.slot === run.activeSlot) {
      throw new Error("原岗位已提交回执，请核对本轮结果，不能重复派发");
    }
  }
  await verifyOwner(bots, paseo, run, request);
  return { inspected, workers };
}

export async function recoverBotTask(
  host: RecoveryHost,
  bots: FactoryBotsBridge | undefined,
  run: FactoryRun,
  paseo: PaseoApi,
  commitRetry: (current: FactoryRun, retried: FactoryRun) => Promise<FactoryRun>,
  start?: { input: ConversationAction; botId: string },
  receiptAgentId?: string,
): Promise<FactoryRun> {
  const request = start ? recoveryRequest(run, start.input, start.botId) : waitingForBotRecovery(run);
  if (!request) return run;
  let checked: Awaited<ReturnType<typeof checkRecovery>>;
  try {
    if (!bots) throw new Error("无法核实 Bot 当前授权");
    const result = await host.raceWithAbort(checkRecovery(host, bots, run, paseo, request),
      host.shutdownAbort.signal, { ms: host.reconcileTimeoutMs, message: "原岗位或工作区核查超时" });
    host.assertOpen();
    if (result.aborted || host.requireRun(run.id).revision !== run.revision) return run;
    checked = result.value;
    if (receiptAgentId) {
      const { inspected } = checked;
      if (inspected.ownedShards.length || (inspected.active ?? inspected.originalIdle)?.id !== receiptAgentId) {
        throw new Error("原岗位回执到达，但无法安全接续原执行，请核对回执，禁止重新派发");
      }
    }
  } catch (error) {
    host.assertOpen();
    if (start) throw error;
    const message = error instanceof Error ? error.message : "原执行状态未知";
    const held = recordProgress(run, "host", "bot_recovery_held", message, host.now());
    held.botRecovery = { ...request, state: "held", revision: held.revision, workers: [] };
    held.lastError = "自动恢复暂停：" + message;
    return host.commitRun(held);
  }

  const { workers, inspected } = checked;
  if (receiptAgentId) {
    const current: FactoryRun = { ...run, recoveryPending: true,
      botRecovery: { ...request, state: "attempted", revision: run.revision + 1, workers: [] } };
    return recoverExecution(host, current, paseo, undefined, true, undefined, inspected);
  }
  if (workers.length) {
    if (!start) return run;
    const waiting = recordProgress(run, "host", "bot_recovery_waiting", "等待原岗位结束后重新核查", host.now());
    waiting.botRecovery = { ...request, revision: waiting.revision, workers };
    return host.commitRun(waiting);
  }

  const current = structuredClone(run);
  current.botRecovery = { ...request, state: "attempted", revision: run.revision + 1, workers: [] };
  if (request.action === "resume" || inspected.ownedShards.length || inspected.receipt) {
    return recoverExecution(host, current, paseo, {
      runId: current.id, expectedRevision: current.revision, action: "resume",
    }, false, undefined, inspected);
  }
  const retried = retryRun(current, current.revision, "已核实原岗位停写，Bot 本轮自动重试一次", host.now(), "host");
  retried.slotExecution = null;
  return commitRetry(current, retried);
}

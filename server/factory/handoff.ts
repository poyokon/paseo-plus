import type { FactoryRun } from "../../shared/factory";

export function ownsTurn(run: FactoryRun | undefined, bound: FactoryRun, agentId: string) {
  if (!run || run.status !== "running" || run.id !== bound.id || run.currentRole !== bound.currentRole ||
      run.currentStageId !== bound.currentStageId || run.activeAgentId !== agentId) return false;
  const role = run.roleAgents[run.currentRole];
  const stage = run.stages.find(item => item.id === run.currentStageId);
  const original = bound.stages.find(item => item.id === bound.currentStageId);
  return role?.agentId === agentId && stage?.agentId === agentId && stage.status === "running" &&
    role.botId === bound.roleAgents[bound.currentRole]?.botId &&
    role.appointmentId === bound.roleAgents[bound.currentRole]?.appointmentId &&
    role.termId === bound.roleAgents[bound.currentRole]?.termId && stage.termId === role.termId &&
    (!role.termId || !run.revokedTerms?.includes(role.termId)) &&
    !!stage.clientMessageId && stage.clientMessageId === original?.clientMessageId;
}

export function revokeTerm(run: FactoryRun, role = run.currentRole) {
  const term = run.roleAgents[role]?.termId;
  if (term && !run.revokedTerms?.includes(term)) run.revokedTerms = [...(run.revokedTerms ?? []), term];
}

export function stopState(previous: FactoryRun, intent: "pause" | "cancel", at: string, failed = false) {
  const run = structuredClone(previous);
  revokeTerm(run);
  delete run.detached;
  run.status = failed ? "stop_unconfirmed" : "stopping";
  run.stopIntent = intent;
  run.activeAgentId = null;
  run.pendingPermission = null;
  run.pendingGate = null;
  run.updatedAt = at;
  run.revision++;
  const role = run.roleAgents[run.currentRole];
  if (role) {
    role.status = run.status;
    role.updatedAt = at;
  }
  run.history.push({
    id: run.id + ":" + run.history.length, at, stageId: run.currentStageId, role: run.currentRole,
    agentId: role?.agentId ?? null, termId: role?.termId, event: run.status,
    detail: failed ? "停止未确认，请核对岗位会话、队列及待授权请求后重新检查" : "正在核对原岗位是否已停止",
  });
  return run;
}

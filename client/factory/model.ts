import {
  FACTORY_ROLES,
  FACTORY_ROLE_LABELS,
  FACTORY_STAGE_META,
  type FactoryGateKind,
  type FactoryProfileInfo,
  type FactoryRole,
  type FactoryRun,
  type FactoryRunStatus,
  type FactoryStageId,
  type FactoryStageStatus,
} from "../../shared/factory";

export const FLOW_MAIN_STAGES = [
  "intake", "design", "implement", "test", "deliver",
  "release_gate", "review", "close_gate", "closing", "completed",
] as const satisfies readonly FactoryStageId[];

export const FLOW_REWORK_LOOPS = [
  ["test", "rework", "test"],
  ["review", "rework", "test"],
] as const;

export type FactoryTone = "muted" | "success" | "warning" | "danger" | "info";

const STAGE_STATUS: Record<FactoryStageStatus, [string, FactoryTone]> = {
  pending: ["待开始", "muted"],
  running: ["执行中", "info"],
  passed: ["已通过", "success"],
  rework: ["需返工", "warning"],
  waiting_gate: ["待确认", "warning"],
  skipped: ["已跳过", "muted"],
  failed: ["失败", "danger"],
  canceled: ["已终止", "danger"],
};

const RUN_STATUS: Record<FactoryRunStatus, [string, FactoryTone]> = {
  running: ["运行中", "info"],
  waiting_gate: ["等待门禁", "warning"],
  paused: ["已暂停", "warning"],
  completed: ["已完成", "success"],
  failed: ["失败", "danger"],
  canceled: ["已终止", "danger"],
};

const GATE_LABELS: Record<FactoryGateKind, string> = {
  release: "发布确认",
  close: "合并与清理确认",
  rework_escalation: "超限返工确认",
  stage_approval: "阶段推进确认",
  manual_intervention: "人工介入",
  issue_confirm: "立项建单确认",
};

const ROLE_ICONS: Record<FactoryRole, string> = {
  supervisor: "Crown",
  architect: "Compass",
  lead: "Cpu",
  developer: "Code",
  tester: "FlaskConical",
  reviewer: "GitPullRequest",
  ops: "Wrench",
};

export const stageStatusPresentation = (status: FactoryStageStatus) => STAGE_STATUS[status];
export const runStatusPresentation = (status: FactoryRunStatus) => RUN_STATUS[status];
export const gateKindLabel = (kind: FactoryGateKind) => GATE_LABELS[kind];
export const roleIcon = (role: FactoryRole) => ROLE_ICONS[role];

export function isActiveRun(run: FactoryRun): boolean {
  return run.pendingGate !== null || ["running", "waiting_gate", "paused"].includes(run.status);
}

export function newestRunsFirst(left: FactoryRun, right: FactoryRun): number {
  return Date.parse(right.updatedAt) - Date.parse(left.updatedAt) ||
    Date.parse(right.createdAt) - Date.parse(left.createdAt);
}

export function pickWorkspaceRun(runs: readonly FactoryRun[], workspaceId: string): FactoryRun | null {
  return runs.filter(run => run.workspaceId === workspaceId).sort((left, right) =>
    Number(isActiveRun(right)) - Number(isActiveRun(left)) || newestRunsFirst(left, right),
  )[0] ?? null;
}

export function formatElapsed(startedAt: string | null, finishedAt: string | null, nowMs: number): string {
  if (!startedAt) return "—";
  const seconds = Math.floor(((finishedAt ? Date.parse(finishedAt) : nowMs) - Date.parse(startedAt)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

export function buildRosterCards(
  run: FactoryRun,
  profiles: readonly FactoryProfileInfo[],
  roleBindings: Partial<Record<FactoryRole, string | null>>,
  nowMs = Date.now(),
  resolvedBindings: Partial<Record<FactoryRole, string | null>> = {},
) {
  return FACTORY_ROLES.map(role => {
    const agent = run.roleAgents[role];
    const profileId = roleBindings[role] ?? null;
    const configured = profiles.find(item => item.id === profileId);
    const profile = configured ?? profiles.find(item => item.id === (resolvedBindings[role] ?? agent?.profileId));
    const current = isActiveRun(run) && role === run.currentRole;
    const records = run.stages.filter(record =>
      record.role === role && (record.startedAt || record.agentId),
    ).sort((left, right) => {
      const timestamp = (value: string | null) => value ? Date.parse(value) : 0;
      return timestamp(right.startedAt) - timestamp(left.startedAt);
    });
    const latest = records.find(record => current && record.id === run.currentStageId) ?? records[0];
    const historical = run.history.findLast(entry => entry.role === role && entry.agentId);
    return {
      role,
      label: FACTORY_ROLE_LABELS[role],
      icon: roleIcon(role),
      current,
      binding: profileId === null ? "自动匹配" : configured?.name ?? `不可用的 Profile（${profileId}）`,
      profileName: agent?.profileName ?? profile?.name ?? null,
      model: agent?.model || profile?.model || null,
      provider: agent?.provider || profile?.provider || null,
      agentId: (current ? run.activeAgentId : null) ?? agent?.agentId ?? latest?.agentId ?? historical?.agentId ?? null,
      status: current && run.pendingPermission ? "permission" : current ? run.status : agent?.status ?? null,
      stageId: current ? run.currentStageId : latest?.id ?? historical?.stageId ?? null,
      elapsed: formatElapsed(latest?.startedAt ?? null, latest?.finishedAt ?? null,
        current && run.status === "running" ? nowMs : Date.parse(run.updatedAt)),
    };
  });
}

export function buildFlowView(run: FactoryRun) {
  const stages = new Map(run.stages.map(record => [record.id, record]));
  const node = (id: FactoryStageId) => {
    const record = stages.get(id) ?? null;
    const meta = FACTORY_STAGE_META[id];
    const current = id === run.currentStageId;
    const status = current && run.pendingGate ? "waiting_gate"
      : id === "completed" && run.status === "completed" ? "passed"
      : id === "design" && run.skipDesign && (!record || record.status === "pending") ? "skipped"
      : record?.status ?? "pending";
    const [label, tone] = current && run.status === "paused"
      ? runStatusPresentation("paused") : stageStatusPresentation(status);
    return {
      id, record, status, label, tone, current, title: meta.title, gate: Boolean(meta.isGate),
      role: current ? run.currentRole : record?.role ?? meta.defaultRole,
    };
  };
  const nodes = FLOW_MAIN_STAGES.map(node);
  const lastRejection = run.history.findLast(entry =>
    ["rework", "changes_requested", "reject_rework"].includes(entry.event),
  );
  const reworkRecord = stages.get("rework");
  const testRecord = stages.get("test");
  const onRework = run.currentStageId === "rework" || run.pendingGate?.nextStageId === "rework" ||
    (run.currentStageId === "test" && reworkRecord?.status === "passed" &&
      testRecord?.reworkRound === run.reworkCount && run.reworkCount > 0);
  const loops = FLOW_REWORK_LOOPS.map(([from, via, to]) => {
    const rejection = run.history.findLast(entry =>
      entry.stageId === from && ["rework", "changes_requested", "reject_rework"].includes(entry.event),
    );
    const source = stages.get(from);
    return {
      from, via, to,
      active: onRework && isActiveRun(run) &&
        (lastRejection ? lastRejection.stageId === from : source?.status === "rework"),
      used: Boolean(rejection || source?.status === "rework"),
      summary: rejection?.detail ?? (source?.status === "rework" ? source.summary ?? source.findings[0] : null),
    };
  });
  return {
    nodes,
    connections: nodes.slice(1).map((next, index) => {
      const previous = nodes[index];
      const tone: FactoryTone = next.current ? next.tone
        : previous.status === "passed" && next.status === "passed" ? "success" : "muted";
      return { from: previous.id, to: next.id, tone };
    }),
    rework: {
      ...node("rework"),
      loops,
      round: `${run.reworkCount} / ${run.maxAutoRework}`,
      summary: lastRejection?.detail ?? loops.find(loop => loop.active)?.summary ??
        loops.find(loop => loop.summary)?.summary ?? null,
    },
  };
}

export function summarizeWorkspaceBadge(run: FactoryRun | null | undefined) {
  if (!run || !isActiveRun(run)) return null;
  if (run.pendingPermission) {
    return {
      label: `工厂 · ${FACTORY_ROLE_LABELS[run.pendingPermission.role]}待权限`,
      tone: "warning" as const,
      icon: "ShieldCheck",
    };
  }
  if (run.pendingGate || run.status === "waiting_gate") {
    return { label: "工厂 · 待审门禁", tone: "warning" as const, icon: "ShieldCheck" };
  }
  if (run.status === "paused") {
    return { label: "工厂 · 已暂停", tone: "warning" as const, icon: "Pause" };
  }
  if (run.currentStageId === "rework") {
    return { label: `工厂 · 返工 ${run.reworkCount}/${run.maxAutoRework}`, tone: "warning" as const, icon: "RotateCcw" };
  }
  return { label: `工厂 · ${FACTORY_STAGE_META[run.currentStageId].title}`, tone: "info" as const, icon: "Factory" };
}

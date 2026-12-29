import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { UpstreamPolicy } from "../../shared/upstream-bots";
import type { BotRecord } from "../../shared/bots";

export interface AutomatedTurn {
  botId: string;
  messageId: string;
  turnId?: string;
  kind?: "schedule";
}

export function createBotAutonomy(now = Date.now, ttlMs = 600_000) {
  type State = {
    marks: Map<string, AutomatedTurn & { expiresAt: number }>;
    turn?: { id: string; candidates: string[] };
  };
  const states = new Map<string, State>();
  function liveState(agentId: string) {
    const state = states.get(agentId);
    if (!state) return;
    for (const [id, mark] of state.marks) {
      const activeSchedule = mark.kind === "schedule" && mark.turnId !== undefined && mark.turnId === state.turn?.id;
      if (mark.expiresAt <= now() && !activeSchedule) state.marks.delete(id);
    }
    if (state.marks.size || state.turn) return state;
    states.delete(agentId);
  }

  function newMark(info: AutomatedTurn) {
    return { ...info, expiresAt: now() + (info.kind === "schedule" ? 24 * 60 * 60_000 : ttlMs) };
  }

  return {
    markAutomatedTurn(agentId: string, info: AutomatedTurn) {
      for (const id of states.keys()) liveState(id);
      const state: State = states.get(agentId) ?? { marks: new Map() };
      state.marks.set(info.messageId, newMark(info));
      states.set(agentId, state);
    },
    clearAutomatedTurn(agentId: string, messageId?: string) {
      if (!messageId) states.delete(agentId);
      else {
        states.get(agentId)?.marks.delete(messageId);
        liveState(agentId);
      }
    },
    hasAutomatedTurn(agentId: string) {
      return Boolean(liveState(agentId)?.marks.size);
    },
    getAutomatedTurn(agentId: string) {
      const state = liveState(agentId);
      if (!state) return;
      if (!state.turn) return state.marks.values().next().value;
      for (const id of state.turn.candidates) {
        const mark = state.marks.get(id);
        if (mark) return mark;
      }
    },
    beginTurn(agentId: string, turnId: string) {
      const state: State = liveState(agentId) ?? { marks: new Map() };
      if (state.turn?.id === turnId) return;
      state.turn = {
        id: turnId,
        candidates: [...state.marks.values()].filter((mark) => !mark.turnId).map((mark) => mark.messageId),
      };
      states.set(agentId, state);
    },
    identifyTurn(agentId: string, turnId: string, messageId: string, recovered?: Pick<AutomatedTurn, "botId" | "kind">) {
      const state = liveState(agentId);
      if (!state?.turn || state.turn.id !== turnId) return;
      let mark = state.marks.get(messageId);
      if (!mark && recovered) {
        mark = newMark({ ...recovered, messageId });
        state.marks.set(messageId, mark);
      }
      if (mark) mark.turnId = turnId;
      state.turn.candidates = mark ? [messageId] : [];
    },
    finishTurn(agentId: string, turnId: string) {
      const state = states.get(agentId);
      if (!state) return;
      const mark = [...state.marks.values()].find((mark) => mark.turnId === turnId);
      if (mark) state.marks.delete(mark.messageId);
      if (state.turn?.id === turnId) state.turn = undefined;
      liveState(agentId);
      return mark;
    },
  };
}

export function evaluateBotToolAction(bot: Pick<UpstreamPolicy, "autonomy">, toolName: string,
  input: { stopAt?: unknown; autoMergePr?: unknown; action?: unknown },
  turnKind?: AutomatedTurn["kind"]): string | undefined {
  if (toolName === "factory_autopilot_status" || toolName === "factory_list_docker_envs") return;
  if (turnKind === "schedule") {
    return "定时巡检轮次仅允许只读查询，禁止发起或变更工厂任务。";
  }
  if (toolName === "factory_discard_runs") return "自动化轮次仅可查询待处理任务，禁止批量放弃。";
  if (toolName === "factory_deploy_staging" || toolName === "factory_archive_runs" ||
      (toolName === "factory_launch_autopilot" &&
        ((input.stopAt !== undefined && input.stopAt !== "preview") || input.autoMergePr === true)) ||
      (toolName === "factory_control" && input.action === "accept")) {
    return "自动化轮次禁止发布、归档、创建 PR、合并或验收，请由用户在手动轮次操作。";
  }
  const { mode, allowedActions } = bot.autonomy;
  if (mode === "report_only" || mode === "confirm_each_action") {
    return "当前 Bot 的自主权设置要求由用户发起工厂写操作。";
  }
  const permission = toolName === "factory_launch_autopilot" ? "factory_launch_preview"
    : toolName === "factory_control" ? `factory_control_${String(input.action)}` : undefined;
  if (!allowedActions.some((action) => action === permission)) return "此工厂操作未获 Bot 自主执行授权。";
  if (toolName === "factory_launch_autopilot" && input.stopAt === undefined) {
    return '自动化轮次必须显式传入 stopAt: "preview"。';
  }
}

export interface CreateScheduledThreadOptions {
  agentId?: string;
  signal?: AbortSignal;
  verifyLease?: () => boolean;
}

export interface FactoryBotsBridge {
  resolveUpstream?(botId: string): Promise<UpstreamPolicy | undefined>;
  checkWorkspace?(bot: BotRecord, agentId: string, workspaceId: string, paseo: PluginHandlerContext["paseo"]): Promise<void>;
  resolveBotById?(botId: string): Promise<BotRecord | undefined>;
  resolveBotForAgent(agentId: string): Promise<BotRecord | undefined>;
  isKnownBotAgent?(agentId: string): Promise<boolean>;
  resolveActiveAgentForBot(botId: string): Promise<BotRecord | undefined>;
  resolveTargetAgentForRun?(botId: string, originAgentId?: string | null): Promise<{ bot: BotRecord; agentId: string } | undefined>;
  createScheduledThread?(
    botId: string,
    title: string,
    paseo: PluginHandlerContext["paseo"],
    options?: CreateScheduledThreadOptions,
  ): Promise<{ bot: BotRecord; agentId: string; workspaceId: string } | undefined>;
  rollbackScheduledThread?(
    botId: string,
    agentId: string,
    paseo: PluginHandlerContext["paseo"],
  ): Promise<void>;
  autonomy: ReturnType<typeof createBotAutonomy>;
}

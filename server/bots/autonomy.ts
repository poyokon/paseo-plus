import type { BotRecord } from "../../shared/bots";

export interface AutomatedTurn {
  botId: string;
  messageId: string;
  turnId?: string;
}

export function createBotAutonomy(now = Date.now, ttlMs = 600_000) {
  type State = {
    marks: Map<string, AutomatedTurn & { expiresAt: number }>;
    turnId?: string;
    manual?: boolean;
  };
  const states = new Map<string, State>();
  function liveState(agentId: string) {
    const state = states.get(agentId);
    if (!state) return;
    for (const [id, mark] of state.marks) {
      if (mark.expiresAt <= now()) state.marks.delete(id);
    }
    if (state.marks.size) return state;
    states.delete(agentId);
  }

  return {
    markAutomatedTurn(agentId: string, info: AutomatedTurn) {
      for (const id of states.keys()) liveState(id);
      const state: State = states.get(agentId) ?? { marks: new Map() };
      state.marks.set(info.messageId, { ...info, expiresAt: now() + ttlMs });
      states.set(agentId, state);
    },
    clearAutomatedTurn(agentId: string, messageId?: string) {
      if (!messageId) states.delete(agentId);
      else {
        states.get(agentId)?.marks.delete(messageId);
        liveState(agentId);
      }
    },
    getAutomatedTurn(agentId: string) {
      const state = liveState(agentId);
      if (!state || state.manual) return;
      return [...state.marks.values()].find((mark) => mark.turnId === state.turnId) ?? state.marks.values().next().value;
    },
    beginTurn(agentId: string, turnId: string | null) {
      const state = liveState(agentId);
      if (state) {
        state.turnId = turnId ?? undefined;
        state.manual = false;
      }
    },
    identifyTurn(agentId: string, turnId: string, messageId: string) {
      const state = liveState(agentId);
      if (!state || state.turnId !== turnId) return;
      const mark = state.marks.get(messageId);
      if (mark) mark.turnId = turnId;
      else state.manual = true;
    },
    finishTurn(agentId: string, turnId: string, messageId?: string) {
      const state = liveState(agentId);
      if (!state) return;
      for (const mark of state.marks.values()) {
        if (mark.turnId === turnId || mark.messageId === messageId) state.marks.delete(mark.messageId);
      }
      if (state.turnId === turnId) {
        state.turnId = undefined;
        state.manual = false;
      }
      liveState(agentId);
    },
  };
}

export function evaluateBotToolAction(bot: Pick<BotRecord, "autonomy">, toolName: string,
  input: { stopAt?: unknown; autoMergePr?: unknown; action?: unknown }): string | undefined {
  if (toolName === "factory_autopilot_status" || toolName === "factory_list_docker_envs") return;
  if (toolName === "factory_deploy_staging" || toolName === "factory_archive_runs" ||
      (toolName === "factory_launch_autopilot" && (input.stopAt !== "preview" || input.autoMergePr === true)) ||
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
}

export interface FactoryBotsBridge {
  resolveBotForAgent(agentId: string): Promise<BotRecord | undefined>;
  resolveActiveAgentForBot(botId: string): Promise<BotRecord | undefined>;
  autonomy: ReturnType<typeof createBotAutonomy>;
}

import { boundBotId, isExcludedBotSession, type BotDraft, type BotRecord, type BotThreadRef } from "../../shared/bots";

export function newBotDraft(): BotDraft {
  return {
    name: "",
    roleTitle: "",
    avatar: { kind: "icon", value: "Bot", accent: "#6366F1" },
    persona: { systemPrompt: "", tone: "" },
    runtime: { provider: "", model: "" },
    scope: { mode: "all_projects", projectIds: [] },
  };
}

export function sortBots(bots: readonly BotRecord[]) {
  return [...bots].sort((a, b) => Number(b.pinned) - Number(a.pinned) ||
    a.name.localeCompare(b.name, "zh-CN") || a.id.localeCompare(b.id));
}

export function botOwnerIds(bots: readonly BotRecord[]) {
  return new Set(bots.flatMap((bot) => [
    ...bot.threads.map((thread) => thread.agentId),
    ...(bot.activeAgentId ? [bot.activeAgentId] : []),
  ]));
}

type SidebarAgent = Parameters<typeof isExcludedBotSession>[0] & {
  id: string;
  title: string | null;
  status: string;
  archivedAt?: string | null;
}

export function isAdoptable(agent: SidebarAgent, bots: readonly BotRecord[], owned: ReadonlySet<string>, query: string) {
  const term = query.trim().toLowerCase();
  return !agent.archivedAt && agent.status !== "closed" && !isExcludedBotSession(agent) &&
    !owned.has(agent.id) && !bots.some((bot) => bot.id === boundBotId(agent)) &&
    (!term || agent.id.toLowerCase().includes(term) || agent.title?.toLowerCase().includes(term) === true);
}

export function isVisibleUnarchivedAgent(agent: { id: string; archivedAt?: string | null }) {
  return !agent.archivedAt;
}

export function idleAdoptionBots(bots: readonly BotRecord[], visibleAgents: readonly { id: string }[]) {
  const visibleIds = new Set(visibleAgents.map(({ id }) => id));
  return bots.filter(({ activeAgentId }) => !activeAgentId || !visibleIds.has(activeAgentId));
}

export function botOnlyWorkspaceKeys(owned: readonly string[], visible: readonly string[]): Set<string> {
  const ordinary = new Set(visible);
  return new Set(owned.filter((key) => !ordinary.has(key)));
}

export function botStatus(status: string | null | undefined) {
  if (status === "running" || status === "initializing") return { label: "运行中", tone: "info" } as const;
  if (status === "idle") return { label: "空闲", tone: "success" } as const;
  if (status === "error") return { label: "在线，有错误", tone: "danger" } as const;
  return { label: "待命", tone: "muted" } as const;
}

export type BotRuntime = BotDraft["runtime"];

export type BotRuntimeTransition = {
  provider?: string;
  model?: string;
  thinkingOptionId?: string;
  allowedThinkingOptionIds?: readonly string[];
};

export function normalizeProviderId(provider: string): string {
  return provider.trim().split("/")[0] ?? "";
}

function buildBotRuntime(
  provider: string,
  model: string,
  extras: Pick<BotRuntime, "thinkingOptionId" | "modeId" | "options">,
): BotRuntime {
  const runtime: BotRuntime = { provider, model };
  if (extras.thinkingOptionId !== undefined) runtime.thinkingOptionId = extras.thinkingOptionId;
  if (extras.modeId !== undefined) runtime.modeId = extras.modeId;
  if (extras.options !== undefined) runtime.options = extras.options;
  return runtime;
}

export function transitionBotRuntime(current: BotRuntime, next: BotRuntimeTransition): BotRuntime {
  const provider = next.provider ?? current.provider;
  const model = next.model ?? current.model;
  if (normalizeProviderId(current.provider) !== normalizeProviderId(provider)) {
    return buildBotRuntime(provider, model, { thinkingOptionId: next.thinkingOptionId });
  }
  if (current.model.trim() === model.trim()) {
    return buildBotRuntime(provider, model, {
      thinkingOptionId: current.thinkingOptionId,
      modeId: current.modeId,
      options: current.options,
    });
  }
  const thinkingCompatible = current.thinkingOptionId !== undefined && (
    !next.allowedThinkingOptionIds || next.allowedThinkingOptionIds.includes(current.thinkingOptionId)
  );
  return buildBotRuntime(provider, model, {
    thinkingOptionId: next.thinkingOptionId !== undefined
      ? next.thinkingOptionId
      : thinkingCompatible
        ? current.thinkingOptionId
        : undefined,
    modeId: current.modeId,
    options: current.options,
  });
}

export type BotAllowedAction = BotRecord["autonomy"]["allowedActions"][number];

export const BOT_ACTION_LABELS: Record<BotAllowedAction, string> = {
  factory_launch_preview: "启动预览任务",
  factory_control_change: "要求修改",
  factory_control_retry: "重试工厂任务",
  factory_control_resume: "恢复工厂任务",
  dispatch_readonly_review: "发起只读审查",
};

export const BOT_AUTONOMY_LABELS: Record<BotRecord["autonomy"]["mode"], string> = {
  confirm_each_action: "逐项确认",
  report_only: "仅汇报",
  internal_autonomous: "内部自主",
  custom: "自定义",
};

export function formatBotRpcError(error: unknown, fallback = "操作失败，请稍后重试。"): string {
  const raw = typeof error === "string"
    ? error
    : error instanceof Error
      ? error.message
      : typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
        ? error.message
        : "";
  let message = raw.trim();
  while (/^(?:Error|Request failed):\s*/i.test(message)) {
    message = message.replace(/^(?:Error|Request failed):\s*/i, "").trim();
  }
  while (/(?:^|\s)(?:requestType|requestId|code)=\S+\s*$/.test(message)) {
    message = message.replace(/(?:^|\s)(?:requestType|requestId|code)=\S+\s*$/, "").trim();
  }
  message = message.replace(/\s*\((?:requestType|requestId|code)=[^)]*\)\s*$/g, "").trim();
  return message || fallback;
}

const CLOCK_PATTERN = /^(?:([01]\d)|2([0-3])):([0-5]\d)$/;

function shiftClockTime(value: string, deltaMinutes: number): string | null {
  if (!CLOCK_PATTERN.test(value.trim())) return null;
  const [hours, minutes] = value.trim().split(":").map(Number);
  const total = (((hours * 60 + minutes + deltaMinutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

export function localClockToUtc(value: string, offsetMinutes = new Date().getTimezoneOffset()): string | null {
  return shiftClockTime(value, offsetMinutes);
}

export function utcClockToLocal(value: string, offsetMinutes = new Date().getTimezoneOffset()): string | null {
  return shiftClockTime(value, -offsetMinutes);
}

export function threadDisplayTitle(
  thread: Pick<BotThreadRef, "title" | "agentId">,
  index: number,
  agentTitle?: string | null,
  botName?: string,
): string {
  const explicit = thread.title?.trim();
  if (explicit) return explicit;
  let derived = agentTitle?.trim() ?? "";
  const trimmedBot = botName?.trim() ?? "";
  if (trimmedBot) {
    const prefix = `${trimmedBot} · `;
    if (derived.startsWith(prefix)) {
      derived = derived.slice(prefix.length).trim();
    } else if (derived === trimmedBot || derived === `${trimmedBot} ·`) {
      derived = "";
    }
  }
  return derived || `话题 ${index + 1}`;
}

export function formatUtcOffsetLabel(offsetMinutes = new Date().getTimezoneOffset()): string {
  if (offsetMinutes === 0) return "UTC";
  const sign = offsetMinutes < 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const hours = Math.floor(abs / 60);
  const minutes = abs % 60;
  return minutes === 0 ? `UTC${sign}${hours}` : `UTC${sign}${hours}:${String(minutes).padStart(2, "0")}`;
}

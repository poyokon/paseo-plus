import { boundBotId, isExcludedBotSession, type BotDraft, type BotRecord } from "../../shared/bots";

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

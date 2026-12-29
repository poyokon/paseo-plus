import type { SidebarBot } from "../../shared/upstream-bots";
import type { PluginAgentSnapshot, WorkspaceIndicator } from "@getpaseo/plugin";
import type { AgentRef, Group, WorkspaceRef } from "@getpaseo/plugin/client";
import { upstreamBotId } from "../../shared/bots";
import { isVisibleSidebarSession, type SidebarDecision, type SidebarPendingSignal } from "../../shared/sidebar-pending";
import {
  compareRecentWorkspaces, compareRunningWorkspaces, compareUnreadWorkspaces,
  DEFAULT_RECENT_WORKSPACE_LIMIT, isAgentRunningForSidebar, matchesSearchTerms, pendingLabel,
  type buildFactoryActivity, type WorkspaceSortInput,
} from "./model";

type Agent = PluginAgentSnapshot & { internal?: boolean; archivedAt?: string | null };
export type Conversation = WorkspaceSortInput & {
  botId: string;
  workspaceId: string;
  title: string;
  unread: boolean;
  running: boolean;
  closed: boolean;
  statusEnteredAt: string;
};

export type UpstreamRow = Conversation & {
  kind: "upstream";
  ref: AgentRef;
  decision?: SidebarDecision;
  pending?: SidebarPendingSignal;
  avatar?: SidebarBot["avatar"];
  statusLabel: string;
};
export type ActivityRow = WorkspaceRef | UpstreamRow;

type Session = Pick<Agent, "status" | "title" | "createdAt" | "updatedAt" | "labels"> &
  Partial<Agent>;

export function upstreamConversation(agent: Session): Conversation | null {
  const botId = upstreamBotId(agent);
  if (!botId || !agent.workspaceId || !isVisibleSidebarSession(agent)) return null;
  const closed = agent.status === "closed";
  const running = !closed && isAgentRunningForSidebar({
    status: agent.status, labels: agent.labels, background: false, attentionReason: agent.attentionReason ?? null,
  });
  const indicator: WorkspaceIndicator = closed ? "done" : agent.attentionReason === "permission" ? "needs_input"
    : agent.status === "error" || agent.attentionReason === "error" ? "failed"
    : agent.requiresAttention ? "attention" : running ? "running" : "done";
  return {
    botId, workspaceId: agent.workspaceId, title: agent.title?.trim() || "未命名会话",
    name: botId, pinnedAt: null, indicator, closed, running, unread: !closed && !!agent.requiresAttention,
    createdAt: agent.createdAt, lastPromptAt: agent.lastActivityAt ?? agent.updatedAt, statusEnteredAt: agent.updatedAt,
  };
}

export function upstreamGroup(agent: Agent) {
  const conversation = upstreamConversation(agent);
  if (!conversation) return [];
  return [{ key: "upstream:" + agent.ref.key, title: JSON.stringify(conversation) }];
}

const comparators = {
  unread: compareUnreadWorkspaces, pending: compareRecentWorkspaces,
  running: compareRunningWorkspaces, factoryTask: compareRecentWorkspaces, recent: compareRecentWorkspaces,
};
type Section = keyof typeof comparators;

type UpstreamHosts = ReadonlyMap<string, {
  upstream: ReadonlyMap<string, SidebarBot>;
  sessions?: ReadonlyMap<string, Conversation | null>;
}>;

export function mergeUpstreamConversations(groups: readonly Group<AgentRef>[], hosts?: UpstreamHosts,
  hostFilter?: readonly string[]) {
  const merged = new Map<string, { ref: AgentRef; chat: Conversation }>();
  for (const { key, title, items } of groups) {
    if (!key.startsWith("upstream:") || !title) continue;
    const ref = items[0];
    if (hostFilter && !hostFilter.includes(ref.hostId)) continue;
    merged.set(ref.key, { ref, chat: JSON.parse(title) });
  }
  for (const [server, host] of hosts ?? []) {
    if (!host.sessions || (hostFilter && !hostFilter.includes(server))) continue;
    for (const [id, chat] of host.sessions) {
      const key = JSON.stringify([server, id]);
      const cached = merged.get(key);
      if (!chat) merged.delete(key);
      else if (!cached || Date.parse(chat.statusEnteredAt) > Date.parse(cached.chat.statusEnteredAt)) {
        const ref = cached?.ref ?? { kind: "agent", hostId: server, id, key };
        merged.set(key, { ref, chat });
      }
    }
  }
  return merged;
}

export function upstreamSections(groups: readonly Group<AgentRef>[] | ReturnType<typeof mergeUpstreamConversations>,
  hostId: string | null, decisions: readonly (SidebarDecision & { hostId?: string })[],
  hosts?: UpstreamHosts, terms: readonly string[] = [], hostFilter?: readonly string[],
  factory?: Pick<ReturnType<typeof buildFactoryActivity>, "agentTasks" | "agentPending">) {
  const merged = groups instanceof Map ? groups : mergeUpstreamConversations(groups, hosts, hostFilter);
  const byAgent = new Map(decisions.map(d => [JSON.stringify([d.hostId ?? hostId, d.workspaceId, d.agentId]), d]));
  const rows: Record<Section, UpstreamRow[]> = { unread: [], pending: [], running: [], factoryTask: [], recent: [] };
  for (const { ref, chat } of merged.values()) {
    const key = JSON.stringify([ref.hostId, chat.workspaceId, ref.id]);
    const task = factory?.agentTasks.has(key);
    const decision = chat.closed || (task && chat.running) ? undefined : byAgent.get(key);
    const pending = decision ?? (!chat.running && !chat.unread ? factory?.agentPending.get(key) : undefined);
    const section = chat.unread ? "unread" : pending ? "pending" : chat.running ? "running"
      : task ? "factoryTask" : "recent";
    const bot = hosts?.get(ref.hostId)?.upstream?.get(chat.botId);
    const statusLabel = chat.indicator === "needs_input" ? "待确认" : chat.indicator === "failed" ? "出错"
      : chat.running ? "运行中" : chat.unread ? "未读" : "";
    const name = bot?.name ?? chat.botId;
    if (!matchesSearchTerms([chat.title, name, statusLabel || "空闲", chat.unread ? "未读" : "",
      pending && pendingLabel(pending), pending && "待处理", section === "factoryTask" ? "工厂任务" : ""], terms)) continue;
    rows[section].push({ ...chat, name, avatar: bot?.avatar, ref, kind: "upstream", decision, pending, statusLabel });
  }
  for (const section of Object.keys(comparators) as Section[]) rows[section].sort(comparators[section]);
  return rows;
}

export function activityGroup(section: Section, rows: readonly UpstreamRow[], ws: WorkspaceSortInput) {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (comparators[section](rows[mid], ws) < 0) low = mid + 1;
    else high = mid;
  }
  return section + ":" + low;
}

export function mergeActivity(section: Section, rows: readonly UpstreamRow[], groups: readonly Group<WorkspaceRef>[]) {
  const workspaces = new Map(groups.map(group => [group.key, group.items]));
  const result: ActivityRow[] = [];
  const limit = section === "recent" ? DEFAULT_RECENT_WORKSPACE_LIMIT : Infinity;
  for (let i = 0; i <= rows.length; i++) {
    for (const ref of workspaces.get(section + ":" + i) ?? []) {
      result.push(ref);
      if (result.length === limit) return result;
    }
    if (i < rows.length) result.push(rows[i]);
    if (result.length === limit) break;
  }
  return result;
}

import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { isExcludedBotSession } from "./bots";

type SidebarSession = Parameters<typeof isExcludedBotSession>[0] & {
  workspaceId?: string | null;
  archivedAt?: string | null;
  status?: string;
  internal?: boolean;
  parentAgent?: unknown;
};

export function isVisibleSidebarSession(agent: SidebarSession) {
  return Boolean(agent.workspaceId) && !agent.archivedAt &&
    !agent.internal && !agent.parentAgent && !isExcludedBotSession(agent) &&
    !["paseo-plus.factory-v2-run", "paseo-plus.factory-v2-slot"].some(key =>
      Object.hasOwn(agent.labels ?? {}, key) || Object.hasOwn(agent.metadata ?? {}, key));
}

export function isSidebarSession(agent: SidebarSession) {
  return agent.status !== "closed" && isVisibleSidebarSession(agent);
}

const decisionTurn = z.object({ agentId: z.string().min(1), turnId: z.string().min(1) });
export const sidebarDecisionSchema = decisionTurn.extend({
  kind: z.literal("decision"),
  workspaceId: z.string().min(1),
});
export type SidebarDecision = z.infer<typeof sidebarDecisionSchema>;

export type SidebarPendingSignal =
  | SidebarDecision
  | { kind: "factory"; label: "需要授权" | "待确认" | "待验收" | "待介入" | "预览失败" | "待核对交付" }
  | { kind: "waiting" | "manual"; label: string };

export const pendingSnapshotSchema = z.object({
  hostId: z.string(),
  decisions: z.array(sidebarDecisionSchema),
});
export type PendingSnapshot = z.infer<typeof pendingSnapshotSchema>;

export const readSidebarPending = defineRpc({
  name: "sidebar.pending.read", input: z.object({}), output: pendingSnapshotSchema,
});
export const ignoreSidebarDecision = defineRpc({
  name: "sidebar.pending.ignore", input: decisionTurn, output: z.object({ ok: z.boolean() }),
});
export const watchSidebarPending = defineSubscription({
  name: "sidebar.pending.watch", input: z.object({}), event: pendingSnapshotSchema,
});

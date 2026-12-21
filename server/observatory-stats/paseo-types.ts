import type { PluginHandlerContext } from "@getpaseo/plugin/server";
export type PaseoApi = PluginHandlerContext["paseo"];
type Agents = PaseoApi["agents"];
export type PaseoAgentHandle = ReturnType<Agents["ref"]>;
export type PaseoAgent = NonNullable<ReturnType<PaseoAgentHandle["current"]>>;
export type PaseoAgentListResult = Awaited<ReturnType<Agents["list"]>>;
export type AgentTimelineItem = Awaited<ReturnType<PaseoAgentHandle["timeline"]["refetch"]>>["entries"][number]["item"];
export type ToolCallDetail = Extract<AgentTimelineItem, { type: "tool_call" }>["detail"];

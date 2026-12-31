import type { AgentToolContext, PluginHookContext, PluginSessionOpenCapabilities } from "@getpaseo/plugin/server";

export const hookIdentity = {
  account: { id: "test", label: "Test", service: false, permissions: [], metadata: {} },
  origin: {},
} satisfies Pick<PluginHookContext, "account" | "origin">;

export const testNotifications: AgentToolContext["notifications"] = {
  send: async () => ({ status: "sent", notificationId: "test" }),
};

export function openCapabilities(overrides?: Partial<PluginSessionOpenCapabilities>): PluginSessionOpenCapabilities {
  return { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true, ...overrides };
}

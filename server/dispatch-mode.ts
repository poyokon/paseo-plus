import type { PluginServerContext } from "@getpaseo/plugin/server";

const expectedModeKey = "paseo-plus.dispatch.expected-mode";

export function registerDispatchMode(server: PluginServerContext) {
  const before = server.addHook("agent.create.before", async ({ request }, { paseo }) => {
    const { config } = request;
    if (config.internal || !config.systemPrompt?.trim() || !config.model) return;
    const parts = config.title?.split("｜").map(part => part.trim());
    if (!parts || parts.length < 2 || parts[0] === "工厂") return;
    const roles = parts.slice(0, -1);
    const { agentProfiles } = (await paseo.config.get()).config;
    const matches = (agentProfiles ?? []).filter(profile =>
      roles.includes(profile.name) && profile.provider === config.provider &&
      profile.model === config.model && profile.systemPrompt === config.systemPrompt);
    if (!matches.length) return;
    if (matches.length > 1) throw new Error("派工匹配多个岗位预设，请检查岗位名称和配置");
    const profile = matches[0];
    const expected = profile.modeId?.trim();
    if (!expected) return;
    const requested = config.modeId?.trim();
    if (requested && requested !== expected) {
      throw new Error(`派工权限不匹配，${profile.name} 预设为 ${expected}，收到 ${requested}。请核对 settings.modeId 后重新创建`);
    }
    if (!requested && expected !== "auto" && expected !== "auto-review") {
      throw new Error(`请显式传入 ${profile.name} 预设的 settings.modeId（${expected}）`);
    }
    return {
      ...request,
      config: { ...config, modeId: expected },
      metadata: { ...request.metadata, [expectedModeKey]: expected },
    };
  });

  const after = server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    const expected = agent.metadata[expectedModeKey];
    if (!agent.parentAgentId || typeof expected !== "string") return;
    const snapshot = await paseo.agents.ref(agent.id).refresh();
    const actual = snapshot?.agent?.currentModeId;
    if (actual !== expected) {
      console.warn("[dispatch] unexpected mode after creation", agent.id, expected, actual);
    }
  });
  return () => { before(); after(); };
}

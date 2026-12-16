import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  FACTORY_PROVIDER_ID, FACTORY_ROLES, type FactoryOverviewSnapshot, type FactoryProfileInfo,
  type FactoryRole, type FactorySettings,
} from "../../shared/factory";

export type PaseoApi = PluginHandlerContext["paseo"];
type Config = Awaited<ReturnType<PaseoApi["config"]["get"]>>["config"];
type Profile = NonNullable<Config["agentProfiles"]>[number];
type Workspace = ReturnType<PaseoApi["workspaces"]["ref"]>;
type PaseoAgentConfig = Parameters<Workspace["agents"]["create"]>[0]["config"];

const patterns: Record<FactoryRole, RegExp> = {
  supervisor: /主管|supervisor|manager/i,
  architect: /架构|architect/i,
  lead: /主程|lead|principal/i,
  developer: /开发|developer|engineer|\bdev\b/i,
  tester: /测试|test|qa/i,
  reviewer: /评审|review/i,
  ops: /运维|ops|sre/i,
};

export async function readProfiles(paseo: PaseoApi) {
  const { config } = await paseo.config.get();
  return (config.agentProfiles ?? []).filter(profile =>
    profile.id && profile.provider && profile.provider !== FACTORY_PROVIDER_ID && profile.model?.trim() &&
    config.providers?.[profile.provider]?.enabled !== false,
  );
}

export function profileInfo(profile: Profile): FactoryProfileInfo {
  return {
    id: profile.id, name: profile.name, provider: profile.provider, model: profile.model ?? "",
    modeId: profile.modeId ?? null, thinkingOptionId: profile.thinkingOptionId ?? null,
    notes: profile.notes ?? null,
  };
}

export function resolveRoleBindings(
  profiles: readonly FactoryProfileInfo[], overrides: FactorySettings["roleProfileIds"],
): FactoryOverviewSnapshot["roleBindings"] {
  return Object.fromEntries(FACTORY_ROLES.map(role => {
    const id = overrides[role];
    const profile = id != null ? profiles.find(p => p.id === id)
      : profiles.find(p => patterns[role].test(p.name)) ?? profiles[0];
    return [role, profile?.id ?? null];
  })) as FactoryOverviewSnapshot["roleBindings"];
}

export function buildAgentConfigFromProfile(profile: Profile): PaseoAgentConfig {
  if (!profile.model) throw new Error("岗位预设缺少模型");
  const options = profile.options ?? profile.featureValues;
  return {
    provider: `${profile.provider}/${profile.model}`,
    ...(profile.modeId && { modeId: profile.modeId }),
    ...(profile.thinkingOptionId && { thinkingOptionId: profile.thinkingOptionId }),
    ...(options && { options }),
    ...(profile.systemPrompt && { systemPrompt: profile.systemPrompt }),
  };
}

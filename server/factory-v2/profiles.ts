import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  FACTORY_V2_PROVIDER_ID,
  type FactoryV2ProfileInfo,
  type FactoryV2Settings,
  type FactoryV2Slot,
  type FactoryV2Snapshot,
} from "../../shared/factory-v2";

export type PaseoApi = PluginHandlerContext["paseo"];
type DaemonConfig = Awaited<ReturnType<PaseoApi["config"]["get"]>>["config"];
export type PaseoAgentProfile = NonNullable<DaemonConfig["agentProfiles"]>[number];
type WorkspaceRef = ReturnType<PaseoApi["workspaces"]["ref"]>;
export type PaseoAgentConfig = Parameters<WorkspaceRef["agents"]["create"]>[0]["config"];

const SLOT_PATTERNS: Record<FactoryV2Slot, RegExp> = {
  planner: /架构|architect|规划|planner|主管|supervisor/i,
  builder: /主程|lead|开发|developer|engineer/i,
  reviewer: /评审|review|测试|test|qa/i,
};

export async function readV2Profiles(paseo: PaseoApi): Promise<PaseoAgentProfile[]> {
  const { config } = await paseo.config.get();
  return (config.agentProfiles ?? []).filter((profile) =>
    Boolean(
      profile.id &&
      profile.provider &&
      profile.provider !== FACTORY_V2_PROVIDER_ID &&
      profile.model?.trim() &&
      config.providers?.[profile.provider]?.enabled !== false,
    ),
  );
}

export function toV2ProfileInfo(profile: PaseoAgentProfile): FactoryV2ProfileInfo {
  return {
    id: profile.id,
    name: profile.name,
    provider: profile.provider,
    model: profile.model ?? "",
    modeId: profile.modeId ?? null,
    thinkingOptionId: profile.thinkingOptionId ?? null,
    notes: profile.notes ?? null,
  };
}

function isDifferentModel(left: FactoryV2ProfileInfo, right: FactoryV2ProfileInfo): boolean {
  return left.provider !== right.provider || left.model !== right.model;
}

function readExplicitOverride(
  profiles: readonly FactoryV2ProfileInfo[],
  overrides: FactoryV2Settings["slotProfileIds"] | undefined,
  slot: FactoryV2Slot,
): { explicit: true; profile: FactoryV2ProfileInfo | null } | { explicit: false } {
  const rawId = overrides?.[slot];
  if (typeof rawId !== "string") {
    return { explicit: false };
  }
  const id = rawId.trim();
  if (!id) {
    return { explicit: false };
  }
  return {
    explicit: true,
    profile: profiles.find((profile) => profile.id === id) ?? null,
  };
}

function pickDefaultReviewer(
  profiles: readonly FactoryV2ProfileInfo[],
  builderProfile: FactoryV2ProfileInfo | null,
): FactoryV2ProfileInfo | null {
  if (profiles.length === 0) {
    return null;
  }
  const matching = profiles.filter((profile) => SLOT_PATTERNS.reviewer.test(profile.name));
  if (!builderProfile) {
    return matching[0] ?? profiles[0] ?? null;
  }
  return (
    matching.find((profile) => isDifferentModel(profile, builderProfile)) ??
    matching.find((profile) => profile.id !== builderProfile.id) ??
    profiles.find((profile) => isDifferentModel(profile, builderProfile)) ??
    profiles.find((profile) => profile.id !== builderProfile.id) ??
    matching[0] ??
    profiles[0] ??
    null
  );
}

export function resolveSlotBindings(
  profiles: readonly FactoryV2ProfileInfo[],
  overrides?: FactoryV2Settings["slotProfileIds"],
): FactoryV2Snapshot["slotBindings"] {
  const plannerOverride = readExplicitOverride(profiles, overrides, "planner");
  const plannerProfile = plannerOverride.explicit
    ? plannerOverride.profile
    : profiles.find((profile) => SLOT_PATTERNS.planner.test(profile.name)) ?? profiles[0] ?? null;

  const builderOverride = readExplicitOverride(profiles, overrides, "builder");
  const builderProfile = builderOverride.explicit
    ? builderOverride.profile
    : profiles.find((profile) => SLOT_PATTERNS.builder.test(profile.name)) ?? profiles[0] ?? null;

  const reviewerOverride = readExplicitOverride(profiles, overrides, "reviewer");
  const reviewerProfile = reviewerOverride.explicit
    ? reviewerOverride.profile
    : pickDefaultReviewer(profiles, builderProfile);

  return {
    planner: plannerProfile?.id ?? null,
    builder: builderProfile?.id ?? null,
    reviewer: reviewerProfile?.id ?? null,
  };
}

export function resolveSlotProfile(
  profiles: readonly PaseoAgentProfile[],
  slotBindings: FactoryV2Snapshot["slotBindings"],
  slot: FactoryV2Slot,
): PaseoAgentProfile | null {
  const id = slotBindings[slot];
  if (!id) {
    return null;
  }
  return profiles.find((profile) => profile.id === id) ?? null;
}

export function isDualModelCrossReview(
  profiles: readonly FactoryV2ProfileInfo[],
  slotBindings: FactoryV2Snapshot["slotBindings"],
): boolean {
  const builderId = slotBindings.builder;
  const reviewerId = slotBindings.reviewer;
  if (!builderId || !reviewerId) {
    return false;
  }
  const builder = profiles.find((profile) => profile.id === builderId);
  const reviewer = profiles.find((profile) => profile.id === reviewerId);
  if (!builder || !reviewer) {
    return false;
  }
  return isDifferentModel(builder, reviewer);
}

function buildSlotOptions(profile: PaseoAgentProfile): Record<string, unknown> | undefined {
  const rawOptions = profile.options ?? profile.featureValues;
  if (!rawOptions) {
    return undefined;
  }
  const nextOptions: Record<string, unknown> = { ...rawOptions };
  if (profile.provider === "codex") {
    if (Object.hasOwn(nextOptions, "plan_mode")) {
      nextOptions.plan_mode = false;
    }
  } else {
    delete nextOptions.plan_mode;
  }
  return Object.keys(nextOptions).length > 0 ? nextOptions : undefined;
}

function resolveSlotModeId(modeId: string | undefined): string | undefined {
  const trimmed = modeId?.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.toLowerCase() === "plan" ? "auto" : trimmed;
}

export function buildSlotAgentConfig(profile: PaseoAgentProfile, slot: FactoryV2Slot): PaseoAgentConfig {
  const model = profile.model?.trim();
  if (!model) {
    throw new Error(`岗位预设缺少模型（${slot}）`);
  }
  const modeId = resolveSlotModeId(profile.modeId);
  const options = buildSlotOptions(profile);
  return {
    provider: `${profile.provider}/${model}`,
    ...(modeId ? { modeId } : {}),
    ...(profile.thinkingOptionId ? { thinkingOptionId: profile.thinkingOptionId } : {}),
    ...(options ? { options } : {}),
    ...(profile.systemPrompt ? { systemPrompt: profile.systemPrompt } : {}),
  };
}

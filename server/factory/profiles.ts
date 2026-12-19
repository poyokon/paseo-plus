import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  FACTORY_PROVIDER_ID,
  isIndependentReviewerProfile,
  type FactoryProfileInfo,
  type FactorySettings,
  type FactorySlot,
  type FactorySnapshot,
} from "../../shared/factory";

export type PaseoApi = PluginHandlerContext["paseo"];
type DaemonConfig = Awaited<ReturnType<PaseoApi["config"]["get"]>>["config"];
export type PaseoAgentProfile = NonNullable<DaemonConfig["agentProfiles"]>[number];
type WorkspaceRef = ReturnType<PaseoApi["workspaces"]["ref"]>;
export type PaseoAgentConfig = Parameters<WorkspaceRef["agents"]["create"]>[0]["config"];

const SLOT_PATTERNS: Record<FactorySlot, RegExp> = {
  planner: /架构|architect|规划|planner|主管|supervisor/i,
  builder: /主程|lead|开发|developer|engineer/i,
  reviewer: /评审|测试|\b(?:review(?:ers?|ing)?|test(?:ers?|ing|s)?|qa)\b/i,
};

export async function readProfiles(paseo: PaseoApi): Promise<PaseoAgentProfile[]> {
  const { config } = await paseo.config.get();
  return (config.agentProfiles ?? []).filter((profile) =>
    Boolean(
      profile.id &&
      profile.provider &&
      profile.provider !== FACTORY_PROVIDER_ID &&
      profile.model?.trim() &&
      config.providers?.[profile.provider]?.enabled !== false,
    ),
  );
}

export function toProfileInfo(profile: PaseoAgentProfile): FactoryProfileInfo {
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

function isDifferentModel(left: FactoryProfileInfo, right: FactoryProfileInfo): boolean {
  return left.provider !== right.provider || left.model !== right.model;
}

function readExplicitOverride(
  profiles: readonly FactoryProfileInfo[],
  overrides: FactorySettings["slotProfileIds"] | undefined,
  slot: FactorySlot,
): { explicit: true; profile: FactoryProfileInfo | null } | { explicit: false } {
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

export function isLeadProfile(profile: { name: string }): boolean {
  return /主程|\blead\b/i.test(profile.name) &&
    !/主管|顾问|评审|测试|\b(?:supervisor|advisor|qa|reviewer|tester)\b/i.test(profile.name);
}

export function canReview(
  profile: { id: string; name: string }, builderId: string | null | undefined, explicit: boolean,
): boolean {
  return isIndependentReviewerProfile(profile, builderId) &&
    (explicit || SLOT_PATTERNS.reviewer.test(profile.name));
}

function pickDefaultReviewer(
  profiles: readonly FactoryProfileInfo[],
  builderProfile: FactoryProfileInfo | null,
): FactoryProfileInfo | null {
  const matching = profiles.filter(profile => canReview(profile, builderProfile?.id, false));
  return matching.find(profile => !builderProfile || isDifferentModel(profile, builderProfile)) ?? matching[0] ?? null;
}

export function canAutoAssign(profile: { provider: string; name: string }): boolean {
  return profile.provider !== "pi" && profile.name !== "黑客";
}

export function resolveSlotBindings(
  profiles: readonly FactoryProfileInfo[],
  overrides?: FactorySettings["slotProfileIds"],
): FactorySnapshot["slotBindings"] {
  const candidates = profiles.filter(canAutoAssign);
  const plannerOverride = readExplicitOverride(profiles, overrides, "planner");
  const plannerProfile = plannerOverride.explicit
    ? plannerOverride.profile
    : candidates.find((profile) => SLOT_PATTERNS.planner.test(profile.name)) ?? candidates[0] ?? null;

  const builderOverride = readExplicitOverride(profiles, overrides, "builder");
  const builderProfile = builderOverride.explicit
    ? builderOverride.profile
    : candidates.find((profile) => SLOT_PATTERNS.builder.test(profile.name)) ?? candidates[0] ?? null;

  const reviewerOverride = readExplicitOverride(profiles, overrides, "reviewer");
  const reviewerProfile = reviewerOverride.explicit
    ? reviewerOverride.profile && isIndependentReviewerProfile(reviewerOverride.profile, builderProfile?.id)
      ? reviewerOverride.profile : null
    : pickDefaultReviewer(candidates, builderProfile);

  return {
    planner: plannerProfile?.id ?? null,
    builder: builderProfile?.id ?? null,
    reviewer: reviewerProfile?.id ?? null,
  };
}

export function resolveSlotProfile(
  profiles: readonly PaseoAgentProfile[],
  slotBindings: FactorySnapshot["slotBindings"],
  slot: FactorySlot,
): PaseoAgentProfile | null {
  const id = slotBindings[slot];
  if (!id) {
    return null;
  }
  return profiles.find((profile) => profile.id === id) ?? null;
}

export function isDualModelCrossReview(
  profiles: readonly FactoryProfileInfo[],
  slotBindings: FactorySnapshot["slotBindings"],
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
  if (profile.provider !== "codex") {
    delete nextOptions.plan_mode;
  }
  return Object.keys(nextOptions).length > 0 ? nextOptions : undefined;
}

function resolveSlotModeId(modeId: string | undefined): string | undefined {
  const trimmed = modeId?.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.toLowerCase() === "plan" ? "plan" : trimmed;
}

export function buildSlotAgentConfig(profile: PaseoAgentProfile, slot: FactorySlot): PaseoAgentConfig {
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

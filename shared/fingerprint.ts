import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const FINGERPRINT_SETTINGS_ID = "session-fingerprint";
export const FINGERPRINT_PANEL_ID = "session-fingerprint";
export const FINGERPRINT_PILL_ID = "session-fingerprint";

export const FingerprintPillModeSchema = z.enum(["mismatch", "always", "off"]);
export type FingerprintPillMode = z.infer<typeof FingerprintPillModeSchema>;

export const fingerprintSettingsSchema = z.object({
  pillMode: FingerprintPillModeSchema.default("mismatch"),
  showDashboardBadges: z.boolean().default(true),
});
export type FingerprintSettingsValues = z.infer<typeof fingerprintSettingsSchema>;
export const DEFAULT_FINGERPRINT_SETTINGS = fingerprintSettingsSchema.parse({});

export const fingerprintSettings = defineSettings({
  id: FINGERPRINT_SETTINGS_ID,
  scope: "host",
  version: 1,
  schema: fingerprintSettingsSchema,
});

export const FingerprintStatusSchema = z.enum(["consistent", "mismatch", "switched", "insufficient"]);
export type FingerprintStatus = z.infer<typeof FingerprintStatusSchema>;

export const FingerprintEffortTierSchema = z.enum(["low", "medium", "high", "unknown"]);
export type FingerprintEffortTier = z.infer<typeof FingerprintEffortTierSchema>;

export const FingerprintMetricSourceSchema = z.enum(["native-log", "live-stream"]);
export type FingerprintMetricSource = z.infer<typeof FingerprintMetricSourceSchema>;

export const FingerprintMeasuredKindSchema = z.enum(["measured", "estimated"]);
export type FingerprintMeasuredKind = z.infer<typeof FingerprintMeasuredKindSchema>;

const nonNegInt = z.number().int().nonnegative();
const nonNegNumber = z.number().nonnegative().finite();

export const FingerprintBaselineSummarySchema = z.object({
  scope: z.enum(["exact", "cross-tier", "none"]),
  sampleCount: nonNegInt,
  sessionCount: nonNegInt,
  windowDays: nonNegInt,
  decodeP25: nonNegNumber.nullable(),
  decodeP50: nonNegNumber.nullable(),
  decodeP75: nonNegNumber.nullable(),
  firstTextP50: nonNegNumber.nullable(),
  note: z.string().max(200).nullable(),
});
export type FingerprintBaselineSummary = z.infer<typeof FingerprintBaselineSummarySchema>;

export const FingerprintDynamicsSchema = z.object({
  decodeTokPerSec: nonNegNumber.nullable(),
  firstTextMs: nonNegNumber.nullable(),
  reasoningShare: z.number().min(0).max(1).nullable(),
  outputTokens: nonNegInt,
  sampleCount: nonNegInt,
  measuredKind: FingerprintMeasuredKindSchema,
  source: FingerprintMetricSourceSchema,
  effortTier: FingerprintEffortTierSchema,
  bucketKey: z.string().min(1).max(320),
  baseline: FingerprintBaselineSummarySchema,
});
export type FingerprintDynamics = z.infer<typeof FingerprintDynamicsSchema>;

export const FingerprintTurnEvidenceSchema = z.object({
  at: nonNegInt,
  turnId: z.string().max(160).nullable(),
  expectedModel: z.string().max(240).nullable(),
  expectedEffort: z.string().max(64).nullable(),
  snapshotModel: z.string().max(240).nullable(),
  runtimeModel: z.string().max(240).nullable(),
  logModel: z.string().max(240).nullable(),
  logEffort: z.string().max(64).nullable(),
  logSource: z.string().max(64).nullable(),
  status: FingerprintStatusSchema,
  reason: z.string().max(240),
});
export type FingerprintTurnEvidence = z.infer<typeof FingerprintTurnEvidenceSchema>;

export const SessionFingerprintSummarySchema = z.object({
  agentId: z.string().min(1).max(256),
  sessionId: z.string().max(256).nullable(),
  workspaceId: z.string().max(256).nullable(),
  provider: z.string().min(1).max(64),
  title: z.string().max(240).nullable(),
  status: FingerprintStatusSchema,
  reason: z.string().max(240),
  expectedModel: z.string().max(240).nullable(),
  expectedEffort: z.string().max(64).nullable(),
  snapshotModel: z.string().max(240).nullable(),
  runtimeModel: z.string().max(240).nullable(),
  logModel: z.string().max(240).nullable(),
  logEffort: z.string().max(64).nullable(),
  logSource: z.string().max(64).nullable(),
  logObservedAt: nonNegInt.nullable(),
  observedModels: z.array(z.string().max(240)).max(16),
  modelSwitchCount: nonNegInt,
  turnCount: nonNegInt,
  updatedAt: nonNegInt,
});
export type SessionFingerprintSummary = z.infer<typeof SessionFingerprintSummarySchema>;

export const SessionFingerprintDetailSchema = SessionFingerprintSummarySchema.extend({
  recentTurns: z.array(FingerprintTurnEvidenceSchema).max(30),
  dynamics: FingerprintDynamicsSchema.nullable(),
});
export type SessionFingerprintDetail = z.infer<typeof SessionFingerprintDetailSchema>;

export const FingerprintEventSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("snapshot"), items: z.array(SessionFingerprintSummarySchema) }),
  z.object({ kind: z.literal("upsert"), item: SessionFingerprintSummarySchema }),
  z.object({ kind: z.literal("remove"), agentId: z.string().min(1).max(256) }),
]);
export type FingerprintEvent = z.infer<typeof FingerprintEventSchema>;

export const watchFingerprintSubscription = defineSubscription({
  name: "fingerprint.updates",
  input: z.object({}),
  event: FingerprintEventSchema,
});

export const readFingerprintDetailRpc = defineRpc({
  name: "fingerprint.detail",
  input: z.object({
    agentId: z.string().min(1).max(256),
  }),
  output: SessionFingerprintDetailSchema.nullable(),
});

export const FingerprintBaselineBucketSchema = z.object({
  bucketKey: z.string().min(1).max(240),
  provider: z.string().min(1).max(64),
  baseModel: z.string().min(1).max(240),
  effortTier: FingerprintEffortTierSchema,
  source: FingerprintMetricSourceSchema,
  sampleCount: nonNegInt,
  sessionCount: nonNegInt,
  decodeP25: nonNegNumber.nullable(),
  decodeP50: nonNegNumber.nullable(),
  decodeP75: nonNegNumber.nullable(),
  firstTextP50: nonNegInt.nullable(),
  latestAt: nonNegInt,
});
export type FingerprintBaselineBucket = z.infer<typeof FingerprintBaselineBucketSchema>;

export const FingerprintOverviewSchema = z.object({
  generatedAt: nonNegInt,
  baselineWindowDays: nonNegInt,
  baselineSampleTotal: nonNegInt,
  sessions: z.array(SessionFingerprintSummarySchema),
  baselines: z.array(FingerprintBaselineBucketSchema),
});
export type FingerprintOverview = z.infer<typeof FingerprintOverviewSchema>;

export const readFingerprintOverviewRpc = defineRpc({
  name: "fingerprint.overview",
  input: z.object({}),
  output: FingerprintOverviewSchema,
});

export const resetFingerprintBaselineRpc = defineRpc({
  name: "fingerprint.reset_baseline",
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
});

const EFFORT_SUFFIX_RE = /-(minimal|low|medium|med|high|max|xhigh|extra[-_]?high)$/i;

export interface ParsedModelDescriptor {
  raw: string;
  canonical: string;
  baseModel: string;
  suffixEffort: FingerprintEffortTier | null;
}

export function normalizeEffortTier(raw: string | null | undefined): FingerprintEffortTier {
  if (!raw) return "unknown";
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return "unknown";
  if (
    cleaned === "minimal" ||
    cleaned === "low" ||
    cleaned === "off" ||
    cleaned === "none" ||
    cleaned === "fast" ||
    cleaned === "light"
  ) {
    return "low";
  }
  if (cleaned === "medium" || cleaned === "med" || cleaned === "normal" || cleaned === "default" || cleaned === "balanced") {
    return "medium";
  }
  if (
    cleaned === "high" ||
    cleaned === "max" ||
    cleaned === "xhigh" ||
    cleaned === "extra_high" ||
    cleaned === "extra-high" ||
    cleaned === "extrahigh"
  ) {
    return "high";
  }
  return "unknown";
}

export function parseModelDescriptor(
  raw: string | null | undefined,
): ParsedModelDescriptor | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let stripped = trimmed;
  const slashIdx = stripped.lastIndexOf("/");
  if (slashIdx > 0 && slashIdx < stripped.length - 1) {
    const leaf = stripped.slice(slashIdx + 1).trim();
    if (leaf) {
      stripped = leaf;
    }
  }

  const canonical = stripped.toLowerCase();
  const suffixMatch = canonical.match(EFFORT_SUFFIX_RE);
  if (suffixMatch) {
    const suffixEffort = normalizeEffortTier(suffixMatch[1]);
    const baseModel = canonical.slice(0, -suffixMatch[0].length);
    if (baseModel) {
      return {
        raw: trimmed,
        canonical,
        baseModel,
        suffixEffort: suffixEffort === "unknown" ? null : suffixEffort,
      };
    }
  }

  return {
    raw: trimmed,
    canonical,
    baseModel: canonical,
    suffixEffort: null,
  };
}

export interface ModelComparisonResult {
  comparable: boolean;
  match: boolean;
  mismatchKind: "model" | "effort" | null;
  reason: string;
}

export function compareDeclaredAndObserved(input: {
  provider?: string | null;
  declaredModel: string | null | undefined;
  declaredEffort?: string | null | undefined;
  observedModel: string | null | undefined;
  observedEffort?: string | null | undefined;
  declaredLabel?: string;
  observedLabel?: string;
}): ModelComparisonResult {
  const declared = parseModelDescriptor(input.declaredModel);
  const observed = parseModelDescriptor(input.observedModel);
  const declaredLabel = input.declaredLabel ?? "快照";
  const observedLabel = input.observedLabel ?? "日志";

  if (!declared || !observed) {
    return {
      comparable: false,
      match: true,
      mismatchKind: null,
      reason: !observed ? `尚未匹配到${observedLabel}模型记录` : `缺少${declaredLabel}模型记录`,
    };
  }

  if (declared.baseModel !== observed.baseModel) {
    return {
      comparable: true,
      match: false,
      mismatchKind: "model",
      reason: `${declaredLabel}为 ${declared.raw}，${observedLabel}实录为 ${observed.raw}`,
    };
  }

  const declaredTier =
    normalizeEffortTier(input.declaredEffort) !== "unknown"
      ? normalizeEffortTier(input.declaredEffort)
      : declared.suffixEffort ?? "unknown";
  const observedTier =
    normalizeEffortTier(input.observedEffort) !== "unknown"
      ? normalizeEffortTier(input.observedEffort)
      : observed.suffixEffort ?? "unknown";

  if (declaredTier !== "unknown" && observedTier !== "unknown" && declaredTier !== observedTier) {
    return {
      comparable: true,
      match: false,
      mismatchKind: "effort",
      reason: `同模型 ${declared.baseModel}，但推理档${declaredLabel}为 ${declaredTier}、${observedLabel}实录为 ${observedTier}`,
    };
  }

  return {
    comparable: true,
    match: true,
    mismatchKind: null,
    reason: `${declaredLabel}与${observedLabel}模型记录一致`,
  };
}

export function formatEffortTierLabel(tier: FingerprintEffortTier | string | null | undefined): string {
  const normalized = normalizeEffortTier(tier);
  switch (normalized) {
    case "low":
      return "低";
    case "medium":
      return "中";
    case "high":
      return "高";
    default:
      return "未知";
  }
}

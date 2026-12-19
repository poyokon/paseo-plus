import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { NextPromptBackendSchema } from "./next-prompt";

export const FINGERPRINT_SETTINGS_ID = "session-fingerprint";
export const FINGERPRINT_PANEL_ID = "session-fingerprint";
export const FINGERPRINT_PILL_ID = "session-fingerprint";
export const FINGERPRINT_HISTORY_LIMIT = 48;

export const fingerprintEfforts = ["low", "medium", "high"] as const;
type FingerprintEffortTier = typeof fingerprintEfforts[number] | "unknown";
export const fingerprintIntervals = ["15", "30", "60", "120"] as const;
export const fingerprintPillModes = ["drift", "always", "off"] as const;

const identitySchema = z.object({
  backend: NextPromptBackendSchema,
  model: z.string().trim().min(1).max(120),
  effort: z.enum(fingerprintEfforts).default("low"),
});
export const targetSchema = identitySchema.extend({
  enabled: z.boolean().default(true),
  sessionProvider: z.string().trim().max(64).default(""),
});
export type FingerprintTarget = z.infer<typeof targetSchema>;
type TargetIdentity = z.infer<typeof identitySchema>;

export function targetKey(target: TargetIdentity): string {
  return JSON.stringify([target.backend, target.model, target.effort]);
}

export const fingerprintSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  intervalMinutes: z.union([z.literal(15), z.literal(30), z.literal(60), z.literal(120)]).default(120),
  baselineRounds: z.number().int().min(2).max(15).default(5),
  confirmRounds: z.number().int().min(1).max(5).default(2),
  targets: z.array(targetSchema).max(32).default([]).refine(
    (targets) => new Set(targets.map(targetKey)).size === targets.length,
    "监控目标的后端、模型和推理档组合必须唯一",
  ),
  pillMode: z.union([z.enum(fingerprintPillModes), z.literal("mismatch").transform(() => "drift" as const)]).default("drift"),
});
export type FingerprintSettingsValues = z.infer<typeof fingerprintSettingsSchema>;
export const DEFAULT_FINGERPRINT_SETTINGS = fingerprintSettingsSchema.parse({});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const fingerprintSettings = defineSettings({
  id: FINGERPRINT_SETTINGS_ID,
  scope: "host",
  version: 2,
  schema: fingerprintSettingsSchema,
  migrate(values, fromVersion) {
    if (fromVersion < 2 && isPlainRecord(values)) {
      return {
        ...values,
        enabled: false,
        intervalMinutes: values.intervalMinutes === 30 || values.intervalMinutes === undefined
          ? 120
          : values.intervalMinutes,
      };
    }
    return values;
  },
});

export const probeResultSchema = z.object({
  status: z.enum(["normal", "warn", "drift", "error"]),
  at: z.number().int().nonnegative(),
  distance: z.number().min(0).max(2).nullable(),
  closestTarget: z.object({ target: identitySchema, distance: z.number().min(0).max(2) }).nullable(),
  error: z.enum(["insufficient", "backend"]).nullable(),
});
export type ProbeResult = z.infer<typeof probeResultSchema>;

const targetSummarySchema = z.object({
  target: targetSchema,
  status: z.enum(["normal", "warn", "drift", "error", "uncalibrated", "running"]),
  baselineCount: z.number().int().nonnegative(),
  threshold: z.number().min(0).max(2).nullable(),
  history: z.array(probeResultSchema).max(FINGERPRINT_HISTORY_LIMIT),
});
export type FingerprintTargetSummary = z.infer<typeof targetSummarySchema>;

const overviewSchema = z.object({ items: z.array(targetSummarySchema) });
export type FingerprintOverview = z.infer<typeof overviewSchema>;

export const watchFingerprintSubscription = defineSubscription({
  name: "fingerprint.updates",
  input: z.object({}),
  event: overviewSchema,
});

export const runFingerprintRpc = defineRpc({
  name: "fingerprint.run",
  input: z.discriminatedUnion("action", [
    z.object({ action: z.literal("all") }),
    z.object({ action: z.enum(["record", "probe"]), key: z.string().max(1000) }),
  ]),
  output: z.object({ started: z.number().int().nonnegative() }),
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

export function matchFingerprintTarget(
  items: readonly FingerprintTargetSummary[],
  agent: { provider: string; model?: string | null; thinkingOptionId?: string | null },
): FingerprintTargetSummary | undefined {
  const model = parseModelDescriptor(agent.model);
  if (!model) return undefined;
  const effort = normalizeEffortTier(agent.thinkingOptionId);
  const expected = effort === "unknown" ? model.suffixEffort : effort;
  const matches = items.filter(({ target }) =>
    target.enabled &&
    (target.sessionProvider || target.backend.replace(/-cli$/, "").replace("openai-compatible", "openai")).toLowerCase() === agent.provider.toLowerCase() &&
    parseModelDescriptor(target.model)?.baseModel === model.baseModel,
  );
  if (expected) {
    const exact = matches.find(({ target }) => target.effort === expected);
    if (exact) return exact;
  }
  return matches.find(({ target }) => target.effort === "low") ?? (matches.length === 1 ? matches[0] : undefined);
}

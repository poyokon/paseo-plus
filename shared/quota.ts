import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const nonNegInt = z.number().int().nonnegative();
const pctSchema = z.number().finite().min(0).max(1000);

export const QuotaHistoryPointSchema = z.object({
  at: nonNegInt,
  pct: pctSchema,
});

export const QuotaWindowSchema = z.object({
  id: z.string().min(1).max(160),
  label: z.string().max(160),
  summary: z.boolean(),
  usedPct: pctSchema.nullable(),
  remainingPct: pctSchema.nullable(),
  resetsAt: nonNegInt.nullable(),
  pacePctPerHour: z.number().nonnegative().finite().nullable(),
  projectedDepleteAt: nonNegInt.nullable(),
  span: z.tuple([nonNegInt, nonNegInt]),
  durationMs: nonNegInt.nullable(),
  pace: z.number().min(0).max(1).nullable(),
  ahead: z.boolean(),
  tone: z.enum(["ok", "warning", "danger", "neutral"]),
  alarm: z.boolean(),
  projectedPct: pctSchema.nullable(),
  readingAt: nonNegInt,
  history: z.array(QuotaHistoryPointSchema).max(60),
});
export type QuotaWindow = z.infer<typeof QuotaWindowSchema>;

export const QuotaAccountSchema = z.object({
  key: z.string().min(1).max(120),
  providerId: z.string().min(1).max(80),
  source: z.string().max(60),
  maskedAccount: z.string().max(60).nullable(),
  plan: z.string().max(60).nullable(),
  status: z.enum(["available", "unavailable", "error"]),
  fetchedAt: nonNegInt.nullable(),
  windows: z.array(QuotaWindowSchema).max(16),
});
export type QuotaAccount = z.infer<typeof QuotaAccountSchema>;

export const QuotaSnapshotSchema = z.object({
  generatedAt: nonNegInt,
  refreshing: z.boolean(),
  error: z.string().max(240).nullable(),
  accounts: z.array(QuotaAccountSchema).max(16),
});
export type QuotaSnapshot = z.infer<typeof QuotaSnapshotSchema>;

export const readQuotaRpc = defineRpc({
  name: "livespeed.quota.get",
  input: z.object({
    forceRefresh: z.boolean().optional(),
  }),
  output: QuotaSnapshotSchema,
});

export const QUOTA_FRESH_MS = 15 * 60_000;
export type QuotaTone = QuotaWindow["tone"];

export function windowReset(quota: Pick<QuotaWindow, "resetsAt">, now: number) {
  return quota.resetsAt !== null && quota.resetsAt <= now;
}

export function quotaTone(used: number | null, reset: boolean): QuotaTone {
  if (reset || used === null) return "neutral";
  return used > 90 ? "danger" : used >= 70 ? "warning" : "ok";
}

export function currentReading(account: QuotaAccount, quota: QuotaWindow, now: number) {
  return account.status === "available" && now - quota.readingAt <= QUOTA_FRESH_MS
    && !windowReset(quota, now);
}

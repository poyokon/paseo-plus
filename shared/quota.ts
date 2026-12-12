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

import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const STATS_RANGES = ["7d", "30d", "90d"] as const;
export type StatsRange = typeof STATS_RANGES[number];
export const statsRangeDays: Record<StatsRange, number> = { "7d": 7, "30d": 30, "90d": 90 };

const count = z.number().int().nonnegative();
const duration = z.number().nonnegative().finite();
const iso = z.iso.datetime();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const statsTimeZoneSchema = z.string().min(1).max(64).regex(/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/);

export const statsMetricsSchema = z.object({
  sessions: count, childSessions: count,
  turns: count, completed: count, failed: count, canceled: count,
  runMs: duration, runSamples: count,
  busyMs: duration, peakParallel: count,
  approvals: count, waitMs: duration,
  userMessages: count, assistantMessages: count,
  toolCalls: count, toolFailures: count,
  edits: count, linesAdded: count, linesRemoved: count, filesChanged: count,
  shellCalls: count, webCalls: count, subagentCalls: count,
  errors: count, compactions: count,
});
export type StatsMetrics = z.infer<typeof statsMetricsSchema>;
export const statsDaySchema = statsMetricsSchema.extend({ day });
export type StatsDay = z.infer<typeof statsDaySchema>;

export const statsBreakdownRowSchema = statsMetricsSchema.extend({
  key: z.string().min(1).max(1024),
  label: z.string().max(240),
  vendor: z.string().max(40).nullable(),
  activeDays: count,
  lastActiveAt: iso.nullable(),
  running: count, open: count,
  contextUsed: count.nullable(), contextMax: count.nullable(),
});
export type StatsBreakdownRow = z.infer<typeof statsBreakdownRowSchema>;

export const TOOL_KINDS = ["shell", "read", "edit", "search", "web", "agent", "plan", "other"] as const;
export type ToolKind = typeof TOOL_KINDS[number];
export const statsToolSchema = z.object({ name: z.string().max(160), kind: z.enum(TOOL_KINDS), calls: count, failures: count });
export type StatsTool = z.infer<typeof statsToolSchema>;

export const statsSnapshotSchema = z.object({
  generatedAt: iso,
  range: z.enum(STATS_RANGES),
  utcOffsetMinutes: z.number().int().min(-840).max(840),
  timeZone: statsTimeZoneSchema.nullable().optional(),
  from: day, to: day,
  observedSince: iso.nullable(), contentSince: iso.nullable(),
  directoryTruncated: z.boolean(),
  totals: statsMetricsSchema,
  previous: statsMetricsSchema,
  allTime: statsMetricsSchema,
  daily: z.array(statsDaySchema).max(90),
  calendar: z.object({ start: day, sessions: z.array(count).max(371), turns: z.array(count).max(371) }),
  punchcard: z.object({ sessions: z.array(count).length(168), turns: z.array(count).length(168) }),
  streak: z.object({ current: count, longest: count, longestEnd: day.nullable(), activeDays: count, activeDaysAllTime: count }),
  records: z.object({
    busiestDay: z.object({ day, sessions: count, turns: count }).nullable(),
    longestTurn: z.object({ ms: duration, agentId: z.string().max(256), title: z.string().max(240), model: z.string().max(240).nullable(), at: iso }).nullable(),
    peakParallel: z.object({ count, at: iso }).nullable(),
    busiestSession: z.object({ agentId: z.string().max(256), title: z.string().max(240), turns: count }).nullable(),
  }),
  scopes: z.array(z.object({ id: z.string(), title: z.string(), scope: z.enum(["running", "approval", "unread", "idle"]) })).max(160),
  live: z.object({ open: count, running: count, approvals: count, unread: count, idle: count }),
  subagents: z.object({ parents: count, children: count, maxFanout: count, maxDepth: count }),
  models: z.array(statsBreakdownRowSchema).max(24),
  providers: z.array(statsBreakdownRowSchema).max(24),
  vendors: z.array(statsBreakdownRowSchema).max(12),
  projects: z.array(statsBreakdownRowSchema).max(24),
  tools: z.array(statsToolSchema).max(24),
  toolKinds: z.array(statsToolSchema).max(TOOL_KINDS.length),
});
export type StatsSnapshot = z.infer<typeof statsSnapshotSchema>;

const revision = z.string().min(1).max(80);
export const statsResponseSchema = z.discriminatedUnion("mode", [
  statsSnapshotSchema.extend({ mode: z.literal("full"), unchanged: z.literal(false), revision }),
  z.object({ mode: z.literal("unchanged"), unchanged: z.literal(true), revision }),
]);
export type StatsResponse = z.infer<typeof statsResponseSchema>;
export const getStats = defineRpc({
  name: "observatory.stats.get",
  input: z.object({ range: z.enum(STATS_RANGES), utcOffsetMinutes: z.number().int().min(-840).max(840), timeZone: statsTimeZoneSchema.optional(), revision: revision.optional(), forceRefresh: z.boolean().optional() }),
  output: statsResponseSchema,
});
export type StatsState = StatsSnapshot & { revision?: string };
export function mergeStats(previous: StatsState | undefined, response: StatsResponse): StatsState {
  if (response.mode === "full") { const { mode: _mode, unchanged: _unchanged, ...snapshot } = response; return { ...snapshot, revision: response.revision }; }
  if (!previous) throw new Error("本地统计缓存已失效，正在重新读取。");
  return previous;
}

export function emptyStatsMetrics(): StatsMetrics {
  return { sessions: 0, childSessions: 0, turns: 0, completed: 0, failed: 0, canceled: 0, runMs: 0, runSamples: 0, busyMs: 0, peakParallel: 0,
    approvals: 0, waitMs: 0, userMessages: 0, assistantMessages: 0, toolCalls: 0, toolFailures: 0, edits: 0, linesAdded: 0, linesRemoved: 0,
    filesChanged: 0, shellCalls: 0, webCalls: 0, subagentCalls: 0, errors: 0, compactions: 0 };
}

export function addStatsMetrics(target: StatsMetrics, delta: Partial<StatsMetrics>): StatsMetrics {
  for (const key of Object.keys(target) as (keyof StatsMetrics)[]) {
    const value = delta[key];
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    target[key] = key === "peakParallel" ? Math.max(target[key], value) : target[key] + value;
  }
  return target;
}

export function vendorOf(model: string | null | undefined, provider?: string | null): string {
  const text = `${model ?? ""} ${provider ?? ""}`.toLowerCase();
  if (/claude|opus|sonnet|haiku|fable|anthropic/.test(text)) return "anthropic";
  if (/gpt|codex|openai|\bo[134]\b|o[134]-/.test(text)) return "openai";
  if (/gemini|google|palm|bard/.test(text)) return "google";
  if (/grok|xai/.test(text)) return "xai";
  if (/kimi|moonshot/.test(text)) return "moonshot";
  if (/deepseek/.test(text)) return "deepseek";
  if (/doubao|seed|trae|volc|byte/.test(text)) return "bytedance";
  if (/qwen|tongyi/.test(text)) return "alibaba";
  if (/glm|zhipu/.test(text)) return "zhipu";
  return "other";
}
export const vendorNames: Record<string, string> = {
  anthropic: "Anthropic", openai: "OpenAI", google: "Google", xai: "xAI", moonshot: "Moonshot", deepseek: "DeepSeek",
  bytedance: "字节", alibaba: "阿里", zhipu: "智谱", other: "其他",
};

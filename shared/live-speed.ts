import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const LIVE_SPEED_SCREEN_ID = "live-speed";
export const LIVE_SPEED_BUCKET_MS = 10_000;
export const LIVE_RATE_WINDOW_MS = 10_000;
export const LIVE_RATE_SECONDARY_MS = 60_000;
export const LIVE_HOST_STALE_MS = 15_000;

export function liveRateFor(output10s: number): number {
  return output10s / (LIVE_RATE_WINDOW_MS / 1_000);
}
export const MAX_AGENT_TOK_PER_SEC = 500;
export const LIVE_SPEED_WINDOWS = [30, 60] as const;

export const LiveSpeedWindowSchema = z.union([z.literal(30), z.literal(60)]);
export type LiveSpeedWindow = z.infer<typeof LiveSpeedWindowSchema>;

const nonNegNumber = z.number().nonnegative().finite();
const nonNegInt = z.number().int().nonnegative();

export const LiveSpeedSourceSchema = z.enum(["native-log", "live-stream"]);
export type LiveSpeedSource = z.infer<typeof LiveSpeedSourceSchema>;

export const LiveSpeedWaitingSchema = z.enum(["tool", "permission", "delegated"]).nullable();
export type LiveSpeedWaiting = z.infer<typeof LiveSpeedWaitingSchema>;

export const LiveSpeedBucketSchema = z.object({
  at: nonNegInt,
  outputTokens: nonNegNumber,
  measuredTokens: nonNegNumber.optional(),
  arrivalTokens: nonNegNumber.optional(),
  byProvider: z.record(z.string(), nonNegNumber),
  calls: nonNegInt,
  callsByProvider: z.record(z.string(), nonNegInt),
});
export type LiveSpeedBucket = z.infer<typeof LiveSpeedBucketSchema>;

export const LiveSpeedAgentSchema = z.object({
  output10s: nonNegInt.optional(),
  output60s: nonNegInt.optional(),
  key: z.string().min(1),
  agentId: z.string().nullable(),
  sessionId: z.string().nullable(),
  workspaceId: z.string().nullable(),
  provider: z.string().min(1),
  source: LiveSpeedSourceSchema,
  model: z.string().nullable(),
  title: z.string().nullable(),
  status: z.enum(["running", "idle"]),
  waiting: LiveSpeedWaitingSchema,
  partial: z.boolean(),
  approx: z.boolean(),
  liveTokPerSec: nonNegNumber.nullable(),
  decodeTokPerSec: nonNegNumber.nullable(),
  wholeTokPerSec: nonNegNumber.nullable(),
  throughput2m: nonNegNumber,
  output10m: nonNegInt,
  calls10m: nonNegInt,
  lastOutputTokens: nonNegInt,
  lastInputTokens: nonNegInt,
  lastCachedTokens: nonNegInt,
  lastDecodeMs: nonNegInt,
  lastWaitMs: nonNegInt,
  recent: z.array(nonNegNumber).length(12),
  lastActiveAt: nonNegInt,
  lastOutputAt: nonNegInt.nullable().optional(),
});
export type LiveSpeedAgent = z.infer<typeof LiveSpeedAgentSchema>;

export const LiveSpeedProviderSummarySchema = z.object({
  output10s: nonNegInt.optional(),
  output60s: nonNegInt.optional(),
  provider: z.string().min(1),
  source: LiveSpeedSourceSchema,
  throughput60s: nonNegNumber,
  liveTokPerSec: nonNegNumber,
  inputPerMin: nonNegInt,
  callsPerMin: nonNegInt,
  outputWindow: nonNegInt,
  callsWindow: nonNegInt,
  activeAgents: nonNegInt,
  avgDecodeTokPerSec: nonNegNumber.nullable(),
});
export type LiveSpeedProviderSummary = z.infer<typeof LiveSpeedProviderSummarySchema>;

export const LiveSpeedSnapshotSchema = z.object({
  generatedAt: nonNegInt,
  bucketMs: z.literal(10_000),
  windowMinutes: LiveSpeedWindowSchema,
  startAt: nonNegInt,
  buckets: z.array(LiveSpeedBucketSchema),
  now: z.object({
    output10s: nonNegInt.optional(),
    output60s: nonNegInt.optional(),
    throughput60s: nonNegNumber,
    liveTokPerSec: nonNegNumber,
    inputPerMin: nonNegInt,
    activeAgents: nonNegInt,
    waitingAgents: nonNegInt,
    callsPerMin: nonNegInt,
  }),
  peak: z
    .object({
      outputPerSec: nonNegNumber,
      at: nonNegInt,
    })
    .nullable(),
  providers: z.array(LiveSpeedProviderSummarySchema),
  agents: z.array(LiveSpeedAgentSchema),
  calibrations: z.record(z.string(), z.number().positive().finite()),
});
export type LiveSpeedSnapshot = z.infer<typeof LiveSpeedSnapshotSchema>;

export const resetLiveSpeedRpc = defineRpc({
  name: "livespeed.reset",
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
});

export const watchLiveSpeedSubscription = defineSubscription({
  name: "livespeed.updates",
  input: z.object({
    windowMinutes: LiveSpeedWindowSchema.default(30),
  }),
  event: LiveSpeedSnapshotSchema,
});

export const LiveSpeedSummarySchema = z.object({
  liveRate: nonNegNumber,
  runningCount: nonNegInt,
  waiting: z.boolean(),
});
export type LiveSpeedSummary = z.infer<typeof LiveSpeedSummarySchema>;

export const watchLiveSpeedSummary = defineSubscription({
  name: "livespeed.summary",
  input: z.object({}),
  event: LiveSpeedSummarySchema,
});

export const LIVE_SPEED_VIEW_SETTINGS_ID = "live-speed-view";
export const SidebarRateModeSchema = z.enum(["combined", "split"]);
export type SidebarRateMode = z.infer<typeof SidebarRateModeSchema>;

export const liveSpeedViewSettingsSchema = z.object({
  sidebarRateMode: SidebarRateModeSchema.default("combined"),
});
export type LiveSpeedViewSettings = z.infer<typeof liveSpeedViewSettingsSchema>;

export const DEFAULT_LIVE_SPEED_VIEW_SETTINGS: LiveSpeedViewSettings = {
  sidebarRateMode: "combined",
};

export const liveSpeedViewSettings = defineSettings({
  id: LIVE_SPEED_VIEW_SETTINGS_ID,
  scope: "device",
  version: 1,
  schema: liveSpeedViewSettingsSchema,
});

export interface LiveSpeedHeadlineRate {
  rate: number;
  mode: "live" | "idle";
}

export interface LiveSpeedAgentRate {
  rate: number;
  mode: "live" | "decode" | "idle";
}

const TOOL_BRIDGE_MS = 5_000;
export const DECODE_BRIDGE_MS = 6_000;

export function resolveAgentDisplayRate(
  agent: LiveSpeedAgent,
  now?: number,
): LiveSpeedAgentRate {
  if (agent.output10s !== undefined) {
    const rate = liveRateFor(agent.output10s);
    return { rate, mode: rate > 0 ? "live" : "idle" };
  }
  if (agent.status !== "running") {
    return { rate: 0, mode: "idle" };
  }
  if (agent.waiting === "permission" || agent.waiting === "delegated") {
    return { rate: 0, mode: "idle" };
  }
  const outputAt = agent.lastOutputAt === undefined ? agent.lastActiveAt : agent.lastOutputAt;
  if (agent.waiting === "tool" && now !== undefined && (outputAt === null || now - outputAt > TOOL_BRIDGE_MS)) {
    return { rate: 0, mode: "idle" };
  }
  if (agent.waiting === null && agent.liveTokPerSec !== null &&
    agent.liveTokPerSec > 0 && agent.liveTokPerSec <= MAX_AGENT_TOK_PER_SEC) {
    if (now !== undefined && (outputAt === null || now - outputAt > DECODE_BRIDGE_MS)) {
      return { rate: 0, mode: "idle" };
    }
    return { rate: agent.liveTokPerSec, mode: "live" };
  }
  if (agent.decodeTokPerSec !== null && agent.decodeTokPerSec > 0 && agent.decodeTokPerSec <= MAX_AGENT_TOK_PER_SEC) {
    if (now !== undefined && (outputAt === null || now - outputAt > DECODE_BRIDGE_MS)) {
      return { rate: 0, mode: "idle" };
    }
    return { rate: agent.decodeTokPerSec, mode: "decode" };
  }
  return { rate: 0, mode: "idle" };
}

export function isAgentActivelyOutputting(
  agent: LiveSpeedAgent,
  now: number,
): boolean {
  return agent.status === "running" && agent.waiting === null && resolveAgentDisplayRate(agent, now).rate > 0;
}

export function resolveHeadlineRate(
  snapshot: Pick<LiveSpeedSnapshot, "agents" | "generatedAt"> & { now: Pick<LiveSpeedSnapshot["now"], "liveTokPerSec" | "output10s"> } | null | undefined,
): LiveSpeedHeadlineRate {
  if (!snapshot) return { rate: 0, mode: "idle" };
  if (snapshot.now.output10s !== undefined) {
    const rate = liveRateFor(snapshot.now.output10s);
    return { rate, mode: rate > 0 ? "live" : "idle" };
  }
  let activeSum = 0;
  for (const agent of snapshot.agents) {
    const { rate } = resolveAgentDisplayRate(agent, snapshot.generatedAt);
    if (rate > 0) activeSum += rate;
  }
  const liveSum = Math.max(activeSum, snapshot.now.liveTokPerSec);
  if (liveSum > 0) {
    return { rate: Number(liveSum.toFixed(1)), mode: "live" };
  }
  return { rate: 0, mode: "idle" };
}

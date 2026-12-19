import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const TOKEN_STATS_RANGES = ["7d", "30d", "90d"] as const;
export type TokenStatsRange = (typeof TOKEN_STATS_RANGES)[number];

export const TOKEN_SOURCES = ["antigravity", "codex", "pi", "omp", "claude", "opencode"] as const;
export type TokenSource = (typeof TOKEN_SOURCES)[number];

export const TOKEN_SOURCE_LABELS: Readonly<Record<TokenSource, string>> = {
  antigravity: "Antigravity",
  codex: "Codex",
  pi: "Pi",
  omp: "oh-my-pi",
  claude: "Claude Code",
  opencode: "OpenCode",
};

export const TOKEN_UNMATCHED = "__unmatched__";
export const TOKEN_OTHER = "__other__";

export const WHOLE_TURN_HISTORY_SOURCES: Readonly<Record<TokenSource, boolean>> = {
  antigravity: true,
  codex: false,
  pi: false,
  omp: false,
  claude: false,
  opencode: false,
};

const nonNegInt = z.number().int().nonnegative();
const nonNegNumber = z.number().nonnegative().finite();
const dayString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const TokenCountsSchema = z.object({
  calls: nonNegInt,
  input: nonNegInt,
  cacheWrite: nonNegInt,
  cacheRead: nonNegInt,
  output: nonNegInt,
  reasoning: nonNegInt,
  genMs: nonNegNumber,
  genOutput: nonNegInt,
});
export type TokenCounts = z.infer<typeof TokenCountsSchema>;

export const TokenDaySchema = TokenCountsSchema.extend({
  day: dayString,
});
export type TokenDay = z.infer<typeof TokenDaySchema>;

export const TokenRowSchema = TokenCountsSchema.extend({
  key: z.string().min(1).max(1024),
  label: z.string().max(240),
  vendor: z.string().max(40).nullable(),
  sessions: nonNegInt,
  lastAt: nonNegInt.nullable(),
});
export type TokenRow = z.infer<typeof TokenRowSchema>;

export const TokenSessionSchema = TokenCountsSchema.extend({
  sessionId: z.string().min(1).max(256),
  source: z.enum(TOKEN_SOURCES),
  model: z.string().max(240).nullable(),
  project: z.string().max(240),
  agentId: z.string().max(256).nullable(),
  title: z.string().max(240).nullable(),
  firstAt: nonNegInt,
  lastAt: nonNegInt,
  subagentCalls: nonNegInt,
});
export type TokenSession = z.infer<typeof TokenSessionSchema>;

export const TokenRootCoverageSchema = z.object({
  source: z.enum(TOKEN_SOURCES),
  path: z.string().max(1024),
  archived: z.boolean(),
  files: nonNegInt,
  error: z.string().max(240).nullable(),
});
export type TokenRootCoverage = z.infer<typeof TokenRootCoverageSchema>;

export const TokenStatsSnapshotSchema = z.object({
  generatedAt: nonNegInt,
  range: z.enum(TOKEN_STATS_RANGES),
  utcOffsetMinutes: z.number().int().min(-840).max(840),
  timeZone: z.string().max(100).nullable(),
  from: dayString,
  to: dayString,
  totals: TokenCountsSchema,
  previous: TokenCountsSchema,
  allTime: TokenCountsSchema,
  recent: z.array(TokenDaySchema).length(14).optional(),
  daily: z.array(TokenDaySchema).max(90),
  hours: z.array(nonNegInt).length(24),
  models: z.array(TokenRowSchema).max(25),
  sources: z.array(TokenRowSchema).max(TOKEN_SOURCES.length),
  providers: z.array(TokenRowSchema).max(26),
  projects: z.array(TokenRowSchema).max(25),
  sessions: z.array(TokenSessionSchema).max(20),
  records: z.object({
    peakDay: z.object({ day: dayString, total: nonNegInt }).nullable(),
    fastest: z
      .object({
        tps: nonNegNumber,
        model: z.string().max(240).nullable(),
        at: nonNegInt,
        output: nonNegInt,
      })
      .nullable(),
    biggest: z
      .object({
        output: nonNegInt,
        model: z.string().max(240).nullable(),
        at: nonNegInt,
      })
      .nullable(),
  }),
  speed: z.object({
    p50: nonNegNumber.nullable(),
    p90: nonNegNumber.nullable(),
  }),
  paseoShare: z.number().min(0).max(1).nullable(),
  coverage: z.object({
    earliestAt: nonNegInt.nullable(),
    latestAt: nonNegInt.nullable(),
    backfill: z.object({
      status: z.enum(["empty", "scanning", "complete"]),
      files: nonNegInt,
      filesDone: nonNegInt,
      bytes: nonNegInt,
      bytesDone: nonNegInt,
    }),
    roots: z.array(TokenRootCoverageSchema).max(32),
  }),
});
export type TokenStatsSnapshot = z.infer<typeof TokenStatsSnapshotSchema>;

export interface ParsedTokenCall {
  key: string;
  source: TokenSource;
  sessionId: string;
  parentSessionId: string | null;
  model: string | null;
  effort?: string | null;
  cwd: string | null;
  start: number | null;
  at: number;
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
  reasoning: number;
  isSubagent?: boolean;
}

export interface DiscoveredLogRoot {
  source: TokenSource;
  path: string;
  archived: boolean;
}

export const readTokenStatsRpc = defineRpc({
  name: "livespeed.tokens.get",
  input: z.object({
    range: z.enum(TOKEN_STATS_RANGES).default("7d"),
    utcOffsetMinutes: z.number().int().min(-840).max(840).default(0),
    timeZone: z.string().max(100).optional(),
    forceRefresh: z.boolean().optional(),
  }),
  output: TokenStatsSnapshotSchema,
});

export function emptyTokenCounts(): TokenCounts {
  return {
    calls: 0,
    input: 0,
    cacheWrite: 0,
    cacheRead: 0,
    output: 0,
    reasoning: 0,
    genMs: 0,
    genOutput: 0,
  };
}

export function addTokenCounts<T extends TokenCounts>(target: T, delta: Partial<TokenCounts>): T {
  target.calls += delta.calls ?? 0;
  target.input += delta.input ?? 0;
  target.cacheWrite += delta.cacheWrite ?? 0;
  target.cacheRead += delta.cacheRead ?? 0;
  target.output += delta.output ?? 0;
  target.reasoning += delta.reasoning ?? 0;
  target.genMs += delta.genMs ?? 0;
  target.genOutput += delta.genOutput ?? 0;
  return target;
}

export function tokenInput(counts: Pick<TokenCounts, "input" | "cacheWrite" | "cacheRead">): number {
  return counts.input + counts.cacheWrite + counts.cacheRead;
}

export function tokenTotal(counts: Pick<TokenCounts, "input" | "cacheWrite" | "cacheRead" | "output">): number {
  return counts.input + counts.cacheWrite + counts.cacheRead + counts.output;
}

export function cacheHitRate(counts: Pick<TokenCounts, "input" | "cacheWrite" | "cacheRead">): number | null {
  const read = tokenInput(counts);
  return read > 0 ? Math.min(1, Math.max(0, counts.cacheRead / read)) : null;
}

export function outputSpeed(counts: Pick<TokenCounts, "genMs" | "genOutput">): number | null {
  return counts.genMs >= 1_000 && counts.genOutput > 0 ? (counts.genOutput / counts.genMs) * 1_000 : null;
}

export function inferModelVendor(model: string | null | undefined, source?: TokenSource | null): string | null {
  const lower = (model ?? "").toLowerCase();
  if (lower.includes("gemini") || lower.includes("neon") || lower.includes("hydrogen") || lower.includes("antigravity")) {
    return "google";
  }
  if (lower.includes("claude") || lower.includes("sonnet") || lower.includes("opus") || lower.includes("haiku")) {
    return "anthropic";
  }
  if (lower.includes("gpt") || lower.includes("codex") || lower.includes("o1") || lower.includes("o3") || lower.includes("o4")) {
    return "openai";
  }
  if (lower.includes("grok")) return "xai";
  if (lower.includes("deepseek")) return "deepseek";
  if (lower.includes("qwen")) return "qwen";
  if (lower.includes("kimi") || lower.includes("moonshot")) return "moonshot";
  if (source === "antigravity") return "google";
  if (source === "codex") return "openai";
  if (source === "claude") return "anthropic";
  return null;
}

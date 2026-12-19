import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, brotliCompressSync, brotliDecompressSync, constants } from "node:zlib";
import { z } from "zod";
import {
  TOKEN_OTHER,
  TOKEN_SOURCES,
  TOKEN_SOURCE_LABELS,
  TOKEN_UNMATCHED,
  WHOLE_TURN_HISTORY_SOURCES,
  TokenCountsSchema,
  TokenStatsSnapshotSchema,
  addTokenCounts,
  emptyTokenCounts,
  inferModelVendor,
  tokenTotal,
  type ParsedTokenCall,
  type TokenCounts,
  type TokenDay,
  type TokenRow,
  type TokenSession,
  type TokenSource,
  type TokenStatsRange,
  type TokenStatsSnapshot,
} from "../../shared/token-stats";
import { pluginDataFile, writeTextAtomic } from "../data-dir";
import { validStart } from "../live-speed/buckets";
import { MIN_MEASURABLE_WINDOW_MS } from "../live-speed/turn-speed-meter";

const LEDGER_VERSION = 2 as const;
const LEGACY_LEDGER_VERSION = 1 as const;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const QUARTER_MS = 15 * MINUTE_MS;
const HOT_CALL_DAYS = 1;
const MAX_SNAPSHOTS = 12;
const RANGE_DAYS = { "7d": 7, "30d": 30, "90d": 90 } as const;
const MAX_TIMINGS = 120_000;
const MAX_ARCHIVED_KEYS = 32_768;
const MAX_RETIRED_FOLDED_DIGESTS = 32_768;
const MAX_FOLDED_KEYS = 131_072;
const MAX_FOLDED_DIGESTS = 2_000_000;
const MAX_PLAUSIBLE_TIMING_TPS = 500;
const MAX_SPEED_SAMPLES = 16;
const compress = promisify(brotliCompress);
const UNKNOWN_PROJECT = "未关联项目";
const UNKNOWN_MODEL = "未知模型";
const MAX_AT = Date.UTC(9999, 11, 31, 9, 59, 59, 999);
const timestampSchema = z.number().int().min(0).max(MAX_AT);
const sourceSchema = z.enum(TOKEN_SOURCES);
const modelSchema = z.string().max(240).nullable();
const sessionIdSchema = z.string().min(1).max(256);
const coverageSchema = TokenStatsSnapshotSchema.shape.coverage;

interface Dimensions {
  source: TokenSource;
  sessionId: string;
  parentSessionId: string | null;
  model: string | null;
  project: string;
  subagent: boolean;
}
interface StoredCall extends TokenCounts, Dimensions {
  key: string;
  at: number;
}
type WeightedSpeed = [number, number];
interface FastestSample {
  tps: number;
  output: number;
  at: number;
}
interface UsageSummary extends TokenCounts {
  firstAt: number;
  lastAt: number;
  maxOutput: number;
  maxOutputAt: number;
  fastest: FastestSample | null;
  speedSamples: WeightedSpeed[];
}
interface HourlyRollup extends UsageSummary, Dimensions {
  utcHourEpoch: number;
  minutes: UsageSummary[];
  boundarySpeeds?: Array<[number, WeightedSpeed[]]>;
}
type IndexedRollup = HourlyRollup & { instants?: Map<number, Map<number, UsageSummary>> };
interface HotHour {
  keys: Set<string>;
  rollups: Map<string, IndexedRollup>;
  firstAt: number;
  dirty: boolean;
}

const timingSchema = z.object({
  source: sourceSchema,
  sessionId: sessionIdSchema.nullable(),
  agentId: z.string().min(1).max(256).nullable(),
  model: modelSchema,
  at: timestampSchema,
  decodeMs: z.number().positive(),
  output: z.number().int().positive(),
});
type StoredTiming = z.infer<typeof timingSchema>;

interface ArchivedCall extends TokenCounts {
  key: string;
  at: number;
}

const archiveSchema = z.object({
  counts: TokenCountsSchema,
  earliestAt: timestampSchema.nullable(),
  latestAt: timestampSchema.nullable(),
});
type Archive = z.infer<typeof archiveSchema>;

type PackedFoldedDigests = Array<[number, string]>;

interface PersistedLedger {
  version: typeof LEDGER_VERSION;
  calls: StoredCall[];
  hourlyRollups: HourlyRollup[];
  foldedKeys: string[];
  foldedDigests: PackedFoldedDigests;
  retiredFoldedDigests?: string;
  timings: StoredTiming[];
  archivedCalls: ArchivedCall[];
  archive: Archive;
  coverage: Coverage;
  ingesterState?: unknown;
}

export interface PackedLedgerEnvelope {
  version: typeof LEDGER_VERSION;
  encoding: "br+base64";
  data: string;
}

type PackedCounts = [number, number, number, number, number, number, number, number];
type PackedCall = [string, number, number, ...PackedCounts];
type PackedSummary = [
  ...PackedCounts,
  number,
  number,
  number,
  number,
  [number, number, number] | null,
  WeightedSpeed[],
];
type PackedHour = [number, number, PackedSummary, PackedSummary[], HourlyRollup["boundarySpeeds"]?];
interface CompactLedger extends Omit<PersistedLedger, "calls" | "hourlyRollups"> {
  calls: PackedCall[];
  hourlyRollups: PackedHour[];
  dimensions: Dimensions[];
  foldedKeyDays?: number[];
}

interface HydratedLedger extends Omit<PersistedLedger, "foldedDigests" | "retiredFoldedDigests"> {
  foldedKeyDays: number[];
  foldedDigests: Array<[number, bigint[]]>;
  retiredFoldedDigests: bigint[];
}

export interface TokenStatsStoreOptions {
  maxFoldedKeys?: number;
  maxFoldedDigests?: number;
}

const TOKEN_SOURCE_SET = new Set<string>(TOKEN_SOURCES);
const PROJECT_NAME_CACHE = new Map<string, string>();
const UTC_DAY_CACHE = new Map<number, string>();
const MAX_LOCAL_CACHE = 2_048;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isNonNegFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isValidStamp(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_AT;
}

function isWithinHour(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < HOUR_MS;
}

function isTokenSource(value: unknown): value is TokenSource {
  return typeof value === "string" && TOKEN_SOURCE_SET.has(value);
}

function isNullableString(value: unknown, max: number, min = 0): value is string | null {
  return value === null || (typeof value === "string" && value.length >= min && value.length <= max);
}

function parseCountsObject(raw: Record<string, unknown>): TokenCounts | null {
  const { calls, input, cacheWrite, cacheRead, output, reasoning, genMs, genOutput } = raw;
  if (
    !isNonNegInt(calls) ||
    !isNonNegInt(input) ||
    !isNonNegInt(cacheWrite) ||
    !isNonNegInt(cacheRead) ||
    !isNonNegInt(output) ||
    !isNonNegInt(reasoning) ||
    reasoning > output ||
    !isNonNegFinite(genMs) ||
    !isNonNegInt(genOutput)
  ) {
    return null;
  }
  return { calls, input, cacheWrite, cacheRead, output, reasoning, genMs, genOutput };
}

function parseDimensionsObject(raw: unknown): Dimensions | null {
  if (!isRecord(raw)) return null;
  const { source, sessionId, parentSessionId, model, project, subagent } = raw;
  if (
    !isTokenSource(source) ||
    typeof sessionId !== "string" || sessionId.length < 1 || sessionId.length > 256 ||
    !isNullableString(parentSessionId, 256, 1) ||
    !isNullableString(model, 240) ||
    typeof project !== "string" || project.length > 240 ||
    typeof subagent !== "boolean"
  ) {
    return null;
  }
  return { source, sessionId, parentSessionId, model, project, subagent };
}

function parseSpeedSamples(raw: unknown, limit = MAX_SPEED_SAMPLES): WeightedSpeed[] | null {
  if (!Array.isArray(raw) || raw.length > limit) return null;
  const out: WeightedSpeed[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (
      !Array.isArray(item) ||
      item.length !== 2 ||
      !isNonNegFinite(item[0]) ||
      typeof item[1] !== "number" ||
      !Number.isInteger(item[1]) ||
      item[1] < 1
    ) {
      return null;
    }
    if (item[0] <= MAX_PLAUSIBLE_TIMING_TPS) out.push([item[0], item[1]]);
  }
  return out;
}

function parseTimingObject(raw: unknown): StoredTiming | null {
  if (!isRecord(raw)) return null;
  const { source, sessionId, agentId, model, at, decodeMs, output } = raw;
  if (
    !isTokenSource(source) ||
    !isNullableString(sessionId, 256, 1) ||
    !isNullableString(agentId, 256, 1) ||
    !isNullableString(model, 240) ||
    !isValidStamp(at) ||
    typeof decodeMs !== "number" || !Number.isFinite(decodeMs) || decodeMs <= 0 ||
    typeof output !== "number" || !Number.isInteger(output) || output < 1
  ) {
    return null;
  }
  return { source, sessionId, agentId, model, at, decodeMs, output };
}

function parseArchivedCallObject(raw: unknown): ArchivedCall | null {
  if (!isRecord(raw)) return null;
  const counts = parseCountsObject(raw);
  if (!counts) return null;
  const { key, at } = raw;
  if (typeof key !== "string" || key.length < 1 || !isValidStamp(at)) return null;
  return { ...counts, key, at };
}

function unpackSummaryTuple(raw: unknown, hour: number): UsageSummary | null {
  if (!Array.isArray(raw) || raw.length !== 14) return null;
  const [calls, input, cacheWrite, cacheRead, output, reasoning, genMs, genOutput,
    first, last, maxOutput, maxAt, speed, speedSamples] = raw;
  if (
    !isNonNegInt(calls) ||
    !isNonNegInt(input) ||
    !isNonNegInt(cacheWrite) ||
    !isNonNegInt(cacheRead) ||
    !isNonNegInt(output) ||
    !isNonNegInt(reasoning) ||
    reasoning > output ||
    !isNonNegFinite(genMs) ||
    !isNonNegInt(genOutput) ||
    !isWithinHour(first) ||
    !isWithinHour(last) ||
    first > last ||
    !isNonNegInt(maxOutput) ||
    !isWithinHour(maxAt)
  ) {
    return null;
  }
  let fastest: UsageSummary["fastest"] = null;
  if (speed !== null) {
    if (
      !Array.isArray(speed) ||
      speed.length !== 3 ||
      !isNonNegFinite(speed[0]) ||
      !isNonNegInt(speed[1]) ||
      !isWithinHour(speed[2])
    ) {
      return null;
    }
    if (speed[0] <= MAX_PLAUSIBLE_TIMING_TPS) {
      fastest = { tps: speed[0], output: speed[1], at: hour + speed[2] };
    }
  }
  const parsedSpeeds = parseSpeedSamples(speedSamples);
  if (!parsedSpeeds) return null;
  return {
    calls, input, cacheWrite, cacheRead, output, reasoning, genMs, genOutput,
    firstAt: hour + first,
    lastAt: hour + last,
    maxOutput,
    maxOutputAt: hour + maxAt,
    fastest,
    speedSamples: parsedSpeeds,
  };
}

function parseLedgerCommon(raw: Record<string, unknown>): {
  timings: StoredTiming[];
  archivedCalls: ArchivedCall[];
  archive: Archive;
  coverage: Coverage;
  ingesterState: unknown;
} | null {
  const { timings, archivedCalls, archive, coverage, ingesterState } = raw;
  if (!Array.isArray(timings) || timings.length > MAX_TIMINGS) return null;
  const parsedTimings: StoredTiming[] = new Array(timings.length);
  for (let i = 0; i < timings.length; i++) {
    const t = parseTimingObject(timings[i]);
    if (!t) return null;
    parsedTimings[i] = t;
  }
  if (!Array.isArray(archivedCalls) || archivedCalls.length > MAX_ARCHIVED_KEYS) return null;
  const parsedArchived: ArchivedCall[] = new Array(archivedCalls.length);
  for (let i = 0; i < archivedCalls.length; i++) {
    const a = parseArchivedCallObject(archivedCalls[i]);
    if (!a) return null;
    parsedArchived[i] = a;
  }
  const parsedArchive = archiveSchema.safeParse(archive);
  if (!parsedArchive.success) return null;
  const parsedCoverage = coverageSchema.safeParse(coverage);
  if (!parsedCoverage.success) return null;
  return {
    timings: parsedTimings,
    archivedCalls: parsedArchived,
    archive: parsedArchive.data,
    coverage: parsedCoverage.data,
    ingesterState,
  };
}

function parseFoldedKeys(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_FOLDED_KEYS) return null;
  const out: string[] = new Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const k = raw[i];
    if (typeof k !== "string" || k.length < 1) return null;
    out[i] = k;
  }
  return out;
}

function parseFoldedKeyDays(raw: unknown, expectedLength: number): number[] | null {
  if (raw === undefined) return new Array<number>(expectedLength).fill(0);
  if (!Array.isArray(raw) || raw.length !== expectedLength) return null;
  const out: number[] = new Array(expectedLength);
  for (let i = 0; i < expectedLength; i++) {
    const dayIndex = raw[i];
    if (!isNonNegInt(dayIndex)) return null;
    const epoch = dayIndex * DAY_MS;
    if (!isValidStamp(epoch)) return null;
    out[i] = epoch;
  }
  return out;
}

function parseFoldedDigests(raw: unknown, limit = MAX_FOLDED_DIGESTS): Array<[number, bigint[]]> | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const out: Array<[number, bigint[]]> = [];
  let total = 0;
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!Array.isArray(item) || item.length !== 2) return null;
    const [day, encoded] = item;
    if (!isValidStamp(day) || day % DAY_MS !== 0 || typeof encoded !== "string" || encoded.length < 1) return null;
    const buf = Buffer.from(encoded, "base64");
    if (buf.byteLength === 0 || buf.byteLength % 8 !== 0) return null;
    const count = buf.byteLength / 8;
    total += count;
    if (total > limit) return null;
    const digests: bigint[] = new Array(count);
    for (let j = 0; j < count; j++) {
      digests[j] = buf.readBigUInt64LE(j * 8);
    }
    out.push([day, digests]);
  }
  return out;
}

function packDigests(digests: Set<bigint>): string {
  const buf = Buffer.allocUnsafe(digests.size * 8);
  let offset = 0;
  for (const digest of digests) {
    buf.writeBigUInt64LE(digest, offset);
    offset += 8;
  }
  return buf.toString("base64");
}

function keyDigest(key: string): bigint {
  return createHash("sha256").update(key).digest().readBigUInt64LE(0);
}

function extractLegacyTimings(raw: unknown): StoredTiming[] | null {
  if (!isRecord(raw)) return null;
  if (raw.version !== LEGACY_LEDGER_VERSION || raw.encoding !== "br+base64" || typeof raw.data !== "string") {
    return null;
  }
  try {
    const decoded: unknown = JSON.parse(brotliDecompressSync(Buffer.from(raw.data, "base64")).toString("utf8"));
    if (!isRecord(decoded) || decoded.version !== LEGACY_LEDGER_VERSION || !Array.isArray(decoded.timings)) {
      return null;
    }
    const out: StoredTiming[] = [];
    const limit = Math.min(decoded.timings.length, MAX_TIMINGS);
    for (let i = 0; i < limit; i++) {
      const timing = parseTimingObject(decoded.timings[i]);
      if (timing && isPlausibleLiveTiming(timing)) out.push(timing);
    }
    return out;
  } catch {
    return null;
  }
}

function lenField(value: string | null): string {
  return value === null ? "-" : `${value.length}:${value}`;
}

function dimensionKey(entry: Pick<StoredCall, "source" | "sessionId" | "parentSessionId" | "model" | "project" | "subagent">): string {
  return `${entry.source}|${lenField(entry.sessionId)}|${lenField(entry.parentSessionId)}|${lenField(entry.model)}|${lenField(entry.project)}|${entry.subagent ? 1 : 0}`;
}

function cloneSummary(summary: UsageSummary): UsageSummary {
  const speeds = summary.speedSamples;
  const clonedSpeeds: WeightedSpeed[] = new Array(speeds.length);
  for (let i = 0; i < speeds.length; i++) {
    const pair = speeds[i]!;
    clonedSpeeds[i] = [pair[0], pair[1]];
  }
  return {
    calls: summary.calls,
    input: summary.input,
    cacheWrite: summary.cacheWrite,
    cacheRead: summary.cacheRead,
    output: summary.output,
    reasoning: summary.reasoning,
    genMs: summary.genMs,
    genOutput: summary.genOutput,
    firstAt: summary.firstAt,
    lastAt: summary.lastAt,
    maxOutput: summary.maxOutput,
    maxOutputAt: summary.maxOutputAt,
    fastest: summary.fastest ? { ...summary.fastest } : null,
    speedSamples: clonedSpeeds,
  };
}

function cloneRollup(bucket: HourlyRollup): HourlyRollup {
  const minutes = bucket.minutes;
  const clonedMinutes: UsageSummary[] = new Array(minutes.length);
  for (let i = 0; i < minutes.length; i++) {
    clonedMinutes[i] = cloneSummary(minutes[i]!);
  }
  return {
    ...cloneSummary(bucket),
    source: bucket.source,
    sessionId: bucket.sessionId,
    parentSessionId: bucket.parentSessionId,
    model: bucket.model,
    project: bucket.project,
    subagent: bucket.subagent,
    utcHourEpoch: bucket.utcHourEpoch,
    minutes: clonedMinutes,
    ...(bucket.boundarySpeeds && { boundarySpeeds: structuredClone(bucket.boundarySpeeds) }),
  };
}

function packCounts({ calls, input, cacheWrite, cacheRead, output, reasoning, genMs, genOutput }: TokenCounts): PackedCounts {
  return [calls, input, cacheWrite, cacheRead, output, reasoning, genMs, genOutput];
}

function packLedger(state: Omit<PersistedLedger, "calls" | "hourlyRollups"> & {
  calls: Iterable<StoredCall>;
  hourlyRollups: Iterable<HourlyRollup>;
}, foldedKeyDays: number[]): CompactLedger {
  const dimensions: Dimensions[] = [];
  const indices = new Map<string, number>();
  const dimension = (entry: StoredCall | HourlyRollup) => {
    const key = dimensionKey(entry);
    let index = indices.get(key);
    if (index === undefined) {
      index = dimensions.length;
      indices.set(key, index);
      const { source, sessionId, parentSessionId, model, project, subagent } = entry;
      dimensions.push({ source, sessionId, parentSessionId, model, project, subagent });
    }
    return index;
  };
  const summary = (entry: UsageSummary, hour: number): PackedSummary => {
    const { firstAt, lastAt, maxOutput, maxOutputAt, fastest, speedSamples } = entry;
    return [...packCounts(entry), firstAt - hour, lastAt - hour, maxOutput, maxOutputAt - hour,
      fastest && [fastest.tps, fastest.output, fastest.at - hour], speedSamples];
  };
  const calls = Array.from(state.calls, (entry): PackedCall => [
    entry.key, entry.at, dimension(entry), ...packCounts(entry),
  ]);
  const hourlyRollups = Array.from(state.hourlyRollups, (entry): PackedHour => {
    const hour = entry.utcHourEpoch;
    const packed: PackedHour = [dimension(entry), hour, summary(entry, hour),
      entry.minutes.map((slice) => summary(slice, hour))];
    if (entry.boundarySpeeds) packed.push(entry.boundarySpeeds);
    return packed;
  });
  return {
    ...state,
    calls,
    hourlyRollups,
    dimensions,
    foldedKeyDays,
  };
}

function parseLedger(raw: unknown): HydratedLedger | null {
  if (!isRecord(raw)) return null;
  if (raw.version !== LEDGER_VERSION || raw.encoding !== "br+base64" || typeof raw.data !== "string") {
    return null;
  }
  try {
    const decoded: unknown = JSON.parse(brotliDecompressSync(Buffer.from(raw.data, "base64")).toString("utf8"));
    if (!isRecord(decoded) || decoded.version !== LEDGER_VERSION) return null;
    const common = parseLedgerCommon(decoded);
    if (!common) return null;
    const foldedKeys = parseFoldedKeys(decoded.foldedKeys);
    if (!foldedKeys) return null;
    const foldedKeyDays = parseFoldedKeyDays(decoded.foldedKeyDays, foldedKeys.length);
    if (!foldedKeyDays) return null;
    const foldedDigests = parseFoldedDigests(decoded.foldedDigests);
    if (!foldedDigests) return null;
    const retiredFoldedDigests = parseFoldedDigests(
      decoded.retiredFoldedDigests === undefined ? undefined : [[0, decoded.retiredFoldedDigests]],
      MAX_RETIRED_FOLDED_DIGESTS,
    );
    if (!retiredFoldedDigests) return null;
    if (!Array.isArray(decoded.dimensions) || !Array.isArray(decoded.calls) || !Array.isArray(decoded.hourlyRollups)) {
      return null;
    }
    const dimensions: Dimensions[] = new Array(decoded.dimensions.length);
    for (let i = 0; i < decoded.dimensions.length; i++) {
      const d = parseDimensionsObject(decoded.dimensions[i]);
      if (!d) return null;
      dimensions[i] = d;
    }
    const calls: StoredCall[] = new Array(decoded.calls.length);
    for (let i = 0; i < decoded.calls.length; i++) {
      const tuple = decoded.calls[i];
      if (!Array.isArray(tuple) || tuple.length !== 11) return null;
      const [key, at, index, c, input, cacheWrite, cacheRead, output, reasoning, genMs, genOutput] = tuple;
      const dim = isNonNegInt(index) ? dimensions[index] : undefined;
      if (
        !dim ||
        typeof key !== "string" || key.length < 1 ||
        !isValidStamp(at) ||
        !isNonNegInt(c) ||
        !isNonNegInt(input) ||
        !isNonNegInt(cacheWrite) ||
        !isNonNegInt(cacheRead) ||
        !isNonNegInt(output) ||
        !isNonNegInt(reasoning) ||
        reasoning > output ||
        !isNonNegFinite(genMs) ||
        !isNonNegInt(genOutput)
      ) {
        return null;
      }
      calls[i] = { ...dim, key, at, calls: c, input, cacheWrite, cacheRead, output, reasoning, genMs, genOutput };
    }
    const hourlyRollups: HourlyRollup[] = new Array(decoded.hourlyRollups.length);
    for (let i = 0; i < decoded.hourlyRollups.length; i++) {
      const entry = decoded.hourlyRollups[i];
      if (!Array.isArray(entry) || (entry.length !== 4 && entry.length !== 5)) return null;
      const [index, utcHourEpoch, rawSummary, rawMinutes, rawBoundarySpeeds] = entry;
      const dim = isNonNegInt(index) ? dimensions[index] : undefined;
      if (!dim || !isValidStamp(utcHourEpoch) || utcHourEpoch % HOUR_MS !== 0) return null;
      const summary = unpackSummaryTuple(rawSummary, utcHourEpoch);
      if (!summary || !Array.isArray(rawMinutes) || rawMinutes.length < 1 || rawMinutes.length > 60) return null;
      const quarters = new Map<number, UsageSummary>();
      const legacySpeeds = new Map<number, Map<number, number>>();
      for (const rawMinute of rawMinutes) {
        const minute = unpackSummaryTuple(rawMinute, utcHourEpoch);
        if (!minute) return null;
        const quarter = quarterOf(minute.firstAt, utcHourEpoch);
        if (quarter !== quarterOf(minute.lastAt, utcHourEpoch)) return null;
        if (minute.fastest && isFaster(minute.fastest, summary.fastest)) summary.fastest = minute.fastest;
        if (minute.speedSamples.length) {
          let bins = legacySpeeds.get(quarter);
          if (!bins) legacySpeeds.set(quarter, bins = new Map());
          for (const [speed, weight] of minute.speedSamples) bins.set(speed, (bins.get(speed) ?? 0) + weight);
          minute.speedSamples = [];
        }
        const slice = quarters.get(quarter);
        if (slice) mergeSlice(slice, minute);
        else quarters.set(quarter, minute);
      }
      const boundarySpeeds: NonNullable<HourlyRollup["boundarySpeeds"]> = [];
      if (rawBoundarySpeeds !== undefined) {
        if (!Array.isArray(rawBoundarySpeeds) || rawBoundarySpeeds.length > 4 || legacySpeeds.size) return null;
        const seen = new Set<number>();
        for (const entry of rawBoundarySpeeds) {
          if (!Array.isArray(entry) || entry.length !== 2) return null;
          const [quarter, rawBins] = entry;
          if (!quarters.has(quarter) || seen.has(quarter)) return null;
          const bins = parseSpeedSamples(rawBins, 15 * MAX_SPEED_SAMPLES);
          if (!bins) return null;
          seen.add(quarter);
          boundarySpeeds.push([quarter, bins.sort((a, b) => a[0] - b[0])]);
        }
      } else if (legacySpeeds.size && quarters.size > 1) {
        for (const [quarter, bins] of legacySpeeds) {
          boundarySpeeds.push([quarter, [...bins].sort((a, b) => a[0] - b[0])]);
        }
      }
      hourlyRollups[i] = { ...dim, ...summary, utcHourEpoch, minutes: [...quarters.values()],
        ...(boundarySpeeds.length && { boundarySpeeds }) };
    }
    return {
      version: LEDGER_VERSION, calls, hourlyRollups, foldedKeys, foldedKeyDays, foldedDigests,
      retiredFoldedDigests: retiredFoldedDigests[0]?.[1] ?? [], ...common,
    };
  } catch {
    return null;
  }
}

export interface DirectoryPreviousSession {
  provider: string;
  sessionId: string;
  model?: string | null;
}

export interface DirectoryAgentEntry {
  agentId: string;
  sessionId: string | null;
  provider: string;
  model: string | null;
  title: string | null;
  workspaceId: string | null;
  projectName: string | null;
  projectPath: string | null;
  previousSessions?: readonly DirectoryPreviousSession[];
}

export interface LiveTimingEntry {
  source: TokenSource;
  sessionId?: string | null;
  agentId?: string | null;
  model: string | null;
  at: number;
  decodeMs: number;
  output: number;
}

type Coverage = TokenStatsSnapshot["coverage"];
type CoverageUpdate = Partial<Omit<Coverage, "roots" | "backfill">> & {
  roots?: readonly Coverage["roots"][number][];
  backfill?: Partial<Coverage["backfill"]>;
};

interface SnapshotOptions {
  range: TokenStatsRange;
  utcOffsetMinutes: number;
  timeZone?: string | null;
  now?: number;
}

interface RowAccumulator {
  row: TokenRow;
  sessionKeys: Set<string>;
}

function clip(value: string | null | undefined, max: number): string | null {
  return value?.slice(0, max) || null;
}

function integer(value: number): number {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function validTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_AT;
}

function resolveProjectName(cwd: string | null): string {
  if (!cwd) return UNKNOWN_PROJECT;
  const cached = PROJECT_NAME_CACHE.get(cwd);
  if (cached !== undefined) return cached;
  const resolved = clip(basename(cwd.replace(/\\/g, "/")), 240) ?? UNKNOWN_PROJECT;
  if (PROJECT_NAME_CACHE.size >= MAX_LOCAL_CACHE) PROJECT_NAME_CACHE.clear();
  PROJECT_NAME_CACHE.set(cwd, resolved);
  return resolved;
}

function usage(call: ParsedTokenCall): StoredCall {
  const output = integer(call.output);
  const start = WHOLE_TURN_HISTORY_SOURCES[call.source]
    ? null
    : validStart(call.start, call.at);
  return {
    key: call.key,
    at: call.at,
    source: call.source,
    sessionId: call.sessionId,
    parentSessionId: call.parentSessionId,
    model: clip(call.model, 240),
    project: resolveProjectName(call.cwd),
    subagent: !!(call.parentSessionId || call.isSubagent),
    calls: 1,
    input: integer(call.input),
    cacheWrite: integer(call.cacheWrite),
    cacheRead: integer(call.cacheRead),
    output,
    reasoning: Math.min(integer(call.reasoning), output),
    genMs: start === null ? 0 : call.at - start,
    genOutput: start === null ? 0 : output,
  };
}

function countsOf(counts: TokenCounts): TokenCounts {
  const { calls, input, cacheWrite, cacheRead, output, reasoning, genMs, genOutput } = counts;
  return { calls, input, cacheWrite, cacheRead, output, reasoning, genMs, genOutput };
}

function subtractCounts(target: TokenCounts, counts: TokenCounts): void {
  target.calls -= counts.calls;
  target.input -= counts.input;
  target.cacheWrite -= counts.cacheWrite;
  target.cacheRead -= counts.cacheRead;
  target.output -= counts.output;
  target.reasoning -= counts.reasoning;
  target.genMs -= counts.genMs;
  target.genOutput -= counts.genOutput;
}

function limitGeneration(counts: TokenCounts): void {
  if (counts.genOutput <= counts.output) return;
  counts.genMs *= counts.output / counts.genOutput;
  counts.genOutput = counts.output;
}

function freezeSnapshot<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) freezeSnapshot(value[i]);
    } else {
      const record = value as Record<string, unknown>;
      for (const key in record) freezeSnapshot(record[key]);
    }
    Object.freeze(value);
  }
  return value;
}

function sameStoredCall(left: StoredCall | undefined, right: StoredCall): boolean {
  return (
    left !== undefined &&
    left.key === right.key &&
    left.at === right.at &&
    left.source === right.source &&
    left.sessionId === right.sessionId &&
    left.parentSessionId === right.parentSessionId &&
    left.model === right.model &&
    left.project === right.project &&
    left.subagent === right.subagent &&
    left.calls === right.calls &&
    left.input === right.input &&
    left.cacheWrite === right.cacheWrite &&
    left.cacheRead === right.cacheRead &&
    left.output === right.output &&
    left.reasoning === right.reasoning &&
    left.genMs === right.genMs &&
    left.genOutput === right.genOutput
  );
}

function sameArchivedCall(left: ArchivedCall | undefined, right: ArchivedCall): boolean {
  return (
    left !== undefined &&
    left.key === right.key &&
    left.at === right.at &&
    left.calls === right.calls &&
    left.input === right.input &&
    left.cacheWrite === right.cacheWrite &&
    left.cacheRead === right.cacheRead &&
    left.output === right.output &&
    left.reasoning === right.reasoning &&
    left.genMs === right.genMs &&
    left.genOutput === right.genOutput
  );
}

function sameTiming(left: StoredTiming | undefined, right: StoredTiming): boolean {
  return (
    left !== undefined &&
    left.source === right.source &&
    left.sessionId === right.sessionId &&
    left.agentId === right.agentId &&
    left.model === right.model &&
    left.at === right.at &&
    left.decodeMs === right.decodeMs &&
    left.output === right.output
  );
}

function minAt(a: number | null, b: number): number {
  return a === null ? b : Math.min(a, b);
}

function maxAt(a: number | null, b: number): number {
  return a === null ? b : Math.max(a, b);
}

function utcDay(at: number): string {
  const day = Math.floor(at / DAY_MS);
  const cached = UTC_DAY_CACHE.get(day);
  if (cached !== undefined) return cached;
  const formatted = new Date(day * DAY_MS).toISOString().slice(0, 10);
  if (UTC_DAY_CACHE.size >= MAX_LOCAL_CACHE) UTC_DAY_CACHE.clear();
  UTC_DAY_CACHE.set(day, formatted);
  return formatted;
}

function localClock(zone: string | null | undefined, offset: number) {
  if (zone && zone.length <= 100) {
    try {
      const format = new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", timeZoneName: "longOffset" });
      const offsetAt = (at: number) => {
        const parts = /GMT([+-])(\d\d):(\d\d)(?::(\d\d))?$/.exec(format.format(at));
        return parts ? (parts[1] === "-" ? -1 : 1) *
          (+parts[2]! * HOUR_MS + +parts[3]! * MINUTE_MS + +(parts[4] ?? 0) * 1_000) : 0;
      };
      const offsets = new Map<number, number | null>();
      let lastDay = Number.NaN;
      let lastShift: number | null = null;
      return {
        timeZone: zone,
        hour: (at: number) => {
          const day = Math.floor(at / DAY_MS);
          let shift: number | null | undefined;
          if (day === lastDay) {
            shift = lastShift;
          } else {
            shift = offsets.get(day);
            if (shift === undefined) {
              const start = day * DAY_MS;
              const first = offsetAt(start);
              shift = first === offsetAt(start + DAY_MS - 1) ? first : null;
              if (offsets.size >= 256) offsets.clear();
              offsets.set(day, shift);
            }
            lastDay = day;
            lastShift = shift;
          }
          return Math.floor((at + (shift ?? offsetAt(at))) / HOUR_MS);
        },
      };
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  const shiftMs = offset * MINUTE_MS;
  return { timeZone: null, hour: (at: number) => Math.floor((at + shiftMs) / HOUR_MS) };
}

function sessionKey(source: string, sessionId: string): string {
  return source + ":" + sessionId;
}

function timingKey(entry: StoredTiming): string {
  return `${entry.source}|${entry.at}|${lenField(entry.agentId)}|${entry.agentId ? "-" : lenField(entry.sessionId)}`;
}

function addRow(
  rows: Map<string, RowAccumulator>,
  key: string,
  label: string,
  vendor: string | null,
  counts: Partial<TokenCounts>,
  at: number,
  session: string | null,
): void {
  let acc = rows.get(key);
  if (!acc) {
    acc = {
      row: { ...emptyTokenCounts(), key, label, vendor, sessions: 0, lastAt: null },
      sessionKeys: new Set(),
    };
    rows.set(key, acc);
  }
  if (session) acc.sessionKeys.add(session);
  acc.row.lastAt = maxAt(acc.row.lastAt, at);
  addTokenCounts(acc.row, counts);
}

function rankedRows(
  rows: Map<string, RowAccumulator>,
  limit: number,
  keepUnmatched = false,
): TokenRow[] {
  const unmatched = keepUnmatched ? rows.get(TOKEN_UNMATCHED) : undefined;
  const ordered = [...rows.values()]
    .filter((acc) => acc !== unmatched)
    .sort((a, b) => tokenTotal(b.row) - tokenTotal(a.row) || a.row.key.localeCompare(b.row.key));
  const result = ordered.slice(0, limit).map(({ row, sessionKeys }) => ({
    ...row,
    sessions: sessionKeys.size,
  }));
  if (ordered.length > limit) {
    const other: TokenRow = {
      ...emptyTokenCounts(), key: TOKEN_OTHER, label: "其他", vendor: null, sessions: 0, lastAt: null,
    };
    const sessions = new Set<string>();
    for (const acc of ordered.slice(limit)) {
      addTokenCounts(other, acc.row);
      other.lastAt = maxAt(other.lastAt, acc.row.lastAt!);
      for (const key of acc.sessionKeys) sessions.add(key);
    }
    result.push({ ...other, sessions: sessions.size });
  }
  if (unmatched) result.push({ ...unmatched.row, sessions: unmatched.sessionKeys.size });
  return result;
}

function isPlausibleLiveTiming(timing: StoredTiming): boolean {
  return timing.decodeMs >= MIN_MEASURABLE_WINDOW_MS
    && (timing.output * 1_000) / timing.decodeMs <= MAX_PLAUSIBLE_TIMING_TPS;
}

function speedOf(genMs: number, output: number, at: number): UsageSummary["fastest"] {
  if (genMs < 1_000 || output < 100) return null;
  const tps = (output * 1_000) / genMs;
  return tps <= MAX_PLAUSIBLE_TIMING_TPS ? { tps, output, at } : null;
}

function isFaster(sample: NonNullable<UsageSummary["fastest"]>, best: UsageSummary["fastest"]): boolean {
  return !best || sample.tps > best.tps || (sample.tps === best.tps && sample.at < best.at);
}

function hourlyKey(at: number, entry: Dimensions): string {
  return `${at}|${dimensionKey(entry)}`;
}

function summarize(call: Pick<StoredCall, "at">): UsageSummary {
  return {
    ...emptyTokenCounts(),
    firstAt: call.at, lastAt: call.at,
    maxOutput: 0, maxOutputAt: call.at,
    fastest: null, speedSamples: [],
  };
}

function addSpeed(samples: WeightedSpeed[], speed: number, limit = MAX_SPEED_SAMPLES): void {
  let lo = 0;
  let hi = samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid]![0] < speed) lo = mid + 1;
    else hi = mid;
  }
  const bin = samples[lo];
  if (bin && bin[0] === speed) {
    bin[1]++;
    return;
  }
  if (lo === samples.length) samples.push([speed, 1]);
  else samples.splice(lo, 0, [speed, 1]);
  if (samples.length <= limit) return;

  let closest = 0;
  let error = Infinity;
  for (let i = 1; i < samples.length; i++) {
    const [left, leftCount] = samples[i - 1]!;
    const [right, rightCount] = samples[i]!;
    const cost = (right - left) ** 2 * leftCount * rightCount / (leftCount + rightCount);
    if (cost >= error) continue;
    closest = i - 1;
    error = cost;
  }
  const [left, leftCount] = samples[closest]!;
  const [right, rightCount] = samples[closest + 1]!;
  const count = leftCount + rightCount;
  samples.splice(closest, 2, [left + (right - left) * rightCount / count, count]);
}

function accumulate(summary: UsageSummary, call: StoredCall, speed: UsageSummary["fastest"], sample = true): void {
  addTokenCounts(summary, call);
  summary.firstAt = Math.min(summary.firstAt, call.at);
  summary.lastAt = Math.max(summary.lastAt, call.at);
  if (call.output > summary.maxOutput || (call.output === summary.maxOutput && call.at < summary.maxOutputAt)) {
    summary.maxOutput = call.output;
    summary.maxOutputAt = call.at;
  }
  if (speed) {
    if (isFaster(speed, summary.fastest)) summary.fastest = speed;
    if (sample) addSpeed(summary.speedSamples, speed.tps);
  }
}

function speedQuantiles(samples: WeightedSpeed[]): TokenStatsSnapshot["speed"] {
  const count = samples.reduce((total, [, weight]) => total + weight, 0);
  if (!count) return { p50: null, p90: null };

  const median = (count - 1) * 0.5;
  const tail = (count - 1) * 0.9;
  const ranks = [...new Set([Math.floor(median), Math.ceil(median), Math.floor(tail), Math.ceil(tail)])]
    .sort((a, b) => a - b);
  const values: number[] = [];
  const pending = [{ start: 0, end: samples.length - 1, skipped: 0, first: 0, limit: ranks.length }];
  while (pending.length) {
    const { start, end, skipped, first, limit } = pending.pop()!;
    const pivot = samples[(start + end) >>> 1]![0];
    let left = start, index = start, right = end;
    let lowerWeight = 0, equalWeight = 0;
    while (index <= right) {
      const sample = samples[index]!;
      if (sample[0] < pivot) {
        lowerWeight += sample[1];
        samples[index++] = samples[left]!;
        samples[left++] = sample;
      } else if (sample[0] > pivot) {
        samples[index] = samples[right]!;
        samples[right--] = sample;
      } else {
        equalWeight += sample[1];
        index++;
      }
    }
    const lowerEnd = skipped + lowerWeight;
    const equalEnd = lowerEnd + equalWeight;
    let rank = first;
    while (rank < limit && ranks[rank]! < lowerEnd) rank++;
    if (first < rank) pending.push({ start, end: left - 1, skipped, first, limit: rank });
    while (rank < limit && ranks[rank]! < equalEnd) values[rank++] = pivot;
    if (rank < limit) pending.push({ start: right + 1, end, skipped: equalEnd, first: rank, limit });
  }
  const percentile = (at: number) => {
    const lower = values[ranks.indexOf(Math.floor(at))]!;
    const upper = values[ranks.indexOf(Math.ceil(at))]!;
    return lower + (upper - lower) * (at % 1);
  };
  return { p50: percentile(median), p90: percentile(tail) };
}

function quarterOf(at: number, hour: number): number {
  return Math.floor((at - hour) / QUARTER_MS);
}

function mergeSlice(target: UsageSummary, source: UsageSummary): void {
  addTokenCounts(target, source);
  target.firstAt = Math.min(target.firstAt, source.firstAt);
  target.lastAt = Math.max(target.lastAt, source.lastAt);
  if (source.maxOutput > target.maxOutput ||
      (source.maxOutput === target.maxOutput && source.maxOutputAt < target.maxOutputAt)) {
    target.maxOutput = source.maxOutput;
    target.maxOutputAt = source.maxOutputAt;
  }
  if (source.fastest && isFaster(source.fastest, target.fastest)) target.fastest = source.fastest;
}

function recordBoundarySpeed(bucket: HourlyRollup, at: number, speed: number): void {
  const quarter = quarterOf(at, bucket.utcHourEpoch);
  if (!bucket.boundarySpeeds) {
    if (!bucket.fastest) return;
    const previous = quarterOf(bucket.fastest.at, bucket.utcHourEpoch);
    if (quarter === previous) return;
    bucket.boundarySpeeds = [[previous, bucket.speedSamples.map(([s, weight]) => [s, weight])]];
  }
  let bins = bucket.boundarySpeeds.find(([part]) => part === quarter)?.[1];
  if (!bins) bucket.boundarySpeeds.push([quarter, bins = []]);
  addSpeed(bins, speed);
}

function addToRollups(rollups: Map<string, IndexedRollup>, call: StoredCall, hot = false): void {
  const utcHourEpoch = Math.floor(call.at / HOUR_MS) * HOUR_MS;
  const key = hourlyKey(utcHourEpoch, call);
  let bucket = rollups.get(key);
  if (!bucket) {
    const { source, sessionId, parentSessionId, model, project, subagent } = call;
    bucket = {
      ...summarize(call), utcHourEpoch, source, sessionId, parentSessionId, model, project, subagent, minutes: [],
    };
    if (hot) bucket.instants = new Map();
    rollups.set(key, bucket);
  }
  const width = hot ? MINUTE_MS : QUARTER_MS;
  const minute = Math.floor(call.at / width);
  let slice = bucket.minutes.findLast((entry) => Math.floor(entry.firstAt / width) === minute);
  if (!slice) bucket.minutes.push(slice = summarize(call));
  const speed = speedOf(call.genMs, call.genOutput, call.at);
  accumulate(slice, call, speed, hot);
  if (!hot && speed) recordBoundarySpeed(bucket, call.at, speed.tps);
  accumulate(bucket, call, speed);
  if (bucket.instants) {
    let byTime = bucket.instants.get(minute);
    if (!byTime) bucket.instants.set(minute, byTime = new Map());
    let instant = byTime.get(call.at);
    if (!instant) byTime.set(call.at, instant = summarize(call));
    accumulate(instant, call, speed);
  }
}

function retentionCutoff(now: number): number {
  return (Math.floor(now / DAY_MS) - 181) * DAY_MS;
}

export class TokenStatsStore {
  private readonly maxFoldedKeys: number;
  private readonly maxFoldedDigests: number;
  private calls = new Map<string, StoredCall>();
  private hotHours = new Map<number, HotHour>();
  private dirtyHours = new Set<HotHour>();
  private hourlyRollups = new Map<string, HourlyRollup>();
  private foldedKeys = new Map<string, number>();
  private foldedDigestsByDay = new Map<number, Set<bigint>>();
  private foldedDigestSet = new Set<bigint>();
  private retiredFoldedDigests = new Set<bigint>();
  private timings = new Map<string, StoredTiming>();
  private archivedCalls = new Map<string, ArchivedCall>();
  private archive: Archive = { counts: emptyTokenCounts(), earliestAt: null, latestAt: null };
  private archiveBaseline = emptyTokenCounts();
  private receiptBounds: { earliestAt: number | null; latestAt: number | null } | undefined;
  private dataVersion = 0;
  private dirVersion = 0;
  private clockKey = "";
  private clock = localClock(null, 0);
  private snapshots = new Map<string, { now: number; until: number; snapshot: TokenStatsSnapshot }>();
  private cutoff = -Infinity;
  private hotCutoff = -Infinity;
  private newestSnapshot = -Infinity;
  private agents = new Map<string, DirectoryAgentEntry>();
  private sessions = new Map<string, DirectoryAgentEntry | null>();
  private providerSessions = new Map<string, DirectoryAgentEntry>();
  private externalParentLinks = new Map<string, string>();
  private coverage: Coverage = {
    earliestAt: null,
    latestAt: null,
    backfill: { status: "scanning", files: 0, filesDone: 0, bytes: 0, bytesDone: 0 },
    roots: [],
  };
  private ingesterState: unknown;
  private pendingRebuild = false;
  private pendingSave = Promise.resolve();

  constructor(options: TokenStatsStoreOptions = {}) {
    this.maxFoldedKeys =
      typeof options.maxFoldedKeys === "number" && Number.isSafeInteger(options.maxFoldedKeys) && options.maxFoldedKeys >= 0
        ? Math.min(options.maxFoldedKeys, MAX_FOLDED_KEYS)
        : MAX_FOLDED_KEYS;
    this.maxFoldedDigests =
      typeof options.maxFoldedDigests === "number" && Number.isSafeInteger(options.maxFoldedDigests) && options.maxFoldedDigests >= 0
        ? Math.min(options.maxFoldedDigests, MAX_FOLDED_DIGESTS)
        : MAX_FOLDED_DIGESTS;
  }

  consumePendingRebuild(): boolean {
    const needed = this.pendingRebuild;
    this.pendingRebuild = false;
    return needed;
  }

  ingestCalls(calls: readonly ParsedTokenCall[], now = Date.now()): boolean {
    let changed = this.prune(now);
    const incoming = new Map<string, StoredCall>();
    for (const call of calls) {
      if (!call.key || !validTimestamp(call.at) || !TOKEN_SOURCE_SET.has(call.source)) continue;
      if (!call.sessionId || call.sessionId.length > 256 || (call.parentSessionId?.length ?? 0) > 256) continue;
      if (!this.hasFoldedKey(call.key)) incoming.set(call.key, usage(call));
    }
    for (const entry of incoming.values()) {
      const existing = this.calls.get(entry.key);
      const archived = this.archivedCalls.get(entry.key);
      if (entry.at < this.cutoff) {
        const receipt = { ...countsOf(entry), key: entry.key, at: entry.at };
        if (sameArchivedCall(archived, receipt)) continue;
        if (existing) this.removeHotCall(existing);
        this.rememberArchived(receipt);
      } else {
        if (sameStoredCall(existing, entry)) continue;
        if (archived) this.forgetArchived(archived);
        if (existing) this.removeHotCall(existing);
        if (entry.at < this.hotCutoff) this.fold(entry);
        else this.addHotCall(entry);
      }
      changed = true;
    }
    this.refreshHotRollups();
    if (changed) this.markDataChanged();
    return changed;
  }

  recordLiveTiming(entry: LiveTimingEntry, now = Date.now()): boolean {
    if (!WHOLE_TURN_HISTORY_SOURCES[entry.source]) return false;
    const parsed = timingSchema.safeParse({
      ...entry,
      agentId: clip(entry.agentId, 256),
      sessionId: clip(entry.sessionId, 256),
      model: clip(entry.model, 240),
    });
    if (!parsed.success || !isPlausibleLiveTiming(parsed.data)) return false;
    const timing = parsed.data;
    const changed = this.prune(now);
    if (timing.at < this.cutoff) return changed;
    const key = timingKey(timing);
    if (sameTiming(this.timings.get(key), timing)) return changed;
    this.timings.set(key, timing);
    if (this.timings.size > MAX_TIMINGS) {
      let oldestKey = key;
      let oldestAt = timing.at;
      for (const [candidate, value] of this.timings) {
        if (value.at >= oldestAt) continue;
        oldestKey = candidate;
        oldestAt = value.at;
      }
      this.timings.delete(oldestKey);
    }
    this.dataVersion++;
    return true;
  }

  updateDirectory(entries: readonly DirectoryAgentEntry[]): void {
    this.dirVersion++;
    this.agents.clear();
    this.sessions.clear();
    this.providerSessions.clear();
    const bindSession = (provider: string, sid: string, record: DirectoryAgentEntry, overwrite: boolean) => {
      const pKey = sessionKey(provider, sid);
      if (overwrite || !this.providerSessions.has(pKey)) {
        this.providerSessions.set(pKey, record);
      }
      const existing = this.sessions.get(sid);
      if (existing === undefined) {
        this.sessions.set(sid, record);
      } else if (existing && existing.agentId !== record.agentId) {
        this.sessions.set(sid, null);
      }
    };
    const previousBindings: Array<{ provider: string; sessionId: string; record: DirectoryAgentEntry }> = [];
    for (const entry of entries) {
      if (!entry.agentId || !entry.provider) continue;
      const agent = { ...entry };
      this.agents.set(agent.agentId, agent);
      if (agent.sessionId) {
        bindSession(agent.provider, agent.sessionId, agent, true);
      }
      if (entry.previousSessions?.length) {
        for (const prev of entry.previousSessions) {
          if (!prev.sessionId || !prev.provider) continue;
          previousBindings.push({
            provider: prev.provider,
            sessionId: prev.sessionId,
            record: {
              ...agent,
              provider: prev.provider,
              sessionId: prev.sessionId,
              model: prev.model ?? agent.model,
            },
          });
        }
      }
    }
    for (const binding of previousBindings) {
      bindSession(binding.provider, binding.sessionId, binding.record, false);
    }
  }

  updateParentLinks(
    links: ReadonlyArray<{ source: TokenSource; sessionId: string; parentSessionId: string }>,
  ): boolean {
    const next = new Map<string, string>();
    for (const link of links) {
      if (!TOKEN_SOURCE_SET.has(link.source)) continue;
      const sid = clip(link.sessionId, 256);
      const pid = clip(link.parentSessionId, 256);
      if (!sid || !pid || sid === pid) continue;
      next.set(sessionKey(link.source, sid), pid);
    }
    if (next.size === this.externalParentLinks.size) {
      let same = true;
      for (const [k, v] of next) {
        if (this.externalParentLinks.get(k) !== v) {
          same = false;
          break;
        }
      }
      if (same) return false;
    }
    this.externalParentLinks = next;
    this.dirVersion++;
    return true;
  }

  setCoverage(update: CoverageUpdate): void {
    this.coverage = coverageSchema.parse({
      ...this.coverage,
      ...update,
      backfill: { ...this.coverage.backfill, ...update.backfill },
      roots: update.roots
        ? update.roots.slice(0, 32).map((root) => ({
          ...root, path: root.path.slice(0, 1024), error: clip(root.error, 240),
        }))
        : this.coverage.roots,
    });
    this.dataVersion++;
  }

  buildSnapshot({ range, utcOffsetMinutes, timeZone, now = Date.now() }: SnapshotOptions): TokenStatsSnapshot {
    this.newestSnapshot = Math.max(this.newestSnapshot, now);
    const cutoff = retentionCutoff(now);
    const offset = Math.max(-840, Math.min(840, Math.trunc(utcOffsetMinutes) || 0));
    const clockKey = JSON.stringify([timeZone ?? null, offset]);
    if (clockKey !== this.clockKey) {
      this.clockKey = clockKey;
      this.clock = localClock(timeZone, offset);
    }
    const clock = this.clock;
    const today = Math.floor(clock.hour(now) / 24);
    const to = utcDay(today * DAY_MS);
    const minute = Math.floor(now / MINUTE_MS);
    const key = JSON.stringify([this.dataVersion, this.dirVersion, range, offset, timeZone ?? null, to, minute]);
    const cached = this.snapshots.get(key);
    if (cached && now >= cached.now && now < cached.until) {
      this.snapshots.delete(key);
      this.snapshots.set(key, cached);
      return { ...cached.snapshot, generatedAt: now };
    }
    let until = (minute + 1) * MINUTE_MS;
    const length = RANGE_DAYS[range];
    const firstDay = today - length + 1;
    const from = utcDay(firstDay * DAY_MS);
    const previousFirstDay = firstDay - length;
    const daily = Array.from({ length }, (_, index): TokenDay => ({
      day: utcDay((firstDay + index) * DAY_MS),
      ...emptyTokenCounts(),
    }));
    const hours = Array<number>(24).fill(0);
    const totals = emptyTokenCounts();
    const previous = emptyTokenCounts();
    const allTime = countsOf(this.archive.counts);
    const receiptBounds = this.receiptBounds ?? this.archive;
    const futureReceipts = receiptBounds.latestAt !== null && receiptBounds.latestAt > now;
    const asOfBounds = futureReceipts ? this.getReceiptBounds(now, allTime) : receiptBounds;
    if (futureReceipts) until = now;
    const models = new Map<string, RowAccumulator>();
    const sources = new Map<string, RowAccumulator>();
    const providers = new Map<string, RowAccumulator>();
    const projects = new Map<string, RowAccumulator>();
    const sessions = new Map<string, TokenSession>();
    const records: TokenStatsSnapshot["records"] = { peakDay: null, fastest: null, biggest: null };
    const speeds: WeightedSpeed[] = [];
    let { earliestAt, latestAt } = asOfBounds;
    let matchedTokens = 0;

    const project = (
      entry: {
        at: number;
        source: TokenSource;
        sessionId: string;
        session: string;
        model: string | null;
        project: string;
        agent: DirectoryAgentEntry | undefined;
        subagent: boolean;
      },
      summary: UsageSummary,
      counts: TokenCounts,
      localHour: number,
    ) => {
      const { at, source, sessionId, session, model, agent } = entry;
      const day = Math.floor(localHour / 24);
      if (day < previousFirstDay) return;
      if (day < firstDay) {
        addTokenCounts(previous, counts);
        return;
      }
      const dailyRow = daily[day - firstDay];
      if (!dailyRow) return;

      addTokenCounts(totals, counts);
      addTokenCounts(dailyRow, counts);
      const total = tokenTotal(counts);
      hours[localHour - day * 24]! += total;
      if (agent) matchedTokens += total;
      const provider = clip(agent?.provider, 240) ?? TOKEN_UNMATCHED;
      const projectName = clip(agent?.projectName, 240) ?? entry.project;
      const modelLabel = model ?? UNKNOWN_MODEL;
      addRow(models, modelLabel, modelLabel, models.has(modelLabel) ? null : inferModelVendor(model, source), counts, at, session);
      addRow(sources, source, TOKEN_SOURCE_LABELS[source], null, counts, at, session);
      addRow(providers, provider, provider === TOKEN_UNMATCHED ? "未匹配 Paseo" : provider, null, counts, at, session);
      addRow(projects, projectName, projectName, null, counts, at, session);

      if (counts.calls > 0) {
        let row = sessions.get(session);
        if (!row) {
          row = {
            ...emptyTokenCounts(), sessionId, source, model, project: projectName,
            agentId: clip(agent?.agentId, 256), title: clip(agent?.title, 240),
            firstAt: summary.firstAt, lastAt: at, subagentCalls: 0,
          };
          sessions.set(session, row);
        }
        addTokenCounts(row, counts);
        row.firstAt = Math.min(row.firstAt, summary.firstAt);
        if (at >= row.lastAt) {
          row.lastAt = at;
          row.model = model ?? row.model;
          row.project = projectName;
        }
        if (entry.subagent) row.subagentCalls += counts.calls;
      }

      for (const bin of summary.speedSamples) speeds.push(bin);
      recordSpeed(summary.fastest, model);
      const { maxOutput: output, maxOutputAt: outputAt } = summary;
      if (output && (!records.biggest || output > records.biggest.output
        || (output === records.biggest.output && outputAt < records.biggest.at))) {
        records.biggest = { output, model, at: outputAt };
      }
    };

    const recordSpeed = (fastest: UsageSummary["fastest"], model: string | null) => {
      if (fastest && isFaster(fastest, records.fastest)) records.fastest = { ...fastest, model };
    };
    const live = new Map<string, StoredTiming[]>();
    for (const timing of this.timings.values()) {
      if (timing.at < cutoff || !isPlausibleLiveTiming(timing)) continue;
      if (timing.at > now) {
        until = Math.min(until, timing.at);
        continue;
      }
      const agent = (timing.agentId && this.agents.get(timing.agentId))
        || (timing.sessionId && this.findAgent(timing.source, timing.sessionId)) || undefined;
      const sessionId = timing.sessionId ?? clip(agent?.sessionId, 256);
      if (sessionId) {
        const key = sessionKey(timing.source, sessionId);
        let entries = live.get(key);
        if (!entries) live.set(key, entries = []);
        entries.push(timing);
      }
      if (clock.hour(timing.at) < firstDay * 24) continue;
      const speed = speedOf(timing.decodeMs, timing.output, timing.at);
      if (speed) {
        speeds.push([speed.tps, 1]);
        recordSpeed(speed, timing.model ?? clip(agent?.model, 240));
      }
    }

    type ProjectionEntry = Parameters<typeof project>[0];
    type Slice = { entry: ProjectionEntry; summary: UsageSummary; slot: number; counts: TokenCounts };
    const matched = new Map<string, Slice[]>();
    const addUsage = (entry: ProjectionEntry, summary: UsageSummary, slot: Slice["slot"]) => {
      earliestAt = minAt(earliestAt, summary.firstAt);
      latestAt = maxAt(latestAt, summary.lastAt);
      const counts = summary.genOutput <= summary.output ? summary : countsOf(summary);
      if (counts !== summary) limitGeneration(counts);
      if (counts.calls > 0 && counts.output > counts.genOutput && live.has(entry.session)) {
        let slices = matched.get(entry.session);
        if (!slices) matched.set(entry.session, slices = []);
        slices.push({ entry, summary, slot, counts: countsOf(counts) });
        return;
      }
      addTokenCounts(allTime, counts);
      project(entry, summary, counts, slot);
    };
    const parentLinks = new Map<string, string>(this.externalParentLinks);
    const collectParent = (bucket: IndexedRollup) => {
      if (bucket.parentSessionId && bucket.parentSessionId !== bucket.sessionId) {
        parentLinks.set(sessionKey(bucket.source, bucket.sessionId), bucket.parentSessionId);
      }
    };
    for (const bucket of this.hourlyRollups.values()) collectParent(bucket);
    for (const hour of this.hotHours.values()) {
      for (const bucket of hour.rollups.values()) collectParent(bucket);
    }
    const hasParentLinks = parentLinks.size > 0;
    const hasAgents = this.agents.size > 0;
    const hasLive = live.size > 0;
    const previousFirstHour = previousFirstDay * 24;
    const rootSessionCache = hasParentLinks ? new Map<string, string>() : null;
    const resolveRootSession = (source: TokenSource, startId: string): string => {
      if (!rootSessionCache) return startId;
      const cacheKey = sessionKey(source, startId);
      const cached = rootSessionCache.get(cacheKey);
      if (cached !== undefined) return cached;
      let current = startId;
      for (let hop = 0; hop < 8; hop++) {
        const next = parentLinks.get(sessionKey(source, current));
        if (!next || next === current) break;
        current = next;
      }
      rootSessionCache.set(cacheKey, current);
      return current;
    };

    const projectBucket = (bucket: IndexedRollup) => {
      const { instants } = bucket;
      if (bucket.firstAt > now) {
        until = Math.min(until, bucket.firstAt);
        return;
      }
      const last = clock.hour(bucket.lastAt);
      if (bucket.lastAt <= now && last < previousFirstHour && !hasLive) {
        earliestAt = minAt(earliestAt, bucket.firstAt);
        latestAt = maxAt(latestAt, bucket.lastAt);
        if (bucket.genOutput <= bucket.output) {
          addTokenCounts(allTime, bucket);
        } else {
          const limited = countsOf(bucket);
          limitGeneration(limited);
          addTokenCounts(allTime, limited);
        }
        return;
      }
      const directParent = bucket.parentSessionId ?? parentLinks.get(sessionKey(bucket.source, bucket.sessionId)) ?? null;
      const sessionId = resolveRootSession(bucket.source, directParent ?? bucket.sessionId);
      const session = sessionKey(bucket.source, sessionId);
      const agent = hasAgents
        ? (this.providerSessions.get(session) ?? this.sessions.get(sessionId) ?? undefined)
        : undefined;
      const entry = {
        at: bucket.lastAt, source: bucket.source, sessionId, session, agent, project: bucket.project,
        subagent: bucket.subagent || directParent !== null || sessionId !== bucket.sessionId,
        model: bucket.model ?? clip(agent?.model, 240),
      };
      if (bucket.lastAt <= now && (bucket.lastAt < (previousFirstDay - 1) * DAY_MS || clock.hour(bucket.firstAt) === last)) {
        addUsage(entry, bucket, last);
        return;
      }
      for (const summary of bucket.minutes) {
        const hour = clock.hour(summary.lastAt);
        if (summary.lastAt <= now && (!instants || clock.hour(summary.firstAt) === hour)) {
          const bins = instants ? undefined : bucket.boundarySpeeds
            ? bucket.boundarySpeeds.find(([quarter]) => quarter === quarterOf(summary.firstAt, bucket.utcHourEpoch))?.[1]
            : summary.fastest ? bucket.speedSamples : undefined;
          addUsage({ ...entry, at: summary.lastAt }, bins ? { ...summary, speedSamples: bins } : summary, hour);
        } else if (summary.firstAt > now || !instants) {
          until = Math.min(until, instants ? summary.firstAt : summary.lastAt);
        } else {
          for (const instant of instants.get(Math.floor(summary.firstAt / MINUTE_MS))!.values()) {
            if (instant.lastAt > now) until = Math.min(until, instant.lastAt);
            else addUsage({ ...entry, at: instant.lastAt }, instant, clock.hour(instant.lastAt));
          }
        }
      }
    };
    for (const bucket of this.hourlyRollups.values()) projectBucket(bucket);
    for (const hour of this.hotHours.values()) {
      for (const bucket of hour.rollups.values()) projectBucket(bucket);
    }

    for (const [key, slices] of matched) {
      for (const timing of live.get(key)!.sort((a, b) => a.at - b.at)) {
        let best: Slice | undefined;
        let distance = Infinity;
        for (const slice of slices) {
          if (slice.counts.genOutput >= slice.counts.output) continue;
          const delta = Math.max(slice.summary.firstAt - timing.at, timing.at - slice.summary.lastAt, 0);
          if (delta >= distance) continue;
          best = slice;
          distance = delta;
        }
        if (!best) continue;
        const output = Math.min(timing.output, best.counts.output - best.counts.genOutput);
        best.counts.genOutput += output;
        best.counts.genMs += timing.decodeMs * (output / timing.output);
      }
      for (const { entry, counts, slot, summary } of slices) {
        addTokenCounts(allTime, counts);
        project(entry, summary, counts, slot);
      }
    }
    limitGeneration(allTime);

    for (const day of daily) {
      const total = tokenTotal(day);
      if (total > 0 && (!records.peakDay || total > records.peakDay.total)) {
        records.peakDay = { day: day.day, total };
      }
    }
    const total = tokenTotal(totals);
    const knownEarliest = this.coverage.earliestAt;
    const knownLatest = this.coverage.latestAt;
    const snapshot: TokenStatsSnapshot = {
      generatedAt: now,
      range,
      utcOffsetMinutes: offset,
      timeZone: clock.timeZone,
      from,
      to,
      totals,
      previous,
      allTime,
      daily,
      hours,
      models: rankedRows(models, 24),
      sources: rankedRows(sources, TOKEN_SOURCES.length),
      providers: rankedRows(providers, 24, true),
      projects: rankedRows(projects, 24),
      sessions: [...sessions.values()].sort((a, b) => (
        tokenTotal(b) - tokenTotal(a) || b.lastAt - a.lastAt || a.sessionId.localeCompare(b.sessionId)
      )).slice(0, 20),
      records,
      speed: speedQuantiles(speeds),
      paseoShare: total > 0 ? matchedTokens / total : null,
      coverage: {
        ...this.coverage,
        earliestAt: knownEarliest === null ? earliestAt : minAt(earliestAt, knownEarliest),
        latestAt: knownLatest === null ? latestAt : maxAt(latestAt, knownLatest),
      },
    };
    this.snapshots.delete(key);
    this.snapshots.set(key, { now, until, snapshot: freezeSnapshot(snapshot) });
    if (this.snapshots.size > MAX_SNAPSHOTS) this.snapshots.delete(this.snapshots.keys().next().value!);
    return { ...snapshot };
  }

  serialize(ingesterState = this.ingesterState): PersistedLedger {
    this.prune(this.newestSnapshot);
    const calls: StoredCall[] = [];
    for (const call of this.calls.values()) calls.push({ ...call });
    const hourlyRollups: HourlyRollup[] = [];
    for (const bucket of this.hourlyRollups.values()) hourlyRollups.push(cloneRollup(bucket));
    const timings: StoredTiming[] = [];
    for (const timing of this.timings.values()) timings.push({ ...timing });
    const archivedCalls: ArchivedCall[] = [];
    for (const call of this.archivedCalls.values()) archivedCalls.push({ ...call });
    return {
      version: LEDGER_VERSION,
      calls,
      hourlyRollups,
      foldedKeys: [...this.foldedKeys.keys()],
      foldedDigests: this.packFoldedDigests(),
      retiredFoldedDigests: this.retiredFoldedDigests.size ? packDigests(this.retiredFoldedDigests) : undefined,
      timings,
      archivedCalls,
      archive: { ...this.archive, counts: countsOf(this.archiveBaseline) },
      coverage: {
        ...this.coverage,
        backfill: { ...this.coverage.backfill },
        roots: this.coverage.roots.map((root) => ({ ...root })),
      },
      ingesterState,
    };
  }

  serializeEnvelope(ingesterState = this.ingesterState): PackedLedgerEnvelope {
    const data = brotliCompressSync(this.encodeLedger(ingesterState), {
      params: { [constants.BROTLI_PARAM_QUALITY]: 2 },
    });
    return { version: LEDGER_VERSION, encoding: "br+base64", data: data.toString("base64") };
  }

  hydrate(raw: unknown, now = Date.now()): boolean {
    const state = parseLedger(raw);
    if (!state) return false;
    const calls = new Map<string, StoredCall>();
    for (const call of state.calls) calls.set(call.key, call);
    const timings = new Map<string, StoredTiming>();
    for (const timing of state.timings) timings.set(timingKey(timing), timing);
    const archivedCalls = new Map<string, ArchivedCall>();
    for (const call of state.archivedCalls) archivedCalls.set(call.key, call);
    const hourlyRollups = new Map<string, HourlyRollup>();
    for (const bucket of state.hourlyRollups) hourlyRollups.set(hourlyKey(bucket.utcHourEpoch, bucket), bucket);
    const foldedKeys = new Map<string, number>();
    for (let i = 0; i < state.foldedKeys.length; i++) {
      foldedKeys.set(state.foldedKeys[i]!, state.foldedKeyDays[i] ?? 0);
    }
    if (calls.size !== state.calls.length || timings.size !== state.timings.length
      || archivedCalls.size !== state.archivedCalls.length
      || hourlyRollups.size !== state.hourlyRollups.length
      || foldedKeys.size !== state.foldedKeys.length) return false;
    for (const key of foldedKeys.keys()) {
      if (calls.has(key) || archivedCalls.has(key)) return false;
    }
    for (const key of archivedCalls.keys()) {
      if (calls.has(key)) return false;
    }
    for (const [key, timing] of timings) {
      if (!isPlausibleLiveTiming(timing)) timings.delete(key);
    }
    const foldedDigestsByDay = new Map<number, Set<bigint>>();
    const foldedDigestSet = new Set<bigint>();
    for (const [day, digests] of state.foldedDigests) {
      let bucket = foldedDigestsByDay.get(day);
      for (const digest of digests) {
        if (foldedDigestSet.has(digest)) continue;
        if (!bucket) {
          bucket = new Set<bigint>();
          foldedDigestsByDay.set(day, bucket);
        }
        bucket.add(digest);
        foldedDigestSet.add(digest);
      }
    }
    this.calls.clear();
    this.hotHours.clear();
    this.dirtyHours.clear();
    this.hourlyRollups = hourlyRollups;
    this.foldedKeys = foldedKeys;
    this.foldedDigestsByDay = foldedDigestsByDay;
    this.foldedDigestSet = foldedDigestSet;
    this.retiredFoldedDigests = new Set(state.retiredFoldedDigests);
    this.timings = timings;
    this.archivedCalls = archivedCalls;
    this.archiveBaseline = state.archive.counts;
    this.archive = { ...state.archive, counts: countsOf(this.archiveBaseline) };
    for (const receipt of archivedCalls.values()) addTokenCounts(this.archive.counts, receipt);
    this.receiptBounds = undefined;
    this.coverage = state.coverage;
    this.ingesterState = state.ingesterState;
    this.pendingRebuild = false;
    this.cutoff = -Infinity;
    this.hotCutoff = -Infinity;
    this.newestSnapshot = -Infinity;
    this.prune(now);
    for (const call of calls.values()) {
      if (call.at < this.cutoff) this.rememberArchived({ ...countsOf(call), key: call.key, at: call.at });
      else if (call.at < this.hotCutoff) this.fold(call);
      else this.addHotCall(call);
    }
    this.markDataChanged();
    return true;
  }

  private encodeLedger(ingesterState: unknown): string {
    this.prune(this.newestSnapshot);
    return JSON.stringify(packLedger({
      version: LEDGER_VERSION,
      calls: this.calls.values(),
      hourlyRollups: this.hourlyRollups.values(),
      foldedKeys: [...this.foldedKeys.keys()],
      foldedDigests: this.packFoldedDigests(),
      retiredFoldedDigests: this.retiredFoldedDigests.size ? packDigests(this.retiredFoldedDigests) : undefined,
      timings: [...this.timings.values()],
      archivedCalls: [...this.archivedCalls.values()],
      archive: { ...this.archive, counts: this.archiveBaseline },
      coverage: this.coverage,
      ingesterState,
    }, this.packFoldedKeyDays()));
  }

  async saveToFile(filePath = pluginDataFile("token-stats.json"), ingesterState?: unknown): Promise<void> {
    const write = this.pendingSave.then(async () => {
      const cursor = ingesterState === undefined ? this.ingesterState : ingesterState;
      const data = await compress(this.encodeLedger(cursor), {
        params: { [constants.BROTLI_PARAM_QUALITY]: 2 },
      });
      const content = JSON.stringify({ version: LEDGER_VERSION, encoding: "br+base64", data: data.toString("base64") });
      await writeTextAtomic(filePath, content);
      this.ingesterState = cursor;
      this.pendingRebuild = false;
    });
    this.pendingSave = write.catch(() => {});
    await write;
  }

  async loadFromFile(filePath = pluginDataFile("token-stats.json"), now = Date.now()): Promise<unknown> {
    await this.pendingSave;
    let text: string;
    try {
      text = await readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const parsed: unknown = JSON.parse(text);
    if (this.hydrate(parsed, now)) return this.ingesterState;
    const legacyTimings = extractLegacyTimings(parsed);
    if (legacyTimings !== null) {
      this.resetWithTimings(legacyTimings, now);
      this.pendingRebuild = true;
      return undefined;
    }
    throw new Error("Invalid token stats ledger");
  }

  private resetWithTimings(legacyTimings: readonly StoredTiming[], now: number): void {
    this.calls.clear();
    this.hotHours.clear();
    this.dirtyHours.clear();
    this.hourlyRollups.clear();
    this.foldedKeys.clear();
    this.foldedDigestsByDay.clear();
    this.foldedDigestSet.clear();
    this.retiredFoldedDigests.clear();
    this.timings.clear();
    this.archivedCalls.clear();
    this.archiveBaseline = emptyTokenCounts();
    this.archive = { counts: emptyTokenCounts(), earliestAt: null, latestAt: null };
    this.receiptBounds = undefined;
    this.coverage = {
      earliestAt: null,
      latestAt: null,
      backfill: { status: "scanning", files: 0, filesDone: 0, bytes: 0, bytesDone: 0 },
      roots: [],
    };
    this.ingesterState = undefined;
    this.cutoff = -Infinity;
    this.hotCutoff = -Infinity;
    this.newestSnapshot = -Infinity;
    this.prune(now);
    for (const timing of legacyTimings) {
      if (timing.at < this.cutoff || !isPlausibleLiveTiming(timing)) continue;
      this.timings.set(timingKey(timing), timing);
      if (this.timings.size > MAX_TIMINGS) {
        let oldestKey = "";
        let oldestAt = Infinity;
        for (const [candidate, value] of this.timings) {
          if (value.at >= oldestAt) continue;
          oldestKey = candidate;
          oldestAt = value.at;
        }
        if (oldestKey) this.timings.delete(oldestKey);
      }
    }
    this.markDataChanged();
  }

  private hasFoldedKey(key: string): boolean {
    if (this.foldedKeys.has(key)) return true;
    if (!this.foldedDigestSet.size && !this.retiredFoldedDigests.size) return false;
    const digest = keyDigest(key);
    return this.foldedDigestSet.has(digest) || this.retiredFoldedDigests.has(digest);
  }

  private rememberFoldedDigest(utcDayEpoch: number, digest: bigint): void {
    if (utcDayEpoch < this.cutoff) {
      this.rememberRetiredDigest(digest);
      return;
    }
    if (this.maxFoldedDigests === 0 || this.foldedDigestSet.has(digest)) return;
    let bucket = this.foldedDigestsByDay.get(utcDayEpoch);
    if (!bucket) {
      bucket = new Set<bigint>();
      this.foldedDigestsByDay.set(utcDayEpoch, bucket);
    }
    bucket.add(digest);
    this.foldedDigestSet.add(digest);
    if (this.foldedDigestSet.size > this.maxFoldedDigests) {
      this.evictOldestFoldedDigest();
    }
  }

  private evictOldestFoldedDigest(): void {
    let oldestDay = Infinity;
    for (const day of this.foldedDigestsByDay.keys()) {
      if (day < oldestDay) oldestDay = day;
    }
    if (!Number.isFinite(oldestDay)) return;
    const bucket = this.foldedDigestsByDay.get(oldestDay);
    if (!bucket) return;
    const first = bucket.values().next().value;
    if (first !== undefined) {
      bucket.delete(first);
      this.foldedDigestSet.delete(first);
    }
    if (bucket.size === 0) this.foldedDigestsByDay.delete(oldestDay);
  }

  private packFoldedKeyDays(): number[] {
    const out: number[] = new Array(this.foldedKeys.size);
    let i = 0;
    for (const day of this.foldedKeys.values()) {
      out[i++] = Math.floor(day / DAY_MS);
    }
    return out;
  }

  private packFoldedDigests(): PackedFoldedDigests {
    const days = [...this.foldedDigestsByDay.keys()].sort((a, b) => a - b);
    const out: PackedFoldedDigests = [];
    for (const day of days) {
      const bucket = this.foldedDigestsByDay.get(day);
      if (!bucket || bucket.size === 0) continue;
      out.push([day, packDigests(bucket)]);
    }
    return out;
  }

  private markDataChanged(): void {
    this.receiptBounds ??= this.getReceiptBounds();
    this.dataVersion++;
  }

  private findAgent(source: TokenSource, sessionId: string): DirectoryAgentEntry | undefined {
    return this.providerSessions.get(sessionKey(source, sessionId)) ?? this.sessions.get(sessionId) ?? undefined;
  }

  private forgetArchived(receipt: ArchivedCall): void {
    subtractCounts(this.archive.counts, receipt);
    this.archivedCalls.delete(receipt.key);
    this.receiptBounds = undefined;
  }

  private rememberArchived(receipt: ArchivedCall): void {
    const prior = this.archivedCalls.get(receipt.key);
    if (prior) this.forgetArchived(prior);
    this.archivedCalls.set(receipt.key, receipt);
    addTokenCounts(this.archive.counts, receipt);
    this.receiptBounds = undefined;
    if (this.archivedCalls.size <= MAX_ARCHIVED_KEYS) return;
    const oldest = this.archivedCalls.values().next().value!;
    this.archivedCalls.delete(oldest.key);
    this.extendArchive(oldest, oldest.at, oldest.at);
  }

  private extendArchive(counts: TokenCounts, firstAt: number, lastAt: number): void {
    addTokenCounts(this.archiveBaseline, counts);
    this.archive.earliestAt = minAt(this.archive.earliestAt, firstAt);
    this.archive.latestAt = maxAt(this.archive.latestAt, lastAt);
    this.receiptBounds = undefined;
  }

  private getReceiptBounds(now = Infinity, counts?: TokenCounts) {
    let { earliestAt, latestAt } = this.archive;
    for (const receipt of this.archivedCalls.values()) {
      if (receipt.at > now) {
        if (counts) subtractCounts(counts, receipt);
        continue;
      }
      earliestAt = minAt(earliestAt, receipt.at);
      latestAt = maxAt(latestAt, receipt.at);
    }
    return { earliestAt, latestAt };
  }

  private addHotCall(call: StoredCall): void {
    this.calls.set(call.key, call);
    const epoch = Math.floor(call.at / HOUR_MS) * HOUR_MS;
    let hour = this.hotHours.get(epoch);
    if (!hour) {
      hour = { keys: new Set(), rollups: new Map(), firstAt: call.at, dirty: false };
      this.hotHours.set(epoch, hour);
    }
    hour.keys.add(call.key);
    hour.firstAt = Math.min(hour.firstAt, call.at);
    if (!hour.dirty) addToRollups(hour.rollups, call, true);
  }

  private removeHotCall(call: StoredCall): void {
    this.calls.delete(call.key);
    const epoch = Math.floor(call.at / HOUR_MS) * HOUR_MS;
    const hour = this.hotHours.get(epoch)!;
    hour.keys.delete(call.key);
    if (hour.keys.size) {
      hour.dirty = true;
      this.dirtyHours.add(hour);
    } else {
      this.hotHours.delete(epoch);
      this.dirtyHours.delete(hour);
    }
  }

  private refreshHotRollups(): void {
    for (const hour of this.dirtyHours) {
      hour.rollups.clear();
      hour.firstAt = Infinity;
      for (const key of hour.keys) {
        const call = this.calls.get(key)!;
        hour.firstAt = Math.min(hour.firstAt, call.at);
        addToRollups(hour.rollups, call, true);
      }
      hour.dirty = false;
    }
    this.dirtyHours.clear();
  }

  private fold(call: StoredCall): void {
    addToRollups(this.hourlyRollups, call);
    const day = Math.floor(call.at / DAY_MS) * DAY_MS;
    if (this.maxFoldedKeys === 0) {
      this.rememberFoldedDigest(day, keyDigest(call.key));
      return;
    }
    this.foldedKeys.set(call.key, day);
    if (this.foldedKeys.size > this.maxFoldedKeys) {
      const oldest = this.foldedKeys.entries().next().value!;
      this.foldedKeys.delete(oldest[0]);
      this.rememberFoldedDigest(oldest[1], keyDigest(oldest[0]));
    }
  }

  private rememberRetiredDigest(digest: bigint): void {
    this.retiredFoldedDigests.add(digest);
    if (this.retiredFoldedDigests.size > MAX_RETIRED_FOLDED_DIGESTS) {
      this.retiredFoldedDigests = new Set([...this.retiredFoldedDigests].slice(4_096));
    }
  }

  private prune(now: number): boolean {
    now = Math.max(this.newestSnapshot, now);
    const cutoff = retentionCutoff(now);
    const hotCutoff = now - HOT_CALL_DAYS * DAY_MS;
    let changed = false;
    if (hotCutoff > this.hotCutoff) {
      this.hotCutoff = hotCutoff;
      for (const hour of this.hotHours.values()) {
        if (hour.firstAt >= hotCutoff) continue;
        for (const key of hour.keys) {
          const call = this.calls.get(key)!;
          if (call.at >= hotCutoff) continue;
          this.removeHotCall(call);
          if (call.at < cutoff) this.rememberArchived({ ...countsOf(call), key: call.key, at: call.at });
          else this.fold(call);
          changed = true;
        }
      }
      this.refreshHotRollups();
    }
    if (cutoff > this.cutoff) {
      this.cutoff = cutoff;
      for (const [day, digests] of this.foldedDigestsByDay) {
        if (day >= cutoff) continue;
        this.foldedDigestsByDay.delete(day);
        for (const digest of digests) {
          this.foldedDigestSet.delete(digest);
          this.rememberRetiredDigest(digest);
        }
        changed = true;
      }
      for (const [key, day] of this.foldedKeys) {
        if (day >= cutoff) continue;
        this.foldedKeys.delete(key);
        this.rememberRetiredDigest(keyDigest(key));
        changed = true;
      }
      for (const [key, bucket] of this.hourlyRollups) {
        if (bucket.utcHourEpoch >= cutoff) continue;
        this.hourlyRollups.delete(key);
        addTokenCounts(this.archive.counts, bucket);
        this.extendArchive(bucket, bucket.firstAt, bucket.lastAt);
        changed = true;
      }
      for (const [key, timing] of this.timings) {
        if (timing.at >= cutoff) continue;
        this.timings.delete(key);
        changed = true;
      }
    }
    if (changed) this.markDataChanged();
    return changed;
  }
}

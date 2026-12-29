// Adapted from paseo-turn-speed (MIT License, Copyright (c) 2026 Bogdan Yanysh).

import { LIVE_RATE_SECONDARY_MS, MAX_AGENT_TOK_PER_SEC, type LiveSpeedWaiting } from "../../shared/live-speed";
import type { TimedCallSpan } from "./buckets";

export const DEFAULT_CHARS_PER_TOKEN = 3.6;
export const DEFAULT_MAX_TOK_PER_SEC = MAX_AGENT_TOK_PER_SEC;
const MAX_ACCOUNTING_TOK_PER_SEC = 2_000;
export const MIN_STREAM_SPAN_MS = 500;
export const MAX_POINT_SPAN_TOKENS = 100;
export const PER_TURN_USAGE_PROVIDERS = new Set(["antigravity"]);
export const MIN_MEASURABLE_WINDOW_MS = 100;
export const CAL_MIN = 2;
export const CAL_MAX = 8;
export const CAL_MIN_CHARS = 40;
export const HIDDEN_OUTPUT_RATIO = 1.5;
const MIN_CALIBRATION_RATIO = DEFAULT_CHARS_PER_TOKEN / HIDDEN_OUTPUT_RATIO;
export const EXCLUDED_EVIDENCE_RATIO = 8;
export const EXCLUDED_MIN_CHARS = 200;
export const REASONING_CHARS_PER_TOKEN = 3.7;
export const INCLUSION_EVIDENCE_RATIO = REASONING_CHARS_PER_TOKEN * 1.4;
export const INCLUSION_EVIDENCE_STEPS = 3;

const MAX_TEXT_KEYS = 32;
const MAX_SAMPLES_MS = 12_000;
const SAMPLE_COALESCE_MS = 120;
const MIN_STREAM_CHARS_PER_TOKEN = 1 / 3;
const LIVE_SPAN_GAP_MS = 10_000;
const MAX_LIVE_SPAN_MS = 60_000;
const LIVE_SPAN_RECENT_WINDOW_MS = 10 * 60_000 + 10_000;
const LIVE_SPAN_RECENT_BUCKET_MS = 1_000;
const LIVE_SPAN_OLD_BUCKET_MS = 10_000;
const LIVE_SPAN_RETENTION_MS = 65 * 60_000;
const LIVE_SPAN_COMPACT_TRIGGER = 600;
const MAX_LIVE_SPANS = 960;

export interface LiveCharSpan {
  start: number;
  end: number;
  chars: number;
}

export interface UntimedOutputRecord {
  at: number;
  tokens: number;
}

export interface LiveCharSpanSet {
  readonly spans: readonly LiveCharSpan[];
  readonly droppedChars: number;
  readonly untimed?: readonly UntimedOutputRecord[];
  readonly droppedUntimedTokens?: number;
}

export interface UsageSnapshot {
  input?: number | null;
  cached?: number | null;
  cacheWrite?: number | null;
  output?: number | null;
  ctxMax?: number | null;
  ctxUsed?: number | null;
}

export interface WaitInterval {
  start: number;
  end: number;
}

export interface StepRecord {
  index: number;
  startAt: number;
  endAt: number;
  outTokens: number;
  decodeMs: number;
  waitMs: number;
  inputTokens: number;
  cachedTokens: number;
  thinkingChars: number;
  thinkingLateChars: number;
  cacheWriteTokens: number;
  prefillMs: number;
  includesPreTextTime: boolean;
}

export type TurnPhase = "idle" | "running" | "completed" | "failed" | "canceled";

export interface TurnMeterState {
  phase: TurnPhase;
  turnId: string | null;
  startedAt: number | null;
  seededFrom: number | null;
  firstTextAt: number | null;
  lastTextAt: number | null;
  stepFirstTextAt: number | null;
  lastStepStreamed: boolean;
  stepHasBurst: boolean;
  stepFirstVisibleAt: number | null;
  stepFirstReasoningAt: number | null;
  prevStepEndAt: number | null;
  textLens: Readonly<Record<string, number>>;
  usageOut: number | null;
  usageIn: number | null;
  usageCached: number | null;
  ctxMax: number | null;
  ctxUsed: number | null;
  prevUsageOut: number;
  prevUsageIn: number;
  prevUsageCached: number;
  prevUsageCacheWrite: number;
  steps: readonly StepRecord[];
  liveChars: number;
  totalChars: number;
  liveReasoningChars: number;
  totalReasoningChars: number;
  thinkingExcluded: boolean;
  inclusionStreak: number;
  unattributedTokens: number;
  unattributedInput: number;
  unattributedCached: number;
  unattributedCacheWrite: number;
  pendingInput: number;
  pendingCached: number;
  pendingCacheWrite: number;
  sawUsage: boolean;
  endedAt: number | null;
  provisional: boolean;
  pausedAt: number | null;
  userWaits: readonly WaitInterval[];
  delegatedAt: number | null;
  delegatedWaits: readonly WaitInterval[];
  toolAt: number | null;
  toolWaits: readonly WaitInterval[];
  calibInput: { stepIndex: number; chars: number; tokens: number } | null;
}

export type MeterAction =
  | { t: "turn_started"; at: number; turnId?: string | null; observedFrom?: number | null; resetUsage?: boolean }
  | { t: "text"; at: number; key: string; text: string; kind?: "visible" | "reasoning"; charsPerToken?: number }
  | { t: "usage"; at: number; usage: UsageSnapshot; maxTokPerSec?: number }
  | { t: "user_wait_started"; at: number }
  | { t: "user_wait_ended"; at: number }
  | { t: "delegated_started"; at: number }
  | { t: "delegated_ended"; at: number }
  | { t: "tool_started"; at: number }
  | { t: "tool_ended"; at: number }
  | { t: "model_changed" }
  | {
      t: "turn_ended";
      at: number;
      kind: "completed" | "failed" | "canceled";
      turnId?: string | null;
      usage?: UsageSnapshot;
      maxTokPerSec?: number;
      provisional?: boolean;
    }
  | { t: "reset" };

export interface TurnSummary {
  phase: TurnPhase;
  estTokens: number;
  realOutTokens: number;
  inputTokens: number;
  cachedTokens: number;
  decodeMs: number;
  waitMs: number;
  wallMs: number;
  decodeTokPerSec: number | null;
  wholeTokPerSec: number | null;
  partial: boolean;
  approx: boolean;
  waiting: LiveSpeedWaiting;
}

export function initialMeterState(): TurnMeterState {
  return {
    phase: "idle",
    turnId: null,
    startedAt: null,
    seededFrom: null,
    firstTextAt: null,
    lastTextAt: null,
    stepFirstTextAt: null,
    lastStepStreamed: false,
    stepHasBurst: false,
    stepFirstVisibleAt: null,
    stepFirstReasoningAt: null,
    prevStepEndAt: null,
    textLens: {},
    usageOut: null,
    usageIn: null,
    usageCached: null,
    ctxMax: null,
    ctxUsed: null,
    prevUsageOut: 0,
    prevUsageIn: 0,
    prevUsageCached: 0,
    prevUsageCacheWrite: 0,
    steps: [],
    liveChars: 0,
    totalChars: 0,
    liveReasoningChars: 0,
    totalReasoningChars: 0,
    thinkingExcluded: false,
    inclusionStreak: 0,
    unattributedTokens: 0,
    unattributedInput: 0,
    unattributedCached: 0,
    unattributedCacheWrite: 0,
    pendingInput: 0,
    pendingCached: 0,
    pendingCacheWrite: 0,
    sawUsage: false,
    endedAt: null,
    provisional: false,
    pausedAt: null,
    userWaits: [],
    delegatedAt: null,
    delegatedWaits: [],
    toolAt: null,
    toolWaits: [],
    calibInput: null,
  };
}

function num(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function delta(value: number | null, previous: number): { amount: number; next: number } {
  if (value === null) return { amount: 0, next: previous };
  return value >= previous ? { amount: value - previous, next: value } : { amount: value, next: value };
}

export function unionOverlapMs(intervals: readonly WaitInterval[], from: number, to: number): number {
  if (to <= from) return 0;
  const clipped = intervals
    .map((wait) => [Math.max(wait.start, from), Math.min(wait.end, to)] as const)
    .filter(([start, end]) => end > start)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let runStart = Number.NEGATIVE_INFINITY;
  let runEnd = Number.NEGATIVE_INFINITY;
  for (const [start, end] of clipped) {
    if (start > runEnd) {
      if (runEnd > runStart) total += runEnd - runStart;
      runStart = start;
      runEnd = end;
    } else if (end > runEnd) {
      runEnd = end;
    }
  }
  if (runEnd > runStart) total += runEnd - runStart;
  return total;
}

function waitsThrough(state: TurnMeterState, to: number): WaitInterval[] {
  const asleep: WaitInterval[] = [...state.userWaits, ...state.delegatedWaits, ...state.toolWaits];
  if (state.pausedAt !== null) asleep.push({ start: state.pausedAt, end: to });
  if (state.delegatedAt !== null) asleep.push({ start: state.delegatedAt, end: to });
  if (state.toolAt !== null) asleep.push({ start: state.toolAt, end: to });
  return asleep;
}

function waitOverlap(state: TurnMeterState, from: number, to: number): number {
  return to <= from ? 0 : unionOverlapMs(waitsThrough(state, to), from, to);
}

export function boundedStepSpans(state: TurnMeterState, step: StepRecord): TimedCallSpan[] | undefined {
  const { startAt, endAt, decodeMs, outTokens } = step;
  if (state.seededFrom !== null || step.includesPreTextTime || decodeMs < MIN_STREAM_SPAN_MS ||
      outTokens * 1_000 > DEFAULT_MAX_TOK_PER_SEC * decodeMs) return;
  const spans: TimedCallSpan[] = [];
  let cursor = startAt;
  let elapsed = 0;
  let assigned = 0;
  function append(at: number): void {
    if (at <= cursor) return;
    elapsed += at - cursor;
    const next = Math.round(outTokens * elapsed / decodeMs);
    if (next > assigned) spans.push({ start: cursor, at, output: next - assigned });
    assigned = next;
  }
  for (const wait of waitsThrough(state, endAt).sort((a, b) => a.start - b.start)) {
    if (wait.start >= endAt) break;
    append(wait.start);
    cursor = Math.max(cursor, wait.end);
  }
  append(endAt);
  return elapsed === decodeMs && assigned === outTokens ? spans : undefined;
}

function hasWaitBeforeText(state: TurnMeterState, boundary: number, firstText: number): boolean {
  if (firstText <= boundary) return false;
  return [state.pausedAt, state.delegatedAt, state.toolAt].some((start) => start !== null && start < firstText)
    || [state.userWaits, state.delegatedWaits, state.toolWaits].some((waits) =>
      waits.some(({ start, end }) => start < firstText && (start >= boundary || end > boundary)),
    );
}

function closeWait(state: TurnMeterState, at: number): TurnMeterState {
  return state.pausedAt === null
    ? state
    : {
        ...state,
        pausedAt: null,
        userWaits: [...state.userWaits, { start: state.pausedAt, end: Math.max(at, state.pausedAt) }],
      };
}

function closeDelegated(state: TurnMeterState, at: number): TurnMeterState {
  return state.delegatedAt === null
    ? state
    : {
        ...state,
        delegatedAt: null,
        delegatedWaits: [
          ...state.delegatedWaits,
          { start: state.delegatedAt, end: Math.max(at, state.delegatedAt) },
        ],
      };
}

function closeTool(state: TurnMeterState, at: number): TurnMeterState {
  return state.toolAt === null
    ? state
    : {
        ...state,
        toolAt: null,
        toolWaits: [...state.toolWaits, { start: state.toolAt, end: Math.max(at, state.toolAt) }],
      };
}

function growText(state: TurnMeterState, key: string, text: string) {
  const previous = Object.hasOwn(state.textLens, key) ? state.textLens[key]! : 0;
  if (text.length <= previous) return null;
  const lens = { ...state.textLens, [key]: text.length };
  const keys = Object.keys(lens);
  if (keys.length > MAX_TEXT_KEYS) delete lens[keys[0]!];
  return { lens, growth: text.length - previous };
}

function isBurst(state: TurnMeterState, at: number, tokens: number): boolean {
  if (state.stepFirstTextAt === null || state.lastTextAt === null) return false;
  const gap = at - state.lastTextAt - waitOverlap(state, state.lastTextAt, at);
  return tokens > Math.max(MAX_POINT_SPAN_TOKENS, gap * DEFAULT_MAX_TOK_PER_SEC / 1000);
}

function applyText(
  state: TurnMeterState,
  at: number,
  key: string,
  text: string,
  isReasoning: boolean,
  charsPerToken = DEFAULT_CHARS_PER_TOKEN,
): TurnMeterState {
  if (state.phase !== "running" || text.length === 0) return state;
  const update = growText(state, key, text);
  if (!update) return state;
  const { lens, growth } = update;
  return {
    ...state,
    textLens: lens,
    stepHasBurst: state.stepHasBurst || isBurst(state, at, growth / (isReasoning ? REASONING_CHARS_PER_TOKEN : charsPerToken)),
    firstTextAt: state.firstTextAt === null ? at : state.firstTextAt,
    stepFirstTextAt: state.stepFirstTextAt === null ? at : state.stepFirstTextAt,
    stepFirstVisibleAt: !isReasoning && state.stepFirstVisibleAt === null ? at : state.stepFirstVisibleAt,
    stepFirstReasoningAt: isReasoning && state.stepFirstReasoningAt === null ? at : state.stepFirstReasoningAt,
    lastTextAt: state.lastTextAt === null ? at : Math.max(state.lastTextAt, at),
    liveChars: state.liveChars + growth,
    totalChars: state.totalChars + growth,
    liveReasoningChars: isReasoning ? state.liveReasoningChars + growth : state.liveReasoningChars,
    totalReasoningChars: isReasoning ? state.totalReasoningChars + growth : state.totalReasoningChars,
    calibInput: null,
  };
}

function streamedMs(state: TurnMeterState): number {
  const from = state.stepFirstTextAt;
  const to = state.lastTextAt;
  return from === null || to === null ? 0 : Math.max(0, to - from - waitOverlap(state, from, to));
}

function applyUsage(
  state: TurnMeterState,
  at: number,
  usage: UsageSnapshot,
  maxTokPerSec?: number,
): TurnMeterState {
  const out = num(usage.output);
  const inp = num(usage.input);
  const cached = num(usage.cached);
  const cacheWrite = num(usage.cacheWrite);
  const outDelta = delta(out, state.prevUsageOut);
  const inDelta = delta(inp, state.prevUsageIn);
  const cachedDelta = delta(cached, state.prevUsageCached);
  const cacheWriteDelta = delta(cacheWrite, state.prevUsageCacheWrite);

  const withCounters: TurnMeterState = {
    ...state,
    usageOut: out ?? state.usageOut,
    usageIn: inp ?? state.usageIn,
    usageCached: cached ?? state.usageCached,
    ctxMax: num(usage.ctxMax) ?? state.ctxMax,
    ctxUsed: num(usage.ctxUsed) ?? state.ctxUsed,
    prevUsageOut: outDelta.next,
    prevUsageIn: inDelta.next,
    prevUsageCached: cachedDelta.next,
    prevUsageCacheWrite: cacheWriteDelta.next,
    calibInput: null,
  };

  if (state.phase !== "running") return withCounters;

  const pendingInput = state.pendingInput + inDelta.amount;
  const pendingCached = state.pendingCached + cachedDelta.amount;
  const pendingCacheWrite = state.pendingCacheWrite + cacheWriteDelta.amount;
  if (outDelta.amount <= 0) {
    return {
      ...withCounters,
      pendingInput,
      pendingCached,
      pendingCacheWrite,
    };
  }

  const accounted: TurnMeterState = {
    ...withCounters,
    pendingInput: 0,
    pendingCached: 0,
    pendingCacheWrite: 0,
    stepFirstTextAt: null,
    lastStepStreamed: false,
    stepHasBurst: false,
    stepFirstVisibleAt: null,
    stepFirstReasoningAt: null,
    prevStepEndAt: state.prevStepEndAt === null ? at : Math.max(state.prevStepEndAt, at),
    liveChars: 0,
    liveReasoningChars: 0,
    sawUsage: true,
  };
  const boundary = state.prevStepEndAt ?? state.startedAt ?? at;
  const firstText = state.stepFirstTextAt;
  const includesPreTextTime = firstText !== null && hasWaitBeforeText(state, boundary, firstText);
  const stepStart = includesPreTextTime ? boundary : Math.max(boundary, firstText ?? boundary);
  const stepDecodeMs = Math.max(0, at - stepStart - waitOverlap(state, stepStart, at));

  const threshold = maxTokPerSec ?? MAX_ACCOUNTING_TOK_PER_SEC;
  const impliedRate = (outDelta.amount * 1_000) / stepDecodeMs;
  if (
    state.seededFrom !== null ||
    firstText === null ||
    state.liveChars < outDelta.amount * MIN_STREAM_CHARS_PER_TOKEN ||
    stepDecodeMs < MIN_MEASURABLE_WINDOW_MS ||
    impliedRate > threshold
  ) {
    return {
      ...accounted,
      unattributedTokens: state.unattributedTokens + outDelta.amount,
      unattributedInput: state.unattributedInput + pendingInput,
      unattributedCached: state.unattributedCached + pendingCached,
      unattributedCacheWrite: state.unattributedCacheWrite + pendingCacheWrite,
    };
  }

  const prefillMs = state.prevStepEndAt === null ? stepStart - boundary : 0;
  const reasoningLate =
    state.liveReasoningChars > 0 &&
    state.stepFirstVisibleAt !== null &&
    (state.stepFirstReasoningAt === null || state.stepFirstReasoningAt > state.stepFirstVisibleAt);
  const stepIndex = state.steps.length;
  const step: StepRecord = {
    index: stepIndex,
    startAt: stepStart,
    endAt: at,
    outTokens: outDelta.amount,
    decodeMs: stepDecodeMs,
    waitMs: state.prevStepEndAt === null ? 0 : stepStart - boundary,
    inputTokens: pendingInput,
    cachedTokens: pendingCached,
    thinkingChars: state.liveReasoningChars,
    thinkingLateChars: reasoningLate ? state.liveReasoningChars : 0,
    cacheWriteTokens: pendingCacheWrite,
    prefillMs,
    includesPreTextTime,
  };

  const lastStepStreamed = !state.stepHasBurst && streamedMs(state) >= MIN_STREAM_SPAN_MS;
  if (includesPreTextTime) return { ...accounted, lastStepStreamed, steps: [...state.steps, step] };

  const thinkingEvidence =
    state.liveReasoningChars >= EXCLUDED_MIN_CHARS &&
    state.liveReasoningChars > outDelta.amount * EXCLUDED_EVIDENCE_RATIO;
  const inclusionEvidence =
    state.thinkingExcluded &&
    !thinkingEvidence &&
    state.liveReasoningChars >= EXCLUDED_MIN_CHARS &&
    state.liveReasoningChars <= outDelta.amount * INCLUSION_EVIDENCE_RATIO;
  const inclusionStreak = inclusionEvidence ? state.inclusionStreak + 1 : 0;
  const revoked = inclusionStreak >= INCLUSION_EVIDENCE_STEPS;
  const hasToolOutput = state.toolAt !== null || state.delegatedAt !== null ||
    state.toolWaits.some(wait => wait.end > boundary) || state.delegatedWaits.some(wait => wait.end > boundary);
  const canCalibrate = lastStepStreamed && !hasToolOutput && state.liveReasoningChars === 0 &&
    validCalibrationSample(state.liveChars, outDelta.amount);

  return {
    ...accounted,
    lastStepStreamed,
    steps: [...state.steps, step],
    thinkingExcluded: revoked ? false : state.thinkingExcluded || thinkingEvidence,
    inclusionStreak: revoked ? 0 : inclusionStreak,
    calibInput: canCalibrate ? { stepIndex, chars: state.liveChars, tokens: outDelta.amount } : null,
  };
}

function endTurn(
  state: TurnMeterState,
  at: number,
  kind: "completed" | "failed" | "canceled",
  usage: UsageSnapshot | undefined,
  maxTokPerSec: number | undefined,
  turnId: string | null | undefined,
  provisional: boolean,
): TurnMeterState {
  const id = turnId || null;
  if (id !== null && state.turnId !== null && id !== state.turnId) return state;
  const effectiveAt = state.provisional && state.endedAt !== null ? Math.min(at, state.endedAt) : at;
  const accountingBase = state.provisional ? { ...state, phase: "running" as const } : state;
  const withUsage = usage ? applyUsage(accountingBase, effectiveAt, usage, maxTokPerSec) : state;
  if (withUsage.phase === "running") {
    return {
      ...closeTool(closeDelegated(closeWait(withUsage, effectiveAt), effectiveAt), effectiveAt),
      phase: kind,
      endedAt: effectiveAt,
      provisional,
    };
  }
  if (!withUsage.provisional) return state;
  return {
    ...withUsage,
    phase: kind,
    endedAt: effectiveAt,
    provisional,
  };
}

export function reduceMeter(state: TurnMeterState, action: MeterAction): TurnMeterState {
  switch (action.t) {
    case "turn_started": {
      const nextId = action.turnId || null;
      if (state.phase === "running" && nextId !== null && nextId === state.turnId) return state;
      const resetUsage = action.resetUsage === true;
      return {
        ...initialMeterState(),
        prevUsageOut: resetUsage ? 0 : state.prevUsageOut,
        prevUsageIn: resetUsage ? 0 : state.prevUsageIn,
        prevUsageCached: resetUsage ? 0 : state.prevUsageCached,
        prevUsageCacheWrite: resetUsage ? 0 : state.prevUsageCacheWrite,
        thinkingExcluded: state.thinkingExcluded,
        inclusionStreak: state.inclusionStreak,
        phase: "running",
        turnId: nextId,
        startedAt: action.at,
        seededFrom: action.observedFrom ?? null,
      };
    }
    case "text":
      return applyText(state, action.at, action.key, action.text, action.kind === "reasoning", action.charsPerToken);
    case "usage": {
      const effectiveAt = state.provisional && state.endedAt !== null ? Math.min(action.at, state.endedAt) : action.at;
      const base = state.provisional ? { ...state, phase: "running" as const } : state;
      const next = applyUsage(base, effectiveAt, action.usage, action.maxTokPerSec);
      if (!state.provisional) return next;
      return { ...next, phase: state.phase, endedAt: state.endedAt, provisional: true };
    }
    case "user_wait_started":
      return state.phase === "running" && state.pausedAt === null
        ? { ...state, pausedAt: action.at, calibInput: null }
        : state;
    case "user_wait_ended":
      return state.pausedAt !== null ? { ...closeWait(state, action.at), calibInput: null } : state;
    case "delegated_started":
      return state.phase === "running" && state.delegatedAt === null
        ? { ...state, delegatedAt: action.at, calibInput: null }
        : state;
    case "delegated_ended":
      return state.delegatedAt !== null ? { ...closeDelegated(state, action.at), calibInput: null } : state;
    case "tool_started":
      return state.phase === "running" && state.toolAt === null
        ? { ...state, toolAt: action.at, calibInput: null }
        : state;
    case "tool_ended":
      return state.toolAt !== null ? { ...closeTool(state, action.at), calibInput: null } : state;
    case "model_changed":
      return { ...state, thinkingExcluded: false, inclusionStreak: 0, calibInput: null };
    case "turn_ended":
      return endTurn(
        state,
        action.at,
        action.kind,
        action.usage,
        action.maxTokPerSec,
        action.turnId,
        action.provisional ?? false,
      );
    case "reset":
      return {
        ...initialMeterState(),
        prevUsageOut: state.prevUsageOut,
        prevUsageIn: state.prevUsageIn,
        prevUsageCached: state.prevUsageCached,
        prevUsageCacheWrite: state.prevUsageCacheWrite,
        thinkingExcluded: state.thinkingExcluded,
        inclusionStreak: state.inclusionStreak,
      };
  }
}

function validCalibrationSample(chars: number, tokens: number): boolean {
  const ratio = chars / tokens;
  return chars >= CAL_MIN_CHARS && tokens > 0 && ratio >= MIN_CALIBRATION_RATIO && ratio <= 12;
}

export function calibrate(previous: number | undefined, chars: number, tokens: number): number | null {
  if (!validCalibrationSample(chars, tokens)) return null;
  const prior = previous ?? DEFAULT_CHARS_PER_TOKEN;
  const next = prior * 0.7 + (chars / tokens) * 0.3;
  return Math.min(CAL_MAX, Math.max(CAL_MIN, next));
}

export function summarizeTurn(state: TurnMeterState, charsPerToken: number, now: number): TurnSummary {
  const realOut = state.steps.reduce((sum, s) => sum + s.outTokens, 0);
  const inputTokens = state.steps.reduce(
    (sum, s) => sum + s.inputTokens,
    state.unattributedInput + state.pendingInput,
  );
  const cachedTokens = state.steps.reduce(
    (sum, s) => sum + s.cachedTokens,
    state.unattributedCached + state.pendingCached,
  );
  const hasReal = state.sawUsage && (realOut > 0 || state.unattributedTokens > 0);

  const openWindowMs =
    state.phase === "running" && state.stepFirstTextAt !== null && state.liveChars > 0
      ? Math.max(0, now - state.stepFirstTextAt - waitOverlap(state, state.stepFirstTextAt, now))
      : 0;
  const decodeEnd = state.phase === "running" ? now : state.lastTextAt;
  const decodeMs =
    state.steps.length > 0
      ? state.steps.reduce((sum, s) => sum + s.decodeMs, 0) + openWindowMs
      : state.firstTextAt !== null && decodeEnd !== null
        ? Math.max(0, decodeEnd - state.firstTextAt - waitOverlap(state, state.firstTextAt, decodeEnd))
        : 0;

  const earlyThinking = state.thinkingExcluded
    ? state.steps.reduce((sum, s) => sum + (s.thinkingChars - s.thinkingLateChars), 0) / REASONING_CHARS_PER_TOKEN
    : 0;
  const lateThinking = state.thinkingExcluded
    ? state.steps.reduce((sum, s) => sum + s.thinkingLateChars, 0) / REASONING_CHARS_PER_TOKEN
    : 0;
  const liveReasoningEarly =
    state.stepFirstReasoningAt !== null &&
    (state.stepFirstVisibleAt === null || state.stepFirstReasoningAt <= state.stepFirstVisibleAt);
  const tailEst =
    (state.liveChars - state.liveReasoningChars) / charsPerToken +
    (liveReasoningEarly ? state.liveReasoningChars / REASONING_CHARS_PER_TOKEN : 0);
  const wholeEst =
    (state.totalChars - state.totalReasoningChars) / charsPerToken +
    (state.totalReasoningChars - (liveReasoningEarly ? 0 : state.liveReasoningChars)) / REASONING_CHARS_PER_TOKEN;

  let estTokens: number;
  let approx: boolean;
  if (hasReal) {
    estTokens = realOut + earlyThinking + lateThinking + tailEst + state.unattributedTokens;
    approx = state.liveChars > 0 || earlyThinking + lateThinking > 0;
  } else {
    estTokens = wholeEst;
    approx = true;
  }

  const end = state.endedAt ?? (state.phase === "running" ? now : null);
  const wallMs = state.startedAt !== null && end !== null ? Math.max(0, end - state.startedAt) : 0;
  const waitMs = state.startedAt !== null && end !== null ? waitOverlap(state, state.startedAt, end) : 0;
  const activeMs = Math.max(0, wallMs - waitMs);

  const decodeNumerator =
    state.steps.length > 0
      ? realOut + earlyThinking + tailEst
      : state.unattributedTokens > 0
        ? 0
        : wholeEst;
  const rawDecodeRate =
    decodeMs >= MIN_MEASURABLE_WINDOW_MS && decodeNumerator > 0 ? decodeNumerator / (decodeMs / 1000) : null;
  const observedMs = streamedMs(state);
  const hasStream = state.liveChars > 0
    ? !state.stepHasBurst && observedMs >= MIN_STREAM_SPAN_MS && tailEst <= observedMs * DEFAULT_MAX_TOK_PER_SEC / 1000
    : state.lastStepStreamed;
  const decodeTokPerSec =
    (state.phase !== "running" || hasStream) && rawDecodeRate !== null && rawDecodeRate <= DEFAULT_MAX_TOK_PER_SEC
      ? rawDecodeRate : null;

  const partial = state.seededFrom !== null;
  const rawWholeRate =
    !partial && activeMs >= MIN_MEASURABLE_WINDOW_MS && estTokens > 0 ? estTokens / (activeMs / 1000) : null;
  const wholeTokPerSec =
    rawWholeRate !== null && rawWholeRate <= DEFAULT_MAX_TOK_PER_SEC ? rawWholeRate : null;

  const waiting: LiveSpeedWaiting =
    state.phase !== "running"
      ? null
      : state.pausedAt !== null
        ? "permission"
        : state.delegatedAt !== null
          ? "delegated"
          : state.toolAt !== null
            ? "tool"
            : null;

  return {
    phase: state.phase,
    estTokens: Math.max(0, estTokens),
    realOutTokens: realOut + state.unattributedTokens,
    inputTokens,
    cachedTokens,
    decodeMs: Math.round(decodeMs),
    waitMs: Math.round(waitMs),
    wallMs: Math.round(wallMs),
    decodeTokPerSec,
    wholeTokPerSec,
    partial,
    approx,
    waiting,
  };
}

interface Sample {
  at: number;
  est: number;
}

export interface AgentTurnTrackerCallbacks {
  nativeSettlement?: boolean;
  charsPerToken: (model: string | null) => number;
  learnedCharsPerToken: (model: string) => number | undefined;
  onCalibration: (model: string, nextValue: number) => void;
  onStepClosed?: (step: StepRecord, state: TurnMeterState, spanSet: LiveCharSpanSet) => void;
  onTurnFinished?: (summary: TurnSummary, state: TurnMeterState, remainderSpans: LiveCharSpanSet) => void;
  now?: () => number;
}

export class AgentTurnTracker {
  readonly agentId: string;
  provider: string;
  model: string | null;
  title: string | null;
  workspaceId: string | null;
  state: TurnMeterState = initialMeterState();
  lastActivityAt: number;

  private samples: Sample[] = [];
  private rateSpans: TimedCallSpan[] = [];
  private rateSegment: { start: number; at: number; estimate: number; emitted: number } | null = null;
  private liveCharSpans: LiveCharSpan[] = [];
  private droppedLiveChars = 0;
  private nextCompactAt = LIVE_SPAN_COMPACT_TRIGGER;
  private unattributedCharSpans: LiveCharSpan[] = [];
  private unattributedDroppedChars = 0;
  private unattributedUntimed: UntimedOutputRecord[] = [];
  private unattributedDroppedUntimed = 0;
  private stepSpansByIndex = new Map<number, LiveCharSpanSet>();
  private liveSpanOpen = false;
  private lastCalibratedStep = -1;
  private lastEmittedStepCount = 0;
  private readonly callbacks: AgentTurnTrackerCallbacks;
  private readonly now: () => number;

  constructor(
    identity: { agentId: string; provider: string; model?: string | null; title?: string | null; workspaceId?: string | null },
    callbacks: AgentTurnTrackerCallbacks,
  ) {
    this.agentId = identity.agentId;
    this.provider = identity.provider;
    this.model = identity.model ?? null;
    this.title = identity.title ?? null;
    this.workspaceId = identity.workspaceId ?? null;
    this.callbacks = callbacks;
    this.now = callbacks.now ?? Date.now;
    this.lastActivityAt = 0;
  }

  setIdentity(meta: { provider?: string; model?: string | null; title?: string | null; workspaceId?: string | null }): void {
    if (meta.provider) this.provider = meta.provider;
    if (meta.title !== undefined && meta.title !== null) this.title = meta.title;
    if (meta.workspaceId !== undefined) this.workspaceId = meta.workspaceId;
    if (meta.model && meta.model !== this.model) {
      const changed = this.model !== null;
      this.model = meta.model;
      if (changed) this.dispatch({ t: "model_changed" });
    }
  }

  dispatch(action: MeterAction): boolean {
    const prev = this.state;
    const effectiveAction =
      action.t === "turn_started" && action.resetUsage === undefined && PER_TURN_USAGE_PROVIDERS.has(this.provider)
        ? { ...action, resetUsage: true }
        : action;
    const next = reduceMeter(prev, effectiveAction.t === "text"
      ? { ...effectiveAction, charsPerToken: this.callbacks.charsPerToken(this.model) }
      : effectiveAction);
    if (next === prev) return false;
    this.state = next;

    if (action.t === "turn_started" || action.t === "reset") {
      this.rateSpans = [];
      this.rateSegment = null;
      this.lastCalibratedStep = -1;
      this.lastEmittedStepCount = 0;
      this.samples = [];
      this.liveCharSpans = [];
      this.droppedLiveChars = 0;
      this.nextCompactAt = LIVE_SPAN_COMPACT_TRIGGER;
      this.unattributedCharSpans = [];
      this.unattributedDroppedChars = 0;
      this.unattributedUntimed = [];
      this.unattributedDroppedUntimed = 0;
      this.stepSpansByIndex.clear();
      this.liveSpanOpen = false;
    } else if (action.t === "turn_ended") {
      this.rateSegment = null;
      this.samples = [];
      this.liveSpanOpen = false;
    } else if (
      action.t === "user_wait_started" ||
      action.t === "user_wait_ended" ||
      action.t === "tool_started" ||
      action.t === "tool_ended" ||
      action.t === "delegated_started" ||
      action.t === "delegated_ended"
    ) {
      this.rateSegment = null;
      this.samples = [];
      this.liveSpanOpen = false;
    }

    if ("at" in action && typeof action.at === "number") {
      this.lastActivityAt = Math.max(this.lastActivityAt, action.at);
    }

    if (action.t === "text") {
      const growth = next.liveChars - prev.liveChars;
      if (growth > 0) {
        this.recordLiveSpan(action.at, growth);
        const ratio = action.kind === "reasoning" ? REASONING_CHARS_PER_TOKEN : this.callbacks.charsPerToken(this.model);
        this.recordRateSpan(action.at, growth / ratio);
      }
    }

    if (next.calibInput && next.calibInput.stepIndex !== this.lastCalibratedStep) {
      this.lastCalibratedStep = next.calibInput.stepIndex;
      if (this.model) {
        const measured = calibrate(
          this.callbacks.learnedCharsPerToken(this.model),
          next.calibInput.chars,
          next.calibInput.tokens,
        );
        if (measured !== null) this.callbacks.onCalibration(this.model, measured);
      }
    }

    const accountedUsage =
      next.steps.length > prev.steps.length || next.unattributedTokens > prev.unattributedTokens;
    const pendingUsageChanged =
      next.pendingInput !== prev.pendingInput ||
      next.pendingCached !== prev.pendingCached ||
      next.pendingCacheWrite !== prev.pendingCacheWrite;

    if (next.steps.length > this.lastEmittedStepCount) {
      if (!this.callbacks.nativeSettlement) this.rateSpans = [];
      this.rateSegment = null;
      const captured: LiveCharSpanSet = {
        spans: this.liveCharSpans.map((s) => ({ ...s })),
        droppedChars: this.droppedLiveChars,
      };
      this.liveCharSpans = [];
      this.droppedLiveChars = 0;
      this.nextCompactAt = LIVE_SPAN_COMPACT_TRIGGER;
      this.liveSpanOpen = false;
      for (let i = this.lastEmittedStepCount; i < next.steps.length; i++) {
        const step = next.steps[i]!;
        const spanSet = i === next.steps.length - 1 ? captured : { spans: [], droppedChars: 0 };
        if (spanSet.spans.length > 0 || spanSet.droppedChars > 0) {
          this.stepSpansByIndex.set(step.index, spanSet);
        }
        this.callbacks.onStepClosed?.(step, next, spanSet);
      }
      this.lastEmittedStepCount = next.steps.length;
    } else if (next.unattributedTokens > prev.unattributedTokens) {
      this.rateSegment = null;
      const unattrDelta = next.unattributedTokens - prev.unattributedTokens;
      const observedChars =
        this.droppedLiveChars + this.liveCharSpans.reduce((sum, s) => sum + s.chars, 0);
      const estObserved =
        observedChars > 0 ? Math.round(observedChars / this.callbacks.charsPerToken(this.model)) : 0;
      const pureUntimed = Math.max(0, unattrDelta - estObserved);
      if (pureUntimed > 0 && next.seededFrom === null) {
        const untimedAt =
          action.t === "usage" || action.t === "turn_ended"
            ? prev.provisional && prev.endedAt !== null
              ? Math.min(action.at, prev.endedAt)
              : action.at
            : this.now();
        this.recordUnattributedUntimed(untimedAt, pureUntimed);
      }
      if (this.liveCharSpans.length > 0 || this.droppedLiveChars > 0) {
        this.unattributedCharSpans.push(...this.liveCharSpans);
        this.unattributedDroppedChars += this.droppedLiveChars;
        if (this.unattributedCharSpans.length > MAX_LIVE_SPANS) {
          const pending = this.compactRemainder(this.unattributedCharSpans);
          this.unattributedCharSpans = pending.spans;
          this.unattributedDroppedChars += pending.droppedChars;
        }
        this.liveCharSpans = [];
        this.droppedLiveChars = 0;
        this.nextCompactAt = LIVE_SPAN_COMPACT_TRIGGER;
        this.liveSpanOpen = false;
      }
    }

    if (action.t === "usage" && accountedUsage) {
      this.samples = [];
    }
    if (action.t === "text") {
      this.pushSample(action.at, prev);
    }

    if (next.phase !== "running" && (
      prev.phase === "running" || (prev.provisional && (!next.provisional || accountedUsage || pendingUsageChanged))
    )) {
      const remainderSpanSet = this.remainderSpans();
      if (!next.provisional) {
        this.liveCharSpans = [];
        this.droppedLiveChars = 0;
        this.nextCompactAt = LIVE_SPAN_COMPACT_TRIGGER;
        this.unattributedCharSpans = [];
        this.unattributedDroppedChars = 0;
        this.unattributedUntimed = [];
        this.unattributedDroppedUntimed = 0;
      }
      const summary = this.summary(next.endedAt ?? this.now());
      this.callbacks.onTurnFinished?.(summary, next, remainderSpanSet);
    }
    return true;
  }

  private compactSpans(spans: LiveCharSpan[], referenceAt: number) {
    let droppedChars = 0;
    const cutoff = referenceAt - LIVE_SPAN_RETENTION_MS;
    let dropCount = 0;
    while (dropCount < spans.length && spans[dropCount]!.end < cutoff) {
      droppedChars += spans[dropCount]!.chars;
      dropCount += 1;
    }
    if (dropCount > 0) spans.splice(0, dropCount);

    const recentCutoff = referenceAt - LIVE_SPAN_RECENT_WINDOW_MS;
    const merged: LiveCharSpan[] = [];
    for (const span of spans) {
      const bucketMs = span.end < recentCutoff ? LIVE_SPAN_OLD_BUCKET_MS : LIVE_SPAN_RECENT_BUCKET_MS;
      const prev = merged[merged.length - 1];
      if (
        prev &&
        (prev.end < recentCutoff) === (span.end < recentCutoff) &&
        Math.floor(prev.start / bucketMs) === Math.floor(span.end / bucketMs)
      ) {
        prev.start = Math.min(prev.start, span.start);
        prev.end = Math.max(prev.end, span.end);
        prev.chars += span.chars;
      } else {
        merged.push({ ...span });
      }
    }
    if (merged.length > MAX_LIVE_SPANS) {
      const tightened: LiveCharSpan[] = [];
      for (const span of merged) {
        const bucketMs = span.end < recentCutoff ? LIVE_SPAN_OLD_BUCKET_MS : LIVE_SPAN_RECENT_BUCKET_MS;
        const prev = tightened[tightened.length - 1];
        if (
          prev &&
          (prev.end < recentCutoff) === (span.end < recentCutoff) &&
          Math.floor(prev.end / bucketMs) === Math.floor(span.end / bucketMs)
        ) {
          prev.start = Math.min(prev.start, span.start);
          prev.end = Math.max(prev.end, span.end);
          prev.chars += span.chars;
        } else {
          tightened.push(span);
        }
      }
      spans = tightened;
    } else {
      spans = merged;
    }
    return { spans, droppedChars };
  }

  private recordUnattributedUntimed(at: number, tokens: number): void {
    const bucket = Math.floor(at / LIVE_SPAN_OLD_BUCKET_MS);
    const last = this.unattributedUntimed[this.unattributedUntimed.length - 1];
    if (last && Math.floor(last.at / LIVE_SPAN_OLD_BUCKET_MS) === bucket) {
      last.at = Math.max(last.at, at);
      last.tokens += tokens;
    } else if (last && at < last.at) {
      let placed = false;
      for (let i = this.unattributedUntimed.length - 1; i >= 0; i--) {
        const cur = this.unattributedUntimed[i]!;
        if (Math.floor(cur.at / LIVE_SPAN_OLD_BUCKET_MS) === bucket) {
          cur.at = Math.max(cur.at, at);
          cur.tokens += tokens;
          placed = true;
          break;
        }
        if (cur.at <= at) {
          this.unattributedUntimed.splice(i + 1, 0, { at, tokens });
          placed = true;
          break;
        }
      }
      if (!placed) this.unattributedUntimed.unshift({ at, tokens });
    } else {
      this.unattributedUntimed.push({ at, tokens });
    }
    if (this.unattributedUntimed.length > MAX_LIVE_SPANS) {
      const refAt = Math.max(at, this.unattributedUntimed[this.unattributedUntimed.length - 1]!.at);
      const cutoff = refAt - LIVE_SPAN_RETENTION_MS;
      let dropCount = 0;
      while (dropCount < this.unattributedUntimed.length && this.unattributedUntimed[dropCount]!.at < cutoff) {
        this.unattributedDroppedUntimed += this.unattributedUntimed[dropCount]!.tokens;
        dropCount += 1;
      }
      if (dropCount > 0) this.unattributedUntimed.splice(0, dropCount);
    }
  }

  private remainderSpans(): LiveCharSpanSet {
    const spans = [...this.unattributedCharSpans, ...this.liveCharSpans];
    const droppedChars = this.unattributedDroppedChars + this.droppedLiveChars;
    const untimed = this.unattributedUntimed.map((u) => ({ ...u }));
    const droppedUntimedTokens = this.unattributedDroppedUntimed;
    if (spans.length <= MAX_LIVE_SPANS) {
      return { spans, droppedChars, untimed, droppedUntimedTokens };
    }
    const compact = this.compactRemainder(spans);
    return {
      spans: compact.spans,
      droppedChars: droppedChars + compact.droppedChars,
      untimed,
      droppedUntimedTokens,
    };
  }

  private compactRemainder(spans: LiveCharSpan[]) {
    spans.sort((a, b) => a.end - b.end);
    return this.compactSpans(spans, spans[spans.length - 1]!.end);
  }

  private recordLiveSpan(at: number, chars: number): void {
    const last = this.liveCharSpans[this.liveCharSpans.length - 1];
    if (
      last &&
      this.liveSpanOpen &&
      at >= last.end &&
      at - last.end <= LIVE_SPAN_GAP_MS &&
      at - last.start <= MAX_LIVE_SPAN_MS
    ) {
      last.end = at;
      last.chars += chars;
    } else if (last && at < last.end) {
      const bucket = Math.floor(at / LIVE_SPAN_RECENT_BUCKET_MS);
      let merged = false;
      for (let i = this.liveCharSpans.length - 1; i >= 0; i--) {
        const cur = this.liveCharSpans[i]!;
        if (
          Math.floor(cur.start / LIVE_SPAN_RECENT_BUCKET_MS) === bucket &&
          Math.floor(cur.end / LIVE_SPAN_RECENT_BUCKET_MS) === bucket
        ) {
          cur.start = Math.min(cur.start, at);
          cur.end = Math.max(cur.end, at);
          cur.chars += chars;
          merged = true;
          break;
        }
        if (cur.end <= at) {
          this.liveCharSpans.splice(i + 1, 0, { start: at, end: at, chars });
          merged = true;
          break;
        }
      }
      if (!merged) this.liveCharSpans.unshift({ start: at, end: at, chars });
    } else {
      this.liveCharSpans.push({ start: at, end: at, chars });
    }
    this.liveSpanOpen = true;
    if (this.liveCharSpans.length >= this.nextCompactAt) {
      const compact = this.compactSpans(this.liveCharSpans, Math.max(at, this.state.lastTextAt ?? at));
      this.liveCharSpans = compact.spans;
      this.droppedLiveChars += compact.droppedChars;
      this.nextCompactAt = Math.min(MAX_LIVE_SPANS, Math.max(LIVE_SPAN_COMPACT_TRIGGER, this.liveCharSpans.length + 64));
    }
  }

  private recordRateSpan(at: number, tokens: number): void {
    if (this.state.pausedAt !== null || this.state.delegatedAt !== null || this.state.toolAt !== null) return;
    const active = this.rateSegment;
    if (active && at < active.at) return;
    while (this.rateSpans.length && this.rateSpans[0]!.at <= at - LIVE_RATE_SECONDARY_MS) this.rateSpans.shift();
    if (!active || at - active.at > LIVE_SPAN_GAP_MS ||
        tokens > Math.max(MAX_POINT_SPAN_TOKENS, (at - active.at) * DEFAULT_MAX_TOK_PER_SEC / 1_000)) {
      this.rateSegment = { start: at, at, estimate: tokens, emitted: 0 };
      return;
    }
    active.estimate += tokens;
    active.at = at;
    if (at - active.start < MIN_STREAM_SPAN_MS) return;
    const estimate = Math.round(active.estimate);
    const last = this.rateSpans.at(-1);
    const extend = active.emitted > 0 && last && last.start !== null &&
      (at - last.start <= 1_000 || at === last.at);
    const start = extend ? last.start! : active.emitted && last ? last.at : active.start;
    const output = estimate - active.emitted + (extend ? last.output : 0);
    if (output <= 0 || at <= start) return;
    if (output * 1_000 > DEFAULT_MAX_TOK_PER_SEC * (at - start)) return;
    if (extend) this.rateSpans.pop();
    this.rateSpans.push({ start, at, output });
    active.emitted = estimate;
  }

  estimatedRateSpans(): readonly TimedCallSpan[] {
    return this.rateSpans;
  }

  private pushSample(timestamp: number, prev: TurnMeterState): void {
    if (
      this.state.phase !== "running" ||
      this.state.pausedAt !== null ||
      this.state.delegatedAt !== null ||
      this.state.toolAt !== null
    ) {
      this.samples = [];
      return;
    }
    const newest = this.samples[this.samples.length - 1];
    const at = newest ? Math.max(newest.at, timestamp) : timestamp;
    if (newest && at - newest.at > MAX_SAMPLES_MS) this.samples = [];
    const est = this.summary(at).estTokens;
    if (newest && isBurst(prev, at, est - newest.est)) this.samples = [];
    const last = this.samples[this.samples.length - 1];
    if (last && (at === last.at || (this.samples.length > 1 &&
      Math.floor(at / SAMPLE_COALESCE_MS) === Math.floor(last.at / SAMPLE_COALESCE_MS)))) {
      this.samples[this.samples.length - 1] = { at, est };
    } else {
      this.samples.push({ at, est });
    }
    const cutoff = at - MAX_SAMPLES_MS;
    while (this.samples.length > 2 && this.samples[0]!.at < cutoff) this.samples.shift();
  }

  summary(at?: number): TurnSummary {
    return summarizeTurn(this.state, this.callbacks.charsPerToken(this.model), at ?? this.now());
  }

  lastOutputAt(): number | null {
    const textAt = this.state.lastTextAt;
    const stepAt = this.state.prevStepEndAt;
    if (textAt === null) return stepAt;
    if (stepAt === null) return textAt;
    return Math.max(textAt, stepAt);
  }

  liveSpans(): readonly LiveCharSpan[] {
    return this.unattributedCharSpans.length ? this.remainderSpans().spans : this.liveCharSpans;
  }

  stepSpans(stepIndex: number): LiveCharSpanSet {
    return this.stepSpansByIndex.get(stepIndex) ?? { spans: [], droppedChars: 0 };
  }

  liveTokPerSec(windowSec = 3, maxTokPerSec = DEFAULT_MAX_TOK_PER_SEC, at?: number): number | null {
    if (
      this.state.phase !== "running" ||
      this.state.pausedAt !== null ||
      this.state.delegatedAt !== null ||
      this.state.toolAt !== null
    ) {
      return null;
    }
    const now = at ?? this.now();
    const newest = this.samples[this.samples.length - 1];
    const maxStaleMs = Math.min(MAX_SAMPLES_MS, Math.max(windowSec * 2, 4) * 1000);
    if (!newest || now - newest.at > maxStaleMs) return null;
    const cutoff = now - Math.max(0.5, windowSec) * 1000;
    let first: Sample | null = null;
    let last: Sample | null = null;
    for (const sample of this.samples) {
      if (sample.at < cutoff) continue;
      if (!first) first = sample;
      last = sample;
    }
    if (!first || !last || last === first) {
      if (this.samples.length < 2) return null;
      first = this.samples[0]!;
      last = this.samples[this.samples.length - 1]!;
    }
    const spanMs = last.at - first.at;
    if (spanMs < MIN_STREAM_SPAN_MS) return null;
    const tokens = last.est - first.est;
    if (tokens <= 0) return null;
    const rate = tokens / (spanMs / 1000);
    if (rate > DEFAULT_MAX_TOK_PER_SEC || rate > maxTokPerSec) return null;
    return rate;
  }
}

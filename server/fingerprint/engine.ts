export const PROBE_PROMPT = "Output about 300 random integers from 1 to 355 inclusive, with replacement, picking each number independently by first instinct. Output only the integers, separated by commas or whitespace. Do not count sequentially, repeat cycles, or use tools, code, formatting, or explanations.";

export class InsufficientProbeSample extends Error {}

const VALUE_MIN = 1;
const VALUE_MAX = 355;
const VALUE_DIM = VALUE_MAX - VALUE_MIN + 1;
const POS_SEGMENTS = 4;
const POS_BINS = 16;
const DIGIT_BINS = 10;
const ORDERED_DIM = POS_SEGMENTS * POS_BINS + DIGIT_BINS;
export const FEATURE_COUNT = VALUE_DIM + ORDERED_DIM;

const ALPHA = 0.5;
const VALUE_WEIGHT = Math.sqrt(0.75);
const ORDERED_WEIGHT = Math.sqrt(0.25);
const MIN_VALID_SAMPLES = 150;
const MAX_VALID_SAMPLES = 300;
const THRESHOLD_FLOOR = 0.05;
const MAD_MULTIPLIER = 2.5;
export const CONFIRM_MARGIN = 0.05;
export const DRIFT_MARGIN = 0.08;

export interface FeatureScaler {
  mean: readonly number[];
  std: readonly number[];
}

export function parseProbeNumbers(reply: string): number[] {
  const bounded = reply.slice(0, 16_384);
  const runs: number[][] = [];
  let current: number[] = [];
  let previousEnd = 0;
  for (const match of bounded.matchAll(/\d+/g)) {
    const index = match.index ?? 0;
    const separator = bounded.slice(previousEnd, index);
    if (current.length > 0 && /[\p{L}:：]/u.test(separator)) {
      runs.push(current);
      current = [];
    }
    const prevChar = index > 0 ? bounded[index - 1] : "";
    const nextChar = bounded[index + match[0].length] ?? "";
    const attached = prevChar === "." || nextChar === "." || prevChar === "-" || /\p{L}/u.test(prevChar) || /\p{L}/u.test(nextChar);
    const value = Number(match[0]);
    if (!attached && value >= VALUE_MIN && value <= VALUE_MAX) current.push(value);
    previousEnd = index + match[0].length;
  }
  if (current.length > 0) runs.push(current);
  const best = runs.reduce((longest, run) => run.length > longest.length ? run : longest, []);
  return best.slice(0, MAX_VALID_SAMPLES);
}

function hellinger(counts: readonly number[]): number[] {
  const total = counts.reduce((sum, value) => sum + value + ALPHA, 0);
  return counts.map((value) => Math.sqrt((value + ALPHA) / total));
}

export function extractProbeFeatures(reply: string): number[] {
  const values = parseProbeNumbers(reply);
  if (values.length < MIN_VALID_SAMPLES) throw new InsufficientProbeSample();

  const counts = Array<number>(VALUE_DIM).fill(0);
  for (const value of values) counts[value - VALUE_MIN]++;
  const ordered: number[] = [];
  const base = Math.floor(values.length / POS_SEGMENTS);
  const remainder = values.length % POS_SEGMENTS;
  let start = 0;
  for (let segment = 0; segment < POS_SEGMENTS; segment++) {
    const size = base + (segment < remainder ? 1 : 0);
    const bins = Array<number>(POS_BINS).fill(0);
    for (let index = start; index < start + size; index++) {
      bins[Math.min(POS_BINS - 1, Math.floor(((values[index] - VALUE_MIN) * POS_BINS) / VALUE_DIM))]++;
    }
    ordered.push(...hellinger(bins));
    start += size;
  }
  const digits = Array<number>(DIGIT_BINS).fill(0);
  for (const value of values) digits[value % 10]++;
  ordered.push(...hellinger(digits));
  return [...hellinger(counts), ...ordered];
}

function sumSquares(values: readonly number[], start: number, end: number): number {
  let total = 0;
  for (let index = start; index < end; index++) total += values[index] * values[index];
  return total;
}

export function isValidStoredSample(sample: readonly number[]): boolean {
  if (sample.length !== FEATURE_COUNT) return false;
  if (Math.abs(sumSquares(sample, 0, VALUE_DIM) - 1) > 1e-4) return false;
  for (let segment = 0; segment < POS_SEGMENTS; segment++) {
    const offset = VALUE_DIM + segment * POS_BINS;
    if (Math.abs(sumSquares(sample, offset, offset + POS_BINS) - 1) > 1e-4) return false;
  }
  return Math.abs(sumSquares(sample, FEATURE_COUNT - DIGIT_BINS, FEATURE_COUNT) - 1) <= 1e-4;
}

function normalize(values: readonly number[]): number[] {
  const scale = Math.max(Math.sqrt(sumSquares(values, 0, values.length)), 1e-12);
  return values.map((value) => value / scale);
}

export function buildFeatureScaler(allSamples: readonly number[][], calibratedTargets: number): FeatureScaler | null {
  if (calibratedTargets < 2 || allSamples.length < 2) return null;
  const count = allSamples.length;
  const mean = Array<number>(FEATURE_COUNT).fill(0);
  for (const sample of allSamples) {
    for (let index = 0; index < FEATURE_COUNT; index++) mean[index] += sample[index] / count;
  }
  const variance = Array<number>(FEATURE_COUNT).fill(0);
  for (const sample of allSamples) {
    for (let index = 0; index < FEATURE_COUNT; index++) {
      const diff = sample[index] - mean[index];
      variance[index] += (diff * diff) / count;
    }
  }
  return { mean, std: variance.map((value) => Math.max(Math.sqrt(value), 1e-6)) };
}

export function projectFeatures(raw: readonly number[], scaler: FeatureScaler | null): number[] {
  const valueSlice = raw.slice(0, VALUE_DIM).map((value, index) => scaler ? (value - scaler.mean[index]) / scaler.std[index] : value);
  const orderedSlice = raw.slice(VALUE_DIM).map((value, index) => scaler ? (value - scaler.mean[VALUE_DIM + index]) / scaler.std[VALUE_DIM + index] : value);
  return [
    ...normalize(valueSlice).map((value) => value * VALUE_WEIGHT),
    ...normalize(orderedSlice).map((value) => value * ORDERED_WEIGHT),
  ];
}

export function averageVectors(vectors: readonly number[][]): number[] {
  const count = vectors.length;
  const length = vectors[0].length;
  const result = Array<number>(length).fill(0);
  for (const vector of vectors) {
    for (let index = 0; index < length; index++) result[index] += vector[index] / count;
  }
  return result;
}

export function cosineDistance(left: readonly number[], right: readonly number[]): number {
  const a = normalize(left);
  const b = normalize(right);
  let dot = 0;
  for (let index = 0; index < a.length; index++) dot += a[index] * b[index];
  return Math.min(2, Math.max(0, 1 - dot));
}

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function buildBaseline(samples: readonly number[][], scaler: FeatureScaler | null = null) {
  const projected = samples.map((sample) => projectFeatures(sample, scaler));
  const count = projected.length;
  const centroid = averageVectors(projected);
  const totals = centroid.map((value) => value * count);
  const distances = projected.map((sample) => {
    const leaveOneOut = totals.map((sum, index) => (sum - sample[index]) / (count - 1));
    return cosineDistance(sample, leaveOneOut);
  });
  const center = median(distances);
  const mad = median(distances.map((distance) => Math.abs(distance - center)));
  return {
    centroid,
    threshold: Math.min(2, Math.max(THRESHOLD_FLOOR, center + MAD_MULTIPLIER * mad)),
  };
}

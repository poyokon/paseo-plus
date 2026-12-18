export const PROBE_PROMPT = "Output about 300 random integers from 1 to 355 inclusive, with replacement. Output only the integers, separated by commas or whitespace. Do not use tools, code, formatting, or explanations.";

export class InsufficientProbeSample extends Error {}

const VALUE_BINS = 10;
const DIGIT_BINS = 10;
const STEP_BINS = 7;
export const FEATURE_COUNT = VALUE_BINS + DIGIT_BINS + STEP_BINS + 2;

export function extractProbeFeatures(reply: string): number[] {
  const values = reply.slice(0, 16_384).split(/[,\s]+/)
    .filter((part) => /^\d{1,3}$/.test(part))
    .map(Number)
    .filter((value) => value >= 1 && value <= 355)
    .slice(0, 300);
  if (values.length < 150) throw new InsufficientProbeSample();

  const valuesByBin = Array<number>(VALUE_BINS).fill(0);
  const digits = Array<number>(DIGIT_BINS).fill(0);
  const steps = Array<number>(STEP_BINS).fill(0);
  for (const [index, value] of values.entries()) {
    valuesByBin[Math.floor((value - 1) * VALUE_BINS / 355)]++;
    digits[value % 10]++;
    if (index > 0) {
      const delta = value - values[index - 1];
      const magnitude = Math.abs(delta);
      const step = magnitude === 0 ? 0 : magnitude <= 20 ? 1 : magnitude <= 100 ? 2 : 3;
      steps[3 + Math.sign(delta) * step]++;
    }
  }
  const unique = new Set(values).size / values.length;
  return [
    ...valuesByBin.map((count) => count / values.length / 4),
    ...digits.map((count) => count / values.length / 4),
    ...steps.map((count) => count / (values.length - 1) / 4),
    unique / 4, (1 - unique) / 4,
  ];
}

export function jsDivergence(left: readonly number[], right: readonly number[]): number {
  const relative = (probability: number, mean: number) => probability > 0 ? probability * Math.log2(probability / mean) : 0;
  const distance = left.reduce((total, value, index) => {
    const other = right[index];
    const mean = (value + other) / 2;
    return total + (relative(value, mean) + relative(other, mean)) / 2;
  }, 0);
  return Math.min(1, Math.max(0, distance));
}

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function buildBaseline(samples: readonly number[][]) {
  const count = samples.length;
  const totals = samples[0].map((_, index) => samples.reduce((sum, sample) => sum + sample[index], 0));
  const distances = samples.map((sample) => {
    const leaveOneOut = totals.map((sum, index) => Math.max(0, sum - sample[index]) / (count - 1));
    return jsDivergence(sample, leaveOneOut);
  });
  const center = median(distances);
  return {
    centroid: totals.map((sum) => sum / count),
    threshold: Math.min(1, Math.max(0.015, center + 3 * median(distances.map((distance) => Math.abs(distance - center))))),
  };
}

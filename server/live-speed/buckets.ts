import { LIVE_SPEED_BUCKET_MS } from "../../shared/live-speed";

export const MIN_VALID_CALL_MS = 100;
export const MAX_VALID_CALL_MS = 15 * 60_000;
export const MAX_VALID_TURN_MS = 60 * 60_000;

export interface TimedCallSpan {
  start: number | null;
  at: number;
  output: number;
}

export function bucketFloor(at: number): number {
  return Math.floor(at / LIVE_SPEED_BUCKET_MS) * LIVE_SPEED_BUCKET_MS;
}

export function validStart(start: number | null, at: number, maxMs = MAX_VALID_CALL_MS): number | null {
  if (start === null || !Number.isFinite(start) || !Number.isFinite(at)) return null;
  const ms = at - start;
  return ms >= MIN_VALID_CALL_MS && ms <= maxMs ? start : null;
}

export function portion(call: TimedCallSpan, left: number, right: number): number {
  if (
    !Number.isFinite(call.output) ||
    call.output <= 0 ||
    !Number.isFinite(call.at) ||
    !Number.isFinite(left) ||
    !Number.isFinite(right) ||
    right <= left
  ) {
    return 0;
  }
  if (call.start === null || !Number.isFinite(call.start) || call.start >= call.at) {
    return call.at > left && call.at <= right ? call.output : 0;
  }
  const span = call.at - call.start;
  const progress = (t: number) => Math.max(0, Math.min(1, (t - call.start!) / span));
  return Math.max(0, Math.round(call.output * progress(right)) - Math.round(call.output * progress(left)));
}

export function spreadIntoBuckets(
  call: TimedCallSpan,
  startAt: number,
  bucketCount: number,
  onBucket: (index: number, share: number) => void,
): void {
  if (
    !Number.isFinite(call.output) ||
    call.output <= 0 ||
    !Number.isFinite(call.at) ||
    !Number.isFinite(startAt) ||
    bucketCount <= 0
  ) {
    return;
  }
  const endIdx = Math.floor((call.at - startAt) / LIVE_SPEED_BUCKET_MS);
  if (call.start === null || !Number.isFinite(call.start) || call.start >= call.at) {
    if (endIdx >= 0 && endIdx < bucketCount) onBucket(endIdx, call.output);
    return;
  }
  const first = Math.max(0, Math.floor((call.start - startAt) / LIVE_SPEED_BUCKET_MS));
  const last = Math.min(bucketCount - 1, endIdx);
  for (let index = first; index <= last; index++) {
    const left = startAt + index * LIVE_SPEED_BUCKET_MS;
    const share = portion(call, left, left + LIVE_SPEED_BUCKET_MS);
    if (share > 0) onBucket(index, share);
  }
}

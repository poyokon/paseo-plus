import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { defaultNativeLogRoots } from "../token-stats/parsers";
import type { LedgerOutputSpan, PendingTurnUsage } from "./ledger";
import type { UsageSnapshot } from "./turn-speed-meter";

const SESSION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const CHECKPOINT = 23;
const DONE = 3;
const MAX_START_SKEW_MS = 2_000;
const MAX_FINAL_DELAY_MS = 5_000;

export interface NativeTurnUsage extends UsageSnapshot {
  input: number;
  output: number;
  cached: number;
  cacheWrite: number;
  spans?: LedgerOutputSpan[];
  ordered?: LedgerOutputSpan[];
  lastRequestAt?: number;
}

type NativeTurn = Pick<PendingTurnUsage, "agentId" | "sessionId" | "startedAt">;
type RequestCounts = [input: number, output: number, cached: number, cacheWrite: number];

interface NativeRequest {
  index: number;
  counts: RequestCounts;
  started: number;
  firstToken: number;
  ended: number;
  checkpoint: boolean;
}

function fields(bytes: Uint8Array) {
  let pos = 0;
  const values = new Map<number, number | Uint8Array>();
  const varint = () => {
    let value = 0;
    for (let shift = 0; shift < 70 && pos < bytes.length; shift += 7) {
      const byte = bytes[pos++]!;
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new Error("Invalid metadata varint");
  };
  while (pos < bytes.length) {
    const tag = varint();
    if (!Number.isSafeInteger(tag) || tag < 8) throw new Error("Invalid metadata tag");
    const id = Math.floor(tag / 8);
    switch (tag % 8) {
      case 0: values.set(id, varint()); break;
      case 1: pos += 8; break;
      case 2: {
        const size = varint();
        values.set(id, bytes.subarray(pos, pos + size));
        pos += size;
        break;
      }
      case 5: pos += 4; break;
      default: throw new Error("Unsupported metadata wire type");
    }
    if (pos > bytes.length) throw new Error("Truncated metadata");
  }
  return {
    count(id: number) {
      const value = values.get(id) ?? 0;
      if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error("Invalid metadata count");
      return value;
    },
    bytes(id: number) {
      const value = values.get(id);
      return value instanceof Uint8Array ? value : null;
    },
  };
}

function timestamp(raw: Uint8Array | null): number {
  if (!raw) return 0;
  const time = fields(raw);
  const nanos = time.count(2);
  const ms = time.count(1) * 1_000 + Math.trunc(nanos / 1_000_000);
  if (nanos >= 1_000_000_000 || !Number.isSafeInteger(ms)) throw new Error("Invalid metadata time");
  return ms;
}

function optionalTime(raw: Uint8Array | null): number {
  try {
    return timestamp(raw);
  } catch {
    return 0;
  }
}

function requestId(usage: ReturnType<typeof fields>): string | null {
  const id = usage.bytes(11) ?? usage.bytes(7) ?? usage.bytes(12);
  return id?.length ? Buffer.from(id).toString("hex") : null;
}

function requestCounts(usage: ReturnType<typeof fields>): RequestCounts {
  return [usage.count(2), usage.count(3), usage.count(5), usage.count(4)];
}

function fillGenerationTimes(db: DatabaseSync, requests: Map<string, NativeRequest>, running: boolean): void {
  const missing = new Set(Array.from(requests).filter(([id, r]) =>
    !id.startsWith("step:") && !r.firstToken && r.counts[1] && r.started && r.ended).map(([id]) => id));
  if (!missing.size) return;
  let rows;
  try {
    rows = db.prepare(`
      SELECT CASE WHEN length(data) <= 65536 THEN data END AS data FROM gen_metadata ORDER BY idx DESC LIMIT ?
    `).iterate(running ? Math.max(16, requests.size * 2) : 512);
  } catch {
    return;
  }
  for (const row of rows) {
    if (!(row.data instanceof Uint8Array)) continue;
    try {
      const raw = fields(row.data).bytes(1);
      if (!raw) continue;
      const gen = fields(raw);
      const usageBytes = gen.bytes(4);
      if (!usageBytes) continue;
      const usage = fields(usageBytes);
      const id = requestId(usage);
      if (!id || !missing.has(id)) continue;
      const request = requests.get(id)!;
      if (requestCounts(usage).some((count, i) => count !== request.counts[i])) continue;
      const delay = timestamp(gen.bytes(11));
      const duration = timestamp(gen.bytes(12));
      if (delay > 0 && duration > 0 && Math.abs(request.started + delay + duration - request.ended) <= 3) {
        request.firstToken = request.started + delay;
        missing.delete(id);
        if (!missing.size) break;
      }
    } catch {
      continue;
    }
  }
}

function summarizeRequests(
  db: DatabaseSync, requests: Map<string, NativeRequest>, startedAt: number, endedAt: number, running: boolean,
): NativeTurnUsage | null {
  fillGenerationTimes(db, requests, running);
  const totals: NativeTurnUsage = { input: 0, output: 0, cached: 0, cacheWrite: 0 };
  const ordered: LedgerOutputSpan[] = [];
  const spans: LedgerOutputSpan[] = [];
  for (const request of Array.from(requests.values()).sort((a, b) => a.index - b.index)) {
    const [input, output, cached, cacheWrite] = request.counts;
    totals.input += input;
    totals.output += output;
    totals.cached += cached;
    totals.cacheWrite += cacheWrite;
    if (request.ended) totals.lastRequestAt = Math.max(totals.lastRequestAt ?? 0, request.ended);
    if (!output) continue;
    const start = request.firstToken || (request.checkpoint ? request.started : 0);
    const at = request.ended;
    if (request.started && start >= request.started && start >= startedAt && start < at && at <= endedAt) {
      const span = { start, at, output };
      spans.push(span);
      ordered.push(span);
    } else {
      ordered.push({ start: null, at: Math.min(at || endedAt, endedAt), output });
    }
  }
  if (![totals.input, totals.output, totals.cached, totals.cacheWrite].every(Number.isSafeInteger)) return null;
  if (spans.length) totals.spans = spans;
  if (ordered.length > spans.length) totals.ordered = ordered;
  return totals;
}

function matchTurn(
  db: DatabaseSync, startedAt: number, endedAt: number, running: boolean, expected?: UsageSnapshot,
): NativeTurnUsage | null {
  const rows = db.prepare(`
    SELECT idx, step_type, status, CASE WHEN length(metadata) <= 65536 THEN metadata END AS metadata
    FROM steps NOT INDEXED WHERE step_type IN (?, ?, ?) ORDER BY idx DESC LIMIT 512
  `).iterate(USER_INPUT, PLANNER_RESPONSE, CHECKPOINT);
  const requests = new Map<string, NativeRequest>();
  let firstStart = Infinity;
  let group: Buffer | undefined;
  let hasUngroupedStep = false;
  let followup: { at: number; appliedAt: number } | undefined;
  for (const row of rows) {
    const isInput = row.step_type === USER_INPUT;
    if (running && !isInput && (row.status !== DONE || !row.metadata)) continue;
    if (!(row.metadata instanceof Uint8Array)) return null;
    const meta = fields(row.metadata);
    const at = optionalTime(meta.bytes(1));
    if (at > endedAt) continue;
    if ((at && at < startedAt - MAX_START_SKEW_MS) || row.status !== DONE) return null;
    const groupId = meta.bytes(12);
    if (groupId?.length) {
      if (group && !group.equals(groupId)) return null;
      group ??= Buffer.from(groupId);
    } else hasUngroupedStep = true;
    if (isInput) {
      if (!at) return null;
      if (meta.count(33) === 1) {
        const appliedAt = optionalTime(meta.bytes(8));
        if (!expected || followup || !groupId?.length || appliedAt < at || appliedAt > endedAt) return null;
        followup = { at, appliedAt };
        continue;
      }
      if (Math.abs(at - startedAt) > MAX_START_SKEW_MS || firstStart < at || !requests.size) return null;
      if (followup && hasUngroupedStep) return null;
      const totals = summarizeRequests(db, requests, startedAt, endedAt, running);
      if (!totals) return null;
      const needsProof = followup || !totals.lastRequestAt || (!running && endedAt - totals.lastRequestAt > MAX_FINAL_DELAY_MS);
      if (needsProof && (totals.input !== expected?.input || totals.output !== expected?.output ||
          totals.cached !== expected?.cached || totals.cacheWrite !== expected?.cacheWrite)) return null;
      return totals;
    }
    const end = optionalTime(meta.bytes(7)) || optionalTime(meta.bytes(8));
    if (running && (!end || end > endedAt)) continue;
    if ((!at && !end) || (end && end <= startedAt) || end > endedAt + 250) return null;
    if (followup) {
      if (end <= followup.at) continue;
      if (!groupId?.length || !at || at > followup.at || end > followup.appliedAt) return null;
    }
    const raw = meta.bytes(9);
    if (running && !raw?.length) continue;
    if (!raw) return null;
    const usage = fields(raw);
    const key = requestId(usage) ?? `step:${row.idx}`;
    const counts = requestCounts(usage);
    const first = optionalTime(meta.bytes(6));
    const firstToken = first >= at && first < end ? first : 0;
    const prior = requests.get(key);
    if (!counts.some(Boolean) || (prior && (prior.counts.some((value, i) => value !== counts[i]) ||
      prior.started !== at || prior.ended !== end || prior.firstToken !== firstToken))) return null;
    requests.set(key, {
      index: Number(row.idx), started: at, firstToken, ended: end, checkpoint: row.step_type === CHECKPOINT, counts,
    });
    firstStart = Math.min(firstStart, at || end);
  }
  return null;
}

function nativeSource(sessionId: string) {
  if (!SESSION_ID.test(sessionId)) return null;
  for (const root of defaultNativeLogRoots()) {
    if (root.source !== "antigravity") continue;
    const file = join(dirname(root.path), "conversations", sessionId + ".db");
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isFile()) return { file, stat };
  }
  return null;
}

export function nativeUsageVersion(sessionId: string): string | null {
  try {
    const source = nativeSource(sessionId);
    if (!source) return null;
    const { file, stat } = source;
    const wal = lstatSync(file + "-wal", { throwIfNoEntry: false });
    const version = `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
    return wal?.isFile() ? `${version}:${wal.ino}:${wal.mtimeMs}:${wal.size}` : version;
  } catch {
    return null;
  }
}

function readNativeUsage(
  turn: NativeTurn, endedAt: number, running: boolean, expected?: UsageSnapshot,
): NativeTurnUsage | null {
  if (turn.sessionId === turn.agentId || !Number.isFinite(turn.startedAt) ||
      !Number.isFinite(endedAt) || endedAt <= turn.startedAt) return null;
  try {
    const source = nativeSource(turn.sessionId);
    if (!source) return null;
    const db = new DatabaseSync(source.file, { readOnly: true });
    try {
      return matchTurn(db, turn.startedAt, endedAt, running, expected);
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export function nativeRunningUsage(turn: NativeTurn, now: number): NativeTurnUsage | null {
  return readNativeUsage(turn, now, true);
}

export function nativeTurnUsage(turn: PendingTurnUsage, expected?: UsageSnapshot): NativeTurnUsage | null {
  return readNativeUsage(turn, turn.endedAt, false, expected);
}

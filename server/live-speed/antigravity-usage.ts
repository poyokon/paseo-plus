import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { defaultNativeLogRoots } from "../token-stats/parsers";
import { validStart } from "./buckets";
import type { LedgerOutputSpan, PendingTurnUsage } from "./ledger";
import { DEFAULT_MAX_TOK_PER_SEC, type UsageSnapshot } from "./turn-speed-meter";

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
}

interface NativeRequest {
  counts: number[];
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

function firstTokenTime(raw: Uint8Array | null): number {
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

function requestCounts(usage: ReturnType<typeof fields>): number[] {
  return [usage.count(2), usage.count(3), usage.count(5), usage.count(4)];
}

function fillGenerationTimes(db: DatabaseSync, requests: Map<string, NativeRequest>): void {
  const missing = new Set(Array.from(requests).filter(([id, r]) =>
    !id.startsWith("step:") && !r.firstToken && r.counts[1]).map(([id]) => id));
  if (!missing.size || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gen_metadata'").get()) return;
  const rows = db.prepare("SELECT CASE WHEN length(data) <= 65536 THEN data END AS data FROM gen_metadata ORDER BY idx DESC LIMIT 512");
  for (const row of rows.iterate()) {
    if (!(row.data instanceof Uint8Array)) continue;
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
  }
}

function decodeSpans(db: DatabaseSync, requests: Map<string, NativeRequest>, turn: PendingTurnUsage): LedgerOutputSpan[] | undefined {
  fillGenerationTimes(db, requests);
  const spans: LedgerOutputSpan[] = [];
  for (const request of Array.from(requests.values()).reverse()) {
    const output = request.counts[1]!;
    if (!output) continue;
    const start = request.firstToken || (request.checkpoint ? request.started : 0);
    const at = request.ended;
    if (start < request.started || start < turn.startedAt || at > turn.endedAt ||
        validStart(start, at) === null || output * 1_000 > DEFAULT_MAX_TOK_PER_SEC * (at - start) ||
        (spans.length && start < spans[spans.length - 1]!.at)) return undefined;
    spans.push({ start, at, output });
  }
  return spans.length ? spans : undefined;
}

function matchTurn(db: DatabaseSync, turn: PendingTurnUsage): NativeTurnUsage | null {
  const rows = db.prepare(`
    SELECT idx, step_type, status, CASE WHEN length(metadata) <= 65536 THEN metadata END AS metadata
    FROM steps WHERE step_type IN (?, ?, ?) ORDER BY idx DESC LIMIT 512
  `).iterate(USER_INPUT, PLANNER_RESPONSE, CHECKPOINT);
  const requests = new Map<string, NativeRequest>();
  let lastEnd = 0;
  let firstStart = Infinity;
  for (const row of rows) {
    if (!(row.metadata instanceof Uint8Array)) return null;
    const meta = fields(row.metadata);
    const at = timestamp(meta.bytes(1));
    if (!at) return null;
    if (at > turn.endedAt) continue;
    if (at < turn.startedAt - MAX_START_SKEW_MS || row.status !== DONE) return null;
    if (row.step_type === USER_INPUT) {
      if (Math.abs(at - turn.startedAt) > MAX_START_SKEW_MS || firstStart < at || !requests.size ||
          turn.endedAt - lastEnd > MAX_FINAL_DELAY_MS) return null;
      let input = 0, output = 0, cached = 0, cacheWrite = 0;
      for (const { counts } of requests.values()) {
        input += counts[0]!;
        output += counts[1]!;
        cached += counts[2]!;
        cacheWrite += counts[3]!;
      }
      if (![input, output, cached, cacheWrite].every(Number.isSafeInteger)) return null;
      const totals: NativeTurnUsage = { input, output, cached, cacheWrite };
      try {
        const spans = decodeSpans(db, requests, turn);
        if (spans) totals.spans = spans;
      } catch {
        return totals;
      }
      return totals;
    }
    const end = timestamp(meta.bytes(7) ?? meta.bytes(8));
    const raw = meta.bytes(9);
    if (!raw || end < at || end <= turn.startedAt || end > turn.endedAt + 250) return null;
    const usage = fields(raw);
    const key = requestId(usage) ?? `step:${row.idx}`;
    const counts = requestCounts(usage);
    const firstToken = firstTokenTime(meta.bytes(6));
    const prior = requests.get(key);
    if (!counts.some(Boolean) || (prior && (prior.counts.some((value, i) => value !== counts[i]) ||
      prior.started !== at || prior.ended !== end || prior.firstToken !== firstToken))) return null;
    requests.set(key, { started: at, firstToken, ended: end, checkpoint: row.step_type === CHECKPOINT, counts });
    firstStart = Math.min(firstStart, at);
    lastEnd = Math.max(lastEnd, end);
  }
  return null;
}

export function nativeTurnUsage(turn: PendingTurnUsage): NativeTurnUsage | null {
  if (turn.sessionId === turn.agentId || !SESSION_ID.test(turn.sessionId)) return null;
  for (const root of defaultNativeLogRoots()) {
    if (root.source !== "antigravity") continue;
    const file = join(dirname(root.path), "conversations", turn.sessionId + ".db");
    try {
      if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return matchTurn(db, turn);
      } finally {
        db.close();
      }
    } catch {
      return null;
    }
  }
  return null;
}

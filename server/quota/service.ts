import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { QUOTA_FRESH_MS, readQuotaRpc, type QuotaAccount, type QuotaSnapshot, type QuotaWindow } from "../../shared/quota";
import { pluginDataDir } from "../data-dir";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const FRESH_MS = 5 * MINUTE;
const SAMPLE_MS = 10 * MINUTE;
const IDLE_MS = 30 * MINUTE;
const RESET_TOLERANCE_MS = 2 * MINUTE;
const RETAIN_MS = 14 * 24 * HOUR;
const MAX_ACCOUNTS = 16;
const MAX_POINTS = 3000;

const providerIdSchema = z.string().regex(/^[\w.:-]{1,80}$/);
const timestamp = z.number().int().nonnegative();
const hostTime = z.union([z.string().max(80), timestamp]).nullish();
const usageList = z.object({
  fetchedAt: hostTime,
  providers: z.array(z.unknown()),
});
const usageRow = z.object({
  providerId: providerIdSchema,
  displayName: z.string().min(1).max(400),
  status: z.enum(["available", "unavailable", "error"]),
  planLabel: z.string().max(200).nullish(),
  fetchedAt: hostTime,
  windows: z.array(z.unknown()).nullish(),
});
const usageWindow = z.object({
  id: z.string().min(1).max(160),
  label: z.string().max(400).optional(),
  summary: z.boolean().optional(),
  usedPct: z.number().finite().nullish(),
  remainingPct: z.number().finite().nullish(),
  resetsAt: hostTime,
});

const savedPoint = z.object({
  id: z.string().regex(/^[a-f0-9]{32}$/),
  at: timestamp,
  pct: z.number().min(0).max(1000).nullable(),
  resetsAt: timestamp.nullable(),
});
const savedAccount = z.object({
  key: z.string().regex(/^[\w.:-]{1,80}:[a-f0-9]{32}$/),
  points: z.array(z.unknown()),
});
const savedFile = z.object({ version: z.literal(1), accounts: z.array(z.unknown()) });
type StoredPoint = z.infer<typeof savedPoint>;
type UsageWindow = z.infer<typeof usageWindow>;
type UsageApi = { providers?: { listUsage?: () => Promise<unknown> } };

const sources: ReadonlyMap<string, string> = new Map([
  ["antigravity", "Antigravity"], ["gemini", "Gemini"], ["codex", "Codex"],
  ["claude", "Claude"], ["copilot", "Copilot"], ["cursor", "Cursor"],
  ["grok", "Grok"], ["kimi", "Kimi"], ["minimax", "MiniMax"],
  ["opencode", "OpenCode"], ["opencode-go", "OpenCode Go"], ["zai", "Z.ai"],
]);

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

function maskedAccount(displayName: string): string | null {
  const identity = /\(([^()]+)\)\s*$/.exec(displayName)?.[1]?.trim() || displayName.trim();
  const email = /([\p{L}\p{N}._+%-]+)@([\p{L}\p{N}.-]+)/u.exec(identity);
  if (email) return `${Array.from(email[1])[0]}***@${Array.from(email[2])[0]}***`;
  const initial = /^[\p{L}\p{N}]/u.exec(identity)?.[0];
  return initial ? `${initial}***` : null;
}

function safeLabel(value: string | null | undefined, max: number): string | null {
  const label = value?.trim().slice(0, max);
  return label && !value?.includes("@") ? label.replace(/[\p{Cc}\p{Cf}]/gu, "") : null;
}

function timeOf(value: z.infer<typeof hostTime>): number | null {
  const at = typeof value === "string" ? Date.parse(value) : value;
  return typeof at === "number" && Number.isSafeInteger(at) && at >= 0 ? at : null;
}

function percent(value: number): number {
  return Math.min(1000, Math.max(0, value));
}

const TIMED_OUT = Symbol("quota timeout");

async function waitFor<T>(task: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<typeof TIMED_OUT>(resolve => { timer = setTimeout(() => resolve(TIMED_OUT), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function updatePoint(points: StoredPoint[], next: StoredPoint): StoredPoint {
  const last = points.findLast(point => point.id === next.id);
  if (last) {
    if (next.at < last.at) return last;
    if (last.resetsAt !== null) {
      if (next.resetsAt === null && next.at < last.resetsAt) {
        next.resetsAt = last.resetsAt;
      } else if (next.resetsAt !== null) {
        const shift = next.resetsAt - last.resetsAt;
        if (shift < -RESET_TOLERANCE_MS) return last;
        if (Math.abs(shift) <= RESET_TOLERANCE_MS) next.resetsAt = last.resetsAt;
      }
    }
    if (next.at === last.at && next.resetsAt === last.resetsAt) {
      last.pct = next.pct;
      return last;
    }
  }
  points.push(next);
  return next;
}

function windowDuration(id: string): number | null {
  const period = id.split(":").at(-1)!;
  if (/^(five_hour|5h)$/.test(period)) return 5 * HOUR;
  if (/^(weekly(?:_.*)?|7d)$/.test(period)) return 168 * HOUR;
  const seconds = /^(\d{1,9})s$/.exec(period);
  return seconds && Number(seconds[1]) > 0 ? Number(seconds[1]) * 1000 : null;
}

function trend(points: readonly StoredPoint[], latest: StoredPoint, now: number, id: string) {
  const series = points.filter(point => point.id === latest.id);
  const previousInstance = series.findLastIndex(point => point.resetsAt !== latest.resetsAt);
  const durationMs = windowDuration(id);
  const reset = latest.resetsAt;
  const start = reset !== null && durationMs ? Math.max(0, reset - durationMs) : null;
  const active = series.slice(previousInstance + 1).flatMap(({ at, pct }) => pct === null ? [] : [{ at, pct }]);
  let pacePctPerHour: number | null = null;
  let projectedDepleteAt: number | null = null;

  if (latest.pct !== null && now - latest.at <= QUOTA_FRESH_MS && (latest.resetsAt === null || now < latest.resetsAt)) {
    let previousPct = latest.pct;
    for (let i = active.length - 2; i >= 0; i--) {
      const point = active[i];
      const elapsed = latest.at - point.at;
      if (elapsed > 6 * HOUR || point.pct > previousPct) break;
      previousPct = point.pct;
      if (elapsed >= 30 * MINUTE) {
        if (point.pct < latest.pct) pacePctPerHour = (latest.pct - point.pct) * HOUR / elapsed;
        break;
      }
    }
    if (pacePctPerHour !== null && latest.pct < 100 && latest.resetsAt !== null) {
      const at = Math.round(latest.at + (100 - latest.pct) * HOUR / pacePctPerHour);
      if (at < latest.resetsAt) projectedDepleteAt = at;
    }
  }

  const fresh = now - latest.at <= QUOTA_FRESH_MS && (reset === null || now < reset);
  const used = latest.pct;
  const pace = start !== null && durationMs && reset && reset > now
    ? Math.max(0, Math.min(1, (now - start) / durationMs)) : null;
  let projectedPct: number | null = null;
  if (durationMs && durationMs > 24 * HOUR) {
    pacePctPerHour = projectedDepleteAt = null;
    if (fresh && start !== null && reset && used !== null && latest.at - start >= durationMs / 10) {
      const estimate = used * durationMs / (latest.at - start);
      if (estimate > 100 && used < 100) projectedDepleteAt = Math.round(start + durationMs * 100 / estimate);
      else if (used < 100) projectedPct = estimate;
    }
  } else if (reset && pacePctPerHour && used !== null && used < 100 && !projectedDepleteAt) {
    projectedPct = Math.min(100, used + pacePctPerHour * (reset - latest.at) / HOUR);
  }
  const history = active.length <= 60 ? active : Array.from({ length: 60 }, (_, i) => active[Math.round(i * (active.length - 1) / 59)]);
  const tone: QuotaWindow["tone"] = !fresh || used === null ? "neutral" : used > 90 ? "danger" : used >= 70 ? "warning" : "ok";
  const span: [number, number] = [start ?? history[0]?.at ?? latest.at, reset ?? now];
  return { history, pacePctPerHour, projectedDepleteAt, projectedPct, readingAt: latest.at, span, durationMs, pace, tone,
    alarm: fresh && (projectedDepleteAt !== null || (used ?? 0) >= 100),
    ahead: fresh && pace !== null && (used ?? 0) > pace * 100 + 1 };

}

function toWindow(input: UsageWindow, points: StoredPoint[], at: number, now: number): QuotaWindow {
  const used = input.usedPct ?? (input.remainingPct == null ? null : 100 - input.remainingPct);
  const latest = updatePoint(points, {
    id: hash(input.id),
    at,
    pct: used === null ? null : percent(used),
    resetsAt: timeOf(input.resetsAt),
  });
  return {
    id: input.id,
    label: safeLabel(input.label, 160) ?? "",
    summary: input.summary === true,
    usedPct: latest.pct,
    remainingPct: latest.pct === null ? null : Math.max(0, 100 - latest.pct),
    resetsAt: latest.resetsAt,
    ...trend(points, latest, now, input.id),
  };
}

export class QuotaService {
  private readonly directory: string;
  private readonly now: () => number;
  private readonly pointsByAccount = new Map<string, StoredPoint[]>();
  private accounts: QuotaAccount[] = [];
  private error: string | null = null;
  private loadingHistory: Promise<void> | undefined;
  private persisted: string | undefined;
  private hasHistoryFile = false;
  private inFlight: Promise<void> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastAttemptAt = -Infinity;
  private lastPageAt = -Infinity;
  private paseo: unknown;
  private closed = false;

  constructor({ directory = pluginDataDir(), now = Date.now } = {}) {
    this.directory = directory;
    this.now = now;
  }

  async read(paseo: unknown, forceRefresh = false): Promise<QuotaSnapshot> {
    if (!this.closed) {
      this.paseo = paseo;
      this.lastPageAt = this.now();
      if (forceRefresh || this.lastPageAt - this.lastAttemptAt >= FRESH_MS) this.startRefresh();
      this.schedule();
      if (this.inFlight) await waitFor(this.inFlight, 4000);
    }
    const generatedAt = this.now();
    return {
      generatedAt,
      refreshing: this.inFlight !== undefined,
      error: this.error,
      accounts: this.accounts.map(account => ({
        ...account,
        windows: account.windows.map(quota => {
          const expired = quota.resetsAt !== null && quota.resetsAt <= generatedAt;
          const stale = expired || generatedAt - quota.readingAt > QUOTA_FRESH_MS;
          const failed = account.status !== "available" || this.error !== null;
          if (stale || (failed && quota.alarm)) {
            return { ...quota, tone: "neutral" as const, ahead: false, alarm: false, pacePctPerHour: null, projectedDepleteAt: null, projectedPct: null };
          }
          return quota;
        }),
      })),
    };
  }

  private schedule(): void {
    clearTimeout(this.timer);
    const idleAt = this.lastPageAt + IDLE_MS;
    const now = this.now();
    if (this.closed || now >= idleAt) {
      this.timer = undefined;
      this.paseo = undefined;
      return;
    }
    const nextSample = this.lastAttemptAt + SAMPLE_MS;
    const dueAt = Math.min(this.inFlight && nextSample <= now ? now + SAMPLE_MS : nextSample, idleAt);
    this.timer = setTimeout(() => {
      if (!this.closed && this.now() < this.lastPageAt + IDLE_MS) this.startRefresh();
      this.schedule();
    }, Math.max(0, dueAt - now));
    const timer = this.timer as number | NodeJS.Timeout;
    if (typeof timer !== "number") timer.unref?.();
  }

  private startRefresh(): void {
    if (this.inFlight) return;
    this.lastAttemptAt = this.now();
    this.inFlight = this.refresh(this.paseo).finally(() => { this.inFlight = undefined; });
  }

  private async refresh(paseo: unknown): Promise<void> {
    let payload: unknown;
    try {
      const providers = (paseo as UsageApi | null | undefined)?.providers;
      if (typeof providers?.listUsage !== "function") {
        this.error = "当前 Paseo 宿主不支持读取 Provider 额度";
        return;
      }
      payload = await waitFor(providers.listUsage(), 20_000);
      if (payload === TIMED_OUT) {
        this.error = "读取 Provider 额度超时";
        return;
      }
    } catch (error) {
      this.error = error instanceof Error && /update the host to list provider usage/i.test(error.message)
        ? "当前 Paseo 宿主不支持读取 Provider 额度"
        : "读取 Provider 额度失败";
      return;
    }

    const list = usageList.safeParse(payload);
    const rows = list.success ? list.data.providers.flatMap(row => {
      const parsed = usageRow.safeParse(row);
      return parsed.success ? [parsed.data] : [];
    }) : [];
    if (!list.success || (list.data.providers.length > 0 && rows.length === 0)) {
      this.error = "Provider 额度响应格式无效";
      return;
    }

    await (this.loadingHistory ??= this.loadHistory());
    const now = this.now();
    const cutoff = now - RETAIN_MS;
    this.pruneHistory(cutoff);
    const listedAt = timeOf(list.data.fetchedAt) ?? now;
    const previous = new Map(this.accounts.map(account => [account.key, account]));
    const accounts = new Map<string, QuotaAccount>();
    for (const row of rows) {
      const { providerId, status } = row;
      const key = `${providerId}:${hash(row.displayName)}`;
      if (accounts.has(key) || accounts.size >= MAX_ACCOUNTS) continue;
      const held = previous.get(key);
      const fetchedAt = Math.min(now, timeOf(row.fetchedAt) ?? listedAt);
      const source = sources.get(providerId) ?? providerId.slice(0, 60);
      const account: QuotaAccount = {
        key, providerId, status,
        source,
        maskedAccount: row.displayName.trim().toLowerCase() === source.toLowerCase() ? null : maskedAccount(row.displayName),
        plan: safeLabel(row.planLabel, 60) ?? held?.plan ?? null,
        fetchedAt,
        windows: held?.windows ?? [],
      };
      if (status === "available" && (!held?.windows.length || fetchedAt >= (held.fetchedAt ?? 0))) {
        const points = this.pointsByAccount.get(key) ?? [];
        const windows = new Map<string, QuotaWindow>();
        for (const raw of row.windows ?? []) {
          const parsed = usageWindow.safeParse(raw);
          if (!parsed.success || windows.has(parsed.data.id)) continue;
          windows.set(parsed.data.id, toWindow(parsed.data, points, fetchedAt, now));
          if (windows.size >= 16) break;
        }
        account.windows = [...windows.values()];
        if (points.length) this.pointsByAccount.set(key, points);
      } else {
        account.fetchedAt = held?.fetchedAt ?? fetchedAt;
      }
      accounts.set(key, account);
    }
    this.accounts = [...accounts.values()];
    this.error = null;
    this.pruneHistory(cutoff);
    try {
      await this.saveHistory();
    } catch {
      this.error = "额度已读取，历史保存失败";
    }
  }

  private pruneHistory(cutoff: number): void {
    for (const [key, points] of this.pointsByAccount) {
      const retained = points.filter(point => point.at >= cutoff)
        .sort((a, b) => a.at - b.at).slice(-MAX_POINTS);
      if (retained.length) this.pointsByAccount.set(key, retained);
      else this.pointsByAccount.delete(key);
    }
    const ranked = [...this.pointsByAccount].sort(([, a], [, b]) => b.at(-1)!.at - a.at(-1)!.at);
    for (const [key] of ranked.slice(MAX_ACCOUNTS)) this.pointsByAccount.delete(key);
  }

  private async loadHistory(): Promise<void> {
    const file = join(this.directory, "quota-history.json");
    try {
      const directory = await lstat(this.directory);
      if (!directory.isDirectory()) return;
      const stat = await lstat(file);
      if (!stat.isFile()) return;
      this.hasHistoryFile = true;
      if (stat.size > 8 * 1024 * 1024) return;
      const content = await readFile(file, "utf8");
      const saved = savedFile.safeParse(JSON.parse(content));
      if (!saved.success) return;
      if ((stat.mode & 0o777) === 0o600 && (directory.mode & 0o777) === 0o700) this.persisted = content;
      const now = this.now();
      for (const raw of saved.data.accounts) {
        const account = savedAccount.safeParse(raw);
        if (!account.success) continue;
        const points = account.data.points.flatMap(rawPoint => {
          const point = savedPoint.safeParse(rawPoint);
          return point.success && point.data.at <= now ? [point.data] : [];
        });
        this.pointsByAccount.set(account.data.key, points);
      }
    } catch {
      // An unreadable or malformed history does not block live quota reads.
    }
  }

  private async saveHistory(): Promise<void> {
    if (!this.pointsByAccount.size && !this.hasHistoryFile) return;
    const content = JSON.stringify({
      version: 1,
      accounts: [...this.pointsByAccount].map(([key, points]) => ({ key, points })),
    });
    if (this.persisted === content) return;
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(this.directory)).isDirectory()) throw new Error("Invalid quota history directory");
    await chmod(this.directory, 0o700);
    const temporary = join(this.directory, `quota-history.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
      await rename(temporary, join(this.directory, "quota-history.json"));
      this.hasHistoryFile = true;
      this.persisted = content;
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    this.paseo = undefined;
    await this.inFlight;
  }
}

export function registerQuota(server: PluginServerContext): () => Promise<void> {
  const service = new QuotaService();
  server.handle(readQuotaRpc, ({ forceRefresh }, { paseo }) => service.read(paseo, forceRefresh));
  return () => service.close();
}

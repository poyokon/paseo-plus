import { statsTimeZoneSchema, type StatsMetrics, type StatsTool } from "../../shared/observatory-stats";

export type StatsHour = StatsMetrics & { hour: string };

export interface StatsIdentity { provider?: string; model?: string }

export type StatsAttribution = StatsMetrics & StatsIdentity & { agentId: string; hour: string; lastActiveAt: string };

export interface StatsToolHour { hour: string; tools: StatsTool[]; kinds?: StatsTool[] }
export type StatsAgentMetadata = Partial<Pick<StatsDirectoryAgent, "provider" | "model" | "projectKey" | "projectName" | "title">>;
export interface StatsAgentRecord extends StatsAgentMetadata {
  activeIdentity?: StatsIdentity;
  maxTurnIdentity?: StatsIdentity;
  agentId: string; lastKey: string | null; maxTurnMs: number; maxTurnAt: string | null; updatedAt: number;
}
export interface StatsDirectoryAgent {
  id: string; createdAt: string; provider: string; model: string | null; parentAgentId: string | null;
  projectKey: string; projectName: string; status: string; archivedAt: string | null; title: string | null;
  requiresAttention: boolean; attentionReason: string | null; pendingPermissions: number; activeTurn: boolean;
  contextUsed: number | null; contextMax: number | null;

}

export const STATS_HOUR_MS = 3_600_000;
export const STATS_DAY_MS = 86_400_000;
export const statsHour = (at: number): string => new Date(Math.floor(at / STATS_HOUR_MS) * STATS_HOUR_MS).toISOString();
export const statsDay = (at: number): string => new Date(at).toISOString().slice(0, 10);

export const statsDayText = (day: number): string => new Date(day * STATS_DAY_MS).toISOString().slice(0, 10);

export interface StatsZone { readonly name: string | null; offsetAt(at: number): number }

export const statsLocalDay = (at: number, zone: StatsZone): number => Math.floor((at + zone.offsetAt(at)) / STATS_DAY_MS);

export const statsLocalHour = (at: number, zone: StatsZone): number => new Date(at + zone.offsetAt(at)).getUTCHours();
const SLOT_MS = 15 * 60_000, SLOTS_PER_DAY = STATS_DAY_MS / SLOT_MS, MAX_ZONES = 8, MAX_CACHED = 20_000;
interface ZoneTable { offset(at: number): number | null }
const tables = new Map<string, ZoneTable | null>();

function wallOffset(format: Intl.DateTimeFormat, at: number): number | null {
  try {
    const part: Record<string, number> = {};
    for (const { type, value } of format.formatToParts(at)) if (type !== "literal") part[type] = Number(value);
    const offset = Date.UTC(part.year, part.month - 1, part.day, part.hour % 24, part.minute, part.second) - Math.floor(at / 1000) * 1000;
    return Number.isFinite(offset) && Math.abs(offset) <= 18 * STATS_HOUR_MS ? offset : null;
  } catch { return null; }
}

function createTable(timeZone: string): ZoneTable | null {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-US", { timeZone, calendar: "gregory", numberingSystem: "latn", hourCycle: "h23",
      year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
  } catch { return null; }
  if (wallOffset(format, Date.now()) === null) return null;
  const slots = new Map<number, number | null>(), days = new Map<number, number | null>();
  const slot = (index: number): number | null => {
    if (!slots.has(index)) { if (slots.size >= MAX_CACHED) slots.clear(); slots.set(index, wallOffset(format, index * SLOT_MS)); }
    return slots.get(index)!;
  };
  return { offset: at => {
    const day = Math.floor(at / STATS_DAY_MS);
    if (!days.has(day)) {
      if (days.size >= MAX_CACHED) days.clear();
      const start = slot(day * SLOTS_PER_DAY), end = slot((day + 1) * SLOTS_PER_DAY);
      days.set(day, start !== null && start === end ? start : null);
    }
    return days.get(day) ?? slot(Math.floor(at / SLOT_MS));
  } };
}

function zoneTable(timeZone: string): ZoneTable | null {
  if (!statsTimeZoneSchema.safeParse(timeZone).success) return null;
  if (tables.has(timeZone)) { const table = tables.get(timeZone)!; tables.delete(timeZone); tables.set(timeZone, table); return table; }
  const table = createTable(timeZone);
  tables.set(timeZone, table);
  while (tables.size > MAX_ZONES) tables.delete(tables.keys().next().value!);
  return table;
}

export function statsZone(utcOffsetMinutes: number, timeZone?: string | null, now = Date.now()): StatsZone {
  const fixed = utcOffsetMinutes * 60_000, table = timeZone ? zoneTable(timeZone) : null;
  if (!timeZone || !table || table.offset(now) !== fixed) return { name: null, offsetAt: () => fixed };
  return { name: timeZone, offsetAt: at => table.offset(at) ?? fixed };
}

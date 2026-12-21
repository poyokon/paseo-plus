import {
  type FingerprintTargetSummary,
  type ProbeResult,
} from "../../shared/fingerprint";
import { localTime } from "../observatory/local-time";
import type { Tone } from "../ui/tokens";

export type UptimeSlot = ProbeResult | null;

export const OVERVIEW_SLOT_COUNT = 35;

export function buildUptimeSlots(history: readonly ProbeResult[], slotCount: number): UptimeSlot[] {
  const count = Math.max(0, Math.floor(slotCount));
  if (count === 0) return [];
  const recent = history.slice(0, count).reverse();
  const padding = Math.max(0, count - recent.length);
  return [...Array<null>(padding).fill(null), ...recent];
}

export function computeUptimeRate(history: readonly ProbeResult[], slotCount: number): number | null {
  const count = Math.max(0, Math.floor(slotCount));
  const recent = count === 0 ? [] : history.slice(0, count);
  if (recent.length === 0) return null;
  const normal = recent.filter((item) => item.status === "normal").length;
  return Math.round((normal / recent.length) * 1000) / 10;
}

export function formatUptimeRate(rate: number | null): string {
  if (rate === null) return "—";
  return Number.isInteger(rate) ? `${rate}%` : `${rate.toFixed(1)}%`;
}

export function statusTone(status: FingerprintTargetSummary["status"] | ProbeResult["status"]): Tone {
  if (status === "normal") return "success";
  if (status === "warn") return "warning";
  if (status === "drift") return "danger";
  if (status === "running") return "info";
  return "muted";
}

export function formatProbeTime(at: number): string {
  return localTime(at);
}

export function summarizeOverview(items: readonly FingerprintTargetSummary[]) {
  const active = items.filter(item => item.target.enabled);
  const counts = { normal: 0, warn: 0, drift: 0, error: 0, running: 0, uncalibrated: 0 };
  const recent: ProbeResult[] = [];
  let sampleCount = 0;
  let latestAt: number | null = null;
  for (const item of active) {
    counts[item.status]++;
    sampleCount += item.history.length;
    recent.push(...item.history.slice(0, OVERVIEW_SLOT_COUNT));
    for (const result of item.history) {
      if (latestAt === null || result.at > latestAt) latestAt = result.at;
    }
  }
  const summary = (tone: Tone, title: string) => ({
    tone, title, normalCount: counts.normal, activeCount: active.length, totalCount: items.length,
    calibratedCount: items.filter(item => item.baselineCount > 0).length,
    warnCount: counts.warn, driftCount: counts.drift, errorCount: counts.error,
    uncalibratedCount: counts.uncalibrated, sampleCount, latestAt,
    uptimeRate: computeUptimeRate(recent, recent.length),
  });
  if (!active.length) return summary("muted", "暂无启用的监控目标");
  if (counts.drift) return summary("danger", `${counts.drift} 个目标确认偏离`);
  if (counts.warn) return summary("warning", `${counts.warn} 个目标单次偏离`);
  if (counts.error) return summary("muted", `${counts.error} 个目标探测失败`);
  if (counts.running) return summary("info", `${counts.running} 个目标探测中`);
  if (counts.uncalibrated === active.length) return summary("muted", "等待录制基准");
  if (counts.uncalibrated) return summary("muted", `${counts.uncalibrated} 个目标未录基准`);
  return summary("success", "全部正常");
}

export type OverviewSummary = ReturnType<typeof summarizeOverview>;

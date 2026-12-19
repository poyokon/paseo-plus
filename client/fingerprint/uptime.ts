import {
  FINGERPRINT_HISTORY_LIMIT,
  type FingerprintTargetSummary,
  type ProbeResult,
} from "../../shared/fingerprint";
import type { Tone } from "../ui/tokens";

export type UptimeSlot = ProbeResult | null;

export interface OverviewSummary {
  tone: Tone;
  title: string;
  detail: string;
  normalCount: number;
  activeCount: number;
  uptimeRate: number | null;
}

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
  return new Date(at).toLocaleString(undefined, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function summarizeOverview(items: readonly FingerprintTargetSummary[]): OverviewSummary {
  const active = items.filter((item) => item.target.enabled);
  if (active.length === 0) {
    return {
      tone: "muted",
      title: "暂无启用的监控目标",
      detail: "在插件设置的「会话指纹」中添加或启用目标",
      normalCount: 0,
      activeCount: 0,
      uptimeRate: null,
    };
  }
  let normalCount = 0;
  let warnCount = 0;
  let driftCount = 0;
  let errorCount = 0;
  let runningCount = 0;
  let uncalibratedCount = 0;
  const combinedHistory: ProbeResult[] = [];
  for (const item of active) {
    combinedHistory.push(...item.history.slice(0, FINGERPRINT_HISTORY_LIMIT));
    if (item.status === "normal") normalCount++;
    else if (item.status === "warn") warnCount++;
    else if (item.status === "drift") driftCount++;
    else if (item.status === "error") errorCount++;
    else if (item.status === "running") runningCount++;
    else uncalibratedCount++;
  }
  const uptimeRate = computeUptimeRate(combinedHistory, combinedHistory.length);
  const rateSuffix = uptimeRate === null ? "" : ` · 近期正常率 ${formatUptimeRate(uptimeRate)}`;
  const detail = `${normalCount}/${active.length} 正常${rateSuffix}`;
  if (driftCount > 0) return { tone: "danger", title: `${driftCount} 个目标确认偏离`, detail, normalCount, activeCount: active.length, uptimeRate };
  if (warnCount > 0) return { tone: "warning", title: `${warnCount} 个目标单次偏离`, detail, normalCount, activeCount: active.length, uptimeRate };
  if (errorCount > 0) return { tone: "muted", title: `${errorCount} 个目标探测失败`, detail, normalCount, activeCount: active.length, uptimeRate };
  if (runningCount > 0) return { tone: "info", title: `${runningCount} 个目标探测中`, detail, normalCount, activeCount: active.length, uptimeRate };
  if (uncalibratedCount === active.length) return { tone: "muted", title: "等待录制基准", detail: `0/${active.length} 已校准`, normalCount, activeCount: active.length, uptimeRate };
  if (uncalibratedCount > 0) return { tone: "muted", title: `${uncalibratedCount} 个目标未录基准`, detail, normalCount, activeCount: active.length, uptimeRate };
  return { tone: "success", title: "全部正常", detail, normalCount, activeCount: active.length, uptimeRate };
}

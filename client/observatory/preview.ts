import type { PluginTheme } from "@getpaseo/plugin";
import type { QuotaSnapshot, QuotaWindow } from "../../shared/quota";
import { addTokenCounts, emptyTokenCounts, tokenTotal, type TokenStatsSnapshot } from "../../shared/token-stats";

export const previewThemes: Record<"light" | "dark", PluginTheme> = {
  light: { colors: {
    surface0: "#ffffff", surface1: "#f6f7f9", surface2: "#e9edf4", border: "#cbd3df",
    foreground: "#172033", foregroundMuted: "#495770", accent: "#2459c3", accentForeground: "#ffffff",
    statusSuccess: "#217039", statusWarning: "#895100", statusDanger: "#aa2342",
  } },
  dark: { colors: {
    surface0: "#171b24", surface1: "#202633", surface2: "#2e394c", border: "#48566c",
    foreground: "#edf3ff", foregroundMuted: "#b6c2d8", accent: "#8db6ff", accentForeground: "#172033",
    statusSuccess: "#78d292", statusWarning: "#ffc069", statusDanger: "#ffa0af",
  } },
};


const hour = 3600000;
function sampleWindow(now: number, hours: number, used: number, summary = true): QuotaWindow {
  const durationMs = hours * hour;
  const start = now - durationMs / 2;
  const resetsAt = start + durationMs;
  const projectedDepleteAt = used > 50 ? Math.round(start + durationMs * 50 / used) : null;
  return { id: String(hours) + "-" + used, label: summary ? hours === 5 ? "5 小时" : "7 天" : "模型 Beta",
    summary, durationMs, usedPct: used, remainingPct: 100 - used, resetsAt, span: [start, resetsAt], pace: 0.5,
    readingAt: now, ahead: used > 51, alarm: projectedDepleteAt !== null, tone: used > 70 ? "warning" : "ok",
    history: Array.from({ length: 21 }, (_, i) => ({ at: start + i * durationMs / 40, pct: Math.round(used * (i / 20) ** 1.4) })),
    pacePctPerHour: null, projectedDepleteAt, projectedPct: projectedDepleteAt ? null : used * 2 };
}

export function sampleQuota(now: number): QuotaSnapshot {
  return { generatedAt: now, refreshing: false, error: null, accounts: [{
    key: "demo", source: "Codex · 示例", providerId: "codex", maskedAccount: null, plan: "Pro", status: "available",
    fetchedAt: now, windows: [sampleWindow(now, 5, 71), sampleWindow(now, 168, 36), sampleWindow(now, 168, 21, false)],
  }] };
}

export function sampleTokens(data: TokenStatsSnapshot): TokenStatsSnapshot {
  const series = (data.recent && data.daily.length < 14 ? data.recent : data.daily).map(({ day }, i) => {
    const calls = 25 + (i * 17) % 46;
    return { day, calls, input: calls * 920, output: calls * 410, cacheRead: calls * 3900,
      cacheWrite: calls * 275, reasoning: calls * 120, genOutput: calls * 410, genMs: calls * (4500 + i % 4 * 650) };
  });
  const daily = series.slice(-data.daily.length);
  const totals = daily.reduce((sum, row) => addTokenCounts(sum, row), emptyTokenCounts());
  const peak = daily.reduce((a, b) => a.calls > b.calls ? a : b);
  return { ...data, totals, daily, recent: series.slice(-14), speed: { p50: 77, p90: 91 }, paseoShare: 0.86,
    previous: { ...totals, calls: totals.calls + 20, output: Math.floor(totals.output * 0.8) },
    records: { ...data.records, peakDay: { day: peak.day, total: tokenTotal(peak) } } };
}

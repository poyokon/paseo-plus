import type { FingerprintOverview, FingerprintTargetSummary, ProbeResult } from "../../shared/fingerprint";
import type { PluginTheme } from "@getpaseo/plugin";
import { addStatsMetrics, emptyStatsMetrics, type StatsSnapshot } from "../../shared/observatory-stats";
import { quotaTone, type QuotaSnapshot, type QuotaWindow } from "../../shared/quota";
import { addTokenCounts, emptyTokenCounts, tokenTotal, type TokenStatsSnapshot } from "../../shared/token-stats";

export const PREVIEW_SERVER_ID = "srv_paseopreview";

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

export function sampleFingerprint(now: number): FingerprintOverview {
  const examples: [string, FingerprintTargetSummary["target"]["backend"], ProbeResult["status"] | "uncalibrated"][] = [
    ["GPT Alpha", "codex-cli", "normal"], ["Claude Beta", "antigravity-cli", "warn"],
    ["Gemini Gamma", "antigravity-cli", "drift"], ["Qwen Delta", "openai-compatible", "error"],
    ["DeepSeek Nova", "openai-compatible", "uncalibrated"], ["GPT Orion", "codex-cli", "normal"],
  ];
  return { items: examples.map(([model, backend, status], index) => {
    const target = { model, backend, effort: index % 2 ? "medium" as const : "high" as const, enabled: true, sessionProvider: "" };
    if (status === "uncalibrated") return { target, status, baselineCount: 0, threshold: null, history: [] };
    const history = Array.from({ length: index === 5 ? 14 : 35 }, (_, i): ProbeResult => {
      const state = i === 0 ? status : i === 1 && status === "drift" ? "warn"
        : (i + index * 5) % 23 === 0 ? "error" : (i + index * 3) % 13 === 0 ? "warn" : "normal";
      return { at: now - index * 60000 - i * hour, status: state, closestTarget: null,
        distance: state === "error" ? null : state === "normal" ? 0.12 + i % 7 * 0.013 : 0.47 + index * 0.03,
        error: state === "error" ? "backend" : null };
    });
    return { target, status, baselineCount: 5, threshold: 0.36, history };
  }) };
}

function sampleWindow(now: number, hours: number, used: number, summary = true): QuotaWindow {
  const durationMs = hours * hour;
  const start = now - durationMs / 2;
  const resetsAt = start + durationMs;
  const projectedDepleteAt = used > 50 ? Math.round(start + durationMs * 50 / used) : null;
  return { id: String(hours) + "-" + used, label: summary ? hours === 5 ? "5 小时" : "7 天" : "模型 Beta",
    summary, durationMs, usedPct: used, remainingPct: 100 - used, resetsAt, span: [start, resetsAt], pace: 0.5,
    readingAt: now, ahead: used > 51, alarm: projectedDepleteAt !== null, tone: quotaTone(used, false),
    history: Array.from({ length: 21 }, (_, i) => ({ at: start + i * durationMs / 40, pct: Math.round(used * (i / 20) ** 1.4) })),
    pacePctPerHour: null, projectedDepleteAt, projectedPct: projectedDepleteAt ? null : used * 2 };
}

export function sampleQuota(now: number): QuotaSnapshot {
  const previous = now - hour;
  return { generatedAt: now, refreshing: false, error: null, accounts: [{
    key: "demo", source: "Codex · 示例", providerId: "codex", maskedAccount: null, plan: "Pro", status: "available",
    fetchedAt: now, windows: [sampleWindow(now, 5, 71), sampleWindow(now, 168, 36), sampleWindow(now, 168, 21, false)],
  }, {
    key: "previous", source: "Antigravity", providerId: "antigravity", maskedAccount: "a***@example.com",
    plan: "Pro", status: "available", fetchedAt: previous,
    windows: [36, 76, 95].map((used, i) => ({
      ...sampleWindow(previous, 168, used), label: ["Gemini Pro", "Gemini Flash", "Claude"][i],
      alarm: false, ahead: false,
    })),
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

export function sampleStats(data: StatsSnapshot): StatsSnapshot {
  const metric = (turns: number, i: number) => ({
    ...emptyStatsMetrics(), turns, sessions: Math.ceil(turns / 4), completed: turns - i, failed: i,
    runSamples: turns, runMs: turns * (34000 + i * 3500), busyMs: turns * 24000, peakParallel: 4,
    filesChanged: turns, toolCalls: turns * (i + 2), toolFailures: i, linesAdded: turns * 17, linesRemoved: turns * 6,
    approvals: i + 1, waitMs: i * 24000,
  });
  const daily = data.daily.map(({ day }, i) => ({ day, ...metric(25 + (i * 17) % 46, i % 4) }));
  const totals = daily.reduce((sum, row) => addStatsMetrics(sum, row), emptyStatsMetrics());
  const vendors = ["openai", "anthropic", "google"];
  const rows = (names: string[]) => names.map((label, i) => ({
    ...metric(Math.floor(totals.turns * [0.45, 0.32, 0.23][i]), [2, 1, 3][i]), key: label, label, vendor: vendors[i],
    activeDays: daily.length - i, lastActiveAt: data.generatedAt, running: 0, open: 1, contextUsed: 45000 + 16000 * i, contextMax: 128000,
  }));
  const tools: StatsSnapshot["tools"] = [
    { name: "Shell", kind: "shell", calls: 160, failures: 6 }, { name: "Edit", kind: "edit", calls: 92, failures: 2 },
    { name: "Read", kind: "read", calls: 70, failures: 0 },
  ];
  const rhythm = (values: number[]) => values.map((_, i) => i % 24 < 8 ? 0 : (i * 17) % 31);
  return { ...data, daily, totals, previous: metric(Math.floor(totals.turns * 0.8), 2), allTime: totals,
    models: rows(["GPT Alpha", "Claude Beta", "Gemini Gamma"]), providers: rows(["Codex", "Claude", "Antigravity"]),
    projects: rows(["Console", "Gateway", "Studio"]), vendors: rows(["OpenAI", "Anthropic", "Google"]),
    tools, toolKinds: tools, streak: { ...data.streak, current: daily.length, longest: daily.length, activeDays: daily.length },
    calendar: { ...data.calendar, turns: rhythm(data.calendar.turns), sessions: rhythm(data.calendar.sessions) },
    punchcard: { turns: rhythm(data.punchcard.turns), sessions: rhythm(data.punchcard.sessions) } };
}

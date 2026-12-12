import { alphaHex, mutedProviderColor } from "./palette";

export function withAlpha(hex: string, alpha: number): string {
  return alphaHex(hex, alpha);
}

export function providerColor(provider: string, dark: boolean): string {
  return mutedProviderColor(provider, dark);
}

export function providerDisplayName(provider: string): string {
  switch (provider.toLowerCase()) {
    case "antigravity":
      return "Antigravity";
    case "codex":
      return "Codex";
    case "claude":
      return "Claude";
    case "pi":
      return "Pi";
    case "omp":
      return "oh-my-pi";
    case "opencode":
      return "OpenCode";
    case "copilot":
      return "Copilot";
    default:
      return provider;
  }
}

export function formatRate(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 100) return Math.round(value).toLocaleString("en-US");
  return value.toFixed(1).replace(/\.0$/, "");
}

export function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value < 10_000) return Math.round(value).toLocaleString("zh-CN");
  if (value < 10_000_000) return compactTokens(value / 10_000, value < 100_000 ? 2 : 1, "万");
  if (value < 100_000_000) return compactTokens(value / 10_000_000, 2, "千万");
  return compactTokens(value / 100_000_000, value < 1_000_000_000 ? 2 : 1, "亿");
}

function compactTokens(scaled: number, maximumFractionDigits: number, unit: string): string {
  return scaled.toLocaleString("zh-CN", { maximumFractionDigits, useGrouping: false }) + unit;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const sec = ms / 1_000;
  if (sec < 60) return `${sec.toFixed(1).replace(/\.0$/, "")}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return rem > 0 ? `${mins}m${rem}s` : `${mins}m`;
}

export function formatClock(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function formatRelative(at: number, now: number): string {
  const diffSec = Math.max(0, Math.round((now - at) / 1_000));
  if (diffSec < 10) return "刚刚";
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  return `${Math.floor(diffMin / 60)} 小时前`;
}

export function niceCeiling(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 10;
  const power = 10 ** Math.floor(Math.log10(value));
  const step = [1, 2, 5, 10].find((candidate) => candidate * power >= value) ?? 10;
  return step * power;
}

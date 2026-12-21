export function dashboardLayout(width: number, compact: boolean) {
  return { compact: compact || width < 560, wide: !compact && width >= 900 };
}

export const dashboardTabs = [
  { key: "board", label: "看板", icon: "LayoutDashboard", colors: ["pink", "fuchsia"] },
  { key: "tokens", label: "Token", icon: "Coins", colors: ["amber", "orange"] },
  { key: "breakdown", label: "明细", icon: "ChartColumn", colors: ["violet", "indigo"] },
  { key: "compare", label: "横评", icon: "Swords", colors: ["cyan", "blue"] },
  { key: "insights", label: "智能分析", icon: "Sparkles", colors: ["teal", "green"] },
  { key: "fingerprint", label: "会话指纹", icon: "Fingerprint", colors: ["indigo", "blue"] },
] as const;

export type DashboardTab = typeof dashboardTabs[number]["key"];

export function dashboardTab(value: unknown, search?: string): DashboardTab {
  const requested = value ?? (search ? new URLSearchParams(search).get("tab") : null);
  return dashboardTabs.find(tab => tab.key === requested)?.key ?? "tokens";
}

export function dashboardLayout(width: number, compact: boolean) {
  return { compact: compact || width < 560, wide: !compact && width >= 900 };
}

export const dashboardTabs = [
  { key: "board", label: "看板", icon: "LayoutDashboard", stops: ["#D72A89", "#8547D9"] },
  { key: "tokens", label: "Token", icon: "Gauge", stops: ["#C57706", "#D64913"] },
  { key: "breakdown", label: "明细", icon: "ChartColumn", stops: ["#9943CC", "#7041D6"] },
  { key: "compare", label: "横评", icon: "Swords", stops: ["#078A97", "#087890"] },
  { key: "insights", label: "智能分析", icon: "Sparkles", stops: ["#059669", "#047857"] },
  { key: "fingerprint", label: "会话指纹", icon: "Fingerprint", stops: ["#5650D3", "#355ABF"] },
] as const;

export type DashboardTab = typeof dashboardTabs[number]["key"];

export function dashboardTab(value: unknown, search?: string): DashboardTab {
  const requested = value ?? (search ? new URLSearchParams(search).get("tab") : null);
  return dashboardTabs.find(tab => tab.key === requested)?.key ?? "tokens";
}

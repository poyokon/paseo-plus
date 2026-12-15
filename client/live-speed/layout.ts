export function dashboardLayout(width: number, compact: boolean) {
  return { compact: compact || width < 560, wide: !compact && width >= 900 };
}

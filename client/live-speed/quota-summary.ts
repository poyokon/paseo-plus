import type { QuotaAccount, QuotaWindow } from "../../shared/quota";

type WindowUsage = Pick<QuotaWindow, "usedPct" | "resetsAt" | "projectedDepleteAt">;

export function quotaRisk({ usedPct, resetsAt, projectedDepleteAt }: WindowUsage): string | null {
  if (projectedDepleteAt !== null && resetsAt !== null && projectedDepleteAt < resetsAt) {
    return "即将耗尽";
  }
  return usedPct !== null && usedPct >= 90 ? "额度紧张" : null;
}

export function quotaSummary(accounts: readonly {
  status: QuotaAccount["status"]; windows: readonly WindowUsage[];
}[]) {
  let highest: number | null = null;
  let unavailable = 0;
  let atRisk = 0;
  for (const account of accounts) {
    if (account.status !== "available") unavailable++;
    if (account.windows.some(quotaRisk)) atRisk++;
    for (const { usedPct } of account.windows) {
      if (usedPct !== null && (highest === null || usedPct > highest)) highest = usedPct;
    }
  }
  return { highest, unavailable, atRisk };
}

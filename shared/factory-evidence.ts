import type { FactoryCheckRun } from "./factory";

function parseTimestamp(iso: string | null | undefined): number {
  if (!iso) {
    return 0;
  }
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function isCheckFailed(check: FactoryCheckRun): boolean {
  return check.exitCode !== 0 || (typeof check.failed === "number" && check.failed > 0);
}

export function latestCheckRunsByCommand(checks: readonly FactoryCheckRun[]): FactoryCheckRun[] {
  const latest = new Map<string, number>();
  for (const [index, check] of checks.entries()) {
    const key = JSON.stringify([check.repoId?.trim() ?? "", check.command.trim() || check.id]);
    const previous = latest.get(key);
    if (previous === undefined || parseTimestamp(check.at) >= parseTimestamp(checks[previous].at)) {
      latest.set(key, index);
    }
  }
  return [...latest.values()].sort((a, b) => a - b).map((index) => checks[index]);
}

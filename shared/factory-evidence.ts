import type { FactoryCheckRun } from "./factory";

function parseTimestamp(iso: string | null | undefined): number {
  if (!iso) {
    return 0;
  }
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

export const EMPTY_TEST_EVIDENCE = "未执行有效测试";

export function getCheckIssue(check: Pick<FactoryCheckRun, "exitCode" | "passed" | "failed">): string | null {
  if (typeof check.failed === "number" && check.failed > 0) {
    return `failed ${check.failed}, exit ${check.exitCode}`;
  }
  if (check.exitCode !== 0) {
    return `exit ${check.exitCode}`;
  }
  return check.passed === 0 && check.failed === 0 ? EMPTY_TEST_EVIDENCE : null;
}

export function isCheckUnsuccessful(check: FactoryCheckRun): boolean {
  return getCheckIssue(check) !== null;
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

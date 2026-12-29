import type { FactoryCheckRun, FactoryRun } from "./factory";

function parseTimestamp(iso: string | null | undefined): number {
  if (!iso) {
    return 0;
  }
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

export const EMPTY_TEST_EVIDENCE = "未执行有效测试";

export const UNKNOWN_TEST_EVIDENCE = "未能确认测试数量";

export function getCheckIssue(check: Pick<FactoryCheckRun, "exitCode" | "passed" | "failed"> &
  Partial<Pick<FactoryCheckRun, "kind">>): string | null {
  if (typeof check.failed === "number" && check.failed > 0) {
    return `failed ${check.failed}, exit ${check.exitCode}`;
  }
  if (check.exitCode !== 0) {
    return `exit ${check.exitCode}`;
  }
  if (check.passed === 0 && (check.failed === 0 || check.kind === "test")) return EMPTY_TEST_EVIDENCE;
  return check.kind === "test" && check.passed === undefined ? UNKNOWN_TEST_EVIDENCE : null;
}

export function missingTestEvidence(check: FactoryCheckRun): boolean {
  const issue = getCheckIssue(check);
  return issue === EMPTY_TEST_EVIDENCE || issue === UNKNOWN_TEST_EVIDENCE;
}

export function isCheckUnsuccessful(check: FactoryCheckRun): boolean {
  return getCheckIssue(check) !== null;
}

function goScope(check: FactoryCheckRun) {
  if (!check.executionId || check.source !== "local-host") return;
  const match = /^(go test(?: -(?:race|v|count=[1-9]\d*))*)((?: \.\/[a-zA-Z0-9_./-]+)+)$/.exec(check.command.trim());
  if (!match) return;
  return { flags: match[1], packages: match[2].trim().split(" ") };
}

export function canSupplementEvidence(run: FactoryRun): boolean {
  return run.phase === "review" && run.status === "ready" && !!run.build &&
    !run.slotExecution && !run.recoveryPending && !run.remoteActivity &&
    !run.delivery && !run.prUrl && !run.prNumber && !run.remoteDelivery?.length &&
    run.review?.verdict === "approved" && !run.review.blockers.length &&
    !!getVerificationBlockReason(run);
}

function latestRawCheckRunIndices(checks: readonly FactoryCheckRun[]): number[] {
  const latest = new Map<string, number>();
  for (const [index, check] of checks.entries()) {
    const key = JSON.stringify([check.repoId?.trim() ?? "", check.command.trim() || check.id]);
    const previous = latest.get(key);
    if (previous === undefined || parseTimestamp(check.at) >= parseTimestamp(checks[previous].at)) {
      latest.set(key, index);
    }
  }
  return [...latest.values()].sort((a, b) => a - b);
}

export function latestRawCheckRunsByCommand(checks: readonly FactoryCheckRun[]): FactoryCheckRun[] {
  return latestRawCheckRunIndices(checks).map(index => checks[index]);
}

function collectGoTimeoutWaiverPasses(
  checks: readonly FactoryCheckRun[],
  timeoutIndex: number,
): FactoryCheckRun[] | null {
  const check = checks[timeoutIndex];
  if (check.exitCode !== 124 || check.failed) return null;
  const scope = goScope(check);
  if (!scope || scope.packages.length < 2) return null;
  const covered = new Map<string, FactoryCheckRun>();
  for (const result of checks.slice(timeoutIndex + 1)) {
    if (result.repoId !== check.repoId || result.executionId !== check.executionId ||
        !result.passed || getCheckIssue(result) || !parseTimestamp(check.at) ||
        parseTimestamp(result.at) < parseTimestamp(check.at)) continue;
    if ((check.worktreeFingerprint ?? null) !== (result.worktreeFingerprint ?? null)) continue;
    const part = goScope(result);
    if (part?.flags === scope.flags && part.packages.length === 1 && scope.packages.includes(part.packages[0])) {
      covered.set(part.packages[0], result);
    }
  }
  return scope.packages.every(pkg => covered.has(pkg)) ? [...covered.values()] : null;
}

export function goWaiverEvidenceChecks(checks: readonly FactoryCheckRun[]): Set<FactoryCheckRun> {
  const evidence = new Set<FactoryCheckRun>();
  for (const index of latestRawCheckRunIndices(checks)) {
    const passes = collectGoTimeoutWaiverPasses(checks, index);
    if (!passes) continue;
    for (const pass of passes) evidence.add(pass);
  }
  return evidence;
}

export function latestCheckRunsByCommand(checks: readonly FactoryCheckRun[]): FactoryCheckRun[] {
  return latestRawCheckRunIndices(checks)
    .filter(index => collectGoTimeoutWaiverPasses(checks, index) === null)
    .map(index => checks[index]);
}

export function getVerificationBlockReason(
  run: Pick<FactoryRun, "phase" | "status" | "review" | "checkRuns" | "executionKind" | "repos">,
  requiredRepoIds?: readonly string[],
): string | null {
  if (run.phase !== "review" || run.status !== "ready") {
    return `任务当前状态为 ${run.phase}/${run.status}，未处于待验收就绪状态（review/ready）`;
  }
  if (!run.review) {
    return "尚未完成独立复核，禁止交付";
  }
  const blockers = run.review.blockers.map((item) => item.trim()).filter((item) => item.length > 0);
  if (blockers.length > 0 || run.review.verdict !== "approved") {
    return `存在 ${blockers.length} 项未解决阻断问题（复核结论：${run.review.verdict}），禁止交付`;
  }
  const latestChecks = latestCheckRunsByCommand(run.checkRuns);
  if (run.executionKind === "git-code" && latestChecks.length === 0) {
    return "尚未执行自动验证检查（检查缺失），禁止交付";
  }
  const checkIssues = latestChecks.flatMap((check) => {
    const issue = getCheckIssue(check);
    return issue ? [`${check.repoName ? `[${check.repoName}] ` : ""}${check.command} (${issue})`] : [];
  });
  if (checkIssues.length > 0) {
    return `存在未通过的验证检查（${checkIssues.join("、")}），禁止交付`;
  }
  if (run.executionKind === "git-code" && run.repos.length > 1 && requiredRepoIds && requiredRepoIds.length > 0) {
    const latestRepoIds = new Set(
      latestChecks.map((check) => check.repoId?.trim()).filter(Boolean),
    );
    const missingRepos: string[] = [];
    for (const repoId of requiredRepoIds) {
      if (!latestRepoIds.has(repoId)) {
        const repo = run.repos.find((item) => item.projectId === repoId);
        missingRepos.push(repo ? `${repo.alias}(${repo.projectName})` : repoId);
      }
    }
    if (missingRepos.length > 0) {
      return `以下改动项目尚未执行验证检查（${missingRepos.join("、")}），禁止交付`;
    }
  }
  const unverified = run.review.unverified.map((item) => item.trim()).filter((item) => item.length > 0);
  if (unverified.length > 0) {
    return `存在 ${unverified.length} 项未验证缺口（unverified），禁止交付`;
  }
  return null;
}

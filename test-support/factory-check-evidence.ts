import type { FactoryCheckRun } from "../shared/factory";

type EvidenceCase = {
  checks: Partial<FactoryCheckRun>[];
  valid: boolean;
  label: string;
};

export function* checkEvidenceCases(): Generator<EvidenceCase> {
  const outcomes = [
    { counts: { passed: 0, failed: 0 }, valid: false },
    { counts: { passed: 0, failed: 0, skipped: 1 }, valid: false },
    { counts: { passed: 2, failed: 0 }, valid: true },
    { counts: { passed: 2, failed: 1 }, valid: false },
    { counts: { passed: 0, failed: 0, exitCode: 1 }, valid: false },
    { counts: { kind: "check" as const, passed: undefined, failed: undefined, skipped: undefined }, valid: true },
    { counts: { kind: "test" as const, passed: undefined, failed: undefined, skipped: undefined }, valid: false },
  ];
  for (const [firstIndex, first] of outcomes.entries()) {
    for (const [secondIndex, second] of outcomes.entries()) {
      for (const sameRepo of [true, false]) {
        for (const reversed of [true, false]) {
          const checks = [
            { command: "npm run check", repoId: "a", at: "2026-12-17T10:00:00Z", ...first.counts },
            { command: "npm run check", repoId: sameRepo ? "a" : "b", at: "2026-12-17T11:00:00Z", ...second.counts },
          ];
          yield {
            checks: reversed ? checks.reverse() : checks,
            valid: second.valid && (sameRepo || first.valid),
            label: JSON.stringify({ firstIndex, secondIndex, sameRepo, reversed }),
          };
        }
      }
    }
  }
}

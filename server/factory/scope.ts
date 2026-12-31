import { allowsBotProject, type BotRecord } from "../../shared/bots";
import {
  FactoryPlanSchema,
  type FactoryPlan, type FactoryProjectMvp, type FactoryRun, type FactoryReviewReport,
} from "../../shared/factory";

const key = (value: string) => value.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");

export function allowsBotRun(bot: Pick<BotRecord, "scope">, run: FactoryRun) {
  return allowsBotProject(bot.scope, run.projectId) &&
    (run.repos ?? []).every(repo => allowsBotProject(bot.scope, repo.projectId));
}

export function projectScope(entries: FactoryProjectMvp[] = [], projectIds: string[]) {
  return entries.filter(entry => projectIds.includes(entry.projectId));
}

export function mvpTargets(mvp: FactoryProjectMvp) {
  return [...mvp.milestones, mvp.loop].filter(target =>
    !mvp.deferred.some(exclusion => key(target).includes(key(exclusion))));
}

export function checkMvp(mvps: FactoryProjectMvp[] = [], text: string[], requireGoal = true) {
  const fields = text.map(key);
  for (const mvp of mvps) {
    const excluded = mvp.deferred.find(term => fields.some(field => field.includes(key(term))));
    if (excluded) throw new Error(`项目 ${mvp.projectId} 已推迟「${excluded}」，请先由用户在项目 MVP 中确认调整。`);
    if (requireGoal && !mvpTargets(mvp).some(term => fields.some(field => field.includes(key(term))))) {
      throw new Error(`请在需求和方案中明确引用项目 ${mvp.projectId} 的使用闭环或里程碑，禁止无依据扩展。`);
    }
  }
}

export function effectivePlan(input: FactoryPlan, mvps: FactoryProjectMvp[] = [], previous?: FactoryPlan | null): FactoryPlan {
  const plan = FactoryPlanSchema.parse(input);
  const goal = plan.goal ?? plan.summary.trim();
  checkMvp(mvps, [goal, plan.summary]);
  checkMvp(mvps, [...plan.steps, ...plan.acceptance, ...plan.affectedAreas, ...plan.commands], false);
  const acceptance = plan.acceptance.map(value => value.trim());
  if (!goal || acceptance.some(value => !value) || new Set(acceptance).size !== acceptance.length)
    throw new Error("目标与必做验收项不能为空或重复");
  let nextItem = previous?.nextItem ?? 1;
  const items = acceptance.map(criterion => ({
    id: previous?.items?.find(item => item.criterion === criterion)?.id ?? `M${nextItem++}`,
    criterion, state: "pending" as const,
  }));
  return FactoryPlanSchema.parse({
    ...plan, goal, acceptance, items, nextItem, history: previous?.history ?? [],
    nonGoals: [...new Set([...(plan.nonGoals ?? []), ...mvps.flatMap(m => m.deferred)])],
    stopConditions: [...new Set([...(plan.stopConditions ?? []), "全部必做项验收通过即停止，额外增强仅列待议"])],
  });
}

export const scopeDirective = /^[ \t]*(?:新增[：:]|(?:取消|替代)[：: \t]+(?:[MC]\d+|目标)(?=[：: \t]|$))/mu;

export function applyUserChange(run: FactoryRun, feedback: string, advisories: string[] = []) {
  const plan = run.plan;
  const previous = [run.requirement, ...run.confirmedConstraints];
  const additions: string[] = [];
  const explicit = scopeDirective;
  const lines = explicit.test(feedback) ? feedback.split(/\r?\n/).map(s => s.trim()) : [feedback];
  const changes = [...lines, ...advisories.map(note => `新增：${note}`)].filter(Boolean);
  if (plan && !plan.items && changes.some(value => explicit.test(value))) run.plan = effectivePlan(plan, run.projectMvps);
  const active = run.plan;
  const items = active?.items;
  let replacementGoal: string | undefined;
  for (const change of changes) {
    const match = /^(新增|取消|替代)[：:\s]+(.+)$/u.exec(change);
    if (!explicit.test(change) || !match || !active || !items) {
      checkMvp(run.projectMvps, [change], false);
      additions.push(change);
      continue;
    }
    const [, action, body] = match;
    if (action === "新增") {
      const criterion = body!.trim();
      checkMvp(run.projectMvps, [criterion], false);
      if (items.some(item => item.criterion === criterion)) throw new Error("必做项重复");
      const id = active.nextItem ?? items.length + 1;
      items.push({ id: `M${id}`, criterion, state: "pending" });
      active.nextItem = id + 1;
      continue;
    }
    const target = /^(M\d+|C\d+|目标)(?:[：:\s]+(.+))?$/u.exec(body!);
    const value = target?.[2]?.trim();
    if (!target || (action === "替代") !== Boolean(value)) throw new Error("请指定编号，如「取消 M2」或「替代 M2 新验收条件」");
    const id = target[1]!;
    if (value) checkMvp(run.projectMvps, [value], id === "目标");
    if (id === "目标") {
      if (!value) throw new Error("目标只能替代");
      replacementGoal = value;
    } else if (id.startsWith("C")) {
      const index = Number(id.slice(1)) - 1;
      if (!run.confirmedConstraints[index]) throw new Error("约束编号无效");
      const old = run.confirmedConstraints[index];
      if (run.planNote === old) run.planNote = value ?? null;
      run.confirmedConstraints[index] = value ?? "";
    } else {
      const index = items.findIndex(item => item.id === id);
      if (index < 0) throw new Error("必做项编号无效");
      if (value) items[index] = { id, criterion: value, state: "pending" };
      else items.splice(index, 1);
    }
  }
  if (active && items) {
    if (!items.length || items.length > 8) throw new Error("请保留 1–8 个必做项，全部取消请停止任务");
    previous.push(active.goal ?? active.summary, active.summary, ...active.steps, ...active.acceptance);
    (active.history ??= []).push({ revision: run.requirementRevision, previous, change: changes.join("\n") });
    const stepsMirrorItems = active.steps.length === active.acceptance.length &&
      active.steps.every((step, index) => step === active.acceptance[index]);
    active.acceptance = items.map(item => item.criterion);
    if (stepsMirrorItems) active.steps = [...active.acceptance];
    if (new Set(active.acceptance).size !== items.length) throw new Error("必做项重复");
    if (replacementGoal) {
      active.goal = replacementGoal;
      run.requirement = replacementGoal;
      active.summary = active.goal ?? active.summary;
      active.steps = [...active.acceptance];
      active.questions = [];
      active.commands = [];
      active.affectedAreas = [];
      delete active.impact;
      run.planAnswers = {};
      run.planNote = null;
    }
    for (const item of items) {
      if (item.state === "verified") item.state = "ready";
      else if (item.state === "reviewing" || item.state === "failed") item.state = "pending";
      if (additions.length) item.state = "pending";
    }
    FactoryPlanSchema.parse(active);
  }
  run.confirmedConstraints = [...new Set([...run.confirmedConstraints.filter(Boolean), ...additions])];
}

export function normalizeCoveragePath(path: string): string {
  return path.replace(/^(?:\.\/)+/u, "");
}

export function validateShardCoverage(
  shardItemIds: readonly string[],
  report: Pick<FactoryReviewReport, "verdict" | "coverage">,
): void {
  const allowed = new Set(shardItemIds);
  const coverage = report.coverage;
  if (coverage) {
    const ids = new Set(coverage.items.map((entry) => entry.id));
    if (ids.size !== coverage.items.length || [...ids].some((id) => !allowed.has(id))) {
      throw new Error("分片复核编号重复或不属于本分片分配项");
    }
  }
  if (report.verdict === "approved") {
    if (coverage?.outsideScope.length) {
      throw new Error("存在越界改动，请退回返工");
    }
    if (!coverage || shardItemIds.some((id) => !coverage.items.some((entry) => entry.id === id && entry.passed))) {
      throw new Error("请逐项提供本分片的通过证据，漏验不得批准");
    }
  }
}

export function findUnassignedDiffFiles(
  run: Pick<FactoryRun, "executionKind" | "build">,
  coverage: FactoryReviewReport["coverage"],
  files: readonly string[],
): string[] {
  const covered = new Set((coverage?.items ?? []).flatMap((entry) => entry.files).map(normalizeCoveragePath));
  const required = run.executionKind === "git-code" ? files : run.build?.changedFiles ?? [];
  return required.filter((file) => !covered.has(normalizeCoveragePath(file)));
}

export function checkCoverage(
  run: FactoryRun,
  report: FactoryReviewReport,
  files: string[],
  options?: { keepFailedState?: boolean },
) {
  const items = run.plan?.items;
  if (!items) return;
  const coverage = report.coverage;
  const approved = report.verdict === "approved";
  if (coverage) {
    const ids = new Set(coverage.items.map(entry => entry.id));
    if (ids.size !== coverage.items.length || [...ids].some(id => !items.some(item => item.id === id)))
      throw new Error("复核编号重复或不属于当前计划");
  }
  if (approved) {
    if (coverage?.outsideScope.length) throw new Error("存在越界改动，请退回返工");
    if (!coverage || items.some(item => !coverage.items.some(entry => entry.id === item.id && entry.passed)))
      throw new Error("请逐项提供通过证据，漏验不得批准");
    const missing = findUnassignedDiffFiles(run, coverage, files);
    if (missing.length) throw new Error(`缺少改动归属：${missing.join("、")}`);
  }
  const hasFailedItem = Boolean(
    coverage &&
      (coverage.items.some((item) => !item.passed) ||
        items.some((item) => !coverage.items.some((entry) => entry.id === item.id))),
  );
  const failedState = options?.keepFailedState ? "failed" : "pending";
  for (const item of items) {
    const evidence = coverage?.items.find(entry => entry.id === item.id);
    item.state = approved && !report.unverified.length
      ? "verified"
      : evidence?.passed && (approved || hasFailedItem)
        ? "ready"
        : failedState;
    if (evidence) item.detail = evidence.evidence;
  }
}

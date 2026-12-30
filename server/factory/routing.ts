import { isMultiRepoRun, type FactoryDispatch, type FactoryRun, type FactorySettings, type FactorySlot } from "../../shared/factory";
import { canAutoAssign, canReview, isLeadProfile, resolveSlotBindings, toProfileInfo, type PaseoAgentProfile, type PaseoApi } from "./profiles";

const levels = ["off", "minimal", "low", "medium", "high", "xhigh"];

function normalizeEffort(value?: string | null): string | null {
  const id = value?.trim();
  if (!id) return null;
  const lower = id.toLowerCase();
  return levels.includes(lower) || ["max", "ultra", "persistent"].includes(lower) ? lower : id;
}

const planning = /多仓|跨仓|跨模块|架构重构|架构调整|重大架构|critical architecture|cross[- ](?:repo|module)|redesign architecture/i;
const complex = /状态机|并发|竞态|幂等|分布式|迁移|一致性|死锁|race condition|concurren|migration|deadlock/i;
const sensitive = /权限|越权|未授权|跨租户|其他租户|生产数据|不可逆|鉴权|授权机制|支付|凭据|authentication|authorization|production data|payment|\bpermissions?\b|cross[- ]tenant|tenant isolation/i;
const ui = /前端|组件|布局|样式|按钮|配色|弹窗|css\b|frontend|\bUI\b/i;
const nonUi = /后端|接口|数据库|服务端|协议|\b(api|backend|database|server)\b/i;

const scopeExclusion = /(?<![不非未能得])(?:不涉及|不包含|不触及|不修改|无需改动|无需修改)|\b(?:no changes to|does not involve|without changing)\b/;
const excludableTopic = /权限(?:校验|控制)?|鉴权|授权机制|支付|凭据|生产数据|跨租户|数据库迁移|数据库|迁移|后端|接口|跨模块|跨仓|并发|permissions?|authorization|authentication|payments?|production data|cross[- ]tenant|tenant isolation|(?:database )?migrations?|database|backend|api/;
const excludedTopics = new RegExp(
  String.raw`(?:${scopeExclusion.source})[ \t]*(?:${excludableTopic.source})` +
  String.raw`(?:[ \t]*(?:、|和|或|及|与|/|\band\b|\bor\b)[ \t]*(?:${excludableTopic.source}))*(?=$|[\s，。；、,.;）)]|但|且|而)`,
  "gi",
);

export function withoutExcludedTopics(text: string) {
  return text.replace(excludedTopics, " ");
}

export function classifyTask(run: FactoryRun) {
  const text = withoutExcludedTopics([run.requirement, run.plan?.summary, ...(run.plan?.steps ?? []),
    ...(run.plan?.acceptance ?? []), ...(run.plan?.affectedAreas ?? []), run.planNote,
    ...Object.values(run.planAnswers), ...run.confirmedConstraints].join("\n"));
  const architecture = isMultiRepoRun(run) || run.plan?.taskKind === "architecture" || planning.test(text);
  const difficulty = run.plan?.complexity;
  const complexity: FactoryDispatch["complexity"] =
    difficulty === "critical" || /重大疑难|重大架构|critical architecture/i.test(text) ? "critical" :
    architecture || complex.test(text) || difficulty === "complex" ? "complex" : "routine";
  const protectedTask = run.plan?.riskLevel === "high" || sensitive.test(text);
  const frontend = (run.plan?.taskKind === "frontend" || (!run.plan?.taskKind && ui.test(text))) && !nonUi.test(text);
  const role = run.executionKind === "ops-local" || run.plan?.taskKind === "operations" ? "运维" :
    protectedTask || complexity !== "routine" ? "主程" : frontend ? "前端" : "开发";
  return { architecture, complexity, role, protectedTask };
}

export type DispatchPlan = Omit<FactoryDispatch, "agentId" | "executionId" | "startedAt" | "observedModel" | "observedEffort" | "completionRecovered" | "finishedAt" | "inputTokens" | "outputTokens">;
type Usage = Awaited<ReturnType<PaseoApi["providers"]["listUsage"]>>;

function hostTime(value: number | string | null | undefined): number {
  return typeof value === "number" && Number.isSafeInteger(value) ? value :
    typeof value === "string" ? Date.parse(value) : NaN;
}

export function availableQuota(usage: Usage | undefined, profile: PaseoAgentProfile, now: number): number | null {
  const rows = usage?.providers?.filter(row => row.providerId === profile.provider);
  if (!rows || rows.length !== 1 || rows[0].status !== "available") return null;
  const row = rows[0];
  const age = now - hostTime(row.fetchedAt ?? usage?.fetchedAt);
  if (!Number.isFinite(age) || age < -60_000 || age > 15 * 60_000) return null;
  const values: number[] = [];
  for (const window of row.windows ?? []) {
    if (window.resetsAt != null && !(hostTime(window.resetsAt) > now)) continue;
    if (profile.provider === "antigravity") {
      const label = window.id + " " + window.label;
      if (profile.model?.startsWith("gemini") ? !/gemini/i.test(label) : !/claude|gpt/i.test(label)) continue;
    }
    const remaining = window.remainingPct ?? (window.usedPct == null ? null : 100 - window.usedPct);
    if (remaining != null && Number.isFinite(remaining)) values.push(Math.max(0, Math.min(100, remaining)));
  }
  return values.length ? Math.min(...values) : null;
}

export async function bounded<T>(read: () => Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read(), new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), 4000);
    })]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function eligibleForEscalation(run: FactoryRun) {
  const review = run.review;
  if (review?.verdict !== "rework" || review.failureKind !== "reasoning" || !review.blockers.length) return false;
  const throttled = /\b(?:http\s*429$|too many requests|rate[ _-]limit(?:ed|[ _-](?:reached|exceeded)))\b/i;
  const unavailable = /权限不足|额度(?:已|即将)?(?:耗尽|用尽|不足)|超时断网|网络故障|环境缺失|依赖缺失|需求不明|quota (?:is )?(?:exceeded|exhausted)|insufficient[_ ]quota|permission denied|econnreset|enotfound/i;
  return !review.blockers.some(reason => throttled.test(reason.trim()) || unavailable.test(reason));
}

export async function routeSlot(
  run: FactoryRun, slot: FactorySlot, profiles: PaseoAgentProfile[], settings: FactorySettings, paseo: PaseoApi, now: number,
): Promise<{ profile: PaseoAgentProfile; decision: DispatchPlan; canonicalModel?: string }> {
  const manual = settings.slotProfileIds[slot]?.trim();
  const adaptive = run.adaptiveRouting === true && !manual;
  const task = classifyTask(run);
  const advisory = slot === "reviewer" && adaptive && run.criticalAdvisor === true &&
    task.complexity === "critical" && !run.advisorReport;
  const previous = run.dispatches?.findLast(item => item.slot === slot &&
    Boolean(item.advisory) === advisory && item.requirementRevision === run.requirementRevision);
  const builder = run.dispatches?.findLast(item => item.slot === "builder" && item.requirementRevision === run.requirementRevision);
  const candidates = profiles.filter(canAutoAssign);
  const bindings = resolveSlotBindings(profiles.map(toProfileInfo), {
    ...settings.slotProfileIds, builder: builder?.profileId ?? settings.slotProfileIds.builder,
  });
  const guardedBuild = adaptive && slot === "builder" && (task.protectedTask || task.complexity !== "routine");
  const eligibleBuilder = (p: PaseoAgentProfile) =>
    isLeadProfile(p) || (task.role === "运维" && p.name === "运维");
  const roleNames = slot === "builder" ? [task.role, "主程", "开发"] :
    slot === "planner" ? (task.architecture ? ["架构", "主管"] : ["主管", "架构"]) :
    advisory ? ["顾问"] : ["测试", "评审"];
  const independent = (p: PaseoAgentProfile) => slot !== "reviewer" || !builder ||
    (p.id !== builder.profileId && (p.provider !== builder.provider || p.model !== builder.model));
  const preferred = roleNames.map(name => candidates.find(p => p.name === name && independent(p))).find(Boolean);
  const carbon = slot === "planner" && task.architecture && task.complexity === "critical"
    ? candidates.find(p => p.model === "gemini-4-carbon" && /架构|规划|architect|planner/i.test(p.name)) : undefined;
  const recommended = guardedBuild && (!preferred || !eligibleBuilder(preferred))
    ? candidates.find(eligibleBuilder) : carbon ?? preferred;
  const id = manual || (adaptive ? previous?.profileId ?? recommended?.id : undefined) || bindings[slot];
  const profile = profiles.find(p => p.id === id);
  if (guardedBuild && (!profile || !eligibleBuilder(profile))) {
    throw new Error("高风险或复杂任务需要主程预设，请配置主程或明确绑定编码岗位");
  }
  if (slot === "reviewer" && !advisory &&
      (!profile || !canReview(profile, builder?.profileId ?? bindings.builder, Boolean(manual)))) {
    throw new Error("需要独立复核岗位，请配置与编码岗位不同的测试或评审预设");
  }
  if (!profile?.model) throw new Error("未找到可用岗位预设（" + slot + "），请检查软件工厂模型分配");
  if (advisory && (profile.name !== "顾问" || profile.modeId !== "plan" || !independent(profile))) {
    throw new Error("重大任务需配置独立的 Plan 只读顾问预设");
  }
  if (slot === "reviewer" && run.advisorReport) {
    const advisor = run.dispatches?.findLast(d => d.advisory && d.requirementRevision === run.requirementRevision &&
      d.reworkRound === run.reworkRound);
    if (profile.id === advisor?.profileId) {
      throw new Error("顾问意见须交由独立复核岗位，请配置测试或评审预设");
    }
  }
  const readOnly = profile.modeId?.trim().toLowerCase() === "plan" ||
    (profile.provider === "codex" && (profile.options ?? profile.featureValues)?.plan_mode === true);
  if (adaptive && previous && (Boolean(previous.readOnly ?? (previous.modeId === "plan")) !== readOnly ||
      profile.provider !== previous.provider || profile.model !== previous.model ||
      previous.modeId !== (profile.modeId ?? null))) {
    throw new Error("原岗位模型或权限已变化，请明确绑定预设后重试");
  }
  if (!manual && !canAutoAssign(profile)) throw new Error("Pi 需要明确绑定");
  if (slot === "builder" && (readOnly || ["架构", "测试", "评审", "顾问", "主管"].includes(profile.name))) {
    throw new Error("编码岗位不可使用只读或主管预设，请在工厂设置中重新绑定");
  }

  const base = adaptive ? normalizeEffort(profile.thinkingOptionId) : profile.thinkingOptionId ?? null;
  const last = adaptive && previous?.profileId === profile.id ? previous : undefined;
  const prior = normalizeEffort(last?.observedEffort) ?? normalizeEffort(last?.effort) ?? base;
  if (adaptive && prior && ["max", "ultra", "persistent"].includes(prior)) {
    throw new Error("自动调度最高 XHigh，使用更高档位需手动绑定预设");
  }
  const rework = slot === "builder" && last && run.reworkRound > last.reworkRound;
  const raising = rework && eligibleForEscalation(run);
  const initial = adaptive && !last && task.complexity !== "routine";
  const [usage, catalog] = await Promise.all([
    bounded(() => paseo.providers.listUsage()),
    adaptive && (!last || !prior || raising || (last.observedModel && last.observedModel !== profile.model))
      ? bounded(() => paseo.providers.listModels(profile.provider, { cwd: run.cwd })) : undefined,
  ]);
  const quotaPct = availableQuota(usage, profile, now);
  if (run.adaptiveRouting && quotaPct === 0) throw new Error(profile.name + " 可用额度已耗尽，待额度恢复后重试");
  const reasons = [advisory ? "重大任务只读顾问复核" : manual ? "手动绑定，固定档位" : !adaptive ? "固定分配" :
    last ? "沿用本次需求的岗位" : task.protectedTask && slot === "builder" ? "高风险保护" :
    slot === "builder" ? task.role + "类任务" : slot === "planner" ? "方案规划" : "独立复核"];
  const models = catalog?.error ? [] : catalog?.models ?? [];
  const modelId = profile.model;
  const exact = models.find(m => m.id === modelId);
  const aliases = exact ? [] : models.filter(m => m.aliases?.includes(modelId));
  const match = exact ?? (aliases.length === 1 ? aliases[0] : undefined);
  const model = match?.isSelectable === false ? undefined : match;
  const choices = model?.thinkingOptions ?? [];
  const supported = levels.filter(level => choices.some(option => normalizeEffort(option.id) === level));
  const defaultId = normalizeEffort(model?.defaultThinkingOptionId ?? choices.find(o => o.isDefault)?.id);
  const fallback = defaultId && supported.includes(defaultId) ? defaultId :
    supported.includes("medium") ? "medium" : supported.at(0) ?? null;
  let start = prior ?? fallback;
  const lowQuota = quotaPct != null && quotaPct < 10;
  if (adaptive && !prior && lowQuota) {
    const ceiling = Math.min(levels.indexOf("medium"), levels.indexOf(fallback ?? ""));
    start = supported.filter(level => levels.indexOf(level) <= ceiling).at(-1) ?? null;
    if (!start) throw new Error("额度低于 10%，未找到可用的 Medium 或更低档位，请明确绑定预设或等待额度恢复");
    reasons.push("额度低于 10%，默认最高 Medium");
  }
  let effort = adaptive ? start : base;
  if (adaptive && !prior && start) reasons.push("预设未指定，采用可用档位 " + start);
  if (initial || raising) {
    const index = levels.indexOf(start ?? "");
    const higher = supported.filter(level => levels.indexOf(level) > index);
    const target = task.complexity === "critical" ? "xhigh" : "high";
    const next = raising ? higher[0] : higher.filter(level => levels.indexOf(level) <= levels.indexOf(target)).at(-1);
    if (index < 0 || !supported.length) reasons.push("档位能力未知，保持原档");
    else if (next && lowQuota) {
      if (prior) reasons.push("额度低于 10%，保持原档");
    } else if (next) {
      effort = next;
      reasons.push((raising ? "推理缺陷返工 " : "按复杂度 ") + start + " → " + next);
    } else if (raising || index < levels.indexOf(target)) reasons.push("已达可用档位上限");
  } else if (rework) reasons.push("非推理返工，保持原档");
  if (!independent(profile)) reasons.push("与编码使用同一模型");
  if (quotaPct == null) reasons.push("额度未确认");
  return {
    ...(model && model.id !== modelId ? { canonicalModel: model.id } : {}),
    profile: { ...profile, thinkingOptionId: effort ?? undefined },
    decision: {
      ...(advisory ? { advisory: true } : {}),
      ...(readOnly ? { readOnly: true } : {}),
      slot, requirementRevision: run.requirementRevision, reworkRound: run.reworkRound,
      profileId: profile.id, role: profile.name, provider: profile.provider, model: profile.model,
      modeId: profile.modeId ?? null, effort, quotaPct, complexity: task.complexity, reason: reasons.join(" · "),
    },
  };
}

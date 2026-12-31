import { isMultiRepoRun, type FactoryRun } from "../../shared/factory";
import { engineeringGuidance, type EngineeringSkill } from "../engineering-skills";
import { withoutExcludedTopics, type DispatchPlan } from "./routing";

const goals = /澄清|明确(?:项目|阶段)?目标|目标与范围|需求冲突|目标(?:不清|冲突|取舍|待定)|范围(?:冲突|取舍|不明|待定)|优先级|优先解决|优先顺序|先做什么|下一步做什么|成功标准|clarif\w* (?:the )?(?:goal|scope|requirement)|prioriti[sz]|priorit(?:y|ies)|scope conflict|success criteria/i;
const design = /跨(?:模块|仓|服务)|架构|职责(?:拆分|边界)|状态(?:边界|机|迁移|管理|一致性|同步)|数据归属|唯一写入|并发|竞态|幂等|死锁|分布式|迁移|兼容|重试|恢复机制|资源释放|生命周期|接口契约|技术选型|cross[- ](?:module|repo|service)|architectur|state (?:boundary|boundaries|machine|transition|management|ownership)|concurren|race condition|idempoten|deadlock|migrat|compatib|retr(?:y|ies)|lifecycle|api contract/i;
const research = /技术争议|方案争议|技术选型|反复|屡次|多次失败|频繁复发|假设|反证|性能|基线|瓶颈|补证|补充证据|证据不足|复现.{0,10}(?:缺陷|故障|问题)|technical (?:dispute|trade-?off)|recurring|repeated (?:failure|bug|defect)|hypothes|performance|baseline|benchmark|bottleneck|missing evidence/i;

const cosmetic = /(?:修正|改正|修改|调整|更新|修复|替换|优化|只改|仅改|仅调整)[^，。；\n]{0,24}(?:错字|错别字|文案|配色|样式|字号|间距)|(?:fix|correct) (?:a |the )?typo/gi;

function taskTopics(fields: (string | undefined | null)[]) {
  return withoutExcludedTopics(fields.join("\n")).replace(cosmetic, " ");
}

export async function dispatchGuidance(
  run: FactoryRun, decision: Pick<DispatchPlan, "slot" | "role" | "advisory">, itemIds?: readonly string[],
) {
  if (decision.advisory) return "";
  const { slot, role } = decision;
  const { plan } = run;
  const criteria = itemIds
    ? plan?.items?.filter(item => itemIds.includes(item.id)).map(item => item.criterion)
    : plan?.acceptance;
  const replacedGoal = plan?.history?.some(({ change }) => /^[ \t]*替代[：: \t]+目标[：: \t]+\S/mu.test(change));
  const text = taskTopics([
    run.requirement, plan?.goal, plan?.summary, ...(criteria ?? []),
    ...(itemIds ? [] : plan?.steps ?? []),
    ...run.confirmedConstraints, run.planNote, ...Object.values(run.planAnswers),
    ...(slot === "builder" && run.reworkRound && run.review?.verdict === "rework" ? run.review.blockers : []),
  ]);
  const selected: EngineeringSkill[] = [];
  if (slot === "planner" && goals.test(text)) selected.push("project-goals");
  const checksDesign = slot === "planner" ? /架构|architect/i.test(role) :
    slot === "builder" ? /主程|开发|lead|developer|engineer/i.test(role) : true;
  if (checksDesign && (design.test(text) || isMultiRepoRun(run) || (!replacedGoal && plan?.taskKind === "architecture"))) {
    selected.push("design-principles");
  }
  if (slot !== "builder" && (research.test(text) || (slot === "reviewer" && run.evidenceOnly))) {
    selected.push("empirical-research");
  }
  const guidance = await engineeringGuidance(selected);
  return guidance ? "\n\n" + guidance : "";
}

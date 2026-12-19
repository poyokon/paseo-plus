import { active, defaults, phases, type Advice, type Command, type Directory, type Insights, type Report } from "../../shared/insights";

export const sampleDirectory: Directory = {
  agents: ["支付重试逻辑复核", "结算页回归测试", "组件库发布检查", "搜索索引刷新"].map((name, i) => ({
    id: "a" + i, name, project: ["Mercury","Mercury","Atlas","Orbit"][i], updated: i === 0 ? Date.now() : 0,
  })),
  workspaces: ["Mercury · web", "Atlas · ui", "Orbit · core"].map((name, i) => ({ id: "w" + i, name })),
  profiles: [{ id: "lead", name: "主管" }, { id: "dev", name: "开发" }],
};

function report(source: string, id: string, at: number, incremental = false): Report {
  const agent = sampleDirectory.agents.find(a => a.id === source)!;
  const blocked = source === "a1", good = source === "a2";
  return { id, at, source, title: agent.name, project: agent.project, incremental, cursor: 42, engine: "主管", tokens: 3820, child: "review",
    health: good ? "健康" : blocked ? "受阻" : "需关注", confidence: 91,
    summary: good ? "发布检查通过，组件快照与文档保持一致。" : blocked ? "测试环境连接超时，结算流程尚未完成端到端验证。" : "核心路径已通过验证，失败重试仍缺少边界测试。",
    highlights: ["改动局限于目标模块", "保留了可复现的验证记录"], limits: "仅依据本会话的可见轨迹，未访问外部服务。",
    next: [good ? "记录发布版本" : "补齐失败路径的验证记录，再提交复核"],
    issues: good ? [] : [{ priority: blocked ? "高" : "中", category: "验证缺口", evidence: 38, turn: "T-04",
      context: [{seq:37,text:"核对本轮回归结果"},{seq:38,text:"验证记录"},{seq:39,text:"需要补充失败路径验证"}],
      detail: blocked ? "测试中断后未能验证最终状态。" : "现有用例未覆盖重试次数耗尽后的返回值。",
      quote: blocked ? "checkout.spec · connection timed out" : "重试耗尽的情况还没跑，先验证了正常路径。",
      fix: blocked ? "恢复测试服务后重新执行结算用例。" : "模拟连续超时，断言达到上限时停止请求。", state: "仍存在" }],
  };
}

function advice(reports: Report[], days: 7 | 30): Advice {
  return { id: "s" + days, days, at: Date.now(), summary: "两个任务暴露出失败路径的验证缺口", engine: "主管", tokens: 2510,
    items: [{ theme: "异常分支缺少回归证据", trend: "反复", action: "在交付清单里增加失败路径验证，记录触发条件与实际结果。",
      type: "工作流", cost: "约 15 分钟", benefit: "减少复核返工", refs: reports.filter(r => r.issues.length).slice(0,2).map(r => r.id),
      rule: "涉及重试、超时或回退的改动，交付前必须覆盖至少一个失败场景并附验证结果。" }] };
}

export function example(mode: "空态" | "有报告" | "有建议"): Insights {
  const reports = mode === "空态" ? [] : sampleDirectory.agents.map((a,i) => report(a.id, "r" + i, Date.now() - [1,2,4,17][i] * 86400000));
  return { settings: defaults, reports, jobs: reports.map(({id,at,source,title}) => ({id,at,source,title,stage:"完成"})),
    advice: mode === "有建议" ? [advice(reports, 7), advice(reports, 30)] : [] };
}

export function simulate(data: Insights, command?: Command, now = Date.now()): Insights {
  const state: Insights = JSON.parse(JSON.stringify(data));
  if (command?.op === "save") state.settings = command.settings;
  if (command?.op === "start" || command?.op === "suggest") {
    const agent = command.op === "start" && sampleDirectory.agents.find(a => a.id === command.source);
    state.jobs.unshift({ id: String(now), at: now, stage: "排队", title: agent ? agent.name : "跨 Agent 建议",
      source: agent ? agent.id : undefined, days: command.op === "suggest" ? command.days : undefined });
  }
  if (command?.op === "feedback") state.reports.find(r => r.id === command.id)!.issues[command.index].state = command.state;
  if (command?.op === "decide") state.advice.find(a => a.id === command.id)!.items[command.index].state = command.state;
  for (const job of state.jobs.filter(active)) {
    if (command?.op === "cancel" && command.id === job.id) job.stage = "已取消";
    else job.stage = phases[Math.min(3, Math.floor((now - job.at) / 1200))];
    if (job.stage !== "完成") continue;
    if (job.days) state.advice = [advice(state.reports, job.days), ...state.advice.filter(a => a.days !== job.days)];
    else if (job.source) state.reports.unshift(report(job.source, job.id, job.at, state.reports.some(r => r.source === job.source)));
  }
  return state;
}

import { FACTORY_ROLE_LABELS, FACTORY_ROLES, FACTORY_STAGE_META, type FactoryRole, type FactoryRun } from "./factory";

const statuses = { stopping: "停止中", stop_unconfirmed: "停止未确认", running: "执行中", waiting_gate: "待确认", paused: "已暂停", canceled: "已取消", completed: "已完成", failed: "失败" };
const outcomes = new Set(["proceed", "ready", "pass", "approved", "rework", "changes_requested", "blocked", "escalate", "failed"]);
const brief = (value: string, limit = 180) => {
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length > limit ? clean.slice(0, limit) + "…" : clean;
};

export function roleReport(run: FactoryRun, role: FactoryRole) {
  const worker = run.roleAgents[role];
  const record = run.history.findLast(h => h.role === role && outcomes.has(h.event));
  const active = run.currentRole === role && run.status === "running";
  const stage = active ? FACTORY_STAGE_META[run.currentStageId].title : "";
  const name = [FACTORY_ROLE_LABELS[role], worker?.model].filter(Boolean).join(" · ");
  const previous = (record?.termId && record.termId !== worker?.termId) ||
    (record?.agentId && record.agentId !== worker?.agentId);
  const result = record ? (previous ? "前任记录 · " : "") + FACTORY_STAGE_META[record.stageId].title + "（" + record.at + "）" + brief(record.detail) : "暂无已确认的岗位结果";
  return [name, active && (stage + (run.pendingPermission ? "等待授权" : "进行中")), result].filter(Boolean).join(" · ");
}

export function supervisorHeadline(run: FactoryRun) {
  const worker = run.roleAgents[run.currentRole];
  return [FACTORY_STAGE_META[run.currentStageId].title, FACTORY_ROLE_LABELS[run.currentRole],
    run.activeAgentId && worker?.model, run.pendingPermission ? "等待授权" :
      run.detached ? "待接回，原岗位可能仍在运行" : run.pendingGate?.title ?? statuses[run.status]].filter(Boolean).join(" · ");
}

export function supervisorReport(run: FactoryRun) {
  const stage = run.stages.find(s => s.id === run.currentStageId);
  const gate = run.pendingGate;
  const latest = run.history.findLast(h => outcomes.has(h.event));
  const activity = run.history.at(-1);
  const headline = supervisorHeadline(run);
  const evidence = run.stages.filter(s => s.artifacts.changedFiles.length || s.artifacts.verificationCommands.length)
    .map(s => s.title + " " + s.artifacts.changedFiles.length + " 个文件、" + s.artifacts.verificationCommands.length + " 条验证命令");
  const reports = run.history.filter(h => outcomes.has(h.event));
  const evidenceLines = reports.slice().reverse().flatMap(h => h.detail.split(/[。\n；]/).map(line => ({
    stage: FACTORY_STAGE_META[h.stageId].title, line,
  })));
  const evidenceFor = (pattern: RegExp) => {
    const match = evidenceLines.find(item => pattern.test(item.line));
    if (match) return match.stage + " · " + brief(match.line);
  };
  const gaps = evidenceFor(/未验证|未实测|尚未验收|豁免|缺少.*(?:环境|实机)|实机.*(?:待|未|缺)/);
  const baseline = evidenceFor(/干净交付|干净基线|独立补丁|交付补丁|隔离原有/);
  const tree = evidenceFor(/当前(?:工作)?树|工作树.{0,40}(?:检查|通过)/);
  const environment = evidenceFor(/缺(?:少|失)?\s*(?:项目|本地|测试)?(?:依赖|node_modules)|(?:依赖|node_modules)(?:未安装|缺失)/);
  const recovered = evidenceFor(/恢复.*(?:node_modules|依赖)|(?:node_modules|依赖).*恢复/);
  const baselineFailure = evidenceFor(/(?:隔离原有|干净交付|交付补丁|独立补丁|干净基线).{0,36}(?:失败|未通过)/);
  const reworks = reports.filter(h => h.event === "rework" || h.event === "changes_requested");
  const request = reworks.at(-1);
  const pendingIssue = request && request === latest &&
    request.detail.split(/[。；]/).find(line => /仍可|仍有|未关闭|尚未修复|仍遗留/.test(line));
  const releaseRisk = gate?.kind === "release" && unresolvedWarning(run);
  const decision = releaseRisk ? releaseRisk + "，请先核对返工清单，暂不建议发布" :
    run.pendingPermission ? "请核对本次工具操作，尚未获得授权" :
    gate?.kind === "rework_escalation" ? "请比较本轮与上轮问题，决定是否再修一轮" :
    gate?.kind === "manual_intervention" ? "请核对阻塞原因与验证缺口后处理" :
    run.status === "stop_unconfirmed" ? "核对原岗位、队列与权限后重新检查停止状态" :
    run.issueSubmissionPending ? "远端建单结果未知，请人工核对，禁止重复提交" :
    gate ? gate.title : run.status === "paused" ?
      (run.stoppedAttempt ? "已确认停止，请核对成果及远端结果后显式重试" : "请核对原岗位状态再恢复") : null;
  const lines = [
    headline, "最近记录 · " + (activity?.at ?? run.updatedAt) +
      (activity && !outcomes.has(activity.event) ? " · " + (activity.event === "permission_requested" ? "收到岗位授权申请" : brief(activity.detail)) : ""),
    !latest && run.acceptanceCriteria.length && "验收目标 · " + brief(run.acceptanceCriteria.join("、")),
    latest ? (latest.event === "rework" || latest.event === "changes_requested" ? "最近打回 · " : "最近结果 · ") +
      FACTORY_STAGE_META[latest.stageId].title + " · " + latest.at + " · " + brief(latest.detail, 480) : "暂无已确认的岗位结果",
    pendingIssue && "最近未关闭问题 · " + brief(pendingIssue),
    !releaseRisk && gate && gate.summary !== latest?.detail && "待决事项 · " + brief(gate.summary),
    run.reworkCount && "返工申请 " + run.reworkCount + " 次" + (request && request !== latest ? " · " + brief(request.detail) : ""),
    run.pendingHandoff && "待处理交接 · " + FACTORY_ROLE_LABELS[run.pendingHandoff.role] + " · " +
      (run.pendingHandoff.candidate?.name ?? (run.pendingHandoff.action === "dismiss" ? "解聘" : "恢复默认安排")),
    activity?.event === "hold" && "已暂缓，等待管理决定",
    run.specialist && (run.status === "running" ? "正在进行架构专项复核，结束后返回待决" : "架构专项复核尚未完成"),
    run.limitedFix && "限定修复 · " + run.limitedFix.join(" / "),
    (run.issueRounds?.length || run.pendingGate?.kind === "rework_escalation") && issueReport(run).summary,
    reworks.length > 1 && "上次打回 · " + brief(reworks.at(-2)!.detail),
    stage?.findings.length && (stage.status === "rework" ? "本轮发现" : "阶段记录") + " · " + stage.findings.slice(0, 3).map(v => brief(v, 100)).join(" / "),
    evidence.length && "产物记录 · " + evidence.join("，"),
    environment && "历史环境阻塞 · " + environment,
    recovered && "依赖恢复与复测记录 · " + recovered,
    baselineFailure && "历史隔离验证失败 · " + baselineFailure,
    tree && "工作树记录 · " + tree, baseline && "隔离验证记录 · " + baseline,
    gaps && "历史验收缺口（需核对补验） · " + gaps,
    run.skippedCoreStages.length && "未验收 · 已跳过 " + run.skippedCoreStages.map(id => FACTORY_STAGE_META[id].title).join("、"),
    run.deliveryReport && "交付 · " + brief(run.deliveryReport),
    run.prUrl, run.reviewUrl, decision && "需要你决定 · " + decision,
  ];
  return { headline, text: lines.filter(Boolean).join("\n") };
}

export function queryReport(run: FactoryRun, query: string) {
  if (/返工|值得继续|问题变化/.test(query)) return run.title + "\n" + issueReport(run).text;
  const role = FACTORY_ROLES.find(id => query.includes(FACTORY_ROLE_LABELS[id]));
  const body = /所有岗位|各岗位|团队/.test(query) ? FACTORY_ROLES.map(id => roleReport(run, id)).join("\n")
    : role && role !== "supervisor" ? roleReport(run, role) : supervisorReport(run).text;
  return run.title + "\n" + body;
}

export function testPermissionSummary(runs: FactoryRun[]) {
  const events = runs.flatMap(run => run.permissionEvents ?? []).filter(e => e.role === "tester" && e.stage === "test");
  if (!events.length) return "";
  const lines: string[] = [];
  for (const [mode, label] of [["shadow", "模拟"], ["reads", "只读"], ["verify", "验证"]] as const) {
    const group = events.filter(e => e.test?.mode === mode);
    if (!group.length) continue;
    const eligible = group.filter(e => e.test?.eligible);
    const allowed = eligible.filter(e => e.review === "allow").length;
    const displayed = group.filter(e => e.panelAt || e.timelineAt).length;
    const rate = eligible.length ? Math.round(1000 * allowed / eligible.length) / 10 + "%" : "未知";
    lines.push(label + " " + group.length + " 次，符合范围 " + eligible.length + "，" +
      (mode === "shadow" ? "原策略允许率 " : "自动允许率 ") + rate +
      "，每百次请求有展示回执 " + Math.round(1000 * displayed / group.length) / 10 + " 次");
  }
  const other = events.filter(e => !e.test || e.test.mode === "off").length;
  if (other) lines.push("未评估 " + other + " 次");
  return lines.join(" / ");
}

export function permissionSummary(runs: FactoryRun[]) {
  const events = runs.flatMap(run => run.permissionEvents ?? []);
  if (!events.length) return "暂无权限统计，宿主弹窗次数未知";
  const count = (predicate: (event: typeof events[number]) => unknown) => events.filter(predicate).length;
  return [
    "已记录请求 " + events.length + "（测试 " + count(e => e.role === "tester") + "）",
    "自动允许 " + count(e => e.review === "allow") + " / 拒绝 " + count(e => e.review === "deny"),
    "转人工 " + count(e => e.review === "manual") + " / 跳过审核 " + count(e => e.review === "skipped"),
    "进入待办 " + count(e => e.manualAt),
    "通知尝试 " + events.reduce((sum, e) => sum + (e.notificationAttempts ?? 0), 0),
    "最近通知已发的请求 " + count(e => e.notification === "sent") + " / 抑制或去重 " +
      count(e => e.notification === "suppressed" || e.notification === "deduplicated") +
      " / 失败 " + count(e => e.notification === "failed"),
    "面板展示 " + count(e => e.panelAt) + " / 时间线展示 " + count(e => e.timelineAt),
    "看板响应 " + count(e => e.respondedAt), ...[testPermissionSummary(runs)].filter(Boolean), "宿主弹窗次数未知",
  ].join(" · ");
}

export function unresolvedWarning(run: FactoryRun) {
  const count = issueReport(run).items.length;
  return count ? count + " 项问题待核验" : null;
}

export function issueReport(run: FactoryRun) {
  const open = new Set<string>();
  const seen = new Set<string>();
  let verification = 0;
  const rounds = (run.issueRounds ?? []).map(round => {
    const closed = round.closed.filter(item => open.delete(item));
    const fresh: string[] = [], repeated: string[] = [], reopened: string[] = [];
    for (const item of round.found) {
      (open.has(item) ? repeated : seen.has(item) ? reopened : fresh).push(item);
      seen.add(item);
      open.add(item);
    }
    const summary = (round.source === "manual" ? "人工打回" : "第" + (++verification) + "次核验") + " · 新增 " + fresh.length + " · 重复 " + repeated.length +
      " · 关闭 " + closed.length + " · 重现 " + reopened.length;
    const detail = [summary, ...[fresh, repeated, closed, reopened].map((items, i) =>
      items.length ? ["新增", "重复", "关闭", "重现"][i] + "：" + items.join("、") : ""),
      closed.length ? "验证：" + round.evidence.join("、") : ""].filter(Boolean).join("\n");
    return { summary, detail, stalled: repeated.length + reopened.length > 0 && closed.length === 0 };
  });
  const latest = rounds.at(-1);
  if (!latest && (run.pendingGate?.kind === "rework_escalation" || run.currentStageId === "rework")) {
    for (const item of run.stages.find(s => s.id === run.currentStageId)?.findings ?? []) open.add(item);
  }
  const advice = !latest && open.size === 1 ? "本轮仅列一项，可指定「只修第1项」后复测，历史问题仍需核对" :
    !latest ? (run.reworkCount > run.maxAutoRework || run.reworkCount >= 3 ?
    "多轮返工缺少逐项证据，建议先做架构专项复核" : "缺少逐轮证据，请先复核") : latest.stalled ? "问题反复且无关闭证据，建议暂缓并请架构复核" :
    open.size === 1 ? "仅余一项待核验，可指定「只修第1项」后复测" : open.size ? "建议限定修复范围后复测" : "已记录问题均已关闭，仍需核对交付证据";
  const summary = [latest?.summary, latest || open.size ? "待核验 " + open.size : "未结数量未知", advice].filter(Boolean).join(" · ");
  const items = [...open];
  const legacy = latest ? [] : run.history.filter(h => ["rework", "changes_requested", "reject_rework"].includes(h.event))
    .map(h => h.at + " · " + FACTORY_STAGE_META[h.stageId].title + " · " + brief(h.detail));
  return { items, summary, text: [...legacy, ...rounds.map(r => r.detail), advice, ...items.map((item, i) => (i + 1) + ". " + item)].join("\n") };
}

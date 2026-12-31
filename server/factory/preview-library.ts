import { randomUUID } from "node:crypto";
import {
  FactoryRunSchema, FactorySessionDetailSchema,
  type FactoryDispatch, type FactoryRun, type FactorySessionDetail,
} from "../../shared/factory";

export function previewLibraryRuns(withHistory: boolean) {
  const at = new Date().toISOString();
  const goal = "读者能从检索到完成借阅";
  const acceptance = ["按书名找到可借图书", "借阅后库存减少", "读者能在个人借阅记录中查看书名、借出日期和应还日期", "归还后图书可再次借阅"];
  return (["running", "canceled", "done"] as const).map(status => {
    const running = status === "running";
    const canceled = status === "canceled";
    const id = canceled ? "preview-library" : `preview-library-${status}`;
    const run = FactoryRunSchema.parse({
      id, title: "合成示例 · 图书借阅清单" + (running ? " · 登记" : canceled ? "" : " · 归还"), requirement: goal,
      projectId: "preview-library", projectName: "图书馆示例", workspaceId: id,
      workspaceName: "合成示例", cwd: "/preview-library", worktreeIsolated: false, executionKind: "ops-local",
      phase: running ? "build" : status, status, createdAt: at, updatedAt: at, completedAt: running ? null : at,
      plan: {
        goal, summary: goal, steps: ["检索图书", "登记借阅", "归还图书"], acceptance,
        nonGoals: ["预约排队", "跨馆调拨"], stopConditions: ["借阅闭环通过后停止"],
        items: acceptance.map((criterion, index) => ({
          id: "M" + (index + 1), criterion,
          state: status === "done" || index === 0 ? "verified" : index === 1 ? "ready" : "pending",
        })),
      },
    });
    return { run, sessions: withHistory ? addHistory(run) : null };
  });
}

function addHistory(run: FactoryRun) {
  const running = run.status === "running";
  const done = run.status === "done";
  const at = (minute: number) => new Date(Date.parse(run.updatedAt) + (minute - 30) * 60_000).toISOString();
  const sessions = new Map<string, FactorySessionDetail>();
  const dispatches: FactoryDispatch[] = [];
  run.createdAt = at(0);
  run.dispatches = dispatches;
  if (running) run.phase = "review";

  function dispatch(slot: FactoryDispatch["slot"], role: string, start: number, end: number | null,
    reason: string, reply: string, options: Pick<FactoryDispatch, "advisory" | "itemIds" | "shardId"> = {}) {
    const executionId = randomUUID();
    const agentId = run.id + "-" + slot + "-" + dispatches.length;
    const coding = slot === "builder";
    const effort = coding && run.reworkRound === 0 ? "medium" : "high";
    const model = "gpt-5";
    const startedAt = at(start);
    const finishedAt = end === null ? undefined : at(end);
    const item: FactoryDispatch = {
      ...options, executionId, agentId, slot, role, profileId: "preview-" + role, provider: "codex",
      model, observedModel: model, modeId: null, effort, observedEffort: effort, reason,
      requirementRevision: run.requirementRevision, reworkRound: run.reworkRound,
      complexity: "complex", quotaPct: 94 - start, startedAt, finishedAt,
      inputTokens: 2400 + start * 75, outputTokens: 320 + ((end ?? 30) - start) * 110,
      readOnly: !coding,
    };
    dispatches.push(item);
    const entries = [
      { kind: "user", title: reason, timestamp: startedAt },
      ...(coding ? [
        { kind: "edit", title: "更新借阅登记", filePath: "src/loans.ts", timestamp: at(start + 1) },
        { kind: "shell", title: "npm test -- loans", status: "completed", exitCode: 0, timestamp: at(start + 2) },
      ] : []),
      { kind: "assistant", title: reply, timestamp: finishedAt ?? run.updatedAt },
    ];
    sessions.set(agentId, FactorySessionDetailSchema.parse({
      runId: run.id, agentId, slot, title: "合成示例 · " + role, provider: item.provider, model,
      status: finishedAt ? "closed" : "running", updatedAt: finishedAt ?? run.updatedAt,
      stats: { totalEntries: entries.length, assistantMessages: 1, shellCommands: coding ? 1 : 0, fileEdits: coding ? 1 : 0 },
      entries: entries.map((entry, index) => ({ ...entry, id: executionId + "-" + index })),
    }));
    return item;
  }

  const planner = dispatch("planner", "规划", 0, 3, "拆分借阅流程", "按检索、扣减库存、借阅记录与归还拆为四项。");
  dispatch("builder", "开发", 4, 11, "首轮实现借阅登记", "已实现登记和归还，单次借阅测试通过。");
  dispatch("reviewer", "复核", 11, 14, "首轮核验库存", "重复提交同一借阅请求会扣减两次库存，需要返工。");
  run.reworkRound = 1;
  const fix = "同一借阅请求只扣减一次库存，已补重复提交回归用例。";
  const builder = dispatch("builder", "开发", 15, 23, "推理缺陷返工 medium → high", fix);
  run.build = { summary: fix, changedFiles: ["src/loans.ts", "test/loans.test.ts"], commitSha: null, at: at(23) };
  dispatch("reviewer", "数据架构师", 23, 25, "顾问核查返工风险", "并发重试也应验证库存和借阅记录一致。", { advisory: true });
  run.reviewShards = [["M1", "M2"], ["M3", "M4"]].map((itemIds, i) => {
    const active = running && i === 1;
    const approved = i === 0 || done;
    const summary = i === 0 ? "检索正常，重复登记只扣减一次库存。"
      : active ? "正在核对借阅记录与归还后的库存。" : done ? "借阅记录完整，归还后可再次借阅。" : "归还核验已取消。";
    const id = "review-" + (i + 1);
    const item = dispatch("reviewer", "复核", 26, active ? null : 28 + i, "并行核验 " + itemIds.join("、"), summary,
      { shardId: id, itemIds });
    return {
      id, itemIds, summary, executionId: item.executionId, agentId: item.agentId, workspaceId: run.workspaceId,
      requirementRevision: item.requirementRevision, reworkRound: item.reworkRound,
      status: active ? "running" : approved ? "approved" : "canceled", received: approved,
      verdict: approved ? "approved" : null, startedAt: item.startedAt, finishedAt: item.finishedAt ?? null,
      blockers: [], advisories: [], unverified: [], commitSha: null, error: null,
    };
  });
  const reviewer = run.reviewShards[1].agentId!;
  run.slotAgentIds = { planner: planner.agentId, builder: builder.agentId, reviewer };
  if (running) {
    run.activeSlot = "reviewer";
    run.activeAgentId = reviewer;
  }
  for (const item of run.plan?.items ?? []) {
    item.state = done || run.reviewShards[0].itemIds.includes(item.id) ? "verified" : running ? "reviewing" : "ready";
  }

  function event(minute: number, phase: FactoryRun["phase"], slot: FactoryRun["events"][number]["slot"], kind: string, detail: string) {
    run.events.push({ id: randomUUID(), at: at(minute), phase, slot, kind, detail });
  }
  event(3, "prepare", "planner", "plan_submitted", "确定四项借阅验收条件。");
  event(5, "build", "builder", "permission_waiting", "等待授权运行借阅回归测试。");
  event(6, "build", "builder", "permission_cleared", "已允许在隔离环境运行测试。");
  event(11, "build", "builder", "build_submitted", "首轮借阅登记已提交。");
  event(14, "review", "reviewer", "review_rework", "重复提交导致库存重复扣减。");
  event(15, "build", "host", "effort_escalated", builder.reason);
  event(19, "build", "host", "interrupted", "检查连接中断。");
  event(20, "build", "host", "recovered", "恢复原编码会话并接续测试。");
  event(23, "build", "builder", "build_submitted", fix);
  event(25, "review", "reviewer", "advisor_completed", "建议补查并发重试下的库存一致性。");
  event(26, "review", "host", "review_shards_initialized", "并行复核 M1、M2 与 M3、M4。");
  event(28, "review", "reviewer", "review_shard_completed", "M1、M2 验证通过。");
  if (!running) {
    event(29, "review", "reviewer", done ? "review_shard_completed" : "review_shards_canceled",
      done ? "M3、M4 验证通过。" : "停止归还核验。");
    event(30, run.phase, "user", done ? "accepted" : "discarded", done ? "借阅闭环已验收。" : "已放弃本轮交付。");
  }
  return sessions;
}

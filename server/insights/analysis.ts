import { basename } from "node:path";
import { analysisSchema, defaults, synthesisSchema, inRange, type Report, type Insights, type Engine, type Job } from "../../shared/insights";
import type { PaseoApi } from "../factory/profiles";
import { withAbort } from "../next-prompt/predictor";
import { analyze, marker } from "./engine";
import { InsightError, mask } from "./privacy";

type Handle = ReturnType<PaseoApi["agents"]["ref"]>;
type Entry = Awaited<ReturnType<Handle["timeline"]["refetch"]>>["entries"][number];

const sandbox = "宿主强制要求命令先试默认沙箱，被拦截（如 EPERM / Operation not permitted）后再放行重试属于合规流程，不得判定为低效试错或缺陷。\n";

export function mature(entries: readonly Pick<Entry,"turnId"|"item">[], settings = defaults) {
  return new Set(entries.map(entry => entry.turnId).filter(Boolean)).size >= settings.minTurns &&
    entries.filter(entry => entry.item.type === "tool_call").length >= settings.minTools;
}

function extract({ item, seqEnd, turnId }: Entry) {
  const value = item.type === "assistant_message" || item.type === "user_message" ? item.text :
    item.type === "tool_call" ? item.name + " · " + item.status +
      (item.detail.type === "shell" && item.detail.exitCode != null ? " · exit " + item.detail.exitCode : "") :
    item.type === "error" ? item.message : "";
  if (!value?.trim()) return [];
  return [{ seq: seqEnd, turn: turnId ?? "", role: item.type, text: mask(value.slice(0, 5000)).trim().slice(0, 800) }];
}

async function trace(handle: Handle, after: number, signal: AbortSignal) {
  const rows: ReturnType<typeof extract> = [];
  const turns = new Set<string>();
  let count = 0, cursor = -1, tools = 0;
  let page = await handle.timeline.refetch({ direction: "tail", projection: "canonical", limit: 200 });
  for (let index = 0; index < 10; index++) {
    signal.throwIfAborted();
    if (page.error || page.staleCursor) throw new InsightError("读取轨迹失败");
    const batch = page.entries.filter(e => e.seqEnd > after);
    count += batch.length;
    for (const entry of batch) {
      if (entry.turnId) turns.add(entry.turnId);
      if (entry.item.type === "tool_call") tools++;
    }
    cursor = Math.max(cursor, batch.at(-1)?.seqEnd ?? -1);
    rows.unshift(...batch.flatMap(extract));
    if (!page.hasOlder || !page.startCursor || page.entries.some(e => e.seqEnd <= after) || !page.entries.length || count >= 2000 || index === 9) break;
    page = await handle.timeline.refetch({ direction: "before", cursor: page.startCursor, projection: "canonical", limit: 200 });
  }
  if (!rows.length) throw new InsightError(after >= 0 ? "没有新活动，可选择完整复盘" : "暂无可分析的轨迹");
  const sample = rows.length <= 60 ? rows : Array.from({ length: 60 }, (_, i) => rows[Math.round(i * (rows.length - 1) / 59)]);
  return { rows, sample, totals:{rows:count, turns:turns.size, tools}, limited: rows.length > sample.length || !!page.hasOlder, cursor };
}

export async function reportFor(paseo: PaseoApi, job: Job, engine: Engine, previous: Report | undefined,
  signal: AbortSignal, generate: (title: string) => Promise<void>): Promise<Report> {
  const handle = paseo.agents.ref(job.source!);
  const snapshot = await withAbort(handle.refresh(), signal);
  if (!snapshot || snapshot.agent.metadata?.[marker]) throw new InsightError("无法分析此会话");
  const { agent, project } = snapshot;
  const title = mask(agent.title || agent.id).slice(0, 180);
  const { rows, sample, totals, limited, cursor } = await withAbort(trace(handle, previous?.cursor ?? -1, signal), signal);
  await generate(title);
  const context = previous && { summary: previous.summary, issues: previous.issues.map(i => [i.category, i.state]) };
  const prompt = sandbox + "复盘执行质量，给出亮点、下一步、局限和问题。category 从错误与失败、重复与循环、执行效率、任务协作、交付质量中选择。confidence 为 0 到 100。每条 evidence 必须填本次轨迹的 seq 数字。\n" +
    JSON.stringify({ context, records: sample.map(({ seq, role, text }) => ({ seq, role, text })) });
  const { value, ...meta } = await analyze(paseo, engine, agent.workspaceId, prompt, analysisSchema, signal);
  return { ...value, ...meta, id: job.id, at: Date.now(), coverage:{...totals,limited}, source: agent.id, title, cursor, incremental: !!previous,
    project: mask(project?.projectName || basename(agent.cwd) || "未命名").slice(0, 160),
    limits: (limited ? "轨迹已抽样。 " + value.limits : value.limits).slice(0, 1600),
    issues: value.issues.map(issue => {
      const row = sample.find(r => r.seq === issue.evidence);
      if (!row) throw new InsightError("发现缺少有效轨迹证据，请重试");
      const pos = rows.indexOf(row);
      const context = rows.slice(Math.max(0,pos-1),pos+2).map(r => ({seq:r.seq,text:r.text.slice(0,300)}));
      return { ...issue, context, quote: row.text, turn: row.turn, state: "仍存在" };
    }) };
}

export async function suggest(paseo: PaseoApi, job: Job, state: Insights, signal: AbortSignal, generate: (title: string) => Promise<void>) {
  const days = job.days!;
  const reports = state.reports.filter(inRange(days, Date.now()));
  if (reports.length < 2) throw new InsightError("至少需要 2 份报告才能写建议");
  const workspace = state.settings.engine.kind === "grok" ? null : (await withAbort(paseo.agents.ref(reports[0].source).refresh(), signal))?.agent.workspaceId;
  const rows = reports.map((r, index) => ({ index, project: r.project, agent: reports.findIndex(a => a.source === r.source), summary: r.summary.slice(0, 300),
    health: r.health, findings: r.issues.filter(i => i.state !== "误判").map(i => [i.category.slice(0,40), i.priority, i.state, i.fix.slice(0,70)]).slice(0,6) }));
  await generate(job.title);
  const prompt = sandbox + "汇总跨 Agent 报告（从新到旧），识别新增、反复与改善趋势，benefit 用高收益、中收益或小收益，cost 用小改动、中等投入或大工程，type 用写进说明、调整流程、改 Profile、项目配置、改代码或补工具。给出行动和可写入 AGENTS.md 的规则。每条建议提供 why 原因、steps 步骤、projects 项目、instruction 规则、task 可交付任务。用 themes 列出反复问题及 detail，wins 和 watch 分别列亮点和注意事项。refs 仅使用报告 index。\n";
  const { value, ...meta } = await analyze(paseo, state.settings.engine, workspace, prompt + JSON.stringify(rows), synthesisSchema, signal);
  return { ...value, ...meta, id: job.id, days, reportCount: reports.length, at: Date.now(), items: value.items.map(item => ({
    ...item, refs: [...new Set(item.refs)].map(index => {
      if (!reports[index]) throw new InsightError("无效的报告引用");
      return reports[index].id;
    }),
  })) };
}

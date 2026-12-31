import { backgroundPaseo } from "../background-paseo";
import { basename } from "node:path";
import { randomUUID } from "node:crypto";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { active, changeInsights, getDirectory, getInsightsRoot, readInsights, inRange, type Command, type Directory, type Job } from "../../shared/insights";
import { readProfiles, type PaseoApi } from "../factory/profiles";
import { mature, reportFor, suggest } from "./analysis";
import { blockPermission, marker } from "./engine";
import { clean, explain, InsightError } from "./privacy";
import { insightsRoot } from "./workspace";
import { InsightStore } from "./store";

type Start = Extract<Command, { op: "start" | "suggest" }>;
function cooling({jobs,settings}: import("../../shared/insights").Insights, source: string, now: number) {
  return jobs.some(j => j.source === source && now - j.at < settings.cooldownHours * 3600000);
}
type Workspace = Awaited<ReturnType<PaseoApi["workspaces"]["list"]>>["entries"][number];
function selectable(workspace: Workspace) {
  return !workspace.internal && !workspace.background && !workspace.archivingAt && !workspace.metadata?.[marker];
}

async function directory(paseo: PaseoApi): Promise<Directory> {
  const agents: Directory["agents"] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await paseo.agents.list({ filter: { includeArchived: true }, page: { limit: 200, cursor }, timeout: 12000 });
    for (const {agent, project} of page.entries) {
      if (agent.metadata?.[marker]) continue;
      agents.push({ id: agent.id, name: (agent.title || agent.id).slice(0, 160),
        updated: Date.parse(agent.lastUserMessageAt || agent.updatedAt) || 0,
        project: (project?.projectName || basename(agent.cwd) || "未命名").slice(0, 120) });
    }
    cursor = page.pageInfo.hasMore ? page.pageInfo.nextCursor ?? undefined : undefined;
    if (!cursor || cursors.has(cursor)) break;
    cursors.add(cursor);
  } while (cursors.size < 50);
  const profiles = (await readProfiles(paseo).catch(() => [])).map(p => ({ id: p.id, name: p.name.slice(0, 160) }));
  const workspaces = (await paseo.workspaces.list().catch(() => null))?.entries.filter(selectable)
    .map(w => ({ id: w.id, name: [w.projectDisplayName, w.title || w.name].filter(Boolean).join(" · ").slice(0, 180) || w.id })) ?? [];
  return clean({ agents: agents.sort((a,b) => b.updated - a.updated), profiles, workspaces });
}

async function deliver(paseo: PaseoApi, input: Extract<Command,{ op: "send" }>, store: InsightStore) {
  if (!input.confirmed) throw new InsightError("请先确认发送");
  const state = await store.read();
  if (input.workspace) {
    if (!state.advice.some(a => a.id === input.id)) throw new InsightError("建议已更新");
    const workspace = (await paseo.workspaces.list()).entries.find(w => w.id === input.workspace && selectable(w));
    if (!workspace) throw new InsightError("工作区不可用");
    const profile = (await readProfiles(paseo)).find(p => p.id === input.profile);
    if (!profile) throw new InsightError("没有可用 Profile");
    const created = await paseo.workspaces.ref(workspace.id).agents.create({
      config: { provider: profile.provider + "/" + profile.model, thinkingOptionId: profile.thinkingOptionId ?? undefined }, title: "改进任务", prompt: input.text, idempotencyKey: input.request,
    });
    return created.id;
  }
  const report = state.reports.find(r => r.id === input.id);
  if (!report) throw new InsightError("报告已失效");
  const handle = paseo.agents.ref(report.source);
  const agent = (await handle.refresh())?.agent;
  if (!agent || agent.status !== "idle" || agent.activeTurn || agent.pendingPermissions.length || agent.archivedAt ||
      agent.internal || agent.background || agent.metadata?.[marker]) throw new InsightError("仅可发给空闲、无待审批的原会话");
  await handle.send(input.text, { activeTurnBehavior: "queue", messageId: input.request });
  return report.source;
}

export class InsightService {
  readonly store: InsightStore;
  private jobs = new Map<string, AbortController>();
  private queue = Promise.resolve();
  private closed = false;
  private automatic = new Set<string>();
  private observing = new Set<string>();

  constructor(store = new InsightStore()) { this.store = store; }

  async change(paseo: PaseoApi, input: Command) {
    if (this.closed) throw new InsightError("分析服务已停止");
    if (input.op === "send") return { agent: await deliver(paseo, input, this.store) };
    if (input.op === "start" || input.op === "suggest") await this.start(paseo, input);
    else await this.store.transaction(state => {
      if (input.op === "save") {
        state.settings = input.settings;
        if (!input.settings.auto) {
          for (const job of state.jobs) {
            if (active(job) && this.automatic.has(job.id)) job.stage = "已取消";
          }
        }
      }
      if (input.op === "cancel") {
        const job = state.jobs.find(j => j.id === input.id);
        if (job && active(job)) {
          job.stage = "已取消";
        }
      }
      if (input.op === "feedback") {
        const issue = state.reports.find(r => r.id === input.id)?.issues[input.index];
        if (!issue) throw new InsightError("发现已失效");
        issue.state = input.state;
      }
      if (input.op === "decide") {
        const item = state.advice.find(a => a.id === input.id)?.items[input.index];
        if (!item) throw new InsightError("建议已更新");
        item.state = input.state;
      }
    });
    if (input.op === "cancel") this.jobs.get(input.id)?.abort();
    if (input.op === "save" && !input.settings.auto)
      for (const id of this.automatic) this.jobs.get(id)?.abort();
    return {};
  }

  private async start(paseo: PaseoApi, input: Start, auto?: Parameters<typeof mature>[0]) {
    const job: Job = { id: randomUUID(), at: Date.now(), stage: "排队", ...(input.op === "start" ?
      { source: input.source, title: "会话分析" } : { days: input.days, title: "跨 Agent 建议 · " + input.days + " 天" }) };
    await this.store.transaction(state => {
      if (this.closed || (auto && (!state.settings.auto || cooling(state, job.source!, job.at) || !mature(auto, state.settings))))
        throw new InsightError("自动分析未满足条件");
      if (auto && input.op === "start") input.engine = state.settings.engine;
      if (job.days && state.reports.filter(inRange(job.days, job.at)).length < 2) throw new InsightError("至少需要 2 份报告才能写建议");
      const pending = state.jobs.filter(active);
      if (pending.length >= 8 || pending.some(j => j.source === job.source)) throw new InsightError("队列已满或任务正在进行");
      state.jobs.unshift(job);
    });
    const controller = new AbortController();
    this.jobs.set(job.id, controller);
    if (auto) this.automatic.add(job.id);
    if (this.closed) controller.abort();
    this.queue = this.queue.then(() => this.execute(paseo, job, input, controller))
      .catch(() => {}).finally(() => { this.jobs.delete(job.id); this.automatic.delete(job.id); });
  }

  private async execute(paseo: PaseoApi, job: Job, input: Start, controller: AbortController) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(210000)]);
    const stage = (next: Job["stage"], title?: string, error?: string) => this.store.transaction(state => {
      const current = state.jobs.find(j => j.id === job.id);
      if (current && active(current)) Object.assign(current, { stage: next, title: title ?? current.title, error });
    });
    const generate = async (title: string) => {
      signal.throwIfAborted();
      const next = await stage("生成报告", title);
      if (!next.jobs.some(j => j.id === job.id && active(j))) controller.abort();
      signal.throwIfAborted();
    };
    try {
      const state = await stage("读取轨迹");
      signal.throwIfAborted();
      const report = input.op === "start" ? await reportFor(paseo, job, input.engine,
        input.incremental ? state.reports.find(r => r.source === input.source) : undefined, signal, generate) : null;
      const advice = input.op === "suggest" ? await suggest(paseo, job, state, signal, generate) : null;
      await this.store.transaction(next => {
        signal.throwIfAborted();
        const current = next.jobs.find(j => j.id === job.id);
        if (!current || !active(current)) return;
        current.stage = "完成";
        current.at = report?.at ?? advice?.at ?? current.at;
        if (report) next.reports.unshift(report);
        if (advice) {
          const previous = next.advice.find(a => a.days === advice.days);
          const items = advice.items.map(item => ({ ...item, state: previous?.items.find(old => (old.instruction || old.rule) === (item.instruction || item.rule))?.state }));
          next.advice = [{ ...advice, items }, ...next.advice.filter(a => a.days !== advice.days)];
        }
      });
    } catch (error) {
      if (controller.signal.aborted) await stage("已取消");
      else await stage("失败", undefined, signal.aborted ? "分析超时" : explain(error));
    }
  }

  async observe(paseo: PaseoApi, source: string) {
    if (this.closed || this.observing.has(source) || this.observing.size >= 8) return;
    this.observing.add(source);
    try {
      const state = await this.store.read();
      if (!state.settings.auto || cooling(state, source, Date.now())) return;
      const page = await paseo.agents.ref(source).timeline.refetch({ direction: "tail", limit: 100 });
      if (!page.error && mature(page.entries, state.settings)) await this.start(paseo, { op: "start", source, incremental: true, engine: state.settings.engine }, page.entries);
    } finally { this.observing.delete(source); }
  }

  async close() {
    this.closed = true;
    for (const controller of this.jobs.values()) controller.abort();
    await this.queue;
  }
}

export function registerInsights(server: PluginServerContext) {
  const service = new InsightService();
  server.handle(readInsights, () => service.store.read());
  server.handle(getInsightsRoot, () => insightsRoot());
  server.handle(getDirectory, (_, {paseo}) => directory(paseo));
  server.handle(changeInsights, (input, context) => {
    const paseo = input.op === "start" || input.op === "suggest" ? backgroundPaseo(server, context) : context.paseo;
    return service.change(paseo, input).catch(error => ({ error: explain(error) }));
  });
  const after = server.addHook("agent.turn.after", async ({agent, outcome, turnId}, context) => {
    if (turnId && outcome.kind === "completed" && !agent.background && !agent.metadata?.[marker])
      void service.observe(backgroundPaseo(server, context), agent.id).catch(() => {});
  });
  const deny = server.addHook("agent.permission.before", async ({agent, request}, {paseo}) => {
    if (!blockPermission(agent.id) && agent.metadata?.[marker] !== "1") return;
    await paseo.agents.ref(agent.id).respondToPermission({ requestId: request.id, response: {
      behavior: "deny", message: "分析会话禁止工具审批", selectedActionId: request.actions?.find(a => a.behavior === "deny")?.id,
    } }).catch(() => {});
  });
  return async () => { after(); await service.close(); deny(); };
}

import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const insightsFolder = "insights-workspace";
export const getInsightsRoot = defineRpc({ name: "insights.root", input: z.object({}), output: z.string().min(1) });

export function isInsightsProject(project: {hostId:string; rootPath:string},
  hosts: ReadonlyMap<string, {insightsRoot?:string}>) {
  const normalize = (path:string) => path.replaceAll("\\", "/").replace(/\/+$/, "");
  const path = normalize(project.rootPath);
  if (!path.endsWith("/" + insightsFolder)) return false;
  const root = hosts.get(project.hostId)?.insightsRoot;
  return !root || path === normalize(root);
}

const id = z.string().min(1).max(256);
const brief = z.string().trim().min(1).max(240);
const prose = z.string().trim().min(1).max(1600);
const count = z.number().int().nonnegative();
const range = z.union([z.literal(7), z.literal(30)]);
export const engineSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("auto") }),
  z.object({ kind: z.literal("profile"), id }),
  z.object({ kind: z.literal("provider"), provider: id.regex(/^[\w.-]+$/), model: id, effort: z.string().max(80) }),
  z.object({ kind: z.literal("grok") }),
]);
export type Engine = z.infer<typeof engineSchema>;
export const settingsSchema = z.object({ auto: z.boolean(), engine: engineSchema,
  minTurns: count.min(1).max(100).default(3), minTools: count.max(100).default(5), cooldownHours: z.number().nonnegative().max(8760).default(1),
});
export type Settings = z.infer<typeof settingsSchema>;
export const defaults: Settings = settingsSchema.parse({ auto: false, engine: { kind: "auto" } });
export const feedback = ["仍存在", "已解决", "误判"] as const;
export const decisions = ["待处理", "已采纳", "已完成", "忽略"] as const;
export const health = ["健康", "需关注", "受阻"] as const;
export const severity = ["高", "中", "低"] as const;
const issue = z.object({ priority: z.enum(severity), category: brief, detail: prose, fix: prose, evidence: count });
export const analysisSchema = z.object({
  summary: prose, health: z.enum(health), confidence: count.max(100),
  highlights: z.array(brief).max(6), next: z.array(brief).max(6), limits: prose, issues: z.array(issue).max(12),
});
const meta = z.object({ id, at: count, engine: brief, tokens: count, child: id.optional() });
export const reportSchema = analysisSchema.extend({
  coverage: z.object({rows:count, turns:count, tools:count, limited:z.boolean()}).optional(),
  ...meta.shape, source: id, title: brief, project: brief, cursor: count, incremental: z.boolean(),
  issues: z.array(issue.extend({ quote: prose, context: z.array(z.object({ seq: count, text: prose })).max(3).optional(), turn: z.string().max(256), state: z.enum(feedback) })).max(12),
});
export type Report = z.infer<typeof reportSchema>;
const suggestion = z.object({
  theme: brief, trend: z.enum(["新增","反复","改善"]), benefit: brief, cost: brief, type: brief, action: prose, rule: prose,
  why: prose.optional(), steps: z.array(prose).max(12).optional(), projects: z.array(brief).max(64).optional(),
  instruction: prose.optional(), task: prose.optional(), detail: prose.optional(),
});
const overview = {
  summary: brief, detail: prose.optional(), themes: z.array(z.union([prose, z.object({
    theme: brief, detail: prose.optional(), projects: z.array(brief).max(64).optional(), count: count.optional(),
  })])).max(12).optional(), wins: z.array(prose).max(12).optional(), watch: z.array(prose).max(12).optional(),
};
export const synthesisSchema = z.object({ ...overview, items: z.array(suggestion.extend({ refs: z.array(count).min(1).max(8) })).max(8) });
export const adviceSchema = meta.extend({ days: range, reportCount: count.optional(), ...overview, items: z.array(suggestion.extend({
  refs: z.array(id).min(1).max(8), state: z.enum(decisions).optional(),
})).max(8) });
export type Advice = z.infer<typeof adviceSchema>;
export const phases = ["排队", "读取轨迹", "生成报告", "完成", "已取消", "失败"] as const;
export const jobSchema = z.object({
  id, at: count, stage: z.enum(phases), source: id.optional(), title: brief, days: range.optional(), error: brief.optional(),
});
export type Job = z.infer<typeof jobSchema>;
export const active = (job: Job) => phases.indexOf(job.stage) < 3;
export function inRange(days: number, now: number) {
  const first = new Date(now);
  first.setHours(0, 0, 0, 0);
  first.setDate(first.getDate() - days + 1);
  return (item: { at: number }) => item.at >= first.getTime() && item.at <= now;
}
const option = z.object({ id, name: brief });
const directory = z.object({
  agents: z.array(option.extend({ project: brief, updated: count })), profiles: z.array(option), workspaces: z.array(option),
});
export type Directory = z.infer<typeof directory>;
export const getDirectory = defineRpc({ name: "insights.directory", input: z.object({}), output: directory });
const snapshot = z.object({ settings: settingsSchema, reports: z.array(reportSchema), jobs: z.array(jobSchema), advice: z.array(adviceSchema) });
export type Insights = z.infer<typeof snapshot>;
export const readInsights = defineRpc({ name: "insights.read", input: z.object({}), output: snapshot });
const command = z.discriminatedUnion("op", [
  z.object({ op: z.literal("save"), settings: settingsSchema }),
  z.object({ op: z.literal("start"), source: id, incremental: z.boolean(), engine: engineSchema }),
  z.object({ op: z.literal("suggest"), days: range }),
  z.object({ op: z.literal("cancel"), id }),
  z.object({ op: z.literal("feedback"), id, index: count, state: z.enum(feedback) }),
  z.object({ op: z.literal("decide"), id, index: count, state: z.enum(decisions) }),
  z.object({ op: z.literal("send"), id, workspace: id.optional(), profile: id.optional(), text: z.string().trim().min(1).max(6000), confirmed: z.literal(true), request: id }),
]);
export type Command = z.infer<typeof command>;
export const changeInsights = defineRpc({ name: "insights.change", input: command, output: z.object({ agent: id.optional(), error: brief.optional() }) });

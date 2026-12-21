import { readFile, readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { active, adviceSchema, defaults, jobSchema, reportSchema, settingsSchema, type Insights } from "../../shared/insights";
import { pluginDataFile, writeTextAtomic } from "../data-dir";
import { clean, InsightError } from "./privacy";

const capacity = 64;
const indexSchema = z.array(jobSchema.extend({ id: z.uuid() })).max(capacity);
const ledger = z.array(adviceSchema).max(2);
const limit = 256 * 1024;

async function read<T>(path: string, schema: z.ZodType<T>, initial: T): Promise<T> {
  try {
    if ((await stat(path)).size > limit) throw new InsightError("分析文件超出容量");
    return schema.parse(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return initial;
    throw error;
  }
}

async function write(path: string, value: unknown) {
  const text = JSON.stringify(clean(value));
  if (Buffer.byteLength(text) > limit) throw new InsightError("分析文件超出容量");
  await writeTextAtomic(path, text);
}

export class InsightStore {
  private state?: Insights;
  private tail = Promise.resolve();
  private root: string;

  constructor(root = pluginDataFile("insights")) { this.root = root; }
  private file(name: string) { return join(this.root, name + ".json"); }
  private async load(): Promise<Insights> {
    const jobs = await read(this.file("index"), indexSchema, []);
    const reports: Insights["reports"] = [];
    for (const job of jobs) {
      if (active(job)) job.stage = "已取消";
      if (job.stage !== "完成" || !job.source) continue;
      const report = await read(this.file("reports/" + job.id), reportSchema.nullable(), null);
      if (report && report.id === job.id) reports.push(report);
      else job.stage = "失败";
    }
    const names = await readdir(join(this.root, "reports")).catch(() => []);
    for (const name of names) {
      if (/^[a-f0-9-]{36}\.json$/.test(name) && !reports.some(r => r.id + ".json" === name))
        await unlink(join(this.root, "reports", name)).catch(() => {});
    }
    return { jobs, reports, settings: await read(this.file("settings"), settingsSchema, defaults),
      advice: await read(this.file("advice"), ledger, []) };
  }

  read() { return this.transaction(); }

  transaction(edit?: (next: Insights) => void) {
    const operation = this.tail.then(async () => {
      const current = this.state ??= await this.load();
      if (!edit) return current;
      const next = structuredClone(current);
      edit(next);
      while (next.jobs.length > capacity) {
        const index = next.jobs.findLastIndex(job => !active(job));
        if (index < 0) throw new InsightError("分析队列已满");
        next.jobs.splice(index, 1);
      }
      next.reports = next.reports.filter(report => next.jobs.some(job => job.id === report.id));
      const changed = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b);
      if (changed(current.settings, next.settings)) await write(this.file("settings"), settingsSchema.parse(next.settings));
      if (changed(current.advice, next.advice)) await write(this.file("advice"), ledger.parse(next.advice));
      for (const report of next.reports) {
        if (changed(current.reports.find(r => r.id === report.id), report))
          await write(this.file("reports/" + z.uuid().parse(report.id)), reportSchema.parse(report));
      }
      if (changed(current.jobs, next.jobs)) await write(this.file("index"), indexSchema.parse(next.jobs));
      this.state = clean(next);
      for (const report of current.reports) {
        if (!next.reports.some(r => r.id === report.id)) await unlink(this.file("reports/" + report.id)).catch(() => {});
      }
      return this.state;
    });
    this.tail = operation.then(() => {}, () => {});
    return operation;
  }
}

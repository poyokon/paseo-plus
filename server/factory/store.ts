import { readFile } from "node:fs/promises";
import {
  FactoryRunSchema,
  isFactoryActiveStatus,
  type FactoryRun,
} from "../../shared/factory";
import { pluginDataFile, writeJsonAtomic } from "../data-dir";

const MAX_RETAINED_RUNS = 100;

function runPriority(run: FactoryRun): number {
  if (run.status === "running" || run.status === "needs_input" || run.status === "ready") return 2;
  if (isFactoryActiveStatus(run.status)) return 1;
  return 0;
}

export function retainRuns(runs: Iterable<FactoryRun>): FactoryRun[] {
  const ordered = [...runs].sort(
    (a, b) => runPriority(b) - runPriority(a) || b.updatedAt.localeCompare(a.updatedAt),
  );
  const activeCount = ordered.filter((run) => !run.archivedAt && isFactoryActiveStatus(run.status)).length;
  const limit = Math.max(MAX_RETAINED_RUNS, activeCount);
  let unarchivedCount = 0;
  return ordered.filter((run) => run.archivedAt || unarchivedCount++ < limit);
}

export class FactoryStore {
  readonly filePath: string;
  private warning: string | null = null;

  constructor(filePath = pluginDataFile("factory-runs.json")) {
    this.filePath = filePath;
  }

  get storageWarning(): string | null {
    return this.warning;
  }

  async assertWritable(): Promise<void> {
    if (this.warning) throw new Error(this.warning);
    const { warning } = await this.read();
    if (warning) this.warning = warning;
    if (this.warning) throw new Error(this.warning);
  }

  async load(): Promise<FactoryRun[]> {
    const { runs, warning } = await this.read();
    this.warning = warning;
    return warning ? runs : retainRuns(runs);
  }

  private async read(): Promise<{ runs: FactoryRun[]; warning: string | null }> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { runs: [], warning: null };
      throw error;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return { runs: [], warning: "factory-runs.json 内容损坏，已暂停覆盖写入" };
    }
    if (!Array.isArray(parsedJson)) {
      return { runs: [], warning: "factory-runs.json 格式异常，已暂停覆盖写入" };
    }
    const runs: FactoryRun[] = [];
    const seen = new Set<string>();
    for (const item of parsedJson) {
      const checked = FactoryRunSchema.safeParse(item);
      if (!checked.success || seen.has(checked.data.id)) continue;
      seen.add(checked.data.id);
      runs.push(checked.data);
    }
    const invalid = parsedJson.length - runs.length;
    return {
      runs,
      warning: invalid ? `忽略 ${invalid} 条无效或重复的任务记录，已暂停覆盖写入` : null,
    };
  }

  async save(runs: Iterable<FactoryRun>): Promise<FactoryRun[]> {
    await this.assertWritable();
    const retained = retainRuns(runs);
    await writeJsonAtomic(this.filePath, retained);
    return retained;
  }
}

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
  return [...runs]
    .sort((a, b) => runPriority(b) - runPriority(a) || b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, MAX_RETAINED_RUNS);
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

  async load(): Promise<FactoryRun[]> {
    this.warning = null;
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      this.warning = "factory-runs.json 内容损坏，已暂停覆盖写入";
      return [];
    }
    if (!Array.isArray(parsedJson)) {
      this.warning = "factory-runs.json 格式异常，已暂停覆盖写入";
      return [];
    }
    const runs: FactoryRun[] = [];
    const seen = new Set<string>();
    for (const item of parsedJson) {
      const checked = FactoryRunSchema.safeParse(item);
      if (!checked.success || seen.has(checked.data.id)) continue;
      seen.add(checked.data.id);
      runs.push(checked.data);
    }
    if (runs.length !== parsedJson.length) {
      this.warning = `忽略 ${parsedJson.length - runs.length} 条无法解析的任务记录`;
    }
    return retainRuns(runs);
  }

  async save(runs: Iterable<FactoryRun>): Promise<void> {
    const retained = retainRuns(runs);
    await writeJsonAtomic(this.filePath, retained);
    this.warning = null;
  }
}

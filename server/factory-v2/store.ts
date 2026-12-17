import { readFile } from "node:fs/promises";
import {
  FactoryLegacyRunSummarySchema,
  FactoryRunV2Schema,
  isFactoryV2ActiveStatus,
  type FactoryLegacyRunSummary,
  type FactoryRunV2,
} from "../../shared/factory-v2";
import { pluginDataFile, writeJsonAtomic } from "../data-dir";

const MAX_RETAINED_RUNS = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function runPriority(run: FactoryRunV2): number {
  if (run.status === "running" || run.status === "needs_input" || run.status === "ready") return 2;
  if (isFactoryV2ActiveStatus(run.status)) return 1;
  return 0;
}

export function retainRunsV2(runs: Iterable<FactoryRunV2>): FactoryRunV2[] {
  return [...runs]
    .sort((a, b) => runPriority(b) - runPriority(a) || b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, MAX_RETAINED_RUNS);
}

function extractLegacyPrUrl(item: Record<string, unknown>): string | null {
  const direct = readString(item.prUrl);
  if (direct) return direct;
  if (Array.isArray(item.stages)) {
    for (let index = item.stages.length - 1; index >= 0; index -= 1) {
      const stage = item.stages[index];
      if (!isRecord(stage) || !isRecord(stage.artifacts)) continue;
      const stagePr = readString(stage.artifacts.prUrl);
      if (stagePr) return stagePr;
    }
  }
  return null;
}

function extractLegacySummary(item: Record<string, unknown>): string | null {
  const direct = readString(item.summary);
  if (direct) return direct;
  if (Array.isArray(item.stages)) {
    for (let index = item.stages.length - 1; index >= 0; index -= 1) {
      const stage = item.stages[index];
      if (!isRecord(stage)) continue;
      const summary = readString(stage.summary);
      if (summary) return summary;
    }
  }
  const requirement = readString(item.requirement);
  return requirement ? requirement.slice(0, 160) : null;
}

export async function loadLegacyV1Summaries(
  filePath = pluginDataFile("factory-runs.json"),
): Promise<FactoryLegacyRunSummary[]> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch {
    return [];
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsedJson)) return [];

  const seen = new Set<string>();
  const summaries: FactoryLegacyRunSummary[] = [];
  for (const entry of parsedJson) {
    if (!isRecord(entry)) continue;
    const id = readString(entry.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const candidate = {
      id,
      title: readString(entry.title) ?? id,
      projectName: readString(entry.projectName) ?? readString(entry.workspaceName) ?? "未命名项目",
      status: readString(entry.status) ?? "unknown",
      currentStageId: readString(entry.currentStageId) ?? "unknown",
      updatedAt: readString(entry.updatedAt) ?? readString(entry.createdAt) ?? "",
      prUrl: extractLegacyPrUrl(entry),
      summary: extractLegacySummary(entry),
    };
    const checked = FactoryLegacyRunSummarySchema.safeParse(candidate);
    if (checked.success) summaries.push(checked.data);
  }
  return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export class FactoryV2Store {
  readonly filePath: string;
  readonly legacyFilePath: string;
  private warning: string | null = null;

  constructor(
    filePath = pluginDataFile("factory-runs-v2.json"),
    legacyFilePath = pluginDataFile("factory-runs.json"),
  ) {
    this.filePath = filePath;
    this.legacyFilePath = legacyFilePath;
  }

  get storageWarning(): string | null {
    return this.warning;
  }

  async load(): Promise<FactoryRunV2[]> {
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
      this.warning = "factory-runs-v2.json 内容损坏，已暂停覆盖写入";
      return [];
    }
    if (!Array.isArray(parsedJson)) {
      this.warning = "factory-runs-v2.json 格式异常，已暂停覆盖写入";
      return [];
    }
    const runs: FactoryRunV2[] = [];
    const seen = new Set<string>();
    for (const item of parsedJson) {
      const checked = FactoryRunV2Schema.safeParse(item);
      if (!checked.success || seen.has(checked.data.id)) continue;
      seen.add(checked.data.id);
      runs.push(checked.data);
    }
    if (runs.length !== parsedJson.length) {
      this.warning = `忽略 ${parsedJson.length - runs.length} 条无法解析的 v2 任务记录`;
    }
    return retainRunsV2(runs);
  }

  async save(runs: Iterable<FactoryRunV2>): Promise<void> {
    const retained = retainRunsV2(runs);
    await writeJsonAtomic(this.filePath, retained);
    this.warning = null;
  }

  async loadLegacySummaries(): Promise<FactoryLegacyRunSummary[]> {
    return loadLegacyV1Summaries(this.legacyFilePath);
  }
}

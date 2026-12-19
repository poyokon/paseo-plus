import { readFile, stat } from "node:fs/promises";
import {
  FactoryRunSchema,
  isFactoryActiveStatus,
  isFactoryTerminalPhase,
  type FactoryRun,
} from "../../shared/factory";
import { pluginDataFile, writeJsonAtomic } from "../data-dir";

const MAX_RETAINED_RUNS = 100;
const MAX_ARCHIVED_RUNS = 100;

type FileStamp =
  | { exists: false }
  | {
      exists: true;
      dev: bigint;
      ino: bigint;
      size: bigint;
      mtimeNs: bigint;
      ctimeNs: bigint;
    };

export type FactoryStoreIo = {
  readFile?: typeof readFile;
  stat?: typeof stat;
};

function sameStamp(a: FileStamp | null, b: FileStamp): boolean {
  if (!a) return false;
  if (!a.exists && !b.exists) return true;
  if (!a.exists || !b.exists) return false;
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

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
  const evictable = ordered.filter((run) =>
    run.archivedAt && isFactoryTerminalPhase(run.phase) && !isFactoryActiveStatus(run.status),
  ).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.archivedAt!.localeCompare(a.archivedAt!));
  const evicted = new Set(evictable.slice(MAX_ARCHIVED_RUNS));
  return ordered.filter((run) => run.archivedAt ? !evicted.has(run) : unarchivedCount++ < limit);
}

export class FactoryStore {
  readonly filePath: string;
  private readonly readFileImpl: typeof readFile;
  private readonly statImpl: typeof stat;
  private warning: string | null = null;
  private cachedStamp: FileStamp | null = null;
  private cachedWarning: string | null = null;
  private cachedRuns: FactoryRun[] | null = null;
  private cacheGeneration = 0;

  constructor(filePath = pluginDataFile("factory-runs.json"), io?: FactoryStoreIo) {
    this.filePath = filePath;
    this.readFileImpl = io?.readFile ?? readFile;
    this.statImpl = io?.stat ?? stat;
  }

  get storageWarning(): string | null {
    return this.warning;
  }

  private clearCache(): void {
    this.cacheGeneration += 1;
    this.cachedStamp = null;
    this.cachedWarning = null;
    this.cachedRuns = null;
  }

  private async readStamp(): Promise<FileStamp> {
    try {
      const info = await this.statImpl(this.filePath, { bigint: true });
      return {
        exists: true,
        dev: info.dev,
        ino: info.ino,
        size: info.size,
        mtimeNs: info.mtimeNs,
        ctimeNs: info.ctimeNs,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { exists: false };
      }
      throw error;
    }
  }

  private async readAndCache(): Promise<{ runs: FactoryRun[]; warning: string | null }> {
    const generation = this.cacheGeneration;
    const before = await this.readStamp();
    if (!before.exists) {
      if (this.cacheGeneration === generation) {
        this.cachedStamp = before;
        this.cachedWarning = null;
        this.cachedRuns = [];
      }
      return { runs: [], warning: null };
    }
    const result = await this.read();
    const after = await this.readStamp();
    if (this.cacheGeneration === generation) {
      if (sameStamp(before, after)) {
        this.cachedStamp = after;
        this.cachedWarning = result.warning;
        this.cachedRuns = structuredClone(result.runs);
      } else {
        this.clearCache();
      }
    }
    return result;
  }

  async assertWritable(): Promise<void> {
    if (this.warning) throw new Error(this.warning);
    const stamp = await this.readStamp();
    if (sameStamp(this.cachedStamp, stamp)) {
      if (this.cachedWarning) {
        this.warning = this.cachedWarning;
        throw new Error(this.warning);
      }
      return;
    }
    const { warning } = await this.readAndCache();
    if (warning) this.warning = warning;
    if (this.warning) throw new Error(this.warning);
  }

  async load(): Promise<FactoryRun[]> {
    const stamp = await this.readStamp();
    if (sameStamp(this.cachedStamp, stamp) && this.cachedRuns !== null) {
      this.warning = this.cachedWarning;
      const runs = structuredClone(this.cachedRuns);
      return this.warning ? runs : retainRuns(runs);
    }
    const { runs, warning } = await this.readAndCache();
    this.warning = warning;
    return warning ? runs : retainRuns(runs);
  }

  private async read(): Promise<{ runs: FactoryRun[]; warning: string | null }> {
    let raw: string;
    try {
      raw = await this.readFileImpl(this.filePath, "utf8");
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
    this.clearCache();
    const generation = this.cacheGeneration;
    await writeJsonAtomic(this.filePath, retained);
    const stamp = await this.readStamp();
    if (this.cacheGeneration === generation && stamp.exists) {
      this.cachedStamp = stamp;
      this.cachedWarning = null;
      this.cachedRuns = null;
    }
    return retained;
  }
}

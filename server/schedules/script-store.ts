import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import {
  ScheduleRunSchema,
  ScriptEscalationTrackerStateSchema,
  ScriptRunMetaSchema,
  ScriptScheduleConfigSchema,
  UtcDateTimeSchema,
  type ScheduleRun,
  type ScriptRunMeta,
} from "../../shared/schedules";
import { validateScriptScheduleConfig } from "../../shared/schedules-model";
import { pluginDataFile, writeJsonAtomic } from "../data-dir";

export const MAX_SCRIPT_SCHEDULES = 100;
export const MAX_SCRIPT_RUNS_PER_TASK = 200;

const DEFAULT_STORE_FILE_NAME = "script-schedules.json";

const DiskStoredScriptRecordSchema = z.strictObject({
  instanceToken: z.string().min(1).max(128).optional(),
  config: ScriptScheduleConfigSchema,
  runs: z.array(ScheduleRunSchema).max(MAX_SCRIPT_RUNS_PER_TASK),
  runMetaByKey: z.record(z.string(), ScriptRunMetaSchema),
  escalationState: ScriptEscalationTrackerStateSchema,
  nextAt: UtcDateTimeSchema.nullable(),
});

export const StoredScriptRecordSchema = z.strictObject({
  instanceToken: z.string().min(1).max(128),
  config: ScriptScheduleConfigSchema,
  runs: z.array(ScheduleRunSchema).max(MAX_SCRIPT_RUNS_PER_TASK),
  runMetaByKey: z.record(z.string(), ScriptRunMetaSchema),
  escalationState: ScriptEscalationTrackerStateSchema,
  nextAt: UtcDateTimeSchema.nullable(),
});
export type StoredScriptRecord = z.infer<typeof StoredScriptRecordSchema>;

const DiskStoredScriptFileSchema = z.strictObject({
  version: z.literal(1),
  items: z.array(DiskStoredScriptRecordSchema).max(MAX_SCRIPT_SCHEDULES),
});

const StoredScriptFileSchema = z.strictObject({
  version: z.literal(1),
  items: z.array(StoredScriptRecordSchema).max(MAX_SCRIPT_SCHEDULES),
});

function errnoCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export function scriptRunMetaKey(run: Pick<ScheduleRun, "id" | "attempt">): string {
  return `${run.id}#${run.attempt}`;
}

export function normalizeStoredRecord(
  record: Omit<StoredScriptRecord, "instanceToken"> & { instanceToken?: string },
): StoredScriptRecord {
  const sortedRuns = [...record.runs].sort(
    (a, b) =>
      Date.parse(b.scheduled_at) - Date.parse(a.scheduled_at) ||
      b.attempt - a.attempt ||
      Date.parse(b.started_at ?? b.scheduled_at) - Date.parse(a.started_at ?? a.scheduled_at),
  );
  const keptRuns = sortedRuns.slice(0, MAX_SCRIPT_RUNS_PER_TASK);
  const retainedKeys = new Set(keptRuns.map((run) => scriptRunMetaKey(run)));
  const prunedMeta: Record<string, ScriptRunMeta> = {};
  for (const [key, meta] of Object.entries(record.runMetaByKey)) {
    if (retainedKeys.has(key)) {
      prunedMeta[key] = meta;
    }
  }
  return {
    instanceToken:
      typeof record.instanceToken === "string" && record.instanceToken.trim().length > 0
        ? record.instanceToken
        : randomUUID(),
    config: record.config,
    runs: keptRuns,
    runMetaByKey: prunedMeta,
    escalationState: record.escalationState,
    nextAt: record.config.plan === "active" ? record.nextAt : null,
  };
}

export interface SafeScriptListResult {
  items: StoredScriptRecord[];
  error: string | null;
}

export interface ScriptTransactionResult<T> {
  result: T;
  records: StoredScriptRecord[];
}

export class ScriptStore {
  private readonly filePath: string;
  private tail: Promise<void> = Promise.resolve();
  private lastLoadError: string | null = null;

  constructor(filePath = pluginDataFile(DEFAULT_STORE_FILE_NAME)) {
    this.filePath = filePath;
  }

  getLoadError(): string | null {
    return this.lastLoadError;
  }

  async list(): Promise<StoredScriptRecord[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if (errnoCode(error) === "ENOENT") {
        this.lastLoadError = null;
        return [];
      }
      this.lastLoadError = "无法读取 script-schedules.json，请检查文件权限。";
      throw new Error(this.lastLoadError);
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      this.lastLoadError = "script-schedules.json 格式损坏，已安全隔离且未覆盖原文件。";
      throw new Error(this.lastLoadError);
    }

    const fileRes = DiskStoredScriptFileSchema.safeParse(parsedJson);
    if (!fileRes.success) {
      this.lastLoadError = "script-schedules.json 内容不符合规范，已安全隔离且未覆盖原文件。";
      throw new Error(this.lastLoadError);
    }

    const seenIds = new Set<string>();
    const items: StoredScriptRecord[] = [];
    for (const item of fileRes.data.items) {
      const cfgCheck = validateScriptScheduleConfig(item.config);
      if (!cfgCheck.ok || seenIds.has(item.config.id)) {
        this.lastLoadError = "script-schedules.json 包含非法或重复的任务配置，已安全隔离且未覆盖原文件。";
        throw new Error(this.lastLoadError);
      }
      seenIds.add(item.config.id);
      items.push(normalizeStoredRecord(item));
    }

    this.lastLoadError = null;
    return items;
  }

  async listSafe(): Promise<SafeScriptListResult> {
    try {
      const items = await this.list();
      return { items, error: null };
    } catch (error) {
      const message =
        error instanceof Error && error.message
          ? error.message
          : "script-schedules.json 读取失败，已安全隔离。";
      return { items: [], error: message };
    }
  }

  transaction<T>(
    change: (records: StoredScriptRecord[]) => T | Promise<T>,
  ): Promise<ScriptTransactionResult<T>> {
    const run = this.tail.then(async () => {
      const current = await this.list();
      const draft = structuredClone(current);
      const result = await change(draft);

      if (draft.length > MAX_SCRIPT_SCHEDULES) {
        throw new Error(`脚本定时任务数量不能超过 ${MAX_SCRIPT_SCHEDULES} 项。`);
      }

      const seenIds = new Set<string>();
      const normalized: StoredScriptRecord[] = [];
      for (const item of draft) {
        const cfgCheck = validateScriptScheduleConfig(item.config);
        if (!cfgCheck.ok) {
          throw new Error(cfgCheck.errors[0] ?? "脚本定时任务配置无效。");
        }
        if (seenIds.has(item.config.id)) {
          throw new Error(`脚本定时任务 ID 重复：${item.config.id}`);
        }
        seenIds.add(item.config.id);
        normalized.push(normalizeStoredRecord(item));
      }

      const validated = StoredScriptFileSchema.parse({
        version: 1,
        items: normalized,
      });
      await writeJsonAtomic(this.filePath, validated);
      this.lastLoadError = null;
      return {
        result,
        records: structuredClone(validated.items),
      };
    });

    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

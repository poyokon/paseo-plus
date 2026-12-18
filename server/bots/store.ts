import { lstat, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { botIdSchema, botRecordSchema, type BotRecord } from "../../shared/bots";
import { pluginDataDir, pluginDataFile, writeJsonAtomic } from "../data-dir";

const fileSchema = z.object({ version: z.literal(1), bots: z.array(botRecordSchema) }).refine(({ bots }) => {
  const ids = new Set<string>();
  const owners = new Map<string, string>();
  for (const bot of bots) {
    if (ids.has(bot.id)) return false;
    ids.add(bot.id);
    for (const agentId of [...bot.threads.map((thread) => thread.agentId), bot.activeAgentId]) {
      if (!agentId) continue;
      if (owners.has(agentId) && owners.get(agentId) !== bot.id) return false;
      owners.set(agentId, bot.id);
    }
  }
  return true;
});

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export class BotStore {
  private tail: Promise<void> = Promise.resolve();
  private listeners = new Set<(bots: BotRecord[]) => void>();

  private readonly file: string;
  private readonly root: string;

  constructor(file = pluginDataFile("bots.json"), root = pluginDataDir()) {
    this.file = file;
    this.root = root;
  }

  async read(): Promise<BotRecord[]> {
    let source: string;
    try {
      source = await readFile(this.file, "utf8");
    } catch (error) {
      if (missing(error)) return [];
      throw new Error("无法读取 Bot 数据", { cause: error });
    }
    try {
      return fileSchema.parse(JSON.parse(source)).bots;
    } catch (error) {
      throw new Error("Bot 数据损坏或版本不受支持，已暂停写入", { cause: error });
    }
  }

  transaction<T>(
    edit: (bots: BotRecord[]) => Promise<T> | T,
    rollback?: () => Promise<void>,
  ): Promise<T> {
    const operation = this.tail.then(async () => {
      const bots = await this.read();
      const previous = JSON.stringify(bots);
      let result: T;
      let next: ReturnType<typeof fileSchema.parse> | undefined;
      try {
        result = await edit(bots);
        if (JSON.stringify(bots) !== previous) {
          next = fileSchema.parse({ version: 1, bots });
          await writeJsonAtomic(this.file, next);
        }
      } catch (error) {
        try {
          await rollback?.();
        } catch {
          // Preserve the error that caused the transaction to fail.
        }
        throw error;
      }
      if (next) for (const listener of this.listeners) listener(next.bots);
      return result;
    });
    this.tail = operation.then(() => {}, () => {});
    return operation;
  }

  subscribe(listener: (bots: BotRecord[]) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async close(): Promise<void> {
    this.listeners.clear();
    await this.tail;
  }

  async home(id: string): Promise<string> {
    const safeId = botIdSchema.parse(id);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    let path = this.root;
    for (const name of ["bots", safeId, "home"]) {
      path = join(path, name);
      try {
        await mkdir(path, { mode: 0o700 });
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      }
      if (!(await lstat(path)).isDirectory()) throw new Error("Bot 目录不是普通目录");
    }
    return path;
  }
}

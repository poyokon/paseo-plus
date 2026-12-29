import { lstat, mkdir, open, stat } from "node:fs/promises";
import { constants, type BigIntStats } from "node:fs";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { botIdSchema, botRecordSchema, botThreadRefSchema, botRuntimeSchema, botMemoryListSchema, type BotMemoryItem, type BotRecord } from "../../shared/bots";
import { pluginDataDir, pluginDataFile, writeJsonAtomic, writeTextAtomic } from "../data-dir";

const draftReceiptSchema = z.object({
  forkedFromAgentId: z.string().min(1).optional(),
  hostId: z.string(),
  agentId: z.string(),
  runtime: botRuntimeSchema,
  requested: z.object({ thinking: z.boolean(), mode: z.string().nullable().optional(), options: z.boolean() }).optional(),
  baseProvider: z.string().optional(),
  baseModeId: z.string().optional(),
  workspaceId: z.string().optional(),
  submission: z.string(),
  state: z.enum(["creating", "ready", "sending", "sent"]),
});
export type DraftReceipt = z.infer<typeof draftReceiptSchema>;
const storedBotSchema = botRecordSchema.extend({
  threads: z.array(botThreadRefSchema.extend({ closedDraftId: botIdSchema.optional() })).default([]),
  backgroundHomes: z.record(z.string(), z.object({
    hostId: z.string(), key: z.string(), scopeKey: z.string(), token: z.string(), directory: z.string(), root: z.string(),
    projectId: z.string().optional(), sourceId: z.string().optional(), confirmed: z.boolean(),
  })).optional(),
  draftReceipts: z.record(botIdSchema, draftReceiptSchema).optional(),
});
export type StoredBot = z.infer<typeof storedBotSchema>;

function compactClosedDrafts(bot: StoredBot) {
  const receipts = bot.draftReceipts;
  if (!receipts) return;
  const completed = new Map<string, string>();
  for (const [draftId, receipt] of Object.entries(receipts)) {
    if (receipt.state === "sent" || receipt.state === "ready") completed.set(receipt.agentId, draftId);
  }
  if (!completed.size) return;
  for (const thread of bot.threads) {
    if (!thread.endedAt) continue;
    const draftId = completed.get(thread.agentId);
    if (!draftId || (thread.closedDraftId && thread.closedDraftId !== draftId)) continue;
    thread.closedDraftId = draftId;
    delete receipts[draftId];
  }
  if (!Object.keys(receipts).length) delete bot.draftReceipts;
}

const fileSchema = z.object({ version: z.literal(1), bots: z.array(storedBotSchema) }).refine(({ bots }) => {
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

type FileStamp = {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
};

function toFileStamp(info: BigIntStats): FileStamp {
  return {
    dev: info.dev,
    ino: info.ino,
    size: info.size,
    mtimeNs: info.mtimeNs,
    ctimeNs: info.ctimeNs,
  };
}

function sameStamp(a: FileStamp, b: FileStamp): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export class BotStore {
  private tail: Promise<void> = Promise.resolve();
  private listeners = new Set<(bots: BotRecord[]) => void>();
  private cached?: { stamp: FileStamp; bots: StoredBot[] };

  private readonly file: string;
  private readonly root: string;

  constructor(file = pluginDataFile("bots.json"), root = pluginDataDir()) {
    this.file = file;
    this.root = root;
  }

  async read(): Promise<StoredBot[]> {
    let info: BigIntStats;
    try {
      info = await stat(this.file, { bigint: true });
    } catch (error) {
      this.cached = undefined;
      if (missing(error)) return [];
      throw new Error("无法读取 Bot 数据", { cause: error });
    }
    const currentStamp = toFileStamp(info);
    if (this.cached && sameStamp(this.cached.stamp, currentStamp)) {
      return structuredClone(this.cached.bots);
    }
    let source: string;
    let stamp: FileStamp | undefined;
    try {
      const handle = await open(this.file, "r");
      try {
        const before = toFileStamp(await handle.stat({ bigint: true }));
        source = await handle.readFile("utf8");
        const after = toFileStamp(await handle.stat({ bigint: true }));
        stamp = sameStamp(before, after) ? after : undefined;
      } finally {
        await handle.close();
      }
    } catch (error) {
      this.cached = undefined;
      if (missing(error)) return [];
      throw new Error("无法读取 Bot 数据", { cause: error });
    }
    try {
      const bots = fileSchema.parse(JSON.parse(source)).bots;
      this.cached = stamp ? { stamp, bots } : undefined;
      return structuredClone(bots);
    } catch (error) {
      this.cached = undefined;
      throw new Error("Bot 数据损坏或版本不受支持，已暂停写入", { cause: error });
    }
  }

  transaction<T>(
    edit: (bots: StoredBot[]) => Promise<T> | T,
    rollback?: () => Promise<void>,
  ): Promise<T> {
    const operation = this.tail.then(async () => {
      const bots = await this.read();
      const previous = JSON.stringify(bots);
      const publicBefore = this.listeners.size ? JSON.stringify(bots.map(bot => botRecordSchema.parse(bot))) : null;
      let result: T;
      let next: ReturnType<typeof fileSchema.parse> | undefined;
      try {
        result = await edit(bots);
        for (const bot of bots) compactClosedDrafts(bot);
        if (JSON.stringify(bots) !== previous) {
          next = fileSchema.parse({ version: 1, bots });
          this.cached = undefined;
          await writeJsonAtomic(this.file, next);
          this.cached = undefined;
        }
      } catch (error) {
        try {
          await rollback?.();
        } catch {
        }
        throw error;
      }
      if (next && this.listeners.size) {
        const snapshot = next.bots.map(bot => botRecordSchema.parse(bot));
        if (JSON.stringify(snapshot) === publicBefore) return result;
        for (const listener of this.listeners) {
          try {
            listener(structuredClone(snapshot));
          } catch {
            console.warn("[bots] 无法通知 Bot 数据订阅者");
          }
        }
      }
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
    this.cached = undefined;
    await this.tail;
  }

  async workspaceDir(id: string, customRoot?: string): Promise<{ root: string; botDir: string }> {
    const safeId = botIdSchema.parse(id);
    const custom = customRoot?.trim();
    if (custom && !isAbsolute(custom)) throw new Error("Bot 工作区根目录必须是绝对路径");
    if (custom?.split(sep).includes("..")) throw new Error("Bot 工作区根目录不能包含上级目录");
    const root = custom ? resolve(custom) : resolve(this.root, "bot-workspaces");
    if (custom) {
      const anchor = parse(root).root;
      let path = anchor;
      for (const part of relative(anchor, root).split(sep).filter(Boolean)) {
        path = join(path, part);
        await this.ensureDirectory(path, true);
      }
    } else {
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      if (!(await lstat(this.root)).isDirectory()) throw new Error("Bot 数据目录不是普通目录");
      await this.ensureDirectory(root, true);
    }
    const botDir = join(root, safeId);
    await this.ensureDirectory(botDir, true);
    return { root, botDir };
  }

  private async ensureDirectory(path: string, create: boolean) {
    try {
      if (create) await mkdir(path, { mode: 0o700 });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
    if (!(await lstat(path)).isDirectory()) throw new Error("Bot 目录不是普通目录");
  }

  async readMemory(id: string): Promise<BotMemoryItem[]> {
    try {
      const path = join(await this.botDirectory(id, null, false), "memory-items.json");
      if (!(await lstat(path)).isFile()) throw new Error("Bot 记忆必须是普通文件");
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 4_000_000) throw new Error("Bot 记忆文件无效");
        return botMemoryListSchema.parse(JSON.parse(await handle.readFile("utf8"))).items;
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (missing(error)) return [];
      throw new Error("无法读取 Bot 记忆，请检查文件格式和目录", { cause: error });
    }
  }

  async writeMemory(id: string, items: BotMemoryItem[]) {
    const path = join(await this.botDirectory(id, null, true), "memory-items.json");
    const stat = await lstat(path).catch((error: unknown) => {
      if (!missing(error)) throw error;
    });
    if (stat && !stat.isFile()) throw new Error("Bot 记忆必须是普通文件");
    await writeJsonAtomic(path, botMemoryListSchema.parse({ items }));
  }

  handoffsDir(id: string) {
    return this.botDirectory(id, "handoffs", true);
  }

  async writeHandoff(id: string, file: string, content: string) {
    this.validateHandoffFile(file);
    await writeTextAtomic(join(await this.handoffsDir(id), file), content);
  }

  async readHandoff(id: string, file: string) {
    this.validateHandoffFile(file);
    const dir = await this.botDirectory(id, "handoffs", false);
    const path = join(dir, file);
    if (!(await lstat(path)).isFile()) throw new Error("交接摘要不是普通文件");
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 96_000) throw new Error("交接摘要文件无效");
      const buffer = Buffer.alloc(stat.size);
      const { bytesRead } = await handle.read(buffer);
      return buffer.toString("utf8", 0, bytesRead);
    } finally {
      await handle.close();
    }
  }

  private validateHandoffFile(file: string) {
    if (!/^[0-9TZ-]{24}-[a-f0-9-]{36}\.md$/.test(file)) throw new Error("交接摘要文件名无效");
  }

  private async botDirectory(id: string, leaf: string | null, create: boolean): Promise<string> {
    const safeId = botIdSchema.parse(id);
    if (create) await mkdir(this.root, { recursive: true, mode: 0o700 });
    if (!(await lstat(this.root)).isDirectory()) throw new Error("Bot 数据目录不是普通目录");
    let path = this.root;
    for (const name of ["bots", safeId, ...(leaf ? [leaf] : [])]) {
      path = join(path, name);
      await this.ensureDirectory(path, create);
    }
    return path;
  }
}

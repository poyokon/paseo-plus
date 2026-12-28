import { constants } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { listUpstreamBotsRpc, saveUpstreamBindingRpc, deleteUpstreamBindingRpc,
  upstreamOwnerId, upstreamOwnerKey, upstreamBotSchema, upstreamBindingSchema, type UpstreamBot, type UpstreamBinding } from "../../shared/upstream-bots";
import { pluginDataFile, writeJsonAtomic } from "../data-dir";

const settings = z.object({ bots: z.array(upstreamBotSchema) });
const bindings = z.array(upstreamBindingSchema).refine(rows => new Set(rows.map(b => b.botId)).size === rows.length);

export class UpstreamBots {
  private cached?: { stamp: string; bots: UpstreamBot[] };
  private tail = Promise.resolve();

  constructor(
    source = join(process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo"),
      "plugin-settings", "paseo-bots", "bots.json"),
    file = pluginDataFile("upstream-bot-bindings.json"),
  ) {
    this.source = source;
    this.file = file;
  }
  private readonly source: string;
  private readonly file: string;

  async discover(): Promise<UpstreamBot[]> {
    try {
      const info = await lstat(this.source, { bigint: true });
      if (!info.isFile()) return [];
      const stamp = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join("/");
      if (this.cached?.stamp === stamp) return structuredClone(this.cached.bots);
      const handle = await open(this.source, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const doc = JSON.parse(await handle.readFile("utf8"));
        const { bots } = settings.parse(doc.values ?? doc);
        if (new Set(bots.map(bot => bot.id)).size !== bots.length) return [];
        this.cached = { stamp, bots };
        return structuredClone(bots);
      } finally {
        await handle.close();
      }
    } catch {
      this.cached = undefined;
      return [];
    }
  }

  async findOwner(id: string) {
    const key = upstreamOwnerKey(id);
    if (!key) return;
    const bot = (await this.discover()).find(entry => entry.id === key);
    if (bot) return { id, name: bot.name };
  }

  async policy(botId: string) {
    const binding = (await this.readBindings()).find(row => row.botId === botId && row.enabled);
    if (!binding || !(await this.discover()).some(bot => bot.id === botId)) return;
    return { ...binding, id: upstreamOwnerId(botId) };
  }

  async readBindings(): Promise<UpstreamBinding[]> {
    try {
      return bindings.parse(JSON.parse(await readFile(this.file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error("无法读取原版 Bot 绑定，已暂停修改");
    }
  }

  update(botId: string, binding?: UpstreamBinding) {
    const operation = this.tail.then(async () => {
      const rows = await this.readBindings();
      const next = rows.filter(row => row.botId !== botId);
      if (binding) {
        if (binding.botId !== botId || !(await this.discover()).some(bot => bot.id === botId)) {
          throw new Error("原版 Bot 不存在");
        }
        next.push(upstreamBindingSchema.parse(binding));
      } else if (rows.length === next.length) return false;
      await writeJsonAtomic(this.file, next);
      return true;
    });
    this.tail = operation.then(() => {}, () => {});
    return operation;
  }

  register(server: PluginServerContext) {
    server.handle(listUpstreamBotsRpc, async () => ({ bots: await this.discover(), bindings: await this.readBindings() }));
    server.handle(saveUpstreamBindingRpc, async input => {
      await this.update(input.botId, input);
      return input;
    });
    server.handle(deleteUpstreamBindingRpc, ({ botId }) => this.update(botId));
  }
}

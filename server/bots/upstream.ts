import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { sidebarBotsRpc, upstreamAvatarRpc, upstreamAvatarSchema, upstreamImage, listUpstreamBotsRpc, saveUpstreamBindingRpc, deleteUpstreamBindingRpc,
  upstreamOwnerId, upstreamOwnerKey, upstreamBotSchema, upstreamBindingSchema, type UpstreamBot, type UpstreamBinding } from "../../shared/upstream-bots";
import { botRuntimeSchema } from "../../shared/bots";
import { pluginDataFile, writeJsonAtomic } from "../data-dir";

const settings = z.object({ bots: z.array(z.unknown()) });
const identity = upstreamBotSchema.extend({
  avatar: z.unknown().optional(), archived: z.unknown().optional(), enabled: z.unknown().optional(),
});
const privateScheduleConfig = botRuntimeSchema.extend({
  model: botRuntimeSchema.shape.model.nullish(),
  modeId: botRuntimeSchema.shape.modeId.nullish(),
  thinkingOptionId: botRuntimeSchema.shape.thinkingOptionId.nullish(),
  soul: z.string().default(""),
  hostId: z.string().nullable().optional(),
});
const avatarSource = upstreamAvatarSchema.omit({ imageId: true }).extend({ imageUrl: z.unknown().optional() });

function safeImage(value: unknown) {
  const result = upstreamImage.safeParse(value);
  if (!result.success) return;
  const [prefix, encoded] = result.data.split(",");
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length > 512 * 1024 || bytes.toString("base64") !== encoded) return;
  const format = prefix.slice("data:image/".length, -";base64".length);
  const magic = bytes.subarray(0, 12).toString("hex");
  if (format === "png" && magic.startsWith("89504e470d0a1a0a") ||
      format === "jpeg" && magic.startsWith("ffd8ff") ||
      format === "gif" && /^47494638(37|39)61/.test(magic) ||
      format === "webp" && /^52494646.{8}57454250/.test(magic)) return result.data;
}

type Directory = { stamp: string; bots: UpstreamBot[]; images: Map<string, string>; configs: Map<string, z.infer<typeof privateScheduleConfig>> };
function projectDirectory(doc: unknown, stamp: string): Directory {
  const images = new Map<string, string>();
  const configs: Directory["configs"] = new Map();
  const raw = settings.parse(doc).bots;
  const rows = raw.map(row => identity.parse(row));
  if (new Set(rows.map(bot => bot.id)).size !== rows.length) throw new Error("原版 Bot ID 重复");
  const bots = rows.map(({ avatar, archived = false, enabled = true, ...bot }, index) => {
    const config = privateScheduleConfig.safeParse(raw[index]);
    if (archived === false && enabled === true && config.success) configs.set(bot.id, config.data);
    const parsed = avatarSource.safeParse(avatar);
    if (!parsed.success) return bot;
    const { imageUrl, ...style } = parsed.data;
    const image = safeImage(imageUrl);
    if (!image) return { ...bot, avatar: style };
    const imageId = createHash("sha256").update(image).digest("hex").slice(0, 32);
    images.set(bot.id, image);
    return { ...bot, avatar: { ...style, imageId } };
  });
  return { stamp, bots, images, configs };
}
const bindings = z.array(upstreamBindingSchema).refine(rows => new Set(rows.map(b => b.botId)).size === rows.length);

export class UpstreamBots {
  private cached?: Directory;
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

  private async directory() {
    try {
      const info = await lstat(this.source, { bigint: true });
      if (!info.isFile()) return;
      const stamp = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join("/");
      if (this.cached?.stamp === stamp) return this.cached;
      const handle = await open(this.source, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const doc = JSON.parse(await handle.readFile("utf8"));
        this.cached = projectDirectory(doc.values ?? doc, stamp);
        return this.cached;
      } finally {
        await handle.close();
      }
    } catch {
      this.cached = undefined;
    }
  }

  async discover(): Promise<UpstreamBot[]> {
    return structuredClone((await this.directory())?.bots ?? []);
  }

  async avatar(botId: string, imageId: string) {
    const directory = await this.directory();
    const bot = directory?.bots.find(bot => bot.id === botId);
    return bot?.avatar?.imageId === imageId ? directory?.images.get(botId) ?? null : null;
  }

  async findOwner(id: string) {
    const key = upstreamOwnerKey(id);
    if (!key) return;
    const bot = (await this.discover()).find(entry => entry.id === key);
    if (bot) return { id, name: bot.name };
  }

  async scheduledBot(ownerId: string) {
    const key = upstreamOwnerKey(ownerId);
    if (!key || !(await this.readBindings()).some(row => row.enabled && row.botId === key)) return;
    const directory = await this.directory();
    const bot = directory?.bots.find(entry => entry.id === key);
    const config = directory?.configs.get(key);
    if (!bot || !config) return;
    return structuredClone({ ...bot, ...config });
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
    server.handle(sidebarBotsRpc, async () => (await this.discover()).map(({ id, name, avatar }) => ({ id, name, avatar })));
    server.handle(upstreamAvatarRpc, ({ botId, imageId }) => this.avatar(botId, imageId));
    server.handle(listUpstreamBotsRpc, async () => {
      const [directory, bindings] = await Promise.all([this.directory(), this.readBindings()]);
      const scheduleBotIds = bindings.filter(row => row.enabled && directory?.configs.has(row.botId)).map(row => row.botId);
      return { bots: structuredClone(directory?.bots ?? []), bindings, scheduleBotIds };
    });
    server.handle(saveUpstreamBindingRpc, async input => {
      await this.update(input.botId, input);
      return input;
    });
    server.handle(deleteUpstreamBindingRpc, ({ botId }) => this.update(botId));
  }
}

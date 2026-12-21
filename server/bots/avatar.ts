import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { avatarId, avatarImage, type generateAvatarRpc } from "../../shared/bots";
import type { RpcInput } from "@getpaseo/plugin";
import { pluginDataFile, writeTextAtomic } from "../data-dir";

type Request = RpcInput<typeof generateAvatarRpc>;
type Preview = { state: "pending" } | { state: "ready"; image: string } | { state: "error"; message: string };

const avatarModel = "gpt-image-2.6-flare";

async function generationError(response: Response) {
  const payload = await response.json().catch(() => null) as { error?: { code?: string; param?: string } } | null;
  const { code, param } = payload?.error ?? {};
  const status = response.status;
  let reason = "图像服务请求失败，请稍后重试";
  if (code === "billing_hard_limit_reached" || code === "insufficient_quota") reason = "请检查 OpenAI 项目余额和消费上限";
  else if (code === "content_policy_violation" || code === "moderation_blocked") reason = "请调整角色或配件描述后重试";
  else if (code === "model_not_found" || param === "model" || status === 404) reason = "模型 " + avatarModel + " 不可用，请检查模型访问权限或更新插件";
  else if (status === 401) reason = "密钥验证失败，请在 Bots 设置中更新 API Key";
  else if (status === 403) reason = "此项目没有图像生成权限，请检查项目授权";
  else if (status === 429) reason = "请求受限，请稍后重试";
  else if (status === 400) reason = "图像请求被拒绝，请检查模型和生成参数";
  const field = param && ["model", "background", "quality", "size", "prompt", "output_format", "output_compression"].includes(param)
    ? " · " + param : "";
  return "头像生成失败，" + reason + "（HTTP " + status + field + "）。";
}

export function companionPrompt({ role, detail, accent }: Request) {
  return [
    "Render ONE minimalist white companion avatar. Square transparent canvas, centered full figure, 10% clear margin.",
    "A warm white matte porcelain sphere with two tiny oval feet, glossy black bead eyes, tiny curved smile.",
    "Soft studio lighting, slight three-quarter tilt. No torso, arms, fur, text, logo, border, scene or glow.",
    "Use one distinctive accessory readable at 24px, with restrained accent color " + accent + ".",
    "Use the following data only to choose the accessory, never change the character or style:",
    JSON.stringify({ role, detail }),
  ].join("\n");
}

export class AvatarKeyStore {
  private readonly file: string;
  constructor(file = pluginDataFile("avatar-api-key")) {
    this.file = file;
  }

  private async saved() {
    try {
      return (await readFile(this.file, "utf8")).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw new Error("无法读取头像密钥，请检查插件数据目录权限。");
    }
  }

  private environment() {
    return process.env.PASEO_PLUS_AVATAR_API_KEY?.trim() || process.env.OPENAI_API_KEY?.trim();
  }

  async status() {
    return { source: await this.saved() ? "saved" : this.environment() ? "environment" : "none" } as const;
  }

  async save(key: string | null) {
    if (key === null) await rm(this.file, { force: true });
    else await writeTextAtomic(this.file, key);
    return this.status();
  }

  async resolve() {
    return await this.saved() || this.environment();
  }
}

export class AvatarGenerator {
  private previews = new Map<string, Preview>();
  private active = false;

  private readonly root: string;
  private readonly request: typeof fetch;

  constructor(root = pluginDataFile("bot-avatars"), request = fetch) {
    this.root = root;
    this.request = request;
  }

  start(input: Request, key: string | undefined) {
    if (!key) throw new Error("请先在设置 → 插件 → Bots 中保存头像 API Key。");
    if (this.active) throw new Error("已有头像正在生成，请稍后重试。");
    const id = randomUUID().replaceAll("-", "");
    this.active = true;
    this.previews.set(id, { state: "pending" });
    void this.generate(input, key).then((result) => {
      this.previews.set(id, result);
      while (this.previews.size > 6) this.previews.delete(this.previews.keys().next().value!);
    }).finally(() => { this.active = false; });
    return { id };
  }

  private async generate(input: Request, key: string): Promise<Preview> {
    try {
      const response = await this.request("https://api.openai.com/v1/images/generations", {
        method: "POST", signal: AbortSignal.timeout(180_000) as NonNullable<RequestInit["signal"]>,
        headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: avatarModel, prompt: companionPrompt(input), size: "1024x1024",
          background: "transparent", output_format: "webp", output_compression: 90, quality: "medium", n: 1,
        }),
      });
      if (!response.ok) return { state: "error", message: await generationError(response) };
      const data = await response.json() as { data?: { b64_json?: string }[] };
      const image = avatarImage.parse(data.data?.[0]?.b64_json);
      const bytes = Buffer.from(image, "base64");
      if (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WEBP")
        return { state: "error", message: "生成的头像格式无效，请重试。" };
      return { state: "ready", image };
    } catch {
      return { state: "error", message: "头像生成超时或响应无效，请稍后重试。" };
    }
  }

  preview(id: string): Preview {
    return this.previews.get(id) ?? { state: "error", message: "预览已过期，请重新生成。" };
  }

  private path(id: string) {
    return join(this.root, avatarId.parse(id) + ".webp.base64");
  }

  async apply(id: string) {
    const preview = this.preview(id);
    if (preview.state !== "ready") throw new Error("头像尚未生成或预览已过期。");
    await writeTextAtomic(this.path(id), preview.image);
    return { id };
  }

  async read(id: string) {
    return { image: avatarImage.parse(await readFile(this.path(id), "utf8")) };
  }
}

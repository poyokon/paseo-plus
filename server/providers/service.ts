import type { PluginServerContext } from "@getpaseo/plugin/server";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { changeProvider, changeSchema, deepSeek, providerGlyphs, providerSchema, readProviders } from "../../shared/providers";
import { pluginDataFile, writeJsonAtomic } from "../data-dir";

const stored = z.object({
  revision: z.string(),
  entries: z.array(z.object({ provider: providerSchema, key: z.string().optional() })).max(32),
}).refine(({ entries }) => entries.some(e => e.provider.id === "dsh") &&
  new Set(entries.map(e => e.provider.id)).size === entries.length);
type State = z.infer<typeof stored>;

function load(path: string): State {
  try {
    return stored.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { revision: "initial", entries: [{ provider: deepSeek }] };
    }
    throw new Error("无法读取 ACP 提供商文件，请检查格式和访问权限。");
  }
}

function localIds(path: string) {
  try {
    const providers = JSON.parse(readFileSync(path, "utf8")).agents?.providers ?? {};
    return new Set(Object.keys(providers).filter(id => providers[id]?.extends));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? new Set<string>() : null;
  }
}

export function registration({ provider, key }: State["entries"][number]) {
  const { id, label, command, icon, models, keyVariable } = provider;
  const base = runAcpProvider({
    id, label, command,
    icon: icon === "default" || icon === "custom" ? undefined : `server/providers/${icon}.svg`,
    transformers: models.length ? [{
      discover: catalog => ({ ...catalog, models, defaultModel: models.find(m => m.isDefault)?.id ?? models[0].id }),
      config: state => ({ ...state, models }),
    }] : [],
  });
  const connect = base.connect;
  if (key && keyVariable) {
    base.connect = request => {
      const launch = request.launch;
      const matches = launch && (isAbsolute(command[0]) ? resolve(command[0]) === launch.command :
        (launch.env.PATH ?? process.env.PATH ?? "").split(delimiter).some(dir =>
          isAbsolute(dir) && join(dir, command[0]) === launch.command));
      if (!matches || JSON.stringify(launch.args) !== JSON.stringify(command.slice(1))) {
        throw new Error("启动命令已被覆盖，未向其他命令传递保存的密钥。");
      }
      return connect({ ...request, launch: { ...launch, env: { ...launch.env, [keyVariable]: key } } });
    };
  }
  const cacheKey = base.getCatalogCacheKey;
  if (cacheKey) base.getCatalogCacheKey = async input => createHash("sha256")
    .update(JSON.stringify([await cacheKey(input), models, key])).digest("hex");
  return base;
}

export function registerProviders(server: PluginServerContext, path = pluginDataFile("acp-providers.json"),
  config = join(process.env.PASEO_HOME || join(homedir(), ".paseo"), "config.json")) {
  let initial: State | undefined;
  try {
    initial = load(path);
  } catch {
    console.warn("[acp] 提供商文件不可用，已跳过注册。");
  }
  for (const entry of initial?.entries ?? []) {
    if (entry.provider.enabled) server.registerProvider(registration(entry));
  }
  function snapshot(state: State) {
    const local = localIds(config);
    return {
      revision: state.revision, pending: state.revision !== initial?.revision,
      entries: state.entries.map(({ provider, key }) => ({
        provider, hasKey: !!key, local: local?.has(provider.id) ?? null,
      })),
    };
  }
  server.handle(providerGlyphs, () => (initial?.entries ?? []).flatMap(({ provider }) =>
    provider.enabled && provider.icon === "custom" && provider.glyph ? [{ id: provider.id, path: provider.glyph }] : []));
  server.handle(readProviders, () => snapshot(load(path)));
  let writing = false;
  server.handle(changeProvider, async input => {
    const change = changeSchema.parse(input);
    const state = load(path);
    if (writing || state.revision !== change.revision) throw new Error("设置已更新，请刷新后重试。");
    if (change.action === "remove") {
      if (change.id === "dsh") throw new Error("内置提供商只能停用。");
      state.entries = state.entries.filter(e => e.provider.id !== change.id);
    } else {
      const { provider, key } = change;
      const index = state.entries.findIndex(e => e.provider.id === provider.id);
      const previous = state.entries[index];
      if (previous?.key && key === undefined && (previous.provider.keyVariable !== provider.keyVariable ||
          JSON.stringify(previous.provider.command) !== JSON.stringify(provider.command))) {
        throw new Error("更换命令或变量时，请重新填写或清除密钥。");
      }
      const next = { provider, key: key === undefined ? previous?.key : key ?? undefined };
      if (next.key && !provider.keyVariable) throw new Error("请指定密钥环境变量。");
      if (index < 0) state.entries.push(next);
      else state.entries[index] = next;
    }
    state.revision = randomUUID();
    if (!stored.safeParse(state).success) throw new Error("提供商配置无效或超过 32 项。");
    writing = true;
    try {
      await writeJsonAtomic(path, state);
      return snapshot(state);
    } finally {
      writing = false;
    }
  });
}

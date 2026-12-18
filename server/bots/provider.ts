import type { PluginHandlerContext } from "@getpaseo/plugin/server";

type Paseo = PluginHandlerContext["paseo"];

export async function ensureProviderConfigured(paseo: Paseo, rawProvider: string): Promise<void> {
  if (typeof paseo.providers?.snapshot !== "function") return;
  let snapshot;
  try {
    snapshot = await paseo.providers.snapshot();
  } catch {
    return;
  }
  if (!snapshot || snapshot.notModified || !Array.isArray(snapshot.entries) ||
      (snapshot.entries.length === 0 && snapshot.compactSnapshot)) return;
  const provider = rawProvider.split("/")[0];
  const entry = snapshot.entries.find((item) => item.provider === provider);
  if (!entry || entry.enabled === false || entry.status === "unavailable") {
    throw new Error(`模型服务商「${rawProvider}」尚未配置，请先在设置中配置或在编辑 Bot 时更换模型。`);
  }
}

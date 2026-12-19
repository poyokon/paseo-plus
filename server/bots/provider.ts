import { normalizeProviderId } from "../../shared/bots";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";

type Paseo = PluginHandlerContext["paseo"];
type Snapshot = Awaited<ReturnType<Paseo["providers"]["snapshot"]>>;
type ProviderEntries = Snapshot["entries"];

const PROVIDER_TTL_MS = 45_000;
const snapshots = new WeakMap<Paseo, { entries: ProviderEntries; expiresAt: number }>();
const pending = new WeakMap<Paseo, Promise<ProviderEntries | undefined>>();

function fetchProviders(paseo: Paseo) {
  const existing = pending.get(paseo);
  if (existing) return existing;
  const request = Promise.resolve().then(() => paseo.providers.snapshot()).then((snapshot) => {
    if (!snapshot || snapshot.notModified || !Array.isArray(snapshot.entries) ||
        (snapshot.entries.length === 0 && snapshot.compactSnapshot)) return undefined;
    snapshots.set(paseo, { entries: snapshot.entries, expiresAt: Date.now() + PROVIDER_TTL_MS });
    return snapshot.entries;
  }).catch(() => undefined).finally(() => { pending.delete(paseo); });
  pending.set(paseo, request);
  return request;
}

export async function ensureProviderConfigured(paseo: Paseo, rawProvider: string): Promise<void> {
  if (typeof paseo.providers?.snapshot !== "function") return;
  const provider = normalizeProviderId(rawProvider);
  const isConfigured = (entries: ProviderEntries) => {
    const entry = entries.find((item) => item.provider === provider);
    return entry && entry.enabled !== false && entry.status !== "unavailable";
  };
  const cached = snapshots.get(paseo);
  if (cached && cached.expiresAt > Date.now() && isConfigured(cached.entries)) return;
  const entries = await fetchProviders(paseo);
  if (entries && !isConfigured(entries)) {
    throw new Error(`模型服务商「${rawProvider}」尚未配置，请先在设置中配置或在编辑 Bot 时更换模型。`);
  }
}

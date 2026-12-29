import { normalizeProviderId, safeBotMode, type BotDraft, type BotRecord } from "../../shared/bots";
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

export async function ensureProviderConfigured(paseo: Paseo, rawProvider: string, strict = false) {
  if (strict && typeof paseo.providers?.snapshot !== "function") throw new Error("无法确认目标模型服务商配置");
  if (typeof paseo.providers?.snapshot !== "function") return;
  const provider = normalizeProviderId(rawProvider);
  const isConfigured = (entries: ProviderEntries) => {
    const entry = entries.find((item) => item.provider === provider);
    return entry && entry.enabled !== false && entry.status !== "unavailable";
  };
  const cached = snapshots.get(paseo);
  if (!strict && cached && cached.expiresAt > Date.now() && isConfigured(cached.entries)) return;
  const entries = await fetchProviders(paseo);
  if (strict && !entries) throw new Error("无法确认目标模型服务商配置");
  if (entries && !isConfigured(entries)) {
    throw new Error(`模型服务商「${rawProvider}」尚未配置，请先在设置中配置或在编辑 Bot 时更换模型。`);
  }
  return entries?.find(item => item.provider === provider);
}

export async function validateBotMode(paseo: Paseo, provider: string, modeId: string,
  available?: readonly { id: string }[]) {
  let modes = available;
  if (!modes?.length) {
    const listed = await paseo.providers.listModes?.(normalizeProviderId(provider)).catch(() => undefined);
    modes = listed && !listed.error ? listed.modes : undefined;
    if (!modes?.length) modes = (await ensureProviderConfigured(paseo, provider, true))?.modes;
  }
  if (!modes?.some(mode => mode.id === modeId)) throw new Error("服务商不支持所选权限模式");
}

export function isUnattendedBotMode(agent: {
  currentModeId?: string | null;
  availableModes?: readonly { id: string; isUnattended?: boolean }[] | null;
}) {
  return agent.currentModeId === "full-access" ||
    agent.availableModes?.some(mode => mode.id === agent.currentModeId && mode.isUnattended === true) === true;
}

export type ScheduledModeDescriptor = {
  id: string;
  isUnattended?: boolean;
  permissionTier?: string;
};

function isConfirmedSafeMode(mode: ScheduledModeDescriptor): boolean {
  if (mode.id === "full-access" || mode.isUnattended === true) return false;
  if (mode.isUnattended === false) return true;
  if (mode.permissionTier === "safe" || mode.permissionTier === "moderate") return true;
  return safeBotMode([mode]) === mode.id;
}

function isConfirmedSafeModeInList(
  modes: readonly ScheduledModeDescriptor[],
  modeId: string,
): boolean {
  if (modeId === "full-access") return false;
  const matches = modes.filter((item) => item.id === modeId);
  if (matches.length === 0) return false;
  if (matches.some((item) => item.isUnattended === true)) return false;
  return matches.every((item) => isConfirmedSafeMode(item));
}

export async function resolveScheduledProviderModes(
  paseo: Paseo,
  rawProvider: string,
): Promise<{
  entry: ProviderEntries[number] | undefined;
  modes: readonly ScheduledModeDescriptor[] | undefined;
}> {
  const provider = normalizeProviderId(rawProvider);
  const entry = await ensureProviderConfigured(paseo, provider, true).catch(() => undefined);
  const listed = await paseo.providers?.listModes?.(provider).catch(() => undefined);
  const listedModes =
    listed && !listed.error && listed.modes?.length
      ? (listed.modes as readonly ScheduledModeDescriptor[])
      : undefined;
  const entryModes = entry?.modes?.length
    ? (entry.modes as readonly ScheduledModeDescriptor[])
    : undefined;
  const modes =
    listedModes && entryModes
      ? [...listedModes, ...entryModes]
      : (listedModes ?? entryModes);
  return { entry, modes };
}

export function isSafeScheduledAgentMode(
  bot: Pick<BotRecord, "runtime" | "threads">,
  agent: Parameters<typeof isUnattendedBotMode>[0] & {
    id: string;
    provider?: string | null;
    availableModes?: readonly ScheduledModeDescriptor[] | null;
  },
  fallbackModes?: readonly ScheduledModeDescriptor[],
): boolean {
  if (bot.runtime.modeId === "full-access") return false;
  if (isUnattendedBotMode(agent)) return false;
  const mode = agent.currentModeId?.trim();
  const agentModes = agent.availableModes?.length ? agent.availableModes : undefined;
  const modes =
    agentModes && fallbackModes?.length
      ? [...agentModes, ...fallbackModes]
      : (agentModes ?? fallbackModes ?? []);
  if (!mode) {
    if (bot.runtime.modeId || bot.threads.find((thread) => thread.agentId === agent.id)?.modeId) {
      return false;
    }
    return modes.length > 0 && modes.every((item) => isConfirmedSafeMode(item));
  }
  if (modes.length > 0) {
    return isConfirmedSafeModeInList(modes, mode);
  }
  return safeBotMode([{ id: mode }]) === mode;
}

export async function isSafeScheduledRuntime(
  paseo: Paseo,
  runtime: BotDraft["runtime"],
): Promise<{ safe: boolean; modes?: readonly ScheduledModeDescriptor[] }> {
  const modeId = runtime.modeId?.trim() || undefined;
  if (modeId === "full-access") return { safe: false };
  const { entry, modes } = await resolveScheduledProviderModes(paseo, runtime.provider);
  if (modeId) {
    if (modes?.length) {
      return { safe: isConfirmedSafeModeInList(modes, modeId), modes };
    }
    return { safe: safeBotMode([{ id: modeId }]) === modeId, modes };
  }
  const defaultModeId = entry?.defaultModeId?.trim() || undefined;
  if (defaultModeId) {
    if (defaultModeId === "full-access") return { safe: false, modes };
    if (modes?.length) {
      return { safe: isConfirmedSafeModeInList(modes, defaultModeId), modes };
    }
    return { safe: safeBotMode([{ id: defaultModeId }]) === defaultModeId, modes };
  }
  if (modes?.length) {
    return { safe: modes.every((item) => isConfirmedSafeMode(item)), modes };
  }
  return { safe: false, modes };
}

export async function crossProviderRuntime(paseo: Paseo, selection: BotDraft["runtime"]) {
  const provider = normalizeProviderId(selection.provider);
  const entry = await ensureProviderConfigured(paseo, provider, true);
  const result = await paseo.providers.listModes?.(provider).catch(() => undefined);
  const modes = result && !result.error ? result.modes ?? entry?.modes : entry?.modes;
  if (selection.modeId && !modes?.some(mode => mode.id === selection.modeId)) {
    throw new Error("目标服务商不支持所选权限模式");
  }
  const modeId = selection.modeId ?? safeBotMode(modes ?? []);
  if (!modeId && (entry?.defaultModeId === "full-access" || modes?.length)) {
    throw new Error("目标服务商没有可确认的安全模式");
  }
  return { ...selection, provider, modeId };
}

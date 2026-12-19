import { botsSettings, DEFAULT_BOTS_SETTINGS } from "./shared/bots";
import { registerBots } from "./server/bots/service";
import { realpath } from "node:fs/promises";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerAutoReview } from "./server/auto-review/feature";
import { registerAutoTitle } from "./server/auto-title/feature";
import { registerCodexReadSync } from "./server/codex-read-sync/service";
import { registerFactory } from "./server/factory/service";
import { registerFingerprint } from "./server/fingerprint/service";
import { registerLiveSpeed } from "./server/live-speed/collector";
import { getLocation, setLocation } from "./server/location";
import { registerNextPrompt } from "./server/next-prompt/feature";
import { readBookmarks, subscribeBookmarks, writeBookmarks } from "./server/prompt-bookmarks";
import { registerSidebarPending } from "./server/sidebar-pending/feature";
import { registerQuickChoices } from "./server/quick-choices/feature";
import { registerRichReply } from "./server/rich-reply/feature";
import { registerQuota } from "./server/quota/service";
import { registerSecretInput } from "./server/secret-input/service";
import { childRepository, directoryProjectRoot, listProjectRepositories } from "./server/repositories";
import { registerTokenStats } from "./server/token-stats/service";
import { readLocation, writeLocation } from "./shared/location";
import {
  readPromptBookmarks,
  watchPromptBookmarks,
  writePromptBookmarks,
} from "./shared/prompt-bookmarks";
import { DEFAULT_NEXT_PROMPT_SETTINGS, type NextPromptSettingsValues } from "./shared/next-prompt";
import { isolationKey, listRepositories, repositoryIsolation, repositoryKey, repositoryPath } from "./shared/repositories";

export default function contribute(server: PluginServerContext) {
  let readNextPromptSettings: () => Promise<NextPromptSettingsValues> = async () => DEFAULT_NEXT_PROMPT_SETTINGS;
  const cleanupNextPrompt = registerNextPrompt(server, {
    onSettingsReader: (reader) => {
      readNextPromptSettings = reader;
    },
  });
  const cleanupAutoTitle = registerAutoTitle(server, {
    readBackendSettings: () => readNextPromptSettings(),
  });
  const cleanupCodexReadSync = registerCodexReadSync(server);
  const fingerprint = registerFingerprint(server, () => readNextPromptSettings());
  const tokenStats = registerTokenStats(server);
  const tokenRefreshTimers = new Set<ReturnType<typeof setTimeout>>();
  const stopTokenRefresh = server.addHook("agent.turn.after", async () => {
    tokenStats.notifyActivity();
    const timer = setTimeout(() => {
      tokenRefreshTimers.delete(timer);
      tokenStats.notifyActivity();
    }, 900);
    (timer as unknown as { unref?: () => void }).unref?.();
    tokenRefreshTimers.add(timer);
  });
  const cleanupQuota = registerQuota(server);
  const botSettings = server.registerSettings(botsSettings);
  const cleanupBots = registerBots(server, undefined, {
    readSettings: async () => {
      const state = await botSettings.read();
      return state.status === "ready" ? state.values : DEFAULT_BOTS_SETTINGS;
    },
    claimFactoryRuns: (agentId, botId) => cleanupFactory.claimFactoryRuns(agentId, botId),
    factorySummary: (botId, agentId) => cleanupFactory.botTaskSummary(botId, agentId),
  });
  const cleanupAutoReview = registerAutoReview(server, undefined, undefined, undefined, cleanupBots.isInspection);
  const cleanupFactory = registerFactory(server, { bots: cleanupBots.bridge });
  const stopBotRouting = cleanupBots.subscribe(cleanupFactory.refreshBotNotifications);
  const cleanupSidebarPending = registerSidebarPending(server, cleanupBots.isInspection);
  const cleanupQuickChoices = registerQuickChoices(server);
  const cleanupRichReply = registerRichReply(server);
  const cleanupSecretInput = registerSecretInput(server);
  const cleanupLiveSpeed = registerLiveSpeed(server, {
    onLiveTiming: (entry) => tokenStats.recordLiveTiming(entry),
    onActivity: () => tokenStats.notifyActivity(),
  });

  server.handle(readPromptBookmarks, () => readBookmarks());
  server.handle(writePromptBookmarks, (input) => writeBookmarks(input));
  server.handle(watchPromptBookmarks, (_input, { push, signal }) => {
    const stop = subscribeBookmarks((snapshot) => {
      void push(snapshot);
    });
    signal.addEventListener("abort", stop, { once: true });
  });
  server.handle(readLocation, () => getLocation());
  server.handle(writeLocation, ({ root }) => setLocation(root));

  server.handle(listRepositories, async ({ projectId }, context) => {
    const root = await directoryProjectRoot(projectId, context);
    return { repositories: root ? await listProjectRepositories(root) : [] };
  });

  const removeWorkspaceHook = server.addHook("workspace.create.before", async ({ request }, context) => {
    if (!request.metadata || !(repositoryKey in request.metadata)) return;
    const selection = repositoryPath.parse(request.metadata[repositoryKey]);
    const isolation = repositoryIsolation.parse(request.metadata[isolationKey] ?? "local");
    const source = request.source;
    if (source.kind !== "directory" || !source.projectId) {
      throw new Error("仓库选择只适用于普通目录项目。");
    }

    const root = await directoryProjectRoot(source.projectId, context);
    if (!root || (await realpath(source.path)) !== root) {
      throw new Error("项目目录已改变，请重新打开新建 Workspace 页面。");
    }
    const path = await childRepository(root, selection);
    if (!path) throw new Error("所选仓库已不可用，请重新选择。");

    const metadata = { ...request.metadata };
    delete metadata[repositoryKey];
    delete metadata[isolationKey];
    return {
      ...request,
      metadata,
      source: isolation === "worktree"
        ? { kind: "worktree", cwd: path, projectId: source.projectId, action: "branch-off" }
        : { ...source, path },
    };
  });

  return async () => {
    removeWorkspaceHook();
    stopTokenRefresh();
    for (const timer of tokenRefreshTimers) clearTimeout(timer);
    await fingerprint.close();
    stopBotRouting();
    await cleanupSidebarPending();
    await cleanupBots();
    await cleanupFactory();
    await cleanupAutoReview();
    await cleanupCodexReadSync();
    await cleanupLiveSpeed();
    await cleanupRichReply();
    await cleanupQuickChoices();
    await cleanupSecretInput();
    await cleanupQuota();
    await tokenStats.close();
    await cleanupAutoTitle();
    await cleanupNextPrompt();
  };
}

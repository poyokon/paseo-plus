import { registerVaultwarden } from "./server/secret-input/vaultwarden";
import { registerOutline } from "./server/outline/service";
import { registerProviders } from "./server/providers/service";
import { pluginDataFile } from "./server/data-dir";
import { registerDispatchMode } from "./server/dispatch-mode";
import { registerInsights } from "./server/insights/service";
import { registerObservatoryStats } from "./server/observatory-stats/service";
import { botsSettings, DEFAULT_BOTS_SETTINGS } from "./shared/bots";
import { registerBots } from "./server/bots/service";
import { UpstreamBots } from "./server/bots/upstream";
import { registerVisual, readProjectRules } from "./server/design-inbox/visual";
import { registerDesignInbox } from "./server/design-inbox/service";
import { proposalActions } from "./server/design-inbox/actions";
import { InboxStore } from "./server/design-inbox/store";
import { learn } from "./server/design-inbox/learning";
import { Radar } from "./server/design-inbox/radar";
import { registerTodos } from "./server/todos/service";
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
import { registerBotCleanup } from "./server/worktrees/bot-cleanup";
import { registerSupervisorWorkspaces } from "./server/worktrees/supervisor";
import { registerQuickChoices } from "./server/quick-choices/feature";
import { registerRichReply } from "./server/rich-reply/feature";
import { registerQuota } from "./server/quota/service";
import { registerSchedules } from "./server/schedules/service";
import { registerSecretInput } from "./server/secret-input/service";
import { registerTokenStats } from "./server/token-stats/service";
import { readLocation, writeLocation } from "./shared/location";
import {
  readPromptBookmarks,
  watchPromptBookmarks,
  writePromptBookmarks,
} from "./shared/prompt-bookmarks";
import { DEFAULT_NEXT_PROMPT_SETTINGS, type NextPromptSettingsValues } from "./shared/next-prompt";

export default function contribute(server: PluginServerContext) {
  registerProviders(server);
  let readNextPromptSettings: (strict?: boolean) => Promise<NextPromptSettingsValues> = async () => DEFAULT_NEXT_PROMPT_SETTINGS;
  const cleanupNextPrompt = registerNextPrompt(server, {
    onSettingsReader: (reader) => {
      readNextPromptSettings = reader;
    },
  });
  const cleanupOutline = registerOutline(server, () => readNextPromptSettings(true));
  const cleanupDispatchMode = registerDispatchMode(server);
  const cleanupAutoTitle = registerAutoTitle(server, {
    readBackendSettings: () => readNextPromptSettings(),
  });
  const cleanupCodexReadSync = registerCodexReadSync(server);
  const fingerprint = registerFingerprint(server, () => readNextPromptSettings());
  const tokenStats = registerTokenStats(server);
  const stopTokenRefresh = server.addHook("agent.turn.after", async () => {
    tokenStats.notifyActivity();
  });
  const cleanupStats = registerObservatoryStats(server);
  const cleanupInsights = registerInsights(server);
  const cleanupQuota = registerQuota(server);
  const botSettings = server.registerSettings(botsSettings);
  const upstream = new UpstreamBots();
  const cleanupBots = registerBots(server, undefined, {
    upstream,
    deferApprovalNotification: true,
    readSettings: async () => {
      const state = await botSettings.read();
      return state.status === "ready" ? state.values : DEFAULT_BOTS_SETTINGS;
    },
    claimFactoryRuns: (agentId, botId) => cleanupFactory.claimFactoryRuns(agentId, botId),
    factorySummary: (botId, agentId) => cleanupFactory.botTaskSummary(botId, agentId),
  });
  const cleanupSchedules = registerSchedules(server, { bots: cleanupBots.bridge });
  const cleanupTodos = registerTodos(server, {
    settings: () => readNextPromptSettings(),
    findBot: async id => (await cleanupBots.bridge.resolveBotById?.(id)) ?? upstream.findOwner(id),
    owner: cleanupBots.bridge.resolveBotForAgent,
    closeTopic: cleanupBots.closeTopic,
  });
  const cleanupAutoReview = registerAutoReview(server, undefined, undefined, undefined, cleanupBots.isInspection, {
    historyFile: pluginDataFile("auto-review-history.json"),
    onManualPermission: (event, paseo) => cleanupBots.notifyApproval(event.agent, event.request.id, paseo),
    discoverUpstreamBots: () => upstream.discover(),
  });
  const inbox = new InboxStore();
  const designAI = { readNextPromptSettings: () => readNextPromptSettings(true) };
  registerVisual(server, designAI);
  const radar = new Radar(inbox, designAI);
  registerDesignInbox(server, inbox, {
    ...proposalActions(inbox, designAI), scan: force => radar.scan(force), reschedule: () => radar.reschedule(),
  });
  radar.reschedule();
  const cleanupFactory = registerFactory(server, {
    bots: cleanupBots.bridge,
    designRules: readProjectRules,
    onDesignFeedback: (run, feedback, paths) => {
      const candidates = learn(run, feedback, paths);
      if (candidates.length) return inbox.collect(candidates);
    },
  });
  const botCleanup = registerBotCleanup(server, async id => cleanupBots.bridge.resolveBotById?.(id), cleanupFactory.cleanBotTask);
  const cleanupSupervisor = registerSupervisorWorkspaces(server, cleanupFactory.archiveSupervisor, undefined,
    cleanupBots.bridge.resolveBotForAgent, botCleanup);
  const stopBotRouting = cleanupBots.subscribe(cleanupFactory.refreshBotNotifications);
  const cleanupSidebarPending = registerSidebarPending(server, cleanupBots.isInspection, undefined, cleanupSupervisor.observe);
  const cleanupQuickChoices = registerQuickChoices(server);
  const cleanupRichReply = registerRichReply(server);
  const cleanupSecretInput = registerSecretInput(server);
  const lockVaultwarden = registerVaultwarden(server);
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

  return async () => {
    lockVaultwarden();
    cleanupOutline();
    cleanupTodos();
    await radar.close();
    stopTokenRefresh();
    await cleanupInsights();
    await fingerprint.close();
    stopBotRouting();
    await cleanupSidebarPending();
    await cleanupSchedules();
    await cleanupBots();
    await cleanupSupervisor();
    await cleanupFactory();
    await cleanupAutoReview();
    await cleanupCodexReadSync();
    await cleanupLiveSpeed();
    await cleanupRichReply();
    await cleanupQuickChoices();
    await cleanupSecretInput();
    await cleanupStats();
    await cleanupQuota();
    await tokenStats.close();
    cleanupDispatchMode();
    await cleanupAutoTitle();
    await cleanupNextPrompt();
  };
}

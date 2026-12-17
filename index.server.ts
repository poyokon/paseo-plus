import { realpath } from "node:fs/promises";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerAutoReview } from "./server/auto-review/feature";
import { registerAutoTitle } from "./server/auto-title/feature";
import { registerFactory } from "./server/factory/service";
import { registerFingerprint } from "./server/fingerprint/service";
import { registerLiveSpeed } from "./server/live-speed/collector";
import { getLocation, setLocation } from "./server/location";
import { registerNextPrompt } from "./server/next-prompt/feature";
import { readBookmarks, subscribeBookmarks, writeBookmarks } from "./server/prompt-bookmarks";
import { registerQuickChoices } from "./server/quick-choices/feature";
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
  let tokenStats: ReturnType<typeof registerTokenStats> | null = null;
  const fingerprint = registerFingerprint(server, {
    onTurnActivity: () => tokenStats?.notifyActivity(),
  });
  let readNextPromptSettings: () => Promise<NextPromptSettingsValues> = async () => DEFAULT_NEXT_PROMPT_SETTINGS;
  const cleanupNextPrompt = registerNextPrompt(server, {
    onSettingsReader: (reader) => {
      readNextPromptSettings = reader;
    },
  });
  const cleanupAutoTitle = registerAutoTitle(server, {
    readBackendSettings: () => readNextPromptSettings(),
  });
  const cleanupAutoReview = registerAutoReview(server);
  tokenStats = registerTokenStats(server, {
    onRawCalls: (calls) => fingerprint.ingestRawLogCalls(calls),
  });
  const cleanupQuota = registerQuota(server);
  const cleanupFactory = registerFactory(server);
  const cleanupQuickChoices = registerQuickChoices(server);
  const cleanupSecretInput = registerSecretInput(server);
  const cleanupLiveSpeed = registerLiveSpeed(server, {
    onLiveTiming: (entry) => tokenStats?.recordLiveTiming(entry),
    onActivity: () => tokenStats?.notifyActivity(),
    onNativeCall: (call) => fingerprint.ingestRawLogCalls([call]),
    onLiveStep: (step) => fingerprint.ingestLiveStep({ ...step, effort: null }),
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
    await cleanupFactory();
    await cleanupAutoReview();
    await cleanupLiveSpeed();
    await cleanupQuickChoices();
    await cleanupSecretInput();
    await cleanupQuota();
    await tokenStats?.close();
    await fingerprint.close();
    await cleanupAutoTitle();
    await cleanupNextPrompt();
  };
}

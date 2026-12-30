import { visualQuality } from "../../shared/design-visual";
import { qualityFor } from "./design";
import { backgroundPaseo, serverPaseo } from "../background-paseo";
import type { FactoryBotsBridge } from "../bots/autonomy";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  factoryAcceptRunRpc,
  factoryApprovePlanRpc,
  factoryArchiveRunsRpc,
  factoryCloseExternalPrRpc,
  factoryControlRunRpc,
  factoryDeleteRunsRpc,
  factoryDeployStagingRpc,
  factoryDiscardRunRpc,
  factoryDiscardRunsRpc,
  factoryInspectRunWorktreesRpc,
  factoryGetDiffRpc,
  factoryGetSessionDetailRpc,
  factoryProbeDockerRpc,
  factoryRequestChangesRpc,
  factoryRevisePlanRpc,
  factoryRunChecksRpc,
  factorySettings,
  factorySnapshotRpc,
  factoryStartRunRpc,
  factorySyncPrStatusRpc,
  factorySyncRemoteHeadRpc,
  factoryWatchSubscription,
} from "../../shared/factory";
import { registerWorktrees } from "../worktrees/service";
import { FactoryRunner, type FactoryRunnerOptions } from "./runner";
import { createFactoryOpenHook } from "./tools";

export function registerFactory(server: PluginServerContext, options?: { designRules?: FactoryRunnerOptions["designRules"]; bots?: FactoryBotsBridge; onDesignFeedback?: FactoryRunnerOptions["onDesignFeedback"] }) {
  const settings = server.registerSettings(factorySettings);
  const runner = new FactoryRunner({
    bots: options?.bots,
    designRules: options?.designRules,
    onDesignFeedback: options?.onDesignFeedback,
    serverPaseo: serverPaseo(server),
    async settings() {
      const state = await settings.read();
      if (state.status !== "ready") {
        throw new Error(state.error);
      }
      return state.values;
    },
  });

  const worktrees = registerWorktrees(server, () => runner.readRunsForWorktreeManager());

  const removeSettings = settings.subscribe((state) => {
    if (state.status === "ready") {
      runner.updateSettings(state.values);
    }
  });
  const factoryOpen = createFactoryOpenHook(runner.getToolHandlers());
  const observeHost = (paseo: Parameters<typeof runner.observeHost>[0]) => {
    void runner.observeHost(paseo).catch(() => {});
  };
  const removeOpen = server.addHook("agent.open.before", (input, context) => {
    observeHost(backgroundPaseo(server, context));
    return factoryOpen(input, context);
  });
  const removeCreate = server.addHook("agent.create.after", async ({ agent }, context) => {
    if (agent.workspaceId && !agent.background) {
      void runner.linkIndependentReview(agent.id, agent.workspaceId, agent.parentAgentId, backgroundPaseo(server, context)).catch(() => {});
    }
  });
  const removeTurnEnd = server.addHook("agent.turn.after", async ({ agent }, context) => {
    void runner.peerTurnEnded(agent.id, backgroundPaseo(server, context), agent.workspaceId).catch(() => {});
  });
  const removeArchive = server.addHook("workspace.archive.after", async ({ workspace }) => {
    void runner.releaseWorkspacePreviews(workspace.id).catch((error) => {
      console.warn("[factory] workspace archive preview cleanup failed", workspace.id, error);
    });
  });

  server.handle(visualQuality, async ({ id }) => qualityFor(await runner.readRunsForWorktreeManager(), id));
  server.handle(factorySnapshotRpc, (input, { paseo }) => runner.snapshot(input, paseo));
  server.handle(factoryWatchSubscription, (input, context) => {
    const { push, signal } = context;
    const paseo = backgroundPaseo(server, context);
    return new Promise<void>((resolve, reject) => {
      void runner
        .subscribe(input, push, signal, paseo, (error) => {
          if (error === undefined) resolve();
          else reject(error);
        })
        .catch(reject);
    });
  });
  server.handle(factoryStartRunRpc, async (input, { paseo }) => ({
    run: await runner.startRun(input, paseo),
  }));
  server.handle(factoryApprovePlanRpc, async (input, { paseo }) => ({
    run: await runner.approvePlan(input, paseo),
  }));
  server.handle(factoryRevisePlanRpc, async (input, { paseo }) => ({
    run: await runner.revisePlan(input, paseo),
  }));
  server.handle(factoryAcceptRunRpc, async (input, { paseo }) => ({
    run: await runner.acceptRun(input, paseo),
  }));
  server.handle(factoryRequestChangesRpc, async (input, { paseo }) => ({
    run: await runner.requestChanges(input, paseo),
  }));
  server.handle(factoryDiscardRunRpc, async (input, { paseo }) => ({
    run: await runner.discardRun(input, paseo),
  }));
  server.handle(factoryControlRunRpc, async (input, { paseo }) => ({
    run: await runner.controlRun(input, paseo),
  }));
  server.handle(factorySyncPrStatusRpc, async (input, { paseo }) => (
    runner.syncPrStatus(input, paseo)
  ));
  server.handle(factorySyncRemoteHeadRpc, async (input) => ({
    run: await runner.syncRemoteHead(input),
  }));
  server.handle(factoryCloseExternalPrRpc, async (input, { paseo }) => ({
    run: await runner.closeExternalPr(input, paseo),
  }));
  server.handle(factoryRunChecksRpc, (input, { paseo }) => runner.runChecks(input, paseo));
  server.handle(factoryDiscardRunsRpc, (input, { paseo }) => runner.discardRuns(input, paseo));
  server.handle(factoryInspectRunWorktreesRpc, async ({ runIds }) => ({
    items: await runner.inspectRunWorktrees(runIds),
  }));
  server.handle(factoryDeleteRunsRpc, (input) => runner.deleteRuns(input));
  server.handle(factoryArchiveRunsRpc, (input, { paseo }) => runner.archiveRuns(input, paseo));
  server.handle(factoryGetDiffRpc, (input) => runner.getDiff(input));
  server.handle(factoryGetSessionDetailRpc, (input, { paseo }) => runner.getSessionDetail(input, paseo));
  server.handle(factoryProbeDockerRpc, async (input) => ({
    result: await runner.probeDocker(input.env),
  }));
  server.handle(factoryDeployStagingRpc, (input) => runner.deployStaging(input));

  const cleanup = async () => {
    try {
      removeOpen();
      removeCreate();
      removeTurnEnd();
      removeArchive();
      await runner.close();
    } finally {
      await removeSettings();
    }
  };
  return Object.assign(cleanup, {
    cleanBotTask: worktrees.cleanBotTask,
    archiveSupervisor: worktrees.archiveSupervisor,
    claimFactoryRuns: runner.claimFactoryRuns.bind(runner),
    botTaskSummary: runner.botTaskSummary.bind(runner),
    refreshBotNotifications: runner.refreshBotNotifications.bind(runner),
  });
}

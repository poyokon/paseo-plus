import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  factoryV2AcceptRunRpc,
  factoryV2ApprovePlanRpc,
  factoryV2ArchiveRunsRpc,
  factoryV2ControlRunRpc,
  factoryV2DeleteRunsRpc,
  factoryV2DeployStagingRpc,
  factoryV2DiscardRunRpc,
  factoryV2GetDiffRpc,
  factoryV2GetSessionDetailRpc,
  factoryV2ProbeDockerRpc,
  factoryV2RequestChangesRpc,
  factoryV2RevisePlanRpc,
  factoryV2RunChecksRpc,
  factoryV2Settings,
  factoryV2SnapshotRpc,
  factoryV2StartRunRpc,
  factoryV2WatchSubscription,
} from "../../shared/factory-v2";
import { FactoryV2Runner } from "./runner";
import { createFactoryV2OpenHook } from "./tools";

export function registerFactoryV2(server: PluginServerContext) {
  const settings = server.registerSettings(factoryV2Settings);
  const runner = new FactoryV2Runner({
    notifications: server.notifications,
    async settings() {
      const state = await settings.read();
      if (state.status !== "ready") {
        throw new Error(state.error);
      }
      return state.values;
    },
  });

  const removeSettings = settings.subscribe((state) => {
    if (state.status === "ready") {
      runner.updateSettings(state.values);
    }
  });
  const removeOpen = server.addHook("agent.open.before", createFactoryV2OpenHook(runner.getToolHandlers()));
  const removeArchive = server.addHook("workspace.archive.after", async ({ workspace }) => {
    void runner.releaseWorkspacePreviews(workspace.id);
  });

  server.handle(factoryV2SnapshotRpc, (input, { paseo }) => runner.snapshot(input, paseo));
  server.handle(factoryV2WatchSubscription, (input, { push, signal, paseo }) => {
    return new Promise<void>((resolve, reject) => {
      void runner
        .subscribe(input, push, signal, paseo, (error) => {
          if (error === undefined) resolve();
          else reject(error);
        })
        .catch(reject);
    });
  });
  server.handle(factoryV2StartRunRpc, async (input, { paseo }) => ({
    run: await runner.startRun(input, paseo),
  }));
  server.handle(factoryV2ApprovePlanRpc, async (input, { paseo }) => ({
    run: await runner.approvePlan(input, paseo),
  }));
  server.handle(factoryV2RevisePlanRpc, async (input, { paseo }) => ({
    run: await runner.revisePlan(input, paseo),
  }));
  server.handle(factoryV2AcceptRunRpc, async (input, { paseo }) => ({
    run: await runner.acceptRun(input, paseo),
  }));
  server.handle(factoryV2RequestChangesRpc, async (input, { paseo }) => ({
    run: await runner.requestChanges(input, paseo),
  }));
  server.handle(factoryV2DiscardRunRpc, async (input, { paseo }) => ({
    run: await runner.discardRun(input, paseo),
  }));
  server.handle(factoryV2ControlRunRpc, async (input, { paseo }) => ({
    run: await runner.controlRun(input, paseo),
  }));
  server.handle(factoryV2RunChecksRpc, (input, { paseo }) => runner.runChecks(input, paseo));
  server.handle(factoryV2DeleteRunsRpc, (input) => runner.deleteRuns(input));
  server.handle(factoryV2ArchiveRunsRpc, (input) => runner.archiveRuns(input));
  server.handle(factoryV2GetDiffRpc, (input) => runner.getDiff(input));
  server.handle(factoryV2GetSessionDetailRpc, (input, { paseo }) => runner.getSessionDetail(input, paseo));
  server.handle(factoryV2ProbeDockerRpc, async (input) => ({
    result: await runner.probeDocker(input.env),
  }));
  server.handle(factoryV2DeployStagingRpc, (input) => runner.deployStaging(input));

  return async () => {
    await removeSettings();
    removeOpen();
    removeArchive();
    await runner.close();
  };
}

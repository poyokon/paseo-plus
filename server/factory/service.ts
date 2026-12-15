import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  FACTORY_PROVIDER_ID, factoryControlRunRpc, factoryDeleteRunsRpc, factoryResolveGateRpc, factoryRespondPermissionRpc,
  factorySettings, factorySnapshotRpc, factoryStartRunRpc, factoryWatchSubscription,
} from "../../shared/factory";
import { registerFactoryWorkerResolver } from "./local-checks";
import { FactoryOrchestrator } from "./orchestrator";
import { createFactoryProvider, FACTORY_AGENT_ENV } from "./provider";

export function registerFactory(server: PluginServerContext) {
  const settings = server.registerSettings(factorySettings);
  const engine = new FactoryOrchestrator({
    notifications: server.notifications,
    async settings() {
      const state = await settings.read();
      if (state.status !== "ready") throw new Error(state.error);
      return state.values;
    },
  });
  const removeSettings = settings.subscribe(state => {
    if (state.status === "ready") engine.updateSettings(state.values);
  });
  const removeWorkerResolver = registerFactoryWorkerResolver((agentId, runId) => engine.resolveWorkerContext(agentId, runId));
  const provider = createFactoryProvider(engine);
  server.registerProvider(provider);
  const removeOpen = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    if (request.provider !== FACTORY_PROVIDER_ID || !request.workspaceId) return;
    const { agentId, cwd, workspaceId } = request;
    provider.remember({ agentId, cwd, workspaceId, paseo });
    return { ...request, env: { ...request.env, [FACTORY_AGENT_ENV]: agentId } };
  });
  const removeCreate = server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    if (agent.provider !== FACTORY_PROVIDER_ID || !agent.workspaceId) return;
    provider.remember({ agentId: agent.id, workspaceId: agent.workspaceId, cwd: agent.cwd, paseo });
  });

  server.handle(factorySnapshotRpc, ({ workspaceId }, { paseo }) => engine.snapshot(workspaceId, paseo));
  server.handle(factoryStartRunRpc, async (input, { paseo }) => ({ run: await engine.startRun(input, paseo) }));
  server.handle(factoryResolveGateRpc, async (input, { paseo }) => ({ run: await engine.resolveGate(input, paseo) }));
  server.handle(factoryControlRunRpc, async (input, { paseo }) => ({ run: await engine.controlRun(input, paseo) }));
  server.handle(factoryDeleteRunsRpc, input => engine.deleteRuns(input));
  server.handle(factoryRespondPermissionRpc, async (input, { paseo }) => ({
    run: await engine.respondPermission(input, paseo),
  }));
  server.handle(factoryWatchSubscription, ({ workspaceId }, { push, signal, paseo }) => {
    return new Promise<void>((resolve, reject) => {
      void engine.subscribe(workspaceId, push, signal, paseo, error => {
        if (error === undefined) resolve();
        else reject(error);
      }).catch(reject);
    });
  });

  return async () => {
    removeWorkerResolver();
    await removeSettings();
    removeOpen();
    removeCreate();
    await Promise.all([provider.close(), engine.close()]);
  };
}

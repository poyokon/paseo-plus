import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  FACTORY_PROVIDER_ID, factoryControlRunRpc, factoryResolveGateRpc, factoryRespondPermissionRpc,
  factorySettings, factorySnapshotRpc, factoryStartRunRpc, factoryWatchSubscription,
} from "../../shared/factory";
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
  server.handle(factoryRespondPermissionRpc, async (input, { paseo }) => ({
    run: await engine.respondPermission(input, paseo),
  }));
  server.handle(factoryWatchSubscription, ({ workspaceId }, { push, signal, paseo }) => {
    void engine.subscribe(workspaceId, push, signal, paseo).catch(error => console.warn("[factory] subscribe", error));
  });

  return async () => {
    removeOpen();
    removeCreate();
    await Promise.all([provider.close(), engine.close()]);
  };
}

import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  FACTORY_PROVIDER_ID, factoryAdviseRpc, factoryAppointRpc, factoryManageRpc, factoryControlRunRpc, factoryDeleteRunsRpc, factoryResolveGateRpc,
  factoryRespondPermissionRpc, factoryPermissionShownRpc, factorySettings, factorySnapshotRpc, factoryStartRunRpc, factoryWatchSubscription,
} from "../../shared/factory";
import { DEFAULT_NEXT_PROMPT_SETTINGS, type NextPromptSettingsValues } from "../../shared/next-prompt";
import { FactoryAdvisor } from "./advisor";
import { registerFactoryWorkerResolver } from "./local-checks";
import { FactoryOrchestrator } from "./orchestrator";
import { createFactoryProvider, FACTORY_AGENT_ENV } from "./provider";

export function registerFactory(
  server: PluginServerContext,
  options?: { readAdvisorBackendSettings?: () => Promise<NextPromptSettingsValues> },
) {
  const settings = server.registerSettings(factorySettings);
  const advisor = new FactoryAdvisor({
    readBackendSettings: options?.readAdvisorBackendSettings ?? (async () => DEFAULT_NEXT_PROMPT_SETTINGS),
  });
  const advisoryShutdown = new AbortController();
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

  server.handle(factoryManageRpc, (input, { paseo }) => engine.manage(input, paseo));
  server.handle(factoryAppointRpc, async (input, { paseo }) => {
    if (input.action === "hire" && (!input.provider || !input.model)) throw new Error("请核对 Bot 模型");
    return engine.appoint(input, paseo);
  });
  server.handle(factorySnapshotRpc, ({ workspaceId }, { paseo }) => engine.snapshot(workspaceId, paseo));
  server.handle(factoryStartRunRpc, async (input, { paseo }) => ({ run: await engine.startRun(input, paseo) }));
  server.handle(factoryResolveGateRpc, async (input, { paseo }) => {
    if (input.expectedRevision === undefined) throw new Error("缺少门禁版本，请刷新看板");
    return { run: await engine.resolveGate(input, paseo) };
  });
  server.handle(factoryControlRunRpc, async (input, { paseo }) => {
    if (input.expectedRevision === undefined || !input.expectedStageId) throw new Error("缺少阶段或版本，请刷新看板");
    const id = "panel:" + input.expectedRevision + ":" + input.action;
    return { run: await engine.controlRun(input, paseo, { id, source: "panel", action: input.action }) };
  });
  server.handle(factoryDeleteRunsRpc, input => engine.deleteRuns(input));
  server.handle(factoryPermissionShownRpc, async input => ({
    recorded: await engine.permissionShown(input.runId, input.key, input.surface),
  }));
  server.handle(factoryRespondPermissionRpc, async (input, { paseo }) => ({
    run: await engine.respondPermission(input, paseo),
  }));
  server.handle(factoryAdviseRpc, async (input) => {
    const state = await settings.read();
    const values = state.status === "ready" ? state.values : factorySettings.schema.parse({});
    if (!values.advisorEnabled) return { advisory: null };
    const run = await engine.getRun(input.runId);
    if (!run) return { advisory: null };
    const advisory = await advisor.advise({
      run,
      tone: values.advisorTone,
      targetKey: input.targetKey,
      force: input.force,
      workspaceArchived: input.workspaceArchived,
      signal: advisoryShutdown.signal,
    });
    return { advisory };
  });
  server.handle(factoryWatchSubscription, ({ workspaceId }, { push, signal, paseo }) => {
    return new Promise<void>((resolve, reject) => {
      void engine.subscribe(workspaceId, push, signal, paseo, error => {
        if (error === undefined) resolve();
        else reject(error);
      }).catch(reject);
    });
  });

  return async () => {
    advisoryShutdown.abort();
    removeWorkerResolver();
    await removeSettings();
    removeOpen();
    removeCreate();
    await Promise.all([provider.close(), engine.close()]);
  };
}

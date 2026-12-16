import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  FACTORY_PROVIDER_ID, factoryAdviseRpc, factoryAppointRpc, factoryManageRpc, factoryControlRunRpc, factoryDeleteRunsRpc,
  factoryPreviewActionRpc, factoryPreviewProbeRpc, factoryResolveGateRpc, factoryRespondPermissionRpc,
  factoryPermissionShownRpc, factorySettings, factorySnapshotRpc, factoryStartRunRpc, factoryWatchSubscription,
} from "../../shared/factory";
import { DEFAULT_NEXT_PROMPT_SETTINGS, type NextPromptSettingsValues } from "../../shared/next-prompt";
import { FactoryAdvisor } from "./advisor";
import { registerFactoryWorkerResolver } from "./local-checks";
import { FactoryOrchestrator } from "./orchestrator";
import { createFactoryProvider, FACTORY_AGENT_ENV } from "./provider";

const FACTORY_RUN_LABEL = "paseo-plus.factory-run";
const PREVIEW_PROMPT_MARKER = "[paseo-plus:factory-preview]";
const PREVIEW_SYSTEM_PROMPT = `${PREVIEW_PROMPT_MARKER}
Use factory_preview_sync to push workspace changes to the isolated preview environment and get the live previewUrl.
Use factory_preview_verify to run structured tests/browser checks in the preview environment.
Use factory_preview_status to inspect preview readiness and recent logs.
Never copy internal preview URLs into public PR or Issue text.`;

function createPreviewTools(engine: FactoryOrchestrator) {
  return [
    defineAgentTool({
      name: "factory_preview_sync",
      title: "同步并更新开发预览",
      description: "将当前工作区变更增量同步到对应的预览环境并刷新预览地址。",
      input: z.object({}).strict(),
      execute: async (_input, context) => engine.runWorkerPreviewTool(context.agent.id, "sync"),
    }),
    defineAgentTool({
      name: "factory_preview_verify",
      title: "执行预览环境测试验证",
      description: "在隔离预览环境中执行指定层级的测试验证并返回结构化结果摘要与报告链接。",
      input: z.object({
        tier: z.enum(["fast", "e2e", "visual", "clean-vm"]).optional(),
      }).strict(),
      execute: async (input, context) => engine.runWorkerPreviewTool(context.agent.id, "verify", input.tier),
    }),
    defineAgentTool({
      name: "factory_preview_status",
      title: "查询预览与测试状态",
      description: "查看当前任务预览环境状态、最近测试结果以及尾部日志。",
      input: z.object({}).strict(),
      execute: async (_input, context) => engine.runWorkerPreviewTool(context.agent.id, "status"),
    }),
  ];
}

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
  const previewTools = createPreviewTools(engine);
  const removeSettings = settings.subscribe(state => {
    if (state.status === "ready") engine.updateSettings(state.values);
  });
  const removeWorkerResolver = registerFactoryWorkerResolver((agentId, runId) => engine.resolveWorkerContext(agentId, runId));
  const provider = createFactoryProvider(engine);
  server.registerProvider(provider);
  const removeOpen = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    if (request.provider === FACTORY_PROVIDER_ID && request.workspaceId) {
      const { agentId, cwd, workspaceId } = request;
      provider.remember({ agentId, cwd, workspaceId, paseo });
      return { ...request, env: { ...request.env, [FACTORY_AGENT_ENV]: agentId } };
    }
    if (request.purpose === "history" || !request.labels[FACTORY_RUN_LABEL]) return;
    const state = await settings.read().catch(() => null);
    const values = state?.status === "ready" ? state.values : factorySettings.schema.parse({});
    if (!values.previewEnabled) return;
    const existingNames = new Set(request.tools.map(tool => tool.name));
    const missing = previewTools.filter(tool => !existingNames.has(tool.name));
    if (!missing.length) return;
    const prompt = request.appendSystemPrompt ?? [];
    const addPrompt = !prompt.some(chunk => chunk.includes(PREVIEW_PROMPT_MARKER));
    return {
      ...request,
      ...(addPrompt ? { appendSystemPrompt: [...prompt, PREVIEW_SYSTEM_PROMPT] } : {}),
      tools: [...request.tools, ...missing],
    };
  });
  const removeCreate = server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    if (agent.provider !== FACTORY_PROVIDER_ID || !agent.workspaceId) return;
    provider.remember({ agentId: agent.id, workspaceId: agent.workspaceId, cwd: agent.cwd, paseo });
  });
  const removeArchive = server.addHook("workspace.archive.after", async ({ workspace }) => {
    void engine.releaseWorkspacePreviews(workspace.id);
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
  server.handle(factoryPreviewActionRpc, async (input, { paseo }) => ({ run: await engine.previewAction(input, paseo) }));
  server.handle(factoryPreviewProbeRpc, input => engine.probePreviewEnvironment(input));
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
    removeArchive();
    await Promise.all([provider.close(), engine.close()]);
  };
}

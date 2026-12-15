import { randomUUID } from "node:crypto";
import {
  PROVIDER_PROTOCOL_VERSION, negotiateProviderCapabilities, requireProviderCapabilities,
  type ProviderConnection, type ProviderEvent, type ProviderInput, type ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import {
  FACTORY_GATE_POLICIES, FACTORY_GATE_POLICY_LABELS, FACTORY_PROVIDER_ID, FACTORY_STAGE_META,
  FACTORY_TEMPLATES, FACTORY_TIMELINE_KIND, FACTORY_TIMELINE_VERSION,
  canResumeGateWorker, factoryRunTitle, isTimeoutGate, mergeConfirmation, reviewStopped, canRejectRework,
  FactoryGatePolicySchema, FactoryTemplateIdSchema,
  type FactoryGate, type FactoryRun, type FactoryTemplateId, type FactoryTimelineData,
} from "../../shared/factory";
import type { FactoryOrchestrator } from "./orchestrator";
import type { PaseoApi } from "./profiles";

export const FACTORY_AGENT_ENV = "PASEO_PLUS_FACTORY_AGENT_ID";
const supported = [
  "prompt.message", "session.persistence", "session.configure", "permission", "request.cancel",
];
const providerMode = z.union([FactoryGatePolicySchema, z.literal("local-checks"), z.literal("stage-review")]);
const catalog = {
  models: FACTORY_TEMPLATES.map(({ id, label, description }) => ({
    id, label, description, isDefault: id === "standard-delivery",
  })),
  modes: [
    ...FACTORY_GATE_POLICIES.map(id => ({ id, label: FACTORY_GATE_POLICY_LABELS[id] })),
    { id: "local-checks", label: "自动开发 · 授权本地 Git 检查和项目测试（仅 Gemini Auto 自动审核，Plan 需人工授权）" },
    { id: "stage-review", label: "自动开发 · 按阶段审核开发操作（含 Gemini Plan 与复合命令）" },
  ],
  defaultModel: "standard-delivery", defaultMode: "stage-review",
};
const PASEO_MESSAGE_FOOTER = /(?:\r?\n)+<paseo-message\s+kind="(?:user|agent)-message"(?:\s+[a-z-]+="[^"\r\n]*")*\s*\/>\s*$/i;
const persisted = z.object({ agentId: z.string(), workspaceId: z.string(), runId: z.string().nullable() });
type Context = { agentId: string; workspaceId: string; cwd: string; paseo: PaseoApi };
type Session = Context & {
  id: string;
  model: FactoryTemplateId;
  mode: z.infer<typeof providerMode>;
  runId: string | null;
  permissionGate?: FactoryGate;
  permissionResumeDefault?: boolean;
  revision?: string;
  expectedStageId?: FactoryRun["currentStageId"];
  expectedRevision?: number;
  timelineQueue: Promise<void>;
};
type Prompt = Extract<ProviderInput, { type: "session.prompt" }>;
type Open = Extract<ProviderInput, { type: "session.open" }>;

function persistence({ agentId, workspaceId, runId }: Session) {
  return { version: 1, data: { agentId, workspaceId, runId } };
}

function timelineData(run: FactoryRun): FactoryTimelineData {
  const { id, workspaceId, status: runStatus, currentStageId, currentRole, reworkCount, maxAutoRework } = run;
  return {
    runId: id, workspaceId, title: factoryRunTitle(run), status: runStatus, currentStageId, currentRole, reworkCount, maxAutoRework,
    pendingPermission: run.pendingPermission,
    skippedCoreStages: run.skippedCoreStages,
    summary: run.pendingPermission ? "等待授权 · " + run.pendingPermission.title :
      run.pendingGate?.summary ?? run.history.at(-1)?.detail ?? FACTORY_STAGE_META[currentStageId].title,
    pendingGateTitle: run.pendingGate?.title ?? null,
  };
}

function errorInfo(error: unknown) {
  return { message: error instanceof Error ? error.message : String(error) };
}

export function createFactoryProvider(engine: FactoryOrchestrator) {
  const contexts = new Map<string, Context>();
  const updates = new Set<(run: FactoryRun) => void>();
  const connections = new Set<ProviderConnection>();

  const provider: ProviderRegistration = {
    id: FACTORY_PROVIDER_ID, label: "软件工厂",
    description: "多岗位流水线协同施工，可视化追踪主管、开发、测试、评审与收尾门禁",
    async status() { return { available: true }; },
    async connect(request) {
      if (!request.versions.includes(PROVIDER_PROTOCOL_VERSION)) throw new Error("不支持的 Provider 协议版本");
      const capabilities = negotiateProviderCapabilities(request.capabilities, supported);
      const sessions = new Map<string, Session>();
      const listeners = new Set<(event: ProviderEvent) => void>();
      const requests = new Map<string, AbortController>();
      const queues = new Map<string, Promise<void>>();
      let closed = false;

      function emit(event: ProviderEvent) {
        for (const listener of listeners) listener(event);
      }

      function configure(session: Session) {
        emit({
          type: "session.config", sessionId: session.id,
          config: { model: session.model, mode: session.mode, models: catalog.models, modes: catalog.modes, thinkingOptions: [] },
        });
      }

      function publishTimeline(session: Session, revision: string, run: FactoryRun) {
        const data = timelineData(run);
        const current = () => !closed && sessions.get(session.id) === session;
        session.timelineQueue = session.timelineQueue.then(async () => {
          if (!current()) return;
          if (request.capabilities.includes("timeline.plugin")) {
            try {
              await session.paseo.agents.ref(session.agentId).timeline.append({
                type: "plugin", id: "run:" + run.id, kind: FACTORY_TIMELINE_KIND,
                version: FACTORY_TIMELINE_VERSION, data,
              });
              return;
            } catch {}
          }
          if (current()) emit({ type: "timeline.item", sessionId: session.id, item: {
            type: "notification", id: revision, level: "info", message: data.summary,
          } });
        }).catch(error => console.warn("[factory] notification", error));
      }

      function sync(session: Session, run: FactoryRun, replay = true) {
        const sessionId = session.id;
        if (session.runId !== run.id) {
          session.runId = run.id;
          if (capabilities.includes("session.persistence")) {
            emit({ type: "session.persistence", sessionId, persistence: persistence(session) });
          }
        }
        const gate = run.pendingGate;
        if (session.permissionGate && session.permissionGate.id !== gate?.id) {
          emit({ type: "session.permission_resolved", sessionId, permissionId: session.permissionGate.id });
          session.permissionGate = undefined;
          session.permissionResumeDefault = undefined;
        }
        session.expectedStageId = run.currentStageId;
        session.expectedRevision = run.revision;
        const revision = [run.id, run.pendingPermission?.permissionId, run.pendingPermission?.agentId, run.status, run.currentStageId, run.reworkCount, gate?.id,
          run.stages.find(stage => stage.id === run.currentStageId)?.attempt].join(":");
        if (replay && revision !== session.revision) publishTimeline(session, revision, run);
        session.revision = revision;
        if (gate && !session.permissionGate && capabilities.includes("permission")) {
          const resumable = canResumeGateWorker(run);
          const timeoutGate = resumable && isTimeoutGate(gate);
          session.permissionGate = gate;
          session.permissionResumeDefault = timeoutGate;
          const issue = gate.kind === "issue_confirm";
          const cleanup = gate.allowCleanupToggle
            ? (run.cleanupWorktreeOnClose ? "批准后清理 Worktree 和分支。" : "批准后保留 Worktree 和分支。") : "";
          emit({ type: "session.permission", sessionId, request: {
            id: gate.id, name: "factory.gate", kind: "other", title: gate.title,
            description: [gate.kind === "close" ? mergeConfirmation(gate.mergeTarget) : "", cleanup, gate.summary]
              .filter(Boolean).join("\n"),
            input: { runId: run.id, stage: gate.stageId, ...(gate.mergeTarget && { mergeTarget: gate.mergeTarget }) },
            actions: [
              ...(reviewStopped(gate)
                ? [{ id: "cancel", label: "终止", behavior: "deny", variant: "secondary" } as const]
                : timeoutGate
                  ? [
                      { id: "resume", label: "继续等待", behavior: "allow", variant: "primary" } as const,
                      { id: "approve", label: "重试", behavior: "allow", variant: "secondary" } as const,
                    ]
                  : [
                      { id: "approve", label: issue ? "创建 Issue" : gate.kind === "manual_intervention" ? "重试" : "批准",
                        behavior: "allow", variant: "primary" } as const,
                      ...(resumable ? [{ id: "resume", label: "继续等待", behavior: "allow", variant: "secondary" } as const] : []),
                    ]),
              ...(issue ? [{ id: "skip", label: "跳过建单", behavior: "deny", variant: "secondary" } as const]
                : canRejectRework(gate) ? [{ id: "reject_rework", label: "打回", behavior: "deny", variant: "secondary" } as const]
                : []),
            ],
          } });
        }
      }

      function update(run: FactoryRun) {
        for (const session of sessions.values()) {
          if (session.agentId === run.providerAgentId && session.workspaceId === run.workspaceId &&
              (!session.runId || session.runId === run.id)) sync(session, run);
        }
      }

      async function open(input: Open, signal?: AbortSignal) {
        const { sessionId, requestId, config } = input;
        if (sessions.has(sessionId)) throw new Error("会话已打开");
        if (input.persistence && input.persistence.version !== 1) throw new Error("不支持的会话版本");
        const saved = input.persistence && persisted.parse(input.persistence.data);
        const agentId = config.env[FACTORY_AGENT_ENV] ?? saved?.agentId ?? sessionId;
        const context = contexts.get(agentId);
        if (!context || context.cwd !== config.cwd || (saved &&
            (saved.agentId !== agentId || saved.workspaceId !== context.workspaceId))) {
          throw new Error("无法确认软件工厂所属工作区，请重新打开会话");
        }
        const run = await engine.providerRun(agentId, context.workspaceId);
        if (closed || signal?.aborted) return;
        if (saved?.runId && saved.runId !== run?.id) throw new Error("关联流水线不存在");
        const session: Session = {
          ...context, id: sessionId, runId: run?.id ?? null,
          model: run?.templateId ?? FactoryTemplateIdSchema.parse(config.model ?? catalog.defaultModel),
          mode: run ? (run.reviewStageActions ? "stage-review" : run.reviewLocalChecks ? "local-checks" : run.gatePolicy)
            : providerMode.parse(config.mode ?? catalog.defaultMode),
          timelineQueue: Promise.resolve(),
        };
        sessions.set(sessionId, session);
        emit({
          type: "session.opened", sessionId, requestId, capabilities, restoration: "core", cwd: config.cwd,
          ...(capabilities.includes("session.persistence") && { persistence: persistence(session) }),
        });
        configure(session);
        if (run) sync(session, run, false);
        emit({ type: "session.ready", sessionId, requestId });
      }

      async function handleText(session: Session, text: string) {
        const { workspaceId, agentId, paseo, runId } = session;
        if (!runId) {
          const named = /^(?:工厂名称|Factory name)[：:]([^\r\n]{1,48})\r?\n([\s\S]+)$/.exec(text);
          const run = await engine.startRun({
            workspaceId, factoryName: named?.[1], requirement: named?.[2] ?? text,
            templateId: session.model, providerAgentId: agentId,
            gatePolicy: session.mode === "step-by-step" ? "step-by-step" : "strict-gates",
            reviewLocalChecks: session.mode === "local-checks" || session.mode === "stage-review",
            reviewStageActions: session.mode === "stage-review",
          }, paseo);
          return "已启动软件工厂「" + run.factoryName + "」，可在看板追踪进度和处理门禁。";
        }
        const controls = new Map([
          ["暂停", "pause"], ["继续", "resume"], ["重试", "retry_stage"], ["取消", "cancel"],
        ] as const);
        const action = [...controls].find(([key]) => key === text)?.[1];
        if (action) {
          await engine.controlRun({
            runId, action, expectedStageId: session.expectedStageId, expectedRevision: session.expectedRevision,
          }, paseo);
          return "已执行「" + text + "」。";
        }
        if (text !== "看板" && text !== "状态") {
          await engine.supplement(runId, text);
          return "已记录补充信息，下一轮岗位执行时会收到。门禁请通过审批卡或看板处理。";
        }
        const run = await engine.providerRun(agentId, workspaceId);
        return "当前阶段：" + (run ? FACTORY_STAGE_META[run.currentStageId].title : "未知") + "。请在软件工厂看板查看详情。";
      }

      async function prompt(session: Session, { sessionId, prompt }: Prompt) {
        const { input, clientMessageId } = prompt;
        const text = (input.type === "message"
          ? input.content.map(part => part.type === "text" ? part.text : "").join("\n").trim() : "")
          .replace(PASEO_MESSAGE_FOOTER, "").trim();
        if (!text) throw new Error("请提供文字需求");
        const turnId = randomUUID();
        emit({ type: "timeline.item", sessionId, item: { type: "user_message", id: "user:" + turnId, text, clientMessageId } });
        emit({ type: "session.prompt_result", sessionId, clientMessageId, result: { type: "turn", turnId } });
        emit({ type: "session.turn", sessionId, turnId, state: "started" });
        try {
          const reply = await handleText(session, text);
          emit({ type: "timeline.item", sessionId, item: { type: "assistant_message", id: "answer:" + turnId, text: reply } });
          emit({ type: "session.turn", sessionId, turnId, state: "completed" });
        } catch (error) {
          emit({ type: "session.turn", sessionId, turnId, state: "failed", error: errorInfo(error) });
        }
      }

      async function dispatch(input: ProviderInput, signal?: AbortSignal) {
        if (closed || signal?.aborted) return;
        requireProviderCapabilities(capabilities, input);
        if (input.type === "catalog") return emit({ type: "catalog", requestId: input.requestId, catalog });
        if (input.type === "session.open") return open(input, signal);
        if (!("sessionId" in input)) throw new Error("不支持此请求");
        const session = sessions.get(input.sessionId);
        if (!session) throw new Error("会话尚未打开");
        const { runId, paseo } = session;
        switch (input.type) {
          case "session.prompt":
            return prompt(session, input);
          case "session.configure": {
            const changes = input.changes;
            if (runId || changes.thinkingOption || Object.keys(changes.providerOptions ?? changes.settings ?? {}).length) {
              throw new Error("仅可在启动前设置模板和门禁策略");
            }
            const model = changes.model === undefined ? session.model : FactoryTemplateIdSchema.parse(changes.model ?? catalog.defaultModel);
            const mode = changes.mode === undefined ? session.mode : providerMode.parse(changes.mode ?? catalog.defaultMode);
            Object.assign(session, { model, mode });
            configure(session);
            break;
          }
          case "session.permission": {
            const gate = session.permissionGate;
            if (!runId || gate?.id !== input.permissionId) return;
            const response = input.response;
            const resume = response.behavior === "allow" &&
              (response.selectedActionId === "resume" ||
                (!response.selectedActionId && Boolean(session.permissionResumeDefault)));
            const approve = response.behavior === "allow" && !resume &&
              (!response.selectedActionId || response.selectedActionId === "approve");
            if (reviewStopped(gate) && (response.behavior !== "deny" || !["cancel", "reject_rework"].includes(response.selectedActionId ?? ""))) return;
            await engine.resolveGate({
              runId, gateId: gate.id, action: reviewStopped(gate) && response.selectedActionId === "cancel" ? "cancel" :
                resume ? "resume" : approve ? "approve" : gate.kind === "issue_confirm" ? "skip" : "reject_rework",
              note: response.behavior === "deny" ? response.message : undefined,
            }, paseo);
            return;
          }
          case "session.interrupt":
            if (runId && (await engine.providerRun(session.agentId, session.workspaceId))?.status === "running") {
              await engine.controlRun({
                runId, action: "pause", expectedStageId: session.expectedStageId, expectedRevision: session.expectedRevision,
              }, paseo);
            }
            break;
          case "session.close":
            sessions.delete(session.id);
            emit({ type: "session.closed", sessionId: session.id });
            break;
          default:
            throw new Error("不支持此请求");
        }
        if (!signal?.aborted) emit({ type: "request.completed", requestId: input.requestId });
      }

      const connection: ProviderConnection = {
        version: PROVIDER_PROTOCOL_VERSION, capabilities,
        onEvent(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async send(input) {
          if (closed) throw new Error("连接已关闭");
          if (input.type === "request.cancel") {
            requests.get(input.requestId)?.abort();
            return;
          }
          const key = "sessionId" in input ? input.sessionId : input.requestId;
          const controller = new AbortController();
          if ("requestId" in input) requests.set(input.requestId, controller);
          const pending = (queues.get(key) ?? Promise.resolve()).then(() => dispatch(input, controller.signal)).catch(error => {
            if (controller.signal.aborted) return;
            const failure = errorInfo(error);
            if ("requestId" in input) emit({ type: "request.failed", requestId: input.requestId, error: failure });
            else if (input.type === "session.prompt") {
              emit({
                type: "session.prompt_result", sessionId: input.sessionId,
                clientMessageId: input.prompt.clientMessageId, result: { type: "failed", error: failure },
              });
            } else if (sessions.get(input.sessionId)?.permissionGate?.id === input.permissionId) {
              emit({ type: "session.runtime_failed", sessionId: input.sessionId, error: failure });
            }
          });
          queues.set(key, pending);
          try {
            await pending;
          } finally {
            if (queues.get(key) === pending) queues.delete(key);
            if ("requestId" in input) requests.delete(input.requestId);
          }
        },
        async close() {
          closed = true;
          for (const controller of requests.values()) controller.abort();
          updates.delete(update);
          connections.delete(connection);
          sessions.clear();
          listeners.clear();
        },
      };
      connections.add(connection);
      updates.add(update);
      return connection;
    },
  };

  function notifyRunUpdated(run: FactoryRun) {
    for (const update of updates) update(run);
  }
  engine.notifyRunUpdated = notifyRunUpdated;
  return {
    ...provider, notifyRunUpdated,
    remember(context: Context) { contexts.set(context.agentId, context); },
    async close() {
      engine.notifyRunUpdated = undefined;
      contexts.clear();
      await Promise.all([...connections].map(connection => connection.close()));
    },
  };
}

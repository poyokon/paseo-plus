import type { PluginTheme } from "@getpaseo/plugin";
import { useComposers, type PluginClientContext } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/ui";
import { matchesCatalogModel, RuntimeFields, useProviderModels } from "./bot-editor-modal";
import { TopicModelPicker } from "./topic-model";
import { ChatPane, EmptyChat } from "./ChatPaneFrame";
import { Ring, RoundButton } from "./Composer";
import { ChatStream } from "./Stream";
import { appendDraftText, contextUsage, formatTokenCount, meterTone } from "./logic";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { botRuntimeSchema, botBindingIssue, boundBotId, isExcludedBotSession, type BotRecord } from "../../shared/bots";
import { Button, Notice, StatusDot, row } from "../ui/primitives";
import { createUiTokens } from "../ui/tokens";
import type { ChatDisplay } from "./chat-display";
import { observeChat, type ChatState } from "./chat-stream";
import { newChatRequestId, resolveTopicComposer, type BotLauncher } from "./launch";
import { botAgentIndicator, formatBotRpcError, normalizeProviderId } from "./model";
import { useBotHandle, type Bots } from "./store";

const loading: ChatState = { messages: [], loading: true };

export function Conversation({ display, theme, hostId, bot, agentId, store, launcher, composers, open, enter, approval, readOnlyReason, endTopic, newTopic }: {
  theme: PluginTheme; hostId: string; bot: BotRecord; agentId: string; store: Bots; launcher: BotLauncher;
  composers: PluginClientContext["composers"];
  enter(agentId: string): void;
  readOnlyReason?: string; endTopic?: React.ReactNode; newTopic?: React.ReactNode;
  open?: (agentId: string) => void; approval: boolean; display: ChatDisplay;
}) {
  const t = createUiTokens(theme);
  const handle = useBotHandle(agentId, hostId);
  const reader = useRef<ReturnType<typeof observeChat> | null>(null);
  const [state, update] = useState<ChatState>(loading);
  const [pending, confirm] = useState<BotRecord["runtime"]>();
  const pendingModels = useProviderModels(hostId, pending?.provider ?? null);
  const pendingModel = pendingModels.data?.find(model => matchesCatalogModel(model, pending?.model ?? ""));
  const [attempt, retry] = useState(0);
  const reply = launcher.reply(hostId, bot.id, agentId);
  useSyncExternalStore(reply.subscribe, reply.snapshot);
  useLayoutEffect(() => {
    update(loading);
    if (!handle) {
      update({ loading: false, messages: [], error: "无法连接会话，请重试" });
      return;
    }
    const active = observeChat(handle, store.chat, hostId, bot, agentId, update);
    reader.current = active;
    return () => {
      reader.current = null;
      active.dispose();
    };
  }, [attempt, handle, hostId, agentId, bot.id]);
  const waiting = approval || !!state.agent?.pendingPermissions?.length || state.agent?.attentionReason === "permission";
  const status = botAgentIndicator(waiting ? { attentionReason: "permission" } : state.agent);
  const connected = !!handle && !state.loading && !state.error && !!state.agent;
  const reason = state.readOnlyReason ?? readOnlyReason;
  const writable = connected && !reason;
  const canCheck = writable && !!reply.uncertain && !reply.busy;
  const hasMessage = () => !reply.reading && !!(reply.text.trim() || reply.images?.length) && reply.text.length <= 100_000;
  const canSend = writable && !waiting && !reply.uncertain && !reply.busy && hasMessage();
  const revision = launcher.revision();
  async function send(checkOnly = false) {
    const active = reader.current;
    if (!(checkOnly ? canCheck : canSend) || !active?.canSend(checkOnly) || reply.busy || !!reply.uncertain !== checkOnly ||
        revision !== launcher.revision() || !hasMessage()) return;
    const requestId = reply.uncertain ?? newChatRequestId();
    const text = reply.text;
    reply.busy = true;
    reply.error = undefined;
    reply.publish();
    try {
      const result = await store.chat({ id: bot.id, hostId, agentId, submission: { requestId, text, images: reply.images, checkOnly } });
      if (result.agentId === agentId && (result.status === "unstarted" || result.status === "ended") && !checkOnly) {
        reply.error = result.status === "ended" ? "话题已结束，请新建话题" : result.error;
        return;
      }
      if (result.agentId !== agentId || result.status !== "sent") throw new Error("未确认送达，请核对会话和队列。");
      if (reply.text === text) reply.text = "";
      reply.images = reply.imageError = undefined;
      reply.uncertain = undefined;
      active.refresh();
    } catch (cause) {
      reply.uncertain = requestId;
      reply.error = formatBotRpcError(cause);
    } finally {
      reply.busy = false;
      reply.publish();
    }
  }
  const usage = contextUsage(state.agent?.lastUsage);
  const running = state.agent?.status === "running" || !!state.agent?.activeTurn;
  const editable = writable && !reply.busy && !reply.uncertain;
  const liveComposers = useComposers({ agentId });
  const target = resolveTopicComposer(composers, agentId, bot.id);
  const thread = bot.threads.find(item => item.agentId === agentId);
  const provider = normalizeProviderId(thread?.provider ?? bot.runtime.provider);
  const currentModel = state.agent?.model ?? thread?.model ?? bot.runtime.model;
  const currentRuntime = { provider, model: currentModel, modeId: state.agent?.currentModeId ?? undefined,
    options: botRuntimeSchema.shape.options.safeParse(state.agent?.options).data,
    thinkingOptionId: state.agent?.thinkingOptionId ?? undefined };
  const hasModelControl = target && liveComposers.length === 1 && typeof target.setModel === "function" &&
    normalizeProviderId(target.agent.provider ?? "") === provider;
  const switchDisabled = !editable || !!reply.reading || running || waiting || state.agent?.status === "initializing";
  async function changeModel(runtime: BotRecord["runtime"]) {
    const active = reader.current;
    const cross = normalizeProviderId(runtime.provider) !== provider;
    if (switchDisabled || reply.busy || reply.uncertain || !active?.canSend() || revision !== launcher.revision() ||
        (cross ? pending !== runtime : !hasModelControl)) return;
    confirm(undefined);
    reply.busy = true;
    reply.error = undefined;
    reply.publish();
    try {
      if (cross) {
        const result = await store.handoff({ id: bot.id, agentId, runtime });
        if (reply.text || reply.images?.length) {
          const next = launcher.reply(hostId, bot.id, result.agentId);
          if (!next.text && !next.images?.length && !next.reading && !next.busy && !next.uncertain) {
            next.text = reply.text;
            next.images = reply.images;
            reply.text = "";
            reply.images = reply.imageError = undefined;
            next.publish();
          }
        }
        if (revision === launcher.revision()) enter(result.agentId);
        return;
      }
      const result = await store.chat({ id: bot.id, hostId, agentId });
      const latest = (await handle?.refresh())?.agent;
      if (result.agentId !== agentId || result.status !== "ready" || result.workspaceId !== state.agent?.workspaceId ||
          reader.current !== active || !active.canSend() || revision !== launcher.revision() ||
          !latest || latest.id !== agentId || latest.workspaceId !== result.workspaceId || latest.archivedAt ||
          latest.internal || isExcludedBotSession(latest) || boundBotId(latest) !== bot.id || !latest.provider ||
          latest.status === "running" || latest.status === "initializing" || latest.activeTurn ||
          latest.pendingPermissions?.length || latest.attentionReason === "permission" || botBindingIssue(bot, latest) ||
          !target || normalizeProviderId(target.agent.provider ?? "") !== provider ||
          resolveTopicComposer(composers, agentId, bot.id) !== target) throw new Error("会话已变更，未切换模型");
      if (latest.model !== state.agent?.model || latest.currentModeId !== state.agent?.currentModeId) {
        throw new Error("会话设置已变更，请重新选择");
      }
      if (runtime.model !== currentModel) {
        await target.setModel(runtime.model);
        if (runtime.thinkingOptionId) {
          const updated = resolveTopicComposer(composers, agentId, bot.id);
          if (!updated || reader.current !== active || !active.canSend() || revision !== launcher.revision() ||
              normalizeProviderId(updated.agent.provider ?? "") !== provider ||
              (updated !== target && updated.agent.model !== runtime.model)) {
            throw new Error("会话已变更，请核对思考档位");
          }
          await updated.setThinking(runtime.thinkingOptionId);
        }
      } else if (runtime.modeId && runtime.modeId !== currentRuntime.modeId) {
        if (latest.status !== "idle" || (latest.availableModes?.length &&
            !latest.availableModes.some(mode => mode.id === runtime.modeId))) throw new Error("会话忙碌或模式不可用");
        const change = { id: bot.id, hostId, agentId, workspaceId: result.workspaceId, modeId: runtime.modeId,
          previousModeId: thread?.modeId === undefined ? bot.runtime.modeId ?? null : thread.modeId };
        await target.setMode(runtime.modeId);
        try {
          await store.syncMode(change);
        } catch {
          await new Promise(resolve => setTimeout(resolve, 200));
          try {
            await store.syncMode(change);
          } catch (error) {
            if (!currentRuntime.modeId) throw new Error("权限同步失败，原模式未知，请前往原生会话核对。");
            try {
              const snapshot = (await handle?.refresh())?.agent;
              const updated = resolveTopicComposer(composers, agentId, bot.id);
              if (!snapshot || snapshot.id !== agentId || snapshot.workspaceId !== result.workspaceId ||
                  snapshot.archivedAt || snapshot.internal || isExcludedBotSession(snapshot) ||
                  snapshot.status !== "idle" || snapshot.activeTurn ||
                  snapshot.pendingPermissions?.length || snapshot.attentionReason === "permission" ||
                  boundBotId(snapshot) !== bot.id || snapshot.currentModeId !== runtime.modeId ||
                  !updated || normalizeProviderId(updated.agent.provider ?? "") !== provider ||
                  (updated !== target && updated.agent.mode !== runtime.modeId)) throw new Error("会话已变更");
              await updated.setMode(currentRuntime.modeId);
            } catch {
              throw new Error("权限同步失败，无法恢复原模式，请前往原生会话核对。");
            }
            active.refresh();
            throw new Error("权限同步失败，已恢复原模式。" + formatBotRpcError(error));
          }
        }
      } else if (runtime.thinkingOptionId && runtime.thinkingOptionId !== currentRuntime.thinkingOptionId) {
        await target.setThinking(runtime.thinkingOptionId);
      } else {
        const patch = Object.fromEntries(Object.entries(runtime.options ?? {}).filter(([key, value]) =>
          value !== currentRuntime.options?.[key]));
        if (Object.keys(patch).length) await target.setOptions(patch);
      }
      active.refresh();
    } catch (error) {
      reply.error = formatBotRpcError(error);
    } finally {
      reply.busy = false;
      reply.publish();
    }
  }
  function change(text: string) {
    if (!editable || !reader.current || revision !== launcher.revision() || reply.busy || reply.uncertain) return;
    reply.error = undefined;
    reply.text = text;
    reply.publish();
  }
  return <ChatPane theme={theme} bot={bot} composer={reason || (handle && state.error) ? undefined : {
    imageEditor: { queue: reply, publish: reply.publish,
      writable: () => editable && !!reader.current && revision === launcher.revision() && !reply.busy && !reply.uncertain },
    handle: connected ? handle : null,
    field: { accessibilityLabel: "会话消息", value: reply.text, editable,
      placeholder: waiting ? "请先在原生会话处理审批" : "发送消息给 " + bot.name, onChangeText: change },
    onSubmit: () => void send(),
    notices: <>
      {state.queue && <Text accessibilityLiveRegion="polite" numberOfLines={2}
        style={{ color: t.foregroundMuted, fontSize: t.font.small }}>
        {state.queue.held ? "队列已暂停" : "排队中"} · {state.queue.count} 条　{state.queue.first}
      </Text>}
      {reply.error && <Notice theme={theme} tone="warning" message={reply.error}>
        {reply.uncertain && <><Button theme={theme} size="sm" label="核对发送回执" disabled={!canCheck} onPress={() => void send(true)} />
        <Button theme={theme} size="sm" label="已核对，返回编辑" disabled={reply.busy}
          onPress={() => { if (reply.busy) return; reply.uncertain = reply.error = undefined; reply.publish(); }} /></>}
      </Notice>}
      {reply.text.length > 100_000 && <Notice theme={theme} tone="warning" message="最多 100,000 字符" />}
    </>,
    controls: <View style={{ ...row, flexWrap: "wrap" }}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <TopicModelPicker hostId={hostId} theme={theme} label="当前话题模型" live={state.agent}
          value={currentRuntime}
          disabled={switchDisabled} sameProviderDisabled={!hasModelControl}
          onSelect={next => {
            if (normalizeProviderId(next.provider) === provider) void changeModel(next);
            else confirm(next);
          }} />
      </View>
      {usage && <View style={{ ...row, gap: 4 }}>
        <Ring size={16} stroke={2} percent={usage.percent} track={t.border}
          progress={meterTone(usage.percent) === "normal" ? t.foregroundMuted :
            t.statusTones[meterTone(usage.percent) === "warning" ? "warning" : "danger"]} />
        <Text accessibilityLabel="上下文用量" style={{ fontSize: 12, color: t.foregroundMuted }}>
          {formatTokenCount(usage.used)}/{formatTokenCount(usage.max)} · {Math.round(usage.percent)}%
        </Text>
      </View>}
    </View>,
    actions: <>
      {open && <Button theme={theme} variant="ghost" size="sm" icon="Paperclip" label="附件" disabled={!connected}
        onPress={() => open(agentId)} />}
      {running && open && <Button theme={theme} variant="ghost" size="sm" icon="Square" label="前往原生停止" onPress={() => open(agentId)} />}
      {running ? <Button theme={theme} variant="primary" icon="ArrowUp" label="排队发送"
        busy={reply.busy} disabled={!canSend} onPress={() => void send()} />
        : <RoundButton theme={theme} busy={reply.busy} disabled={!canSend} onPress={() => void send()} />}
    </>,
  }}>
    {state.error ? <View style={{ ...row, padding: 12 }}>{newTopic}</View> : reason ? <Notice theme={theme} tone="warning" message={[reply.error, reason + "。仅可查看历史，请前往原生会话处理。"].filter(Boolean).join(" ")}>
      {open && <Button theme={theme} size="sm" label="前往原生会话" disabled={!connected} onPress={() => open(agentId)} />}
      {endTopic}
    </Notice> : <View style={{ ...row, paddingHorizontal: 14, paddingVertical: 6 }}>
      <StatusDot theme={theme} tone={status.tone} />
      <Text style={{ flex: 1, color: t.statusTones[status.tone], fontSize: t.font.small }}>
        {state.loading ? "正在连接…" : state.error ? "连接中断" : status.label}
      </Text>
      {open && <Button theme={theme} variant="ghost" size="sm" icon="ExternalLink"
        label={waiting ? "前往原生会话审批" : "打开原生会话"} disabled={!state.agent}
        onPress={() => open(agentId)} />}
    </View>}
    {pending && <Modal open title="切换服务商并交接话题？" onOpenChange={show => { if (!show) confirm(undefined); }}>
      <Modal.Content>
        <View style={{ gap: 16 }}>
          <Text style={{ color: t.foreground, fontWeight: "600" }}>{pending.provider} · {pending.model}</Text>
          <Text style={{ color: t.foregroundMuted, lineHeight: 22 }}>
            当前话题将结束。新会话会把对话摘要提供给目标服务商，交接完成后自动打开。未发送的文字将保留在新输入框中。
          </Text>
          <RuntimeFields theme={theme} hostId={hostId} value={pending} onChange={confirm}
            cwd={state.agent?.cwd} thinkingOptions={pendingModel?.thinkingOptions ?? []} disabled={switchDisabled} />
          <Text style={{ color: t.foregroundMuted }}>
            思考档位 {pending.thinkingOptionId ?? "默认"} · 审核模式 {pending.modeId ?? "安全默认"}
            {Object.entries(pending.options ?? {}).map(([key, value]) =>
              " · " + key + " " + (typeof value === "boolean" ? (value ? "开" : "关") : String(value))).join("")}
          </Text>
          <View style={{ ...row, justifyContent: "flex-end", flexWrap: "wrap" }}>
            <Button theme={theme} label="取消" onPress={() => confirm(undefined)} />
            <Button theme={theme} variant="primary" label="确认交接" disabled={switchDisabled}
              onPress={() => void changeModel(pending)} />
          </View>
        </View>
      </Modal.Content>
    </Modal>}
    <ChatStream mode={display} hostId={hostId} connected={writable} active={running || waiting} key={JSON.stringify([hostId, agentId])} scope={JSON.stringify([hostId, bot.id, agentId])}
      empty={<EmptyChat theme={theme} bot={bot} />} canInsert={editable}
      bookmarks={launcher.bookmarks} agentId={agentId} workspaceId={state.agent?.workspaceId ?? ""}
      theme={theme} botName={bot.name} messages={state.messages} loading={state.loading} error={state.error}
      onRetry={() => retry(n => n + 1)} onLoadOlder={state.onLoadOlder} loadingOlder={state.loadingOlder}
      insert={text => change(appendDraftText(reply.text, text))}
      onError={message => { reply.error = message; reply.publish(); }} />
  </ChatPane>;
}

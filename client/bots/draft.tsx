import { useComposers, usePaseo, type PluginClientContext, type PluginHostProps } from "@getpaseo/plugin/client";
import { copyText, Modal, ScrollView, SettingsCard, SettingsSelect, TextInput } from "@getpaseo/plugin/client/ui";
import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentRef } from "react";
import { KeyboardAvoidingView, Platform, Text, View, useWindowDimensions } from "react-native";
import { BOT_ID_METADATA_KEY, BOT_MAX_OPEN_THREADS, getOpenBotThreads } from "../../shared/bots";
import { Button, Notice, row } from "../ui/primitives";
import { matchesCatalogModel, useBotRuntimeCatalog } from "./bot-editor-modal";
import { focusTopicComposer, isDraftRoute, isDraftSendShortcut, readDraftRoute, resolveTopicComposer, subscribeDraftRoute, trackDraftRoute, waitForTopicComposer, type BotLauncher, type TopicDraft } from "./launch";
import { formatBotRpcError, normalizeProviderId, transitionBotRuntime } from "./model";
import { BotAvatar } from "./identity";
import type { Bots } from "./store";

type DraftWebInput = {
  value: string;
  selectionStart: number | null;
  selectionEnd: number | null;
  getClientRects(): { length: number };
  offsetWidth: number;
  offsetHeight: number;
  focus(): void;
  setSelectionRange(start: number, end: number): void;
};
type DraftWebKey = Parameters<typeof isDraftSendShortcut>[0] & { target: unknown; preventDefault(): void };
const browser = globalThis as typeof globalThis & {
  document?: {
    hidden: boolean;
    activeElement: unknown;
    body: unknown;
    getElementById(id: string): { querySelector(selector: "textarea"): DraftWebInput | null } | null;
    addEventListener(name: "keydown", listener: (event: DraftWebKey) => void, capture: boolean): void;
    addEventListener(name: "visibilitychange", listener: () => void): void;
    removeEventListener(name: "keydown", listener: (event: DraftWebKey) => void, capture: boolean): void;
    removeEventListener(name: "visibilitychange", listener: () => void): void;
  };
};
function ComposerUpdates({ agentId, notify }: { agentId: string; notify(): void }) {
  const composers = useComposers({ agentId });
  useLayoutEffect(notify, [composers, notify]);
  return null;
}

export function BotTopicDraft({ draft, theme, store, launcher, composers, open, leave }: {
  draft: TopicDraft;
  theme: PluginHostProps["theme"];
  store: Bots;
  launcher: BotLauncher;
  composers: PluginClientContext["composers"];
  open?: (agentId: string) => void;
  leave(): void;
}) {
  const paseo = usePaseo();
  const { height } = useWindowDimensions();
  const view = useRef(Symbol());
  useSyncExternalStore(launcher.subscribe, launcher.snapshot);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [copyStatus, setCopyStatus] = useState<{ message: string; failed: boolean }>();
  const [inputHeight, setInputHeight] = useState(120);
  const [focused, setFocused] = useState(false);
  const editor = useRef<ComponentRef<typeof TextInput>>(null);
  const revision = launcher.revision();
  const route = useSyncExternalStore(subscribeDraftRoute, readDraftRoute, () => undefined);
  const owns = () => isDraftRoute(readDraftRoute(), draft.id) && launcher.owns(draft, view.current);
  const inputId = useId();
  const inputElement = () => browser.document?.getElementById(inputId)?.querySelector("textarea");
  const focusedInput = useRef<DraftWebInput | null>(null);
  const saveSelection = (input: DraftWebInput | null | undefined) => {
    if (!launcher.owns(draft, view.current) || draft.operation || draft.completed) return;
    if (input?.value === draft.text && input.selectionStart != null && input.selectionEnd != null) {
      draft.selection = { start: input.selectionStart, end: input.selectionEnd };
    }
  };
  const saveFocusedSelection = (release: boolean) => {
    saveSelection(focusedInput.current);
    if (release) focusedInput.current = null;
  };
  useLayoutEffect(() => {
    const unmount = launcher.mount(draft, view.current, saveFocusedSelection);
    const unsubscribeSelectionCheckpoint = subscribeDraftRoute(() => {
      if (!isDraftRoute(readDraftRoute(), draft.id)) saveFocusedSelection(true);
    });
    return () => { unsubscribeSelectionCheckpoint(); unmount(); };
  }, [draft, launcher, inputId]);
  const errorId = useId();
  const shortcut = useRef<() => void>(() => {});
  const composerUpdate = useRef<() => void>(() => {});
  function waitForUpdate() {
    return new Promise<void>(resolve => {
      const resume = () => { clearTimeout(timer); composerUpdate.current = () => {}; resolve(); };
      const timer = setTimeout(resume, 100);
      composerUpdate.current = resume;
    });
  }
  const activeView = isDraftRoute(route, draft.id) && launcher.owns(draft, view.current);
  const bot = !store.error && store.hostId === draft.hostId ? store.bots.find(item => item.id === draft.botId) : undefined;
  const catalog = useBotRuntimeCatalog(draft.hostId, bot?.runtime.provider ?? "", false);
  const providerChanged = !!bot && draft.provider !== normalizeProviderId(bot.runtime.provider);
  const picked = providerChanged ? undefined : catalog.models.find(model => matchesCatalogModel(model, draft.model));
  const modelLabel = picked?.label ?? draft.model;
  const models = catalog.models.map(model => ({ label: model.label, value: model.id }));
  if (!providerChanged && !picked) models.unshift({ label: draft.model, value: draft.model });
  if (providerChanged) models.unshift({ label: "请选择新模型", value: "" });
  const capacity = bot && getOpenBotThreads(bot).length >= BOT_MAX_OPEN_THREADS;
  const editable = activeView && !draft.operation && !draft.completed;
  useLayoutEffect(() => {
    if (!editable) return;
    if (Platform.OS !== "web") {
      editor.current?.focus();
      return;
    }
    const webDocument = browser.document;
    if (!webDocument) return;
    let frame: number;
    let settled = false;
    const restore = (attempt = 0) => {
      if (settled || webDocument.hidden || !owns()) return;
      if (webDocument.activeElement !== webDocument.body && !launcher.focusFrom(draft, webDocument.activeElement)) {
        settled = true;
        launcher.consumeFocus(draft);
        return;
      }
      const input = inputElement();
      if (!input?.getClientRects?.().length || !input.offsetWidth || !input.offsetHeight) {
        if (attempt < 20) frame = requestAnimationFrame(() => restore(attempt + 1));
        return;
      }
      const selection = draft.selection;
      input.focus();
      if (webDocument.activeElement === input) {
        settled = true;
        focusedInput.current = input;
        launcher.consumeFocus(draft);
        input.setSelectionRange(selection?.start ?? draft.text.length, selection?.end ?? draft.text.length);
      } else if (attempt < 20) frame = requestAnimationFrame(() => restore(attempt + 1));
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => restore()); });
    };
    const keydown = (event: DraftWebKey) => {
      if (event.target !== inputElement() || !isDraftSendShortcut(event)) return;
      event.preventDefault();
      shortcut.current();
    };
    schedule();
    webDocument.addEventListener("visibilitychange", schedule);
    webDocument.addEventListener("keydown", keydown, true);
    return () => {
      if (!isDraftRoute(readDraftRoute(), draft.id)) {
        saveFocusedSelection(true);
      }
      cancelAnimationFrame(frame);
      webDocument.removeEventListener("visibilitychange", schedule);
      webDocument.removeEventListener("keydown", keydown, true);
    };
  }, [editable, route, revision, draft, inputId, launcher]);
  const canAct = activeView && !!bot && !draft.busy && !draft.completed && (!capacity || !!draft.operation) && (!providerChanged || !!draft.operation);
  const hasText = Boolean(draft.text.trim());
  const canSend = canAct && hasText && draft.text.length <= 100_000 && draft.operation !== "attachment";
  useLayoutEffect(() => { shortcut.current = () => { if (editable) void submit("text"); }; });
  const target = draft.result?.status !== "pending" ? draft.result?.agentId : undefined;

  async function submit(kind: "text" | "attachment", checkOnly = false) {
    if (!owns() || !canAct || draft.busy || (draft.operation && draft.operation !== kind)) return;
    if (kind === "text" && !canSend) return;
    const submittedAt = launcher.revision();
    const routeGuard = trackDraftRoute();
    const current = () => routeGuard.current() && owns() && submittedAt === launcher.revision();
    draft.busy = checkOnly ? "check" : draft.operation ? "resume" : "submit";
    draft.operation = kind;

    setCopyStatus(undefined);
    launcher.publish();
    try {
      const result = kind === "attachment" && draft.result?.status === "ready" ? draft.result : await store.commitDraft({
        id: draft.botId, hostId: draft.hostId, draftId: draft.id, provider: draft.provider, model: draft.model,
        thinkingOptionId: draft.thinkingOptionId, checkOnly,
        submission: kind === "text" ? { kind, text: draft.text } : { kind },
      });
      if (result.status === "unstarted") {
        draft.operation = undefined;
        draft.result = undefined;
        draft.error = result.error;
        draft.checkRequired = false;
        return;
      }
      draft.result = result;
      draft.error = undefined;
      draft.checkRequired = false;
      launcher.publish();
      if (result.status === "sent") {
        draft.error = undefined;
        if (current() && open) {
          try {
            open(result.agentId);
          } catch (error) {
            launcher.complete(draft, true);
            throw error;
          }
          launcher.complete(draft, false);
        } else launcher.complete(draft, true);
        return;
      }
      if (checkOnly || result.status !== "ready") return;
      if (!current() || kind !== "attachment") return;
      const { agentId } = result;
      const { hostId, botId } = draft;
      const handle = paseo.agents.ref({
        kind: "agent", id: agentId, hostId, key: JSON.stringify([hostId, agentId]),
      });
      const composer = await waitForTopicComposer({
        agentId, botId, composers, current,
        async verifyAgent() {
          const agent = (await handle.refresh())?.agent;
          if (!agent) return false;
          if (agent.id !== agentId || agent.archivedAt || agent.metadata?.[BOT_ID_METADATA_KEY] !== botId) {
            throw new Error("无法核验原生会话归属，草稿仍保留。");
          }
          return true;
        },
      }, waitForUpdate);
      if (!current()) return;
      if (!composer) throw new Error("暂时无法找到原生输入框，请重试或打开原生会话。");
      const resolveAfterNativeNavigation = () => launcher.revision() === submittedAt
        ? resolveTopicComposer(composers, agentId, botId)
        : undefined;
      await focusTopicComposer(draft.text, composer, resolveAfterNativeNavigation, undefined, waitForUpdate);
      launcher.complete(draft, false);
    } catch (error) {
      draft.error = formatBotRpcError(error, "无法完成新话题操作");
      if (!draft.completed && (kind === "text" || draft.result?.status !== "ready")) draft.checkRequired = true;
    } finally {
      routeGuard.dispose();
      draft.busy = undefined;
      launcher.publish();
    }
  }

  async function copy() {
    if (!owns()) return;
    try {
      await copyText(draft.text);
      setCopyStatus({ message: "已复制草稿", failed: false });
    } catch (error) {
      setCopyStatus({ message: formatBotRpcError(error, "无法复制草稿"), failed: true });
    }
  }

  function abandon() {
    if (!owns() || draft.busy) return;
    launcher.discard(draft);
    leave();
  }

  const resultStatus = draft.result?.status;
  const firstSubmit = draft.busy === "submit";
  const resuming = draft.busy === "resume";
  const needsCheck = !!draft.operation && (draft.busy === "check" ||
    (!draft.busy && (draft.checkRequired || !resultStatus || resultStatus === "uncertain")));
  const status = draft.busy ? (draft.busy === "check" ? "正在核对请求结果…"
    : draft.operation === "attachment" ? (resuming ? "正在继续原生接管…" : "正在准备原生会话…")
    : resuming ? "正在继续首发…" : "正在创建话题并发送首条文字…")
    : draft.completed ? "首条文字已确认发送。"
    : resultStatus === "uncertain" ? "首条消息回执未确认。请核对回执，或打开原生会话查看消息和队列。"
    : resultStatus === "pending" ? "尚未查到已登记会话。继续恢复会沿用原请求。"
    : resultStatus === "ready" ? (draft.operation === "text" ? "话题已登记，可继续首发。" : "原生话题已创建，可继续接管。")
    : needsCheck ? "创建结果待核对，草稿已保留。" : "";
  const { colors } = theme;
  const muted = { color: colors.foregroundMuted, fontSize: 14 };
  const actions = { ...row, flexWrap: "wrap" as const, gap: 8 };
  return <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
    <ScrollView style={{ flex: 1, backgroundColor: colors.surface0 }} keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ padding: 16, paddingBottom: Platform.OS === "web"
        ? ("max(28px, env(safe-area-inset-bottom))" as unknown as number) : 28, gap: 14, width: "100%", maxWidth: 680, alignSelf: "center" }}>
      {target && draft.operation === "attachment" && <ComposerUpdates agentId={target} notify={() => composerUpdate.current()} />}
      <View style={{ ...row, flexWrap: "nowrap", gap: 12 }}>
        {bot && <BotAvatar bot={bot} size={40} />}
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: 22, fontWeight: "700" }}>
            {bot ? `${bot.name} · 新话题` : "Bot 新话题"}
          </Text>
          {!!bot?.roleTitle && <Text style={muted}>{bot.roleTitle}</Text>}
        </View>
      </View>
      <Text style={muted}>首次发送或添加附件时创建话题。附件在原生会话中选择和发送。</Text>
      {!bot && <Notice theme={theme} tone="danger" message={store.loading ? "正在加载 Bot…" : formatBotRpcError(store.error, "当前 Bot 不可用，草稿仍保留。")} />}
      {capacity && editable && <Notice theme={theme} tone="warning" message="此 Bot 已达到 12 个进行中话题上限，请先结束一个话题。" />}
      {!draft.completed && <>
        <Text style={{ color: colors.foreground, fontWeight: "600" }}>首条消息</Text>
        <View nativeID={inputId} style={{ position: "relative" }}>
          <View aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants" pointerEvents="none"
            style={{ position: "absolute", top: 0, left: 13, right: 13, height: 1, overflow: "hidden", opacity: 0 }}>
            <Text onLayout={event => setInputHeight(event.nativeEvent.layout.height + 26)}
              style={{ fontSize: 16, lineHeight: 22 }}>
              {draft.text + "\u200b"}
            </Text>
          </View>
          <TextInput ref={editor} multiline editable={editable} value={draft.text}
            accessibilityLabel="首条消息" aria-describedby={draft.error ? errorId : undefined}
            placeholder="输入消息" placeholderTextColor={colors.foregroundMuted}
            onFocus={() => {
              if (owns()) focusedInput.current = inputElement() ?? null;
              setFocused(true);
            }}
            onBlur={() => {
              saveFocusedSelection(true);
              setFocused(false);
            }}
            onSelectionChange={event => {
              if (!owns() || draft.operation || draft.completed) return;
              if (Platform.OS !== "web") {
                draft.selection = event.nativeEvent.selection;
                return;
              }
              const input = inputElement();
              if (input && browser.document?.activeElement === input) saveSelection(input);
            }}
            onKeyPress={event => {
              if (Platform.OS === "web") return;
              const key = event.nativeEvent as typeof event.nativeEvent & {
                ctrlKey?: boolean; metaKey?: boolean; isComposing?: boolean; keyCode?: number; repeat?: boolean;
              };
              if (isDraftSendShortcut(key)) {
                event.preventDefault();
                if (editable) void submit("text");
              }
            }}
            onChangeText={text => {
              if (!owns() || draft.operation || draft.completed) return;
              draft.text = text;
              const input = inputElement();
              if (input && browser.document?.activeElement === input) saveSelection(input);
              launcher.publish();
            }}
            style={{ height: Math.min(Math.max(120, inputHeight), Math.max(120, Math.min(height * 0.4, 320))),
              fontSize: 16, lineHeight: 22, padding: focused ? 11 : 12, textAlignVertical: "top", color: colors.foreground,
              borderColor: focused ? colors.accent : colors.foregroundMuted, borderWidth: focused ? 2 : 1, borderRadius: 8,
              ...(Platform.OS === "web" ? { outlineStyle: "none" } as object : {}),
              opacity: editable ? 1 : 0.75, backgroundColor: colors.surface1 }} />
        </View>
        <SettingsCard>
          <SettingsSelect label="本话题模型" hint={!providerChanged && modelLabel.length > 24 ? modelLabel : undefined}
            value={providerChanged ? "" : picked?.id ?? draft.model} options={models}
            disabled={!editable || !catalog.models.length}
            onValueChange={model => {
              if (!owns() || draft.operation || !bot) return;
              const selected = catalog.models.find(item => item.id === model);
              if (!selected || selected === picked) return;
              const runtime = transitionBotRuntime({ ...bot.runtime, provider: draft.provider, model: draft.model,
                thinkingOptionId: draft.thinkingOptionId === undefined ? bot.runtime.thinkingOptionId : draft.thinkingOptionId ?? undefined,
              }, { provider: bot.runtime.provider, model, thinkingOptionId: selected.defaultThinkingOptionId,
                allowedThinkingOptionIds: selected.thinkingOptions?.map(option => option.id) ?? [] });
              draft.provider = normalizeProviderId(runtime.provider);
              draft.model = runtime.model;
              draft.thinkingOptionId = runtime.thinkingOptionId ?? null;
              draft.error = undefined;
              launcher.publish();
            }} />
        </SettingsCard>
        {providerChanged && editable && <Notice theme={theme} tone="warning"
          message={`Bot 已改用 ${bot.runtime.provider}。请重新选择模型，或确认使用当前默认模型。`}>
          <Button theme={theme} label="使用当前默认模型" onPress={() => {
            if (!owns() || draft.operation) return;
            draft.provider = normalizeProviderId(bot.runtime.provider);
            draft.model = bot.runtime.model;
            draft.thinkingOptionId = bot.runtime.thinkingOptionId ?? null;
            draft.error = undefined;
            launcher.publish();
          }} />
        </Notice>}
        {bot && (catalog.providersQuery.isError || catalog.modelsQuery.isError)
          ? <Notice theme={theme} tone="warning" message={formatBotRpcError(catalog.providersQuery.error ?? catalog.modelsQuery.error, "无法读取模型目录")}>
              <Button theme={theme} label="重试模型目录" onPress={() => void (catalog.providersQuery.isError ? catalog.providersQuery.refetch() : catalog.modelsQuery.refetch())} />
            </Notice>
          : bot && !catalog.models.length && <Text accessibilityLiveRegion="polite" style={muted}>
              {catalog.providersQuery.isFetching || catalog.modelsQuery.isFetching ? "正在加载可选模型…" : "暂无可选模型，当前模型仍保留。"}
            </Text>}
      </>}
      {!draft.completed && <View style={actions}>
        {needsCheck ? <Button theme={theme} variant="primary" label="核对请求结果" icon="RefreshCw" showBusyIndicator busy={draft.busy === "check"} disabled={!canAct}
          onPress={() => draft.operation && void submit(draft.operation, true)} />
          : <>
            {(firstSubmit || draft.operation !== "attachment") && <Button theme={theme} variant="primary" icon="Send" showBusyIndicator
              label={resultStatus && !firstSubmit ? "继续首发" : "发送"} busy={(firstSubmit || resuming) && draft.operation === "text"} disabled={!canSend} onPress={() => void submit("text")} />}
            {(firstSubmit || draft.operation !== "text") && <Button theme={theme} icon="Paperclip" showBusyIndicator
              label={resultStatus && !firstSubmit ? "继续原生接管" : "添加附件"} busy={(firstSubmit || resuming) && draft.operation === "attachment"} disabled={!canAct} onPress={() => void submit("attachment")} />}
          </>}
      </View>}
      <View style={actions}>
        {hasText && <Button theme={theme} variant="ghost" label="复制草稿" onPress={() => void copy()} />}
        {target && open && <Button theme={theme} label="打开原生会话" onPress={() => { if (owns()) open(target); }} />}
        {draft.operation && !draft.completed && <Button theme={theme} variant="ghost" label="返回 Bot 管理台" onPress={leave} />}
        <Button theme={theme} variant="ghost" disabled={!!draft.busy}
          label={draft.completed ? "关闭回执" : draft.operation ? "放弃草稿" : "取消草稿"}
          onPress={() => draft.text ? setConfirmCancel(true) : abandon()} />
      </View>
      {status && <Notice theme={theme} message={status} />}
      {draft.error && <View nativeID={errorId}><Notice theme={theme} tone="danger" message={draft.error} /></View>}
      {copyStatus && <Notice theme={theme} tone={copyStatus.failed ? "danger" : "success"} message={copyStatus.message} />}
      {draft.text.length > 100_000 && <Notice theme={theme} tone="danger" message="首条文字最多 100,000 字符。" />}
      {confirmCancel && <Modal open title="放弃这份草稿？" onOpenChange={setConfirmCancel}>
        <Modal.Content>
          <Text style={muted}>确认后将清除本地草稿。已提交的请求仍由原话题处理。</Text>
          <View style={actions}>
            <Button theme={theme} label="保留草稿" onPress={() => { setConfirmCancel(false); editor.current?.focus(); }} />
            <Button theme={theme} variant="danger" label="确认放弃" onPress={abandon} />
          </View>
        </Modal.Content>
      </Modal>}
    </ScrollView>
  </KeyboardAvoidingView>;
}

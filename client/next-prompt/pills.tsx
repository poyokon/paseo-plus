import {
  type ComposerPillItemProps,
  type ComposerPillPopoverProps,
  focusComposerWithFallback,
  getDeclarativeComposerPillApi,
} from "../ui/composer-pill-compat";
import { Badge, Button, Notice, SectionHeader, row } from "../ui/primitives";
import { font, popoverSize, space } from "../ui/tokens";
import { settingsRpc } from "@getpaseo/plugin";
import type {
  PluginButton,
  PluginButtonContentProps,
  PluginButtonRegistration,
  PluginClientContext,
  PluginComposer,
  PluginComposerFocusOptions,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, type ToastApi, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { type ComponentType, useMemo, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  DEFAULT_NEXT_PROMPT_SETTINGS,
  SETTINGS_ID,
  dismissNextPromptRpc,
  nextPromptSettingsSchema,
  refreshNextPromptRpc,
  type AgentSuggestionState,
  type PromptSuggestion,
} from "../../shared/next-prompt";
import {
  type AgentId,
  type AgentPrefillState,
  type NullableString,
  canReplaceComposerPrompt,
  createPrefillController,
} from "./prefill";
import {
  createEligiblePredictionController,
  getAgentState,
  getAllStates,
  logNextPromptClient,
  shortAgentId,
  subscribeEligible,
  subscribeEligibleInvalidation,
  subscribeStore,
  useAgentSuggestions,
} from "./store";

const PRIMARY_PILL_ID = "next-prompt-primary";
const CLEAR_PILL_ID = "next-prompt-clear";
const MORE_PILL_ID = "next-prompt-more";

type WorkspaceId = string;

export interface AppliedComposerPrompt {
  composer: PluginComposer;
  focusOptions?: PluginComposerFocusOptions;
}

export function applyComposerPrompt(
  client: PluginClientContext,
  agentId: AgentId,
  prompt: string,
  expectedPrefill?: NullableString,
): AppliedComposerPrompt | null {
  const composer = client.composers({ agentId })[0];
  if (!composer) {
    return null;
  }

  const canReplace = canReplaceComposerPrompt(composer.prompt, expectedPrefill ?? null);

  if (canReplace) {
    composer.setPrompt(prompt);
    return {
      composer,
      focusOptions: { selection: { start: prompt.length, end: prompt.length } },
    };
  }

  composer.insertText(prompt);
  return { composer };
}

export async function fillComposer(
  client: PluginClientContext,
  agentId: AgentId,
  prompt: string,
  expectedPrefill?: NullableString,
  options?: {
    beforeFocus?: () => void;
    toast?: Pick<ToastApi, "show" | "error">;
    copy?: (text: string) => Promise<void>;
  },
) {
  const applied = applyComposerPrompt(client, agentId, prompt, expectedPrefill);
  if (!applied) {
    return false;
  }

  options?.beforeFocus?.();
  await focusComposerWithFallback({
    composer: applied.composer,
    focusOptions: applied.focusOptions,
    fallbackText: prompt,
    toast: options?.toast,
    copy: options?.copy,
  });

  return true;
}

interface NextPromptPopoverBodyProps {
  client: PluginClientContext;
  agentId: AgentId;
  workspaceId: WorkspaceId;
  theme: PluginButtonContentProps["theme"];
  layout: PluginButtonContentProps["layout"];
  close: () => void;
  getPrefillState: (agentId: AgentId) => AgentPrefillState | undefined;
  resetPrefillState: (agentId: AgentId) => void;
}

function NextPromptPopoverBody({
  client,
  agentId,
  workspaceId,
  theme,
  layout,
  close,
  getPrefillState,
  resetPrefillState,
}: NextPromptPopoverBodyProps) {
  const state = useAgentSuggestions(agentId);
  const toast = useToast();
  const [actionError, setActionError] = useState<NullableString>(null);

  const prefill = getPrefillState(agentId);
  const activePrefillIndex =
    prefill && prefill.lastFilledPrompt !== null ? prefill.activeIndex : -1;

  const refreshMutation = useMutation({
    mutationFn: async () => {
      setActionError(null);
      const result = await client.rpc(refreshNextPromptRpc, {
        agentId,
        workspaceId,
      });
      if (!result.ok) {
        const message = result.error ?? "重新预测失败，请稍后重试。";
        setActionError(message);
        toast.error(message);
      }
      return result;
    },
    onError: (error: unknown) => {
      const message = error instanceof Error ? error.message : "重新预测失败，请稍后重试。";
      setActionError(message);
      toast.error(message);
    },
  });

  const dismissMutation = useMutation({
    mutationFn: async () => {
      setActionError(null);
      resetPrefillState(agentId);
      await client.rpc(dismissNextPromptRpc, { agentId });
      close();
    },
    onError: (error: unknown) => {
      setActionError(error instanceof Error ? error.message : "关闭建议失败。");
    },
  });

  const handleSelectSuggestion = async (suggestion: PromptSuggestion) => {
    const currentPrefill = getPrefillState(agentId);
    const applied = applyComposerPrompt(
      client,
      agentId,
      suggestion.prompt,
      currentPrefill?.lastFilledPrompt ?? null,
    );
    if (!applied) {
      toast.error("当前会话输入框不可用。");
      return;
    }
    resetPrefillState(agentId);
    close();
    void focusComposerWithFallback({
      composer: applied.composer,
      focusOptions: applied.focusOptions,
      fallbackText: suggestion.prompt,
      toast,
    });
    await client.rpc(dismissNextPromptRpc, { agentId }).catch(() => undefined);
  };

  const suggestions = state?.suggestions ?? [];
  const isLoading = state?.status === "loading" || refreshMutation.isPending;
  const displayError = actionError ?? state?.error ?? null;

  const styles = useMemo(
    () => ({
      container: {
        backgroundColor: theme.colors.surface0,
        padding: space.md,
        gap: space.md,
        ...popoverSize(layout.compact),
        maxHeight: layout.compact ? undefined : 430,
        flexShrink: 1,
        minHeight: 0,
      },
      stateBox: {
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        paddingVertical: 18,
        paddingHorizontal: 12,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 8,
      },
      stateText: {
        color: theme.colors.foregroundMuted,
        fontSize: font.body,
      },
      list: {
        flexShrink: 1,
        minHeight: 0,
        maxHeight: layout.compact ? 260 : undefined,
      },
      listContent: {
        gap: 8,
      },
      cardBase: {
        borderColor: theme.colors.border,
        borderRadius: 8,
        padding: layout.compact ? 10 : 12,
        gap: 6,
      },
      cardActive: {
        borderLeftWidth: 3,
        borderColor: theme.colors.accent,
      },
      cardHeader: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      indexBadge: {
        width: 20,
        height: 20,
        borderRadius: 10,
        backgroundColor: theme.colors.surface2,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      indexBadgeText: {
        color: theme.colors.foregroundMuted,
        fontSize: font.small,
        fontWeight: "600" as const,
      },
      cardLabel: {
        color: theme.colors.foreground,
        fontSize: font.body,
        fontWeight: "600" as const,
        flex: 1,
      },
      cardPrompt: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 18,
      },
    }),
    [theme, layout.compact],
  );

  return (
    <View style={styles.container}>
      <SectionHeader theme={theme} title="下一步建议">
        {suggestions.length > 0 && <Badge theme={theme} label={`${suggestions.length} 条`} />}
      </SectionHeader>
      {displayError && <Notice theme={theme} tone="danger" message={displayError} />}

      {isLoading ? (
        <View style={styles.stateBox}>
          <ActivityIndicator size="small" color={theme.colors.accent} />
          <Text style={styles.stateText}>正在预测下一步提示词…</Text>
        </View>
      ) : suggestions.length === 0 ? (
        <View style={styles.stateBox}>
          <Text style={styles.stateText}>暂无可用建议，可点击下方重新预测。</Text>
        </View>
      ) : (
        <ScrollView style={styles.list} contentContainerStyle={styles.listContent}>
          {suggestions.map((suggestion, index) => {
            const isCurrentPrefill = index === activePrefillIndex;
            return (
              <Pressable
                key={suggestion.id || `${index}-${suggestion.label}`}
                accessibilityRole="button"
                accessibilityLabel={`填入建议 ${index + 1}：${suggestion.label}`}
                onPress={() => {
                  void handleSelectSuggestion(suggestion);
                }}
                style={({ pressed }) => [
                  styles.cardBase,
                  isCurrentPrefill ? styles.cardActive : null,
                  {
                    backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
                  },
                ]}
              >
                <View style={styles.cardHeader}>
                  <View style={styles.indexBadge}>
                    <Text style={styles.indexBadgeText}>{index + 1}</Text>
                  </View>
                  <Text style={styles.cardLabel}>{suggestion.label}</Text>
                  {isCurrentPrefill && <Badge theme={theme} label="已预填" tone="info" />}
                  <Icon name="CornerDownLeft" size={14} color={theme.colors.foregroundMuted} />
                </View>
                <Text style={styles.cardPrompt}>{suggestion.prompt}</Text>
              </Pressable>
            );
          })}
        </ScrollView>
      )}

      <View style={row}>
        <Button theme={theme} icon="RefreshCw" label={isLoading ? "预测中…" : "重新预测"}
          disabled={isLoading || dismissMutation.isPending} onPress={() => refreshMutation.mutate()} />
        <Button theme={theme} variant="ghost" label="关闭" accessibilityLabel="关闭本轮提示词建议"
          disabled={dismissMutation.isPending} onPress={() => dismissMutation.mutate()} />
      </View>
    </View>
  );
}

interface AgentPillEntry {
  workspaceId: WorkspaceId;
  primary: PluginButtonRegistration | null;
  clear: PluginButtonRegistration | null;
  more: PluginButtonRegistration | null;
  PopoverContent: ComponentType<PluginButtonContentProps>;
}

function createPopoverComponent(
  client: PluginClientContext,
  fallbackAgentId: AgentId,
  fallbackWorkspaceId: WorkspaceId,
  getPrefillState: (agentId: AgentId) => AgentPrefillState | undefined,
  resetPrefillState: (agentId: AgentId) => void,
): ComponentType<PluginButtonContentProps> {
  return function NextPromptPopover(props: PluginButtonContentProps) {
    const resolvedAgentId = props.context === "agent" ? props.agentId : fallbackAgentId;
    const resolvedWorkspaceId = props.workspaceId || fallbackWorkspaceId;
    return (
      <NextPromptPopoverBody
        client={client}
        agentId={resolvedAgentId}
        workspaceId={resolvedWorkspaceId}
        theme={props.theme}
        layout={props.layout}
        close={props.close}
        getPrefillState={getPrefillState}
        resetPrefillState={resetPrefillState}
      />
    );
  };
}

function upsertPill(
  client: PluginClientContext,
  existing: PluginButtonRegistration | null,
  baseId: string,
  workspaceId: WorkspaceId,
  agentId: AgentId,
  button: PluginButton,
): PluginButtonRegistration {
  if (existing) {
    existing.update(button);
    return existing;
  }
  return client.addComposerPill({
    id: baseId,
    workspaceId,
    agentId,
    button,
  });
}

export function mountNextPromptPills(client: PluginClientContext): () => void {
  const declarative = getDeclarativeComposerPillApi(client);
  const entries = new Map<AgentId, AgentPillEntry>();
  const prefillController = createPrefillController(
    (agentId) => client.composers({ agentId })[0],
  );
  let autoPredictEnabled =
    DEFAULT_NEXT_PROMPT_SETTINGS.enabled && DEFAULT_NEXT_PROMPT_SETTINGS.autoPredictOnTurnEnd;
  const eligibleController = createEligiblePredictionController(client, {
    enabled: autoPredictEnabled,
  });
  let focusFlushScheduled = false;
  const scheduleFocusFlush = () => {
    if (disposed || focusFlushScheduled) {
      return;
    }
    focusFlushScheduled = true;
    void Promise.resolve().then(() => {
      focusFlushScheduled = false;
      if (!disposed) {
        eligibleController.flushFocused("focus");
      }
    });
  };
  const workspaceIdCache = new Map<AgentId, WorkspaceId>();
  const pendingWorkspaceLookups = new Map<AgentId, Promise<NullableString>>();
  const settingsContract = settingsRpc(SETTINGS_ID);

  let prefillVersion = 0;
  const prefillListeners = new Set<() => void>();
  const getPrefillVersion = () => prefillVersion;
  const subscribePrefill = (listener: () => void) => {
    prefillListeners.add(listener);
    return () => {
      prefillListeners.delete(listener);
    };
  };
  const notifyPrefill = () => {
    prefillVersion += 1;
    for (const listener of prefillListeners) {
      listener();
    }
  };
  const resetPrefillFields = (agentId: AgentId) => {
    prefillController.resetFieldsOnly(agentId);
    notifyPrefill();
  };

  let autoFillEmptyComposer = DEFAULT_NEXT_PROMPT_SETTINGS.autoFillEmptyComposer;
  let disposed = false;

  const refreshAutoFillSetting = async () => {
    try {
      const result = await client.rpc(settingsContract.read, {});
      if (disposed || result.status !== "ready") {
        return;
      }
      const parsed = nextPromptSettingsSchema.safeParse(result.values);
      if (parsed.success) {
        autoFillEmptyComposer = parsed.data.autoFillEmptyComposer;
        autoPredictEnabled = parsed.data.enabled && parsed.data.autoPredictOnTurnEnd;
        eligibleController.setEnabled(autoPredictEnabled);
      }
    } catch {
    }
  };

  void refreshAutoFillSetting();

  const settingsEvents = client.paseo.observeEvents(["status.plugin_settings_changed"]);
  void settingsEvents.ready.catch(() => undefined);
  const stopObservingSettings = settingsEvents.subscribe({
    snapshot: () => undefined,
    update: (message) => {
      if (
        message.type === "status" &&
        message.payload.status === "plugin_settings_changed" &&
        message.payload.settingsId === SETTINGS_ID
      ) {
        void refreshAutoFillSetting();
      }
    },
  });
  const releaseSettingsEvents = () => {
    void settingsEvents.release().catch(() => undefined);
  };

  const removeAgentPills = (agentId: AgentId): void => {
    const entry = entries.get(agentId);
    if (!entry) {
      return;
    }
    entry.primary?.remove();
    entry.clear?.remove();
    entry.more?.remove();
    entries.delete(agentId);
  };

  const resolveWorkspaceIdAsync = (agentId: AgentId): void => {
    if (disposed || pendingWorkspaceLookups.has(agentId)) {
      return;
    }

    const handle = client.paseo.agents.ref(agentId);
    const lookup = handle
      .refresh()
      .then((result) => result?.agent.workspaceId ?? handle.workspaceId ?? null)
      .catch(() => handle.workspaceId ?? null)
      .finally(() => {
        pendingWorkspaceLookups.delete(agentId);
      });

    pendingWorkspaceLookups.set(agentId, lookup);

    void lookup.then((workspaceId) => {
      if (disposed || !workspaceId || workspaceId.trim().length === 0) {
        return;
      }
      workspaceIdCache.set(agentId, workspaceId);
      const latestState = getAgentState(agentId);
      if (latestState) {
        syncAgentState(latestState);
      }
    });
  };

  const getWorkspaceId = (state: AgentSuggestionState): NullableString => {
    if (typeof state.workspaceId === "string" && state.workspaceId.trim().length > 0) {
      workspaceIdCache.set(state.agentId, state.workspaceId);
      return state.workspaceId;
    }

    const cached = workspaceIdCache.get(state.agentId);
    if (cached) {
      return cached;
    }

    const handleWorkspaceId = client.paseo.agents.ref(state.agentId).workspaceId;
    if (typeof handleWorkspaceId === "string" && handleWorkspaceId.trim().length > 0) {
      workspaceIdCache.set(state.agentId, handleWorkspaceId);
      return handleWorkspaceId;
    }

    resolveWorkspaceIdAsync(state.agentId);
    return null;
  };

  const ensureEntry = (agentId: AgentId, workspaceId: WorkspaceId): AgentPillEntry => {
    const existing = entries.get(agentId);
    if (existing && existing.workspaceId === workspaceId) {
      return existing;
    }
    if (existing) {
      removeAgentPills(agentId);
    }
    const created: AgentPillEntry = {
      workspaceId,
      primary: null,
      clear: null,
      more: null,
      PopoverContent: createPopoverComponent(
        client,
        agentId,
        workspaceId,
        prefillController.get,
        resetPrefillFields,
      ),
    };
    entries.set(agentId, created);
    return created;
  };

  const syncAgentState = (state: AgentSuggestionState): void => {
    if (disposed) {
      return;
    }

    const logSync = (
      hasWorkspaceId: boolean,
      prefilled: boolean,
      pillMode: "loading" | "prefill" | "manual" | "cleared",
    ): void => {
      if (state.status !== "loading" && state.status !== "ready") {
        return;
      }
      const hasComposer = client.composers({ agentId: state.agentId })[0] !== undefined;
      logNextPromptClient({
        event: "sync",
        agent: shortAgentId(state.agentId),
        status: state.status,
        hasWorkspaceId,
        hasComposer,
        prefilled,
        pillMode,
      });
    };

    const outcome = prefillController.handleState(state, autoFillEmptyComposer);

    if (declarative) {
      const hasWorkspaceId =
        typeof state.workspaceId === "string" && state.workspaceId.trim().length > 0;
      if (outcome === "cleared") {
        logSync(hasWorkspaceId, false, state.status === "loading" ? "loading" : "cleared");
        return;
      }
      const prefill = prefillController.ensure(state.agentId);
      const pillMode =
        prefill.lastFilledPrompt !== null
          ? "prefill"
          : state.suggestions[0]
            ? "manual"
            : "cleared";
      logSync(hasWorkspaceId, prefill.lastFilledPrompt !== null, pillMode);
      return;
    }

    if (outcome === "cleared") {
      if (state.status !== "loading") {
        removeAgentPills(state.agentId);
        logSync(
          typeof state.workspaceId === "string" && state.workspaceId.trim().length > 0,
          false,
          "cleared",
        );
        return;
      }

      const workspaceId = getWorkspaceId(state);
      if (!workspaceId) {
        logSync(false, false, "cleared");
        return;
      }
      const entry = ensureEntry(state.agentId, workspaceId);
      const loadingButton: PluginButton = {
        title: "正在预测下一步提示词",
        label: "预测中...",
        icon: "Sparkles",
        disabled: true,
        behavior: {
          kind: "action",
          onPress: () => undefined,
        },
      };
      entry.primary = upsertPill(
        client,
        entry.primary,
        PRIMARY_PILL_ID,
        workspaceId,
        state.agentId,
        loadingButton,
      );
      if (entry.clear) {
        entry.clear.remove();
        entry.clear = null;
      }
      if (entry.more) {
        entry.more.remove();
        entry.more = null;
      }
      logSync(true, false, "loading");
      return;
    }

    const prefill = prefillController.ensure(state.agentId);
    const workspaceId = getWorkspaceId(state);
    if (!workspaceId) {
      logSync(false, prefill.lastFilledPrompt !== null, "cleared");
      return;
    }

    const entry = ensureEntry(state.agentId, workspaceId);
    const total = state.suggestions.length;

    if (prefill.lastFilledPrompt !== null) {
      const primaryButton: PluginButton =
        total >= 2
          ? {
              title: `切换下一条建议（当前 ${prefill.activeIndex + 1}/${total}）`,
              label: `换一条 ${prefill.activeIndex + 1}/${total}`,
              icon: "RefreshCw",
              disabled: false,
              behavior: {
                kind: "action",
                onPress: () => {
                  const latestState = getAgentState(state.agentId);
                  if (
                    !latestState ||
                    latestState.status !== "ready" ||
                    latestState.suggestions.length < 2
                  ) {
                    return;
                  }
                  const cycleOutcome = prefillController.cycle(
                    state.agentId,
                    latestState.suggestions,
                  );
                  if (cycleOutcome !== "noop") {
                    syncAgentState(latestState);
                  }
                },
              },
            }
          : {
              title: "重新预测下一步提示词",
              label: "重新预测",
              icon: "RefreshCw",
              disabled: false,
              behavior: {
                kind: "action",
                onPress: async () => {
                  await client
                    .rpc(refreshNextPromptRpc, {
                      agentId: state.agentId,
                      workspaceId,
                    })
                    .catch(() => undefined);
                },
              },
            };

      entry.primary = upsertPill(
        client,
        entry.primary,
        PRIMARY_PILL_ID,
        workspaceId,
        state.agentId,
        primaryButton,
      );

      const clearButton: PluginButton = {
        title: "清空预填提示词并关闭本轮建议",
        label: "清空",
        icon: "X",
        disabled: false,
        behavior: {
          kind: "action",
          onPress: async () => {
            prefillController.clearAndReset(state.agentId);
            removeAgentPills(state.agentId);
            await client
              .rpc(dismissNextPromptRpc, { agentId: state.agentId })
              .catch(() => undefined);
          },
        },
      };

      entry.clear = upsertPill(
        client,
        entry.clear,
        CLEAR_PILL_ID,
        workspaceId,
        state.agentId,
        clearButton,
      );

      const moreButton: PluginButton = {
        title: `查看全部 ${total} 条下一步提示词`,
        label: "更多",
        icon: "List",
        disabled: false,
        behavior: {
          kind: "popover",
          Content: entry.PopoverContent,
        },
      };

      entry.more = upsertPill(
        client,
        entry.more,
        MORE_PILL_ID,
        workspaceId,
        state.agentId,
        moreButton,
      );
      logSync(true, true, "prefill");
      return;
    }

    if (entry.clear) {
      entry.clear.remove();
      entry.clear = null;
    }

    const primarySuggestion = state.suggestions[0];
    if (!primarySuggestion) {
      removeAgentPills(state.agentId);
      logSync(true, false, "cleared");
      return;
    }

    const primaryButton: PluginButton = {
      title: primarySuggestion.label,
      label: primarySuggestion.label,
      icon: "Sparkles",
      disabled: false,
      behavior: {
        kind: "action",
        onPress: async () => {
          await fillComposer(client, state.agentId, primarySuggestion.prompt, null);
          prefillController.resetFieldsOnly(state.agentId);
          await client
            .rpc(dismissNextPromptRpc, { agentId: state.agentId })
            .catch(() => undefined);
        },
      },
    };

    entry.primary = upsertPill(
      client,
      entry.primary,
      PRIMARY_PILL_ID,
      workspaceId,
      state.agentId,
      primaryButton,
    );

    const extraCount = total - 1;
    const moreLabel = extraCount >= 1 ? `+${extraCount}` : "更多";
    const moreTitle =
      extraCount >= 1 ? `查看全部 ${total} 条下一步提示词` : "预览、重新预测或关闭";

    const moreButton: PluginButton = {
      title: moreTitle,
      label: moreLabel,
      icon: "List",
      disabled: false,
      behavior: {
        kind: "popover",
        Content: entry.PopoverContent,
      },
    };

    entry.more = upsertPill(
      client,
      entry.more,
      MORE_PILL_ID,
      workspaceId,
      state.agentId,
      moreButton,
    );
    logSync(true, false, "manual");
  };

  const syncAll = (): void => {
    if (disposed) {
      return;
    }

    const states = getAllStates();
    const activeIds = new Set<AgentId>();
    for (const state of states) {
      activeIds.add(state.agentId);
    }

    for (const agentId of Array.from(entries.keys())) {
      if (!activeIds.has(agentId)) {
        removeAgentPills(agentId);
      }
    }

    prefillController.pruneRemoved(activeIds);

    for (const state of states) {
      syncAgentState(state);
    }

    if (declarative) {
      notifyPrefill();
    }
  };

  let removeDeclarativePillItem: (() => void) | undefined;
  if (declarative) {
    const { ComposerPill } = declarative;

    function NextPromptDeclarativePopover(props: ComposerPillPopoverProps) {
      if (!props.agentId) {
        return null;
      }
      return (
        <NextPromptPopoverBody
          client={client}
          agentId={props.agentId}
          workspaceId={props.workspaceId}
          theme={props.theme}
          layout={props.layout}
          close={props.close}
          getPrefillState={prefillController.get}
          resetPrefillState={resetPrefillFields}
        />
      );
    }

    function NextPromptPillItem({ agentId, workspaceId, openPopover }: ComposerPillItemProps) {
      const state = useAgentSuggestions(agentId ?? "");
      const version = useSyncExternalStore(
        subscribePrefill,
        getPrefillVersion,
        getPrefillVersion,
      );
      const toast = useToast();

      if (agentId && eligibleController.hasPending(agentId)) {
        scheduleFocusFlush();
      }

      if (!agentId || !state) {
        return null;
      }

      void version;

      if (state.status === "loading") {
        return (
          <ComposerPill
            icon="Sparkles"
            label="预测中..."
            title="正在预测下一步提示词"
            disabled
            onPress={() => undefined}
          />
        );
      }

      if (state.status !== "ready" || state.suggestions.length === 0) {
        return null;
      }

      const total = state.suggestions.length;
      const prefill = prefillController.get(agentId);
      const resolvedWorkspaceId = state.workspaceId || workspaceId;

      if (prefill && prefill.lastFilledPrompt !== null) {
        return (
          <>
            {total >= 2 ? (
              <ComposerPill
                icon="RefreshCw"
                label={`换一条 ${prefill.activeIndex + 1}/${total}`}
                title={`切换下一条建议（当前 ${prefill.activeIndex + 1}/${total}）`}
                onPress={() => {
                  const latestState = getAgentState(agentId);
                  if (
                    !latestState ||
                    latestState.status !== "ready" ||
                    latestState.suggestions.length < 2
                  ) {
                    return;
                  }
                  const cycleOutcome = prefillController.cycle(
                    agentId,
                    latestState.suggestions,
                  );
                  if (cycleOutcome !== "noop") {
                    notifyPrefill();
                  }
                  if (cycleOutcome === "cycled") {
                    const nextPrompt = prefillController.get(agentId)?.lastFilledPrompt;
                    const composer = client.composers({ agentId })[0];
                    if (composer && nextPrompt !== null && nextPrompt !== undefined) {
                      void focusComposerWithFallback({
                        composer,
                        focusOptions: {
                          selection: { start: nextPrompt.length, end: nextPrompt.length },
                        },
                        fallbackText: nextPrompt,
                        toast,
                      });
                    }
                  }
                }}
              />
            ) : (
              <ComposerPill
                icon="RefreshCw"
                label="重新预测"
                title="重新预测下一步提示词"
                onPress={async () => {
                  await client
                    .rpc(refreshNextPromptRpc, {
                      agentId,
                      workspaceId: resolvedWorkspaceId,
                    })
                    .catch(() => undefined);
                }}
              />
            )}
            <ComposerPill
              icon="X"
              label="清空"
              title="清空预填提示词并关闭本轮建议"
              onPress={async () => {
                prefillController.clearAndReset(agentId);
                notifyPrefill();
                await client
                  .rpc(dismissNextPromptRpc, { agentId })
                  .catch(() => undefined);
              }}
            />
            <ComposerPill
              icon="List"
              label="更多"
              title={`查看全部 ${total} 条下一步提示词`}
              onPress={() => openPopover(NextPromptDeclarativePopover)}
            />
          </>
        );
      }

      const primarySuggestion = state.suggestions[0];
      if (!primarySuggestion) {
        return null;
      }

      const extraCount = total - 1;
      const moreLabel = extraCount >= 1 ? `+${extraCount}` : "更多";
      const moreTitle =
        extraCount >= 1 ? `查看全部 ${total} 条下一步提示词` : "预览、重新预测或关闭";

      return (
        <>
          <ComposerPill
            icon="Sparkles"
            label={primarySuggestion.label}
            title={primarySuggestion.label}
            onPress={async () => {
              const applied = applyComposerPrompt(
                client,
                agentId,
                primarySuggestion.prompt,
                null,
              );
              if (!applied) {
                toast.error("当前会话输入框不可用。");
                return;
              }
              resetPrefillFields(agentId);
              void focusComposerWithFallback({
                composer: applied.composer,
                focusOptions: applied.focusOptions,
                fallbackText: primarySuggestion.prompt,
                toast,
              });
              await client
                .rpc(dismissNextPromptRpc, { agentId })
                .catch(() => undefined);
            }}
          />
          <ComposerPill
            icon="List"
            label={moreLabel}
            title={moreTitle}
            onPress={() => openPopover(NextPromptDeclarativePopover)}
          />
        </>
      );
    }

    removeDeclarativePillItem = declarative.addComposerPillItem({
      id: "next-prompt",
      title: "下一步建议",
      Component: NextPromptPillItem,
    });
  }

  const unsubscribe = subscribeStore(syncAll);
  const unsubscribeEligible = subscribeEligible(eligibleController.handleEligible);
  const unsubscribeEligibleInvalidation = subscribeEligibleInvalidation(
    eligibleController.clearPending,
  );
  syncAll();

  return () => {
    disposed = true;
    removeDeclarativePillItem?.();
    unsubscribe();
    unsubscribeEligible();
    unsubscribeEligibleInvalidation();
    eligibleController.dispose();
    stopObservingSettings?.();
    releaseSettingsEvents?.();
    for (const agentId of Array.from(entries.keys())) {
      removeAgentPills(agentId);
    }
    prefillController.dispose();
    prefillListeners.clear();
    workspaceIdCache.clear();
    pendingWorkspaceLookups.clear();
  };
}

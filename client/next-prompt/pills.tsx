import { settingsRpc } from "@getpaseo/plugin";
import type {
  PluginButton,
  PluginButtonContentProps,
  PluginButtonRegistration,
  PluginClientContext,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { type ComponentType, useMemo, useState } from "react";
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

export async function fillComposer(
  client: PluginClientContext,
  agentId: AgentId,
  prompt: string,
  expectedPrefill?: NullableString,
) {
  const composer = client.composers({ agentId })[0];
  if (!composer) {
    return false;
  }

  const canReplace = canReplaceComposerPrompt(composer.prompt, expectedPrefill ?? null);

  if (canReplace) {
    composer.setPrompt(prompt);
    await composer
      .focus({ selection: { start: prompt.length, end: prompt.length } })
      .catch(() => undefined);
  } else {
    composer.insertText(prompt);
    await composer.focus().catch(() => undefined);
  }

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
    await fillComposer(
      client,
      agentId,
      suggestion.prompt,
      currentPrefill?.lastFilledPrompt ?? null,
    );
    resetPrefillState(agentId);
    close();
    await client.rpc(dismissNextPromptRpc, { agentId }).catch(() => undefined);
  };

  const suggestions = state?.suggestions ?? [];
  const isLoading = state?.status === "loading" || refreshMutation.isPending;
  const displayError = actionError ?? state?.error ?? null;

  const styles = useMemo(
    () => ({
      container: {
        backgroundColor: theme.colors.surface0,
        padding: layout.compact ? 12 : 14,
        gap: 10,
        minWidth: layout.compact ? undefined : 320,
        maxWidth: layout.compact ? undefined : 420,
      },
      header: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      headerTitleRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        flex: 1,
      },
      headerTitle: {
        color: theme.colors.foreground,
        fontSize: 14,
        fontWeight: "600" as const,
      },
      countBadge: {
        backgroundColor: theme.colors.surface2,
        borderRadius: 999,
        paddingHorizontal: 8,
        paddingVertical: 2,
      },
      countBadgeText: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        fontWeight: "500" as const,
      },
      errorBox: {
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.statusDanger,
        borderWidth: 1,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
      },
      errorText: {
        color: theme.colors.statusDanger,
        fontSize: 12,
        lineHeight: 17,
      },
      stateBox: {
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 10,
        paddingVertical: 18,
        paddingHorizontal: 12,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 8,
      },
      stateText: {
        color: theme.colors.foregroundMuted,
        fontSize: 13,
      },
      list: {
        maxHeight: layout.compact ? 260 : 320,
      },
      listContent: {
        gap: 8,
      },
      cardBase: {
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 10,
        padding: layout.compact ? 10 : 12,
        gap: 6,
      },
      cardActive: {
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
        fontSize: 11,
        fontWeight: "600" as const,
      },
      cardLabel: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
        flex: 1,
      },
      activeTag: {
        backgroundColor: theme.colors.accent,
        borderRadius: 999,
        paddingHorizontal: 7,
        paddingVertical: 2,
      },
      activeTagText: {
        color: theme.colors.accentForeground,
        fontSize: 10,
        fontWeight: "600" as const,
      },
      cardPrompt: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 18,
      },
      footer: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        paddingTop: 10,
        gap: 8,
      },
      footerButtonBase: {
        flex: 1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        paddingVertical: 8,
        paddingHorizontal: 10,
      },
      footerButtonText: {
        color: theme.colors.foreground,
        fontSize: 12,
        fontWeight: "500" as const,
      },
      footerMutedText: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        fontWeight: "500" as const,
      },
    }),
    [theme, layout.compact],
  );

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <View style={styles.headerTitleRow}>
          <Icon name="Sparkles" size={15} color={theme.colors.accent} />
          <Text style={styles.headerTitle}>下一步提示词建议</Text>
        </View>
        {suggestions.length > 0 ? (
          <View style={styles.countBadge}>
            <Text style={styles.countBadgeText}>{suggestions.length} 条</Text>
          </View>
        ) : null}
      </View>

      {displayError ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{displayError}</Text>
        </View>
      ) : null}

      {isLoading ? (
        <View style={styles.stateBox}>
          <ActivityIndicator size="small" color={theme.colors.accent} />
          <Text style={styles.stateText}>正在预测下一步提示词...</Text>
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
                  {isCurrentPrefill ? (
                    <View style={styles.activeTag}>
                      <Text style={styles.activeTagText}>已预填</Text>
                    </View>
                  ) : null}
                  <Icon name="CornerDownLeft" size={14} color={theme.colors.foregroundMuted} />
                </View>
                <Text style={styles.cardPrompt}>{suggestion.prompt}</Text>
              </Pressable>
            );
          })}
        </ScrollView>
      )}

      <View style={styles.footer}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="重新预测下一步提示词"
          disabled={isLoading || dismissMutation.isPending}
          onPress={() => refreshMutation.mutate()}
          style={({ pressed }) => [
            styles.footerButtonBase,
            {
              backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
              opacity: isLoading || dismissMutation.isPending ? 0.55 : 1,
            },
          ]}
        >
          <Icon name="RefreshCw" size={14} color={theme.colors.foreground} />
          <Text style={styles.footerButtonText}>{isLoading ? "预测中..." : "重新预测"}</Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="关闭本轮提示词建议"
          disabled={dismissMutation.isPending}
          onPress={() => dismissMutation.mutate()}
          style={({ pressed }) => [
            styles.footerButtonBase,
            {
              backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
              opacity: dismissMutation.isPending ? 0.55 : 1,
            },
          ]}
        >
          <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
          <Text style={styles.footerMutedText}>关闭</Text>
        </Pressable>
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
  const entries = new Map<AgentId, AgentPillEntry>();
  const prefillController = createPrefillController(
    (agentId) => client.composers({ agentId })[0],
  );
  const eligibleController = createEligiblePredictionController(client);
  const workspaceIdCache = new Map<AgentId, WorkspaceId>();
  const pendingWorkspaceLookups = new Map<AgentId, Promise<NullableString>>();
  const settingsContract = settingsRpc(SETTINGS_ID);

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
      }
    } catch {
      // Keep current/default setting if read fails transiently.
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
        prefillController.resetFieldsOnly,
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
  };

  const unsubscribe = subscribeStore(syncAll);
  const unsubscribeEligible = subscribeEligible(eligibleController.handleEligible);
  const unsubscribeEligibleInvalidation = subscribeEligibleInvalidation(
    eligibleController.clearPending,
  );
  syncAll();

  return () => {
    disposed = true;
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
    workspaceIdCache.clear();
    pendingWorkspaceLookups.clear();
  };
}

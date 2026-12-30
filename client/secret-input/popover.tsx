import { PasswordLibrary } from "./password-library";
import { Badge, Button, Card, Notice, SectionHeader, SegmentedControl, row } from "../ui/primitives";
import { fieldFrame, font, popoverSize, space } from "../ui/tokens";
import { useMemo, useState } from "react";
import {
  type PluginAgentPanelProps,
  type PluginButtonContentProps,
  type PluginButtonRegistration,
  type PluginClientContext,
  useComposers,
  usePaseo,
  useSettings,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import {
  formatSecretPromptReference,
  formatSecretRemainingTtl,
  MAX_SECRET_FIELDS,
  SECRET_TTL_OPTIONS,
  secretInputSettings,
  type SecretAgentSummary,
  type SecretKind,
  type SecretMetadata,
  watchActiveSecretsSub,
} from "../../shared/secret-input";
import {
  buildSecretCreatePayload,
  createInitialDraft,
  formatInsertSnippet,
  type SecretDraftState,
} from "./form";
import { useAgentSecrets } from "./store";

type Theme = PluginButtonContentProps["theme"];
type Layout = PluginButtonContentProps["layout"];
type ActiveView = "create" | "list" | "vault";

const KIND_OPTIONS: readonly { kind: SecretKind; label: string; icon: string }[] = [
  { kind: "credentials", label: "账号密码", icon: "UserLock" },
  { kind: "token", label: "密钥 / Token", icon: "KeyRound" },
  { kind: "fields", label: "自定义字段", icon: "ListChecks" },
];

function kindLabel(kind: SecretKind): string {
  if (kind === "credentials") return "账号密码";
  if (kind === "token") return "密钥";
  return "自定义";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface PillEntry {
  workspaceId: string;
  registration: PluginButtonRegistration;
}

const DEFAULT_PILL_APPEARANCE = {
  icon: "KeyRound",
  label: "加密输入",
  title: "临时加密输入",
} as const;

function pillAppearanceFor(summary?: SecretAgentSummary) {
  if (summary?.hasPending) {
    return {
      icon: "AlertTriangle",
      label: "凭据待确认",
      title: "查看并确认本次凭据使用请求",
    };
  }
  if (summary && summary.count > 0) {
    return {
      icon: "ShieldCheck",
      label: `加密输入 (${summary.count})`,
      title: `临时加密输入（当前会话已暂存 ${summary.count} 条）`,
    };
  }
  return DEFAULT_PILL_APPEARANCE;
}

export function registerSecretInputPills(client: PluginClientContext): () => void {
  const pills = new Map<string, PillEntry>();
  const summaries = new Map<string, SecretAgentSummary>();
  let stopped = false;
  let detachListener: (() => void) | undefined;
  let releaseSubscription: (() => Promise<void>) | undefined;
  const lifetime = new AbortController();

  const removePill = (agentId: string) => {
    const existing = pills.get(agentId);
    if (!existing) return;
    existing.registration.remove();
    pills.delete(agentId);
  };

  const ensurePill = (agent: { id: string; workspaceId?: string | null }) => {
    if (stopped || !agent.workspaceId) {
      removePill(agent.id);
      return;
    }
    const existing = pills.get(agent.id);
    if (existing?.workspaceId === agent.workspaceId) return;
    removePill(agent.id);

    const registration = client.addComposerPill({
      id: "secret-input",
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      button: {
        ...pillAppearanceFor(summaries.get(agent.id)),
        behavior: {
          kind: "popover",
          Content: SecretInputPopover,
        },
      },
    });

    pills.set(agent.id, {
      workspaceId: agent.workspaceId,
      registration,
    });
  };

  const activeWatch = client.subscribe(watchActiveSecretsSub, {}, (snapshot) => {
    if (stopped) return;
    const affected = new Set<string>(summaries.keys());
    summaries.clear();
    for (const entry of snapshot.agents) {
      if (entry.count > 0 || entry.hasPending) {
        summaries.set(entry.agentId, entry);
        affected.add(entry.agentId);
      }
    }
    for (const agentId of affected) {
      const pill = pills.get(agentId);
      if (pill) {
        pill.registration.update(pillAppearanceFor(summaries.get(agentId)));
      }
    }
  });

  void client.paseo.agents
    .list({ subscribe: {}, signal: lifetime.signal })
    .then(({ subscription }) => {
      if (stopped) {
        void subscription.release();
        return;
      }
      releaseSubscription = () => subscription.release();
      detachListener = subscription.subscribe({
        snapshot: ({ entries }) => {
          const active = new Map<string, string>();
          for (const { agent } of entries) {
            if (agent.workspaceId) active.set(agent.id, agent.workspaceId);
          }
          for (const [agentId, entry] of pills) {
            if (active.get(agentId) !== entry.workspaceId) removePill(agentId);
          }
          for (const { agent } of entries) ensurePill(agent);
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "remove") removePill(update.agentId);
          else ensurePill(update.agent);
        },
      });
    })
    .catch((error) => {
      if (!stopped) console.error("Secret input pill observation failed", error);
    });

  return () => {
    stopped = true;
    lifetime.abort();
    detachListener?.();
    detachListener = undefined;
    const release = releaseSubscription;
    releaseSubscription = undefined;
    if (release) void release();
    void activeWatch.release().catch(() => undefined);
    summaries.clear();
    for (const agentId of [...pills.keys()]) {
      removePill(agentId);
    }
  };
}

function SecretInputPopover(props: PluginButtonContentProps) {
  const agentId = props.context === "agent" ? props.agentId : null;
  if (!agentId) {
    return (
      <View style={{ padding: 14 }}>
        <Text style={{ color: props.theme.colors.foregroundMuted, fontSize: 13 }}>
          请在具体会话中使用临时加密输入。
        </Text>
      </View>
    );
  }
  return (
    <SecretInputBody
      key={`${props.host.id}:${agentId}`}
      hostId={props.host.id}
      agentId={agentId}
      theme={props.theme}
      layout={props.layout}
      mode="popover"
      onClose={props.close}
    />
  );
}

export function SecretInputAgentPanel({ host, params, theme, layout }: PluginAgentPanelProps) {
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <SecretInputBody
        key={`${host.id}:${params.agentId}`}
        hostId={host.id}
        agentId={params.agentId}
        theme={theme}
        layout={layout}
        mode="panel"
      />
    </View>
  );
}

function SecretInputBody({
  hostId,
  agentId,
  theme,
  layout,
  mode,
  onClose,
}: {
  hostId: string;
  agentId: string;
  theme: Theme;
  layout: Layout;
  mode: "popover" | "panel";
  onClose?: () => void;
}) {
  const selector = useMemo(() => ({ agentId }), [agentId]);
  const [composer] = useComposers(selector);
  const paseo = usePaseo();
  const settings = useSettings(secretInputSettings);
  const store = useAgentSecrets(agentId, hostId);
  const toast = useToast();

  const [activeView, setActiveView] = useState<ActiveView>("create");
  const [draft, setDraft] = useState<SecretDraftState>(() => createInitialDraft("credentials"));
  const [showPassword, setShowPassword] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [showOptionalCreds, setShowOptionalCreds] = useState(false);
  const [nextFieldSeq, setNextFieldSeq] = useState(2);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [reloadingSession, setReloadingSession] = useState(false);

  const settingsReady = settings.status === "ready";
  const settingsEnabled = settingsReady ? settings.values.enabled : false;
  const toolsReady = store.toolsReady;
  const canCreateSecret = store.status === "ready" && toolsReady;

  const isPopover = mode === "popover";

  const styles = useMemo(
    () => ({
      root: isPopover
        ? {
            flex: 1,
            minHeight: 0,
            ...popoverSize(layout.compact),
            maxHeight: layout.compact ? undefined : 430,
            backgroundColor: theme.colors.surface0,
          }
        : {
            flex: 1,
            minHeight: 0,
            width: "100%" as const,
            maxWidth: 640,
            alignSelf: "center" as const,
            backgroundColor: theme.colors.surface0,
          },
      header: {
        paddingHorizontal: isPopover || layout.compact ? space.lg : space.xl,
        paddingTop: isPopover ? 12 : 18,
        paddingBottom: 10,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        gap: 8,
      },
      scroll: {
        flex: 1,
      },
      scrollContent: {
        paddingHorizontal: isPopover || layout.compact ? space.lg : space.xl,
        paddingVertical: 12,
        gap: 10,
      },
      fieldGroup: {
        gap: 4,
      },
      fieldLabelRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
      },
      fieldLabel: {
        color: theme.colors.foreground,
        fontSize: 12,
        fontWeight: "500" as const,
      },
      inputWrap: {
        ...fieldFrame(theme), flexDirection: "row" as const, alignItems: "center" as const, gap: space.sm,
      },
      input: {
        flex: 1,
        minHeight: 20,
        padding: 0,
        color: theme.colors.foreground,
        fontSize: font.body,
      },
      multilineInput: {
        flex: 1,
        minHeight: 72,
        maxHeight: 140,
        padding: 0,
        color: theme.colors.foreground,
        fontSize: font.body,
        textAlignVertical: "top" as const,
      },
      iconBtn: {
        padding: 3,
      },
      customRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      customKeyInputWrap: {
        width: 112,
        paddingHorizontal: 8,
        paddingVertical: 7,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      ttlRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 6,
      },
      ttlChip: {
        paddingHorizontal: 9,
        paddingVertical: 5,
        borderRadius: 7,
        borderWidth: 1,
      },
      toggleCard: {
        gap: 8,
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      toggleRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      toggleMeta: {
        flex: 1,
        gap: 2,
      },
      toggleTitle: {
        color: theme.colors.foreground,
        fontSize: 12,
        fontWeight: "500" as const,
      },
      toggleHint: {
        color: theme.colors.foregroundMuted,
        fontSize: font.small,
        lineHeight: 15,
      },
      checkbox: {
        width: 18,
        height: 18,
        borderRadius: 5,
        borderWidth: 1,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      warningBox: {
        flexDirection: "row" as const,
        alignItems: "flex-start" as const,
        gap: 6,
        padding: 8,
        borderRadius: 7,
        borderWidth: 1,
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface0,
      },
      warningText: {
        flex: 1,
        color: theme.colors.statusWarning,
        fontSize: font.small,
        lineHeight: 16,
      },
      errorBox: {
        padding: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
        backgroundColor: theme.colors.surface1,
      },
      errorText: {
        color: theme.colors.statusDanger,
        fontSize: 12,
        lineHeight: 17,
      },
      linkRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        alignSelf: "flex-start" as const,
        paddingVertical: 2,
      },
      linkText: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
      },
      footer: {
        paddingHorizontal: isPopover || layout.compact ? space.lg : space.xl,
        paddingVertical: 10,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      secretCardTop: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      secretTitle: {
        flex: 1,
        color: theme.colors.foreground,
        fontSize: font.body,
        fontWeight: "600" as const,
      },
      emptyBox: {
        paddingVertical: 20,
        paddingHorizontal: 12,
        alignItems: "center" as const,
        gap: 6,
      },
      mutedText: {
        color: theme.colors.foregroundMuted,
        fontSize: font.small,
        lineHeight: 16,
        textAlign: "left" as const,
      },
      centered: {
        textAlign: "center" as const,
      },
    }),
    [theme, layout.compact, isPopover],
  );

  function insertIntoComposer(snippet: string): boolean {
    if (!composer) {
      toast.error("当前会话输入框不可用。");
      return false;
    }
    composer.insertText(formatInsertSnippet(composer.prompt, snippet));
    void composer.focus().catch(() => undefined);
    return true;
  }

  async function reloadSessionForTools(): Promise<"done" | "busy" | "failed"> {
    setReloadingSession(true);
    try {
      const handle = paseo.agents.ref(agentId);
      const agent = (await handle.refresh())?.agent;
      if (!agent) return "failed";
      if (
        agent.status === "running" ||
        agent.status === "initializing" ||
        agent.activeTurn ||
        agent.pendingPermissions?.length
      ) {
        return "busy";
      }
      const reloaded = await handle.reload();
      if (!reloaded) return "failed";
      await store.reload();
      return "done";
    } catch {
      return "failed";
    } finally {
      setReloadingSession(false);
    }
  }

  async function handleToggleSecretInput(nextEnabled: boolean, autoReload = false) {
    if (settings.status !== "ready" || savingSettings) return;
    setFormError(null);
    setSavingSettings(true);
    try {
      const ok = await settings.save({ enabled: nextEnabled }, settings.revision);
      if (!ok) {
        toast.error("设置已被其他窗口更新，请重试。");
        return;
      }
      if (!nextEnabled) {
        toast.show("已关闭临时加密输入默认注入（对新会话或重载后的会话生效）", { variant: "info" });
        return;
      }
      if (autoReload && !toolsReady) {
        const outcome = await reloadSessionForTools();
        if (outcome === "done") {
          toast.show("已开启临时加密输入并重新加载当前会话", { variant: "success" });
        } else if (outcome === "busy") {
          toast.show("已开启临时加密输入；当前会话运行中，请待本轮结束后点击「重新加载当前会话」或新建会话", { variant: "info" });
        } else {
          toast.show("已开启临时加密输入；请重新加载当前会话或新建会话以加载凭据工具", { variant: "info" });
        }
      } else {
        toast.show("已开启临时加密输入（新会话将自动加载凭据工具）", { variant: "success" });
      }
    } catch (error) {
      toast.error(`更新设置失败：${errorMessage(error)}`);
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleReloadSession() {
    if (reloadingSession) return;
    const outcome = await reloadSessionForTools();
    if (outcome === "done") {
      toast.show("当前会话已重新加载", { variant: "success" });
    } else if (outcome === "busy") {
      toast.show("当前会话正在运行，请待本轮结束后再重试", { variant: "info" });
    } else {
      toast.error("无法重新加载当前会话，请新建会话后使用临时加密输入。");
    }
  }

  async function handleCreate() {
    setFormError(null);
    if (!canCreateSecret) {
      setFormError(
        settingsEnabled
          ? "当前会话尚未加载加密凭据工具，请先点击「重新加载当前会话」或新建会话。"
          : "临时加密输入当前处于关闭状态，请先开启并加载到当前会话后再暂存凭据。",
      );
      return;
    }
    const built = buildSecretCreatePayload(agentId, draft);
    if (!built.ok) {
      setFormError(built.error);
      return;
    }
    try {
      const result = await store.create(built.input);
      setDraft(createInitialDraft(draft.kind));
      setShowPassword(false);
      setShowToken(false);
      setShowOptionalCreds(false);
      const inserted = insertIntoComposer(result.promptSnippet);
      toast.show(
        inserted
          ? `已加密暂存「${result.secret.label}」并插入安全占位符`
          : `已加密暂存「${result.secret.label}」`,
        { variant: "success" },
      );
      if (inserted && onClose) {
        onClose();
      }
    } catch {
      setFormError("无法暂存凭据，请检查会话连接后重试。");
    }
  }

  async function handleRevoke(secret: SecretMetadata) {
    try {
      await store.revoke(secret.id);
      toast.show(`已销毁「${secret.label}」`, { variant: "info" });
    } catch (error) {
      toast.error(`销毁失败：${errorMessage(error)}`);
    }
  }

  async function handleRevokeAll() {
    if (!confirmClearAll) {
      setConfirmClearAll(true);
      return;
    }
    try {
      const count = await store.revokeAll();
      setConfirmClearAll(false);
      toast.show(`已销毁本会话全部 ${count} 条加密凭据`, { variant: "info" });
      setActiveView("create");
    } catch (error) {
      toast.error(`清空失败：${errorMessage(error)}`);
    }
  }

  function addCustomFieldRow() {
    if (draft.customFields.length >= MAX_SECRET_FIELDS) return;
    const seq = nextFieldSeq;
    setNextFieldSeq(seq + 1);
    setDraft((prev) => ({
      ...prev,
      customFields: [
        ...prev.customFields,
        { key: `field-${seq}`, name: `KEY_${seq}`, value: "", revealed: false },
      ],
    }));
  }

  function updateCustomFieldRow(
    key: string,
    patch: Partial<{ name: string; value: string; revealed: boolean }>,
  ) {
    setDraft((prev) => ({
      ...prev,
      customFields: prev.customFields.map((row) =>
        row.key === key ? { ...row, ...patch } : row,
      ),
    }));
  }

  function removeCustomFieldRow(key: string) {
    setDraft((prev) => ({
      ...prev,
      customFields:
        prev.customFields.length <= 1
          ? prev.customFields
          : prev.customFields.filter((row) => row.key !== key),
    }));
  }

  const effectiveOneTime = draft.allowPlaintextRead ? true : draft.oneTime;
  const activeCount = store.secrets.length;
  const pending = store.pending;

  async function decide(approve: boolean) {
    if (!pending || store.deciding) return;
    try {
      if (!await store.decide(pending.id, approve)) toast.error("请求已失效。");
    } catch {
      toast.error("无法确认请求，请检查连接。");
    }
  }

  if (pending) {
    const heading = { exec: "执行命令", write: "写入持久文件", materialize: "生成临时文件" }[pending.action];
    const caution = {
      exec: "命令可访问凭据、写入文件或联网。输出会尝试脱敏，仍可能包含敏感内容。请核对命令及全部参数。",
      write: "文件会包含明文。撤销凭据或关闭会话后，该文件仍会保留。请核对目标路径和覆盖选项。",
      materialize: "工具将获得明文文件路径。临时文件到期后由插件清理，其他程序可能在此之前读取或复制它。",
    }[pending.action];
    return (
      <View style={styles.root} key={pending.id}>
        <View style={styles.header}>
          <SectionHeader theme={theme} title={`确认使用凭据 · ${heading}`} />
        </View>
        <ScrollView keyboardShouldPersistTaps="handled" style={styles.scroll} contentContainerStyle={styles.scrollContent}>
          <Notice theme={theme} message={caution} tone="warning" />
          <Text style={styles.fieldLabel}>以下内容由会话工具提供，凭据保留为占位符。</Text>
          <Text selectable style={{ fontSize: 12, color: theme.colors.foreground }}>{pending.preview}</Text>
          <Text style={[styles.mutedText, styles.centered]}>本次确认仅生效一次。请求超过两分钟自动拒绝。</Text>
          <Button theme={theme} label="仅允许这一次" variant="primary" accessibilityLabel="确认本次使用凭据"
            disabled={store.deciding} onPress={() => void decide(true)} />
        </ScrollView>
        <View style={styles.footer}>
          <Button theme={theme} label="拒绝" accessibilityLabel="拒绝本次使用凭据"
            disabled={store.deciding} onPress={() => void decide(false)} />
        </View>
      </View>
    );
  }

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <SectionHeader theme={theme} title={activeView === "vault" ? "Vaultwarden" : "临时加密输入"}>
          {activeView !== "vault" && <Badge theme={theme} label="会话内加密暂存" icon="Lock" />}
        </SectionHeader>
        <SegmentedControl<ActiveView> theme={theme} value={activeView}
          options={[["create", "新增凭据"], ["list", `已暂存 (${activeCount})`], ["vault", "密码库"]]}
          onChange={view => {
            setActiveView(view);
            setConfirmClearAll(false);
          }} />
      </View>

      {activeView === "vault" ? <PasswordLibrary key={hostId + ":" + agentId} theme={theme} /> : activeView === "create" ? (
        <>
          <ScrollView keyboardShouldPersistTaps="handled" style={styles.scroll} contentContainerStyle={styles.scrollContent}>
            {settingsReady && !settingsEnabled && !toolsReady ? (
              <Notice
                theme={theme}
                tone="warning"
                message="临时加密输入默认关闭，以避免向普通会话注入额外工具与提示词。开启并重载当前会话（或新建会话）后即可安全暂存凭据。"
              >
                <Button
                  theme={theme}
                  size="sm"
                  variant="primary"
                  label={savingSettings || reloadingSession ? "正在开启…" : "开启并加载到当前会话"}
                  disabled={savingSettings || reloadingSession}
                  onPress={() => void handleToggleSecretInput(true, true)}
                />
              </Notice>
            ) : settingsReady && settingsEnabled && store.status === "ready" && !toolsReady ? (
              <Notice
                theme={theme}
                tone="warning"
                message="已开启临时加密输入，但当前会话尚未加载凭据工具（在开启前创建，或属于后台/子代理会话）。"
              >
                <Button
                  theme={theme}
                  size="sm"
                  variant="primary"
                  label={reloadingSession ? "正在重新加载…" : "重新加载当前会话"}
                  disabled={reloadingSession}
                  onPress={() => void handleReloadSession()}
                />
              </Notice>
            ) : null}
            {settingsReady && (settingsEnabled || toolsReady) ? (
              <View style={styles.toggleCard}>
                <Pressable
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: settingsEnabled, disabled: savingSettings }}
                  disabled={savingSettings}
                  onPress={() => void handleToggleSecretInput(!settingsEnabled, false)}
                  style={styles.toggleRow}
                >
                  <View style={styles.toggleMeta}>
                    <Text style={styles.toggleTitle}>新会话默认启用临时加密输入工具</Text>
                    <Text style={styles.toggleHint}>
                      关闭后新会话不再自动注入 5 个凭据工具与提示词，仅在已暂存凭据或重新开启时加载。
                    </Text>
                  </View>
                  <View
                    style={[
                      styles.checkbox,
                      {
                        borderColor: settingsEnabled ? theme.colors.accent : theme.colors.border,
                        backgroundColor: settingsEnabled ? theme.colors.accent : "transparent",
                      },
                    ]}
                  >
                    {settingsEnabled ? (
                      <Icon name="Check" size={12} color={theme.colors.accentForeground} />
                    ) : null}
                  </View>
                </Pressable>
              </View>
            ) : null}
            <Text style={styles.mutedText}>
              名称和字段名会出现在聊天中。执行命令或写入文件前，请在此核对并确认操作。
            </Text>
            <View style={row}>
              {KIND_OPTIONS.map(option => <Button key={option.kind} theme={theme} size="sm"
                label={option.label} icon={option.icon} selected={draft.kind === option.kind}
                accessibilityLabel={`切换为${option.label}`} onPress={() => {
                  setFormError(null);
                  setShowPassword(false);
                  setShowToken(false);
                  setDraft(prev => ({ ...prev, kind: option.kind, allowPlaintextRead: false }));
                }} />)}
            </View>

            <View style={styles.fieldGroup}>
              <Text style={styles.fieldLabel}>名称 / 用途（非敏感标签）</Text>
              <View style={styles.inputWrap}>
                <TextInput
                  accessibilityLabel="凭据名称"
                  placeholder="名称会出现在聊天中，留空使用默认名称"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  maxLength={80}
                  value={draft.label}
                  onChangeText={(label) => {
                    setFormError(null);
                    setDraft((prev) => ({ ...prev, label }));
                  }}
                  style={styles.input}
                />
              </View>
            </View>

            {draft.kind === "credentials" ? (
              <>
                <View style={styles.fieldGroup}>
                  <Text style={styles.fieldLabel}>账号 (username)</Text>
                  <View style={styles.inputWrap}>
                    <TextInput
                      accessibilityLabel="账号"
                      placeholder="用户名或邮箱"
                      placeholderTextColor={theme.colors.foregroundMuted}
                      autoCapitalize="none"
                      autoCorrect={false}
                      value={draft.username}
                      onChangeText={(username) => {
                        setFormError(null);
                        setDraft((prev) => ({ ...prev, username }));
                      }}
                      style={styles.input}
                    />
                  </View>
                </View>

                <View style={styles.fieldGroup}>
                  <Text style={styles.fieldLabel}>密码 (password)</Text>
                  <View style={styles.inputWrap}>
                    <TextInput
                      accessibilityLabel="密码"
                      placeholder="输入或粘贴密码（默认掩码）"
                      placeholderTextColor={theme.colors.foregroundMuted}
                      autoCapitalize="none"
                      autoCorrect={false}
                      secureTextEntry={!showPassword}
                      value={draft.password}
                      onChangeText={(password) => {
                        setFormError(null);
                        setDraft((prev) => ({ ...prev, password }));
                      }}
                      style={styles.input}
                    />
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={showPassword ? "隐藏密码" : "显示密码"}
                      onPress={() => setShowPassword((value) => !value)}
                      style={styles.iconBtn}
                    >
                      <Icon
                        name={showPassword ? "EyeOff" : "Eye"}
                        size={15}
                        color={theme.colors.foregroundMuted}
                      />
                    </Pressable>
                  </View>
                </View>

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={showOptionalCreds ? "收起网址与备注" : "展开网址与备注"}
                  onPress={() => setShowOptionalCreds((value) => !value)}
                  style={styles.linkRow}
                >
                  <Icon
                    name={showOptionalCreds ? "ChevronDown" : "ChevronRight"}
                    size={13}
                    color={theme.colors.foregroundMuted}
                  />
                  <Text style={styles.linkText}>网址 (url) 与备注 (notes)（可选）</Text>
                </Pressable>

                {showOptionalCreds ? (
                  <>
                    <View style={styles.fieldGroup}>
                      <Text style={styles.fieldLabel}>网址 (url)</Text>
                      <View style={styles.inputWrap}>
                        <TextInput
                          accessibilityLabel="网址"
                          placeholder="https://example.com"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          autoCapitalize="none"
                          autoCorrect={false}
                          value={draft.url}
                          onChangeText={(url) => setDraft((prev) => ({ ...prev, url }))}
                          style={styles.input}
                        />
                      </View>
                    </View>
                    <View style={styles.fieldGroup}>
                      <Text style={styles.fieldLabel}>备注 (notes)</Text>
                      <View style={styles.inputWrap}>
                        <TextInput
                          accessibilityLabel="备注"
                          placeholder="例如：所属组织、安全问题或二次验证说明"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          value={draft.notes}
                          onChangeText={(notes) => setDraft((prev) => ({ ...prev, notes }))}
                          style={styles.input}
                        />
                      </View>
                    </View>
                  </>
                ) : null}
              </>
            ) : draft.kind === "token" ? (
              <View style={styles.fieldGroup}>
                <View style={styles.fieldLabelRow}>
                  <Text style={styles.fieldLabel}>密钥 / Token 内容 (value)</Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={showToken ? "隐藏密钥内容" : "显示密钥内容"}
                    onPress={() => setShowToken((value) => !value)}
                    style={styles.linkRow}
                  >
                    <Icon
                      name={showToken ? "EyeOff" : "Eye"}
                      size={13}
                      color={theme.colors.foregroundMuted}
                    />
                    <Text style={styles.linkText}>{showToken ? "掩码隐藏" : "明文预览"}</Text>
                  </Pressable>
                </View>
                <View style={styles.inputWrap}>
                  <TextInput
                    accessibilityLabel="密钥内容"
                    placeholder="粘贴 API Key、Token、密码或证书片段…"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    multiline={showToken}
                    secureTextEntry={!showToken}
                    value={draft.tokenValue}
                    onChangeText={(tokenValue) => {
                      setFormError(null);
                      setDraft((prev) => ({ ...prev, tokenValue }));
                    }}
                    style={showToken ? styles.multilineInput : styles.input}
                  />
                </View>
              </View>
            ) : (
              <View style={styles.fieldGroup}>
                <View style={styles.fieldLabelRow}>
                  <Text style={styles.fieldLabel}>加密字段列表</Text>
                  {draft.customFields.length < MAX_SECRET_FIELDS ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="添加加密字段"
                      onPress={addCustomFieldRow}
                      style={styles.linkRow}
                    >
                      <Icon name="Plus" size={13} color={theme.colors.accent} />
                      <Text style={{ color: theme.colors.accent, fontSize: 12 }}>添加字段</Text>
                    </Pressable>
                  ) : null}
                </View>
                {draft.customFields.map((row) => (
                  <View key={row.key} style={styles.customRow}>
                    <View style={styles.customKeyInputWrap}>
                      <TextInput
                        accessibilityLabel="字段名"
                        placeholder="字段名"
                        placeholderTextColor={theme.colors.foregroundMuted}
                        autoCapitalize="none"
                        autoCorrect={false}
                        value={row.name}
                        onChangeText={(name) => {
                          setFormError(null);
                          updateCustomFieldRow(row.key, { name });
                        }}
                        style={styles.input}
                      />
                    </View>
                    <View style={[styles.inputWrap, { flex: 1 }]}>
                      <TextInput
                        accessibilityLabel={`字段 ${row.name || "未命名"} 密文`}
                        placeholder="密文内容"
                        placeholderTextColor={theme.colors.foregroundMuted}
                        autoCapitalize="none"
                        autoCorrect={false}
                        secureTextEntry={!row.revealed}
                        value={row.value}
                        onChangeText={(value) => {
                          setFormError(null);
                          updateCustomFieldRow(row.key, { value });
                        }}
                        style={styles.input}
                      />
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={row.revealed ? "隐藏密文" : "显示密文"}
                        onPress={() => updateCustomFieldRow(row.key, { revealed: !row.revealed })}
                        style={styles.iconBtn}
                      >
                        <Icon
                          name={row.revealed ? "EyeOff" : "Eye"}
                          size={14}
                          color={theme.colors.foregroundMuted}
                        />
                      </Pressable>
                    </View>
                    {draft.customFields.length > 1 ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="删除该字段"
                        onPress={() => removeCustomFieldRow(row.key)}
                        style={styles.iconBtn}
                      >
                        <Icon name="Trash2" size={14} color={theme.colors.foregroundMuted} />
                      </Pressable>
                    ) : null}
                  </View>
                ))}
              </View>
            )}

            <View style={styles.fieldGroup}>
              <Text style={styles.fieldLabel}>过期自动销毁</Text>
              <View style={styles.ttlRow}>
                {SECRET_TTL_OPTIONS.map((option) => {
                  const selected = draft.ttlSeconds === option.seconds;
                  return (
                    <Pressable
                      key={option.label}
                      accessibilityRole="button"
                      accessibilityLabel={`有效期设为${option.label}`}
                      onPress={() => setDraft((prev) => ({ ...prev, ttlSeconds: option.seconds }))}
                      style={[
                        styles.ttlChip,
                        {
                          borderColor: selected ? theme.colors.accent : theme.colors.border,
                          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
                          fontSize: font.small,
                          fontWeight: selected ? "600" : "500",
                        }}
                      >
                        {option.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View style={styles.toggleCard}>
              <Pressable
                accessibilityRole="checkbox"
                accessibilityState={{ checked: effectiveOneTime, disabled: draft.allowPlaintextRead }}
                disabled={draft.allowPlaintextRead}
                onPress={() => setDraft((prev) => ({ ...prev, oneTime: !prev.oneTime }))}
                style={[styles.toggleRow, { opacity: draft.allowPlaintextRead ? 0.7 : 1 }]}
              >
                <View style={styles.toggleMeta}>
                  <Text style={styles.toggleTitle}>单次阅后即焚</Text>
                  <Text style={styles.toggleHint}>
                    使用一次后删除凭据。已写入的文件不会随之删除。
                  </Text>
                </View>
                <View
                  style={[
                    styles.checkbox,
                    {
                      borderColor: effectiveOneTime ? theme.colors.accent : theme.colors.border,
                      backgroundColor: effectiveOneTime ? theme.colors.accent : "transparent",
                    },
                  ]}
                >
                  {effectiveOneTime ? (
                    <Icon name="Check" size={12} color={theme.colors.accentForeground} />
                  ) : null}
                </View>
              </Pressable>

              <Pressable
                accessibilityRole="checkbox"
                accessibilityState={{ checked: draft.allowPlaintextRead }}
                onPress={() =>
                  setDraft((prev) => ({
                    ...prev,
                    allowPlaintextRead: !prev.allowPlaintextRead,
                  }))
                }
                style={styles.toggleRow}
              >
                <View style={styles.toggleMeta}>
                  <Text style={styles.toggleTitle}>允许 Agent 一次性明文读取（默认关闭）</Text>
                  <Text style={styles.toggleHint}>
                    仅当需要调外部 MCP（如 Bitwarden MCP）或浏览器填表时开启。
                  </Text>
                </View>
                <View
                  style={[
                    styles.checkbox,
                    {
                      borderColor: draft.allowPlaintextRead
                        ? theme.colors.statusWarning
                        : theme.colors.border,
                      backgroundColor: draft.allowPlaintextRead
                        ? theme.colors.statusWarning
                        : "transparent",
                    },
                  ]}
                >
                  {draft.allowPlaintextRead ? (
                    <Icon name="Check" size={12} color={theme.colors.accentForeground} />
                  ) : null}
                </View>
              </Pressable>

              {draft.allowPlaintextRead ? (
                <View style={styles.warningBox}>
                  <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
                  <Text style={styles.warningText}>
                    开启后允许直接读取一次，明文可能保留在对话或工具记录里。仅在确有需要时开启。
                  </Text>
                </View>
              ) : null}
            </View>

            {formError && <Notice theme={theme} tone="danger" message={formError} />}
          </ScrollView>
          <View style={styles.footer}>
            <Button theme={theme} label={store.creating ? "正在加密暂存…" : !canCreateSecret && store.status === "ready" ? "请先开启并加载凭据工具" : "加密暂存并插入占位符"}
              icon="Lock" variant="primary" disabled={store.creating || !canCreateSecret} onPress={() => void handleCreate()} />
          </View>
        </>
      ) : (
        <>
          <ScrollView keyboardShouldPersistTaps="handled" style={styles.scroll} contentContainerStyle={styles.scrollContent}>
            {store.status === "loading" ? (
              <View style={styles.emptyBox}>
                <Text style={[styles.mutedText, styles.centered]}>正在读取本会话已暂存的加密凭据…</Text>
              </View>
            ) : store.status === "error" ? (
              <View style={styles.errorBox}>
                <Text style={styles.errorText}>读取失败：{store.error}</Text>
              </View>
            ) : store.secrets.length === 0 ? (
              <View style={styles.emptyBox}>
                <Icon name="ShieldCheck" size={20} color={theme.colors.foregroundMuted} />
                <Text style={[styles.mutedText, styles.centered]}>当前会话没有暂存的加密凭据。</Text>
                <Text style={[styles.mutedText, styles.centered]}>
                  在「新增凭据」中输入内容。名称和字段名会随占位符进入聊天。
                </Text>
              </View>
            ) : (
              store.secrets.map((secret) => (
                <Card key={secret.id} theme={theme} compact>
                  <View style={styles.secretCardTop}>
                    <Text numberOfLines={2} style={styles.secretTitle}>{secret.label}</Text>
                    <Badge theme={theme} label={kindLabel(secret.kind)} />
                  </View>
                  <Text style={styles.mutedText}>字段 · {secret.fieldNames.join("、")}</Text>
                  <View style={row}>
                    <Badge theme={theme} tone={secret.allowPlaintextRead ? "warning" : "success"}
                      label={secret.allowPlaintextRead ? "可单次明文读取" : "禁用直接读取"} />
                    {secret.oneTime && <Badge theme={theme} label="单次即焚" />}
                    <Badge theme={theme} label={formatSecretRemainingTtl(secret.expiresAt)} />
                    {secret.useCount > 0 && <Badge theme={theme} label={`已用 ${secret.useCount} 次`} />}
                  </View>
                  <View style={row}>
                    <Button theme={theme} label="插入引用" icon="CornerDownLeft" size="sm"
                      accessibilityLabel={`插入 ${secret.label} 的占位符引用`}
                      onPress={() => {
                        const inserted = insertIntoComposer(formatSecretPromptReference(secret));
                        if (inserted) {
                          toast.show(`已插入「${secret.label}」占位符`, { variant: "success" });
                          onClose?.();
                        }
                      }} />
                    <Button theme={theme} label="销毁" variant="danger" icon="Trash2" size="sm"
                      accessibilityLabel={`销毁 ${secret.label}`} disabled={store.revoking}
                      onPress={() => void handleRevoke(secret)} />
                  </View>
                </Card>
              ))
            )}
          </ScrollView>

          {store.secrets.length > 0 ? (
            <View style={styles.footer}>
              <Button theme={theme} variant="danger" icon="Trash2" disabled={store.revoking}
                accessibilityLabel={confirmClearAll ? "确认全部销毁" : "全部销毁本会话加密凭据"}
                label={confirmClearAll ? "确认全部销毁" : `全部销毁 (${store.secrets.length})`}
                onPress={() => void handleRevokeAll()} />
            </View>
          ) : null}
        </>
      )}
    </View>
  );
}

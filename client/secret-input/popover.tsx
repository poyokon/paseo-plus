import { useMemo, useState } from "react";
import {
  type PluginAgentPanelProps,
  type PluginButtonContentProps,
  type PluginButtonRegistration,
  type PluginClientContext,
  useComposers,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import {
  formatSecretPromptReference,
  formatSecretRemainingTtl,
  MAX_SECRET_FIELDS,
  SECRET_TTL_OPTIONS,
  type SecretKind,
  type SecretMetadata,
  watchSecretsSub,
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
type ActiveView = "create" | "list";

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
  stopWatch: () => void;
}

export function registerSecretInputPills(client: PluginClientContext): () => void {
  const pills = new Map<string, PillEntry>();
  let stopped = false;
  let detachListener: (() => void) | undefined;
  let releaseSubscription: (() => Promise<void>) | undefined;
  const lifetime = new AbortController();

  const removePill = (agentId: string) => {
    const existing = pills.get(agentId);
    if (!existing) return;
    existing.stopWatch();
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
        title: "临时加密输入",
        icon: "KeyRound",
        label: "加密输入",
        behavior: {
          kind: "popover",
          Content: SecretInputPopover,
        },
      },
    });

    const handle = client.subscribe(
      watchSecretsSub,
      { agentId: agent.id },
      (snapshot) => {
        if (stopped) return;
        if (snapshot.pending) {
          registration.update({ icon: "AlertTriangle", label: "凭据待确认", title: "查看并确认本次凭据使用请求" });
          return;
        }
        const count = snapshot.secrets.length;
        registration.update({
          icon: count > 0 ? "ShieldCheck" : "KeyRound",
          label: count > 0 ? `加密输入 (${count})` : "加密输入",
          title:
            count > 0
              ? `临时加密输入（当前会话已暂存 ${count} 条）`
              : "临时加密输入",
        });
      },
    );

    pills.set(agent.id, {
      workspaceId: agent.workspaceId,
      registration,
      stopWatch: () => {
        void handle.release().catch(() => undefined);
      },
    });
  };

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
      key={agentId}
      agentId={agentId}
      theme={props.theme}
      layout={props.layout}
      mode="popover"
      onClose={props.close}
    />
  );
}

export function SecretInputAgentPanel({ params, theme, layout }: PluginAgentPanelProps) {
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <SecretInputBody
        key={params.agentId}
        agentId={params.agentId}
        theme={theme}
        layout={layout}
        mode="panel"
      />
    </View>
  );
}

function SecretInputBody({
  agentId,
  theme,
  layout,
  mode,
  onClose,
}: {
  agentId: string;
  theme: Theme;
  layout: Layout;
  mode: "popover" | "panel";
  onClose?: () => void;
}) {
  const selector = useMemo(() => ({ agentId }), [agentId]);
  const [composer] = useComposers(selector);
  const store = useAgentSecrets(agentId);
  const toast = useToast();

  const [activeView, setActiveView] = useState<ActiveView>("create");
  const [draft, setDraft] = useState<SecretDraftState>(() => createInitialDraft("credentials"));
  const [showPassword, setShowPassword] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [showOptionalCreds, setShowOptionalCreds] = useState(false);
  const [nextFieldSeq, setNextFieldSeq] = useState(2);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);

  const isPopover = mode === "popover";

  const styles = useMemo(
    () => ({
      root: isPopover
        ? {
            flex: 1,
            minHeight: 0,
            width: layout.compact ? ("100%" as const) : 408,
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
        paddingHorizontal: isPopover ? 14 : layout.compact ? 16 : 24,
        paddingTop: isPopover ? 12 : 18,
        paddingBottom: 10,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        gap: 8,
      },
      headerRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      headerTitleRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      headerTitle: {
        color: theme.colors.foreground,
        fontSize: 14,
        fontWeight: "600" as const,
      },
      securityPill: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 4,
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 999,
        backgroundColor: theme.colors.surface2,
      },
      securityPillText: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        fontWeight: "500" as const,
      },
      viewTabs: {
        flexDirection: "row" as const,
        gap: 6,
      },
      viewTab: {
        flex: 1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
        paddingVertical: 6,
        paddingHorizontal: 10,
        borderRadius: 8,
        borderWidth: 1,
      },
      scroll: {
        flex: 1,
      },
      scrollContent: {
        paddingHorizontal: isPopover ? 14 : layout.compact ? 16 : 24,
        paddingVertical: 12,
        gap: 10,
      },
      kindRow: {
        flexDirection: "row" as const,
        gap: 6,
      },
      kindChip: {
        flex: 1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 4,
        paddingVertical: 6,
        paddingHorizontal: 8,
        borderRadius: 8,
        borderWidth: 1,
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
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 7,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      input: {
        flex: 1,
        minHeight: 20,
        padding: 0,
        color: theme.colors.foreground,
        fontSize: 13,
      },
      multilineInput: {
        flex: 1,
        minHeight: 72,
        maxHeight: 140,
        padding: 0,
        color: theme.colors.foreground,
        fontSize: 13,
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
        fontSize: 11,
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
        fontSize: 11,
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
        paddingHorizontal: isPopover ? 14 : layout.compact ? 16 : 24,
        paddingVertical: 10,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      primaryBtn: {
        flex: 1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
        paddingHorizontal: 14,
        paddingVertical: 9,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      primaryBtnText: {
        color: theme.colors.accentForeground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      secondaryBtn: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 4,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 7,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
      },
      secondaryBtnText: {
        color: theme.colors.foreground,
        fontSize: 12,
        fontWeight: "500" as const,
      },
      dangerBtn: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 4,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 7,
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
      },
      secretCard: {
        padding: 10,
        borderRadius: 9,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 6,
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
        fontSize: 13,
        fontWeight: "600" as const,
      },
      badgeRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 5,
      },
      badge: {
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 5,
        backgroundColor: theme.colors.surface2,
      },
      badgeText: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
      },
      secretActions: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "flex-end" as const,
        gap: 6,
        paddingTop: 2,
      },
      emptyBox: {
        paddingVertical: 20,
        paddingHorizontal: 12,
        alignItems: "center" as const,
        gap: 6,
      },
      mutedText: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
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

  async function handleCreate() {
    setFormError(null);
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
          <Text style={styles.headerTitle}>确认使用凭据 · {heading}</Text>
        </View>
        <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
          <Text style={styles.warningText}>{caution}</Text>
          <Text style={styles.fieldLabel}>以下内容由会话工具提供，凭据保留为占位符。</Text>
          <Text selectable style={{ fontSize: 12, color: theme.colors.foreground }}>{pending.preview}</Text>
          <Text style={styles.mutedText}>本次确认仅生效一次。请求超过两分钟自动拒绝。</Text>
          <Pressable accessibilityRole="button" accessibilityLabel="确认本次使用凭据"
            disabled={store.deciding} onPress={() => void decide(true)}
            style={[styles.primaryBtn, { flex: 0 }]}>
            <Text style={styles.primaryBtnText}>仅允许这一次</Text>
          </Pressable>
        </ScrollView>
        <View style={styles.footer}>
          <Pressable accessibilityRole="button" accessibilityLabel="拒绝本次使用凭据"
            disabled={store.deciding} onPress={() => void decide(false)} style={styles.secondaryBtn}>
            <Text style={styles.secondaryBtnText}>拒绝</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <View style={styles.headerRow}>
          <View style={styles.headerTitleRow}>
            <Icon name="ShieldCheck" size={16} color={theme.colors.accent} />
            <Text style={styles.headerTitle}>临时加密输入</Text>
          </View>
          <View style={styles.securityPill}>
            <Icon name="Lock" size={11} color={theme.colors.foregroundMuted} />
            <Text style={styles.securityPillText}>会话内加密暂存</Text>
          </View>
        </View>

        <View style={styles.viewTabs}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="新增临时加密凭据"
            onPress={() => {
              setActiveView("create");
              setConfirmClearAll(false);
            }}
            style={[
              styles.viewTab,
              {
                borderColor: activeView === "create" ? theme.colors.accent : theme.colors.border,
                backgroundColor:
                  activeView === "create" ? theme.colors.surface2 : theme.colors.surface1,
              },
            ]}
          >
            <Icon
              name="Plus"
              size={13}
              color={
                activeView === "create" ? theme.colors.foreground : theme.colors.foregroundMuted
              }
            />
            <Text
              style={{
                color:
                  activeView === "create" ? theme.colors.foreground : theme.colors.foregroundMuted,
                fontSize: 12,
                fontWeight: activeView === "create" ? "600" : "500",
              }}
            >
              新增凭据
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`查看当前会话已暂存凭据，共 ${activeCount} 条`}
            onPress={() => {
              setActiveView("list");
              setConfirmClearAll(false);
            }}
            style={[
              styles.viewTab,
              {
                borderColor: activeView === "list" ? theme.colors.accent : theme.colors.border,
                backgroundColor:
                  activeView === "list" ? theme.colors.surface2 : theme.colors.surface1,
              },
            ]}
          >
            <Icon
              name="KeyRound"
              size={13}
              color={activeView === "list" ? theme.colors.foreground : theme.colors.foregroundMuted}
            />
            <Text
              style={{
                color:
                  activeView === "list" ? theme.colors.foreground : theme.colors.foregroundMuted,
                fontSize: 12,
                fontWeight: activeView === "list" ? "600" : "500",
              }}
            >
              已暂存 ({activeCount})
            </Text>
          </Pressable>
        </View>
      </View>

      {activeView === "create" ? (
        <>
          <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
            <Text style={styles.mutedText}>
              名称和字段名会出现在聊天中。执行命令或写入文件前，请在此核对并确认操作。
            </Text>
            <View style={styles.kindRow}>
              {KIND_OPTIONS.map((option) => {
                const selected = draft.kind === option.kind;
                return (
                  <Pressable
                    key={option.kind}
                    accessibilityRole="button"
                    accessibilityLabel={`切换为${option.label}`}
                    onPress={() => {
                      setFormError(null);
                      setShowPassword(false);
                      setShowToken(false);
                      setDraft((prev) => ({ ...prev, kind: option.kind, allowPlaintextRead: false }));
                    }}
                    style={[
                      styles.kindChip,
                      {
                        borderColor: selected ? theme.colors.accent : theme.colors.border,
                        backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                      },
                    ]}
                  >
                    <Icon
                      name={option.icon}
                      size={13}
                      color={selected ? theme.colors.foreground : theme.colors.foregroundMuted}
                    />
                    <Text
                      style={{
                        color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
                        fontSize: 12,
                        fontWeight: selected ? "600" : "500",
                      }}
                    >
                      {option.label}
                    </Text>
                  </Pressable>
                );
              })}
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
                          fontSize: 11,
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

            {formError ? (
              <View style={styles.errorBox}>
                <Text style={styles.errorText}>{formError}</Text>
              </View>
            ) : null}
          </ScrollView>

          <View style={styles.footer}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="加密暂存并插入占位符"
              disabled={store.creating}
              onPress={() => {
                void handleCreate();
              }}
              style={[styles.primaryBtn, { opacity: store.creating ? 0.6 : 1 }]}
            >
              <Icon name="Lock" size={14} color={theme.colors.accentForeground} />
              <Text style={styles.primaryBtnText}>
                {store.creating ? "正在加密暂存…" : "加密暂存并插入占位符"}
              </Text>
            </Pressable>
          </View>
        </>
      ) : (
        <>
          <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
            {store.status === "loading" ? (
              <View style={styles.emptyBox}>
                <Text style={styles.mutedText}>正在读取本会话已暂存的加密凭据…</Text>
              </View>
            ) : store.status === "error" ? (
              <View style={styles.errorBox}>
                <Text style={styles.errorText}>读取失败：{store.error}</Text>
              </View>
            ) : store.secrets.length === 0 ? (
              <View style={styles.emptyBox}>
                <Icon name="ShieldCheck" size={20} color={theme.colors.foregroundMuted} />
                <Text style={styles.mutedText}>当前会话没有暂存的加密凭据。</Text>
                <Text style={styles.mutedText}>
                  在「新增凭据」中输入内容。名称和字段名会随占位符进入聊天。
                </Text>
              </View>
            ) : (
              store.secrets.map((secret) => (
                <View key={secret.id} style={styles.secretCard}>
                  <View style={styles.secretCardTop}>
                    <Text numberOfLines={1} style={styles.secretTitle}>
                      {secret.label}
                    </Text>
                    <View style={styles.badge}>
                      <Text style={styles.badgeText}>{kindLabel(secret.kind)}</Text>
                    </View>
                  </View>

                  <View style={styles.badgeRow}>
                    <View style={styles.badge}>
                      <Text style={styles.badgeText}>字段: {secret.fieldNames.join(", ")}</Text>
                    </View>
                    <View style={styles.badge}>
                      <Text
                        style={{
                          fontSize: 11,
                          color: secret.allowPlaintextRead
                            ? theme.colors.statusWarning
                            : theme.colors.statusSuccess,
                        }}
                      >
                        {secret.allowPlaintextRead ? "可单次明文读取" : "禁用直接读取"}
                      </Text>
                    </View>
                    {secret.oneTime ? (
                      <View style={styles.badge}>
                        <Text style={styles.badgeText}>单次即焚</Text>
                      </View>
                    ) : null}
                    <View style={styles.badge}>
                      <Text style={styles.badgeText}>
                        {formatSecretRemainingTtl(secret.expiresAt)}
                      </Text>
                    </View>
                    {secret.useCount > 0 ? (
                      <View style={styles.badge}>
                        <Text style={styles.badgeText}>已用 {secret.useCount} 次</Text>
                      </View>
                    ) : null}
                  </View>

                  <View style={styles.secretActions}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`插入 ${secret.label} 的占位符引用`}
                      onPress={() => {
                        const inserted = insertIntoComposer(formatSecretPromptReference(secret));
                        if (inserted) {
                          toast.show(`已插入「${secret.label}」占位符`, { variant: "success" });
                          onClose?.();
                        }
                      }}
                      style={styles.secondaryBtn}
                    >
                      <Icon name="CornerDownLeft" size={12} color={theme.colors.foreground} />
                      <Text style={styles.secondaryBtnText}>插入引用</Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`销毁 ${secret.label}`}
                      disabled={store.revoking}
                      onPress={() => {
                        void handleRevoke(secret);
                      }}
                      style={styles.dangerBtn}
                    >
                      <Icon name="Trash2" size={12} color={theme.colors.statusDanger} />
                      <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>销毁</Text>
                    </Pressable>
                  </View>
                </View>
              ))
            )}
          </ScrollView>

          {store.secrets.length > 0 ? (
            <View style={styles.footer}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={confirmClearAll ? "确认全部销毁" : "全部销毁本会话加密凭据"}
                disabled={store.revoking}
                onPress={() => {
                  void handleRevokeAll();
                }}
                style={[
                  styles.dangerBtn,
                  {
                    flex: 1,
                    paddingVertical: 8,
                    backgroundColor: confirmClearAll ? theme.colors.statusDanger : "transparent",
                  },
                ]}
              >
                <Icon
                  name="Trash2"
                  size={13}
                  color={
                    confirmClearAll ? theme.colors.accentForeground : theme.colors.statusDanger
                  }
                />
                <Text
                  style={{
                    color: confirmClearAll
                      ? theme.colors.accentForeground
                      : theme.colors.statusDanger,
                    fontSize: 13,
                    fontWeight: "600",
                  }}
                >
                  {confirmClearAll ? "确认全部销毁" : `全部销毁 (${store.secrets.length})`}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </>
      )}
    </View>
  );
}

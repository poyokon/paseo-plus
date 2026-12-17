import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  DEFAULT_FACTORY_SETTINGS,
  DEFAULT_FACTORY_WORKSPACE_LABEL,
  FACTORY_DOCKER_MODES,
  FACTORY_DOCKER_MODE_LABELS,
  FACTORY_DOCKER_ROLES,
  FACTORY_DOCKER_ROLE_LABELS,
  FACTORY_PR_MERGE_METHODS,
  FACTORY_PR_MERGE_METHOD_LABELS,
  FACTORY_SLOTS,
  FACTORY_SLOT_LABELS,
  FACTORY_WORKSPACE_LABEL_MAX_LENGTH,
  FACTORY_WORKSPACE_TITLE_PREFIX,
  FactoryDockerEnvSchema,
  FactorySettingsSchema,
  factorySettings,
  normalizeFactoryWorkspaceLabel,
  type FactoryDockerEnv,
  type FactoryDockerMode,
  type FactoryDockerProbeResult,
  type FactoryDockerRole,
  type FactoryPrMergeMethod,
  type FactoryProfileInfo,
  type FactorySettings,
  type FactorySlot,
} from "../../shared/factory";
import { Button, Notice, StatusDot, row } from "../ui/primitives";
import { SettingsFeedback, SettingsPage } from "../ui/settings-page";
import { createUiTokens, fieldStyle, font, radius, space, stroke } from "../ui/tokens";
import { patchFactorySettings, slotBindingSummary } from "./model";
import { factorySettingsRpc, useFactoryFeed } from "./store";

const AUTO_SLOT_VALUE = "__auto__";

const SLOT_HINTS: Record<FactorySlot, string> = {
  planner: "负责看代码并整理一份简短方案供你拍板。",
  builder: "负责在独立分支上写改动并跑自动检查。",
  reviewer: "负责独立把关，建议选与写代码不同的模型。",
};

const ROLE_DESCRIPTIONS: Record<FactoryDockerRole, string> = {
  preview: "每次代码改动后自动部署实时预览，方便开发与复核阶段快速验证。",
  staging: "仅在版本稳定后手动发布，长期对外提供测试验证，开发过程不会覆盖。",
};

const PREVIEW_TTL_OPTIONS = [
  { value: "30", label: "30 分钟" },
  { value: "60", label: "1 小时" },
  { value: "120", label: "2 小时" },
  { value: "240", label: "4 小时" },
  { value: "480", label: "8 小时" },
];

function formatProfileOptionLabel(profile: FactoryProfileInfo): string {
  const modelPart = [profile.provider, profile.model].filter(Boolean).join("/");
  return modelPart ? `${profile.name} · ${modelPart}` : profile.name;
}

function makeEnvId(name: string, role: FactoryDockerRole, existing: readonly FactoryDockerEnv[]): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  const base = slug || `${role}-${Date.now().toString(36)}`;
  const taken = new Set(existing.map((item) => item.id));
  if (!taken.has(base)) return base;
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

function createSettingsQueue(
  onPending: (updater: (current: Partial<FactorySettings>[]) => Partial<FactorySettings>[]) => void,
  onError: (message: string) => void,
) {
  let chain: Promise<void> = Promise.resolve();
  return function enqueue(
    patch: Partial<FactorySettings>,
    persist: (patch: Partial<FactorySettings>) => Promise<boolean>,
  ) {
    onPending((current) => [...current, patch]);
    const task = chain.then(async () => {
      try {
        await persist(patch);
      } catch (error) {
        onError(error instanceof Error ? error.message : "保存设置失败");
      } finally {
        onPending((current) => current.filter((item) => item !== patch));
      }
    });
    chain = task.catch(() => {});
    return task;
  };
}

function DockerEnvEditor({
  theme,
  initial,
  defaultRole,
  existingEnvs,
  readOnly,
  onSave,
  onCancel,
  onProbe,
}: {
  theme: PluginSurfaceProps["theme"];
  initial: FactoryDockerEnv | null;
  defaultRole: FactoryDockerRole;
  existingEnvs: readonly FactoryDockerEnv[];
  readOnly: boolean;
  onSave(env: FactoryDockerEnv): void;
  onCancel(): void;
  onProbe(env: FactoryDockerEnv): Promise<FactoryDockerProbeResult>;
}) {
  const t = createUiTokens(theme);
  const [role, setRole] = useState<FactoryDockerRole>(initial?.role ?? defaultRole);
  const [name, setName] = useState(initial?.name ?? "");
  const [mode, setMode] = useState<FactoryDockerMode>(initial?.mode ?? "ssh");
  const [sshHost, setSshHost] = useState(initial?.sshHost ?? "");
  const [baseDir, setBaseDir] = useState(initial?.baseDir ?? "/var/tmp/paseo-factory-runs");
  const [composeFile, setComposeFile] = useState(initial?.composeFile ?? "");
  const [networkName, setNetworkName] = useState(initial?.networkName ?? "");
  const [previewDomain, setPreviewDomain] = useState(initial?.previewDomain ?? "");
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [ttlMinutes, setTtlMinutes] = useState(String(initial?.ttlMinutes ?? 120));
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<FactoryDockerProbeResult | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  function buildDraft(): FactoryDockerEnv | null {
    const cleanName = name.trim();
    if (!cleanName) {
      setFormError("请填写环境名称");
      return null;
    }
    if (mode === "ssh" && !sshHost.trim()) {
      setFormError("SSH 远端模式请填写 SSH Host 别名或 user@host");
      return null;
    }
    setFormError(null);
    return FactoryDockerEnvSchema.parse({
      id: initial?.id ?? makeEnvId(cleanName, role, existingEnvs),
      name: cleanName,
      role,
      mode,
      sshHost: mode === "ssh" ? sshHost.trim() : "",
      baseDir: baseDir.trim() || "/var/tmp/paseo-factory-runs",
      composeFile: composeFile.trim(),
      networkName: networkName.trim(),
      previewDomain: previewDomain.trim(),
      notes: notes.trim(),
      ttlMinutes: Number(ttlMinutes) || 120,
    });
  }

  async function handleProbe() {
    const draft = buildDraft();
    if (!draft || probing) return;
    setProbing(true);
    setProbeResult(null);
    try {
      const res = await onProbe(draft);
      setProbeResult(res);
    } catch (error) {
      setProbeResult({
        ok: false,
        envId: draft.id,
        mode: draft.mode,
        target: draft.mode === "local" ? "local-docker" : draft.sshHost,
        dockerVersion: null,
        composeVersion: null,
        durationMs: 0,
        message: error instanceof Error ? error.message : "连通测试失败",
        warnings: [],
        checkedAt: new Date().toISOString(),
      });
    } finally {
      setProbing(false);
    }
  }

  function handleSave() {
    const draft = buildDraft();
    if (!draft) return;
    onSave(draft);
  }

  return (
    <View
      style={{
        backgroundColor: t.surface0,
        borderWidth: stroke.thin,
        borderColor: t.border,
        borderRadius: 10,
        padding: 14,
        gap: space.md,
      }}
    >
      <Text style={{ color: t.foreground, fontSize: 13, fontWeight: "700" }}>
        {initial ? `编辑环境 · ${initial.name}` : `新增 ${FACTORY_DOCKER_ROLE_LABELS[role]}`}
      </Text>

      <View style={{ gap: space.xs }}>
        <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>环境用途</Text>
        <View style={row}>
          {FACTORY_DOCKER_ROLES.map((item) => {
            const selected = role === item;
            return (
              <Pressable
                key={item}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                disabled={readOnly}
                onPress={() => setRole(item)}
                style={({ pressed }) => ({
                  paddingHorizontal: 12,
                  paddingVertical: 6,
                  borderRadius: radius.small,
                  borderWidth: stroke.thin,
                  borderColor: selected ? t.foreground : t.border,
                  backgroundColor: selected ? t.foreground : t.surface1,
                  opacity: readOnly ? 0.45 : pressed ? 0.8 : 1,
                })}
              >
                <Text
                  style={{
                    color: selected ? t.surface0 : t.foreground,
                    fontSize: font.small,
                    fontWeight: selected ? "600" : "400",
                  }}
                >
                  {FACTORY_DOCKER_ROLE_LABELS[item]}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <View style={{ gap: space.xs }}>
        <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>环境名称</Text>
        <TextInput
          accessibilityLabel="Docker 环境名称"
          value={name}
          onChangeText={setName}
          placeholder={role === "preview" ? "例如：zy-preview" : "例如：zy-staging"}
          placeholderTextColor={t.muted}
          editable={!readOnly}
          style={fieldStyle(theme)}
        />
      </View>

      <View style={{ gap: space.xs }}>
        <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>连接模式</Text>
        <View style={row}>
          {FACTORY_DOCKER_MODES.map((item) => {
            const selected = mode === item;
            return (
              <Pressable
                key={item}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                disabled={readOnly}
                onPress={() => setMode(item)}
                style={({ pressed }) => ({
                  paddingHorizontal: 12,
                  paddingVertical: 6,
                  borderRadius: radius.small,
                  borderWidth: stroke.thin,
                  borderColor: selected ? t.foreground : t.border,
                  backgroundColor: selected ? t.foreground : t.surface1,
                  opacity: readOnly ? 0.45 : pressed ? 0.8 : 1,
                })}
              >
                <Text
                  style={{
                    color: selected ? t.surface0 : t.foreground,
                    fontSize: font.small,
                    fontWeight: selected ? "600" : "400",
                  }}
                >
                  {FACTORY_DOCKER_MODE_LABELS[item]}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {mode === "ssh" ? (
        <View style={{ gap: space.xs }}>
          <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>
            SSH Host（沿用本机 ~/.ssh/config，不存密码）
          </Text>
          <TextInput
            accessibilityLabel="Docker SSH 主机"
            value={sshHost}
            onChangeText={setSshHost}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder={role === "preview" ? "例如：zy-preview-vm" : "例如：zy-staging-vm"}
            placeholderTextColor={t.muted}
            editable={!readOnly}
            style={fieldStyle(theme)}
          />
        </View>
      ) : null}

      <View style={{ gap: space.xs }}>
        <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>部署工作目录</Text>
        <TextInput
          accessibilityLabel="Docker 部署目录"
          value={baseDir}
          onChangeText={setBaseDir}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder="/var/tmp/paseo-factory-runs"
          placeholderTextColor={t.muted}
          editable={!readOnly}
          style={fieldStyle(theme)}
        />
      </View>

      <View style={{ gap: space.xs }}>
        <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>Compose 文件（可选）</Text>
        <TextInput
          accessibilityLabel="Docker Compose 文件"
          value={composeFile}
          onChangeText={setComposeFile}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder="例如：compose.yaml"
          placeholderTextColor={t.muted}
          editable={!readOnly}
          style={fieldStyle(theme)}
        />
      </View>

      <View style={{ gap: space.xs }}>
        <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>外部网络（可选）</Text>
        <TextInput
          accessibilityLabel="Docker 外部网络"
          value={networkName}
          onChangeText={setNetworkName}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder="例如：nginx-proxy-manager"
          placeholderTextColor={t.muted}
          editable={!readOnly}
          style={fieldStyle(theme)}
        />
      </View>

      <View style={{ gap: space.xs }}>
        <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>访问域名（可选）</Text>
        <TextInput
          accessibilityLabel="Docker 访问域名"
          value={previewDomain}
          onChangeText={setPreviewDomain}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder={role === "preview" ? "例如：preview.example.com" : "例如：staging.example.com"}
          placeholderTextColor={t.muted}
          editable={!readOnly}
          style={fieldStyle(theme)}
        />
      </View>

      <View style={{ gap: space.xs }}>
        <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>环境说明（可选，自动传给流水线）</Text>
        <TextInput
          accessibilityLabel="Docker 环境说明"
          value={notes}
          onChangeText={setNotes}
          placeholder="例如：含 PostgreSQL 15 + Redis 7"
          placeholderTextColor={t.muted}
          editable={!readOnly}
          style={fieldStyle(theme)}
        />
      </View>

      {role === "preview" ? (
        <SettingsSelect
          label="预览保留时长"
          value={ttlMinutes}
          options={PREVIEW_TTL_OPTIONS}
          disabled={readOnly}
          onValueChange={setTtlMinutes}
        />
      ) : null}

      {formError ? <Notice theme={theme} tone="danger" message={formError} /> : null}

      {probeResult ? (
        <Notice
          theme={theme}
          tone={!probeResult.ok ? "danger" : (probeResult.warnings?.length ?? 0) > 0 ? "warning" : "success"}
          message={`${probeResult.message}${probeResult.durationMs > 0 ? ` (${probeResult.durationMs}ms)` : ""}`}
        />
      ) : null}

      <View style={{ ...row, justifyContent: "space-between" }}>
        <View style={row}>
          <Pressable
            accessibilityRole="button"
            disabled={readOnly}
            onPress={handleSave}
            style={({ pressed }) => ({
              paddingHorizontal: 14,
              paddingVertical: 7,
              borderRadius: radius.medium,
              backgroundColor: readOnly ? t.surface2 : t.foreground,
              opacity: readOnly ? 0.45 : pressed ? 0.82 : 1,
            })}
          >
            <Text style={{ color: readOnly ? t.muted : t.surface0, fontSize: font.small, fontWeight: "600" }}>
              保存环境
            </Text>
          </Pressable>
          <Button
            theme={theme}
            size="sm"
            variant="secondary"
            icon="Activity"
            label={probing ? "测试中…" : "测试连通"}
            disabled={readOnly || probing}
            onPress={() => void handleProbe()}
          />
        </View>
        <Button theme={theme} size="sm" variant="ghost" label="取消" onPress={onCancel} />
      </View>
    </View>
  );
}

function DockerRoleGroup({
  theme,
  role,
  envs,
  readOnly,
  probingId,
  probeById,
  onAdd,
  onEdit,
  onDelete,
  onProbe,
}: {
  theme: PluginSurfaceProps["theme"];
  role: FactoryDockerRole;
  envs: readonly FactoryDockerEnv[];
  readOnly: boolean;
  probingId: string | null;
  probeById: Record<string, FactoryDockerProbeResult>;
  onAdd(): void;
  onEdit(env: FactoryDockerEnv): void;
  onDelete(envId: string): void;
  onProbe(env: FactoryDockerEnv): void;
}) {
  const t = createUiTokens(theme);
  return (
    <View
      style={{
        backgroundColor: t.surface1,
        borderWidth: stroke.thin,
        borderColor: t.border,
        borderRadius: 10,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 14,
          paddingVertical: 11,
          borderBottomWidth: stroke.thin,
          borderBottomColor: t.border,
          gap: space.sm,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text style={{ color: t.foreground, fontSize: 13, fontWeight: "700" }}>
            {FACTORY_DOCKER_ROLE_LABELS[role]}
          </Text>
          <Text style={{ color: t.muted, fontSize: 11, lineHeight: 16 }}>
            {ROLE_DESCRIPTIONS[role]}
          </Text>
        </View>
        <Button
          theme={theme}
          size="sm"
          variant="secondary"
          icon="Plus"
          label={role === "preview" ? "新增 Preview" : "新增 Staging"}
          disabled={readOnly}
          onPress={onAdd}
        />
      </View>

      {envs.length === 0 ? (
        <View style={{ paddingHorizontal: 14, paddingVertical: 12 }}>
          <Text style={{ color: t.muted, fontSize: font.small }}>
            {role === "preview" ? "暂未配置 Preview 环境" : "暂未配置 Staging 环境"}
          </Text>
        </View>
      ) : (
        envs.map((env, idx) => {
          const probe = probeById[env.id];
          const isProbing = probingId === env.id;
          const meta = [
            FACTORY_DOCKER_MODE_LABELS[env.mode],
            env.mode === "ssh" ? env.sshHost : null,
            env.baseDir,
            env.previewDomain || null,
            env.networkName ? `net:${env.networkName}` : null,
          ]
            .filter(Boolean)
            .join(" · ");
          return (
            <View
              key={env.id}
              style={{
                paddingHorizontal: 14,
                paddingVertical: 11,
                borderTopWidth: idx > 0 ? stroke.thin : 0,
                borderTopColor: t.border,
                gap: 6,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flex: 1, minWidth: 0 }}>
                  <Icon name="Server" size={14} color={t.muted} />
                  <Text numberOfLines={1} style={{ color: t.foreground, fontSize: 13, fontWeight: "700", flexShrink: 1 }}>
                    {env.name}
                  </Text>
                </View>
                <View style={row}>
                  <Button
                    theme={theme}
                    size="sm"
                    variant="secondary"
                    label={isProbing ? "测试中…" : "测试连通"}
                    disabled={readOnly || Boolean(probingId)}
                    onPress={() => onProbe(env)}
                  />
                  <Button
                    theme={theme}
                    size="sm"
                    variant="ghost"
                    label="编辑"
                    disabled={readOnly}
                    onPress={() => onEdit(env)}
                  />
                  <Button
                    theme={theme}
                    size="sm"
                    variant="ghost"
                    label="删除"
                    disabled={readOnly}
                    onPress={() => onDelete(env.id)}
                  />
                </View>
              </View>

              <Text numberOfLines={1} style={{ color: t.muted, fontSize: 12 }}>
                {meta}
              </Text>

              {probe ? (
                <Text
                  style={{
                    color: !probe.ok ? t.danger : (probe.warnings?.length ?? 0) > 0 ? t.warning : t.success,
                    fontSize: 12,
                    fontWeight: "500",
                  }}
                >
                  {!probe.ok ? "✗ " : (probe.warnings?.length ?? 0) > 0 ? "⚠ " : "✓ "}
                  {probe.message}
                  {probe.durationMs > 0 ? ` (${probe.durationMs}ms)` : ""}
                </Text>
              ) : null}
            </View>
          );
        })
      )}
    </View>
  );
}

export function FactorySettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const t = createUiTokens(theme);
  const toast = useToast();
  const feed = useFactoryFeed();
  const readRpc = useRpc(factorySettingsRpc.read);
  const settings = useSettings(factorySettings);
  const [pending, setPending] = useState<Partial<FactorySettings>[]>([]);
  const [editingEnv, setEditingEnv] = useState<FactoryDockerEnv | null>(null);
  const [creatingRole, setCreatingRole] = useState<FactoryDockerRole | null>(null);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [probeById, setProbeById] = useState<Record<string, FactoryDockerProbeResult>>({});
  const [workspaceLabelDraft, setWorkspaceLabelDraft] = useState<string | null>(null);
  const [enqueue] = useState(() =>
    createSettingsQueue(setPending, (message) => toast.error(message)),
  );

  const values: FactorySettings =
    settings.status === "ready"
      ? pending.reduce(patchFactorySettings, settings.values)
      : DEFAULT_FACTORY_SETTINGS;
  const readOnly = feed.connectionState !== "connected" || Boolean(feed.error);

  function update(patch: Partial<FactorySettings>) {
    if (settings.status !== "ready" || readOnly) return;
    void enqueue(patch, async (nextPatch) => {
      const latest = await readRpc({});
      if (latest.status !== "ready") {
        throw new Error(latest.error);
      }
      const next = patchFactorySettings(FactorySettingsSchema.parse(latest.values), nextPatch);
      const saved = await settings.save(next, latest.revision);
      if (!saved) {
        throw new Error("保存软件工厂设置失败，请重试");
      }
      return true;
    });
  }

  async function probeEnvByRow(env: FactoryDockerEnv) {
    if (probingId) return;
    setProbingId(env.id);
    try {
      const result = await feed.probeDocker(env);
      setProbeById((prev) => ({ ...prev, [env.id]: result }));
    } catch (error) {
      setProbeById((prev) => ({
        ...prev,
        [env.id]: {
          ok: false,
          envId: env.id,
          mode: env.mode,
          target: env.mode === "local" ? "local-docker" : env.sshHost,
          dockerVersion: null,
          composeVersion: null,
          durationMs: 0,
          message: error instanceof Error ? error.message : "连通测试失败",
          warnings: [],
          checkedAt: new Date().toISOString(),
        },
      }));
    } finally {
      setProbingId(null);
    }
  }

  function upsertDockerEnv(env: FactoryDockerEnv) {
    const exists = values.dockerEnvironments.some((item) => item.id === env.id);
    const nextList = exists
      ? values.dockerEnvironments.map((item) => (item.id === env.id ? env : item))
      : [...values.dockerEnvironments, env];
    update({ dockerEnvironments: nextList });
    setCreatingRole(null);
    setEditingEnv(null);
  }

  function removeDockerEnv(envId: string) {
    update({
      dockerEnvironments: values.dockerEnvironments.filter((item) => item.id !== envId),
    });
  }

  const currentWorkspaceLabelDraft = workspaceLabelDraft ?? values.workspaceLabel;
  const normalizedWorkspaceLabelDraft = normalizeFactoryWorkspaceLabel(currentWorkspaceLabelDraft);
  const workspaceLabelDirty = normalizedWorkspaceLabelDraft !== values.workspaceLabel;

  function saveWorkspaceLabel(nextRaw: string) {
    const normalized = normalizeFactoryWorkspaceLabel(nextRaw);
    setWorkspaceLabelDraft(null);
    if (normalized === values.workspaceLabel) return;
    update({ workspaceLabel: normalized });
  }

  const profileOptions = [
    { value: AUTO_SLOT_VALUE, label: "自动匹配（推荐）" },
    ...feed.profiles.map((profile) => ({
      value: profile.id,
      label: formatProfileOptionLabel(profile),
    })),
  ];

  const effectiveBindings: Record<FactorySlot, string | null> = {
    planner: values.slotProfileIds.planner ?? feed.slotBindings.planner ?? null,
    builder: values.slotProfileIds.builder ?? feed.slotBindings.builder ?? null,
    reviewer: values.slotProfileIds.reviewer ?? feed.slotBindings.reviewer ?? null,
  };
  const bindingOverview = slotBindingSummary(feed.profiles, effectiveBindings);
  const dockerEnvs = values.dockerEnvironments;
  const previewEnvs = dockerEnvs.filter((env) => env.role === "preview");
  const stagingEnvs = dockerEnvs.filter((env) => env.role === "staging");

  return (
    <SettingsPage theme={theme} layout={layout}>
      {settings.status !== "ready" ? (
        <SettingsFeedback theme={theme} source={settings} />
      ) : (
        <>
          {settings.saveError ? <Notice theme={theme} tone="danger" message={settings.saveError} /> : null}

          <SettingsSection title="模型分配">
            <View style={{ ...row, paddingHorizontal: 2 }}>
              <StatusDot theme={theme} tone={bindingOverview.isDualModel ? "success" : "muted"} size={6} />
              <Text style={{ color: t.muted, fontSize: font.small, flexShrink: 1 }}>
                {bindingOverview.summaryText}
              </Text>
            </View>
            <SettingsCard>
              {FACTORY_SLOTS.map((slot) => {
                const configured = values.slotProfileIds[slot] ?? null;
                const selectValue = configured ?? AUTO_SLOT_VALUE;
                const missingConfigured =
                  configured !== null && !feed.profiles.some((profile) => profile.id === configured);
                const slotOptions = missingConfigured
                  ? [...profileOptions, { value: configured, label: `${configured}（预设不存在）` }]
                  : profileOptions;
                const resolvedProfile = bindingOverview.slots[slot];
                const resolvedHint =
                  configured === null && resolvedProfile
                    ? `当前自动选用：${formatProfileOptionLabel(resolvedProfile)}。${SLOT_HINTS[slot]}`
                    : SLOT_HINTS[slot];
                return (
                  <SettingsSelect
                    key={slot}
                    label={`${FACTORY_SLOT_LABELS[slot]} (${slot})`}
                    hint={resolvedHint}
                    value={selectValue}
                    options={slotOptions}
                    disabled={readOnly}
                    onValueChange={(nextValue) =>
                      update({
                        slotProfileIds: {
                          [slot]: nextValue === AUTO_SLOT_VALUE ? null : nextValue,
                        },
                      })
                    }
                  />
                );
              })}
            </SettingsCard>
          </SettingsSection>

          <SettingsSection title="Docker 环境">
            {creatingRole || editingEnv ? (
              <DockerEnvEditor
                key={editingEnv?.id ?? `__new__:${creatingRole}`}
                theme={theme}
                initial={editingEnv}
                defaultRole={creatingRole ?? "preview"}
                existingEnvs={dockerEnvs}
                readOnly={readOnly}
                onSave={upsertDockerEnv}
                onCancel={() => {
                  setCreatingRole(null);
                  setEditingEnv(null);
                }}
                onProbe={(env) => feed.probeDocker(env)}
              />
            ) : null}

            <DockerRoleGroup
              theme={theme}
              role="preview"
              envs={previewEnvs}
              readOnly={readOnly}
              probingId={probingId}
              probeById={probeById}
              onAdd={() => {
                setEditingEnv(null);
                setCreatingRole("preview");
              }}
              onEdit={(env) => {
                setCreatingRole(null);
                setEditingEnv(env);
              }}
              onDelete={removeDockerEnv}
              onProbe={(env) => void probeEnvByRow(env)}
            />

            <DockerRoleGroup
              theme={theme}
              role="staging"
              envs={stagingEnvs}
              readOnly={readOnly}
              probingId={probingId}
              probeById={probeById}
              onAdd={() => {
                setEditingEnv(null);
                setCreatingRole("staging");
              }}
              onEdit={(env) => {
                setCreatingRole(null);
                setEditingEnv(env);
              }}
              onDelete={removeDockerEnv}
              onProbe={(env) => void probeEnvByRow(env)}
            />
          </SettingsSection>

          <SettingsSection title="工作区命名与标签">
            <SettingsCard>
              <SettingsRow
                label="隔离工作区自动标签"
                hint={
                  values.workspaceLabel
                    ? `隔离工作区自动命名为「${FACTORY_WORKSPACE_TITLE_PREFIX}<任务标题>」，并自动绑定 Paseo 原生标签「${values.workspaceLabel}」；留空保存可关闭自动标签。`
                    : `隔离工作区自动命名为「${FACTORY_WORKSPACE_TITLE_PREFIX}<任务标题>」。当前已关闭自动标签，填写名称并保存可重新开启（默认「${DEFAULT_FACTORY_WORKSPACE_LABEL}」）。`
                }
              >
                <View style={{ gap: space.sm }}>
                  <TextInput
                    accessibilityLabel="隔离工作区自动标签"
                    value={currentWorkspaceLabelDraft}
                    onChangeText={setWorkspaceLabelDraft}
                    placeholder={`留空关闭，默认：${DEFAULT_FACTORY_WORKSPACE_LABEL}`}
                    placeholderTextColor={t.muted}
                    editable={!readOnly}
                    maxLength={FACTORY_WORKSPACE_LABEL_MAX_LENGTH}
                    returnKeyType="done"
                    onSubmitEditing={() => {
                      if (!readOnly && workspaceLabelDirty) {
                        saveWorkspaceLabel(currentWorkspaceLabelDraft);
                      }
                    }}
                    style={{
                      ...fieldStyle(theme),
                      width: "100%",
                      opacity: readOnly ? 0.6 : 1,
                    }}
                  />
                  <View style={row}>
                    <Button
                      theme={theme}
                      size="sm"
                      variant="primary"
                      label="保存标签"
                      disabled={readOnly || !workspaceLabelDirty}
                      onPress={() => saveWorkspaceLabel(currentWorkspaceLabelDraft)}
                    />
                    {values.workspaceLabel !== DEFAULT_FACTORY_WORKSPACE_LABEL ||
                    normalizedWorkspaceLabelDraft !== DEFAULT_FACTORY_WORKSPACE_LABEL ? (
                      <Button
                        theme={theme}
                        size="sm"
                        variant="ghost"
                        label="恢复默认"
                        disabled={readOnly}
                        onPress={() => saveWorkspaceLabel(DEFAULT_FACTORY_WORKSPACE_LABEL)}
                      />
                    ) : null}
                    {values.workspaceLabel !== "" || currentWorkspaceLabelDraft.trim() !== "" ? (
                      <Button
                        theme={theme}
                        size="sm"
                        variant="ghost"
                        label="清空关闭"
                        disabled={readOnly}
                        onPress={() => saveWorkspaceLabel("")}
                      />
                    ) : null}
                  </View>
                </View>
              </SettingsRow>
            </SettingsCard>
          </SettingsSection>

          <SettingsSection title="自动交付与收尾">
            <SettingsCard>
              <SettingsSwitch
                label="CI 全绿且复核通过后自动合并 PR"
                hint="支持 GitHub（gh）与 Gitea（gt）；关闭时自动提 PR 后等待手动合并。"
                value={values.autoMergePr}
                disabled={readOnly}
                onValueChange={(value) => update({ autoMergePr: value })}
              />
              <SettingsSelect
                label="PR 合并方式"
                value={values.prMergeMethod}
                options={FACTORY_PR_MERGE_METHODS.map((method) => ({
                  value: method,
                  label: FACTORY_PR_MERGE_METHOD_LABELS[method],
                }))}
                disabled={readOnly}
                onValueChange={(value) => update({ prMergeMethod: value as FactoryPrMergeMethod })}
              />
              <SettingsSwitch
                label="合并后删除远程开发分支"
                hint="PR 自动合并成功后同步删除远端临时开发分支。"
                value={values.deleteRemoteBranchOnMerge}
                disabled={readOnly}
                onValueChange={(value) => update({ deleteRemoteBranchOnMerge: value })}
              />
              <SettingsSwitch
                label="完成后清理本地 Worktree 与临时工作区"
                hint="自动清理隔离 Git worktree、临时分支并归档 Paseo 临时工作区。"
                value={values.cleanupWorktreeOnFinish}
                disabled={readOnly}
                onValueChange={(value) => update({ cleanupWorktreeOnFinish: value })}
              />
              <SettingsSwitch
                label="完成后释放 Preview 预览容器"
                hint="任务合并或放弃后自动释放临时 Preview 容器，不影响 Staging。"
                value={values.releasePreviewOnFinish}
                disabled={readOnly}
                onValueChange={(value) => update({ releasePreviewOnFinish: value })}
              />
              <SettingsSwitch
                label="自动打开看板"
                hint="任务启动后自动在工作区旁打开进度面板。"
                value={values.autoOpenPanel}
                disabled={readOnly}
                onValueChange={(value) => update({ autoOpenPanel: value })}
              />
            </SettingsCard>
          </SettingsSection>
        </>
      )}
    </SettingsPage>
  );
}

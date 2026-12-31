import { useVisibleProjects } from "../insights/projects";
import type { PluginProjectSnapshot, PluginTheme } from "@getpaseo/plugin";
import {
  useProject,
  useRpc,
  useSettings,
  type PluginSurfaceProps,
  type ProjectRef,
} from "@getpaseo/plugin/client";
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
import { useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  DEFAULT_FACTORY_SETTINGS,
  DEFAULT_FACTORY_WORKSPACE_LABEL,
  FACTORY_DEFAULT_REVIEW_CONCURRENCY,
  FACTORY_DOCKER_MODES,
  FACTORY_DOCKER_MODE_LABELS,
  FACTORY_DOCKER_ROLES,
  FACTORY_DOCKER_ROLE_LABELS,
  FACTORY_MAX_REVIEW_CONCURRENCY,
  FACTORY_PR_MERGE_METHODS,
  FACTORY_PR_MERGE_METHOD_LABELS,
  FACTORY_REPO_ROLES,
  FACTORY_REPO_ROLE_LABELS,
  FACTORY_SLOTS,
  FACTORY_SLOT_LABELS,
  FACTORY_WORKSPACE_LABEL_MAX_LENGTH,
  FACTORY_WORKSPACE_TITLE_PREFIX,
  FactoryDockerEnvSchema,
  FactoryProjectGroupSchema,
  FactoryProjectMvpSchema, type FactoryProjectMvp,
  FactorySettingsSchema,
  factorySettings,
  normalizeFactoryWorkspaceLabel,
  normalizeRepoAlias,
  type FactoryDockerEnv,
  type FactoryDockerMode,
  type FactoryDockerProbeResult,
  type FactoryDockerRole,
  type FactoryPrMergeMethod,
  type FactoryProfileInfo,
  type FactoryProjectGroup,
  type FactoryProjectGroupMember,
  type FactoryRepoRole,
  type FactorySettings,
  type FactorySlot,
} from "../../shared/factory";
import { isBotWorkspaceProjectPath } from "../bots/model";
import { Button, Notice, SearchField, StatusDot, row } from "../ui/primitives";
import { SettingsFeedback, SettingsPage } from "../ui/settings-page";
import { createUiTokens, fieldStyle, font, radius, space, stroke } from "../ui/tokens";
import { patchFactorySettings, slotBindingSummary } from "./model";
import { factorySettingsRpc, useFactoryFeed } from "./store";

const AUTO_SLOT_VALUE = "__auto__";
const UNSET_ENV_VALUE = "__unset__";
const MAX_PROJECT_GROUP_MEMBERS = 8;
const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORBIDDEN_ENV_KEY_RE =
  /^(?:PATH|HOME|SHELL|CDPATH|ENV|BASH_ENV|SHELLOPTS|NODE_OPTIONS|LD_.*|DYLD_.*|SSH_.*|GIT_.*)$/;

const SLOT_HINTS: Record<FactorySlot, string> = {
  planner: "负责看代码并整理一份简短方案供你拍板。",
  builder: "负责在独立分支上写改动并跑自动检查。",
  reviewer: "自动匹配测试或评审。复核须使用不同于编码岗位的预设，主管和顾问不能代审。",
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

const REVIEW_CONCURRENCY_OPTIONS = Array.from(
  { length: FACTORY_MAX_REVIEW_CONCURRENCY },
  (_, index) => {
    const count = index + 1;
    const label =
      count === 1
        ? "1（串行复核）"
        : count === FACTORY_DEFAULT_REVIEW_CONCURRENCY
          ? `${count} 路并行（推荐）`
          : `${count} 路并行`;
    return { value: String(count), label };
  },
);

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

function makeGroupId(name: string, existing: readonly FactoryProjectGroup[]): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  const base = slug || `group-${Date.now().toString(36)}`;
  const taken = new Set(existing.map((item) => item.id));
  if (!taken.has(base)) return base;
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

function formatDockerEnvOptionLabel(env: FactoryDockerEnv): string {
  const detail = env.mode === "ssh" && env.sshHost ? env.sshHost : FACTORY_DOCKER_MODE_LABELS[env.mode];
  return `${env.name} · ${detail}`;
}

function guessMemberRole(projectName: string): FactoryRepoRole {
  const lower = projectName.toLowerCase();
  if (/(?:^|[-_/])(front|frontend|web|ui|client|h5|admin|portal)(?:$|[-_/])/.test(lower)) {
    return "frontend";
  }
  if (/(?:^|[-_/])(back|backend|api|server|core|gateway)(?:$|[-_/])/.test(lower)) {
    return "backend";
  }
  if (/(?:^|[-_/])(shared|common|sdk|lib|libs|types|proto|contracts)(?:$|[-_/])/.test(lower)) {
    return "shared";
  }
  return "service";
}

function projectMatchesQuery(
  project: Pick<PluginProjectSnapshot, "displayName" | "rootPath">,
  query: string,
): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystacks = [project.displayName.toLowerCase(), project.rootPath.toLowerCase()];
  return words.every((word) => haystacks.some((value) => value.includes(word)));
}

function buildEnvSelectOptions(
  envs: readonly FactoryDockerEnv[],
  currentId: string | null,
  unsetLabel: string,
): { value: string; label: string }[] {
  const options = [
    { value: UNSET_ENV_VALUE, label: unsetLabel },
    ...envs.map((env) => ({ value: env.id, label: formatDockerEnvOptionLabel(env) })),
  ];
  if (currentId && currentId !== UNSET_ENV_VALUE && !envs.some((env) => env.id === currentId)) {
    options.push({ value: currentId, label: `${currentId}（环境不存在）` });
  }
  return options;
}

function summarizeGroupEnvs(
  group: FactoryProjectGroup,
  dockerEnvs: readonly FactoryDockerEnv[],
): string {
  const resolveLabel = (envId: string | null, role: FactoryDockerRole, unsetText: string) => {
    if (!envId) return unsetText;
    const found = dockerEnvs.find((env) => env.id === envId && env.role === role)
      ?? dockerEnvs.find((env) => env.id === envId);
    return found ? found.name : `${envId}（环境不存在）`;
  };
  const previewLabel = resolveLabel(group.previewEnvId, "preview", "跟随全局");
  const stagingLabel = resolveLabel(group.stagingEnvId, "staging", "未指定");
  return `Preview: ${previewLabel} · Staging: ${stagingLabel}`;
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

function ProjectGroupMemberBadgeView({
  theme,
  member,
  projectName,
}: {
  theme: PluginTheme;
  member: FactoryProjectGroupMember;
  projectName: string | null;
}) {
  const t = createUiTokens(theme);
  const missing = !projectName;
  const displayName = projectName ?? member.projectId;
  const label = `${FACTORY_REPO_ROLE_LABELS[member.role]} · ${displayName} (${member.alias})`;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        maxWidth: "100%",
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: radius.small,
        borderWidth: stroke.thin,
        borderColor: missing ? t.warning : t.border,
        backgroundColor: missing ? t.tint(t.warning) : t.surface0,
      }}
    >
      {missing ? <Icon name="AlertTriangle" size={11} color={t.warning} /> : null}
      <Text
        numberOfLines={1}
        style={{
          color: missing ? t.warning : t.foreground,
          fontSize: 11,
          fontWeight: "500",
          flexShrink: 1,
        }}
      >
        {label}
      </Text>
    </View>
  );
}

function ProjectGroupMemberBadgeWithRef({
  theme,
  member,
  projectRef,
}: {
  theme: PluginTheme;
  member: FactoryProjectGroupMember;
  projectRef: ProjectRef;
}) {
  const project = useProject(projectRef);
  return (
    <ProjectGroupMemberBadgeView
      theme={theme}
      member={member}
      projectName={project?.displayName ?? null}
    />
  );
}

function ProjectGroupMemberBadge({
  theme,
  member,
  projectRef,
}: {
  theme: PluginTheme;
  member: FactoryProjectGroupMember;
  projectRef: ProjectRef | null;
}) {
  if (!projectRef) {
    return <ProjectGroupMemberBadgeView theme={theme} member={member} projectName={null} />;
  }
  return <ProjectGroupMemberBadgeWithRef theme={theme} member={member} projectRef={projectRef} />;
}

function MemberProjectHeaderView({
  theme,
  index,
  projectId,
  project,
}: {
  theme: PluginTheme;
  index: number;
  projectId: string;
  project: PluginProjectSnapshot | null;
}) {
  const t = createUiTokens(theme);
  const missing = !project;
  const isGit = project?.kind === "git";
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flex: 1, minWidth: 0 }}>
      <View
        style={{
          paddingHorizontal: 6,
          paddingVertical: 2,
          borderRadius: radius.small,
          backgroundColor: t.surface2,
        }}
      >
        <Text style={{ color: t.foreground, fontSize: 11, fontWeight: "700" }}>#{index + 1}</Text>
      </View>
      <Icon
        name={missing ? "AlertTriangle" : isGit ? "GitBranch" : "Folder"}
        size={13}
        color={missing ? t.warning : t.muted}
      />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text
          numberOfLines={1}
          style={{
            color: missing ? t.warning : t.foreground,
            fontSize: 13,
            fontWeight: "600",
          }}
        >
          {project ? project.displayName : projectId}
        </Text>
        <Text numberOfLines={1} style={{ color: missing ? t.warning : t.muted, fontSize: 11 }}>
          {project ? project.rootPath : "当前主机未找到该项目（保留已保存 ID）"}
        </Text>
      </View>
    </View>
  );
}

function MemberProjectHeaderWithRef({
  theme,
  index,
  projectId,
  projectRef,
}: {
  theme: PluginTheme;
  index: number;
  projectId: string;
  projectRef: ProjectRef;
}) {
  const project = useProject(projectRef);
  return <MemberProjectHeaderView theme={theme} index={index} projectId={projectId} project={project} />;
}

function MemberProjectHeader({
  theme,
  index,
  projectId,
  projectRef,
}: {
  theme: PluginTheme;
  index: number;
  projectId: string;
  projectRef: ProjectRef | null;
}) {
  if (!projectRef) {
    return <MemberProjectHeaderView theme={theme} index={index} projectId={projectId} project={null} />;
  }
  return (
    <MemberProjectHeaderWithRef
      theme={theme}
      index={index}
      projectId={projectId}
      projectRef={projectRef}
    />
  );
}

function GroupProjectPickerRow({
  theme,
  projectRef,
  added,
  disabled,
  onAdd,
}: {
  theme: PluginTheme;
  projectRef: ProjectRef;
  added: boolean;
  disabled: boolean;
  onAdd(projectId: string, displayName: string): void;
}) {
  const project = useProject(projectRef);
  const t = createUiTokens(theme);
  if (!project) return null;
  const isGit = project.kind === "git";
  const rowDisabled = disabled || added;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: added, disabled: rowDisabled }}
      disabled={rowDisabled}
      onPress={() => onAdd(projectRef.id, project.displayName)}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: space.sm,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: radius.small,
        borderWidth: stroke.thin,
        borderColor: added ? t.foreground : t.border,
        backgroundColor: added ? t.surface2 : pressed ? t.surface2 : t.surface1,
        opacity: disabled ? 0.45 : added ? 0.72 : 1,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flex: 1, minWidth: 0 }}>
        <Icon name={isGit ? "GitBranch" : "Folder"} size={13} color={added ? t.foreground : t.muted} />
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <Text
            numberOfLines={1}
            style={{ color: t.foreground, fontSize: font.small, fontWeight: added ? "600" : "500" }}
          >
            {project.displayName}
          </Text>
          <Text numberOfLines={1} style={{ color: t.muted, fontSize: 11 }}>
            {project.rootPath}
          </Text>
        </View>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        {added ? (
          <>
            <Icon name="Check" size={13} color={t.foreground} />
            <Text style={{ color: t.foreground, fontSize: 11, fontWeight: "600" }}>已加入</Text>
          </>
        ) : (
          <>
            <Icon name="Plus" size={13} color={t.muted} />
            <Text style={{ color: t.muted, fontSize: 11 }}>{isGit ? "Git" : "目录"}</Text>
          </>
        )}
      </View>
    </Pressable>
  );
}

type EnvTemplateRowDraft = {
  id: string;
  key: string;
  value: string;
};

type ProjectGroupMemberDraft = {
  projectId: string;
  alias: string;
  role: FactoryRepoRole;
  baseBranch: string;
  envTemplates: EnvTemplateRowDraft[];
};

function ProjectGroupEditor({
  theme,
  hostId,
  initial,
  existingGroups,
  dockerEnvs,
  projectRefs,
  readOnly,
  onSave,
  onCancel,
}: {
  theme: PluginSurfaceProps["theme"];
  hostId: string | null;
  initial: FactoryProjectGroup | null;
  existingGroups: readonly FactoryProjectGroup[];
  dockerEnvs: readonly FactoryDockerEnv[];
  projectRefs: readonly ProjectRef[];
  readOnly: boolean;
  onSave(group: FactoryProjectGroup): void;
  onCancel(): void;
}) {
  const t = createUiTokens(theme);
  const nextRowIdRef = useRef(0);
  const allocRowId = () => {
    nextRowIdRef.current += 1;
    return `env-${nextRowIdRef.current}`;
  };

  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [previewEnvId, setPreviewEnvId] = useState(initial?.previewEnvId ?? UNSET_ENV_VALUE);
  const [stagingEnvId, setStagingEnvId] = useState(initial?.stagingEnvId ?? UNSET_ENV_VALUE);
  const [members, setMembers] = useState<ProjectGroupMemberDraft[]>(() =>
    [...(initial?.members ?? [])]
      .sort((left, right) => left.order - right.order)
      .map((member) => ({
        projectId: member.projectId,
        alias: member.alias,
        role: member.role,
        baseBranch: member.baseBranch ?? "",
        envTemplates: Object.entries(member.envTemplates ?? {}).map(([key, value]) => ({
          id: allocRowId(),
          key,
          value,
        })),
      })),
  );
  const [pickerOpen, setPickerOpen] = useState(!initial || initial.members.length === 0);
  const [projectSearch, setProjectSearch] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const filteredProjectsQuery = useMemo(
    () => ({
      ...(hostId ? { hosts: [hostId] } : {}),
      where: (project: PluginProjectSnapshot) =>
        !isBotWorkspaceProjectPath(project.rootPath) && projectMatchesQuery(project, projectSearch),
      orderBy: (left: PluginProjectSnapshot, right: PluginProjectSnapshot) =>
        left.displayName.localeCompare(right.displayName),
    }),
    [hostId, projectSearch],
  );
  const filteredProjectRefs = useVisibleProjects(filteredProjectsQuery);

  const previewEnvs = dockerEnvs.filter((env) => env.role === "preview");
  const stagingEnvs = dockerEnvs.filter((env) => env.role === "staging");
  const previewOptions = buildEnvSelectOptions(
    previewEnvs,
    previewEnvId === UNSET_ENV_VALUE ? null : previewEnvId,
    "跟随全局 / 不指定",
  );
  const stagingOptions = buildEnvSelectOptions(
    stagingEnvs,
    stagingEnvId === UNSET_ENV_VALUE ? null : stagingEnvId,
    "不指定 Staging 环境",
  );

  const addedProjectIds = useMemo(() => new Set(members.map((item) => item.projectId)), [members]);
  const projectRefById = useMemo(
    () => new Map(projectRefs.map((ref) => [ref.id, ref] as const)),
    [projectRefs],
  );

  function updateMember(index: number, updater: (member: ProjectGroupMemberDraft) => ProjectGroupMemberDraft) {
    setMembers((prev) => prev.map((item, idx) => (idx === index ? updater(item) : item)));
  }

  function handleAddMember(projectId: string, displayName: string) {
    if (readOnly || addedProjectIds.has(projectId)) return;
    if (members.length >= MAX_PROJECT_GROUP_MEMBERS) {
      setFormError(`每个项目组合最多包含 ${MAX_PROJECT_GROUP_MEMBERS} 个项目`);
      return;
    }
    const alias = normalizeRepoAlias(
      displayName,
      members.map((item) => item.alias),
    );
    const role = guessMemberRole(displayName);
    setMembers((prev) => [
      ...prev,
      {
        projectId,
        alias,
        role,
        baseBranch: "",
        envTemplates: [],
      },
    ]);
    setFormError(null);
  }

  function moveMember(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (readOnly || target < 0 || target >= members.length) return;
    setMembers((prev) => {
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      if (!moved) return prev;
      next.splice(target, 0, moved);
      return next;
    });
  }

  function removeMember(index: number) {
    if (readOnly) return;
    setMembers((prev) => prev.filter((_, idx) => idx !== index));
  }

  function addEnvRow(memberIndex: number) {
    if (readOnly) return;
    const rowId = allocRowId();
    updateMember(memberIndex, (member) => ({
      ...member,
      envTemplates: [...member.envTemplates, { id: rowId, key: "", value: "" }],
    }));
  }

  function updateEnvRow(memberIndex: number, rowId: string, patch: Partial<Pick<EnvTemplateRowDraft, "key" | "value">>) {
    updateMember(memberIndex, (member) => ({
      ...member,
      envTemplates: member.envTemplates.map((item) =>
        item.id === rowId ? { ...item, ...patch } : item,
      ),
    }));
  }

  function removeEnvRow(memberIndex: number, rowId: string) {
    if (readOnly) return;
    updateMember(memberIndex, (member) => ({
      ...member,
      envTemplates: member.envTemplates.filter((item) => item.id !== rowId),
    }));
  }

  function resolveQuickInsertKey(member: ProjectGroupMemberDraft, upstreamAlias: string): string {
    const hasApiBaseUrl = member.envTemplates.some((item) => item.key.trim() === "VITE_API_BASE_URL");
    if (!hasApiBaseUrl) return "VITE_API_BASE_URL";
    const slug = upstreamAlias.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_+|_+$/g, "").toUpperCase();
    return slug ? `VITE_${slug}_URL` : "VITE_UPSTREAM_URL";
  }

  function insertUpstreamPreviewTemplate(memberIndex: number, upstreamAlias: string) {
    if (readOnly) return;
    const cleanAlias = upstreamAlias.trim();
    if (!cleanAlias) return;
    const templateValue = `{{${cleanAlias}.previewUrl}}`;
    const rowId = allocRowId();
    updateMember(memberIndex, (member) => {
      if (member.envTemplates.some((item) => item.value.trim() === templateValue)) {
        return member;
      }
      const suggestedKey = resolveQuickInsertKey(member, cleanAlias);
      const emptyIdx = member.envTemplates.findIndex(
        (item) => !item.key.trim() && !item.value.trim(),
      );
      if (emptyIdx >= 0) {
        return {
          ...member,
          envTemplates: member.envTemplates.map((item, idx) =>
            idx === emptyIdx ? { ...item, key: suggestedKey, value: templateValue } : item,
          ),
        };
      }
      return {
        ...member,
        envTemplates: [
          ...member.envTemplates,
          { id: rowId, key: suggestedKey, value: templateValue },
        ],
      };
    });
  }

  function buildDraft(): FactoryProjectGroup | null {
    const cleanName = name.trim();
    if (!cleanName) {
      setFormError("请填写项目组合名称");
      return null;
    }
    if (members.length === 0) {
      setFormError("请至少添加一个成员项目");
      return null;
    }
    if (members.length > MAX_PROJECT_GROUP_MEMBERS) {
      setFormError(`每个项目组合最多支持 ${MAX_PROJECT_GROUP_MEMBERS} 个项目`);
      return null;
    }

    const seenAliases = new Set<string>();
    const normalizedMembers: FactoryProjectGroupMember[] = [];

    for (let idx = 0; idx < members.length; idx += 1) {
      const member = members[idx]!;
      const cleanAlias = member.alias.trim();
      if (!cleanAlias) {
        setFormError(`第 ${idx + 1} 个成员项目的别名不能为空`);
        return null;
      }
      const aliasKey = cleanAlias.toLowerCase();
      if (seenAliases.has(aliasKey)) {
        setFormError(`项目别名「${cleanAlias}」重复，请为每个成员设置唯一别名`);
        return null;
      }
      seenAliases.add(aliasKey);

      const envTemplates: Record<string, string> = {};
      for (const rowItem of member.envTemplates) {
        const key = rowItem.key.trim();
        const value = rowItem.value.trim();
        if (!key && !value) continue;
        if (!key) {
          setFormError(`成员「${cleanAlias}」存在未填写变量名的环境变量`);
          return null;
        }
        if (!SAFE_ENV_KEY_RE.test(key)) {
          setFormError(`环境变量名「${key}」格式无效，需以字母或下划线开头，仅支持字母、数字与下划线`);
          return null;
        }
        if (FORBIDDEN_ENV_KEY_RE.test(key)) {
          setFormError(`环境变量名「${key}」为系统保留变量，不允许覆盖`);
          return null;
        }
        if (Object.prototype.hasOwnProperty.call(envTemplates, key)) {
          setFormError(`成员「${cleanAlias}」中环境变量「${key}」重复`);
          return null;
        }
        envTemplates[key] = value;
      }

      normalizedMembers.push({
        projectId: member.projectId,
        alias: cleanAlias,
        role: member.role,
        order: idx,
        ...(member.baseBranch.trim() ? { baseBranch: member.baseBranch.trim() } : {}),
        envTemplates,
      });
    }

    try {
      const parsed = FactoryProjectGroupSchema.parse({
        id: initial?.id ?? makeGroupId(cleanName, existingGroups),
        name: cleanName,
        description: description.trim(),
        members: normalizedMembers,
        previewEnvId: previewEnvId === UNSET_ENV_VALUE ? null : previewEnvId,
        stagingEnvId: stagingEnvId === UNSET_ENV_VALUE ? null : stagingEnvId,
        notes: notes.trim(),
      });
      setFormError(null);
      return parsed;
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "项目组合校验失败");
      return null;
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
        {initial ? `编辑项目组合 · ${initial.name}` : "新增项目组合"}
      </Text>

      <View style={{ gap: space.xs }}>
        <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>组合名称</Text>
        <TextInput
          accessibilityLabel="项目组合名称"
          value={name}
          onChangeText={(value) => {
            setName(value);
            if (formError) setFormError(null);
          }}
          maxLength={60}
          placeholder="例如：送检系统"
          placeholderTextColor={t.muted}
          editable={!readOnly}
          style={fieldStyle(theme)}
        />
      </View>

      <View style={{ gap: space.xs }}>
        <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>组合简介（可选）</Text>
        <TextInput
          accessibilityLabel="项目组合简介"
          value={description}
          onChangeText={setDescription}
          maxLength={240}
          placeholder="例如：送检后端 API 与管理端前端联动开发"
          placeholderTextColor={t.muted}
          editable={!readOnly}
          style={fieldStyle(theme)}
        />
      </View>

      <View style={{ gap: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>
              成员项目（{members.length}/{MAX_PROJECT_GROUP_MEMBERS}）
            </Text>
            <Text style={{ color: t.muted, fontSize: 11, lineHeight: 16 }}>
              按启动与部署顺序排列：上游后端放前面，下游前端可引用上游 Preview 地址。
            </Text>
          </View>
          <Button
            theme={theme}
            size="sm"
            variant="secondary"
            icon={pickerOpen ? "ChevronUp" : "Plus"}
            label={pickerOpen ? "收起项目列表" : "添加项目"}
            disabled={readOnly}
            onPress={() => setPickerOpen((prev) => !prev)}
          />
        </View>

        {pickerOpen ? (
          <View
            style={{
              backgroundColor: t.surface1,
              borderWidth: stroke.thin,
              borderColor: t.border,
              borderRadius: radius.medium,
              padding: 10,
              gap: space.sm,
            }}
          >
            {projectRefs.length > 4 ? (
              <SearchField
                theme={theme}
                value={projectSearch}
                onChangeText={setProjectSearch}
                placeholder="搜索项目名称或路径…"
                editable={!readOnly}
              />
            ) : null}

            {projectRefs.length === 0 ? (
              <Text style={{ color: t.muted, fontSize: font.small }}>
                当前主机暂无可用项目，请先在侧边栏添加项目目录。
              </Text>
            ) : filteredProjectRefs.length === 0 ? (
              <View style={row}>
                <Text style={{ color: t.muted, fontSize: font.small }}>
                  没有匹配「{projectSearch.trim()}」的项目。
                </Text>
                <Button
                  theme={theme}
                  size="sm"
                  variant="ghost"
                  label="清空搜索"
                  onPress={() => setProjectSearch("")}
                />
              </View>
            ) : (
              <View style={{ gap: space.xs }}>
                {filteredProjectRefs.map((ref) => (
                  <GroupProjectPickerRow
                    key={ref.key}
                    theme={theme}
                    projectRef={ref}
                    added={addedProjectIds.has(ref.id)}
                    disabled={readOnly || members.length >= MAX_PROJECT_GROUP_MEMBERS}
                    onAdd={handleAddMember}
                  />
                ))}
              </View>
            )}
          </View>
        ) : null}

        {members.length === 0 ? (
          <View
            style={{
              borderWidth: stroke.thin,
              borderColor: t.border,
              borderRadius: radius.medium,
              paddingHorizontal: 12,
              paddingVertical: 10,
              backgroundColor: t.surface1,
            }}
          >
            <Text style={{ color: t.muted, fontSize: font.small }}>
              尚未添加成员项目，请从上方列表中选择要加入组合的项目。
            </Text>
          </View>
        ) : (
          <View style={{ gap: space.sm }}>
            {members.map((member, index) => {
              const upstreamAliases = members
                .slice(0, index)
                .map((item) => item.alias.trim())
                .filter(Boolean);
              return (
                <View
                  key={member.projectId}
                  style={{
                    backgroundColor: t.surface1,
                    borderWidth: stroke.thin,
                    borderColor: t.border,
                    borderRadius: radius.medium,
                    padding: 12,
                    gap: space.sm,
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: space.xs,
                    }}
                  >
                    <MemberProjectHeader
                      theme={theme}
                      index={index}
                      projectId={member.projectId}
                      projectRef={projectRefById.get(member.projectId) ?? null}
                    />
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`上移成员 ${index + 1}`}
                        disabled={readOnly || index === 0}
                        onPress={() => moveMember(index, -1)}
                        style={({ pressed }) => ({
                          width: 28,
                          height: 28,
                          alignItems: "center",
                          justifyContent: "center",
                          borderRadius: radius.small,
                          borderWidth: stroke.thin,
                          borderColor: t.border,
                          backgroundColor: t.surface0,
                          opacity: readOnly || index === 0 ? 0.35 : pressed ? 0.72 : 1,
                        })}
                      >
                        <Icon name="ChevronUp" size={14} color={t.foreground} />
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`下移成员 ${index + 1}`}
                        disabled={readOnly || index === members.length - 1}
                        onPress={() => moveMember(index, 1)}
                        style={({ pressed }) => ({
                          width: 28,
                          height: 28,
                          alignItems: "center",
                          justifyContent: "center",
                          borderRadius: radius.small,
                          borderWidth: stroke.thin,
                          borderColor: t.border,
                          backgroundColor: t.surface0,
                          opacity: readOnly || index === members.length - 1 ? 0.35 : pressed ? 0.72 : 1,
                        })}
                      >
                        <Icon name="ChevronDown" size={14} color={t.foreground} />
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`移除成员 ${index + 1}`}
                        disabled={readOnly}
                        onPress={() => removeMember(index)}
                        style={({ pressed }) => ({
                          width: 28,
                          height: 28,
                          alignItems: "center",
                          justifyContent: "center",
                          borderRadius: radius.small,
                          borderWidth: stroke.thin,
                          borderColor: t.border,
                          backgroundColor: t.surface0,
                          opacity: readOnly ? 0.35 : pressed ? 0.72 : 1,
                        })}
                      >
                        <Icon name="Trash2" size={13} color={t.danger} />
                      </Pressable>
                    </View>
                  </View>

                  <View style={{ gap: space.xs }}>
                    <Text style={{ color: t.muted, fontSize: 11, fontWeight: "600" }}>角色</Text>
                    <View style={row}>
                      {FACTORY_REPO_ROLES.map((roleItem) => {
                        const selected = member.role === roleItem;
                        return (
                          <Pressable
                            key={roleItem}
                            accessibilityRole="button"
                            accessibilityState={{ selected }}
                            disabled={readOnly}
                            onPress={() =>
                              updateMember(index, (current) => ({ ...current, role: roleItem }))
                            }
                            style={({ pressed }) => ({
                              paddingHorizontal: 10,
                              paddingVertical: 5,
                              borderRadius: radius.small,
                              borderWidth: stroke.thin,
                              borderColor: selected ? t.foreground : t.border,
                              backgroundColor: selected ? t.foreground : t.surface0,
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
                              {FACTORY_REPO_ROLE_LABELS[roleItem]}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>

                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
                    <View style={{ flex: 1, minWidth: 140, gap: space.xs }}>
                      <Text style={{ color: t.muted, fontSize: 11, fontWeight: "600" }}>
                        别名（用于环境变量引用）
                      </Text>
                      <TextInput
                        accessibilityLabel={`成员 ${index + 1} 别名`}
                        value={member.alias}
                        onChangeText={(value) => {
                          updateMember(index, (current) => ({ ...current, alias: value }));
                          if (formError) setFormError(null);
                        }}
                        maxLength={32}
                        autoCapitalize="none"
                        autoCorrect={false}
                        placeholder="例如：backend"
                        placeholderTextColor={t.muted}
                        editable={!readOnly}
                        style={fieldStyle(theme)}
                      />
                    </View>
                    <View style={{ flex: 1, minWidth: 140, gap: space.xs }}>
                      <Text style={{ color: t.muted, fontSize: 11, fontWeight: "600" }}>
                        基线分支（可选）
                      </Text>
                      <TextInput
                        accessibilityLabel={`成员 ${index + 1} 基线分支`}
                        value={member.baseBranch}
                        onChangeText={(value) =>
                          updateMember(index, (current) => ({ ...current, baseBranch: value }))
                        }
                        maxLength={120}
                        autoCapitalize="none"
                        autoCorrect={false}
                        placeholder="留空使用默认分支"
                        placeholderTextColor={t.muted}
                        editable={!readOnly}
                        style={fieldStyle(theme)}
                      />
                    </View>
                  </View>

                  <View style={{ gap: space.xs }}>
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: space.sm,
                      }}
                    >
                      <Text style={{ color: t.muted, fontSize: 11, fontWeight: "600" }}>
                        环境变量模板（Preview 注入）
                      </Text>
                      <Button
                        theme={theme}
                        size="sm"
                        variant="ghost"
                        icon="Plus"
                        label="添加变量"
                        disabled={readOnly}
                        onPress={() => addEnvRow(index)}
                      />
                    </View>

                    {upstreamAliases.length > 0 ? (
                      <View style={{ gap: 4 }}>
                        <View style={row}>
                          {upstreamAliases.map((upstreamAlias) => {
                            const templateValue = `{{${upstreamAlias}.previewUrl}}`;
                            const existingRow = member.envTemplates.find(
                              (item) => item.value.trim() === templateValue,
                            );
                            const chipKey = existingRow?.key.trim() || resolveQuickInsertKey(member, upstreamAlias);
                            const inserted = Boolean(existingRow);
                            return (
                              <Pressable
                                key={upstreamAlias}
                                accessibilityRole="button"
                                accessibilityState={{ selected: inserted, disabled: readOnly || inserted }}
                                disabled={readOnly || inserted}
                                onPress={() => insertUpstreamPreviewTemplate(index, upstreamAlias)}
                                style={({ pressed }) => ({
                                  flexDirection: "row",
                                  alignItems: "center",
                                  gap: 4,
                                  paddingHorizontal: 8,
                                  paddingVertical: 4,
                                  borderRadius: radius.small,
                                  borderWidth: stroke.thin,
                                  borderColor: inserted ? t.success : t.border,
                                  backgroundColor: inserted ? t.tint(t.success) : t.surface0,
                                  opacity: readOnly ? 0.45 : inserted ? 0.85 : pressed ? 0.72 : 1,
                                })}
                              >
                                <Icon
                                  name={inserted ? "Check" : "Plus"}
                                  size={11}
                                  color={inserted ? t.success : t.accent}
                                />
                                <Text
                                  style={{
                                    color: inserted ? t.success : t.accent,
                                    fontSize: 11,
                                    fontWeight: "500",
                                  }}
                                >
                                  {`${chipKey}=${templateValue}`}
                                </Text>
                              </Pressable>
                            );
                          })}
                        </View>
                        <Text style={{ color: t.muted, fontSize: 11, lineHeight: 15 }}>
                          支持 {"{{别名.previewUrl}}"}、{"{{别名.host}}"}、{"{{别名.serviceHost}}"}；上游启动后也会自动注入 PASEO_PEER_&lt;别名&gt;_URL。
                        </Text>
                      </View>
                    ) : null}

                    {member.envTemplates.map((envRow, rowIdx) => (
                      <View
                        key={envRow.id}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: space.xs,
                          flexWrap: "wrap",
                        }}
                      >
                        <TextInput
                          accessibilityLabel={`成员 ${index + 1} 环境变量名 ${rowIdx + 1}`}
                          value={envRow.key}
                          onChangeText={(value) => {
                            updateEnvRow(index, envRow.id, { key: value });
                            if (formError) setFormError(null);
                          }}
                          autoCapitalize="none"
                          autoCorrect={false}
                          placeholder="VITE_API_BASE_URL"
                          placeholderTextColor={t.muted}
                          editable={!readOnly}
                          style={[fieldStyle(theme), { flex: 1, minWidth: 130 }]}
                        />
                        <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>=</Text>
                        <TextInput
                          accessibilityLabel={`成员 ${index + 1} 环境变量值 ${rowIdx + 1}`}
                          value={envRow.value}
                          onChangeText={(value) => {
                            updateEnvRow(index, envRow.id, { value });
                            if (formError) setFormError(null);
                          }}
                          autoCapitalize="none"
                          autoCorrect={false}
                          placeholder={
                            upstreamAliases[0]
                              ? `{{${upstreamAliases[0]}.previewUrl}}`
                              : "https://api.example.com"
                          }
                          placeholderTextColor={t.muted}
                          editable={!readOnly}
                          style={[fieldStyle(theme), { flex: 1.4, minWidth: 150 }]}
                        />
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`删除成员 ${index + 1} 环境变量 ${rowIdx + 1}`}
                          disabled={readOnly}
                          onPress={() => removeEnvRow(index, envRow.id)}
                          style={({ pressed }) => ({
                            width: 32,
                            height: 32,
                            alignItems: "center",
                            justifyContent: "center",
                            borderRadius: radius.small,
                            backgroundColor: t.surface0,
                            borderWidth: stroke.thin,
                            borderColor: t.border,
                            opacity: readOnly ? 0.35 : pressed ? 0.72 : 1,
                          })}
                        >
                          <Icon name="X" size={13} color={t.muted} />
                        </Pressable>
                      </View>
                    ))}
                  </View>
                </View>
              );
            })}
          </View>
        )}
      </View>

      <SettingsSelect
        label="默认 Preview 环境（可选）"
        hint={previewEnvs.length === 0 ? "可先在上方「Docker 环境」中配置 Preview 环境。" : undefined}
        value={previewEnvId}
        options={previewOptions}
        disabled={readOnly}
        onValueChange={setPreviewEnvId}
      />

      <SettingsSelect
        label="默认 Staging 环境（可选）"
        hint={stagingEnvs.length === 0 ? "可先在上方「Docker 环境」中配置 Staging 环境。" : undefined}
        value={stagingEnvId}
        options={stagingOptions}
        disabled={readOnly}
        onValueChange={setStagingEnvId}
      />

      <View style={{ gap: space.xs }}>
        <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>
          流水线说明（可选，自动传给规划与编码）
        </Text>
        <TextInput
          accessibilityLabel="项目组合补充说明"
          value={notes}
          onChangeText={setNotes}
          maxLength={400}
          placeholder="例如：后端先改 OpenAPI 契约并启动 Preview，前端同步联调"
          placeholderTextColor={t.muted}
          editable={!readOnly}
          style={fieldStyle(theme)}
        />
      </View>

      {formError ? <Notice theme={theme} tone="danger" message={formError} /> : null}

      <View style={{ ...row, justifyContent: "space-between" }}>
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
            保存组合
          </Text>
        </Pressable>
        <Button theme={theme} size="sm" variant="ghost" label="取消" onPress={onCancel} />
      </View>
    </View>
  );
}

function ProjectGroupsCard({
  theme,
  groups,
  dockerEnvs,
  projectRefs,
  readOnly,
  onAdd,
  onEdit,
  onDelete,
}: {
  theme: PluginSurfaceProps["theme"];
  groups: readonly FactoryProjectGroup[];
  dockerEnvs: readonly FactoryDockerEnv[];
  projectRefs: readonly ProjectRef[];
  readOnly: boolean;
  onAdd(): void;
  onEdit(group: FactoryProjectGroup): void;
  onDelete(groupId: string): void;
}) {
  const t = createUiTokens(theme);
  const projectRefById = useMemo(
    () => new Map(projectRefs.map((ref) => [ref.id, ref] as const)),
    [projectRefs],
  );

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
            多仓项目组合
          </Text>
          <Text style={{ color: t.muted, fontSize: 11, lineHeight: 16 }}>
            把前后端或多个关联仓库打包成预设，新建任务时可一键联动分支、顺序部署 Preview 与 PR。
          </Text>
        </View>
        <Button
          theme={theme}
          size="sm"
          variant="secondary"
          icon="Plus"
          label="新增项目组合"
          disabled={readOnly}
          onPress={onAdd}
        />
      </View>

      {groups.length === 0 ? (
        <View style={{ paddingHorizontal: 14, paddingVertical: 12 }}>
          <Text style={{ color: t.muted, fontSize: font.small }}>
            暂未配置项目组合预设
          </Text>
        </View>
      ) : (
        groups.map((group, idx) => {
          const orderedMembers = [...group.members].sort((left, right) => left.order - right.order);
          const envSummary = summarizeGroupEnvs(group, dockerEnvs);
          return (
            <View
              key={group.id}
              style={{
                paddingHorizontal: 14,
                paddingVertical: 11,
                borderTopWidth: idx > 0 ? stroke.thin : 0,
                borderTopColor: t.border,
                gap: 6,
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: space.sm,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flex: 1, minWidth: 0 }}>
                  <Icon name="Layers" size={14} color={t.muted} />
                  <Text
                    numberOfLines={1}
                    style={{ color: t.foreground, fontSize: 13, fontWeight: "700", flexShrink: 1 }}
                  >
                    {group.name}
                  </Text>
                  <Text style={{ color: t.muted, fontSize: 11 }}>
                    {orderedMembers.length} 个项目
                  </Text>
                </View>
                <View style={row}>
                  <Button
                    theme={theme}
                    size="sm"
                    variant="ghost"
                    label="编辑"
                    disabled={readOnly}
                    onPress={() => onEdit(group)}
                  />
                  <Button
                    theme={theme}
                    size="sm"
                    variant="ghost"
                    label="删除"
                    disabled={readOnly}
                    onPress={() => onDelete(group.id)}
                  />
                </View>
              </View>

              {group.description ? (
                <Text numberOfLines={2} style={{ color: t.muted, fontSize: 12, lineHeight: 17 }}>
                  {group.description}
                </Text>
              ) : null}

              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {orderedMembers.map((member) => (
                  <ProjectGroupMemberBadge
                    key={member.projectId}
                    theme={theme}
                    member={member}
                    projectRef={projectRefById.get(member.projectId) ?? null}
                  />
                ))}
              </View>

              <Text numberOfLines={1} style={{ color: t.muted, fontSize: 12 }}>
                {envSummary}
              </Text>
            </View>
          );
        })
      )}
    </View>
  );
}

function ProjectMvpEditor({ theme, projectRefs, entries, readOnly, save }: {
  theme: PluginTheme;
  projectRefs: readonly ProjectRef[];
  entries: FactoryProjectMvp[];
  readOnly: boolean;
  save: (id: string, previous: FactoryProjectMvp | undefined, next: FactoryProjectMvp | undefined, onSaved: () => void) => void;
}) {
  const t = createUiTokens(theme);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<{
    id: string; name: string; previous?: FactoryProjectMvp;
    loop: string; milestones: string; deferred: string; budget: string;
  } | null>(null);
  function select(id: string, name: string) {
    const previous = entries.find(entry => entry.projectId === id);
    setDraft({ id, name, previous, loop: previous?.loop ?? "", budget: previous?.budget ?? "",
      milestones: previous?.milestones.join("\n") ?? "", deferred: previous?.deferred.join("\n") ?? "" });
  }
  function submit(remove = false) {
    if (!draft) return;
    const lines = (text: string) => text.split("\n").map(line => line.trim()).filter(Boolean);
    save(draft.id, draft.previous, remove ? undefined : FactoryProjectMvpSchema.parse({
      projectId: draft.id, loop: draft.loop, milestones: lines(draft.milestones),
      deferred: lines(draft.deferred), budget: draft.budget.trim() || undefined,
    }), () => {
      setDraft(current => current === draft ? null : current);
      setOpen(false);
    });
  }
  return (
    <View style={{ gap: space.sm }}>
      <Text style={{ color: t.muted }}>确认后供该项目后续任务与 Bot 使用。需求和方案须引用闭环或一条里程碑。请勿填写凭据。</Text>
      {!draft ? (
        <>
          <Button theme={theme} label={open ? "收起项目" : "选择项目 · 已配置 " + entries.length}
            disabled={readOnly} onPress={() => setOpen(!open)} />
          {open && projectRefs.map(ref => (
            <GroupProjectPickerRow key={ref.id} theme={theme} projectRef={ref} disabled={readOnly} added={false} onAdd={select} />
          ))}
        </>
      ) : (
        <>
          <Text style={{ color: t.foreground, fontWeight: "600" }}>{draft.name}</Text>
          {([["loop", "真实使用闭环（必填）"], ["milestones", "里程碑（按优先级，每行一项）"],
            ["deferred", "推迟事项（每行一项）"], ["budget", "已有预算约束"]] as const).map(([key, label]) => (
            <View key={key} style={{ gap: space.xs }}>
              <Text style={{ color: t.muted }}>{label}</Text>
              <TextInput accessibilityLabel={label} value={draft[key]} maxLength={4000}
                multiline editable={!readOnly} style={fieldStyle(theme)}
                onChangeText={value => setDraft({ ...draft, [key]: value })} />
            </View>
          ))}
          <View style={row}>
            <Button theme={theme} label="确认项目 MVP" disabled={readOnly || !draft.loop.trim()} onPress={() => submit()} />
            {draft.previous && <Button theme={theme} label="移除项目 MVP" variant="ghost" disabled={readOnly} onPress={() => submit(true)} />}
            <Button theme={theme} label="取消" variant="ghost" onPress={() => setDraft(null)} />
          </View>
        </>
      )}
    </View>
  );
}

export function FactorySettingsScreen({ theme, host, layout }: PluginSurfaceProps) {
  const t = createUiTokens(theme);
  const toast = useToast();
  const feed = useFactoryFeed();
  const readRpc = useRpc(factorySettingsRpc.read);
  const settings = useSettings(factorySettings);
  const [pending, setPending] = useState<Partial<FactorySettings>[]>([]);
  const [editingEnv, setEditingEnv] = useState<FactoryDockerEnv | null>(null);
  const [creatingRole, setCreatingRole] = useState<FactoryDockerRole | null>(null);
  const [editingGroup, setEditingGroup] = useState<FactoryProjectGroup | null>(null);
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [probeById, setProbeById] = useState<Record<string, FactoryDockerProbeResult>>({});
  const [pollIntervalDraft, setPollIntervalDraft] = useState<string | null>(null);
  const [workspaceLabelDraft, setWorkspaceLabelDraft] = useState<string | null>(null);
  const [enqueue] = useState(() =>
    createSettingsQueue(setPending, (message) => toast.error(message)),
  );

  const hostId = host?.id ?? null;
  const allProjectsQuery = useMemo(
    () => ({
      where: (project: PluginProjectSnapshot) => !isBotWorkspaceProjectPath(project.rootPath),
      ...(hostId ? { hosts: [hostId] } : {}),
      orderBy: (left: PluginProjectSnapshot, right: PluginProjectSnapshot) =>
        left.displayName.localeCompare(right.displayName),
    }),
    [hostId],
  );
  const projectRefs = useVisibleProjects(allProjectsQuery);

  const values: FactorySettings =
    settings.status === "ready"
      ? pending.reduce(patchFactorySettings, settings.values)
      : DEFAULT_FACTORY_SETTINGS;
  const readOnly = feed.connectionState !== "connected" || Boolean(feed.error);

  function update(patch: Partial<FactorySettings>, projectEdit?: { id: string; previous?: FactoryProjectMvp; onSaved: () => void }) {
    if (settings.status !== "ready" || readOnly) return;
    void enqueue(patch, async (nextPatch) => {
      const latest = await readRpc({});
      if (latest.status !== "ready") {
        throw new Error(latest.error);
      }
      const current = FactorySettingsSchema.parse(latest.values);
      if (projectEdit) {
        const entries = current.projectMvps ?? [];
        if (JSON.stringify(entries.find(entry => entry.projectId === projectEdit.id)) !== JSON.stringify(projectEdit.previous))
          throw new Error("项目 MVP 已由其他会话变更，请重新打开核对");
        nextPatch = { projectMvps: [...entries.filter(entry => entry.projectId !== projectEdit.id),
          ...(nextPatch.projectMvps ?? []).filter(entry => entry.projectId === projectEdit.id)] };
      }
      const next = patchFactorySettings(current, nextPatch);
      const saved = await settings.save(next, latest.revision);
      if (!saved) {
        throw new Error("保存软件工厂设置失败，请重试");
      }
      projectEdit?.onSaved();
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

  function upsertProjectGroup(group: FactoryProjectGroup) {
    const exists = values.projectGroups.some((item) => item.id === group.id);
    const nextList = exists
      ? values.projectGroups.map((item) => (item.id === group.id ? group : item))
      : [...values.projectGroups, group];
    update({ projectGroups: nextList });
    setCreatingGroup(false);
    setEditingGroup(null);
  }

  function removeProjectGroup(groupId: string) {
    update({
      projectGroups: values.projectGroups.filter((item) => item.id !== groupId),
    });
    if (editingGroup?.id === groupId) {
      setEditingGroup(null);
    }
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
              <StatusDot theme={theme} tone={values.adaptiveRouting ? "info" : bindingOverview.isDualModel ? "success" : "muted"} size={6} />
              <Text style={{ color: t.muted, fontSize: font.small, flexShrink: 1 }}>
                {values.adaptiveRouting ? "自动岗位按任务选择，手动绑定固定岗位和档位。实际分配见任务调度记录。" : bindingOverview.summaryText}
                {values.adaptiveRouting && !bindingOverview.isDualModel && (values.slotProfileIds.reviewer || !bindingOverview.slots.reviewer)
                  ? " 默认组合提示：" + bindingOverview.summaryText : ""}
              </Text>
            </View>
            <SettingsCard>
              <SettingsSwitch
                label="智能选岗与推理升档"
                hint="对新任务生效。按难度起档，仅推理缺陷返工逐级提高，最高 XHigh。剩余额度低于 10% 时不升档，未指定档位的自动岗位最高 Medium，耗尽时停止派发。"
                value={values.adaptiveRouting}
                disabled={readOnly}
                onValueChange={(value) => update({ adaptiveRouting: value })}
              />
              <SettingsSwitch
                label="重大疑难任务加做顾问复核"
                hint="仅自动复核岗位生效。先由独立的 Plan 模式「顾问」检查假设，再由原复核岗位把关。缺少合适顾问会停止派发。"
                value={values.criticalAdvisor}
                disabled={readOnly || !values.adaptiveRouting || Boolean(values.slotProfileIds.reviewer)}
                onValueChange={(value) => update({ criticalAdvisor: value })}
              />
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
                  !values.adaptiveRouting && configured === null && resolvedProfile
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
              <SettingsSelect
                label="独立复核并行上限"
                hint="多验收项代码任务按项拆分独立复核分片并行核验，设为 1 时退回串行复核。"
                value={String(values.reviewConcurrency ?? FACTORY_DEFAULT_REVIEW_CONCURRENCY)}
                options={REVIEW_CONCURRENCY_OPTIONS}
                disabled={readOnly}
                onValueChange={(nextValue) => {
                  const parsed = FactorySettingsSchema.shape.reviewConcurrency.safeParse(Number(nextValue));
                  if (parsed.success) update({ reviewConcurrency: parsed.data });
                }}
              />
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

          <SettingsSection title="项目 MVP">
            <ProjectMvpEditor theme={theme} projectRefs={projectRefs} entries={values.projectMvps ?? []} readOnly={readOnly}
              save={(id, previous, next, onSaved) => update({ projectMvps: [
                ...(values.projectMvps ?? []).filter(entry => entry.projectId !== id), ...(next ? [next] : []),
              ] }, { id, previous, onSaved })} />
          </SettingsSection>

          <SettingsSection title="项目组合预设">
            {creatingGroup || editingGroup ? (
              <ProjectGroupEditor
                key={editingGroup?.id ?? "__new_group__"}
                theme={theme}
                hostId={hostId}
                initial={editingGroup}
                existingGroups={values.projectGroups}
                dockerEnvs={dockerEnvs}
                projectRefs={projectRefs}
                readOnly={readOnly}
                onSave={upsertProjectGroup}
                onCancel={() => {
                  setCreatingGroup(false);
                  setEditingGroup(null);
                }}
              />
            ) : null}

            <ProjectGroupsCard
              theme={theme}
              groups={values.projectGroups}
              dockerEnvs={dockerEnvs}
              projectRefs={projectRefs}
              readOnly={readOnly}
              onAdd={() => {
                setEditingGroup(null);
                setCreatingGroup(true);
              }}
              onEdit={(group) => {
                setCreatingGroup(false);
                setEditingGroup(group);
              }}
              onDelete={removeProjectGroup}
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
                hint="验收后清理通过安全检查的隔离工作树并归档工作区。「仅保留分支」会保留本地分支。"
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
                hint="任务启动后自动在工作区当前分栏打开进度面板。"
                value={values.autoOpenPanel}
                disabled={readOnly}
                onValueChange={(value) => update({ autoOpenPanel: value })}
              />
            </SettingsCard>
          </SettingsSection>
          <SettingsSection title="外部合并自动收尾">
            <SettingsCard>
              <SettingsSwitch
                label="自动收尾已在外部合并的 PR"
                hint="定期检查等待合并的 PR，通过安全校验后清理并完成任务。"
                value={values.autoFinalizeMergedPr ?? false}
                disabled={readOnly}
                onValueChange={(value) => update({ autoFinalizeMergedPr: value })}
              />
              <SettingsSwitch
                label="收尾时清理本地工厂分支"
                value={values.deleteLocalBranchOnMergedCleanup ?? true}
                disabled={readOnly}
                onValueChange={(value) => update({ deleteLocalBranchOnMergedCleanup: value })}
              />
              <SettingsSwitch
                label="自动归档已收尾的任务"
                value={values.autoArchiveOnExternalFinalize ?? true}
                disabled={readOnly}
                onValueChange={(value) => update({ autoArchiveOnExternalFinalize: value })}
              />
              <SettingsRow label="PR 检查间隔（60–1800 秒）">
                <TextInput
                  accessibilityLabel="PR 检查间隔（秒）"
                  value={pollIntervalDraft ?? String(values.prPollIntervalSeconds ?? 180)}
                  onChangeText={setPollIntervalDraft}
                  onBlur={() => {
                    if (pollIntervalDraft === null) return;
                    const parsed = FactorySettingsSchema.shape.prPollIntervalSeconds.safeParse(Number(pollIntervalDraft));
                    setPollIntervalDraft(null);
                    if (parsed.success) update({ prPollIntervalSeconds: parsed.data });
                    else toast.error("PR 检查间隔必须为 60–1800 秒的整数");
                  }}
                  keyboardType="number-pad"
                  editable={!readOnly}
                  style={fieldStyle(theme)}
                />
              </SettingsRow>
            </SettingsCard>
          </SettingsSection>
        </>
      )}
    </SettingsPage>
  );
}

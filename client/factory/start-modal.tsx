import { useVisibleProjects } from "../insights/projects";
import type { PluginProjectSnapshot, PluginTheme } from "@getpaseo/plugin";
import { useProject, type ProjectRef } from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  FACTORY_DOCKER_MODE_LABELS,
  FACTORY_REPO_ROLE_LABELS,
  FACTORY_STOP_ATS,
  FACTORY_STOP_AT_LABELS,
  resolveDockerEnvByRole,
  resolveProjectGroup,
  type FactoryProjectGroup,
  type FactoryRun,
  type FactoryStopAt,
} from "../../shared/factory";
import { isBotWorkspaceProjectPath } from "../bots/model";
import { Button, Notice, SearchField, row } from "../ui/primitives";
import { createUiTokens, fieldStyle, font, radius, space, stroke } from "../ui/tokens";
import { useFactoryFeed } from "./store";

export const MAX_MULTI_PROJECT_SELECTION = 8;
export const DEFAULT_FACTORY_START_STOP_AT: FactoryStopAt = "preview";

export type StartDeliverySelection = {
  isGit: boolean;
  autopilot: boolean;
  stopAt: FactoryStopAt;
  settingsAutoMergePr: boolean;
};

export type ResolvedStartDeliveryPayload = {
  executionKindHint?: "ops-local";
  autopilot: boolean;
  autoMergePr: boolean;
  stopAt?: FactoryStopAt;
};

export type StartDeliveryNotice = {
  tone: "muted" | "info" | "warning";
  message: string;
};

export function resolveStartDeliveryPayload({
  isGit,
  autopilot,
  stopAt,
  settingsAutoMergePr,
}: StartDeliverySelection): ResolvedStartDeliveryPayload {
  if (!isGit) {
    return {
      executionKindHint: "ops-local",
      autopilot: false,
      autoMergePr: false,
    };
  }
  if (!autopilot) {
    return {
      executionKindHint: undefined,
      autopilot: false,
      autoMergePr: false,
    };
  }
  const safeStopAt: FactoryStopAt = FACTORY_STOP_ATS.includes(stopAt)
    ? stopAt
    : DEFAULT_FACTORY_START_STOP_AT;
  return {
    executionKindHint: undefined,
    autopilot: true,
    stopAt: safeStopAt,
    autoMergePr: safeStopAt === "merge" && Boolean(settingsAutoMergePr),
  };
}

export function describeStartDeliveryPolicy({
  isNonGitOnly,
  autopilot,
  stopAt,
  settingsAutoMergePr,
}: {
  isNonGitOnly: boolean;
  autopilot: boolean;
  stopAt: FactoryStopAt;
  settingsAutoMergePr: boolean;
}): StartDeliveryNotice {
  if (isNonGitOnly) {
    return {
      tone: "muted",
      message:
        "当前仅选中非 Git 本地目录：将按运维/调研模式执行，不建分支、不推送也不创建 PR；流程不包含发布与部署。",
    };
  }
  if (!autopilot) {
    return {
      tone: "muted",
      message:
        "手动模式：按既有流程完成调查、编码、宿主检查与独立复核后停在验收待确认，由你手动交付；不包含发布与部署。",
    };
  }
  if (stopAt === "pr") {
    return {
      tone: "info",
      message:
        "已明确授权（PR 档）：按既有流程完成调查、编码、宿主检查与独立复核后，自动推送分支并创建 PR 后停住，不自动合并；不包含发布与部署。",
    };
  }
  if (stopAt === "merge") {
    if (!settingsAutoMergePr) {
      return {
        tone: "warning",
        message:
          "当前主机设置已关闭「自动合并 PR」：本次虽选择合并档，仍会按既有流程验证并创建 PR 后停住（autoMergePr=false），不会自动合并；不包含发布与部署。",
      };
    }
    return {
      tone: "warning",
      message:
        "已明确授权（合并档）：按既有流程完成调查、编码、宿主检查、独立复核、创建 PR 与 CI 门禁后，自动合并并清理现场；不包含发布与部署。",
    };
  }
  return {
    tone: "muted",
    message:
      "默认预览止步：按既有流程完成调查、编码、宿主检查、独立复核与预览更新后停住等待验收，不推送也不创建 PR；不包含发布与部署。",
  };
}

export function projectMatchesPickerQuery(
  project: Pick<PluginProjectSnapshot, "displayName" | "rootPath">,
  query: string,
): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystacks = [project.displayName.toLowerCase(), project.rootPath.toLowerCase()];
  return words.every((word) => haystacks.some((value) => value.includes(word)));
}

export function resolvePickerProjectSelection(
  selectedProjectId: string | null,
  availableProjectIds: readonly string[],
): {
  resolvedProjectId: string | null;
  invalidated: boolean;
} {
  if (selectedProjectId) {
    if (availableProjectIds.includes(selectedProjectId)) {
      return { resolvedProjectId: selectedProjectId, invalidated: false };
    }
    return { resolvedProjectId: null, invalidated: true };
  }
  if (availableProjectIds.length === 1) {
    return { resolvedProjectId: availableProjectIds[0] ?? null, invalidated: false };
  }
  return { resolvedProjectId: null, invalidated: false };
}

export function toggleProjectSelection(
  selectedIds: readonly string[],
  projectId: string,
  max: number = MAX_MULTI_PROJECT_SELECTION,
): string[] {
  const id = projectId.trim();
  if (!id) return [...selectedIds];
  if (selectedIds.includes(id)) {
    return selectedIds.filter((item) => item !== id);
  }
  const limit = Math.max(0, Math.floor(max));
  if (selectedIds.length >= limit) {
    return [...selectedIds];
  }
  return [...selectedIds, id];
}

export function moveProjectSelection(
  selectedIds: readonly string[],
  projectId: string,
  direction: -1 | 1,
): string[] {
  const index = selectedIds.indexOf(projectId);
  if (index === -1) return [...selectedIds];
  const targetIndex = index + direction;
  if (targetIndex < 0 || targetIndex >= selectedIds.length) return [...selectedIds];
  const next = [...selectedIds];
  const [moved] = next.splice(index, 1);
  next.splice(targetIndex, 0, moved!);
  return next;
}

export function resolveMultiProjectSelection(
  selectedProjectIds: readonly string[],
  availableProjectIds: readonly string[],
  max: number = MAX_MULTI_PROJECT_SELECTION,
): {
  resolvedProjectIds: string[];
  invalidated: boolean;
  missingProjectIds: string[];
} {
  const limit = Math.max(0, Math.floor(max));
  const uniqueSelected: string[] = [];
  const seen = new Set<string>();
  for (const id of selectedProjectIds) {
    if (id && !seen.has(id)) {
      seen.add(id);
      uniqueSelected.push(id);
    }
  }
  if (uniqueSelected.length > 0) {
    const availableSet = new Set(availableProjectIds);
    const resolvedProjectIds: string[] = [];
    const missingProjectIds: string[] = [];
    for (const id of uniqueSelected) {
      if (availableSet.has(id)) {
        if (resolvedProjectIds.length < limit) {
          resolvedProjectIds.push(id);
        }
      } else {
        missingProjectIds.push(id);
      }
    }
    return {
      resolvedProjectIds,
      invalidated: missingProjectIds.length > 0,
      missingProjectIds,
    };
  }
  if (availableProjectIds.length === 1 && limit >= 1) {
    return {
      resolvedProjectIds: [availableProjectIds[0]!],
      invalidated: false,
      missingProjectIds: [],
    };
  }
  return {
    resolvedProjectIds: [],
    invalidated: false,
    missingProjectIds: [],
  };
}

function SelectedProjectChip({
  theme,
  projectRef,
  index,
  total,
  roleLabel,
  disabled,
  onMoveEarlier,
  onMoveLater,
  onRemove,
}: {
  theme: PluginTheme;
  projectRef: ProjectRef;
  index: number;
  total: number;
  roleLabel?: string | null;
  disabled: boolean;
  onMoveEarlier(): void;
  onMoveLater(): void;
  onRemove(): void;
}) {
  const project = useProject(projectRef);
  const t = createUiTokens(theme);
  const isPrimary = index === 0;
  const displayName = project?.displayName ?? projectRef.id;

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.xs,
        paddingHorizontal: space.sm,
        paddingVertical: 4,
        borderRadius: radius.small,
        borderWidth: stroke.thin,
        borderColor: isPrimary ? t.foreground : t.border,
        backgroundColor: t.surface0,
        maxWidth: "100%",
      }}
    >
      <Text
        style={{
          color: isPrimary ? t.foreground : t.muted,
          fontSize: font.small,
          fontWeight: "600",
        }}
      >
        {isPrimary ? "#1 主" : `#${index + 1}`}
      </Text>
      <Text
        numberOfLines={1}
        style={{
          color: t.foreground,
          fontSize: font.small,
          fontWeight: isPrimary ? "600" : "500",
          flexShrink: 1,
        }}
      >
        {displayName}
      </Text>
      {roleLabel ? (
        <Text style={{ color: t.muted, fontSize: font.small }}>
          · {roleLabel}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`前移 #${index + 1}`}
          accessibilityState={{ disabled: disabled || index === 0 }}
          disabled={disabled || index === 0}
          onPress={onMoveEarlier}
          hitSlop={4}
          style={({ pressed }) => ({
            padding: 2,
            opacity: disabled || index === 0 ? 0.3 : pressed ? 0.65 : 1,
          })}
        >
          <Icon name="ChevronLeft" size={13} color={t.muted} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`后移 #${index + 1}`}
          accessibilityState={{ disabled: disabled || index >= total - 1 }}
          disabled={disabled || index >= total - 1}
          onPress={onMoveLater}
          hitSlop={4}
          style={({ pressed }) => ({
            padding: 2,
            opacity: disabled || index >= total - 1 ? 0.3 : pressed ? 0.65 : 1,
          })}
        >
          <Icon name="ChevronRight" size={13} color={t.muted} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`移除 #${index + 1}`}
          accessibilityState={{ disabled }}
          disabled={disabled}
          onPress={onRemove}
          hitSlop={4}
          style={({ pressed }) => ({
            padding: 2,
            opacity: disabled ? 0.3 : pressed ? 0.65 : 1,
          })}
        >
          <Icon name="X" size={13} color={t.muted} />
        </Pressable>
      </View>
    </View>
  );
}

function ProjectPickerRow({
  theme,
  projectRef,
  selectedIndex,
  roleLabel,
  disabled,
  atLimit,
  onToggle,
}: {
  theme: PluginTheme;
  projectRef: ProjectRef;
  selectedIndex: number;
  roleLabel?: string | null;
  disabled: boolean;
  atLimit: boolean;
  onToggle(projectId: string): void;
}) {
  const project = useProject(projectRef);
  const t = createUiTokens(theme);
  if (!project) return null;
  const isGit = project.kind === "git";
  const selected = selectedIndex >= 0;
  const rowDisabled = disabled || (!selected && atLimit);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected, disabled: rowDisabled }}
      disabled={rowDisabled}
      onPress={() => onToggle(projectRef.id)}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: space.sm,
        paddingHorizontal: space.md,
        paddingVertical: space.sm,
        minHeight: 46,
        borderRadius: radius.medium,
        borderWidth: stroke.thin,
        borderColor: selected ? t.foreground : t.border,
        backgroundColor: selected ? t.surface2 : pressed ? t.surface2 : t.surface0,
        opacity: rowDisabled ? 0.5 : 1,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flex: 1, minWidth: 0 }}>
        <Icon name={isGit ? "GitBranch" : "Folder"} size={14} color={selected ? t.foreground : t.muted} />
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text
            numberOfLines={1}
            style={{
              color: t.foreground,
              fontSize: font.body,
              fontWeight: selected ? "600" : "500",
            }}
          >
            {project.displayName}
          </Text>
          <Text numberOfLines={1} style={{ color: t.muted, fontSize: font.small }}>
            {project.rootPath}
          </Text>
        </View>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
        {roleLabel ? (
          <Text style={{ color: t.muted, fontSize: font.small }}>
            {roleLabel}
          </Text>
        ) : null}
        <Text style={{ color: t.muted, fontSize: font.small }}>
          {isGit ? "Git" : "本地目录"}
        </Text>
        {selected ? (
          <View
            style={{
              paddingHorizontal: 6,
              paddingVertical: 2,
              borderRadius: radius.small,
              backgroundColor: selectedIndex === 0 ? t.foreground : t.surface0,
              borderWidth: stroke.thin,
              borderColor: selectedIndex === 0 ? t.foreground : t.border,
            }}
          >
            <Text
              style={{
                color: selectedIndex === 0 ? t.surface0 : t.foreground,
                fontSize: font.small,
                fontWeight: "600",
              }}
            >
              {selectedIndex === 0 ? "#1 主" : `#${selectedIndex + 1}`}
            </Text>
          </View>
        ) : null}
        {selected ? <Icon name="Check" size={15} color={t.foreground} /> : null}
      </View>
    </Pressable>
  );
}

function SelectedProjectSubmitBar({
  baseline,
  permissions,
  theme,
  projectRef,
  selectedIds,
  anyGit,
  activeGroup,
  blockedReason,
  canSubmitForm,
  submitting,
  readOnly,
  onSubmit,
  onCancel,
}: {
  theme: PluginTheme;
  baseline: string;
  permissions: string;
  projectRef: ProjectRef;
  selectedIds: readonly string[];
  anyGit: boolean;
  activeGroup: FactoryProjectGroup | null;
  blockedReason?: string | null;
  canSubmitForm: boolean;
  submitting: boolean;
  readOnly: boolean;
  onSubmit(projectIds: readonly string[], isGit: boolean): void;
  onCancel(): void;
}) {
  const project = useProject(projectRef);
  const t = createUiTokens(theme);
  const isUnavailable = !project;
  const isGit = selectedIds.length > 1 ? anyGit : project?.kind === "git" || anyGit;
  const blocked = readOnly || submitting || isUnavailable || Boolean(blockedReason) || !canSubmitForm;

  return (
    <View style={{ gap: space.sm }}>
      {isUnavailable ? (
        <Notice theme={theme} tone="warning" message="所选项目当前不可用，请重新选择。" />
      ) : selectedIds.length > 1 ? (
        <Text style={{ color: t.muted, fontSize: font.small }}>
          {activeGroup
            ? `目标组合：${activeGroup.name} · 共 ${selectedIds.length} 个项目（主：${project.displayName} · ${isGit ? "多仓协同改动与联调" : "本地目录 · 运维/调研模式，不建分支"}）`
            : `目标项目：共 ${selectedIds.length} 个（主：${project.displayName} · ${isGit ? "多仓协同改动与联调" : "本地目录 · 运维/调研模式，不建分支"}）`}
        </Text>
      ) : (
        <Text style={{ color: t.muted, fontSize: font.small }}>
          目标项目：{project.displayName}（{isGit ? "支持代码改动与运维调研" : "本地目录 · 运维/调研模式，不建分支"}）
        </Text>
      )}
      {project && <Text selectable style={{ color: t.muted, fontSize: font.small }}>
        {project.rootPath} · {isGit ? "基线 " + (baseline.trim() || "项目默认分支") + " · 研发使用隔离工作树" : "本地目录"}
        {"\n"}岗位预设 · {permissions}
      </Text>}
      <View style={{ ...row, justifyContent: "flex-end" }}>
        <Button theme={theme} variant="ghost" label="取消" disabled={submitting} onPress={onCancel} />
        <Button
          theme={theme}
          variant="primary"
          label={submitting ? "正在启动…" : "开始调查"}
          busy={submitting}
          disabled={blocked}
          onPress={() => onSubmit(selectedIds, Boolean(isGit))}
        />
      </View>
    </View>
  );
}

function StartModalForm({
  theme,
  hostId,
  hostLabel,
  initialProjectId,
  readOnly,
  onClose,
  onStarted,
}: {
  theme: PluginTheme;
  hostId: string;
  hostLabel?: string;
  initialProjectId?: string | null;
  readOnly: boolean;
  onClose(): void;
  onStarted(run: FactoryRun): void;
}) {
  const t = createUiTokens(theme);
  const feed = useFactoryFeed();
  const toast = useToast();
  const [search, setSearch] = useState("");
  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>(() =>
    initialProjectId ? [initialProjectId] : [],
  );
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [selectedPreviewEnvId, setSelectedPreviewEnvId] = useState<string | null>(null);
  const [selectedStagingEnvId, setSelectedStagingEnvId] = useState<string | null>(null);
  const [autopilot, setAutopilot] = useState(true);
  const [stopAt, setStopAt] = useState<FactoryStopAt>(DEFAULT_FACTORY_START_STOP_AT);
  const [title, setTitle] = useState("");
  const [requirement, setRequirement] = useState("");
  const [baseBranch, setBaseBranch] = useState("");
  const [submitError, setSubmitError] = useState<string | null>(null);

  const allProjectsQuery = useMemo(
    () => ({
      hosts: [hostId],
      where: (project: PluginProjectSnapshot) =>
        selectedProjectIds.includes(project.ref.id) || !isBotWorkspaceProjectPath(project.rootPath),
      orderBy: (left: PluginProjectSnapshot, right: PluginProjectSnapshot) =>
        left.displayName.localeCompare(right.displayName),
    }),
    [hostId, selectedProjectIds],
  );
  const filteredProjectsQuery = useMemo(
    () => ({
      hosts: [hostId],
      where: (project: PluginProjectSnapshot) =>
        (selectedProjectIds.includes(project.ref.id) || !isBotWorkspaceProjectPath(project.rootPath)) &&
        projectMatchesPickerQuery(project, search),
      orderBy: (left: PluginProjectSnapshot, right: PluginProjectSnapshot) =>
        left.displayName.localeCompare(right.displayName),
    }),
    [hostId, search, selectedProjectIds],
  );
  const gitProjectsQuery = useMemo(
    () => ({
      hosts: [hostId],
      where: (project: PluginProjectSnapshot) => project.kind === "git",
    }),
    [hostId],
  );

  const allProjectRefs = useVisibleProjects(allProjectsQuery);
  const filteredProjectRefs = useVisibleProjects(filteredProjectsQuery);
  const gitProjectRefs = useVisibleProjects(gitProjectsQuery);
  const availableIds = useMemo(() => allProjectRefs.map((ref) => ref.id), [allProjectRefs]);
  const gitProjectIdSet = useMemo(() => new Set(gitProjectRefs.map((ref) => ref.id)), [gitProjectRefs]);
  const refById = useMemo(
    () => new Map(allProjectRefs.map((ref) => [ref.id, ref])),
    [allProjectRefs],
  );

  const projectGroups = feed.settings.projectGroups ?? [];
  const activeGroup = selectedGroupId ? resolveProjectGroup(feed.settings, selectedGroupId) : null;
  const { resolvedProjectIds, invalidated, missingProjectIds } = resolveMultiProjectSelection(
    selectedProjectIds,
    availableIds,
    MAX_MULTI_PROJECT_SELECTION,
  );
  const resolvedRefs = useMemo(
    () =>
      resolvedProjectIds
        .map((id) => refById.get(id))
        .filter((ref): ref is ProjectRef => Boolean(ref)),
    [resolvedProjectIds, refById],
  );
  const selectedIndexById = useMemo(
    () => new Map(resolvedProjectIds.map((id, index) => [id, index])),
    [resolvedProjectIds],
  );
  const roleLabelByProjectId = useMemo(() => {
    const map = new Map<string, string>();
    if (!activeGroup) return map;
    for (const member of activeGroup.members) {
      map.set(member.projectId, FACTORY_REPO_ROLE_LABELS[member.role] ?? member.role);
    }
    return map;
  }, [activeGroup]);

  const primaryRef = resolvedRefs[0] ?? null;
  const anySelectedIsGit = resolvedProjectIds.some((id) => gitProjectIdSet.has(id));
  const isNonGitOnly = resolvedProjectIds.length > 0 && !anySelectedIsGit;
  const atSelectionLimit = resolvedProjectIds.length >= MAX_MULTI_PROJECT_SELECTION;
  const activeGroupMissingMembers = Boolean(activeGroup && missingProjectIds.length > 0);

  const submitting = feed.starting;
  const disabled = readOnly || submitting;
  const gitControlsDisabled = disabled || isNonGitOnly;
  const deliveryPolicy = describeStartDeliveryPolicy({
    isNonGitOnly,
    autopilot,
    stopAt,
    settingsAutoMergePr: feed.settings.autoMergePr,
  });
  const hasRequirement = requirement.trim().length > 0;
  const previewEnvs = feed.settings.dockerEnvironments.filter((env) => env.role === "preview");
  const stagingEnvs = feed.settings.dockerEnvironments.filter((env) => env.role === "staging");
  const effectivePreviewEnvId =
    selectedPreviewEnvId !== null
      ? selectedPreviewEnvId
      : resolveDockerEnvByRole(feed.settings, "preview", activeGroup?.previewEnvId)?.id ?? "";
  const effectiveStagingEnvId =
    selectedStagingEnvId !== null
      ? selectedStagingEnvId
      : resolveDockerEnvByRole(feed.settings, "staging", activeGroup?.stagingEnvId)?.id ?? "";

  function handleSelectPreset(group: FactoryProjectGroup) {
    setSubmitError(null);
    if (activeGroup?.id === group.id) {
      setSelectedGroupId(null);
      setSelectedProjectIds([]);
      return;
    }
    const orderedIds = [...group.members]
      .sort((a, b) => a.order - b.order)
      .map((member) => member.projectId);
    setSelectedGroupId(group.id);
    setSelectedProjectIds(orderedIds);
  }

  function handleToggleProject(projectId: string) {
    setSelectedGroupId(null);
    setSelectedProjectIds(
      toggleProjectSelection(resolvedProjectIds, projectId, MAX_MULTI_PROJECT_SELECTION),
    );
    setSubmitError(null);
  }

  function handleMoveProject(projectId: string, direction: -1 | 1) {
    setSelectedGroupId(null);
    setSelectedProjectIds(moveProjectSelection(resolvedProjectIds, projectId, direction));
    setSubmitError(null);
  }

  async function handleStart(projectIds: readonly string[], isGit: boolean) {
    const primaryProjectId = projectIds[0];
    if (disabled || !hasRequirement || !primaryProjectId || activeGroupMissingMembers) return;
    setSubmitError(null);
    try {
      const targetPayload = activeGroup
        ? { projectId: primaryProjectId, projectGroupId: activeGroup.id }
        : projectIds.length > 1
          ? { projectId: primaryProjectId, projectIds: [...projectIds] }
          : { projectId: primaryProjectId };

      const delivery = resolveStartDeliveryPayload({
        isGit,
        autopilot,
        stopAt,
        settingsAutoMergePr: feed.settings.autoMergePr,
      });

      const run = await feed.startRun({
        ...targetPayload,
        title: title.trim() || undefined,
        requirement: requirement.trim(),
        baseBranch: isGit ? baseBranch.trim() || undefined : undefined,
        executionKindHint: delivery.executionKindHint,
        autopilot: delivery.autopilot,
        autoMergePr: delivery.autoMergePr,
        ...(delivery.stopAt ? { stopAt: delivery.stopAt } : {}),
        ...(previewEnvs.length > 0 ? { previewEnvId: effectivePreviewEnvId } : {}),
        ...(stagingEnvs.length > 0 ? { stagingEnvId: effectiveStagingEnvId } : {}),
      });
      toast.show("已交给负责人开始只读调查", { variant: "default", durationMs: 1800 });
      onStarted(run);
    } catch (error) {
      const message = error instanceof Error && error.message.trim() ? error.message : "启动任务失败";
      setSubmitError(message);
      toast.error(message);
    }
  }

  return (
    <View style={{ gap: space.md }}>
      <Text style={{ color: t.muted, fontSize: font.small, lineHeight: 19 }}>
        先只读调查，确认需要改代码时再自动创建独立 Worktree，运维/调研任务不建分支。
      </Text>

      {readOnly ? (
        <Notice
          theme={theme}
          tone="warning"
          message={
            hostLabel
              ? `目标主机「${hostLabel}」已断连或未就绪，暂时无法新建任务。`
              : "主机连接未就绪，暂时无法新建任务。"
          }
        />
      ) : null}

      {projectGroups.length > 0 ? (
        <View style={{ gap: space.xs }}>
          <View style={{ ...row, justifyContent: "space-between" }}>
            <Text style={{ color: t.foreground, fontSize: font.small, fontWeight: "600" }}>
              项目组合预设
            </Text>
            {activeGroup ? (
              <Text style={{ color: t.muted, fontSize: font.small }}>
                再次点击可取消组合
              </Text>
            ) : null}
          </View>
          <View style={row}>
            {projectGroups.map((group) => {
              const selected = activeGroup?.id === group.id;
              return (
                <Pressable
                  key={group.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected, disabled }}
                  disabled={disabled}
                  onPress={() => handleSelectPreset(group)}
                  style={({ pressed }) => ({
                    paddingHorizontal: 11,
                    paddingVertical: 6,
                    borderRadius: radius.small,
                    borderWidth: stroke.thin,
                    borderColor: selected ? t.foreground : t.border,
                    backgroundColor: selected ? t.foreground : t.surface1,
                    opacity: disabled ? 0.45 : pressed ? 0.8 : 1,
                  })}
                >
                  <Text
                    style={{
                      color: selected ? t.surface0 : t.foreground,
                      fontSize: font.small,
                      fontWeight: selected ? "600" : "400",
                    }}
                  >
                    {`${group.name}（${group.members.length}）`}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {activeGroup?.description ? (
            <Text style={{ color: t.muted, fontSize: font.small }}>
              {activeGroup.description}
            </Text>
          ) : null}
        </View>
      ) : null}

      <View style={{ gap: space.sm }}>
        <View style={{ ...row, justifyContent: "space-between" }}>
          <Text style={{ color: t.foreground, fontSize: font.small, fontWeight: "600" }}>
            选择项目
          </Text>
          <Text style={{ color: t.muted, fontSize: font.small }}>
            {resolvedRefs.length >= 2
              ? `已选 ${resolvedRefs.length}/${MAX_MULTI_PROJECT_SELECTION} · 共 ${allProjectRefs.length} 个项目`
              : allProjectRefs.length > 1
                ? `共 ${allProjectRefs.length} 个项目（可多选）`
                : `共 ${allProjectRefs.length} 个项目`}
          </Text>
        </View>

        {resolvedRefs.length >= 2 ? (
          <View
            style={{
              gap: space.xs,
              padding: space.sm,
              borderRadius: radius.medium,
              borderWidth: stroke.thin,
              borderColor: t.border,
              backgroundColor: t.surface1,
            }}
          >
            <View style={{ ...row, justifyContent: "space-between" }}>
              <Text style={{ color: t.muted, fontSize: font.small }}>
                {activeGroup
                  ? `组合「${activeGroup.name}」顺序（${resolvedRefs.length} 仓）`
                  : `已选项目顺序（${resolvedRefs.length} 仓 · 按部署/合并顺序）`}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="清空已选项目"
                disabled={disabled}
                onPress={() => {
                  setSelectedGroupId(null);
                  setSelectedProjectIds([]);
                  setSubmitError(null);
                }}
                style={({ pressed }) => ({
                  opacity: disabled ? 0.45 : pressed ? 0.7 : 1,
                })}
              >
                <Text style={{ color: t.muted, fontSize: font.small }}>清空</Text>
              </Pressable>
            </View>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
              {resolvedRefs.map((ref, index) => (
                <SelectedProjectChip
                  key={ref.key}
                  theme={theme}
                  projectRef={ref}
                  index={index}
                  total={resolvedRefs.length}
                  roleLabel={roleLabelByProjectId.get(ref.id)}
                  disabled={disabled}
                  onMoveEarlier={() => handleMoveProject(ref.id, -1)}
                  onMoveLater={() => handleMoveProject(ref.id, 1)}
                  onRemove={() => handleToggleProject(ref.id)}
                />
              ))}
            </View>
          </View>
        ) : null}

        {allProjectRefs.length > 4 ? (
          <SearchField
            theme={theme}
            value={search}
            onChangeText={setSearch}
            placeholder="搜索项目名称或路径…"
            editable={!disabled}
          />
        ) : null}

        {activeGroupMissingMembers ? (
          <Notice
            theme={theme}
            tone="warning"
            message={`项目组合「${activeGroup!.name}」中有 ${missingProjectIds.length} 个项目不在当前主机列表中，请先添加或改用手动选择。`}
          />
        ) : invalidated ? (
          <Notice
            theme={theme}
            tone="warning"
            message={
              resolvedProjectIds.length === 0
                ? "之前选中的项目已不在列表中，请重新选择。"
                : "部分已选项目已不在列表中，已仅保留可用项目。"
            }
          />
        ) : null}

        {allProjectRefs.length === 0 ? (
          <Text style={{ color: t.muted, fontSize: font.small }}>
            当前主机暂无可用项目，请先在侧边栏添加项目目录。
          </Text>
        ) : filteredProjectRefs.length === 0 ? (
          <View style={row}>
            <Text style={{ color: t.muted, fontSize: font.small }}>没有匹配「{search.trim()}」的项目。</Text>
            <Button theme={theme} size="sm" variant="ghost" label="清空搜索" onPress={() => setSearch("")} />
          </View>
        ) : (
          <View style={{ gap: space.xs }}>
            {filteredProjectRefs.map((ref) => (
              <ProjectPickerRow
                key={ref.key}
                theme={theme}
                projectRef={ref}
                selectedIndex={selectedIndexById.get(ref.id) ?? -1}
                roleLabel={roleLabelByProjectId.get(ref.id)}
                disabled={disabled}
                atLimit={atSelectionLimit}
                onToggle={handleToggleProject}
              />
            ))}
          </View>
        )}
      </View>

      <View style={{ gap: space.xs }}>
        <Text style={{ color: t.foreground, fontSize: font.small, fontWeight: "600" }}>
          想做什么
        </Text>
        <TextInput
          accessibilityLabel="任务需求"
          value={requirement}
          onChangeText={(value) => {
            setRequirement(value);
            if (submitError) setSubmitError(null);
          }}
          placeholder="写下目标、范围和希望达到的效果（支持代码改动与运维/调研）…"
          placeholderTextColor={t.muted}
          multiline
          editable={!disabled}
          style={[fieldStyle(theme), { minHeight: 104, textAlignVertical: "top" }]}
        />
      </View>

      <View style={{ gap: space.sm }}>
        <View style={{ gap: space.xs }}>
          <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "500" }}>
            标题（可选）
          </Text>
          <TextInput
            accessibilityLabel="任务标题"
            value={title}
            onChangeText={setTitle}
            maxLength={120}
            placeholder="留空自动生成"
            placeholderTextColor={t.muted}
            editable={!disabled}
            style={fieldStyle(theme)}
          />
        </View>

        <View style={{ gap: space.xs }}>
          <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "500" }}>
            基于哪个分支（可选，仅代码改动生效）
          </Text>
          <TextInput
            accessibilityLabel="基线分支"
            value={baseBranch}
            onChangeText={setBaseBranch}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="留空使用项目默认分支"
            placeholderTextColor={t.muted}
            editable={!disabled}
            style={fieldStyle(theme)}
          />
        </View>

        <View style={{ gap: space.xs }}>
          <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "500" }}>
            交付模式（仅代码改动生效）
          </Text>
          <View style={row}>
            {[
              { value: true, label: "自动流水线（按停止边界推进）" },
              { value: false, label: "手动模式（仅跑到验收待确认）" },
            ].map((option) => {
              const selected = autopilot === option.value;
              return (
                <Pressable
                  key={option.value ? "autopilot" : "manual"}
                  accessibilityRole="button"
                  accessibilityState={{ selected, disabled: gitControlsDisabled }}
                  disabled={gitControlsDisabled}
                  onPress={() => {
                    setAutopilot(option.value);
                    if (!option.value) {
                      setStopAt(DEFAULT_FACTORY_START_STOP_AT);
                    }
                  }}
                  style={({ pressed }) => ({
                    paddingHorizontal: 11,
                    paddingVertical: 6,
                    borderRadius: radius.small,
                    borderWidth: stroke.thin,
                    borderColor: selected ? t.foreground : t.border,
                    backgroundColor: selected ? t.foreground : t.surface1,
                    opacity: gitControlsDisabled ? 0.45 : pressed ? 0.8 : 1,
                  })}
                >
                  <Text
                    style={{
                      color: selected ? t.surface0 : t.foreground,
                      fontSize: font.small,
                      fontWeight: selected ? "600" : "400",
                    }}
                  >
                    {option.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {autopilot ? (
            <View style={{ gap: space.xs, paddingTop: space.xs }}>
              <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "500" }}>
                停止边界与授权范围（默认预览止步，不绕过既有验证与复核，不含发布部署）
              </Text>
              <View style={row}>
                {FACTORY_STOP_ATS.map((candidate) => {
                  const selected = stopAt === candidate;
                  const label =
                    candidate === DEFAULT_FACTORY_START_STOP_AT
                      ? `${FACTORY_STOP_AT_LABELS[candidate]}（默认）`
                      : FACTORY_STOP_AT_LABELS[candidate];
                  const accessibilityLabel =
                    candidate === "preview"
                      ? "停止边界：预览后停住（默认）"
                      : candidate === "pr"
                        ? "停止边界：创建 PR 后停住（明确授权推送并建 PR）"
                        : "停止边界：自动合并并清理（明确授权自动合并）";
                  return (
                    <Pressable
                      key={candidate}
                      accessibilityRole="button"
                      accessibilityLabel={accessibilityLabel}
                      accessibilityState={{ selected, disabled: gitControlsDisabled }}
                      disabled={gitControlsDisabled}
                      onPress={() => setStopAt(candidate)}
                      style={({ pressed }) => ({
                        paddingHorizontal: 11,
                        paddingVertical: 6,
                        borderRadius: radius.small,
                        borderWidth: stroke.thin,
                        borderColor: selected ? t.foreground : t.border,
                        backgroundColor: selected ? t.foreground : t.surface1,
                        opacity: gitControlsDisabled ? 0.45 : pressed ? 0.8 : 1,
                      })}
                    >
                      <Text
                        style={{
                          color: selected ? t.surface0 : t.foreground,
                          fontSize: font.small,
                          fontWeight: selected ? "600" : "400",
                        }}
                      >
                        {label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          <Notice theme={theme} tone={deliveryPolicy.tone} message={deliveryPolicy.message} />
        </View>

        {previewEnvs.length > 0 ? (
          <View style={{ gap: space.xs }}>
            <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "500" }}>
              Preview 实时预览环境（每次改动自动更新）
            </Text>
            <View style={row}>
              {[
                { id: "", label: "不启用" },
                ...previewEnvs.map((env) => ({
                  id: env.id,
                  label: `${env.name} (${env.mode === "ssh" && env.sshHost ? env.sshHost : FACTORY_DOCKER_MODE_LABELS[env.mode]})`,
                })),
              ].map((option) => {
                const selected = effectivePreviewEnvId === option.id;
                return (
                  <Pressable
                    key={option.id || "__no_preview__"}
                    accessibilityRole="button"
                    accessibilityState={{ selected, disabled }}
                    disabled={disabled}
                    onPress={() => setSelectedPreviewEnvId(option.id)}
                    style={({ pressed }) => ({
                      paddingHorizontal: 11,
                      paddingVertical: 6,
                      borderRadius: radius.small,
                      borderWidth: stroke.thin,
                      borderColor: selected ? t.foreground : t.border,
                      backgroundColor: selected ? t.foreground : t.surface1,
                      opacity: disabled ? 0.45 : pressed ? 0.8 : 1,
                    })}
                  >
                    <Text
                      style={{
                        color: selected ? t.surface0 : t.foreground,
                        fontSize: font.small,
                        fontWeight: selected ? "600" : "400",
                      }}
                    >
                      {option.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        {stagingEnvs.length > 0 ? (
          <View style={{ gap: space.xs }}>
            <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "500" }}>
              Staging 稳定测试环境（稳定后手动发布）
            </Text>
            <View style={row}>
              {[
                { id: "", label: "不绑定" },
                ...stagingEnvs.map((env) => ({
                  id: env.id,
                  label: `${env.name} (${env.mode === "ssh" && env.sshHost ? env.sshHost : FACTORY_DOCKER_MODE_LABELS[env.mode]})`,
                })),
              ].map((option) => {
                const selected = effectiveStagingEnvId === option.id;
                return (
                  <Pressable
                    key={option.id || "__no_staging__"}
                    accessibilityRole="button"
                    accessibilityState={{ selected, disabled }}
                    disabled={disabled}
                    onPress={() => setSelectedStagingEnvId(option.id)}
                    style={({ pressed }) => ({
                      paddingHorizontal: 11,
                      paddingVertical: 6,
                      borderRadius: radius.small,
                      borderWidth: stroke.thin,
                      borderColor: selected ? t.foreground : t.border,
                      backgroundColor: selected ? t.foreground : t.surface1,
                      opacity: disabled ? 0.45 : pressed ? 0.8 : 1,
                    })}
                  >
                    <Text
                      style={{
                        color: selected ? t.surface0 : t.foreground,
                        fontSize: font.small,
                        fontWeight: selected ? "600" : "400",
                      }}
                    >
                      {option.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}
      </View>

      {submitError ? <Notice theme={theme} tone="danger" message={submitError} /> : null}

      {primaryRef ? (
        <SelectedProjectSubmitBar
          baseline={baseBranch}
          permissions={(["planner", "builder", "reviewer"] as const).map((slot, i) => {
            const profile = feed.profiles.find(item => item.id === feed.slotBindings[slot]);
            return ["规划", "实现", "复核"][i] + " " + (profile ? profile.name + "/" + (profile.modeId || "默认") : "未配置");
          }).join(" · ")}
          theme={theme}
          projectRef={primaryRef}
          selectedIds={resolvedProjectIds}
          anyGit={anySelectedIsGit}
          activeGroup={activeGroup}
          blockedReason={activeGroupMissingMembers ? "missing-group-members" : null}
          canSubmitForm={hasRequirement}
          submitting={submitting}
          readOnly={readOnly}
          onSubmit={(projectIds, isGit) => void handleStart(projectIds, isGit)}
          onCancel={onClose}
        />
      ) : (
        <View style={{ ...row, justifyContent: "flex-end" }}>
          <Button theme={theme} variant="ghost" label="取消" disabled={submitting} onPress={onClose} />
          <Button
            theme={theme}
            variant="primary"
            label="开始调查"
            disabled
            onPress={() => {}}
          />
        </View>
      )}
    </View>
  );
}

export function FactoryStartModal({
  theme,
  hostId,
  hostLabel,
  open,
  initialProjectId,
  readOnly = false,
  onOpenChange,
  onStarted,
}: {
  theme: PluginTheme;
  hostId: string;
  hostLabel?: string;
  open: boolean;
  initialProjectId?: string | null;
  readOnly?: boolean;
  onOpenChange(open: boolean): void;
  onStarted(run: FactoryRun): void;
}) {
  return (
    <Modal title={hostLabel ? `新建任务 · ${hostLabel}` : "新建任务"} open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        {open ? (
          <StartModalForm
            key={`${hostId}:${initialProjectId ?? ""}`}
            theme={theme}
            hostId={hostId}
            hostLabel={hostLabel}
            initialProjectId={initialProjectId}
            readOnly={readOnly}
            onClose={() => onOpenChange(false)}
            onStarted={(run) => {
              onOpenChange(false);
              onStarted(run);
            }}
          />
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

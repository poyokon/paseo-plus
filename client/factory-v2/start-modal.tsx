import type { PluginProjectSnapshot, PluginTheme } from "@getpaseo/plugin";
import { useProject, useProjects, type ProjectRef } from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  FACTORY_V2_DOCKER_MODE_LABELS,
  resolveDockerEnvByRoleV2,
  type FactoryRunV2,
} from "../../shared/factory-v2";
import { Button, Notice, SearchField, row } from "../ui/primitives";
import { createUiTokens, fieldStyle, font, radius, space, stroke } from "../ui/tokens";
import { useFactoryV2Feed } from "./store";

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

function ProjectPickerRow({
  theme,
  projectRef,
  selected,
  disabled,
  onSelect,
}: {
  theme: PluginTheme;
  projectRef: ProjectRef;
  selected: boolean;
  disabled: boolean;
  onSelect(projectId: string): void;
}) {
  const project = useProject(projectRef);
  const t = createUiTokens(theme);
  if (!project) return null;
  const isGit = project.kind === "git";

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={() => onSelect(projectRef.id)}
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
        opacity: disabled ? 0.5 : 1,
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
        <Text style={{ color: t.muted, fontSize: font.small }}>
          {isGit ? "Git" : "本地目录"}
        </Text>
        {selected ? <Icon name="Check" size={15} color={t.foreground} /> : null}
      </View>
    </Pressable>
  );
}

function SelectedProjectSubmitBar({
  theme,
  projectRef,
  canSubmitForm,
  submitting,
  readOnly,
  onSubmit,
  onCancel,
}: {
  theme: PluginTheme;
  projectRef: ProjectRef;
  canSubmitForm: boolean;
  submitting: boolean;
  readOnly: boolean;
  onSubmit(projectId: string, isGit: boolean): void;
  onCancel(): void;
}) {
  const project = useProject(projectRef);
  const t = createUiTokens(theme);
  const isUnavailable = !project;
  const isGit = project?.kind === "git";
  const blocked = readOnly || submitting || isUnavailable || !canSubmitForm;

  return (
    <View style={{ gap: space.sm }}>
      {isUnavailable ? (
        <Notice theme={theme} tone="warning" message="所选项目当前不可用，请重新选择。" />
      ) : (
        <Text style={{ color: t.muted, fontSize: font.small }}>
          目标项目：{project.displayName}（{isGit ? "支持代码改动与运维调研" : "本地目录 · 运维/调研模式，不建分支"}）
        </Text>
      )}
      <View style={{ ...row, justifyContent: "flex-end" }}>
        <Button theme={theme} variant="ghost" label="取消" disabled={submitting} onPress={onCancel} />
        <Button
          theme={theme}
          variant="primary"
          label={submitting ? "正在启动…" : "开始调查"}
          busy={submitting}
          disabled={blocked}
          onPress={() => onSubmit(projectRef.id, Boolean(isGit))}
        />
      </View>
    </View>
  );
}

function StartModalForm({
  theme,
  hostId,
  initialProjectId,
  readOnly,
  onClose,
  onStarted,
}: {
  theme: PluginTheme;
  hostId: string;
  initialProjectId?: string | null;
  readOnly: boolean;
  onClose(): void;
  onStarted(run: FactoryRunV2): void;
}) {
  const t = createUiTokens(theme);
  const feed = useFactoryV2Feed();
  const toast = useToast();
  const [search, setSearch] = useState("");
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(initialProjectId ?? null);
  const [selectedPreviewEnvId, setSelectedPreviewEnvId] = useState<string | null>(null);
  const [selectedStagingEnvId, setSelectedStagingEnvId] = useState<string | null>(null);
  const [autopilot, setAutopilot] = useState(true);
  const [title, setTitle] = useState("");
  const [requirement, setRequirement] = useState("");
  const [baseBranch, setBaseBranch] = useState("");
  const [submitError, setSubmitError] = useState<string | null>(null);

  const allProjectsQuery = useMemo(
    () => ({
      hosts: [hostId],
      orderBy: (left: PluginProjectSnapshot, right: PluginProjectSnapshot) =>
        left.displayName.localeCompare(right.displayName),
    }),
    [hostId],
  );
  const filteredProjectsQuery = useMemo(
    () => ({
      hosts: [hostId],
      where: (project: PluginProjectSnapshot) => projectMatchesPickerQuery(project, search),
      orderBy: (left: PluginProjectSnapshot, right: PluginProjectSnapshot) =>
        left.displayName.localeCompare(right.displayName),
    }),
    [hostId, search],
  );

  const allProjectRefs = useProjects(allProjectsQuery);
  const filteredProjectRefs = useProjects(filteredProjectsQuery);
  const availableIds = useMemo(() => allProjectRefs.map((ref) => ref.id), [allProjectRefs]);
  const { resolvedProjectId, invalidated } = resolvePickerProjectSelection(selectedProjectId, availableIds);
  const selectedRef = resolvedProjectId
    ? allProjectRefs.find((ref) => ref.id === resolvedProjectId) ?? null
    : null;

  const submitting = feed.starting;
  const disabled = readOnly || submitting;
  const hasRequirement = requirement.trim().length > 0;
  const previewEnvs = feed.settings.dockerEnvironments.filter((env) => env.role === "preview");
  const stagingEnvs = feed.settings.dockerEnvironments.filter((env) => env.role === "staging");
  const effectivePreviewEnvId =
    selectedPreviewEnvId !== null
      ? selectedPreviewEnvId
      : resolveDockerEnvByRoleV2(feed.settings, "preview")?.id ?? "";
  const effectiveStagingEnvId =
    selectedStagingEnvId !== null
      ? selectedStagingEnvId
      : resolveDockerEnvByRoleV2(feed.settings, "staging")?.id ?? "";

  async function handleStart(projectId: string, isGit: boolean) {
    if (disabled || !hasRequirement) return;
    setSubmitError(null);
    try {
      const run = await feed.startRun({
        projectId,
        title: title.trim() || undefined,
        requirement: requirement.trim(),
        baseBranch: isGit ? baseBranch.trim() || undefined : undefined,
        executionKindHint: isGit ? undefined : "ops-local",
        autopilot: isGit ? autopilot : false,
        autoMergePr: isGit && autopilot ? feed.settings.autoMergePr : false,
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
        <Notice theme={theme} tone="warning" message="主机连接未就绪，暂时无法新建任务。" />
      ) : null}

      <View style={{ gap: space.sm }}>
        <View style={{ ...row, justifyContent: "space-between" }}>
          <Text style={{ color: t.foreground, fontSize: font.small, fontWeight: "600" }}>
            选择项目
          </Text>
          <Text style={{ color: t.muted, fontSize: font.small }}>
            共 {allProjectRefs.length} 个项目
          </Text>
        </View>

        {allProjectRefs.length > 4 ? (
          <SearchField
            theme={theme}
            value={search}
            onChangeText={setSearch}
            placeholder="搜索项目名称或路径…"
            editable={!disabled}
          />
        ) : null}

        {invalidated ? (
          <Notice
            theme={theme}
            tone="warning"
            message="之前选中的项目已不在列表中，请重新选择。"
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
                selected={ref.id === resolvedProjectId}
                disabled={disabled}
                onSelect={(id) => {
                  setSelectedProjectId(id);
                  setSubmitError(null);
                }}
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
              { value: true, label: "全自动交付（编码 → PR → 自动合并 → 清理）" },
              { value: false, label: "仅跑到验收待确认" },
            ].map((option) => {
              const selected = autopilot === option.value;
              return (
                <Pressable
                  key={option.value ? "autopilot" : "manual"}
                  accessibilityRole="button"
                  accessibilityState={{ selected, disabled }}
                  disabled={disabled}
                  onPress={() => setAutopilot(option.value)}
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
                  label: `${env.name} (${env.mode === "ssh" && env.sshHost ? env.sshHost : FACTORY_V2_DOCKER_MODE_LABELS[env.mode]})`,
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
                  label: `${env.name} (${env.mode === "ssh" && env.sshHost ? env.sshHost : FACTORY_V2_DOCKER_MODE_LABELS[env.mode]})`,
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

      {selectedRef ? (
        <SelectedProjectSubmitBar
          theme={theme}
          projectRef={selectedRef}
          canSubmitForm={hasRequirement}
          submitting={submitting}
          readOnly={readOnly}
          onSubmit={(projectId, isGit) => void handleStart(projectId, isGit)}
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

export function FactoryV2StartModal({
  theme,
  hostId,
  open,
  initialProjectId,
  readOnly = false,
  onOpenChange,
  onStarted,
}: {
  theme: PluginTheme;
  hostId: string;
  open: boolean;
  initialProjectId?: string | null;
  readOnly?: boolean;
  onOpenChange(open: boolean): void;
  onStarted(run: FactoryRunV2): void;
}) {
  return (
    <Modal title="新建任务" open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        {open ? (
          <StartModalForm
            key={`${hostId}:${initialProjectId ?? ""}`}
            theme={theme}
            hostId={hostId}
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

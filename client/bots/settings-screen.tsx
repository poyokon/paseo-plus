import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSwitch, SettingsInput, SettingsSection, useToast, type SettingsInputHandle } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { Text, View } from "react-native";
import { avatarKeyStatusRpc, saveAvatarKeyRpc, botsSettings, type BotsSettingsValues } from "../../shared/bots";
import { Button, ConfirmBar, Notice, SegmentedControl, row } from "../ui/primitives";
import { SettingsFeedback } from "../ui/settings-page";
import { font, space } from "../ui/tokens";
import { UpstreamSettings } from "./upstream-settings";
import { formatBotRpcError } from "./model";

export function avatarKeyStatusQueryKey(hostId: string) {
  return ["bots", "avatar-key-status", hostId] as const;
}

function AvatarKeySettings({ theme, hostId }: Pick<PluginSurfaceProps, "theme"> & { hostId: string }) {
  const getStatus = useRpc(avatarKeyStatusRpc);
  const save = useRpc(saveAvatarKeyRpc);
  const input = useRef<SettingsInputHandle | null>(null);
  const key = useRef("");
  const [filled, setFilled] = useState(false);
  const cache = useQueryClient();
  const queryKey = avatarKeyStatusQueryKey(hostId);
  const statusQuery = useQuery({ queryKey, queryFn: () => getStatus({}), retry: 1 });
  const source = statusQuery.data?.source;
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const toast = useToast();
  async function persist(clear: boolean) {
    if (busy || !source) return;
    if (!clear && !/^[!-~]{1,1024}$/.test(key.current)) {
      setError("请输入不含空格或换行的 API Key。");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const result = await save({ key: clear ? null : key.current });
      await cache.cancelQueries({ queryKey });
      cache.setQueryData(queryKey, result);
      key.current = "";
      input.current?.replaceText("");
      setFilled(false);
      toast.show(clear ? "已清除本机头像密钥" : "头像密钥已保存，立即生效", { variant: "success" });
    } catch {
      setError("密钥更新失败，请检查宿主机数据目录权限。");
    } finally {
      setConfirm(false);
      setBusy(false);
    }
  }

  const label = source === "saved" ? "已在本机保存" : source === "environment" ? "使用环境变量" :
    source === "none" ? "未配置" : "读取中…";
  return <SettingsSection title="AI 头像密钥">
    {statusQuery.isError && <Notice theme={theme} tone="warning" message="无法读取密钥状态。">
      <Button theme={theme} label="重试" onPress={() => void statusQuery.refetch()} />
    </Notice>}
    <SettingsCard>
      <SettingsInput ref={input} label={"OpenAI API Key · " + label}
        hint="保存在宿主机的用户私有文件中，优先于环境变量。每次生成可能产生费用。"
        initialValue="" placeholder={source === "saved" ? "输入新密钥以替换" : "sk-…"}
        secureTextEntry disabled={busy || !source}
        onChangeText={(text) => {
          key.current = text.trim();
          setFilled(!!key.current);
          setConfirm(false);
        }} />
      {confirm && source === "saved" ? (
        <View style={{ paddingHorizontal: space.lg, paddingVertical: space.md }}>
          <ConfirmBar theme={theme}
            message="清除本机保存的 AI 头像密钥？清除后将回退到环境变量或未配置状态。"
            label="确认清除密钥" disabled={busy}
            onConfirm={() => void persist(true)} onCancel={() => setConfirm(false)} />
        </View>
      ) : (
        <View style={{ ...row, justifyContent: "space-between", paddingHorizontal: space.lg, paddingVertical: space.md }}>
          <View style={row}>
            <Button theme={theme} label="保存头像密钥" variant="primary" busy={busy} showBusyIndicator
              disabled={busy || !filled || !source} onPress={() => void persist(false)} />
          </View>
          {source === "saved" && <View style={row}>
            <Button theme={theme} label="清除密钥" variant="danger" disabled={busy} onPress={() => setConfirm(true)} />
          </View>}
        </View>
      )}
      {!!error && <Notice theme={theme} tone="danger" message={error} />}
    </SettingsCard>
  </SettingsSection>;
}

export function BotsSettingsScreen({ theme, host }: PluginSurfaceProps) {
  return <BotsSettingsBody key={host.id} theme={theme} host={host} />;
}

function BotsSettingsBody({ theme, host }: Pick<PluginSurfaceProps, "theme" | "host">) {
  const settings = useSettings(botsSettings);
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<{
    revision: string;
    workspaceRoot: string;
    hideSidebarEntry: boolean;
    projectMode: BotsSettingsValues["projectMode"];
  }>();
  const saving = useRef(false);
  const workspaceInputRef = useRef<SettingsInputHandle | null>(null);
  const syncedRevisionRef = useRef<string | null>(null);
  const ignoringInputRef = useRef(false);

  const readyRevision = settings.status === "ready" ? settings.revision : null;
  const readyWorkspaceRoot = settings.status === "ready" ? settings.values.workspaceRoot : "";
  const readyProjectMode = settings.status === "ready" ? settings.values.projectMode : "shared";
  const isDirty = Boolean(
    draft &&
    settings.status === "ready" &&
    (draft.workspaceRoot !== readyWorkspaceRoot || draft.projectMode !== readyProjectMode ||
      draft.hideSidebarEntry !== settings.values.hideSidebarEntry),
  );

  const syncWorkspaceInput = useCallback((handle: SettingsInputHandle | null, text: string, revision: string | null) => {
    if (!handle || revision === null) return;
    syncedRevisionRef.current = revision;
    if (handle.getText() === text) return;
    ignoringInputRef.current = true;
    try {
      handle.replaceText(text);
    } finally {
      ignoringInputRef.current = false;
    }
  }, []);

  const bindWorkspaceInput = useCallback((handle: SettingsInputHandle | null) => {
    workspaceInputRef.current = handle;
    if (handle && readyRevision !== null && !isDirty && syncedRevisionRef.current !== readyRevision) {
      syncWorkspaceInput(handle, readyWorkspaceRoot, readyRevision);
    }
  }, [isDirty, readyRevision, readyWorkspaceRoot, syncWorkspaceInput]);

  if (settings.status !== "ready") {
    return <View style={{ width: "100%", paddingVertical: space.sm }}>
      <SettingsFeedback theme={theme} source={settings} />
    </View>;
  }

  const activeDraft = isDirty ? draft : undefined;
  const workspaceRoot = activeDraft ? activeDraft.workspaceRoot : settings.values.workspaceRoot;
  const projectMode = activeDraft ? activeDraft.projectMode : settings.values.projectMode;
  const hideSidebarEntry = activeDraft?.hideSidebarEntry ?? settings.values.hideSidebarEntry;
  const hasExternalUpdate = Boolean(activeDraft && activeDraft.revision !== settings.revision);

  const updateDraft = (patch: Partial<Pick<BotsSettingsValues, "workspaceRoot" | "projectMode" | "hideSidebarEntry">>) => {
    setError(null);
    const baseRevision = activeDraft?.revision ?? settings.revision;
    const nextWorkspaceRoot = patch.workspaceRoot ?? workspaceRoot;
    const nextHidden = patch.hideSidebarEntry ?? hideSidebarEntry;
    const nextProjectMode = patch.projectMode ?? projectMode;
    if (
      baseRevision === settings.revision &&
      nextWorkspaceRoot === settings.values.workspaceRoot &&
      nextHidden === settings.values.hideSidebarEntry &&
      nextProjectMode === settings.values.projectMode
    ) {
      setDraft(undefined);
      return;
    }
    setDraft({ revision: baseRevision, hideSidebarEntry: nextHidden, workspaceRoot: nextWorkspaceRoot, projectMode: nextProjectMode });
  };

  function reload() {
    setError(null);
    setDraft(undefined);
    syncWorkspaceInput(workspaceInputRef.current, readyWorkspaceRoot, readyRevision);
    void settings.reload();
  }

  async function save() {
    if (settings.status !== "ready" || settings.saving || saving.current) return;
    const payload: BotsSettingsValues = {
      ...settings.values,
      hideSidebarEntry,
      projectMode,
      workspaceRoot,
      projectId: settings.values.projectId,
    };
    const parsed = botsSettings.schema.safeParse(payload);
    if (!parsed.success) {
      setError("请检查设置项格式后重试。");
      return;
    }
    if (parsed.data.workspaceRoot && !parsed.data.workspaceRoot.startsWith("/")) {
      setError("默认工作区目录必须是宿主机上的绝对路径（以 / 开头）。");
      return;
    }
    setError(null);
    saving.current = true;
    try {
      const saveRevision = draft?.revision ?? settings.revision;
      if (await settings.save(parsed.data, saveRevision)) {
        setDraft(undefined);
        syncedRevisionRef.current = null;
        toast.show("已保存 Bot 设置", { variant: "success" });
      } else {
        setError("设置已在其他地方更新，请重新加载后重试。");
      }
    } catch (failure) {
      setError(formatBotRpcError(failure, "保存 Bot 设置失败，请稍后重试。"));
    } finally {
      saving.current = false;
    }
  }

  const errorMessage = error ?? (settings.saveError ? formatBotRpcError(settings.saveError, "保存 Bot 设置失败，请稍后重试。") : null);

  return <View style={{ width: "100%", gap: space.lg, paddingTop: space.sm, paddingBottom: 24 }}>
    <AvatarKeySettings theme={theme} hostId={host.id} />
    {hasExternalUpdate && <Notice theme={theme} tone="warning" message="设置已在其他位置更新，当前已保留你的未保存修改。">
      <Button theme={theme} label="放弃并重新加载" disabled={settings.saving} onPress={reload} />
    </Notice>}
    {errorMessage && <Notice theme={theme} tone="danger" message={errorMessage}>
      <Button theme={theme} label="重新加载" disabled={settings.saving} onPress={reload} />
    </Notice>}
    <SettingsSection title="Bot 设置">
      <SettingsCard>
        <SettingsSwitch label="隐藏旧 Plus Bots 入口" hint="同时隐藏左侧栏的旧 Bots 入口和新建工作区页的旧 Plus Bot 快捷入口。保留原版入口，仍可从命令中心打开「管理 Bots」。"
          value={hideSidebarEntry} disabled={settings.saving} onValueChange={value => updateDraft({ hideSidebarEntry: value })} />
        <View style={{ paddingHorizontal: space.lg, paddingTop: space.md, paddingBottom: space.xs }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small, lineHeight: 18 }}>
            在 Bots 面板内选择话题即可聊天，也可以按需切换到原生会话。
          </Text>
        </View>
        <View style={{ paddingHorizontal: space.lg, paddingVertical: space.sm, gap: space.xs }}>
          <Text style={{ color: theme.colors.foreground, fontSize: font.body, fontWeight: "500" }}>项目组织方式</Text>
          <View style={{ alignItems: "flex-start" }}>
            <SegmentedControl
              theme={theme}
              value={projectMode}
              options={[["shared", "统一共享项目（推荐）"], ["per_bot", "每个 Bot 独立项目"]]}
              onChange={(nextMode) => updateDraft({ projectMode: nextMode })}
            />
          </View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small, lineHeight: 18 }}>
            {projectMode === "shared"
              ? "所有 Bot 共用同一个项目目录，同时保留各自独立子目录与每话题独立工作区。"
              : "每个 Bot 在各自子目录下注册独立项目，适合按 Bot 区分原生项目。"}
          </Text>
        </View>
        <SettingsInput
          ref={bindWorkspaceInput}
          label="默认工作区目录"
          initialValue={workspaceRoot}
          placeholder="例如 /path/to/bots"
          hint="留空时自动存放在插件数据目录的 bot-workspaces/ 下。如需自定义，请填写宿主机上的绝对路径。"
          disabled={settings.saving}
          onChangeText={(nextRoot) => { if (!ignoringInputRef.current) updateDraft({ workspaceRoot: nextRoot }); }}
        />
        <View style={{ ...row, paddingHorizontal: space.lg, paddingVertical: space.md }}>
          <Button
            theme={theme}
            label={settings.saving ? "保存中…" : "保存 Bot 设置"}
            variant="primary"
            busy={settings.saving}
            disabled={!isDirty || settings.saving}
            onPress={() => void save()}
          />
          {isDirty && (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>有未保存的更改</Text>
          )}
        </View>
      </SettingsCard>
    </SettingsSection>
    <UpstreamSettings theme={theme} hostId={host.id} />
  </View>;
}

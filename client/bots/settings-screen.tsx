import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsInput, SettingsSection, useToast, type SettingsInputHandle } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { Text, View } from "react-native";
import { avatarKeyStatusRpc, saveAvatarKeyRpc, botsSettings, type BotsSettingsValues } from "../../shared/bots";
import { Button, Notice, SegmentedControl, row } from "../ui/primitives";
import { SettingsFeedback } from "../ui/settings-page";
import { font, space } from "../ui/tokens";
import { formatBotRpcError } from "./model";

function AvatarKeySettings({ theme }: Pick<PluginSurfaceProps, "theme">) {
  const getStatus = useRpc(avatarKeyStatusRpc);
  const save = useRpc(saveAvatarKeyRpc);
  const input = useRef<SettingsInputHandle | null>(null);
  const key = useRef("");
  const [filled, setFilled] = useState(false);
  const cache = useQueryClient();
  const queryKey = ["bots", "avatar-key-status"] as const;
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
  return <SettingsSection title="AI 生成头像 · 白色伙伴">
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
      <View style={{ ...row, padding: space.md }}>
        <Button theme={theme} label="保存密钥" variant="primary" disabled={busy || !filled || !source}
          onPress={() => void persist(false)} />
        {source === "saved" && <Button theme={theme} label={confirm ? "确认清除" : "清除密钥"}
          variant="danger" disabled={busy} onPress={() => confirm ? void persist(true) : setConfirm(true)} />}
        {confirm && <Button theme={theme} label="取消" disabled={busy} onPress={() => setConfirm(false)} />}
      </View>
      {!!error && <Notice theme={theme} tone="danger" message={error} />}
    </SettingsCard>
  </SettingsSection>;
}

export function BotsSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(botsSettings);
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<{
    revision: string;
    workspaceRoot: string;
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
    (draft.workspaceRoot !== readyWorkspaceRoot || draft.projectMode !== readyProjectMode),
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
  const hasExternalUpdate = Boolean(activeDraft && activeDraft.revision !== settings.revision);

  const updateDraft = (patch: Partial<{ workspaceRoot: string; projectMode: BotsSettingsValues["projectMode"] }>) => {
    setError(null);
    const baseRevision = activeDraft?.revision ?? settings.revision;
    const nextWorkspaceRoot = patch.workspaceRoot ?? workspaceRoot;
    const nextProjectMode = patch.projectMode ?? projectMode;
    if (
      baseRevision === settings.revision &&
      nextWorkspaceRoot === settings.values.workspaceRoot &&
      nextProjectMode === settings.values.projectMode
    ) {
      setDraft(undefined);
      return;
    }
    setDraft({ revision: baseRevision, workspaceRoot: nextWorkspaceRoot, projectMode: nextProjectMode });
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
      openMode: "native",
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
    {hasExternalUpdate && <Notice theme={theme} tone="warning" message="设置已在其他位置更新，当前已保留你的未保存修改。">
      <Button theme={theme} label="放弃并重新加载" disabled={settings.saving} onPress={reload} />
    </Notice>}
    {errorMessage && <Notice theme={theme} tone="danger" message={errorMessage}>
      <Button theme={theme} label="重新加载" disabled={settings.saving} onPress={reload} />
    </Notice>}
    <SettingsSection title="Bots 侧栏">
      <SettingsCard>
        <View style={{ padding: space.md, gap: space.sm }}>
          <Text style={{ color: theme.colors.foreground }}>显示的置顶 Bot 数量</Text>
          <SegmentedControl theme={theme} value={String(settings.values.companionLimit ?? 0)}
            options={[["0", "全部"], ...["1", "2", "3", "4", "5", "6"].map(n => [n, n] as const)]}
            disabled={settings.saving || isDirty} onChange={value => {
              const companionLimit = Number(value);
              if (saving.current || settings.saving || isDirty || companionLimit === (settings.values.companionLimit ?? 0)) return;
              setError(null);
              saving.current = true;
              const values = { ...settings.values };
              if (companionLimit) values.companionLimit = companionLimit;
              else delete values.companionLimit;
              void settings.save(values, settings.revision)
                .then(ok => { if (!ok) setError("Bot 数量保存失败，请重新加载后重试。"); })
                .catch(() => setError("无法保存 Bot 数量。"))
                .finally(() => { saving.current = false; });
            }} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>置顶的 Bot 会显示在「Bots」下方，点击即可继续最近的会话。</Text>
        </View>
      </SettingsCard>
    </SettingsSection>
    <AvatarKeySettings theme={theme} />
    <SettingsSection title="Bot 设置">
      <SettingsCard>
        <View style={{ paddingHorizontal: space.md, paddingTop: space.md, paddingBottom: space.xs }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small, lineHeight: 18 }}>
            从侧边栏「Bots」打开面板，选择 Bot 查看话题。点击话题可打开原生会话。
          </Text>
        </View>
        <View style={{ paddingHorizontal: space.md, paddingVertical: space.sm, gap: space.xs }}>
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
      </SettingsCard>
    </SettingsSection>
    <View style={{ ...row, alignItems: "center" }}>
      <Button
        theme={theme}
        label={settings.saving ? "保存中…" : "保存设置"}
        variant="primary"
        busy={settings.saving}
        disabled={!isDirty || settings.saving}
        onPress={() => void save()}
      />
      {isDirty && (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>有未保存的更改</Text>
      )}
    </View>
  </View>;
}

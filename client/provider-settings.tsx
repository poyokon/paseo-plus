import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { type AcpEntry, changeProvider, changeSchema, deepSeek, readProviders } from "../shared/providers";
import { Button, Notice, row } from "./ui/primitives";
import { SettingsPage } from "./ui/settings-page";
import { fieldStyle, space } from "./ui/tokens";

const icons = [
  { value: "default", label: "默认机器人" }, { value: "deepseek", label: "DeepSeek 鲸鱼" },
  { value: "custom", label: "自定义路径（桌面与 Web）" },
  { value: "terminal", label: "终端" }, { value: "spark", label: "星光" },
];
const empty: AcpEntry = { id: "", label: "", command: [""], models: [], icon: "default", enabled: false, keyVariable: "" };

function draftFor(provider: AcpEntry, revision: string, hasKey = false) {
  return { provider, revision, hasKey, creating: !provider.id, args: provider.command.slice(1).join("\n"),
    models: JSON.stringify(provider.models, null, 2), key: "", clear: false, removing: false };
}

export function ProviderSettings({ theme, host, layout }: PluginSurfaceProps) {
  const list = useRpc(readProviders);
  const save = useRpc(changeProvider);
  const toast = useToast();
  const cache = useQueryClient();
  const queryKey = ["paseo-plus", "acp", host.id];
  const query = useQuery({ queryKey, queryFn: () => list({}), retry: false });
  const [draft, edit] = useState<ReturnType<typeof draftFor>>();
  const [busy, setBusy] = useState(false);
  const data = query.data;
  const p = draft?.provider;
  function patch(value: Partial<AcpEntry>) {
    if (draft) edit({ ...draft, provider: { ...draft.provider, ...value } });
  }
  async function submit(remove = false) {
    if (!draft || !p || !data || busy) return;
    if (draft.creating && data.entries.some(e => e.provider.id === p.id)) return toast.error("此 ID 已存在");
    let models: unknown;
    if (!remove) {
      try { models = JSON.parse(draft.models.trim() || "[]"); }
      catch { return toast.error("请检查模型列表的 JSON 格式"); }
    }
    const parsed = changeSchema.safeParse(remove ? { action: "remove", id: p.id, revision: draft.revision } : {
      action: "save", revision: draft.revision, key: draft.clear ? null : draft.key || undefined,
      provider: { ...p, models, command: [p.command[0], ...draft.args.split("\n").filter(s => s.trim())] },
    });
    if (!parsed.success) return toast.error("请检查配置项 " + parsed.error.issues[0].path.join("."));
    setBusy(true);
    try {
      const result = await save(parsed.data);
      await cache.cancelQueries({ queryKey });
      cache.setQueryData(queryKey, result);
      edit(undefined);
      toast.show("已保存，重载 Paseo Plus 后生效", { variant: "success" });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "保存失败，请刷新后重试");
    } finally { setBusy(false); }
  }
  function field(label: string, value: string, onChangeText: (text: string) => void, height = 0, secret = false) {
    return <View style={{ gap: space.xs }}>
      <Text style={{ color: theme.colors.foreground }}>{label}</Text>
      <TextInput accessibilityLabel={label} value={value} onChangeText={onChangeText} autoCapitalize="none"
        autoCorrect={false} multiline={height > 0} secureTextEntry={secret} editable={!busy}
        style={{ ...fieldStyle(theme), ...(height ? { minHeight: height, textAlignVertical: "top" } : {}) }} />
    </View>;
  }
  return <SettingsPage theme={theme} layout={layout}>
    <Notice theme={theme} tone="warning" message="仅添加可信命令。启用后，主机会在发现模型或创建会话时运行该程序。已有同名 ACP 配置优先，停用或删除 Plus 条目不会更改本机配置。" />
    {data?.pending && <Notice theme={theme} tone="warning" message="有待生效的更改。请在会话空闲时执行 paseo plugin reload paseo-plus。" />}
    {!data && <Text style={{ color: theme.colors.foreground }}>{query.isError ? "无法读取提供商，请检查主机配置。" : "正在加载…"}</Text>}
    {!draft && <>
      <SettingsSection title="ACP 提供商">
        <SettingsCard>
          {data?.entries.map(({ provider, hasKey, local }) => <SettingsRow key={provider.id} label={provider.label}
            hint={[provider.id, local ? "本机配置优先" : local === null ? "本机配置未知" : provider.enabled ? "Plus 已启用" : "Plus 已停用",
              provider.models.length ? provider.models.length + " 个预设模型" : "自动发现模型"].join(" · ")}>
            <Button theme={theme} label="编辑" onPress={() => edit(draftFor(provider, data.revision, hasKey))} />
          </SettingsRow>)}
        </SettingsCard>
      </SettingsSection>
      <View style={row}>
        <Button theme={theme} label="添加提供商" variant="primary" disabled={!data} onPress={() => data && edit(draftFor(empty, data.revision))} />
        <Button theme={theme} label="刷新" onPress={() => void query.refetch()} />
      </View>
    </>}
    {draft && p && <>
      <SettingsSection title={draft.creating ? "新增 ACP 提供商" : p.id}>
        <SettingsCard>
          <SettingsSwitch label="在 Plus 中启用" value={p.enabled} onValueChange={enabled => patch({ enabled })} />
          <SettingsSelect label="图标" options={icons} value={p.icon} onValueChange={icon => patch({ icon: icon as AcpEntry["icon"] })} />
        </SettingsCard>
      </SettingsSection>
      {p.icon === "custom" && field("单色 SVG 路径（24 × 24，仅填 path 的 d 值）", p.glyph ?? "", glyph => patch({ glyph: glyph.trim() || undefined }), 80)}
      {draft.creating && field("唯一 ID（小写字母开头，可含数字和连字符）", p.id, id => patch({ id }))}
      {field("显示名称", p.label, label => patch({ label }))}
      {field("可执行文件名或绝对路径", p.command[0], command => patch({ command: [command] }))}
      {field("启动参数（每行一个，请勿填写密钥）", draft.args, args => edit({ ...draft, args }), 72)}
      {field('模型列表（留空自动发现，示例 [{"id":"fast","label":"Fast"}]）', draft.models, models => edit({ ...draft, models }), 150)}
      {field("密钥变量名（可选，以 _API_KEY 或 _TOKEN 结尾）", p.keyVariable, keyVariable => patch({ keyVariable }))}
      {!draft.clear && field(draft.hasKey ? "已保存密钥，留空保留" : "API Key（可选，仅保存在主机）", draft.key, key => edit({ ...draft, key }), 0, true)}
      {draft.hasKey && <SettingsSwitch label="保存时清除 Plus 密钥" value={draft.clear} onValueChange={clear => edit({ ...draft, clear, key: "" })} />}
      <View style={{ ...row, flexWrap: "wrap" }}>
        <Button theme={theme} label="保存" disabled={busy} variant="primary" onPress={() => void submit()} />
        <Button theme={theme} label="取消" disabled={busy} onPress={() => edit(undefined)} />
        {p.id === "dsh" && !draft.creating && <Button theme={theme} label="恢复内置预设" disabled={busy}
          onPress={() => edit(draftFor(deepSeek, draft.revision, draft.hasKey))} />}
        {!draft.creating && p.id !== "dsh" && <Button theme={theme} variant="danger" disabled={busy}
          label={draft.removing ? "确认删除条目和密钥" : "删除"} onPress={() => draft.removing ? void submit(true) : edit({ ...draft, removing: true })} />}
      </View>
    </>}
  </SettingsPage>;
}

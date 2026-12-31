import { useVisibleProjects } from "../insights/projects";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsInput, SettingsSection, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { Text, View } from "react-native";
import { BOT_DEFAULT_ACTIONS } from "../../shared/bots";
import { deleteUpstreamBindingRpc, saveUpstreamBindingRpc, upstreamBindingSchema, type UpstreamBinding } from "../../shared/upstream-bots";
import { Button, ConfirmBar, Notice, row } from "../ui/primitives";
import { font, space } from "../ui/tokens";
import { ProjectChoice } from "./bot-editor-modal";
import { BOT_ACTION_LABELS, BOT_AUTONOMY_LABELS } from "./model";
import { useUpstreamBots } from "./use-upstream";

type Props = { theme: PluginTheme; hostId: string };
const scopes = { home_only: "仅会话工作区", selected_projects: "指定项目", all_projects: "所有项目" } as const;

function toggle<T>(items: T[], item: T) {
  return items.includes(item) ? items.filter(value => value !== item) : [...items, item];
}

function BindingEditor({ theme, hostId, botId, binding, missing, refresh }: Props & {
  botId: string; binding?: UpstreamBinding; missing: boolean; refresh(): Promise<unknown>;
}) {
  const [draft, set] = useState<UpstreamBinding>(binding ?? {
    botId, enabled: false, scope: { mode: "home_only", projectIds: [] },
    autonomy: { mode: "report_only", allowedActions: [...BOT_DEFAULT_ACTIONS] }, agentMemorySpace: null,
  });
  const save = useRpc(saveUpstreamBindingRpc);
  const remove = useRpc(deleteUpstreamBindingRpc);
  const projects = useVisibleProjects({ hosts: [hostId] });
  const toast = useToast();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const lock = useRef(false);
  const { scope, autonomy } = draft;
  const label = { color: theme.colors.foreground, fontSize: font.body, fontWeight: "500" } as const;
  async function persist(deleting: boolean) {
    if (lock.current) return;
    const parsed = upstreamBindingSchema.safeParse(draft);
    if (!deleting && !parsed.success) return setError("请检查空间名称，仅允许文字、数字、点、下划线和连字符。");
    setError("");
    lock.current = true;
    setBusy(true);
    try {
      if (deleting) await remove({ botId });
      else if (parsed.success) await save(parsed.data);
      await refresh();
      toast.show(deleting ? "已移除 Plus 绑定" : "已保存 Plus 绑定", { variant: "success" });
    } catch {
      setError("绑定更新失败，请刷新列表并核对宿主机权限。");
    } finally {
      lock.current = false;
      setBusy(false);
      setConfirm(false);
    }
  }

  return <SettingsCard>
    {missing ? <Notice theme={theme} message="当前未发现这个原版 Bot，可移除保留的 Plus 绑定。" /> : <>
      <SettingsSwitch label="启用外挂适配" value={draft.enabled} disabled={busy}
        hint="只在 Plus 保存权限和空间设置。例行任务始终只读。"
        onValueChange={enabled => set({ ...draft, enabled })} />
      <View style={{ paddingHorizontal: space.lg, paddingVertical: space.sm, gap: space.sm }}>
        <Text style={label}>项目作用域</Text>
        <View style={row}>
          {(Object.keys(scopes) as Array<keyof typeof scopes>).map(mode =>
            <Button key={mode} theme={theme} size="sm" label={scopes[mode]} disabled={busy}
              selected={scope.mode === mode} onPress={() => set({ ...draft, scope: { ...scope, mode } })} />)}
        </View>
        {scope.mode === "selected_projects" && <View style={row}>
          {projects.map(project => <ProjectChoice key={project.key} reference={project} theme={theme}
            selected={scope.projectIds.includes(project.id)}
            onPress={() => !busy && set({ ...draft, scope: { ...scope, projectIds: toggle(scope.projectIds, project.id) } })} />)}
          {!scope.projectIds.length && <Text style={{ color: theme.colors.foregroundMuted }}>尚未授权项目</Text>}
        </View>}
        <Text style={label}>工厂自主权</Text>
        <View style={row}>
          {(Object.keys(BOT_AUTONOMY_LABELS) as Array<keyof typeof BOT_AUTONOMY_LABELS>).map(mode =>
            <Button key={mode} theme={theme} size="sm" label={BOT_AUTONOMY_LABELS[mode]} disabled={busy}
              selected={autonomy.mode === mode} onPress={() => set({ ...draft, autonomy: { ...autonomy, mode } })} />)}
        </View>
        <Text style={{ color: theme.colors.foregroundMuted }}>
          自动轮次按自主权模式和白名单执行。外部或不可逆操作须在手动轮次经用户明确确认。
        </Text>
        {autonomy.mode === "report_only" || autonomy.mode === "confirm_each_action"
          ? <Text style={{ color: theme.colors.foregroundMuted }}>此模式下，工厂写操作须由用户在手动轮次发起。</Text>
          : <>
            <Text style={label}>工厂操作白名单</Text>
            <View style={row}>
              {BOT_DEFAULT_ACTIONS.filter(action => action.startsWith("factory_")).map(action =>
                <Button key={action} theme={theme} size="sm" label={BOT_ACTION_LABELS[action]} disabled={busy}
                  selected={autonomy.allowedActions.includes(action)} onPress={() => set({ ...draft,
                    autonomy: { ...autonomy, allowedActions: toggle(autonomy.allowedActions, action) } })} />)}
            </View>
          </>}
      </View>
      <SettingsInput label="agent-memory 空间" placeholder="留空则不注入空间指引"
        initialValue={draft.agentMemorySpace ?? ""} disabled={busy}
        onChangeText={value => set(current => ({ ...current, agentMemorySpace: value.trim() || null }))} />
    </>}
    {confirm && binding ? (
      <View style={{ paddingHorizontal: space.lg, paddingVertical: space.md }}>
        <ConfirmBar theme={theme}
          message="移除当前原版 Bot 的 Plus 外挂绑定？原版 Bot 本身不会被删除。"
          label="确认移除绑定" disabled={busy}
          onConfirm={() => void persist(true)} onCancel={() => setConfirm(false)} />
      </View>
    ) : (
      <View style={{ ...row, justifyContent: "space-between", paddingHorizontal: space.lg, paddingVertical: space.md }}>
        {!missing && <View style={row}>
          <Button theme={theme} label="保存绑定" variant="primary" busy={busy} showBusyIndicator disabled={busy}
            onPress={() => void persist(false)} />
        </View>}
        {binding && <View style={row}>
          <Button theme={theme} label="移除绑定" variant="danger" disabled={busy} onPress={() => setConfirm(true)} />
        </View>}
      </View>
    )}
    {!!error && <Notice theme={theme} tone="danger" message={error} />}
  </SettingsCard>;
}

export function UpstreamSettings({ theme, hostId }: Props) {
  const query = useUpstreamBots(hostId);
  const [selected, select] = useState<string>();
  const { bots = [], bindings = [] } = query.data ?? {};
  const items = [...bots, ...bindings.filter(row => !bots.some(bot => bot.id === row.botId))
    .map(row => ({ id: row.botId, name: row.botId, provider: "未发现" }))];
  const binding = bindings.find(row => row.botId === selected);
  return <SettingsSection title="原版 paseo-bots 外挂适配">
    <View style={row}>
      {items.map(bot => <Button theme={theme} key={bot.id} size="sm" selected={selected === bot.id}
        label={[bot.name, bot.provider, bindings.find(row => row.botId === bot.id)?.enabled && "已启用"].filter(Boolean).join(" · ")}
        onPress={() => select(bot.id)} />)}
      <Button theme={theme} size="sm" label="刷新列表" disabled={query.isFetching} onPress={() => void query.refetch()} />
    </View>
    {query.isError ? <Notice theme={theme} tone="warning" message="无法读取原版 Bot 绑定，请刷新重试。" />
      : query.isPending ? <Notice theme={theme} message="正在读取原版 Bot…" />
      : !items.length ? <Notice theme={theme} message="未发现原版 Bot。" />
      : selected && items.some(item => item.id === selected) &&
        <BindingEditor key={JSON.stringify([hostId, selected, binding])} theme={theme} hostId={hostId} botId={selected}
          binding={binding} missing={!bots.some(bot => bot.id === selected)} refresh={query.refetch} />}
  </SettingsSection>;
}

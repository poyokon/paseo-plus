import { PANEL_HEADER_HEIGHT } from "./columns";
import { TaskWorkspaces, TaskUnreadBadge } from "./task-workspaces";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { FACTORY_SCREEN_ID } from "../../shared/factory";
import type { BotRecord } from "../../shared/bots";
import { useFactoryFeed } from "../factory/store";
import { Button, Card, SearchField } from "../ui/primitives";
import { useCommands } from "./Composer";
import { appendDraftText } from "./logic";
import { formatBotRpcError } from "./model";
import { botRuns } from "./identity";
import { BotPermissions, Fact, GroupTitle, InspectorPane, ProjectScope } from "./inspector-pane";
import { nativeTokens, useHover } from "./native";
import { useBotHandle, type Bots } from "./store";
import type { BotLauncher } from "./launch";

type Colors = PluginTheme["colors"];
const GROUPS = [
  { id: "Bot", sections: [
    { id: "profile", icon: "Bot", label: "身份与指令", keywords: "角色 人设 头像 语气" },
    { id: "model", icon: "Cpu", label: "模型与权限", keywords: "服务商 推理 模式 工具 授权 自主" },
    { id: "workspace", icon: "Folder", label: "项目与工作区", keywords: "作用域 目录 后台 可见" },
  ] },
  { id: "自动化", sections: [
    { id: "memory", icon: "Brain", label: "记忆", keywords: "注入 上下文" },
    { id: "schedules", icon: "Clock", label: "巡检", keywords: "定时 计划 通知" },
    { id: "tasks", icon: "Factory", label: "工厂任务", keywords: "运行 控制" },
  ] },
  { id: "聊天", sections: [
    { id: "commands", icon: "Terminal", label: "技能与命令", keywords: "斜杠 快捷 选择 skills" },
    { id: "threads", icon: "MessagesSquare", label: "话题与历史", keywords: "会话 改名 结束 交接" },
  ] },
] as const;
type SectionEntry = typeof GROUPS[number]["sections"][number];
const SECTIONS: readonly SectionEntry[] = GROUPS.flatMap(group => [...group.sections]);

export function BotPanel({ theme, bot, compact, hostId, store, launcher, activeThreadId, select, onEdit, onClose, openWorkspace, open }: {
  theme: PluginTheme; bot: BotRecord; compact: boolean; hostId: string; store: Bots; launcher: BotLauncher;
  activeThreadId?: string; select(id: string): void; onEdit(): void; onClose(): void; openWorkspace?(id: string): void; open?(id: string): void;
}) {
  const { colors } = theme;
  const [query, setQuery] = useState("");
  const [section, onSection] = useState<SectionEntry>();
  const feed = useFactoryFeed();
  const needle = query.trim().toLowerCase();
  const matches = SECTIONS.filter(entry => (entry.label + " " + entry.keywords).toLowerCase().includes(needle));
  const tab = section?.id;
  async function threadAction(run: () => Promise<unknown>) {
    try { await run(); }
    catch (error) { return formatBotRpcError(error); }
  }
  return <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
    <PanelHeader colors={colors} compact={compact} title={section?.label ?? bot.name}
      onBack={section ? () => onSection(undefined) : undefined} onClose={onClose} />
    {tab ? tab === "commands" ? (
      activeThreadId ? <CommandList key={JSON.stringify([hostId, bot.id, activeThreadId, bot.scope, bot.runtime, bot.chatWorkspace,
        bot.threads.find(thread => thread.agentId === activeThreadId)?.workspaceId ?? bot.activeWorkspaceId])}
        theme={theme} hostId={hostId} botId={bot.id} agentId={activeThreadId} store={store} launcher={launcher} close={onClose} />
        : <View style={{ padding: 12, gap: 10 }}>
          <GroupTitle theme={theme} title="可用技能与命令" />
          <Card theme={theme} compact>
            <Text style={{ color: colors.foregroundMuted }}>进入已有话题后，可读取服务商提供的命令和技能。</Text>
          </Card>
        </View>
    ) : tab === "model" || tab === "workspace" ?
      <ScrollView contentContainerStyle={{ padding: 12, gap: 10 }}>
        {tab === "model" ? <>
          <GroupTitle theme={theme} title="默认模型" />
          <Card theme={theme} compact>
            <Fact theme={theme} label="服务商" value={bot.runtime.provider} />
            <Fact theme={theme} label="模型" value={bot.runtime.model} />
            <Fact theme={theme} label="思考深度" value={bot.runtime.thinkingOptionId || "默认"} />
            <Fact theme={theme} label="会话权限模式" value={bot.runtime.modeId || "默认"} />
          </Card>
          <GroupTitle theme={theme} title="工厂工具与交接" />
          <Card theme={theme} compact><BotPermissions theme={theme} bot={bot} /></Card>
        </> : <>
          <GroupTitle theme={theme} title="项目范围" />
          <Card theme={theme} compact>
            <ProjectScope bot={bot} hostId={hostId} theme={theme} />
            <Fact theme={theme} label="默认工作区" value={bot.scope.defaultWorkspaceId ?? "Bot 专属工作区"} />
            <Fact theme={theme} label="新话题工作区" value={bot.chatWorkspace === "background" ? "后台工作区" : "可见工作区"} />
          </Card>
          <TaskWorkspaces theme={theme} botId={bot.id} open={openWorkspace} openAgent={open} />
        </>}
        <Button theme={theme} size="sm" icon="Pencil" label="编辑配置" onPress={onEdit} />
      </ScrollView>
      : <InspectorPane key={tab} section={tab} theme={theme} bot={bot} hostId={hostId} activeThreadId={activeThreadId ?? null}
        onEdit={onEdit} runs={botRuns(bot, feed.runs)} readHandoff={store.readHandoff} openAgent={open}
        onSelectThread={select} onCloseThread={agentId => threadAction(() => store.closeThread({ id: bot.id, agentId }))}
        onRenameThread={(agentId, title) => threadAction(() => store.renameThread({ id: bot.id, agentId, title }))}
        openRun={runId => launcher.openScreen({ screenId: FACTORY_SCREEN_ID, params: { runId } })} />
      : <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 12, gap: 12 }}>
        <SearchField theme={theme} value={query} onChangeText={setQuery} placeholder="搜索设置" accessibilityLabel="搜索设置" />
        {GROUPS.map(group => {
          const entries = group.sections.filter(entry => matches.includes(entry));
          return entries.length ? <View key={group.id} style={{ gap: 4 }}>
            <Text style={{ paddingLeft: 8, fontSize: 12, color: colors.foregroundMuted }}>{group.id}</Text>
            {entries.map(entry => <SectionRow key={entry.id} entry={entry} colors={colors} compact={compact}
              badge={entry.id === "workspace" ? <TaskUnreadBadge theme={theme} botId={bot.id} /> : null}
              label={entry.label} onPress={() => onSection(entry)} />)}
          </View> : null;
        })}
        {!matches.length && <Text style={{ color: colors.foregroundMuted }}>没有匹配的设置</Text>}
      </ScrollView>}
  </View>;
}

function CommandList({ theme, hostId, botId, agentId, store, launcher, close }: {
  theme: PluginTheme; hostId: string; botId: string; agentId: string; store: Bots; launcher: BotLauncher; close(): void;
}) {
  const handle = useBotHandle(agentId, hostId);
  const [query, search] = useState("");
  const [error, warn] = useState("");
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const authorize = useMemo(() => async () => {
    const result = await store.chat({ hostId, agentId, id: botId });
    if (result.status !== "ready" || result.agentId !== agentId) throw new Error("无法确认当前会话");
  }, [hostId, botId, agentId, store.chat]);
  const result = useCommands(handle?.id === agentId ? handle : null, authorize);
  const revision = launcher.revision();
  const needle = query.trim().toLowerCase();
  const matches = result?.commands.filter(c => [c.name, c.description, ...(c.aliases ?? [])]
    .some(value => value.toLowerCase().includes(needle))) ?? [];
  const hint = error || (handle?.id !== agentId ? "无法连接会话" : result?.error || (!result ? "正在读取命令…" :
    !matches.length ? "没有匹配的命令或技能" : "选择后填入输入框，确认后发送。"));
  return <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 10, padding: 12 }}>
    <SearchField theme={theme} value={query} onChangeText={search} placeholder="搜索技能与命令" accessibilityLabel="搜索技能与命令" />
    <Card theme={theme} compact><Text style={{ color: theme.colors.foregroundMuted }}>{hint}</Text></Card>
    {matches.slice(0, 100).map(item => <Card theme={theme} compact key={item.name}>
      <Button theme={theme} size="sm" variant="ghost" label={"/" + item.name} onPress={() => {
        if (!active.current || revision !== launcher.revision()) return;
        const reply = launcher.reply(hostId, botId, agentId);
        if (reply.busy || reply.uncertain) return warn("请先核对发送状态");
        if (item.kind !== "skill" && reply.text.trim()) return warn("普通命令需要放在开头，请先处理已有文字。");
        reply.text = appendDraftText(reply.text, "/" + item.name + " ");
        reply.publish();
        close();
      }} />
      <Text numberOfLines={3} style={{ color: theme.colors.foregroundMuted }}>{item.description}</Text>
    </Card>)}
  </ScrollView>;
}

function SectionRow({ colors, compact, entry, label, hint, badge, onPress }: { badge?: React.ReactNode; colors: Colors; compact: boolean; entry: SectionEntry; label: string; hint?: string; onPress(): void }) {
  const { hovered, hoverProps } = useHover();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      {...hoverProps}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: compact ? 36 : 28,
        paddingVertical: 4,
        paddingHorizontal: 8,
        borderRadius: 8,
        backgroundColor: hovered || pressed ? colors.surface1 : "transparent",
      })}
    >
      <Icon name={entry.icon} size={16} color={hovered ? colors.foreground : colors.foregroundMuted} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text numberOfLines={1} style={{ fontSize: 14, color: hovered ? colors.foreground : colors.foregroundMuted }}>
          {label}
        </Text>
        {hint ? (
          <Text numberOfLines={1} style={{ fontSize: 12, color: colors.foregroundMuted }}>
            {hint}
          </Text>
        ) : null}
      </View>
      {badge}
      <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
    </Pressable>
  );
}

function PanelHeader({ colors, compact, title, onBack, onClose }: { colors: Colors; compact: boolean; title: string; onBack?: () => void; onClose(): void }) {
  return (
    <View
      style={{
        height: PANEL_HEADER_HEIGHT,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: onBack ? 4 : compact ? 16 : 12,
        paddingRight: compact ? 8 : 4,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface0,
      }}
    >
      {onBack ? <HeaderButton colors={colors} compact={compact} icon="ArrowLeft" label={"返回设置"} iconSize={20} onPress={onBack} /> : null}
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: 14, fontWeight: compact ? "400" : "300", color: colors.foreground }}>
        {title}
      </Text>
      <HeaderButton colors={colors} compact={compact} icon="PanelRightClose" label={"关闭设置"} iconSize={18} onPress={onClose} />
    </View>
  );
}

function HeaderButton({ colors, compact, icon, label, iconSize, onPress }: { colors: Colors; compact: boolean; icon: string; label: string; iconSize: number; onPress(): void }) {
  const { hovered, hoverProps } = useHover();
  const box = compact ? 32 : 34;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={8}
      onPress={onPress}
      {...hoverProps}
      style={({ pressed }) => ({
        width: box,
        height: box,
        borderRadius: 8,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: hovered || pressed ? nativeTokens(colors).interactionHighlight : "transparent",
      })}
    >
      <Icon name={icon} size={iconSize} color={hovered ? colors.foreground : colors.foregroundMuted} />
    </Pressable>
  );
}

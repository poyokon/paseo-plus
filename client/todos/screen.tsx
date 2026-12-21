import { useAgent, useRpc, useSubscription, useWorkspaces, type PluginScreenProps, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { copyText, Icon, Modal, ScrollView, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { BotRecord } from "../../shared/bots";
import { deleteTodo, TODOS_SCREEN_ID, updateTodo, watchTodos, type Todo, type TodoSnapshot } from "../../shared/todos";
import type { BotLauncher } from "../bots/launch";
import { useBotList } from "../bots/store";
import { Button, Card, ConfirmBar, Notice, SearchField, SegmentedControl, row } from "../ui/primitives";
import { createUiTokens, font, radius, readableTextColor, space } from "../ui/tokens";
import { CaptureDialog, TodoEditor } from "./dialogs";
import { continuation, filterTodos, origin, resumeDraft, sources, states, type SourceFilter, type StateFilter } from "./model";

function useTodos() {
  const [snapshot, set] = useState<TodoSnapshot>();
  const subscription = useSubscription(watchTodos, {}, set);
  const error = subscription.status === "error" || subscription.status === "closed" ? "待办连接已中断，请重新打开。" : snapshot?.error;
  const todos = snapshot?.todos ?? [];
  return { todos, loading: !snapshot, error, count: todos.filter(t => t.status === "open").length };
}

export function TodosSidebarItem({ theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const { error, count } = useTodos();
  const t = createUiTokens(theme);
  return <SidebarRow label="待办" icon="ListChecks" active={currentScreen?.screenId === TODOS_SCREEN_ID}
    onPress={() => openScreen({ screenId: TODOS_SCREEN_ID })}
    trailing={error ? <Icon name="AlertCircle" color={t.danger} size={16} /> : count > 0 ?
      <Text accessibilityLabel={count + " 项待处理"} style={{ color: t.foreground, fontWeight: "700", fontSize: font.small,
        paddingHorizontal: space.sm, lineHeight: 20, borderRadius: radius.large, backgroundColor: t.accentSoft }}>{count}</Text> : null} />;
}

type PageProps = PluginScreenProps & { launcher: BotLauncher };
function TodoRow({ theme, todo, edit, bots, resume }: Pick<PageProps, "theme"> & {
  todo: Todo; edit(): void; bots: BotRecord[]; resume(bot?: BotRecord, copyOnly?: boolean): void;
}) {
  const [expanded, expand] = useState(false);
  const [deleting, confirm] = useState(false);
  const [choosing, choose] = useState(false);
  const update = useRpc(updateTodo);
  const remove = useRpc(deleteTodo);
  const toast = useToast();
  const t = createUiTokens(theme);
  const { id, title, status, pinned, source, note, summary, excerpt } = todo;
  const done = status === "done";
  const fail = () => toast.error("操作失败，请检查待办状态后重试。");
  const bot = bots.find(b => b.id === source.botId);
  return <Card theme={theme} compact tone={pinned ? "info" : undefined}>
    <View style={{ ...row, flexWrap: "nowrap" }}>
      <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: done }} accessibilityLabel={(done ? "重新打开 " : "完成 ") + title}
        onPress={() => void update({ id, changes: { status: done ? "open" : "done" } }).catch(fail)}
        style={{ width: 36, height: 40, alignItems: "center", justifyContent: "center" }}>
        <Icon name={done ? "CheckCircle" : "Circle"} size={21} color={done ? t.success : t.muted} />
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded }} style={{ flex: 1, minWidth: 0, gap: space.xs }}
        onPress={() => expand(!expanded)}>
        <Text style={{ fontSize: font.title, fontWeight: "600", color: done ? t.muted : t.foreground,
          textDecorationLine: done ? "line-through" : "none" }}>{title}</Text>
        <Text style={{ color: t.muted, fontSize: font.small }}>{origin(source)}</Text>
      </Pressable>
      <Button theme={theme} size="sm" label="" icon={pinned ? "PinOff" : "Pin"} variant="ghost" selected={pinned}
        accessibilityLabel={pinned ? "取消置顶" : "置顶"} onPress={() => void update({ id, changes: { pinned: !pinned } }).catch(fail)} />
    </View>
    {!!note && <Text selectable style={{ color: t.foreground, fontSize: font.body, lineHeight: 21 }}>{note}</Text>}
    {expanded && <>
      {!!summary && summary !== excerpt && <View style={{ gap: space.xs }}>
        <Text style={{ color: t.muted, fontSize: font.small }}>断点摘要</Text>
        <Text selectable style={{ color: t.foreground, lineHeight: 22 }}>{summary}</Text>
      </View>}
      {!!excerpt && <View style={{ backgroundColor: t.surface0, borderRadius: radius.medium, gap: space.sm, padding: space.md }}>
        <Text style={{ color: t.muted, fontSize: font.small }}>{summary === excerpt ? "断点摘要 · 脱敏摘录" : "脱敏摘录"}</Text>
        <Text selectable style={{ color: t.foreground, lineHeight: 21 }}>{excerpt}</Text>
      </View>}
      <View style={row}>
        <Button theme={theme} size="sm" label="复制续接提示词" icon="Copy" onPress={() => resume(undefined, true)} />
        <Button theme={theme} size="sm" label="删除" variant="danger" onPress={() => confirm(true)} />
      </View>
      {deleting && <ConfirmBar theme={theme} message="删除待办及断点记录？" label="确认删除"
        onCancel={() => confirm(false)} onConfirm={() => void remove({ id }).catch(fail)} />}
    </>}
    <View style={{ ...row, justifyContent: "space-between" }}>
      <View style={{ ...row, gap: space.xs }}>
        <Button theme={theme} size="sm" label={expanded ? "收起" : "详情"} icon={expanded ? "ChevronUp" : "ChevronDown"}
          variant="ghost" expanded={expanded} onPress={() => expand(!expanded)} />
        <Button theme={theme} size="sm" label="编辑" variant="ghost" onPress={edit} />
      </View>
      <Button theme={theme} size="sm" label="继续处理" icon="ArrowRight" onPress={() => {
        if (source.kind === "workspace" || bot) resume(bot);
        else choose(!choosing);
      }} />
    </View>
    {choosing && <View style={row}>
      <Text style={{ color: t.muted }}>{bot || !source.botId ? "选择 Bot" : "原 Bot 不可用，请选择其他 Bot"}</Text>
      {bots.length ? bots.map(b => <Button key={b.id} theme={theme} size="sm" label={b.name} onPress={() => resume(b)} />)
        : <Notice theme={theme} message="暂无可用 Bot，可在详情里复制提示词。" />}
    </View>}
  </Card>;
}

export function TodosScreen({ theme, host, layout, navigation, params, launcher }: PageProps) {
  const { todos, loading, count, error } = useTodos();
  const [state, setState] = useState<StateFilter>("open");
  const [kind, setKind] = useState<SourceFilter>("all");
  const [query, search] = useState("");
  const [editor, edit] = useState<Todo | "new">();
  const [manualCopy, showPrompt] = useState("");
  const [capture, setCapture] = useState(!!params.agentId);
  const agent = useAgent(params.agentId || "");
  const { snapshot } = useBotList();
  const bots = snapshot?.hostId === host.id ? snapshot.bots : [];
  const workspaces = useWorkspaces({ hosts: [host.id], where: w => !w.archivingAt });
  const toast = useToast();
  const t = createUiTokens(theme);
  const visible = filterTodos(todos, state, kind, query);
  const filters = { colors: { ...theme.colors, accent: readableTextColor(t.accent, t.surface1, t.surface2) } };
  function resume(todo: Todo, bot?: BotRecord, copyOnly = false) {
    if (bot) return resumeDraft(launcher, host.id, bot, todo);
    const { workspaceId, projectName } = todo.source;
    if (!copyOnly && workspaceId && navigation && workspaces.some(w => w.id === workspaceId)) {
      return navigation.openWorkspace({ workspaceId, serverId: host.id });
    }
    void copyText(continuation(todo)).then(() => toast.show("已复制续接提示词" +
      (projectName ? "，请在「" + projectName + "」中继续。" : ""), { variant: "success" }),
      () => showPrompt(continuation(todo)));
  }
  const reset = () => { setState("open"); setKind("all"); search(""); };
  return <ScrollView style={{ flex: 1, backgroundColor: t.surface0 }} keyboardShouldPersistTaps="handled"
    contentContainerStyle={{ alignItems: "center", padding: layout.compact ? space.md : space.xl }}>
    <View style={{ width: "100%", maxWidth: 840, gap: space.lg }}>
      <View style={{ ...row, justifyContent: "space-between" }}>
        <View style={{ gap: space.xs }}>
          <Text accessibilityRole="header" style={{ fontSize: font.heading, color: t.foreground, fontWeight: "700" }}>待办事项</Text>
          <Text style={{ color: t.muted, fontSize: font.small }}>{count} 项待处理 · {todos.length - count} 项已完成</Text>
        </View>
        <Button theme={theme} icon="Plus" label="新建待办" variant="primary" onPress={() => edit("new")} />
      </View>
      <SearchField theme={theme} value={query} onChangeText={search} placeholder="搜索标题、备注或断点" />
      <View style={{ ...row, justifyContent: "space-between" }}>
        <SegmentedControl<StateFilter> theme={filters} value={state} onChange={setState} options={states} />
        <SegmentedControl<SourceFilter> theme={filters} value={kind} onChange={setKind} options={sources} />
      </View>
      {error ? <Notice theme={theme} tone="danger" message={error} /> : loading ? <Notice theme={theme} message="正在读取待办…" />
        : !visible.length && <View style={{ paddingVertical: space.xxl, alignItems: "center", gap: space.md }}>
          <Icon name="ListChecks" color={t.accent} size={32} />
          <Text style={{ fontSize: font.title, fontWeight: "600", color: t.foreground }}>{todos.length ? "没有符合条件的待办" : "还没有待办"}</Text>
          {todos.length ? <Button theme={theme} label="重置筛选" size="sm" onPress={reset} />
            : <Text style={{ textAlign: "center", color: t.muted, lineHeight: 21 }}>在会话中输入 /todo 加一句备注，保存进展和下一步。</Text>}
        </View>}
      {visible.map(todo => <TodoRow key={todo.id} theme={theme} todo={todo} bots={bots} edit={() => edit(todo)}
        resume={(bot, copyOnly) => resume(todo, bot, copyOnly)} />)}
    </View>
    {editor && <TodoEditor theme={theme} hostId={host.id} bots={bots} todo={editor === "new" ? undefined : editor}
      close={() => edit(undefined)} onCreated={reset} />}
    {!!manualCopy && <Modal open title="复制续接提示词" onOpenChange={open => { if (!open) showPrompt(""); }}>
      <Modal.Content>
        <Notice theme={theme} message="剪贴板不可用，请选中下方提示词复制。" />
        <Text selectable style={{ color: t.foreground, lineHeight: 22 }}>{manualCopy}</Text>
      </Modal.Content>
    </Modal>}
    {capture && <CaptureDialog theme={theme} target={{ hostId: host.id, agentId: params.agentId, workspaceId: params.workspaceId,
      title: agent?.title || "未命名会话" }} close={() => setCapture(false)} />}
  </ScrollView>;
}

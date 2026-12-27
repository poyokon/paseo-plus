import { useAgent, useRpc, useSubscription, useWorkspaces, type PluginScreenProps, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { copyText, Icon, Modal, ScrollView, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { BotRecord } from "../../shared/bots";
import { decideTodoDeletion, watchTodoDeletions, type TodoDeletion, deleteTodo, TODOS_SCREEN_ID, updateTodo, watchTodos, type Todo, type TodoSnapshot } from "../../shared/todos";
import type { BotLauncher } from "../bots/launch";
import { useBotList } from "../bots/store";
import { todoExcerpt } from "../../shared/todo-text";
import { Segmented } from "../observatory/kit";
import { localTime } from "../observatory/local-time";
import { PREVIEW_SERVER_ID, previewThemes } from "../observatory/preview";
import { TodoOverview } from "./overview";
import { Button, ConfirmBar, Notice, SearchField, row } from "../ui/primitives";
import { createUiTokens, font, radius, readableSurfaceTheme, space } from "../ui/tokens";
import { QuickEdit, type QuickField, CaptureDialog, TodoEditor, type CaptureTarget } from "./dialogs";
import { continuation, groupTodos, origin, queryTodos, resumeAction, resumeDraft, states } from "./model";
import { useTodoView, ViewControls } from "./view";

function useTodos() {
  const [snapshot, set] = useState<TodoSnapshot>();
  const subscription = useSubscription(watchTodos, {}, set);
  const error = subscription.status === "error" || subscription.status === "closed" ? "待办连接已中断，请重新打开。" : snapshot?.error;
  const todos = snapshot?.todos ?? [];
  return { todos, loading: !snapshot, error, count: todos.filter(t => t.status !== "done" && t.status !== "canceled").length };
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

type PageProps = PluginScreenProps & { launcher: BotLauncher; initialCapture?: CaptureTarget; clearCapture(): void };
type ItemProps = Pick<PageProps, "theme" | "host"> & { todo: Todo; bots: BotRecord[] };
const statusIcons = { open: "Circle", in_progress: "Clock", blocked: "AlertCircle", done: "CheckCircle", canceled: "XCircle" };

function TodoRow({ theme, todo, bots, host, compact, selected, open }: ItemProps & {
  compact: boolean; selected?: boolean; open?(): void;
}) {
  const [field, select] = useState<QuickField>();
  const update = useRpc(updateTodo);
  const toast = useToast();
  const t = createUiTokens(theme);
  const { id, status, title, pinned } = todo;
  const closed = status === "done" || status === "canceled";
  function change(changes: Partial<Pick<Todo, QuickField | "pinned">>) {
    void update({ id, changes }).then(() => select(current => current === field ? undefined : current),
      () => toast.error("更新失败，请核对待办与关联对象。"));
  }
  function cell(key: QuickField, name: string, label: string, width: number, icon?: string, color = t.muted) {
    return <Pressable accessibilityRole="button" accessibilityLabel={name + " · " + label}
      accessibilityState={{ expanded: field === key }} onPress={() => select(field === key ? undefined : key)}
      style={({ pressed }) => ({ ...row, flexWrap: "nowrap", gap: 4, width, flexShrink: 1, minHeight: compact ? 44 : 36,
        paddingHorizontal: 4, borderRadius: radius.small, backgroundColor: pressed || field === key ? t.surface2 : "transparent" })}>
      {icon && <Icon name={icon} size={14} color={color} />}
      <Text numberOfLines={1} style={{ fontSize: font.small, fontWeight: "500", color, flexShrink: 1 }}>{label}</Text>
    </Pressable>;
  }
  const meta = <>
    {cell("projectId", "项目", todo.projectName || todo.projectId || "无项目", 108, "Folder")}
    {cell("assigneeBotId", "负责 Bot", todo.assigneeBotName || todo.assigneeBotId || "未分配", 96, "Bot")}
    {cell("dueDate", "截止日期", todo.dueDate || "无日期", 106, "Calendar")}
    {cell("labels", "标签", todo.labels?.join(" · ") || "标签", 82, "Tag")}
  </>;
  return <View style={{ backgroundColor: selected ? t.accentSoft : t.surface0, paddingHorizontal: space.xs,
    borderBottomWidth: 1, borderColor: t.border, paddingVertical: space.xs }}>
    <View style={{ ...row, gap: 2, flexWrap: "nowrap" }}>
      {cell("priority", "优先级", todo.priority || "未指定", 48, undefined,
        todo.priority === "P0" ? t.danger : todo.priority === "P1" ? t.warning : t.muted)}
      {cell("status", "状态", states.find(([v]) => status === v)![1], 72, statusIcons[status],
        status === "done" ? t.success : status === "blocked" ? t.danger : t.foreground)}
      {open ? <Pressable accessibilityRole="button" accessibilityLabel={"详情 · " + title} onPress={open}
        style={{ flex: 1, minWidth: 0, minHeight: compact ? 44 : 36, justifyContent: "center" }}>
        <Text numberOfLines={compact ? 2 : 1} style={{ color: closed ? t.muted : t.foreground,
          fontSize: font.body, fontWeight: "600", textDecorationLine: closed ? "line-through" : "none" }}>{title}</Text>
      </Pressable> : <View style={{ flex: 1 }} />}
      {!compact && meta}
      <Button theme={theme} label="" size="sm" variant="ghost" icon={pinned ? "PinOff" : "Pin"} selected={pinned}
        accessibilityLabel={pinned ? "取消置顶" : "置顶"} onPress={() => change({ pinned: !pinned })} />
    </View>
    {compact && <View style={{ ...row, gap: 2 }}>{meta}</View>}
    {field && <QuickEdit {...{ theme, bots, todo, field }} hostId={host.id} key={field} close={() => select(undefined)} save={change} />}
  </View>;
}

function TodoDetail({ theme, todo, edit, bots, active, navigation, host, resume, copy, close }: ItemProps &
  Pick<PageProps, "navigation"> & {
    edit(): void; active: ReadonlySet<string>; resume(bot: BotRecord): void; copy(): void; close(): void;
  }) {
  const [original, showOriginal] = useState(false);
  const [deleting, confirm] = useState(false);
  const [choosing, choose] = useState(false);
  const remove = useRpc(deleteTodo);
  const toast = useToast();
  const t = createUiTokens(theme);
  const { id, title, source, note } = todo;
  const summary = todo.summary !== todo.excerpt ? todoExcerpt(todo.summary).trim() : "";
  const excerpt = todoExcerpt(todo.excerpt);
  const action = resumeAction(source, bots, active, !!navigation);
  return <ScrollView keyboardShouldPersistTaps="handled" style={{ flex: 1, borderLeftWidth: 1, borderColor: t.border }}
    contentContainerStyle={{ gap: space.md, padding: space.lg }}>
    <View style={{ ...row, justifyContent: "space-between" }}>
      <Button theme={theme} size="sm" label="收起" variant="ghost" icon="X" onPress={close} />
      <Button theme={theme} size="sm" label="编辑" icon="Pencil" onPress={edit} />
    </View>
    <Text selectable style={{ color: t.foreground, fontSize: font.heading, fontWeight: "700" }}>{title}</Text>
    <TodoRow {...{ theme, todo, bots, host }} compact />
    {!!todo.labels?.length && <Text selectable style={{ color: t.muted }}>{todo.labels.join(" · ")}</Text>}
    <Text selectable style={{ color: t.muted, fontSize: font.small }}>来源 · {origin(source)}　{localTime(todo.updatedAt)}</Text>
    {action.kind === "choose" && !!action.notice && <Text style={{ color: t.warning }}>{action.notice}</Text>}
    <View style={row}>
      {action.kind === "workspace" && <Button theme={theme} size="sm" label="继续处理" icon="ArrowRight"
        onPress={() => navigation?.openWorkspace({ workspaceId: action.workspaceId, serverId: host.id })} />}
      {action.kind === "bot" && <Button theme={theme} size="sm" label="继续处理" icon="Bot" onPress={() => resume(action.bot)} />}
      <Button theme={theme} size="sm" label="复制续接提示词" icon="Copy" onPress={copy} />
      {action.kind === "choose" && bots.length > 0 && <Button theme={theme} size="sm" label="选 Bot 续接"
        expanded={choosing} icon="Bot" onPress={() => choose(!choosing)} />}
    </View>
    {action.kind === "choose" && choosing && <View style={row}>
      <Text style={{ color: t.muted }}>带上下文打开草稿</Text>
      {bots.map(b => <Button key={b.id} theme={theme} size="sm" label={b.name} onPress={() => resume(b)} />)}
    </View>}
      {!!summary && <View style={{ gap: space.xs }}>
        <Text style={{ color: t.muted, fontSize: font.small }}>断点摘要</Text>
        <Text selectable style={{ color: t.foreground, lineHeight: 22 }}>{summary}</Text>
      </View>}
      {!!note && <Text selectable style={{ color: t.foreground, lineHeight: 21 }}>备注 · {note}</Text>}
      {!!excerpt && <View style={{ backgroundColor: t.surface1, borderRadius: radius.medium, padding: space.sm }}>
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: original }} onPress={() => showOriginal(!original)}
          style={{ ...row, minHeight: 36 }}>
          <Icon name={original ? "ChevronUp" : "ChevronDown"} color={t.muted} size={16} />
          <Text style={{ color: t.muted, fontSize: 13 }}>脱敏原文摘录</Text>
        </Pressable>
        {original && <Text selectable style={{ color: t.foreground, lineHeight: 21 }}>{excerpt}</Text>}
      </View>}
    <View style={row}>
      <Button theme={theme} size="sm" label="删除" variant="danger" onPress={() => confirm(true)} />
    </View>
    {deleting && <ConfirmBar theme={theme} message="删除待办及断点记录？" label="确认删除"
      onCancel={() => confirm(false)} onConfirm={() => void remove({ id }).catch(() => toast.error("删除失败，请重试。"))} />}
  </ScrollView>;
}

function DeletionRequests({ theme }: Pick<PageProps, "theme">) {
  const [requests, setRequests] = useState<TodoDeletion[]>([]);
  const subscription = useSubscription(watchTodoDeletions, {}, event => setRequests(event.requests));
  const decide = useRpc(decideTodoDeletion);
  const toast = useToast();
  if (subscription.status === "error" || subscription.status === "closed") {
    return <Notice theme={theme} tone="danger" message="删除请求连接中断，请重新打开待办。" />;
  }
  return <>{requests.map(({ requestId, id, title, source, agentId }) => {
    const respond = (approve: boolean) => {
      void decide({ id, requestId, approve }).catch(() => toast.error("删除请求已失效或处理失败，请核对待办。"));
    };
    return <ConfirmBar key={requestId} theme={theme} label="确认删除"
      message={["会话请求删除待办及断点记录", title, origin(source), "待办 ID " + id, "发起会话 " + agentId].join("\n")}
      onCancel={() => respond(false)} onConfirm={() => respond(true)} />;
  })}</>;
}

export function TodosScreen({ theme: hostTheme, host, layout, navigation, params, launcher, initialCapture, clearCapture }: PageProps) {
  const { todos, loading, error } = useTodos();
  const [demo, setDemo] = useState<keyof typeof previewThemes>("light");
  const preview = host.id === PREVIEW_SERVER_ID;
  const theme = readableSurfaceTheme(preview ? previewThemes[demo] : hostTheme);
  const dialogTheme = preview ? readableSurfaceTheme(hostTheme) : theme;
  const { view, change, reset: resetView, warning } = useTodoView();
  const [query, search] = useState("");
  const [editor, edit] = useState<Todo | "new">();
  const [manualCopy, showPrompt] = useState("");
  const [pending] = useState(initialCapture);
  useLayoutEffect(() => { if (initialCapture) clearCapture(); }, [initialCapture, clearCapture]);
  const [capture, setCapture] = useState(!!params.agentId || !!pending);
  const agent = useAgent(params.agentId || "");
  const { snapshot } = useBotList();
  const bots = snapshot?.hostId === host.id ? snapshot.bots : [];
  const workspaces = useWorkspaces({ hosts: [host.id], where: w => !w.archivingAt });
  const toast = useToast();
  const t = createUiTokens(theme);
  const visible = queryTodos(todos, view, query);
  const active = new Set(workspaces.map(w => w.id));
  function copy(todo: Todo) {
    const { projectName } = todo.source;
    void copyText(continuation(todo)).then(() => toast.show("已复制续接提示词" +
      (projectName ? "，请在「" + projectName + "」中继续。" : ""), { variant: "success" }),
      () => showPrompt(continuation(todo)));
  }
  const reset = () => { resetView(); search(""); };
  const [selected, select] = useState<string>();
  const [width, resize] = useState(layout.compact ? 375 : 1200);
  const detail = todos.find(todo => todo.id === selected);
  const split = !layout.compact && width >= 960;
  const compact = layout.compact || width - (detail && split ? 384 : 0) < 850;
  return <View style={{ flex: 1, backgroundColor: t.surface0 }}
    onLayout={event => resize(event.nativeEvent.layout.width)}>
      {preview && <Segmented theme={theme} value={demo} onChange={setDemo}
        options={[{ value: "light", label: "浅色示例" }, { value: "dark", label: "深色示例" }]} />}
    <DeletionRequests key={host.id} theme={theme} />
    <View style={{ flex: 1, flexDirection: "row" }}>
    {(!detail || split) && <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ padding: compact ? space.md : space.xl, gap: space.md }}>
      <TodoOverview theme={theme} todos={todos} create={() => edit("new")} />
      <View style={row}>
        <View style={{ flexGrow: 1, flexBasis: 220 }}>
          <SearchField theme={theme} value={query} onChangeText={search} placeholder="搜索标题、标签、项目或断点" />
        </View>
        <ViewControls {...{ theme, view, todos, change, reset }} />
      </View>
      {warning && <Notice theme={theme} tone="warning" message={warning} />}
      {error ? <Notice theme={theme} tone="danger" message={error} /> : loading ? <Notice theme={theme} message="正在读取待办…" />
        : !visible.length && <View style={{ paddingVertical: space.xxl, alignItems: "center", gap: space.md }}>
          <Icon name="ListChecks" color={t.accent} size={32} />
          <Text style={{ fontSize: font.title, fontWeight: "600", color: t.foreground }}>{todos.length ? "没有符合条件的待办" : "还没有待办"}</Text>
          {todos.length ? <Button theme={theme} label="重置筛选" size="sm" onPress={reset} />
            : <Text style={{ textAlign: "center", color: t.muted, lineHeight: 21 }}>在会话中输入 /todo 加一句备注，保存进展和下一步。</Text>}
        </View>}
      {groupTodos(visible, view.group).map(group => <View key={JSON.stringify(group.key)}>
        <View style={{ ...row, backgroundColor: t.surface1, borderRadius: radius.small, padding: space.sm }}>
          <Text style={{ fontSize: font.small, fontWeight: "600", color: t.foreground, flexShrink: 1 }}>{group.title}</Text>
          <Text style={{ fontSize: font.small, color: t.muted }}>{group.items.length}</Text>
        </View>
        {group.items.map(todo => <TodoRow key={todo.id} {...{ theme, todo, bots, compact, host }}
          selected={selected === todo.id} open={() => select(todo.id)} />)}
      </View>)}
    </ScrollView>}
    {detail && <View style={split ? { width: 384 } : { flex: 1 }}>
      <TodoDetail key={detail.id} {...{ theme, host, navigation, bots, active }} todo={detail}
        close={() => select(undefined)} edit={() => edit(detail)} copy={() => copy(detail)}
        resume={bot => resumeDraft(launcher, host.id, bot, detail)} />
    </View>}
    </View>
    {editor && <TodoEditor theme={dialogTheme} hostId={host.id} bots={bots} todo={editor === "new" ? undefined : editor}
      close={() => edit(undefined)} onCreated={() => search("")} />}
    {!!manualCopy && <Modal open title="复制续接提示词" onOpenChange={open => { if (!open) showPrompt(""); }}>
      <Modal.Content>
        <Notice theme={dialogTheme} message="剪贴板不可用，请选中下方提示词复制。" />
        <Text selectable style={{ color: dialogTheme.colors.foreground, lineHeight: 22 }}>{manualCopy}</Text>
      </Modal.Content>
    </Modal>}
    {capture && <CaptureDialog theme={dialogTheme} target={pending ?? { hostId: host.id, agentId: params.agentId, workspaceId: params.workspaceId,
      title: agent?.title || "未命名会话" }} close={() => setCapture(false)} />}
  </View>;
}

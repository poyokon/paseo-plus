import { useAgent, useRpc, useSubscription, useWorkspaces, type PluginScreenProps, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { copyText, Icon, Modal, ScrollView, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { BotRecord } from "../../shared/bots";
import { decideTodoDeletion, watchTodoDeletions, type TodoDeletion, deleteTodo, TODOS_SCREEN_ID, updateTodo, watchTodos, type Todo, type TodoSnapshot } from "../../shared/todos";
import type { BotLauncher } from "../bots/launch";
import { useBotList } from "../bots/store";
import { todoExcerpt } from "../../shared/todo-text";
import { Card } from "../observatory/charts";
import { hue, Segmented } from "../observatory/kit";
import { localTime } from "../observatory/local-time";
import { PREVIEW_SERVER_ID, previewThemes } from "../observatory/preview";
import { TodoOverview } from "./overview";
import { Button, ConfirmBar, Notice, SearchField, row } from "../ui/primitives";
import { createUiTokens, font, radius, readableSurfaceTheme, space } from "../ui/tokens";
import { CaptureDialog, TodoEditor, type CaptureTarget } from "./dialogs";
import { continuation, filterTodos, origin, resumeAction, resumeDraft, sources, states, type SourceFilter, type StateFilter } from "./model";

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

type PageProps = PluginScreenProps & { launcher: BotLauncher; initialCapture?: CaptureTarget; clearCapture(): void };
function TodoRow({ theme, todo, edit, bots, active, navigation, host, resume, copy }: Pick<PageProps, "theme" | "navigation" | "host"> & {
  todo: Todo; edit(): void; bots: BotRecord[]; active: ReadonlySet<string>; resume(bot: BotRecord): void; copy(): void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [original, showOriginal] = useState(false);
  function toggle() {
    setExpanded(!expanded);
    showOriginal(false);
    confirm(false);
  }
  const [deleting, confirm] = useState(false);
  const [choosing, choose] = useState(false);
  const update = useRpc(updateTodo);
  const remove = useRpc(deleteTodo);
  const toast = useToast();
  const t = createUiTokens(theme);
  const { id, title, status, pinned, source, note } = todo;
  const summary = todo.summary !== todo.excerpt ? todoExcerpt(todo.summary).trim() : "";
  const excerpt = todoExcerpt(todo.excerpt);
  const preview = summary || note || excerpt;
  const done = status === "done";
  const fail = () => toast.error("操作失败，请检查待办状态后重试。");
  const action = resumeAction(source, bots, active, !!navigation);
  const stripe = hue(theme, done ? "green" : pinned ? "amber" : "blue");
  const copyButton = <Button theme={theme} size="sm" label="复制续接提示词" icon="Copy" onPress={copy} />;
  return <Card theme={theme} style={{ borderLeftWidth: 3, borderLeftColor: stripe }}>
    <View style={{ ...row, flexWrap: "nowrap" }}>
      <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: done }} accessibilityLabel={(done ? "重新打开 " : "完成 ") + title}
        onPress={() => void update({ id, changes: { status: done ? "open" : "done" } }).catch(fail)}
        style={{ width: 36, height: 40, alignItems: "center", justifyContent: "center" }}>
        <Icon name={done ? "CheckCircle" : "Circle"} size={21} color={done ? t.success : t.muted} />
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded }} style={{ flex: 1, minWidth: 0, gap: space.xs }}
        onPress={toggle}>
        <Text style={{ fontSize: font.title, fontWeight: "600", color: done ? t.muted : t.foreground,
          textDecorationLine: done ? "line-through" : "none" }}>{title}</Text>
        <Text style={{ color: t.muted, fontSize: font.small }}>{origin(source)} · {localTime(todo.updatedAt)}</Text>
        {action.kind === "choose" && !!action.notice && <Text style={{ fontSize: font.small, color: t.warning }}>{action.notice}</Text>}
      </Pressable>
      <Button theme={theme} size="sm" label="" icon={pinned ? "PinOff" : "Pin"} variant="ghost" selected={pinned}
        accessibilityLabel={pinned ? "取消置顶" : "置顶"} onPress={() => void update({ id, changes: { pinned: !pinned } }).catch(fail)} />
    </View>
    {!expanded && !!preview && <View style={{ gap: space.xs }}>
      <Text selectable numberOfLines={3} style={{ color: t.foreground, fontSize: font.body, lineHeight: 21 }}>{preview}</Text>
      {!!summary && !!note && <Text numberOfLines={1} style={{ color: t.muted, fontSize: 13 }}>备注 · {note}</Text>}
    </View>}
    {expanded && <>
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
        {action.kind !== "choose" && copyButton}
        <Button theme={theme} size="sm" label="删除" variant="danger" onPress={() => confirm(true)} />
      </View>
      {deleting && <ConfirmBar theme={theme} message="删除待办及断点记录？" label="确认删除"
        onCancel={() => confirm(false)} onConfirm={() => void remove({ id }).catch(fail)} />}
    </>}
    <View style={{ ...row, justifyContent: "space-between" }}>
      <View style={{ ...row, gap: space.xs }}>
        <Button theme={theme} size="sm" label={expanded ? "收起" : "详情"} icon={expanded ? "ChevronUp" : "ChevronDown"}
          variant="ghost" expanded={expanded} onPress={toggle} />
        <Button theme={theme} size="sm" label="编辑" variant="ghost" onPress={edit} />
      </View>
      {action.kind === "workspace" ? <Button theme={theme} size="sm" label="继续处理" icon="ArrowRight"
        onPress={() => navigation?.openWorkspace({ workspaceId: action.workspaceId, serverId: host.id })} />
        : action.kind === "bot" ? <Button theme={theme} size="sm" label="继续处理" icon="Bot" onPress={() => resume(action.bot)} />
        : <View style={row}>
          {copyButton}
          {bots.length > 0 && <Button theme={theme} size="sm" label="选 Bot 续接" expanded={choosing} icon="Bot" onPress={() => choose(!choosing)} />}
        </View>}
    </View>
    {action.kind === "choose" && choosing && bots.length > 0 && <View style={row}>
      <Text style={{ color: t.muted }}>带上下文打开草稿</Text>
      {bots.map(b => <Button key={b.id} theme={theme} size="sm" label={b.name} onPress={() => resume(b)} />)}
    </View>}
  </Card>;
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
  const [state, setState] = useState<StateFilter>("open");
  const [kind, setKind] = useState<SourceFilter>("all");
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
  const visible = filterTodos(todos, state, kind, query);
  const active = new Set(workspaces.map(w => w.id));
  function copy(todo: Todo) {
    const { projectName } = todo.source;
    void copyText(continuation(todo)).then(() => toast.show("已复制续接提示词" +
      (projectName ? "，请在「" + projectName + "」中继续。" : ""), { variant: "success" }),
      () => showPrompt(continuation(todo)));
  }
  const reset = () => { setState("open"); setKind("all"); search(""); };
  return <ScrollView style={{ flex: 1, backgroundColor: t.surface0 }} keyboardShouldPersistTaps="handled"
    contentContainerStyle={{ alignItems: "center", padding: layout.compact ? space.md : space.xl }}>
    <View style={{ width: "100%", maxWidth: 980, gap: layout.compact ? space.md : space.lg }}>
      {preview && <Segmented theme={theme} value={demo} onChange={setDemo}
        options={[{ value: "light", label: "浅色示例" }, { value: "dark", label: "深色示例" }]} />}
      <TodoOverview theme={theme} compact={layout.compact} todos={todos} create={() => edit("new")} />
      <DeletionRequests key={host.id} theme={theme} />
      <SearchField theme={theme} value={query} onChangeText={search} placeholder="搜索标题、备注或断点" />
      <View style={{ ...row, justifyContent: "space-between" }}>
        <Segmented<StateFilter> theme={theme} accessibilityLabel="待办状态" value={state} onChange={setState}
          options={states.map(([value, label]) => ({ value, label }))} />
        <Segmented<SourceFilter> theme={theme} accessibilityLabel="待办来源" value={kind} onChange={setKind}
          options={sources.map(([value, label]) => ({ value, label }))} />
      </View>
      {error ? <Notice theme={theme} tone="danger" message={error} /> : loading ? <Notice theme={theme} message="正在读取待办…" />
        : !visible.length && <View style={{ paddingVertical: space.xxl, alignItems: "center", gap: space.md }}>
          <Icon name="ListChecks" color={t.accent} size={32} />
          <Text style={{ fontSize: font.title, fontWeight: "600", color: t.foreground }}>{todos.length ? "没有符合条件的待办" : "还没有待办"}</Text>
          {todos.length ? <Button theme={theme} label="重置筛选" size="sm" onPress={reset} />
            : <Text style={{ textAlign: "center", color: t.muted, lineHeight: 21 }}>在会话中输入 /todo 加一句备注，保存进展和下一步。</Text>}
        </View>}
      {visible.map(todo => <TodoRow key={todo.id} theme={theme} todo={todo} bots={bots} edit={() => edit(todo)}
        active={active} host={host} navigation={navigation} copy={() => copy(todo)} resume={bot => resumeDraft(launcher, host.id, bot, todo)} />)}
    </View>
    {editor && <TodoEditor theme={dialogTheme} hostId={host.id} bots={bots} todo={editor === "new" ? undefined : editor}
      close={() => edit(undefined)} onCreated={reset} />}
    {!!manualCopy && <Modal open title="复制续接提示词" onOpenChange={open => { if (!open) showPrompt(""); }}>
      <Modal.Content>
        <Notice theme={dialogTheme} message="剪贴板不可用，请选中下方提示词复制。" />
        <Text selectable style={{ color: dialogTheme.colors.foreground, lineHeight: 22 }}>{manualCopy}</Text>
      </Modal.Content>
    </Modal>}
    {capture && <CaptureDialog theme={dialogTheme} target={pending ?? { hostId: host.id, agentId: params.agentId, workspaceId: params.workspaceId,
      title: agent?.title || "未命名会话" }} close={() => setCapture(false)} />}
  </ScrollView>;
}

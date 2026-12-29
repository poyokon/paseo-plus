import type { PluginTheme, RpcInput } from "@getpaseo/plugin";
import {
  useAgent,
  useHosts,
  useRpc,
  useSubscription,
  useWorkspaces,
  type PluginHostSummary,
  type PluginScreenProps,
  type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { copyText, Icon, Modal, ScrollView, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { BotRecord } from "../../shared/bots";
import {
  captureTodo,
  createTodo,
  decideTodoDeletion,
  deleteTodo,
  TODOS_SCREEN_ID,
  updateTodo,
  watchTodoDeletions,
  watchTodos,
  type Todo,
  type TodoDeletion,
  type TodoSnapshot,
} from "../../shared/todos";
import { todoExcerpt } from "../../shared/todo-text";
import type { BotLauncher } from "../bots/launch";
import { useBotHosts, useBotList } from "../bots/store";
import { Segmented } from "../observatory/kit";
import { localTime } from "../observatory/local-time";
import { PREVIEW_SERVER_ID, previewThemes } from "../observatory/preview";
import { Button, ConfirmBar, Notice, SearchField, StatusDot, row } from "../ui/primitives";
import { createUiTokens, font, radius, readableSurfaceTheme, space, stroke } from "../ui/tokens";
import { CaptureDialog, QuickEdit, TodoEditor, type CaptureTarget, type QuickField } from "./dialogs";
import {
  buildTodoHostLabels,
  countOpenTodos,
  isTodoHostOnline,
  summarizeFleetTodos,
  useTodoHosts,
  type TodoHost,
  type TodoHostActions,
} from "./host-registry";
import {
  continuation,
  groupScopedTodos,
  origin,
  queryScopedTodos,
  resumeAction,
  resumeDraft,
  scopedTodoKey,
  states,
  type ScopedTodo,
} from "./model";
import { TodoOverview } from "./overview";
import { useTodoView, ViewControls } from "./view";

function useTodos() {
  const [snapshot, set] = useState<TodoSnapshot>();
  const subscription = useSubscription(watchTodos, {}, set);
  const error = subscription.status === "error" || subscription.status === "closed" ? "待办连接已中断，请重新打开。" : snapshot?.error;
  const todos = snapshot?.todos ?? [];
  return { todos, loading: !snapshot, error: error ?? null, count: countOpenTodos(todos) };
}

function LocalTodosSidebarItem({ theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const { error, count } = useTodos();
  const t = createUiTokens(theme);
  return <SidebarRow label="待办" icon="ListChecks" active={currentScreen?.screenId === TODOS_SCREEN_ID}
    onPress={() => openScreen({ screenId: TODOS_SCREEN_ID })}
    trailing={error ? <Icon name="AlertCircle" color={t.danger} size={16} /> : count > 0 ?
      <Text accessibilityLabel={count + " 项待处理"} style={{ color: t.foreground, fontWeight: "700", fontSize: font.small,
        paddingHorizontal: space.sm, lineHeight: 20, borderRadius: radius.large, backgroundColor: t.accentSoft }}>{count}</Text> : null} />;
}

export function TodosSidebarItem(props: PluginSidebarItemProps) {
  const registered = useTodoHosts();
  const hosts = useHosts();
  const t = createUiTokens(props.theme);
  if (registered.size === 0) {
    return <LocalTodosSidebarItem {...props} />;
  }
  const { openCount, hasError } = summarizeFleetTodos(registered, hosts);
  const countBadge = openCount > 0 ? (
    <Text accessibilityLabel={openCount + " 项待处理"} style={{
      color: t.foreground, fontWeight: "700", fontSize: font.small,
      paddingHorizontal: space.sm, lineHeight: 20, borderRadius: radius.large, backgroundColor: t.accentSoft,
    }}>{openCount}</Text>
  ) : null;
  const alertIcon = hasError ? <Icon name="AlertCircle" color={t.danger} size={16} /> : null;
  const trailing = alertIcon && countBadge ? (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      {alertIcon}
      {countBadge}
    </View>
  ) : alertIcon ?? countBadge;
  return <SidebarRow label="待办" icon="ListChecks" active={props.currentScreen?.screenId === TODOS_SCREEN_ID}
    onPress={() => props.openScreen({ screenId: TODOS_SCREEN_ID })}
    trailing={trailing} />;
}

function HostTag({ theme, label }: { theme: PluginTheme; label: string }) {
  const t = createUiTokens(theme);
  return (
    <View style={{
      flexDirection: "row", alignItems: "center", gap: 3,
      paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.small,
      borderWidth: stroke.thin, borderColor: t.border, backgroundColor: t.surface1, maxWidth: 140,
    }}>
      <Icon name="Server" size={10} color={t.muted} />
      <Text numberOfLines={1} style={{ color: t.muted, fontSize: 11, fontWeight: "500" }}>{label}</Text>
    </View>
  );
}

type HostOption = {
  id: string;
  label: string;
  status: PluginHostSummary["status"];
  connected: boolean;
  tone: "success" | "warning" | "danger" | "muted";
};

function TodoHostFilterBar({ theme, options, value, onChange }: {
  theme: PluginTheme;
  options: readonly HostOption[];
  value: string;
  onChange(next: string): void;
}) {
  const t = createUiTokens(theme);
  return (
    <View style={{
      flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs,
      paddingHorizontal: space.md, paddingVertical: space.xs,
      borderBottomWidth: stroke.thin, borderBottomColor: t.border, backgroundColor: t.surface0,
    }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="筛选主机 · 全部主机"
        accessibilityState={{ selected: value === "all" }}
        onPress={() => onChange("all")}
        style={({ pressed }) => ({
          flexDirection: "row", alignItems: "center", gap: 5, minHeight: 32,
          paddingHorizontal: 10, paddingVertical: 4, borderRadius: radius.medium,
          borderWidth: stroke.thin, borderColor: value === "all" ? t.accent : t.border,
          backgroundColor: value === "all" ? t.accentSoft : pressed ? t.surface2 : t.surface1,
        })}
      >
        <Text style={{ color: value === "all" ? t.foreground : t.muted, fontSize: font.small, fontWeight: value === "all" ? "600" : "500" }}>
          全部主机
        </Text>
      </Pressable>
      {options.map(option => {
        const active = value === option.id;
        return (
          <Pressable
            key={option.id}
            accessibilityRole="button"
            accessibilityLabel={`筛选主机 · ${option.label}`}
            accessibilityState={{ selected: active }}
            onPress={() => onChange(option.id)}
            style={({ pressed }) => ({
              flexDirection: "row", alignItems: "center", gap: 5, minHeight: 32,
              paddingHorizontal: 10, paddingVertical: 4, borderRadius: radius.medium,
              borderWidth: stroke.thin, borderColor: active ? t.accent : t.border,
              backgroundColor: active ? t.accentSoft : pressed ? t.surface2 : t.surface1,
              opacity: option.status === "offline" ? 0.65 : 1,
            })}
          >
            <StatusDot theme={theme} tone={option.tone} size={6} />
            <Text numberOfLines={1} style={{ color: active ? t.foreground : t.muted, fontSize: font.small, fontWeight: active ? "600" : "500" }}>
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

type PageProps = PluginScreenProps & { launcher: BotLauncher; initialCapture?: CaptureTarget; clearCapture(): void };
type ItemProps = Pick<PageProps, "theme"> & {
  todo: Todo;
  bots: BotRecord[];
  hostId: string;
  currentHostId: string;
  hostLabel?: string;
  onUpdate(input: RpcInput<typeof updateTodo>): Promise<unknown>;
};
const statusIcons = { open: "Circle", in_progress: "Clock", blocked: "AlertCircle", done: "CheckCircle", canceled: "XCircle" };

function TodoRow({ theme, todo, bots, hostId, currentHostId, hostLabel, onUpdate, compact, selected, open }: ItemProps & {
  compact: boolean; selected?: boolean; open?(): void;
}) {
  const [field, select] = useState<QuickField>();
  const toast = useToast();
  const t = createUiTokens(theme);
  const { id, status, title, pinned } = todo;
  const closed = status === "done" || status === "canceled";
  function change(changes: Partial<Pick<Todo, QuickField | "pinned">>) {
    void onUpdate({ id, changes }).then(() => select(current => current === field ? undefined : current),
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
    {hostLabel && <HostTag theme={theme} label={hostLabel} />}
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
    {field && <QuickEdit {...{ theme, bots, todo, field, hostId, currentHostId }} key={field} close={() => select(undefined)} save={change} />}
  </View>;
}

function TodoDetail({ theme, todo, edit, bots, navigation, hostId, currentHostId, hostLabel, onUpdate, onDelete, resume, copy, close }: ItemProps &
  Pick<PageProps, "navigation"> & {
    onDelete(input: RpcInput<typeof deleteTodo>): Promise<unknown>;
    edit(): void; resume(bot: BotRecord): void; copy(): void; close(): void;
  }) {
  const [original, showOriginal] = useState(false);
  const [deleting, confirm] = useState(false);
  const [choosing, choose] = useState(false);
  const workspaces = useWorkspaces({ hosts: [hostId], where: w => !w.archivingAt });
  const active = useMemo(() => new Set(workspaces.map(w => w.id)), [workspaces]);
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
    {hostLabel && <View style={row}><HostTag theme={theme} label={hostLabel} /></View>}
    <TodoRow {...{ theme, todo, bots, hostId, currentHostId, onUpdate }} compact />
    {!!todo.labels?.length && <Text selectable style={{ color: t.muted }}>{todo.labels.join(" · ")}</Text>}
    <Text selectable style={{ color: t.muted, fontSize: font.small }}>来源 · {origin(source)}　{localTime(todo.updatedAt)}</Text>
    {action.kind === "choose" && !!action.notice && <Text style={{ color: t.warning }}>{action.notice}</Text>}
    <View style={row}>
      {action.kind === "workspace" && <Button theme={theme} size="sm" label="继续处理" icon="ArrowRight"
        onPress={() => navigation?.openWorkspace({ workspaceId: action.workspaceId, serverId: hostId })} />}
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
      onCancel={() => confirm(false)} onConfirm={() => void onDelete({ id }).catch(() => toast.error("删除失败，请重试。"))} />}
  </ScrollView>;
}

type ScopedTodoDeletion = {
  key: string;
  hostId: string;
  hostLabel: string;
  request: TodoDeletion;
  decide: TodoHostActions["decideTodoDeletion"];
};

function DeletionRequests({ theme, items, errors, showHostBadge }: Pick<PageProps, "theme"> & {
  items: readonly ScopedTodoDeletion[];
  errors: readonly { hostId: string; hostLabel: string; message: string }[];
  showHostBadge: boolean;
}) {
  const toast = useToast();
  return <>
    {errors.map(({ hostId, hostLabel, message }) => (
      <Notice key={hostId} theme={theme} tone="danger" message={showHostBadge ? `[${hostLabel}] ${message}` : message} />
    ))}
    {items.map(({ key, hostLabel, request: { requestId, id, title, source, agentId }, decide }) => {
      const respond = (approve: boolean) => {
        void decide({ id, requestId, approve }).catch(() => toast.error("删除请求已失效或处理失败，请核对待办。"));
      };
      const lines = [
        showHostBadge ? `[${hostLabel}] 会话请求删除待办及断点记录` : "会话请求删除待办及断点记录",
        title,
        origin(source),
        "待办 ID " + id,
        "发起会话 " + agentId,
      ];
      return <ConfirmBar key={key} theme={theme} label="确认删除"
        message={lines.join("\n")}
        onCancel={() => respond(false)} onConfirm={() => respond(true)} />;
    })}
  </>;
}

type TodosScreenSharedProps = PageProps & {
  registered: ReadonlyMap<string, TodoHost>;
  hosts: readonly PluginHostSummary[];
  preview: boolean;
  theme: PluginTheme;
  dialogTheme: PluginTheme;
  demo: keyof typeof previewThemes;
  setDemo(next: keyof typeof previewThemes): void;
  todoView: ReturnType<typeof useTodoView>;
  query: string;
  search(next: string): void;
  editor: ScopedTodo | "new" | undefined;
  edit(next: ScopedTodo | "new" | undefined): void;
  manualCopy: string;
  showPrompt(next: string): void;
  hostFilter: string;
  setHostFilter(next: string): void;
  selectedKey: string | undefined;
  selectKey(next: string | undefined): void;
  width: number;
  resize(next: number): void;
};

function LocalFallbackTodosScreen(props: TodosScreenSharedProps) {
  const { todos, loading, error } = useTodos();
  const [deletionRequests, setDeletionRequests] = useState<TodoDeletion[]>([]);
  const deletionSub = useSubscription(watchTodoDeletions, {}, event => setDeletionRequests(event.requests));
  const deletionError = deletionSub.status === "error" || deletionSub.status === "closed"
    ? "删除请求连接中断，请重新打开待办。"
    : null;
  const localCreate = useRpc(createTodo);
  const localUpdate = useRpc(updateTodo);
  const localDelete = useRpc(deleteTodo);
  const localDecide = useRpc(decideTodoDeletion);
  const localCapture = useRpc(captureTodo);

  const localHostEntry = useMemo<TodoHost>(() => ({
    hostId: props.host.id,
    todos,
    loading,
    error,
    deletionRequests: deletionError ? [] : deletionRequests,
    deletionError,
    createTodo: localCreate,
    updateTodo: localUpdate,
    deleteTodo: localDelete,
    decideTodoDeletion: localDecide,
    captureTodo: localCapture,
  }), [props.host.id, todos, loading, error, deletionRequests, deletionError, localCreate, localUpdate, localDelete, localDecide, localCapture]);

  return <TodosScreenBody {...props} localHostEntry={localHostEntry} />;
}

function TodosScreenBody({
  host,
  layout,
  navigation,
  launcher,
  registered,
  hosts,
  preview,
  theme,
  dialogTheme,
  demo,
  setDemo,
  todoView,
  query,
  search,
  editor,
  edit,
  manualCopy,
  showPrompt,
  hostFilter,
  setHostFilter,
  selectedKey,
  selectKey,
  width,
  resize,
  localHostEntry,
}: TodosScreenSharedProps & {
  localHostEntry: TodoHost | null;
}) {
  const { view, change, reset: resetView, warning } = todoView;
  const { snapshot: localBotSnapshot } = useBotList();
  const botHosts = useBotHosts();
  const toast = useToast();
  const t = createUiTokens(theme);

  const allTodoHosts = useMemo(() => {
    const map = new Map<string, TodoHost>(registered);
    if (localHostEntry && !map.has(localHostEntry.hostId)) {
      map.set(localHostEntry.hostId, localHostEntry);
    }
    return map;
  }, [registered, localHostEntry]);

  const isMultiHost = hosts.length > 1 && !preview;
  const hostLabels = useMemo(() => buildTodoHostLabels(hosts, host), [hosts, host]);

  const hostOptions = useMemo<HostOption[]>(() => {
    const map = new Map<string, HostOption>();
    function makeOption(hostId: string, summary?: PluginHostSummary): HostOption {
      const entry = allTodoHosts.get(hostId);
      const status = summary?.status ?? (entry && !entry.error ? "online" : "offline");
      const connected = Boolean(entry && !entry.error && !entry.loading && status === "online");
      const tone: HostOption["tone"] =
        status === "offline" ? "muted"
          : status === "error" || Boolean(entry?.error) ? "danger"
          : connected ? "success"
          : "warning";
      return {
        id: hostId,
        label: hostLabels.get(hostId) ?? summary?.label?.trim() ?? hostId,
        status,
        connected,
        tone,
      };
    }
    for (const summary of hosts) {
      map.set(summary.serverId, makeOption(summary.serverId, summary));
    }
    for (const [hostId] of allTodoHosts) {
      if (!map.has(hostId)) map.set(hostId, makeOption(hostId));
    }
    if (!map.has(host.id)) {
      map.set(host.id, makeOption(host.id));
    }
    return [...map.values()];
  }, [hosts, allTodoHosts, hostLabels, host.id]);

  const effectiveHostFilter = !isMultiHost
    ? host.id
    : hostFilter === "all" || hostOptions.some(option => option.id === hostFilter)
      ? hostFilter
      : "all";
  const showHostBadge = isMultiHost && effectiveHostFilter === "all";

  const { scopedEntries, deletionItems, deletionErrors, hostErrors, loading } = useMemo(() => {
    const entries: ScopedTodo[] = [];
    const deletions: ScopedTodoDeletion[] = [];
    const delErrors: { hostId: string; hostLabel: string; message: string }[] = [];
    const todoErrors: { hostId: string; hostLabel: string; message: string }[] = [];

    if (effectiveHostFilter === "all") {
      let anyLoading = false;
      let anyLoaded = false;
      const hostStatusById = new Map(hosts.map(item => [item.serverId, item.status]));
      const erroredHostIds = new Set<string>();
      for (const [hostId, entry] of allTodoHosts) {
        const status = hostStatusById.get(hostId);
        if (status === "offline") continue;
        const hostLabel = hostLabels.get(hostId) ?? hostId;
        if (status === "error") {
          erroredHostIds.add(hostId);
          todoErrors.push({ hostId, hostLabel, message: entry.error ?? `主机「${hostLabel}」连接异常，无法同步待办。` });
          continue;
        }
        if (entry.loading) anyLoading = true;
        else anyLoaded = true;
        if (entry.error) {
          erroredHostIds.add(hostId);
          todoErrors.push({ hostId, hostLabel, message: entry.error });
        }
        for (const todo of entry.todos) {
          entries.push({ key: scopedTodoKey(hostId, todo.id), hostId, hostLabel, todo });
        }
        if (entry.deletionError) {
          delErrors.push({ hostId, hostLabel, message: entry.deletionError });
        } else {
          for (const request of entry.deletionRequests) {
            deletions.push({
              key: `${hostId}:${request.requestId}`,
              hostId,
              hostLabel,
              request,
              decide: entry.decideTodoDeletion,
            });
          }
        }
      }
      for (const summary of hosts) {
        if (summary.status === "error" && !erroredHostIds.has(summary.serverId)) {
          const hostLabel = hostLabels.get(summary.serverId) ?? summary.label?.trim() ?? summary.serverId;
          todoErrors.push({
            hostId: summary.serverId,
            hostLabel,
            message: `主机「${hostLabel}」连接异常，无法同步待办。`,
          });
        }
      }
      return {
        scopedEntries: entries,
        deletionItems: deletions,
        deletionErrors: delErrors,
        hostErrors: todoErrors,
        loading: anyLoading && !anyLoaded,
      };
    }

    const hostLabel = hostLabels.get(effectiveHostFilter) ?? effectiveHostFilter;
    const entry = allTodoHosts.get(effectiveHostFilter);
    const summaryStatus = hosts.find(item => item.serverId === effectiveHostFilter)?.status;
    const online = isTodoHostOnline(hosts, effectiveHostFilter);
    if (!entry || (!online && effectiveHostFilter !== host.id)) {
      return {
        scopedEntries: entries,
        deletionItems: deletions,
        deletionErrors: delErrors,
        hostErrors: [{
          hostId: effectiveHostFilter,
          hostLabel,
          message: summaryStatus === "error"
            ? (entry?.error ?? `主机「${hostLabel}」连接异常，无法同步待办。`)
            : `主机「${hostLabel}」当前离线或未连接待办服务。`,
        }],
        loading: false,
      };
    }
    if (entry.error) {
      todoErrors.push({ hostId: effectiveHostFilter, hostLabel, message: entry.error });
    }
    for (const todo of entry.todos) {
      entries.push({ key: scopedTodoKey(effectiveHostFilter, todo.id), hostId: effectiveHostFilter, hostLabel, todo });
    }
    if (entry.deletionError) {
      delErrors.push({ hostId: effectiveHostFilter, hostLabel, message: entry.deletionError });
    } else {
      for (const request of entry.deletionRequests) {
        deletions.push({
          key: `${effectiveHostFilter}:${request.requestId}`,
          hostId: effectiveHostFilter,
          hostLabel,
          request,
          decide: entry.decideTodoDeletion,
        });
      }
    }
    return {
      scopedEntries: entries,
      deletionItems: deletions,
      deletionErrors: delErrors,
      hostErrors: todoErrors,
      loading: entry.loading,
    };
  }, [effectiveHostFilter, allTodoHosts, hosts, hostLabels, host.id]);

  const allTodos = useMemo(() => scopedEntries.map(entry => entry.todo), [scopedEntries]);
  const visible = useMemo(() => queryScopedTodos(scopedEntries, view, query), [scopedEntries, view, query]);

  function botsForHost(targetHostId: string): BotRecord[] {
    const reg = botHosts.get(targetHostId);
    if (reg) return [...reg.bots];
    if (localBotSnapshot?.hostId === targetHostId) return localBotSnapshot.bots;
    return [];
  }

  function resolveActions(targetHostId: string): TodoHostActions {
    const entry = allTodoHosts.get(targetHostId);
    if (entry) return entry;
    const unavailable = () => Promise.reject(new Error("目标主机当前不可用，请检查主机连接。"));
    return {
      createTodo: unavailable,
      updateTodo: unavailable,
      deleteTodo: unavailable,
      decideTodoDeletion: unavailable,
      captureTodo: unavailable,
    };
  }

  const writableHostOptions = useMemo(() => {
    const list = hostOptions
      .filter(option => allTodoHosts.has(option.id) && isTodoHostOnline(hosts, option.id) && !allTodoHosts.get(option.id)?.error)
      .map(option => ({ id: option.id, label: option.label }));
    return list.sort((left, right) => {
      if (left.id === host.id) return -1;
      if (right.id === host.id) return 1;
      return left.label.localeCompare(right.label);
    });
  }, [hostOptions, allTodoHosts, hosts, host.id]);

  function copy(todo: Todo) {
    const { projectName } = todo.source;
    void copyText(continuation(todo)).then(() => toast.show("已复制续接提示词" +
      (projectName ? "，请在「" + projectName + "」中继续。" : ""), { variant: "success" }),
      () => showPrompt(continuation(todo)));
  }

  function resumeOnHost(targetHostId: string, bot: BotRecord, todo: Todo) {
    const targetOpenDraft = allTodoHosts.get(targetHostId)?.openDraft
      ?? (targetHostId === host.id ? launcher.openDraft : undefined);
    if (!targetOpenDraft) {
      toast.error("无法跨主机打开该 Plus Bot 草稿，请切换到目标主机后重试。");
      return;
    }
    resumeDraft({ openDraft: targetOpenDraft }, targetHostId, bot, todo);
  }

  const reset = () => { resetView(); search(""); };
  const detail = scopedEntries.find(entry => entry.key === selectedKey);
  const split = !layout.compact && width >= 960;
  const compact = layout.compact || width - (detail && split ? 384 : 0) < 850;
  const defaultCreateHostId = effectiveHostFilter !== "all"
    ? effectiveHostFilter
    : writableHostOptions.some(option => option.id === host.id)
      ? host.id
      : writableHostOptions[0]?.id ?? host.id;

  return <View style={{ flex: 1, backgroundColor: t.surface0 }}
    onLayout={event => resize(event.nativeEvent.layout.width)}>
    {preview && <Segmented theme={theme} value={demo} onChange={setDemo}
      options={[{ value: "light", label: "浅色示例" }, { value: "dark", label: "深色示例" }]} />}
    {isMultiHost && <TodoHostFilterBar theme={theme} options={hostOptions} value={effectiveHostFilter} onChange={next => {
      setHostFilter(next);
      selectKey(undefined);
    }} />}
    <DeletionRequests theme={theme} items={deletionItems} errors={deletionErrors} showHostBadge={showHostBadge} />
    <View style={{ flex: 1, flexDirection: "row" }}>
      {(!detail || split) && <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: compact ? space.md : space.xl, gap: space.md }}>
        <TodoOverview theme={theme} todos={allTodos} create={() => edit("new")} />
        <View style={row}>
          <View style={{ flexGrow: 1, flexBasis: 220 }}>
            <SearchField theme={theme} value={query} onChangeText={search} placeholder="搜索标题、标签、项目或断点" />
          </View>
          <ViewControls {...{ theme, view, todos: allTodos, change, reset }} />
        </View>
        {warning && <Notice theme={theme} tone="warning" message={warning} />}
        {hostErrors.map(({ hostId: errHostId, hostLabel, message }) => (
          <Notice key={errHostId} theme={theme} tone="danger" message={showHostBadge ? `[${hostLabel}] ${message}` : message} />
        ))}
        {loading ? <Notice theme={theme} message="正在读取待办…" />
          : !visible.length && (!hostErrors.length || (showHostBadge && writableHostOptions.length > 0)) && <View style={{ paddingVertical: space.xxl, alignItems: "center", gap: space.md }}>
            <Icon name="ListChecks" color={t.accent} size={32} />
            <Text style={{ fontSize: font.title, fontWeight: "600", color: t.foreground }}>{allTodos.length ? "没有符合条件的待办" : "还没有待办"}</Text>
            {allTodos.length ? <Button theme={theme} label="重置筛选" size="sm" onPress={reset} />
              : <Text style={{ textAlign: "center", color: t.muted, lineHeight: 21 }}>在会话中输入 /todo 加一句备注，保存进展和下一步。</Text>}
          </View>}
        {groupScopedTodos(visible, view.group).map(group => <View key={JSON.stringify(group.key)}>
          <View style={{ ...row, backgroundColor: t.surface1, borderRadius: radius.small, padding: space.sm }}>
            <Text style={{ fontSize: font.small, fontWeight: "600", color: t.foreground, flexShrink: 1 }}>{group.title}</Text>
            <Text style={{ fontSize: font.small, color: t.muted }}>{group.items.length}</Text>
          </View>
          {group.items.map(entry => (
            <TodoRow
              key={entry.key}
              theme={theme}
              todo={entry.todo}
              bots={botsForHost(entry.hostId)}
              hostId={entry.hostId}
              currentHostId={host.id}
              hostLabel={showHostBadge ? entry.hostLabel : undefined}
              onUpdate={resolveActions(entry.hostId).updateTodo}
              compact={compact}
              selected={selectedKey === entry.key}
              open={() => selectKey(entry.key)}
            />
          ))}
        </View>)}
      </ScrollView>}
      {detail && <View style={split ? { width: 384 } : { flex: 1 }}>
        <TodoDetail
          key={detail.key}
          theme={theme}
          todo={detail.todo}
          bots={botsForHost(detail.hostId)}
          hostId={detail.hostId}
          currentHostId={host.id}
          hostLabel={showHostBadge ? detail.hostLabel : undefined}
          navigation={navigation}
          onUpdate={resolveActions(detail.hostId).updateTodo}
          onDelete={resolveActions(detail.hostId).deleteTodo}
          close={() => selectKey(undefined)}
          edit={() => edit(detail)}
          copy={() => copy(detail.todo)}
          resume={bot => resumeOnHost(detail.hostId, bot, detail.todo)}
        />
      </View>}
    </View>
    {editor && <TodoEditor
      theme={dialogTheme}
      hostId={editor === "new" ? defaultCreateHostId : editor.hostId}
      currentHostId={host.id}
      hostOptions={editor === "new" && showHostBadge && writableHostOptions.length > 1 ? writableHostOptions : undefined}
      bots={botsForHost(editor === "new" ? defaultCreateHostId : editor.hostId)}
      botsByHost={botsForHost}
      todo={editor === "new" ? undefined : editor.todo}
      onCreate={(targetHostId, input) => resolveActions(targetHostId).createTodo(input)}
      onUpdate={editor === "new" ? undefined : resolveActions(editor.hostId).updateTodo}
      close={() => edit(undefined)}
      onCreated={() => search("")}
    />}
    {!!manualCopy && <Modal open title="复制续接提示词" onOpenChange={open => { if (!open) showPrompt(""); }}>
      <Modal.Content>
        <Notice theme={dialogTheme} message="剪贴板不可用，请选中下方提示词复制。" />
        <Text selectable style={{ color: dialogTheme.colors.foreground, lineHeight: 22 }}>{manualCopy}</Text>
      </Modal.Content>
    </Modal>}
  </View>;
}

export function TodosScreen(props: PageProps) {
  const registered = useTodoHosts();
  const hosts = useHosts();
  const [demo, setDemo] = useState<keyof typeof previewThemes>("light");
  const preview = props.host.id === PREVIEW_SERVER_ID;
  const theme = readableSurfaceTheme(preview ? previewThemes[demo] : props.theme);
  const dialogTheme = preview ? readableSurfaceTheme(props.theme) : theme;
  const todoView = useTodoView();
  const [query, search] = useState("");
  const [editor, edit] = useState<ScopedTodo | "new">();
  const [manualCopy, showPrompt] = useState("");
  const [pending] = useState(props.initialCapture);
  useLayoutEffect(() => { if (props.initialCapture) props.clearCapture(); }, [props.initialCapture, props.clearCapture]);
  const [capture, setCapture] = useState(!!props.params.agentId || !!pending);
  const agent = useAgent(props.params.agentId || "");
  const [hostFilter, setHostFilter] = useState<string>(() => props.params.hostId ?? "all");
  const [selectedKey, selectKey] = useState<string>();
  const [width, resize] = useState(props.layout.compact ? 375 : 1200);

  const shared: TodosScreenSharedProps = {
    ...props,
    registered,
    hosts,
    preview,
    theme,
    dialogTheme,
    demo,
    setDemo,
    todoView,
    query,
    search,
    editor,
    edit,
    manualCopy,
    showPrompt,
    hostFilter,
    setHostFilter,
    selectedKey,
    selectKey,
    width,
    resize,
  };

  return <>
    {!registered.has(props.host.id)
      ? <LocalFallbackTodosScreen {...shared} />
      : <TodosScreenBody {...shared} localHostEntry={null} />}
    {capture && <CaptureDialog theme={dialogTheme} target={pending ?? { hostId: props.host.id, agentId: props.params.agentId, workspaceId: props.params.workspaceId,
      title: agent?.title || "未命名会话" }} close={() => setCapture(false)} />}
  </>;
}

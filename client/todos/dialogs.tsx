import { useVisibleProjects } from "../insights/projects";
import type { PluginTheme, RpcInput } from "@getpaseo/plugin";
import { useAgent, useAgents, useComposer, useProject, useRpc, type AgentRef, type PluginComposer, type ProjectRef } from "@getpaseo/plugin/client";
import { Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useRef, useState } from "react";
import { Switch, Text, View } from "react-native";
import type { BotRecord } from "../../shared/bots";
import type { BotHost } from "../bots/host-registry";
import { useBotHosts } from "../bots/store";
import { useUpstreamBots } from "../bots/use-upstream";
import { getTodoHost } from "./host-registry";
import { assigneeChoices, priorities, states } from "./model";
import { todoAttributes, captureTodo, createTodo, updateTodo, type Todo } from "../../shared/todos";
import { Button, Notice, SegmentedControl, row } from "../ui/primitives";
import { fieldStyle, font, space } from "../ui/tokens";

type DialogProps = { theme: PluginTheme; hostId: string; close(): void };
export type CaptureTarget = { workspaceId: string; hostId: string; title: string; agentId?: string; note?: string;
  capture?: BotHost["capture"] };
export type CaptureOpeners = Map<PluginComposer, (target: CaptureTarget) => void>;

export function CaptureAnchor({ theme, openers }: { theme: PluginTheme; openers: CaptureOpeners }) {
  const composer = useComposer();
  const sequence = useRef(0);
  const [request, setRequest] = useState<{ id: number; target: CaptureTarget }>();
  useLayoutEffect(() => {
    if (composer.context !== "agent") return;
    const open = (target: CaptureTarget) => setRequest({ id: ++sequence.current, target });
    openers.set(composer, open);
    return () => { if (openers.get(composer) === open) openers.delete(composer); };
  }, [composer, openers]);
  return request ? <CaptureDialog key={request.id} theme={theme} target={request.target}
    close={() => setRequest(current => current === request ? undefined : current)} /> : null;
}

function AgentChoice({ reference, theme, selected, choose }: {
  reference: AgentRef; theme: PluginTheme; selected: boolean; choose(): void;
}) {
  const agent = useAgent(reference);
  return <Button theme={theme} size="sm" label={agent?.title || reference.id} selected={selected} onPress={choose} />;
}

function ProjectChoice({ reference, theme, selected, choose, disabled }: {
  disabled: boolean;
  reference: ProjectRef; theme: PluginTheme; selected: boolean; choose(): void;
}) {
  const project = useProject(reference);
  return project && <Button theme={theme} size="sm" disabled={disabled} label={project.displayName} selected={selected} onPress={choose} />;
}

function useSave(close: () => void) {
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(action: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败，请重试。");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return { busy, error, save, cancel: () => { if (!lock.current) close(); } };
}

function Fields({ theme, title, note, setTitle, setNote, busy }: {
  theme: PluginTheme; title: string; note: string; busy: boolean; setTitle(value: string): void; setNote(value: string): void;
}) {
  const style = fieldStyle(theme);
  return <>
    <TextInput accessibilityLabel="待办标题" placeholder="待办标题" value={title} onChangeText={setTitle} editable={!busy}
      style={style} maxLength={240} placeholderTextColor={theme.colors.foregroundMuted} />
    <TextInput accessibilityLabel="备注" placeholder="备注或下一步（可选）" value={note} onChangeText={setNote} editable={!busy}
      style={[style, { minHeight: 76 }]} multiline maxLength={4000} placeholderTextColor={theme.colors.foregroundMuted} />
  </>;
}

export function CaptureDialog({ theme, target, close }: Omit<DialogProps, "hostId"> & { target: CaptureTarget }) {
  const [title, setTitle] = useState(target.title.slice(0, 240));
  const [note, setNote] = useState(target.note ?? "");
  const [archiveSource, setArchive] = useState(false);
  const [selected, select] = useState(target.agentId);
  const agents = useAgents({ hosts: [target.hostId], where: a => a.workspaceId === target.workspaceId && !a.background });
  const agentId = selected || (agents.length === 1 ? agents[0].id : undefined);
  const capture = useRpc(captureTodo);
  const toast = useToast();
  const { busy, error, save, cancel } = useSave(close);
  return <Modal open title="转入待办" onOpenChange={open => { if (!open) cancel(); }}>
    <Modal.Content>
      {!target.agentId && agents.length > 1 && <View style={row}>
        <Text style={{ color: theme.colors.foreground }}>选择会话</Text>
        {agents.map(a => <AgentChoice key={a.key} theme={theme} reference={a} selected={selected === a.id} choose={() => select(a.id)} />)}
      </View>}
      {!target.agentId && !agents.length && <Notice theme={theme} message="工作区中未找到可转入的会话。" />}
      <Fields {...{ theme, title, setTitle, note, setNote, busy }} />
      {note.length > 4000 && <Notice theme={theme} tone="danger" message="请将备注缩短至 4000 字以内。" />}
      <View style={{ ...row, justifyContent: "space-between" }}>
        <Text style={{ color: theme.colors.foreground, fontSize: font.body }}>存入后归档原会话</Text>
        <Switch accessibilityLabel="存入后归档原会话" value={archiveSource} onValueChange={setArchive} disabled={busy} />
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, lineHeight: 20, fontSize: font.small }}>
        使用已配置的模型总结近期脱敏对话。运行中或待审批的会话会保留。
      </Text>
      {!!error && <Notice theme={theme} tone="danger" message={error} />}
      <View style={{ ...row, justifyContent: "flex-end" }}>
        <Button theme={theme} label="取消" onPress={cancel} disabled={busy} />
        <Button theme={theme} label={busy ? "正在提炼断点…" : "存入待办"} busy={busy} variant="primary"
          disabled={busy || !agentId || !title.trim() || note.length > 4000} onPress={() => agentId && save(async () => {
            const invoke = target.capture ?? getTodoHost(target.hostId)?.captureTodo ?? capture;
            const result = await invoke({ agentId, workspaceId: target.workspaceId, hostId: target.hostId, title, note, archiveSource });
            toast.show(result.warning ? "已存入待办。" + result.warning : result.archived ? "已存入待办并归档" : "已存入待办",
              { variant: result.warning ? "warning" : "success" });
          })} />
      </View>
    </Modal.Content>
  </Modal>;
}

type LinkField = "projectId" | "assigneeBotId";

function LinkChoices({ theme, hostId, currentHostId, bots, field, value, choose, busy }: {
  theme: PluginTheme; hostId: string; currentHostId?: string; bots: BotRecord[]; field: LinkField;
  value?: string | null; choose(id: string | null): void; busy?: boolean;
}) {
  const projects = useVisibleProjects({ hosts: [hostId] });
  const botHosts = useBotHosts();
  const registeredBotHost = botHosts.get(hostId);
  const useLocalUpstream = field === "assigneeBotId" && !registeredBotHost && (!currentHostId || hostId === currentHostId);
  const upstream = useUpstreamBots(hostId, useLocalUpstream);
  const upstreamBots = registeredBotHost
    ? [...registeredBotHost.upstream.values()]
    : useLocalUpstream
      ? (upstream.data?.bots ?? [])
      : [];
  return <View style={row}>
    <Button disabled={busy} theme={theme} size="sm" label={field === "projectId" ? "无项目" : "未分配"}
      selected={!value} onPress={() => choose(null)} />
    {field === "projectId" ? projects.map(p =>
      <ProjectChoice disabled={!!busy} theme={theme} key={p.key} reference={p} selected={value === p.id} choose={() => choose(p.id)} />)
      : assigneeChoices(bots, upstreamBots).map(b => <Button disabled={busy} theme={theme} key={b.id} size="sm" selected={value === b.id}
        label={b.name} onPress={() => choose(b.id)} />)}
  </View>;
}

export function TodoEditor({
  theme,
  hostId,
  currentHostId,
  hostOptions,
  todo,
  bots,
  botsByHost,
  onCreate,
  onUpdate,
  close,
  onCreated,
}: DialogProps & {
  currentHostId?: string;
  hostOptions?: readonly { id: string; label: string }[];
  todo?: Todo;
  bots: BotRecord[];
  botsByHost?: (hostId: string) => BotRecord[];
  onCreate?: (targetHostId: string, input: RpcInput<typeof createTodo>) => Promise<unknown>;
  onUpdate?: (input: RpcInput<typeof updateTodo>) => Promise<unknown>;
  onCreated(): void;
}) {
  const [targetHostId, setTargetHostId] = useState(hostId);
  const effectiveHostId = todo ? hostId : targetHostId;
  const effectiveBots = botsByHost ? botsByHost(effectiveHostId) : bots;
  const [title, setTitle] = useState(todo?.title ?? "");
  const [note, setNote] = useState(todo?.note ?? "");
  const [summary, setSummary] = useState(todo?.summary ?? "");
  const [field, select] = useState<LinkField>();
  const [links, setLinks] = useState<Pick<Todo, LinkField>>({});
  const create = useRpc(createTodo);
  const update = useRpc(updateTodo);
  const { busy, error, save, cancel } = useSave(close);
  const showHostPicker = !todo && Boolean(hostOptions && hostOptions.length > 1);
  return <Modal open title={todo ? "编辑待办" : "新建待办"} onOpenChange={open => { if (!open) cancel(); }}>
    <Modal.Content>
      {showHostPicker && hostOptions ? <View style={row}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>目标主机</Text>
        {hostOptions.map(option => (
          <Button
            key={option.id}
            theme={theme}
            size="sm"
            label={option.label}
            accessibilityLabel={`目标主机 · ${option.label}`}
            disabled={busy}
            selected={targetHostId === option.id}
            onPress={() => {
              if (option.id === targetHostId) return;
              setTargetHostId(option.id);
              setLinks({});
            }}
          />
        ))}
      </View> : null}
      <Fields {...{ theme, title, setTitle, note, setNote, busy }} />
      <TextInput accessibilityLabel="断点摘要" value={summary} editable={!busy} onChangeText={setSummary} multiline maxLength={6000}
        style={[fieldStyle(theme), { minHeight: 90 }]} placeholder="断点摘要（可选）" placeholderTextColor={theme.colors.foregroundMuted} />
      <View style={row}>
        <Button theme={theme} label="关联项目" disabled={busy} selected={field === "projectId"} onPress={() => select("projectId")} />
        <Button theme={theme} label="关联 Bot" disabled={busy} selected={field === "assigneeBotId"} onPress={() => select("assigneeBotId")} />
      </View>
      {field && <LinkChoices theme={theme} hostId={effectiveHostId} currentHostId={currentHostId} bots={effectiveBots} field={field} busy={busy}
        value={field in links ? links[field] : todo?.[field]}
        choose={value => setLinks({ ...links, [field]: value })} />}
      {!!error && <Notice theme={theme} tone="danger" message={error} />}
      <View style={{ ...row, justifyContent: "flex-end" }}>
        <Button theme={theme} label="取消" onPress={cancel} disabled={busy} />
        <Button theme={theme} label="保存" variant="primary" busy={busy} disabled={busy || !title.trim()}
          onPress={() => save(async () => {
            if (todo) {
              const invoke = onUpdate ?? update;
              await invoke({ id: todo.id, changes: {
                ...(title !== todo.title && { title }), ...(note !== todo.note && { note }),
                ...(summary !== todo.summary && { summary }), ...links,
              } });
            } else {
              const payload: RpcInput<typeof createTodo> = { title, note, summary, ...links };
              if (onCreate) await onCreate(effectiveHostId, payload);
              else await create(payload);
              onCreated();
            }
          })} />
      </View>
    </Modal.Content>
  </Modal>;
}

export type QuickField = LinkField | "priority" | "status" | "dueDate" | "labels";

export function QuickEdit({ theme, hostId, currentHostId, bots, todo, field, save, close }: {
  hostId: string; currentHostId?: string; bots: BotRecord[];
  theme: PluginTheme; todo: Todo; field: QuickField; close(): void;
  save(changes: Partial<Pick<Todo, QuickField>>): void;
}) {
  const [text, setText] = useState(field === "labels" ? todo.labels?.join(", ") ?? "" : todo.dueDate ?? "");
  const labels = [...new Set(text.split(/[,，]/).map(s => s.trim()).filter(Boolean))];
  const date = field === "dueDate";
  const parsed = date ? todoAttributes.shape.dueDate.safeParse(text.trim() || null)
    : todoAttributes.shape.labels.safeParse(labels);
  return <View style={{ gap: space.sm, padding: space.sm, backgroundColor: theme.colors.surface1 }}>
    {field === "projectId" || field === "assigneeBotId" ?
      <LinkChoices theme={theme} hostId={hostId} currentHostId={currentHostId} bots={bots} field={field}
        value={todo[field]} choose={id => save({ [field]: id })} />
      : field === "priority" ? <SegmentedControl theme={theme} options={priorities} value={todo.priority ?? "none"}
      onChange={value => save({ priority: value === "none" ? null : value })} />
      : field === "status" ? <SegmentedControl theme={theme} options={states} value={todo.status}
        onChange={status => save({ status })} />
      : <>
        <Text style={{ color: theme.colors.foreground }}>{date ? "截止日期 · YYYY-MM-DD" : "标签 · 用逗号分隔"}</Text>
        <TextInput accessibilityLabel={date ? "截止日期" : "标签"} value={text} onChangeText={setText} style={fieldStyle(theme)} />
        {!parsed.success && <Notice theme={theme} tone="danger" message={date ? "请输入有效日期" : "最多 30 个标签，每个不超过 40 字"} />}
        <View style={row}>
          <Button theme={theme} size="sm" label="应用" variant="primary" disabled={!parsed.success}
            onPress={() => save(date ? { dueDate: text.trim() || null } : { labels })} />
          <Button theme={theme} size="sm" label="清空" onPress={() => save(date ? { dueDate: null } : { labels: [] })} />
          <Button theme={theme} size="sm" label="取消" onPress={close} />
        </View>
      </>}
  </View>;
}

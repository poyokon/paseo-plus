import type { PluginTheme } from "@getpaseo/plugin";
import { useAgent, useAgents, useComposer, useProject, useProjects, useRpc, type AgentRef, type PluginComposer, type ProjectRef } from "@getpaseo/plugin/client";
import { Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useRef, useState } from "react";
import { Switch, Text, View } from "react-native";
import type { BotRecord } from "../../shared/bots";
import { captureTodo, createTodo, updateTodo, type Todo } from "../../shared/todos";
import { Button, Notice, SegmentedControl, row } from "../ui/primitives";
import { fieldStyle, font, space } from "../ui/tokens";

type DialogProps = { theme: PluginTheme; hostId: string; close(): void };
export type CaptureTarget = { workspaceId: string; hostId: string; title: string; agentId?: string; note?: string };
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
            const result = await capture({ agentId, workspaceId: target.workspaceId, hostId: target.hostId, title, note, archiveSource });
            toast.show(result.warning ? "已存入待办。" + result.warning : result.archived ? "已存入待办并归档" : "已存入待办",
              { variant: result.warning ? "warning" : "success" });
          })} />
      </View>
    </Modal.Content>
  </Modal>;
}

export function TodoEditor({ theme, hostId, todo, bots, close, onCreated }: DialogProps & { todo?: Todo; bots: BotRecord[]; onCreated(): void }) {
  const [title, setTitle] = useState(todo?.title ?? "");
  const [note, setNote] = useState(todo?.note ?? "");
  const [summary, setSummary] = useState(todo?.summary ?? "");
  const [kind, setKind] = useState<"manual" | "bot" | "workspace">("manual");
  const [link, setLink] = useState<string>();
  const projects = useProjects({ hosts: [hostId] });
  const create = useRpc(createTodo);
  const update = useRpc(updateTodo);
  const { busy, error, save, cancel } = useSave(close);
  return <Modal open title={todo ? "编辑待办" : "新建待办"} onOpenChange={open => { if (!open) cancel(); }}>
    <Modal.Content>
      <Fields {...{ theme, title, setTitle, note, setNote, busy }} />
      <TextInput accessibilityLabel="断点摘要" value={summary} editable={!busy} onChangeText={setSummary} multiline maxLength={6000}
        style={[fieldStyle(theme), { minHeight: 90 }]} placeholder="断点摘要（可选）" placeholderTextColor={theme.colors.foregroundMuted} />
      {!todo && <View style={{ gap: space.sm }}>
        <SegmentedControl disabled={busy} theme={theme} value={kind} options={[["manual", "不关联"], ["bot", "关联 Bot"], ["workspace", "关联项目"]]}
          onChange={value => { setKind(value); setLink(undefined); }} />
        {kind === "bot" && <View style={row}>{bots.length ? bots.map(b =>
          <Button disabled={busy} theme={theme} key={b.id} size="sm" selected={link === b.id} label={b.name} onPress={() => setLink(b.id)} />)
          : <Notice theme={theme} message="暂无可用 Bot" />}</View>}
        {kind === "workspace" && <View style={row}>{projects.length ? projects.map(p =>
          <ProjectChoice disabled={busy} theme={theme} key={p.key} reference={p} selected={link === p.id} choose={() => setLink(p.id)} />)
          : <Notice theme={theme} message="暂无可用项目" />}</View>}
      </View>}
      {!!error && <Notice theme={theme} tone="danger" message={error} />}
      <View style={{ ...row, justifyContent: "flex-end" }}>
        <Button theme={theme} label="取消" onPress={cancel} disabled={busy} />
        <Button theme={theme} label="保存" variant="primary" busy={busy} disabled={busy || !title.trim() || (kind !== "manual" && !link)}
          onPress={() => save(async () => {
            if (todo) await update({ id: todo.id, changes: { title, note, summary } });
            else {
              await create({ title, note, summary, botId: kind === "bot" ? link : undefined, projectId: kind === "workspace" ? link : undefined });
              onCreated();
            }
          })} />
      </View>
    </Modal.Content>
  </Modal>;
}

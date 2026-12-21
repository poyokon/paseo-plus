import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { Text, View } from "react-native";
import type { z } from "zod";
import { cleanBranches, previewBranches, type WorktreeRow } from "../../shared/worktrees";
import { Button, Card, Notice, row } from "../ui/primitives";
import { createUiTokens, font, space } from "../ui/tokens";

type Props = {
  theme: PluginScreenProps["theme"];
  target: WorktreeRow;
  onResults: (results: z.output<typeof cleanBranches.output>["results"]) => void;
};

export function BranchCleanup({ theme, target, onResults }: Props) {
  const preview = useRpc(previewBranches);
  const execute = useRpc(cleanBranches);
  const [plan, setPlan] = useState<z.output<typeof previewBranches.output>>();
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const pending = useRef(false);
  const t = createUiTokens(theme);
  const text = { color: t.foreground, fontSize: font.body };
  const muted = { color: t.muted, fontSize: font.small };
  async function run(label: string, operation: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(label);
    setError("");
    try {
      await operation();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      pending.current = false;
      setBusy("");
    }
  }
  function load(index: number) {
    void run("核验本地分支和远端合并状态", async () => {
      setPlan(undefined);
      setSelected([]);
      const result = await preview({ repositoryId: target.id, projectId: target.projectId, page: index });
      setPlan(result);
      setPage(index);
      setSelected(result.items.filter((item) => !item.reason).map((item) => item.id));
    });
  }
  return <>
    <Button theme={theme} label="预览未检出分支" size="sm" disabled={!!busy} onPress={() => load(0)} />
    {(plan || !!busy || !!error) && <Modal title="清理已合并的本地分支" open
      onOpenChange={(open) => { if (!open && !pending.current) { setPlan(undefined); setError(""); } }}>
      <Modal.Content contentContainerStyle={{ gap: space.md }}>
        <Text selectable style={text}>{target.repository}</Text>
        <Text style={muted}>仅检查没有工作树占用的本地分支。确认后保留本地恢复引用，远端分支和工作树不变。</Text>
        {!!busy && <Text accessibilityLiveRegion="polite" style={text}>{busy}…</Text>}
        {!!error && <Notice theme={theme} tone="danger" message={error} />}
        {plan?.items.length === 0 && <Text style={muted}>没有未检出的本地分支</Text>}
        {plan?.items.map((item) => <Card theme={theme} compact key={item.id}>
          <View style={row}>
            <Text selectable style={{ ...text, flex: 1, fontWeight: "700" }}>{item.branch}</Text>
            {!item.reason && <Button theme={theme} size="sm" label={selected.includes(item.id) ? "已选" : "选择"}
              disabled={!!busy} selected={selected.includes(item.id)} onPress={() => setSelected((prev) =>
                prev.includes(item.id) ? prev.filter((id) => id !== item.id) : [...prev, item.id])} />}
          </View>
          <Text selectable style={muted}>{item.head.slice(0, 12)} · {item.reason || "已核实合并"}</Text>
          {!!item.pr && <Text selectable style={muted}>{item.pr}</Text>}
        </Card>)}
        <View style={row}>
          {page > 0 && <Button theme={theme} label="上一页" disabled={!!busy} onPress={() => load(page - 1)} />}
          {plan?.hasMore && <Button theme={theme} label="下一页" disabled={!!busy} onPress={() => load(page + 1)} />}
          <Button theme={theme} label="取消" disabled={!!busy} onPress={() => { setPlan(undefined); setError(""); }} />
          <Button theme={theme} label={`确认删除本页选中分支（${selected.length}）`} variant="danger"
            disabled={!!busy || !plan?.token || !selected.length} onPress={() => void run("重新核验并清理", async () => {
              if (!plan?.token || !selected.length) return;
              const token = plan.token;
              setPlan(undefined);
              const result = await execute({ token, ids: selected });
              onResults(result.results);
            })} />
        </View>
      </Modal.Content>
    </Modal>}
  </>;
}

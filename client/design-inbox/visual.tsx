import { ProjectEditor } from "./project-rule";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Image, Text, View } from "react-native";
import { BOT_IMAGE_BYTES } from "../../shared/bots";
import { visualQuality, type Preference, type Quality, changeVisual, type Project, extractVisual, readImage, submitMaterial, visualList, type Material } from "../../shared/design-visual";
import { clipboardImages, readImage as readFileImage, type PasteEvent } from "../bots/Composer";
import { Button, Card, Notice, row } from "../ui/primitives";
import { createUiTokens, fieldStyle, font, space } from "../ui/tokens";

const browser = globalThis as unknown as {
  document?: { getElementById(id: string): {
    addEventListener(name: "paste", listener: (event: PasteEvent) => void): void;
    removeEventListener(name: "paste", listener: (event: PasteEvent) => void): void;
  } | null };
};

export function VisualLearning({ theme, profiles, reports = false, initialId, close }: { theme: PluginTheme; profiles?: Preference[]; reports?: boolean; initialId?: string; close(): void }) {
  const t = createUiTokens(theme);
  const slot = useId();
  const report = useRpc(visualQuality);
  const [quality, setQuality] = useState<Quality[]>();
  const change = useRpc(changeVisual);
  const [projects, setProjects] = useState<Project[]>([]);
  const extract = useRpc(extractVisual);
  const [target, setTarget] = useState("");
  const submit = useRpc(submitMaterial);
  const list = useRpc(visualList);
  const read = useRpc(readImage);
  const [items, setItems] = useState<Material[]>([]);
  const [current, select] = useState<Material>();
  const [data, setData] = useState("");
  const preview = useMemo(() => ({ uri: "data:image/png;base64," + data }), [data]);
  const [broken, setBroken] = useState<typeof preview>();
  const [note, setNote] = useState("");
  const [error, fail] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  async function execute(task: () => Promise<unknown>) {
    if (lock.current) return;
    lock.current = true;
    fail("");
    setBusy(true);
    try { await task(); }
    catch (e) {
      const message = e instanceof Error ? e.message : "";
      fail(message && !/base64|[A-Za-z0-9+/]{80}/.test(message) ? message.slice(0, 180) : "操作失败，请重试");
    }
    finally { lock.current = false; setBusy(false); }
  }
  async function refresh() {
    const result = await list({});
    setQuality(undefined);
    setItems(result.materials);
    setProjects(result.projects);
    setTarget(result.target);
    select(old => old && result.materials.find(item => item.id === old.id));
    return result.materials;
  }
  async function load() {
    const entries = await refresh();
    if (!initialId) return;
    const item = entries.find(entry => entry.id === initialId);
    if (!item) throw new Error("素材已变更，请返回列表刷新");
    select(item);
    setData((await read({ id: initialId })).data);
  }
  useLayoutEffect(() => { void execute(load); }, []);
  useLayoutEffect(() => {
    if (current || reports || initialId) return;
    const element = browser.document?.getElementById(slot);
    const paste = (event: PasteEvent) => {
      const files = event.clipboardData && clipboardImages(event.clipboardData);
      if (!files?.length || lock.current) return;
      event.preventDefault();
      void execute(async () => {
        const file = files[0];
        if (files.length !== 1 || !file?.size || file.type !== "image/png" || file.size > BOT_IMAGE_BYTES) {
          throw new Error("请一次粘贴一张 PNG 截图，最大 4 MiB");
        }
        const image = await readFileImage(file).catch(() => { throw new Error("无法读取，请重新粘贴"); });
        setData(image.data);
      });
    };
    element?.addEventListener("paste", paste);
    return () => element?.removeEventListener("paste", paste);
  }, [slot, current]);
  const muted = { color: t.muted, fontSize: font.small };
  const title = { color: t.foreground, fontSize: font.title, fontWeight: "600" as const };
  function reset() { select(undefined); setData(""); setBroken(undefined); setQuality(undefined); setNote(""); fail(""); }
  return <View style={{ flex: 1, minHeight: 0 }}>
    <View style={{ ...row, padding: space.md }}>
      <Button theme={theme} label="返回" icon="ChevronLeft" variant="ghost" disabled={busy} onPress={close} />
      <Text style={title}>{reports ? "质量报告" : "AI 学习"}</Text>
    </View>
    <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled">
      <View style={{ width: "100%", maxWidth: 720, alignSelf: "center", padding: space.md, gap: space.md }}>
        {!reports && (!initialId || current) && <Card theme={theme} style={{ gap: space.md }}>
          <Text style={title}>{current ? "素材详情" : "提交素材"}</Text>
          {current ? <Text style={muted}>{current.note || "未填写说明"} · {current.width} × {current.height}</Text> :
            <View nativeID={slot} style={{ gap: space.sm }}>
              <Text style={muted}>在下方粘贴一张 PNG 截图（≤ 4 MiB）。提交只保存到当前宿主。</Text>
              <TextInput accessibilityLabel="粘贴截图与学习重点" multiline maxLength={500} editable={!busy}
                style={fieldStyle(theme)} placeholderTextColor={t.muted} placeholder="粘贴截图，可选填学习重点"
                value={note} onChangeText={setNote} />
            </View>}
          {!!data && <Image accessibilityLabel="截图预览" source={preview}
            resizeMode="contain" style={{ width: "100%", height: 200 }} onError={() => setBroken(preview)} />}
          {!!data && broken === preview && !error && <Notice theme={theme} tone="danger" message="截图无法预览，请重新截取" />}
          {current && !current.observation && (target ? <>
            <Text style={muted}>提炼会发送截图和说明到 {target}。请先确认已去除隐私内容。</Text>
            <Button theme={theme} label="同意发送并提炼" variant="primary" disabled={busy}
              onPress={() => void execute(async () => {
                await extract({ id: current.id, consentTarget: target });
                await refresh();
              })} />
          </> : <Notice theme={theme} tone="warning" message="尚无视觉模型。请检查宿主 Antigravity CLI 图片能力或在 Next Prompt 选择兼容视觉接口后刷新，素材仍保存在宿主。" />)}
          {current?.observation && <>
            <Text style={title}>候选规则</Text>
            <Text style={muted}>{current.model} · {current.observation.region}</Text>
            <Text selectable style={{ color: t.foreground }}>{current.observation.evidence}</Text>
            <ProjectEditor profiles={profiles} key={current.id} theme={theme} item={current} projects={projects} busy={busy}
              change={input => void execute(async () => { await change(input); await refresh(); })} />
          </>}
          <View style={row}>
            {current ? !initialId && <Button theme={theme} label="提交新截图" onPress={reset} disabled={busy} /> : <>
              {!!data && <Button theme={theme} label="移除图片" disabled={busy} onPress={() => { setData(""); fail(""); }} />}
              <Button theme={theme} label="提交素材" variant="primary" disabled={busy || !data || broken === preview}
                onPress={() => void execute(async () => {
                  const saved = await submit({ image: { mimeType: "image/png", data }, note });
                  select(saved);
                  await refresh();
                })} />
            </>}
          </View>
        </Card>}
        {current?.rule && <>
          <Button theme={theme} label={quality ? "刷新质量报告" : "查看质量报告"} disabled={busy}
            onPress={() => void execute(async () => setQuality(await report({ id: current.id })))} />
          {quality && !quality.length && <Text style={muted}>保留的任务记录中尚无此规则。</Text>}
          {quality?.map(entry => <Card key={[entry.task, entry.revision, entry.round, entry.itemId].join("/")} theme={theme} style={{ gap: space.sm }}>
            <Text style={title}>{entry.state} · 规则 v{entry.version} · {entry.itemId}</Text>
            <Text selectable style={muted}>任务 {entry.task} · 需求 v{entry.revision} · 返工 {entry.round} 次</Text>
            <Text selectable style={{ color: t.foreground }}>检查 · {entry.check}</Text>
            <Text selectable style={muted}>开发执行 {entry.builder || "未确认送达"}{"\n"}复核执行 {entry.reviewer || "未确认送达"}</Text>
            <Text selectable style={{ color: t.foreground }}>{entry.observed ?
              [entry.reviewerId, entry.file, entry.observed].join("\n") : entry.reason ?? "暂无匹配的独立核验证据"}</Text>
          </Card>)}
        </>}
        {busy && <Text style={muted}>处理中…</Text>}
        {!!error && <Notice theme={theme} tone="danger" message={error}><Button theme={theme} label="重新加载" disabled={busy} onPress={() => void execute(load)} /></Notice>}
        {!initialId && <>
        <View style={row}>
          <Text style={title}>{reports ? "项目规则与工厂证据" : "学习记录"}</Text>
          <Button theme={theme} label="刷新" disabled={busy} onPress={() => void execute(refresh)} />
        </View>
        {items.filter(item => !reports || item.rule).map(item => <Card key={item.id} theme={theme} style={{ gap: space.sm }}>
          <Text style={muted} numberOfLines={2}>{item.id.slice(0, 10)} · {item.rule ? item.rule.paused ? "已暂停" : "已采纳" : item.ignored ? "已忽略" : item.observation ? "待确认" : "待提炼"} · {item.note || "截图"} · {new Date(item.created).toLocaleString()}</Text>
          <Button theme={theme} label={reports ? "查看质量报告" : "查看素材"} disabled={busy || (!current && !!(note || data))}
            onPress={() => void execute(async () => {
              if (reports) {
                const results = await report({ id: item.id });
                select(item);
                setQuality(results);
                return;
              }
              const image = await read({ id: item.id });
              setQuality(undefined);
              setData(image.data);
              select(item);
            })} />
        </Card>)}
        {reports && !busy && !items.some(item => item.rule) && <Text style={muted}>暂无项目规则，采纳截图建议后可在这里追踪工厂证据。</Text>}
        {!reports && !busy && !items.length && <Text style={muted}>还没有素材，粘贴截图开始学习。</Text>}
        </>}
      </View>
    </ScrollView>
  </View>;
}

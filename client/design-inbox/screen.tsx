import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, useRpc, useSubscription, type PluginScreenProps, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, SidebarRow, TextInput } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  applyProposal, DESIGN_INBOX_SCREEN_ID, discardProposal, refineProposal, designSettings, scanInbox, updateInbox, watchInbox, type InboxEvent, type InboxSnapshot, type Proposal, type Rule,
} from "../../shared/design-inbox";
import { BotsSurface } from "../bots/BotsSurface";
import { botColumns, LIST_WIDTH, PANEL_HEADER_HEIGHT } from "../bots/columns";
import { Badge, Button, Card, ConfirmBar, Notice, SearchField, SegmentedControl, row } from "../ui/primitives";
import { createUiTokens, fieldStyle, font, radius, readableSurfaceTheme, readableTextColor, space, stroke } from "../ui/tokens";

type Themed = { theme: PluginTheme };
const filters = [["pending", "待审"], ["applied", "已应用"], ["discarded", "已抛弃"]] as const;
const fill = { flex: 1, minWidth: 0, minHeight: 0 };
const header = { ...row, flexWrap: "nowrap", height: PANEL_HEADER_HEIGHT, paddingHorizontal: space.md,
  borderBottomWidth: stroke.thin, justifyContent: "space-between" } as const;
const origin = (item: Proposal) => item.source.kind === "factory-rework" ? "实战踩坑" : "外部规范";

export function inboxSelectionTheme(theme: PluginTheme): PluginTheme {
  const { accent, surface0, surface1, surface2, statusSuccess } = theme.colors;
  if (readableTextColor(accent, surface0, surface1, surface2) === accent) return theme;
  return { ...theme, colors: { ...theme.colors, accent: readableTextColor(statusSuccess, surface0, surface1, surface2) } };
}

export function useDesignInbox() {
  const [event, setEvent] = useState<InboxEvent>();
  const snapshot = event && "items" in event ? event : undefined;
  const [attempt, retry] = useState(0);
  const sub = useSubscription(watchInbox, { attempt }, setEvent);
  const apply = useRpc(applyProposal);
  const refine = useRpc(refineProposal);
  const discard = useRpc(discardProposal);
  const scan = useRpc(scanInbox);
  const save = useRpc(updateInbox);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const lock = useRef(false);
  const offline = sub.status === "error" ? sub.error.message : sub.status === "closed" ? "订阅已断开" :
    event && "error" in event ? event.error : "";
  async function execute(label: string, task: () => Promise<unknown>) {
    if (lock.current || sub.status !== "live") return;
    lock.current = true;
    setBusy(label);
    setError("");
    try { await task(); }
    catch (cause) { setError(String(cause).slice(0, 240)); }
    finally { lock.current = false; setBusy(""); }
  }
  return { snapshot, offline, retry: () => retry(attempt + 1), error, clear: () => setError(""),
    disabled: !!busy || sub.status !== "live", busy, execute, save, apply, refine, discard,
    scan: () => execute("scan", () => scan({})),
    count: snapshot?.items.filter(item => item.status === "pending").length ?? 0 };
}

type Feed = ReturnType<typeof useDesignInbox>;
type Controls = Themed & { feed: Feed };

function Settings({ theme, feed, settings, close }: Controls & { settings: InboxSnapshot["settings"]; close(): void }) {
  const [enabled, toggle] = useState(settings.enabled);
  const [hours, setHours] = useState(String(settings.intervalHours));
  const [target, setTarget] = useState(settings.target);
  const parsed = designSettings.safeParse({ enabled, intervalHours: /^\d+$/.test(hours) ? Number(hours) : 0, target });
  const input = { style: fieldStyle(theme), editable: !feed.disabled };
  return <ScrollView style={{ flexGrow: 0, maxHeight: "55%", borderBottomWidth: stroke.thin, borderColor: theme.colors.border }}
    contentContainerStyle={{ gap: space.sm, padding: space.md }}>
    <View style={row}>
      <Button theme={inboxSelectionTheme(theme)} label={enabled ? "定时扫描已开启" : "定时扫描已关闭"} selected={enabled}
        disabled={feed.disabled} onPress={() => toggle(!enabled)} />
      <Text style={{ color: theme.colors.foreground }}>周期（小时）</Text>
      <TextInput {...input} accessibilityLabel="扫描周期" keyboardType="number-pad" value={hours} onChangeText={setHours} />
    </View>
    <Text style={{ color: theme.colors.foreground }}>规范库路径</Text>
    <TextInput {...input} accessibilityLabel="规范库路径" autoCapitalize="none" value={target} onChangeText={setTarget} />
    {!parsed.success && <Notice theme={theme} tone="warning" message={parsed.error.issues[0]?.path[0] === "target"
      ? "请填写以 / 或 ~/ 开头的 anti-patterns.jsonl 路径" : "周期须为 1–720 的整数"} />}
    <View style={row}>
      <Button theme={theme} label="保存设置" disabled={feed.disabled || !parsed.success}
        onPress={() => parsed.success && void feed.execute("save", async () => { await feed.save(parsed.data); close(); })} />
      <Button theme={theme} label="取消" variant="ghost" onPress={close} disabled={!!feed.busy} />
    </View>
  </ScrollView>;
}

function Comparison({ theme, draft }: Themed & { draft: Rule }) {
  const t = createUiTokens(theme);
  return <View style={{ gap: space.sm }}>
    {(["dont", "do"] as const).map(key => <Card key={key} compact theme={theme} tone={key === "do" ? "success" : "warning"}>
      <Text style={{ color: key === "do" ? t.success : t.warning, fontSize: font.small, fontWeight: "700" }}>
        {key === "do" ? "DO" : "DON'T"}
      </Text>
      <Text selectable style={{ color: t.foreground, fontSize: font.body }}>{draft[key]}</Text>
    </Card>)}
  </View>;
}

function Actions({ theme, item, target, feed }: Controls & { item: Proposal; target: string }) {
  const [mode, setMode] = useState<"view" | "edit" | "discard">("view");
  const [feedback, setFeedback] = useState("");
  const { disabled, execute, busy } = feed;
  const selection = { id: item.id, revision: item.revision };
  const compact = { theme, size: "sm", disabled } as const;
  if (mode === "discard") return <ConfirmBar theme={theme} label="确认抛弃" disabled={disabled}
    message="抛弃此提案并停止推荐同一问题？" onCancel={() => setMode("view")}
    onConfirm={() => void execute("discard", () => feed.discard(selection))} />;
  return <View style={{ gap: space.sm, padding: space.sm, borderTopWidth: stroke.thin, borderColor: theme.colors.border }}>
    {mode === "edit" && <>
      <TextInput accessibilityLabel="改进反馈" style={fieldStyle(theme)} placeholder="一句话说明如何改进" maxLength={500}
        placeholderTextColor={theme.colors.foregroundMuted} value={feedback} onChangeText={setFeedback} editable={!disabled} />
      <View style={row}>
        <Button {...compact} label="提交改进" disabled={disabled || !feedback.trim()} busy={busy === "refine"}
          onPress={() => void execute("refine", () => feed.refine({ ...selection, feedback: feedback.trim() }))} />
        <Button {...compact} label="取消" variant="ghost" onPress={() => { setMode("view"); setFeedback(""); }} />
      </View>
    </>}
    {item.previousDraft && <View style={row}>
      <Button {...compact} icon="Undo2" label="恢复上一版"
        onPress={() => void execute("restore", () => feed.refine({ ...selection, restore: true }))} />
    </View>}
    <View style={{ ...row, justifyContent: "space-between", gap: space.lg }}>
      <View style={row}>
        <Button {...compact} label="应用到规范库" variant="primary" busy={busy === "apply"} showBusyIndicator
          disabled={disabled || mode === "edit"} onPress={() => void execute("apply", () => feed.apply({ ...selection, target }))} />
        <Button {...compact} label="改进" variant="secondary" expanded={mode === "edit"} onPress={() => setMode("edit")} />
      </View>
      <View style={{ marginLeft: "auto" }}>
        <Button {...compact} label="抛弃" variant="danger" onPress={() => setMode("discard")} />
      </View>
    </View>
  </View>;
}

function Detail({ theme, item, target, feed }: Controls & { item: Proposal; target: string }) {
  const t = createUiTokens(theme);
  const { draft, source, previousDraft } = item;
  const [linkError, setLinkError] = useState("");
  const title = { color: t.foreground, fontSize: font.title, fontWeight: "600" } as const;
  const body = { color: t.muted, fontSize: font.body };
  return <View style={fill}>
    <ScrollView style={fill} contentContainerStyle={{ padding: space.lg, gap: space.md }}>
      <Text selectable style={{ ...title, fontSize: font.heading }}>{draft.title}</Text>
      <Text selectable style={body}>{item.diffSummary}</Text>
      <Comparison theme={theme} draft={draft} />
      {previousDraft && <>
        <Text style={title}>上一版 · {previousDraft.title}</Text>
        <Comparison theme={theme} draft={previousDraft} />
      </>}
      <Text style={title}>来源</Text>
      {source.kind === "factory-rework" ? <Text selectable style={body}>工厂任务 · {source.runId}</Text> :
        <View style={row}><Button theme={theme} icon="ExternalLink" label={source.name}
          onPress={() => void openExternalUrl(source.sourceUrl).catch(e => setLinkError(String(e)))} /></View>}
      {!!linkError && <Notice theme={theme} tone="warning" message={linkError} />}
      <Text style={title}>{item.appliedAt ? "已写入规范库" : "落盘预览"}</Text>
      <Text selectable style={body}>{item.appliedPath ?? target}</Text>
      <Text style={body}>{draft.enforcement === "gate2_static" ? "可毕业为静态测试" : "需人工验收"} · {draft.graduation_hint}</Text>
    </ScrollView>
    {item.status === "pending" && <Actions theme={theme} item={item} target={target} feed={feed} />}
  </View>;
}

export function DesignInbox({ theme, feed, width }: Controls & { width: number }) {
  const selectionTheme = inboxSelectionTheme(theme);
  const t = createUiTokens(selectionTheme);
  const [filter, setFilter] = useState<Proposal["status"]>("pending");
  const [query, search] = useState("");
  const [id, select] = useState("");
  const [settings, showSettings] = useState(false);
  const [listWidth, resize] = useState(LIST_WIDTH.default);
  const columns = botColumns(width, width < 840, false, Math.max(LIST_WIDTH.default, listWidth));
  const { snapshot, offline, disabled, busy } = feed;
  const failure = offline && <Notice theme={theme} tone="danger" message={offline}>
    <Button theme={theme} label="重试" onPress={feed.retry} />
  </Notice>;
  if (!snapshot) return failure || <ActivityIndicator accessibilityLabel="正在加载设计提案" color={t.accent} />;
  const matches = snapshot.items.filter(item => item.status === filter &&
    [item.draft.title, item.diffSummary, item.draft.do, item.draft.dont, origin(item)].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  const selected = matches.find(item => item.id === id);
  if (id && !selected) select("");
  const item = selected ?? (columns.stacked ? undefined : matches[0]);
  const bar = { ...header, borderColor: t.border };
  const muted = { color: t.muted, fontSize: font.small };
  const scan = <Button theme={theme} label="立即扫描" icon="Radar" size="sm" disabled={disabled}
    busy={busy === "scan"} showBusyIndicator onPress={feed.scan} />;
  const list = <View style={fill}>
    <View style={bar}>
      <SegmentedControl theme={selectionTheme} value={filter} options={filters} onChange={next => { setFilter(next); select(""); }} />
    </View>
    <View style={{ padding: space.sm }}>
      <SearchField theme={theme} accessibilityLabel="搜索提案" placeholder="搜索提案" value={query}
        onChangeText={next => { search(next); select(""); }} />
    </View>
    <ScrollView style={fill} contentContainerStyle={{ gap: space.sm, padding: space.sm }}>
      {!matches.length && <View style={{ alignItems: "center", paddingVertical: space.xl, gap: space.md }}>
        <Icon name="Inbox" size={font.heading} color={t.muted} />
        <Text style={{ color: t.foreground }}>{query ? "没有匹配的提案" : "暂无" + filters.find(([key]) => key === filter)?.[1] + "提案"}</Text>
        {scan}
      </View>}
      {matches.map(entry => {
        const active = entry.id === item?.id;
        return <Pressable key={entry.id} accessibilityRole="button" accessibilityState={{ selected: active }}
          onPress={() => select(entry.id)} style={({ pressed }) => ({
            gap: space.sm, padding: space.md, borderRadius: radius.medium, borderWidth: stroke.thin,
            borderColor: active ? t.accent : t.border, backgroundColor: active ? t.accentSoft : pressed ? t.surface2 : t.surface0,
          })}>
          <Text numberOfLines={2} style={{ color: t.foreground, fontWeight: "600", fontSize: font.body }}>{entry.draft.title}</Text>
          <View style={row}>
            <Badge theme={theme} label={origin(entry)} />
            <Text numberOfLines={1} style={{ ...muted, flexShrink: 1 }}>{entry.draft.platforms.join(" · ")}</Text>
            <Text style={muted}>{entry.draft.severity}</Text>
            <Text style={muted}>{entry.createdAt.slice(0, 10)}</Text>
          </View>
        </Pressable>;
      })}
    </ScrollView>
  </View>;
  return <View style={fill}>
    <View style={{ ...row, padding: space.sm, justifyContent: "space-between" }}>
      <Text style={{ color: t.foreground, fontSize: font.title, fontWeight: "700" }}>设计学习收件箱</Text>
      <View style={row}>
        {matches.length > 0 && scan}
        <Button theme={theme} label="" icon="Settings" accessibilityLabel="扫描设置" size="sm" expanded={settings}
          disabled={!!busy} onPress={() => showSettings(!settings)} />
      </View>
    </View>
    {failure}
    {settings && <Settings theme={theme} feed={feed} settings={snapshot.settings} close={() => showSettings(false)} />}
    {!!feed.error && <Notice theme={theme} tone="danger" message={feed.error}>
      <Button theme={theme} label="关闭" onPress={feed.clear} />
    </Notice>}
    {!offline && !feed.error && snapshot.radar.error && <Notice theme={theme} tone="warning" message={snapshot.radar.error} />}
    <BotsSurface theme={theme} columns={columns} resizeList={resize} resizePanel={resize} settingsPanel={null}
      sidebar={columns.stacked && item ? null : list}>
      {(!columns.stacked || item) && <>
        <View style={bar}>
          {columns.stacked && <Button theme={theme} variant="ghost" icon="ChevronLeft" label="提案列表" onPress={() => select("")} />}
          <Text style={{ color: t.foreground, fontSize: font.body, fontWeight: "600" }}>提案详情</Text>
          {item && <View style={{ alignSelf: "center", justifyContent: "center" }}>
            <Badge theme={theme} label={origin(item)} />
          </View>}
        </View>
        {item ? <Detail key={JSON.stringify([filter, query, item.id, item.revision, snapshot.settings.target])} feed={feed} theme={theme} item={item} target={snapshot.settings.target} />
          : <View style={{ ...fill, alignItems: "center", justifyContent: "center", gap: space.sm }}>
            <Icon name="BookOpen" size={font.heading} color={t.muted} />
            <Text style={{ ...muted, textAlign: "center" }}>工厂返工与外部规范将汇集于此，确认应用后才会写入规范库。</Text>
          </View>}
      </>}
    </BotsSurface>
  </View>;
}

export function DesignInboxSidebarItem({ theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const { offline, count } = useDesignInbox();
  const t = createUiTokens(inboxSelectionTheme(theme));
  return <SidebarRow label="设计学习" icon="BookOpen" active={currentScreen?.screenId === DESIGN_INBOX_SCREEN_ID}
    onPress={() => openScreen({ screenId: DESIGN_INBOX_SCREEN_ID })}
    trailing={offline ? <Icon name="AlertCircle" color={t.danger} size={16} /> : count > 0 ?
      <Text accessibilityLabel={count + " 条待审"} style={{ color: t.foreground, fontWeight: "700", fontSize: font.small,
        paddingHorizontal: space.sm, lineHeight: 20, borderRadius: radius.large, backgroundColor: t.accentSoft }}>{count}</Text> : null} />;
}

export function DesignInboxScreen(props: PluginScreenProps) {
  const theme = readableSurfaceTheme(props.theme);
  const t = createUiTokens(theme);
  const feed = useDesignInbox();
  const [width, setWidth] = useState(0);
  return <View onLayout={event => {
    const next = Math.round(event.nativeEvent.layout.width);
    if (next > 0 && next !== width) setWidth(next);
  }} style={{ ...fill, backgroundColor: t.surface0 }}>
    <DesignInbox theme={theme} feed={feed} width={width} />
  </View>;
}

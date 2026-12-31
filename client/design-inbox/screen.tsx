import { Preferences, usePreferences } from "./preferences";
import { Library, useMaterials, type Filter } from "./library";
import { lessons } from "./cases";
import { Grid, Lesson, useReading } from "./reading";
import { Frame, Page, Heading, type Tab } from "./layout";
import { Discover } from "./discover";
import { VisualLearning } from "./visual";
import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, useRpc, useSubscription, type PluginScreenProps, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, SidebarRow, TextInput } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Switch, Text, View } from "react-native";
import {
  applyProposal, DESIGN_INBOX_SCREEN_ID, discardProposal, recoverProposal, refineProposal, designSource, designSettings, scanInbox, updateInbox, watchInbox, type InboxEvent, type InboxSnapshot, type Proposal, type Rule,
} from "../../shared/design-inbox";
import { Badge, Button, Card, ConfirmBar, Notice, SegmentedControl, StatusDot, row } from "../ui/primitives";
import { createUiTokens, fieldStyle, font, radius, readableSurfaceTheme, readableTextColor, space, stroke } from "../ui/tokens";

type Themed = { theme: PluginTheme };
const fill = { flex: 1, minWidth: 0, minHeight: 0 };
const platform = { all: "全平台", web: "Web", mobile: "移动端", desktop: "桌面端", plugin: "插件", ios: "iOS", android: "Android" };
const platforms = (draft: Rule) => draft.platforms.map(key => platform[key]).join(" / ");
const digits = { fontVariant: ["tabular-nums" as const] };
const inline = { ...row, flexWrap: "nowrap", minWidth: 0 } as const;

export function inboxSelectionTheme(theme: PluginTheme): PluginTheme {
  const { accent, accentForeground, surface0, surface1, surface2, statusSuccess } = theme.colors;
  if (readableTextColor(accent, surface0, surface1, surface2) === accent) return theme;
  const next = readableTextColor(statusSuccess, surface0, surface1, surface2);
  return { ...theme, colors: { ...theme.colors, accent: next, accentForeground: readableTextColor(accentForeground, next) } };
}

export function useDesignInbox() {
  const [event, setEvent] = useState<InboxEvent>();
  const snapshot = event && "items" in event ? event : undefined;
  const [attempt, retry] = useState(0);
  const [awaitingProgress, setAwaitingProgress] = useState(false);
  const receive = useMemo(() => (next: InboxEvent) => {
    setEvent(next);
    setAwaitingProgress(false);
  }, []);
  const sub = useSubscription(watchInbox, { attempt }, receive);
  const apply = useRpc(applyProposal);
  const refine = useRpc(refineProposal);
  const recover = useRpc(recoverProposal);
  const discard = useRpc(discardProposal);
  const scan = useRpc(scanInbox);
  const save = useRpc(updateInbox);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const lock = useRef(false);
  const offline = sub.status === "error" ? sub.error.message : sub.status === "closed" ? "订阅已断开" :
    event && "error" in event ? event.error : "";
  async function execute(label: string, task: () => Promise<unknown>) {
    if (lock.current || offline || sub.status !== "live") return;
    lock.current = true;
    setBusy(label);
    setError("");
    try { await task(); }
    catch (cause) { setError(String(cause).slice(0, 240)); }
    finally { lock.current = false; setBusy(""); }
  }
  const scanning = awaitingProgress || busy === "scan" || !!snapshot?.radar.progress;
  return { snapshot, scanning, offline, retry: () => retry(attempt + 1), error, clear: () => setError(""),
    disabled: !!busy || !!offline || sub.status !== "live", busy, execute, save, apply, refine, recover, discard,
    scan: () => {
      if (scanning || !snapshot) return;
      return execute("scan", async () => {
        setAwaitingProgress(true);
        try { await scan({}); }
        catch (cause) { setAwaitingProgress(false); throw cause; }
      });
    },
    count: snapshot?.items.filter(item => item.status === "pending").length ?? 0 };
}

type Feed = ReturnType<typeof useDesignInbox>;
type Controls = Themed & { feed: Feed };

function Settings({ theme, feed, settings, close }: Controls & { settings: InboxSnapshot["settings"]; close(): void }) {
  const t = createUiTokens(theme);
  const [page, changePage] = useState<"sources" | "sync">("sources");
  const [sources, changeSources] = useState(settings.sources);
  const [enabled, toggle] = useState(settings.enabled);
  const [intervalHours, setHours] = useState(settings.intervalHours);
  const [target, setTarget] = useState(settings.target);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [initial] = useState(() => JSON.stringify({ ...settings, sourceStates: {} }));
  const stale = initial !== JSON.stringify({ ...settings, sourceStates: {} });
  const parsed = designSettings.safeParse({ enabled, intervalHours, target, sources });
  const entry = designSource.safeParse({ name, url, enabled: true, id: "new-" + Date.now().toString(36) });
  const canAdd = entry.success && designSettings.shape.sources.safeParse([...sources, entry.data]).success;
  const unsaved = !!(name.trim() || url.trim());
  const input = { style: fieldStyle(theme), editable: !feed.disabled, placeholderTextColor: t.muted, autoCapitalize: "none" as const };
  const muted = { color: t.muted, fontSize: font.small };
  const cancel = () => { if (!feed.busy) { feed.clear(); close(); } };
  return <Modal open title="信源与设置" onOpenChange={open => { if (!open) cancel(); }}>
    <Modal.Content scrollable={false} style={{ flex: 1, minHeight: 300 }} contentContainerStyle={{ padding: 0, gap: 0 }}>
      <View style={{ ...fill, paddingHorizontal: space.lg, paddingTop: space.md, gap: space.md }}>
        <SegmentedControl<"sources" | "sync"> theme={inboxSelectionTheme(theme)} value={page} onChange={changePage}
          options={[[ "sources", "监控信源" ], [ "sync", "自动同步" ]]} />
        <ScrollView key={page} style={fill} keyboardShouldPersistTaps="handled">
          {page === "sources" ? <View style={{ gap: space.sm }}>
            <View style={inline}>
              <TextInput {...input} accessibilityLabel="信源名称" placeholder="名称" value={name} onChangeText={setName}
                maxLength={80} style={{ ...input.style, flex: 1, minWidth: 0 }} />
              <TextInput {...input} accessibilityLabel="信源网址" placeholder="https://" value={url} onChangeText={setUrl}
                keyboardType="url" autoCorrect={false} maxLength={2048} style={{ ...input.style, flex: 2, minWidth: 0 }} />
              <Button theme={theme} label="添加" size="sm" disabled={feed.disabled || !canAdd} onPress={() => {
                if (!entry.success || !canAdd) return;
                changeSources([entry.data, ...sources]);
                setName("");
                setUrl("");
              }} />
            </View>
            {unsaved && <Text style={{ ...muted, color: canAdd ? t.muted : t.warning }}>
              {canAdd ? "点击添加后保存设置" : !name.trim() ? "请填写信源名称" : !entry.success ?
                "请输入不含凭据的 https:// 公网域名地址" : "信源已存在或数量达到上限"}
            </Text>}
            {!sources.length && <Text style={muted}>还没有监控信源，请添加设计指南网址。</Text>}
            {sources.map(source => {
              const state = settings.sourceStates[source.id];
              const result = !source.enabled ? "已停用" : !state ? "待扫描" : state.status === "error" ? state.error :
                state.status === "unchanged" ? "正文未变" : "新增 " + state.addedCount + " 条";
              const failed = source.enabled && state?.status === "error";
              return <View key={source.id} style={{ ...inline, paddingVertical: space.sm, borderBottomWidth: stroke.thin, borderBottomColor: t.border }}>
                <StatusDot theme={theme} tone={!source.enabled || !state ? "muted" : failed ? "danger" : "success"} />
                <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
                  <Text numberOfLines={1} style={{ color: t.foreground, fontWeight: "600", fontSize: font.body }}>{source.name}</Text>
                  <Text numberOfLines={1} style={muted}>{new URL(source.url).hostname}</Text>
                  <Text style={{ ...muted, color: failed ? t.danger : t.muted }}>{result}</Text>
                </View>
                <Switch accessibilityLabel={"监控 " + source.name} disabled={feed.disabled} value={source.enabled}
                  onValueChange={value => changeSources(sources.map(s => s.id === source.id ? { ...s, enabled: value } : s))} />
                <Button theme={theme} size="sm" label="" variant="ghost" icon="Trash2" accessibilityLabel={"删除 " + source.name}
                  disabled={feed.disabled} onPress={() => changeSources(sources.filter(s => s.id !== source.id))} />
              </View>;
            })}
          </View> : <View style={{ gap: space.md }}>
            <View style={{ ...row, justifyContent: "space-between" }}>
              <Text style={{ color: t.foreground }}>自动扫描</Text>
              <Switch accessibilityLabel="自动扫描" value={enabled} disabled={feed.disabled} onValueChange={toggle} />
            </View>
            <Text style={muted}>扫描周期 · 当前每 {intervalHours} 小时</Text>
            <SegmentedControl theme={inboxSelectionTheme(theme)} value={String(intervalHours)} disabled={feed.disabled}
              options={[["6", "6h"], ["24", "24h"], ["72", "72h"], ["168", "每周"]]} onChange={value => setHours(Number(value))} />
            <Text style={{ color: t.foreground }}>规范库路径</Text>
            <TextInput {...input} accessibilityLabel="规范库路径" value={target} onChangeText={setTarget} autoCorrect={false} />
            <Text style={{ ...muted, color: parsed.success ? t.muted : t.danger }}>
              {parsed.success ? "路径格式有效，应用提案时才写入规范库。" : "请填写以 / 或 ~/ 开头的 anti-patterns.jsonl 路径"}
            </Text>
          </View>}
        </ScrollView>
        {!!(feed.error || feed.offline || stale) && <Notice theme={theme} tone="danger"
          message={feed.error || feed.offline || "设置已在其他位置更新，请重新打开核对。"} />}
        <View style={{ ...row, justifyContent: "flex-end", flexShrink: 0, borderTopWidth: stroke.thin,
          borderTopColor: t.border, paddingVertical: space.md }}>
          <Button theme={theme} label="取消" variant="ghost" onPress={cancel} disabled={!!feed.busy} />
          <Button theme={theme} label="保存设置" variant="primary" disabled={feed.disabled || !parsed.success || stale || unsaved}
            busy={feed.busy === "save"} showBusyIndicator onPress={() => parsed.success && void feed.execute("save", async () => {
              await feed.save({ enabled, intervalHours, target: parsed.data.target, sources });
              close();
            })} />
        </View>
      </View>
    </Modal.Content>
  </Modal>;
}

function SyncStatus({ theme, feed, width }: Controls & { width: number }) {
  const t = createUiTokens(theme);
  const { nextScanAt, lastScan, error, progress, result } = feed.snapshot!.radar;
  const [, tick] = useState(0);
  useLayoutEffect(() => {
    if (!nextScanAt || feed.scanning) return;
    const timer = setInterval(() => tick(value => value + 1), 30000);
    return () => clearInterval(timer);
  }, [nextScanAt, feed.scanning]);
  const minutes = nextScanAt ? Math.max(0, Math.ceil((Date.parse(nextScanAt) - Date.now()) / 60000)) : 0;
  const time = minutes >= 60 ? Math.floor(minutes / 60) + "h " + minutes % 60 + "m" : minutes + "m";
  const count = progress ? "扫描中 " + progress.completed + "/" + progress.total : "正在启动";
  const active = progress?.activeSources.join("、");
  const label = feed.scanning ? count + (active ? " · " + active : "") :
    nextScanAt ? minutes ? time + " 后同步" : "即将同步" :
    lastScan ? "上次 " + new Date(lastScan).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "尚未同步";
  const summary = !feed.scanning && result ? result.total ?
    "新增 " + result.added + " 条" + (result.failed ? " · " + result.failed + " 源异常" : "") : "无可扫描信源" : "";
  const compact = width < 520;
  const status = compact && feed.scanning ? count : label;
  const style = { ...digits, fontSize: font.small, color: t.muted, flexShrink: 1 };
  return <View accessibilityLabel={[label, summary].filter(Boolean).join("，")} accessibilityLiveRegion="polite"
    style={{ ...inline, gap: space.xs, flexShrink: 1, maxWidth: compact ? 158 : 320, backgroundColor: t.surface1,
      borderRadius: radius.large, paddingVertical: space.xs, paddingHorizontal: space.sm }}>
    <StatusDot theme={theme} tone={feed.offline ? "danger" : feed.scanning ? "info" : error ? "warning" : nextScanAt ? "success" : "muted"} />
    <View style={{ minWidth: 0, flexShrink: 1 }}>
      <Text numberOfLines={1} style={style}>{status}</Text>
      {!!summary && <Text numberOfLines={1} style={style}>{summary}</Text>}
    </View>
  </View>;
}

function Comparison({ theme, draft, wide }: Themed & { draft: Rule; wide: boolean }) {
  const t = createUiTokens(theme);
  return <View testID="design-comparison" style={{ flexDirection: wide ? "row" : "column", gap: space.md }}>
    {(["dont", "do"] as const).map(key => {
      const prefer = key === "do";
      const color = prefer ? t.statusTones.success : t.statusTones.danger;
      return <Card key={key} theme={theme} color={color} style={{ flex: wide ? 1 : undefined, gap: space.sm }}>
        <View style={inline}>
          <Icon name={prefer ? "CheckCircle2" : "XCircle"} size={font.title} color={color} />
          <Text style={{ fontSize: font.small, fontWeight: "700", color: prefer ? t.success : t.danger }}>
            {prefer ? "Prefer · DO" : "Avoid · DON'T"}
          </Text>
        </View>
        <Text selectable style={{ color: t.foreground, fontSize: font.body, lineHeight: 23 }}>{draft[key]}</Text>
      </Card>;
    })}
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
  return <View style={{ gap: space.sm, padding: space.md, borderTopWidth: stroke.thin, borderColor: theme.colors.border }}>
    {mode === "edit" && <>
      <TextInput accessibilityLabel="改进反馈" style={fieldStyle(theme)} placeholder="一句话说明如何改进" maxLength={500}
        placeholderTextColor={theme.colors.foregroundMuted} value={feedback} onChangeText={setFeedback} editable={!disabled} />
      <View style={row}>
        <Button {...compact} label={busy === "refine" ? "AI 正在改写" : "提交改进"} showBusyIndicator disabled={disabled || !feedback.trim()} busy={busy === "refine"}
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
        {item.source.kind === "factory-rework" && !item.refined ?
          <Text style={{ color: theme.colors.foregroundMuted }}>先改进并提炼工单</Text> :
          <Button {...compact} label="应用到规范库" variant="primary" busy={busy === "apply"} showBusyIndicator
          disabled={disabled || mode === "edit"} onPress={() => void execute("apply", () => feed.apply({ ...selection, target }))} />}
        <Button {...compact} label="让 AI 改进" icon="Sparkles" variant="secondary" expanded={mode === "edit"} onPress={() => setMode("edit")} />
      </View>
      <View style={{ marginLeft: "auto" }}>
        <Button {...compact} label="抛弃" variant="danger" onPress={() => setMode("discard")} />
      </View>
    </View>
  </View>;
}

function Detail({ theme, item, target, feed, width, back }: Controls & {
  item: Proposal; target: string; width: number; back?: () => void;
}) {
  const t = createUiTokens(theme);
  const { draft, source, previousDraft } = item;
  const [linkError, setLinkError] = useState("");
  const [expanded, expand] = useState(false);
  const wide = width >= 600;
  const muted = { color: t.muted, fontSize: font.small, lineHeight: 19 };
  const summary = source.kind === "external-radar" && (/^[^\n]*· …/.test(item.diffSummary) || /<[^>]+>|\uFFFD/.test(item.diffSummary))
    ? draft.do : item.diffSummary;
  return <View style={fill}>
    <ScrollView style={fill} contentContainerStyle={{ padding: wide ? space.xxl : space.lg, gap: space.xl }}>
      <View style={{ gap: space.md }}>
        <View style={row}>
          {back && <Button theme={theme} variant="ghost" size="sm" icon="ChevronLeft" label="提案列表" onPress={back} />}
          {source.kind === "factory-rework" ? <Badge theme={theme} icon="Layers" label="工厂复盘" /> :
            <Pressable accessibilityRole="link" accessibilityLabel={source.name} style={{ maxWidth: "100%" }}
              onPress={() => void openExternalUrl(source.sourceUrl).catch(() => setLinkError("无法打开信源链接"))}>
              <Badge theme={theme} icon="ArrowUpRight" tone="info" label={source.name} />
            </Pressable>}
          <Badge theme={theme} label={platforms(draft)} />
          <Badge theme={theme} tone={draft.severity === "P0" ? "danger" : draft.severity === "P1" ? "warning" : "muted"} label={draft.severity} />
          <Badge theme={theme} label={draft.enforcement === "gate2_static" ? "可毕业为静态门禁" : "需视觉验收"} />
        </View>
        {!!linkError && <Notice theme={theme} tone="warning" message={linkError} />}
        <Text selectable style={{ color: t.foreground, fontSize: font.heading, lineHeight: 28, fontWeight: "700" }}>{draft.title}</Text>
        <Text selectable style={{ color: t.muted, fontSize: font.body, lineHeight: 23 }}>{summary}</Text>
      </View>
      <Comparison theme={theme} draft={draft} wide={wide} />
      {previousDraft && <View style={{ gap: space.sm }}>
        <View style={row}>
          <Button theme={theme} size="sm" label="对比上一版" variant="ghost" expanded={expanded}
            icon={expanded ? "ChevronDown" : "ChevronRight"} onPress={() => expand(!expanded)} />
        </View>
        {expanded && <>
          <Text style={muted}>{previousDraft.title} · {platforms(previousDraft)} · {previousDraft.severity}</Text>
          <Comparison theme={theme} draft={previousDraft} wide={wide} />
        </>}
      </View>}
      <Card theme={theme} compact style={{ gap: space.xs }}>
        <View style={inline}>
          <Icon name="BookOpen" size={font.body} color={t.muted} />
          <Text selectable numberOfLines={1} ellipsizeMode="middle" style={{ ...muted, flex: 1 }}>
            {item.appliedAt ? "已写入" : "规范库"} · {item.appliedPath ?? target}
          </Text>
        </View>
        <Text selectable style={muted}>验收 · {draft.graduation_hint}</Text>
      </Card>
    </ScrollView>
    {item.status === "discarded" && <Button theme={theme} label="恢复待确认" disabled={feed.disabled}
      onPress={() => void feed.execute("recover", () => feed.recover({ id: item.id, revision: item.revision }))} />}
    {item.status === "pending" && <Actions theme={theme} item={item} target={target} feed={feed} />}
  </View>;
}

export function DesignInbox({ theme, feed, width }: Controls & { width: number }) {
  const selectionTheme = inboxSelectionTheme(theme);
  const t = createUiTokens(selectionTheme);
  const reading = useReading();
  const preferences = usePreferences();
  const profiles = preferences.error ? undefined : preferences.profiles;
  const recommendation = profiles?.find(p => !p.projectId && !p.paused);
  const [category, choose] = useState("全部");
  const [page, setPage] = useState<Tab>("发现");
  const [settings, showSettings] = useState(false);
  const [search, focus] = useState(0);
  const [filter, setFilter] = useState<Filter>("全部");
  const [material, inspect] = useState("");
  const visual = useMaterials((page === "知识库" || page === "我的审美") && !material);
  const [lesson, open] = useState<number>();
  const [id, select] = useState("");
  const [query, type] = useState("");
  function go(next: Tab, find = false, state: Filter = "全部") {
    inspect("");
    setFilter(state);
    select("");
    type("");
    choose("全部");
    setPage(next);
    focus(value => find ? value + 1 : 0);
    open(undefined);
    feed.clear();
  }
  const { snapshot, offline, disabled, scanning } = feed;
  const failure = offline && <Notice theme={theme} tone="danger" message={offline}>
    <Button theme={theme} label="重试" onPress={feed.retry} />
  </Notice>;
  const item = snapshot?.items.find(entry => entry.id === id);
  const common = { theme: selectionTheme, width };
  return <Frame {...common} page={page} go={go} search={() => go("知识库", true)}
    settings={() => showSettings(true)} submit={() => go("AI 学习")} disabled={!snapshot || disabled}>
    {failure}
    {reading.failed && <Notice theme={theme} tone="warning" message="收藏同步失败，请重新读取。">
      <Button theme={theme} label="重读收藏" onPress={() => void reading.refresh()} disabled={reading.busy} />
    </Notice>}
    {!snapshot && !offline && <ActivityIndicator accessibilityLabel="正在加载设计提案" color={t.accent} />}
    {settings && snapshot && <Settings theme={theme} feed={feed} settings={snapshot.settings} close={() => showSettings(false)} />}
    {!!feed.error && !settings && <Notice theme={theme} tone="danger" message={feed.error}>
      <Button theme={theme} label="关闭" onPress={feed.clear} />
    </Notice>}
    {page === "AI 学习" || page === "质量报告" ?
      <VisualLearning profiles={profiles} key={page} theme={theme} reports={page === "质量报告"} close={() => go("发现")} /> :
      material ? <VisualLearning profiles={profiles} key={material} theme={theme} initialId={material} close={() => inspect("")} /> :
      item && snapshot ? <Detail key={JSON.stringify([item.id, item.revision, snapshot.settings.target])} {...common} feed={feed} target={snapshot.settings.target} item={item} back={() => select("")} /> :
      <Page key={lesson ?? page} width={width}>
        {lesson !== undefined ? <Lesson {...common} reading={reading} index={lesson} back={() => open(undefined)} /> :
         page === "发现" ? <Discover {...common} pending={feed.count} review={() => go("知识库", false, "待确认")} reading={reading}
           density={recommendation?.density} category={category} choose={choose} open={open} /> :
         page === "收藏" ? <>
           <Heading theme={theme} title="我的收藏" subtitle="收藏只影响个人阅读，不会直接改变项目规则。">
             <Button theme={theme} label="继续发现" variant="ghost" icon="ArrowRight" onPress={() => go("发现")} />
           </Heading>
           {reading.ids ? reading.ids.length ? <Grid {...common} reading={reading} open={open}
             entries={reading.ids.flatMap(saved => lessons.filter(entry => entry.id === saved))} /> :
             <Text style={{ color: t.muted }}>还没有收藏，点击案例上的书签即可保存。</Text> :
             !reading.failed && <ActivityIndicator color={t.accent} />}
         </> :
         page === "知识库" ? <Library {...common} items={snapshot?.items ?? []} visual={visual}
           query={query} filter={filter} focus={search}
           update={(text, value) => { type(text); setFilter(value); }}
           select={target => {
             focus(0);
             if ("proposal" in target) select(target.proposal);
             else if ("material" in target) inspect(target.material);
             else open(target.lesson);
           }} scanError={scanning ? undefined : snapshot?.radar.error} tools={<>
             {snapshot && <SyncStatus theme={theme} feed={feed} width={width} />}
             <Button theme={theme} label="立即扫描" icon="Radar" size="sm" disabled={disabled || !snapshot || scanning}
               busy={scanning} showBusyIndicator onPress={feed.scan} />
           </>} /> : <Preferences {...common} visual={visual} model={preferences} />}
      </Page>}
  </Frame>;
}

export function DesignInboxSidebarItem(props: PluginSidebarItemProps) {
  return <InboxBadge key={props.host.id} {...props} />;
}

function InboxBadge({ theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const { offline, count } = useDesignInbox();
  const t = createUiTokens(inboxSelectionTheme(theme));
  return <SidebarRow label="设计学习" icon="BookOpen" active={currentScreen?.screenId === DESIGN_INBOX_SCREEN_ID}
    onPress={() => openScreen({ screenId: DESIGN_INBOX_SCREEN_ID })}
    trailing={offline ? <Icon name="AlertCircle" color={t.danger} size={16} /> : count > 0 ?
      <Text accessibilityLabel={count + " 条待审"} style={{ color: t.foreground, fontWeight: "700", fontSize: font.small,
        paddingHorizontal: space.sm, lineHeight: 20, borderRadius: radius.large, backgroundColor: t.accentSoft }}>{count}</Text> : null} />;
}

export function DesignInboxScreen(props: PluginScreenProps) {
  return <HostScreen key={props.host.id} {...props} />;
}

function HostScreen(props: PluginScreenProps) {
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

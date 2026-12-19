import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentRef, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, Text, View } from "react-native";
import type { BotRecord } from "../../shared/bots";
import { formatCompactTime } from "../factory/model";
import { Button, StatusDot, type ButtonProps } from "../ui/primitives";
import { alphaHex, createUiTokens, font, radius } from "../ui/tokens";
import { BotAvatar } from "./identity";
import { type BotIndicatorTone } from "./model";

type ContextMenuListener = (event: { preventDefault(): void }) => void;
type ActivationOrigin = { ownerDocument?: { activeElement: unknown } };
type ActivationEvent = {
  key: string; code?: string; repeat: boolean;
  target?: ActivationOrigin;
  preventDefault(): void; stopPropagation(): void;
};
type ActivationTarget = {
  addEventListener(type: "keydown" | "keyup" | "blur", listener: (event: ActivationEvent) => void, capture: boolean): void;
  removeEventListener: ActivationTarget["addEventListener"];
};

function useBotActivation<T>(onPress: () => void, disabled = false) {
  const action = useRef<(() => void) | null>(null);
  useLayoutEffect(() => { action.current = disabled ? null : onPress; }, [disabled, onPress]);
  return useCallback((view: T | null) => {
    if (Platform.OS !== "web" || !view) return;
    const element = view as unknown as ActivationTarget;
    let spaceOrigin: ActivationOrigin | null | undefined = null;
    const isSpace = ({ key, code }: ActivationEvent) => key === " " || key === "Spacebar" || key === "Space" || code === "Space";
    const consume = (event: ActivationEvent) => {
      event.preventDefault();
      event.stopPropagation();
    };
    const down = (event: ActivationEvent) => {
      if (event.key !== "Enter" && !isSpace(event)) return;
      consume(event);
      if (event.key === "Enter" && !event.repeat) action.current?.();
      if (isSpace(event) && !event.repeat) spaceOrigin = action.current ? event.target : null;
    };
    const up = (event: ActivationEvent) => {
      if (event.key !== "Enter" && !isSpace(event)) return;
      consume(event);
      if (!isSpace(event)) return;
      const origin = spaceOrigin;
      spaceOrigin = null;
      if (origin !== null && origin === event.target &&
        (!origin?.ownerDocument || origin.ownerDocument.activeElement === origin)) {
        action.current?.();
      }
    };
    const cancelSpace = () => { spaceOrigin = null; };
    element.addEventListener("keydown", down, true);
    element.addEventListener("keyup", up, true);
    element.addEventListener("blur", cancelSpace, true);
    return () => {
      element.removeEventListener("keydown", down, true);
      element.removeEventListener("keyup", up, true);
      element.removeEventListener("blur", cancelSpace, true);
    };
  }, []);
}

function coarsePointer() {
  const web = globalThis as typeof globalThis & {
    matchMedia?(query: string): {
      matches: boolean;
      addEventListener(type: "change", listener: () => void): void;
      removeEventListener(type: "change", listener: () => void): void;
    };
  };
  return Platform.OS === "web" ? web.matchMedia?.("(pointer: coarse)") : undefined;
}

function subscribePointer(callback: () => void) {
  const media = coarsePointer();
  media?.addEventListener("change", callback);
  return () => media?.removeEventListener("change", callback);
}

function usesTouchPointer() {
  return Platform.OS !== "web" || coarsePointer()?.matches === true;
}

function useAvatarSize() {
  return useSyncExternalStore(subscribePointer, usesTouchPointer, usesTouchPointer) ? 44 : 36;
}

export function BotSidebarButton(props: ButtonProps) {
  const size = useAvatarSize();
  const pressableRef = useBotActivation<ComponentRef<typeof Pressable>>(props.onPress, props.disabled);
  return <Button {...props} minTargetSize={size === 44 ? size : undefined} pressableRef={pressableRef} />;
}

const statusLabel = { info: "运行中", warning: "等待处理", danger: "异常", success: "", muted: "" };

type HintKind = "hover" | "focus";
type Reveal = (id: string, kind?: HintKind, name?: string) => void;

export function useBotSidebarEscape(onEscape: (() => void) | undefined) {
  const escape = useRef(onEscape);
  useLayoutEffect(() => { escape.current = onEscape; }, [onEscape]);
  return useCallback((view: ComponentRef<typeof View> | null) => {
    if (Platform.OS !== "web" || !view) return;
    type KeyListener = (event: { key: string; stopPropagation(): void }) => void;
    const element = view as unknown as {
      addEventListener?(type: "keydown", listener: KeyListener): void;
      removeEventListener?(type: "keydown", listener: KeyListener): void;
      querySelector?(selector: string): { focus?(): void } | null;
    };
    const onKeyDown: KeyListener = (event) => {
      if (event.key !== "Escape" || !escape.current) return;
      event.stopPropagation();
      const management = element.querySelector?.('[data-testid="bots-management-trigger"] [aria-expanded="true"]');
      const avatar = element.querySelector?.('[data-testid="bots-avatar-trigger"] [aria-expanded="true"]');
      (management ?? avatar)?.focus?.();
      escape.current();
    };
    element.addEventListener?.("keydown", onKeyDown);
    return () => element.removeEventListener?.("keydown", onKeyDown);
  }, []);
}

export function BotAvatarStrip({ theme, collapsed, expandedBotId, onToggle, trailing, children }: {
  theme: PluginTheme;
  collapsed: boolean;
  expandedBotId: string | null;
  onToggle(): void;
  trailing?: ReactNode;
  children(reveal: Reveal): ReactNode;
}) {
  const [hint, setHint] = useState<{ id: string; kind: HintKind; name: string } | null>(null);
  const { colors } = theme;
  const size = useAvatarSize();
  const [scroll, setScroll] = useState({ x: 0, viewport: 0, content: 0 });
  const toggle = () => {
    setHint(null);
    setScroll((current) => ({ ...current, x: 0 }));
    onToggle();
  };
  const attachToggle = useBotActivation<ComponentRef<typeof Pressable>>(toggle);
  const reveal = useCallback<Reveal>((id, kind, name) => {
    setHint((current) => kind && name ? { id, kind, name }
      : current?.id === id && (!kind || current.kind === kind) ? null : current);
  }, []);
  const name = !collapsed && hint?.id !== expandedBotId ? hint?.name : undefined;
  return <View>
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 4, paddingHorizontal: 8, minHeight: size }}>
      <Pressable ref={attachToggle} accessibilityRole="button" accessibilityLabel={`${collapsed ? "展开" : "折叠"} Bots`}
        aria-expanded={!collapsed} accessibilityState={{ expanded: !collapsed }} onPress={toggle}
        style={{ flexDirection: "row", alignItems: "center", gap: 3, minHeight: size }}>
        <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={12} color={colors.foregroundMuted} />
        <Text style={{ fontSize: font.small, fontWeight: "600", color: colors.foreground }}>Bots</Text>
      </Pressable>
      {!collapsed ? <View style={{ flex: 1, minWidth: 0 }}>
        <ScrollView horizontal accessibilityLabel="Bot 头像横排" keyboardShouldPersistTaps="handled"
          showsHorizontalScrollIndicator scrollEventThrottle={16}
          onLayout={({ nativeEvent }) => setScroll((current) => ({ ...current, viewport: nativeEvent.layout.width }))}
          onContentSizeChange={(content) => setScroll((current) => ({ ...current, content }))}
          onScroll={({ nativeEvent }) => setScroll((current) => ({ ...current, x: nativeEvent.contentOffset.x }))}
          contentContainerStyle={{ gap: 3, minHeight: size, alignItems: "flex-start", paddingHorizontal: 2 }}>
          {children(reveal)}
        </ScrollView>
        {scroll.viewport > 0 && scroll.content - scroll.viewport > 1 && <View pointerEvents="none" aria-hidden
          style={{ position: "absolute", bottom: 0, left: 0, right: 0, flexDirection: "row", justifyContent: "space-between" }}>
          <View>{scroll.x > 1 && <Icon name="ChevronLeft" size={9} color={colors.foregroundMuted} />}</View>
          <View>{scroll.x < scroll.content - scroll.viewport - 1 &&
            <Icon name="ChevronRight" size={9} color={colors.foregroundMuted} />}</View>
        </View>}
      </View> : <View style={{ flex: 1 }} />}
      {trailing && <View style={{ minHeight: size, justifyContent: "center" }}>{trailing}</View>}
    </View>
    {!collapsed && <View pointerEvents="none" aria-hidden accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants" style={{ height: 13, marginHorizontal: 8 }}>
      {name && <Text numberOfLines={1} style={{ position: "absolute", left: 0, right: 0,
        color: colors.foregroundMuted, fontSize: font.small, lineHeight: 13 }}>{name}</Text>}
    </View>}
  </View>;
}

export function BotAvatarShortcut({ bot, theme, expanded, active, unread, tone, reveal, onToggle, onMenu }: {
  bot: Pick<BotRecord, "id" | "name" | "avatar" | "pinned">;
  theme: PluginTheme;
  expanded: boolean;
  active: boolean;
  unread: number;
  tone: BotIndicatorTone;
  reveal: Reveal;
  onToggle(): void;
  onMenu(): void;
}) {
  const menu = useRef(onMenu);
  const size = useAvatarSize();
  useLayoutEffect(() => { menu.current = onMenu; }, [onMenu]);
  useLayoutEffect(() => () => reveal(bot.id), [bot.id, bot.name, reveal]);
  const activate = useBotActivation<ComponentRef<typeof View>>(onToggle);
  const attachContextMenu = useCallback((view: ComponentRef<typeof View> | null) => {
    if (Platform.OS !== "web" || !view) return;
    const element = view as unknown as {
      addEventListener(type: "contextmenu", listener: ContextMenuListener): void;
      removeEventListener(type: "contextmenu", listener: ContextMenuListener): void;
    };
    const showMenu: ContextMenuListener = (event) => {
      event.preventDefault();
      menu.current();
    };
    const detach = activate(view);
    element.addEventListener("contextmenu", showMenu);
    return () => {
      detach?.();
      element.removeEventListener("contextmenu", showMenu);
    };
  }, [activate]);

  const { colors } = theme;
  const label = [bot.name, bot.pinned && "已置顶", unread > 0 && `${unread} 个未读话题`,
    statusLabel[tone],
    active && "当前 Bot"].filter(Boolean).join("，");
  const surface = expanded || active ? colors.surface2 : colors.surface0;
  return <View ref={attachContextMenu} testID="bots-avatar-trigger" style={{ flexShrink: 0 }}>
    <Pressable accessibilityRole="button" accessibilityLabel={label} focusable
      aria-expanded={expanded} aria-current={active || undefined} accessibilityState={{ expanded }} onPress={onToggle} onLongPress={onMenu}
      onHoverIn={() => reveal(bot.id, "hover", bot.name)} onHoverOut={() => reveal(bot.id, "hover")}
      onFocus={() => reveal(bot.id, "focus", bot.name)} onBlur={() => reveal(bot.id, "focus")}
      style={({ pressed }) => ({
        width: size, height: size, alignItems: "center", justifyContent: "center", borderRadius: radius.small,
        borderWidth: 1, borderColor: expanded ? colors.accent : active ? alphaHex(colors.accent, 0.55) : "transparent",
        backgroundColor: expanded || active ? colors.surface2 : "transparent",
        transform: pressed ? [{ scale: 0.98 }] : undefined,
      })}>
      <BotAvatar bot={bot} size={24} surface={surface} />
      {unread > 0 && <View style={{ position: "absolute", top: 2, right: 2, width: 7, height: 7,
        borderRadius: 4, backgroundColor: colors.accent }} />}
      {tone !== "muted" && tone !== "success" && <View style={{ position: "absolute", bottom: 2, right: 2 }}>
        {tone === "info" ? <View style={{ width: 9, height: 4, borderRadius: 1,
          backgroundColor: createUiTokens(theme).statusTones.info }} /> : <StatusDot theme={theme} tone={tone} size={7} />}
      </View>}
    </Pressable>
  </View>;
}

function BotTopicActions({ theme, bot, menuOpen, creating, canCreate, onCreate, onMenu, onEdit, onPin }: {
  theme: PluginTheme;
  bot: Pick<BotRecord, "name" | "pinned">;
  menuOpen: boolean;
  creating?: boolean;
  canCreate: boolean;
  onCreate(): void;
  onMenu(): void;
  onEdit(): void;
  onPin(): void;
}) {
  const { colors } = theme;
  return <>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 3, paddingHorizontal: 5,
      borderBottomWidth: 1, borderColor: colors.border }}>
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground,
        fontSize: font.small, fontWeight: "600" }}>{bot.name}</Text>
      <BotSidebarButton theme={theme} label="" icon="Plus" size="sm" variant="ghost"
        busy={creating} disabled={!canCreate} accessibilityLabel={`为 ${bot.name} 新建话题`} onPress={onCreate} />
      <View testID="bots-management-trigger">
        <BotSidebarButton theme={theme} label="" icon="MoreHorizontal" size="sm" variant="ghost"
          expanded={menuOpen} accessibilityLabel={`管理 ${bot.name}`} onPress={onMenu} />
      </View>
    </View>
    {creating && <Text accessibilityLiveRegion="polite" style={{ color: colors.foregroundMuted,
      fontSize: font.small, paddingHorizontal: 8, paddingVertical: 4 }}>正在新建话题…</Text>}
    {menuOpen && <View style={{ padding: 4, gap: 3 }}>
      <BotSidebarButton theme={theme} label={`编辑 ${bot.name}`} icon="Pencil" size="sm" onPress={onEdit} />
      <BotSidebarButton theme={theme} label={`${bot.pinned ? "取消置顶" : "置顶"} ${bot.name}`} icon="Pin" size="sm" onPress={onPin} />
    </View>}
  </>;
}

export function BotManageButton({ theme, expanded, onPress }: {
  theme: PluginTheme; expanded: boolean; onPress(): void;
}) {
  return <View testID="bots-management-trigger">
    <BotSidebarButton theme={theme} label="" variant="ghost" icon="MoreHorizontal" size="sm"
      accessibilityLabel="Bots 管理选项" expanded={expanded} onPress={onPress} />
  </View>;
}

export function BotTopicDrawer({ children, ...actions }: Parameters<typeof BotTopicActions>[0] & {
  children: ReactNode;
}) {
  const { colors } = actions.theme;
  return <View style={{ borderRadius: radius.medium, borderWidth: 1,
    borderColor: alphaHex(colors.accent, 0.35), backgroundColor: colors.surface1, overflow: "hidden" }}>
    <BotTopicActions {...actions} />
    <View style={{ padding: 4, gap: 1 }}>{children}</View>
  </View>;
}

export function BotTopicRow({ theme, compact, botName, title, active, unread, tone, timestamp, onPress }: {
  theme: PluginTheme; compact?: boolean; botName: string; title: string; active: boolean;
  unread: boolean; tone: BotIndicatorTone; timestamp?: string; onPress(): void;
}) {
  const { colors } = theme;
  const time = formatCompactTime(timestamp);
  const size = useAvatarSize();
  const attach = useBotActivation<ComponentRef<typeof Pressable>>(onPress);
  return <Pressable ref={attach} accessibilityRole="button" aria-current={active || undefined}
    accessibilityLabel={[`打开 ${botName} 的话题 ${title}`, active && "当前话题",
      unread && "有未读消息", statusLabel[tone]].filter(Boolean).join("，")}
    onPress={onPress} style={({ pressed }) => ({
      flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0, minHeight: size === 44 ? size : compact ? 34 : 26,
      paddingHorizontal: 8, paddingVertical: 3, borderRadius: radius.small,
      backgroundColor: active ? colors.surface2 : pressed ? colors.surface0 : "transparent",
    })}>
    <StatusDot theme={theme} tone={tone} size={6} />
    <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: font.small,
      color: active || unread ? colors.foreground : colors.foregroundMuted,
      fontWeight: active || unread ? "600" : "400" }}>{title}</Text>
    {unread && <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.accent, flexShrink: 0 }} />}
    {!!time && <Text style={{ color: colors.foregroundMuted, fontSize: 10, flexShrink: 0 }}>{time}</Text>}
  </Pressable>;
}

export function BotEmptyTopics({ theme }: { theme: PluginTheme }) {
  return <Text style={{
    fontSize: font.small, color: theme.colors.foregroundMuted, paddingHorizontal: 8, paddingVertical: 6,
  }}>暂无已打开话题，点击「＋」新建话题。</Text>;
}

import { useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { Option, Options } from "./Options";
import { SearchField, row } from "../ui/primitives";
import { BotAvatar } from "./identity";
import { BotActivity } from "./activity";
import { nativeTokens } from "./native";
import { isTouchLayout } from "./columns";
import type { BotRecord } from "../../shared/bots";
import type { aggregateBotSignals, BotThreadSignal } from "./model";

export function BotSidebar({ title, theme, query, setQuery, children, footer }: {
  title: string; theme: PluginTheme; query: string; setQuery(text: string): void; children: ReactNode; footer: ReactNode;
}) {
  const { colors } = theme;
  const tokens = nativeTokens(colors);
  return (
    <View style={{ flex: 1, backgroundColor: tokens.surfaceSidebar }}>
      <View style={{ paddingHorizontal: 8, paddingTop: 8, paddingBottom: 6 }}>
        <SearchField theme={theme} value={query} onChangeText={setQuery} placeholder="搜索 Bot 或话题" accessibilityLabel="搜索 Bot" />
      </View>
      <ScrollView testID="bots-chat-list" style={{ flex: 1 }} keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 8, paddingTop: 2, paddingBottom: 16 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingLeft: 8, paddingRight: 4, paddingTop: 4, paddingBottom: 4 }}>
          <Text accessibilityRole="header" style={{ fontSize: 12, color: colors.foregroundMuted }}>{title}</Text>
        </View>
        {children}
      </ScrollView>
      <View style={{ ...row, flexWrap: "wrap", gap: 4, paddingHorizontal: 8, paddingVertical: 12, borderTopWidth: 1, borderTopColor: colors.border }}>
        {footer}
      </View>
    </View>
  );
}

export function BotGroup({ theme, bot, compact, active, isOpen, aggregate, disabled, canCreate,
  onToggle, onSelect, onCreate, onProfile, onEdit, onPin, children }: {
  theme: PluginTheme; bot: BotRecord; compact: boolean; active: boolean; isOpen: boolean;
  aggregate: ReturnType<typeof aggregateBotSignals>; disabled: boolean; canCreate: boolean;
  onToggle(): void; onSelect(): void; onCreate(): void; onProfile(): void; onEdit(): void; onPin(): void; children: ReactNode;
}) {
  const { colors } = theme;
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const anchor = useRef<View>(null);
  const [menu, setMenu] = useState<{ right: number; top: number; bottom: number }>();
  const showMenu = () => {
    if (!anchor.current) return setMenu({ right: 176, top: 0, bottom: 8 });
    anchor.current.measureInWindow((x, y, w, h) => setMenu({ right: x + w, top: y, bottom: y + h }));
  };
  const touch = isTouchLayout({ compact, platform: Platform.OS }, !!(globalThis.navigator as { maxTouchPoints?: number } | undefined)?.maxTouchPoints);
  const actionsVisible = hovered || touch || focused || menu;
  const focus = { onFocus: () => setFocused(true), onBlur: () => setFocused(false) };
  const act = (callback: () => void) => () => { setMenu(undefined); callback(); };
  return <View testID={"bot-group-" + bot.id}>
    <View onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}
      style={{ position: "relative", minHeight: 36, paddingVertical: 3, paddingHorizontal: 4, borderRadius: 8,
        marginBottom: 4, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 4,
        backgroundColor: active ? nativeTokens(colors).surfaceSidebarSelected : hovered ? colors.surface1 : "transparent" }}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: isOpen }} {...focus}
        accessibilityLabel={(isOpen ? "收起 " : "展开 ") + bot.name + " 的话题"} onPress={onToggle}
        style={{ width: 22, minHeight: touch ? 44 : 32, justifyContent: "center", alignItems: "center" }}>
        <Icon name={isOpen ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel={`继续 ${bot.name}，${aggregate.label}，${aggregate.unreadCount} 个未读话题`}
        {...focus} disabled={disabled} onPress={act(onSelect)}
        style={({ pressed }) => ({ ...row, flex: 1, minWidth: 0, flexWrap: "nowrap", gap: 6, minHeight: touch ? 44 : 32,
          backgroundColor: pressed ? colors.surface2 : "transparent", borderRadius: 8 })}>
        <View style={{ position: "relative" }}>
          <BotAvatar bot={bot} size={20} surface={colors.surface1} />
          <View style={{ position: "absolute", right: -5, bottom: -4 }}>
            <BotActivity theme={theme} tone={aggregate.tone} unread={aggregate.unreadCount} />
          </View>
        </View>
        <Text numberOfLines={1} style={{ minWidth: 0, flexShrink: 1, fontSize: 14, color: active ? colors.foreground : colors.foregroundMuted,
          fontWeight: aggregate.unreadCount || active ? "600" : "400" }}>{bot.name}</Text>
        {bot.pinned && <Icon name="Pin" size={11} color={colors.foregroundMuted} />}
      </Pressable>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 2, flexShrink: 0, opacity: actionsVisible ? 1 : 0 }}>
        {(["Plus", "Ellipsis"] as const).map(icon => <Pressable ref={icon === "Ellipsis" ? anchor : undefined} key={icon} accessibilityRole="button" {...focus}
          accessibilityLabel={(icon === "Plus" ? "新话题 " : "操作菜单 ") + bot.name}
          accessibilityState={icon === "Ellipsis" ? { expanded: !!menu } : {}}
          disabled={icon === "Plus" && !canCreate} onPress={icon === "Plus" ? act(onCreate) : showMenu}
          style={({ pressed }) => ({ width: touch ? 32 : 24, height: touch ? 44 : 28, borderRadius: 6, alignItems: "center",
            justifyContent: "center", backgroundColor: pressed ? colors.surface2 : "transparent" })}>
          <Icon name={icon} size={16} color={colors.foregroundMuted} />
        </Pressable>)}
      </View>
    </View>
    {menu && <Options theme={theme} title="操作菜单" anchor={menu} close={() => setMenu(undefined)}>
      <Option theme={theme} icon="Bot" label="档案" accessibilityLabel={"查看档案 " + bot.name} onPress={act(onProfile)} />
      <Option theme={theme} icon="Pencil" label="编辑" disabled={disabled} onPress={act(onEdit)} />
      <Option theme={theme} icon={bot.pinned ? "PinOff" : "Pin"} label={bot.pinned ? "取消置顶" : "置顶"} disabled={disabled} onPress={act(onPin)} />
    </Options>}
    {isOpen && <View style={{ paddingLeft: 28, gap: 2 }}>{children}</View>}
  </View>;
}

type SidebarRowProps = {
  theme: PluginTheme; title: string; selected: boolean; disabled: boolean;
  onPress(): void;
};

export function DraftRow({ botName, ...props }: SidebarRowProps & { botName: string }) {
  return <SidebarRow {...props} accessibilityLabel={botName + " · " + props.title}>
    <Icon name="FileText" size={14} color={props.theme.colors.foregroundMuted} />
  </SidebarRow>;
}

export function ChatRow({ live, ...props }: SidebarRowProps & { live?: BotThreadSignal & { issue?: string } }) {
  return <SidebarRow {...props} unread={live?.unread}
    accessibilityLabel={"进入会话 " + props.title + (live?.issue ? "，" + live.issue : "")}>
    {live?.issue ? <Icon name="TriangleAlert" size={14} color={props.theme.colors.statusWarning} />
      : live && <BotActivity theme={props.theme} tone={live.tone} unread={Number(live.unread)} />}
  </SidebarRow>;
}

function SidebarRow({ theme, title, selected, disabled, onPress, accessibilityLabel, unread, children }: SidebarRowProps & {
  accessibilityLabel: string; unread?: boolean; children: ReactNode;
}) {
  const { colors } = theme;
  const [hovered, setHovered] = useState(false);
  const tokens = nativeTokens(colors);
  const background = selected ? tokens.surfaceSidebarSelected : hovered ? colors.surface1 : "transparent";
  return <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel} accessibilityState={{ selected }}
    onHoverIn={() => setHovered(true)} onHoverOut={() => setHovered(false)}
    disabled={disabled} onPress={onPress}
    style={({ pressed }) => ({ position: "relative", minHeight: 36, marginBottom: 2, paddingVertical: 8,
      paddingLeft: 8, paddingRight: 12, borderRadius: 8, justifyContent: "center", backgroundColor: pressed ? colors.surface2 : background })}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, width: "100%" }}>
      <View style={{ width: 16, alignItems: "center" }}>{children}</View>
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: 14, fontWeight: unread ? "600" : "400",
        lineHeight: 20, color: colors.foreground, opacity: hovered || selected ? 1 : 0.76 }}>{title}</Text>
    </View>
  </Pressable>;
}

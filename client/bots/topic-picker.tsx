import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useRef, useState, type ComponentRef, type ReactNode } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type { BotRecord } from "../../shared/bots";
import { alphaHex, fieldStyle, font, radius, readableTextColor, space } from "../ui/tokens";
import { bindTopicPicker, dockTopicPicker, type TopicDock } from "../web";
import { BotAvatar } from "./identity";

type Props = {
  theme: PluginTheme;
  matches: (query: string) => BotRecord[];
  onSelect: (id: string) => void;
  onCreate: () => void;
  fallback: ReactNode;
};

export function TopicPicker({ theme, matches, onSelect, onCreate, fallback }: Props) {
  const layer = useRef<ComponentRef<typeof View>>(null);
  const trigger = useRef<ComponentRef<typeof Pressable>>(null);
  const list = useRef<ComponentRef<typeof ScrollView>>(null);
  const [dock, setDock] = useState<TopicDock>();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeId, setActiveId] = useState<string>();
  const bots = matches(query.trim().toLowerCase());
  const active = Math.max(0, bots.findIndex(bot => bot.id === activeId));
  const { colors } = theme;
  const rowHeight = 46;
  const visibleRows = Math.max(1, Math.min(5, Math.floor(((dock?.maxHeight ?? 0) - 116) / rowHeight)));

  useLayoutEffect(() => dockTopicPicker(Platform.OS, layer.current, next => {
    if (!next) setOpen(false);
    setDock(next);
  }), []);

  function select(id: string) {
    setOpen(false);
    onSelect(id);
  }

  useLayoutEffect(() => {
    if (!open) return;
    return bindTopicPicker(Platform.OS, layer.current, restore => {
      setOpen(false);
      if (restore) trigger.current?.focus();
    }, key => {
      if (!bots.length) return;
      if (key === "Enter") return select(bots[active].id);
      const index = (active + (key === "ArrowDown" ? 1 : -1) + bots.length) % bots.length;
      setActiveId(bots[index].id);
      list.current?.scrollTo({ y: Math.max(0, index - Math.floor(visibleRows / 2)) * rowHeight, animated: false });
    });
  }, [open, active, bots, visibleRows, onSelect]);

  const accent = colors.statusSuccess;
  const ink = readableTextColor(accent, colors.surface0, colors.surface1);
  return <>
    <View style={{ position: "absolute", width: 0, height: 0 }}>
      <View ref={layer} collapsable={false} style={dock
        ? { position: "absolute", left: dock.left, bottom: dock.bottom, height: dock.height, zIndex: 10 }
        : { display: "none" }}>
        {dock && <>
          <Pressable ref={trigger} accessibilityRole="button" accessibilityLabel="新建 Bot 话题"
            accessibilityState={{ expanded: open }} onPress={() => {
              setQuery("");
              setActiveId(undefined);
              setOpen(!open);
            }}
            style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => ({
              flexDirection: "row", alignItems: "center", height: dock.height, paddingHorizontal: space.md,
              gap: space.sm, borderRadius: dock.height / 2, borderWidth: 1,
              backgroundColor: alphaHex(accent, pressed || open ? 0.2 : hovered ? 0.13 : 0.06),
              borderColor: alphaHex(accent, open ? 0.7 : 0.4),
            })}>
            <Icon name="Bot" size={16} color={ink} />
            <Text style={{ color: ink, fontSize: font.body, fontWeight: "500" }}>新建 Bot 话题</Text>
            <Icon name={open ? "ChevronUp" : "ChevronDown"} size={14} color={ink} />
          </Pressable>
          {open && <View style={{
            position: "absolute", left: dock.panelLeft, width: 320, padding: space.sm, gap: space.sm,
            ...(dock.above ? { bottom: dock.height + space.sm } : { top: dock.height + space.sm }),
            borderWidth: 1, borderRadius: radius.large, borderColor: colors.border, backgroundColor: colors.surface1,
            shadowColor: colors.surface0, shadowOffset: { width: 0, height: 6 }, shadowOpacity: 0.35, shadowRadius: 14,
          }}>
            <View style={{ justifyContent: "center" }}>
              <TextInput autoFocus autoCapitalize="none" autoCorrect={false} accessibilityLabel="搜索 Bot 名称或角色"
                placeholder="搜索 Bot…" placeholderTextColor={colors.foregroundMuted} value={query}
                onChangeText={text => {
                  setActiveId(undefined);
                  setQuery(text);
                  list.current?.scrollTo({ y: 0, animated: false });
                }}
                style={{ ...fieldStyle(theme), paddingLeft: 34, height: 36, minHeight: 36, borderColor: colors.foregroundMuted }} />
              <View pointerEvents="none" style={{ position: "absolute", left: space.md }}>
                <Icon name="Search" size={15} color={colors.foregroundMuted} />
              </View>
            </View>
            <ScrollView ref={list} keyboardShouldPersistTaps="handled" style={{ maxHeight: visibleRows * rowHeight }}>
              {!bots.length && <Text accessibilityLiveRegion="polite" style={{ color: colors.foregroundMuted, padding: space.md }}>
                {query.trim() ? "未找到匹配的 Bot" : "暂无 Bot"}
              </Text>}
              {bots.map((bot, i) => <Pressable key={bot.id} accessibilityRole="button"
                accessibilityLabel={`为 ${bot.name} 新建话题`} accessibilityState={{ selected: i === active }}
                onHoverIn={() => setActiveId(bot.id)} onFocus={() => setActiveId(bot.id)}
                onPress={() => select(bot.id)}
                style={({ pressed }) => ({
                  flexDirection: "row", alignItems: "center", height: rowHeight, borderRadius: radius.medium,
                  gap: space.md, paddingHorizontal: space.sm, opacity: pressed ? 0.7 : 1,
                  backgroundColor: i === active ? colors.surface2 : "transparent",
                })}>
                <BotAvatar bot={bot} size={32} surface={colors.surface1} />
                <Text numberOfLines={1} style={{ fontSize: font.body, fontWeight: "600", color: colors.foreground,
                  maxWidth: bot.roleTitle ? "48%" : "74%", flexShrink: 1 }}>
                  {bot.name}
                </Text>
                <Text numberOfLines={1} style={{ fontSize: font.small, color: colors.foregroundMuted, textAlign: "left", flex: 1 }}>{bot.roleTitle}</Text>
                {i === active && <Icon name="CornerDownLeft" size={16} color={ink} />}
              </Pressable>)}
            </ScrollView>
            <View style={{ borderTopWidth: 1, borderColor: colors.border }}>
              <Pressable accessibilityRole="button" accessibilityLabel="创建新 Bot"
                onPress={() => { setOpen(false); onCreate(); }}
                style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => ({
                  flexDirection: "row", alignItems: "center", height: 40, paddingHorizontal: space.md,
                  gap: space.sm, borderRadius: radius.medium, backgroundColor: pressed || hovered ? colors.surface2 : "transparent",
                })}>
                <Icon name="Plus" size={16} color={colors.foreground} />
                <Text style={{ color: colors.foreground, fontSize: font.body }}>创建新 Bot</Text>
              </Pressable>
            </View>
          </View>}
        </>}
      </View>
    </View>
    {!dock && fallback}
  </>;
}

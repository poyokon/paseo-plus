import { useState, type ReactNode } from "react";
import { Text, Pressable, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { fontSize, space, radius, Sheet, IconButton } from "./kit";
export function InfoButton({ theme, title, lines }: { theme: PluginTheme; title: string; lines: readonly string[] }) {
  const [open, setOpen] = useState(false);
  return <>
    <IconButton theme={theme} icon="Info" label={title} size="sm" onPress={() => setOpen(true)} />
    <Sheet title={title} open={open} onClose={() => setOpen(false)}>
      {lines.map(line => <Text key={line} style={{ color: theme.colors.foreground, fontSize: fontSize.body, lineHeight: 22 }}>{line}</Text>)}
    </Sheet>
  </>;
}

export interface ChoiceOption<Value extends string> { value: Value; label: string; count?: number; hint?: string; leading?: ReactNode }

export function ChoiceList<Value extends string>({ theme, options, value, onChange }: { theme: PluginTheme; options: readonly ChoiceOption<Value>[]; value: Value; onChange: (value: Value) => void }) {
  const { colors } = theme;
  return <View style={{ marginHorizontal: -space.sm }}>
    {options.map(option => {
      const selected = option.value === value;
      return <Pressable key={option.value} accessibilityRole="button" accessibilityLabel={option.label} accessibilityState={{ selected }} onPress={() => onChange(option.value)}
        style={state => ({ flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 44, paddingHorizontal: space.sm, borderRadius: radius.md, backgroundColor: selected ? colors.surface2 : (state as { hovered?: boolean }).hovered ? colors.surface1 : "transparent" })}>
        {option.leading ?? null}
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: selected ? "500" : "400" }}>{option.label}</Text>
          {option.hint ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{option.hint}</Text> : null}
        </View>
        {option.count !== undefined ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{option.count}</Text> : null}
        <View style={{ width: 16 }}>{selected ? <Icon name="Check" size={16} color={colors.foreground} /> : null}</View>
      </Pressable>;
    })}
  </View>;
}

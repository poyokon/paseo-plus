import { t } from "../../shared/stats-text";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { useState, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type ViewStyle } from "react-native";

export const space = { xxs: 2, xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 } as const;
export const fontSize = { meta: 12, small: 13, body: 14, content: 15, title: 16, heading: 18 } as const;
export const radius = { sm: 6, md: 8, lg: 12, full: 999 } as const;
const control = { sm: 28, md: 32 } as const;
export const hairline = Platform.OS === "web" ? 1 : StyleSheet.hairlineWidth;

const touchSlop = { top: 8, bottom: 8, left: 6, right: 6 };

export const aria = (attributes: Record<string, boolean | string | undefined>): object =>
  Object.fromEntries(Object.entries(attributes).filter(([, value]) => value !== undefined).map(([key, value]) => [`aria-${key}`, value]));

type Tone = "neutral" | "accent" | "info" | "success" | "warning" | "danger" | Hue;
function luminance(color: string): number | null {
  const short = /^#([a-f\d])([a-f\d])([a-f\d])$/i.exec(color);
  const hex = short ? short.slice(1).map(part => part + part).join("") : /^#([a-f\d]{6})(?:[a-f\d]{2})?$/i.exec(color)?.[1];
  if (!hex) return null;
  const [r, g, b] = [0, 2, 4].map(offset => { const channel = parseInt(hex.slice(offset, offset + 2), 16) / 255; return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const x = luminance(a), y = luminance(b);
  return x === null || y === null ? 21 : (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
export const isDarkTheme = (theme: PluginTheme) => contrast(theme.colors.surface0, "#ffffff") > contrast(theme.colors.surface0, "#000000");

export function withAlpha(color: string, alpha: number): string {
  return /^#[0-9a-f]{6}$/i.test(color) ? `${color}${Math.round(Math.min(1, Math.max(0, alpha)) * 255).toString(16).padStart(2, "0")}` : color;
}

export type Hue = "blue" | "sky" | "cyan" | "teal" | "green" | "lime" | "amber" | "orange" | "red" | "pink" | "fuchsia" | "violet" | "indigo" | "gray";
const palette: Record<Hue, readonly [lightSolid: string, lightText: string, darkSolid: string, darkText: string]> = {
  blue: ["#3B82F6", "#2563EB", "#60A5FA", "#60A5FA"], sky: ["#0284C7", "#0369A1", "#38BDF8", "#38BDF8"],
  cyan: ["#0891B2", "#0E7490", "#22D3EE", "#22D3EE"], teal: ["#0D9488", "#0F766E", "#2DD4BF", "#2DD4BF"],
  green: ["#059669", "#047857", "#34D399", "#34D399"], lime: ["#65A30D", "#4D7C0F", "#A3E635", "#A3E635"],
  amber: ["#D97706", "#B45309", "#FBBF24", "#FBBF24"], orange: ["#EA580C", "#C2410C", "#FB923C", "#FB923C"],
  red: ["#F43F5E", "#BE123C", "#FB7185", "#FB7185"], pink: ["#EC4899", "#BE185D", "#F472B6", "#F472B6"],
  fuchsia: ["#D946EF", "#A21CAF", "#E879F9", "#E879F9"], violet: ["#8B5CF6", "#7C3AED", "#A78BFA", "#A78BFA"],
  indigo: ["#6366F1", "#4F46E5", "#818CF8", "#818CF8"], gray: ["#71717A", "#52525B", "#A1A1AA", "#D4D4D8"],
};
export function hue(theme: PluginTheme, name: Hue, use: "solid" | "text" | "soft" | "line" = "solid"): string {
  const [lightSolid, lightText, darkSolid, darkText] = palette[name], dark = isDarkTheme(theme), solid = dark ? darkSolid : lightSolid;
  return use === "text" ? dark ? darkText : lightText : use === "soft" ? withAlpha(solid, dark ? 0.22 : 0.13) : use === "line" ? withAlpha(solid, dark ? 0.55 : 0.4) : solid;
}

export function glow(theme: PluginTheme, color: string, radius = 14): ViewStyle {
  return { boxShadow: `0px 0px ${radius}px ${withAlpha(color, isDarkTheme(theme) ? 0.45 : 0.3)}` };
}

export function gradient(theme: PluginTheme, stops: readonly (Hue | string)[], options: { angle?: number; alpha?: number; fallback?: string } = {}): ViewStyle {
  const colors = stops.map(stop => { const color = stop in palette ? hue(theme, stop as Hue) : stop; return options.alpha === undefined ? color : withAlpha(color, options.alpha); });
  const css = `linear-gradient(${options.angle ?? 135}deg, ${colors.join(", ")})`;
  const translucent = colors.some(color => /^#[0-9a-f]{8}$/i.test(color) && !/ff$/i.test(color) || color === "transparent");
  const fallback = options.fallback ?? (translucent ? "transparent" : colors[0]);
  return { backgroundColor: fallback, ...(Platform.OS === "web" ? { backgroundImage: css } : { experimental_backgroundImage: css }) } as ViewStyle;
}

const toneHues: Record<"info" | "success" | "warning" | "danger", Hue> = { info: "blue", success: "green", warning: "amber", danger: "red" };

function toneColor(theme: PluginTheme, tone: Tone, use: "text" | "mark" | "soft" | "line" = "text"): string {
  const { colors } = theme;
  if (tone === "accent") {
    if (use === "soft" || use === "line") return withAlpha(colors.accent, use === "soft" ? 0.16 : 0.45);
    return contrast(colors.accent, use === "text" ? colors.surface2 : colors.surface0) >= (use === "text" ? 4.5 : 3.2) ? colors.accent : colors.foreground;
  }
  if (tone === "neutral") return use === "soft" ? colors.surface2 : use === "line" ? colors.border : colors.foregroundMuted;
  return hue(theme, tone in toneHues ? toneHues[tone as keyof typeof toneHues] : tone as Hue, use === "mark" ? "solid" : use);
}

type Interaction = { pressed: boolean; hovered?: boolean };
const hoverable = (state: unknown) => state as Interaction;

export function IconButton({ theme, icon, label, onPress, active, disabled = false, tone, size = "md", badge, testID }: {
  theme: PluginTheme; icon: string; label: string; onPress: () => void; active?: boolean; disabled?: boolean; tone?: Tone; size?: "sm" | "md"; badge?: boolean; testID?: string;
}) {
  const { colors } = theme, edge = size === "sm" ? control.sm : control.md, on = active ?? false;
  const color = tone ? toneColor(theme, tone) : on ? colors.foreground : colors.foregroundMuted;
  return <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled, selected: on }} {...aria({ pressed: active })} disabled={disabled} onPress={onPress} hitSlop={touchSlop}
    style={state => {
      const { pressed, hovered } = hoverable(state);
      return { width: edge, height: edge, alignItems: "center", justifyContent: "center", borderRadius: radius.md, backgroundColor: on ? colors.surface2 : hovered || pressed ? colors.surface1 : "transparent", opacity: disabled ? 0.4 : pressed ? 0.8 : 1 };
    }}>
    <Icon name={icon} size={size === "sm" ? 14 : 16} color={color} />
    {badge ? <View style={{ position: "absolute", top: 5, right: 5, width: 7, height: 7, borderRadius: 4, backgroundColor: colors.accent, borderWidth: 1.5, borderColor: colors.surface0 }} /> : null}
  </Pressable>;
}

export const Spacer = () => <View style={{ flex: 1 }} />;
type Option<Value extends string> = { value: Value; label: string; count?: number; icon?: string; tone?: Tone };

export function Segmented<Value extends string>({ theme, value, options, onChange, size = "md", accessibilityLabel }: {
  theme: PluginTheme; value: Value; options: readonly Option<Value>[]; onChange: (value: Value) => void; size?: "sm" | "md"; accessibilityLabel?: string;
}) {
  const { colors } = theme;
  return <View accessibilityRole="tablist" accessibilityLabel={accessibilityLabel} style={{ flexDirection: "row", alignSelf: "flex-start", padding: space.xxs, gap: space.xxs, borderRadius: radius.md, backgroundColor: colors.surface2 }}>
    {options.map(option => {
      const selected = option.value === value;
      return <Pressable key={option.value} accessibilityRole="tab" accessibilityLabel={option.count === undefined ? option.label : `${option.label} ${option.count}`} accessibilityState={{ selected }} aria-selected={selected} onPress={() => onChange(option.value)} hitSlop={{ top: 6, bottom: 6 }}
        style={state => ({ flexDirection: "row", alignItems: "center", gap: space.xs + 1, minHeight: size === "sm" ? 24 : control.md - 2 * space.xxs, paddingHorizontal: size === "sm" ? space.sm : 10, borderRadius: radius.sm, backgroundColor: selected ? colors.surface0 : hoverable(state).hovered ? colors.surface1 : "transparent", borderWidth: selected ? hairline : 0, borderColor: colors.border })}>
        {option.icon ? <Icon name={option.icon} size={14} color={option.tone ? toneColor(theme, option.tone, "mark") : selected ? colors.foreground : colors.foregroundMuted} /> : null}
        <Text numberOfLines={1} style={{ color: selected ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: selected ? "500" : "400" }}>{option.label}</Text>
        {option.count !== undefined ? <Text style={{ color: option.tone && option.count ? toneColor(theme, option.tone) : colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: option.tone && option.count ? "600" : "400", fontVariant: ["tabular-nums"] }}>{option.count}</Text> : null}
      </Pressable>;
    })}
  </View>;
}
export function Sheet({ title, open, onClose, children, scrollable = true }: { title: string; open: boolean; onClose: () => void; children: ReactNode; scrollable?: boolean }) {
  return <Modal title={title} open={open} onOpenChange={next => { if (!next) onClose(); }}>
    <Modal.Content scrollable={scrollable} contentContainerStyle={{ padding: space.lg, gap: space.md }}>{children}</Modal.Content>
  </Modal>;
}
export function relativeTime(value: string | number | Date | null | undefined, now = Date.now()): string {
  if (value === null || value === undefined || value === "") return "";
  const date = value instanceof Date ? value : new Date(value);
  const time = date.getTime();
  if (!Number.isFinite(time)) return "";
  const seconds = Math.round((now - time) / 1000);
  if (seconds < 45) return "刚刚";
  if (seconds < 3600) return t("{count} 分钟前", { count: Math.max(1, Math.round(seconds / 60)) });
  const today = new Date(now), sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();
  const clock = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  if (sameDay(date, today)) return seconds < 6 * 3600 ? t("{count} 小时前", { count: Math.round(seconds / 3600) }) : t("今天 {time}", { time: clock });
  const yesterday = new Date(now - 86_400_000);
  if (sameDay(date, yesterday)) return t("昨天 {time}", { time: clock });
  const month = "1|2|3|4|5|6|7|8|9|10|11|12".split("|")[date.getMonth()] ?? String(date.getMonth() + 1);
  return date.getFullYear() === today.getFullYear()
    ? t("{month}月{day}日", { month, day: date.getDate() })
    : t("{year}年{month}月{day}日", { year: date.getFullYear(), month, day: date.getDate() });
}

export function InfoButton({ theme, title, lines }: { theme: PluginTheme; title: string; lines: readonly string[] }) {
  const [open, setOpen] = useState(false);
  return <>
    <IconButton theme={theme} icon="Info" label={title} size="sm" onPress={() => setOpen(true)} />
    <Sheet title={title} open={open} onClose={() => setOpen(false)}>
      {lines.map(line => <Text key={line} style={{ color: theme.colors.foreground, fontSize: fontSize.body, lineHeight: 22 }}>{line}</Text>)}
    </Sheet>
  </>;
}

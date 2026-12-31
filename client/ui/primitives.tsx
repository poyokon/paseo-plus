import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useId, useLayoutEffect, type ReactNode, type ComponentProps, type Ref, type ComponentRef } from "react";
import { ActivityIndicator, Platform, Pressable, Text, View, type StyleProp, type ViewStyle } from "react-native";
import { createUiTokens, fieldStyle, readableTextColor, font, radius, space, type Tone } from "./tokens";

type Themed = { theme: PluginTheme };
const browser = globalThis as typeof globalThis & {
  document?: { getElementById(id: string): {
    closest(selector: string): { setAttribute(name: string, value: string): void } | null;
  } | null };
};
export const row = { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm } as const;

export function Card({ theme, children, tone, color, compact, style }: Themed & {
  children: ReactNode; tone?: Tone; color?: string; compact?: boolean; style?: StyleProp<ViewStyle>;
}) {
  const t = createUiTokens(theme);
  const borderLeftColor = color ?? (tone && tone !== "muted" ? t.tones[tone] : undefined);
  return <View style={[{
    backgroundColor: t.surface1, borderRadius: radius.large, minWidth: 0,
    padding: compact ? space.md : space.lg, gap: space.md,
  }, borderLeftColor && { borderLeftWidth: 3, borderLeftColor }, style]}>
    {children}
  </View>;
}

export type ButtonProps = Themed & {
  label: string; onPress(event?: { currentTarget?: unknown }): void; hint?: string; icon?: string;
  variant?: "primary" | "secondary" | "danger" | "ghost";
  busy?: boolean; showBusyIndicator?: boolean; disabled?: boolean; selected?: boolean; expanded?: boolean; size?: "default" | "sm";
  tone?: Tone; accessibilityLabel?: string;
  minTargetSize?: number; pressableRef?: Ref<ComponentRef<typeof Pressable>>;
};

function ButtonProgressIcon({ icon, size, color, busy }: {
  icon?: string; size: number; color: string; busy?: boolean;
}) {
  const id = useId();
  const webId = Platform.OS === "web" ? id : undefined;
  useLayoutEffect(() => {
    if (!webId) return;
    const button = browser.document?.getElementById(webId)?.closest('[role="button"]');
    button?.setAttribute("aria-busy", String(Boolean(busy)));
    return () => {
      button?.setAttribute("aria-busy", "false");
    };
  }, [webId, busy]);
  return <View nativeID={webId} style={{ width: size, height: size, flexShrink: 0, alignItems: "center", justifyContent: "center" }}>
    {busy ? <ActivityIndicator accessible={false} size={size} color={color} />
      : icon && <Icon name={icon} size={size} color={color} />}
  </View>;
}

export function Button({ theme, label, onPress, hint, icon, variant = "secondary",
  busy, showBusyIndicator, disabled, selected, expanded, size, tone, accessibilityLabel, minTargetSize, pressableRef }: ButtonProps) {
  const t = createUiTokens(theme);
  const small = size === "sm";
  const primary = variant === "primary";
  const danger = variant === "danger";
  const color = primary ? t.accentForeground : danger ? t.danger : tone ? t.tones[tone] :
    selected ? t.accent : variant === "ghost" ? t.muted : t.foreground;
  const backgroundColor = primary ? t.accent : danger ? t.tint(t.danger) :
    selected ? t.accentSoft : variant === "ghost" ? "transparent" : t.surface2;
  const hasLabel = label.length > 0;
  const hasHint = Boolean(hint);
  const iconOnly = !hasLabel && !hasHint;
  const iconSize = small ? 14 : 16;
  const showingProgress = showBusyIndicator && busy;
  const targetSize = Math.max(small ? 36 : 44, minTargetSize ?? 0);
  return <Pressable ref={pressableRef} accessibilityRole="button" accessibilityLabel={accessibilityLabel}
    aria-expanded={expanded}
    accessibilityState={{ busy, disabled, selected, expanded }} disabled={disabled} onPress={onPress}
    style={({ pressed }) => ({
      flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.xs,
      maxWidth: "100%", minHeight: targetSize, minWidth: iconOnly || minTargetSize ? targetSize : undefined,
      borderRadius: radius.medium,
      paddingHorizontal: small ? space.sm : space.md, paddingVertical: small ? space.xs : space.sm,
      backgroundColor, opacity: disabled && !showingProgress ? 0.48 : pressed ? 0.72 : 1,
      borderWidth: selected || danger ? t.stroke.thin : t.stroke.none,
      borderColor: danger ? t.danger : t.accent,
    })}>
    {showBusyIndicator && (busy || icon) ? <ButtonProgressIcon icon={icon} size={iconSize} color={color} busy={busy} />
      : icon ? <Icon name={icon} size={iconSize} color={color} /> : null}
    {(hasLabel || hasHint) ? (
      <View style={{ flexShrink: 1 }}>
        {hasLabel ? <Text style={{ color, fontSize: small ? font.small : font.body, fontWeight: "600" }}>{label}</Text> : null}
        {hasHint ? <Text style={{ color: primary ? color : t.muted, fontSize: font.small }}>{hint}</Text> : null}
      </View>
    ) : null}
  </Pressable>;
}

export function Badge({ theme, label, icon, tone = "muted", color: customColor }: Themed & {
  label: string; icon?: string; tone?: Tone; color?: string;
}) {
  const t = createUiTokens(theme);
  const toneColor = customColor ?? t.tones[tone];
  const color = readableTextColor(toneColor, t.surface2);
  return <View style={{
    flexDirection: "row", alignItems: "center", alignSelf: "flex-start", maxWidth: "100%",
    gap: space.xs, borderRadius: radius.small, paddingHorizontal: space.sm, paddingVertical: space.xs,
    backgroundColor: t.surface2,
  }}>
    {icon && <Icon name={icon} size={13} color={toneColor} />}
    <Text numberOfLines={1} style={{ color, flexShrink: 1, fontSize: font.small, fontWeight: "600" }}>{label}</Text>
  </View>;
}

export function StatusDot({ theme, tone = "muted", size = 8 }: Themed & {
  tone?: Tone; size?: number;
}) {
  const t = createUiTokens(theme);
  return <View style={{
    width: size, height: size, borderRadius: size / 2,
    backgroundColor: t.statusTones[tone], flexShrink: 0,
  }} />;
}

export function SegmentedControl<T extends string>({ theme, options, value, onChange, disabled }: Themed & {
  disabled?: boolean;
  options: readonly (readonly [T, string])[]; value: T; onChange(value: T): void;
}) {
  return <View style={{ ...row, gap: space.xs, maxWidth: "100%", backgroundColor: theme.colors.surface1, borderRadius: radius.medium }}>
    {options.map(([id, label]) => <Button key={id} theme={theme} label={label} size="sm"
      variant="ghost" disabled={disabled} selected={value === id} onPress={() => onChange(id)} />)}
  </View>;
}

export function SearchField({ theme, value, onChangeText, minTargetSize, ...props }: Themed &
  ComponentProps<typeof TextInput> & { value: string; onChangeText(value: string): void; minTargetSize?: number }) {
  const { color, fontSize, ...box } = fieldStyle(theme);
  return <View style={{ ...box, flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: 0 }}>
    <Icon name="Search" size={16} color={theme.colors.foregroundMuted} />
    <TextInput autoCapitalize="none" autoCorrect={false} returnKeyType="search"
      placeholderTextColor={theme.colors.foregroundMuted} value={value} onChangeText={onChangeText}
      style={{ color, fontSize, minWidth: 0, flex: 1, paddingVertical: space.sm }} {...props} />
    {value.length > 0 && <Pressable accessibilityLabel="清空搜索" accessibilityRole="button"
      onPress={() => onChangeText("")} hitSlop={6}
      style={minTargetSize
        ? { minWidth: minTargetSize, minHeight: minTargetSize, alignItems: "center", justifyContent: "center" }
        : { padding: space.sm }}>
      <Icon name="X" size={16} color={theme.colors.foregroundMuted} />
    </Pressable>}
  </View>;
}

export function SectionHeader({ theme, title, children }: Themed & { title: string; children?: ReactNode }) {
  return <View style={{ ...row, justifyContent: "space-between" }}>
    <Text accessibilityRole="header" style={{ color: theme.colors.foreground, fontSize: font.title,
      fontWeight: "700", flexShrink: 1 }}>{title}</Text>
    {children}
  </View>;
}

export function Notice({ theme, message, tone = "muted", children }: Themed & {
  message: string; tone?: Tone; children?: ReactNode;
}) {
  const t = createUiTokens(theme);
  return <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between",
    padding: space.md, gap: space.sm, borderRadius: radius.medium,
    backgroundColor: tone === "muted" ? t.surface1 : t.tint(t.tones[tone]) }}>
    <Text accessibilityRole={tone === "danger" ? "alert" : undefined} selectable accessibilityLiveRegion="polite" style={{ color: t.tones[tone], fontSize: font.body,
      lineHeight: 21, flexShrink: 1, minWidth: 0 }}>{message}</Text>
    {children && <View style={row}>{children}</View>}
  </View>;
}

export function ConfirmBar({ theme, message, label, onConfirm, onCancel, disabled }: Themed & {
  message: string; label: string; onConfirm(): void; onCancel(): void; disabled?: boolean;
}) {
  return <Notice theme={theme} message={message} tone="danger">
    <Button theme={theme} label="取消" onPress={onCancel} disabled={disabled} />
    <Button theme={theme} label={label} variant="danger" onPress={onConfirm} disabled={disabled} />
  </Notice>;
}

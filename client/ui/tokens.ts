import type { PluginTheme } from "@getpaseo/plugin";

export const font = { small: 12, body: 14, title: 16, heading: 20, metric: 28 } as const;
export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 } as const;
export const radius = { small: 6, medium: 8, large: 12 } as const;
export const stroke = { none: 0, thin: 1 } as const;
export type Tone = "muted" | "success" | "warning" | "danger" | "info";

export function isDarkSurface(hexColor: string): boolean {
  const hex = hexColor.replace(/^#/, "");
  if (!/^(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(hex)) return false;
  const full = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex;
  const [r, g, b] = [0, 2, 4].map((offset) => {
    const v = parseInt(full.slice(offset, offset + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! < 0.18;
}

export function alphaHex(hex: string, alpha: number): string {
  const clean = hex.replace(/^#/, "");
  if (!Number.isFinite(alpha) || !/^(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(clean)) return hex;
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean.slice(0, 6);
  const a = Math.round(Math.max(0, Math.min(1, alpha)) * 255)
    .toString(16)
    .padStart(2, "0");
  return `#${full}${a}`;
}

export function statusInfoColor(surface0: string): string {
  return isDarkSurface(surface0) ? "#60A5FA" : "#3B82F6";
}

export function createUiTokens({ colors }: PluginTheme) {
  const dark = isDarkSurface(colors.surface0);
  const statusInfo = statusInfoColor(colors.surface0);
  const tones = {
    muted: colors.foregroundMuted, info: colors.accent,
    success: colors.statusSuccess, warning: colors.statusWarning, danger: colors.statusDanger,
  };
  const statusTones = {
    muted: colors.foregroundMuted, info: statusInfo,
    success: colors.statusSuccess, warning: colors.statusWarning, danger: colors.statusDanger,
  };
  const tint = (color: string) => {
    if (!/^#?(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(color)) return colors.surface2;
    return alphaHex(color, dark ? 0.18 : 0.1);
  };
  return {
    ...colors, ...tones, dark, tones, statusInfo, statusTones, tint, font, space, radius, stroke,
    accentSoft: tint(colors.accent),
  };
}

export function fieldFrame(theme: PluginTheme) {
  const t = createUiTokens(theme);
  return {
    backgroundColor: t.surface0, borderColor: t.border,
    borderWidth: stroke.thin, borderRadius: radius.medium, minHeight: 44,
    paddingHorizontal: space.md, paddingVertical: space.sm,
  };
}

export function fieldStyle(theme: PluginTheme) {
  return { ...fieldFrame(theme), fontSize: font.body, color: theme.colors.foreground };
}

export function popoverSize(compact: boolean) {
  return { width: compact ? "100%" as const : 420, maxWidth: "100%" as const };
}

import type { PluginTheme } from "@getpaseo/plugin";

export const font = { small: 12, body: 14, title: 16, heading: 20, metric: 28 } as const;
export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 } as const;
export const radius = { small: 6, medium: 8, large: 12 } as const;
export const stroke = { none: 0, thin: 1 } as const;
export type Tone = "muted" | "success" | "warning" | "danger" | "info";

function relativeLuminance(hexColor: string | undefined): number | undefined {
  if (typeof hexColor !== "string") return undefined;
  const hex = hexColor.replace(/^#/, "");
  if (!/^(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(hex)) return undefined;
  const full = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex;
  const [r, g, b] = [0, 2, 4].map((offset) => {
    const v = parseInt(full.slice(offset, offset + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

export function isDarkSurface(hexColor: string): boolean {
  return (relativeLuminance(hexColor) ?? 1) < 0.18;
}

export function readableTextColor(color: string, ...surfaces: string[]): string {
  const backgrounds = surfaces.map(relativeLuminance);
  if (backgrounds.some((background) => background === undefined)) return color;
  const score = (candidate: string) => {
    const luminance = relativeLuminance(candidate);
    if (luminance === undefined) return 0;
    return Math.min(...backgrounds.map((background) =>
      (Math.max(luminance, background!) + 0.05) / (Math.min(luminance, background!) + 0.05)));
  };
  if (score(color) >= 4.5) return color;
  return score("#000000") >= score("#ffffff") ? "#000000" : "#ffffff";
}

export function readableSurfaceTheme(theme: PluginTheme): PluginTheme {
  const { colors } = theme;
  const surfaces = [colors.surface0, colors.surface1, colors.surface2];
  const text = (color: string) => readableTextColor(color, ...surfaces);
  return { ...theme, colors: {
    ...colors,
    foreground: text(colors.foreground),
    foregroundMuted: text(colors.foregroundMuted),
    accentForeground: readableTextColor(colors.accentForeground, colors.accent),
    statusSuccess: text(colors.statusSuccess),
    statusWarning: text(colors.statusWarning),
    statusDanger: text(colors.statusDanger),
  } };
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

export const learningLayout = {
  maxWidth: 1176, single: 660, wide: 900, display: 38, compactDisplay: 28,
  hero: { background: "#183e36", foreground: "#f3fff7", muted: "#c3dcd4", accent: "#a9f0ce" },
} as const;

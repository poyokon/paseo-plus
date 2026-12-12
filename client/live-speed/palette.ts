import { Platform, type ViewStyle } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";

export type HueName =
  | "blue"
  | "sky"
  | "cyan"
  | "teal"
  | "green"
  | "lime"
  | "amber"
  | "orange"
  | "red"
  | "pink"
  | "fuchsia"
  | "violet"
  | "indigo"
  | "gray";

const HUE_TABLE: Record<
  HueName,
  readonly [lightSolid: string, lightText: string, darkSolid: string, darkText: string]
> = {
  blue: ["#3B82F6", "#2563EB", "#60A5FA", "#60A5FA"],
  sky: ["#0284C7", "#0369A1", "#38BDF8", "#38BDF8"],
  cyan: ["#0891B2", "#0E7490", "#22D3EE", "#22D3EE"],
  teal: ["#0D9488", "#0F766E", "#2DD4BF", "#2DD4BF"],
  green: ["#059669", "#047857", "#34D399", "#34D399"],
  lime: ["#65A30D", "#4D7C0F", "#A3E635", "#A3E635"],
  amber: ["#D97706", "#B45309", "#FBBF24", "#FBBF24"],
  orange: ["#EA580C", "#C2410C", "#FB923C", "#FB923C"],
  red: ["#F43F5E", "#BE123C", "#FB7185", "#FB7185"],
  pink: ["#EC4899", "#BE185D", "#F472B6", "#F472B6"],
  fuchsia: ["#D946EF", "#A21CAF", "#E879F9", "#E879F9"],
  violet: ["#8B5CF6", "#7C3AED", "#A78BFA", "#A78BFA"],
  indigo: ["#6366F1", "#4F46E5", "#818CF8", "#818CF8"],
  gray: ["#71717A", "#52525B", "#A1A1AA", "#D4D4D8"],
};

export interface LiveSpeedPalette {
  dark: boolean;
  accent: string;
  accentSoft: string;
  positive: string;
  warning: string;
  danger: string;
  dangerSoft: string;
  dangerBorder: string;
  divider: string;
  grid: string;
  track: string;
  trendAverage: string;
  heroGradient: readonly [string, string, string];
  tokens: {
    cacheRead: string;
    cacheWrite: string;
    input: string;
    output: string;
  };
}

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
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean.slice(0, 6);
  if (!/^[0-9a-f]{6}$/i.test(full)) return hex;
  const a = Math.round(Math.max(0, Math.min(1, alpha)) * 255)
    .toString(16)
    .padStart(2, "0");
  return `#${full}${a}`;
}

export function hueColor(
  theme: PluginTheme,
  name: HueName,
  use: "solid" | "text" | "soft" | "line" = "solid",
): string {
  const [lightSolid, lightText, darkSolid, darkText] = HUE_TABLE[name];
  const dark = isDarkSurface(theme.colors.surface0);
  const solid = dark ? darkSolid : lightSolid;
  if (use === "text") return dark ? darkText : lightText;
  if (use === "soft") return alphaHex(solid, dark ? 0.2 : 0.12);
  if (use === "line") return alphaHex(solid, dark ? 0.42 : 0.3);
  return solid;
}

export function linearGradient(
  stops: readonly string[],
  angle = 135,
  fallback?: string,
): ViewStyle {
  const css = `linear-gradient(${angle}deg, ${stops.join(", ")})`;
  const translucent = stops.some(
    (c) => (/^#[0-9a-f]{8}$/i.test(c) && !/ff$/i.test(c)) || c === "transparent",
  );
  const bg = fallback ?? (translucent ? "transparent" : stops[0]);
  return {
    backgroundColor: bg,
    ...(Platform.OS === "web" ? { backgroundImage: css } : { experimental_backgroundImage: css }),
  } as ViewStyle;
}

export function createLiveSpeedPalette(theme: PluginTheme): LiveSpeedPalette {
  const dark = isDarkSurface(theme.colors.surface0);

  const accent = hueColor(theme, "sky", "solid");
  const positive = hueColor(theme, "green", "solid");
  const warning = hueColor(theme, "amber", "solid");
  const danger = hueColor(theme, "red", "solid");
  const cacheWrite = hueColor(theme, "sky", "solid");
  const input = hueColor(theme, "violet", "solid");
  const output = hueColor(theme, "pink", "solid");
  const trendAverage = hueColor(theme, "cyan", "solid");

  return {
    dark,
    accent,
    accentSoft: alphaHex(accent, dark ? 0.2 : 0.12),
    positive,
    warning,
    danger,
    dangerSoft: alphaHex(danger, dark ? 0.2 : 0.11),
    dangerBorder: alphaHex(danger, dark ? 0.42 : 0.3),
    divider: dark ? alphaHex("#FFFFFF", 0.08) : alphaHex("#000000", 0.07),
    grid: dark ? alphaHex("#FFFFFF", 0.08) : alphaHex("#000000", 0.07),
    track: dark ? alphaHex("#FFFFFF", 0.1) : alphaHex("#000000", 0.07),
    trendAverage,
    heroGradient: ["#F59E0B", "#EC4899", "#8B5CF6"],
    tokens: {
      cacheRead: positive,
      cacheWrite,
      input,
      output,
    },
  };
}

export function mutedProviderColor(provider: string, dark: boolean): string {
  switch (provider.toLowerCase()) {
    case "antigravity":
    case "gemini":
      return dark ? "#60A5FA" : "#2563EB";
    case "codex":
    case "openai":
      return dark ? "#34D399" : "#059669";
    case "claude":
      return dark ? "#FB923C" : "#EA580C";
    case "pi":
      return dark ? "#F472B6" : "#DB2777";
    case "omp":
      return dark ? "#38BDF8" : "#0284C7";
    case "opencode":
      return dark ? "#22D3EE" : "#0891B2";
    case "grok":
      return dark ? "#A78BFA" : "#7C3AED";
    default:
      return dark ? "#A1A1AA" : "#52525B";
  }
}

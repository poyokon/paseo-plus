import { alphaHex, isDarkSurface, createUiTokens } from "../ui/tokens";
export { alphaHex, isDarkSurface } from "../ui/tokens";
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
  tokens: {
    cacheRead: string;
    cacheWrite: string;
    input: string;
    output: string;
  };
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

export function createLiveSpeedPalette(theme: PluginTheme): LiveSpeedPalette {
  const { dark, accent, accentSoft, success: positive, warning, danger, tint } = createUiTokens(theme);
  const cacheWrite = hueColor(theme, "sky", "solid");
  const input = hueColor(theme, "violet", "solid");
  const output = hueColor(theme, "pink", "solid");
  const trendAverage = hueColor(theme, "cyan", "solid");

  return {
    dark,
    accent,
    accentSoft,
    positive,
    warning,
    danger,
    dangerSoft: tint(danger),
    dangerBorder: alphaHex(danger, dark ? 0.42 : 0.3),
    divider: dark ? alphaHex("#FFFFFF", 0.08) : alphaHex("#000000", 0.07),
    grid: dark ? alphaHex("#FFFFFF", 0.08) : alphaHex("#000000", 0.07),
    track: dark ? alphaHex("#FFFFFF", 0.1) : alphaHex("#000000", 0.07),
    trendAverage,
    tokens: {
      cacheRead: hueColor(theme, "green"),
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

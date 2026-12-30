import { hueColor, type HueName } from "../live-speed/palette";
import { font, readableTextColor } from "../ui/tokens";
import type { ScheduleUiTokens } from "./model";

export const boardSize = {
  card: 212, list: 430, search: 260, splitAt: 760, compactTarget: 44,
  chip: 28, pill: 999, small: font.small + 1, slotWidth: 9, slotHeight: 14,
  slotRadius: 2, slotGap: 3, rail: 3, selectedBorder: 1.5,
} as const;

function createPalette(t: ScheduleUiTokens) {
  const text = (hue: HueName) => readableTextColor(hueColor({ colors: t }, hue, "text"), t.surface0, t.surface1);
  return {
    violet: text("violet"), heartbeat: text("pink"), failed: text("red"),
    warning: text("amber"), running: text("blue"), healthy: text("green"),
  };
}

const palettes = new WeakMap<ScheduleUiTokens, ReturnType<typeof createPalette>>();

export function boardPalette(t: ScheduleUiTokens) {
  const cached = palettes.get(t);
  if (cached) return cached;
  const palette = createPalette(t);
  palettes.set(t, palette);
  return palette;
}

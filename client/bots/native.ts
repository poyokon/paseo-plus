import type { PluginTheme } from "@getpaseo/plugin";
import { useState } from "react";
import { Platform } from "react-native";

type Colors = PluginTheme["colors"];

export const MONO_FONT = Platform.select({
  web: "SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace",
  ios: "ui-monospace",
  default: "monospace",
});

export const MONO_PROPS = (Platform.OS === "web" ? { dataSet: { pmono: "" } } : {}) as object;

export const CONTENT_MAX_WIDTH = 820;

export function useHover() {
  const [hovered, setHovered] = useState(false);
  return { hovered, hoverProps: { onHoverIn: () => setHovered(true), onHoverOut: () => setHovered(false) } };
}

type Rgba = [number, number, number, number];

function parseColor(color: string): Rgba | null {
  const value = color.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(value);
  if (hex) {
    let digits = hex[1]!;
    if (digits.length === 3) digits = digits.split("").map((d) => d + d).join("");
    const n = parseInt(digits.slice(0, 6), 16);
    const alpha = digits.length === 8 ? parseInt(digits.slice(6), 16) / 255 : 1;
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, alpha];
  }
  const rgb = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/i.exec(value);
  if (rgb) {
    const alpha = rgb[4] ? (rgb[4].endsWith("%") ? parseFloat(rgb[4]) / 100 : parseFloat(rgb[4])) : 1;
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), alpha];
  }
  return null;
}

export function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/^Request failed:\s*/, "")
    .replace(/\s+requestType=\S+(\s+code=\S+)?\s*$/, "")
    .trim()
    .replace(/\.$/, "");
}

function mix(a: string, b: string, weight: number): string {
  const x = parseColor(a);
  const y = parseColor(b);
  if (!x || !y) return a;
  const channel = (i: number) => Math.round(x[i]! * weight + y[i]! * (1 - weight)).toString(16).padStart(2, "0");
  return `#${channel(0)}${channel(1)}${channel(2)}`;
}

export function withAlpha(color: string, alpha: number): string {
  const c = parseColor(color);
  return c ? `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${alpha})` : color;
}

function isDark(colors: Colors): boolean {
  const c = parseColor(colors.surface0);
  if (!c) return true;
  return (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255 < 0.5;
}

export interface NativeTokens {
  dark: boolean;
  surfaceSidebar: string;
  surfaceSidebarSelected: string;
  surface3: string;
  surface4: string;
  borderAccent: string;
  foregroundExtraMuted: string;
  accentBright: string;
  interactionHighlight: string;
  statusDotRunning: string;
  statusDotSuccess: string;
  statusDotWarning: string;
  statusDotDanger: string;
}

const cache = new WeakMap<Colors, NativeTokens>();

export function nativeTokens(colors: Colors): NativeTokens {
  const cached = cache.get(colors);
  if (cached) return cached;
  const dark = isDark(colors);
  const surface3 = mix(colors.surface2, colors.foreground, dark ? 0.87 : 0.93);
  const tokens: NativeTokens = {
    dark,
    surfaceSidebar: dark ? mix(colors.surface0, "#000000", 0.83) : colors.surface2,
    surfaceSidebarSelected: dark ? colors.surface2 : surface3,
    surface3,
    surface4: mix(colors.surface2, colors.foreground, dark ? 0.76 : 0.85),
    borderAccent: dark ? mix(colors.border, colors.foreground, 0.95) : mix(colors.border, colors.surface0, 0.7),
    foregroundExtraMuted: mix(colors.foregroundMuted, colors.surface0, 0.65),
    accentBright: mix(colors.accent, "#ffffff", dark ? 0.37 : 0.75),
    interactionHighlight: dark ? "rgba(255, 255, 255, 0.08)" : "rgba(0, 0, 0, 0.06)",
    statusDotRunning: dark ? "#5caaf6" : "#268ae0",
    statusDotSuccess: dark ? "#35c264" : "#299f51",
    statusDotWarning: dark ? "#db932e" : "#b37824",
    statusDotDanger: dark ? "#f7796d" : "#f12e2f",
  };
  cache.set(colors, tokens);
  return tokens;
}

export function placeholderColor(colors: Colors): string {
  return nativeTokens(colors).surface4;
}
